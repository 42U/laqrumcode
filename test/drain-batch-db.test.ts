/**
 * Retry bound (writepath 6b) and one-process-per-item auto-drain (6a) against
 * a real SurrealDB with the schema applied. Mock-store tests assert query
 * shape; these run the statements — the 'parked' schema change and its
 * migration, the attempt accounting, park/revert transactions, and a whole
 * drain batch with stand-in extractor processes (no real `claude` is ever
 * launched). Skips cleanly when no test database is reachable
 * (ns=laqrum_test, a fresh database per run, removed afterwards).
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeSync, readFileSync, existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SurrealStore } from "../src/engine/surreal.js";
import type { GlobalPluginState, SessionState } from "../src/engine/state.js";
import {
  handleFetchPendingWork, handleCommitWorkResults, countActionablePendingWork, claimNextWorkItem,
  revertClaimedItem, DRAIN_SESSION_DONE, MAX_WORK_ATTEMPTS, PARKED_WORK_JOB,
} from "../src/tools/pending-work.js";
import { handleMemoryHealth } from "../src/tools/memory-health.js";
import { handleIntrospect } from "../src/tools/introspect.js";
import { __testing as drain, resetDrainBackoffForTest } from "../src/daemon/auto-drain.js";
import {
  checkDrainToolAccess, isRegisteredDrainSession, UNREGISTERED_DRAIN_REFUSAL, _resetDrainRegistryForTest,
} from "../src/engine/drain-registry.js";
import { DRAIN_SCOPE_REFUSAL } from "../src/shared/tool-defs.js";

const URL = process.env.SURREAL_URL ?? "ws://127.0.0.1:8000/rpc";
const USER = process.env.SURREAL_USER ?? "root";
const PASS = process.env.SURREAL_PASS ?? "root";
const TEST_DB = `drainbatch_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
const HERE = dirname(fileURLToPath(import.meta.url));
const SCHEMA = resolve(HERE, "..", "src", "engine", "schema.surql");
const posix = process.platform !== "win32";

let store: SurrealStore | undefined;
let state: GlobalPluginState;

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
    console.warn("SurrealDB not available, skipping drain-batch-db tests:", (e as Error).message);
    store = undefined;
    return;
  }
  await store.queryExec(await readFile(SCHEMA, "utf8"));
  state = { store, embeddings: { isAvailable: () => false } } as unknown as GlobalPluginState;
}, 40_000);

afterAll(async () => {
  if (!store) return;
  try { await store.queryExec(`REMOVE DATABASE ${TEST_DB}`); } catch { /* ok */ }
  try { await store.dispose(); } catch { /* ok */ }
}, 15_000);

const itDb = (name: string, fn: (s: SurrealStore) => Promise<void>, timeout = 30_000) =>
  it(name, async (ctx) => { if (!store) return ctx.skip(); await fn(store); }, timeout);

const sess = (sessionId: string) => ({ sessionId }) as unknown as SessionState;
const parse = (r: { content: Array<{ text: string }> }) => {
  try { return JSON.parse(r.content[0].text); } catch { return r.content[0].text; }
};

let seq = 0;
/** One coalesced_extraction item with a transcript long enough to build. */
async function seedItem(s: SurrealStore, extra: Record<string, unknown> = {}): Promise<string> {
  const sid = `drain-sess-${++seq}-${Math.random().toString(36).slice(2, 8)}`;
  await s.queryExec(`CREATE turn CONTENT { session_id: $sid, role: "user", text: $t, embedding: NONE }`,
    { sid, t: `please look into the flaky daemon spawn race number ${seq} we hit yesterday` });
  await s.queryExec(`CREATE turn CONTENT { session_id: $sid, role: "assistant", text: $t, embedding: NONE }`,
    { sid, t: `done — the lock steal now verifies holder liveness first (item ${seq})` });
  const rows = await s.queryFirst<{ id: string }>(
    `CREATE pending_work CONTENT $c RETURN id`,
    { c: { work_type: "coalesced_extraction", session_id: sid, priority: 5, payload: { turn_count: 2 }, ...extra } },
  );
  return String(rows[0].id);
}

