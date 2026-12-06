/**
 * Auto-drain scheduler — restores the auto-extraction behavior that lived in
 * the in-process MemoryDaemon before commit 4f7b962 (2026-04-07) removed the
 * Anthropic SDK. Instead of the daemon making its own LLM calls, we shell
 * out to `claude --agent laqrumcode:memory-extractor -p "..."` which invokes
 * the existing subagent definition via the user's already-authenticated
 * Claude Code CLI.
 *
 * One fresh process per work item (writepath design 6a). A drain child reads
 * one stored transcript — untrusted text — so it must not see or steer any
 * other item. A batch, under the lock, claims an item daemon-side, registers
 * a fresh session id bound to that item (engine/drain-registry.ts), launches
 * one child for it, waits for the child (bounded by a per-item runtime cap),
 * and repeats, up to DRAIN_ITEMS_PER_RUN items, stopping at the first fast
 * failure. A child that exits without committing has its item returned to the
 * queue immediately — or parked, once the item has used up its attempts.
 *
 * Triggers:
 *   - Daemon startup (one-shot if queue > threshold)
 *   - Periodic timer (default 5min)
 *   - SessionEnd hook (debounced)
 *
 * Safety:
 *   - PID-file lock at <cacheDir>/auto-drain.pid prevents overlapping batches
 *   - Threshold gate prevents draining tiny queues
 *   - claude binary lookup with graceful fallback (logs warning, self-disables)
 *   - Daily cap on extractor launches (= items), failure backoff, runtime cap
 *
 * Env-var overrides:
 *   LAQRUMCODE_AUTO_DRAIN=0          → disable scheduler entirely
 *   LAQRUMCODE_AUTO_DRAIN_THRESHOLD  → min queue size to trigger (default 5)
 *   LAQRUMCODE_AUTO_DRAIN_INTERVAL_MS → periodic check cadence (default 300_000)
 *   LAQRUMCODE_AUTO_DRAIN_MAX_DAILY  → extractor launches (items) per UTC day (default 200, 0 = unlimited)
 *   LAQRUMCODE_AUTO_DRAIN_ITEMS_PER_RUN → items per batch (default 10, 1-100)
 *   LAQRUMCODE_AUTO_DRAIN_ITEM_TIMEOUT_MS → per-item runtime cap (default 600_000, 60_000-1_800_000)
 *   LAQRUMCODE_CLAUDE_BIN            → explicit path to claude binary
 */
import { spawn, type ChildProcess } from "node:child_process";
import type { GlobalPluginState } from "../engine/state.js";
import { DRAIN_MAX_DAILY_DEFAULT } from "../engine/work-queue.js";
interface DrainSchedulerOpts {
    /** Min pending count to trigger a drain. Below this, scheduler is a no-op. */
    threshold: number;
    /** Interval between periodic checks (ms). 0 = no periodic, only event-driven. */
    intervalMs: number;
    /** Cache dir for the PID lock file. */
    cacheDir: string;
    /** Max extractor launches per UTC day. One launch processes exactly one work
     *  item, so this is "items per day". 0 = unlimited (default 200, which a
     *  normal day does not reach). Above this, the scheduler logs and stops.
     *  Cheap insurance against runaway loops since each launch consumes the
     *  user's API quota. Resets when the UTC date changes (state persisted to
     *  <cacheDir>/auto-drain-spending.ndjson). */
    maxDaily: number;
    /** Items (= extractor launches) per batch. Default resolveDrainItemsPerRun(). */
    itemsPerRun?: number;
    /** Hard runtime cap per extractor. Default resolveDrainItemTimeoutMs(). */
    itemTimeoutMs?: number;
    /** SIGTERM → SIGKILL grace after the runtime cap (tests shorten it). */
    killGraceMs?: number;
    /** Keeps the daemon from idle-exiting while a batch waits on a child.
     *  Returns the release function. */
    holdActivity?: (reason: string) => () => void;
}
export declare const DRAIN_FAST_FAIL_MS = 120000;
export declare const DRAIN_FAILURE_COOLDOWN_THRESHOLD = 3;
export declare const DRAIN_COOLDOWN_BASE_MS: number;
export declare const DRAIN_COOLDOWN_MAX_MS: number;
/** Pure: cooldown for the Nth consecutive fast failure (0 = no cooldown). */
export declare function computeDrainCooldown(consecutiveFailures: number): number;
/** Pure: classify a finished drain run. "progress" resets the failure
 *  counter; "fast-failure" increments it; "neutral" (a long run with no queue
 *  progress — ambiguous, e.g. a slow extractor that crashed mid-item) leaves
 *  it unchanged so legitimate slow work never accrues a cooldown. */
