/**
 * One-time maintenance job `redactStoredSecrets_v1` (design §2b).
 *
 * The write guard (write-guard.ts) keeps NEW rows free of secret-shaped text.
 * Rows written before it — by the MCP write tools, the extractor, or turns
 * ingested before ingest-time redaction existed (v0.7.124) or before a pattern
 * was added — still hold them. This job rewrites those rows in place:
 *
 *   - only rows where redaction changes a field (containsSecret);
 *   - the redacted text replaces the old text, and `embedding` is set NONE so
 *     the existing per-table backfill re-embeds from the redacted text (the
 *     old vector was computed from the secret);
 *   - NO snapshot to gc-backups: a snapshot would be one more copy of the
 *     secret. Only counts are recorded;
 *   - embedding_cache rows keyed by the sha256 of the old text (the text that
 *     was embedded) are deleted. The cache stores no raw text — only the hash
 *     and the vector — but that vector was computed from the secret. The
 *     embed targets are reconstructed best-effort (see cacheTargets).
 *
 * Bounded and resumable for a large graph (~14.5K concepts, ~6.4K memories,
 * ~13K turns): 500-row batches by id (see tableIds), a pause between batches
 * so hook traffic is served, and ONE pinned state record
 * (maintenance_runs:redact_stored_secrets_v1_state, `pinned: true`, which the
 * 10K-row maintenance_runs trim never deletes) holding the table, the cursor,
 * per-row failure counts and the completion marker — so "one-time" stays
 * one-time however many rows the trim removes (review 2026-12, finding 8).
 * The caller runs it from the deferred maintenance group, never on the
 * startup path.
 *
 * A row that fails to rewrite is retried on the next run; after
 * MAX_ROW_ATTEMPTS failures it is skipped and listed (table + id only), and
 * the job completes with status 'partial' (memory_health: a warning). So is a
 * row whose identifier (artifact.path) holds secret-shaped text: identifiers
 * are never rewritten, its other fields are, and it is listed for review.
 *
 * Every write is compare-and-set on the old field values, so a row edited
 * between the read and the write is left to its writer (which is guarded).
 * No row is ever deleted.
 */
import { createHash } from "node:crypto";
import type { SurrealStore } from "./surreal.js";
import { redactCounted, redactDeep } from "./write-guard.js";
import { swallow } from "./errors.js";
import { log } from "./log.js";

export const REDACT_STORED_JOB = "redactStoredSecrets_v1";
const STATE_JOB = `${REDACT_STORED_JOB}:state`;
/** The pinned singleton state record (see the header). */
export const REDACT_STORED_STATE_ID = "maintenance_runs:redact_stored_secrets_v1_state";
/** Failed attempts on one row before it is skipped and listed. */
export const MAX_ROW_ATTEMPTS = 3;
/** Most skipped rows listed in the state and result rows. */
const MAX_LISTED = 500;

export const REDACT_STORED_BATCH = 500;
/** Most rows read per table in one run (the id list is held in memory). */
const MAX_ROWS_PER_TABLE = 5_000_000;
/** The embed paths truncate to this many characters (ingest, backfills). */
const EMBED_CHAR_LIMIT = 6_000;

interface TableSpec {
  table: string;
  /** String fields redacted as text. */
  fields: string[];
  /** Identifier fields: never rewritten; a secret-shaped one lists the row
   *  for review (it must also be in readOnly). */
  identifiers?: string[];
  /** Array / object fields redacted leaf by leaf. */
  deepFields?: string[];
  /** Read only, to rebuild embed targets. */
  readOnly?: string[];
  /** Has an `embedding` column (set NONE when the row changes). */
  embedding: boolean;
  /** Composite embed targets beyond the fields themselves. */
  cacheTargets?: (row: Record<string, unknown>) => string[];
}

const s = (v: unknown): string => (typeof v === "string" ? v : String(v ?? ""));

/** The tables and fields that hold free text. `name` of a skill is its key
 *  (get_skill_body, the seed reconcile) and `path` of an artifact is UNIQUE:
 *  neither is rewritten. */
