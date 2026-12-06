import {
  chmodSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { userInfo } from "node:os";
import { spawn, execFile, execFileSync, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { promisify } from "node:util";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { log } from "./log.js";
import { errorMessage } from "./errors.js";

const execFileAsync = promisify(execFile);

interface PlatformEntry {
  platform: string;
  ext: string;
  binaryName: string;
  sha256: string | null;
}

interface Manifest {
  surrealdb: {
    version: string;
    releaseUrl: string;
    platforms: Record<string, PlatformEntry>;
  };
  embeddingModel: {
    name: string;
    url: string;
    sha256: string | null;
  };
  rerankerModel?: {
    name: string;
    url: string;
    sha256: string | null;
  };
  nodeLlamaCpp?: {
    version: string;
    mainTarballUrl: string;
    mainSha256: string;
    platformTarballUrl: string;
    platforms: Record<string, { name: string; sha256: string }>;
  };
  ajv?: {
    ajvVersion: string;
    ajvFormatsVersion: string;
    ajvTarballUrl: string;
    ajvSha256: string;
    ajvFormatsTarballUrl: string;
    ajvFormatsSha256: string;
  };
}

export interface BootstrapResult {
  npmInstall: { ran: boolean; durationMs: number };
  surrealBinary: { path: string; provisioned: boolean; sizeBytes: number };
  surrealServer: { url: string; pid: number | null; managed: boolean; user: string; pass: string };
  embeddingModel: { path: string; provisioned: boolean; sizeBytes: number };
  rerankerModel: { path: string | null; provisioned: boolean; sizeBytes: number; skipped: boolean };
  nodeLlamaCpp: { mainPath: string | null; provisioned: boolean };
  ajv: { provisioned: boolean; nodeModulesDir: string | null };
  totalDurationMs: number;
}

export interface BootstrapInput {
  pluginDir: string;
  cacheDir: string;
  dataDir: string;
  modelPath: string;
  rerankerModelPath?: string;
  rerankerEnabled?: boolean;
  surrealBinPathOverride: string | null;
  surrealUrlOverride: string | undefined;
  surrealUser: string;
  surrealPass: string;
  /** Phase 3: true when the operator explicitly configured credentials
   *  (plugin config or SURREAL_USER/SURREAL_PASS env). When false/absent,
   *  surrealUser/surrealPass are the legacy root:root DEFAULTS and external-
   *  target auth prefers the managed cred file over them (see
   *  buildExternalCredChain). */
  surrealCredsExplicit?: boolean;
}

let managedSurreal: ChildProcess | null = null;

// ── C1/C2: managed-SurrealDB child supervision ─────────────────────────────
// The managed child is spawned detached+unref'd (Option A) so it OUTLIVES the
// daemon/MCP process. C1: before this, nothing watched it — a dead or
// crash-looping child was a permanent SILENT failure (bootstrap() runs once;
// ensureConnected reconnects the WS but never re-spawns the OS process). The
// supervisor below attaches `exit`/`error` listeners at spawn time and respawns
// with BOUNDED exponential backoff. C2: if respawns crash-loop (the store is
// likely corrupt / unstartable), it STOPS, enters a loud DEGRADED state, and
// surfaces via a maintenance_runs error row — it NEVER auto-deletes or
// quarantines the data dir (a false positive at 1M installs would mass-destroy
// users' graphs; recovery is a human/opt-in decision).

/** Minimal structural view of SurrealStore the supervisor needs to surface a
 *  degraded state. Structural (not an import of SurrealStore) so bootstrap.ts
 *  stays free of an engine-store dependency and there is no import cycle —
 *  surreal.ts registers itself via registerSurrealSupervisorStore(). */
interface SupervisorStore {
  isAvailable(): boolean;
  queryExec(sql: string, bindings?: Record<string, unknown>): Promise<void>;
}

/** Everything spawnManagedSurreal needs to RE-spawn an identical child. Captured
 *  on the first managed spawn so the exit handler can reconstruct the process
 *  without re-running the whole bootstrap. */
interface RespawnParams {
  binPath: string;
  dataDir: string;
  port: number;
  user: string;
  pass: string;
  cacheDir: string;
}

/** Crash-loop window: >= MAX_RESTARTS unexpected exits within WINDOW_MS trips
 *  the cap → STOP respawning, mark degraded, surface loudly. Tuned so a genuine
 *  transient (one bad shutdown, an OOM kill) self-heals, but a child that cannot
 *  stay up (corrupt SurrealKV, port permanently stolen, bad binary) is caught
 *  fast instead of fork-bombing. */
const SUPERVISOR_MAX_RESTARTS = 5;
const SUPERVISOR_WINDOW_MS = 60_000;
/** Bounded exponential backoff between respawns: 0.5s, 1s, 2s, 4s, then capped
 *  at 8s. A floor of >0 prevents a tight respawn loop from pegging a CPU even
 *  before the crash-loop cap trips. */
const SUPERVISOR_BACKOFF_MS = [500, 1_000, 2_000, 4_000, 8_000];
/** After the crash-loop cap trips, ONE respawn is attempted per interval for
 *  the rest of the process's life. The fast path above gives up quickly (a
 *  corrupt store must not fork-bomb), but a transient cause (disk full, a port
 *  briefly taken) used to leave memory dead until the daemon happened to
 *  restart — weeks on a host with a permanently open session. */
const SUPERVISOR_SLOW_RETRY_MS = 15 * 60_000;
/** A slow-retry child that stays up this long counts as recovered: degraded is
 *  cleared and the crash-loop window reset. Same span as the window itself. */
const SUPERVISOR_STABLE_MS = SUPERVISOR_WINDOW_MS;

const supervisorState = {
  /** Set true ONLY by shutdownManagedSurreal({force}) (intentional teardown) so
   *  the exit handler does NOT respawn on a deliberate kill. */
  shuttingDown: false,
  /** Latched true once the crash-loop cap trips. Stops all further respawns for
   *  the process lifetime (a fresh daemon boot re-runs bootstrap → re-spawns →
   *  resets this). */
  degraded: false,
  /** Timestamps (ms) of recent unexpected exits, pruned to the sliding window. */
  exitTimes: [] as number[],
  /** Idempotency guard: a respawn is scheduled/in-flight. Prevents a stray
   *  second `exit`/`error` event (some platforms emit both) from launching two
   *  children racing for the same port. */
  respawning: false,
  /** Captured spawn args for the managed child; null until the first managed
   *  spawn. The reuse / external-DB / SURREAL_URL paths never set this, so the
   *  supervisor stays inert for instances whose lifecycle we don't own. */
  params: null as RespawnParams | null,
  /** Registered SurrealStore for surfacing the degraded state (best-effort). */
  store: null as SupervisorStore | null,
  /** Pending backoff timer, so shutdown can cancel a scheduled respawn. */
  timer: null as ReturnType<typeof setTimeout> | null,
  /** Degraded mode: the next slow-retry respawn. */
  slowTimer: null as ReturnType<typeof setTimeout> | null,
  /** Degraded mode: armed after a slow-retry spawn; fires when it stayed up. */
  stableTimer: null as ReturnType<typeof setTimeout> | null,
  /** Slow-retry respawns attempted since the cap tripped (reset on recovery). */
  slowRetries: 0,
  /** When degraded was entered / when the next slow retry is due (ms epoch). */
  degradedSince: null as number | null,
  nextRetryAt: null as number | null,
  lastReason: "",
};

function clearSupervisorTimers(): void {
  for (const k of ["timer", "slowTimer", "stableTimer"] as const) {
    const t = supervisorState[k];
    if (t) clearTimeout(t);
    supervisorState[k] = null;
  }
  supervisorState.nextRetryAt = null;
}

/** Wire the SurrealStore the supervisor uses to surface a DEGRADED state via a
 *  maintenance_runs error row (memory_health then goes RED). Called by
 *  SurrealStore's constructor (surreal.ts) so no cross-module daemon wiring is
 *  needed; idempotent (last writer wins). Exported for that call + unit tests. */
export function registerSurrealSupervisorStore(store: SupervisorStore | null): void {
  supervisorState.store = store;
}

/** Re-arm the supervisor for a process that is taking ownership of a freshly
 *  spawned managed child (the bootstrap() fresh-spawn path). Clears any stale
 *  shutdown/degraded state + the restart-window history so a prior incarnation
 *  in the same process (a test, or a re-bootstrap) cannot leave shuttingDown
 *  latched and silently suppress all supervision. Respawn callers do NOT invoke
 *  this — the crash-loop window is intentionally preserved across respawns. */
function armSupervisorForFreshSpawn(): void {
  supervisorState.shuttingDown = false;
  supervisorState.degraded = false;
  supervisorState.exitTimes = [];
  supervisorState.respawning = false;
  supervisorState.slowRetries = 0;
  supervisorState.degradedSince = null;
  clearSupervisorTimers();
}

/** Test-only: reset the supervisor between cases (module state is process-wide).
 *  Cancels any pending respawn timer so a leftover timer can't fire across
 *  tests. Not used in production. */
export function __resetSupervisorForTest(): void {
  clearSupervisorTimers();
  supervisorState.shuttingDown = false;
  supervisorState.degraded = false;
  supervisorState.exitTimes = [];
  supervisorState.respawning = false;
  supervisorState.params = null;
  supervisorState.store = null;
  supervisorState.slowRetries = 0;
  supervisorState.degradedSince = null;
  supervisorState.lastReason = "";
  managedSurreal = null;
}

/** Test-only inspection of supervisor state (avoids exporting the mutable
 *  object directly). */
export function __getSupervisorState(): {
  degraded: boolean;
  shuttingDown: boolean;
  restartsInWindow: number;
} {
  return {
    degraded: supervisorState.degraded,
    shuttingDown: supervisorState.shuttingDown,
    restartsInWindow: supervisorState.exitTimes.length,
  };
}

/** Degraded state of the managed-SurrealDB supervisor, read from memory.
 *  While the database is down nothing can be read from it (the maintenance_runs
 *  row cannot even be written), so memory_health and the hook output use this. */
export interface SupervisorStatus {
  degraded: boolean;
  degradedSince: number | null;
  nextRetryAt: number | null;
  slowRetries: number;
  lastReason: string;
}

export function getSupervisorStatus(): SupervisorStatus {
  return {
    degraded: supervisorState.degraded,
    degradedSince: supervisorState.degradedSince,
    nextRetryAt: supervisorState.nextRetryAt,
    slowRetries: supervisorState.slowRetries,
    lastReason: supervisorState.lastReason,
  };
}

/** One-paragraph notice for hook output while degraded, else null. */
export function supervisorDegradedNotice(now = Date.now()): string | null {
  const st = getSupervisorStatus();
  if (!st.degraded) return null;
  const next = st.nextRetryAt != null ? `next automatic restart attempt in ~${Math.max(1, Math.ceil((st.nextRetryAt - now) / 60_000))} min` : "an automatic restart attempt is in progress";
  return (
    "[laqrumcode] WARNING: the memory database (managed SurrealDB) is DOWN — it crashed repeatedly and " +
    `laqrumcode stopped restarting it rapidly; ${next}. Memory recall and saving are unavailable until it ` +
    "recovers. Tell the user; details are in ~/.laqrumcode/cache/daemon.log."
  );
}

/** Surface a managed-child supervision failure LOUDLY (C2). Writes a
 *  maintenance_runs row job='surrealSupervisor' status='error' so memory_health
 *  goes RED, and logs the data-dir + an actionable recovery hint. NEVER touches
 *  the data dir. Best-effort: a store that is unavailable (the most likely state
 *  when the DB child is down!) just gets the stderr log — the row is written on
 *  the next boot once the store reconnects, and the loud log is always present. */
function surfaceSupervisorDegraded(message: string): void {
  const dataDir = supervisorState.params?.dataDir ?? "(unknown)";
  log.error(
    `[bootstrap] managed SurrealDB SUPERVISOR DEGRADED: ${message}\n` +
      `  data dir: ${dataDir}\n` +
      `  The managed database child could not be kept running. laqrumcode has STOPPED\n` +
      `  respawning to avoid a crash loop and has NOT modified your data.\n` +
      `  If the store is corrupt, recover by restoring a backup, e.g.:\n` +
      `    surreal import --conn http://127.0.0.1:<port> --user <user> --pass <pass> \\\n` +
      `      --ns laqrum --db memory <your-export.surql>\n` +
      `  (or restore a gc-backup snapshot). laqrumcode will not auto-recover or delete the\n` +
      `  data dir — that is a human decision.`,
  );
  const store = supervisorState.store;
  if (!store) return;
  // Best-effort, fire-and-forget. isAvailable() gates the write the same way
  // maintenance.runJob does; a failure to record must never throw out of the
  // exit handler.
  void (async () => {
    try {
      if (!store.isAvailable()) return;
      await store.queryExec(`CREATE maintenance_runs CONTENT $data`, {
        data: {
          job: "surrealSupervisor",
          status: "error",
          rows_affected: 0,
          duration_ms: 0,
          error: `${message} data_dir=${dataDir}`.slice(0, 300),
        },
      });
    } catch {
      /* swallow — surfacing must not crash the supervisor */
    }
  })();
}

/** Record an unexpected exit timestamp and report whether the crash-loop cap
 *  has tripped within the sliding window. Pure-ish (mutates exitTimes); separated
 *  out so the test can assert the window math directly. */
function registerUnexpectedExit(now = Date.now()): { crashLoop: boolean } {
  const cutoff = now - SUPERVISOR_WINDOW_MS;
  supervisorState.exitTimes = supervisorState.exitTimes.filter((t) => t > cutoff);
  supervisorState.exitTimes.push(now);
  return { crashLoop: supervisorState.exitTimes.length >= SUPERVISOR_MAX_RESTARTS };
}

/** The exit/error handler attached to every managed child (initial spawn AND
 *  respawns). Decides: ignore (intentional shutdown / already degraded), or
 *  respawn with backoff, or trip the crash-loop cap and degrade. Async only so
 *  the awaited respawn settles; all throws are contained. */
async function onManagedChildExit(reason: string): Promise<void> {
  // Intentional teardown → do nothing (never respawn).
  if (supervisorState.shuttingDown) return;
  // Degraded: no fast respawn — only the slow retry. A slow-retry child that
  // dies before it proved stable just schedules the next attempt.
  if (supervisorState.degraded) {
    supervisorState.lastReason = reason;
    if (supervisorState.stableTimer) { clearTimeout(supervisorState.stableTimer); supervisorState.stableTimer = null; }
    scheduleSlowRetry();
    return;
  }
  // No captured params → not a child whose lifecycle we own (reuse / external).
  if (!supervisorState.params) return;
  // Idempotency: a respawn already scheduled/in-flight swallows duplicate events
  // (e.g. an 'error' immediately followed by 'exit' for the same death).
  if (supervisorState.respawning) return;

  const { crashLoop } = registerUnexpectedExit();
  if (crashLoop) {
    // C2: STOP fast respawning. Mark degraded, surface loudly, do NOT touch
    // data — then fall back to one slow retry per SUPERVISOR_SLOW_RETRY_MS.
    supervisorState.degraded = true;
    supervisorState.degradedSince = Date.now();
    supervisorState.lastReason = reason;
    surfaceSupervisorDegraded(
      `managed SurrealDB child exited >= ${SUPERVISOR_MAX_RESTARTS} times within ` +
        `${SUPERVISOR_WINDOW_MS / 1000}s (last: ${reason}); crash-loop cap tripped — ` +
        `retrying once every ${SUPERVISOR_SLOW_RETRY_MS / 60_000} min`,
    );
    scheduleSlowRetry();
    return;
  }

  // Bounded exponential backoff, indexed by how many restarts we've already
  // attempted in this window (clamped to the last/largest entry).
  const idx = Math.min(supervisorState.exitTimes.length - 1, SUPERVISOR_BACKOFF_MS.length - 1);
  const delay = SUPERVISOR_BACKOFF_MS[Math.max(0, idx)];
  log.warn(
    `[bootstrap] managed SurrealDB child ${reason} unexpectedly — respawning in ${delay}ms ` +
      `(restart ${supervisorState.exitTimes.length}/${SUPERVISOR_MAX_RESTARTS} within ` +
      `${SUPERVISOR_WINDOW_MS / 1000}s window)`,
  );
  supervisorState.respawning = true;
  await new Promise<void>((resolve) => {
    supervisorState.timer = setTimeout(resolve, delay);
    // Don't keep the event loop alive solely for a pending respawn.
    supervisorState.timer.unref?.();
  });
  supervisorState.timer = null;
  // Re-check shutdown AFTER the backoff: a shutdown that arrived during the wait
  // must abort the respawn (otherwise we'd resurrect a child the operator killed).
  if (supervisorState.shuttingDown || supervisorState.degraded) {
    supervisorState.respawning = false;
    return;
  }
  const p = supervisorState.params;
  try {
    // NB: the spawn is assigned to a local and the local is awaited (instead of
    // awaiting the call expression inline) so the lint-managed-cred-wiring
    // invariant — which scans for the first inline await-call token to locate
    // bootstrap()'s fresh-spawn site — still resolves to that site, not this
    // respawn. Behaviour is identical to awaiting the call directly.
    const respawn = spawnManagedSurreal(p.binPath, p.dataDir, p.port, p.user, p.pass, p.cacheDir);
    await respawn;
    log.warn(`[bootstrap] managed SurrealDB child respawned (pid=${managedSurreal?.pid ?? "?"})`);
  } catch (e) {
    // A respawn that THROWS (e.g. spawn() EACCES) counts as another failure —
    // record it so a persistent inability to even launch trips the cap rather
    // than silently giving up. Schedule the next attempt via a synthetic exit.
    log.error(`[bootstrap] managed SurrealDB respawn failed: ${errorMessage(e)}`);
    supervisorState.respawning = false;
    await onManagedChildExit("respawn-failed");
    return;
  }
  supervisorState.respawning = false;
}

/** Degraded mode: arm the next slow-retry respawn (one pending at a time). */
function scheduleSlowRetry(): void {
  if (supervisorState.shuttingDown || !supervisorState.params) return;
  if (supervisorState.slowTimer) return;
  supervisorState.nextRetryAt = Date.now() + SUPERVISOR_SLOW_RETRY_MS;
  supervisorState.slowTimer = setTimeout(() => {
    supervisorState.slowTimer = null;
    void attemptSlowRetry();
  }, SUPERVISOR_SLOW_RETRY_MS);
  // Like the fast backoff: a pending retry never keeps the process alive.
  supervisorState.slowTimer.unref?.();
}

/** Degraded mode: one respawn. Recovery is declared only once the child has
 *  stayed up SUPERVISOR_STABLE_MS; an earlier exit routes back through
 *  onManagedChildExit, which schedules the next attempt. Never throws. */
async function attemptSlowRetry(): Promise<void> {
  supervisorState.nextRetryAt = null;
  if (supervisorState.shuttingDown || !supervisorState.degraded || !supervisorState.params) return;
  supervisorState.slowRetries++;
  const p = supervisorState.params;
  log.warn(`[bootstrap] managed SurrealDB supervisor DEGRADED — slow-retry respawn attempt ${supervisorState.slowRetries}`);
  try {
    const respawn = spawnManagedSurreal(p.binPath, p.dataDir, p.port, p.user, p.pass, p.cacheDir);
    await respawn;
  } catch (e) {
    log.error(`[bootstrap] managed SurrealDB slow-retry respawn failed: ${errorMessage(e)}`);
    supervisorState.lastReason = `respawn-failed (${errorMessage(e)})`;
    scheduleSlowRetry();
    return;
  }
  if (supervisorState.shuttingDown || !supervisorState.degraded) return;
  if (supervisorState.stableTimer) clearTimeout(supervisorState.stableTimer);
  supervisorState.stableTimer = setTimeout(() => {
    supervisorState.stableTimer = null;
    if (supervisorState.shuttingDown || !supervisorState.degraded) return;
    // A slow retry already scheduled means the child died meanwhile.
    if (supervisorState.slowTimer) return;
    log.warn(
      `[bootstrap] managed SurrealDB recovered after ${supervisorState.slowRetries} slow-retry attempt(s) — ` +
        `supervisor back to normal (fast respawn re-armed)`,
    );
    supervisorState.degraded = false;
    supervisorState.degradedSince = null;
    supervisorState.exitTimes = [];
    supervisorState.slowRetries = 0;
  }, SUPERVISOR_STABLE_MS);
  supervisorState.stableTimer.unref?.();
}

/** Resolve the plugin root from this file's compiled location.
 *
 *  Three runtime layouts to handle:
 *    1. Compiled tsc: bootstrap.js at <plugin>/dist/engine/ — walk up 2.
 *    2. esbuild bundle: bundle.cjs at <plugin>/dist/daemon/ — walk up 2.
 *    3. SEA executable: binary at <plugin>/bin/laqrumcode-daemon-<platform>
 *       — walk up 1 (NOT 2; the SEA binary lives in bin/, not dist/engine/).
 *
 *  Under SEA (CJS-in-binary), import.meta.url is undefined and fileURLToPath
 *  throws — caught and we use process.execPath instead.
 *
 *  LAQRUMCODE_PLUGIN_DIR env var always wins for explicit overrides (tests,
 *  unusual install layouts).
 */
export function resolvePluginDir(): string {
  if (process.env.LAQRUMCODE_PLUGIN_DIR) return process.env.LAQRUMCODE_PLUGIN_DIR;
  try {
    const moduleDir = dirname(fileURLToPath(import.meta.url));
    // bootstrap.js at <pluginDir>/dist/engine/ — walk up two levels.
    return join(moduleDir, "..", "..");
  } catch {
    // SEA / CJS path: process.execPath is the SEA binary at
    // <pluginDir>/bin/laqrumcode-{daemon,mcp}-<platform>. Walk up ONE level.
    return join(dirname(process.execPath), "..");
  }
}

function detectPlatformKey(): string {
  const arch =
    process.arch === "x64" ? "x64" : process.arch === "arm64" ? "arm64" : process.arch;
  return `${process.platform}-${arch}`;
}

/**
 * Per-host inactivity (in ms) the download watchdog tolerates with NO bytes
 * before it tears the transfer down. Exported so the regression test can drive
 * it without waiting the production interval.
 */
export const DOWNLOAD_INACTIVITY_MS = 30_000;

/**
 * How long (ms) to wait for the CONNECTION + RESPONSE HEADERS only. This is a
 * short, scoped bound: a CDN that accepts the TCP connect but never sends a
 * status line must not hang bootstrap. It is cleared the instant fetch()
 * resolves with headers, so it can NEVER abort a healthy body stream that is
 * slow-but-progressing (R5) — the body phase is governed solely by the
 * per-chunk inactivity watchdog below.
 */
const DOWNLOAD_CONNECT_TIMEOUT_MS = 30_000;

export async function downloadFile(
  url: string,
  destPath: string,
  expectedSha256: string | null,
  // Test seam: override the watchdog/connect bounds so the regression test runs
  // in milliseconds instead of the 30s production interval. Production callers
  // pass three args; the defaults preserve the prior behavior.
  opts?: { inactivityMs?: number; connectTimeoutMs?: number },
): Promise<{ sizeBytes: number }> {
  const INACTIVITY_MS = opts?.inactivityMs ?? DOWNLOAD_INACTIVITY_MS;
  const CONNECT_TIMEOUT_MS = opts?.connectTimeoutMs ?? DOWNLOAD_CONNECT_TIMEOUT_MS;

  // R5: bound ONLY the connection/headers phase, not the whole body stream. A
  // fixed total-duration AbortSignal on the body would abort a healthy
  // slow-but-progressing large download (BGE-M3 ~420MB / reranker ~606MB) on a
  // modest link — a deterministic cold-start failure. Use an AbortController
  // whose timer we clear the moment headers arrive, so the body phase is never
  // wall-clock-capped. The per-chunk inactivity watchdog (below) is the only
  // body-phase guard; it alone distinguishes "wedged" from "slow".
  const connectController = new AbortController();
  const connectTimer = setTimeout(() => {
    connectController.abort(
      new Error(`download connect timeout: no response headers within ${CONNECT_TIMEOUT_MS}ms for ${url}`),
    );
  }, CONNECT_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(url, { redirect: "follow", signal: connectController.signal });
  } finally {
    // Headers are in (or the connect aborted/failed). Either way the connect
    // bound has done its job — disarm it so it can't fire against the body read.
    clearTimeout(connectTimer);
  }
  if (!res.ok) {
    throw new Error(`download failed: ${res.status} ${res.statusText} for ${url}`);
  }
  if (!res.body) {
    throw new Error(`download returned empty body: ${url}`);
  }

  await mkdir(dirname(destPath), { recursive: true });
  const tmpPath = `${destPath}.partial`;
  const writer = createWriteStream(tmpPath);
  let bytes = 0;
  const hasher = expectedSha256 ? createHash("sha256") : null;

  // R14/R15: stream via pipeline() instead of a manual write/drain loop.
  //   - R14 (writer fd leak): pipeline() destroys the destination stream on a
  //     source error AND on a transform error, so the .partial fd is always
  //     closed even when the transfer throws mid-stream. The old try/finally
  //     only cleared the stall timer — writer.end() was skipped on throw.
  //   - R15 (drain hang): pipeline() propagates write-side errors (ENOSPC/EIO)
  //     and rejects, where the old `writer.once("drain")` had no error/reject
  //     path and would park forever.
  //
  // The Source is the fetch body normalized to a Node Readable. The Transform
  // is a pass-through that (a) counts bytes, (b) feeds the sha256 hasher, and
  // (c) re-arms the inactivity watchdog on every chunk. The watchdog destroys
  // the SOURCE on stall; pipeline then rejects and tears down every stage.
  const source = toNodeReadable(res.body);

  // R5 + watchdog: per-chunk inactivity timer. Reset on every chunk; if no
  // chunk arrives within INACTIVITY_MS, destroy the source so pipeline()
  // rejects (same shape as a pre-existing network error) instead of hanging.
  // The leftover .partial is harmless — a retry truncates+overwrites it via
  // createWriteStream and rename only fires after a clean finish + hash check.
  let stallTimer: ReturnType<typeof setTimeout> | undefined;
  const armStallTimer = () => {
    if (stallTimer) clearTimeout(stallTimer);
    stallTimer = setTimeout(() => {
      source.destroy(
        new Error(
          `download stalled: no data for ${INACTIVITY_MS}ms after ${bytes} bytes for ${url}`,
        ),
      );
    }, INACTIVITY_MS);
  };

  const meter = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      armStallTimer(); // progress — reset the inactivity deadline
      if (hasher) hasher.update(chunk);
      bytes += chunk.length;
      cb(null, chunk);
    },
  });

  try {
    armStallTimer(); // arm before the first byte so a never-starting body trips
    // pipeline closes writer on completion AND destroys all stages on any
    // error (source stall, network reset, write error). No manual end()/destroy.
    await pipeline(source, meter, writer);
  } catch (err) {
    // Defense-in-depth: pipeline already destroyed the writer, but ensure the
    // partial file is gone so a retry starts clean and no fd is left dangling.
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  } finally {
    if (stallTimer) clearTimeout(stallTimer);
  }

  if (hasher && expectedSha256) {
    const actual = hasher.digest("hex");
    if (actual !== expectedSha256) {
      await rm(tmpPath, { force: true });
      throw new Error(
        `sha256 mismatch for ${url}: expected ${expectedSha256}, got ${actual}`,
      );
    }
  }

  await rename(tmpPath, destPath);
  return { sizeBytes: bytes };
}

