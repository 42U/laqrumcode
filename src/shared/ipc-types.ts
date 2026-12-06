import { homedir } from "node:os";
import { join } from "node:path";
/**
 * IPC contract between laqrumcode-daemon and laqrumcode-mcp (the per-Claude-Code
 * client). This file is the single source of truth for what RPC methods
 * exist, what they accept, and what they return.
 *
 * Architecture (v0.7.0+):
 *   laqrumcode-mcp (thin client, one per Claude Code session)
 *     └── stdio  ── Claude Code (MCP protocol)
 *     └── socket ── laqrumcode-daemon (JSON-RPC over Unix socket / TCP)
 *
 * The daemon owns SurrealStore, EmbeddingService, ACAN weights, hook handlers,
 * and tool handlers. Clients are stateless relays that translate Claude Code's
 * MCP RPC into our IPC RPC. Multiple clients (multiple Claude Code sessions)
 * connect to one daemon; the daemon serializes per-session state via the
 * sessionId carried on every call.
 *
 * Wire format: JSON-RPC 2.0. Methods are namespaced — `tool.<name>` for MCP
 * tool handlers, `hook.<name>` for Claude Code hook events, `meta.<name>`
 * for daemon-level operations.
 *
 * Versioning: bump PROTOCOL_VERSION on any breaking change. The daemon
 * advertises its supported version in `meta.handshake`; clients refuse to
 * proceed against incompatible daemons (forces daemon restart with new
 * binary on plugin update).
 */

/** Bumped on any breaking IPC change. Clients and daemons compare on connect. */
export const PROTOCOL_VERSION = 1;

/** The home directory the daemon's sockets go in: HOME, else USERPROFILE,
 *  else the account's home. The hook script (hooks/scripts/hook-proxy.cjs)
 *  looks in the same one. Never /tmp. */
export function resolveHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.HOME || env.USERPROFILE || homedir();
}

/** The daemon's IPC socket path (Linux, macOS): LAQRUMCODE_DAEMON_SOCKET, else
 *  `.laqrumcode-daemon.sock` in the home directory. The daemon binds it and
 *  its clients connect to it, and both judge whether it fits sun_path, so
 *  both build it here, as one string (path.join: a HOME ending in a slash
 *  gives the same path as one without). A single shared daemon socket
 *  replaces 0.6.x's per-PID `~/.laqrumcode-${pid}.sock` pattern. */
export function resolveDaemonSocketPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.LAQRUMCODE_DAEMON_SOCKET || join(resolveHomeDir(env), ".laqrumcode-daemon.sock");
}

/** The socket of a process's hook HTTP API: `.laqrumcode-<pid>.sock` in the
 *  home directory, where hook-proxy.cjs lists them. */
export function resolveHookSocketPath(pid: number, env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveHomeDir(env), `.laqrumcode-${pid}.sock`);
}

/** Default TCP fallback port (Windows or where Unix sockets are fragile).
 *  Loopback only. Override via LAQRUMCODE_DAEMON_PORT. */
export const DEFAULT_DAEMON_TCP_PORT = 18764;

/** Daemon PID file location. Written on daemon startup, removed on graceful
 *  shutdown. Used by clients to detect "daemon was running but crashed" vs
 *  "daemon never started." */
export const DAEMON_PID_FILE = ".laqrumcode/cache/daemon.pid";

/** Lock file held during daemon spawn. Prevents two clients from racing to
 *  fork two daemons simultaneously. */
export const DAEMON_SPAWN_LOCK = ".laqrumcode/cache/daemon.spawn.lock";

// ── Common envelope shapes ────────────────────────────────────────────────

/** Every RPC carries the originating Claude Code session id so the daemon
 *  can route per-session state (SessionState in its in-memory map). */
export interface IpcEnvelope {
  sessionId: string;
}

/** Standard error codes the daemon may return. Clients translate these into
 *  appropriate MCP responses or retry/restart behavior. */