export const REDACT_STORED_TABLES: TableSpec[] = [
  { table: "memory", fields: ["text", "embedding_target"], embedding: true },
  { table: "concept", fields: ["content", "embedding_target", "name"], embedding: true },
  { table: "core_memory", fields: ["text"], embedding: false },
  {
    table: "skill",
    fields: ["body", "description", "preconditions", "postconditions", "content", "full_content", "trigger_context"],
    deepFields: ["steps"],
    readOnly: ["name"],
    embedding: true,
    // create_skill / update_skill / the backfill, and commitSkill's default.
    cacheTargets: (r) => [
      `${s(r.name)}: ${s(r.description)}\n\n${s(r.body)}`,
      `${s(r.name)}: ${s(r.description)}${r.body ? "\n\n" + s(r.body) : ""}`,
      `${s(r.name)}: ${s(r.description)}`,
    ],
  },
  { table: "monologue", fields: ["content"], embedding: true },
  { table: "reflection", fields: ["text"], embedding: true },
  {
    table: "artifact",
    fields: ["description", "content"],
    identifiers: ["path"],
    readOnly: ["path"],
    embedding: true,
    cacheTargets: (r) => [`${s(r.path)} ${s(r.description)}`],
  },
  { table: "turn", fields: ["text"], embedding: true },
  { table: "turn_archive", fields: ["text"], embedding: true },
  {
    table: "soul",
    fields: [],
    deepFields: ["working_style", "emotional_dimensions", "self_observations", "earned_values", "revisions"],
    embedding: false,
  },
];

export interface RedactStoredCounts {
  [table: string]: { scanned: number; redacted: number; skipped: number; failed: number };
}

export interface SkippedRow { table: string; id: string }

export interface RedactStoredResult {
  ran: boolean;
  redacted: number;
  failed: number;
  cachePurged: number;
  counts: RedactStoredCounts;
  /** 'done' | 'partial' (completed, some rows skipped) | 'retry' (a failed
   *  row will be tried again on the next run). Absent when !ran. */
  phase?: "done" | "partial" | "retry";
  /** Rows skipped after MAX_ROW_ATTEMPTS failures. */
  skippedFailed?: SkippedRow[];
  /** Rows whose identifier holds secret-shaped text (left as is). */
  skippedIdentifier?: SkippedRow[];
}

export interface RedactStoredOptions {
  /** Pause between batches, ms (default 25). */
  yieldMs?: number;
  batchSize?: number;
}

function sha256(t: string): string {
  return createHash("sha256").update(t).digest("hex");
}

/** Every text that may have been passed to embed() for this row. */
function embedTargetsOf(spec: TableSpec, row: Record<string, unknown>): string[] {
  const out = new Set<string>();
  const add = (t: unknown) => {
    if (typeof t !== "string" || t.length === 0) return;
    out.add(t);
    if (t.length > EMBED_CHAR_LIMIT) out.add(t.slice(0, EMBED_CHAR_LIMIT));
  };
  for (const f of spec.fields) add(row[f]);
  for (const t of spec.cacheTargets?.(row) ?? []) add(t);
  return [...out];
}

interface Progress {
  phase: "running" | "retry" | "done" | "partial";
  tableIndex: number;
  cursor: unknown;
  counts: RedactStoredCounts;
  cachePurged: number;
  /** Failed attempts so far, per row id (rows that later succeed are removed). */
  failures: Array<{ id: string; n: number }>;
  skippedFailed: SkippedRow[];
  skippedIdentifier: SkippedRow[];
}

const freshProgress = (prev?: Progress): Progress => ({
  phase: "running", tableIndex: 0, cursor: null, counts: {}, cachePurged: 0,
  failures: prev?.failures ?? [], skippedFailed: prev?.skippedFailed ?? [], skippedIdentifier: prev?.skippedIdentifier ?? [],
});

async function readState(store: SurrealStore): Promise<Progress | null> {
  const rows = await store.queryFirst<{
    phase?: string; table_index?: number; cursor?: unknown; counts?: RedactStoredCounts; cache_purged?: number;
    failures?: Array<{ id: string; n: number }>; skipped_failed?: SkippedRow[]; skipped_identifier?: SkippedRow[];
  }>(
    `SELECT phase, table_index, cursor, counts, cache_purged, failures, skipped_failed, skipped_identifier FROM ${REDACT_STORED_STATE_ID}`,
  );
  const p = rows[0];
  if (!p || typeof p.phase !== "string") return null;
  return {
    phase: p.phase as Progress["phase"],
    tableIndex: typeof p.table_index === "number" ? p.table_index : 0,
    cursor: p.cursor ?? null,
    counts: p.counts ?? {},
    cachePurged: Number(p.cache_purged ?? 0),
    failures: Array.isArray(p.failures) ? p.failures : [],
    skippedFailed: Array.isArray(p.skipped_failed) ? p.skipped_failed : [],
    skippedIdentifier: Array.isArray(p.skipped_identifier) ? p.skipped_identifier : [],
  };
}