async function row(s: SurrealStore, id: string): Promise<Record<string, any>> {
  return (await s.queryFirst<Record<string, any>>(`SELECT * FROM ${id}`))[0];
}

async function clearQueue(s: SurrealStore): Promise<void> {
  // A throwaway test database: start each case from an empty queue.
  await s.queryExec(`DELETE pending_work; DELETE maintenance_runs;`);
}

describe("schema: 'parked' status and the retry-bound fields", () => {
  itDb("an install on the OLD status set upgrades: old rows stay readable and updatable, schema re-applies twice", async (s) => {
    const current = await readFile(SCHEMA, "utf8");
    // the pre-6b schema: both enum lists without 'parked'
    const old = current.split("'failed', 'parked']").join("'failed']");
    expect(old).not.toMatch(/'failed', 'parked'\]/);
    expect(current.match(/'failed', 'parked'\]/g)?.length).toBe(3);
    await s.queryExec(old);
    await clearQueue(s);
    const ids: Record<string, string> = {};
    for (const st of ["pending", "processing", "committing", "completed", "failed"]) {
      const r = await s.queryFirst<{ id: string }>(
        `CREATE pending_work CONTENT { work_type: "coalesced_extraction", session_id: $sid, status: $st } RETURN id`,
        { sid: `old-${st}`, st },
      );
      ids[st] = String(r[0].id);
    }
    // the old schema rejects 'parked'
    await expect(s.queryExec(`UPDATE ${ids.failed} SET status = "parked"`)).rejects.toThrow();
    await s.queryExec(current);
    await s.queryExec(current);
    for (const [st, id] of Object.entries(ids)) {
      const r = await row(s, id);
      expect(r.status, st).toBe(st); // the in-band normalize did not touch valid statuses
      expect(r.attempts ?? null).toBeNull(); // NONE on legacy rows = 0 attempts
    }
    // legacy rows take the new fields and the new status
    await s.queryExec(`UPDATE ${ids.pending} SET attempts = (attempts ?? 0) + 1`);
    expect((await row(s, ids.pending)).attempts).toBe(1);
    await s.queryExec(`UPDATE ${ids.failed} SET status = "parked", parked_at = time::now(), parked_reason = "x", drain_session = "d"`);
    expect((await row(s, ids.failed)).status).toBe("parked");
    // and the enum still rejects garbage
    await expect(s.queryExec(`UPDATE ${ids.completed} SET status = "bogus"`)).rejects.toThrow();
    await clearQueue(s);
  });
});

