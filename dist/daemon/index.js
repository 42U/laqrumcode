/**
 * laqrumcode-daemon entry point.
 *
 * Long-lived background process spawned by the first laqrumcode-mcp client
 * that doesn't find an existing daemon. Owns SurrealStore, EmbeddingService,
 * ACAN weights, hook event queue, and all tool/hook handlers. Outlives any
 * individual Claude Code session — plugin updates restart only the thin
 * client, never this daemon (unless the binary itself changed).
 *
 * Lifecycle:
 *   1. Acquire spawn lock (prevents two clients from racing to fork two daemons).
 *   2. Verify no other daemon is alive (PID file + ping).
 *   3. Run bootstrap — provision SurrealDB binary + child, BGE-M3 model,
 *      node-llama-cpp native binding. Same logic as 0.6.x mcp-server but
 *      hosted in the daemon process.
 *   4. Initialize SurrealStore + EmbeddingService.
 *   5. Register IPC handlers for every method in IPC_METHODS.
 *   6. Open IPC socket(s). Write PID file. Drop spawn lock.
 *   7. Serve requests until SIGTERM or `meta.shutdown`.
 *
 * Handlers in this initial scaffold are stubs — meta.handshake works,
 * everything else returns a "not yet implemented" error. Subsequent
 * commits migrate tool/hook handlers from the legacy mcp-server.ts.
 */
import { writeFileSync, unlinkSync, existsSync, readFileSync, mkdirSync, readdirSync, rmSync, openSync, writeSync, closeSync, statSync, constants as fsConstants } from "node:fs";
import { join, dirname } from "node:path";
import { homedir, platform } from "node:os";
import { randomBytes } from "node:crypto";
import { applyGpuPin } from "./gpu-pin.js";
import { daemonListenPlan, resolveDaemonTokenPath, readDaemonToken } from "../mcp-client/daemon-spawn.js";
import { DaemonAuth } from "./mutual-auth.js";
import { ensureEdgeIndexes } from "../engine/edge-indexes.js";
import { runBootstrapMaintenance } from "../engine/maintenance.js";
import { PROTOCOL_VERSION, resolveHomeDir, resolveHookSocketPath, DAEMON_PID_FILE, } from "../shared/ipc-types.js";
import { DaemonServer, TcpPortInUseError } from "./server.js";
import { log, trimInheritedLogIfOversized, LOG_ROTATE_CAP_BYTES } from "../engine/log.js";
import { errorMessage } from "../engine/errors.js";
import { parsePluginConfig } from "../engine/config.js";
import { bootstrap, resolvePluginDir, shutdownManagedSurreal, standDownSurrealSupervisor, assertSurrealTargetCredential } from "../engine/bootstrap.js";
import { SurrealStore, STORE_CLOSE_TIMEOUT_MS } from "../engine/surreal.js";
import { EmbeddingService } from "../engine/embeddings.js";
import { GlobalPluginState } from "../engine/state.js";
import { handleIntrospect } from "../tools/introspect.js";
import { handleRecall } from "../tools/recall.js";
import { handleCoreMemory } from "../tools/core-memory.js";
import { handleFetchPendingWork, handleCommitWorkResults, handleCreateKnowledgeGems, } from "../tools/pending-work.js";
import { handleMemoryHealth } from "../tools/memory-health.js";
import { handleLinkHierarchy } from "../tools/link-hierarchy.js";
import { handleSupersede } from "../tools/supersede.js";
import { handleRestoreSuperseded } from "../tools/restore-superseded.js";
import { handleRecordRetrievalFeedback } from "../tools/record-retrieval-feedback.js";
import { handleRecordFinding } from "../tools/record-finding.js";
import { handleClusterScan } from "../tools/cluster-scan.js";
import { handleWhatIsMissing } from "../tools/what-is-missing.js";
import { handleCreateSkill } from "../tools/create-skill.js";
import { handleGetSkillBody } from "../tools/get-skill-body.js";
import { handleUpdateSkill } from "../tools/update-skill.js";
import { handleSessionStart, makeSessionStartPartHandler } from "../hook-handlers/session-start.js";
import { EXTRA_PARTS } from "../engine/hook-parts.js";
import { handleSessionEnd } from "../hook-handlers/session-end.js";
import { handleUserPromptSubmit, makeUserPromptPartHandler } from "../hook-handlers/user-prompt-submit.js";
import { handlePreToolUse } from "../hook-handlers/pre-tool-use.js";
import { handlePostToolUse } from "../hook-handlers/post-tool-use.js";
import { handleStop } from "../hook-handlers/stop.js";
import { handlePreCompact } from "../hook-handlers/pre-compact.js";
import { handlePostCompact } from "../hook-handlers/post-compact.js";
import { handleTaskCreated, handleSubagentStop } from "../hook-handlers/subagent.js";
import { ensureSessionProject } from "../engine/project-identity.js";
import { startHttpApi, stopHttpApi, registerHookHandler } from "../http-api.js";
import { startDrainScheduler, stopDrainScheduler, resolveDrainMaxDaily, resolveDrainItemsPerRun, resolveDrainItemTimeoutMs, DRAIN_SHUTDOWN_KILL_GRACE_MS } from "./auto-drain.js";
import { runGracefulExit } from "./graceful-exit.js";
import { checkDrainToolAccess } from "../engine/drain-registry.js";
import { runGuardedTool } from "../engine/write-guard.js";
import { configureReranker, disposeReranker, initReranker, isRerankerActive } from "../engine/graph-context.js";
import { disposeSharedLlama } from "../engine/llama-loader.js";
import { nodeFloorWarning } from "../shared/node-floor.js";
import { detectResourceProfile } from "../engine/resource-tier.js";
import { registerRetrievalQualityCleanup } from "../engine/retrieval-quality.js";
/** Daemon version reported via meta.handshake. Read from package.json at
 *  runtime (dev), or injected by esbuild --define at bundle time (SEA). */
const DAEMON_VERSION = (() => {
    // @ts-expect-error — replaced by esbuild --define at bundle time
    try {
        if (typeof __LAQRUMCODE_VERSION__ === "string")
            return __LAQRUMCODE_VERSION__;
    }
    catch { }
    try {
        const pkgPath = join(resolvePluginDir(), "package.json");
        const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
        if (typeof pkg.version === "string")
            return pkg.version;
    }
    catch { }
    return "0.0.0";
})();
/** Lex-compare dotted versions ("0.7.5" vs "0.7.22"). Returns negative/0/positive
 *  the way Array.sort expects. Skips a full semver dep — laqrumcode's versions
 *  are always plain MAJOR.MINOR.PATCH, no prereleases on the daemon channel. */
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
let bootstrapPhase = "starting";
let bootstrapError = null;
const startedAt = Date.now();
/** Module-level state — once initialized, every IPC handler closes over this.
 *  Mirrors mcp-server.ts's globalState pattern but lives in the daemon now. */
let globalState = null;
/** R13: module-level handle to the JSON-RPC server, set in main(). The
 *  stale-session reaper (armed in initializeStack, a module-level fn that can't
 *  see main()'s local `server`) reads server.attachedSessionIds() so it never
 *  reaps a session whose client socket is still attached. */
let daemonServer = null;
/** K1: periodic stale-session reaper. reapStaleSessions() existed but had ZERO
 *  callers — the daemon's sessions Map was only ever pruned by the SessionEnd
 *  hook's removeSession(), so any session whose SessionEnd never fired (crashed
 *  client, killed tab, drain subprocess) leaked forever. On a long-lived
 *  per-host daemon that is an unbounded-growth → OOM path. This interval reaps
 *  idle sessions on a cadence; the hard size cap in GlobalPluginState is the
 *  backstop. Unref'd so it never keeps the event loop alive past idle-reap.
 *  Cleared in gracefulCleanup. */
let sessionReaperTimer = null;
/** Soak finding 4: daemon.log is rotated only when a daemon is spawned, and the
 *  daemon writes to it through its inherited stdout/stderr — so a daemon that
 *  stays up for weeks grew it without limit. Hourly size check (copy to .1,
 *  truncate in place; see trimInheritedLogIfOversized). Unref'd; cleared in
 *  gracefulCleanup. */
const DAEMON_LOG_CHECK_INTERVAL_MS = 60 * 60_000;
let daemonLogTrimTimer = null;
/** 0.8.7: called by SurrealStore's wedge escalation (either store — a process
 *  wedge poisons every store in it). main() re-arms this to route through
 *  gracefulCleanup once that exists; the pre-arm fallback hard-exits so even
 *  a boot-time escalation yields a clean respawn from the spawn guard instead
 *  of a wedged survivor. */
let wedgeExitHandler = (reason) => {
    log.error(`[daemon] ${reason} — exiting (graceful path not armed yet)`);
    try {
        removeOwnPidFile();
    }
    catch { /* best-effort */ }
    try {
        removeOwnTokenFile();
    }
    catch { /* best-effort */ }
    process.exit(1);
};
/** How often the stale-session reaper sweeps. 10 min is well below the default
 *  2h stale threshold in reapStaleSessions, so a leaked session is reclaimed
 *  within a couple of hours without adding measurable load. */