export declare function classifyDrainOutcome(runtimeMs: number, queueBefore: number, queueAfter: number): "progress" | "fast-failure" | "neutral";
/** A drain child's last output that means the API or the network failed —
 *  not the item: overload / 5xx / rate limits, usage or credit limits, a
 *  rejected login, connection failures. Matched ONLY against the child's
 *  STDERR (auto-drain.stderr.log, readDrainLogTail), which the CLI writes and
 *  the model cannot: the model's own words go to stdout, and a transcript that
 *  makes it print "API Error" must not buy a refund (2026-12 final review N1 —
 *  until then stdout and stderr shared one log and both were matched). */
export declare const DRAIN_TRANSPORT_ERROR_RE: RegExp;
/** What is known about one drain child when it is gone. */
export interface DrainExitFacts {
    /** The item reached "completed" (a commit stamped it). */
    committed: boolean;
    /** The item reached "failed" (its commit threw, or it was rejected 3 times). */
    failedCommit: boolean;
    /** The child fetched its item, so an attempt was charged. */
    charged: boolean;
    /** The process could not be run at all (spawn / exec error). */
    processError: boolean;
    /** Killed at the per-item runtime cap. */
    timedOut: boolean;
    /** Exit code (null when ended by a signal). */
    exitCode: number | null;
    /** The child's STDERR shows an API or transport error
     *  (DRAIN_TRANSPORT_ERROR_RE). Never stdout: the model writes that. */
    transportError: boolean;
    runtimeMs: number;
    /** Items in a row that ended without a commit BEFORE this one. */
    priorNonCommits: number;
    /** The previous launch in this daemon process that fetched its item failed
     *  on THIS same item. A failure that repeats on one item while nothing else
     *  was tried looks like the item, not the environment: no refund. */
    sameItemFailedLast: boolean;
}
/** Non-commits in a row that stop a batch and count as a failure, whatever
 *  their runtime. */
export declare const DRAIN_NONCOMMIT_STOP = 2;
/**
 * Pure: classify a finished drain child (2026-12 review finding 4).
 *
 *   - committed → "progress".
 *   - the run failed for a reason outside the item — the process could not
 *     run, a non-zero exit (not the runtime cap), an API/transport error on
 *     its stderr — → "fast-failure" for the backoff regardless of runtime.
 *     The attempt charged at fetch is REFUNDED, so an outage does not park
 *     healthy items, unless the previous launch already failed on this same
 *     item (sameItemFailedLast). The refund is also bounded per item
 *     (MAX_DRAIN_REFUNDS, enforced on the row by revertClaimedItem): an item
 *     that makes the CLI fail — a payload the API rejects every time — is
 *     charged after that and parked like any other, instead of holding the
 *     head of the queue forever (final review N1: one such item stopped all
 *     extraction for the 7 days until the purge archived it).
 *   - killed at the runtime cap, or exited 0 without committing, or its
 *     commit failed → charged (the item had its chance). "fast-failure" when
 *     the cap hit, when it was fast, or when it is the DRAIN_NONCOMMIT_STOP-th
 *     non-commit in a row; otherwise "neutral" (one slow non-commit alone is
 *     ambiguous).
 *
 * Until 2026-12 a run that fetched and then failed after 2 minutes was
 * "neutral" whatever the cause — a CLI retrying 529s got no backoff, each item
 * was charged and parked after three launches — and a `failed` commit counted
 * as progress, resetting the backoff.
 */