describe("6b: retry bound", () => {
  beforeEach(async () => { if (store) await clearQueue(store); _resetDrainRegistryForTest(); });

  itDb("claim → stale → claim ×3 → parked; a parked item is never served again", async (s) => {
    const id = await seedItem(s);
    const me = sess("in-session-1");
    for (let attempt = 1; attempt <= MAX_WORK_ATTEMPTS; attempt++) {
      const out = parse(await handleFetchPendingWork(state, me, {}));
      expect(out.work_id, `attempt ${attempt}`).toBe(id);
      const r = await row(s, id);
      expect(r.status).toBe("processing");
      expect(r.attempts).toBe(attempt);
      // the extractor died: make the claim stale
      await s.queryExec(`UPDATE ${id} SET processing_started_at = time::now() - 11m`);
    }
    const after = parse(await handleFetchPendingWork(state, me, {}));
    expect(after.empty).toBe(true);
    const parked = await row(s, id);
    expect(parked.status).toBe("parked");
    expect(parked.active).not.toBe(false); // kept, visible
    expect(parked.attempts).toBe(MAX_WORK_ATTEMPTS);
    expect(String(parked.parked_reason)).toMatch(/stale/);
    expect(parked.parked_at).toBeTruthy();
    // never served again, and not counted as actionable
    expect(parse(await handleFetchPendingWork(state, me, {})).empty).toBe(true);
    expect((await row(s, id)).status).toBe("parked");
    expect(await countActionablePendingWork(s)).toBe(0);
    // an error row for the park
    const runs = await s.queryFirst<{ status: string; error: string }>(`SELECT status, error FROM maintenance_runs WHERE job = $j`, { j: PARKED_WORK_JOB });
    expect(runs.length).toBe(1);
    expect(runs[0].status).toBe("error");
    expect(runs[0].error).toMatch(/unpark-work\.mjs/);
  });

  itDb("below the bound a stale claim goes back to the queue", async (s) => {
    const id = await seedItem(s);
    parse(await handleFetchPendingWork(state, sess("x"), {}));
    await s.queryExec(`UPDATE ${id} SET processing_started_at = time::now() - 11m`);
    // recovery runs at the start of the next fetch, which then re-claims it
    const again = parse(await handleFetchPendingWork(state, sess("x"), {}));
    expect(again.work_id).toBe(id);
    expect((await row(s, id)).attempts).toBe(2);
  });

  itDb("memory_health and introspect status warn while items are parked", async (s) => {
    const id = await seedItem(s);
    await s.queryExec(`UPDATE ${id} SET status = "parked", attempts = 3, parked_at = time::now(), parked_reason = "test"`);
    const health = JSON.parse((await handleMemoryHealth(state, sess("h"), {})).content[0].text);
    const d = health.diagnostics.find((x: { area: string }) => x.area === "pending_work_parked");
    expect(d?.severity).toBe("warn");
    expect(d?.message).toMatch(/1 pending_work item is PARKED/);
    const intro = (await handleIntrospect(state, sess("h"), { action: "status" })).content[0].text as string;
    expect(intro).toMatch(/WARNING: PARKED WORK/);
    expect(intro).toMatch(/coalesced_extraction: 1/);
  });

  itDb("a pending row already at the bound is parked on the next fetch; with a parked sibling it becomes the archived duplicate", async (s) => {
    const a = await seedItem(s, { attempts: 3 });
    expect(parse(await handleFetchPendingWork(state, sess("p"), {})).empty).toBe(true);
    expect((await row(s, a)).status).toBe("parked");
    // same (session, work_type) queued again, also exhausted: the 'parked'
    // triple is taken, so this one is archived instead of colliding
    const sid = (await row(s, a)).session_id;
    const b = String((await s.queryFirst<{ id: string }>(
      `CREATE pending_work CONTENT { work_type: "coalesced_extraction", session_id: $sid, attempts: 3 } RETURN id`, { sid },
    ))[0].id);
    expect(parse(await handleFetchPendingWork(state, sess("p"), {})).empty).toBe(true);
    const rb = await row(s, b);
    expect(rb.active).toBe(false);
    expect(rb.archived_status).toBe("parked");
    expect((await row(s, a)).status).toBe("parked");
  });

  itDb("drain-path accounting: the claim does not count, an unserved revert charges nothing, the serve counts", async (s) => {
    const id = await seedItem(s);
    const c = await claimNextWorkItem(state, { drainSession: "ds-1" });
    expect(c.workId).toBe(id);
    let r = await row(s, id);
    expect(r.status).toBe("processing");
    expect(r.drain_session).toBe("ds-1");
    expect(r.attempts ?? 0).toBe(0);
    expect(await revertClaimedItem(state, id, { drainSession: "someone-else", reason: "t" })).toBe("noop");
    expect(await revertClaimedItem(state, id, { drainSession: "ds-1", reason: "t" })).toBe("reverted");
    r = await row(s, id);
    expect(r.status).toBe("pending");
    expect(r.drain_session ?? null).toBeNull();
    expect(r.attempts ?? 0).toBe(0);
    // countAttempt charges one (payload build failures on the drain path)
    await claimNextWorkItem(state, { drainSession: "ds-2" });
    expect(await revertClaimedItem(state, id, { drainSession: "ds-2", reason: "t", countAttempt: true })).toBe("reverted");
    expect((await row(s, id)).attempts).toBe(1);
  });

  itDb("the commit CAS of a drain session fails once its claim was re-taken by someone else", async (s) => {
    const id = await seedItem(s);
    // in-session claim (drain_session NONE) while a stale drain child still thinks it owns the row
    parse(await handleFetchPendingWork(state, sess("human"), {}));
    const { registerDrainSession, bindDrainSession, takeDrainPayload } = await import("../src/engine/drain-registry.js");
    registerDrainSession("late-child", "haiku");
    bindDrainSession("late-child", id, { work_id: id });
    takeDrainPayload("late-child");
    const out = parse(await handleCommitWorkResults(state, sess("late-child"), { work_id: id, results: {} }));
    expect(out.skipped).toBe(true);
    expect((await row(s, id)).status).toBe("processing"); // untouched: still the human's claim
  });
});