/** Normalize a fetch() body to a Node Readable for pipeline().
 *
 *  Node's global fetch returns a WHATWG ReadableStream (web stream). pipeline()
 *  from node:stream/promises wants a Node stream. Readable.fromWeb() bridges it
 *  and — critically for the watchdog — propagates Readable.destroy(err) back to
 *  the web stream's cancel(), so destroying the returned Readable on stall
 *  actually tears down the underlying socket. If fromWeb is unavailable or the
 *  body is already a Node Readable (some runtimes/mocks), fall back to
 *  Readable.from over the async-iterable. */
function toNodeReadable(body: unknown): Readable {
  if (body instanceof Readable) return body;
  const fromWeb = (Readable as unknown as { fromWeb?: (s: unknown) => Readable }).fromWeb;
  if (typeof fromWeb === "function") {
    return fromWeb(body);
  }
  return Readable.from(body as AsyncIterable<Uint8Array>);
}

async function ensureNpmDeps(
  pluginDir: string,
): Promise<{ ran: boolean; durationMs: number }> {
  const nodeModules = join(pluginDir, "node_modules");
  if (existsSync(nodeModules)) {
    return { ran: false, durationMs: 0 };
  }
  // Skip when no package.json is adjacent — under SEA the binary stands alone
  // (deps are bundled inline + native pieces downloaded separately into the
  // cache), and LAQRUMCODE_SKIP_NPM_CI is an explicit opt-out for advanced setups.
  if (!existsSync(join(pluginDir, "package.json"))) {
    return { ran: false, durationMs: 0 };
  }
  if (process.env.LAQRUMCODE_SKIP_NPM_CI === "1") {
    return { ran: false, durationMs: 0 };
  }
  log.info(
    `[bootstrap] node_modules missing under ${pluginDir} — running 'npm ci --omit=dev' (one-time first-run cost, ~1-2 min)`,
  );
  const start = Date.now();
  // Pass --prefix so we install into the plugin dir even if cwd is elsewhere.
  // On Windows, npm is actually npm.cmd — Node's execFile won't resolve .cmd
  // files without shell mode (per child_process docs). Without this flag,
  // bootstrap silently hangs or errors on every Windows install.
  // --ignore-scripts: no dependency install script runs on the user's machine
  // (the only production one is node-llama-cpp's postinstall, which can build
  // from source; the prebuilt binary loads without it).
  await execFileAsync("npm", ["ci", "--omit=dev", "--ignore-scripts", "--prefix", pluginDir], {
    env: { ...process.env, npm_config_yes: "true" },
    maxBuffer: 200 * 1024 * 1024, // npm output for native deps can be chatty
    shell: process.platform === "win32",
  });
  return { ran: true, durationMs: Date.now() - start };
}