export declare function classifyDrainExit(f: DrainExitFacts): {
    outcome: "progress" | "fast-failure" | "neutral";
    refund: boolean;
};
/** Pure: map a completed-drain classification to the maintenance_runs status
 *  E12 records. A "fast-failure" (extractor died instantly, no queue progress —
 *  the chronic-drainer signal) is the only outcome that reads as a FAILED drain;
 *  "progress" and "neutral" (a legitimately slow run that did work or is
 *  ambiguous) read as 'ok' so a slow-but-healthy extractor never flips
 *  memory_health to RED. Exported so the regression test pins the exact wiring
 *  the child-exit handler uses without spawning a real subprocess. */
export declare function drainOutcomeToStatus(outcome: "progress" | "fast-failure" | "neutral"): "ok" | "error";
/** This process launches no extractor: the single-process server
 *  (mcp-server.ts). An extractor runs the plugin's own MCP server definition,
 *  and a laqrumcode server refuses every tool call of a drain session it did
 *  not register (drain-registry.ts checkDrainToolAccess), which is every one
 *  this process would launch. Until 0.9.4 a session's end there launched one
 *  all the same (triggerDrainCheck), and it was refused. The queue is then
 *  the conversation's to work through (the session start's note, as when
 *  LAQRUMCODE_AUTO_DRAIN=0). */
export declare function disableDrainLaunches(): void;
/** Test hook — reset backoff state between cases. */
export declare function resetDrainBackoffForTest(): void;
/** MCP output ceiling for the drain session (tokens). See buildDrainEnv. */
export declare const DRAIN_MAX_MCP_OUTPUT_TOKENS = "400000";
/** Build a minimal environment for the drain subprocess.
 *  The subprocess talks to the daemon over IPC — it never needs DB
 *  credentials, API keys, or other secrets from the parent. */
declare function buildDrainEnv(): Record<string, string | undefined>;
/** Probes injected into the pure resolver so it can be unit-tested without
 *  mocking node globals. In production these wrap execFileSync/existsSync. */
export interface ClaudeBinProbes {
    /** Run a lookup command (`which claude` / `where claude`) and return its
     *  trimmed stdout, or null if it fails / is unavailable. */
    runLookup: (cmd: string, args: string[]) => string | null;
    /** existsSync wrapper. */
    fileExists: (p: string) => boolean;
    /** Home directory (homedir()). */
    home: string;
    /** %APPDATA% (win32 only; "" elsewhere). */
    appData: string;
}
/** Pure, platform-aware claude-binary resolver. Given the platform and a set
 *  of probes, return the first viable claude path or null. Split out from
 *  findClaudeBin so the win32 path is unit-testable without mocking
 *  process.platform / child_process / fs (the repo idiom — cf. resolveTransport,
 *  computeDrainCooldown).
 *
 *  E9 fix: pre-0.7.x this was POSIX-only — it shelled out to `which claude`
 *  (absent on Windows) and probed ~/.local/bin, /usr/local/bin, /opt/claude/bin
 *  (POSIX-only paths). On Windows the npm-installed CLI is `claude.cmd` under
 *  %APPDATA%\npm (or the npm global prefix's node_modules\.bin), so the lookup
 *  found nothing and background extraction silently self-disabled. */
export declare function resolveClaudeBin(plat: NodeJS.Platform, probes: ClaudeBinProbes): string | null;
/** Pure: whether the drain subprocess spawn must run under a shell. True only
 *  on win32, where the resolved binary is claude.cmd and Node's spawn() cannot
 *  exec a .cmd without the shell (same constraint bootstrap.ts hits with
 *  npm.cmd). POSIX stays direct-exec (false) to avoid a shell-injection
 *  surface. Exported so the E9 regression test asserts the exact predicate the
 *  spawn options use, without mocking child_process. */
