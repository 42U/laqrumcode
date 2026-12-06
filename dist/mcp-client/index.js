/**
 * LaqrumCode MCP client — thin per-Claude-Code-session process.
 *
 * Replaces the legacy src/mcp-server.ts as the binary that .mcp.json invokes.
 * Owns only:
 *   - stdio transport with Claude Code (MCP server end)
 *   - JSON-RPC client to laqrumcode-daemon (heavy state lives there)
 *
 * On startup:
 *   1. ensureDaemon() — connects to existing daemon or spawns one
 *   2. Sets up MCP Server with stdio transport
 *   3. Registers ListTools / CallTool handlers that forward over IPC
 *   4. Connects stdio so Claude Code's handshake succeeds quickly
 *
 * Bootstrap responsibility moves to the daemon. The client is small (~200
 * lines) so plugin updates are fast and the SEA-bundle for it is tiny
 * (no embedding model, no SurrealDB, no native bindings to pull in).
 */
// Wire runtime-downloaded ajv/ajv-formats into NODE_PATH BEFORE importing the
// MCP SDK, so the SDK's dynamic require("ajv/dist/runtime/...") calls resolve
// when running under SEA (where there's no adjacent node_modules). No-op
// in dev tree / npm-ci'd installs since the cache dir doesn't exist there.
import { setupRuntimeNodePath } from "../shared/node-path.js";
setupRuntimeNodePath();
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema, } from "@modelcontextprotocol/sdk/types.js";
import { IpcClient } from "./ipc-client.js";
import { ensureDaemon } from "./daemon-spawn.js";
import { MCP_TO_IPC_METHOD, toolsForSession, toolAllowedForSession, isDrainSession, DRAIN_SCOPE_REFUSAL } from "../shared/tool-defs.js";
import { log } from "../engine/log.js";
import { errorMessage } from "../engine/errors.js";
import { nodeFloorWarning } from "../shared/node-floor.js";
const CLIENT_VERSION = "0.9.3";
let ipc = null;
/** In-flight connect promise — concurrent callers share it so we never
 *  fire two daemon-spawn attempts in parallel (the lock-contention bug
 *  c3fb591 documented). The cache clears on success or failure. */
let ipcInFlight = null;
/** Track our session ID so every IPC call carries it — daemon's session map
 *  is keyed on this.
 *
 *  ipc-types.ts states the contract: "Every RPC carries the originating Claude
 *  Code session id". Until v0.8.5 this invented `mcp-client-${pid}` instead,
 *  which meant the daemon held TWO SessionStates per conversation in two
 *  disjoint id spaces — the hook path keyed on Claude Code's UUID, the tool
 *  path on our pid — and anything written under one identity was invisible to
 *  the other. That silently broke tier-1 core-memory scoping (rows written by
 *  the core_memory tool could never match the session rendering context) and
 *  `injectedSections` invalidation (it cleared the cache on the session that
 *  does not build the prompt). It also reset the per-session tier-0 write cap
 *  whenever the relay restarted mid-conversation.
 *
 *  Claude Code exports the real id as CLAUDE_CODE_SESSION_ID (verified present
 *  on live relay processes, distinct per conversation, stable across the
 *  conversation). Prefer it.
 *
 *  Precedence is deliberate:
 *   - LAQRUMCODE_SESSION_ID first: an explicit pin must always win.
 *     daemon/auto-drain.ts sets it to a fresh UUID specifically to isolate a
 *     spawned drain agent from its parent; inheriting CLAUDE_CODE_SESSION_ID
 *     would undo that.
 *   - CLAUDE_CODE_SESSION_ID second: the contract's intended value.
 *   - pid last: unchanged behaviour for non-Claude-Code MCP hosts, where
 *     neither variable exists.
 *
 *  Note CLAUDE_CODE_CHILD_SESSION is a boolean flag ("1"), not a rival id — a
 *  subagent still reports its parent conversation, which is the attribution we
 *  want. */