const SESSION_REAP_INTERVAL_MS = 10 * 60_000;
// GPU/CPU selection — resolved at module load, BEFORE detectResourceProfile()
// (which reads LAQRUMCODE_NO_GPU) and before any CUDA init. Opt-in, no-op by
// default. A device value pins CUDA_VISIBLE_DEVICES; a CPU sentinel
// ('cpu'/'none'/'off') sets LAQRUMCODE_NO_GPU=1 → gpu:false. See gpu-pin.ts.
const gpuPin = applyGpuPin();
const resourceProfile = detectResourceProfile();
function setBootstrapPhase(p, err) {
    bootstrapPhase = p;
    if (p === "failed" && err) {
        bootstrapError = { message: err.message, stack: err.stack };
    }
}
function pruneStalePluginCache() {
    const cacheBase = join(homedir(), ".claude", "plugins", "cache", "laqrumcode-marketplace", "laqrumcode");
    if (!existsSync(cacheBase))
        return;
    try {
        const entries = readdirSync(cacheBase, { withFileTypes: true });
        const stale = entries.filter(e => e.isDirectory() && e.name !== DAEMON_VERSION);
        if (stale.length === 0)
            return;
        for (const dir of stale) {
            const full = join(cacheBase, dir.name);
            try {
                rmSync(full, { recursive: true, force: true });
                log.info(`[daemon] pruned stale plugin cache: ${dir.name}`);
            }
            catch (e) {
                log.warn(`[daemon] failed to prune ${dir.name}: ${errorMessage(e)}`);
            }
        }
        log.info(`[daemon] pruned ${stale.length} stale version(s) from plugin cache, kept ${DAEMON_VERSION}`);
    }
    catch (e) {
        log.warn(`[daemon] plugin cache prune failed: ${errorMessage(e)}`);
    }
}
/** Initialize the daemon's state stack — bootstrap, SurrealStore, EmbeddingService,
 *  GlobalPluginState. Equivalent to mcp-server.ts:initialize() but hosted in the
 *  daemon process so all clients share one copy of these heavy resources.
 *
 *  Failures degrade rather than abort: a failed bootstrap leaves the daemon up
 *  but tool handlers return errors via globalState being null, just like mcp-server
 *  did. The user-facing surfacing happens through MetaHandshakeResponse's
 *  bootstrapPhase + bootstrapError fields. */