export declare function drainSpawnNeedsShell(plat: NodeJS.Platform): boolean;
/** Look up the claude binary — env override, then PATH, then known locations.
 *  Platform-aware (E9): on win32 uses `where claude` + .cmd/.exe lookup under
 *  %APPDATA%\npm and the npm prefix; on POSIX uses `which claude` + the
 *  ~/.local/bin etc. candidates. Cached after first lookup. Returns null if
 *  not findable; caller should log once and self-disable. */
declare function findClaudeBin(): string | null;
declare function pidFilePath(cacheDir: string): string;
declare function isPidAlive(pid: number): boolean;
/** Marker written into auto-drain.pid as JSON. The 'marker' field
 *  distinguishes a real drainer (or its parent daemon) from any other
 *  process that may have recycled the same PID. */
interface DrainLockMarker {
    marker: "laqrumcode-auto-drain";
    /** PID of the drainer child OR the daemon parent during the brief pre-spawn
     *  window between O_EXCL claim and child launch. */
    pid: number;
    /** Daemon process that owns this drain lifecycle. Used by the close-time
     *  identity check so a recycled drainer-PID can't fool us. */
    daemonPid: number;
    /** Wall-clock time the lock was claimed. */
    startedAt: number;
}
/** Check whether a PID's /proc cmdline looks like a plausible drainer.
 *  Returns true → looks like claude/node (likely real drainer)
 *  Returns false → confirmed different process (e.g. shell, browser)
 *  Returns null → cannot determine (non-Linux, or proc read failed)
 *
 *  We accept any cmdline containing 'claude' or 'node' since the auto-drain
 *  child is a detached `claude --agent ...` invocation which spawns a node
 *  subprocess. On macOS and Windows /proc doesn't exist, so we return null
 *  and callers fall back to PID-alive checking. */
declare function cmdlineLooksLikeDrainer(pid: number): boolean | null;
/** Parse the existing lock file. Returns the marker on success or null if
 *  the file is unreadable / unparseable / wrong shape. Tolerates legacy
 *  plain-PID files (returns a synthesized marker so callers can apply the
 *  same identity logic).
 *
 *  Implementation note: JSON.parse("12345") succeeds and returns a number,
 *  so we must check whether the parse produced an object-with-marker before
 *  falling back to bare-PID parsing — the catch-block alone isn't enough. */
declare function readLockMarker(lockPath: string): DrainLockMarker | null;
/** Try to acquire the auto-drain lock. Returns the fd on success, or null
 *  if another live drainer (verified by PID-alive AND cmdline) already
 *  owns it. Stale locks (dead PID, unparseable file, OR alive-PID-but-
 *  cmdline-doesn't-match-a-drainer i.e. recycled PID) are reclaimed.
 *
 *  IMPORTANT: The fd returned must be held open until the spawned child
 *  exits. Closing it early downgrades the lock to a regular file and lets
 *  the next drainer race in even though our child is still running. */
declare function tryAcquireLock(lockPath: string): number | null;
declare function releaseLock(fd: number, lockPath: string): void;
/** Write the daemon's interim marker into the freshly-claimed lock fd.
 *  Done immediately after tryAcquireLock so an external observer sees a
 *  valid identity even before the drainer child has been forked. */
declare function writeDaemonInterimMarker(fd: number): void;
/** Rewrite the lock fd with the child PID once spawn() succeeds. The fd is
 *  truncated first so an observer never sees a partial JSON document. Returns
 *  the `startedAt` it stamped so the caller can record the FULL lock identity
 *  (pid + startedAt) and later verify, at release time, that the lock still
 *  records OUR child — not a sibling drainer that stole it (K10b). */
declare function writeChildMarker(fd: number, childPid: number): number;
declare function spendingFilePath(cacheDir: string): string;
/** Legacy spending file kept around so existing installs migrate gracefully
 *  (any pre-existing count is treated as authoritative for the recorded
 *  date and merged with new ndjson entries). */
