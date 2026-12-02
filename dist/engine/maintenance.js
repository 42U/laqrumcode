/**
 * Background maintenance — ONCE per process (0.7.118), canonical caller is
 * the daemon boot (daemon/index.ts, post-embeddings-init); the legacy
 * mcp-server.ts and session-start invocations no-op after the first run.
 * On a degraded boot (store down) the guard is NOT latched: a deduped 5-min
 * self-retry plus any later session-start re-attempts until the store is up.
 *
 * Restores the five jobs that used to live in LaqrumBrain's
 * ContextEngine.bootstrap(), which the OpenClaw framework called on session
 * lifecycle. LaqrumCode has no such framework call, so these had been silently
 * not running since the port. See GitHub issue history around 2026-04-21 —
 * and the 2026-06-10 recurrence: on the daemon-split architecture the only
 * wired callers were the legacy monolith and the session-start hook, so with
 * hooks degraded NOTHING ran maintenance at all.
 *
 * Each job is internally bounded (count<=200/2000/50 safety floors, LIMIT 50
 * on destructive operations) and idempotent. The ACAN retrain carries its own
 * lockfile from acan.ts preventing concurrent retrains across sibling MCPs.
 * Recurring needs (embedding backfills) are covered by the 6h interval armed
 * in Group 3.
 *
 * Fire-and-forget — the caller should not await this. Errors go to
 * swallow.warn so they're visible without blocking startup.
 */
import { sweepOldHandoffFiles } from "./handoff-file.js";
import { checkACANReadiness } from "./acan.js";
import { gcSweepOrphanedEdges, gcHardDelete, sweepGcBackups } from "./gc.js";
import { swallow, RECORD_ID_RE } from "./errors.js";
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { log } from "./log.js";
import { loadSeedSkills, normSkillName, seedContentHash } from "./seed-skills.js";
import { parseDatetimeMs } from "./observability.js";
import { redactStoredSecretsV1 } from "./redact-stored.js";
import { SOUL_HISTORY_RETAIN } from "./soul-v2.js";
/** Process start counts as the first run (boot maintenance runs these jobs
 *  once), so the tick first repeats a daily job 24 h after boot. */
const dailyJobLastRun = new Map();
const DAILY_JOB_INTERVAL_MS = 24 * 3_600_000;
const maintenanceProcessStart = Date.now();
/** @internal Exported for tests. */
export function dailyJobDue(name, now = Date.now()) {
    const last = dailyJobLastRun.get(name) ?? maintenanceProcessStart;
    if (now - last < DAILY_JOB_INTERVAL_MS)
        return false;
    dailyJobLastRun.set(name, now);
    return true;
}
/** The in-place rewrite of already-stored rows is opt-in; see the call site. */
export function storedRedactionEnabled() {
    return process.env.LAQRUMCODE_REDACT_STORED === "1";
}
/**
 * One-time forward-migration of ACAN weights.
 *
 * Pre-config-threading default for ACAN weights was ~/.laqrumbrain/acan_weights.json
 * (from when the code lived in the laqrumbrain plugin). Now we thread
 * state.config.paths.cacheDir into checkACANReadiness, so weights live under
 * ~/.laqrumcode/cache/. Existing user installs have 2.7MB of trained weights
 * at the legacy path that would otherwise be orphaned.
 *
 * If the legacy file exists AND the new cacheDir file does NOT, copy the
 * legacy weights forward. Idempotent: subsequent runs see the destination
 * file and skip. NEVER deletes the source — the legacy file stays as a
 * fallback for any code path that hasn't been threaded yet (and as a
 * sanity-recovery point).
 */
function migrateLegacyACANWeights(cacheDir) {
    try {
        const legacyPath = join(homedir(), ".laqrumbrain", "acan_weights.json");
        const newPath = join(cacheDir, "acan_weights.json");
        if (!existsSync(legacyPath))
            return; // nothing to migrate
        if (existsSync(newPath))
            return; // already migrated, idempotent skip
        if (!existsSync(cacheDir))
            mkdirSync(cacheDir, { recursive: true });
        copyFileSync(legacyPath, newPath);
        log.info(`[maintenance] migrated ACAN weights forward: ${legacyPath} -> ${newPath} (legacy file preserved)`);
    }
    catch (e) {
        swallow.warn("maintenance:migrateLegacyACAN", e);
    }
}
let bootstrapMaintenanceRan = false;
let maintenanceRetryArmed = false;
/** Test-only: clear the once-per-process guard so suites can invoke
 *  runBootstrapMaintenance repeatedly with fresh fake states. */
export function __resetBootstrapMaintenanceForTests() {
    bootstrapMaintenanceRan = false;
    maintenanceRetryArmed = false;
}
/**
 * E1 (observability) — run a maintenance job and ALWAYS record a
 * maintenance_runs row in a finally, so a job that throws is distinguishable
 * from one that never ran or succeeded.
 *
 * Before this, the orchestration jobs in this file (purgeStaleEmbedCache,
 * the backfills, seedSkillsFromJson, the sweep, consolidate, etc.) recorded
 * NOTHING — only the surreal.ts in-class jobs wrote a maintenance_runs row,
 * and they wrote it as the LAST statement in their try block, so any throw
 * recorded nothing at all. memory_health never read the table, so a job that
 * always-throws (the purgeStaleEmbedCache class) was invisible and health
 * stayed green.
 *
 * Contract:
 *   - SUCCESS: writes {job, status:'ok', rows_affected, duration_ms}.
 *     rows_affected = the fn's numeric return (0 if it returns void).
 *   - THROW:   writes {job, status:'error', error: msg.slice(0,300),
 *     duration_ms}, then SWALLOWS the error so the maintenance cycle
 *     continues (matches the fire-and-forget, never-block-startup contract).
 *
 * Store-guarded: if the store is unavailable we cannot record a row, so we run
 * the fn best-effort (it self-guards on store too) and skip the audit write —
 * recording is pointless when the store is down and a degraded boot already
 * leaves the once-guard unlatched for a retry.
 */