async function initializeStack(getActiveClientCount) {
    log.info("[daemon] initializing laqrumcode stack...");
    setBootstrapPhase("starting");
    const config = parsePluginConfig();
    log.info(`[daemon] resource tier: ${resourceProfile.tier} ` +
        `(ram=${resourceProfile.totalRamMb}MB, cpus=${resourceProfile.cpuCount}, ` +
        `gpu=${resourceProfile.llamaGpu}, threads=${resourceProfile.llamaMaxThreads})`);
    if (config.surreal.user === "root" && config.surreal.pass === "root" && !config.surreal.credsExplicit) {
        log.warn("[daemon] no explicit SurrealDB credentials configured — bootstrap will " +
            "prefer the managed cred file (~/.laqrumcode/surreal-cred.json) and fall " +
            "back to legacy root:root only as a last resort. Set SURREAL_USER and " +
            "SURREAL_PASS to pin auth explicitly.");
    }
    if (process.env.LAQRUMCODE_SKIP_BOOTSTRAP !== "1") {
        setBootstrapPhase("npm-install");
        try {
            const result = await bootstrap({
                pluginDir: resolvePluginDir(),
                cacheDir: config.paths.cacheDir,
                dataDir: config.paths.dataDir,
                modelPath: config.embedding.modelPath,
                rerankerModelPath: config.reranker.modelPath,
                rerankerEnabled: config.reranker.enabled,
                surrealBinPathOverride: config.paths.surrealBinPath,
                surrealUrlOverride: process.env.SURREAL_URL,
                surrealUser: config.surreal.user,
                surrealPass: config.surreal.pass,
                surrealCredsExplicit: config.surreal.credsExplicit,
            });
            if (result.surrealServer.managed || result.surrealServer.url) {
                // Bootstrap may have detected an existing laqrumcode SurrealDB on a
                // legacy port (8000/8042) and returned its URL. Either way, point
                // the store at whatever bootstrap chose.
                config.surreal.url = result.surrealServer.url;
                // Phase 2: bootstrap also resolves which credential to use for the
                // chosen target — the GENERATED per-user cred for a managed instance,
                // or the CONFIGURED creds (root / SURREAL_USER) for an external one.
                // Adopt them so SurrealStore connects with the right secret. External
                // / SURREAL_URL targets get back exactly config.surreal.user/pass, so
                // this assignment is a no-op for them (auth path unchanged).
                if (result.surrealServer.user) {
                    config.surreal.user = result.surrealServer.user;
                }
                if (result.surrealServer.pass) {
                    config.surreal.pass = result.surrealServer.pass;
                }
            }
            log.info(`[bootstrap] complete in ${result.totalDurationMs}ms ` +
                `(npm=${result.npmInstall.ran ? "ran" : "skip"}, ` +
                `surreal=${result.surrealBinary.provisioned ? "downloaded" : "cached"}, ` +
                `llama=${result.nodeLlamaCpp.mainPath ? (result.nodeLlamaCpp.provisioned ? "downloaded" : "cached") : "via-npm"}, ` +
                `model=${result.embeddingModel.provisioned ? "downloaded" : "cached"})`);
        }
        catch (err) {
            log.error("[bootstrap] failed — daemon entering degraded mode:", err);
            setBootstrapPhase("failed", err instanceof Error ? err : new Error(String(err)));
            return; // No point setting up store/embeddings if bootstrap exploded.
        }
    }
    else {
        log.info("[bootstrap] skipped (LAQRUMCODE_SKIP_BOOTSTRAP=1)");
    }
    // LAQ-SEC-018: also enforced here, so skipping bootstrap cannot send the
    // default credential to a database on another host.
    try {
        assertSurrealTargetCredential(config.surreal.url, config.surreal.credsExplicit === true, config.surreal.pass);
    }
    catch (err) {
        log.error("[daemon] refusing to connect — daemon entering degraded mode:", err);
        setBootstrapPhase("failed", err instanceof Error ? err : new Error(String(err)));
        return;
    }
    const store = new SurrealStore(config.surreal);
    // 0.8.7: when the connection-level self-heal proves futile (2026-08-02
    // incident: two days of reconnect-"success" + query-death), replace the
    // process instead of orbiting.
    store.setIrrecoverableWedgeHandler((info) => wedgeExitHandler(info));
    const embeddings = new EmbeddingService(config.embedding, resourceProfile);
    globalState = new GlobalPluginState(config, store, embeddings);
    // Only an explicit pin. The daemon's own cwd is NOT a workspace: it is shared
    // by every session on the host (each session's real directory arrives in its
    // hook payload and is kept on SessionState.cwd).
    globalState.workspaceDir = process.env.LAQRUMCODE_PROJECT_DIR || undefined;
    // Wire session-removed cleanup so per-session staged retrieval entries
    // (now keyed by sessionId after the Map refactor) get purged when a
    // session ends. Without this, the module-scoped Map would leak entries
    // indefinitely as new sessions arrive.
    registerRetrievalQualityCleanup(globalState);
    // K1: arm the periodic stale-session reaper. Without this, reapStaleSessions
    // was dead code and the sessions Map only shrank via SessionEnd — a client
    // whose SessionEnd never fired leaked its SessionState (and any module-scoped
    // session-keyed entries) forever. Idempotent guard so a duplicate
    // initializeStack (shouldn't happen, but cheap) doesn't double-arm. Unref'd
    // so it never blocks the daemon's idle-reap exit.
    if (!sessionReaperTimer) {
        sessionReaperTimer = setInterval(() => {
            try {
                // R13: pass an attachment-aware predicate so a session whose client
                // socket is still attached is never reaped. (Since 0.9.4 the reaper
                // counts from a session's last hook, not from the start of its turn,
                // so a long agentic turn no longer looks stale; this guard is for a
                // session not heard from for that long whose client is still there.)
                // The in-progress-turn guard (active subagents / pending tool args)
                // lives inside reapStaleSessions itself. If the server isn't up yet the
                // predicate is omitted (degrades to the prior age-only behavior).
                const attached = daemonServer?.attachedSessionIds();
                const isLive = attached ? (sid) => attached.has(sid) : undefined;
                const reaped = globalState?.reapStaleSessions(undefined, isLive) ?? 0;
                if (reaped > 0)
                    log.info(`[daemon] stale-session reaper: reaped ${reaped} idle session(s), ${globalState?.sessionCount ?? 0} remaining`);
            }
            catch (e) {
                log.warn(`[daemon] stale-session reaper threw: ${errorMessage(e)}`);
            }
        }, SESSION_REAP_INTERVAL_MS);
        sessionReaperTimer.unref?.();
        log.info(`[daemon] stale-session reaper armed (every ${Math.round(SESSION_REAP_INTERVAL_MS / 60_000)}min)`);
    }
    if (!daemonLogTrimTimer) {
        const daemonLogPath = join(config.paths.cacheDir, "daemon.log");
        daemonLogTrimTimer = setInterval(() => {
            if (trimInheritedLogIfOversized(daemonLogPath)) {
                log.warn(`[daemon] daemon.log exceeded ${Math.round(LOG_ROTATE_CAP_BYTES / 1_048_576)}MB — copied to daemon.log.1 and truncated`);
            }
        }, DAEMON_LOG_CHECK_INTERVAL_MS);
        daemonLogTrimTimer.unref?.();
    }
    // Start auto-drain scheduler EARLY — before any `await store.initialize()`
    // or `await embeddings.initialize()` so the periodic timer arms even when
    // a downstream init step hangs or takes a long time. The scheduler only
    // needs globalState + config.paths.cacheDir; the actual spawn check reads
    // `state.store.isAvailable()` inside getPendingCount, so if store isn't
    // ready yet, the first spawn attempts return `queue=0` until store is
    // ready — which is fine. Prior placement (after all heavy awaits at the
    // end of initializeStack) left the timer un-armed when bootstrap hit a
    // slow phase, which is exactly what produced the dead-drain symptom
    // post-0.7.85.
    if (globalState) {
        const drainThreshold = (() => {
            const env = process.env.LAQRUMCODE_AUTO_DRAIN_THRESHOLD;
            if (env !== undefined) {
                const n = Number(env);
                return Number.isFinite(n) && n >= 0 ? n : 5;
            }
            return 5;
        })();
        const drainIntervalMs = (() => {
            const env = process.env.LAQRUMCODE_AUTO_DRAIN_INTERVAL_MS;
            if (env !== undefined) {
                const n = Number(env);
                return Number.isFinite(n) && n >= 0 ? n : resourceProfile.drainIntervalMs;
            }
            return resourceProfile.drainIntervalMs;
        })();
        // Extractor launches per UTC day. One launch = one work item (6a), so
        // the default is sized for items, not for the old multi-item spawns.
        const drainMaxDaily = resolveDrainMaxDaily();
        startDrainScheduler(globalState, {
            threshold: drainThreshold,
            intervalMs: drainIntervalMs,
            cacheDir: config.paths.cacheDir,
            maxDaily: drainMaxDaily,
            itemsPerRun: resolveDrainItemsPerRun(),
            itemTimeoutMs: resolveDrainItemTimeoutMs(),
            // A batch waits on its extractor for minutes; the daemon must not
            // idle-exit under it (looked up lazily: the server is created in main).
            holdActivity: (reason) => daemonServer?.holdActivity(reason) ?? (() => { }),
        });
    }
    setBootstrapPhase("connecting-store");
    try {
        await store.initialize();
        // W2-05: arm UNIQUE (in,out) edge indexes. Fire-and-forget — a first
        // attempt against a still-duplicated table can take seconds and must
        // never block boot; failures flag the table for the dedup migration.
        void ensureEdgeIndexes(store, config.paths.cacheDir).catch((e) => log.warn(`[daemon] ensureEdgeIndexes: ${errorMessage(e)}`));
        log.info("[daemon] SurrealDB connected");
    }
    catch (err) {
        log.error("[daemon] SurrealDB connection failed — running in degraded mode:", err);
    }
    if (store.isAvailable()) {
        embeddings.setStore(store);
    }
    setBootstrapPhase("loading-embeddings");
    try {
        await embeddings.initialize();
        log.info("[daemon] Embedding model loaded");
    }
    catch (err) {
        log.error("[daemon] Embedding model failed — vector search disabled:", err);
    }
    // 0.7.118: run bootstrap maintenance from the DAEMON. It was wired only
    // into the legacy monolith (mcp-server.ts) and the session-start hook —
    // so on the daemon-split architecture, whenever hooks were degraded, GC /
    // turn archival / embedding backfills never executed at all (observed
    // live 2026-06-10: unembedded rows stuck for hours across restarts).
    // Called AFTER embeddings.initialize() so the deferred Group-3 sweep
    // starts its 30s clock from a ready embedder; self-guarded once-per-
    // process, so the session-start duplicate call no-ops.
    // Dedicated maintenance connection — isolates heavy maintenance queries from
    // the hook-serving socket so a maintenance deadline -> zombie -> reconnect can't
    // reject in-flight hook queries (the architectural complement to the per-query
    // TIMEOUT). Best-effort + idempotent schema apply; passes skipSupervisorRegister
    // so it does NOT hijack the single supervisor-store singleton. On any failure,
    // maintenance falls back to the shared store (no worse than before).
    if (globalState && store.isAvailable()) {
        let maintenanceStore;
        try {
            maintenanceStore = new SurrealStore(config.surreal, { skipSupervisorRegister: true });
            // 0.8.7: same escalation as the primary store — whichever detects the
            // process wedge first wins; the handler is idempotent (shuttingDown latch).
            maintenanceStore.setIrrecoverableWedgeHandler((info) => wedgeExitHandler(info));
            if (await maintenanceStore.initialize()) {
                globalState.maintenanceStore = maintenanceStore;
                log.info("[daemon] dedicated maintenance connection ready");
            }
            else {
                await maintenanceStore.dispose().catch(() => { });
            }
        }
        catch (e) {
            log.warn(`[daemon] maintenance connection init failed (using shared store): ${errorMessage(e)}`);
            // A connect that succeeded before the schema apply failed would stay
            // open, unused, for the daemon's life.
            await maintenanceStore?.dispose().catch(() => { });
        }
    }
    // 0.8.5: defer + gate bootstrap-maintenance on the daemon having retained an
    // IPC client. During a daemon flap (e.g. a dist rebuild while the shared DB is
    // slow), transient cold-boot daemons get spawned and idle-reaped within the
    // idle window (~60s) WITHOUT ever holding a durable client; running the heavy
    // archiveOldTurns/turn-table scans on each of them re-hammers the overloaded
    // DB and lengthens the burst. A flap daemon has 0 active clients (that is *why*
    // it reaps), so gating on activeClients>0 skips exactly those transient boots
    // while a real serving daemon (relay attaches within seconds) still runs it.
    // The once-per-process guard inside runBootstrapMaintenance makes this a no-op
    // if a SessionStart hook already ran it. Backward-compatible: with no getter
    // (e.g. tests), activeClients defaults to 1 and maintenance runs.
    const MAINTENANCE_GATE_DELAY_MS = 15_000;
    const maintenanceState = globalState;
    setTimeout(() => {
        const activeClients = getActiveClientCount?.() ?? 1;
        if (activeClients > 0) {
            runBootstrapMaintenance(maintenanceState);
        }
        else {
            log.info("[daemon] skipping bootstrap-maintenance — no IPC client attached after " +
                `${MAINTENANCE_GATE_DELAY_MS}ms grace (transient cold-boot daemon; avoids DB hammering during flap)`);
        }
    }, MAINTENANCE_GATE_DELAY_MS).unref?.();
    // Cross-encoder reranker (bge-reranker-v2-m3). Optional — if the model file
    // doesn't exist OR LAQRUMCODE_RERANKER_DISABLED=1, recall falls back to
    // WMR/ACAN scoring without reranking. The model file (~606MB) is
    // downloaded by bootstrap when enabled. Same configuration that hit
    // 98.2% R@5 on LongMemEval in laqrumclaw.
    if (config.reranker.enabled) {
        if (existsSync(config.reranker.modelPath)) {
            configureReranker(config.reranker.modelPath, resourceProfile);
            initReranker(config.reranker.modelPath).catch(e => log.warn(`[daemon] eager reranker init failed (will retry lazily): ${errorMessage(e)}`));
            log.info(`[daemon] reranker configured with eager init (model at ${config.reranker.modelPath})`);
        }
        else {
            log.warn(`[daemon] reranker model not found at ${config.reranker.modelPath} — recall will use WMR/ACAN only`);
        }
    }
    // Register hook handlers + start the legacy HTTP API on a per-PID Unix
    // socket. hook-proxy.cjs (the script Claude Code's hooks.json invokes)
    // expects to find ~/.laqrumcode-<pid>.sock and POST hook events to it.
    // Without this, SessionStart/UserPromptSubmit/Stop all silently no-op
    // because the new IPC socket (~/.laqrumcode-daemon.sock) isn't what
    // hook-proxy.cjs looks for. Same handlers as the IPC routes — we just
    // expose them over both transports for compat.
    registerHookHandler("session-start", handleSessionStart);
    registerHookHandler("session-end", handleSessionEnd);
    registerHookHandler("user-prompt-submit", handleUserPromptSubmit);
    // Multi-part delivery (engine/hook-parts.ts): Claude Code caps one hook
    // command's added context at 10,000 chars, so hooks.json registers extra
    // "-part-N" commands that each fetch one further part of the same turn.
    for (let i = 1; i <= EXTRA_PARTS["user-prompt-submit"]; i++) {
        registerHookHandler(`user-prompt-submit-part-${i}`, makeUserPromptPartHandler(i));
    }
    for (let i = 1; i <= EXTRA_PARTS["session-start"]; i++) {
        registerHookHandler(`session-start-part-${i}`, makeSessionStartPartHandler(i));
    }
    registerHookHandler("pre-tool-use", handlePreToolUse);
    registerHookHandler("post-tool-use", handlePostToolUse);
    registerHookHandler("stop", handleStop);
    registerHookHandler("pre-compact", handlePreCompact);
    registerHookHandler("post-compact", handlePostCompact);
    registerHookHandler("task-created", handleTaskCreated);
    registerHookHandler("subagent-stop", handleSubagentStop);
    const homeDir = resolveHomeDir(); // never world-writable /tmp
    // A path too long for a Unix socket makes startHttpApi listen on TCP.
    const hookSocketPath = resolveHookSocketPath(process.pid);
    try {
        // The daemon holds the per-user singleton lock, so its token is the
        // authoritative one for the self-heal (http-api healAuthTokenFile).
        await startHttpApi(globalState, hookSocketPath, homeDir, { ownsTokenFile: true });
        log.info(`[daemon] hook HTTP API listening on ${hookSocketPath}`);
    }
    catch (err) {
        log.error("[daemon] failed to start hook HTTP API:", err);
    }
    pruneStalePluginCache();
    setBootstrapPhase("ready");
    log.info("[daemon] laqrumcode stack ready");
}
function pidFilePath() {
    return join(homedir(), DAEMON_PID_FILE);
}
/** Stale-recovery window: if a daemon lock file is older than this (mtime)
 *  AND its PID is dead/non-daemon, we steal it. Mirrors acan.ts's pattern. */
