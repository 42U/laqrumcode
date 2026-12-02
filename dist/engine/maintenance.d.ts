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
import type { GlobalPluginState } from "./state.js";
/** @internal Exported for tests. */
export declare function dailyJobDue(name: string, now?: number): boolean;
/** The in-place rewrite of already-stored rows is opt-in; see the call site. */
export declare function storedRedactionEnabled(): boolean;
/** Test-only: clear the once-per-process guard so suites can invoke
 *  runBootstrapMaintenance repeatedly with fresh fake states. */
export declare function __resetBootstrapMaintenanceForTests(): void;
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
export declare function runJob(state: GlobalPluginState, name: string, fn: () => Promise<number | void> | number | void): Promise<void>;
export declare function runBootstrapMaintenance(state: GlobalPluginState): void;
/**
 * SurrealQL predicate: `field` holds text that is not empty after trimming.
 * embed() rejects blank input (a zero-norm vector), so a whitespace-only row
 * selected by a plain `!= ""` was retried on every tick forever and kept the
 * backlog count above zero (review 2026-12, finding 9). The cast and `??`
 * keep NONE / NULL / non-string values from erroring the whole SELECT
 * (string::trim rejects a non-string argument). @internal exported for tests.
 */
export declare function nonBlank(field: string): string;
/** The full unembedded-row sweep, table by table. Boot Group 3 runs it once
 *  (after consolidateMemories proves BGE-M3 is live) and a 6h interval keeps
 *  it running thereafter. Exported for tests. */
export declare function runEmbeddingBackfills(state: GlobalPluginState): Promise<void>;
/** Seed the `skill` table from the shipped `.claude-plugin/skills-seed.json`
 *  and keep it RECONCILED to that file (2026-12, design §1).
 *
 *  The shipped bodies are served from the file by get_skill_body; the rows
 *  exist for recall. Until this release the seed was insert-only: a seed name
 *  with any active row was skipped, so a row rewritten by a model (or an older
 *  shipped body) stayed in place forever. Now, per seed name, over the ACTIVE
 *  rows whose name normalises to it (seed-skills.normSkillName):
 *    - no row: create one (source='seed', seed_sha256);
 *    - a source='seed' row whose content still hashes to its own seed_sha256
 *      (an unmodified copy of an older shipped body): upgrade it in place,
 *      embedding reset so the backfill re-embeds;
 *    - any row whose content equals the current seed: restamp it as the seed
 *      row (source='seed', seed_sha256, canonical name);
 *    - any other row — a hand-edited body, a different description, a legacy
 *      seed row with no stamp that no longer matches: FORK it. It is renamed
 *      to "<name>-local" (then "-local-2", …), tagged forked_from_seed, and
 *      left active and editable with its full content; nothing is overwritten.
 *      Then the seed row is created. Forks are logged and listed in ONE
 *      maintenance_runs row (job "seedSkillsReconcile").
 *    - two or more seed rows: keep the oldest, ARCHIVE the rest
 *      (archive_reason='seed_duplicate'), never delete;
 *  and a source='seed' row whose name left the file is set to
 *  source='seed-retired' — an ordinary editable skill from then on.
 *
 *  Per-row failures are logged and counted, never thrown: serving does not
 *  depend on this (get_skill_body reads the file). Returns the number of rows
 *  changed. Exported for the tests. */
export interface SeedReconcileReport {
    created: string[];
    upgraded: string[];
    restamped: Array<{
        seed: string;
        id: string;
        previous_source: string | null;
    }>;
    forks: Array<{
        seed: string;
        id: string;
        fork_name: string;
        previous_name: string;
        previous_source: string | null;
        body_len: number;
    }>;
    archived: Array<{
        seed: string;
        id: string;
        kept: string;
    }>;
    retired: Array<{
        id: string;
        name: string;
    }>;
    errors: number;
}
/**
 * Deterministic oldest-first order for skill rows: created_at to the
 * nanosecond, then the raw datetime string, then the record id string —
 * never anything random. Two rows created in the same millisecond used to
 * tie on milliseconds and fall back to their (random) record ids, so fork
 * names swapped between runs (review 2026-12, finding 7). @internal exported
 * for tests.
 */
export declare function compareSkillAge(a: {
    id: unknown;
    created_at?: unknown;
}, b: {
    id: unknown;
    created_at?: unknown;
}): number;
export declare function seedSkillsFromJson(state: GlobalPluginState): Promise<number>;
/** Tests only: the report of the most recent reconcile in this process. */
export declare function __lastSeedReconcileReport(): SeedReconcileReport | undefined;
/**
 * soul_history retention (soul v2, R6). Pinned rows — the legacy snapshot the
 * migration took, the generated soul, the migration's consolidation — are
 * kept forever; of the rest only the newest SOUL_HISTORY_RETAIN (300) are
 * kept. Rows are at most ~10K chars, so the table is bounded at a few MB.
 * soul_history is a content table, so the trim goes through the gcHardDelete
 * keystone (snapshot first, then delete, then verify).
 */
export declare function pruneSoulHistory(state: GlobalPluginState): Promise<number>;