export async function runJob(state, name, fn) {
    const started = Date.now();
    let rowsAffected = 0;
    let status = "ok";
    let error;
    try {
        const r = await fn();
        if (typeof r === "number" && Number.isFinite(r))
            rowsAffected = r;
    }
    catch (e) {
        status = "error";
        error = (e instanceof Error ? e.message : String(e)).slice(0, 300);
        // Swallow so the cycle continues — but record it (below) AND log it, so a
        // chronically-failing job is both visible to memory_health and in stderr.
        swallow.warn(`maintenance:job:${name}`, e);
    }
    finally {
        if (state.store.isAvailable()) {
            try {
                const data = {
                    job: name,
                    status,
                    rows_affected: rowsAffected,
                    duration_ms: Date.now() - started,
                };
                if (error)
                    data.error = error;
                await state.store.queryExec(`CREATE maintenance_runs CONTENT $data`, { data });
            }
            catch (e) {
                // A failure to RECORD the run must not itself throw out of runJob.
                swallow("maintenance:runJob:record", e);
            }
        }
    }
}
export function runBootstrapMaintenance(state) {
    // 0.7.118 once-per-process guard. session-start invokes this on EVERY
    // session start (no guard existed), which meant full Group 1–3 re-runs per
    // session — and with the 6h backfill interval added this release it would
    // have leaked an interval per session. The daemon boot is now the
    // canonical caller (daemon/index.ts, post-embeddings-init); first
    // invocation wins regardless of origin.
    if (bootstrapMaintenanceRan)
        return;
    // QA 0.7.118 C1: do NOT burn the single run on a degraded boot (store
    // down). Leave the guard unlatched so a later session-start retries once
    // the store recovers, and arm one deduped self-retry so a hook-less
    // daemon also heals without a restart.
    if (!state.store.isAvailable()) {
        if (!maintenanceRetryArmed) {
            maintenanceRetryArmed = true;
            const retry = setTimeout(() => {
                maintenanceRetryArmed = false;
                runBootstrapMaintenance(state);
            }, 5 * 60_000);
            retry.unref?.();
        }
        return;
    }
    bootstrapMaintenanceRan = true;
    const { embeddings, config } = state;
    // Route heavy maintenance through the dedicated connection when available so a
    // maintenance deadline/zombie-reconnect can't tear down the hook-serving socket;
    // fall back to the shared store if it's absent or not ready.
    const store = (state.maintenanceStore && state.maintenanceStore.isAvailable()) ? state.maintenanceStore : state.store;
    const deferMs = Number(process.env.LAQRUMCODE_MAINTENANCE_DEFER_MS) || 30_000;
    // One-time forward-migration of ACAN weights from ~/.laqrumbrain/ to cacheDir.
    // Cheap (one stat + zero or one copy), idempotent, runs early so the deferred
    // checkACANReadiness call below picks up the migrated weights.
    // Guarded against partial test mocks that omit config.paths.
    const cacheDir = config.paths?.cacheDir ?? join(homedir(), ".laqrumcode", "cache");
    migrateLegacyACANWeights(cacheDir);
    // Group 1: cheap DB queries — safe to run immediately in parallel.
    // The surreal.ts store methods (runMemoryMaintenance, purgeStalePendingWork,
    // purgeOldRetrievalOutcomes, purgeOldTurnScores) each write their OWN
    // maintenance_runs row (status defaults 'ok') and swallow internally, so they
    // are already observable and must NOT be double-wrapped in runJob. The
    // maintenance.ts-local jobs below recorded NOTHING pre-E1 — wrap those in
    // runJob so a chronic failure (the purgeStaleEmbedCache class) becomes visible
    // to memory_health instead of leaving health green.
    Promise.all([
        store.runMemoryMaintenance(),
        store.purgeStalePendingWork(),
        store.purgeOldRetrievalOutcomes(),
        store.purgeOldTurnScores(),
        store.purgeOldMaintenanceRuns(), // E1: bound the new runJob audit trail itself
        store.purgeOldCompactionCheckpoints(), // M4: bound compaction_checkpoint (telemetry, 1 row/compaction, was unbounded)
        runJob(state, "purgeStaleEmbedCache", () => purgeStaleEmbedCache(state)),
        // E6: monologue grows UNBOUNDED (one row per reasoning moment, searched on
        // the hot path). E7: turn_archive grows FOREVER (archiveOldTurns only
        // relocates into it, never trims). Both are bounded count-gated purges
        // routed through the gcHardDelete keystone (both ARE content tables).
        runJob(state, "purgeOldMonologue", () => purgeOldMonologue(state)),
        runJob(state, "purgeOldTurnArchive", () => purgeOldTurnArchive(state)),
        runJob(state, "pruneSoulHistory", () => pruneSoulHistory(state)),
    ]).then(async () => {
        // Group 2: moderate cost — after cheap queries complete. The surreal.ts GC
        // methods self-record + swallow (already observable); the maintenance.ts
        // local jobs are wrapped in runJob.
        await store.archiveOldTurns().catch(e => swallow.warn("maintenance:archiveOldTurns", e));
        await store.garbageCollectMemories().catch(e => swallow.warn("maintenance:gcMemories", e));
        await store.garbageCollectConcepts().catch(e => swallow.warn("maintenance:gcConcepts", e));
        // G2: sweep orphaned edges (in/out endpoint hard-deleted) once per cycle.
        // Runs AFTER the node GCs so any edges those just orphaned are caught in the
        // same cycle. (gcSweepOrphanedEdges also writes its OWN audit row internally,
        // but runJob additionally records an 'error' row if the sweep throws.)
        await runJob(state, "sweepOrphanedEdges", () => sweepOrphanedEdges(state));
        // H2: prune the gc-backups snapshot dir (age + count + size caps, 24h floor)
        // so the reversibility snapshots written by every destructive keystone op
        // don't accumulate forever on a long-lived single-host install. Returns the
        // number of files deleted so runJob records it as rows_affected.
        await runJob(state, "sweepGcBackups", () => sweepGcBackups(state));
        await runJob(state, "backfillSessionTurnCounts", () => backfillSessionTurnCounts(state));
        await runJob(state, "seedSkillsFromJson", () => seedSkillsFromJson(state));
        await runJob(state, "backfillSkillEmbeddings", () => backfillSkillEmbeddings(state));
    }).catch(e => swallow.warn("bootstrap:maintenance:group2", e));
    // Group 3: CPU-heavy — deferred so first-turn context assembly is uncontested
    const heavyTimer = setTimeout(async () => {
        // 0.7.118 (QA C1): arm the 6h re-sweep FIRST — before any early-return
        // or throwing step can skip it. The sweep self-guards on store +
        // embeddings availability, so arming unconditionally is safe even if
        // the store dropped between boot and this timer.
        const backfillInterval = setInterval(() => {
            // Retry of the one-time stored-secret rewrite if the boot run did not
            // finish (store dropped, a row failed). After it completes this is one
            // indexed SELECT on its marker.
            if (storedRedactionEnabled())
                void runJob(state, "redactStoredSecrets", async () => {
                    const st = (state.maintenanceStore && state.maintenanceStore.isAvailable()) ? state.maintenanceStore : state.store;
                    return (await redactStoredSecretsV1(st)).redacted;
                });
            void runJob(state, "runEmbeddingBackfills", () => runEmbeddingBackfills(state));
            // K17-maint: re-arm the embedding_cache prune on the same 6h cadence. Boot
            // Group 1 runs it once; without this re-arm a long-lived daemon (the
            // common local-first case — one host, never restarts for weeks) would let
            // embedding_cache grow unbounded between the boot run and the next restart.
            // purgeStaleEmbedCache self-guards on store availability and now loops to
            // full drain, so arming it unconditionally here is safe.
            void runJob(state, "purgeStaleEmbedCache", () => purgeStaleEmbedCache(state));
            // E6/E7: re-arm the monologue + turn_archive retention on the same 6h
            // cadence — a long-lived daemon that never restarts is exactly the case
            // where these would otherwise grow without bound between boots.
            void runJob(state, "purgeOldMonologue", () => purgeOldMonologue(state));
            void runJob(state, "purgeOldTurnArchive", () => purgeOldTurnArchive(state));
            void runJob(state, "pruneSoulHistory", () => pruneSoulHistory(state));
            // G2: re-arm the orphaned-edge sweep on the same 6h cadence so a
            // long-lived daemon keeps the graph clean between restarts. Normally a
            // cheap no-op (see sweepOrphanedEdges' note); self-guarded on store.
            void runJob(state, "sweepOrphanedEdges", () => sweepOrphanedEdges(state));
            // H2: re-arm the gc-backups snapshot prune on the same 6h cadence — a
            // daemon up for weeks is exactly where these snapshots would pile up.
            void runJob(state, "sweepGcBackups", () => sweepGcBackups(state));
            // Long-soak (2026-12): the count-bounded retention jobs below used to run
            // ONCE per daemon process, at boot. A daemon only exits when it has no
            // clients, so one session left open meant no retention for weeks and
            // pending_work, retrieval_outcome, turn scores, maintenance_runs and
            // compaction checkpoints grew without bound. Each only trims beyond a
            // fixed row count, so running them every tick is safe.
            //
            // The archive / GC jobs are different: they act on up to N rows EVERY
            // time they run while the table is above its floor (shouldRunMaintenance
            // is a size check, not a last-run check), so on the tick they would
            // archive ~4x faster than the once-per-boot cadence they were tuned
            // for. They are held to once per 24 h per process.
            //
            // runMemoryMaintenance is deliberately NOT here: it multiplies every
            // memory's importance by 0.95 on each call with no gate at all — on the
            // tick a correction at importance 9 reaches the floor within three
            // days. It stays a once-per-boot job.
            void (async () => {
                const st = (state.maintenanceStore && state.maintenanceStore.isAvailable()) ? state.maintenanceStore : state.store;
                if (!st.isAvailable())
                    return;
                const step = async (name, fn) => {
                    try {
                        await fn();
                    }
                    catch (e) {
                        swallow.warn(`maintenance:tick:${name}`, e);
                    }
                };
                await step("purgeStalePendingWork", () => st.purgeStalePendingWork());
                await step("purgeOldRetrievalOutcomes", () => st.purgeOldRetrievalOutcomes());
                await step("purgeOldTurnScores", () => st.purgeOldTurnScores());
                await step("purgeOldMaintenanceRuns", () => st.purgeOldMaintenanceRuns());
                await step("purgeOldCompactionCheckpoints", () => st.purgeOldCompactionCheckpoints());
                if (dailyJobDue("archiveAndGc")) {
                    await step("archiveOldTurns", () => st.archiveOldTurns());
                    await step("garbageCollectMemories", () => st.garbageCollectMemories());
                    await step("garbageCollectConcepts", () => st.garbageCollectConcepts());
                }
                await step("sweepHandoffFiles", async () => { sweepOldHandoffFiles(state.config.paths.cacheDir); });
            })();
        }, 6 * 3_600_000);
        backfillInterval.unref?.();
        if (!store.isAvailable())
            return;
        // One-time rewrite of rows stored before write-path redaction existed
        // (redact-stored.ts). Marker-gated, so after the first full run this is
        // one indexed SELECT. Placed BEFORE the backfills so the rows it leaves
        // un-embedded are re-embedded, from the redacted text, in the same pass.
        // OPT-IN (LAQRUMCODE_REDACT_STORED=1). This job rewrites stored text in
        // place and, by design, keeps no copy of what it replaced — a pattern
        // false positive would silently and irreversibly alter the owner's
        // memories. It therefore never runs on its own: the owner previews what
        // would change with `node scripts/preview-stored-redaction.mjs` (read-only) and
        // then enables it. New writes are redacted regardless.
        if (storedRedactionEnabled()) {
            await runJob(state, "redactStoredSecrets", async () => (await redactStoredSecretsV1(store)).redacted);
        }
        // 0.7.118: backfills BEFORE consolidate. consolidateMemories is an
        // unbounded CPU pass (observed 9+ min on the CPU tier) and the cheap
        // backfill sweep used to sit behind it — unembedded rows stayed invisible
        // to vector search for the whole window. The backfills self-guard with
        // embeddings.isAvailable(), and the 6h interval retries if the embedder
        // isn't up yet at boot+30s on slow machines.
        await runJob(state, "runEmbeddingBackfills", () => runEmbeddingBackfills(state));
        // consolidateMemories self-records a maintenance_runs row on success +
        // swallows internally, so it is already observable; runJob additionally
        // records an 'error' row if it throws.
        await runJob(state, "consolidateMemories", () => store.consolidateMemories((text) => embeddings.embed(text)));
        // (0.7.118: the backfill sweep moved ABOVE consolidateMemories — see the
        // comment there. Historical note kept: Group 2 fires before
        // embeddings.isAvailable() flips true on slow tiers, which is why none
        // of the embed-dependent jobs live in Group 2.)
        await runJob(state, "checkACANReadiness", () => checkACANReadiness(store, config.thresholds.acanTrainingThreshold, cacheDir));
    }, deferMs);
    heavyTimer.unref?.();
}
/**
 * M1 — ADAPTIVE per-cycle backfill batch size.
 *
 * Every backfill helper used to hard-code `LIMIT 50`. That is right for the
 * steady-state trickle (a handful of rows that hit a swallowed embed failure),
 * but catastrophic after a restore-jsonl / bulk import / embedder-was-down
 * episode leaves a 100k backlog: at 50 rows/table/6h that drains in
 * 50 * 4/day = 200 rows/day → ~500 DAYS, and every un-embedded row is invisible
 * to vector search the whole time.
 *
 * Fix: scale the LIMIT to the live unembedded backlog for THIS table. Small
 * backlog → small batch (no wasted embed calls, no cycle bloat). Large backlog
 * → large batch so it drains in hours/days, bounded by ADAPTIVE_MAX so a single
 * cycle never embeds an unbounded slug that would block the 6h cycle (the
 * embedder is the real throughput ceiling; ADAPTIVE_MAX keeps one cycle's work
 * finite). When the backlog still exceeds ADAPTIVE_MAX, successive 6h cycles —
 * and the per-table while-loop in runBackfillBatched — keep draining ADAPTIVE_MAX
 * each pass until the gap closes, so convergence is hours-to-days not months.
 *
 * STEADY_BATCH (50) is the floor and the historical steady-state value, so a
 * normal cycle with a tiny gap behaves exactly as before.
 */