declare function legacySpendingFilePath(cacheDir: string): string;
/**
 * Daily-key helper — `YYYY-MM-DD` in UTC. Exported so the other modules that
 * roll per-UTC-day counters (stop.ts spending state, workspace-migrate.ts
 * roll-forward) stop reinventing `new Date().toISOString().slice(0, 10)`.
 */
export declare function todayUtc(): string;
interface SpendingState {
    date: string;
    count: number;
}
/** Read today's spawn count from the append-only deltas log. Counts only
 *  entries whose `date` matches today's UTC date so the per-day cap resets
 *  cleanly at UTC midnight without any rewrite. Tolerant of missing files
 *  and partial/truncated trailing lines (skipped silently — they don't
 *  count). Merges in any pre-existing legacy JSON's count for the same
 *  date so an upgrade doesn't reset a user's running cap. */
declare function readSpending(cacheDir: string): SpendingState;
/** Rewrite the spending file with only today's entries. Atomic via
 *  write-temp-then-rename. Silent on failure — the file stays large but
 *  remains parseable, so a failed prune just defers cleanup to a later call. */
declare function pruneStaleSpending(cacheDir: string): void;
/** Append one delta to the spending log. O_APPEND + a single write under
 *  PIPE_BUF is atomic on POSIX: even with two daemons racing (which the
 *  singleton lock should prevent, but belt-and-suspenders), each delta
 *  lands on its own line and the sum stays correct.
 *
 *  After append, if the file has grown past SPENDING_PRUNE_THRESHOLD_BYTES,
 *  rewrite it keeping only today's entries. Bounds growth at roughly one
 *  day's worth of activity (~20KB at the default 200/day cap). */
declare function bumpSpending(cacheDir: string): SpendingState;
/**
 * E12 (observability): fold the drainer into E1's maintenance_runs stream so a
 * chronically-failing background extractor becomes visible.
 *
 * Pre-E12, auto-drain.ts only ever logged via swallow.warn on startup/periodic/
 * trigger (no health row); the only operator-visible symptom of a drainer that
 * dies on every spawn was the LAGGING pending_work>50 backlog proxy, which trips
 * minutes-to-hours after the drainer first wedged. memory_health (E1) reads the
 * newest maintenance_runs row per job and pushes a RED diagnostic for any job
 * whose latest status='error'; writing a job='autoDrain' row here means a
 * wedged drainer surfaces on the NEXT memory_health call instead of waiting for
 * the backlog to build.
 *
 * Writes the SAME `CREATE maintenance_runs CONTENT $data` shape as
 * maintenance.ts runJob (job/status/rows_affected/duration_ms[/error]).
 * auto-drain has no easy handle on the runJob helper (it lives in the
 * maintenance orchestrator and wraps a fn it runs itself; the drain result is
 * only known later, in the detached child's exit handler), so we write the row
 * directly via the store.
 *
 * Store-guarded and never-throws: identical to runJob's finally — if the store
 * is down we can't record, and a failure to RECORD a drain must never propagate
 * into the exit/error/catch handlers that call this (they run inside detached
 * child callbacks where a throw would be unhandled).
 */
declare function recordDrainRun(state: GlobalPluginState, status: "ok" | "error", opts?: {
    durationMs?: number;
    rowsAffected?: number;
    error?: string;
    logTail?: string;
}): Promise<void>;
/** The fixed instruction every drain child gets. One item per process: the
 *  child fetches its item (in N segments when it is too large for one tool
 *  result: pending-work.ts / fetch-segments.ts), commits once and stops; the
 *  daemon never serves a drain session any other item (DRAIN_SESSION_DONE).
 *  The work payload is fetched through the MCP tool, never passed here: up to
 *  ~70k chars would exceed the Windows cmd line limit (8191). */