export const enum IpcErrorCode {
  /** Daemon is mid-bootstrap, downloading deps. Client should retry with backoff. */
  DAEMON_BOOTSTRAPPING = -32001,
  /** Daemon died and is restarting. Client should reconnect after backoff. */
  DAEMON_RESTARTING = -32002,
  /** Tool/hook handler raised — daemon couldn't process. Treated as user-visible. */
  HANDLER_ERROR = -32003,
  /** Protocol version mismatch — client should refuse to talk to this daemon. */
  PROTOCOL_VERSION_MISMATCH = -32004,
  /** Session id not registered with daemon (race during reconnect). Client should re-register. */
  UNKNOWN_SESSION = -32005,
  /** TCP socket issued a non-meta method before a successful meta.handshake
   *  (E2 per-socket auth gate). Client should reconnect + re-handshake then
   *  retry — connectAndHandshake re-handshakes, so this self-heals after a bare
   *  TCP reconnect that dropped the authed socket. */
  UNAUTHORIZED = -32006,
  /** LAQ-SEC-010: the process answering on the daemon's TCP port did not
   *  prove it holds this user's daemon token (wrong/missing proof, or it does
   *  not implement meta.challenge). NOT retryable as a transient: the client
   *  must not send it a token or any tool traffic. */
  DAEMON_UNTRUSTED = -32007,
}

/** Generic tool/hook payload — keys are the args the existing handlers accept.
 *  Kept loose to mirror the existing handler signatures; tightening this
 *  to per-method types is a stretch goal. */
export type IpcPayload = Record<string, unknown>;

// ── Method namespace ──────────────────────────────────────────────────────

/** Every registered IPC method. Used by the daemon's dispatcher and the
 *  client's stub library. Adding a method requires:
 *    1. Add the literal here
 *    2. Implement the handler in `src/daemon/handlers.ts`
 *    3. Add a typed wrapper in `src/mcp-client/rpc-stub.ts`
 *  All three live in the same repo, so type errors flag missing wiring. */
export const IPC_METHODS = [
  // ── Meta operations ─────────────────────────────────────────────
  /** Returns daemon version, protocol version, uptime, healthy?. Always succeeds if socket connects. */
  "meta.handshake",
  /** LAQ-SEC-010: mutual-auth challenge (TCP transport). Pre-auth. */
  "meta.challenge",
  /** Liveness probe — returns {ok: true} if daemon's event loop is responsive. */
  "meta.health",
  /** Drain in-flight requests, close DB cleanly, exit. Used by `laqrumcode-daemon stop`. */
  "meta.shutdown",
  /** Flag the daemon to exit when the last attached client disconnects.
   *  Used by mcp-clients newer than the running daemon to schedule a code
   *  refresh without killing in-flight sessions on older clients. */
  "meta.requestSupersede",

  // ── MCP tool handlers (mirror src/tools/*.ts) ──────────────────
  "tool.recall",
  "tool.coreMemory",
  "tool.introspect",
  "tool.fetchPendingWork",
  "tool.commitWorkResults",
  "tool.createKnowledgeGems",
  "tool.memoryHealth",
  "tool.linkHierarchy",
  "tool.supersede",
  "tool.restoreSuperseded",
  "tool.recordRetrievalFeedback",
  "tool.recordFinding",
  "tool.clusterScan",
  "tool.whatIsMissing",
  "tool.createSkill",
  "tool.getSkillBody",
  "tool.updateSkill",

  // ── Claude Code hook handlers (mirror src/hook-handlers/*.ts) ──
  "hook.sessionStart",
  "hook.userPromptSubmit",
  "hook.preToolUse",
  "hook.postToolUse",
  "hook.stop",
  "hook.preCompact",
  "hook.postCompact",
  "hook.sessionEnd",
  "hook.taskCreated",
  "hook.subagentStop",
] as const;

export type IpcMethod = typeof IPC_METHODS[number];

/** Type-safety helper: narrows arbitrary strings to known method names at
 *  the dispatcher boundary. Returns null for unknown methods (daemon then
 *  responds with JSON-RPC's standard "Method not found" error -32601). */
export function isKnownMethod(name: string): name is IpcMethod {
  return (IPC_METHODS as readonly string[]).includes(name);
}

