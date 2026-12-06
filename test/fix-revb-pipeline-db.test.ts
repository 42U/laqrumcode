/**
 * 2026-12 adversarial review of the background extractor pipeline (rev-b),
 * findings 1, 4, 5, 6, 7, 9, 11 and 13 — against a real SurrealDB with the
 * schema applied, so every changed statement actually runs. Skips cleanly when
 * no test database is reachable (ns=laqrum_test, a fresh database per run,
 * removed afterwards). No real `claude` is ever launched: drain children are
 * in-process stand-ins.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import type { TestContext } from "vitest";
import { EventEmitter } from "node:events";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeSync, mkdirSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SurrealStore } from "../src/engine/surreal.js";
import type { GlobalPluginState, SessionState } from "../src/engine/state.js";
import {
  handleFetchPendingWork, handleCommitWorkResults, claimNextWorkItem, revertClaimedItem,
  DRAIN_SESSION_DONE, MAX_WORK_ATTEMPTS, MAX_DRAIN_REFUNDS, RESULT_MAX_REJECTS, GRADUATION_SKILLS_MAX,
} from "../src/tools/pending-work.js";
import { handleIntrospect } from "../src/tools/introspect.js";
import { __testing as drain, resetDrainBackoffForTest, stopDrainScheduler } from "../src/daemon/auto-drain.js";
import {
  registerDrainSession, bindDrainSession, _resetDrainRegistryForTest,
} from "../src/engine/drain-registry.js";
import { log } from "../src/engine/log.js";
import { runGuardedTool, type GuardedToolResult } from "../src/engine/write-guard.js";
import { MODEL_RESULTS_MAX_CHARS } from "../src/engine/model-json.js";

const URL = process.env.SURREAL_URL ?? "ws://127.0.0.1:8000/rpc";
const USER = process.env.SURREAL_USER ?? "root";
const PASS = process.env.SURREAL_PASS ?? "root";
const TEST_DB = `revb_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "..");
const SCHEMA = resolve(REPO, "src", "engine", "schema.surql");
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
    console.warn("SurrealDB not available, skipping rev-b pipeline DB tests:", (e as Error).message);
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

const itDb = (name: string, fn: (s: SurrealStore, ctx: TestContext) => Promise<void>, timeout = 30_000) =>
  it(name, async (ctx) => { if (!store) return ctx.skip(); await fn(store, ctx); }, timeout);

const sess = (sessionId: string) => ({ sessionId }) as unknown as SessionState;
const parse = (r: { content: Array<{ text: string }> }) => {
  try { return JSON.parse(r.content[0].text); } catch { return r.content[0].text; }
};

let seq = 0;
async function seedTurns(s: SurrealStore, sid: string): Promise<void> {
  await s.queryExec(`CREATE turn CONTENT { session_id: $sid, role: "user", text: $t, embedding: NONE }`,
    { sid, t: `please look into the flaky daemon spawn race number ${seq} we hit yesterday` });
  await s.queryExec(`CREATE turn CONTENT { session_id: $sid, role: "assistant", text: $t, embedding: NONE }`,
    { sid, t: `done — the lock steal now verifies holder liveness first (item ${seq})` });
}
async function seedItem(s: SurrealStore, extra: Record<string, unknown> = {}, sid?: string): Promise<string> {
  const session = sid ?? `revb-sess-${++seq}-${Math.random().toString(36).slice(2, 8)}`;
  if (!sid) await seedTurns(s, session);
  const rows = await s.queryFirst<{ id: string }>(
    `CREATE pending_work CONTENT $c RETURN id`,
    { c: { work_type: "coalesced_extraction", session_id: session, priority: 5, payload: { turn_count: 2 }, ...extra } },
  );
  return String(rows[0].id);
}
async function row(s: SurrealStore, id: string): Promise<Record<string, any>> {
  return (await s.queryFirst<Record<string, any>>(`SELECT * FROM ${id}`))[0];
}
async function clearQueue(s: SurrealStore): Promise<void> {
  await s.queryExec(`DELETE pending_work; DELETE maintenance_runs; DELETE causal_chain; DELETE skill;`);
}

// ── Finding 1: a sibling only blocks a revert / park in the TARGET status ────

describe("finding 1: revert/park archives only for a sibling in the target status", () => {
  beforeEach(async () => { if (store) await clearQueue(store); _resetDrainRegistryForTest(); });

  itDb("a resumed session's second extraction with a COMPLETED sibling goes back to the queue, not to the archive", async (s) => {
    const sid = `resumed-${Math.random().toString(36).slice(2, 8)}`;
    await seedTurns(s, sid);
    const first = await seedItem(s, {}, sid);
    await s.queryExec(`UPDATE ${first} SET status = "completed"`);
    const second = await seedItem(s, {}, sid);
    registerDrainSession("ds-a", "haiku");
    const claim = await claimNextWorkItem(state, { drainSession: "ds-a" });
    expect(claim.workId).toBe(second);
    bindDrainSession("ds-a", second, claim.payload);
    parse(await handleFetchPendingWork(state, sess("ds-a"), {}));
    // the child failed (an API blip): pre-fix this returned "archived"
    expect(await revertClaimedItem(state, second, { drainSession: "ds-a", reason: "exited code=1" })).toBe("reverted");
    const r = await row(s, second);
    expect(r.active).not.toBe(false);
    expect(r.status).toBe("pending");
    // and it is claimable again
    registerDrainSession("ds-b", "haiku");
    expect((await claimNextWorkItem(state, { drainSession: "ds-b" })).workId).toBe(second);
  });

  itDb("a FAILED or PARKED sibling does not archive a revert either; a PENDING sibling does (it will do this work)", async (s) => {
    const sid = `sib-${Math.random().toString(36).slice(2, 8)}`;
    await seedTurns(s, sid);
    const failed = await seedItem(s, {}, sid);
    await s.queryExec(`UPDATE ${failed} SET status = "failed"`);
    const parked = await seedItem(s, {}, sid);
    await s.queryExec(`UPDATE ${parked} SET status = "parked"`);
    const mine = await seedItem(s, {}, sid);
    await s.queryExec(`UPDATE ${mine} SET status = "processing", drain_session = "d1", attempts = 1`);
    expect(await revertClaimedItem(state, mine, { drainSession: "d1", reason: "t" })).toBe("reverted");
    expect((await row(s, mine)).status).toBe("pending");
    // now a pending sibling exists for this session: the next revert of another
    // claimed row archives that row (the pending one is canonical)
    const dup = await seedItem(s, {}, sid);
    await s.queryExec(`UPDATE ${dup} SET status = "processing", drain_session = "d2", attempts = 1`);
    expect(await revertClaimedItem(state, dup, { drainSession: "d2", reason: "t" })).toBe("archived");
    const rd = await row(s, dup);
    expect(rd.active).toBe(false);
    expect(rd.archived_status).toBe("pending");
    expect(rd.archive_reason).toBe("revert_sibling_won");
  });

  itDb("at the retry bound: a pending/completed sibling does not block the PARK; a parked sibling archives it", async (s) => {
    const sid = `park-${Math.random().toString(36).slice(2, 8)}`;
    await seedTurns(s, sid);
    const done = await seedItem(s, {}, sid);
    await s.queryExec(`UPDATE ${done} SET status = "completed"`);
    const a = await seedItem(s, {}, sid);
    await s.queryExec(`UPDATE ${a} SET status = "processing", drain_session = "pa", attempts = ${MAX_WORK_ATTEMPTS}`);
    expect(await revertClaimedItem(state, a, { drainSession: "pa", reason: "t" })).toBe("parked");
    expect((await row(s, a)).status).toBe("parked");
    const b = await seedItem(s, {}, sid);
    await s.queryExec(`UPDATE ${b} SET status = "processing", drain_session = "pb", attempts = ${MAX_WORK_ATTEMPTS}`);
    expect(await revertClaimedItem(state, b, { drainSession: "pb", reason: "t" })).toBe("archived");
    expect((await row(s, b)).archived_status).toBe("parked");
  });

  itDb("stale recovery: a stuck claim with a completed sibling is returned to the queue, not archived", async (s) => {
    const sid = `stale-${Math.random().toString(36).slice(2, 8)}`;
    await seedTurns(s, sid);
    const first = await seedItem(s, {}, sid);
    await s.queryExec(`UPDATE ${first} SET status = "completed"`);
    const stuck = await seedItem(s, {}, sid);
    await s.queryExec(`UPDATE ${stuck} SET status = "processing", attempts = 1, processing_started_at = time::now() - 11m`);
    // recovery runs at the start of the next claim, which then takes it again
    const again = parse(await handleFetchPendingWork(state, sess("human"), {}));
    expect(again.work_id).toBe(stuck);
    const r = await row(s, stuck);
    expect(r.active).not.toBe(false);
    expect(r.attempts).toBe(2);
  });

  itDb("the later commit of a reverted row whose session already has a completed sibling archives cleanly (no UNIQUE collision)", async (s) => {
    const sid = `commit-${Math.random().toString(36).slice(2, 8)}`;
    await seedTurns(s, sid);
    const first = await seedItem(s, {}, sid);
    await s.queryExec(`UPDATE ${first} SET status = "completed"`);
    const second = await seedItem(s, {}, sid);
    const out = parse(await handleFetchPendingWork(state, sess("human"), {}));
    expect(out.work_id).toBe(second);
    const res = parse(await handleCommitWorkResults(state, sess("human"), { work_id: second, results: { concepts: [] } }));
    expect(res.success).toBe(true);
    const r = await row(s, second);
    expect(r.active).toBe(false);
    expect(r.archived_status).toBe("completed");
  });
});

// ── Finding 7: commit binding for sessions without a drain binding ──────────

describe("finding 7: a session without a drain binding commits only rows no drain session holds", () => {
  beforeEach(async () => { if (store) await clearQueue(store); _resetDrainRegistryForTest(); });

  itDb("an ordinary session cannot commit an item bound to a live drain child", async (s) => {
    const id = await seedItem(s);
    registerDrainSession("live-drain", "haiku");
    const c = await claimNextWorkItem(state, { drainSession: "live-drain" });
    bindDrainSession("live-drain", c.workId!, c.payload);
    parse(await handleFetchPendingWork(state, sess("live-drain"), {}));
    const out = parse(await handleCommitWorkResults(state, sess("normal-user"), { work_id: id, results: { concepts: [] } }));
    expect(out.skipped).toBe(true);
    const r = await row(s, id);
    expect(r.status).toBe("processing");
    expect(r.drain_session).toBe("live-drain");
  });

  itDb("after a daemon restart (registry lost) an untagged commit carrying the old drain session id is refused", async (s) => {
    const id = await seedItem(s);
    registerDrainSession("old-drain", "haiku");
    const c = await claimNextWorkItem(state, { drainSession: "old-drain" });
    bindDrainSession("old-drain", c.workId!, c.payload);
    parse(await handleFetchPendingWork(state, sess("old-drain"), {}));
    _resetDrainRegistryForTest(); // the restart
    const out = parse(await handleCommitWorkResults(state, sess("old-drain"), { work_id: id, results: { concepts: [] } }));
    expect(out.skipped).toBe(true);
    expect((await row(s, id)).status).toBe("processing");
  });

  itDb("an in-session claim (drain_session NONE) still commits", async (s) => {
    const id = await seedItem(s);
    expect(parse(await handleFetchPendingWork(state, sess("me"), {})).work_id).toBe(id);
    const out = parse(await handleCommitWorkResults(state, sess("me"), { work_id: id, results: { concepts: [] } }));
    expect(out.success).toBe(true);
    expect((await row(s, id)).status).toBe("completed");
  });
});

// ── Finding 11: idempotent fetch for a registered drain session ─────────────

describe("finding 11: a repeated drain fetch re-serves the same item, charged once", () => {
  beforeEach(async () => { if (store) await clearQueue(store); _resetDrainRegistryForTest(); });

  itDb("lost response → retry gets the same payload; after the commit every fetch is done; never another item", async (s) => {
    const id = await seedItem(s);
    const other = await seedItem(s);
    registerDrainSession("rs", "haiku");
    const c = await claimNextWorkItem(state, { drainSession: "rs" });
    bindDrainSession("rs", c.workId!, c.payload);
    const first = parse(await handleFetchPendingWork(state, sess("rs"), {}));
    const retry = parse(await handleFetchPendingWork(state, sess("rs"), {}));
    expect(retry).toEqual(first);
    expect(first.work_id).toBe(c.workId);
    expect([id, other]).toContain(first.work_id);
    expect((await row(s, c.workId!)).attempts).toBe(1);
    const res = parse(await handleCommitWorkResults(state, sess("rs"), { work_id: c.workId, results: { concepts: [] } }));
    expect(res.success).toBe(true);
    expect(parse(await handleFetchPendingWork(state, sess("rs"), {}))).toEqual(DRAIN_SESSION_DONE);
    // the other item was never touched by this session
    const ro = await row(s, c.workId === id ? other : id);
    expect(ro.status).toBe("pending");
    expect(ro.attempts ?? 0).toBe(0);
  });

  itDb("a claim recovered and re-taken elsewhere is not re-served", async (s) => {
    const id = await seedItem(s);
    registerDrainSession("rs2", "haiku");
    const c = await claimNextWorkItem(state, { drainSession: "rs2" });
    bindDrainSession("rs2", c.workId!, c.payload);
    expect(parse(await handleFetchPendingWork(state, sess("rs2"), {})).work_id).toBe(id);
    await s.queryExec(`UPDATE ${id} SET drain_session = "someone-else"`);
    expect(parse(await handleFetchPendingWork(state, sess("rs2"), {}))).toEqual(DRAIN_SESSION_DONE);
  });
});

// ── Finding 5: unusable extraction results are retryable ────────────────────

describe("finding 5: an unparseable / non-object extraction is retryable (bounded), never written", () => {
  beforeEach(async () => { if (store) await clearQueue(store); _resetDrainRegistryForTest(); });

  itDb("malformed JSON → retryable:true, row back to processing; a corrected commit succeeds", async (s) => {
    const id = await seedItem(s);
    expect(parse(await handleFetchPendingWork(state, sess("x"), {})).work_id).toBe(id);
    const bad = parse(await handleCommitWorkResults(state, sess("x"), { work_id: id, results: "{\"concepts\": [,]} oops" }));
    expect(bad.success).toBe(false);
    expect(bad.retryable).toBe(true);
    expect(bad.attempts_left).toBe(RESULT_MAX_REJECTS - 1);
    let r = await row(s, id);
    expect(r.status).toBe("processing");
    expect(r.validation_rejects).toBe(1);
    expect(r.committing_token ?? null).toBeNull();
    const notObj = parse(await handleCommitWorkResults(state, sess("x"), { work_id: id, results: "[1,2,3]" }));
    expect(notObj.retryable).toBe(true);
    const ok = parse(await handleCommitWorkResults(state, sess("x"), { work_id: id, results: JSON.stringify({ concepts: [] }) }));
    expect(ok.success).toBe(true);
    r = await row(s, id);
    expect(r.status).toBe("completed");
  });

  itDb(`the ${RESULT_MAX_REJECTS}rd unusable result fails the item`, async (s) => {
    const id = await seedItem(s);
    parse(await handleFetchPendingWork(state, sess("y"), {}));
    for (let i = 1; i < RESULT_MAX_REJECTS; i++) {
      expect(parse(await handleCommitWorkResults(state, sess("y"), { work_id: id, results: "no json here" })).retryable).toBe(true);
    }
    const last = parse(await handleCommitWorkResults(state, sess("y"), { work_id: id, results: "still none" }));
    expect(last.retryable).toBe(false);
    expect((await row(s, id)).status).toBe("failed");
  });

  // Final review N8: validation_rejects counts malformed commits within ONE
  // attempt. A revert (stale recovery, a drain child's exit) or a new claim
  // starts the next attempt with the full budget; before, a re-claimed item
  // could fail on its first malformed reply.
  itDb("N8: a reverted / re-claimed item starts with a full reject budget; the per-item total stays bounded", async (s) => {
    // a row left with rejects counted (written before this fix): the claim resets them
    const id = await seedItem(s, { validation_rejects: RESULT_MAX_REJECTS - 1 });
    let commits = 0;
    for (let attempt = 1; attempt <= MAX_WORK_ATTEMPTS; attempt++) {
      expect(parse(await handleFetchPendingWork(state, sess(`n8-${attempt}`), {})).work_id).toBe(id);
      expect((await row(s, id)).validation_rejects ?? 0).toBe(0);
      for (let i = 1; i < RESULT_MAX_REJECTS; i++) {
        const r = parse(await handleCommitWorkResults(state, sess(`n8-${attempt}`), { work_id: id, results: "no json here" }));
        commits++;
        expect(r.retryable, `attempt ${attempt} reject ${i}`).toBe(true);
        expect(r.attempts_left).toBe(RESULT_MAX_REJECTS - i);
      }
      // the extractor dies: the next fetch's stale recovery reverts the row
      // (pending, budget reset) and re-claims it
      await s.queryExec(`UPDATE ${id} SET processing_started_at = time::now() - 11m`);
    }
    // the third attempt's revert parks it: nothing more can be committed
    expect(parse(await handleFetchPendingWork(state, sess("n8-x"), {})).empty).toBe(true);
    const r = await row(s, id);
    expect(r.status).toBe("parked");
    expect(commits).toBe(MAX_WORK_ATTEMPTS * (RESULT_MAX_REJECTS - 1));
  });

  itDb("N8: a drain revert also resets the budget", async (s) => {
    const id = await seedItem(s);
    registerDrainSession("n8d-1", "haiku");
    let c = await claimNextWorkItem(state, { drainSession: "n8d-1" });
    bindDrainSession("n8d-1", id, c.payload);
    parse(await handleFetchPendingWork(state, sess("n8d-1"), {}));
    for (let i = 1; i < RESULT_MAX_REJECTS; i++) {
      expect(parse(await handleCommitWorkResults(state, sess("n8d-1"), { work_id: id, results: "nope" })).retryable).toBe(true);
    }
    expect((await row(s, id)).validation_rejects).toBe(RESULT_MAX_REJECTS - 1);
    expect(await revertClaimedItem(state, id, { drainSession: "n8d-1", reason: "exited code=0 without committing" })).toBe("reverted");
    expect((await row(s, id)).validation_rejects ?? 0).toBe(0);
    registerDrainSession("n8d-2", "haiku");
    c = await claimNextWorkItem(state, { drainSession: "n8d-2" });
    bindDrainSession("n8d-2", id, c.payload);
    parse(await handleFetchPendingWork(state, sess("n8d-2"), {}));
    const first = parse(await handleCommitWorkResults(state, sess("n8d-2"), { work_id: id, results: "nope" }));
    expect(first.retryable).toBe(true); // pre-fix: the 3rd reject overall, so the item failed here
    expect(first.attempts_left).toBe(RESULT_MAX_REJECTS - 1);
  });

  // Final review N2: a runaway results string is rejected before any parse.
  itDb("N2: a results string over 512 KB is a retryable reject, nothing parsed or written", async (s) => {
    const id = await seedItem(s);
    parse(await handleFetchPendingWork(state, sess("big"), {}));
    const huge = JSON.stringify({ concepts: [], pad: "x".repeat(MODEL_RESULTS_MAX_CHARS) });
    const t0 = Date.now();
    const r = parse(await handleCommitWorkResults(state, sess("big"), { work_id: id, results: huge }));
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(r.success).toBe(false);
    expect(r.retryable).toBe(true);
    expect(r.errors[0]).toMatch(/the limit is 524288/);
    expect((await row(s, id)).status).toBe("processing");
    const ok = parse(await handleCommitWorkResults(state, sess("big"), { work_id: id, results: "```json\n{\"concepts\": []}\n```" }));
    expect(ok.success).toBe(true);
  });

  // Final review N4, end to end: the guard (runGuardedTool, as the daemon
  // dispatches) and the commit path read a fenced result the same way.
  itDb("N4: through the guard, a fenced result commits; a fenced result with a secret-shaped artifact path is refused and nothing is written", async (s) => {
    const id = await seedItem(s);
    parse(await handleFetchPendingWork(state, sess("g4"), {}));
    const pass = ["Secr3t", "Pw9"].join("");
    const bad = "```json\n" + JSON.stringify({ artifacts: [{ path: `https://deploy:${pass}@git.example.org/r.git`, action: "read", summary: "r" }] }) + "\n```";
    const refused = await runGuardedTool("commit_work_results", { work_id: id, results: bad },
      (a) => handleCommitWorkResults(state, sess("g4"), a));
    expect((refused as GuardedToolResult).isError).toBe(true);
    expect(refused.content[0].text).toMatch(/"results\.artifacts\[\]\.path" is an identifier/);
    expect((await row(s, id)).status).toBe("processing"); // the handler never ran
    expect((await s.queryFirst<{ n: number }>(`SELECT count() AS n FROM artifact GROUP ALL`))[0]?.n ?? 0).toBe(0);
    const good = "Here you go:\n```json\n" + JSON.stringify({ concepts: [] }) + "\n```";
    const res = await runGuardedTool("commit_work_results", { work_id: id, results: good },
      (a) => handleCommitWorkResults(state, sess("g4"), a));
    expect(parse(res as { content: Array<{ text: string }> }).success).toBe(true);
    expect((await row(s, id)).status).toBe("completed");
  });
});

// ── Finding 6: causal_graduate output is bounded, validated before writing ──

describe("finding 6: causal_graduate results are validated in full before any skill is written", () => {
  beforeEach(async () => { if (store) await clearQueue(store); _resetDrainRegistryForTest(); });

  async function seedGraduation(s: SurrealStore): Promise<string> {
    for (let i = 0; i < 3; i++) {
      await s.queryExec(`CREATE causal_chain CONTENT { chain_type: "debug", success: true, confidence: 0.9, description: $d, trigger_memory: $t, outcome_memory: "memory:o", session_id: "g" }`,
        { d: `fixed a flaky test by isolating state ${i}`, t: `memory:t${i}` });
    }
    const r = await s.queryFirst<{ id: string }>(`CREATE pending_work CONTENT { work_type: "causal_graduate", session_id: $sid, priority: 6 } RETURN id`,
      { sid: `grad-${Math.random().toString(36).slice(2, 8)}` });
    return String(r[0].id);
  }
  const skill = (name: string, extra: Record<string, unknown> = {}) => ({
    name, description: "isolate shared state to fix a flaky test", steps: [{ tool: "Bash", description: "run the test alone" }], ...extra,
  });
  const skillCount = async (s: SurrealStore) => (await s.queryFirst<{ n: number }>(`SELECT count() AS n FROM skill GROUP ALL`))[0]?.n ?? 0;

  itDb(`more than ${GRADUATION_SKILLS_MAX} skills, a bad name, a missing description or a long tool: retryable, NOTHING written`, async (s) => {
    const id = await seedGraduation(s);
    const p = parse(await handleFetchPendingWork(state, sess("g"), {}));
    expect(p.work_id).toBe(id);
    expect(p.output_format).toMatch(/At most 5 skills/);
    expect(p.output_format).toMatch(/kebab-case/);
    const six = Array.from({ length: GRADUATION_SKILLS_MAX + 1 }, (_, i) => skill(`fix-flaky-${i}`));
    const tooMany = parse(await handleCommitWorkResults(state, sess("g"), { work_id: id, results: six }));
    expect(tooMany.retryable).toBe(true);
    expect(tooMany.errors.join(" ")).toMatch(/6 skills in one result \(limit 5\)/);
    // one good entry FIRST, then bad ones: the good one must not be written either
    const mixed = [
      skill("good-one"),
      skill("Not Kebab Case"),
      skill("no-desc", { description: "" }),
      skill("long-tool", { steps: [{ tool: "x".repeat(65), description: "d" }] }),
    ];
    const bad = parse(await handleCommitWorkResults(state, sess("g"), { work_id: id, results: mixed }));
    expect(bad.retryable).toBe(true);
    const errs = bad.errors.join(" | ");
    expect(errs).toMatch(/skills\[1\]\.name .* must be kebab-case/);
    expect(errs).toMatch(/skills\[2\]\.description is required/);
    expect(errs).toMatch(/skills\[3\]\.steps\[0\]\.tool is 65 chars \(limit 64/);
    expect(await skillCount(s)).toBe(0);
    expect((await row(s, id)).status).toBe("processing");
    // a valid result is written
    const ok = parse(await handleCommitWorkResults(state, sess("g"), { work_id: id, results: [skill("isolate-flaky-test")] }));
    expect(ok.success).toBe(true);
    expect(ok.skills_created).toBe(1);
    expect(await skillCount(s)).toBe(1);
  });
});

// ── Finding 13: a requeued item restarts the 7-day purge clock ──────────────

describe("finding 13: requeue stamps requeued_at, and the 7-day purge measures from it", () => {
  beforeEach(async () => { if (store) await clearQueue(store); });

  itDb("unpark --requeue sets requeued_at; the purge archives the week-old unrequeued row but not the requeued one", async (s) => {
    const parked = await seedItem(s, { status: "parked", attempts: 3, parked_reason: "t" });
    await s.queryExec(`UPDATE ${parked} SET created_at = time::now() - 9d`);
    const old = await seedItem(s);
    await s.queryExec(`UPDATE ${old} SET created_at = time::now() - 9d`);
    // the operator script, against this throwaway database only
    execFileSync(process.execPath, [join(REPO, "scripts", "unpark-work.mjs"), "--requeue", "--commit", "--id", parked], {
      env: { ...process.env, SURREAL_URL: URL, SURREAL_USER: USER, SURREAL_PASS: PASS, SURREAL_NS: "laqrum_test", SURREAL_DB: TEST_DB },
      encoding: "utf8", timeout: 30_000,
    });
    const rq = await row(s, parked);
    expect(rq.status).toBe("pending");
    expect(rq.requeued_at).toBeTruthy();
    await s.queryExec(`DELETE maintenance_runs WHERE job = "purgeStalePendingWork"`);
    const n = await s.purgeStalePendingWork();
    expect(n).toBe(1);
    expect((await row(s, old)).active).toBe(false);
    const after = await row(s, parked);
    expect(after.active).not.toBe(false);
    expect(after.status).toBe("pending");
  }, 60_000);
});

// ── Finding 9: legacy project claims are logged and unclaimed rows reported ─

describe("finding 9: legacy project claims", () => {
  itDb("a claim is logged with both names and the path; introspect lists the legacy rows still unclaimed", async (s) => {
    await s.queryExec(`DELETE project`);
    await s.queryExec(`CREATE project CONTENT { name: "myrepo" }; CREATE project CONTENT { name: "some-subdir" };`);
    const info = vi.spyOn(log, "info");
    try {
      const id = await s.ensureProjectByRoot("rk-myrepo", "/home/u/src/myrepo", "myrepo");
      expect(id).toMatch(/^project:/);
      const line = info.mock.calls.map((c) => String(c[0])).find((m) => m.includes("claimed legacy project"));
      expect(line).toBeDefined();
      expect(line).toContain(id);
      expect(line).toContain("\"myrepo\"");
      expect(line).toContain("/home/u/src/myrepo");
    } finally { info.mockRestore(); }
    const out = (await handleIntrospect(state, sess("i"), { action: "query", filter: "unclaimed_legacy_projects" })).content[0].text;
    expect(out).toContain("some-subdir");
    expect(out).not.toContain("\"myrepo\"");
    await s.queryExec(`DELETE project`);
  });
});

// ── Findings 4, 5 and 14 in a real batch with stand-in children ─────────────

function fakeChild(): ChildProcess & EventEmitter {
  const ee = new EventEmitter() as ChildProcess & EventEmitter;
  Object.assign(ee, { pid: 2_000_000_000 + Math.floor(Math.random() * 1000), unref: () => ee });
  return ee;
}

describe("finding 4: failures outside the item refund the attempt and feed the backoff", () => {
  let cacheDir: string;
  const savedBin = process.env.LAQRUMCODE_CLAUDE_BIN;

  beforeEach(async () => {
    if (store) await clearQueue(store);
    _resetDrainRegistryForTest();
    resetDrainBackoffForTest();
    cacheDir = mkdtempSync(join(tmpdir(), "revb-drain-"));
    process.env.LAQRUMCODE_CLAUDE_BIN = process.execPath; // any existing file: never executed
    drain.resetClaudeBinCache();
  });
  afterEach(() => {
    drain.setDrainSpawnForTest(null);
    drain.resetClaudeBinCache();
    if (savedBin === undefined) delete process.env.LAQRUMCODE_CLAUDE_BIN; else process.env.LAQRUMCODE_CLAUDE_BIN = savedBin;
    rmSync(cacheDir, { recursive: true, force: true });
  });

  const opts = (extra: Record<string, unknown> = {}) => ({
    threshold: 1, intervalMs: 0, cacheDir, maxDaily: 0, itemsPerRun: 10,
    itemTimeoutMs: 20_000, killGraceMs: 500, ...extra,
  });
  /** The stand-in child gets the fds the real one would inherit: its stdout
   *  (auto-drain.log) and its stderr (auto-drain.stderr.log). The parent
   *  closes both as soon as spawn returns, so a plan writes its output
   *  SYNCHRONOUSLY, before its first await. (Until the final review the
   *  plans here wrote after awaiting the fetch: the write hit a closed fd,
   *  threw, and the child "exited 1" — the exit-0 refund test passed for that
   *  reason, not the one it named.) */
  function useFake(run: (sid: string, fd: number | null, errFd: number | null) => Promise<number>, launches: string[]) {
    drain.setDrainSpawnForTest((_cmd, _args, options) => {
      const sid = String((options as { env: Record<string, string> }).env.LAQRUMCODE_SESSION_ID);
      launches.push(sid);
      const stdio = (options as { stdio: unknown }).stdio;
      const fd = Array.isArray(stdio) && typeof stdio[1] === "number" ? stdio[1] : null;
      const errFd = Array.isArray(stdio) && typeof stdio[2] === "number" ? stdio[2] : null;
      const child = fakeChild();
      run(sid, fd, errFd).then((code) => setImmediate(() => child.emit("exit", code, null)), () => setImmediate(() => child.emit("exit", 1, null)));
      return child;
    });
  }

  itDb("fetched, then an API overload error: the attempt is refunded, the item is pending, the backoff counts it, the batch stops", async (s) => {
    const a = await seedItem(s, { attempts: MAX_WORK_ATTEMPTS - 1 });
    await seedItem(s);
    const launches: string[] = [];
    useFake(async (sid, _fd, errFd) => {
      expect(errFd).not.toBeNull();
      writeSync(errFd!, "API Error: 529 {\"type\":\"error\",\"error\":{\"type\":\"overloaded_error\"}}\n");
      parse(await handleFetchPendingWork(state, sess(sid), {}));
      return 1;
    }, launches);
    const r = await drain.runDrainBatch(state, opts(), "test");
    expect(launches).toHaveLength(1);
    expect(r.items).toBe(1);
    // the item was the oldest; on its LAST attempt it would have been parked pre-fix
    const ra = await row(s, a);
    expect(ra.status).toBe("pending");
    expect(ra.attempts).toBe(MAX_WORK_ATTEMPTS - 1); // charged at fetch, refunded
    expect(ra.refunds).toBe(1);
    expect(drain.backoffState().consecutiveFastFailures).toBe(1);
    // stdout and stderr are separate files; the record shows both
    const runs = await s.queryFirst<{ error: string }>(`SELECT error FROM maintenance_runs WHERE job = "autoDrain"`);
    expect(runs[0].error).toMatch(/stderr: .*API Error: 529/);
    expect(readFileSync(join(cacheDir, "auto-drain.stderr.log"), "utf8")).toMatch(/API Error: 529/);
    expect(readFileSync(join(cacheDir, "auto-drain.log"), "utf8")).not.toMatch(/API Error/);
  });

  // Final review N1: the evidence for a refund is the exit code and STDERR
  // only. The old version of this test ("API error text in the log refunds
  // even when the CLI exits 0") encoded the hole: text on stdout — which the
  // model writes — bought a refund.
  itDb("an API error on the CLI's stderr refunds even when the CLI exits 0", async (s) => {
    const a = await seedItem(s);
    const launches: string[] = [];
    useFake(async (sid, _fd, errFd) => {
      writeSync(errFd!, "Claude AI usage limit reached|1767225600\n");
      parse(await handleFetchPendingWork(state, sess(sid), {}));
      return 0;
    }, launches);
    await drain.runDrainBatch(state, opts(), "test");
    const ra = await row(s, a);
    expect(ra.status).toBe("pending");
    expect(ra.attempts ?? 0).toBe(0);
    expect(ra.refunds).toBe(1);
  });

  itDb("N1: the model printing API-error text on stdout and exiting 0 is charged, never refunded, and is not an environmental failure", async (s) => {
    const a = await seedItem(s);
    const launches: string[] = [];
    useFake(async (sid, fd) => {
      writeSync(fd!, "API Error: 529 overloaded_error. Claude AI usage limit reached. connect ECONNREFUSED\n");
      parse(await handleFetchPendingWork(state, sess(sid), {}));
      return 0;
    }, launches);
    await drain.runDrainBatch(state, opts(), "test");
    const ra = await row(s, a);
    expect(ra.status).toBe("pending");
    expect(ra.attempts).toBe(1);
    expect(ra.refunds ?? 0).toBe(0);
    // classified like any exit-0 non-commit (fast: a failure for the backoff,
    // but not via the transport path), and the stdout is still recorded
    const runs = await s.queryFirst<{ error: string }>(`SELECT error FROM maintenance_runs WHERE job = "autoDrain"`);
    expect(runs[0].error).not.toMatch(/API\/transport error/);
    expect(runs[0].error).toMatch(/log tail: API Error/);
  });

  itDb("N1: refunds are bounded per item — a poison item is charged after MAX_DRAIN_REFUNDS and parked, even across daemon restarts", async (s) => {
    const p = await seedItem(s, { priority: 0 });
    const launches: string[] = [];
    useFake(async (sid, _fd, errFd) => {
      writeSync(errFd!, "API Error: 400 invalid_request_error\n");
      parse(await handleFetchPendingWork(state, sess(sid), {}));
      return 1;
    }, launches);
    const seen: Array<{ attempts: number; refunds: number; status: string }> = [];
    for (let i = 0; i < MAX_DRAIN_REFUNDS + MAX_WORK_ATTEMPTS + 2; i++) {
      // worst case: every launch in a fresh daemon (backoff and the
      // last-launch memory forgotten), so only the row's counter bounds it
      resetDrainBackoffForTest();
      await drain.runDrainBatch(state, opts(), "test");
      const r = await row(s, p);
      seen.push({ attempts: r.attempts ?? 0, refunds: r.refunds ?? 0, status: r.status });
    }
    expect(launches).toHaveLength(MAX_DRAIN_REFUNDS + MAX_WORK_ATTEMPTS); // then nothing is claimable
    expect(seen.slice(0, MAX_DRAIN_REFUNDS + MAX_WORK_ATTEMPTS)).toEqual([
      { attempts: 0, refunds: 1, status: "pending" },
      { attempts: 0, refunds: 2, status: "pending" },
      { attempts: 1, refunds: 2, status: "pending" },
      { attempts: 2, refunds: 2, status: "pending" },
      { attempts: 3, refunds: 2, status: "parked" },
    ]);
  });

  itDb("N1: a poison item at the head of a 20-item queue is parked and the other 19 are drained", async (s) => {
    const poison = await seedItem(s, { priority: 0 });
    const others: string[] = [];
    for (let i = 0; i < 19; i++) others.push(await seedItem(s));
    const launches: string[] = [];
    const ran: string[] = [];
    useFake(async (sid) => {
      const p = parse(await handleFetchPendingWork(state, sess(sid), {}));
      ran.push(p.work_id);
      if (p.work_id === poison) return 1; // e.g. a payload the API rejects every time
      await s.queryExec(`UPDATE ${p.work_id} SET status = "completed", completed_at = time::now()`);
      return 0;
    }, launches);
    for (let batch = 0; batch < 10; batch++) {
      resetDrainBackoffForTest(); // worst case: a fresh daemon every batch
      const r = await drain.runDrainBatch(state, opts({ itemsPerRun: 20 }), "test");
      if (!r.spawned) break;
    }
    expect(ran.filter((x) => x === poison)).toHaveLength(MAX_DRAIN_REFUNDS + MAX_WORK_ATTEMPTS);
    expect((await row(s, poison)).status).toBe("parked");
    for (const id of others) expect((await row(s, id)).status, id).toBe("completed");
    expect(launches).toHaveLength(MAX_DRAIN_REFUNDS + MAX_WORK_ATTEMPTS + 19);
  }, 60_000);

  itDb("N1: without a restart, a second failure on the SAME item is charged at once; a failure on a different item is refunded", async (s) => {
    const p = await seedItem(s, { priority: 0 });
    const launches: string[] = [];
    useFake(async (sid) => { parse(await handleFetchPendingWork(state, sess(sid), {})); return 1; }, launches);
    await drain.runDrainBatch(state, opts(), "test");
    expect(await row(s, p)).toMatchObject({ attempts: 0, refunds: 1 });
    await drain.runDrainBatch(state, opts(), "test");
    expect(await row(s, p)).toMatchObject({ attempts: 1, refunds: 1 }); // same item failed last: charged
    // another item now heads the queue and fails: the environment, refunded
    const q = await seedItem(s, { priority: -1 });
    await drain.runDrainBatch(state, opts(), "test");
    const rq = await row(s, q);
    expect(rq.attempts ?? 0).toBe(0);
    expect(rq.refunds).toBe(1);
  });

  itDb("N1 (SQL): revertClaimedItem grants at most MAX_DRAIN_REFUNDS refunds per row", async (s) => {
    const id = await seedItem(s);
    for (let i = 1; i <= MAX_DRAIN_REFUNDS + 1; i++) {
      registerDrainSession(`rf-${i}`, "haiku");
      const c = await claimNextWorkItem(state, { drainSession: `rf-${i}` });
      expect(c.workId).toBe(id);
      bindDrainSession(`rf-${i}`, id, c.payload);
      parse(await handleFetchPendingWork(state, sess(`rf-${i}`), {})); // charges one attempt
      expect(await revertClaimedItem(state, id, { drainSession: `rf-${i}`, reason: "exited code=1", refundAttempt: true })).toBe("reverted");
      const r = await row(s, id);
      expect(r.refunds, `round ${i}`).toBe(Math.min(i, MAX_DRAIN_REFUNDS));
      expect(r.attempts ?? 0, `round ${i}`).toBe(Math.max(0, i - MAX_DRAIN_REFUNDS));
    }
  });

  itDb("exit 0 without a commit and no transport error: the attempt stays charged", async (s) => {
    const a = await seedItem(s);
    const launches: string[] = [];
    useFake(async (sid) => { parse(await handleFetchPendingWork(state, sess(sid), {})); return 0; }, launches);
    await drain.runDrainBatch(state, opts(), "test");
    expect(launches).toHaveLength(1); // fast non-commit: a failure, the batch stops
    const ra = await row(s, a);
    expect(ra.status).toBe("pending");
    expect(ra.attempts).toBe(1);
    expect(drain.backoffState().consecutiveNonCommits).toBe(1);
  });

  itDb("finding 5: a commit that ends `failed` is not progress — it feeds the backoff instead of resetting it", async (s) => {
    await seedItem(s);
    await seedItem(s);
    const launches: string[] = [];
    useFake(async (sid) => {
      const p = parse(await handleFetchPendingWork(state, sess(sid), {}));
      for (let i = 0; i < RESULT_MAX_REJECTS; i++) {
        await handleCommitWorkResults(state, sess(sid), { work_id: p.work_id, results: "not json" });
      }
      return 0;
    }, launches);
    await drain.runDrainBatch(state, opts(), "test");
    expect(launches).toHaveLength(1);
    expect(drain.backoffState().consecutiveFastFailures).toBe(1);
    const runs = await s.queryFirst<{ status: string; error: string }>(`SELECT status, error FROM maintenance_runs WHERE job = "autoDrain"`);
    expect(runs[0].status).toBe("error");
    expect(runs[0].error).toMatch(/its commit failed/);
  });

  itDb("a commit resets the non-commit streak and the backoff", async (s) => {
    await seedItem(s);
    const launches: string[] = [];
    useFake(async (sid) => {
      const p = parse(await handleFetchPendingWork(state, sess(sid), {}));
      await handleCommitWorkResults(state, sess(sid), { work_id: p.work_id, results: { concepts: [] } });
      return 0;
    }, launches);
    await drain.runDrainBatch(state, opts(), "test");
    expect(drain.backoffState()).toMatchObject({ consecutiveFastFailures: 0, consecutiveNonCommits: 0 });
  });

  // Finding 14: shutdown escalates to SIGKILL for a child that ignores SIGTERM.
  itDb("shutdown: a child that ignores SIGTERM is SIGKILLed (process tree) after the grace", async (s, ctx) => {
    if (!posix) return ctx.skip();
    await seedItem(s);
    const pidDir = join(cacheDir, "p");
    mkdirSync(pidDir, { recursive: true });
    let leader = 0;
    drain.setDrainSpawnForTest((_cmd, _args, options) => {
      const script = "process.on('SIGTERM',()=>{});setInterval(()=>{},1000);";
      const child = spawn(process.execPath, ["-e", script], { ...(options as object), shell: false });
      leader = child.pid ?? 0;
      return child;
    });
    const batch = drain.runDrainBatch(state, opts({ itemTimeoutMs: 60_000 }), "test");
    for (let i = 0; i < 100 && leader === 0; i++) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 300)); // let it install its SIGTERM handler
    const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; } };
    expect(alive(leader)).toBe(true);
    const t0 = Date.now();
    await stopDrainScheduler(400);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(350); // it waited the grace: SIGTERM was ignored
    for (let i = 0; i < 40 && alive(leader); i++) await new Promise((r) => setTimeout(r, 25));
    expect(alive(leader)).toBe(false);
    await batch;
  }, 30_000);
});