export declare const DRAIN_PROMPT: string;
/**
 * Write the single-server MCP config the drain subprocess is confined to and
 * return its path (LAQ-SEC-015).
 *
 * The server definition is read from the plugin's own `.claude-plugin/mcp.json`
 * (the one the plugin loader uses), with `${CLAUDE_PLUGIN_ROOT}` resolved, so
 * the drain launches the relay exactly as a normal session would. It is passed
 * by FILE rather than inline JSON because on Windows the spawn goes through
 * cmd.exe, where a JSON argument's quotes do not survive.
 */
export declare function writeDrainMcpConfig(cacheDir: string, pluginDir: string, sessionId?: string): string;
/** Private (0700) empty directory the drain subprocess runs in. */
export declare function drainWorkDir(cacheDir: string): string;
/** Quote one argument for cmd.exe (the win32 spawn runs under a shell because
 *  the CLI there is a .cmd shim). Node does NOT quote for us under shell:true —
 *  it joins the args with spaces — so an argument containing a space (the
 *  prompt; a plugin or cache dir under "C:\\Users\\First Last") was split into
 *  several. Arguments here are daemon-controlled paths, flag names and the
 *  fixed prompt; a double quote cannot be represented safely for cmd, so it is
 *  dropped rather than risk breaking out of the quoting. */
export declare function quoteArgForCmd(arg: string): string;
/**
 * Argument vector for the drain subprocess (LAQ-SEC-015). Pure, so the exact
 * launch line is unit-tested.
 *
 * The session reads UNTRUSTED stored transcripts under bypassPermissions, so
 * it must be offered nothing it does not need. Until the 2026-12 audit it was
 * offered 44–53 tools — every connected MCP server's (Google Drive
 * share/trash/update, Claude Docs create/delete, …) plus CronCreate,
 * RemoteTrigger, Skill, Workflow, SendMessage — on the user's default model.
 * Root cause: the agent files' frontmatter was not valid YAML (a multi-line
 * description with bare <example> blocks), so Claude Code ignored it whole,
 * `tools:` and `model:` included. With valid frontmatter `--agent` alone
 * confines the session to the two tools (measured on claude 2.1.333). The
 * flags below do NOT rely on that: an agent file can break again, and a
 * session with nobody approving its calls should be confined by construction.
 *
 *   --tools ""              NO built-in tools at all. (An earlier revision
 *                           kept Read, because the CLI spills an oversized
 *                           fetch_pending_work result to a file; but Read
 *                           under bypassPermissions is an unrestricted file
 *                           read steered by transcript text. buildDrainEnv
 *                           raises MAX_MCP_OUTPUT_TOKENS instead, so nothing
 *                           is spilled.)
 *   --strict-mcp-config     ignore every configured MCP server (user, project,
 *   --mcp-config <file>     plugin, claude.ai connectors) except the one in
 *                           this file: the laqrumcode relay, which itself
 *                           offers a drain session only fetch_pending_work and
 *                           commit_work_results (shared/tool-defs.ts).
 *   --disable-slash-commands  no skills or commands.
 *   --model                 explicit, since the agent file's is not applied.
 *   --setting-sources user  no project/local settings (hooks, env, CLAUDE.md of
 *                           the start directory) in an unattended session.
 *
 * With these the same CLI offers exactly two tools. --plugin-dir stays: it
 * supplies the agent's instructions and the hooks that tag the session as a
 * drain. --disallowed-tools stays as a backstop should a future CLI change
 * what --tools means. `--` must remain the last thing before the prompt: the
 * tool lists are variadic and would otherwise swallow it (see the note at the
 * call site's history: the extractor then exits with "Input must be provided").
 */