// ── Method-specific shapes ────────────────────────────────────────────────

export interface ClientInfo {
  /** OS pid of the mcp-client process (process.pid in Node). */
  pid: number;
  /** mcp-client semver (e.g. "0.7.9"). Lets daemon log who's attached. */
  version: string;
  /** Claude Code session id the client is serving (or its self-assigned id). */
  sessionId: string;
  /** epoch ms when this socket connected. Set daemon-side at registration. */
  attachedAt?: number;
}

export interface MetaHandshakeResponse {
  daemonVersion: string;       // e.g. "0.7.0" — laqrumcode package version
  protocolVersion: number;     // PROTOCOL_VERSION
  startedAt: number;           // epoch ms when daemon began listening
  bootstrapPhase:              // mirrors mcp-server's lifecycle phases
    | "starting"
    | "npm-install"
    | "downloading-surreal"
    | "downloading-model"
    | "starting-surreal"
    | "connecting-store"
    | "loading-embeddings"
    | "ready"
    | "failed";
  bootstrapError: { message: string; stack?: string } | null;
}

export interface MetaHealthResponse {
  ok: true;
  /** Counts of recent client connections, in-flight RPCs — surfaced for ops. */
  stats?: {
    activeClients: number;
    activeSessions: number;
    rpcsServedTotal: number;
    rpcsInFlight: number;
    /** Per-client identity (0.7.9+ daemons). One entry per attached socket
     *  that completed handshake with clientInfo. Anonymous sockets (pre-0.7.9
     *  clients that didn't send identity — @deprecated fallback, retained for
     *  backward compat) are still counted in activeClients but absent from
     *  this list. Used by orphan-recycle to distinguish "I'm the only attached
     *  client" from "I'm the only attached client with identity, but there
     *  could be anonymous siblings". */
    clients?: ClientInfo[];
    /** Reranker subsystem status (0.7.22+). True when bge-reranker-v2-m3
     *  cross-encoder is loaded and recall pipeline runs the rerank stage.
     *  False = recall falls back to WMR/ACAN-only scoring (model missing
     *  or LAQRUMCODE_RERANKER_DISABLED=1). Lets callers verify the 98.2% R@5
     *  retrieve-then-rerank pipeline is actually live. */
    rerankerActive?: boolean;
  };
}

/** Tool / hook calls — both share the same envelope at the wire level. The
 *  daemon dispatches by method name to the right handler. */
export interface ToolOrHookRequest extends IpcEnvelope {
  args: IpcPayload;
  /** Set by a relay running with LAQRUMCODE_DRAIN_SESSION=1 (an auto-drain
   *  extractor). The daemon refuses such a session unless it launched it
   *  itself (engine/drain-registry.ts). Additive: older relays omit it. */
  drainSession?: boolean;
}

/** JSON-RPC framing notes (informational — actual framing handled by transport):
 *
 *  Request:  {"jsonrpc":"2.0", "id":N, "method":"tool.recall", "params":{sessionId, args}}
 *  Response: {"jsonrpc":"2.0", "id":N, "result":{content:[...]} }
 *  Error:    {"jsonrpc":"2.0", "id":N, "error":{code,message,data}}
 *
 *  Transport: line-delimited JSON over Unix socket / TCP (one JSON object per
 *  line). Simpler than length-prefixed; avoids needing a streaming parser.
 *  Each side flushes after \n.
 */

/** LAQ-SEC-010: result of `meta.challenge` — the daemon's half of the mutual
 *  authentication on the TCP transport. `authRequired:false` is what a
 *  UDS-only daemon (no token) answers; a TCP client must treat that as
 *  UNTRUSTED, since a genuine TCP-bound daemon always holds a token. */
export interface MetaChallengeResponse {
  authRequired: boolean;
  /** Daemon-chosen nonce the client must fold into its handshake proof. */
  serverNonce?: string;
  /** hex HMAC-SHA256(token, daemon-proof label, clientNonce, serverNonce, port). */
  proof?: string;
}
