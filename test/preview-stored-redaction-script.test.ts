/**
 * scripts/preview-stored-redaction.mjs, run for real against a throwaway
 * SurrealDB (review 2026-12, finding 3): the read-only preview must never
 * print the text it would redact — not the match, and not a second secret
 * sitting within the sample context of the first (it used to print ~40
 * characters of the ORIGINAL text around each match, so two adjacent
 * secrets leaked the second one in full). It must also change nothing.
 *
 * The script imports ../dist/engine/redact.js; the test runs a copy of it in
 * a temp directory whose dist/engine/redact.js is built from the CURRENT
 * src/engine/redact.ts (so the test does not depend on a stale build), with
 * HOME pointed at the temp directory (no ~/.laqrumcode/privacy.json).
 * Skips cleanly when no test database is reachable.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, copyFileSync, symlinkSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { build } from "esbuild";
import { SurrealStore } from "../src/engine/surreal.js";

const URL = process.env.SURREAL_URL ?? "ws://127.0.0.1:8000/rpc";
const USER = process.env.SURREAL_USER ?? "root";
const PASS = process.env.SURREAL_PASS ?? "root";
const TEST_DB = `preview_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// Obviously fake, assembled at runtime; each has a unique filler tail.
const TAILS = ["Q".repeat(24), "W".repeat(24), "E".repeat(24), "R".repeat(24), "T".repeat(24)];
const GHP = "ghp_" + TAILS[0] + "Q".repeat(12);
const STRIPE = "sk_live_" + TAILS[1];
const ENV_A = "A_TOKEN=" + "Fk9" + TAILS[2];
const ENV_B = "B_TOKEN=" + "Zx7" + TAILS[3];
const JSON_PW = '{"password": "' + "Pw1" + TAILS[4] + '"}';

let store: SurrealStore | undefined;
let work = "";

beforeAll(async () => {
  store = new SurrealStore({
    url: URL,
    get httpUrl() { return URL.replace("ws://", "http://").replace("wss://", "https://").replace("/rpc", ""); },
    user: USER, pass: PASS, ns: "laqrum_test", db: TEST_DB,
  });
  try {
    await Promise.race([
      store.initialize(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("SurrealDB connect timeout after 10s")), 10_000)),
    ]);
  } catch (e) {
    // eslint-disable-next-line no-console
    console.warn("SurrealDB not available, skipping preview-script tests:", (e as Error).message);
    store = undefined;
    return;
  }
  await store.queryExec(await readFile(resolve(REPO, "src", "engine", "schema.surql"), "utf8"));

  work = mkdtempSync(join(tmpdir(), "preview-script-"));
  mkdirSync(join(work, "scripts"));
  mkdirSync(join(work, "home"));
  copyFileSync(resolve(REPO, "scripts", "preview-stored-redaction.mjs"), join(work, "scripts", "preview-stored-redaction.mjs"));
  copyFileSync(resolve(REPO, "scripts", "surreal-cred.mjs"), join(work, "scripts", "surreal-cred.mjs"));
  symlinkSync(resolve(REPO, "node_modules"), join(work, "node_modules"), "dir");
  await build({
    entryPoints: [resolve(REPO, "src", "engine", "redact.ts")],
    outfile: join(work, "dist", "engine", "redact.js"),
    bundle: true, platform: "node", format: "esm", logLevel: "silent",
  });
}, 60_000);

afterAll(async () => {
  if (work) rmSync(work, { recursive: true, force: true });
  if (!store) return;
  try { await store.queryExec(`REMOVE DATABASE ${TEST_DB}`); } catch { /* ok */ }
  try { await store.dispose(); } catch { /* ok */ }
}, 15_000);

describe("preview-stored-redaction.mjs (read-only preview)", () => {
  it("prints counts and masked samples, but never any text of a match — even of adjacent secrets — and changes nothing", async (ctx) => {
    if (!store) return ctx.skip();
    const s = store;
    // Adjacent secrets: every pair sits well inside the 40-character sample window.
    await s.queryExec(`CREATE memory CONTENT $d`, { d: { text: `${ENV_A} plain words ${ENV_B} end`, importance: 5, category: "fact" } });
    await s.queryExec(`CREATE memory CONTENT $d`, { d: { text: `keys ${GHP} and ${STRIPE} together`, importance: 5, category: "fact" } });
    await s.queryExec(`CREATE concept CONTENT $d`, { d: { content: `config ${JSON_PW} ${ENV_B}` } });
    await s.queryExec(`CREATE turn CONTENT $d`, { d: { session_id: "s", role: "user", text: `${STRIPE}\n${GHP}\n${ENV_A}` } });
    await s.queryExec(`CREATE memory CONTENT $d`, { d: { text: "a clean memory", importance: 5, category: "fact" } });
    await s.queryExec(`CREATE soul:laqrumbrain CONTENT $d`, {
      d: { agent_id: "laqrumbrain", working_style: [`style ${GHP}`], emotional_dimensions: [], self_observations: [], earned_values: [], revisions: [] },
    });
    const before = JSON.stringify(await s.queryFirst(`SELECT * FROM memory ORDER BY id`));

    const run = spawnSync(process.execPath, [join(work, "scripts", "preview-stored-redaction.mjs"), "--samples", "20"], {
      cwd: work,
      encoding: "utf8",
      timeout: 60_000,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: join(work, "home"),
        USERPROFILE: join(work, "home"),
        SURREAL_URL: URL, SURREAL_USER: USER, SURREAL_PASS: PASS,
        SURREAL_NS: "laqrum_test", SURREAL_DB: TEST_DB,
      },
    });
    const out = `${run.stdout}\n${run.stderr}`;
    expect(run.status, out).toBe(0);

    // Nothing of any secret, in any form.
    for (const t of TAILS) expect(out.includes(t.slice(0, 12)), `leaked ${t.slice(0, 4)}…`).toBe(false);
    for (const frag of ["Fk9", "Zx7", "Pw1", "ghp_", "sk_live_"]) expect(out.includes(frag), `leaked ${frag}`).toBe(false);

    // It did its job: counts per table and masked samples.
    expect(out).toMatch(/memory\s+scanned\s+3\s+would change\s+2/);
    expect(out).toMatch(/concept\s+scanned\s+1\s+would change\s+1/);
    expect(out).toMatch(/turn\s+scanned\s+1\s+would change\s+1/);
    expect(out).toMatch(/soul\s+scanned\s+1\s+would change\s+1/);
    expect(out).toContain("«match»");
    expect(out).toContain("plain words");
    expect(out).toMatch(/total rows that would be rewritten: 5/);

    // Read-only.
    expect(JSON.stringify(await s.queryFirst(`SELECT * FROM memory ORDER BY id`))).toBe(before);
  }, 90_000);
});