const STEADY_BATCH = 50;
const ADAPTIVE_MAX = 2_000;
/** How many passes runBackfillBatched will loop within ONE cycle before yielding
 *  to the next 6h cycle. Bounds one cycle's total work at
 *  ADAPTIVE_MAX * MAX_BACKFILL_PASSES rows so a giant backlog can't monopolize
 *  the cycle, while still draining far faster than one ADAPTIVE_MAX batch/6h. */
const MAX_BACKFILL_PASSES = 20;
/**
 * SurrealQL predicate: `field` holds text that is not empty after trimming.
 * embed() rejects blank input (a zero-norm vector), so a whitespace-only row
 * selected by a plain `!= ""` was retried on every tick forever and kept the
 * backlog count above zero (review 2026-12, finding 9). The cast and `??`
 * keep NONE / NULL / non-string values from erroring the whole SELECT
 * (string::trim rejects a non-string argument). @internal exported for tests.
 */
export function nonBlank(field) {
    return `string::trim(<string> (${field} ?? "")) != ""`;
}
/** Count rows still needing an embedding for a table, using the SAME predicate
 *  the table's backfill SELECT uses (embedding IS NONE OR len 0), so the batch
 *  size tracks the real backlog. Returns 0 on any error (caller falls back to
 *  the steady batch). `extraWhere` carries the table's active/not-pruned filter
 *  so the count matches what the backfill will actually process. */
async function countUnembedded(state, table, extraWhere = "") {
    try {
        const rows = await state.store.queryFirst(`SELECT count() AS n FROM ${table}
         WHERE (embedding IS NONE OR array::len(embedding) = 0)${extraWhere}
         GROUP ALL`);
        return rows[0]?.n ?? 0;
    }
    catch {
        return 0;
    }
}
/** M1: map a backlog size to a bounded per-cycle batch LIMIT.
 *   gap <= STEADY_BATCH  → gap (don't over-fetch a tiny trickle; min 1)
 *   else                 → min(gap, ADAPTIVE_MAX) (scale up, capped)
 *  Never exceeds ADAPTIVE_MAX so one batch's embed work stays bounded. */
function adaptiveBatchLimit(gap) {
    if (gap <= 0)
        return STEADY_BATCH; // unknown/zero backlog → behave as before
    if (gap <= STEADY_BATCH)
        return Math.max(1, gap);
    return Math.min(gap, ADAPTIVE_MAX);
}
/**
 * M1: run a table's per-row backfill in ADAPTIVE, bounded passes within one
 * cycle. `processBatch(limit)` embeds up to `limit` rows and returns how many it
 * actually UPDATEd (0 when the table is drained). We size each pass from the
 * live backlog (countUnembedded) and loop until drained, a pass makes no
 * progress, or MAX_BACKFILL_PASSES is hit — so a steady-state cycle does ONE
 * tiny pass (old behaviour) while a huge backlog drains ADAPTIVE_MAX/pass for up
 * to MAX_BACKFILL_PASSES, then yields to the next 6h cycle.
 */
async function runBackfillBatched(state, table, extraWhere, processBatch) {
    for (let pass = 0; pass < MAX_BACKFILL_PASSES; pass++) {
        const gap = await countUnembedded(state, table, extraWhere);
        if (gap <= 0)
            return; // drained (or count failed → treat as nothing to do)
        const limit = adaptiveBatchLimit(gap);
        const processed = await processBatch(limit);
        if (processed <= 0)
            return; // no progress (all rows in this batch failed to embed) — yield
        if (processed < limit)
            return; // fewer than asked → backlog drained this cycle
    }
}
/** The full unembedded-row sweep, table by table. Boot Group 3 runs it once
 *  (after consolidateMemories proves BGE-M3 is live) and a 6h interval keeps
 *  it running thereafter. Exported for tests. */
export async function runEmbeddingBackfills(state) {
    try {
        await backfillArtifactEmbeddings(state);
        await backfillConceptEmbeddings(state);
        await backfillReflectionEmbeddings(state);
        await backfillMonologueEmbeddings(state);
        await backfillTurnArchiveEmbeddings(state);
        await backfillTurnEmbeddings(state);
        await backfillMemoryEmbeddings(state);
        // Skills too (it used to run only once, at boot): a skill left
        // un-embedded mid-process — by redactStoredSecrets_v1, or a swallowed
        // embed failure — would otherwise wait for the next daemon restart.
        await backfillSkillEmbeddings(state);
    }
    catch (e) {
        swallow.warn("maintenance:backfill-indexed", e);
    }
}
/** G2 wrapper — best-effort orphaned-edge sweep for the maintenance cycle.
 *  Store-guarded + error-swallowed so it matches its job-list siblings
 *  (fire-and-forget, never throws into the chain).
 *
 *  CADENCE DECISION (run EVERY cycle, not throttled): the sweep scans the 26
 *  relation tables with `in.id IS NONE` and is bounded by the per-install graph
 *  size — laqrumcode is one daemon + local SurrealDB PER HOST, so a real install's
 *  graph is modest (the dev graph's 182k edges is an outlier from heavy testing).
 *  Crucially it is normally a CHEAP NO-OP going forward: new orphans should be
 *  ~0 because the only sanctioned content delete (gc.ts gcHardDelete keystone)
 *  co-deletes every incident edge in the same op, and the D4 lint blocks ad-hoc
 *  `DELETE <content_table>` everywhere else. The 309 it removed once were
 *  pre-keystone residue. gcSweepOrphanedEdges early-returns
 *  {orphaned:0,removed:0,snapshot:""} the instant it finds zero orphans (no
 *  snapshot write, no DELETE, no after-verify loop), so the steady-state cost is
 *  just the detect SELECTs — fine on a per-install graph at a 6h cadence.
 *  Throttling (e.g. every Nth cycle) would only defer cleanup of any orphan a
 *  future bug introduces, with no real savings on the normal no-op path. */
async function sweepOrphanedEdges(state) {
    if (!state.store.isAvailable())
        return;
    try {
        const res = await gcSweepOrphanedEdges(state, { reason: "maintenance-cycle" });
        if (res.removed > 0) {
            log.info(`[maintenance] orphaned-edge sweep: removed ${res.removed} dangling edge(s) across ${Object.keys(res.perTable).length} table(s)`);
        }
    }
    catch (e) {
        swallow.warn("maintenance:sweepOrphanedEdges", e);
    }
}
/** 0.7.118: live `turn` rows were the one embedded table with NO backfill —
 *  turns written while the embedder was down stayed unembedded forever
 *  (invisible to vector search; only pruning would ever remove them).
 *  Mirrors backfillConceptEmbeddings; target = text, active = not pruned. */