async function ensureSurrealBinary(
  cacheDir: string,
  manifest: Manifest,
  override: string | null,
): Promise<{ path: string; provisioned: boolean; sizeBytes: number }> {
  if (override) {
    if (!existsSync(override)) {
      throw new Error(`SURREAL_BIN_PATH points to missing file: ${override}`);
    }
    return { path: override, provisioned: false, sizeBytes: statSync(override).size };
  }
  const platformKey = detectPlatformKey();
  const platform = manifest.surrealdb.platforms[platformKey];
  if (!platform) {
    throw new Error(
      `laqrumcode bootstrap does not have a SurrealDB binary mapping for platform "${platformKey}". ` +
        `Supported: ${Object.keys(manifest.surrealdb.platforms).join(", ")}. ` +
        `Workaround: install SurrealDB ${manifest.surrealdb.version} manually and set SURREAL_BIN_PATH, ` +
        `or point SURREAL_URL at an existing SurrealDB instance.`,
    );
  }
  const versionedDir = join(cacheDir, `surreal-${manifest.surrealdb.version}`);
  const binPath = join(versionedDir, platform.binaryName);
  if (existsSync(binPath)) {
    return { path: binPath, provisioned: false, sizeBytes: statSync(binPath).size };
  }
  const url = manifest.surrealdb.releaseUrl
    .replaceAll("{version}", manifest.surrealdb.version)
    .replaceAll("{platform}", platform.platform)
    .replaceAll("{ext}", platform.ext);
  log.info(
    `[bootstrap] Downloading SurrealDB ${manifest.surrealdb.version} for ${platformKey}: ${url}`,
  );
  const archivePath = join(versionedDir, `surreal.${platform.ext}`);
  const dl = await downloadFile(url, archivePath, platform.sha256);

  if (platform.ext === "tgz" || platform.ext === "tar.gz") {
    await execFileAsync("tar", ["-xzf", archivePath, "-C", versionedDir]);
    await rm(archivePath, { force: true });
  } else {
    // Single-file binary (Windows .exe). Move into place under the expected name.
    await rename(archivePath, binPath);
  }
  if (!existsSync(binPath)) {
    throw new Error(
      `extraction did not produce expected binary at ${binPath}. archive may have a different layout.`,
    );
  }
  if (process.platform !== "win32") {
    chmodSync(binPath, 0o755);
  }
  return { path: binPath, provisioned: true, sizeBytes: dl.sizeBytes };
}

/**
 * Download node-llama-cpp main package + matching platform binding into
 * <cacheDir>/native/ so SEA-built binaries (which have no adjacent
 * node_modules) can still resolve the dynamic import. Layout matches Node's
 * standard module resolution: the platform package goes under
 * <cacheDir>/native/node_modules/@node-llama-cpp/<platform>/ so when
 * node-llama-cpp's main code does require("@node-llama-cpp/<platform>"),
 * Node walks up from <cacheDir>/native/node-llama-cpp/dist/ and finds it.
 *
 * Sets LAQRUMCODE_NODE_LLAMA_CPP_PATH to the absolute index.js path so
 * src/engine/llama-loader.ts imports from the right place.
 *
 * Skipped when running under standard Node + node_modules (the existing
 * "node-llama-cpp" specifier resolves naturally).
 */
async function ensureNodeLlamaCpp(
  cacheDir: string,
  manifest: Manifest,
  pluginDir: string,
): Promise<{ mainPath: string | null; provisioned: boolean }> {
  // Skip if node_modules has node-llama-cpp adjacent (npm-ci'd plugin install
  // or dev tree). Cheap existsSync — saves the manifest lookup + work.
  if (existsSync(join(pluginDir, "node_modules", "node-llama-cpp", "package.json"))) {
    return { mainPath: null, provisioned: false };
  }
  if (!manifest.nodeLlamaCpp) {
    return { mainPath: null, provisioned: false };
  }
  const platformKey = detectPlatformKey();
  const platformMapping = manifest.nodeLlamaCpp.platforms[platformKey];
  if (!platformMapping) {
    log.warn(
      `[bootstrap] node-llama-cpp: no platform mapping for ${platformKey} — embeddings will fail unless LAQRUMCODE_NODE_LLAMA_CPP_PATH is set.`,
    );
    return { mainPath: null, provisioned: false };
  }
  const platformName = platformMapping.name;

  const version = manifest.nodeLlamaCpp.version;
  const nativeDir = join(cacheDir, "native");
  const mainDir = join(nativeDir, "node-llama-cpp");
  const mainEntry = join(mainDir, "dist", "index.js");
  const platformDir = join(nativeDir, "node_modules", "@node-llama-cpp", platformName);
  const platformPkg = join(platformDir, "package.json");

  // Idempotent: skip download if both already extracted.
  if (existsSync(mainEntry) && existsSync(platformPkg)) {
    process.env.LAQRUMCODE_NODE_LLAMA_CPP_PATH = mainEntry;
    return { mainPath: mainEntry, provisioned: false };
  }

  const mainUrl = manifest.nodeLlamaCpp.mainTarballUrl.replaceAll("{version}", version);
  const platformUrl = manifest.nodeLlamaCpp.platformTarballUrl
    .replaceAll("{version}", version)
    .replaceAll("{platform}", platformName);

  log.info(
    `[bootstrap] Downloading node-llama-cpp ${version} (main + ${platformName} binding) for ${platformKey}`,
  );
  const mainTarball = join(nativeDir, `node-llama-cpp-${version}.tgz`);
  const platformTarball = join(nativeDir, `${platformName}-${version}.tgz`);
  await downloadFile(mainUrl, mainTarball, manifest.nodeLlamaCpp.mainSha256);
  await downloadFile(platformUrl, platformTarball, platformMapping.sha256);

  // npm tarballs wrap contents in a "package/" prefix; --strip-components=1
  // unwraps that so the package files land directly in mainDir / platformDir.
  await mkdir(mainDir, { recursive: true });
  await mkdir(platformDir, { recursive: true });
  await execFileAsync("tar", ["-xzf", mainTarball, "-C", mainDir, "--strip-components=1"]);
  await execFileAsync("tar", ["-xzf", platformTarball, "-C", platformDir, "--strip-components=1"]);
  await rm(mainTarball, { force: true });
  await rm(platformTarball, { force: true });

  if (!existsSync(mainEntry)) {
    throw new Error(`node-llama-cpp tarball did not extract to expected path ${mainEntry}`);
  }
  process.env.LAQRUMCODE_NODE_LLAMA_CPP_PATH = mainEntry;
  return { mainPath: mainEntry, provisioned: true };
}