async function writeState(store: SurrealStore, p: Progress): Promise<void> {
  // Cursor stored as the record id itself (a record link), so resuming binds
  // the same Thing back — the same reason runMemoryMaintenance never
  // round-trips its cursor through a string. `pinned` keeps the record out of
  // purgeOldMaintenanceRuns; ran_at moves so it sorts as current.
  await store.queryExec(
    `UPSERT ${REDACT_STORED_STATE_ID} SET job = $job, pinned = true, ran_at = time::now(), phase = $phase, ` +
    `table_index = $ti, cursor = $cursor, counts = $counts, cache_purged = $cp, failures = $failures, ` +
    `skipped_failed = $sf, skipped_identifier = $si`,
    {
      job: STATE_JOB, phase: p.phase, ti: p.tableIndex, cursor: p.cursor ?? null, counts: p.counts, cp: p.cachePurged,
      failures: p.failures, sf: p.skippedFailed.slice(0, MAX_LISTED), si: p.skippedIdentifier.slice(0, MAX_LISTED),
    },
  );
}

/**
 * Batching. Measured on SurrealDB 3.0.5 with 15K concept rows carrying
 * 1024-dim vectors: `WHERE id > $cursor ORDER BY id LIMIT 500` scans and
 * sorts the whole table on every batch (~450 ms each, quadratic over a run),
 * and a record-id range (`concept:⟨k⟩>..`) is no better — its cost grows with
 * the rows after the cursor, LIMIT or not. So each table's ids are read once
 * (one scan, ~450 ms), and every batch fetches its 500 rows by id (~25 ms).
 * Rows created after the scan were written through the write guard.
 *
 * `FROM array::flatten([$ids])` rather than `FROM $ids`: binding an array as
 * the bare FROM target fails on 3.0.5 ("Specify a database to use").
 */
async function tableIds(store: SurrealStore, table: string): Promise<unknown[]> {
  // Not `SELECT VALUE id … ORDER BY id`: queryFirst adds ORDER BY fields to
  // the projection (patch-order-by), which VALUE does not allow.
  const rows = await store.queryFirst<{ id: unknown }>(`SELECT id FROM ${table} ORDER BY id`);
  return rows.map((r) => r.id);
}

/** Has the job already completed on this database? The pinned state record
 *  says so ('done' or 'partial'); a completion row from before the state
 *  record existed counts too. */
export async function redactStoredSecretsDone(store: SurrealStore): Promise<boolean> {
  const st = await readState(store);
  if (st && (st.phase === "done" || st.phase === "partial")) return true;
  const rows = await store.queryFirst<{ id: unknown }>(
    `SELECT id FROM maintenance_runs WHERE job = $job AND status = 'ok' LIMIT 1`,
    { job: REDACT_STORED_JOB },
  );
  return rows.length > 0;
}

/**
 * Run the job unless its marker exists. Returns the number of rows
 * redacted in this run. Throws when the store goes away mid-run (the caller's
 * runJob records the error; the progress row lets the next run resume).
 */
let inFlight = false;

export async function redactStoredSecretsV1(
  store: SurrealStore,
  opts: RedactStoredOptions = {},
): Promise<RedactStoredResult> {
  const empty: RedactStoredResult = { ran: false, redacted: 0, failed: 0, cachePurged: 0, counts: {} };
  // The boot run and the 6-hourly retry share one process: never two passes
  // over the same progress row at once.
  if (inFlight) return empty;
  inFlight = true;
  try {
    return await runOnce(store, opts, empty);
  } finally {
    inFlight = false;
  }
}