async function backfillTurnEmbeddings(state) {
    if (!state.store.isAvailable())
        return;
    if (!state.embeddings.isAvailable())
        return;
    // M1: extraWhere mirrors the SELECT's active-row filter so countUnembedded
    // tracks the true backlog; runBackfillBatched sizes each pass adaptively.
    const extraWhere = ` AND pruned_at IS NONE AND text IS NOT NONE AND ${nonBlank("text")}`;
    await runBackfillBatched(state, "turn", extraWhere, async (batchSize) => {
        try {
            const rows = await state.store.queryFirst(`SELECT id, text FROM turn
          WHERE (embedding IS NONE OR array::len(embedding) = 0)
            AND pruned_at IS NONE
            AND text IS NOT NONE
            AND ${nonBlank("text")}
          LIMIT ${batchSize}`);
            if (!rows.length)
                return 0;
            log.info(`[maintenance] backfilling turn embeddings: ${rows.length} row(s)`);
            let ok = 0;
            for (const row of rows) {
                if (!row?.id || !row?.text)
                    continue;
                let target = row.text;
                if (target.length > 6000)
                    target = target.slice(0, 6000);
                try {
                    const vec = await state.embeddings.embed(target);
                    if (!vec?.length)
                        continue;
                    await state.store.queryExec(`UPDATE ${String(row.id)} SET embedding = $vec WHERE embedding IS NONE OR array::len(embedding) = 0`, { vec });
                    ok++;
                }
                catch (e) {
                    swallow(`maintenance:backfillTurn:${String(row.id)}`, e);
                }
            }
            return ok;
        }
        catch (e) {
            swallow.warn("maintenance:backfillTurnEmbeddings", e);
            return 0;
        }
    });
}
/** 0.7.118: plain unembedded `memory` rows had no backfill either —
 *  consolidateMemories embeds only what it consolidates. Active = not
 *  archived. K51: embed `embedding_target ?? text` — when the create path
 *  embedded a shorter form (record-finding.ts strips the [CATEGORY] prefix +
 *  Rationale tail for better short-query match), heal with that same target so
 *  the un-embedded row matches what it would have had if the embedder was up.
 *  embedding_target IS NONE → fall back to text (the common case). */
async function backfillMemoryEmbeddings(state) {
    if (!state.store.isAvailable())
        return;
    if (!state.embeddings.isAvailable())
        return;
    // M1: this filter mirrors the SELECT's active-row predicate (see runBackfillBatched).
    const activeFilter = ` AND (status IS NONE OR status != "archived") AND text IS NOT NONE AND ${nonBlank("text")}`;
    await runBackfillBatched(state, "memory", activeFilter, async (batchSize) => {
        try {
            const rows = await state.store.queryFirst(`SELECT id, text, embedding_target FROM memory
          WHERE (embedding IS NONE OR array::len(embedding) = 0)
            AND (status IS NONE OR status != "archived")
            AND text IS NOT NONE
            AND ${nonBlank("text")}
          LIMIT ${batchSize}`);
            if (!rows.length)
                return 0;
            log.info(`[maintenance] backfilling memory embeddings: ${rows.length} row(s)`);
            let ok = 0;
            for (const row of rows) {
                if (!row?.id || !row?.text)
                    continue;
                // A blank embedding_target falls back to the text (embed rejects blank).
                let target = row.embedding_target && row.embedding_target.trim() ? row.embedding_target : row.text;
                if (target.length > 6000)
                    target = target.slice(0, 6000);
                try {
                    const vec = await state.embeddings.embed(target);
                    if (!vec?.length)
                        continue;
                    await state.store.queryExec(`UPDATE ${String(row.id)} SET embedding = $vec WHERE embedding IS NONE OR array::len(embedding) = 0`, { vec });
                    ok++;
                }
                catch (e) {
                    swallow(`maintenance:backfillMemory:${String(row.id)}`, e);
                }
            }
            return ok;
        }
        catch (e) {
            swallow.warn("maintenance:backfillMemoryEmbeddings", e);
            return 0;
        }
    });
}
/** One-shot reconciliation: every session row pre-0.7.12 has turn_count=0
 *  because the increment lived in Stop and Stop's been flaky. The `turn`
 *  table has the truth — every ingested turn carries its session_id.
 *  Reconstruct turn_count from turn rows for any session with turn_count=0
 *  or NONE. Idempotent (only updates rows where turn_count is missing/zero
 *  AND the turn table has matching rows), so running on every daemon
 *  startup is safe. Cheap: a single grouped query plus N small updates,
 *  where N = sessions-needing-backfill (one-time, drops to ~0 going forward
 *  since 0.7.12+ writes turn_count on UserPromptSubmit). */
async function backfillSessionTurnCounts(state) {
    if (!state.store.isAvailable())
        return;
    try {
        // turn.session_id stores the Claude Code session id (a UUID string), NOT
        // a SurrealDB record id. So we look up the matching session row via the
        // kc_session_id field, not by interpolating into the UPDATE target.
        // (Earlier 0.7.12 attempt did the wrong thing and tripped SurrealDB's
        // SQL parser on UUIDs that contain hex sequences read as arithmetic.)
        const counts = await state.store.queryFirst(`SELECT session_id, count() AS n FROM turn WHERE session_id IS NOT NONE GROUP BY session_id`);
        if (!counts.length)
            return;
        for (const row of counts) {
            if (!row?.session_id || !row?.n)
                continue;
            try {
                await state.store.queryExec(`UPDATE session SET turn_count = $n
            WHERE kc_session_id = $kc
              AND (turn_count == 0 OR turn_count IS NONE)`, { n: row.n, kc: row.session_id });
            }
            catch (e) {
                swallow.warn("maintenance:backfillTurnCount:update", e);
            }
        }
    }
    catch (e) {
        swallow.warn("maintenance:backfillTurnCount", e);
    }
}
/**
 * Sub-millisecond part of a datetime as nanoseconds within its millisecond
 * (0–999999). SurrealDB datetimes carry nanoseconds and print them with
 * trailing zeros trimmed (".83302954Z"), so neither parseDatetimeMs (ms only)
 * nor a plain string compare orders two rows created in the same millisecond.
 */
function subMsNanos(v) {
    const m = /\.(\d+)/.exec(String(v ?? ""));
    if (!m)
        return 0;
    return Number((m[1] + "000000000").slice(3, 9));
}
/**
 * Deterministic oldest-first order for skill rows: created_at to the
 * nanosecond, then the raw datetime string, then the record id string —
 * never anything random. Two rows created in the same millisecond used to
 * tie on milliseconds and fall back to their (random) record ids, so fork
 * names swapped between runs (review 2026-12, finding 7). @internal exported
 * for tests.
 */
