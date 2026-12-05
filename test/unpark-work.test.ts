/**
 * Live tests for scripts/unpark-work.mjs — the operator-only tool for parked
 * pending_work items (retry bound, writepath design 6b). Runs the real script
 * against a throwaway database with the production schema applied (so the
 * status enum and the one-active-row-per-(session, work_type, status) index
 * are in force). Nothing is ever DELETEd: dismiss archives, requeue resets.
 * Skips cleanly when no test database is reachable (ns=laqrum_test).
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { Surreal } from "surrealdb";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile } from "node:fs/promises";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const execFileP = promisify(execFile);
const URL = process.env.SURREAL_URL ?? "ws://127.0.0.1:8000/rpc";
const USER = process.env.SURREAL_USER ?? "root";
const PASS = process.env.SURREAL_PASS ?? "root";
const TEST_NS = "laqrum_test";
const TEST_DB = `unpark_test_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(REPO, "scripts", "unpark-work.mjs");

let db: Surreal | undefined;

function run(args: string[]) {
  return execFileP(process.execPath, [SCRIPT, ...args], {
    env: { ...process.env, SURREAL_URL: URL, SURREAL_USER: USER, SURREAL_PASS: PASS, SURREAL_NS: TEST_NS, SURREAL_DB: TEST_DB },
    cwd: REPO,
  });
}
async function rows<T>(sql: string, vars?: Record<string, unknown>): Promise<T[]> {
  const r = (await db!.query(sql, vars)) as unknown[];
  return (r[r.length - 1] ?? []) as T[];
}
async function parked(session: string, extra = ""): Promise<string> {
  const r = await rows<{ id: unknown }>(
    `CREATE pending_work CONTENT { work_type: "coalesced_extraction", session_id: $s, status: "parked", attempts: 3, parked_at: time::now(), parked_reason: "stale: no commit" ${extra} } RETURN id`,
    { s: session },
  );
  return String(r[0].id);
}

beforeAll(async () => {
  try {
    await Promise.race([
      (async () => {
        const s = new Surreal();
        await s.connect(URL);
        await s.signin({ username: USER, password: PASS });
        await s.use({ namespace: TEST_NS, database: TEST_DB });
        db = s;
      })(),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error("SurrealDB connect timeout after 10s")), 10_000)),
    ]);
  } catch (e) {
    // eslint-disable-next-line no-console
    console.warn("SurrealDB not available, skipping unpark-work tests:", (e as Error).message);
    db = undefined;
    return;
  }
  await db!.query(await readFile(join(REPO, "src", "engine", "schema.surql"), "utf8"));
}, 40_000);

afterAll(async () => {
  if (!db) return;
  try { await db.query(`REMOVE DATABASE ${TEST_DB}`); } catch { /* ok */ }
  try { await db.close(); } catch { /* ok */ }
}, 15_000);

beforeEach(async () => {
  if (db) await db.query(`DELETE pending_work; DELETE maintenance_runs;`);
});

const itDb = (name: string, fn: () => Promise<void>) => it(name, async (ctx) => { if (!db) return ctx.skip(); await fn(); }, 60_000);

describe("scripts/unpark-work.mjs", () => {
  itDb("lists parked items and changes nothing without --commit", async () => {
    const id = await parked("s-list");
    const { stdout } = await run([]);
    expect(stdout).toMatch(/1 parked pending_work item/);
    expect(stdout).toContain(id);
    expect(stdout).toMatch(/reason: stale: no commit/);
    const dry = await run(["--requeue"]);
    expect(dry.stdout).toMatch(/dry run/);
    expect((await rows<{ status: string }>(`SELECT status FROM ${id}`))[0].status).toBe("parked");
  });

  itDb("--requeue --commit puts items back in the queue with attempts reset, and clears the health error", async () => {
    // refunds / validation_rejects (final review N1, N8) reset with attempts
    const id = await parked("s-requeue", `, drain_session: "old-child", refunds: 2, validation_rejects: 2`);
    await db!.query(`CREATE maintenance_runs CONTENT { job: "pendingWorkParked", status: "error", error: "x" }`);
    const { stdout } = await run(["--requeue", "--commit"]);
    expect(stdout).toMatch(/Requeued 1 item/);
    expect(stdout).toMatch(/No parked items remain/);
    const r = (await rows<Record<string, unknown>>(`SELECT * FROM ${id}`))[0];
    expect(r.status).toBe("pending");
    expect(r.attempts).toBe(0);
    expect(r.parked_at ?? null).toBeNull();
    expect(r.parked_reason ?? null).toBeNull();
    expect(r.drain_session ?? null).toBeNull();
    expect(r.refunds ?? null).toBeNull();
    expect(r.validation_rejects ?? null).toBeNull();
    const runs = await rows<{ status: string }>(`SELECT status, ran_at FROM maintenance_runs WHERE job = "pendingWorkParked" ORDER BY ran_at DESC`);
    expect(runs[0].status).toBe("ok");
  });

  itDb("a requeue that would duplicate an already-queued item is skipped, not forced", async () => {
    const id = await parked("s-dup");
    await db!.query(`CREATE pending_work CONTENT { work_type: "coalesced_extraction", session_id: "s-dup" }`);
    const { stdout } = await run(["--requeue", "--commit"]);
    expect(stdout).toMatch(/skip .* already queued/);
    expect(stdout).toMatch(/Requeued 0 item\(s\), skipped 1/);
    expect((await rows<{ status: string }>(`SELECT status FROM ${id}`))[0].status).toBe("parked");
  });

  itDb("--dismiss --commit archives (never deletes) and --id targets one item", async () => {
    const a = await parked("s-a");
    const b = await parked("s-b");
    const { stdout } = await run(["--dismiss", "--id", a.split(":")[1], "--commit"]);
    expect(stdout).toMatch(/Dismissed 1 item/);
    const ra = (await rows<Record<string, unknown>>(`SELECT * FROM ${a}`))[0];
    expect(ra).toBeTruthy(); // still there
    expect(ra.active).toBe(false);
    expect(ra.archive_reason).toBe("parked_dismissed");
    expect((await rows<{ status: string }>(`SELECT status FROM ${b}`))[0].status).toBe("parked");
    // b is still parked: the health error is not cleared yet
    expect(await rows(`SELECT * FROM maintenance_runs WHERE status = "ok"`)).toHaveLength(0);
  });

  itDb("rejects an --id that is not a pending_work record id", async () => {
    await expect(run(["--requeue", "--id", "memory:abc", "--commit"])).rejects.toThrow(/not a pending_work id/);
    await expect(run(["--requeue", "--id", "x; DELETE pending_work", "--commit"])).rejects.toThrow(/not a pending_work id/);
  });
});
