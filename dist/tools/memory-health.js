/**
 * memory_health MCP tool — machine-readable substrate self-audit.
 *
 * Returns a structured JSON report covering connectivity, record counts,
 * embedding coverage gaps, pending-work backlog, and the quality signals
 * used for soul graduation. Bots can consume this to self-diagnose, and
 * the response is compact enough to inject into a hook turn if things go
 * sideways.
 *
 * This is the programmatic counterpart to the skills/laqrumcode-health
 * text-based skill — same data, structured output.
 */
import { statSync } from "node:fs";
import { swallow } from "../engine/errors.js";
import { probeEmbeddingService } from "../engine/embeddings.js";
import { getSupervisorStatus } from "../engine/bootstrap.js";
import { MAX_WORK_ATTEMPTS } from "../engine/work-queue.js";
import { readSoulState, isSoulLive, soulConsolidationStalled, SOUL_STALL_FAILURES, SOUL_WORK_TYPES, SOUL_DIRECTIVE_CATEGORIES, SOUL_RESNAPSHOT_HINT } from "../engine/soul-v2.js";
import { TIER0_ADMISSION_CAP, isSoulDirectiveRow } from "../engine/graph-context.js";
import { autoDrainHandlesQueue } from "../daemon/auto-drain.js";
import { pendingWorkDrainSuggestion } from "../engine/observability.js";
import { nodeFloorWarning } from "../shared/node-floor.js";
// v0.7.96 W2-6 dist-drift detection. The running daemon loads dist/ files at
// startup and keeps them in memory. After `npm run build` lands a new
// dist/, the daemon STILL runs the old code until restarted. The v0.7.96
// incident logged this: PID 34196 ran pre-Phase-X code for 12+ hours and
// continually produced supersede corruption. Capturing the daemon-entrypoint
// mtime at module-load (which runs once when the daemon imports this file
// at startup) gives a snapshot; comparing against the current on-disk mtime
// at call-time surfaces drift. memory:p5s9vfihd65pnffomztp.
const DAEMON_ENTRYPOINT_PATH = process.argv[1] ?? "";
let distMtimeAtStartup = 0;
try {
    if (DAEMON_ENTRYPOINT_PATH) {
        distMtimeAtStartup = statSync(DAEMON_ENTRYPOINT_PATH).mtimeMs;
    }
}
catch { /* startup-time stat may fail in test contexts; drift detection silently disabled */ }
/**
 * Soul v2 state (engine/soul-v2.ts). Every soul failure mode is a freeze —
 * the previous soul stays and nothing is lost — so the point of these lines is
 * that a freeze is never silent.
 */