export function compareSkillAge(a, b) {
    const ma = parseDatetimeMs(a.created_at) ?? Number.MAX_SAFE_INTEGER;
    const mb = parseDatetimeMs(b.created_at) ?? Number.MAX_SAFE_INTEGER;
    if (ma !== mb)
        return ma - mb;
    const na = subMsNanos(a.created_at);
    const nb = subMsNanos(b.created_at);
    if (na !== nb)
        return na - nb;
    const sa = String(a.created_at ?? "");
    const sb = String(b.created_at ?? "");
    if (sa !== sb)
        return sa < sb ? -1 : 1;
    const ia = String(a.id);
    const ib = String(b.id);
    return ia < ib ? -1 : ia > ib ? 1 : 0;
}
export async function seedSkillsFromJson(state) {
    if (!state.store.isAvailable())
        return 0;
    const store = state.store;
    const seeds = loadSeedSkills();
    if (!seeds.ok) {
        // Nothing to reconcile against. Retiring or forking on a missing file
        // would act on a guess, so do nothing (get_skill_body fails closed).
        log.warn(`[maintenance] skill seed reconcile skipped: ${seeds.error ?? "seed file unavailable"}`);
        return 0;
    }
    const report = { created: [], upgraded: [], restamped: [], forks: [], archived: [], retired: [], errors: 0 };
    // Every row's name (to pick free fork names) and the active candidates.
    const all = await store.queryFirst(`SELECT id, name, source, active FROM skill`);
    const takenNames = new Set(all.map((r) => String(r.name ?? "")));
    const candidates = new Map();
    for (const r of all) {
        if (r.active === false)
            continue;
        const key = normSkillName(r.name);
        if (!seeds.byNorm.has(key))
            continue;
        (candidates.get(key) ?? candidates.set(key, []).get(key)).push(String(r.id));
    }
    const freeForkName = (base) => {
        let name = `${base}-local`;
        for (let n = 2; takenNames.has(name); n++)
            name = `${base}-local-${n}`;
        takenNames.add(name);
        return name;
    };
    for (const [key, seed] of seeds.byNorm) {
        try {
            const rows = [];
            for (const id of candidates.get(key) ?? []) {
                if (!RECORD_ID_RE.test(id))
                    continue;
                const r = await store.queryFirst(`SELECT id, name, description, body, steps, preconditions, postconditions, source, seed_sha256, created_at FROM ${id}`);
                if (r[0])
                    rows.push(r[0]);
            }
            // Oldest first, so fork names ("-local", "-local-2", …) and the
            // surviving seed row are deterministic across runs and installs.
            rows.sort(compareSkillAge);
            const seedRows = [];
            for (const row of rows) {
                const id = String(row.id);
                const hash = seedContentHash(row);
                const unmodifiedSeedCopy = row.source === "seed" && !!row.seed_sha256 && hash === row.seed_sha256;
                try {
                    if (unmodifiedSeedCopy) {
                        seedRows.push(row);
                    }
                    else if (hash === seed.sha256) {
                        await store.queryExec(`UPDATE ${id} SET source = 'seed', seed_sha256 = $sha, name = $name, restamped_at = time::now()`, { sha: seed.sha256, name: seed.name });
                        report.restamped.push({ seed: seed.name, id, previous_source: row.source ?? null });
                        seedRows.push({ ...row, source: "seed", seed_sha256: seed.sha256, name: seed.name });
                    }
                    else {
                        // Different content under a shipped name: keep ALL of it, active
                        // and editable, under a new name. Only the name and provenance
                        // fields change.
                        const forkName = freeForkName(seed.name);
                        // A fork of a (legacy, unstamped or edited) seed row stops being a
                        // seed row; otherwise a later run would see a source='seed' row
                        // whose name is not shipped and "retire" it.
                        const sourceSet = row.source === "seed" ? ", source = 'seed-fork'" : "";
                        await store.queryExec(`UPDATE ${id} SET name = $fork, forked_from_seed = $seed, forked_at = time::now(), active = true${sourceSet}`, { fork: forkName, seed: seed.name });
                        report.forks.push({
                            seed: seed.name, id, fork_name: forkName, previous_name: String(row.name),
                            previous_source: row.source ?? null, body_len: String(row.body ?? "").length,
                        });
                        log.warn(`[maintenance] skill seed reconcile: "${row.name}" (${id}, source=${row.source ?? "none"}) differs from the shipped ` +
                            `"${seed.name}"; kept it intact as "${forkName}" and restored the shipped skill`);
                    }
                }
                catch (e) {
                    report.errors++;
                    swallow.warn(`maintenance:seedReconcile:${seed.name}:${id}`, e);
                }
            }
            // Oldest seed row is the keeper; the rest are archived, not deleted.
            seedRows.sort(compareSkillAge);
            const keeper = seedRows[0];
            for (const dup of seedRows.slice(1)) {
                try {
                    await store.queryExec(`UPDATE ${String(dup.id)} SET active = false, archived_at = time::now(), archive_reason = 'seed_duplicate', superseded_by = type::record($keep)`, { keep: String(keeper.id) });
                    report.archived.push({ seed: seed.name, id: String(dup.id), kept: String(keeper.id) });
                }
                catch (e) {
                    report.errors++;
                    swallow.warn(`maintenance:seedReconcile:archive:${seed.name}`, e);
                }
            }
            if (!keeper) {
                // W2-22 (2026-06-10): preconditions/postconditions are option<string>
                // — binding JS null fails coercion ("found NULL"). Omit absent keys.
                const data = {
                    name: seed.name,
                    description: seed.description,
                    body: seed.body,
                    body_len: seed.body.length,
                    steps: seed.steps,
                    source: "seed",
                    seed_sha256: seed.sha256,
                    active: true,
                    confidence: 1.0,
                };
                if (seed.preconditions != null)
                    data.preconditions = seed.preconditions;
                if (seed.postconditions != null)
                    data.postconditions = seed.postconditions;
                await store.queryExec(`CREATE skill CONTENT $data`, { data });
                report.created.push(seed.name);
            }
            else if (keeper.seed_sha256 !== seed.sha256 || keeper.name !== seed.name) {
                // An unmodified copy of an older shipped body (or a name variant):
                // bring it to the shipped version. embedding = NONE so the skill
                // backfill re-embeds from the new body.
                const sets = [
                    "name = $name", "description = $description", "body = $body", "body_len = $body_len",
                    "steps = $steps", "seed_sha256 = $sha", "embedding = NONE", "updated_at = time::now()",
                    seed.preconditions != null ? "preconditions = $pre" : "preconditions = NONE",
                    seed.postconditions != null ? "postconditions = $post" : "postconditions = NONE",
                ];
                await store.queryExec(`UPDATE ${String(keeper.id)} SET ${sets.join(", ")}`, {
                    name: seed.name, description: seed.description, body: seed.body, body_len: seed.body.length,
                    steps: seed.steps, sha: seed.sha256, pre: seed.preconditions ?? undefined, post: seed.postconditions ?? undefined,
                });
                report.upgraded.push(seed.name);
            }
        }
        catch (e) {
            report.errors++;
            swallow.warn(`maintenance:seedReconcile:${seed.name}`, e);
        }
    }
    // Names that left the shipped file become ordinary skills.
    for (const r of all) {
        if (r.source !== "seed" || seeds.byNorm.has(normSkillName(r.name)))
            continue;
        const id = String(r.id);
        if (!RECORD_ID_RE.test(id))
            continue;
        try {
            await store.queryExec(`UPDATE ${id} SET source = 'seed-retired', retired_at = time::now() WHERE source = 'seed'`);
            report.retired.push({ id, name: String(r.name ?? "") });
        }
        catch (e) {
            report.errors++;
            swallow.warn(`maintenance:seedReconcile:retire:${id}`, e);
        }
    }
    const changed = report.created.length + report.upgraded.length + report.restamped.length +
        report.forks.length + report.archived.length + report.retired.length;
    if (changed > 0 || report.errors > 0) {
        log.info(`[maintenance] skill seed reconcile: ${report.created.length} created, ${report.upgraded.length} upgraded, ` +
            `${report.restamped.length} restamped, ${report.forks.length} forked, ${report.archived.length} duplicate(s) archived, ` +
            `${report.retired.length} retired, ${report.errors} error(s) (${seeds.byNorm.size} shipped)`);
        try {
            const data = {
                job: "seedSkillsReconcile",
                status: report.errors > 0 ? "error" : "ok",
                rows_affected: changed,
                created: report.created,
                upgraded: report.upgraded,
                restamped: report.restamped,
                forks: report.forks,
                archived: report.archived,
                retired: report.retired,
            };
            if (report.errors > 0)
                data.error = `${report.errors} skill row(s) failed to reconcile with the shipped seed; see the daemon log`;
            await store.queryExec(`CREATE maintenance_runs CONTENT $data`, { data });
        }
        catch (e) {
            swallow("maintenance:seedReconcile:record", e);
        }
    }
    lastSeedReconcileReport = report;
    return changed;
}
let lastSeedReconcileReport;
/** Tests only: the report of the most recent reconcile in this process. */
export function __lastSeedReconcileReport() {
    return lastSeedReconcileReport;
}
/** Embed any skill rows that exist without a vector. Created 2026-05-15
 *  when SKILL.md files were migrated into the DB by scripts/migrate-skills-to-db.mjs;
 *  the direct-write migration left embeddings NULL because the script
 *  doesn't load BGE-M3. This hook closes the gap on the next daemon
 *  start so recall(scope="skills") works without manual intervention.
 *
 *  Idempotent: only acts on rows where embedding IS NONE. LIMIT 50 per run
 *  to keep startup bounded; subsequent boots clear the rest. Embedding
 *  target matches create_skill's: `${name}: ${description}\n\n${body}`. */
async function backfillSkillEmbeddings(state) {
    if (!state.store.isAvailable())
        return;
    if (!state.embeddings.isAvailable())
        return;
    try {
        const rows = await state.store.queryFirst(`SELECT id, name, description, body FROM skill
        WHERE embedding IS NONE AND (active = true OR active IS NONE)
        LIMIT 50`);
        if (!rows.length)
            return;
        log.info(`[maintenance] backfilling skill embeddings: ${rows.length} row(s)`);
        let ok = 0;
        for (const row of rows) {
            if (!row?.id || !row?.name)
                continue;
            const target = `${row.name}: ${row.description ?? ""}${row.body ? "\n\n" + row.body : ""}`;
            try {
                const vec = await state.embeddings.embed(target);
                if (!vec?.length)
                    continue;
                // Update by `name` (safe filter, no `$id` pattern). Migration script
                // guarantees names are unique per skill row by skipping name-collisions
                // on insert, so this matches at most one row.
                await state.store.queryExec(`UPDATE skill SET embedding = $vec WHERE name = $name AND embedding IS NONE`, { name: row.name, vec });
                ok++;
            }
            catch (e) {
                swallow.warn(`maintenance:backfillSkillEmbeddings:${row.name}`, e);
            }
        }
        log.info(`[maintenance] skill embedding backfill: ${ok}/${rows.length} embedded`);
    }
    catch (e) {
        swallow.warn("maintenance:backfillSkillEmbeddings", e);
    }
}
/** Embedding backfill for artifact rows where embedding IS NONE OR len=0.
 *
 *  The hot-path `commitArtifact` (src/engine/commit.ts:601) swallows embed
 *  failures via `swallow(...)` and persists the row with embedding=null when
 *  BGE-M3 hiccups. Without a backfill pass, those rows are permanent
 *  sediment — invisible to vector recall forever. consolidateMemories has
 *  Pass 2 backfill for memory only; this is its sibling for artifact.
 *
 *  Idempotent (WHERE embedding IS NONE), LIMIT 50 per boot, embed target
 *  matches commit.ts:601 (`${path} ${description}`) so backfilled vectors
 *  agree with query-time vectors. */