const DAEMON_LOCK_STALE_AGE_MS = 30 * 60 * 1000;
/** Empty/tiny-marker tightened recovery window: if a daemon lock file is
 *  unparseable AND smaller than this (bytes), we treat it as a partial-write
 *  crash artifact. The O_EXCL openSync claims the file before writeSync runs;
 *  a SIGKILL between those two syscalls leaves an empty (0-byte) file. A real
 *  daemon's marker JSON is ~120 bytes minimum (marker + pid + startedAt +
 *  daemonVersion). Below 10 bytes there's no possible valid content. */
const DAEMON_LOCK_EMPTY_THRESHOLD_BYTES = 10;
/** A daemon process that JUST started (still in its tiny race window
 *  between O_EXCL and writeSync) has an mtime that's seconds old at most.
 *  Anything older than this is past the legitimate write window and the
 *  PID-owning process is presumed dead. Used together with the empty-size
 *  check to short-circuit the 30-min stale wait for crash-during-write. */
const DAEMON_LOCK_EMPTY_STALE_AGE_MS = 5_000;
/** Read /proc/<pid>/cmdline on Linux and check it looks like a laqrumcode daemon.
 *  cmdline is NUL-separated. We require 'node' in argv[0] AND a hint that the
 *  process is the daemon — either 'laqrumcode' anywhere or a path component like
 *  'daemon/index.js'/'daemon/index.cjs'. On non-Linux platforms /proc is
 *  unavailable so we conservatively return null ('cannot verify').
 *
 *  Returns true  → confirmed to be a laqrumcode daemon (don't steal lock)
 *  Returns false → confirmed to be a different process (safe to steal)
 *  Returns null  → cannot determine (treat as 'maybe alive' on linux, fall
 *                  back to PID-alive on other platforms) */
function cmdlineLooksLikeLaqrumcodeDaemon(pid) {
    if (platform() !== "linux")
        return null;
    try {
        const raw = readFileSync(`/proc/${pid}/cmdline`, "utf8");
        if (!raw)
            return false;
        // cmdline is NUL-separated; rejoin with spaces for substring tests.
        const joined = raw.replace(/\0/g, " ").toLowerCase();
        if (!joined.includes("node"))
            return false;
        if (joined.includes("laqrumcode-daemon"))
            return true;
        if (joined.includes("daemon/index.js") || joined.includes("daemon/index.cjs"))
            return true;
        if (joined.includes("laqrumcode") && joined.includes("daemon"))
            return true;
        return false;
    }
    catch {
        // /proc/<pid>/cmdline missing → PID isn't running. Caller treats this
        // as 'stale lock, safe to steal' via the separate isPidAlive check.
        return false;
    }
}
function isPidAlive(pid) {
    if (!Number.isFinite(pid) || pid <= 0)
        return false;
    try {
        process.kill(pid, 0);
        return true;
    }
    catch (e) {
        return e?.code === "EPERM";
    }
}
/** Module-level: holds the daemon.pid fd for the daemon's lifetime so the
 *  file stays exclusively claimed. Released by removeOwnPidFile() on exit. */
let daemonLockFd = null;
/** Acquire an exclusive lock on daemon.pid. Refuses to start if another live
 *  laqrumcode daemon already owns it. Returns true on success; on failure
 *  exits the process (the daemon singleton invariant is non-negotiable).
 *
 *  Lock-stealing rules:
 *    - File doesn't exist           → take it.
 *    - File exists, JSON parse fails → if mtime > DAEMON_LOCK_STALE_AGE_MS old, steal.
 *    - File exists, PID dead         → steal.
 *    - File exists, PID alive but cmdline says non-daemon → steal (PID recycled).
 *    - File exists, PID alive AND cmdline matches daemon  → REFUSE (exit 1). */