export function resolveSessionId(env = process.env, pid = process.pid) {
    return env.LAQRUMCODE_SESSION_ID
        || env.CLAUDE_CODE_SESSION_ID
        || `mcp-client-${pid}`;
}
const SESSION_ID = resolveSessionId();
/** Decide what to do given a version-mismatch outcome from meta.requestSupersede.
 *  Pure function so the policy is testable without real socket setup. */
export function decideOrphanAction(activeClients) {
    if (activeClients === undefined)
        return "abstain";
    if (activeClients > 1)
        return "wait";
    return "recycle";
}
/**
 * Test-only exports. Not part of the public API.
 * @internal
 */
export const __testing = {
    compareSemver: (a, b) => compareSemver(a, b),
};
function compareSemver(a, b) {
    const pa = a.split(".").map((s) => Number(s) || 0);
    const pb = b.split(".").map((s) => Number(s) || 0);
    const n = Math.max(pa.length, pb.length);
    for (let i = 0; i < n; i++) {
        const av = pa[i] ?? 0;
        const bv = pb[i] ?? 0;
        if (av !== bv)
            return av - bv;
    }
    return 0;
}
async function connectAndHandshake() {
    const { socketPath, tcpHost, tcpPort, spawned } = await ensureDaemon({
        log: { info: log.info, warn: log.warn, error: log.error },
    });
    // In TCP mode (Windows / LAQRUMCODE_DAEMON_TRANSPORT=tcp) ensureDaemon returns
    // {tcpHost,tcpPort}; pass socketPath:null so IpcClient connects over TCP.
    // Otherwise connect over the Unix socket.
    const where = tcpPort !== undefined ? `TCP ${tcpHost}:${tcpPort}` : socketPath;
    log.info(`[mcp-client] daemon ${spawned ? "spawned" : "found"} at ${where}`);
    const client = tcpPort !== undefined
        ? new IpcClient({ socketPath: null, tcpHost, tcpPort, log: { info: log.info, warn: log.warn, error: log.error } })
        : new IpcClient({ socketPath, log: { info: log.info, warn: log.warn, error: log.error } });
    await client.connect();
    const handshake = await client.handshake({
        pid: process.pid,
        version: CLIENT_VERSION,
        sessionId: SESSION_ID,
    });
    // Version-mismatch policy (the user's framing: "if a user has multiple
    // sessions open some might be versions behind doesn't mean we should
    // kill/respawn it UNLESS ITS ORPHANED"):
    //
    //   client > daemon → call meta.requestSupersede(clientVersion). Daemon
    //                     flags itself for exit when its LAST attached client
    //                     disconnects. This client KEEPS USING the current
    //                     daemon — older sibling sessions stay intact, the
    //                     code refresh happens at the natural disconnect
    //                     boundary on next spawn.
    //
    //                     Bootstrap gap: pre-0.7.22 daemons don't know
    //                     meta.requestSupersede. When that throws, we fall
    //                     back to checking meta.health.activeClients — if
    //                     we're the only attached client (orphan), call
    //                     meta.shutdown directly and respawn. If siblings
    //                     are attached, defer to manual recycle and continue
    //                     with stale daemon (architectural invariant: never
    //                     disrupt other sessions to refresh code).
    //   client < daemon → forward-compat: just continue. Older clients work
    //                     against newer daemons; IPC is additive.
    //   equal           → unreachable in this branch; nothing to do.
    if (handshake.daemonVersion && handshake.daemonVersion !== CLIENT_VERSION) {
        const cmp = compareSemver(CLIENT_VERSION, handshake.daemonVersion);
        if (cmp > 0) {
            log.warn(`[mcp-client] client v${CLIENT_VERSION} > daemon v${handshake.daemonVersion} — flagging daemon to supersede after last attached client disconnects`);
            let supersedeAccepted = false;
            try {
                const resp = await client.call("meta.requestSupersede", { clientVersion: CLIENT_VERSION });
                supersedeAccepted = !!resp?.accepted;
                if (supersedeAccepted) {
                    log.info(`[mcp-client] supersede flag accepted (${resp.attachedClients} attached); daemon will exit when all disconnect`);
                }
                else {
                    log.warn(`[mcp-client] supersede flag declined by daemon`);
                }
            }
            catch (e) {
                // @deprecated pre-0.7.22 fallback. Daemons before 0.7.22 don't know
                // meta.requestSupersede. Fall back to the "orphan check + direct
                // recycle" path — supported by every daemon since 0.7.0 (meta.health
                // and meta.shutdown have been there from the start). Retained for
                // backward compat with very old running daemons; very unlikely in
                // practice this many versions later.
                log.warn(`[mcp-client] meta.requestSupersede unavailable on this daemon (${errorMessage(e)}); checking orphan status for direct recycle`);
                const recycled = await tryOrphanRecycle(client, socketPath, handshake.daemonVersion);
                if (recycled)
                    return recycled;
            }
        }
        else {
            log.warn(`[mcp-client] client v${CLIENT_VERSION} < daemon v${handshake.daemonVersion} — using newer daemon (forward-compat)`);
        }
    }
    return client;
}
/** Fallback used when meta.requestSupersede isn't supported by the running
 *  daemon. Reads activeClients from meta.health; if we're the only attached
 *  client, sends meta.shutdown, waits for socket cleanup, and re-spawns a
 *  fresh daemon via ensureDaemon. Returns the new IpcClient on success, or
 *  null when we left the daemon alone (siblings attached, or any safety
 *  check failed). Never throws — degrades to "keep using stale daemon" on
 *  any failure path. */