async function backfillArtifactEmbeddings(state) {
    const started = Date.now();
    log.info(`[maintenance] backfillArtifactEmbeddings: entering (store.isAvailable=${state.store.isAvailable()}, embeddings.isAvailable=${state.embeddings.isAvailable()})`);
    if (!state.store.isAvailable()) {
        log.info(`[maintenance] backfillArtifactEmbeddings: SKIP — store not available`);
        return;
    }
    if (!state.embeddings.isAvailable()) {
        log.info(`[maintenance] backfillArtifactEmbeddings: SKIP — embeddings not yet available (after ${Date.now() - started}ms)`);
        return;
    }
    // M1: artifact has no active/pruned filter (its SELECT predicate is just the
    // embedding gap), so extraWhere is empty — countUnembedded matches the SELECT.
    await runBackfillBatched(state, "artifact", "", async (batchSize) => {
        let ok = 0;
        let total = 0;
        try {
            const rows = await state.store.queryFirst(`SELECT id, path, description FROM artifact
        WHERE embedding IS NONE OR array::len(embedding) = 0
        LIMIT ${batchSize}`);
            total = rows.length;
            log.info(`[maintenance] backfillArtifactEmbeddings: SELECT returned ${total} row(s)`);
            if (!rows.length)
                return 0;
            for (const row of rows) {
                if (!row?.id || !row?.path)
                    continue;
                // Match commit.ts:601 hot-path template literal EXACTLY (no .trim(), no
                // `?? ""` fallback). For TypeScript-typed callers, description is
                // required (commit.ts:106) so target is `${path} ${description}`. For
                // legacy rows with description=NONE, hot-path would produce
                // `${path} undefined` via JS template-literal coercion, so backfill
                // matches that quirk to keep query-time vectors aligned with
                // backfilled vectors (see audit 2026-05-16).
                let target = `${row.path} ${row.description}`;
                // BGE-M3 has an 8192-token context window. Long artifact descriptions
                // (gem content, long doc text) throw "Input is longer than the context
                // size" and the per-row catch leaves the row unembedded forever.
                // Mirror the 6000-char truncation from surreal.ts:1941.
                if (target.length > 6000) {
                    log.warn(`[maintenance] backfillArtifactEmbeddings: truncating target len=${target.length} → 6000 for ${row.path}`);
                    target = target.slice(0, 6000);
                }
                try {
                    const vec = await state.embeddings.embed(target);
                    if (!vec?.length) {
                        log.info(`[maintenance] backfillArtifactEmbeddings: empty vec for ${row.path}`);
                        continue;
                    }
                    // WHERE guard mirrors the SELECT predicate so a row with `[]`
                    // (empty-array embedding) also gets updated, not just NONE rows.
                    await state.store.queryExec(`UPDATE ${String(row.id)} SET embedding = $vec WHERE embedding IS NONE OR array::len(embedding) = 0`, { vec });
                    ok++;
                }
                catch (e) {
                    log.warn(`[maintenance] backfillArtifactEmbeddings: row ${row.path} FAILED: ${e?.message ?? e}`);
                    swallow.warn(`maintenance:backfillArtifactEmbeddings:${row.path}`, e);
                }
            }
            log.info(`[maintenance] backfillArtifactEmbeddings: complete ${ok}/${total} embedded in ${Date.now() - started}ms`);
            return ok;
        }
        catch (e) {
            log.warn(`[maintenance] backfillArtifactEmbeddings: TOP-LEVEL FAIL: ${e?.message ?? e}`);
            swallow.warn("maintenance:backfillArtifactEmbeddings", e);
            return 0;
        }
    });
}
/** Embedding backfill for concept rows where embedding IS NONE OR len=0.
 *
 *  Same shape as backfillArtifactEmbeddings. Embed target = `content`, the
 *  column the hot-path writer actually populates (surreal.ts upsertConcept
 *  CREATE writes `{ content, ... }`; commitConcept passes the concept text as
 *  that `content` arg). So backfilled vectors agree with the hot-path. */
async function backfillConceptEmbeddings(state) {
    if (!state.store.isAvailable())
        return;
    if (!state.embeddings.isAvailable())
        return;
    // M1: this filter mirrors the SELECT's content/name presence predicate so the
    // adaptive count tracks only rows the backfill can actually heal.
    const activeFilter = ` AND ((content IS NOT NONE AND ${nonBlank("content")}) OR (name IS NOT NONE AND ${nonBlank("name")}))`;
    await runBackfillBatched(state, "concept", activeFilter, async (batchSize) => {
        try {
            const rows = await state.store.queryFirst(
            // K16 — key off `content`, NOT the dead `name` column. The writer
            // populates `content` (the legacy `name` column was renamed to `content`
            // pre-0.7.x; see schema.surql concept-table recovery migration). The old
            // `name`-gated SELECT matched ~zero rows on content-only concepts, so
            // un-embedded concept rows were never healed — a silent backfill-coverage
            // hole. We now require `content` to be set; the legacy `name` arm is kept
            // as a fallback (OR) so any pre-migration row that still carries only
            // `name` is also selected and healed via the COALESCE embed target below.
            // R12 — also SELECT embedding_target (the daemon's persisted
            // `${content} ${searchTerms}` form). The heal embeds that when present so
            // the healed vector matches the live create-time vector instead of
            // diverging to content-only. NOT in the WHERE: a row without
            // embedding_target must STILL be selectable (backfill-coverage invariant).
            `SELECT id, content, name, embedding_target FROM concept
        WHERE (embedding IS NONE OR array::len(embedding) = 0)
          AND (
            (content IS NOT NONE AND ${nonBlank("content")})
            OR (name IS NOT NONE AND ${nonBlank("name")})
          )
        LIMIT ${batchSize}`);
            if (!rows.length)
                return 0;
            log.info(`[maintenance] backfilling concept embeddings: ${rows.length} row(s)`);
            let ok = 0;
            for (const row of rows) {
                if (!row?.id)
                    continue;
                // Embed target precedence (R12/K16):
                //   1. embedding_target — the daemon's persisted `${content} ${searchTerms}`
                //      form; embedding this reproduces the live create-time vector so the
                //      healed concept does NOT diverge to a content-only vector.
                //   2. content — the hot-path column (the common case; embedding_target is
                //      only persisted when it diverges from content).
                //   3. name — legacy pre-rename fallback.
                const contentOrName = row.content && row.content.trim() !== "" ? row.content : (row.name ?? "");
                let target = row.embedding_target && row.embedding_target.trim() !== "" ? row.embedding_target : contentOrName;
                if (!target)
                    continue;
                // Content is typically short, but guard with the same 6000-char
                // truncation as artifact for defense-in-depth against pathological
                // gem-derived concept text.
                if (target.length > 6000) {
                    log.warn(`[maintenance] backfillConceptEmbeddings: truncating content len=${target.length} → 6000`);
                    target = target.slice(0, 6000);
                }
                try {
                    const vec = await state.embeddings.embed(target);
                    if (!vec?.length)
                        continue;
                    // WHERE guard mirrors the SELECT predicate (NONE OR len=0).
                    await state.store.queryExec(`UPDATE ${String(row.id)} SET embedding = $vec WHERE embedding IS NONE OR array::len(embedding) = 0`, { vec });
                    ok++;
                }
                catch (e) {
                    swallow.warn(`maintenance:backfillConceptEmbeddings:${String(row.id)}`, e);
                }
            }
            log.info(`[maintenance] concept embedding backfill: ${ok}/${rows.length} embedded`);
            return ok;
        }
        catch (e) {
            swallow.warn("maintenance:backfillConceptEmbeddings", e);
            return 0;
        }
    });
}
/** Embedding backfill for reflection rows where embedding IS NONE OR len=0.
 *
 *  Mirrors backfillArtifactEmbeddings. Reflection hot-path at commit.ts:681
 *  swallows embed failures and persists the row with embedding=null; without
 *  this backfill those rows are permanent recall sediment. Embed target =
 *  `text` field, matching the hot-path. */
