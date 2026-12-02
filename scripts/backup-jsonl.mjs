#!/usr/bin/env node
/**
 * LaqrumCode JSON Lines backup — exports every table in the laqrumcode graph
 * to one `.jsonl` file per table under a timestamped output directory.
 *
 * Activated by skills/laqrumcode-backup-jsonl/SKILL.md.
 *
 * Env-var overrides (all optional, sensible defaults from src/engine/config.ts):
 *   SURREAL_URL   — default ws://127.0.0.1:8000/rpc
 *   SURREAL_USER  — default root
 *   SURREAL_PASS  — default root
 *   SURREAL_NS    — default laqrum
 *   SURREAL_DB    — default memory
 *   LAQRUMCODE_BACKUP_DIR — default ./laqrumcode-backup-YYYYMMDD-HHMM/
 */

import { Surreal } from "surrealdb";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { createWriteStream } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

/** Read the laqrumcode version from package.json so the backup records the
 *  schema version that produced it. restore-jsonl.mjs reads this back and
 *  warns (does not hard-fail) on a major/minor mismatch. */
async function readSchemaVersion() {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const pkg = JSON.parse(await readFile(join(here, "..", "package.json"), "utf8"));
    return String(pkg.version ?? "unknown");
  } catch {
    return "unknown";
  }
}

const URL = resolveScriptUrl(); // explicit SURREAL_URL, or the default only when its listener is ours/root's
import { resolveScriptCred, resolveScriptUrl } from "./surreal-cred.mjs";
const { user: USER, pass: PASS } = resolveScriptCred();
const NS = process.env.SURREAL_NS || "laqrum";
const DB = process.env.SURREAL_DB || "memory";

const STAMP = new Date().toISOString().replace(/[:.]/g, "-").replace(/T/, "_").slice(0, 17);
const OUTDIR = resolve(process.env.LAQRUMCODE_BACKUP_DIR || `./laqrumcode-backup-${STAMP}`);

/** Node tables — keep in sync with src/engine/tools/introspect.ts ALLOWED_TABLES. */
const NODE_TABLES = [
  "access_stats",
  "agent", "project", "task", "artifact", "concept",
  "turn", "identity_chunk", "session", "memory", "core_memory",
  "monologue", "skill", "reflection", "retrieval_outcome",
  "orchestrator_metrics", "orchestrator_metrics_daily",
  "causal_chain", "compaction_checkpoint", "subagent",
  "memory_utility_cache", "soul", "soul_history", "graduation_event",
  "maturity_stage", "pending_work", "turn_score",
  "embedding_cache", "maintenance_runs", "turn_archive",
];

/** Edge tables (RELATION tables in schema.surql). */
const EDGE_TABLES = [
  // Turn-level
  "responds_to", "tool_result_of", "part_of", "mentions",
  // 5-pillar
  "performed", "owns", "task_part_of", "session_task",
  "produced", "derived_from", "relevant_to", "used_in",
  // Knowledge hierarchy
  "narrower", "broader", "related_to",
  // Memory causality
  "caused_by", "supports", "contradicts", "describes",
  // Evolution
  "supersedes",
  // Cross-pillar
  "about_concept", "artifact_mentions",
  // Skills
  "skill_from_task", "skill_uses_concept",
  // Reflections
  "reflects_on",
  // Subagent
  "spawned", "spawned_from",
  // Other
  "summarizes",
];

function rowToJsonLine(row) {
  const norm = { ...row };
  if (norm.id && typeof norm.id === "object" && norm.id.tb && norm.id.id !== undefined) {
    norm.id = `${norm.id.tb}:${norm.id.id}`;
  }
  if (norm.in && typeof norm.in === "object" && norm.in.tb) {
    norm.in = `${norm.in.tb}:${norm.in.id}`;
  }
  if (norm.out && typeof norm.out === "object" && norm.out.tb) {
    norm.out = `${norm.out.tb}:${norm.out.id}`;
  }
  return JSON.stringify(norm);
}

/** Rows per fetch. A whole-table `SELECT *` on a large table (tens of
 *  thousands of rows carrying 1024-float embeddings) is one multi-hundred-MB
 *  websocket message: it can drop the connection, and everything after it then
 *  failed while the run still reported success (2026-12). */
const BATCH = Number(process.env.LAQRUMCODE_BACKUP_BATCH) > 0 ? Math.floor(Number(process.env.LAQRUMCODE_BACKUP_BATCH)) : 500;