/** Download ajv + ajv-formats into <cacheDir>/native/node_modules/ so the
 *  bundled MCP client (laqrumcode-mcp under SEA) can resolve their dynamic
 *  require() calls at runtime. The MCP SDK uses ajv via dynamic require
 *  (createRequire(import.meta.url) → require("ajv/dist/runtime/...")) which
 *  esbuild can't statically resolve, so they MUST be externalized and
 *  available on Node's resolution path.
 *
 *  Caller (mcp-client startup) is responsible for prepending
 *  <cacheDir>/native/node_modules to NODE_PATH before invoking the
 *  bundled SEA. */
async function ensureAjv(
  cacheDir: string,
  manifest: Manifest,
  pluginDir: string,
): Promise<{ provisioned: boolean; nodeModulesDir: string | null }> {
  // Skip if local node_modules has both. dev tree fast-path.
  if (
    existsSync(join(pluginDir, "node_modules", "ajv", "package.json")) &&
    existsSync(join(pluginDir, "node_modules", "ajv-formats", "package.json"))
  ) {
    return { provisioned: false, nodeModulesDir: null };
  }
  if (!manifest.ajv) {
    return { provisioned: false, nodeModulesDir: null };
  }

  const nativeNodeModules = join(cacheDir, "native", "node_modules");
  const ajvDir = join(nativeNodeModules, "ajv");
  const ajvFormatsDir = join(nativeNodeModules, "ajv-formats");
  const bothPresent =
    existsSync(join(ajvDir, "package.json")) &&
    existsSync(join(ajvFormatsDir, "package.json"));
  if (bothPresent) {
    return { provisioned: false, nodeModulesDir: nativeNodeModules };
  }

  const ajvUrl = manifest.ajv.ajvTarballUrl.replaceAll("{version}", manifest.ajv.ajvVersion);
  const ajvFormatsUrl = manifest.ajv.ajvFormatsTarballUrl.replaceAll(
    "{version}",
    manifest.ajv.ajvFormatsVersion,
  );

  log.info(
    `[bootstrap] Downloading ajv ${manifest.ajv.ajvVersion} + ajv-formats ${manifest.ajv.ajvFormatsVersion} for SEA-bundle MCP client`,
  );
  const ajvTarball = join(nativeNodeModules, `ajv-${manifest.ajv.ajvVersion}.tgz`);
  const ajvFormatsTarball = join(
    nativeNodeModules,
    `ajv-formats-${manifest.ajv.ajvFormatsVersion}.tgz`,
  );
  await mkdir(ajvDir, { recursive: true });
  await mkdir(ajvFormatsDir, { recursive: true });
  await downloadFile(ajvUrl, ajvTarball, manifest.ajv.ajvSha256);
  await downloadFile(ajvFormatsUrl, ajvFormatsTarball, manifest.ajv.ajvFormatsSha256);

  // npm tarballs wrap contents in a "package/" prefix; strip-components=1
  // unwraps that so package files land directly in ajvDir / ajvFormatsDir.
  await execFileAsync("tar", ["-xzf", ajvTarball, "-C", ajvDir, "--strip-components=1"]);
  await execFileAsync("tar", [
    "-xzf",
    ajvFormatsTarball,
    "-C",
    ajvFormatsDir,
    "--strip-components=1",
  ]);
  await rm(ajvTarball, { force: true });
  await rm(ajvFormatsTarball, { force: true });

  if (!existsSync(join(ajvDir, "package.json")) || !existsSync(join(ajvFormatsDir, "package.json"))) {
    throw new Error("ajv tarballs did not extract to expected paths");
  }

  return { provisioned: true, nodeModulesDir: nativeNodeModules };
}

async function ensureEmbeddingModel(
  modelPath: string,
  manifest: Manifest,
): Promise<{ path: string; provisioned: boolean; sizeBytes: number }> {
  if (existsSync(modelPath)) {
    return { path: modelPath, provisioned: false, sizeBytes: statSync(modelPath).size };
  }
  log.info(
    `[bootstrap] Downloading BGE-M3 embedding model (~420MB, one-time): ${manifest.embeddingModel.url}`,
  );
  const dl = await downloadFile(
    manifest.embeddingModel.url,
    modelPath,
    manifest.embeddingModel.sha256,
  );
  return { path: modelPath, provisioned: true, sizeBytes: dl.sizeBytes };
}

async function ensureRerankerModel(
  modelPath: string,
  manifest: Manifest,
  enabled: boolean,
): Promise<{ path: string | null; provisioned: boolean; sizeBytes: number; skipped: boolean }> {
  if (!enabled) {
    log.info("[bootstrap] reranker disabled (LAQRUMCODE_RERANKER_DISABLED=1) — skipping download");
    return { path: null, provisioned: false, sizeBytes: 0, skipped: true };
  }
  if (!manifest.rerankerModel) {
    log.warn("[bootstrap] no reranker entry in manifest — skipping download");
    return { path: null, provisioned: false, sizeBytes: 0, skipped: true };
  }
  if (existsSync(modelPath)) {
    return { path: modelPath, provisioned: false, sizeBytes: statSync(modelPath).size, skipped: false };
  }
  log.info(
    `[bootstrap] Downloading bge-reranker-v2-m3 (~606MB, one-time): ${manifest.rerankerModel.url}`,
  );
  try {
    const dl = await downloadFile(
      manifest.rerankerModel.url,
      modelPath,
      manifest.rerankerModel.sha256,
    );
    return { path: modelPath, provisioned: true, sizeBytes: dl.sizeBytes, skipped: false };
  } catch (e) {
    log.warn(`[bootstrap] reranker download failed (recall will fall back to WMR/ACAN): ${errorMessage(e)}`);
    return { path: null, provisioned: false, sizeBytes: 0, skipped: true };
  }
}

const SURREAL_PID_FILENAME = "surreal.pid";

/** Phase 2 (multi-user auth, after GH #13): the MANAGED SurrealDB child no
 *  longer uses the root:root default. Instead we generate a per-user/-machine
 *  credential and persist it next to the laqrumcode home so a reused detached
 *  child (Option A) and the connecting daemon agree on the same secret.
 *
 *  Stored at ~/.laqrumcode/surreal-cred.json — sibling of cache/ and data/, since
 *  cacheDir resolves to ~/.laqrumcode/cache. Derived from cacheDir's parent so
 *  tests that inject a temp cacheDir get an injectable, isolated cred path. */
const SURREAL_CRED_FILENAME = "surreal-cred.json";

export interface ManagedSurrealCred {
  user: string;
  pass: string;
}

/** Resolve the cred-file path from the bootstrap cacheDir. cacheDir is
 *  ~/.laqrumcode/cache in production, so the parent is ~/.laqrumcode. Keeping it a
 *  sibling of cacheDir (rather than inside it) means a `rm -rf cache/` to force
 *  a re-download of the binary/model does NOT nuke the credential and orphan a
 *  still-running managed child that was spawned with it. */
function surrealCredPath(cacheDir: string): string {
  return join(dirname(cacheDir), SURREAL_CRED_FILENAME);
}

/** Read-or-create the managed-instance credential. Idempotent: if the file
 *  already exists and parses to a {user, pass} with non-empty strings, it is
 *  returned unchanged — this is what lets a freshly-booting daemon reuse the
 *  exact secret a previously-spawned detached child (Option A) is already
 *  running with. Otherwise a fresh credential is generated and written.
 *
 *  - user: `laqrum_<uid>` on POSIX (matches the iLaqrum per-user naming precedent),
 *    plain `laqrum` where getuid is unavailable (Windows).
 *  - pass: 24 random bytes, base64url (~32 chars, URL/CLI-safe, no padding).
 *  - File perms tightened to 0600 best-effort (cross-platform: chmod is a
 *    no-op-ish on Windows and is wrapped in try/catch so it never throws).
 *
 *  Never throws on a read parse error — a corrupt/legacy file is treated as
 *  absent and regenerated (the managed child would then be respawned with the
 *  new secret on its next lifecycle, same graceful-migration path as a
 *  pre-Phase-2 root:root child). */
/** Read the persisted managed credential WITHOUT creating one. Returns null
 *  when the file is absent or malformed. Phase 3 uses this for the external-
 *  target credential chain: merely CONSIDERING the file as a fallback must
 *  not mint a credential (that stays the managed-spawn path's job). */
export function readManagedCred(cacheDir: string): ManagedSurrealCred | null {
  const path = surrealCredPath(cacheDir);
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as Partial<ManagedSurrealCred>;
    if (
      parsed &&
      typeof parsed.user === "string" && parsed.user.length > 0 &&
      typeof parsed.pass === "string" && parsed.pass.length > 0
    ) {
      return { user: parsed.user, pass: parsed.pass };
    }
  } catch { /* malformed → null; getOrCreateManagedCred logs + regenerates */ }
  return null;
}

export function getOrCreateManagedCred(cacheDir: string): ManagedSurrealCred {
  const path = surrealCredPath(cacheDir);
  // Read existing.
  if (existsSync(path)) {
    const existing = readManagedCred(cacheDir);
    if (existing) return existing;
    log.warn(`[bootstrap] managed surreal cred file at ${path} is missing/malformed — regenerating`);
  }
  // Generate fresh.
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  const user = uid === null ? "laqrum" : `laqrum_${uid}`;
  const pass = randomBytes(24).toString("base64url");
  const cred: ManagedSurrealCred = { user, pass };
  try {
    // Ensure parent (~/.laqrumcode) exists; cacheDir's own mkdir happens later,
    // but the cred sits one level up so we create that level here. E14: narrow
    // the parent dir to 0700 so the cred file is never reachable through a
    // world-traversable directory (best-effort; no-op / EPERM on Windows).
    mkdirSync(dirname(path), { recursive: true });
    try { chmodSync(dirname(path), 0o700); } catch { /* best-effort; no-op on Windows */ }
  } catch { /* parent may already exist; writeFileSync will surface real errors */ }
  try {
    // E14: pass mode:0o600 so the file is CREATED at 0600 (the mode is applied
    // at the underlying open(O_CREAT) call), closing the create-then-narrow race
    // where a plain write left it briefly world-readable before chmod. Mirrors
    // the auth-token / handoff-file write idiom (handoff-file.ts). The trailing
    // chmod is a defensive no-op for the rewrite-existing-file case (where the
    // file already exists at 0600 from our prior write and mode: is ignored).
    writeFileSync(path, JSON.stringify(cred, null, 2), { encoding: "utf-8", mode: 0o600 });
    try { chmodSync(path, 0o600); } catch { /* best-effort; no-op on Windows */ }
  } catch (e) {
    // If we can't persist, we still return the in-memory cred so the spawn
    // proceeds; the risk is a reused child later not matching. Log loudly.
    log.warn(`[bootstrap] could not persist managed surreal cred to ${path}: ${errorMessage(e)}`);
  }
  return cred;
}