export declare function buildDrainArgs(o: {
    pluginDir: string;
    agentName: string;
    model: "opus" | "haiku";
    mcpConfigPath: string;
    prompt?: string;
}): string[];
/** Items (= extractor launches) per batch, default and hard ceiling. */
export declare const DRAIN_ITEMS_PER_RUN_DEFAULT = 10;
export declare const DRAIN_ITEMS_PER_RUN_MAX = 100;
/** Per-item runtime cap. A hung CLI (network stall, a new interactive gate
 *  after a CLI upgrade) used to block every future drain until the daemon
 *  restarted (soak finding 2). The ceiling stays under 3x the 10-minute stale
 *  window so a capped child cannot sit on its claim for long after stale
 *  recovery would have reclaimed it. */
export declare const DRAIN_ITEM_TIMEOUT_DEFAULT_MS: number;
export declare const DRAIN_ITEM_TIMEOUT_MIN_MS = 60000;
export declare const DRAIN_ITEM_TIMEOUT_MAX_MS: number;
/** SIGTERM first, then SIGKILL this long after if the group is still alive. */
export declare const DRAIN_KILL_GRACE_MS = 30000;
/** Default daily cap on extractor launches (one launch = one item). */
export { DRAIN_MAX_DAILY_DEFAULT };
/** Bytes of the child's log appended to a failed run's maintenance_runs row. */
export declare const DRAIN_LOG_TAIL_BYTES = 500;
/** Pure: LAQRUMCODE_AUTO_DRAIN_ITEMS_PER_RUN, clamped to 1..100. */
export declare function resolveDrainItemsPerRun(env?: NodeJS.ProcessEnv): number;
/** Pure: LAQRUMCODE_AUTO_DRAIN_ITEM_TIMEOUT_MS, clamped to 1..30 minutes. */
export declare function resolveDrainItemTimeoutMs(env?: NodeJS.ProcessEnv): number;
/** Pure: LAQRUMCODE_AUTO_DRAIN_MAX_DAILY (launches = items per day), 0 = unlimited. */
export declare function resolveDrainMaxDaily(env?: NodeJS.ProcessEnv): number;
/** Pure: how to terminate a drain child together with everything it started
 *  (the CLI runs the MCP relay as its own child). POSIX: the child was
 *  spawned detached, so it leads its own process group — signal the group.
 *  Windows has no process groups or SIGTERM for a console-less tree:
 *  `taskkill /T /F` ends the tree. */
export declare function drainKillPlan(plat: NodeJS.Platform, pid: number, signal: "SIGTERM" | "SIGKILL"): {
    kind: "group";
    target: number;
    signal: "SIGTERM" | "SIGKILL";
} | {
    kind: "taskkill";
    command: string;
    args: string[];
};
/** The last `maxBytes` of what one child wrote to the drain log (from
 *  `fromOffset`, where its header ended), redacted and stripped of structural
 *  tags, as one line — for the failed run's maintenance_runs row (soak
 *  finding 7: a fast failure from a changed CLI flag recorded only an exit
 *  code). "" when nothing was written or the log is unreadable. */
export declare function readDrainLogTail(path: string, fromOffset: number, maxBytes?: number): string;
/** Spawn indirection so tests can run a batch against a stand-in process
 *  instead of the real CLI. Production always uses child_process.spawn. */
type DrainSpawn = (command: string, args: string[], options: Parameters<typeof spawn>[2]) => ChildProcess;
/** The failure-backoff state (module-level below; pure here so the
 *  launch-bound test drives the exact policy the scheduler uses). */
export interface DrainBackoff {
    consecutiveFastFailures: number;
    drainCooldownUntil: number;
    consecutiveNonCommits: number;
}
/** Pure: the backoff after one finished item. A commit resets everything; a
 *  failure ("fast-failure") counts toward the exponential cooldown; every
 *  item without a commit extends the non-commit streak classifyDrainExit
 *  reads. */
export declare function nextDrainBackoff(st: DrainBackoff, outcome: "progress" | "fast-failure" | "neutral", committed: boolean, now: number): DrainBackoff;
/**
 * One drain batch: under the lock, run up to itemsPerRun items, one fresh
 * process each, sequentially. Stops at the first fast failure (the existing
 * backoff then gates the next batch), when the queue is empty, at the daily
 * cap, or on shutdown. Resolves when the batch is over.
 */
