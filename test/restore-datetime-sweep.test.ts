/**
 * scripts/restore-jsonl.mjs converts ISO strings back to datetimes only for
 * the fields listed in its DATETIME_FIELDS allowlist; a `datetime` /
 * `option<datetime>` field missing there makes every row carrying it fail to
 * restore ("Expected `none | datetime` but found '…'"). 2026-12 review
 * finding 14: pending_work.parked_at (new) and processing_started_at were
 * missing, so a backup with parked items could not be restored.
 *
 *   1. SWEEP (static): every datetime field schema.surql declares is listed,
 *      and the backup/restore table lists cover every table the schema
 *      defines — fails the moment a field or table is added to the schema
 *      without the scripts.
 *   2. DB-gated: back up and restore pending_work / monologue rows that carry
 *      every such field, through the real CLI scripts.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { Surreal } from "surrealdb";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const execFileP = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "..");
const SCHEMA = readFileSync(join(REPO, "src", "engine", "schema.surql"), "utf8");
const RESTORE_SRC = readFileSync(join(REPO, "scripts", "restore-jsonl.mjs"), "utf8");
const BACKUP_SRC = readFileSync(join(REPO, "scripts", "backup-jsonl.mjs"), "utf8");

/** Evaluate a `const NAME = <literal>;` from a script's source (plain data:
 *  string arrays / an object of string arrays, comments allowed). */
function literalOf(src: string, name: string, open: "[" | "{"): unknown {
  const close = open === "[" ? "]" : "}";
  const start = src.indexOf(`const ${name} = ${open}`);
  expect(start, `${name} not found`).toBeGreaterThanOrEqual(0);
  const end = src.indexOf(`\n${close};`, start);
  expect(end, `${name} literal end not found`).toBeGreaterThan(start);
  const text = src.slice(src.indexOf(open, start), end + 2);
  // eslint-disable-next-line no-new-func
  return new Function(`return ${text}`)();
}

/** Every `DEFINE FIELD … ON <table> TYPE …datetime…` in the schema. */
function schemaDatetimeFields(): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  const re = /DEFINE\s+FIELD\s+(?:IF\s+NOT\s+EXISTS\s+|OVERWRITE\s+)?([\w.*]+)\s+ON\s+(?:TABLE\s+)?(\w+)\s+TYPE\s+([^;]*?)(?=\s+(?:DEFAULT|ASSERT|VALUE|READONLY|PERMISSIONS|COMMENT|FLEXIBLE)\b|;|\r?\n)/g;
  for (const m of SCHEMA.matchAll(re)) {
    const [, field, table, type] = m;
    if (!/\bdatetime\b/.test(type)) continue;
    if (!out.has(table)) out.set(table, new Set());
    out.get(table)!.add(field);
  }
  return out;
}

function schemaTables(): Set<string> {
  return new Set([...SCHEMA.matchAll(/DEFINE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+|OVERWRITE\s+)?(\w+)/g)].map((m) => m[1]));
}

describe("restore-jsonl DATETIME_FIELDS sweep (finding 14)", () => {
  it("the schema parser finds the datetime fields (guards the sweep itself)", () => {
    const f = schemaDatetimeFields();
    expect(f.get("pending_work")).toEqual(new Set(["created_at", "completed_at", "processing_started_at", "parked_at", "requeued_at", "archived_at"]));
    expect(f.get("soul")).toContain("experience_watermark");
    // the occurrences of "datetime" on DEFINE FIELD lines all parse
    const fieldLines = SCHEMA.split(/\r?\n/).filter((l) => /^\s*DEFINE\s+FIELD\b/.test(l) && /\bdatetime\b/.test(l)).length;
    expect([...f.values()].reduce((n, s) => n + s.size, 0)).toBe(fieldLines);
  });

  it("every datetime / option<datetime> field in schema.surql is listed in DATETIME_FIELDS", () => {
    const listed = literalOf(RESTORE_SRC, "DATETIME_FIELDS", "{") as Record<string, string[]>;
    const missing: string[] = [];
    for (const [table, fields] of schemaDatetimeFields()) {
      for (const f of fields) if (!(listed[table] ?? []).includes(f)) missing.push(`${table}.${f}`);
    }
    expect(missing, "add these to DATETIME_FIELDS in scripts/restore-jsonl.mjs").toEqual([]);
  });

  it("the backup covers every table the schema defines, and restore reads the same lists as backup", () => {
    const bNodes = literalOf(BACKUP_SRC, "NODE_TABLES", "[") as string[];
    const bEdges = literalOf(BACKUP_SRC, "EDGE_TABLES", "[") as string[];
    const rNodes = literalOf(RESTORE_SRC, "NODE_TABLES", "[") as string[];
    const rEdges = literalOf(RESTORE_SRC, "EDGE_TABLES", "[") as string[];
    const backedUp = new Set([...bNodes, ...bEdges]);
    expect([...schemaTables()].filter((t) => !backedUp.has(t)), "add to backup-jsonl.mjs NODE_TABLES / EDGE_TABLES").toEqual([]);
    expect(rNodes).toEqual(bNodes);
    expect(rEdges).toEqual(bEdges);
  });
});