async function soulDiagnostics(state) {
    const out = [];
    try {
        const soul = await readSoulState(state.store);
        if (!soul)
            return out;
        if (soul.migrationState === "snapshot_stale") {
            // Review finding 4: a commit was refused because a snapshotted legacy
            // row changed after the snapshot. Never resolves on its own.
            out.push({
                severity: "warn", area: "soul",
                message: "soul migration REFUSED: a legacy soul row changed after the migration snapshot, so its new content " +
                    `was never consolidated. Nothing was archived and the legacy soul is still the live one. ${SOUL_RESNAPSHOT_HINT} ` +
                    `(details: \`node scripts/migrate-soul-v2.mjs --status\`, soul_history kind 'migration_refused').` +
                    (soul.consolidation?.last_error ? ` Last: ${soul.consolidation.last_error}` : ""),
            });
        }
        else if (soul.format !== 2 || soul.migrationState === "rolled_back") {
            out.push({
                severity: "info", area: "soul",
                message: "soul is in the legacy format: it is rendered as before but no longer evolves. Migrate it with " +
                    "`node scripts/migrate-soul-v2.mjs` (dry run), then `--commit`.",
            });
        }
        else if (soul.migrationState === "pending") {
            out.push({
                severity: "warn", area: "soul",
                message: "soul migration is pending: the legacy soul stays in use until an opus extractor consolidates it " +
                    "(soul_consolidate). Check that auto-drain is running.",
            });
        }
        if (soulConsolidationStalled(soul)) {
            out.push({
                severity: "warn", area: "soul",
                message: `soul consolidation stalled after ${soul.consolidation?.failures ?? SOUL_STALL_FAILURES} failures ` +
                    `(last: ${soul.consolidation?.last_error ?? "unknown"}). The soul is frozen (unchanged, nothing lost); ` +
                    "inspect soul_history, then retry with `node scripts/migrate-soul-v2.mjs --retry --commit`.",
            });
        }
        else if (soul.consolidation?.state === "pending") {
            out.push({
                severity: "info", area: "soul",
                message: `soul consolidation pending (${soul.consolidation.mode ?? "normal"}, ${soul.consolidation.failures ?? 0} failure(s) so far` +
                    (soul.consolidation.next_attempt_after ? `, next attempt after ${soul.consolidation.next_attempt_after}` : "") + ").",
            });
        }
        if (isSoulLive(soul)) {
            // Soul/persona rows active beside the live v2 soul are never rendered
            // (graph-context filters them from both tiers): e.g. one created after
            // the migration snapshot. Say so rather than hide them silently.
            const hidden = await state.store.queryFirst(`SELECT count() AS n FROM core_memory WHERE category IN $cats AND (active = true OR active IS NONE) GROUP ALL`, { cats: [...SOUL_DIRECTIVE_CATEGORIES] });
            const n = Number(hidden[0]?.n ?? 0);
            if (n > 0) {
                out.push({
                    severity: "info", area: "soul",
                    message: `${n} active soul/persona core_memory row(s) are not rendered: the v2 soul (<self_knowledge>) replaced them. ` +
                        "If one holds something you want kept, move it into a rule or deactivate it (`core_memory list`).",
                });
            }
        }
        const pendingSoul = await state.store.queryFirst(`SELECT count() AS n FROM pending_work WHERE status = "pending" AND (active = true OR active IS NONE) AND work_type IN $t GROUP ALL`, { t: [...SOUL_WORK_TYPES] }).catch(() => []);
        if ((pendingSoul[0]?.n ?? 0) > 0 && !autoDrainHandlesQueue()) {
            out.push({
                severity: "warn", area: "soul",
                message: "soul work is queued but only an opus extractor launched by auto-drain may run it, and auto-drain is " +
                    "not running here (LAQRUMCODE_AUTO_DRAIN=0, or no claude binary). The soul is frozen until it is.",
            });
        }
    }
    catch (e) {
        swallow("memoryHealth:soul", e);
    }
    return out;
}
async function probeEmbeddings(embeddings) {
    const probed = await probeEmbeddingService(embeddings);
    // memory-health omits the detail field on the "ok" path. Mapping `message`
    // → `detail` here preserves that convention so the JSON output shape stays
    // backwards-compatible with existing memory_health consumers.
    if (probed.status === "ok")
        return { status: "ok" };
    return { status: probed.status, detail: probed.message };
}
/** null = the count query FAILED (connection wobble, bad table, cast error) —
 *  deliberately distinct from 0 = "ran fine, table is empty". An empty result
 *  set from GROUP ALL (no rows at all) is a legitimate 0. */
async function countRow(state, sql) {
    try {
        const rows = await state.store.queryFirst(sql);
        const n = Number(rows[0]?.n ?? 0);
        return Number.isFinite(n) ? n : null;
    }
    catch (e) {
        swallow("memoryHealth:count", e);
        return null;
    }
}
/** The managed-SurrealDB supervisor's degraded flag, from in-memory state: when
 *  the DB child is crash-looping, the maintenance_runs row that would normally
 *  turn this report RED cannot be written, so it is reported directly. */