async function backfillReflectionEmbeddings(state) {
    if (!state.store.isAvailable())
        return;
    if (!state.embeddings.isAvailable())
        return;
    // M1: extraWhere mirrors the SELECT's active filter (see runBackfillBatched).
    const extraWhere = ` AND (active = true OR active IS NONE) AND ${nonBlank("text")}`;
    await runBackfillBatched(state, "reflection", extraWhere, async (batchSize) => {
        try {
            const rows = await state.store.queryFirst(`SELECT id, text FROM reflection
        WHERE (embedding IS NONE OR array::len(embedding) = 0)
          AND (active = true OR active IS NONE)
          AND ${nonBlank("text")}
        LIMIT ${batchSize}`);
            if (!rows.length)
                return 0;
            log.info(`[maintenance] backfilling reflection embeddings: ${rows.length} row(s)`);
            let ok = 0;
            for (const row of rows) {
                if (!row?.id || !row?.text)
                    continue;
                let target = row.text;
                if (target.length > 6000) {
                    log.warn(`[maintenance] backfillReflectionEmbeddings: truncating text len=${target.length} → 6000`);
                    target = target.slice(0, 6000);
                }
                try {
                    const vec = await state.embeddings.embed(target);
                    if (!vec?.length)
                        continue;
                    await state.store.queryExec(`UPDATE ${String(row.id)} SET embedding = $vec WHERE embedding IS NONE OR array::len(embedding) = 0`, { vec });
                    ok++;
                }
                catch (e) {
                    swallow.warn(`maintenance:backfillReflectionEmbeddings:${String(row.id)}`, e);
                }
            }
            log.info(`[maintenance] reflection embedding backfill: ${ok}/${rows.length} embedded`);
            return ok;
        }
        catch (e) {
            swallow.warn("maintenance:backfillReflectionEmbeddings", e);
            return 0;
        }
    });
}
/** Embedding backfill for monologue rows. Hot-path at memory-daemon.ts:280
 *  swallows embed failures; embed target = `content` field. */
async function backfillMonologueEmbeddings(state) {
    if (!state.store.isAvailable())
        return;
    if (!state.embeddings.isAvailable())
        return;
    // M1: extraWhere mirrors the SELECT's non-blank content filter.
    await runBackfillBatched(state, "monologue", ` AND ${nonBlank("content")}`, async (batchSize) => {
        try {
            const rows = await state.store.queryFirst(`SELECT id, content FROM monologue
        WHERE (embedding IS NONE OR array::len(embedding) = 0)
          AND ${nonBlank("content")}
        LIMIT ${batchSize}`);
            if (!rows.length)
                return 0;
            log.info(`[maintenance] backfilling monologue embeddings: ${rows.length} row(s)`);
            let ok = 0;
            for (const row of rows) {
                if (!row?.id || !row?.content)
                    continue;
                let target = row.content;
                if (target.length > 6000) {
                    log.warn(`[maintenance] backfillMonologueEmbeddings: truncating content len=${target.length} → 6000`);
                    target = target.slice(0, 6000);
                }
                try {
                    const vec = await state.embeddings.embed(target);
                    if (!vec?.length)
                        continue;
                    await state.store.queryExec(`UPDATE ${String(row.id)} SET embedding = $vec WHERE embedding IS NONE OR array::len(embedding) = 0`, { vec });
                    ok++;
                }
                catch (e) {
                    swallow.warn(`maintenance:backfillMonologueEmbeddings:${String(row.id)}`, e);
                }
            }
            log.info(`[maintenance] monologue embedding backfill: ${ok}/${rows.length} embedded`);
            return ok;
        }
        catch (e) {
            swallow.warn("maintenance:backfillMonologueEmbeddings", e);
            return 0;
        }
    });
}
/** Embedding backfill for turn_archive rows. This heals the 1126 archived
 *  turns (16.3%) discovered in v0.7.93 as silently un-recallable: the
 *  vectorSearch at surreal.ts:435 filters `embedding != NONE`, so archived
 *  rows without an embedding never surface. archiveOldTurns copies the row
 *  verbatim into turn_archive; if the source turn had embedding=NONE (from
 *  a swallowed embed failure during ingestion), the archive inherits it.
 *  LIMIT 200 per boot — higher than other tables because there are 1126
 *  stuck rows to heal on first run; subsequent boots find 0 and exit fast.
 *  Embed target = `text` field, matching the live `turn` table's embed
 *  target so query-time vectors are aligned. */
async function backfillTurnArchiveEmbeddings(state) {
    if (!state.store.isAvailable())
        return;
    if (!state.embeddings.isAvailable())
        return;
    // M1: the old hand-tuned LIMIT 200 (for the one-time 1126-row heal) is now
    // subsumed by the adaptive sizer — a large backlog gets up to ADAPTIVE_MAX/pass.
    // extraWhere mirrors the SELECT's non-blank text filter.
    const extraWhere = ` AND text != NONE AND ${nonBlank("text")}`;
    await runBackfillBatched(state, "turn_archive", extraWhere, async (batchSize) => {
        try {
            const rows = await state.store.queryFirst(`SELECT id, text FROM turn_archive
        WHERE (embedding IS NONE OR array::len(embedding) = 0)
          AND text != NONE
          AND ${nonBlank("text")}
        LIMIT ${batchSize}`);
            if (!rows.length)
                return 0;
            log.info(`[maintenance] backfilling turn_archive embeddings: ${rows.length} row(s)`);
            let ok = 0;
            for (const row of rows) {
                if (!row?.id || !row?.text)
                    continue;
                let target = row.text;
                if (target.length > 6000) {
                    log.warn(`[maintenance] backfillTurnArchiveEmbeddings: truncating text len=${target.length} → 6000`);
                    target = target.slice(0, 6000);
                }
                try {
                    const vec = await state.embeddings.embed(target);
                    if (!vec?.length)
                        continue;
                    await state.store.queryExec(`UPDATE ${String(row.id)} SET embedding = $vec WHERE embedding IS NONE OR array::len(embedding) = 0`, { vec });
                    ok++;
                }
                catch (e) {
                    swallow.warn(`maintenance:backfillTurnArchiveEmbeddings:${String(row.id)}`, e);
                }
            }
            log.info(`[maintenance] turn_archive embedding backfill: ${ok}/${rows.length} embedded`);
            return ok;
        }
        catch (e) {
            swallow.warn("maintenance:backfillTurnArchiveEmbeddings", e);
            return 0;
        }
    });
}
/** embedding_cache retention. embedding_cache is TELEMETRY (not a content
 *  table), so hard-delete IS allowed — but per the tag-don't-delete directive
 *  the writer at embeddings.ts l2Get filters `pruned_at IS NONE`, so we soft-tag
 *  here instead and let lane D's l2Put reset the tag if a hash is re-cached.
 *
 *  K17-maint: drains to a TARGET retention rather than tagging one 500-row batch
 *  per boot. Pre-fix this ran once at boot and capped at a single 500-row batch,
 *  so on a host that accrued >500 stale rows between restarts the cache grew
 *  without bound (and a long-lived daemon that never restarts never re-ran it at
 *  all). Now: (1) loop batches until no stale rows remain (bounded by
 *  MAX_BATCHES so a clock skew / mis-set pruned_at can't spin forever), and
 *  (2) the caller arms it on the same 6h interval as runEmbeddingBackfills so a
 *  daemon that stays up for weeks keeps draining.
 *
 *  G10B (2026-06-21): the soft-tag phase above only EVER sets pruned_at — under
 *  the old never-delete rule pruned rows accumulated forever (16.3k of 29.7k on
 *  the dev graph). embedding_cache is TELEMETRY, NOT a content table (D4 lists
 *  it as "DELETE OK"; gc.ts GC_CONTENT_TABLES does not include it), so it needs
 *  no keystone/GATED-GC marker — a plain `DELETE embedding_cache WHERE ...` is
 *  lint-legal. A pruned row is truly dead: l2Get (embeddings.ts:120) filters
 *  `pruned_at IS NONE` so it is never read, and l2Put's UPSERT recomputes the
 *  embedding on a cache miss (embeddings.ts:145 SETs embedding=$vec), so a
 *  re-cached hash gains nothing from a resurrected row over a fresh insert —
 *  hard-deleting a pruned row loses nothing. So after soft-tagging we HARD-DELETE
 *  already-pruned rows in the SAME bounded loop shape (LET+FOR+LIMIT+MAX_BATCHES)
 *  so a huge backlog can't spin forever. Idempotent + store-guarded like the
 *  soft-tag phase. */