/** Does a persisted managed credential already exist on disk? Used by the
 *  reuse branch to decide whether a discovered managed child was (very likely)
 *  spawned with the generated cred (file present) or is a pre-Phase-2 root:root
 *  child (file absent → graceful migration: keep talking to it as root:root). */
function managedCredFileExists(cacheDir: string): boolean {
  return existsSync(surrealCredPath(cacheDir));
}

/** Resolve which credential the daemon should use to connect to a REUSED /
 *  DISCOVERED SurrealDB. This is the security-critical Phase-2 decision,
 *  extracted as a pure function so it is unit-testable without standing up the
 *  full bootstrap (npm ci + binary/model downloads).
 *
 *  Inputs:
 *   - discoveredPid: findExistingLaqrumcodeSurreal's returned pid. Non-null ⟺ a
 *     managed-surface port for which we hold a LIVE pid file (it is OUR managed
 *     child). Null ⟺ an EXTERNAL DB (8000/8042) whose lifecycle we don't own.
 *   - credFileExists: managedCredFileExists(cacheDir).
 *   - configured: the user-configured creds (config.surreal.user/pass, i.e.
 *     root:root by default or SURREAL_USER/SURREAL_PASS).
 *   - generated: the persisted/generated managed cred (only meaningful when the
 *     file exists; pass the result of getOrCreateManagedCred).
 *
 *  Decision table:
 *   pid !== null && credFileExists  → GENERATED  (our child, spawned with it)
 *   pid !== null && !credFileExists → root:root  (pre-Phase-2 child; graceful
 *                                                 migration — don't break it)
 *   pid === null                    → CONFIGURED (external; auth UNCHANGED) */
export function resolveReusedTargetCred(args: {
  discoveredPid: number | null;
  credFileExists: boolean;
  configured: ManagedSurrealCred;
  generated: ManagedSurrealCred;
}): ManagedSurrealCred {
  const { discoveredPid, credFileExists, configured, generated } = args;
  if (discoveredPid !== null) {
    return credFileExists ? generated : { user: "root", pass: "root" };
  }
  return configured;
}

/**
 * Phase 3: candidate credentials for an EXTERNAL SurrealDB target, in
 * attempt order.
 *
 * Pre-Phase-3, external targets were always probed/connected with the
 * configured creds — which collapse to the legacy root:root DEFAULT when the
 * operator configured nothing. Two problems: (a) the daemon ran with OWNER
 * power it doesn't need, against a guessable credential; (b) hardening the
 * instance (rotating root) made discovery fail, and a failed discovery falls
 * through to a FRESH managed spawn — the split-brain the reuse path exists
 * to prevent.
 *
 * Chain semantics:
 *   - Operator explicitly configured creds (plugin config or SURREAL_USER/
 *     SURREAL_PASS env) → their word is final: chain is exactly [configured].
 *   - Otherwise → the managed per-user cred file first (the instance may have
 *     a matching root-LEVEL, EDITOR-role user provisioned — same shape the
 *     managed spawn uses), then the legacy root:root default last for
 *     pre-hardening compatibility.
 *
 * The chain is tried per candidate URL; the first credential that
 * authenticates wins and propagates to the connection config.
 */
export function buildExternalCredChain(args: {
  credsExplicit: boolean;
  configured: ManagedSurrealCred;
  fileCred: ManagedSurrealCred | null;
}): ManagedSurrealCred[] {
  if (args.credsExplicit) return [args.configured];
  const chain: ManagedSurrealCred[] = [];
  if (args.fileCred) chain.push(args.fileCred);
  chain.push(args.configured);
  return chain;
}

/** Is this SurrealDB URL on the local machine? Unparseable → false (treated
 *  as remote: the conservative answer for a credential decision). Local means
 *  a loopback ADDRESS — 127.0.0.0/8, ::1, the IPv4-mapped form of the former,
 *  the unspecified address (0.0.0.0 / ::), which a client can only reach on
 *  this host — or the name `localhost`. Not `*.localhost`: without
 *  systemd-resolved / nss-myhostname such a name goes to DNS and the search
 *  list, so it is trusted by nothing here. */
export function isLoopbackSurrealUrl(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  } catch {
    return false;
  }
  if (host === "localhost") return true;
  if (host === "::1" || host === "::" || host === "0.0.0.0") return true;
  if (/^127(?:\.\d{1,3}){3}$/.test(host)) return true;
  // IPv4-mapped IPv6; URL normalises [::ffff:127.0.0.1] to ::ffff:7f00:1
  if (/^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(host) || /^::ffff:127(?:\.\d{1,3}){3}$/.test(host)) return true;
  return false;
}

/**
 * LAQ-SEC-018: the one rule for a database that is not on this machine —
 * it gets a credential only when the operator named one explicitly
 * (SURREAL_USER / SURREAL_PASS, or the plugin config). Never the built-in
 * root/root default, and never the per-user credential file either: that file
 * is the secret of the LOCAL database, and SURREAL_URL comes from the
 * environment of whichever session started the daemon.
 *
 * Called by bootstrap's SURREAL_URL path AND by both entry points immediately
 * before they construct the store, so LAQRUMCODE_SKIP_BOOTSTRAP=1 and a failed
 * bootstrap cannot route around it. Throws with an actionable message.
 */
export function assertSurrealTargetCredential(url: string, credsExplicit: boolean, pass?: string): void {
  if (isLoopbackSurrealUrl(url)) return;
  // "Explicit" is true when only one half was set (config.ts), in which case
  // the other half is still the built-in default; and root/root named on
  // purpose is no better. The default password never leaves this machine.
  if (credsExplicit && pass !== "root") return;
  throw new Error(
    `The database URL (${url}) is not on this machine and no credential was given for it. ` +
      `Set both SURREAL_USER and SURREAL_PASS for that database (not the default password). The built-in ` +
      `root/root default and this machine's own database credential are only ever sent to a local database.`,
  );
}

/** Tables that are unique to laqrumcode's schema — used as a fingerprint to
 *  distinguish "this is our DB" from "this is a SurrealDB someone else
 *  happens to be running on the same port" (e.g., a trading bot's DB).
 *  These names are laqrumcode-specific enough that a generic SurrealDB
 *  install or a different application would not have them. */
const LAQRUMCODE_FINGERPRINT_TABLES = ["monologue", "identity_chunk", "acan_state", "causal"];

/** Probe a candidate SurrealDB URL to determine if it's a laqrumcode database.
 *  Three checks: HTTP /health alive, auth succeeds against laqrum/memory ns/db,
 *  INFO FOR DB returns at least one laqrumcode-fingerprint table.
 *
 *  Returns true only when all three pass. False on any failure (timeout,
 *  auth fail, wrong ns/db, missing tables). */
async function isLaqrumcodeSurreal(
  url: string,
  user: string,
  pass: string,
): Promise<boolean> {
  // Convert ws://host:port/rpc → http://host:port/sql for the auth+query probe
  const sqlUrl = url
    .replace(/^wss?:/, (m) => (m === "wss:" ? "https:" : "http:"))
    .replace(/\/rpc$/, "/sql");
  try {
    const res = await fetch(sqlUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Authorization: "Basic " + Buffer.from(`${user}:${pass}`).toString("base64"),
        "surreal-ns": "laqrum",
        "surreal-db": "memory",
      },
      body: "INFO FOR DB;",
      signal: AbortSignal.timeout(3_000),
    });
    if (!res.ok) return false;
    const data = (await res.json()) as Array<{ result?: { tables?: Record<string, unknown> } }>;
    const tables = data?.[0]?.result?.tables;
    if (!tables || typeof tables !== "object") return false;
    return LAQRUMCODE_FINGERPRINT_TABLES.some((t) => t in tables);
  } catch {
    return false;
  }
}

/** Phase 3: auth-only probe — does this credential sign in at `url`? Unlike
 *  isLaqrumcodeSurreal it demands NO fingerprint tables, because the
 *  SURREAL_URL-override target may be a legitimately EMPTY external DB the
 *  user just provisioned. A trivial statement distinguishes 401 (bad cred)
 *  from 200 (good cred, any DB state). */