async function tryOrphanRecycle(client, socketPath, daemonVersion) {
    let activeClients;
    try {
        const health = await client.call("meta.health", {});
        activeClients = health?.stats?.activeClients;
    }
    catch (e) {
        log.error(`[mcp-client] meta.health failed during orphan check (${errorMessage(e)}); leaving stale daemon in place`);
        return null;
    }
    const action = decideOrphanAction(activeClients);
    if (action === "abstain") {
        log.warn(`[mcp-client] daemon didn't report activeClients in meta.health; leaving stale daemon in place`);
        return null;
    }
    if (action === "wait") {
        log.warn(`[mcp-client] ${activeClients} clients attached to v${daemonVersion} daemon — sibling sessions present, deferring code refresh until they disconnect`);
        return null;
    }
    // action === "recycle": we are the only client. Daemon is orphaned in the
    // architectural sense — safe to recycle without disrupting anyone.
    log.info(`[mcp-client] no sibling clients attached; recycling stale v${daemonVersion} daemon to load v${CLIENT_VERSION} code`);
    try {
        await client.call("meta.shutdown", {});
    }
    catch {
        // Daemon may exit before responding — that's fine, we're trying to kill it.
    }
    try {
        client.close();
    }
    catch { }
    // Wait for the old daemon to release its endpoint so ensureDaemon's
    // fast-path doesn't latch back onto the dying daemon. UDS: poll for the
    // socket FILE disappearing (graceful shutdown unlinks it). TCP: there is no
    // file to watch — the OS frees the loopback port on process exit, so give a
    // bounded grace delay before respawn. ensureDaemon's fast-path ping would
    // still reach the daemon if it lingers, which is harmless (we'd reuse it).
    if (client.isTcp) { // the transport this client reached the daemon over
        await new Promise(r => setTimeout(r, 1_000));
    }
    else {
        const { existsSync } = await import("node:fs");
        const deadline = Date.now() + 10_000;
        while (Date.now() < deadline) {
            if (!existsSync(socketPath))
                break;
            await new Promise(r => setTimeout(r, 100));
        }
    }
    const fresh = await ensureDaemon({
        log: { info: log.info, warn: log.warn, error: log.error },
    });
    const freshWhere = fresh.tcpPort !== undefined ? `TCP ${fresh.tcpHost}:${fresh.tcpPort}` : fresh.socketPath;
    log.info(`[mcp-client] post-recycle daemon ${fresh.spawned ? "spawned" : "found"} at ${freshWhere}`);
    const newClient = fresh.tcpPort !== undefined
        ? new IpcClient({ socketPath: null, tcpHost: fresh.tcpHost, tcpPort: fresh.tcpPort, log: { info: log.info, warn: log.warn, error: log.error } })
        : new IpcClient({ socketPath: fresh.socketPath, log: { info: log.info, warn: log.warn, error: log.error } });
    await newClient.connect();
    const h2 = await newClient.handshake();
    if (h2.daemonVersion !== CLIENT_VERSION) {
        log.warn(`[mcp-client] post-recycle daemon reports v${h2.daemonVersion}, expected v${CLIENT_VERSION}; continuing anyway`);
    }
    else {
        log.info(`[mcp-client] post-recycle daemon v${h2.daemonVersion} matches client; bootstrap complete`);
    }
    return newClient;
}
async function getOrConnectIpc() {
    if (ipc)
        return ipc;
    if (ipcInFlight)
        return ipcInFlight;
    ipcInFlight = (async () => {
        log.info(`[mcp-client] ensuring daemon is running...`);
        const client = await connectAndHandshake();
        ipc = client;
        return client;
    })().finally(() => { ipcInFlight = null; });
    return ipcInFlight;
}
/** 0.7.120: per-tool IPC timeouts for legitimately-long batch tools. They
 *  embed N items SERIALLY through the daemon's embed FIFO — on the CPU tier
 *  a large gem batch takes minutes, and the 30s default timed the CLIENT out
 *  while the daemon kept writing (founder report: "big gem batches fail";
 *  the writes are idempotency-sealed so retries don't duplicate, but the
 *  call still failed user-visibly). Explicit LAQRUMCODE_IPC_TIMEOUT_MS still
 *  governs everything not listed here. */
