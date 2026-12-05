/**
 * backup-jsonl / backup-semantic must never report success for an incomplete
 * backup (2026-12). Both used to read each table with ONE `SELECT *`; on a
 * large table the websocket dropped, the client reconnected WITHOUT
 * credentials (a bare signin does not survive a reconnect), every later table
 * failed with "Anonymous access not allowed" — and the script still printed
 * "Wrote N total rows" and exited 0. On the owner's graph that silently lost
 * 34 of 49 tables, the soul among them.
 *
 * DB-gated (ns=laqrum_test, own database).
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { SurrealStore } from "../src/engine/surreal.js";

const URL = process.env.SURREAL_URL ?? "ws://127.0.0.1:8000/rpc";
const USER = process.env.SURREAL_USER ?? "root";
const PASS = process.env.SURREAL_PASS ?? "root";
const NS = "laqrum_test";
const DB = `bkc_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");

let store: SurrealStore | undefined;
const dirs: string[] = [];

function run(script: string, env: Record<string, string>): Promise<{ code: number; out: string }> {
  return new Promise((res) => {
    execFile(process.execPath, [join(REPO, "scripts", script)], {
      env: { ...process.env, SURREAL_URL: URL, SURREAL_USER: USER, SURREAL_PASS: PASS, SURREAL_NS: NS, SURREAL_DB: DB, ...env },
      timeout: 60_000,
    }, (err, stdout, stderr) => res({ code: err ? ((err as any).code ?? 1) : 0, out: String(stdout) + String(stderr) }));
  });
}

beforeAll(async () => {
  store = new SurrealStore({
    url: URL,
    get httpUrl() { return URL.replace("ws://", "http://").replace("wss://", "https://").replace("/rpc", ""); },
    user: USER, pass: PASS, ns: NS, db: DB,
  });
  try {
    await Promise.race([
      store.initialize(),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error("SurrealDB connect timeout after 10s")), 10_000)),
    ]);
  } catch (e) {
    // eslint-disable-next-line no-console
    console.warn("SurrealDB not available, skipping backup-completeness tests:", (e as Error).message);
    store = undefined;
    return;
  }
  await store.queryExec(await readFile(join(REPO, "src", "engine", "schema.surql"), "utf8"));
  for (let i = 0; i < 23; i++) await store.queryExec(`CREATE memory SET text = $t, importance = 5`, { t: `backup row ${i}` });
  for (let i = 0; i < 7; i++) await store.queryExec(`CREATE concept SET content = $t, stability = 1`, { t: `concept ${i}` });
}, 40_000);

afterAll(async () => {
  for (const d of dirs) { try { rmSync(d, { recursive: true, force: true }); } catch { /* ok */ } }
  if (!store) return;
  try { await store.queryExec(`REMOVE DATABASE ${DB}`); } catch { /* ok */ }
  try { await store.dispose(); } catch { /* ok */ }
}, 15_000);

const itDb = (name: string, fn: () => Promise<void>) => it(name, async (ctx) => { if (!store) return ctx.skip(); await fn(); }, 90_000);

describe("backups read in bounded batches and say so when they are incomplete", () => {
  itDb("backup-jsonl exports every row across many small batches and reports completion", async () => {
    const out = mkdtempSync(join(tmpdir(), "bkc-"));
    dirs.push(out);
    const r = await run("backup-jsonl.mjs", { LAQRUMCODE_BACKUP_DIR: out, LAQRUMCODE_BACKUP_BATCH: "4" });
    expect(r.out).toContain("Backup complete: every table exported without error.");
    expect(r.code).toBe(0);
    const lines = readFileSync(join(out, "memory.jsonl"), "utf8").split(/\r?\n/).filter(Boolean);
    expect(lines.length).toBe(23); // 6 batches of 4
    expect(new Set(lines.map((l) => JSON.parse(l).text)).size).toBe(23); // no row twice
    const meta = JSON.parse(readFileSync(join(out, "metadata.json"), "utf8"));
    expect(meta.table_counts.memory).toBe(23);
    expect(meta.table_counts.concept).toBe(7);
  });

  itDb("backup-semantic does the same", async () => {
    const out = mkdtempSync(join(tmpdir(), "bkc-"));
    dirs.push(out);
    const r = await run("backup-semantic.mjs", { LAQRUMCODE_BACKUP_DIR: out, LAQRUMCODE_SEMANTIC_BACKUP_DIR: out, LAQRUMCODE_BACKUP_BATCH: "4" });
    expect(r.out).toContain("Backup complete: every table exported without error.");
    expect(r.code).toBe(0);
    const meta = JSON.parse(readFileSync(join(out, "metadata.json"), "utf8"));
    expect(meta.totals.total_rows).toBeGreaterThanOrEqual(30);
  });

  it("neither script can report success when a table failed, and both re-authenticate on reconnect", () => {
    for (const f of ["backup-jsonl.mjs", "backup-semantic.mjs"]) {
      const src = readFileSync(join(REPO, "scripts", f), "utf8");
      expect(src, f).toMatch(/BACKUP INCOMPLETE/);
      expect(src, f).toMatch(/process\.exit\(2\)/);
      expect(src, f).not.toMatch(/SELECT \* FROM \$\{table\}`/); // no whole-table read
      expect(src, f).toMatch(/authentication: \{ username: USER, password: PASS \}/);
      expect(src, f).not.toMatch(/db\.signin\(/);
    }
    // the same connect rule for every operator script
    const { readdirSync } = require("node:fs") as typeof import("node:fs");
    for (const f of readdirSync(join(REPO, "scripts")).filter((n) => n.endsWith(".mjs"))) {
      expect(readFileSync(join(REPO, "scripts", f), "utf8"), f).not.toMatch(/await db\.signin\(/);
    }
    expect(existsSync(join(REPO, "scripts", "backup-jsonl.mjs"))).toBe(true);
  });
});