async function canAuthSurreal(url: string, user: string, pass: string): Promise<boolean> {
  const sqlUrl = url
    .replace(/^wss?:/, (m) => (m === "wss:" ? "https:" : "http:"))
    .replace(/\/rpc$/, "/sql");
  try {
    const res = await fetch(sqlUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Authorization: "Basic " + Buffer.from(`${user}:${pass}`).toString("base64"),
        "surreal-ns": "laqrum",
        "surreal-db": "memory",
      },
      body: "RETURN 1;",
      signal: AbortSignal.timeout(3_000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Find the OS-user (UID) that owns the process LISTENING on a loopback TCP
 * `port`, using only the Linux `/proc` filesystem.
 *
 * --- Threat model (GH #13) ---
 * On a shared host, OS user B must never connect to OS user A's laqrumcode
 * memory graph. The schema fingerprint (isLaqrumcodeSurreal) confirms a port
 * speaks "laqrumcode", but NOT *whose* laqrumcode it is. Without an owner check,
 * if user A and user B collided on the same managed port (or A left a DB on
 * the legacy 18765 that B probes), B would silently attach to A's SurrealDB
 * and read/write A's private memory. This helper lets the caller verify the
 * listener's UID == our UID before connecting, and skip otherwise.
 *
 * --- Algorithm (all reads relative to `procRoot`, default "/proc") ---
 *  1. Parse `/proc/net/tcp` (+ `/proc/net/tcp6`) for rows in LISTEN state
 *     (st == 0x0A) whose local address is loopback or wildcard on `port`.
 *     Collect the socket inode (column 9). Addresses are little-endian hex;
 *     we match 127.0.0.1 / 0.0.0.0 (v4) and ::1 / :: (v6) by comparing the
 *     decoded port and accepting loopback-or-wildcard host.
 *  2. For each `/proc/<pid>/fd/*` symlink, resolve the target. A socket fd
 *     points at `socket:[<inode>]`. The first PID owning one of our inodes is
 *     the listener.
 *  3. The owner UID is that pid directory's owner — `statSync(/proc/<pid>).uid`
 *     (kernel sets the dir owner to the process's real UID). We also fall back
 *     to the `Uid:` line of `/proc/<pid>/status` if stat is unavailable.
 *
 * Returns the owner UID, or `null` if it cannot be determined (no /proc, no
 * matching listener, permission denied scanning another user's fds, etc.).
 * `null` is "unknown", NOT "ours" — callers must decide conservatively.
 *
 * `procRoot` is injected so tests can point at a fixture tree instead of the
 * real kernel /proc (which can't be faked cross-platform / in CI).
 */
/**
 * Owner UID of the socket LISTENING on loopback `port`, read straight from the
 * uid column of /proc/net/tcp.
 *
 * This is the reliable source. The fd-scan below can only see OUR OWN
 * processes — another user's /proc/<pid>/fd is unreadable — so for exactly the
 * case the owner guard exists for (someone else's listener) it returned null,
 * and null was treated as "allow" on the external ports. The socket table is
 * world-readable and carries the owning uid for every socket.
 *
 * We dial 127.0.0.1, so the listener that will actually answer is the IPv4
 * loopback bind if there is one, else the IPv4 wildcard bind. IPv6 rows are
 * ignored (a different listener can hold [::1]:port).
 * Returns null when the file is unavailable or has no such listener.
 */
export function listenerUidFromProcNet(port: number, procRoot = "/proc"): number | null {
  let text: string;
  try { text = readFileSync(join(procRoot, "net/tcp"), "utf-8"); } catch { return null; }
  let wildcardUid: number | null = null;
  for (const line of text.split(/\r?\n/).slice(1)) {
    // sl local_address rem_address st tx_queue:rx_queue tr:tm->when retrnsmt uid timeout inode
    const cols = line.trim().split(/\s+/);
    if (cols.length < 10 || cols[3] !== "0A") continue;
    const sep = cols[1].lastIndexOf(":");
    if (sep < 0 || parseInt(cols[1].slice(sep + 1), 16) !== port) continue;
    if (!/^\d+$/.test(cols[7])) continue;
    const host = cols[1].slice(0, sep).toUpperCase();
    if (host === "0100007F") return Number(cols[7]); // 127.0.0.1 — the exact bind we dial
    if (host === "00000000") wildcardUid = Number(cols[7]);
  }
  return wildcardUid;
}

export function findListenerUidViaProc(port: number, procRoot = "/proc"): number | null {
  const direct = listenerUidFromProcNet(port, procRoot);
  if (direct !== null) return direct;
  const wantInodes = new Set<string>();
  for (const file of ["net/tcp", "net/tcp6"]) {
    let text: string;
    try {
      text = readFileSync(join(procRoot, file), "utf-8");
    } catch {
      continue; // tcp6 may be absent (IPv6 disabled); that's fine.
    }
    for (const line of text.split(/\r?\n/).slice(1)) {
      // Columns: sl local_address rem_address st ... inode
      const cols = line.trim().split(/\s+/);
      if (cols.length < 10) continue;
      const local = cols[1]; // "HHHHHHHH:PPPP" (hex, little-endian host)
      const st = cols[3];
      const inode = cols[9];
      if (st !== "0A") continue; // 0x0A == TCP_LISTEN
      const sep = local.lastIndexOf(":");
      if (sep < 0) continue;
      const hostHex = local.slice(0, sep);
      const portHex = local.slice(sep + 1);
      if (parseInt(portHex, 16) !== port) continue;
      // Accept loopback or wildcard binds only (a daemon bound to a public
      // address is not something we'd ever want to silently adopt anyway).
      //   IPv4 (8 hex):  0100007F = 127.0.0.1 (per-word little-endian),
      //                  00000000 = 0.0.0.0 (wildcard).
      //   IPv6 (32 hex): 00000000000000000000000000000000 = :: (wildcard),
      //                  00000000000000000000000001000000 = ::1 (loopback,
      //                  last 32-bit word byte-swapped → 01000000).
      const h = hostHex.toUpperCase();
      const loopbackOrWildcard =
        h === "0100007F" ||
        h === "00000000" ||
        h === "00000000000000000000000000000000" ||
        h === "00000000000000000000000001000000";
      if (loopbackOrWildcard && inode && inode !== "0") {
        wantInodes.add(inode);
      }
    }
  }
  if (wantInodes.size === 0) return null;

  const wantTargets = new Set(Array.from(wantInodes, (i) => `socket:[${i}]`));
  let pids: string[];
  try {
    pids = readdirSync(procRoot).filter((n) => /^\d+$/.test(n));
  } catch {
    return null;
  }
  for (const pid of pids) {
    const fdDir = join(procRoot, pid, "fd");
    let fds: string[];
    try {
      fds = readdirSync(fdDir);
    } catch {
      continue; // EACCES scanning another user's fds, or process gone.
    }
    for (const fd of fds) {
      let target: string;
      try {
        target = readlinkSync(join(fdDir, fd));
      } catch {
        continue;
      }
      if (wantTargets.has(target)) {
        // Found the listener. Owner UID == owner of /proc/<pid>.
        try {
          return statSync(join(procRoot, pid)).uid;
        } catch {
          // Fall back to parsing the Uid: line of status.
          try {
            const status = readFileSync(join(procRoot, pid, "status"), "utf-8");
            const m = status.match(/^Uid:\s+(\d+)/m);
            if (m) return Number(m[1]);
          } catch {
            /* give up on this pid */
          }
          return null;
        }
      }
    }
  }
  return null;
}

/**
 * Best-effort owner-UID lookup for a loopback listener, POSIX only.
 * Tries `/proc` first (cheap, no subprocess), then falls back to
 * `lsof -t -iTCP@127.0.0.1:<port> -sTCP:LISTEN` + stat'ing the pid when /proc
 * is unavailable (e.g. macOS, hardened mounts). Returns null when it cannot
 * determine the owner or when getuid is unavailable (Windows — see caller).
 */
function findListenerUid(port: number): number | null {
  if (typeof process.getuid !== "function") return null; // non-POSIX

  // 1. /proc fast path.
  if (existsSync("/proc/net/tcp")) {
    const viaProc = findListenerUidViaProc(port, "/proc");
    if (viaProc !== null) return viaProc;
  }

  // 2. lsof fallback (macOS / no-/proc POSIX). -t prints bare PIDs.
  try {
    const out = execFileSync(
      "lsof",
      ["-t", `-iTCP@127.0.0.1:${port}`, "-sTCP:LISTEN"],
      { encoding: "utf-8", timeout: 2_000, stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
    const pid = out.split(/\s+/).find((p) => /^\d+$/.test(p));
    if (pid) {
      // statSync of /proc may not exist here; stat the process via lsof'd pid
      // is not directly possible without /proc, so on macOS we read the owner
      // through `ps -o uid= -p <pid>`.
      try {
        const uidStr = execFileSync("ps", ["-o", "uid=", "-p", pid], {
          encoding: "utf-8",
          timeout: 2_000,
          stdio: ["ignore", "pipe", "ignore"],
        }).trim();
        // Guard: Number("") === 0 (finite), so an empty or non-numeric `ps`
        // result would mis-resolve to uid 0 (root) and could wrongly accept or
        // reject a port. Require a pure digit string before trusting it; else
        // fall through to null ("owner unknown") and let the caller be
        // conservative.
        if (/^\d+$/.test(uidStr)) {
          const uid = Number(uidStr);
          if (Number.isFinite(uid)) return uid;
        }
      } catch {
        /* ps unavailable */
      }
    }
  } catch {
    /* lsof unavailable or no listener */
  }
  return null;
}

/** Read our own SurrealDB pid file and return the live pid it points at, or
 *  null if absent/stale. Extracted so both the reuse-pid logic and the
 *  owner-guard "do we hold this port?" check share one source of truth. */
function readLiveOwnSurrealPid(cacheDir: string): number | null {
  try {
    const raw = readFileSync(join(cacheDir, SURREAL_PID_FILENAME), "utf-8").trim();
    const p = Number(raw);
    if (!Number.isFinite(p) || p <= 0) return null;
    try {
      process.kill(p, 0); // existence probe; throws ESRCH if dead.
      return p;
    } catch {
      return null; // stale pid file.
    }
  } catch {
    return null; // no pid file.
  }
}

/** Find an existing laqrumcode SurrealDB that the bootstrap should reuse instead
 *  of spawning a duplicate. Probes a list of candidate ports, fingerprints the
 *  schema to confirm it's laqrumcode's, AND (GH #13) verifies the listening
 *  process is owned by the current OS user before connecting.
 *
 *  --- Threat model (GH #13 cross-user data isolation) ---
 *  The schema fingerprint proves a port speaks "laqrumcode" but not WHOSE. On a
 *  shared host, OS user B must never attach to OS user A's SurrealDB and read
 *  A's private memory graph. So for each fingerprinted port we resolve the
 *  listener's UID (findListenerUid → /proc or lsof) and:
 *    - UID determined and != getuid()  → SKIP (never connect; it's someone
 *      else's daemon).
 *    - UID determined and == getuid()  → safe to adopt.
 *    - UID undetermined (no /proc, EACCES, lsof missing):
 *        · managed/legacy-default ports (the UID-offset managed port + the
 *          legacy 18765 single-user default): CONSERVATIVE — skip unless we
 *          hold our own live SurrealDB pid file for it. These ports are the
 *          ones a colliding 2nd user is most likely to hit.
 *        · explicit external shared-infra ports (8000 / 8042): ALLOW (current
 *          behavior preserved). The user deliberately runs shared SurrealDB on
 *          those historical ports; the fingerprint + opt-in nature is the
 *          contract there.
 *  On non-POSIX (no getuid) the guard is skipped entirely: Windows users are
 *  isolated by separate accounts/sessions and loopback ACLs, not by this
 *  /proc-based check, so we keep the legacy allow behavior there.
 *
 *  Returns the first match. SURREAL_URL env var still takes precedence in the
 *  parent caller — this function only runs when the user hasn't pinned a URL. */
export async function findExistingLaqrumcodeSurreal(
  cacheDir: string,
  managedPort: number,
  user: string,
  pass: string,
  // Test seam (GH #13): the owner-UID resolver is injected so the cross-user
  // owner guard can be exercised against a synthetic foreign uid without
  // requiring a second OS account. Defaults to the real /proc+lsof resolver,
  // so the production call site (4 args) is unchanged. Mirrors the procRoot
  // injection already used by findListenerUidViaProc.
  resolveOwnerUid: (port: number) => number | null = findListenerUid,
  // Phase 3: optional credential chain for discovery. When supplied, each
  // candidate port is probed with each credential in order and the FIRST one
  // that fingerprints wins (returned as user/pass). Without it, behavior is
  // exactly pre-Phase-3: the single user/pass args are the only credential.
  // This matters because a discovery auth failure is indistinguishable from
  // "not a laqrumcode DB" — pre-chain, rotating the instance's root
  // credential made discovery fall through to a FRESH managed spawn (the
  // split-brain the reuse path exists to prevent).
  credChain?: ManagedSurrealCred[],
): Promise<{ url: string; pid: number | null; port: number; user: string; pass: string } | null> {
  // Dedup'd candidate list. Order is load-bearing: legacy external ports (8000
  // from Docker setups, alternate 8042 from older READMEs) come first; then
  // the UID-offset bootstrap-managed port for this user; then the legacy
  // single-user managed default 18765 so an install that predates the GH #13
  // UID-offset (its data sits on the flat 18765) is still discovered after
  // upgrade. The legacy 18765 is gated by the owner guard below, so a 2nd user
  // can't adopt the 1st user's flat-18765 instance.
  const candidates = Array.from(
    new Set([8000, 8042, managedPort, LEGACY_MANAGED_SURREAL_PORT]),
  );
  // Ports we treat as "our managed surface" for the conservative owner-guard
  // branch (skip-on-unknown-owner). External shared-infra ports keep allow.
  const managedSurfacePorts = new Set([managedPort, LEGACY_MANAGED_SURREAL_PORT]);
  const ourLivePid = readLiveOwnSurrealPid(cacheDir);
  const ourUid = typeof process.getuid === "function" ? process.getuid() : null;

  for (const port of candidates) {
    // ── Owner guard — BEFORE anything is sent to the port ──────────────────
    // (2026-12 audit.) The probe below presents our database credential as
    // HTTP Basic auth. It used to run FIRST, with the owner check afterwards
    // and "owner unknown" allowed on 8000/8042 — so any local user who bound
    // one of those ports received the managed credential (the root user of
    // our real database) on every daemon start, and by answering with a
    // plausible table list was then adopted AS the database: every stored
    // turn sent to them, and whatever "directives" they chose served back.
    //
    // A listener is trusted when it belongs to us, or to root. Root-owned
    // covers the usual shared setups (a Docker-published port is held by
    // docker-proxy) and concedes nothing: root can already read our files.
    // Any other uid, or an owner we cannot determine, is refused — except on
    // our own managed ports while we hold a live pid file for the child we
    // spawned there (a squatter cannot hold a port our live child is bound to).
    // To use a database this cannot vouch for, name it explicitly with
    // SURREAL_URL, which bypasses discovery altogether.
    if (ourUid !== null) {
      const ownerUid = resolveOwnerUid(port);
      if (ownerUid !== null && ownerUid !== ourUid && ownerUid !== 0) {
        log.warn(
          `[bootstrap] port ${port} is held by a process of uid ${ownerUid} (we are uid ${ourUid}) — ` +
            `not probing it and not sending credentials (GH #13). Set SURREAL_URL to use it deliberately.`,
        );
        continue;
      }
      if (ownerUid === null && !(managedSurfacePorts.has(port) && ourLivePid !== null)) {
        // Either nothing is listening, or we cannot tell who is. Say so only
        // when something actually answers, to keep a normal boot quiet.
        log.debug(`[bootstrap] port ${port}: listener owner unknown — skipping (no credentials sent)`);
        continue;
      }
    } else if (!(managedSurfacePorts.has(port) && ourLivePid !== null)) {
      // No uid model (Windows): there is no owner to check, so only our own
      // live managed child is eligible. External databases need SURREAL_URL.
      continue;
    }

    // Cheap alive-check to avoid burning the 3s isLaqrumcodeSurreal timeout
    // on dead ports.
    try {
      const ok = await fetch(`http://127.0.0.1:${port}/health`, {
        signal: AbortSignal.timeout(1_500),
      }).then((r) => r.ok).catch(() => false);
      if (!ok) continue;
    } catch {
      continue;
    }

    const url = `ws://127.0.0.1:${port}/rpc`;
    const chain = credChain && credChain.length > 0 ? credChain : [{ user, pass }];
    let winner: ManagedSurrealCred | null = null;
    for (const cred of chain) {
      if (await isLaqrumcodeSurreal(url, cred.user, cred.pass)) {
        winner = cred;
        break;
      }
    }
    if (!winner) {
      log.debug(`[bootstrap] port ${port} responds but isn't a laqrumcode DB (or no candidate credential authenticates) — skipping`);
      continue;
    }

    // If this is one of our managed-surface ports and we have a live pid file,
    // the returned pid lets us track the surviving detached child. For external
    // ports (8000, 8042) the user owns the process — pid stays null and
    // shutdown handlers leave it alone.
    let pid: number | null = null;
    if (managedSurfacePorts.has(port)) {
      pid = ourLivePid;
    }

    log.info(
      `[bootstrap] found existing laqrumcode SurrealDB at ${url}` +
        (pid !== null ? ` (managed pid=${pid})` : ` (external — not managing lifecycle)`) +
        ` — auth user '${winner.user}'`,
    );
    return { url, pid, port, user: winner.user, pass: winner.pass };
  }

  return null;
}

async function writeSurrealPidFile(cacheDir: string, pid: number): Promise<void> {
  await mkdir(cacheDir, { recursive: true });
  try { chmodSync(cacheDir, 0o700); } catch {}
  await writeFile(join(cacheDir, SURREAL_PID_FILENAME), String(pid), "utf-8");
}

/** Environment for the managed SurrealDB child: the credential, plus only the
 *  few variables a process needs to run at all. @internal Exported for tests. */
export function managedSurrealEnv(user: string, pass: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const k of ["PATH", "HOME", "USERPROFILE", "TMPDIR", "TEMP", "TMP", "LANG", "LC_ALL", "TZ", "SystemRoot", "USER", "LOGNAME"]) {
    if (base[k] !== undefined) env[k] = base[k];
  }
  env.SURREAL_USER = user;
  env.SURREAL_PASS = pass;
  return env;
}

/** Spawn (and supervise) the managed SurrealDB child. Exported for the C1/C2
 *  supervision regression test, which drives spawn → exit → respawn/cap without
 *  standing up the full bootstrap; production callers reach it via bootstrap(). */
export async function spawnManagedSurreal(
  binPath: string,
  dataDir: string,
  port: number,
  user: string,
  pass: string,
  cacheDir: string,
): Promise<ChildProcess> {
  await mkdir(dataDir, { recursive: true });
  try { chmodSync(dataDir, 0o700); } catch {}
  // SurrealDB v3 syntax: `surreal start surrealkv:<absolute-path> --bind host:port`
  // Credentials passed via env vars to keep them out of /proc/<pid>/cmdline.
  const child = spawn(
    binPath,
    [
      "start",
      `surrealkv:${dataDir}`,
      "--bind",
      `127.0.0.1:${port}`,
      "--log",
      "warn",
    ],
    {
      detached: true,
      // An ALLOWLISTED environment. The child used to inherit everything the
      // daemon had — which is whatever the session that started the daemon
      // had — and SurrealDB reads its whole configuration from SURREAL_*
      // variables: SURREAL_UNAUTHENTICATED, SURREAL_CAPS_ALLOW_ALL,
      // SURREAL_CAPS_ALLOW_GUESTS … A project's settings `env`, a direnv
      // file from an unrelated SurrealDB project or a wrapper script could
      // thereby switch authentication off on a database every local user can
      // reach, and the child is detached, so it stayed that way.
      env: managedSurrealEnv(user, pass),
      // When detached, ignore stdio entirely — leaving pipes open creates a
      // back-channel that prevents the parent from cleanly exiting and
      // disowning the child. With ignore, the child becomes a true daemon.
      stdio: "ignore",
    },
  );
  // Disown: parent's event loop won't wait on this child anymore. Combined
  // with detached:true, the child survives parent (MCP) death and becomes
  // an init-reparented orphan. Plugin update / Claude Code restart / MCP
  // crash all leave SurrealDB running.
  child.unref();

  // C1: track the live child + capture the exact args needed to respawn it, then
  // supervise it. managedSurreal is the module-level handle the rest of bootstrap
  // (and shutdownManagedSurreal) already uses; we keep it authoritative here so a
  // respawned child replaces the dead one transparently.
  managedSurreal = child;
  supervisorState.params = { binPath, dataDir, port, user, pass, cacheDir };

  // Supervision listeners (attached to EVERY spawn, including respawns). Both
  // 'error' (spawn-level failure: EACCES, ENOENT) and 'exit' (the process died)
  // route through onManagedChildExit, which decides respawn-vs-degrade. The
  // handler is fully self-guarding (intentional-shutdown flag, crash-loop cap,
  // idempotency) and never throws, so a fire-and-forget void is safe. We do NOT
  // remove the unref() above — supervision does not re-attach the parent's exit
  // to the child; it only reacts to the child's own lifecycle events, which fire
  // regardless of unref (unref governs event-loop keep-alive, not event delivery).
  child.on("error", (err) => {
    void onManagedChildExit(`emitted 'error' (${err.message})`);
  });
  child.on("exit", (code, signal) => {
    // A clean exit during shutdown is expected; onManagedChildExit early-returns
    // on the shuttingDown flag. We pass the code/signal purely for the log line.
    void onManagedChildExit(
      `exited (code=${code ?? "null"}, signal=${signal ?? "null"})`,
    );
  });

  if (child.pid) {
    await writeSurrealPidFile(cacheDir, child.pid).catch((e) => {
      log.warn(`[bootstrap] failed to write surreal pid file: ${errorMessage(e)}`);
    });
  }
  return child;
}

async function waitForSurrealReady(port: number, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown = null;
  while (Date.now() < deadline) {
    try {
      // K38: bound each probe so a stalled connection (port open but server
      // wedged mid-startup) fails fast instead of hanging this single fetch
      // for the whole remaining deadline. The loop deadline governs total wait;
      // matches the AbortSignal.timeout convention at the other fetch sites.
      const res = await fetch(`http://127.0.0.1:${port}/health`, {
        signal: AbortSignal.timeout(2_000),
      });
      if (res.ok) return;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(
    `managed SurrealDB did not become ready on 127.0.0.1:${port} within ${timeoutMs}ms` +
      (lastErr ? ` (last error: ${errorMessage(lastErr)})` : ""),
  );
}

function loadManifest(pluginDir: string): Manifest {
  const path = join(pluginDir, "bin-manifest.json");
  return JSON.parse(readFileSync(path, "utf-8"));
}

/** The historical single-user managed SurrealDB port. Kept as a named constant
 *  because it's also the legacy candidate that {@link findExistingLaqrumcodeSurreal}
 *  must probe (gated by the owner guard) so an upgrading single-user install's
 *  data is still discovered. */
export const LEGACY_MANAGED_SURREAL_PORT = 18765;

/** Width of the managed-SurrealDB per-user port window. The window is
 *  [LEGACY_MANAGED_SURREAL_PORT, LEGACY_MANAGED_SURREAL_PORT + RANGE - 1] =
 *  [18765, 28764]. This MUST stay in sync with the rest of the system's port
 *  partitioning: the daemon IPC window (daemon-spawn.ts PORT_OFFSET_BASE=28765)
 *  and the read-only UI window (ui-server.ts UI_PORT_BASE) both start ABOVE this
 *  ceiling so the three never collide. Both the POSIX (uid) and the Windows
 *  (username-hash) derivations below land inside this single window. */
export const MANAGED_SURREAL_PORT_RANGE = 10000;

/** Tiny deterministic 32-bit string hash (FNV-1a). Not cryptographic — only
 *  used to scatter different Windows OS users across the managed-SurrealDB port
 *  window when getuid() is unavailable. Algorithmically identical to
 *  daemon-spawn.ts's stableHash32 (the IPC-port equivalent) so the two
 *  derivations are auditable side by side, but kept LOCAL here on purpose:
 *  src/mcp-client already imports from src/engine (engine/log.js), so importing
 *  daemon-spawn back into this engine module would form a circular dependency.
 *  Stable across processes/platforms/Node versions (pure integer arithmetic).
 *  Returns a non-negative 32-bit int. */
function fnv1a32(s: string): number {
  let h = 0x811c9dc5; // FNV offset basis
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193); // FNV prime, kept 32-bit via Math.imul
  }
  return h >>> 0; // force unsigned 32-bit
}

/** Pick the port for the bootstrap-managed SurrealDB.
 *
 *  GH #13 (multi-user port collision): on a shared host, every OS user's
 *  bootstrap previously hardcoded 18765, so the 2nd user's managed SurrealDB
 *  collided with the 1st user's. We derive a per-user port by offsetting into
 *  the managed-SurrealDB window (MANAGED_SURREAL_PORT_RANGE wide). Two different
 *  users almost never land on the same port; even if they did, the process-owner
 *  guard in findExistingLaqrumcodeSurreal prevents cross-user adoption.
 *
 *  E5 (multi-OS-user Windows host): the prior code returned the FLAT legacy
 *  18765 for EVERY Windows account (getuid===null), so two users on one Windows
 *  host collided on 18765 — the 2nd user's daemon failed to bind, adopted the
 *  1st user's DB, was rejected by the per-install cred, and wedged in degraded
 *  mode. We now derive per-user on Windows too, mirroring the username-hash
 *  shape resolveTcpPort() (daemon-spawn.ts) uses for the IPC port, but anchored
 *  on the SAME base+range as the POSIX path so the result stays inside the
 *  managed-SurrealDB window [18765, 28764].
 *
 *  - LAQRUMCODE_SURREAL_PORT override always wins (explicit operator intent).
 *  - POSIX: 18765 + (getuid() % RANGE).
 *  - Windows / no getuid: 18765 + (fnv1a32(os.userInfo().username) % RANGE).
 *  - Degenerate (no uid AND no username): flat 18765 — the only safe choice;
 *    isolation then leans on the per-install cred + process-owner guard. */
export function pickPort(): number {
  const env = Number(process.env.LAQRUMCODE_SURREAL_PORT);
  if (Number.isFinite(env) && env > 0) return env;
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  if (uid !== null) {
    return LEGACY_MANAGED_SURREAL_PORT + (uid % MANAGED_SURREAL_PORT_RANGE);
  }
  // Windows (no getuid): scatter by a stable hash of the account username so two
  // accounts on one host don't both land on the flat 18765.
  let username = "";
  try { username = userInfo().username ?? ""; } catch { /* fall through */ }
  if (!username) return LEGACY_MANAGED_SURREAL_PORT;
  return LEGACY_MANAGED_SURREAL_PORT + (fnv1a32(`user:${username}`) % MANAGED_SURREAL_PORT_RANGE);
}

/**
 * Idempotent first-run bootstrap. Provisions npm deps, SurrealDB binary, embedding
 * model, and a managed SurrealDB child process. Returns the URL the MCP server
 * should connect to (either the managed child or SURREAL_URL override).
 *
 * Skips bootstrap entirely when LAQRUMCODE_SKIP_BOOTSTRAP=1 is set.
 * Skips the SurrealDB child when SURREAL_URL points at an external server.
 */
export async function bootstrap(input: BootstrapInput): Promise<BootstrapResult> {
  const start = Date.now();
  // LAQ-SEC-018: a configuration we will refuse is refused first — before any
  // install, download or connection (see assertSurrealTargetCredential).
  if (input.surrealUrlOverride) {
    assertSurrealTargetCredential(input.surrealUrlOverride, input.surrealCredsExplicit === true, input.surrealPass);
  }
  const manifest = loadManifest(input.pluginDir);

  const npmInstall = await ensureNpmDeps(input.pluginDir);
  const nodeLlamaCpp = await ensureNodeLlamaCpp(input.cacheDir, manifest, input.pluginDir);
  const ajv = await ensureAjv(input.cacheDir, manifest, input.pluginDir);
  const embeddingModel = await ensureEmbeddingModel(input.modelPath, manifest);
  const rerankerModel = await ensureRerankerModel(
    input.rerankerModelPath ?? "",
    manifest,
    input.rerankerEnabled !== false && !!input.rerankerModelPath,
  );

  // External-SurrealDB path: user explicitly opted out via SURREAL_URL.
  // Phase 3: candidate credentials for external targets — explicit config
  // verbatim, else managed cred file first, legacy root:root default last.
  // Built once; used by both the SURREAL_URL override and the reuse branch.
  const externalCredChain = buildExternalCredChain({
    credsExplicit: input.surrealCredsExplicit === true,
    configured: { user: input.surrealUser, pass: input.surrealPass },
    fileCred: readManagedCred(input.cacheDir),
  });

  if (input.surrealUrlOverride) {
    log.info(
      `[bootstrap] SURREAL_URL set to ${input.surrealUrlOverride} — skipping managed SurrealDB child.`,
    );
    // Auth-select from the chain (auth-only probe: the target may be a
    // legitimately empty DB, so no fingerprint requirement here). If nothing
    // authenticates, fall back to the configured creds — exactly the pre-
    // Phase-3 failure mode, surfaced later by the store's connect error.
    // LAQ-SEC-018: a host that is not this machine is only ever sent
    // credentials the operator named explicitly (asserted at the top of
    // bootstrap(); re-asserted here so this block is safe on its own).
    assertSurrealTargetCredential(input.surrealUrlOverride, input.surrealCredsExplicit === true, input.surrealPass);
    const overrideIsLocal = isLoopbackSurrealUrl(input.surrealUrlOverride);
    const overrideChain: ManagedSurrealCred[] = overrideIsLocal
      ? externalCredChain
      : [{ user: input.surrealUser, pass: input.surrealPass }];
    if (!overrideIsLocal && /^(?:ws|http):/i.test(input.surrealUrlOverride)) {
      log.warn(
        `[bootstrap] SURREAL_URL ${input.surrealUrlOverride} is a remote host over an unencrypted connection — ` +
          `the database credential and every stored turn cross the network in clear text. Use wss://.`,
      );
    }
    let overrideCred: ManagedSurrealCred = overrideChain[0] ?? { user: input.surrealUser, pass: input.surrealPass };
    for (const cred of overrideChain) {
      if (await canAuthSurreal(input.surrealUrlOverride, cred.user, cred.pass)) {
        overrideCred = cred;
        break;
      }
    }
    log.info(`[bootstrap] external SurrealDB auth (SURREAL_URL): user '${overrideCred.user}'`);
    return {
      npmInstall,
      surrealBinary: { path: "(external)", provisioned: false, sizeBytes: 0 },
      surrealServer: {
        url: input.surrealUrlOverride,
        pid: null,
        managed: false,
        // SURREAL_URL points at an EXTERNAL, user-run SurrealDB. Phase 3:
        // the credential is the chain's first authenticating candidate
        // (explicit config short-circuits the chain to itself).
        user: overrideCred.user,
        pass: overrideCred.pass,
      },
      embeddingModel,
      rerankerModel,
      nodeLlamaCpp,
      ajv,
      totalDurationMs: Date.now() - start,
    };
  }

  const surrealBinary = await ensureSurrealBinary(
    input.cacheDir,
    manifest,
    input.surrealBinPathOverride,
  );

  // Tighten data/cache directory permissions on every bootstrap, not just
  // when spawning SurrealDB. The existing-reuse path skips spawnManagedSurreal
  // entirely, so the chmod in that function never fires for resumed instances.
  for (const dir of [input.cacheDir, input.dataDir]) {
    try { await mkdir(dir, { recursive: true }); chmodSync(dir, 0o700); } catch {}
  }

  const port = pickPort();

  // Reuse path covers two cases:
  //  1. A previous MCP's detached SurrealDB child is still alive on the
  //     managed port — Option A's keystone. Plugin updates / MCP crashes
  //     don't lose the DB; new MCP attaches to the surviving instance.
  //  2. The user has an existing laqrumcode SurrealDB elsewhere (e.g. Docker
  //     on the historical port 8000). Reusing it preserves their data
  //     instead of silently spawning a duplicate that splits writes.
  // Both cases are fingerprint-checked (laqrumcode-specific tables present)
  // so we never accidentally connect to an unrelated SurrealDB on the same
  // machine — e.g., a trading bot's DB. SURREAL_URL still takes precedence
  // and is handled in the surrealUrlOverride branch above.
  const existing = await findExistingLaqrumcodeSurreal(
    input.cacheDir,
    port,
    input.surrealUser,
    input.surrealPass,
    undefined,
    externalCredChain,
  );
  if (existing) {
    // Per-target credential resolution (Phase 2, chain-aware since Phase 3):
    //  - existing.pid !== null  ⟺ a managed-surface port for which we hold a
    //    live pid file → this is OUR managed child.
    //      · cred file present → it was spawned with the generated cred → use it.
    //      · cred file absent  → it's a pre-Phase-2 root:root child. GRACEFUL
    //        MIGRATION: keep talking to it as root:root so we don't break the
    //        running instance; it adopts the per-user cred on its next respawn
    //        (spawnManagedSurreal always uses the generated cred now).
    //  - existing.pid === null  ⟺ an EXTERNAL DB (8000/8042, lifecycle not
    //    ours). Phase 3: use the credential that WON discovery — the chain's
    //    first authenticating candidate (explicit config short-circuits the
    //    chain to itself, preserving the pre-Phase-3 verbatim behavior).
    const credFileExists = managedCredFileExists(input.cacheDir);
    const { user, pass } = existing.pid === null
      ? { user: existing.user, pass: existing.pass }
      : resolveReusedTargetCred({
          discoveredPid: existing.pid,
          credFileExists,
          configured: { user: input.surrealUser, pass: input.surrealPass },
          // Only read/mint the cred when the file actually exists (managed child
          // path); for external targets credFileExists is irrelevant and we avoid
          // a needless file write.
          generated: credFileExists ? getOrCreateManagedCred(input.cacheDir) : { user: "", pass: "" },
        });
    return {
      npmInstall,
      surrealBinary,
      surrealServer: { url: existing.url, pid: existing.pid, managed: existing.pid !== null, user, pass },
      embeddingModel,
      rerankerModel,
      nodeLlamaCpp,
      ajv,
      totalDurationMs: Date.now() - start,
    };
  }

  // Fresh managed spawn (no existing laqrumcode DB found). Phase 2: drop the
  // root:root default — generate (or reuse a persisted) per-user credential
  // and spawn the child with it. getOrCreateManagedCred is idempotent, so if a
  // cred file already exists (e.g. a prior managed child that has since died)
  // we reuse the same secret rather than minting a new one.
  // C1: THIS process now owns the child's lifecycle — re-arm the supervisor
  // (clears any stale shutdown/degraded latch from a prior incarnation) before
  // the fresh spawn. Single call so getOrCreateManagedCred stays adjacent to the
  // spawn site below.
  armSupervisorForFreshSpawn();
  const managedCred = getOrCreateManagedCred(input.cacheDir);
  managedSurreal = await spawnManagedSurreal(
    surrealBinary.path,
    input.dataDir,
    port,
    managedCred.user,
    managedCred.pass,
    input.cacheDir,
  );
  await waitForSurrealReady(port);
  const url = `ws://127.0.0.1:${port}/rpc`;
  log.info(`[bootstrap] managed SurrealDB ready on ${url} (pid=${managedSurreal.pid})`);

  return {
    npmInstall,
    surrealBinary,
    surrealServer: { url, pid: managedSurreal.pid ?? null, managed: true, user: managedCred.user, pass: managedCred.pass },
    embeddingModel,
    rerankerModel,
    nodeLlamaCpp,
    ajv,
    totalDurationMs: Date.now() - start,
  };
}

/** A graceful exit has begun (daemon/graceful-exit.ts, its first step): a
 *  managed child that dies from now on is not started again, and a restart
 *  waiting out its backoff is cancelled. The child itself is left as it is
 *  for shutdownManagedSurreal at the exit's end. Until 0.9.4 the supervisor
 *  stood down only then, and a child that died during the exit was started
 *  again moments before the daemon killed it (the single-process server
 *  left it running). */
export function standDownSurrealSupervisor(): void {
  supervisorState.shuttingDown = true;
  clearSupervisorTimers();
}

/** Per Option A architecture: the surreal child is detached + unref'd on spawn,
 *  so MCP exit does not affect its lifecycle. By default this function is a
 *  no-op — calling it during MCP shutdown leaves the surreal child running so
 *  the next MCP boot can attach to it (preserving turn-ingestion across
 *  plugin updates, Claude Code restarts, etc.).
 *
 *  Pass { force: true } to actually SIGTERM the child — used by the daemon's
 *  exit (daemon/index.ts), by tests, and by any future "laqrumcode stop" CLI
 *  command that explicitly tears everything down. */
export function shutdownManagedSurreal(opts?: { force?: boolean }): void {
  // C1: signal the supervisor that any subsequent child 'exit'/'error' is
  // INTENTIONAL — onManagedChildExit early-returns on this flag, so we never
  // respawn a child the daemon is deliberately tearing down. Set on BOTH paths:
  //  - non-force (Option A): the child is left alive but this daemon is going
  //    away, so it must stop owning the child's lifecycle; if the child later
  //    dies, a NEW daemon boot's bootstrap re-spawns + re-supervises it (the
  //    supervisor is per-process), not this dying one.
  //  - force: we SIGTERM the child ourselves; the resulting 'exit' must not loop.
  // Cancel any backoff timer already counting down toward a respawn.
  supervisorState.shuttingDown = true;
  clearSupervisorTimers();
  if (!opts?.force) {
    if (managedSurreal && !managedSurreal.killed) {
      log.debug(
        `[bootstrap] surreal child detached (pid=${managedSurreal.pid}) — leaving alive for next MCP boot`,
      );
    }
    managedSurreal = null;
    return;
  }
  if (managedSurreal && !managedSurreal.killed) {
    log.info(`[bootstrap] force SIGTERM managed SurrealDB child pid=${managedSurreal.pid}`);
    try {
      managedSurreal.kill("SIGTERM");
    } catch (e) {
      log.warn(`[bootstrap] failed to SIGTERM child: ${errorMessage(e)}`);
    }
    managedSurreal = null;
  }
}