const TOOL_TIMEOUT_MS = {
    create_knowledge_gems: 300_000,
    commit_work_results: 300_000,
    supersede: 120_000,
};
/** The IPC params for one tool call. A drain relay says so: the daemon then
 *  holds the session to the one work item it launched it for, and refuses it
 *  outright if it did not launch it. */
function toolEnvelope(args) {
    return isDrainSession() ? { sessionId: SESSION_ID, args, drainSession: true } : { sessionId: SESSION_ID, args };
}
async function handleToolCall(toolName, args) {
    const ipcMethod = MCP_TO_IPC_METHOD[toolName];
    if (!ipcMethod) {
        return { content: [{ type: "text", text: `Unknown tool: ${toolName}` }] };
    }
    try {
        const client = await getOrConnectIpc();
        const result = await client.call(ipcMethod, toolEnvelope(args), TOOL_TIMEOUT_MS[toolName]);
        return result;
    }
    catch (e) {
        // e can be any thrown value, undefined included.
        const err = e;
        if (err?.code === -32002 /* IpcErrorCode.DAEMON_RESTARTING */ ||
            err?.code === -32001 /* IpcErrorCode.DAEMON_BOOTSTRAPPING */ ||
            err?.code === -32006 /* IpcErrorCode.UNAUTHORIZED */) {
            // One retry after re-establishing the connection. If the daemon was
            // mid-restart, this should land cleanly the second time. UNAUTHORIZED
            // (E2): a bare TCP reconnect can leave the new socket un-handshaked;
            // getOrConnectIpc()/connectAndHandshake below re-handshakes, re-authing it.
            log.warn(`[mcp-client] daemon transient error, reconnecting and retrying once: ${errorMessage(e)}`);
            // Jittered backoff before the reconnect. When one daemon exit rejects
            // in-flight calls across several concurrent sessions at once, a zero-delay
            // reconnect makes every relay re-handshake (and possibly re-spawn) in the
            // same instant — a thundering herd piling onto a cold daemon. ~0.1–0.6s of
            // jitter spreads them out without meaningfully slowing a lone reconnect.
            await new Promise((r) => setTimeout(r, 100 + Math.floor(Math.random() * 500)));
            ipc?.close();
            ipc = null;
            try {
                const client = await getOrConnectIpc();
                const result = await client.call(ipcMethod, toolEnvelope(args), TOOL_TIMEOUT_MS[toolName]);
                return result;
            }
            catch (retryErr) {
                return {
                    content: [{
                            type: "text",
                            text: `laqrumcode daemon unavailable after retry: ${errorMessage(retryErr)}`,
                        }],
                };
            }
        }
        return { content: [{ type: "text", text: `laqrumcode error: ${errorMessage(e)}` }] };
    }
}
async function shutdown() {
    log.info("[mcp-client] shutting down...");
    if (ipc) {
        try {
            ipc.close();
        }
        catch { }
        ipc = null;
    }
}
async function main() {
    const server = new Server({ name: "laqrumcode", version: CLIENT_VERSION }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
        // LAQ-SEC-015: a background extraction session is offered only the two
        // tools its job needs (see shared/tool-defs.ts).
        tools: toolsForSession(),
    }));
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
        const { name, arguments: args } = request.params;
        if (!toolAllowedForSession(name)) {
            log.warn(`refused out-of-scope tool call in a drain session: ${name}`);
            return { content: [{ type: "text", text: DRAIN_SCOPE_REFUSAL }], isError: true };
        }
        return handleToolCall(name, (args ?? {}));
    });
    // Same shutdown contract as mcp-server: SIGTERM/SIGINT trigger graceful close.
    // Daemon stays alive — the whole point of the split is daemon outlives client.
    // SIGHUP added so the client doesn't terminate uncleanly when its parent
    // shell exits (leaves stdio half-closed); we just close IPC and exit.
    process.on("SIGTERM", async () => { await shutdown(); process.exit(0); });
    process.on("SIGINT", async () => { await shutdown(); process.exit(0); });
    process.on("SIGHUP", async () => { await shutdown(); process.exit(0); });
    // K50: this relay is the user-facing process Claude Code talks to over stdio.
    // It has no top-level rejection net beyond main()'s catch, so a future
    // floating promise (e.g. a fire-and-forget IPC call, a background reconnect)
    // that rejects would print Node's default unhandledRejection warning and —
    // depending on Node's policy — could terminate the relay, killing the user's
    // MCP session mid-conversation. Mirror the daemon's handlers (daemon/index.ts):
    // log and CONTINUE. We do NOT exit — an isolated background rejection must not
    // take down the session; in-flight tool calls already reject via the IPC layer.
    process.on("uncaughtException", (err) => {
        log.error(`[mcp-client] uncaughtException — continuing: ${errorMessage(err)}`, err);
    });
    process.on("unhandledRejection", (reason) => {
        log.error(`[mcp-client] unhandledRejection — continuing:`, reason);
    });
    // Connect stdio FIRST — Claude Code's handshake window is short. Daemon
    // ensure runs in the background after handshake completes.
    const transport = new StdioServerTransport();
    await server.connect(transport);
    log.info(`[mcp-client] laqrumcode MCP client running on stdio (v${CLIENT_VERSION}, session=${SESSION_ID})`);
    const nodeWarning = nodeFloorWarning();
    if (nodeWarning)
        log.warn(`[mcp-client] ${nodeWarning}`);
    // Eagerly trigger daemon spawn in the background. Required so hook-proxy.cjs
    // can find the daemon's per-PID socket when SessionStart/UserPromptSubmit/
    // Stop hooks fire — those go through hook-proxy directly (NOT through MCP
    // RPC), so they need the per-PID HTTP socket the daemon opens during its
    // own startup. Without this eager call, hooks silently no-op until the
    // user happens to invoke a tool, which may never happen in a session.
    //
    // The in-flight promise cache in getOrConnectIpc() prevents the lock
    // contention bug 0.6.7 hit (background-eager + foreground-tool-call both
    // racing for the spawn lock). Now they share the same in-flight promise.
    getOrConnectIpc().catch((e) => {
        log.warn(`[mcp-client] background daemon connect failed (will retry on first tool call): ${errorMessage(e)}`);
    });
}
main().catch((err) => {
    log.error("[mcp-client] fatal:", err);
    process.exit(1);
});
