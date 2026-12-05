/**
 * Live tests for scripts/audit-supersedes.mjs (0.9.2): the read-only review of
 * what `supersede` demoted, and its guarded bulk restore.
 *
 * Runs the real script against the laqrum_test namespace of whatever database
 * the suite points at, with its snapshot directory redirected to a temp dir.
 * Requires a build (the script imports dist/engine/supersede-match.js).
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { Surreal } from "surrealdb";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const execFileP = promisify(execFile);
const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(REPO, "scripts", "audit-supersedes.mjs");
const URL = process.env.SURREAL_URL ?? "ws://127.0.0.1:8000/rpc";
const USER = process.env.SURREAL_USER ?? "root";
const PASS = process.env.SURREAL_PASS ?? "root";
const TEST_NS = "laqrum_test";
const TEST_DB = `audit_supersedes_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
const posix = process.platform !== "win32"; // file modes are not meaningful on Windows
const built = existsSync(join(REPO, "dist", "engine", "supersede-match.js"));

let db: Surreal | undefined;
let cacheDir = "";

function run(args: string[]) {
  return execFileP(process.execPath, [SCRIPT, ...args], {
    env: { ...process.env, SURREAL_URL: URL, SURREAL_USER: USER, SURREAL_PASS: PASS, SURREAL_NS: TEST_NS, SURREAL_DB: TEST_DB, LAQRUMCODE_CACHE_DIR: cacheDir },
    cwd: REPO,
  });
}
async function field<T>(id: string, name: string): Promise<T | undefined> {
  const r = await db!.query(`SELECT VALUE ${name} FROM ${id}`);
  return ((r as unknown[]).flat() as T[])[0];
}

const OLD = "The nightly compaction job rewrites every segment older than seven days and holds the catalog lock for the whole run.";

beforeAll(async () => {
  if (!built) return;
  try {
    const s = new Surreal();
    await Promise.race([
      (async () => { await s.connect(URL); await s.signin({ username: USER, password: PASS }); await s.use({ namespace: TEST_NS, database: TEST_DB }); })(),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error("SurrealDB connect timeout after 10s")), 10_000)),
    ]);
    db = s;
  } catch (e) {
    // eslint-disable-next-line no-console
    console.warn("SurrealDB not available, skipping audit-supersedes tests:", (e as Error).message);
    db = undefined;
    return;
  }
  cacheDir = mkdtempSync(join(tmpdir(), "laq-audit-"));
  await db.query(`DEFINE TABLE supersedes TYPE RELATION IN memory OUT concept|memory SCHEMALESS`);
  const mk = (sql: string, binds?: Record<string, unknown>) => db!.query(sql, binds);
  await mk(`CREATE memory:corr SET text = $t, status = 'active', category = 'correction', created_at = time::now()`, { t: `CORRECTION: compaction is incremental now. (replaces: ${OLD})` });
  await mk(`CREATE memory:other_corr SET text = 'CORRECTION: something else (replaces: an entirely different belief about dashboards and their refresh interval)', status = 'active', category = 'correction', created_at = time::now()`);
  await mk(`CREATE memory:byid_corr SET text = 'CORRECTION: by id (replaces: memory:whatever)', status = 'active', category = 'correction', created_at = time::now()`);
  // The real target (ok), a partial sharer (suspect) and unrelated rows.
  await mk(`CREATE memory:target SET text = $t, status = 'superseded', resolved_by = 'memory:corr'`, { t: OLD });
  await mk(`CREATE memory:suspect SET text = 'The nightly compaction job rewrites segments, but only the catalog writer needs the lock.', status = 'superseded', resolved_by = 'memory:corr'`);
  await mk(`CREATE memory:unrelated SET text = 'ALWAYS recall the docker rules before any docker work <b>\u001b[31m \uff1cx\uff1e \ufe64y\ufe65 \u226ew\u226f \u202ez', status = 'superseded', resolved_at = time::now(), resolved_by = 'memory:corr'`);
  await mk(`CREATE concept:unrelated SET content = 'Whop posts put the strategy name on its own line', stability = 0.28, stability_before_supersede = 0.7, superseded_at = time::now(), superseded_by = memory:corr`);
  await mk(`CREATE concept:legacy SET content = 'GPU power limit is set by the beastmode boot service', stability = 0.2, superseded_at = time::now(), superseded_by = memory:corr`);
  // Unrelated, but must NOT be restored:
  await mk(`CREATE memory:forgotten SET text = 'vault passphrase lives in the ops wiki', status = 'superseded', resolved_by = 'memory:corr', archive_reason = 'forget-hidden:query=vault'`);
  await mk(`CREATE memory:resuperseded SET text = 'the dashboard refreshes every minute', status = 'superseded', resolved_by = 'memory:other_corr'`);
  await mk(`CREATE memory:already_back SET text = 'trading engine ingestor backfills gaps', status = 'active'`);
  await mk(`CREATE memory:byid_target SET text = 'named by id, no quoted text to compare', status = 'superseded', resolved_by = 'memory:byid_corr'`);
  // A pre-0.9.2 correction written with a paraphrase: its real target shares
  // almost no words with it. Unrelated by the measure, but NOT collateral.
  await mk(`CREATE memory:para_corr SET text = 'CORRECTION: uploads retry five times (replaces: the uploader gives up after a single failed attempt and alerts)', status = 'active', category = 'correction', created_at = time::now()`);
  await mk(`CREATE memory:para_target SET text = 'No retries exist in the upload path; one error pages the on-call.', status = 'superseded', resolved_by = 'memory:para_corr'`);
  await mk(`RELATE memory:para_corr->supersedes->memory:para_target`);
  // A short, generic old text: "contains it" identifies nothing, so the row
  // that happens to contain those words is no witness and nothing is collateral.
  await mk(`CREATE memory:weak_corr SET text = 'CORRECTION: cache is warm now (replaces: cache warmer)', status = 'active', category = 'correction', created_at = time::now()`);
  await mk(`CREATE memory:weak_long SET text = 'A long design note that mentions the cache warmer once among many other unrelated subsystems and decisions.', status = 'superseded', resolved_by = 'memory:weak_corr'`);
  await mk(`CREATE memory:weak_real SET text = 'Pre-heating happens at boot; nothing is lazily loaded.', status = 'superseded', resolved_by = 'memory:weak_corr'`);
  await mk(`RELATE memory:weak_corr->supersedes->memory:weak_long`);
  await mk(`RELATE memory:weak_corr->supersedes->memory:weak_real`);
  // A 0.9.2 by-id correction that also documents the old text: deliberate, never flagged.
  await mk(`CREATE memory:byid2_corr SET text = 'CORRECTION: release day moved (was: we believed release day was fixed mid-week) (replaces: memory:byid2_target, concept:byid2_c)', status = 'active', category = 'correction', created_at = time::now()`);
  await mk(`CREATE memory:byid2_target SET text = 'Ship on Wednesdays only.', status = 'superseded', resolved_by = 'memory:byid2_corr'`);
  await mk(`CREATE concept:byid2_c SET content = 'Wednesday shipping cadence', stability = 0.4, stability_before_supersede = 1.0, superseded_at = time::now(), superseded_by = memory:byid2_corr`);
  await mk(`RELATE memory:byid2_corr->supersedes->memory:byid2_target`);
  await mk(`RELATE memory:byid2_corr->supersedes->concept:byid2_c`);
  for (const t of ["memory:target", "memory:suspect", "memory:unrelated", "concept:unrelated", "concept:legacy", "memory:forgotten", "memory:resuperseded", "memory:already_back"]) {
    await mk(`RELATE memory:corr->supersedes->${t}`);
  }
  await mk(`RELATE memory:byid_corr->supersedes->memory:byid_target`);
}, 30_000);

afterAll(async () => {
  if (cacheDir) rmSync(cacheDir, { recursive: true, force: true });
  if (!db) return;
  try { await db.query(`REMOVE DATABASE ${TEST_DB}`); } catch { /* ok */ }
  try { await db.close(); } catch { /* ok */ }
}, 15_000);