async function runOnce(store: SurrealStore, opts: RedactStoredOptions, empty: RedactStoredResult): Promise<RedactStoredResult> {
  const yieldMs = opts.yieldMs ?? 25;
  const batch = Math.max(1, Math.min(opts.batchSize ?? REDACT_STORED_BATCH, 2_000));
  if (!store.isAvailable()) return empty;
  if (await redactStoredSecretsDone(store)) return empty;

  const started = Date.now();
  const saved = await readState(store);
  // A pass interrupted mid-way resumes at its table and cursor; a 'retry'
  // pass starts over (rows already rewritten are no-ops) but keeps the
  // failure counts and the skip lists.
  const progress: Progress = saved?.phase === "running" ? saved : freshProgress(saved ?? undefined);
  if (progress.tableIndex > 0 || progress.cursor != null) {
    log.info(`[maintenance] ${REDACT_STORED_JOB}: resuming at table ${REDACT_STORED_TABLES[progress.tableIndex]?.table ?? "?"}`);
  }
  const failures = new Map(progress.failures.map((f) => [f.id, f.n]));
  const skipped = new Set([...progress.skippedFailed].map((r) => r.id));
  const identSkipped = new Set(progress.skippedIdentifier.map((r) => r.id));
  let failedThisRun = 0;
  const sync = () => { progress.failures = [...failures].map(([id, n]) => ({ id, n })); };

  for (; progress.tableIndex < REDACT_STORED_TABLES.length; progress.tableIndex++, progress.cursor = null) {
    const spec = REDACT_STORED_TABLES[progress.tableIndex];
    const c = (progress.counts[spec.table] ??= { scanned: 0, redacted: 0, skipped: 0, failed: 0 });
    const cols = [...new Set(["id", ...spec.fields, ...(spec.deepFields ?? []), ...(spec.readOnly ?? [])])];

    const ids = (await tableIds(store, spec.table)).slice(0, MAX_ROWS_PER_TABLE);
    // Resume just past the saved cursor; if that row is gone, the table
    // starts over (rows already redacted are skipped by the change check).
    let start = 0;
    if (progress.cursor != null) {
      const key = String(progress.cursor);
      const at = ids.findIndex((x) => String(x) === key);
      start = at >= 0 ? at + 1 : 0;
    }

    for (let off = start; off < ids.length; off += batch) {
      if (!store.isAvailable()) throw new Error(`${REDACT_STORED_JOB}: store unavailable; will resume from the saved cursor`);
      const slice = ids.slice(off, off + batch);
      // Field names come from the fixed table list above, never from input.
      const rows = await store.queryFirst<Record<string, unknown>>(
        `SELECT ${cols.join(", ")} FROM array::flatten([$ids])`,
        { ids: slice },
      );

      const purge: string[] = [];
      for (const row of rows) {
        c.scanned++;
        const rid = String(row.id);
        if (skipped.has(rid)) { c.skipped++; continue; }
        // One failed attempt on this row in this run: counted, and after
        // MAX_ROW_ATTEMPTS runs the row is skipped and listed.
        const fail = (e: unknown) => {
          c.failed++;
          failedThisRun++;
          const n = (failures.get(rid) ?? 0) + 1;
          if (n >= MAX_ROW_ATTEMPTS) {
            failures.delete(rid);
            skipped.add(rid);
            progress.skippedFailed.push({ table: spec.table, id: rid });
            log.warn(`[maintenance] ${REDACT_STORED_JOB}: ${rid} failed ${n} times; skipped and listed for review`);
          } else {
            failures.set(rid, n);
          }
          swallow.warn(`${REDACT_STORED_JOB}:${spec.table}`, e);
        };

        for (const f of spec.identifiers ?? []) {
          const v = row[f];
          if (typeof v === "string" && redactCounted(v).count > 0 && !identSkipped.has(rid)) {
            identSkipped.add(rid);
            progress.skippedIdentifier.push({ table: spec.table, id: rid });
          }
        }

        const sets: string[] = [];
        const guards: string[] = [];
        const bind: Record<string, unknown> = { rid: row.id };
        let i = 0;
        let broken = false;
        for (const f of spec.fields) {
          const v = row[f];
          if (typeof v !== "string") continue;
          const r = redactCounted(v);
          if (r.count === 0) continue;
          sets.push(`${f} = $n${i}`); guards.push(`${f} = $o${i}`);
          bind[`n${i}`] = r.text; bind[`o${i}`] = v; i++;
        }
        for (const f of spec.deepFields ?? []) {
          const v = row[f];
          if (v === undefined || v === null) continue;
          let r: { value: unknown; count: number };
          try { r = redactDeep(v); } catch (e) { broken = true; fail(e); break; }
          if (r.count === 0) continue;
          sets.push(`${f} = $n${i}`); guards.push(`${f} = $o${i}`);
          bind[`n${i}`] = r.value; bind[`o${i}`] = v; i++;
        }
        if (broken) continue;
        if (sets.length === 0) { failures.delete(rid); continue; }
        if (spec.embedding) sets.push("embedding = NONE");

        // SurrealDB rejects `UPDATE $id` with a string param; $rid is the
        // RecordId instance the read returned (a string id is never bound),
        // which also covers bracketed keys that assertRecordId would refuse.
        try {
          const res = await store.queryFirst<{ id: unknown }>(
            `UPDATE $rid SET ${sets.join(", ")} WHERE ${guards.join(" AND ")} RETURN id`,
            bind,
          );
          failures.delete(rid);
          if (res.length > 0) {
            c.redacted++;
            for (const t of embedTargetsOf(spec, row)) purge.push(sha256(t));
          } else {
            c.skipped++; // changed since it was read; its new text went through the guard
          }
        } catch (e) {
          fail(e);
        }
      }

      // One indexed delete per hash (idx_ec_text_hash); `text_hash IN $list`
      // would scan the whole cache, vectors included.
      for (const h of new Set(purge)) {
        try {
          const n = await store.queryFirst<{ id: unknown }>(
            `DELETE embedding_cache WHERE text_hash = $h RETURN BEFORE`,
            { h },
          );
          progress.cachePurged += n.length;
        } catch (e) {
          swallow.warn(`${REDACT_STORED_JOB}:cachePurge`, e);
        }
      }

      progress.cursor = slice[slice.length - 1];
      sync();
      await writeState(store, progress);
      if (yieldMs > 0 && off + batch < ids.length) await new Promise((r) => setTimeout(r, yieldMs));
    }
    // Next table starts from its beginning (the for-loop update resets the
    // cursor); persist that so a restart right here does not rescan.
    sync();
    await writeState(store, { ...progress, tableIndex: progress.tableIndex + 1, cursor: null });
  }

  let redacted = 0;
  for (const v of Object.values(progress.counts)) redacted += v.redacted;
  sync();
  // 'retry': a row failed fewer than MAX_ROW_ATTEMPTS times — the next run
  // (boot or 6-hourly tick) scans again. Otherwise the job is complete.
  const phase: "done" | "partial" | "retry" = failures.size > 0
    ? "retry"
    : (progress.skippedFailed.length > 0 || progress.skippedIdentifier.length > 0 ? "partial" : "done");
  const nSkipped = progress.skippedFailed.length + progress.skippedIdentifier.length;
  // Counts, and for skipped rows table + id only: never the text.
  const data: Record<string, unknown> = {
    job: REDACT_STORED_JOB,
    status: phase === "done" ? "ok" : "partial",
    rows_affected: redacted,
    duration_ms: Date.now() - started,
    counts: progress.counts,
    cache_purged: progress.cachePurged,
  };
  if (phase === "retry") {
    data.error = `${failures.size} row(s) could not be rewritten; tried again on the next run (each is skipped after ${MAX_ROW_ATTEMPTS} failed attempts)`;
  } else if (phase === "partial") {
    data.error = `completed; ${nSkipped} row(s) were left unchanged and are listed in skipped_failed / skipped_identifier ` +
      `(rows that failed ${MAX_ROW_ATTEMPTS} times, and rows whose identifier holds secret-shaped text) — review them by hand`;
    data.skipped_failed = progress.skippedFailed.slice(0, MAX_LISTED);
    data.skipped_identifier = progress.skippedIdentifier.slice(0, MAX_LISTED);
  }
  await store.queryExec(`CREATE maintenance_runs CONTENT $data`, { data });
  await writeState(store, { ...progress, phase: phase === "retry" ? "retry" : phase, tableIndex: 0, cursor: null });
  log.info(
    `[maintenance] ${REDACT_STORED_JOB}: ${phase}; redacted ${redacted} row(s), ${failedThisRun} failed this run, ` +
    `${nSkipped} skipped, ${progress.cachePurged} cache entr(y/ies) purged`,
  );
  return {
    ran: true, redacted, failed: failedThisRun, cachePurged: progress.cachePurged, counts: progress.counts, phase,
    skippedFailed: progress.skippedFailed, skippedIdentifier: progress.skippedIdentifier,
  };
}