declare function runDrainBatch(state: GlobalPluginState, opts: DrainSchedulerOpts, reason: string): Promise<{
    spawned: boolean;
    reason?: string;
    items?: number;
}>;
/** Whether queued work is being processed in the background here: the
 *  scheduler is armed (not LAQRUMCODE_AUTO_DRAIN=0) and a claude binary was
 *  found. The session hooks only ask the conversation's own model to drain
 *  (with a subagent) when this is false. */
export declare function autoDrainHandlesQueue(): boolean;
/** Start the periodic drain scheduler. Idempotent — calling twice is a no-op. */
export declare function startDrainScheduler(state: GlobalPluginState, opts: DrainSchedulerOpts): void;
/** Grace between the shutdown SIGTERM and the SIGKILL of a drain child's
 *  tree. Short: the daemon's shutdown watchdog exits after 8 s. */
export declare const DRAIN_SHUTDOWN_KILL_GRACE_MS = 3000;
/** Stop the periodic drain scheduler (call during shutdown). Resolves once a
 *  running child's tree is gone (SIGTERM, then SIGKILL after `graceMs`). */
export declare function stopDrainScheduler(graceMs?: number): Promise<void>;
/** Event-driven trigger — call from SessionEnd handler after items get queued. */
export declare function triggerDrainCheck(state: GlobalPluginState, opts: DrainSchedulerOpts, reason?: string): void;
/**
 * Test-only exports. Not part of the public API.
 * @internal
 */
export declare const __testing: {
    findClaudeBin: typeof findClaudeBin;
    resolveClaudeBin: typeof resolveClaudeBin;
    drainSpawnNeedsShell: typeof drainSpawnNeedsShell;
    resetClaudeBinCache: () => void;
    tryAcquireLock: typeof tryAcquireLock;
    releaseLock: typeof releaseLock;
    isPidAlive: typeof isPidAlive;
    readSpending: typeof readSpending;
    bumpSpending: typeof bumpSpending;
    pruneStaleSpending: typeof pruneStaleSpending;
    todayUtc: typeof todayUtc;
    spendingFilePath: typeof spendingFilePath;
    legacySpendingFilePath: typeof legacySpendingFilePath;
    pidFilePath: typeof pidFilePath;
    readLockMarker: typeof readLockMarker;
    writeDaemonInterimMarker: typeof writeDaemonInterimMarker;
    writeChildMarker: typeof writeChildMarker;
    cmdlineLooksLikeDrainer: typeof cmdlineLooksLikeDrainer;
    buildDrainEnv: typeof buildDrainEnv;
    buildDrainArgs: typeof buildDrainArgs;
    writeDrainMcpConfig: typeof writeDrainMcpConfig;
    quoteArgForCmd: typeof quoteArgForCmd;
    drainWorkDir: typeof drainWorkDir;
    recordDrainRun: typeof recordDrainRun;
    classifyDrainOutcome: typeof classifyDrainOutcome;
    drainOutcomeToStatus: typeof drainOutcomeToStatus;
    readDrainLogTail: typeof readDrainLogTail;
    drainKillPlan: typeof drainKillPlan;
    runDrainBatch: typeof runDrainBatch;
    SPENDING_PRUNE_THRESHOLD_BYTES: number;
    /** Replace the process launcher (null restores child_process.spawn). */
    setDrainSpawnForTest: (fn: DrainSpawn | null) => void;
    /** Mark the scheduler armed without starting timers or a batch. */
    setSchedulerStartedForTest: (v: boolean) => void;
    backoffState: () => {
        consecutiveFastFailures: number;
        drainCooldownUntil: number;
        consecutiveNonCommits: number;
    };
    soulLaneBackoffState: () => {
        consecutiveFastFailures: number;
        drainCooldownUntil: number;
        consecutiveNonCommits: number;
    };
};