function acquireDaemonSingletonLock() {
    const path = pidFilePath();
    // 0700: the cache dir holds the hook-API token, logs that quote graph
    // content, and lock files. Mode applies to directories this call creates;
    // bootstrap converges pre-existing ones.
    try {
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    }
    catch { }
    const writeMarker = (fd) => {
        const marker = {
            marker: "laqrumcode-daemon",
            pid: process.pid,
            startedAt: Date.now(),
            daemonVersion: DAEMON_VERSION,
        };
        writeSync(fd, JSON.stringify(marker));
    };
    const tryCreate = () => {
        try {
            // O_EXCL atomically claims the file. Fails with EEXIST if it's there.
            const fd = openSync(path, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY, 0o600);
            writeMarker(fd);
            return fd;
        }
        catch (e) {
            if (e?.code === "EEXIST")
                return null;
            throw e;
        }
    };
    let fd = tryCreate();
    if (fd !== null) {
        daemonLockFd = fd;
        log.info(`[daemon] acquired singleton lock ${path} (pid=${process.pid})`);
        return;
    }
    // Lock exists — figure out whether to steal it.
    let holderPid = null;
    let holderMarker = null;
    try {
        const raw = readFileSync(path, "utf8");
        // Try JSON marker (new format) first.
        try {
            const parsed = JSON.parse(raw);
            if (parsed && parsed.marker === "laqrumcode-daemon" && Number.isFinite(parsed.pid)) {
                holderMarker = parsed;
                holderPid = parsed.pid;
            }
        }
        catch {
            // Legacy plain-PID format (pre-singleton). Read as a number.
            const n = Number(raw.trim());
            if (Number.isFinite(n) && n > 0)
                holderPid = n;
        }
    }
    catch (e) {
        log.warn(`[daemon] couldn't read existing pid file: ${errorMessage(e)}`);
    }
    let stale = false;
    let reason = "";
    if (holderPid === null) {
        // Unparseable. Two fallback signals:
        //  (a) Very old file → presumably abandoned long ago, stale.
        //  (b) Empty/tiny + non-fresh file → SIGKILL between O_EXCL and writeSync;
        //      the holder PID is unrecoverable from the empty file but the
        //      write window is sub-millisecond on any reasonable disk, so any
        //      file >5s old that's still empty is from a process that's gone.
        //      Tightens the recovery time from 30min to 5s for the crash-during-
        //      write case carryover Reviewer E flagged.
        try {
            const st = statSync(path);
            const age = Date.now() - st.mtimeMs;
            if (age > DAEMON_LOCK_STALE_AGE_MS) {
                stale = true;
                reason = `unparseable, age=${Math.round(age / 1000)}s`;
            }
            else if (st.size < DAEMON_LOCK_EMPTY_THRESHOLD_BYTES && age > DAEMON_LOCK_EMPTY_STALE_AGE_MS) {
                stale = true;
                reason = `empty/partial marker (${st.size}B), age=${Math.round(age / 1000)}s — crash between O_EXCL and writeSync`;
            }
        }
        catch { }
    }
    else if (!isPidAlive(holderPid)) {
        stale = true;
        reason = `pid ${holderPid} not alive`;
    }
    else {
        // PID is alive. Verify it's actually a laqrumcode daemon, not a recycled PID.
        const looksLike = cmdlineLooksLikeLaqrumcodeDaemon(holderPid);
        if (looksLike === false) {
            stale = true;
            reason = `pid ${holderPid} alive but cmdline doesn't match laqrumcode daemon (recycled PID)`;
        }
        else {
            // looksLike === true OR null (non-Linux: cannot verify, must assume valid).
            stale = false;
        }
    }
    if (!stale) {
        const versionInfo = holderMarker ? ` v${holderMarker.daemonVersion} startedAt=${new Date(holderMarker.startedAt).toISOString()}` : "";
        log.error(`[daemon] REFUSING TO START — another laqrumcode daemon already owns ${path} (pid=${holderPid}${versionInfo}). Stop the existing daemon first or remove the lock file if you're certain it's stale.`);
        process.exit(1);
    }
    log.warn(`[daemon] stealing stale daemon lock at ${path}: ${reason}`);
    // KNOWN TOCTOU: between unlinkSync and tryCreate's O_EXCL open, a sibling
    // daemon attempting the same stale-recovery can win the create. The window
    // is sub-millisecond (two syscalls) and the failure mode is benign: the
    // losing process gets EEXIST → tryCreate returns null → we log and exit.
    // The winning daemon proceeds normally. We accept "one of two daemon spawn
    // attempts fails loudly" as preferable to alternatives like flock (less
    // portable across Linux/macOS/Windows) or rename-into-place (no atomicity
    // guarantee on macOS APFS for cross-fs renames). Detection + exit is the
    // safe failure mode — never silently end up with two daemons.
    try {
        unlinkSync(path);
    }
    catch { }
    fd = tryCreate();
    if (fd === null) {
        log.error(`[daemon] lost race acquiring daemon lock at ${path}; another process beat us — refusing to start`);
        process.exit(1);
    }
    daemonLockFd = fd;
    log.info(`[daemon] acquired singleton lock ${path} (pid=${process.pid}, stole stale)`);
}
function writeOwnPidFile() {
    // Now a no-op — the singleton lock function above already wrote the marker.
    // Kept as a stable call-site for clarity; if someone wants to rewrite the
    // marker (e.g. after a config change) they can call this.
    if (daemonLockFd === null) {
        // Defensive: should never happen because main() always calls
        // acquireDaemonSingletonLock first. Fall back to legacy behavior so the
        // daemon doesn't silently lose its pid file.
        const path = pidFilePath();
        try {
            mkdirSync(dirname(path), { recursive: true });
        }
        catch { }
        writeFileSync(path, String(process.pid), "utf8");
        log.warn(`[daemon] writeOwnPidFile called without singleton lock — falling back to legacy write`);
    }
}
function removeOwnPidFile() {
    const path = pidFilePath();
    // Close the held fd first (idempotent).
    if (daemonLockFd !== null) {
        try {
            closeSync(daemonLockFd);
        }
        catch { }
        daemonLockFd = null;
    }
    try {
        if (!existsSync(path))
            return;
        // Verify the file still records OUR identity before unlinking — protects
        // against a racing-replacement daemon's marker getting clobbered.
        const raw = readFileSync(path, "utf8");
        let ours = false;
        try {
            const parsed = JSON.parse(raw);
            ours = parsed && parsed.marker === "laqrumcode-daemon" && parsed.pid === process.pid;
        }
        catch {
            // Legacy plain-PID file.
            ours = Number(raw.trim()) === process.pid;
        }
        if (ours) {
            unlinkSync(path);
            log.info(`[daemon] removed pid file ${path}`);
        }
        else {
            log.warn(`[daemon] not removing pid file — owned by different daemon now`);
        }
    }
    catch (e) {
        log.warn(`[daemon] couldn't remove pid file: ${errorMessage(e)}`);
    }
}
/** S6: the per-user handshake token enforced when this daemon serves over TCP.
 *  Generated once per process at TCP-bind, written to a 0600 per-user file
 *  (resolveDaemonTokenPath), and compared against the `handshake` field every
 *  client sends in meta.handshake. null when the daemon is UDS-only (the Unix
 *  socket's 0600 perms already isolate OS users, so no token is needed). */
let daemonHandshakeToken = null;
/** Mint the per-user handshake token and persist it at 0600 in the user's home.
 *  Called only when the daemon binds TCP as a real transport (Windows, or
 *  LAQRUMCODE_DAEMON_TRANSPORT=tcp / LAQRUMCODE_DAEMON_PORT). The file is written
 *  with O_CREAT|O_TRUNC|O_WRONLY at mode 0600 so a different OS user — who, on
 *  loopback TCP, CAN reach the port — cannot read the secret and is therefore
 *  rejected at handshake even on a rare per-user-port hash collision. Returns
 *  the token (also stored in daemonHandshakeToken). Best-effort persist: if the
 *  write fails we still keep the in-memory token so the daemon enforces auth
 *  (clients just can't read it → they're rejected, which fails safe). */
function mintDaemonHandshakeToken() {
    const token = randomBytes(32).toString("hex");
    daemonHandshakeToken = token;
    return token;
}
/** Persist the minted token. Called only AFTER the TCP bind succeeded.
 *
 *  LAQ-SEC-010: this used to run BEFORE listen() with O_TRUNC. When the bind
 *  then failed with EADDRINUSE because a sibling daemon already served the
 *  port, the sibling's token file had already been overwritten with a secret
 *  the sibling never knew — every later client read the wrong token and was
 *  rejected by the one daemon that was actually running. Writing after the
 *  bind means the file always holds the token of the daemon that owns the
 *  port. The token is enforced from the first accepted connection regardless
 *  (it is minted in memory before listen); a client that races the write just
 *  fails verification once and retries. */
function persistDaemonHandshakeToken() {
    const token = daemonHandshakeToken;
    if (token === null)
        return;
    const path = resolveDaemonTokenPath();
    try {
        // O_TRUNC so a stale token from a crashed predecessor is overwritten; 0600
        // so only this OS user can read it (the whole point of the defense layer).
        // Unlink first: O_CREAT's mode only applies to a file it CREATES, so
        // truncating a pre-existing file would inherit whatever (possibly loose)
        // mode it already had.
        try {
            unlinkSync(path);
        }
        catch { /* absent — fine */ }
        const fd = openSync(path, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY, 0o600);
        try {
            writeSync(fd, token);
        }
        finally {
            closeSync(fd);
        }
        log.info(`[daemon] wrote per-user handshake token at ${path} (0600)`);
    }
    catch (e) {
        log.warn(`[daemon] couldn't persist handshake token at ${path}: ${errorMessage(e)} — clients will be unable to authenticate over TCP`);
    }
}
/** Remove our token file on shutdown, but only if it still holds OUR token —
 *  never clobber a replacement daemon's freshly-written secret. Mirrors
 *  removeOwnPidFile's ownership check. No-op in UDS-only mode (token is null). */