// ── DB-gated round trip ─────────────────────────────────────────────────────

const URL = process.env.SURREAL_URL ?? "ws://127.0.0.1:8000/rpc";
const USER = process.env.SURREAL_USER ?? "root";
const PASS = process.env.SURREAL_PASS ?? "root";
const NS = "laqrum_test";
const SUFFIX = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
const SRC_DB = `dtsweep_src_${SUFFIX}`;
const DST_DB = `dtsweep_dst_${SUFFIX}`;
let available = false;
let tmpRoot = "";

async function open(db: string): Promise<Surreal> {
  const s = new Surreal();
  await s.connect(URL);
  await s.signin({ username: USER, password: PASS });
  await s.use({ namespace: NS, database: db });
  return s;
}

beforeAll(async () => {
  if (process.env.SKIP_INTEGRATION === "1") return;
  const probe = new Surreal();
  try {
    await Promise.race([
      (async () => { await probe.connect(URL); await probe.signin({ username: USER, password: PASS }); await probe.use({ namespace: NS, database: "connectivity_probe" }); await probe.query("RETURN 1"); })(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("SurrealDB connect timeout after 10s")), 10_000)),
    ]);
    available = true;
  } catch (e) {
    console.warn("SurrealDB not available, skipping the restore datetime round trip:", (e as Error).message);
  } finally {
    try { await probe.close(); } catch { /* ok */ }
  }
  if (!available) return;
  tmpRoot = await mkdtemp(join(tmpdir(), "dtsweep-"));
  for (const db of [SRC_DB, DST_DB]) {
    const s = await open(db);
    try { await s.query(SCHEMA); } finally { await s.close(); }
  }
}, 60_000);

afterAll(async () => {
  if (available) {
    for (const db of [SRC_DB, DST_DB]) {
      try { const s = await open(db); try { await s.query(`REMOVE DATABASE ${db}`); } finally { await s.close(); } } catch { /* ok */ }
    }
  }
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
}, 30_000);

const run = (script: string, args: string[], db: string, extra: Record<string, string> = {}) =>
  execFileP(process.execPath, [join(REPO, "scripts", script), ...args], {
    env: { ...process.env, SURREAL_URL: URL, SURREAL_USER: USER, SURREAL_PASS: PASS, SURREAL_NS: NS, SURREAL_DB: db, ...extra },
    cwd: REPO,
  });

describe("restore-jsonl round trip of rows carrying every pending_work / monologue datetime", () => {
  it("parked, claimed and requeued work items and an accessed monologue restore with real datetimes", async (ctx) => {
    if (!available) return ctx.skip();
    const src = await open(SRC_DB);
    try {
      await src.query(`
        CREATE pending_work:dt_parked CONTENT { work_type: "coalesced_extraction", session_id: "s1", status: "parked",
          processing_started_at: time::now(), parked_at: time::now(), parked_reason: "x", requeued_at: time::now() };
        CREATE pending_work:dt_done CONTENT { work_type: "coalesced_extraction", session_id: "s2", status: "completed",
          processing_started_at: time::now(), completed_at: time::now() };
        CREATE monologue:dt_m CONTENT { session_id: "s1", category: "insight", content: "a thought", last_accessed: time::now() };`);
    } finally { await src.close(); }
    const dir = join(tmpRoot, "bk");
    await run("backup-jsonl.mjs", [], SRC_DB, { LAQRUMCODE_BACKUP_DIR: dir });
    const r = await run("restore-jsonl.mjs", [dir], DST_DB);
    expect(r.stdout + r.stderr).not.toMatch(/Expected `none \| datetime`/);
    expect(r.stdout).toMatch(/Restore complete: 3 created, 0 skipped, 0 missing-endpoint, 0 row-errors/);
    const dst = await open(DST_DB);
    try {
      const [pw] = await dst.query<[Array<Record<string, unknown>>]>(`SELECT * FROM pending_work ORDER BY id`);
      expect(pw.map((x) => String(x.id)).sort()).toEqual(["pending_work:dt_done", "pending_work:dt_parked"]);
      const parked = pw.find((x) => String(x.id) === "pending_work:dt_parked")!;
      for (const f of ["parked_at", "processing_started_at", "requeued_at", "created_at"]) {
        expect(parked[f], f).toBeDefined();
        expect(typeof parked[f], f).not.toBe("string");
      }
      const [m] = await dst.query<[Array<Record<string, unknown>>]>(`SELECT last_accessed FROM monologue:dt_m`);
      expect(m).toHaveLength(1);
      expect(typeof m[0].last_accessed).not.toBe("string");
    } finally { await dst.close(); }
  }, 120_000);
});