async function purgeStaleEmbedCache(state) {
    if (!state.store.isAvailable())
        return;
    // Per-batch cap kept at 500 (each batch is one bounded transaction); the loop
    // is what lets it fully drain. MAX_BATCHES * BATCH = 100k rows/run ceiling —
    // far above any realistic single-host stale backlog, and the loop exits early
    // the moment a batch tags < BATCH rows (the common steady-state path).
    const BATCH = 500;
    const MAX_BATCHES = 200;
    // Extract + validate the record-id list from a `SELECT id` result. ids are
    // DB-sourced (embedding_cache:<alnum>), all RECORD_ID_RE-valid, so interpolating
    // them as a Thing list (`IN [id, ...]`) is injection-safe AND the only binding
    // form this engine treats as record refs (a string-array $bind silently no-ops).
    const idsOf = (rows) => rows.map((r) => String(r.id)).filter((id) => RECORD_ID_RE.test(id));
    try {
        // 2026-06-21: the prior LET+FOR(write)+LIMIT form sent via queryMulti
        // parse-errored ("Unexpected token LIMIT, expected Eof") — a write statement
        // inside FOR combined with a LIMIT-in-LET subquery is rejected by this
        // SurrealDB, and since Phase 1 was the FIRST statement its error skipped
        // Phase 2 too (the swallow.warn ate both). So the maintenance prune silently
        // never ran via this path. Rewritten to the proven keystone idiom:
        // JS-collect a bounded id batch via a plain SELECT, then UPDATE/DELETE
        // ... WHERE id IN [<validated Things>].
        //
        // Phase 1 — soft-tag >30d rows (sets pruned_at; l2Get then stops reading them).
        for (let i = 0; i < MAX_BATCHES; i++) {
            const rows = await state.store.queryFirst(`SELECT id FROM embedding_cache
           WHERE created_at < time::now() - 30d AND pruned_at IS NONE
           LIMIT ${BATCH}`);
            const ids = idsOf(rows);
            if (ids.length === 0)
                break;
            await state.store.queryExec(`UPDATE embedding_cache SET pruned_at = time::now(), prune_reason = "stale_30d"
           WHERE id IN [${ids.join(", ")}]`);
            if (ids.length < BATCH)
                break; // last (partial) batch — backlog drained
        }
        // Phase 2 (G10B) — hard-delete already-pruned rows. embedding_cache is
        // TELEMETRY (NOT a content table; D4 lists it DELETE-OK, gc.ts excludes it),
        // so a WHERE-bounded `DELETE embedding_cache WHERE id IN [...]` is lint-legal
        // and needs no keystone/GATED-GC marker. A pruned row is truly dead (l2Get
        // filters pruned_at IS NONE; l2Put recomputes on miss), so deleting loses
        // nothing. Bounded per batch; loop drains the backlog across runs.
        let removed = 0;
        for (let i = 0; i < MAX_BATCHES; i++) {
            const rows = await state.store.queryFirst(`SELECT id FROM embedding_cache WHERE pruned_at IS NOT NONE LIMIT ${BATCH}`);
            const ids = idsOf(rows);
            if (ids.length === 0)
                break;
            await state.store.queryExec(`DELETE embedding_cache WHERE id IN [${ids.join(", ")}]`);
            removed += ids.length;
            if (ids.length < BATCH)
                break; // last (partial) batch — pruned backlog drained
        }
        if (removed > 0) {
            log.info(`[maintenance] purgeStaleEmbedCache: hard-deleted ${removed} pruned embedding_cache row(s)`);
        }
    }
    catch (e) {
        swallow.warn("maintenance:purgeEmbedCache", e);
    }
}
/**
 * Generic oldest-first content-table retention through the gcHardDelete
 * keystone. Shared by E6 (monologue) and E7 (turn_archive) — both ARE content
 * tables (gc.ts GC_CONTENT_TABLES + the D4 lint), so their hard-delete MUST
 * flow through the keystone (snapshot + blast-radius edge co-delete +
 * after-verify), NOT a plain DELETE.
 *
 * Bounded the same way as purgeOldTurnScores: only act when count is
 * meaningfully over `retain` (avoid churn right at the bound), then delete the
 * OLDEST rows (ORDER BY <tsField> ASC) in capped batches, looping until the
 * table is back under `retain` or MAX_BATCHES is hit (termination guard). The
 * per-batch SELECT uses the table's timestamp index.
 *
 * Returns the number of rows deleted (so runJob records it as rows_affected).
 * Store-guarded; per-batch errors propagate to the caller (runJob records an
 * 'error' row) — but gcHardDelete is transactional per batch, so a throw can
 * only lose the CURRENT batch, never corrupt prior ones.
 */
async function purgeOldContentTable(state, table, tsField, retain, reason) {
    if (!state.store.isAvailable())
        return 0;
    // Per-batch cap is modest because gcHardDelete does heavy per-row work
    // (snapshot + a 26-relation-table incident-edge sweep + after-verify), so a
    // huge single batch would be a long transaction. The loop is what drains a
    // backlog. BATCH * MAX_BATCHES = 100k rows/run ceiling — above any realistic
    // single-host backlog accrued between 6h cycles, and the loop exits the moment
    // the table is back under `retain`.
    const BATCH = 1_000;
    const MAX_BATCHES = 100;
    // Only act when meaningfully over target (mirror purgeOldTurnScores' +5k
    // slack) so we don't churn the keystone for a handful of rows every cycle.
    const SLACK = 5_000;
    const idsOf = (rows) => rows.map((r) => String(r.id)).filter((id) => RECORD_ID_RE.test(id));
    let removed = 0;
    const countRows = await state.store.queryFirst(`SELECT count() AS n FROM ${table} GROUP ALL`);
    let count = countRows[0]?.n ?? 0;
    if (count <= retain + SLACK)
        return 0;
    for (let i = 0; i < MAX_BATCHES; i++) {
        // How many rows over target remain; cap the batch at BATCH.
        const overage = count - retain;
        if (overage <= 0)
            break;
        const take = Math.min(overage, BATCH);
        // Oldest-first. ORDER BY <tsField> ASC is served by the table's timestamp
        // index (monologue_timestamp_idx / turn_archive_timestamp_idx).
        const rows = await state.store.queryFirst(`SELECT id FROM ${table} ORDER BY ${tsField} ASC LIMIT ${take}`);
        const ids = idsOf(rows);
        if (ids.length === 0)
            break;
        // E6/E7 KEYSTONE ROUTE: monologue + turn_archive are content tables, so the
        // hard delete goes through gcHardDelete (snapshot + edge co-delete +
        // after-verify), never a plain DELETE.
        const res = await gcHardDelete(state, table, ids, { reason });
        removed += res.deleted;
        count -= res.deleted;
        if (res.deleted < take)
            break; // fewer deleted than asked — drained / racing
    }
    if (removed > 0) {
        log.info(`[maintenance] ${reason}: hard-deleted ${removed} old ${table} row(s) via keystone (retain ~${retain})`);
    }
    return removed;
}
/**
 * E6 — monologue retention. The createMonologue hot path writes one row per
 * reasoning moment (memory-daemon.ts) and the table is searched on the hot path
 * via the monologue_vec_idx HNSW index, so left unbounded it grows forever and
 * inflates both the store and every vector search. monologue IS a content table
 * (gc.ts GC_CONTENT_TABLES:64), so this routes through the gcHardDelete
 * keystone. Keep the most-recent ~30k rows (monologue feeds soul generation;
 * 30k is generous for a single-host install's reasoning history).
 */
async function purgeOldMonologue(state) {
    return purgeOldContentTable(state, "monologue", "timestamp", 30_000, "monologue retention (E6)");
}
/**
 * E7 — turn_archive retention. archiveOldTurns only RELOCATES rows here (INSERT
 * INTO turn_archive + tag the source turn), so this cold-storage table grew
 * FOREVER. turn_archive IS a content table (gc.ts GC_CONTENT_TABLES:68), so the
 * trim routes through the gcHardDelete keystone. Keep the newest ~100k rows
 * (turn_archive is the largest vector table; 100k is a generous archival depth
 * for a single host — older archived turns are rarely the recall winner and the
 * live `turn` table still holds the recent corpus). Rows are copied verbatim
 * from `turn`, which carries `timestamp`, so we order by that.
 */
async function purgeOldTurnArchive(state) {
    return purgeOldContentTable(state, "turn_archive", "timestamp", 100_000, "turn_archive retention (E7)");
}
/**
 * soul_history retention (soul v2, R6). Pinned rows — the legacy snapshot the
 * migration took, the generated soul, the migration's consolidation — are
 * kept forever; of the rest only the newest SOUL_HISTORY_RETAIN (300) are
 * kept. Rows are at most ~10K chars, so the table is bounded at a few MB.
 * soul_history is a content table, so the trim goes through the gcHardDelete
 * keystone (snapshot first, then delete, then verify).
 */
export async function pruneSoulHistory(state) {
    if (!state.store.isAvailable())
        return 0;
    const countRows = await state.store.queryFirst(`SELECT count() AS n FROM soul_history WHERE pinned != true GROUP ALL`);
    const over = (countRows[0]?.n ?? 0) - SOUL_HISTORY_RETAIN;
    if (over <= 0)
        return 0;
    const rows = await state.store.queryFirst(`SELECT id, created_at FROM soul_history WHERE pinned != true ORDER BY created_at ASC LIMIT ${Math.min(over, 1_000)}`);
    const ids = rows.map((r) => String(r.id)).filter((id) => RECORD_ID_RE.test(id) && id.startsWith("soul_history:"));
    if (ids.length === 0)
        return 0;
    const res = await gcHardDelete(state, "soul_history", ids, { reason: "soul_history retention (pinned + newest 300)" });
    if (res.deleted > 0)
        log.info(`[maintenance] soul_history retention: removed ${res.deleted} old unpinned row(s) via keystone`);
    return res.deleted;
}