function itDb(name: string, fn: () => Promise<void>) {
  it(name, async (ctx) => { if (!db) return ctx.skip(); await fn(); }, 30_000);
}

describe("audit-supersedes (live, laqrum_test)", () => {
  it("rejects unknown options, a stray --commit and --json with a restore before connecting", async (ctx) => {
    for (const args of [["--nope"], ["--commit"], ["--restore-unrelated"], ["--json", "--restore-collateral"]]) {
      const r = await execFileP(process.execPath, [SCRIPT, ...args], { cwd: REPO, env: { ...process.env, SURREAL_URL: "ws://127.0.0.1:1/rpc", SURREAL_USER: "x", SURREAL_PASS: "y" } }).then(() => ({ code: 0, stderr: "" }), (e: { code: number; stderr: string }) => e);
      if (!built) return ctx.skip();
      expect(r.code, args.join(" ")).toBe(2);
    }
  });

  itDb("the default run classifies every edge, changes nothing and prints ids only", async () => {
    const { stdout } = await run([]);
    expect(stdout).toMatch(/supersedes edges: 14 {2}ok 2 · suspect 1 · unrelated 8 · unknown 3/);
    // already_back is unrelated but no longer superseded: not flagged.
    expect(stdout).toMatch(/flagged and still superseded: 8/);
    // By-id corrections are deliberate: never flagged, with or without a quoted text.
    expect(stdout).not.toContain("byid2");
    expect(stdout).not.toContain("memory:already_back");
    expect(stdout).not.toContain("memory:byid_target");
    expect(stdout).not.toContain("docker rules");
    expect(stdout).toContain("Nothing was changed.");
    expect(await field("memory:unrelated", "status")).toBe("superseded");
  });

  itDb("--json --preview is parseable and previews carry no control characters or angle brackets", async () => {
    const { stdout } = await run(["--json", "--preview"]);
    const j = JSON.parse(stdout) as { summary: { flagged_still_superseded: number }; flagged: Array<{ target: string; preview: string; verdict: string }> };
    expect(j.summary.flagged_still_superseded).toBe(8);
    const p = j.flagged.find((f) => f.target === "memory:unrelated")!.preview;
    expect(p).toContain("docker rules");
    expect(p).not.toMatch(/[<>\u0000-\u001f\uff1c\uff1e\ufe64\ufe65\u226e\u226f\u202e]/);
  });

  itDb("a stored 'superseded by' value that is not a record id is never printed", async () => {
    await db!.query(`UPDATE memory:resuperseded SET resolved_by = $v`, { v: "\u001b[31mEVIL\u001b[0m\nfake line" });
    try {
      const { stdout } = await run(["--restore-collateral"]);
      expect(stdout).toMatch(/skip memory:resuperseded: superseded by something that is not a record id, not by the flagged correction/);
      expect(stdout).not.toMatch(/\u001b|EVIL|fake line/);
    } finally {
      await db!.query(`UPDATE memory:resuperseded SET resolved_by = 'memory:other_corr'`);
    }
  });

  itDb("a record id of an unexpected shape is never printed", async () => {
    await db!.query("CREATE memory:`x\u001b[31mesc` SET text = 'odd id', status = 'superseded', resolved_by = 'memory:corr'");
    await db!.query("RELATE memory:corr->supersedes->memory:`x\u001b[31mesc`");
    try {
      for (const args of [[], ["--restore-collateral"], ["--json"]]) {
        const { stdout } = await run(args);
        expect(stdout).not.toMatch(/\u001b|esc/);
        expect(stdout).toContain("(unprintable id)");
      }
    } finally {
      await db!.query("DELETE supersedes WHERE out = memory:`x\u001b[31mesc`");
      await db!.query("DELETE memory:`x\u001b[31mesc`");
    }
  });

  itDb("--restore-collateral without --commit is a dry run", async () => {
    const { stdout } = await run(["--restore-collateral"]);
    expect(stdout).toMatch(/bulk restore of collateral records: 3 to restore, 2 skipped/);
    expect(stdout).toMatch(/2 more "unrelated" records left alone/);
    expect(stdout).toMatch(/^ {2}restore memory:unrelated {2}\(superseded by memory:corr\)$/m);
    expect(stdout).not.toMatch(/restore memory:(para_target|weak_real)/);
    expect(stdout).toMatch(/skip memory:forgotten: archived or forgotten/);
    expect(stdout).toMatch(/skip memory:resuperseded: superseded by memory:other_corr, not by the flagged correction/);
    expect(stdout).toContain("Dry run. Nothing was changed.");
    expect(await field("memory:unrelated", "status")).toBe("superseded");
    expect(existsSync(join(cacheDir, "supersede-restore"))).toBe(false);
  });

  itDb("--restore-collateral --commit snapshots first, restores only what meets the collateral rule, and leaves everything else", async () => {
    const { stdout } = await run(["--restore-collateral", "--commit"]);
    expect(stdout).toMatch(/restored 3 of 3 \(verified by re-reading each row\)/);
    // Restored, with their previous state and a trace.
    expect(await field("memory:unrelated", "status")).toBe("active");
    expect(await field("memory:unrelated", "resolved_by")).toBeUndefined();
    expect(await field("memory:unrelated", "restored_from")).toBe("memory:corr");
    expect(await field("concept:unrelated", "superseded_at")).toBeUndefined();
    expect(await field<number>("concept:unrelated", "stability")).toBeCloseTo(0.7, 5);
    expect(await field<number>("concept:legacy", "stability")).toBeCloseTo(0.5, 5);
    // Left exactly as they were.
    expect(await field("memory:target", "status")).toBe("superseded");
    expect(await field("memory:suspect", "status")).toBe("superseded");
    expect(await field("memory:forgotten", "status")).toBe("superseded");
    expect(await field("memory:resuperseded", "status")).toBe("superseded");
    expect(await field("memory:byid_target", "status")).toBe("superseded");
    // The paraphrased correction's real target, and the deliberate by-id supersedes.
    expect(await field("memory:para_target", "status")).toBe("superseded");
    expect(await field("memory:weak_real", "status")).toBe("superseded");
    expect(await field("memory:byid2_target", "status")).toBe("superseded");
    expect(await field("concept:byid2_c", "superseded_at")).toBeDefined();
    // The snapshot: private, and it holds the rows as they were before.
    const dir = join(cacheDir, "supersede-restore");
    if (posix) expect(statSync(dir).mode & 0o777).toBe(0o700);
    const files = readdirSync(dir);
    expect(files).toHaveLength(1);
    if (posix) expect(statSync(join(dir, files[0])).mode & 0o777).toBe(0o600);
    const snap = JSON.parse(readFileSync(join(dir, files[0]), "utf8")) as Array<{ id: string; correction: string; row: { status?: string; embedding?: unknown } }>;
    expect(snap.map((s) => s.id).sort()).toEqual(["concept:legacy", "concept:unrelated", "memory:unrelated"]);
    expect(snap.find((s) => s.id === "memory:unrelated")!.row.status).toBe("superseded");
    expect(snap.every((s) => s.row.embedding === undefined)).toBe(true);
    // Running it again finds nothing left to do and writes no second snapshot.
    const again = await run(["--restore-collateral", "--commit"]);
    expect(again.stdout).toMatch(/0 to restore, 2 skipped/);
    expect(readdirSync(dir)).toHaveLength(1);
  });
});