// ── 6a: a whole batch with stand-in extractor processes ─────────────────────

interface FakeChildPlan {
  /** Runs "inside" the child, with its session id; resolves to an exit code. */
  run: (sid: string, stdoutFd: number | null) => Promise<number>;
}

function fakeChild(): ChildProcess & EventEmitter {
  const ee = new EventEmitter() as ChildProcess & EventEmitter;
  Object.assign(ee, { pid: 2_000_000_000 + Math.floor(Math.random() * 1000), unref: () => ee });
  return ee;
}

describe("6a: one fresh extractor process per item", () => {
  let cacheDir: string;
  const savedBin = process.env.LAQRUMCODE_CLAUDE_BIN;
  const holds: string[] = [];
  let released = 0;
  const holdActivity = (reason: string) => { holds.push(reason); return () => { released++; }; };

  beforeEach(async () => {
    if (store) await clearQueue(store);
    _resetDrainRegistryForTest();
    resetDrainBackoffForTest();
    cacheDir = mkdtempSync(join(tmpdir(), "drain-batch-"));
    process.env.LAQRUMCODE_CLAUDE_BIN = process.execPath; // any existing file: it is never executed
    drain.resetClaudeBinCache();
    holds.length = 0;
    released = 0;
  });
  afterEach(() => {
    drain.setDrainSpawnForTest(null);
    drain.resetClaudeBinCache();
    if (savedBin === undefined) delete process.env.LAQRUMCODE_CLAUDE_BIN; else process.env.LAQRUMCODE_CLAUDE_BIN = savedBin;
    rmSync(cacheDir, { recursive: true, force: true });
  });

  const opts = (extra: Record<string, unknown> = {}) => ({
    threshold: 1, intervalMs: 0, cacheDir, maxDaily: 0, itemsPerRun: 10,
    itemTimeoutMs: 20_000, killGraceMs: 500, holdActivity, ...extra,
  });

  /** Launcher that runs `plan` in-process as the "child". */
  function useFake(plan: FakeChildPlan, launches: Array<{ sid: string; args: string[]; env: Record<string, string | undefined> }>) {
    drain.setDrainSpawnForTest((_cmd, args, options) => {
      const env = (options as { env: Record<string, string | undefined> }).env;
      const sid = String(env.LAQRUMCODE_SESSION_ID);
      launches.push({ sid, args, env });
      const stdio = (options as { stdio: unknown }).stdio;
      const fd = Array.isArray(stdio) && typeof stdio[1] === "number" ? stdio[1] : null;
      const child = fakeChild();
      // The real fd is closed by the parent right after spawn returns, so the
      // plan gets it synchronously (like a real child that inherited it).
      const done = plan.run(sid, fd);
      done.then((code) => setImmediate(() => child.emit("exit", code, null)), () => setImmediate(() => child.emit("exit", 1, null)));
      return child;
    });
  }

  itDb("each item gets its own process and session; a child sees only its item; the batch drains the queue", async (s) => {
    const ids = [await seedItem(s), await seedItem(s), await seedItem(s)];
    const launches: Array<{ sid: string; args: string[]; env: Record<string, string | undefined> }> = [];
    const seen: Array<{ sid: string; got: string; second: unknown; otherCommit: unknown; scope: string | null; live: boolean }> = [];
    const afterCommit: unknown[] = [];
    useFake({
      run: async (sid) => {
        const got = parse(await handleFetchPendingWork(state, sess(sid), {}));
        const second = parse(await handleFetchPendingWork(state, sess(sid), {}));
        const other = ids.find((i) => i !== got.work_id)!;
        const otherCommit = parse(await handleCommitWorkResults(state, sess(sid), { work_id: other, results: {} }));
        seen.push({ sid, got: got.work_id, second, otherCommit, scope: checkDrainToolAccess("core_memory", sid, true), live: isRegisteredDrainSession(sid) });
        // stand-in for a successful commit
        await s.queryExec(`UPDATE ${got.work_id} SET status = "completed", completed_at = time::now()`);
        afterCommit.push(parse(await handleFetchPendingWork(state, sess(sid), {})));
        return 0;
      },
    }, launches);

    const r = await drain.runDrainBatch(state, opts(), "test");
    expect(r).toMatchObject({ spawned: true, items: 3 });
    // once committed, the session's fetch is "done"
    expect(afterCommit).toEqual([DRAIN_SESSION_DONE, DRAIN_SESSION_DONE, DRAIN_SESSION_DONE]);
    expect(launches).toHaveLength(3);
    expect(new Set(launches.map((l) => l.sid)).size).toBe(3); // a fresh session per item
    for (const l of launches) {
      expect(l.env.LAQRUMCODE_DRAIN_SESSION).toBe("1");
      expect(l.args.slice(-2)[0]).toBe("--");
      expect(l.args.join(" ")).not.toMatch(/drain-sess-/); // no payload in argv
      const cfg = JSON.parse(readFileSync(join(cacheDir, "auto-drain-mcp.json"), "utf8"));
      expect(typeof cfg.mcpServers.plugin_laqrumcode_laqrumcode.env.LAQRUMCODE_SESSION_ID).toBe("string");
    }
    expect(new Set(seen.map((x) => x.got))).toEqual(new Set(ids)); // each item exactly once
    for (const x of seen) {
      // 2026-12 (review finding 11): a repeat fetch before the commit gets the
      // SAME item again (idempotent; charged once — attempts stay 1 below).
      // It used to answer "done".
      expect((x.second as { work_id?: string }).work_id).toBe(x.got);
      expect(x.otherCommit).toMatchObject({ success: false, refused: true });
      expect(x.scope).toBe(DRAIN_SCOPE_REFUSAL);
      expect(x.live).toBe(true);
    }
    for (const id of ids) {
      const rr = await row(s, id);
      expect(rr.status).toBe("completed");
      expect(rr.attempts).toBe(1);
    }
    // finished sessions are retired: refused, not treated as ordinary sessions
    expect(parse(await handleFetchPendingWork(state, sess(launches[0].sid), {}))).toBe(UNREGISTERED_DRAIN_REFUSAL);
    // the daemon was held for the whole batch and released once; lock released
    expect(holds).toEqual(["auto-drain batch"]);
    expect(released).toBe(1);
    expect(existsSync(join(cacheDir, "auto-drain.pid"))).toBe(false);
    const runs = await s.queryFirst<{ status: string; rows_affected: number }>(`SELECT status, rows_affected FROM maintenance_runs WHERE job = "autoDrain"`);
    expect(runs.map((x) => x.status)).toEqual(["ok", "ok", "ok"]);
  });

  // Soul v2: soul work is served only to an opus extractor the daemon
  // launched; the model is chosen per item, so with the default (lite, haiku)
  // extractor a soul item still runs on opus, and a due consolidation starts
  // a batch even below the queue threshold.
  itDb("soul work runs in an opus extractor even when the default is haiku; a due consolidation bypasses the threshold", async (s) => {
    const savedModel = process.env.LAQRUMCODE_AUTO_DRAIN_MODEL;
    delete process.env.LAQRUMCODE_AUTO_DRAIN_MODEL;
    try {
      await s.queryExec(`DELETE soul`);
      await s.queryExec(`CREATE soul:laqrumbrain CONTENT {
        agent_id: "laqrumbrain", working_style: [], emotional_dimensions: [], self_observations: [], earned_values: [],
        format: 2, migration_state: 'done', version: 3, body: 'I work carefully.', entries: [],
        overflow: { id: 'o1', text: 'I learned to check twice before I act on a guess.', evidence: [] },
        consolidation: { state: 'pending', mode: 'normal', failures: 0 } }`);
      const soulItem = String((await s.queryFirst<{ id: string }>(`CREATE pending_work CONTENT { work_type: "soul_consolidate", session_id: "soul", priority: 0 } RETURN id`))[0].id);
      const normal = await seedItem(s);
      const launches: Array<{ sid: string; args: string[]; env: Record<string, string | undefined> }> = [];
      const got: Record<string, string> = {};
      useFake({
        run: async (sid) => {
          const p = parse(await handleFetchPendingWork(state, sess(sid), {}));
          got[sid] = p.work_type;
          await s.queryExec(`UPDATE ${p.work_id} SET status = "completed", completed_at = time::now()`);
          return 0;
        },
      }, launches);
      // threshold 5 > the 2 queued items: only the due consolidation starts it
      const r = await drain.runDrainBatch(state, opts({ threshold: 5 }), "test");
      expect(r).toMatchObject({ spawned: true, items: 2 });
      const modelOf = (l: { args: string[] }) => l.args[l.args.indexOf("--model") + 1];
      const agentOf = (l: { args: string[] }) => l.args[l.args.indexOf("--agent") + 1];
      expect(got[launches[0].sid]).toBe("soul_consolidate");
      expect(modelOf(launches[0])).toBe("opus");
      expect(agentOf(launches[0])).toBe("laqrumcode:memory-extractor");
      expect(got[launches[1].sid]).toBe("coalesced_extraction");
      expect(modelOf(launches[1])).toBe("haiku");
      expect(agentOf(launches[1])).toBe("laqrumcode:memory-extractor-lite");
      expect((await row(s, soulItem)).status).toBe("completed");
      expect((await row(s, normal)).status).toBe("completed");
    } finally {
      if (savedModel === undefined) delete process.env.LAQRUMCODE_AUTO_DRAIN_MODEL; else process.env.LAQRUMCODE_AUTO_DRAIN_MODEL = savedModel;
      await s.queryExec(`DELETE soul`);
    }
  });

  // 2026-12 review finding 9: the soul lane is tried first, and a soul item
  // that fast-failed (opus unusable: no access, its own rate limit) stopped the
  // batch and fed the SHARED backoff, so normal extraction was throttled by
  // soul failures. Now a soul failure feeds only the soul lane's own backoff
  // and the batch falls through to the normal lane.
  itDb("a failing soul item never stops the batch or feeds the shared backoff; the soul lane backs off on its own", async (s) => {
    const savedModel = process.env.LAQRUMCODE_AUTO_DRAIN_MODEL;
    delete process.env.LAQRUMCODE_AUTO_DRAIN_MODEL;
    try {
      await s.queryExec(`DELETE soul`);
      await s.queryExec(`CREATE soul:laqrumbrain CONTENT {
        agent_id: "laqrumbrain", working_style: [], emotional_dimensions: [], self_observations: [], earned_values: [],
        format: 2, migration_state: 'done', version: 3, body: 'I work carefully.', entries: [],
        overflow: { id: 'o1', text: 'I learned to check twice before I act on a guess.', evidence: [] },
        consolidation: { state: 'pending', mode: 'normal', failures: 0 } }`);
      const soulItem = String((await s.queryFirst<{ id: string }>(`CREATE pending_work CONTENT { work_type: "soul_consolidate", session_id: "soul", priority: 0 } RETURN id`))[0].id);
      const normals = [await seedItem(s), await seedItem(s)];
      const launches: Array<{ sid: string; args: string[]; env: Record<string, string | undefined> }> = [];
      const modelOf = (l: { args: string[] }) => l.args[l.args.indexOf("--model") + 1];
      useFake({
        run: async (sid, fd) => {
          const l = launches.find((x) => x.sid === sid)!;
          if (modelOf(l) === "opus") {
            // opus unusable: the CLI dies at once with an API error, nothing fetched
            if (fd !== null) writeSync(fd, "API Error: 403 model not available on this account\n");
            return 1;
          }
          const p = parse(await handleFetchPendingWork(state, sess(sid), {}));
          await s.queryExec(`UPDATE ${p.work_id} SET status = "completed", completed_at = time::now()`);
          return 0;
        },
      }, launches);

      const r = await drain.runDrainBatch(state, opts(), "test");
      // soul (failed) + both normal items: the batch went on
      expect(launches.map(modelOf)).toEqual(["opus", "haiku", "haiku"]);
      expect(r).toMatchObject({ spawned: true, items: 3 });
      for (const id of normals) expect((await row(s, id)).status).toBe("completed");
      const soulRow = await row(s, soulItem);
      expect(soulRow.status).toBe("pending");
      expect(soulRow.attempts ?? 0).toBe(0);
      expect(drain.backoffState()).toMatchObject({ consecutiveFastFailures: 0, drainCooldownUntil: 0, consecutiveNonCommits: 0 });
      expect(drain.soulLaneBackoffState().consecutiveFastFailures).toBe(1);

      // Two more failing soul runs open the soul lane's cooldown; normal work
      // keeps flowing in every batch, and once the soul lane is cooling down
      // the batch does not even try it.
      for (let i = 0; i < 2; i++) {
        await seedItem(s);
        launches.length = 0;
        await drain.runDrainBatch(state, opts(), "test");
        expect(launches.map(modelOf)).toEqual(["opus", "haiku"]);
      }
      expect(drain.soulLaneBackoffState().consecutiveFastFailures).toBe(3);
      expect(drain.soulLaneBackoffState().drainCooldownUntil).toBeGreaterThan(Date.now());
      expect(drain.backoffState().consecutiveFastFailures).toBe(0);
      const last = await seedItem(s);
      launches.length = 0;
      await drain.runDrainBatch(state, opts(), "test");
      expect(launches.map(modelOf)).toEqual(["haiku"]);
      expect((await row(s, last)).status).toBe("completed");
    } finally {
      if (savedModel === undefined) delete process.env.LAQRUMCODE_AUTO_DRAIN_MODEL; else process.env.LAQRUMCODE_AUTO_DRAIN_MODEL = savedModel;
      await s.queryExec(`DELETE soul`);
    }
  });

  itDb("a child that dies at once: its item is back in the queue immediately with no attempt charged, the batch stops, the error row carries the redacted log tail", async (s) => {
    const a = await seedItem(s);
    const b = await seedItem(s);
    const launches: Array<{ sid: string; args: string[]; env: Record<string, string | undefined> }> = [];
    useFake({
      run: async (_sid, fd) => {
        if (fd !== null) writeSync(fd, "error: unknown option '--strict-mcp-config'\nauth sk-ant-api03-" + "z".repeat(90) + "\n");
        return 1;
      },
    }, launches);
    const r = await drain.runDrainBatch(state, opts(), "test");
    expect(launches).toHaveLength(1); // stopped at the first fast failure
    expect(r.items).toBe(1);
    const ra = await row(s, a);
    const first = ra.status === "pending" && (ra.attempts ?? 0) === 0 ? ra : await row(s, b);
    expect(first.status).toBe("pending");
    expect(first.attempts ?? 0).toBe(0);
    expect(first.drain_session ?? null).toBeNull();
    expect((await row(s, a)).status).toBe("pending");
    expect((await row(s, b)).status).toBe("pending");
    expect(drain.backoffState().consecutiveFastFailures).toBe(1);
    const runs = await s.queryFirst<{ status: string; error: string }>(`SELECT status, error FROM maintenance_runs WHERE job = "autoDrain"`);
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe("error");
    expect(runs[0].error).toMatch(/\| log tail: .*unknown option '--strict-mcp-config'/);
    expect(runs[0].error).not.toMatch(/zzzzzzzz/);
    expect(runs[0].error).not.toMatch(/\n/);
  });

  itDb("the runtime cap ends the whole process tree (SIGTERM, then SIGKILL) and the fetched item is reverted at once — parked when that was its last attempt", async (s) => {
    const id = await seedItem(s, { attempts: MAX_WORK_ATTEMPTS - 1 });
    const pidFile = join(cacheDir, "grandchild.pid");
    let leader = 0;
    drain.setDrainSpawnForTest((_cmd, _args, options) => {
      const sid = String((options as { env: Record<string, string> }).env.LAQRUMCODE_SESSION_ID);
      // A real process that ignores SIGTERM and starts a grandchild (like the
      // CLI starting its MCP relay) — only a group SIGKILL ends both.
      const script =
        "process.on('SIGTERM',()=>{});" +
        "const g=require('child_process').spawn(process.execPath,['-e','process.on(\"SIGTERM\",()=>{});setInterval(()=>{},1000)'],{stdio:'ignore'});" +
        `require('fs').writeFileSync(${JSON.stringify(pidFile)},String(g.pid));` +
        "setInterval(()=>{},1000);";
      const child = spawn(process.execPath, ["-e", script], { ...(options as object), shell: false });
      leader = child.pid ?? 0;
      // the extractor fetched its item before hanging
      void handleFetchPendingWork(state, sess(sid), {});
      return child;
    });
    const started = Date.now();
    const r = await drain.runDrainBatch(state, opts({ itemTimeoutMs: 1_500, killGraceMs: 500 }), "test");
    expect(r.items).toBe(1);
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_500);
    const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; } };
    expect(leader).toBeGreaterThan(0);
    expect(alive(leader)).toBe(false);
    if (posix) {
      const g = Number(readFileSync(pidFile, "utf8"));
      // the group SIGKILL reached the grandchild too (give the kernel a moment)
      for (let i = 0; i < 20 && alive(g); i++) await new Promise((res) => setTimeout(res, 50));
      expect(alive(g)).toBe(false);
    }
    const rr = await row(s, id);
    expect(rr.attempts).toBe(MAX_WORK_ATTEMPTS);
    expect(rr.status).toBe("parked");
    expect(String(rr.parked_reason)).toMatch(/runtime cap/);
    expect(drain.backoffState().consecutiveFastFailures).toBe(1); // a timeout feeds the backoff
    const runs = await s.queryFirst<{ status: string; error: string }>(`SELECT status, error FROM maintenance_runs WHERE job = "autoDrain"`);
    expect(runs[0].status).toBe("error");
    expect(runs[0].error).toMatch(/runtime cap/);
    expect(released).toBe(1);
  }, 30_000);

  itDb("a launch failure returns the item without charging an attempt and stops the batch", async (s) => {
    const id = await seedItem(s);
    await seedItem(s);
    let calls = 0;
    drain.setDrainSpawnForTest(() => { calls++; throw new Error("spawn EMFILE"); });
    const r = await drain.runDrainBatch(state, opts(), "test");
    expect(calls).toBe(1);
    expect(r.spawned).toBe(true); // one launch attempted, counted as a fast failure
    const rr = await row(s, id);
    expect(rr.status).toBe("pending");
    expect(rr.attempts ?? 0).toBe(0);
    expect(drain.backoffState().consecutiveFastFailures).toBe(1);
    expect(released).toBe(1);
  });

  itDb("nothing to do: no lock, no hold, no launch", async () => {
    let calls = 0;
    drain.setDrainSpawnForTest(() => { calls++; return fakeChild(); });
    const r = await drain.runDrainBatch(state, opts(), "test");
    expect(r.spawned).toBe(false);
    expect(r.reason).toMatch(/queue=0/);
    expect(calls).toBe(0);
    expect(holds).toEqual([]);
  });

  itDb("the batch stops at itemsPerRun", async (s) => {
    for (let i = 0; i < 4; i++) await seedItem(s);
    const launches: Array<{ sid: string; args: string[]; env: Record<string, string | undefined> }> = [];
    useFake({
      run: async (sid) => {
        const got = parse(await handleFetchPendingWork(state, sess(sid), {}));
        await s.queryExec(`UPDATE ${got.work_id} SET status = "completed"`);
        return 0;
      },
    }, launches);
    const r = await drain.runDrainBatch(state, opts({ itemsPerRun: 2 }), "test");
    expect(r.items).toBe(2);
    expect(launches).toHaveLength(2);
    expect(await countActionablePendingWork(s)).toBe(2);
  });
});