function supervisorDiagnostic() {
    const st = getSupervisorStatus();
    if (!st.degraded)
        return null;
    const since = st.degradedSince != null ? new Date(st.degradedSince).toISOString() : "unknown";
    const next = st.nextRetryAt != null ? new Date(st.nextRetryAt).toISOString() : "in progress";
    return {
        severity: "error",
        area: "surreal_supervisor",
        message: `managed SurrealDB is DEGRADED since ${since}: it crash-looped and fast respawning stopped ` +
            `(last: ${st.lastReason || "unknown"}). Slow retries so far: ${st.slowRetries}; next attempt: ${next}. ` +
            `The data dir has not been modified.`,
    };
}
export async function handleMemoryHealth(state, _session, _args) {
    const diagnostics = [];
    // The startup log line reaches only daemon.log; this is the copy a user sees.
    const nodeWarning = nodeFloorWarning();
    if (nodeWarning)
        diagnostics.push({ severity: "warn", area: "node_version", message: nodeWarning });
    // Probe by actual query, not by db.isConnected — the SurrealDB v2 client's
    // isConnected property can lag reality after transient reconnects, leading
    // memory_health to incorrectly report RED while introspect (which uses
    // store.ping()) reports the connection healthy. Discovered on a Windows
    // install where the two tools disagreed on the same store reference.
    let connection = "down";
    try {
        if (typeof state.store.ping === "function") {
            const alive = await state.store.ping();
            connection = alive ? "ok" : "down";
        }
        else {
            connection = state.store.isAvailable() ? "ok" : "down";
        }
    }
    catch {
        connection = "down";
    }
    const embProbe = await probeEmbeddings(state.embeddings);
    if (connection === "down") {
        const report = {
            status: "red",
            connection,
            embedding_service: embProbe.status,
            // Connection down ⇒ counts are UNKNOWN, not zero (T5 null-sentinel).
            metrics: {
                concept_count: null, concept_embedded: null,
                memory_count: null, memory_embedded: null,
                turn_count: null, turn_embedded: null,
                artifact_count: null, artifact_embedded: null,
                retrieval_outcome_count: null, pending_work_count: null,
                embedding_gap_pct: null,
            },
            diagnostics: [
                { severity: "error", area: "connection", message: "SurrealDB store is not available." },
                ...[supervisorDiagnostic()].filter((d) => d !== null),
            ],
        };
        return { content: [{ type: "text", text: JSON.stringify(report, null, 2) }] };
    }
    // Parallel counts where possible.
    const [concept_count, concept_embedded, memory_count, memory_embedded, turn_count, turn_embedded, artifact_count, artifact_embedded, retrieval_outcome_count, pending_work_count,] = await Promise.all([
        countRow(state, "SELECT count() AS n FROM concept GROUP ALL"),
        countRow(state, "SELECT count() AS n FROM concept WHERE embedding != NONE AND array::len(embedding) > 0 GROUP ALL"),
        countRow(state, "SELECT count() AS n FROM memory GROUP ALL"),
        countRow(state, "SELECT count() AS n FROM memory WHERE embedding != NONE AND array::len(embedding) > 0 GROUP ALL"),
        countRow(state, "SELECT count() AS n FROM turn GROUP ALL"),
        countRow(state, "SELECT count() AS n FROM turn WHERE embedding != NONE AND array::len(embedding) > 0 GROUP ALL"),
        countRow(state, "SELECT count() AS n FROM artifact GROUP ALL"),
        countRow(state, "SELECT count() AS n FROM artifact WHERE embedding != NONE AND array::len(embedding) > 0 GROUP ALL"),
        countRow(state, "SELECT count() AS n FROM retrieval_outcome GROUP ALL"),
        // W2-04: active filter matches fetch_pending_work's claim filter — without
        // it, soft-archived forensic rows (active=false) count as phantom backlog.
        countRow(state, "SELECT count() AS n FROM pending_work WHERE status = 'pending' AND (active = true OR active IS NONE) GROUP ALL"),
    ]);
    // 0.7.121 store-amplification metric: physical store size vs a MEASURED
    // logical size (per heavy table: sampled avg row size x row count — PR #18;
    // the old `embedded x 4KB x 1.3` guess ignored retrieval_outcome and
    // embedding_cache entirely and under-estimated ~17x on embedding-heavy
    // stores, tripping the >10x warn forever). The 2026-06-12 forensics found
    // a 65.7GB store wrapping ~0.3GB of live data (~200x) — invisible from
    // SQL, so it must be watched from the filesystem.
    //
    // M3 fix: the check used to be gated SOLELY on process.env.LAQRUMCODE_STORE_PATH,
    // which is NEVER set for a managed single-host install (the daemon bootstraps
    // its own SurrealDB child at config.paths.dataDir and doesn't export that env
    // var) — so the amplification check silently never ran for the exact 1M-install
    // population it was built to protect. Read the daemon's known managed dataDir
    // directly, with the env var kept as an explicit operator override (wins if set,
    // e.g. an external container pointing at a non-default location).
    try {
        const storePath = process.env.LAQRUMCODE_STORE_PATH ??
            (state.config?.paths?.dataDir || undefined);
        if (storePath) {
            const { statSync, readdirSync } = await import("node:fs");
            const { join: joinPath } = await import("node:path");
            const dirSize = (p) => {
                let total = 0;
                for (const e of readdirSync(p, { withFileTypes: true })) {
                    const full = joinPath(p, e.name);
                    if (e.isDirectory())
                        total += dirSize(full);
                    else if (e.isFile())
                        total += statSync(full).size;
                }
                return total;
            };
            const physical = dirSize(storePath);
            // Logical size is MEASURED, not guessed: sample real rows per heavy
            // table, average their serialized size, multiply by the table's count.
            // The old `embedded * 4096 * 1.3` constant under-estimated ~17x on
            // stores with large embeddings. 2026-07-10 false alarm: a 2.5GB store
            // flagged "25x bloat" when a verified full export measured 1.71GB
            // (true amplification ~1.3-1.5x).
            const heavyTables = [
                ["concept", concept_count],
                ["memory", memory_count],
                ["turn", turn_count],
                ["artifact", artifact_count],
                ["retrieval_outcome", retrieval_outcome_count],
                ["embedding_cache", await countRow(state, "SELECT count() AS n FROM embedding_cache GROUP ALL")],
                // turn_archive: archiveOldTurns copies rows verbatim (embeddings
                // included) and E7 retention holds ~100k of them — the largest vector
                // table. Omitting it under-measures logical on mature stores and
                // re-creates the exact false positive this measurement replaces.
                ["turn_archive", await countRow(state, "SELECT count() AS n FROM turn_archive GROUP ALL")],
            ];
            let measured = 0;
            for (const [table, count] of heavyTables) {
                if (!count)
                    continue;
                const sample = await state.store.queryFirst(`SELECT * FROM ${table} LIMIT 8`);
                if (sample.length === 0)
                    continue;
                // Buffer.byteLength, not .length: UTF-16 code units under-count
                // multibyte text up to ~3x, in the false-positive direction.
                const avgBytes = sample.reduce((a, r) => a + Buffer.byteLength(JSON.stringify(r)), 0) / sample.length;
                measured += avgBytes * count;
            }
            const logical = Math.max(measured, 50_000_000); // floor 50MB
            const amplification = physical / logical;
            if (amplification > 10) {
                diagnostics.push({
                    severity: "warn", area: "store_amplification",
                    message: `store at ${storePath} is ${(physical / 1e9).toFixed(1)}GB vs ~${(logical / 1e9).toFixed(1)}GB logical (${amplification.toFixed(0)}x) — the value log is mostly dead row versions. Run scripts/compact-store.mjs (export → fresh import) to reclaim.`,
                });
            }
        }
    }
    catch (e) {
        swallow("memoryHealth:storeAmplification", e);
    }
    // H3 — free-disk preflight/degrade. Nothing in the daemon ever checked free
    // disk (only the manual scripts/compact-store.mjs ran df), so on the common
    // single-host install a filling disk would silently corrupt writes
    // (SurrealKV mid-write, log appends, snapshot writes) with no machine-readable
    // signal. statfs the daemon's MANAGED dataDir (config.paths.dataDir — the
    // partition the store actually lives on) and push a RED diagnostic when free
    // space drops below either an absolute floor (1GB) OR a relative floor (5%),
    // whichever triggers first. This is the signal bots/hooks consume to back off
    // before the store breaks. Best-effort: a statfs failure (unsupported FS,
    // permissions) is swallowed — we never fabricate a RED from a probe error.
    try {
        const diskPath = state.config?.paths?.dataDir;
        if (diskPath) {
            const { statfs } = await import("node:fs/promises");
            const st = await statfs(diskPath);
            // bavail = blocks available to a non-privileged process (the honest figure
            // for "can the daemon write"); blocks = total. bsize = fragment size.
            const freeBytes = st.bsize * st.bavail;
            const totalBytes = st.bsize * st.blocks;
            const freePct = totalBytes > 0 ? (freeBytes / totalBytes) * 100 : 100;
            const ABS_FLOOR = 1024 * 1024 * 1024; // 1GB
            const PCT_FLOOR = 5; // 5%
            if (freeBytes < ABS_FLOOR || freePct < PCT_FLOOR) {
                diagnostics.push({
                    severity: "error",
                    area: "disk_free",
                    message: `LOW DISK at ${diskPath}: ${(freeBytes / 1e9).toFixed(2)}GB free ` +
                        `(${freePct.toFixed(1)}% of ${(totalBytes / 1e9).toFixed(1)}GB). ` +
                        `Below the ${(ABS_FLOOR / 1e9).toFixed(0)}GB / ${PCT_FLOOR}% safety floor — ` +
                        `the managed SurrealDB store, daemon.log, and gc-backups snapshots ` +
                        `share this partition and writes may fail/corrupt. Free space now: ` +
                        `run scripts/compact-store.mjs to reclaim store amplification, prune ` +
                        `old gc-backups, or clear other disk usage.`,
                });
            }
        }
    }
    catch (e) {
        swallow("memoryHealth:diskFree", e);
    }
    // 0.7.120 index-sanity differential: SurrealDB 3.x's ASC scan over
    // turn_timestamp_idx silently returned ZERO rows DB-wide while NOINDEX
    // returned data (2026-06-11 incident — starved every transcript read).
    // Compare one indexed-path read against its NOINDEX twin; a mismatch means
    // an index is LYING, which no count-based check can see.
    try {
        const probe = async (withNoIndex) => {
            const rows = await state.store.queryFirst(`SELECT id, timestamp FROM turn ${withNoIndex ? "WITH NOINDEX " : ""}WHERE pruned_at IS NONE ORDER BY timestamp ASC LIMIT 1`);
            return rows.length;
        };
        const [viaIndex, viaScan] = await Promise.all([probe(false), probe(true)]);
        if (viaIndex !== viaScan) {
            diagnostics.push({
                severity: "error", area: "index_sanity",
                message: `turn ORDER BY timestamp ASC returns ${viaIndex} row(s) via index but ${viaScan} via NOINDEX — an index is returning wrong results. Transcript reads use WITH NOINDEX as of 0.7.120, but other indexed queries may be affected; consider REBUILD INDEX / a SurrealDB upgrade.`,
            });
        }
    }
    catch (e) {
        swallow.warn("memoryHealth:indexSanity", e);
    }
    // Surface failed counts loudly — a null is a broken probe, not an empty table.
    const failedCounts = [
        ["concept_count", concept_count], ["concept_embedded", concept_embedded],
        ["memory_count", memory_count], ["memory_embedded", memory_embedded],
        ["turn_count", turn_count], ["turn_embedded", turn_embedded],
        ["artifact_count", artifact_count], ["artifact_embedded", artifact_embedded],
        ["retrieval_outcome_count", retrieval_outcome_count], ["pending_work_count", pending_work_count],
    ].filter(([, v]) => v === null).map(([k]) => k);
    if (failedCounts.length > 0) {
        diagnostics.push({
            severity: "warn", area: "metrics",
            message: `count queries failed for: ${failedCounts.join(", ")} — reported as null (NOT 0). The store answered the connection probe but not these counts; check daemon stderr.`,
        });
    }
    // Compute an aggregate embedding gap percentage across the main embedded
    // tables — only when every input count actually succeeded.
    const gapInputs = [concept_count, memory_count, turn_count, artifact_count,
        concept_embedded, memory_embedded, turn_embedded, artifact_embedded];
    let embedding_gap_pct = null;
    if (gapInputs.every((v) => v !== null)) {
        const total = concept_count + memory_count + turn_count + artifact_count;
        const totalEmbedded = concept_embedded + memory_embedded + turn_embedded + artifact_embedded;
        embedding_gap_pct = total > 0 ? Math.round(((total - totalEmbedded) / total) * 100) : 0;
    }
    const metrics = {
        concept_count, concept_embedded,
        memory_count, memory_embedded,
        turn_count, turn_embedded,
        artifact_count, artifact_embedded,
        retrieval_outcome_count, pending_work_count,
        embedding_gap_pct,
    };
    // Diagnostics — tuned for the substrate-healthiness framing.
    if (embProbe.status === "down") {
        diagnostics.push({
            severity: "error", area: "embedding_service",
            message: `BGE-M3 embedding service unavailable (${embProbe.detail ?? "unknown"}) — recall, cluster_scan, supersede, and any query-time vector ops will fail. Check EMBED_MODEL_PATH and the MCP server stderr for initialize() errors.`,
        });
    }
    else if (embProbe.status === "degraded") {
        diagnostics.push({
            severity: "warn", area: "embedding_service",
            message: `BGE-M3 probe degraded (${embProbe.detail ?? "unknown"}) — embed flag is OK but a live embed call did not return a vector.`,
        });
    }
    if (embedding_gap_pct !== null && embedding_gap_pct > 15) {
        diagnostics.push({
            severity: "warn", area: "embedding",
            message: `embedding gap is ${embedding_gap_pct}% across concept/memory/turn/artifact — embedder may be lagging`,
        });
    }
    if (pending_work_count !== null && pending_work_count > 50) {
        diagnostics.push({
            severity: "warn", area: "pending_work",
            message: `${pending_work_count} items in pending_work queue — the drainer may be slow. ${pendingWorkDrainSuggestion(autoDrainHandlesQueue())}`,
        });
    }
    // 6b retry bound: items set aside after MAX_WORK_ATTEMPTS failed attempts
    // are kept but never retried on their own — an operator has to look.
    const parked = await countRow(state, "SELECT count() AS n FROM pending_work WHERE status = 'parked' AND (active = true OR active IS NONE) GROUP ALL");
    if (parked !== null && parked > 0) {
        diagnostics.push({
            severity: "warn", area: "pending_work_parked",
            message: `${parked} pending_work item${parked === 1 ? " is" : "s are"} PARKED: claimed ${MAX_WORK_ATTEMPTS} times without a commit (extractor crash, refusal or timeout), so ${parked === 1 ? "it is" : "they are"} no longer retried. Inspect, requeue or dismiss with: node scripts/unpark-work.mjs`,
        });
    }
    diagnostics.push(...await soulDiagnostics(state));
    // R4: the owner's tier-0 rules are admitted only up to TIER0_ADMISSION_CAP;
    // being over it is only possible through writers that bypass admission
    // (bootstrap seeding) or an env change, and means the margin to the render
    // ceiling is being eaten.
    try {
        const t0 = await state.store.queryFirst(`SELECT text, category FROM core_memory WHERE active = true AND tier = 0`);
        const rulesChars = t0.filter((r) => !isSoulDirectiveRow({ category: String(r.category ?? "") }))
            .reduce((n, r) => n + String(r.text ?? "").length, 0);
        if (rulesChars > TIER0_ADMISSION_CAP) {
            diagnostics.push({
                severity: "warn", area: "tier0_rules",
                message: `active tier-0 rules total ${rulesChars} chars, over the ${TIER0_ADMISSION_CAP}-char admission cap (rows written around core_memory, or an env change). New rules are refused until it is below the cap; shorten or deactivate entries (core_memory list).`,
            });
        }
    }
    catch (e) {
        swallow("memoryHealth:tier0", e);
    }
    // null < 100 would coerce to 0 < 100 = true and fire this spuriously on a
    // failed count — require both probes to have actually succeeded.
    if (retrieval_outcome_count !== null && turn_count !== null &&
        retrieval_outcome_count < 100 && turn_count > 200) {
        diagnostics.push({
            severity: "warn", area: "acan",
            message: "retrieval_outcome count is low relative to turn count — ACAN may not have enough training data",
        });
    }
    // E1 (observability): READ maintenance_runs and surface job health. Pre-E1
    // nobody read this table, so a maintenance job that ALWAYS threw (e.g. the
    // purgeStaleEmbedCache class) was indistinguishable from never-ran/succeeded
    // and memory_health stayed green while a table grew unbounded. Now: take the
    // newest row per job; push a RED/error diagnostic for any job whose latest run
    // is status='error' (with the job + error), and a YELLOW for a known-expected
    // job whose newest row is older than ~2x its cadence (or absent on a daemon
    // that has been up long enough to have run it).
    try {
        // Newest row per job: ORDER BY ran_at DESC, then keep first-seen per job in JS.
        // maintenance_runs_job_idx + the small table size keep this cheap. SCHEMALESS
        // table — gcHardDelete writes rows with extra fields, but job/status/error/
        // ran_at are the canonical ones (status DEFAULTs 'ok' for legacy rows).
        const rows = await state.store.queryFirst(`SELECT job, status, error, ran_at FROM maintenance_runs ORDER BY ran_at DESC LIMIT 2000`);
        const latestByJob = new Map();
        for (const r of rows) {
            if (!r?.job)
                continue;
            if (!latestByJob.has(r.job))
                latestByJob.set(r.job, r); // first = newest (DESC)
        }
        // Any job whose newest run errored → RED. 'partial' (the job completed
        // but left rows for the owner to review, e.g. redactStoredSecrets_v1) →
        // YELLOW: nothing is broken, but someone should look.
        for (const [job, row] of latestByJob) {
            if ((row.status ?? "ok") === "partial") {
                diagnostics.push({
                    severity: "warn",
                    area: "maintenance",
                    message: `maintenance job "${job}" finished with rows left for review or retry (status 'partial'): ${row.error ?? "(no detail recorded)"}`,
                });
                continue;
            }
            if ((row.status ?? "ok") === "error") {
                diagnostics.push({
                    severity: "error",
                    area: "maintenance",
                    message: `maintenance job "${job}" last run FAILED: ${row.error ?? "(no error message recorded)"}. The job is throwing every cycle; the work it does (retention / backfill / GC) is not happening. Check daemon stderr.`,
                });
            }
        }
        // Known recurring jobs + their cadence. The 6h-interval jobs (maintenance.ts
        // Group 3 setInterval) should have a row within ~2x cadence (12h) on a
        // daemon that has been up at least that long. A MISSING row on a fresh/just-
        // restarted daemon is expected (boot Group 1/3 may not have fired yet), so
        // we only warn when the daemon entrypoint mtime shows it has been up long
        // enough — reuse distMtimeAtStartup as a coarse "daemon start" proxy.
        const SIX_H_MS = 6 * 3_600_000;
        const RECURRING = [
            { job: "purgeStaleEmbedCache", cadenceMs: SIX_H_MS },
            { job: "purgeOldMonologue", cadenceMs: SIX_H_MS },
            { job: "purgeOldTurnArchive", cadenceMs: SIX_H_MS },
            { job: "sweepOrphanedEdges", cadenceMs: SIX_H_MS },
            { job: "runEmbeddingBackfills", cadenceMs: SIX_H_MS },
        ];
        const daemonUpMs = distMtimeAtStartup > 0 ? Date.now() - distMtimeAtStartup : 0;
        for (const { job, cadenceMs } of RECURRING) {
            const staleAfter = cadenceMs * 2;
            // Only evaluate "expected to have run" once the daemon has been up past
            // 2x the cadence — otherwise a just-started daemon spuriously warns.
            if (daemonUpMs > 0 && daemonUpMs < staleAfter)
                continue;
            const row = latestByJob.get(job);
            if (!row) {
                diagnostics.push({
                    severity: "warn",
                    area: "maintenance",
                    message: `maintenance job "${job}" has no maintenance_runs row but the daemon has been up >${(staleAfter / 3_600_000).toFixed(0)}h — its 6h re-arm may not be firing.`,
                });
                continue;
            }
            const ranMs = row.ran_at ? Date.parse(row.ran_at) : NaN;
            if (Number.isFinite(ranMs) && Date.now() - ranMs > staleAfter) {
                const ageH = ((Date.now() - ranMs) / 3_600_000).toFixed(1);
                diagnostics.push({
                    severity: "warn",
                    area: "maintenance",
                    message: `maintenance job "${job}" last ran ${ageH}h ago (>${(staleAfter / 3_600_000).toFixed(0)}h, ~2x its 6h cadence) — the re-arm interval may be stalled.`,
                });
            }
        }
    }
    catch (e) {
        swallow.warn("memoryHealth:maintenanceRuns", e);
    }
    // W2-6: detect daemon dist-drift. If the dist file on disk has a newer
    // mtime than when this module first loaded, the daemon is running stale
    // code (the v0.7.96 PID-34196 incident). Push a warn-level diagnostic so
    // operators see it in the next memory_health call.
    if (distMtimeAtStartup > 0 && DAEMON_ENTRYPOINT_PATH) {
        try {
            const currentMtime = statSync(DAEMON_ENTRYPOINT_PATH).mtimeMs;
            if (currentMtime > distMtimeAtStartup + 1000 /* 1s slack */) {
                const ageHours = ((Date.now() - distMtimeAtStartup) / 3_600_000).toFixed(1);
                diagnostics.push({
                    severity: "warn",
                    area: "daemon_dist_drift",
                    message: `daemon dist drift detected: ${DAEMON_ENTRYPOINT_PATH} mtime advanced ` +
                        `since daemon startup (${ageHours}h ago). The running daemon is on ` +
                        `stale code; restart it to pick up changes. Pattern: ` +
                        `\`ps aux | grep laqrumcode/dist/daemon\` then \`kill <PID>\` ` +
                        `(auto-respawns on next IPC connect). See memory:p5s9vfihd65pnffomztp.`,
                });
            }
        }
        catch (e) {
            swallow("memoryHealth:distMtime", e);
        }
    }
    const supDiag = supervisorDiagnostic();
    if (supDiag)
        diagnostics.push(supDiag);
    // Overall status.
    let status = "green";
    if (diagnostics.some(d => d.severity === "error"))
        status = "red";
    else if (diagnostics.some(d => d.severity === "warn"))
        status = "yellow";
    const report = { status, connection, embedding_service: embProbe.status, metrics, diagnostics };
    return { content: [{ type: "text", text: JSON.stringify(report, null, 2) }] };
}