async function dumpTable(db, table) {
  let stream = null;
  try {
    // Ids first (small), then rows by id in bounded batches.
    const idRes = await db.query(`SELECT VALUE id FROM ${table}`);
    const ids = Array.isArray(idRes[0]) ? idRes[0] : [];
    if (ids.length === 0) return { table, count: 0, expected: 0, file: null };
    const file = join(OUTDIR, `${table}.jsonl`);
    stream = createWriteStream(file, { encoding: "utf8", mode: 0o600 }); // LAQ-SEC-003: graph dump — owner-only
    const done = new Promise((res, rej) => { stream.on("error", rej); stream.on("finish", res); });
    let count = 0;
    for (let i = 0; i < ids.length; i += BATCH) {
      const res = await db.query(`SELECT * FROM array::flatten([$ids])`, { ids: ids.slice(i, i + BATCH) });
      const rs = Array.isArray(res[0]) ? res[0] : [];
      for (const r of rs) {
        if (!r) continue;
        if (!stream.write(rowToJsonLine(r) + "\n")) {
          await new Promise((res2) => stream.once("drain", res2));
        }
        count++;
      }
    }
    stream.end();
    await done;
    // A row deleted between the id read and its fetch is not an error; fewer
    // rows than ids by more than that is reported by the caller.
    return { table, count, expected: ids.length, file };
  } catch (e) {
    try { stream?.destroy(); } catch { /* best-effort */ }
    return { table, count: 0, expected: null, file: null, error: String(e?.message ?? e) };
  }
}

async function main() {
  console.log(`LaqrumCode JSON-Lines backup`);
  console.log(`  Source:  ${URL} ns=${NS} db=${DB}`);
  console.log(`  Output:  ${OUTDIR}`);

  await mkdir(OUTDIR, { recursive: true, mode: 0o700 }); // LAQ-SEC-003: full-graph backup dir — owner-only

  const db = new Surreal();
  // Credentials are given to connect() (not a separate signin) so the client
  // re-authenticates if the websocket reconnects mid-run. With a bare
  // signin, a reconnect continued ANONYMOUSLY and every later table failed
  // with "Anonymous access not allowed".
  await db.connect(URL, { namespace: NS, database: DB, authentication: { username: USER, password: PASS } });

  const results = { nodes: [], edges: [] };
  for (const t of NODE_TABLES) {
    const r = await dumpTable(db, t);
    results.nodes.push(r);
    if (r.count > 0) console.log(`  node ${t.padEnd(28)} ${String(r.count).padStart(8)} rows`);
    else if (r.error) console.log(`  node ${t.padEnd(28)} ERROR ${r.error}`);
  }
  for (const t of EDGE_TABLES) {
    const r = await dumpTable(db, t);
    results.edges.push(r);
    if (r.count > 0) console.log(`  edge ${t.padEnd(28)} ${String(r.count).padStart(8)} rows`);
    else if (r.error) console.log(`  edge ${t.padEnd(28)} ERROR ${r.error}`);
  }

  const schemaVersion = await readSchemaVersion();
  const tableCounts = Object.fromEntries(
    [...results.nodes, ...results.edges].map(r => [r.table, r.count]),
  );
  const metadata = {
    // schema_version + ns/db/exported_at/table_counts are the manifest fields
    // restore-jsonl.mjs reads. Kept inside the existing metadata.json (rather
    // than a separate manifest.json) so the backup output stays one-file.
    schema_version: schemaVersion,
    ns: NS,
    db: DB,
    source: { endpoint: URL, namespace: NS, database: DB },
    exported_at: new Date().toISOString(),
    laqrumcode_export_format: "jsonl-v1",
    table_counts: tableCounts,
    row_counts: {
      nodes: Object.fromEntries(results.nodes.map(r => [r.table, r.count])),
      edges: Object.fromEntries(results.edges.map(r => [r.table, r.count])),
    },
    totals: {
      node_tables: results.nodes.length,
      edge_tables: results.edges.length,
      total_rows: [...results.nodes, ...results.edges].reduce((a, r) => a + r.count, 0),
    },
    errors: [...results.nodes, ...results.edges].filter(r => r.error).map(r => ({ table: r.table, error: r.error })),
  };
  await writeFile(join(OUTDIR, "metadata.json"), JSON.stringify(metadata, null, 2), { mode: 0o600 });

  console.log(`\nWrote ${metadata.totals.total_rows} total rows to ${OUTDIR}`);
  await db.close();

  // A backup that is missing tables must never look like a success. Before
  // 2026-12 per-table errors were printed and the run still exited 0.
  const all = [...results.nodes, ...results.edges];
  const failed = all.filter((r) => r.error);
  // "table not defined" on an install that predates a table is not a failure.
  const realFailures = failed.filter((r) => !/does not exist|not found|not defined/i.test(r.error));
  const short = all.filter((r) => !r.error && r.expected != null && r.count < r.expected - Math.max(5, Math.ceil(r.expected * 0.001)));
  if (realFailures.length > 0 || short.length > 0) {
    console.error(`\nBACKUP INCOMPLETE — do not rely on it:`);
    for (const r of realFailures) console.error(`  ${r.table}: ${r.error}`);
    for (const r of short) console.error(`  ${r.table}: exported ${r.count} of ${r.expected} rows`);
    process.exit(2);
  }
  console.log("Backup complete: every table exported without error.");
}

main().catch(e => { console.error("backup-jsonl failed:", e); process.exit(1); });