function removeOwnTokenFile() {
    if (daemonHandshakeToken === null)
        return;
    const path = resolveDaemonTokenPath();
    try {
        if (!existsSync(path))
            return;
        const raw = readFileSync(path, "utf8").trim();
        if (raw === daemonHandshakeToken) {
            unlinkSync(path);
            log.info(`[daemon] removed handshake token file ${path}`);
        }
        else {
            log.warn(`[daemon] not removing token file — owned by a different daemon now`);
        }
    }
    catch (e) {
        log.warn(`[daemon] couldn't remove token file: ${errorMessage(e)}`);
    }
}
async function main() {
    log.info(`[daemon] starting laqrumcode-daemon ${DAEMON_VERSION} (pid=${process.pid})`);
    const nodeWarning = nodeFloorWarning();
    if (nodeWarning)
        log.warn(`[daemon] ${nodeWarning}`);
    // GPU/CPU selection was resolved at module load (before detectResourceProfile);
    // log the outcome here, now that the logger is up.
    if (gpuPin.applied) {
        log.info(gpuPin.mode === "cpu"
            ? `[daemon] GPU pin: CPU-only (LAQRUMCODE_NO_GPU=1, from ${gpuPin.source})`
            : `[daemon] GPU pin: CUDA_VISIBLE_DEVICES=${gpuPin.value} (from ${gpuPin.source})`);
    }
    // Acquire daemon singleton lock BEFORE binding the socket. Two daemons
    // bound to the same .laqrumcode-daemon.sock both run startDrainScheduler
    // and double-process pending_work — a major amplifier of the duplicate-row
    // bug. The lock fd is held for the daemon's lifetime; cleaned up by
    // removeOwnPidFile() during graceful shutdown.
    acquireDaemonSingletonLock();
    // Socket, transport and port: decided by daemonListenPlan, with the same
    // functions the clients decide with (resolveDaemonTarget), so both sides
    // agree. No Unix socket on Windows, under LAQRUMCODE_DAEMON_TRANSPORT=tcp,
    // or when the socket path is too long for one (a long home directory: Node
    // would bind it at its truncated prefix, where no client looks for it).
    const { socketPath, useUds, tcpPort, socketTooLong } = daemonListenPlan(process.env, process.platform);
    if (socketTooLong) {
        log.warn(`[daemon] the socket path ${socketPath} is too long for a Unix socket here: listening on TCP instead`);
    }
    // GH #13 (multi-user port collision): when UDS is the primary transport, do
    // NOT also bind a TCP port. The Unix socket already lives at a per-user path
    // ($HOME/.laqrumcode-daemon.sock), giving each OS user their own daemon
    // endpoint. Binding a TCP port on top of that made the 2nd OS user's daemon
    // crash with EADDRINUSE. An explicit LAQRUMCODE_DAEMON_PORT still forces a TCP
    // bind (opt-in, e.g. for clients that can only speak TCP). On Windows useUds
    // is false, so TCP remains the sole transport.
    //
    // S6 (multi-OS-user Windows host): when TCP IS the transport, bind the
    // PER-USER port from resolveTcpPort() — the SAME helper the client uses, so
    // the two derive an identical port (DEFAULT_DAEMON_TCP_PORT + hash(user)%N,
    // or the verbatim LAQRUMCODE_DAEMON_PORT override). The prior flat 18764 let a
    // 2nd OS user's client fast-path-ping that port and ADOPT this user's daemon
    // + private graph. Different accounts now land on different ports; the 0600
    // handshake token below is the collision backstop. (tcpPort above: the port
    // when TCP is the transport or LAQRUMCODE_DAEMON_PORT is set, else null.)
    // S6: if we will serve over TCP, mint + persist the per-user handshake token
    // BEFORE server.listen() so it's already enforceable the instant the first
    // client can connect. UDS-only daemons skip this (token stays null →
    // meta.handshake doesn't require it; the socket's 0600 perms isolate users).
    const tcpBound = typeof tcpPort === "number" && Number.isFinite(tcpPort) && tcpPort > 0;
    if (tcpBound) {
        mintDaemonHandshakeToken();
        log.info(`[daemon] TCP transport on 127.0.0.1:${tcpPort} — per-user handshake token enforced`);
    }
    // Idle reaper config: the timer fires once clients.size has been 0 for
    // idleTimeoutMs, reaping the daemon so it doesn't hold RAM for nobody. The
    // resolved default is resourceProfile.idleTimeoutMs — 300_000ms (5 min) on
    // the "constrained" tier, 60_000ms (1 min) on "standard"/"generous" (see
    // resource-tier.ts). Override with LAQRUMCODE_DAEMON_IDLE_TIMEOUT_MS (ms;
    // 0 = never reap (armIdleTimer arms no timer for 0); higher for shared-server / cron-driven setups where
    // intermittent clients don't want a cold-start penalty between disconnects).
    // The timer arms on listen() and on every disconnect-to-zero; it cancels on
    // every connect.
    const idleTimeoutMs = (() => {
        const env = process.env.LAQRUMCODE_DAEMON_IDLE_TIMEOUT_MS;
        if (env !== undefined) {
            const n = Number(env);
            return Number.isFinite(n) && n >= 0 ? n : resourceProfile.idleTimeoutMs;
        }
        return resourceProfile.idleTimeoutMs;
    })();
    // E8: bounded grace window for the supersede self-restart. When a newer
    // mcp-client flags this (older) daemon via meta.requestSupersede, the
    // graceful path exits at the next last-client-disconnect — but a busy
    // single-host install whose client count never reaches zero would keep
    // running stale dist/ code forever after `npm upgrade`. This is the upper
    // bound: after the flag is set, wait at most this long for a clean drain,
    // then exit ANYWAY so a fresh-dist daemon spawns on the next connect. 3min
    // default — long enough that an in-progress agentic turn almost always
    // finishes (and disconnects, taking the graceful path) first, short enough
    // that the code refresh actually lands the same working session. Set 0 to
    // disable the bound (legacy wait-for-last-disconnect-only behavior).
    const supersedeGraceMs = (() => {
        const env = process.env.LAQRUMCODE_DAEMON_SUPERSEDE_GRACE_MS;
        if (env !== undefined) {
            const n = Number(env);
            return Number.isFinite(n) && n >= 0 ? n : 3 * 60_000;
        }
        return 3 * 60_000;
    })();
    /** Of the RPC server's share of the graceful exit, kept for ending the
     *  client sockets once the RPCs in flight are drained. */
    const RPC_SOCKET_END_GRACE_MS = 250;
    let shuttingDown = false;
    const gracefulCleanup = async (reason) => {
        if (shuttingDown)
            return new Promise(() => { });
        shuttingDown = true;
        log.info(`[daemon] graceful exit: ${reason}`);
        // 0.7.118 shutdown watchdog: a daemon holding a zombie DB connection
        // ignored SIGTERM in production — graceful close awaited store.close()
        // on a WS whose operations never settle, so the process never exited
        // (operator had to SIGKILL). The watchdog hard-exits if the graceful
        // path takes longer than 8s; unref() so it never artificially extends
        // the process's life when shutdown completes normally.
        const WATCHDOG_MS = 8_000;
        const shutdownDeadline = Date.now() + WATCHDOG_MS;
        const watchdog = setTimeout(() => {
            log.error(`[daemon] graceful exit (${reason}) exceeded 8s — forcing exit`);
            try {
                removeOwnPidFile();
            }
            catch { /* best-effort */ }
            try {
                removeOwnTokenFile();
            }
            catch { /* best-effort */ }
            process.exit(1);
        }, WATCHDOG_MS);
        watchdog.unref();
        // K1: stop the periodic stale-session reaper.
        if (sessionReaperTimer) {
            clearInterval(sessionReaperTimer);
            sessionReaperTimer = null;
        }
        if (daemonLogTrimTimer) {
            clearInterval(daemonLogTrimTimer);
            daemonLogTrimTimer = null;
        }
        // R3 and 0.9.4: the work under way (the hooks in flight, the turn writes
        // and session ends, evaluateRetrieval, which writes the last turn's ACAN
        // rows) is drained BEFORE the stores are closed and the reranker freed,
        // which would otherwise race it and lose what it has not written yet. The
        // hooks are stopped first, so that nothing new is registered; then a
        // running extractor is stopped, the RPCs in flight are drained and the
        // registered work is waited for, at once, all within what the watchdog's
        // deadline leaves once the stores' close (STORE_CLOSE_TIMEOUT_MS, the two
        // closed together) and the frees after it have their time
        // (graceful-exit.ts). Until 0.9.4 these steps ran one after the other,
        // and could take the whole budget before the store was closed.
        await runGracefulExit({
            beginShutdown: () => { try {
                globalState?.beginShutdown();
            }
            finally {
                standDownSurrealSupervisor();
            } },
            stopHooks: async () => {
                try {
                    await stopHttpApi();
                }
                catch (e) {
                    log.warn(`[daemon] stopHttpApi: ${errorMessage(e)}`);
                }
            },
            stopExtractor: (graceMs) => stopDrainScheduler(graceMs).catch(() => { }),
            closeRpc: (timeoutMs) => server.close({
                drainTimeoutMs: Math.max(0, timeoutMs - RPC_SOCKET_END_GRACE_MS),
                endGraceMs: RPC_SOCKET_END_GRACE_MS,
            }).catch(() => { }),
            drainTasks: (timeoutMs) => (globalState ? globalState.awaitPendingTasks(timeoutMs) : Promise.resolve()),
            closeStores: async () => {
                if (!globalState)
                    return;
                try {
                    await globalState.shutdown();
                }
                catch (e) {
                    log.warn(`[daemon] shutdown: ${errorMessage(e)}`);
                }
            },
        }, {
            deadline: shutdownDeadline,
            closeReserveMs: STORE_CLOSE_TIMEOUT_MS + 1_000,
            extractorGraceMs: DRAIN_SHUTDOWN_KILL_GRACE_MS,
        });
        try {
            await disposeReranker();
        }
        catch { }
        try {
            await disposeSharedLlama();
        }
        catch { }
        shutdownManagedSurreal({ force: true });
        removeOwnPidFile();
        removeOwnTokenFile();
        process.exit(0);
    };
    // 0.8.7: route wedge escalation through the graceful path. Its 8s hard-exit
    // watchdog (above) guarantees the exit even when the wedged store hangs the
    // drain — which is precisely the state this fires in.
    wedgeExitHandler = (reason) => { void gracefulCleanup(reason); };
    const reaperExit = (reason) => () => { gracefulCleanup(reason); };
    const server = new DaemonServer({
        socketPath: useUds ? socketPath : null,
        tcpPort: typeof tcpPort === "number" && Number.isFinite(tcpPort) && tcpPort > 0 ? tcpPort : null,
        // E2 (TCP auth bypass fix): require a completed handshake before any
        // non-meta method exactly when we bound TCP and minted a per-user token
        // (tcpBound ⇒ initDaemonHandshakeToken() ran ⇒ daemonHandshakeToken !==
        // null). Without this, the meta.handshake handler verified the token but
        // dispatchLine let a TCP client call tool.* / hook.* as its first line and
        // skip the handshake — reading another OS user's graph on the shared
        // loopback port. UDS-only daemons (no token) leave this false: the socket's
        // 0600 perms isolate users and the handshake stays optional there.
        requireHandshakeAuth: tcpBound,
        // LAQ-SEC-010: authenticate the EADDRINUSE occupant probe against the
        // token CURRENTLY on disk — which, since we persist ours only after a
        // successful bind, is the token of whichever daemon owns the port. Only
        // an occupant that proves it holds that token is our own sibling.
        probeToken: () => readDaemonToken(),
        log: {
            info: (m) => log.info(m),
            warn: (m) => log.warn(m),
            error: (m, e) => log.error(m, e),
        },
        // Fires once when (a) supersede flagged and (b) last client disconnects.
        // Triggered by a newer-version mcp-client calling meta.requestSupersede,
        // letting older still-attached clients keep working until they finish
        // before we hand control over to fresh daemon code on the next spawn.
        onSupersedeReady: reaperExit("supersede flag set + last client disconnected"),
        // E8: upper bound on the above. If clients never drain to zero (busy
        // single-host install), exit anyway after this window so the stale-dist
        // daemon doesn't run indefinitely post-upgrade. gracefulCleanup → server
        // .close() still drains in-flight RPCs before the process exits, so no
        // in-progress request is severed; the deadline only overrides the
        // "wait for last disconnect" condition, not the drain.
        supersedeGraceMs,
        onSupersedeDeadline: reaperExit(`supersede grace window (${Math.round(supersedeGraceMs / 1000)}s) elapsed with clients still attached`),
        // Fires when the idle timer expires (configurable via
        // LAQRUMCODE_DAEMON_IDLE_TIMEOUT_MS, default the resource tier's: 60s, or
        // 300s on the constrained tier). Daemon has had zero
        // attached clients for the duration. Frees BGE-M3 + SurrealDB
        // connection so RAM isn't pinned indefinitely. Next client connect
        // triggers a fresh spawn via ensureDaemon.
        idleTimeoutMs,
        onIdleReap: reaperExit(`idle timeout (${Math.round(idleTimeoutMs / 1000)}s) elapsed with no clients`),
    });
    // R13: publish the server handle so the module-level stale-session reaper
    // (armed in initializeStack) can consult attachedSessionIds() and skip
    // reaping sessions whose client socket is still connected.
    daemonServer = server;
    // LAQ-SEC-010: mutual authentication for the TCP transport. Inert (no auth
    // required) for a UDS-only daemon, where the token is null.
    const daemonAuth = new DaemonAuth(daemonHandshakeToken, () => server.getTcpPort());
    // ── Meta handlers (always available, no bootstrap dependency) ──
    server.register("meta.handshake", async (params, ctx) => {
        // Register caller identity if provided. Pre-0.7.22 clients send empty
        // params and stay anonymous (still counted in activeClients but absent
        // from the per-client registry). 0.7.22+ clients send {clientInfo}.
        const p = params ?? {};
        // S6 + LAQ-SEC-010: when serving over TCP (token set), the client MUST
        // prove it holds the per-user secret from our 0600 token file — as an HMAC
        // over the nonces of the preceding meta.challenge (current clients), or
        // the raw token (clients <= 0.9.0). A different OS user who reached our
        // loopback port cannot read that file and is turned away here BEFORE any
        // identity registration or graph access. UDS-only daemons have no token
        // and skip this (the socket's 0600 mode already isolates users).
        // Comparison is constant-time (DaemonAuth / safeEqual).
        if (!daemonAuth.verifyHandshake(params, ctx.conn)) {
            log.warn(`[daemon] REJECTED meta.handshake over TCP — missing/invalid per-user token proof (possible cross-OS-user adoption attempt on shared loopback port)`);
            throw new Error("handshake token mismatch — this daemon belongs to a different OS user");
        }
        // E2 (TCP auth bypass fix): reaching here means either no token is required
        // (UDS-only — markAuthed is then a no-op since the dispatcher's gate is off)
        // OR the per-user token matched above (a mismatch threw before this point).
        // Mark THIS socket authed so dispatchLine will admit its subsequent non-meta
        // tool.* / hook.* calls. Without this, a TCP client could never get past the
        // gate; with it, only a client that presented the correct 0600 token can.
        ctx.markAuthed();
        if (p.clientInfo && typeof p.clientInfo.pid === "number" && p.clientInfo.version && p.clientInfo.sessionId) {
            ctx.registerIdentity(p.clientInfo);
        }
        const resp = {
            daemonVersion: DAEMON_VERSION,
            protocolVersion: PROTOCOL_VERSION,
            startedAt,
            bootstrapPhase,
            bootstrapError,
        };
        return resp;
    });
    // LAQ-SEC-010: the daemon proves it holds the per-user token before the
    // client sends it anything. Pre-auth by necessity.
    server.register("meta.challenge", async (params, ctx) => daemonAuth.challenge(params, ctx.conn));
    server.register("meta.health", async (_params, ctx) => {
        // LAQ-SEC-012: on the TCP transport meta.health is reachable WITHOUT the
        // token (liveness must not need it), and the full stats include every
        // attached session's pid + Claude Code session id. An unauthenticated
        // caller — any local user — gets liveness only.
        if (!ctx.isAuthed())
            return { ok: true };
        // Decorate the base server stats with daemon-owned subsystem health
        // (reranker, future: ACAN, embeddings) so callers can verify init
        // succeeded without inferring from RSS or grepping logs.
        const baseStats = server.getStats();
        const resp = {
            ok: true,
            stats: {
                ...baseStats,
                rerankerActive: isRerankerActive(),
            },
        };
        return resp;
    });
    server.register("meta.requestSupersede", async (params) => {
        const { clientVersion } = params ?? {};
        const accepted = !!clientVersion && compareSemver(clientVersion, DAEMON_VERSION) > 0;
        if (accepted) {
            log.info(`[daemon] supersede requested by client v${clientVersion} (daemon v${DAEMON_VERSION}) — will exit when last client disconnects`);
            server.markPendingSupersede();
        }
        else {
            log.info(`[daemon] supersede declined: client v${clientVersion ?? "?"} not newer than daemon v${DAEMON_VERSION}`);
        }
        return {
            accepted,
            daemonVersion: DAEMON_VERSION,
            attachedClients: server.attachedClientCount,
        };
    });
    server.register("meta.shutdown", async () => {
        log.info("[daemon] shutdown requested via meta.shutdown");
        setImmediate(() => { gracefulCleanup("meta.shutdown"); });
        return { ok: true };
    });
    // ── Tool handlers (incremental migration from mcp-server.ts) ──
    //
    // Each handler closes over the module-level globalState (initialized
    // by initializeStack()). The IPC adapter unpacks the standard
    // {sessionId, args} envelope and dispatches to the existing handler
    // function unchanged. Handlers that haven't been migrated yet return
    // HANDLER_ERROR via the dispatcher (no registration = "not bound").
    /** Wrap an existing (state, session, args) → response handler in a
     *  daemon-side IPC adapter. Resolves the per-session state from
     *  globalState's session map (creates a transient one keyed by
     *  sessionId if absent — matches mcp-server.ts's getSession() shape). */
    const wrapToolHandler = (handler, handlerName) => {
        return async (params) => {
            // Not before the store's first connect has settled. The socket answers
            // from the start of boot, and a client sends as soon as it does. Until
            // the connection is up the session's project cannot be looked up, so
            // the tool would run without one, and its first query would open a
            // second connection in place of the one being made. (Once connected, the
            // project is found even before the schema is in place: see
            // ensureSessionProject.) Hooks need no such check: the HTTP API that
            // serves them starts only after this step.
            if (!globalState || globalState.store.isStarting()) {
                const elapsed = Math.round((Date.now() - startedAt) / 1000);
                return {
                    content: [{
                            type: "text",
                            text: `laqrumcode daemon is still initializing (phase=${bootstrapPhase}, ${elapsed}s elapsed). Try again shortly.`,
                        }],
                };
            }
            const env = params;
            const sessionId = env?.sessionId ?? "daemon-default";
            const args = (env?.args ?? {});
            // LAQ-SEC-015, daemon side: an auto-drain session this daemon launched
            // may call only fetch_pending_work / commit_work_results; one that
            // claims to be a drain session but was not launched by this daemon gets
            // nothing (fail closed). Checked before any session state is created.
            const refusal = checkDrainToolAccess(handlerName, sessionId, env?.drainSession === true);
            if (refusal) {
                log.warn(`[daemon] refused ${handlerName} for drain session ${sessionId}`);
                return { content: [{ type: "text", text: refusal }], isError: true };
            }
            const session = globalState.getOrCreateSession(sessionId, sessionId);
            // Lazy project resolution: a session recreated after a reap or daemon
            // restart has no project, and its MCP writes (record_finding, supersede,
            // gems, skills) would land unscoped. Resolved from the cwd its hooks
            // reported, or — before any hook has reported one — from the session's
            // own row in the database. Never throws; no-op once it has a project.
            if (!session.projectId)
                await ensureSessionProject(globalState.store, session);
            // Outer try/catch so handler exceptions surface as tool-result content
            // (which the model can interpret) instead of raw JSON-RPC transport
            // errors. Mirrors the wrapper added to mcp-server.ts handleToolCall.
            try {
                // Write tools get their arguments redacted before the handler (and
                // so before any embedding) sees them — engine/write-guard.ts.
                const state = globalState;
                return await runGuardedTool(handlerName, args, (a) => handler(state, session, a));
            }
            catch (err) {
                log.error("toolCall failed", { name: handlerName, err });
                return {
                    content: [{
                            type: "text",
                            text: `Tool ${handlerName} failed: ${err instanceof Error ? err.message : String(err)}`,
                        }],
                };
            }
        };
    };
    // All tool handlers wired through the same wrapToolHandler adapter.
    // Each one closes over daemon-owned globalState; per-session state is
    // resolved by sessionId from the IPC envelope.
    server.register("tool.introspect", wrapToolHandler(handleIntrospect, "introspect"));
    server.register("tool.recall", wrapToolHandler(handleRecall, "recall"));
    server.register("tool.coreMemory", wrapToolHandler(handleCoreMemory, "core_memory"));
    server.register("tool.fetchPendingWork", wrapToolHandler(handleFetchPendingWork, "fetch_pending_work"));
    server.register("tool.commitWorkResults", wrapToolHandler(handleCommitWorkResults, "commit_work_results"));
    server.register("tool.createKnowledgeGems", wrapToolHandler(handleCreateKnowledgeGems, "create_knowledge_gems"));
    server.register("tool.memoryHealth", wrapToolHandler(handleMemoryHealth, "memory_health"));
    server.register("tool.linkHierarchy", wrapToolHandler(handleLinkHierarchy, "link_hierarchy"));
    server.register("tool.supersede", wrapToolHandler(handleSupersede, "supersede"));
    server.register("tool.restoreSuperseded", wrapToolHandler(handleRestoreSuperseded, "restore_superseded"));
    server.register("tool.recordRetrievalFeedback", wrapToolHandler(handleRecordRetrievalFeedback, "record_retrieval_feedback"));
    server.register("tool.recordFinding", wrapToolHandler(handleRecordFinding, "record_finding"));
    server.register("tool.clusterScan", wrapToolHandler(handleClusterScan, "cluster_scan"));
    server.register("tool.whatIsMissing", wrapToolHandler(handleWhatIsMissing, "what_is_missing"));
    server.register("tool.createSkill", wrapToolHandler(handleCreateSkill, "create_skill"));
    server.register("tool.getSkillBody", wrapToolHandler(handleGetSkillBody, "get_skill_body"));
    server.register("tool.updateSkill", wrapToolHandler(handleUpdateSkill, "update_skill"));
    // Hook handlers — different signature from tools: (state, payload) → HookResponse,
    // where payload is the raw Claude Code hook event (already includes session_id,
    // cwd, transcript_path, etc.). The IPC params is the payload itself; no extra
    // envelope wrapping needed since the hook handler reads what it needs from there.
    const wrapHookHandler = (handler) => {
        return async (params) => {
            if (!globalState || globalState.store.isStarting()) {
                // Hooks fail-open: return an empty hookSpecificOutput so Claude Code's
                // pipeline isn't blocked by a still-initializing daemon. That includes
                // the store's first connect, for the reason given in wrapToolHandler.
                // Claude Code's hooks do not come this way (the hook script posts to
                // the HTTP API, which starts after that step); scripts/live-fire.mjs
                // does.
                return {};
            }
            const payload = (params ?? {});
            return await handler(globalState, payload);
        };
    };
    server.register("hook.sessionStart", wrapHookHandler(handleSessionStart));
    server.register("hook.sessionEnd", wrapHookHandler(handleSessionEnd));
    server.register("hook.userPromptSubmit", wrapHookHandler(handleUserPromptSubmit));
    server.register("hook.preToolUse", wrapHookHandler(handlePreToolUse));
    server.register("hook.postToolUse", wrapHookHandler(handlePostToolUse));
    server.register("hook.stop", wrapHookHandler(handleStop));
    server.register("hook.preCompact", wrapHookHandler(handlePreCompact));
    server.register("hook.postCompact", wrapHookHandler(handlePostCompact));
    server.register("hook.taskCreated", wrapHookHandler(handleTaskCreated));
    server.register("hook.subagentStop", wrapHookHandler(handleSubagentStop));
    // ── Lifecycle ──
    process.on("SIGTERM", () => { gracefulCleanup("SIGTERM"); });
    process.on("SIGINT", () => { gracefulCleanup("SIGINT"); });
    // SIGHUP: Node's default action is to terminate without cleanup, which
    // would leave the singleton lock + daemon.pid stranded and the SurrealDB
    // child orphaned. We treat it as a graceful-shutdown trigger — the next
    // client connect will respawn a fresh daemon via ensureDaemon. This also
    // covers the case where the daemon was started from a foreground shell
    // that later exited; without unref'ing all child fds, Node would receive
    // SIGHUP on shell teardown.
    process.on("SIGHUP", () => { gracefulCleanup("SIGHUP"); });
    // Defensive: log uncaught exceptions / unhandled rejections so a future
    // bug can be diagnosed from the daemon.log instead of disappearing into
    // detached-process limbo. We do NOT exit on these — the JSON-RPC layer
    // already rejects pending requests when sockets close, and an isolated
    // handler crash shouldn't take down the whole daemon.
    process.on("uncaughtException", (err) => {
        log.error(`[daemon] uncaughtException — continuing: ${errorMessage(err)}`, err);
    });
    process.on("unhandledRejection", (reason) => {
        log.error(`[daemon] unhandledRejection — continuing:`, reason);
    });
    // E10: listen() now throws a distinguishable TcpPortInUseError on EADDRINUSE
    // (TCP transport) after probing the occupant. Surface each kind with the
    // right semantics instead of a generic "fatal error":
    //   - laqrumcode: a sibling daemon already serves this user's port. Not a
    //     crash — the singleton is already up, so release our just-acquired lock
    //     + token and exit 0; the client reuses the existing daemon. (The spawn
    //     lock should normally prevent reaching here; this is the belt-and-braces
    //     recovery for a stolen-as-stale-but-actually-alive race.)
    //   - foreign: a non-laqrumcode process squats the port. A real failure the
    //     operator must fix (free the port / set LAQRUMCODE_DAEMON_PORT) — exit 1
    //     with the clear message rather than a raw bind stack trace.
    try {
        await server.listen();
    }
    catch (e) {
        if (e instanceof TcpPortInUseError) {
            if (e.kind === "laqrumcode-daemon") {
                log.warn(`[daemon] ${e.message}`);
                log.warn(`[daemon] deferring to the existing laqrumcode daemon — not starting a second instance`);
                // Release OUR pid lock (truthful: we're not running). Deliberately do
                // NOT touch the handshake token file here — the live sibling's TCP auth
                // reads it, and we can't restore its original secret, so leaving the
                // file in place is strictly safer than deleting it on our way out.
                removeOwnPidFile();
                process.exit(0);
            }
            // foreign
            log.error(`[daemon] ${e.message}`);
            removeOwnPidFile();
            removeOwnTokenFile();
            process.exit(1);
        }
        throw e;
    }
    writeOwnPidFile();
    // LAQ-SEC-010: the bind succeeded, so the port is ours — only now publish
    // our token (see persistDaemonHandshakeToken).
    persistDaemonHandshakeToken();
    // Server is up and serving meta.* immediately. Stack initialization runs
    // async — clients that connect during this window see bootstrapPhase
    // progressing through the real lifecycle (npm-install → ... → ready).
    // Tool handlers return "still initializing" until globalState is set and
    // the store's first connect has settled (connected, or failed).
    initializeStack(() => server.getStats().activeClients).catch((err) => {
        log.error("[daemon] initializeStack rejected:", err);
        setBootstrapPhase("failed", err instanceof Error ? err : new Error(String(err)));
    });
    log.info(`[daemon] ready — protocol v${PROTOCOL_VERSION}, daemon v${DAEMON_VERSION}`);
}
main().catch((err) => {
    log.error("[daemon] fatal error:", err);
    bootstrapPhase = "failed";
    bootstrapError = { message: errorMessage(err), stack: err instanceof Error ? err.stack : undefined };
    removeOwnPidFile();
    removeOwnTokenFile();
    process.exit(1);
});
