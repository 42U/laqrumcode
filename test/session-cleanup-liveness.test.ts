/**
 * A session start cleans up after sessions that are over, and leaves the
 * sessions that are running alone.
 *
 * Every session start runs runDeferredCleanup, which queues the extraction of
 * session rows that never ended cleanly. Until 0.9.4 it took every row not
 * marked cleaned up that had been started more than two minutes before, and
 * the current row of a running session is such a row. That session's own end
 * then found its row claimed, logged "already claimed" and did none of its
 * work: no extraction queued for what it had said since, no handoff file, no
 * drain. On the install where this was found 209 of 2,860 session rows had
 * been used after they were closed.
 *
 * The same code had a second fault. A row whose conversation already had an
 * extraction waiting was claimed, its write refused by the queue's unique
 * index, and the claim given back, at every session start for as long as the
 * item waited (1,035 warnings in that install's log). The 20 rows a start
 * looks at were all such rows, so an older row was never reached.
 *
 * What is tested here:
 *   - which sessions count as running in memory, and what the store asks the
 *     database (the statements, word for word);
 *   - a running session's row is left alone, by its name or, after a daemon
 *     restart, by what the row itself says;
 *   - a row taken all the same is given back: the next prompt or Stop opens
 *     it again, and the session's own end takes the claim over;
 *   - a conversation with an extraction waiting gets no second one, and its
 *     rows are closed for good;
 *   - a claim nobody finished is taken again;
 *   - a session is not put on a row its own earlier end closed;
 *   - rows from before the upgrade.
 *
 * The database tests need a SurrealDB (SURREAL_URL) and skip without one.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Never a real drain, never a real handoff file: both are only counted.
vi.mock("../src/daemon/auto-drain.js", async (original) => ({
  ...(await original<typeof import("../src/daemon/auto-drain.js")>()),
  triggerDrainCheck: vi.fn(),
}));
vi.mock("../src/engine/handoff-file.js", async (original) => ({
  ...(await original<typeof import("../src/engine/handoff-file.js")>()),
  writeHandoffFileSync: vi.fn(),
}));
// A prompt's context can be held, to see what is under way while its hook
// prepares it; with no gate set it is prepared as ever.
const assembly = vi.hoisted(() => ({ gate: undefined as Promise<void> | undefined }));
vi.mock("../src/context-assembler.js", async (original) => {
  const real = await original<typeof import("../src/context-assembler.js")>();
  return {
    ...real,
    assembleContextString: async (...a: Parameters<typeof real.assembleContextString>) => {
      if (assembly.gate) await assembly.gate;
      return real.assembleContextString(...a);
    },
  };
});
// Not under test: maintenance would start timers against a stand-in store.
vi.mock("../src/engine/maintenance.js", () => ({ runBootstrapMaintenance: vi.fn() }));

import { SurrealStore } from "../src/engine/surreal.js";
import { GlobalPluginState, SessionState, SESSION_RUNNING_GRACE_MS } from "../src/engine/state.js";
import { runDeferredCleanup, reopenRowTakenByCleanup } from "../src/engine/deferred-cleanup.js";
import { handleSessionEnd, TURN_WRITE_WAIT_MS } from "../src/hook-handlers/session-end.js";
import { ingestTurn } from "../src/context-assembler.js";
import { triggerDrainCheck } from "../src/daemon/auto-drain.js";
import { writeHandoffFileSync } from "../src/engine/handoff-file.js";
import { swallow } from "../src/engine/errors.js";
import { MAX_WORK_ATTEMPTS } from "../src/engine/work-queue.js";
import type { EmbeddingService } from "../src/engine/embeddings.js";
import type { MemoryConfig } from "../src/engine/config.js";

process.env.LAQRUMCODE_AUTO_DRAIN = "0";

const SURREAL_URL = process.env.SURREAL_URL ?? "ws://127.0.0.1:8000/rpc";
const SURREAL_USER = process.env.SURREAL_USER ?? "root";
const SURREAL_PASS = process.env.SURREAL_PASS ?? "root";
const TEST_NS = `kctest_cleanup_live_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
const SCHEMA = join(resolve(dirname(fileURLToPath(import.meta.url)), ".."), "src", "engine", "schema.surql");

const TWO_HOURS = 2 * 60 * 60_000;
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const flat = (sql: unknown) => String(sql).replace(/\s+/g, " ").trim();
const uniq = () => Math.random().toString(36).slice(2, 10);

let cache = "";
beforeAll(() => { cache = mkdtempSync(join(tmpdir(), "cleanup-live-")); });
afterAll(() => { rmSync(cache, { recursive: true, force: true }); });

// ═════════════════════════════════════════════════════════════════════════
// In memory: which sessions count as running
// ═════════════════════════════════════════════════════════════════════════

// A test that installs fake timers and then times out never reaches its own
// finally: the timers are put back here, so the tests after it run on real
// ones.
afterEach(() => { vi.useRealTimers(); });

function plainState(): GlobalPluginState {
  const config = { thresholds: { midSessionCleanupThreshold: 25_000 }, paths: { cacheDir: "/tmp" } } as unknown as MemoryConfig;
  return new GlobalPluginState(config, { isAvailable: () => false } as never, { isAvailable: () => false } as never);
}

describe("which sessions count as running (GlobalPluginState.runningSessionRowIds)", () => {
  it("the grace is two hours, the stale-session reaper's span", () => {
    expect(SESSION_RUNNING_GRACE_MS).toBe(TWO_HOURS);
  });

  it("a session is listed by its current row; one that has no row yet is not", () => {
    const state = plainState();
    const a = state.getOrCreateSession("a", "a");
    a.surrealSessionId = "session:a1";
    state.getOrCreateSession("b", "b");
    expect(state.runningSessionRowIds()).toEqual(["session:a1"]);
    // The row it has left behind (it compacted) is no longer named.
    a.surrealSessionId = "session:a2";
    expect(state.runningSessionRowIds()).toEqual(["session:a2"]);
    state.removeSession("a");
    expect(state.runningSessionRowIds()).toEqual([]);
  });

  it("silent for longer than the grace it is not listed, and any hook of it lists it again", () => {
    const state = plainState();
    const a = state.getOrCreateSession("a", "a");
    a.surrealSessionId = "session:a1";
    const now = Date.now();
    a.lastSeenMs = now - TWO_HOURS;
    expect(state.runningSessionRowIds(now)).toEqual(["session:a1"]);
    a.lastSeenMs = now - TWO_HOURS - 1;
    expect(state.runningSessionRowIds(now)).toEqual([]);
    // Every hook but the first looks its session up with getSession.
    expect(state.getSession("a")).toBe(a);
    expect(a.lastSeenMs).toBeGreaterThanOrEqual(now);
    expect(state.runningSessionRowIds()).toEqual(["session:a1"]);
  });

  it("it is the last hook that counts, not the start of the turn: a session in a long turn stays listed", () => {
    const state = plainState();
    const a = state.getOrCreateSession("a", "a");
    a.surrealSessionId = "session:a1";
    a.turnStartMs = Date.now() - 5 * TWO_HOURS;
    state.getSession("a");
    expect(state.runningSessionRowIds()).toEqual(["session:a1"]);
  });

  it("the reaper counts from the last hook too: a session in a long turn is kept in memory, and so stays listed", () => {
    const state = plainState();
    const a = state.getOrCreateSession("a", "a");
    a.surrealSessionId = "session:a1";
    const removed: string[] = [];
    state.onSessionRemoved((_sid, row) => { removed.push(row); });
    // Its turn began ten hours ago; its last tool call was a moment ago. No
    // client is attached under its id and no tool call is under way.
    a.turnStartMs = Date.now() - 5 * TWO_HOURS;
    state.getSession("a");
    expect(state.reapStaleSessions(TWO_HOURS, () => false)).toBe(0);
    expect(state.reapStaleSessions()).toBe(0);
    expect(state.runningSessionRowIds()).toEqual(["session:a1"]);
    expect(state.getSession("a")).toBe(a);
    // Not heard from for longer than that, it is dropped.
    a.lastSeenMs = Date.now() - TWO_HOURS - 1_000;
    expect(state.reapStaleSessions(TWO_HOURS, () => false)).toBe(1);
    expect(removed).toEqual(["session:a1"]);
    expect(state.runningSessionRowIds()).toEqual([]);
  });

  it("a turn that began a moment ago keeps its session too, whatever its last hook says", () => {
    const state = plainState();
    const a = state.getOrCreateSession("a", "a");
    a.lastSeenMs = 0;
    a.turnStartMs = Date.now();
    expect(state.reapStaleSessions(TWO_HOURS, () => false)).toBe(0);
  });

  it("with its default span the reaper never drops a session that is listed as running", () => {
    vi.useFakeTimers();
    try {
      const t0 = 1_800_000_000_000;
      vi.setSystemTime(t0);
      const state = plainState();
      const a = state.getOrCreateSession("a", "a");
      a.surrealSessionId = "session:a1";
      // Exactly the grace after its last hook: still listed, and kept.
      vi.setSystemTime(t0 + SESSION_RUNNING_GRACE_MS);
      expect(state.runningSessionRowIds()).toEqual(["session:a1"]);
      expect(state.reapStaleSessions()).toBe(0);
      expect(state.sessionCount).toBe(1);
      // One millisecond later it is neither.
      vi.setSystemTime(t0 + SESSION_RUNNING_GRACE_MS + 1);
      expect(state.runningSessionRowIds()).toEqual([]);
      expect(state.reapStaleSessions()).toBe(1);
      expect(state.sessionCount).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a tool call does not count: it arrives under the id its client started with, which may be a session that is over", () => {
    const state = plainState();
    const a = state.getOrCreateSession("a", "a");
    a.surrealSessionId = "session:a1";
    a.lastSeenMs = 0;
    // The tool wrapper finds or creates its session this way.
    expect(state.getOrCreateSession("a", "a")).toBe(a);
    expect(a.lastSeenMs).toBe(0);
    expect(state.runningSessionRowIds()).toEqual([]);
    // A session it creates is new, and has no row to name.
    const b = state.getOrCreateSession("b", "b");
    expect(Date.now() - b.lastSeenMs).toBeLessThan(5_000);
    expect(state.runningSessionRowIds()).toEqual([]);
  });
});

// ═════════════════════════════════════════════════════════════════════════
// The store: what it asks the database
// ═════════════════════════════════════════════════════════════════════════

/** A real store that is never connected: its statements go to `answer`. */
function offlineStore(answer: (sql: string, b?: Record<string, unknown>) => unknown[] | Promise<unknown[]> = () => []) {
  const real = new SurrealStore({ url: "ws://127.0.0.1:0/rpc", ns: "t", db: "t", user: "u", pass: "p" } as never, { skipSupervisorRegister: true });
  const queryFirst = vi.fn(async (sql: string, b?: Record<string, unknown>) => answer(flat(sql), b));
  const queryExec = vi.fn(async (_sql: string, _b?: Record<string, unknown>) => undefined);
  const s = real as unknown as Record<string, unknown>;
  s.queryFirst = queryFirst;
  s.queryExec = queryExec;
  s.isAvailable = () => true;
  return { store: real, queryFirst, queryExec, sent: () => queryFirst.mock.calls.map((c) => [flat(c[0]), c[1]]) };
}

const RECENT = "SELECT <string>id AS id, kc_session_id FROM session WHERE last_active >= time::now() - duration::from_millis($recentMs) AND kc_session_id IS NOT NONE";
const NEWEST = "SELECT <string>id AS id, kc_session_id, started_at FROM session WHERE kc_session_id IN $convs ORDER BY started_at DESC";
const ORPHANS = "SELECT id, started_at, kc_session_id, project_id FROM session WHERE (cleanup_completed != true OR (cleanup_by IS NOT NONE AND cleanup_claim_token IS NOT NONE AND ended_at < time::now() - 15m)) AND started_at < time::now() - 2m AND <string>id NOT IN $skip ORDER BY started_at DESC LIMIT $lim";
const CLAIM = 'UPDATE session:r1 SET cleanup_completed = true, ended_at = time::now(), cleanup_claim_token = $myToken, cleanup_by = $by WHERE cleanup_completed != true OR cleanup_claim_token = $myToken OR ($by = "session_end" AND (cleanup_by = "deferred" OR cleanup_by IS NONE)) OR (cleanup_by IS NOT NONE AND cleanup_claim_token IS NOT NONE AND ended_at < time::now() - 15m) RETURN BEFORE';
const REOPEN = 'LET $me = (SELECT kc_session_id, started_at FROM session:r1)[0]; LET $newer = (SELECT VALUE id FROM session WHERE kc_session_id = $me.kc_session_id AND started_at > $me.started_at LIMIT 1); UPDATE session:r1 SET cleanup_completed = false, ended_at = NONE, cleanup_claim_token = NONE, cleanup_by = NONE, reopen_count += 1 WHERE cleanup_by = "deferred" AND $me.kc_session_id IS NOT NONE AND array::len($newer) = 0 RETURN AFTER';
const ROW_OF = "SELECT id, started_at, cleanup_completed, cleanup_by FROM session WHERE kc_session_id = $kc ORDER BY started_at DESC LIMIT 1";

/** A write that settles when the test says so. */
function heldWrite() {
  let release!: () => void;
  let fail!: (e: Error) => void;
  const p = new Promise<void>((res, rej) => { release = res; fail = rej; });
  return { p, release, fail };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("a session's turn writes under way (SessionState, ingestTurn)", () => {
  it("are counted, of a role or of all, until each settles, stored or failed", async () => {
    const s = new SessionState("conv-w", "conv-w");
    const a = heldWrite(), b = heldWrite(), c = heldWrite();
    s.trackTurnWrite("user", a.p);
    s.trackTurnWrite("assistant", b.p);
    s.trackTurnWrite("user", c.p);
    expect([s.turnWritesUnderWay(), s.turnWritesUnderWay("user"), s.turnWritesUnderWay("assistant")]).toEqual([3, 2, 1]);
    a.release();
    c.fail(new Error("refused"));
    await tick();
    expect([s.turnWritesUnderWay(), s.turnWritesUnderWay("user"), s.turnWritesUnderWay("assistant")]).toEqual([1, 0, 1]);
    b.release();
    await s.settleTurnWrites(1_000);
    expect(s.turnWritesUnderWay()).toBe(0);
  });

  it("the wait ends once they have settled, or at its bound with one still under way", async () => {
    const s = new SessionState("conv-w", "conv-w");
    const t0 = Date.now();
    await s.settleTurnWrites(5_000);
    expect(Date.now() - t0, "none under way: no wait").toBeLessThan(1_000);
    const quick = heldWrite();
    s.trackTurnWrite("user", quick.p);
    setTimeout(() => quick.release(), 20);
    const t1 = Date.now();
    await s.settleTurnWrites(5_000);
    expect(Date.now() - t1).toBeLessThan(2_000);
    expect(s.turnWritesUnderWay()).toBe(0);
    const stuck = heldWrite();
    s.trackTurnWrite("assistant", stuck.p);
    const t2 = Date.now();
    await s.settleTurnWrites(50);
    expect(Date.now() - t2).toBeGreaterThanOrEqual(40);
    expect(s.turnWritesUnderWay("assistant")).toBe(1);
    stuck.release();
  });

  it("ingestTurn registers its write with the session, for its end, and with the daemon, for a shutdown, until it is stored; a turn with nothing to store is never under way", async () => {
    const write = heldWrite();
    const upsertTurn = vi.fn(async () => { await write.p; return "turn:1"; });
    const st = { isAvailable: () => true, upsertTurn, relate: vi.fn(async () => true) } as unknown as SurrealStore;
    const daemonState = new GlobalPluginState({ thresholds: { midSessionCleanupThreshold: 25_000 } } as never, st, { isAvailable: () => false } as never);
    const session = daemonState.getOrCreateSession("conv-w", "conv-w");
    const stored = ingestTurn(daemonState, session, "user", "a prompt that is still being stored");
    await tick();
    expect([session.turnWritesUnderWay("user"), daemonState.pendingTaskCount, session.userTurnCount]).toEqual([1, 1, 0]);
    // A graceful shutdown waits for it before it closes the store.
    let drained = false;
    const drain = daemonState.awaitPendingTasks(5_000).then(() => { drained = true; });
    await new Promise((r) => setTimeout(r, 20));
    expect(drained).toBe(false);
    write.release();
    await stored;
    await drain;
    expect([session.turnWritesUnderWay(), daemonState.pendingTaskCount, session.userTurnCount, drained]).toEqual([0, 0, 1, true]);
    // Filler returns before anything is written.
    const filler = ingestTurn(daemonState, session, "user", "ok");
    await tick();
    expect([session.turnWritesUnderWay(), daemonState.pendingTaskCount]).toEqual([0, 0]);
    await filler;
    expect(upsertTurn).toHaveBeenCalledTimes(1);
  });

  it("an answer's write is counted as an answer, not as a prompt", async () => {
    const write = heldWrite();
    const upsertTurn = vi.fn(async () => { await write.p; return "turn:2"; });
    const st = { isAvailable: () => true, upsertTurn, relate: vi.fn(async () => true) } as unknown as SurrealStore;
    const daemonState = new GlobalPluginState({ thresholds: { midSessionCleanupThreshold: 25_000 } } as never, st, { isAvailable: () => false } as never);
    const session = daemonState.getOrCreateSession("conv-w", "conv-w");
    const stored = ingestTurn(daemonState, session, "assistant", "an answer that is still being stored");
    await tick();
    expect([session.turnWritesUnderWay("assistant"), session.turnWritesUnderWay("user"), daemonState.pendingTaskCount]).toEqual([1, 0, 1]);
    write.release();
    await stored;
    expect([session.turnWritesUnderWay(), daemonState.pendingTaskCount, session.userTurnCount]).toEqual([0, 0, 0]);
  });

  it("a turn held before its write has started is under way until the hook lets it go, at once and once", () => {
    const s = new SessionState("conv-w", "conv-w");
    const releasePrompt = s.holdTurnWrite("user");
    const releaseAnswer = s.holdTurnWrite("assistant");
    expect([s.turnWritesUnderWay(), s.turnWritesUnderWay("user"), s.turnWritesUnderWay("assistant")]).toEqual([2, 1, 1]);
    releasePrompt();
    // Let go synchronously: the write the hook starts next is not counted beside it.
    expect([s.turnWritesUnderWay("user"), s.turnWritesUnderWay("assistant")]).toEqual([0, 1]);
    releasePrompt();
    expect(s.turnWritesUnderWay()).toBe(1);
    releaseAnswer();
    expect(s.turnWritesUnderWay()).toBe(0);
  });

  it("the wait follows every write under way: one that fails while another is still being stored, a slower one, and one that starts while it waits", async () => {
    const s = new SessionState("conv-w", "conv-w");
    let settled = false;
    const failing = heldWrite(), slow = heldWrite();
    s.trackTurnWrite("user", failing.p);
    s.trackTurnWrite("assistant", slow.p);
    const wait = s.settleTurnWrites(5_000).then(() => { settled = true; });
    failing.fail(new Error("refused"));
    await new Promise((r) => setTimeout(r, 20));
    expect(settled, "a failed write does not end the wait while another is under way").toBe(false);
    // A hook held its turn and now starts the write: the wait follows it.
    const release = s.holdTurnWrite("user");
    slow.release();
    await new Promise((r) => setTimeout(r, 20));
    expect(settled, "still a turn held").toBe(false);
    const started = heldWrite();
    s.trackTurnWrite("user", started.p);
    release();
    await new Promise((r) => setTimeout(r, 20));
    expect(settled, "the held turn's write is under way").toBe(false);
    started.release();
    await wait;
    expect([settled, s.turnWritesUnderWay()]).toEqual([true, 0]);
  });

  it("the wait never goes round without waiting: a write that has settled but is still listed ends it at once", async () => {
    const s = new SessionState("conv-w", "conv-w");
    // trackTurnWrite drops a write as it settles, so the map is reached
    // directly. Waiting for every listed write again, round after round,
    // would never yield to the event loop: no timer, the wait's own bound
    // included, would fire again.
    (s as unknown as { turnWrites: Map<Promise<unknown>, string> }).turnWrites.set(Promise.resolve(), "user");
    const t0 = Date.now();
    await s.settleTurnWrites(5_000);
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(s.turnWritesUnderWay("user"), "still listed, so counted as under way").toBe(1);
  });

  it("a compaction's flush counts the answer as under way while the prompt is being written", async () => {
    const { handlePreCompact } = await import("../src/hook-handlers/pre-compact.js");
    const prompt = heldWrite(), answer = heldWrite();
    const upsertTurn = vi.fn(async (t: { role: string }) => { await (t.role === "user" ? prompt.p : answer.p); return `turn:${t.role}`; });
    const st = { isAvailable: () => true, upsertTurn, relate: vi.fn(async () => true), getSessionTurnsRich: vi.fn(async () => []), createCompactionCheckpoint: vi.fn(async () => undefined) } as unknown as SurrealStore;
    const daemonState = new GlobalPluginState({ thresholds: { midSessionCleanupThreshold: 25_000 } } as never, st, { isAvailable: () => false } as never);
    const session = daemonState.getOrCreateSession("conv-w", "conv-w");
    Object.assign(session, { lastUserText: "the last prompt of the conversation", lastAssistantText: "the last answer of the conversation" });
    const flushed = handlePreCompact(daemonState, { session_id: "conv-w", hook_event_name: "PreCompact" });
    await tick();
    expect([session.turnWritesUnderWay("user"), session.turnWritesUnderWay("assistant")]).toEqual([1, 1]);
    prompt.release();
    await new Promise((r) => setTimeout(r, 20));
    expect([session.turnWritesUnderWay("user"), session.turnWritesUnderWay("assistant"), upsertTurn.mock.calls.length]).toEqual([0, 1, 2]);
    answer.release();
    await flushed;
    expect(session.turnWritesUnderWay()).toBe(0);
  });
});

describe("a session's end and the next run of its conversation, in memory", () => {
  it("a prompt's hook or a Stop that fails before its write lets its turn go", async () => {
    const { handleUserPromptSubmit } = await import("../src/hook-handlers/user-prompt-submit.js");
    const { handleStop } = await import("../src/hook-handlers/stop.js");
    const state = plainState();
    const session = state.getOrCreateSession("conv-f", "conv-f");
    let resets = 0;
    session.resetTurn = () => { resets++; throw new Error("a failure before the prompt's write"); };
    await handleUserPromptSubmit(state, { session_id: "conv-f", cwd: cache, prompt: "a prompt whose hook fails", hook_event_name: "UserPromptSubmit" }).catch(() => undefined);
    expect(resets, "the prompt's hook failed where it was made to").toBe(1);
    expect(session.turnWritesUnderWay()).toBe(0);
    // The prompt's hook gave the session its directory; without one, the Stop
    // reads its payload's, and fails there.
    session.cwd = "";
    let reads = 0;
    const payload: Record<string, unknown> = { session_id: "conv-f", hook_event_name: "Stop" };
    Object.defineProperty(payload, "cwd", { get() { reads++; throw new Error("a failure before the answer's write"); } });
    let failed = false;
    await handleStop(state, payload).catch(() => { failed = true; });
    expect([reads > 0, failed], "the Stop failed where it was made to").toEqual([true, true]);
    expect(session.turnWritesUnderWay()).toBe(0);
  });

  it("a session start or a prompt during the end gets a state of its own; the end removes only the one it ends", () => {
    const state = plainState();
    const removed: Array<[string, string]> = [];
    state.onSessionRemoved((id, row) => { removed.push([id, row]); });
    const first = state.getOrCreateSession("conv-r", "conv-r");
    first.surrealSessionId = "session:r1";
    expect(state.getOrCreateSession("conv-r", "conv-r", { replaceEnding: true }), "not ending: the same state").toBe(first);
    first.ending = true;
    expect(state.getOrCreateSession("conv-r", "conv-r"), "a tool call's lookup does not replace it").toBe(first);
    expect(state.getSession("conv-r")).toBe(first);
    const next = state.getOrCreateSession("conv-r", "conv-r", { replaceEnding: true });
    expect(next).not.toBe(first);
    expect([next.ending, next.afterEnd, next.surrealSessionId, first.afterEnd]).toEqual([false, true, "", false]);
    expect(removed, "the ending state is let go as a removal lets it go").toEqual([["conv-r", "session:r1"]]);
    state.removeSession("conv-r", first);
    expect(state.getSession("conv-r"), "the end's removal leaves the next run alone").toBe(next);
    expect(removed).toHaveLength(1);
    state.removeSession("conv-r", next);
    expect(state.getSession("conv-r")).toBeUndefined();
    expect(removed).toEqual([["conv-r", "session:r1"], ["conv-r", ""]]);
    const again = state.getOrCreateSession("conv-r", "conv-r");
    state.removeSession("conv-r");
    expect(state.getSession("conv-r"), "without a state named, the entry goes").toBeUndefined();
    expect(again.afterEnd).toBe(false);
  });

  it("an end is a pending task of the daemon; with no row yet it waits for its turns under way, then looks for the row again", async () => {
    const off = offlineStore(() => []);
    const state = new GlobalPluginState({ thresholds: { midSessionCleanupThreshold: 25_000 }, paths: { cacheDir: cache } } as never, off.store, { isAvailable: () => false } as never);
    state.workspaceDir = cache;
    const session = state.getOrCreateSession("conv-n", "conv-n");
    // A prompt's hook is making the session's row, its prompt held.
    const release = session.holdTurnWrite("user");
    const ended = handleSessionEnd(state, { session_id: "conv-n", hook_event_name: "SessionEnd" });
    expect([session.ending, state.pendingTaskCount]).toEqual([true, 1]);
    let drained = false;
    const drain = state.awaitPendingTasks(5_000).then(() => { drained = true; });
    await new Promise((r) => setTimeout(r, 30));
    expect([drained, off.queryFirst.mock.calls.length]).toEqual([false, 0]);
    session.surrealSessionId = "session:abc";
    release();
    await ended;
    await drain;
    expect(drained).toBe(true);
    expect(off.sent().map((c) => c[0]).filter((q) => String(q).startsWith("UPDATE session:abc SET cleanup_completed = true"))).toHaveLength(1);
    expect(state.getSession("conv-n")).toBeUndefined();
    expect(state.pendingTaskCount).toBe(0);
  });
});

describe("getOrphanedSessions: the rows a session start may take", () => {
  it("asks which rows were used lately, which of them is the newest of its conversation, and lists the rest", async () => {
    const { store, sent } = offlineStore((sql) => {
      // Used within the window: two rows of one conversation and a row of another.
      if (sql === RECENT) return [{ id: "session:old", kc_session_id: "k" }, { id: "session:new", kc_session_id: "k" }, { id: "session:solo", kc_session_id: "s" }];
      // The database's own order: the newest row of each conversation comes first.
      if (sql === NEWEST) return [{ id: "session:new", kc_session_id: "k" }, { id: "session:solo", kc_session_id: "s" }, { id: "session:old", kc_session_id: "k" }];
      return [{ id: "session:x", started_at: "t", kc_session_id: "x" }];
    });
    const rows = await store.getOrphanedSessions(20, ["session:run1"]);
    expect(rows).toEqual([{ id: "session:x", started_at: "t", kc_session_id: "x" }]);
    expect(sent()).toEqual([
      [RECENT, { recentMs: TWO_HOURS }],
      [NEWEST, { convs: ["k", "s"] }],
      // Held back: the row named as running, and the newest row of each
      // conversation used lately. Not session:old, which its conversation
      // has left behind, however lately it was used.
      [ORPHANS, { lim: 20, skip: ["session:run1", "session:new", "session:solo"] }],
    ]);
  });

  it("with no row used lately it does not ask for the newest rows, and holds back only the rows named", async () => {
    const { store, sent } = offlineStore(() => []);
    await store.getOrphanedSessions(7, ["session:run1", "session:run2"]);
    expect(sent()).toEqual([[RECENT, { recentMs: TWO_HOURS }], [ORPHANS, { lim: 7, skip: ["session:run1", "session:run2"] }]]);
    const bare = offlineStore(() => []);
    await bare.store.getOrphanedSessions();
    expect(bare.sent()).toEqual([[RECENT, { recentMs: TWO_HOURS }], [ORPHANS, { lim: 20, skip: [] }]]);
  });

  it("the window is the caller's, as whole milliseconds and never negative", async () => {
    for (const [given, bound] of [[90_000.7, 90_000], [0, 0], [-5, 0]] as const) {
      const { store, sent } = offlineStore(() => []);
      await store.getOrphanedSessions(20, [], given);
      expect(sent()[0]).toEqual([RECENT, { recentMs: bound }]);
    }
  });

  it("when it cannot tell which rows are in use it lists none: the error is the caller's, and no row is asked for", async () => {
    for (const failing of [RECENT, NEWEST]) {
      const { store, sent } = offlineStore((sql) => {
        if (sql === failing) throw new Error("no answer");
        return sql === RECENT ? [{ id: "session:new", kc_session_id: "k" }] : [];
      });
      await expect(store.getOrphanedSessions(20, [])).rejects.toThrow("no answer");
      expect(sent().some(([sql]) => sql === ORPHANS)).toBe(false);
    }
  });
});

describe("claimSessionForCleanup: who may hold a row", () => {
  /** The claim, answered with the row as it was before (RETURN BEFORE). */
  const claim = async (by: "session_end" | "deferred", before: (token: string) => Record<string, unknown> | null) => {
    const { store, queryFirst } = offlineStore((_sql, b) => { const row = before(String(b?.myToken)); return row ? [row] : []; });
    const won = await store.claimSessionForCleanup("session:r1", by);
    return { won, queryFirst };
  };

  it("sends one statement, with the claimant and a token of its own", async () => {
    const { queryFirst } = await claim("deferred", () => null);
    expect(queryFirst).toHaveBeenCalledTimes(1);
    expect(flat(queryFirst.mock.calls[0][0])).toBe(CLAIM);
    const bindings = queryFirst.mock.calls[0][1] as { myToken: string; by: string };
    expect(Object.keys(bindings).sort()).toEqual(["by", "myToken"]);
    expect(bindings.by).toBe("deferred");
    expect(bindings.myToken).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("reads the row as it was before", async () => {
    const cases: Array<[string, "session_end" | "deferred", (t: string) => Record<string, unknown> | null, boolean]> = [
      ["no row matched", "deferred", () => null, false],
      ["an open row", "deferred", () => ({ cleanup_completed: false }), true],
      ["a row from before the column existed", "session_end", () => ({}), true],
      ["closed by this same call, sent twice", "deferred", (t) => ({ cleanup_completed: true, cleanup_claim_token: t, cleanup_by: "deferred" }), true],
      ["closed by the cleanup, claimed by the session's own end", "session_end", () => ({ cleanup_completed: true, cleanup_by: "deferred" }), true],
      ["closed by the cleanup, claimed by the cleanup again", "deferred", () => ({ cleanup_completed: true, cleanup_by: "deferred" }), false],
      ["a claim nobody finished (the statement judged its age)", "deferred", () => ({ cleanup_completed: true, cleanup_by: "session_end", cleanup_claim_token: "other" }), true],
      ["closed and finished by the session's own end", "deferred", () => ({ cleanup_completed: true, cleanup_by: "session_end" }), false],
      ["closed and finished by the session's own end, a second end", "session_end", () => ({ cleanup_completed: true, cleanup_by: "session_end" }), false],
      ["closed before 0.9.4 with its token left on", "deferred", () => ({ cleanup_completed: true, cleanup_claim_token: "other" }), false],
      ["closed before 0.9.4, finished", "deferred", () => ({ cleanup_completed: true }), false],
      // No claimant: only code before 0.9.4 closes a row so, and on the row of a
      // session this version holds, it closed it while that session ran.
      ["closed with no claimant, its token still on, the session's own end", "session_end", () => ({ cleanup_completed: true, cleanup_claim_token: "other" }), true],
      ["closed with no claimant, finished, the session's own end", "session_end", () => ({ cleanup_completed: true }), true],
    ];
    for (const [what, by, before, expected] of cases) expect((await claim(by, before)).won, what).toBe(expected);
  });

  it("the release and the clear give back only the claim their caller made", async () => {
    const { store, queryExec } = offlineStore();
    await store.releaseSessionClaim("session:r1", "deferred");
    await store.clearSessionClaim("session:r1", "session_end");
    expect(queryExec.mock.calls.map((c) => [flat(c[0]), c[1]])).toEqual([
      ["UPDATE session:r1 SET cleanup_completed = false, ended_at = NONE, cleanup_claim_token = NONE, cleanup_by = NONE WHERE cleanup_by = $by", { by: "deferred" }],
      ["UPDATE session:r1 SET cleanup_claim_token = NONE WHERE cleanup_by = $by", { by: "session_end" }],
    ]);
  });

  it("none of them puts anything but a record id into a statement", async () => {
    const { store, queryFirst, queryExec } = offlineStore();
    for (const bad of ["", "not-a-record-id", "session:a b", "session:a; DELETE session"]) {
      await expect(store.claimSessionForCleanup(bad, "deferred")).rejects.toThrow();
      await expect(store.releaseSessionClaim(bad, "deferred")).rejects.toThrow();
      await expect(store.clearSessionClaim(bad, "deferred")).rejects.toThrow();
      await expect(store.reopenSessionTakenByCleanup(bad)).rejects.toThrow();
    }
    expect(queryFirst).not.toHaveBeenCalled();
    expect(queryExec).not.toHaveBeenCalled();
  });
});

describe("reopenSessionTakenByCleanup: a running session's row is opened again", () => {
  it("one read by id says there is nothing to reopen, as there nearly always is not", async () => {
    for (const row of [[{ cleanup_by: "session_end" }], [{}], [{ cleanup_by: null }], []]) {
      const { store, sent } = offlineStore(() => row);
      expect(await store.reopenSessionTakenByCleanup("session:r1")).toBe(false);
      expect(sent()).toEqual([["SELECT cleanup_by FROM session:r1", undefined]]);
    }
  });

  it("a row the cleanup closed is reopened by a statement that checks for itself", async () => {
    for (const [after, expected] of [[[{ id: "session:r1" }], true], [[], false]] as const) {
      const { store, sent } = offlineStore((sql) => (sql === "SELECT cleanup_by FROM session:r1" ? [{ cleanup_by: "deferred" }] : [...after]));
      expect(await store.reopenSessionTakenByCleanup("session:r1")).toBe(expected);
      expect(sent()).toEqual([["SELECT cleanup_by FROM session:r1", undefined], [REOPEN, undefined]]);
    }
  });
});

describe("ensureSessionRow: a session is not put on a closed row", () => {
  /** The conversation's newest row as given; whether the reopen works. */
  const lookup = (newest: Record<string, unknown> | null, reopen: boolean | "throws" = false) => offlineStore((sql) => {
    if (sql === ROW_OF) return newest ? [newest] : [];
    if (sql === "SELECT cleanup_by FROM session:old1") return [{ cleanup_by: newest?.cleanup_by }];
    if (sql.includes("LET $me")) { if (reopen === "throws") throw new Error("no answer"); return reopen ? [{ id: "session:old1" }] : []; }
    if (sql.includes("CREATE session CONTENT")) return [{ id: "session:made1" }];
    return [];
  });
  const made = (s: ReturnType<typeof offlineStore>) => s.sent().some(([sql]) => String(sql).includes("CREATE session CONTENT"));

  it("an open row is the session's row", async () => {
    for (const row of [{ id: "session:old1" }, { id: "session:old1", cleanup_completed: false }, { id: "session:old1", cleanup_completed: false, cleanup_by: "deferred" }]) {
      const s = lookup(row);
      expect(await s.store.ensureSessionRow("conv-1", "agent:test")).toBe("session:old1");
      expect(s.sent()).toEqual([[ROW_OF, { kc: "conv-1" }]]);
    }
  });

  it("a row the cleanup closed is opened again and used", async () => {
    const s = lookup({ id: "session:old1", cleanup_completed: true, cleanup_by: "deferred" }, true);
    expect(await s.store.ensureSessionRow("conv-1", "agent:test")).toBe("session:old1");
    expect(made(s)).toBe(false);
  });

  it("a row that cannot be opened again is not used: the session gets a new one", async () => {
    for (const reopen of [false, "throws"] as const) {
      const s = lookup({ id: "session:old1", cleanup_completed: true, cleanup_by: "deferred" }, reopen);
      expect(await s.store.ensureSessionRow("conv-1", "agent:test")).toBe("session:made1");
      expect(made(s)).toBe(true);
    }
  });

  it("a row closed by a session's own end, or before 0.9.4, is an earlier run's: the session gets a new one", async () => {
    for (const closed of [{ cleanup_by: "session_end" }, {}, { cleanup_by: null }, { cleanup_by: "someone" }]) {
      const s = lookup({ id: "session:old1", cleanup_completed: true, ...closed });
      expect(await s.store.ensureSessionRow("conv-1", "agent:test", "project:p1"), JSON.stringify(closed)).toBe("session:made1");
      // Nothing is asked of the closed row, and nothing written to it.
      expect(s.sent().map(([sql]) => sql)).toEqual([ROW_OF, "CREATE session CONTENT $data RETURN id"]);
      expect(s.queryExec).not.toHaveBeenCalled();
    }
  });

  it("the project is given to the row that is used, an open one or one opened again", async () => {
    const given = [["UPDATE session:old1 SET project_id = IF project_id IS NONE THEN $pid ELSE project_id END", { pid: "project:p1" }]];
    const s = lookup({ id: "session:old1" });
    await s.store.ensureSessionRow("conv-1", "agent:test", "project:p1");
    expect(s.queryExec.mock.calls.map((c) => [flat(c[0]), c[1]])).toEqual(given);
    const again = lookup({ id: "session:old1", cleanup_completed: true, cleanup_by: "deferred" }, true);
    expect(await again.store.ensureSessionRow("conv-1", "agent:test", "project:p1")).toBe("session:old1");
    expect(again.queryExec.mock.calls.map((c) => [flat(c[0]), c[1]])).toEqual(given);
    // With no project to give, nothing is written to either.
    const none = lookup({ id: "session:old1", cleanup_completed: true, cleanup_by: "deferred" }, true);
    await none.store.ensureSessionRow("conv-1", "agent:test");
    expect(none.queryExec).not.toHaveBeenCalled();
  });
});

describe("hasPendingWorkOfType: is an item of this kind waiting for anyone", () => {
  const OF_TYPE = 'SELECT count() AS n FROM pending_work WHERE work_type = $wt AND status = "pending" AND (active = true OR active IS NONE) AND (attempts ?? 0) < $max GROUP ALL';

  it("asks by status and by the retry bound, with the kind and the bound as bound values; none, no answer or a failed read: false", async () => {
    const hostile = "x' OR true; DELETE pending_work; --";
    const { store, sent } = offlineStore(() => [{ n: 2 }]);
    expect(await store.hasPendingWorkOfType(hostile)).toBe(true);
    expect(sent()).toEqual([[OF_TYPE, { wt: hostile, max: MAX_WORK_ATTEMPTS }]]);
    for (const rows of [[{ n: 0 }], [], [{}]]) expect(await offlineStore(() => rows).store.hasPendingWorkOfType("causal_graduate")).toBe(false);
    expect(await offlineStore(() => { throw new Error("no answer"); }).store.hasPendingWorkOfType("causal_graduate")).toBe(false);
  });
});

describe("hasPendingWorkFor: is an item of this kind waiting for this conversation", () => {
  const WAITING = 'SELECT count() AS n FROM pending_work WHERE session_id = $sid AND work_type = $wt AND status = "pending" AND (active = true OR active IS NONE) AND (attempts ?? 0) < $max GROUP ALL';

  it("asks by status and by the retry bound the queue serves under, with the conversation, the kind and the bound as bound values", async () => {
    const hostile = "x' OR true; DELETE pending_work; --";
    const { store, sent } = offlineStore(() => [{ n: 1 }]);
    expect(await store.hasPendingWorkFor(hostile, "coalesced_extraction")).toBe(true);
    expect(sent()).toEqual([[WAITING, { sid: hostile, wt: "coalesced_extraction", max: MAX_WORK_ATTEMPTS }]]);
    expect(MAX_WORK_ATTEMPTS).toBe(3);
  });

  it("none counted, no answer, a failed read, no conversation id: false", async () => {
    for (const rows of [[{ n: 0 }], [], [{}]]) {
      expect(await offlineStore(() => rows).store.hasPendingWorkFor("conv-1", "coalesced_extraction")).toBe(false);
    }
    expect(await offlineStore(() => { throw new Error("no answer"); }).store.hasPendingWorkFor("conv-1", "coalesced_extraction")).toBe(false);
    const none = offlineStore(() => [{ n: 1 }]);
    expect(await none.store.hasPendingWorkFor("", "coalesced_extraction")).toBe(false);
    expect(none.queryFirst).not.toHaveBeenCalled();
  });
});

describe("countTurnsSinceLastExtraction: what a conversation has stored since its last extraction was queued", () => {
  const SINCE = 'LET $since = time::max((SELECT VALUE created_at FROM pending_work WITH INDEX pw_session_idx WHERE session_id = $sid AND work_type = "coalesced_extraction"));';
  const USER = `${SINCE} SELECT count() AS count FROM turn WHERE session_id = $sid AND role = $role AND ($since IS NONE OR timestamp > $since) GROUP ALL`;
  const ALL = `${SINCE} SELECT count() AS count FROM turn WHERE session_id = $sid AND ($since IS NONE OR timestamp > $since) GROUP ALL`;

  it("bounds the count by the newest extraction item of the conversation, whatever its status, by the conversation's index; the conversation and the role are bound values", async () => {
    const hostile = "x' OR true; DELETE pending_work; --";
    const user = offlineStore(() => [{ count: 4 }]);
    expect(await user.store.countTurnsSinceLastExtraction(hostile, "user")).toBe(4);
    expect(user.sent()).toEqual([[USER, { sid: hostile, role: "user" }]]);
    const all = offlineStore(() => [{ count: 7 }]);
    expect(await all.store.countTurnsSinceLastExtraction("conv-1")).toBe(7);
    expect(all.sent()).toEqual([[ALL, { sid: "conv-1" }]]);
  });

  it("no conversation id: 0, and nothing asked; no answer: 0; a failed read is the caller's", async () => {
    const none = offlineStore(() => [{ count: 3 }]);
    expect(await none.store.countTurnsSinceLastExtraction("", "user")).toBe(0);
    expect(none.queryFirst).not.toHaveBeenCalled();
    for (const rows of [[], [{}]]) expect(await offlineStore(() => rows).store.countTurnsSinceLastExtraction("conv-1")).toBe(0);
    await expect(offlineStore(() => { throw new Error("no answer"); }).store.countTurnsSinceLastExtraction("conv-1")).rejects.toThrow("no answer");
  });
});

// ═════════════════════════════════════════════════════════════════════════
// The cleanup and the hooks, on a stand-in store
// ═════════════════════════════════════════════════════════════════════════

const DUPLICATE = "Database index `pw_session_worktype_status_unique` already contains 'conv-1|coalesced_extraction|NONE'";
const FAILURE = "The query was not executed due to a failed transaction";

/** The store as runDeferredCleanup and handleSessionEnd use it, recording what they do. */
function standIn(opts: {
  orphans?: Array<Record<string, unknown>> | Error;
  /** The turns of every role the conversation has stored since its last extraction was queued; an Error is thrown. */
  turns?: number | Error;
  waiting?: boolean;
  pairQueued?: boolean;
  write?: (data: Record<string, unknown>) => void;
  /** The prompts the conversation has stored since its last extraction was queued; an Error is thrown. */
  prompts?: number | Error;
} = {}) {
  const created: Array<Record<string, unknown>> = [];
  const calls: Record<string, unknown[][]> = { orphans: [], claim: [], release: [], clear: [], waitingFor: [], counted: [] };
  const st = {
    isAvailable: () => true,
    queryFirst: vi.fn(async () => []), // no soul, no soul state
    hasPendingWorkOfType: vi.fn(async () => opts.pairQueued ?? true),
    hasPendingWorkFor: vi.fn(async (...a: unknown[]) => { calls.waitingFor.push(a); return opts.waiting ?? false; }),
    getOrphanedSessions: vi.fn(async (...a: unknown[]) => {
      calls.orphans.push(a);
      if (opts.orphans instanceof Error) throw opts.orphans;
      return opts.orphans ?? [{ id: "session:abc", started_at: "2026-12-01T00:00:00Z", kc_session_id: "conv-1" }];
    }),
    claimSessionForCleanup: vi.fn(async (...a: unknown[]) => { calls.claim.push(a); return true; }),
    countTurnsSinceLastExtraction: vi.fn(async (...a: unknown[]) => {
      calls.counted.push(a);
      if (a[1] !== "user") {
        if (opts.turns instanceof Error) throw opts.turns;
        return opts.turns ?? 5;
      }
      if (opts.prompts instanceof Error) throw opts.prompts;
      return opts.prompts ?? 1;
    }),
    queryExec: vi.fn(async (sql: string, b?: { data?: Record<string, unknown> }) => {
      if (!sql.includes("CREATE pending_work")) return;
      opts.write?.(b!.data!);
      created.push(b!.data!);
    }),
    clearSessionClaim: vi.fn(async (...a: unknown[]) => { calls.clear.push(a); }),
    releaseSessionClaim: vi.fn(async (...a: unknown[]) => { calls.release.push(a); }),
  };
  return { st: st as never as SurrealStore, created, calls, kinds: () => created.map((c) => c.work_type) };
}
const refuse = (message: string, extra: Record<string, unknown> = {}) => () => { throw Object.assign(new Error(message), extra); };
/** The warnings the queue writes of the cleanup or of session end leave. */
function queueWarnings(tag: string) {
  const spy = vi.spyOn(swallow, "warn").mockImplementation(() => undefined);
  return { count: () => spy.mock.calls.filter((c) => c[0] === tag).length, stop: () => spy.mockRestore() };
}

describe("the cleanup of a session start (runDeferredCleanup)", () => {
  it("names the running sessions' rows to the store, with the window, and claims as the cleanup", async () => {
    const named = standIn();
    await runDeferredCleanup(named.st, ["session:run1", "session:run2"]);
    expect(named.calls.orphans).toEqual([[20, ["session:run1", "session:run2"], SESSION_RUNNING_GRACE_MS]]);
    expect(named.calls.claim).toEqual([["session:abc", "deferred"]]);
    expect(named.calls.clear).toEqual([["session:abc", "deferred"]]);
    const bare = standIn();
    await runDeferredCleanup(bare.st);
    expect(bare.calls.orphans).toEqual([[20, [], SESSION_RUNNING_GRACE_MS]]);
  });

  it("when the store cannot say which rows may be taken, it takes none", async () => {
    const warn = queueWarnings("deferredCleanup:fetch");
    try {
      const s = standIn({ orphans: new Error("no answer") });
      expect(await runDeferredCleanup(s.st, [])).toBe(0);
      expect(s.calls.claim).toEqual([]);
      expect(warn.count()).toBe(1);
    } finally { warn.stop(); }
  });

  it("a conversation with an extraction waiting gets no second one, and its row stays closed", async () => {
    const s = standIn({ waiting: true });
    expect(await runDeferredCleanup(s.st, [])).toBe(0);
    expect(s.calls.waitingFor).toEqual([["conv-1", "coalesced_extraction"]]);
    expect(s.created).toEqual([]);
    expect(s.calls.release).toEqual([]);
    expect(s.calls.clear).toEqual([["session:abc", "deferred"]]);
    // The other two items are queued as before when none is waiting.
    const pair = standIn({ waiting: true, pairQueued: false });
    expect(await runDeferredCleanup(pair.st, [])).toBe(2);
    expect(pair.kinds()).toEqual(["causal_graduate", "soul_generate"]);
    expect(pair.calls.release).toEqual([]);
  });

  it("with none waiting it queues one, as before; fewer than two turns or no conversation id, and it does not ask", async () => {
    const s = standIn();
    expect(await runDeferredCleanup(s.st, [])).toBe(1);
    expect(s.kinds()).toEqual(["coalesced_extraction"]);
    expect(s.calls.waitingFor).toEqual([["conv-1", "coalesced_extraction"]]);
    // The turns of every role its conversation stored since its last extraction was queued.
    expect(s.calls.counted).toEqual([["conv-1"]]);
    expect(s.created[0].payload).toMatchObject({ turn_count: 5, include_reflection: true });
    // Two turns are enough, and a reflection is asked for from three.
    const two = standIn({ turns: 2 });
    expect(await runDeferredCleanup(two.st, [])).toBe(1);
    expect(two.kinds()).toEqual(["coalesced_extraction"]);
    expect(two.created[0].payload).toMatchObject({ turn_count: 2, include_reflection: false });
    const three = standIn({ turns: 3 });
    await runDeferredCleanup(three.st, []);
    expect(three.created[0].payload).toMatchObject({ turn_count: 3, include_reflection: true });
    const short = standIn({ turns: 1 });
    expect(await runDeferredCleanup(short.st, [])).toBe(0);
    expect(short.calls.waitingFor).toEqual([]);
    expect(short.calls.clear).toEqual([["session:abc", "deferred"]]);
    const anonymous = standIn({ orphans: [{ id: "session:abc", started_at: "x", kc_session_id: null }] });
    expect(await runDeferredCleanup(anonymous.st, [])).toBe(0);
    expect(anonymous.calls.waitingFor).toEqual([]);
  });

  it("a write the unique index refuses is an item already waiting: the claim is kept, and it is no warning", async () => {
    const refusals: Array<[string, () => void]> = [
      ["by its message", refuse(DUPLICATE)],
      ["by its kind", refuse("refused", { kind: "AlreadyExists" })],
      ["by its name", refuse("refused", { name: "AlreadyExistsError" })],
    ];
    for (const [how, write] of refusals) {
      const warn = queueWarnings("deferred:queue");
      try {
        const s = standIn({ write, pairQueued: false });
        expect(await runDeferredCleanup(s.st, []), how).toBe(0);
        expect(s.calls.release, how).toEqual([]);
        expect(s.calls.clear, how).toEqual([["session:abc", "deferred"]]);
        expect(warn.count(), how).toBe(0);
      } finally { warn.stop(); }
    }
  });

  it("when every write fails for another reason the claim is given back, by the cleanup's name, and each failure is a warning", async () => {
    const warn = queueWarnings("deferred:queue");
    try {
      const s = standIn({ write: refuse(FAILURE), pairQueued: false });
      expect(await runDeferredCleanup(s.st, [])).toBe(0);
      expect(s.calls.release).toEqual([["session:abc", "deferred"]]);
      expect(s.calls.clear).toEqual([]);
      expect(warn.count()).toBe(3);
    } finally { warn.stop(); }
  });

  it("a count that fails gives the claim back, by the cleanup's name, queues nothing and is a warning: a later session start takes the row again", async () => {
    const warn = queueWarnings("deferredCleanup:session");
    try {
      const s = standIn({ turns: new Error(FAILURE), pairQueued: false });
      expect(await runDeferredCleanup(s.st, [])).toBe(0);
      expect(s.calls.claim).toEqual([["session:abc", "deferred"]]);
      expect(s.calls.counted).toEqual([["conv-1"]]);
      expect(s.created).toEqual([]);
      expect(s.calls.release).toEqual([["session:abc", "deferred"]]);
      expect(s.calls.clear).toEqual([]);
      expect(warn.count()).toBe(1);
    } finally { warn.stop(); }
  });

  it("some written, or some refused as waiting: the claim is kept, and only the real failures are warnings", async () => {
    const warn = queueWarnings("deferred:queue");
    try {
      // The extraction lands, the other two fail.
      const landed = standIn({ pairQueued: false, write: (d) => { if (d.work_type !== "coalesced_extraction") throw new Error(FAILURE); } });
      expect(await runDeferredCleanup(landed.st, [])).toBe(1);
      expect(landed.calls.release).toEqual([]);
      expect(warn.count()).toBe(2);
      // The extraction is refused as waiting, the other two fail: not every write failed.
      const mixed = standIn({ pairQueued: false, write: (d) => { throw new Error(d.work_type === "coalesced_extraction" ? DUPLICATE : FAILURE); } });
      expect(await runDeferredCleanup(mixed.st, [])).toBe(0);
      expect(mixed.calls.release).toEqual([]);
      expect(mixed.calls.clear).toEqual([["session:abc", "deferred"]]);
      expect(warn.count()).toBe(4);
    } finally { warn.stop(); }
  });
});

/** A session and the state handleSessionEnd needs, on a stand-in store. */
function endingSession(st: SurrealStore, turns = 3) {
  const session = new SessionState("conv-1", "conv-1");
  Object.assign(session, { surrealSessionId: "session:abc", userTurnCount: turns, cwd: cache, projectId: "project:p1" });
  const removeSession = vi.fn();
  const state = {
    store: st,
    config: { paths: { cacheDir: cache } },
    workspaceDir: cache,
    getSession: (k: string) => (k === "conv-1" ? session : undefined),
    removeSession,
    registerPendingTask: () => {},
    endSettled: () => {},
  } as unknown as GlobalPluginState;
  return { state, session, removeSession };
}

describe("a session's own end (handleSessionEnd)", () => {
  beforeEach(() => {
    vi.mocked(triggerDrainCheck).mockClear();
    vi.mocked(writeHandoffFileSync).mockClear();
  });

  it("claims as the session's own end, and queues its extraction when none is waiting", async () => {
    const s = standIn({ pairQueued: true });
    const { state } = endingSession(s.st);
    await handleSessionEnd(state, { session_id: "conv-1", hook_event_name: "SessionEnd" });
    expect(s.calls.claim).toEqual([["session:abc", "session_end"]]);
    expect(s.calls.waitingFor).toEqual([["conv-1", "coalesced_extraction"]]);
    // Its own count is three: it asks only whether anything was stored since the last extraction was queued.
    expect(s.calls.counted).toEqual([["conv-1"]]);
    expect(s.kinds()).toEqual(["coalesced_extraction"]);
    expect(s.calls.clear).toEqual([["session:abc", "session_end"]]);
  });

  it("with an extraction waiting it writes none, and does the rest of its work: the handoff file, the drain, the claim", async () => {
    const s = standIn({ waiting: true });
    const { state, removeSession } = endingSession(s.st);
    await handleSessionEnd(state, { session_id: "conv-1", hook_event_name: "SessionEnd" });
    expect(s.created).toEqual([]);
    expect(s.calls.counted).toEqual([]);
    expect(s.calls.release).toEqual([]);
    expect(vi.mocked(writeHandoffFileSync)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(writeHandoffFileSync).mock.calls[0][0]).toMatchObject({ sessionId: "conv-1", userTurnCount: 3 });
    expect(vi.mocked(triggerDrainCheck)).toHaveBeenCalledTimes(1);
    expect(removeSession).toHaveBeenCalledWith("conv-1", state.getSession("conv-1"));
    expect(s.calls.clear).toEqual([["session:abc", "session_end"]]);
  });

  it("a session of fewer than two prompts by the daemon's count, and fewer than two stored since its conversation's last extraction was queued, queues no extraction and does not ask; one of two does, counting only what was stored since that extraction", async () => {
    const s = standIn({ waiting: true, prompts: 1 });
    const { state } = endingSession(s.st, 1);
    await handleSessionEnd(state, { session_id: "conv-1", hook_event_name: "SessionEnd" });
    expect(s.calls.counted).toEqual([["conv-1", "user"]]);
    expect(s.calls.waitingFor).toEqual([]);
    expect(s.created).toEqual([]);
    expect(vi.mocked(triggerDrainCheck)).toHaveBeenCalledTimes(1);
    const two = standIn({ prompts: 0 });
    await handleSessionEnd(endingSession(two.st, 2).state, { session_id: "conv-1", hook_event_name: "SessionEnd" });
    expect(two.calls.counted).toEqual([["conv-1"]]);
    expect(two.calls.waitingFor).toEqual([["conv-1", "coalesced_extraction"]]);
    expect(two.created.find((c) => c.work_type === "coalesced_extraction")?.payload).toEqual({ turn_count: 2, include_handoff: true, include_reflection: false });
  });

  it("below two by the daemon's count (it made the session again), the prompts its conversation stored since its last extraction was queued count: the extraction is queued with that count", async () => {
    // One prompt since a daemon restart, five before it, none extracted.
    const five = standIn({ prompts: 5 });
    await handleSessionEnd(endingSession(five.st, 1).state, { session_id: "conv-1", hook_event_name: "SessionEnd" });
    expect(five.calls.counted).toEqual([["conv-1", "user"]]);
    expect(five.calls.waitingFor).toEqual([["conv-1", "coalesced_extraction"]]);
    expect(five.created.find((c) => c.work_type === "coalesced_extraction")).toMatchObject({
      session_id: "conv-1", surreal_session_id: "session:abc", project_id: "project:p1",
      payload: { turn_count: 5, include_handoff: true, include_reflection: true },
    });
    expect(five.calls.clear).toEqual([["session:abc", "session_end"]]);
    // None since the restart, two before it: an extraction, without a reflection.
    const two = standIn({ prompts: 2 });
    await handleSessionEnd(endingSession(two.st, 0).state, { session_id: "conv-1", hook_event_name: "SessionEnd" });
    expect(two.calls.counted).toEqual([["conv-1", "user"]]);
    expect(two.created.find((c) => c.work_type === "coalesced_extraction")?.payload).toEqual({ turn_count: 2, include_handoff: true, include_reflection: false });
    // None since the restart, and none since the last extraction was queued
    // (the conversation went on under its id after its end): nothing.
    const none = standIn({ prompts: 0 });
    await handleSessionEnd(endingSession(none.st, 0).state, { session_id: "conv-1", hook_event_name: "SessionEnd" });
    expect(none.calls.counted).toEqual([["conv-1", "user"]]);
    expect(none.calls.waitingFor).toEqual([]);
    expect(none.created).toEqual([]);
    // One waiting covers it, as for any end.
    const waiting = standIn({ prompts: 5, waiting: true });
    await handleSessionEnd(endingSession(waiting.st, 1).state, { session_id: "conv-1", hook_event_name: "SessionEnd" });
    expect(waiting.created).toEqual([]);
    expect(waiting.calls.release).toEqual([]);
  });

  it("from two prompts on by its own count, with nothing stored since its conversation's last extraction was queued, it queues none and does the rest of its work; anything stored since, or a count that fails, and it queues one", async () => {
    const s = standIn({ turns: 0 });
    const { state, removeSession } = endingSession(s.st, 3);
    await handleSessionEnd(state, { session_id: "conv-1", hook_event_name: "SessionEnd" });
    expect(s.calls.waitingFor).toEqual([["conv-1", "coalesced_extraction"]]);
    expect(s.calls.counted).toEqual([["conv-1"]]);
    expect(s.created).toEqual([]);
    expect(s.calls.release).toEqual([]);
    expect(s.calls.clear).toEqual([["session:abc", "session_end"]]);
    expect(vi.mocked(writeHandoffFileSync)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(triggerDrainCheck)).toHaveBeenCalledTimes(1);
    expect(removeSession).toHaveBeenCalledWith("conv-1", state.getSession("conv-1"));
    // One turn stored since (the answer of a turn that ran on): queued, by the end's own count.
    const one = standIn({ turns: 1 });
    await handleSessionEnd(endingSession(one.st, 3).state, { session_id: "conv-1", hook_event_name: "SessionEnd" });
    expect(one.created.find((c) => c.work_type === "coalesced_extraction")?.payload).toEqual({ turn_count: 3, include_handoff: true, include_reflection: true });
    // The count fails: a warning, and the extraction is queued.
    const warn = queueWarnings("sessionEnd:countSince");
    try {
      const failing = standIn({ turns: new Error(FAILURE) });
      await handleSessionEnd(endingSession(failing.st, 2).state, { session_id: "conv-1", hook_event_name: "SessionEnd" });
      expect(warn.count()).toBe(1);
      expect(failing.created.find((c) => c.work_type === "coalesced_extraction")?.payload).toEqual({ turn_count: 2, include_handoff: true, include_reflection: false });
      expect(failing.calls.clear).toEqual([["session:abc", "session_end"]]);
    } finally { warn.stop(); }
  });

  it("waits for its session's turn writes still under way before it counts: a prompt still being stored when the end comes is counted once it is", async () => {
    // Two prompts counted, everything before read by an extraction; the third
    // prompt is stored while the end waits, and its extraction is queued.
    const opts: { turns?: number | Error } = { turns: 0 };
    const s = standIn(opts);
    const { state, session } = endingSession(s.st, 2);
    const write = heldWrite();
    session.trackTurnWrite("user", write.p.then(() => { opts.turns = 1; session.userTurnCount = 3; }));
    setTimeout(() => write.release(), 30);
    await handleSessionEnd(state, { session_id: "conv-1", hook_event_name: "SessionEnd" });
    expect(s.calls.counted).toEqual([["conv-1"]]);
    expect(s.created.find((c) => c.work_type === "coalesced_extraction")?.payload).toEqual({ turn_count: 3, include_handoff: true, include_reflection: true });
    expect(s.calls.clear).toEqual([["session:abc", "session_end"]]);
  });

  it("a turn still being written once that wait is over counts as what it will be: a prompt as a prompt, and nothing is taken for having nothing stored since", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const endAfterTheWait = async (s: ReturnType<typeof standIn>, counted: number, writes: Array<"user" | "assistant">) => {
        const { state, session } = endingSession(s.st, counted);
        for (const role of writes) session.trackTurnWrite(role, new Promise<void>(() => { /* never settles */ }));
        const ended = handleSessionEnd(state, { session_id: "conv-1", hook_event_name: "SessionEnd" });
        await vi.advanceTimersByTimeAsync(TURN_WRITE_WAIT_MS);
        await ended;
      };
      const payload = (s: ReturnType<typeof standIn>) => s.created.find((c) => c.work_type === "coalesced_extraction")?.payload;
      // Two prompts counted, nothing stored since the last extraction, a third still being stored: queued with three, nothing asked.
      const third = standIn({ turns: 0 });
      await endAfterTheWait(third, 2, ["user"]);
      expect(third.calls.counted).toEqual([]);
      expect(payload(third)).toEqual({ turn_count: 3, include_handoff: true, include_reflection: true });
      // The answer of the last turn still being written: queued by the prompts counted, nothing asked.
      const answer = standIn({ turns: 0 });
      await endAfterTheWait(answer, 3, ["assistant"]);
      expect(answer.calls.counted).toEqual([]);
      expect(payload(answer)).toEqual({ turn_count: 3, include_handoff: true, include_reflection: true });
      // One prompt counted and one still being stored: two, without asking what was stored.
      const second = standIn({ prompts: 0 });
      await endAfterTheWait(second, 1, ["user"]);
      expect(second.calls.counted).toEqual([]);
      expect(payload(second)).toEqual({ turn_count: 2, include_handoff: true, include_reflection: false });
      // None counted (the daemon made the session again), one stored since the last extraction and one still being stored: two.
      const again = standIn({ prompts: 1 });
      await endAfterTheWait(again, 0, ["user"]);
      expect(again.calls.counted).toEqual([["conv-1", "user"]]);
      expect(payload(again)).toEqual({ turn_count: 2, include_handoff: true, include_reflection: false });
    } finally { vi.useRealTimers(); }
  });

  it("a count that fails is a warning, and the end goes on by its own count", async () => {
    const warn = queueWarnings("sessionEnd:countTurns");
    try {
      const s = standIn({ prompts: new Error(FAILURE) });
      const { state, removeSession } = endingSession(s.st, 1);
      await handleSessionEnd(state, { session_id: "conv-1", hook_event_name: "SessionEnd" });
      expect(warn.count()).toBe(1);
      expect(s.created).toEqual([]);
      expect(vi.mocked(writeHandoffFileSync)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(triggerDrainCheck)).toHaveBeenCalledTimes(1);
      expect(removeSession).toHaveBeenCalledWith("conv-1", state.getSession("conv-1"));
      expect(s.calls.clear).toEqual([["session:abc", "session_end"]]);
    } finally { warn.stop(); }
  });

  it("refused as waiting: the claim is kept and the end goes on; failed otherwise: the claim is given back by the end's name, and the end stops", async () => {
    const warn = queueWarnings("sessionEnd:queue");
    try {
      const dup = standIn({ write: refuse(DUPLICATE), pairQueued: false });
      await handleSessionEnd(endingSession(dup.st).state, { session_id: "conv-1", hook_event_name: "SessionEnd" });
      expect(dup.calls.release).toEqual([]);
      expect(dup.calls.clear).toEqual([["session:abc", "session_end"]]);
      expect(vi.mocked(triggerDrainCheck)).toHaveBeenCalledTimes(1);
      expect(warn.count()).toBe(0);

      vi.mocked(triggerDrainCheck).mockClear();
      const failed = standIn({ write: refuse(FAILURE), pairQueued: false });
      await handleSessionEnd(endingSession(failed.st).state, { session_id: "conv-1", hook_event_name: "SessionEnd" });
      expect(failed.calls.release).toEqual([["session:abc", "session_end"]]);
      expect(failed.calls.clear).toEqual([]);
      expect(vi.mocked(triggerDrainCheck)).not.toHaveBeenCalled();
      expect(warn.count()).toBe(3);
    } finally { warn.stop(); }
  });
});

/** A store on which every method is a recorded no-op unless given. */
function recordingStore(known: Record<string, unknown> = {}) {
  const calls: Record<string, unknown[][]> = {};
  const rec = (name: string, ret: unknown) => (...a: unknown[]) => { (calls[name] ??= []).push(a); return Promise.resolve(ret); };
  const base: Record<string, unknown> = { isAvailable: () => true, queryFirst: async () => [], queryExec: async () => undefined, ...known };
  const store = new Proxy(base, { get: (t, k) => (k in t ? t[k as string] : k === "then" ? undefined : rec(String(k), undefined)) });
  return { store: store as never as SurrealStore, calls };
}

describe("the hooks of a running session", () => {
  it("a session start names the rows of the sessions that are running to its cleanup", async () => {
    const { handleSessionStart } = await import("../src/hook-handlers/session-start.js");
    const orphansAsked: unknown[][] = [];
    const withRows = recordingStore({
      ensureAgent: async () => "agent:a1",
      createTask: async () => "task:t1",
      createSession: async () => "session:mine",
      getOrphanedSessions: async (...a: unknown[]) => { orphansAsked.push(a); return []; },
    });
    const sessions = new Map<string, Record<string, unknown>>();
    const state = {
      store: withRows.store,
      embeddings: { isAvailable: () => false },
      config: { paths: { cacheDir: cache } },
      getOrCreateSession: (id: string) => {
        if (!sessions.has(id)) sessions.set(id, { sessionId: id, pendingToolArgs: new Map(), lastSeenMs: 0, beginStart: () => () => {} });
        return sessions.get(id);
      },
      getSession: (id: string) => sessions.get(id),
      runningSessionRowIds: () => ["session:other1", "session:mine"],
    } as unknown as GlobalPluginState;
    const before = Date.now();
    await handleSessionStart(state, { session_id: "starting" });
    expect(orphansAsked).toEqual([[20, ["session:other1", "session:mine"], SESSION_RUNNING_GRACE_MS]]);
    // The start is a hook of its own session.
    expect(sessions.get("starting")!.lastSeenMs as number).toBeGreaterThanOrEqual(before);
  });

  it("a prompt has its session's row opened again if the cleanup closed it", async () => {
    const { handleUserPromptSubmit } = await import("../src/hook-handlers/user-prompt-submit.js");
    const session = new SessionState("conv-p", "conv-p");
    Object.assign(session, { surrealSessionId: "session:p1", projectId: "project:p1", agentId: "agent:a1" });
    const { store, calls } = recordingStore({ getPreviousSessionTurns: async () => [], upsertTurn: async () => "turn:1", relate: async () => true });
    const state = { store, embeddings: { isAvailable: () => false }, getSession: () => session, getOrCreateSession: () => session, registerPendingTask: () => {}, endSettled: () => {} } as unknown as GlobalPluginState;
    // `* ` is the bypass sigil: the turn is stored, retrieval is skipped.
    await handleUserPromptSubmit(state, { session_id: "conv-p", cwd: cache, prompt: "* a prompt of a session that is running" });
    await wait(20);
    expect(calls.bumpSessionTurn).toEqual([["session:p1"]]);
    expect(calls.reopenSessionTakenByCleanup).toEqual([["session:p1"]]);
  });

  it("so does a Stop, whatever its token counts", async () => {
    const { handleStop } = await import("../src/hook-handlers/stop.js");
    const session = new SessionState("conv-s", "conv-s");
    Object.assign(session, { surrealSessionId: "session:s1", projectId: "project:p1", cwd: cache });
    const { store, calls } = recordingStore();
    const state = { store, embeddings: { isAvailable: () => false }, config: { paths: { cacheDir: cache } }, getSession: () => session, sessionForAnswer: () => session } as unknown as GlobalPluginState;
    await handleStop(state, { session_id: "conv-s", cwd: cache, hook_event_name: "Stop" });
    await wait(20);
    expect(calls.addSessionTokens).toEqual([["session:s1", 0, 0]]);
    expect(calls.reopenSessionTakenByCleanup).toEqual([["session:s1"]]);
  });

  it("the reopen never fails its hook: a refusal, a store without the method, a row id that is not one", async () => {
    const failing = { reopenSessionTakenByCleanup: async () => { throw new Error("no answer"); } } as never as SurrealStore;
    await expect(reopenRowTakenByCleanup(failing, "session:r1", "stop")).resolves.toBeUndefined();
    await expect(reopenRowTakenByCleanup({} as never as SurrealStore, "session:r1", "stop")).resolves.toBeUndefined();
    await expect(reopenRowTakenByCleanup(offlineStore().store, "not a row", "stop")).resolves.toBeUndefined();
  });
});

// ═════════════════════════════════════════════════════════════════════════
// Against a database
// ═════════════════════════════════════════════════════════════════════════

const surrealConfig = (db: string) => ({
  url: SURREAL_URL,
  get httpUrl() { return SURREAL_URL.replace("ws://", "http://").replace("wss://", "https://").replace("/rpc", ""); },
  user: SURREAL_USER, pass: SURREAL_PASS, ns: TEST_NS, db,
});
const config = (db: string): MemoryConfig => ({
  surreal: surrealConfig(db),
  embedding: { modelPath: "/dev/null", dimension: 1024 },
  thresholds: { midSessionCleanupThreshold: 25_000 },
  paths: { cacheDir: cache, dataDir: cache },
}) as unknown as MemoryConfig;

let store: SurrealStore | undefined;
/** Every turn a conversation has stored, of a role or of all, whatever was queued. */
async function storedTurns(conv: string, role?: "user" | "assistant"): Promise<number> {
  const rows = await store!.queryFirst<{ count: number }>(
    `SELECT count() AS count FROM turn WHERE session_id = $sid${role ? " AND role = $role" : ""} GROUP ALL`,
    role ? { sid: conv, role } : { sid: conv },
  );
  return rows[0]?.count ?? 0;
}
let state: GlobalPluginState | undefined;

beforeAll(async () => {
  if (process.env.SKIP_INTEGRATION === "1") return;
  store = new SurrealStore(surrealConfig("live"));
  try {
    await Promise.race([
      store.initialize(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("SurrealDB connect timeout after 15s")), 15_000)),
    ]);
  } catch (e) {
    // eslint-disable-next-line no-console
    console.warn("SurrealDB not available, skipping session-cleanup-liveness database tests:", (e as Error).message);
    store = undefined;
    return;
  }
  state = new GlobalPluginState(config("live"), store, {} as unknown as EmbeddingService);
  state.workspaceDir = cache;
}, 30_000);

afterAll(async () => {
  if (!store) return;
  try { await store.queryExec(`REMOVE NAMESPACE ${TEST_NS}`); } catch { /* ok */ }
  try { await store.close(); } catch { /* ok */ }
}, 15_000);

// One pass of the cleanup looks at the newest 20 rows of the whole table, and
// the queue is one for all conversations: each test starts from none.
beforeEach(async () => {
  if (!store?.isAvailable()) return;
  for (const table of ["pending_work", "session", "turn"]) await store.queryExec(`DELETE ${table}`).catch(() => { /* not there yet */ });
  vi.mocked(triggerDrainCheck).mockClear();
  vi.mocked(writeHandoffFileSync).mockClear();
});

function itDb(name: string, fn: () => Promise<void>, timeoutMs = 60_000) {
  it(name, async (ctx) => { if (!store?.isAvailable() || !state) return ctx.skip(); await fn(); }, timeoutMs);
}

/** A session row as a session start leaves it, moved back in time. */
async function row(conv: string | undefined, startedAgo: string, activeAgo: string, extra = "", on: SurrealStore = store!): Promise<string> {
  const id = await on.createSession("agent:test", conv, undefined);
  await on.queryExec(`UPDATE ${id} SET started_at = time::now() - ${startedAgo}, last_active = time::now() - ${activeAgo}${extra ? `, ${extra}` : ""}`);
  return id;
}
async function turns(conv: string, n: number, from = 0): Promise<void> {
  for (let i = from; i < from + n; i++) await store!.upsertTurn({ session_id: conv, role: i % 2 ? "assistant" : "user", text: `turn ${i} of the conversation`, embedding: null });
}
type RowState = { closed: boolean; by: string | null; token: string | null; ended: boolean; reopened: number };
async function rowState(id: string, on: SurrealStore = store!): Promise<RowState> {
  const r = (await on.queryFirst<Record<string, unknown>>(`SELECT cleanup_completed, cleanup_by, cleanup_claim_token, reopen_count, ended_at IS NOT NONE AS ended FROM ${id}`))[0];
  return { closed: r.cleanup_completed === true, by: (r.cleanup_by as string) ?? null, token: (r.cleanup_claim_token as string) ?? null, ended: r.ended === true, reopened: (r.reopen_count as number) ?? 0 };
}
const OPEN: RowState = { closed: false, by: null, token: null, ended: false, reopened: 0 };
const closedBy = (by: string): RowState => ({ closed: true, by, token: null, ended: true, reopened: 0 });
/** The extraction items of a conversation. */
async function extractions(conv: string): Promise<Array<{ status: string; row: string; turns: number }>> {
  const rows = await store!.queryFirst<Record<string, unknown>>(
    `SELECT status, surreal_session_id, payload.turn_count AS turns, created_at FROM pending_work WHERE session_id = $c AND work_type = 'coalesced_extraction' ORDER BY created_at`, { c: conv });
  return rows.map((r) => ({ status: String(r.status), row: String(r.surreal_session_id), turns: Number(r.turns) }));
}
const listed = async (running: string[] = [], recentMs?: number) => (await store!.getOrphanedSessions(20, running, recentMs)).map((r) => String(r.id)).sort();
/** A session in memory on a row, as after its prompts. */
function running(conv: string, rowId: string, userTurns = 3): SessionState {
  const session = state!.getOrCreateSession(conv, conv);
  Object.assign(session, { surrealSessionId: rowId, userTurnCount: userTurns, cwd: cache });
  return session;
}
const end = (conv: string) => handleSessionEnd(state!, { session_id: conv, hook_event_name: "SessionEnd" });

describe("against a database: a running session and another session's start", () => {
  itDb("named as running, its row is left alone, and its own end queues its extraction, writes its handoff and starts the drain", async () => {
    const conv = `live-${uniq()}`;
    // Old by every measure of the database: only its name holds the cleanup back.
    const mine = await row(conv, "5h", "3h");
    await turns(conv, 5);
    running(conv, mine);
    state!.getSession(conv); // a hook of it has just arrived
    expect(state!.runningSessionRowIds()).toContain(mine);

    // Another session starts.
    expect(await listed(state!.runningSessionRowIds())).toEqual([]);
    expect(await runDeferredCleanup(store!, state!.runningSessionRowIds())).toBe(0);
    expect(await rowState(mine)).toEqual(OPEN);
    expect(await extractions(conv)).toEqual([]);

    // The session ends.
    await end(conv);
    expect(await extractions(conv)).toEqual([{ status: "pending", row: mine, turns: 3 }]);
    expect(vi.mocked(writeHandoffFileSync)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(triggerDrainCheck)).toHaveBeenCalledTimes(1);
    expect(await rowState(mine)).toEqual(closedBy("session_end"));
    // Control, what every session start did until 0.9.4: with no name the same row is taken.
    const other = `live-${uniq()}`;
    const theirs = await row(other, "5h", "3h");
    await turns(other, 3);
    expect(await listed([])).toEqual([theirs]);
    await runDeferredCleanup(store!, []);
    expect(await rowState(theirs)).toEqual(closedBy("deferred"));
    expect((await extractions(other)).map((e) => e.row)).toEqual([theirs]);
  });

  itDb("after a daemon restart nothing is named: the row says for itself that it is in use, and a row its conversation left behind does not", async () => {
    const a = `live-a-${uniq()}`, b = `live-b-${uniq()}`, c = `live-c-${uniq()}`;
    const aOld = await row(a, "5h", "30m");   // left behind by a compaction half an hour ago
    const aNew = await row(a, "3h", "10m");   // the conversation's current row
    const bOnly = await row(b, "4h", "3h");   // not used for three hours
    const anonymous = await row(undefined, "10m", "1m"); // no conversation id
    const fresh = await row(c, "1m", "1m");   // started a minute ago
    await turns(a, 3);
    await turns(b, 3);

    expect(await listed([])).toEqual([aOld, bOnly, anonymous].sort());
    expect(await listed([bOnly])).toEqual([aOld, anonymous].sort());
    // A window of five minutes: the current row, used ten minutes ago, is no longer held back.
    expect(await listed([], 5 * 60_000)).toEqual([aNew, aOld, bOnly, anonymous].sort());

    await runDeferredCleanup(store!, []);
    expect(await rowState(aNew)).toEqual(OPEN);
    expect(await rowState(fresh)).toEqual(OPEN);
    for (const taken of [aOld, bOnly, anonymous]) expect(await rowState(taken), taken).toEqual(closedBy("deferred"));
    // The conversation's extraction is queued for the row it left behind.
    expect(await extractions(a)).toEqual([{ status: "pending", row: aOld, turns: 3 }]);
    expect((await extractions(b)).length).toBe(1);
  });

  itDb("a session in a turn of many hours, heard from a moment ago, is kept in memory and keeps its row, and its own end does its work", async () => {
    const conv = `live-${uniq()}`;
    const mine = await row(conv, "5h", "3h");
    await turns(conv, 5);
    const session = running(conv, mine);
    // Its turn began ten hours ago; its last tool call was a moment ago.
    session.turnStartMs = Date.now() - 10 * 60 * 60_000;
    state!.getSession(conv);
    // The daemon's reaper, with no client attached under the session's id.
    state!.reapStaleSessions(undefined, () => false);
    expect(state!.getSession(conv)).toBe(session);
    expect(state!.runningSessionRowIds()).toContain(mine);
    // Another session starts.
    await runDeferredCleanup(store!, state!.runningSessionRowIds());
    expect(await rowState(mine)).toEqual(OPEN);
    await end(conv);
    expect(await extractions(conv)).toEqual([{ status: "pending", row: mine, turns: 3 }]);
    expect(vi.mocked(writeHandoffFileSync)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(triggerDrainCheck)).toHaveBeenCalledTimes(1);
    expect(await rowState(mine)).toEqual(closedBy("session_end"));
  });

  itDb("a row closed while its session was running: the next prompt opens it again, and the end does its own work without a second extraction", async () => {
    const conv = `live-${uniq()}`;
    const mine = await row(conv, "5h", "3h");
    await turns(conv, 3);
    // Nothing says the session is running: its row is taken.
    await runDeferredCleanup(store!, []);
    expect(await rowState(mine)).toEqual(closedBy("deferred"));
    expect(await extractions(conv)).toEqual([{ status: "pending", row: mine, turns: 3 }]);

    // It was running. Its next prompt: the turn count, then the reopen.
    await turns(conv, 2, 3);
    await store!.bumpSessionTurn(mine);
    await reopenRowTakenByCleanup(store!, mine, "userPromptSubmit");
    expect(await rowState(mine)).toEqual({ ...OPEN, reopened: 1 });
    // Open again and just used, it is held back from the next session start.
    expect(await listed([])).toEqual([]);

    // Its end. The item queued early still waits, and reads the turns when it
    // is fetched: no second one. The rest of the end's work is done.
    running(conv, mine);
    await end(conv);
    expect(await extractions(conv)).toEqual([{ status: "pending", row: mine, turns: 3 }]);
    expect(await storedTurns(conv)).toBe(5);
    expect(vi.mocked(writeHandoffFileSync)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(triggerDrainCheck)).toHaveBeenCalledTimes(1);
    expect(await rowState(mine)).toEqual({ ...closedBy("session_end"), reopened: 1 });
    // And a later session start finds nothing to do.
    expect(await runDeferredCleanup(store!, [])).toBe(0);
  });

  itDb("the same, when the early item is already being processed: it has read its turns, so the end queues another", async () => {
    const conv = `live-${uniq()}`;
    const mine = await row(conv, "5h", "3h");
    await turns(conv, 3);
    await runDeferredCleanup(store!, []);
    await store!.queryExec(`UPDATE pending_work SET status = 'processing' WHERE session_id = $c AND work_type = 'coalesced_extraction'`, { c: conv });
    await turns(conv, 2, 3);
    await reopenRowTakenByCleanup(store!, mine, "stop");
    running(conv, mine, 4);
    await end(conv);
    expect((await extractions(conv)).map((e) => [e.status, e.turns])).toEqual([["processing", 3], ["pending", 4]]);
  });

  itDb("the same, when the early item has been processed and nothing was stored since: it read all there is, so the end queues none and does the rest of its work; with the answer of a turn that ran on stored since, the end queues one", async () => {
    for (const since of [0, 1]) {
      vi.mocked(writeHandoffFileSync).mockClear();
      vi.mocked(triggerDrainCheck).mockClear();
      const conv = `live-${uniq()}`;
      const mine = await row(conv, "5h", "3h");
      await turns(conv, 3);
      await runDeferredCleanup(store!, []);
      await store!.queryExec(`UPDATE pending_work SET status = 'completed' WHERE session_id = $c AND work_type = 'coalesced_extraction'`, { c: conv });
      if (since) await turns(conv, 1, 3);
      expect(await store!.countTurnsSinceLastExtraction(conv)).toBe(since);
      await reopenRowTakenByCleanup(store!, mine, "stop");
      running(conv, mine, 3);
      await end(conv);
      expect((await extractions(conv)).map((e) => [e.status, e.turns]), `${since} stored since`).toEqual(since ? [["completed", 3], ["pending", 3]] : [["completed", 3]]);
      expect(vi.mocked(writeHandoffFileSync)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(triggerDrainCheck)).toHaveBeenCalledTimes(1);
      expect(await rowState(mine)).toEqual({ ...closedBy("session_end"), reopened: 1 });
    }
  });

  itDb("a session that ends on a row the cleanup closed takes the claim over, and nothing the cleanup does afterwards undoes it", async () => {
    const conv = `live-${uniq()}`;
    const mine = await row(conv, "5h", "3h");
    // The cleanup of another session's start, part way: claimed, nothing queued yet.
    expect(await store!.claimSessionForCleanup(mine, "deferred")).toBe(true);
    const held = await rowState(mine);
    expect(held).toMatchObject({ closed: true, by: "deferred", ended: true });
    expect(held.token).toMatch(/^[0-9a-f-]{36}$/);
    expect(await store!.claimSessionForCleanup(mine, "deferred")).toBe(false);

    // The session's own end.
    expect(await store!.claimSessionForCleanup(mine, "session_end")).toBe(true);
    const mineNow = await rowState(mine);
    expect(mineNow).toMatchObject({ closed: true, by: "session_end" });
    expect(mineNow.token).not.toBe(held.token);

    // The cleanup goes on: it gives its claim back (its writes failed), or finishes it.
    await store!.releaseSessionClaim(mine, "deferred");
    await store!.clearSessionClaim(mine, "deferred");
    expect(await rowState(mine)).toEqual(mineNow);
    // Nobody else gets the row, and a late write of the ended session opens nothing.
    expect(await store!.claimSessionForCleanup(mine, "deferred")).toBe(false);
    expect(await store!.claimSessionForCleanup(mine, "session_end")).toBe(false);
    expect(await store!.reopenSessionTakenByCleanup(mine)).toBe(false);
    await store!.clearSessionClaim(mine, "session_end");
    expect(await rowState(mine)).toEqual(closedBy("session_end"));
    expect(await listed([])).toEqual([]);
    // The end's own release, had its writes failed, does open the row.
    await store!.releaseSessionClaim(mine, "session_end");
    expect(await rowState(mine)).toEqual(OPEN);
  });

  itDb("only the cleanup's claim is reopened, only on the newest row of a conversation, and each reopen is counted", async () => {
    const conv = `live-${uniq()}`;
    const older = await row(conv, "5h", "4h");
    const newest = await row(conv, "3h", "3h");
    const anonymous = await row(undefined, "3h", "3h");
    for (const id of [older, newest, anonymous]) expect(await store!.claimSessionForCleanup(id, "deferred")).toBe(true);
    expect(await store!.reopenSessionTakenByCleanup(older)).toBe(false);
    expect(await store!.reopenSessionTakenByCleanup(anonymous)).toBe(false);
    expect(await store!.reopenSessionTakenByCleanup(newest)).toBe(true);
    expect(await rowState(newest)).toEqual({ ...OPEN, reopened: 1 });
    expect(await store!.reopenSessionTakenByCleanup(newest)).toBe(false); // open: nothing to reopen
    expect(await store!.claimSessionForCleanup(newest, "deferred")).toBe(true);
    expect(await store!.reopenSessionTakenByCleanup(newest)).toBe(true);
    expect((await rowState(newest)).reopened).toBe(2);
    expect((await rowState(older)).closed).toBe(true);
    // A row that is not there: nothing reopened, nothing created.
    const ghost = `session:ghost_${uniq()}`;
    expect(await store!.reopenSessionTakenByCleanup(ghost)).toBe(false);
    expect((await store!.queryFirst(`SELECT id FROM session WHERE <string>id = $g`, { g: ghost })).length).toBe(0);
  });
});

describe("against a database: a conversation with an extraction waiting", () => {
  itDb("is waiting: pending and active, for this conversation and this kind", async () => {
    const conv = `live-${uniq()}`;
    const make = (data: Record<string, unknown>) => store!.queryExec(`CREATE pending_work CONTENT $data`, { data: { payload: {}, priority: 1, ...data } });
    expect(await store!.hasPendingWorkFor(conv, "coalesced_extraction")).toBe(false);
    await make({ work_type: "coalesced_extraction", session_id: `${conv}-other` });
    await make({ work_type: "causal_graduate", session_id: conv });
    expect(await store!.hasPendingWorkFor(conv, "coalesced_extraction")).toBe(false);
    await make({ work_type: "coalesced_extraction", session_id: conv });
    expect(await store!.hasPendingWorkFor(conv, "coalesced_extraction")).toBe(true);
    await store!.queryExec(`UPDATE pending_work SET status = 'processing' WHERE session_id = $c AND work_type = 'coalesced_extraction'`, { c: conv });
    expect(await store!.hasPendingWorkFor(conv, "coalesced_extraction")).toBe(false);
    await store!.queryExec(`UPDATE pending_work SET status = 'pending', active = false WHERE session_id = $c AND work_type = 'coalesced_extraction'`, { c: conv });
    expect(await store!.hasPendingWorkFor(conv, "coalesced_extraction")).toBe(false);
  });

  itDb("an item at its retry bound is not waiting, for the conversation or of its kind; below the bound it is", async () => {
    const conv = `live-${uniq()}`;
    await store!.queryExec(`CREATE pending_work CONTENT { work_type: "coalesced_extraction", session_id: $c, payload: {}, priority: 1 }`, { c: conv });
    await store!.queryExec(`CREATE pending_work CONTENT { work_type: "causal_graduate", session_id: $c, priority: 7 }`, { c: conv });
    for (const [attempts, waiting] of [[MAX_WORK_ATTEMPTS - 1, true], [MAX_WORK_ATTEMPTS, false], [MAX_WORK_ATTEMPTS + 1, false]] as const) {
      await store!.queryExec(`UPDATE pending_work SET attempts = $a WHERE session_id = $c`, { a: attempts, c: conv });
      expect(await store!.hasPendingWorkFor(conv, "coalesced_extraction"), `attempts ${attempts}`).toBe(waiting);
      expect(await store!.hasPendingWorkOfType("causal_graduate"), `attempts ${attempts}`).toBe(waiting);
    }
  });

  itDb("with only an item at its retry bound, the end queues a new extraction beside it for what was stored since that item was queued, and keeps its claim; with nothing stored since, it queues none, and the item keeps the turns before it", async () => {
    for (const since of [2, 0]) {
      const conv = `live-${uniq()}`;
      const mine = await row(conv, "5h", "3h");
      await turns(conv, 5);
      // Written again since it was queued (its attempts), as any item the queue has claimed.
      await store!.queryExec(`CREATE pending_work CONTENT { work_type: "coalesced_extraction", session_id: $c, payload: {}, priority: 1 }`, { c: conv });
      await store!.queryExec(`UPDATE pending_work SET attempts = $a WHERE session_id = $c`, { a: MAX_WORK_ATTEMPTS, c: conv });
      if (since) await turns(conv, since, 5);
      running(conv, mine);
      await end(conv);
      const pending = (await extractions(conv)).filter((e) => e.status === "pending");
      expect(pending.length, `${since} stored since`).toBe(since ? 2 : 1);
      expect(pending.filter((e) => e.row === mine)).toEqual(since ? [{ status: "pending", row: mine, turns: 3 }] : []);
      expect(await rowState(mine)).toEqual(closedBy("session_end"));
    }
  });

  itDb("the 25 rows a long conversation left behind are closed in two session starts, with no second item and no warning", async () => {
    const conv = `live-${uniq()}`;
    const left: string[] = [];
    for (let i = 0; i < 25; i++) left.push(await row(conv, `${10 + i}h`, `${9 + i}h`));
    const current = await row(conv, "1h", "1m");
    // An extraction waits for the conversation, and has been written since it
    // was queued: the queue's unique index would no longer refuse a second one.
    await store!.queryExec(`CREATE pending_work CONTENT $data`, { data: { work_type: "coalesced_extraction", session_id: conv, surreal_session_id: left[24], payload: { turn_count: 4 }, priority: 1 } });
    await store!.queryExec(`UPDATE pending_work SET priority = 1 WHERE session_id = $c`, { c: conv });
    // The conversation went on after it was queued, so the cleanup counts
    // turns to extract and asks whether an extraction is waiting.
    await turns(conv, 4);
    expect(await store!.countTurnsSinceLastExtraction(conv)).toBe(4);
    const key = await store!.queryFirst<{ dedup_key: string }>(`SELECT dedup_key FROM pending_work WHERE session_id = $c`, { c: conv });
    expect(key[0].dedup_key).toBe(`${conv}|coalesced_extraction|pending`);
    // The two items every start queues when none waits are waiting too.
    for (const work_type of ["causal_graduate", "soul_generate"]) await store!.queryExec(`CREATE pending_work CONTENT $data`, { data: { work_type, session_id: "another", payload: {}, priority: 5 } });

    const closed = async () => (await Promise.all(left.map((id) => rowState(id)))).filter((s) => s.closed).length;
    const warn = queueWarnings("deferred:queue");
    try {
      expect(await runDeferredCleanup(store!, [current])).toBe(0);
      expect(await closed()).toBe(20);
      expect(await runDeferredCleanup(store!, [current])).toBe(0);
      expect(await closed()).toBe(25);
      expect(await runDeferredCleanup(store!, [current])).toBe(0);
      expect(warn.count()).toBe(0);
    } finally { warn.stop(); }
    for (const id of left) expect(await rowState(id), id).toEqual(closedBy("deferred"));
    expect(await rowState(current)).toEqual(OPEN);
    expect((await extractions(conv)).length).toBe(1);
    expect((await store!.queryFirst(`SELECT id FROM pending_work`)).length).toBe(3);
  });
});

describe("against a database: the turns a conversation stored since its last extraction was queued", () => {
  const item = (conv: string, data: Record<string, unknown> = {}) =>
    store!.queryExec(`CREATE pending_work CONTENT $data`, { data: { work_type: "coalesced_extraction", session_id: conv, payload: {}, priority: 1, ...data } });

  itDb("every turn while none was queued, of a role or of all; after an item, only those stored since, whatever the item's status, archived or not", async () => {
    const conv = `live-${uniq()}`;
    await turns(conv, 4);
    expect(await store!.countTurnsSinceLastExtraction(conv, "user")).toBe(2);
    expect(await store!.countTurnsSinceLastExtraction(conv)).toBe(4);
    // An item of another kind, or of another conversation, does not count.
    await store!.queryExec(`CREATE pending_work CONTENT { work_type: "causal_graduate", session_id: $c, priority: 7 }`, { c: conv });
    await item(`${conv}-other`);
    expect(await store!.countTurnsSinceLastExtraction(conv)).toBe(4);
    let from = 4;
    for (const data of [
      { status: "pending" }, { status: "processing" }, { status: "completed" }, { status: "failed" }, { status: "parked" },
      { status: "committing", active: false, archived_status: "completed" }, // a completed sibling's copy
      { status: "pending", active: false, archived_status: "parked" },       // parked beside a parked sibling
      { status: "completed", active: false, archive_reason: "stale_7d_purge" },
      { status: "pending", active: false, archive_reason: "stale_7d_purge" },  // archived by the seven-day purge unread: its verdict stands
    ]) {
      await item(conv, data);
      expect(await store!.countTurnsSinceLastExtraction(conv), JSON.stringify(data)).toBe(0);
      await turns(conv, 3, from);
      expect(await store!.countTurnsSinceLastExtraction(conv), JSON.stringify(data)).toBe(3);
      expect(await store!.countTurnsSinceLastExtraction(conv, "user"), JSON.stringify(data)).toBe(from % 2 ? 1 : 2);
      from += 3;
    }
  });

  itDb("a turn stored at the instant an item was queued counts as read by it", async () => {
    const conv = `live-${uniq()}`;
    await store!.queryExec(`LET $t = time::now();
      CREATE turn CONTENT { session_id: $c, role: "user", text: "a prompt stored as the item is queued", timestamp: $t };
      CREATE pending_work CONTENT { work_type: "coalesced_extraction", session_id: $c, payload: {}, priority: 1, created_at: $t };`, { c: conv });
    expect(await store!.countTurnsSinceLastExtraction(conv, "user")).toBe(0);
  });

  itDb("the cleanup: a row of a conversation whose extraction was processed, with nothing stored since, is closed with nothing queued; with a prompt and its answer since, one is queued for them", async () => {
    const conv = `live-${uniq()}`;
    // The conversation's first run ended, and its extraction was processed.
    const first = await row(conv, "6h", "5h", "cleanup_completed = true, cleanup_by = 'session_end', ended_at = time::now() - 5h");
    await turns(conv, 6);
    await item(conv, { surreal_session_id: first, status: "completed", payload: { turn_count: 3 } });
    // It was resumed under its id, and that run never ended.
    const resumed = await row(conv, "4h", "3h");
    await runDeferredCleanup(store!, []);
    expect(await rowState(resumed)).toEqual(closedBy("deferred"));
    expect((await extractions(conv)).map((e) => e.status)).toEqual(["completed"]);
    // Resumed again: one prompt and its answer, and again no end. The cleanup
    // counts the turns of every role, as it always has.
    const again = await row(conv, "3h", "3h");
    await turns(conv, 2, 6);
    await runDeferredCleanup(store!, []);
    expect((await extractions(conv)).map((e) => [e.status, e.row, e.turns])).toEqual([["completed", first, 3], ["pending", again, 2]]);
    expect(await rowState(again)).toEqual(closedBy("deferred"));
  });
});

describe("against a database: a claim nobody finished", () => {
  const CLOSED = "cleanup_completed = true";

  itDb("is taken again a quarter of an hour later; a claim still being worked on, a finished one and one from before 0.9.4 are not", async () => {
    const convs = { stranded: `live-s-${uniq()}`, held: `live-h-${uniq()}`, before: `live-b-${uniq()}`, finished: `live-f-${uniq()}` };
    const stranded = await row(convs.stranded, "5h", "3h", `${CLOSED}, cleanup_by = 'session_end', cleanup_claim_token = 'gone', ended_at = time::now() - 20m`);
    const held = await row(convs.held, "5h", "3h", `${CLOSED}, cleanup_by = 'deferred', cleanup_claim_token = 'busy', ended_at = time::now() - 5m`);
    const before = await row(convs.before, "5h", "3h", `${CLOSED}, cleanup_claim_token = 'old', ended_at = time::now() - 20d`);
    const finished = await row(convs.finished, "5h", "3h", `${CLOSED}, cleanup_by = 'session_end', ended_at = time::now() - 20d`);
    // Stranded too, but on a row used ten minutes ago: its session may be
    // running, and opens the row again itself.
    const inUse = await row(`live-u-${uniq()}`, "5h", "10m", `${CLOSED}, cleanup_by = 'deferred', cleanup_claim_token = 'gone', ended_at = time::now() - 20m`);
    for (const conv of Object.values(convs)) await turns(conv, 3);

    expect(await listed([])).toEqual([stranded]);
    // Its session named as running: left to that session.
    expect(await listed([stranded])).toEqual([]);
    // The claim itself says the same of each, whoever asks for the row.
    for (const id of [held, before, finished]) expect(await store!.claimSessionForCleanup(id, "deferred"), id).toBe(false);
    expect((await rowState(inUse)).token).toBe("gone");
    expect(await runDeferredCleanup(store!, [])).toBeGreaterThanOrEqual(1);
    expect(await extractions(convs.stranded)).toEqual([{ status: "pending", row: stranded, turns: 3 }]);
    for (const conv of [convs.held, convs.before, convs.finished]) expect(await extractions(conv), conv).toEqual([]);
    // Finished this time: by the cleanup, and without a token.
    expect(await rowState(stranded)).toEqual(closedBy("deferred"));
    expect(await listed([])).toEqual([]);
  });

  itDb("a second claim on a stranded row loses: its age is counted from the claim that took it", async () => {
    const stranded = await row(`live-${uniq()}`, "5h", "3h", `${CLOSED}, cleanup_by = 'deferred', cleanup_claim_token = 'gone', ended_at = time::now() - 20m`);
    const results = await Promise.all([store!.claimSessionForCleanup(stranded, "deferred"), store!.claimSessionForCleanup(stranded, "deferred")]);
    expect(results.filter(Boolean).length).toBe(1);
    expect(await store!.claimSessionForCleanup(stranded, "deferred")).toBe(false);
  });

  itDb("the end of an extractor's own session leaves no token behind, so its row is never read as stranded", async () => {
    const conv = `live-${uniq()}`;
    const mine = await row(conv, "5h", "3h");
    await turns(conv, 3);
    running(conv, mine);
    await handleSessionEnd(state!, { session_id: conv, hook_event_name: "SessionEnd", laqrumcode_drain_session: true });
    expect(await rowState(mine)).toEqual(closedBy("session_end"));
    await store!.queryExec(`UPDATE ${mine} SET ended_at = time::now() - 20m`);
    expect(await listed([])).toEqual([]);
    expect(await extractions(conv)).toEqual([]);
    expect(vi.mocked(triggerDrainCheck)).not.toHaveBeenCalled();
  });
});

describe("against a database: the row a session is put on", () => {
  itDb("an open row is used; one the cleanup closed is opened again and used", async () => {
    const open = `live-${uniq()}`, taken = `live-${uniq()}`;
    const openRow = await row(open, "3h", "1h");
    const takenRow = await row(taken, "3h", "3h");
    expect(await store!.claimSessionForCleanup(takenRow, "deferred")).toBe(true);
    expect(await store!.ensureSessionRow(open, "agent:test")).toBe(openRow);
    expect(await store!.ensureSessionRow(taken, "agent:test")).toBe(takenRow);
    expect(await rowState(takenRow)).toEqual({ ...OPEN, reopened: 1 });
    for (const conv of [open, taken]) expect((await store!.queryFirst(`SELECT id FROM session WHERE kc_session_id = $c`, { c: conv })).length).toBe(1);
  });

  itDb("one closed by an earlier run's own end is not: the session gets a row of its own, and its end does its work", async () => {
    const conv = `live-${uniq()}`;
    const earlier = await row(conv, "5h", "4h");
    await turns(conv, 4);
    // The earlier run ended.
    running(conv, earlier);
    await end(conv);
    expect(await rowState(earlier)).toEqual(closedBy("session_end"));
    await store!.queryExec(`UPDATE pending_work SET status = 'completed' WHERE session_id = $c`, { c: conv });

    // The conversation is resumed, and this run's session start wrote no row
    // (the daemon was starting): its first prompt asks for one.
    const mine = await store!.ensureSessionRow(conv, "agent:test");
    expect(mine).not.toBe(earlier);
    expect(await rowState(mine)).toEqual(OPEN);
    expect(await rowState(earlier)).toEqual(closedBy("session_end"));
    expect(await store!.ensureSessionRow(conv, "agent:test")).toBe(mine);
    await turns(conv, 2, 4);

    vi.mocked(writeHandoffFileSync).mockClear();
    vi.mocked(triggerDrainCheck).mockClear();
    running(conv, mine, 2);
    await end(conv);
    expect((await extractions(conv)).map((e) => [e.status, e.row])).toEqual([["completed", earlier], ["pending", mine]]);
    expect(vi.mocked(writeHandoffFileSync)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(triggerDrainCheck)).toHaveBeenCalledTimes(1);
    expect(await rowState(mine)).toEqual(closedBy("session_end"));
  });
});

describe("against a database: the end of a session the daemon made again", () => {
  const noEmbeddings = { isAvailable: () => false } as unknown as EmbeddingService;
  /** A daemon's state, as after a start or a restart: nothing in memory. */
  function daemon(): GlobalPluginState {
    const st = new GlobalPluginState(config("live"), store!, noEmbeddings);
    st.workspaceDir = cache;
    return st;
  }
  /** Waits for a condition the hooks bring about after they return (a prompt is stored, and counted, after its hook). */
  async function until(what: string, cond: () => Promise<boolean> | boolean, ms = 10_000): Promise<void> {
    const deadline = Date.now() + ms;
    while (!(await cond())) {
      if (Date.now() > deadline) throw new Error(`not within ${ms} ms: ${what}`);
      await new Promise((r) => setTimeout(r, 25));
    }
  }
  /** A prompt and its Stop, through the hooks; waits until the prompt is stored and counted. */
  async function prompt(st: GlobalPluginState, conv: string, stored: number, counted: number): Promise<void> {
    const { handleUserPromptSubmit } = await import("../src/hook-handlers/user-prompt-submit.js");
    const { handleStop } = await import("../src/hook-handlers/stop.js");
    await handleUserPromptSubmit(st, { session_id: conv, cwd: cache, prompt: `* prompt ${stored} of the conversation`, hook_event_name: "UserPromptSubmit" });
    await until(`${stored} prompts stored`, async () => (await storedTurns(conv, "user")) === stored);
    await until(`${counted} prompts counted in memory`, () => st.getSession(conv)?.userTurnCount === counted);
    await handleStop(st, { session_id: conv, cwd: cache, hook_event_name: "Stop" });
  }
  const payloadOf = async (conv: string) => (await store!.queryFirst<{ payload: Record<string, unknown> }>(
    `SELECT payload FROM pending_work WHERE session_id = $c AND work_type = 'coalesced_extraction' AND status = 'pending'`, { c: conv }))[0]?.payload;

  itDb("four prompts, a daemon restart, another session's start and one prompt more: the end queues the extraction of all five", async () => {
    const { handleSessionStart } = await import("../src/hook-handlers/session-start.js");
    const conv = `live-${uniq()}`;
    let st = daemon();
    await handleSessionStart(st, { session_id: conv, cwd: cache, source: "startup", hook_event_name: "SessionStart" });
    const mine = st.getSession(conv)!.surrealSessionId;
    // Started ten minutes ago, so a cleanup looks at it.
    await store!.queryExec(`UPDATE ${mine} SET started_at = time::now() - 10m`);
    for (let i = 1; i <= 4; i++) await prompt(st, conv, i, i);

    // The daemon restarts, and another session starts: nothing is named, and
    // the row, used a moment ago, says for itself that it is in use.
    st = daemon();
    expect(st.runningSessionRowIds()).toEqual([]);
    await runDeferredCleanup(store!, st.runningSessionRowIds());
    expect(await rowState(mine)).toEqual(OPEN);
    expect(await extractions(conv)).toEqual([]);

    // One prompt more: the session is made again, on the same row, and counted from 0.
    await prompt(st, conv, 5, 1);
    expect(st.getSession(conv)!.surrealSessionId).toBe(mine);

    await handleSessionEnd(st, { session_id: conv, hook_event_name: "SessionEnd" });
    expect(await extractions(conv)).toEqual([{ status: "pending", row: mine, turns: 5 }]);
    expect(await payloadOf(conv)).toMatchObject({ turn_count: 5, include_handoff: true, include_reflection: true });
    expect(await rowState(mine)).toEqual(closedBy("session_end"));
    expect(vi.mocked(writeHandoffFileSync)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(triggerDrainCheck)).toHaveBeenCalledTimes(1);
  });

  itDb("a session running through the upgrade on a row 0.9.3 closed: one prompt after it gives a row of its own, and the end queues the extraction", async () => {
    const conv = `live-${uniq()}`;
    // 0.9.3 closed the running session's row (no claimant, its token cleared)
    // and queued an extraction, since processed; the conversation went on.
    const old = await row(conv, "3h", "5m", "cleanup_completed = true, ended_at = time::now() - 2h");
    await store!.queryExec(`CREATE pending_work CONTENT { work_type: "coalesced_extraction", session_id: $c, surreal_session_id: $r, status: "completed", priority: 1, payload: {} }`, { c: conv, r: old });
    await turns(conv, 12); // six prompts and six answers
    const st = daemon();
    await prompt(st, conv, 7, 1);
    const mine = st.getSession(conv)!.surrealSessionId;
    expect(mine).toBeTruthy();
    expect(mine).not.toBe(old);

    await handleSessionEnd(st, { session_id: conv, hook_event_name: "SessionEnd" });
    expect((await extractions(conv)).filter((e) => e.status === "pending")).toEqual([{ status: "pending", row: mine, turns: 7 }]);
    expect(await rowState(mine)).toEqual(closedBy("session_end"));
    expect((await rowState(old)).by).toBeNull();
  });

  itDb("a conversation that goes on under its id after its end, once its extraction was read: an end with no prompt or one queues none, with two it queues one", async () => {
    const { handleSessionStart } = await import("../src/hook-handlers/session-start.js");
    for (const read of ["processing", "completed"]) for (const n of [0, 1, 2]) {
      const conv = `live-${uniq()}`;
      const st = daemon();
      await handleSessionStart(st, { session_id: conv, cwd: cache, source: "startup", hook_event_name: "SessionStart" });
      for (let i = 1; i <= 3; i++) await prompt(st, conv, i, i);
      await handleSessionEnd(st, { session_id: conv, hook_event_name: "SessionEnd" });
      expect((await extractions(conv)).map((e) => [e.status, e.turns])).toEqual([["pending", 3]]);
      await store!.queryExec(`UPDATE pending_work SET status = $s WHERE session_id = $c AND work_type = 'coalesced_extraction'`, { s: read, c: conv });
      // Resumed: a new run of the conversation, with a row of its own.
      await handleSessionStart(st, { session_id: conv, cwd: cache, source: "resume", hook_event_name: "SessionStart" });
      for (let i = 1; i <= n; i++) await prompt(st, conv, 3 + i, i);
      await handleSessionEnd(st, { session_id: conv, hook_event_name: "SessionEnd" });
      const waiting = (await extractions(conv)).filter((e) => e.status === "pending").map((e) => e.turns);
      expect(waiting, `${read}, ${n} prompt(s)`).toEqual(n >= 2 ? [n] : []);
    }
  });

  itDb("an end that comes while its session's last prompt is still being stored waits for it, and counts it: after an extraction that read all before it, and below two alike", async () => {
    const { handleSessionStart } = await import("../src/hook-handlers/session-start.js");
    const { handleUserPromptSubmit } = await import("../src/hook-handlers/user-prompt-submit.js");
    const own = store!.upsertTurn.bind(store!);
    // A slow embedding or a busy database: the prompt takes 800 ms to be
    // stored, and its hook does not wait for it.
    (store as unknown as { upsertTurn: typeof own }).upsertTurn = async (t) => {
      if (t.text.includes("slow")) await new Promise((r) => setTimeout(r, 800));
      return own(t);
    };
    try {
      for (const before of [2, 1]) {
        const conv = `live-${uniq()}`;
        const st = daemon();
        await handleSessionStart(st, { session_id: conv, cwd: cache, source: "startup", hook_event_name: "SessionStart" });
        for (let i = 1; i <= before; i++) await prompt(st, conv, i, i);
        // With two before it, an extraction queued early by another session's cleanup has read them.
        if (before === 2) await store!.queryExec(`CREATE pending_work CONTENT { work_type: "coalesced_extraction", session_id: $c, payload: { turn_count: 2 }, priority: 1, status: "completed" }`, { c: conv });
        await handleUserPromptSubmit(st, { session_id: conv, cwd: cache, prompt: `* slow prompt ${before + 1} of the conversation`, hook_event_name: "UserPromptSubmit" });
        expect(await storedTurns(conv, "user"), "still being stored when the end comes").toBe(before);
        await handleSessionEnd(st, { session_id: conv, hook_event_name: "SessionEnd" });
        expect(await storedTurns(conv, "user")).toBe(before + 1);
        expect((await extractions(conv)).filter((e) => e.status === "pending").map((e) => e.turns), `${before} before it`).toEqual([before + 1]);
      }
    } finally {
      delete (store as unknown as { upsertTurn?: unknown }).upsertTurn;
    }
  });

  type Slowed = "stampSessionProject" | "ensureSessionRow" | "claimSessionForCleanup" | "upsertTurn" | "createTask" | "ensureAgent";
  /** Undoes the change to a store method; reached() settles once the method
   *  is first called, and fails if it is not within 10 seconds. A test waits
   *  for that, not for a fixed time, before the next hook: a hook can take
   *  longer than any fixed time to get there on a loaded machine, and the
   *  next hook would then come first. */
  type Changed = (() => void) & { reached: () => Promise<void> };
  /** Runs `before` ahead of each call of one of the store's methods (only
   *  its first call, with `first`), until the function returned is called. */
  function intercept(name: Slowed, before: () => Promise<unknown>, first: boolean): Changed {
    const target = store as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
    const own = target[name].bind(store);
    let calls = 0;
    let reach!: () => void;
    const arrived = new Promise<void>((r) => { reach = r; });
    target[name] = async (...a: unknown[]) => {
      reach();
      if (!first || calls++ === 0) await before();
      return own(...a);
    };
    const reached = (ms = 10_000) => new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${name} was not called within ${ms} ms`)), ms);
      void arrived.then(() => { clearTimeout(timer); resolve(); });
    });
    return Object.assign(() => { delete target[name]; }, { reached });
  }
  /** Makes one of the store's methods take ms longer (only its first call,
   *  with `first`). */
  function slowDown(name: Slowed, ms: number, first = false): Changed {
    return intercept(name, () => new Promise((r) => setTimeout(r, ms)), first);
  }
  /** Holds the first call of one of the store's methods until release() is
   *  called: the test does what it does meanwhile, however long that takes.
   *  Undoing it releases that call too. */
  function holdFirst(name: Slowed): Changed & { release: () => void } {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const undo = intercept(name, () => gate, true);
    return Object.assign(() => { release(); undo(); }, { reached: undo.reached, release });
  }
  /** Settles once the end of this state waits for its turn writes
   *  (SessionState.settleTurnWrites), after its claim when it has a row. */
  function endWaits(session: SessionState): () => Promise<void> {
    const settle = vi.spyOn(session, "settleTurnWrites");
    return () => until("the end waits for the session's turn writes", () => settle.mock.calls.length > 0);
  }
  /** Makes the first call of one of the store's methods fail. */
  function failFirst(name: "claimSessionForCleanup"): () => void {
    const target = store as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
    const own = target[name].bind(store);
    let calls = 0;
    target[name] = async (...a: unknown[]) => {
      if (calls++ === 0) throw new Error("no answer from the database");
      return own(...a);
    };
    return () => { delete target[name]; };
  }
  /** The answers stored on a row. */
  const answersOn = async (rowId: string) => (await store!.queryFirst<{ count: number }>(
    `SELECT count() AS count FROM turn WHERE role = 'assistant' AND id IN (SELECT VALUE in FROM part_of WHERE out = type::record($r)) GROUP ALL`, { r: rowId }))[0]?.count ?? 0;

  itDb("an end that comes while a prompt's hook is still resolving its session's project waits for the prompt and counts it: after an extraction that read all before it, and below two alike", async () => {
    const { handleSessionStart } = await import("../src/hook-handlers/session-start.js");
    const { handleUserPromptSubmit } = await import("../src/hook-handlers/user-prompt-submit.js");
    for (const before of [2, 1]) {
      const conv = `live-${uniq()}`;
      const st = daemon();
      await handleSessionStart(st, { session_id: conv, cwd: cache, source: "startup", hook_event_name: "SessionStart" });
      const mine = st.getSession(conv)!.surrealSessionId;
      for (let i = 1; i <= before; i++) await prompt(st, conv, i, i);
      if (before === 2) await store!.queryExec(`CREATE pending_work CONTENT { work_type: "coalesced_extraction", session_id: $c, payload: { turn_count: 2 }, priority: 1, status: "completed" }`, { c: conv });
      // The session has no project (as one the daemon made again): the next
      // prompt resolves it first, and is held there until the end waits.
      const session = st.getSession(conv)!;
      session.projectId = "";
      const restore = holdFirst("stampSessionProject");
      try {
        const hook = handleUserPromptSubmit(st, { session_id: conv, cwd: cache, prompt: `* prompt ${before + 1} of the conversation`, hook_event_name: "UserPromptSubmit" });
        await restore.reached();
        expect(await storedTurns(conv, "user"), "not yet being written when the end comes").toBe(before);
        expect(session.turnWritesUnderWay("user"), "but counted as under way").toBe(1);
        const waits = endWaits(session);
        const ending = handleSessionEnd(st, { session_id: conv, hook_event_name: "SessionEnd" });
        await waits();
        restore.release();
        await Promise.all([ending, hook]);
      } finally { restore(); }
      expect(await storedTurns(conv, "user")).toBe(before + 1);
      expect((await extractions(conv)).filter((e) => e.status === "pending"), `${before} before it`).toEqual([{ status: "pending", row: mine, turns: before + 1 }]);
      expect(await rowState(mine)).toEqual(closedBy("session_end"));
    }
  });

  itDb("a prompt is under way once, as its write, while its hook goes on to prepare the context", async () => {
    const { handleSessionStart } = await import("../src/hook-handlers/session-start.js");
    const { handleUserPromptSubmit } = await import("../src/hook-handlers/user-prompt-submit.js");
    const conv = `live-${uniq()}`;
    const st = daemon();
    await handleSessionStart(st, { session_id: conv, cwd: cache, source: "startup", hook_event_name: "SessionStart" });
    const session = st.getSession(conv)!;
    let open!: () => void;
    assembly.gate = new Promise<void>((r) => { open = r; });
    try {
      let done = false;
      const hook = handleUserPromptSubmit(st, { session_id: conv, cwd: cache, prompt: "the first prompt of the conversation, with its context", hook_event_name: "UserPromptSubmit" }).then(() => { done = true; });
      await until("the prompt stored and counted", async () => (await storedTurns(conv, "user")) === 1 && session.userTurnCount === 1);
      expect(done, "its hook still prepares the context").toBe(false);
      expect(session.turnWritesUnderWay()).toBe(0);
      open();
      await hook;
    } finally { assembly.gate = undefined; }
  });

  itDb("an end that comes while a prompt's hook is still making the row of a session the daemon made again waits for the row and the prompt", async () => {
    const { handleSessionStart } = await import("../src/hook-handlers/session-start.js");
    const { handleUserPromptSubmit } = await import("../src/hook-handlers/user-prompt-submit.js");
    const conv = `live-${uniq()}`;
    let st = daemon();
    await handleSessionStart(st, { session_id: conv, cwd: cache, source: "startup", hook_event_name: "SessionStart" });
    const mine = st.getSession(conv)!.surrealSessionId;
    for (let i = 1; i <= 2; i++) await prompt(st, conv, i, i);
    st = daemon();
    const restore = slowDown("ensureSessionRow", 800);
    try {
      const hook = handleUserPromptSubmit(st, { session_id: conv, cwd: cache, prompt: "* prompt 3 of the conversation", hook_event_name: "UserPromptSubmit" });
      await restore.reached();
      expect(st.getSession(conv)?.surrealSessionId, "no row yet when the end comes").toBe("");
      await handleSessionEnd(st, { session_id: conv, hook_event_name: "SessionEnd" });
      await hook;
    } finally { restore(); }
    expect(await extractions(conv)).toEqual([{ status: "pending", row: mine, turns: 3 }]);
    expect(await rowState(mine)).toEqual(closedBy("session_end"));
    expect(st.getSession(conv)).toBeUndefined();
  });

  itDb("an end that comes while Stop is still giving its session a working directory waits for the answer, and counts what it stored", async () => {
    const { handleSessionStart } = await import("../src/hook-handlers/session-start.js");
    const { handleStop } = await import("../src/hook-handlers/stop.js");
    const conv = `live-${uniq()}`;
    const st = daemon();
    await handleSessionStart(st, { session_id: conv, cwd: cache, source: "startup", hook_event_name: "SessionStart" });
    const mine = st.getSession(conv)!.surrealSessionId;
    for (let i = 1; i <= 2; i++) await prompt(st, conv, i, i);
    // An extraction read everything stored so far; the answer of the second
    // turn is still to be stored, by a Stop that first gives the session its
    // directory and project back, held there until the end waits.
    await store!.queryExec(`CREATE pending_work CONTENT { work_type: "coalesced_extraction", session_id: $c, payload: { turn_count: 2 }, priority: 1, status: "completed" }`, { c: conv });
    const session = st.getSession(conv)!;
    Object.assign(session, { cwd: "", projectId: "", lastAssistantText: "the answer of the second turn, which ran on past its prompt" });
    const restore = holdFirst("stampSessionProject");
    try {
      const stop = handleStop(st, { session_id: conv, cwd: cache, hook_event_name: "Stop" });
      await restore.reached();
      expect(await storedTurns(conv, "assistant")).toBe(0);
      expect(session.turnWritesUnderWay("assistant"), "counted as under way").toBe(1);
      const waits = endWaits(session);
      const ending = handleSessionEnd(st, { session_id: conv, hook_event_name: "SessionEnd" });
      await waits();
      restore.release();
      await Promise.all([ending, stop]);
    } finally { restore(); }
    expect(session.turnWritesUnderWay(), "Stop is done: nothing of it is under way").toBe(0);
    expect(await storedTurns(conv, "assistant")).toBe(1);
    expect((await extractions(conv)).filter((e) => e.status === "pending")).toEqual([{ status: "pending", row: mine, turns: 2 }]);
  });

  itDb("a resume while the end waits for a prompt: the resumed run gets its own state and row, and the end queues, closes and removes only its own", async () => {
    const { handleSessionStart } = await import("../src/hook-handlers/session-start.js");
    const { handleUserPromptSubmit } = await import("../src/hook-handlers/user-prompt-submit.js");
    const conv = `live-${uniq()}`;
    const st = daemon();
    await handleSessionStart(st, { session_id: conv, cwd: cache, source: "startup", hook_event_name: "SessionStart" });
    const first = st.getSession(conv)!;
    const mine = first.surrealSessionId;
    for (let i = 1; i <= 2; i++) await prompt(st, conv, i, i);
    const restore = holdFirst("upsertTurn");
    let resumed: SessionState;
    try {
      await handleUserPromptSubmit(st, { session_id: conv, cwd: cache, prompt: "* prompt 3 of the conversation", hook_event_name: "UserPromptSubmit" });
      await restore.reached();
      expect(first.turnWritesUnderWay(), "the prompt's write is under way").toBe(1);
      const waits = endWaits(first);
      const ending = handleSessionEnd(st, { session_id: conv, hook_event_name: "SessionEnd" });
      let settled = false;
      void ending.then(() => { settled = true; }, () => { settled = true; });
      await waits();
      await handleSessionStart(st, { session_id: conv, cwd: cache, source: "resume", hook_event_name: "SessionStart" });
      resumed = st.getSession(conv)!;
      expect(resumed).not.toBe(first);
      expect([settled, first.turnWritesUnderWay()], "the end still waits for the prompt's write").toEqual([false, 1]);
      restore.release();
      await ending;
    } finally { restore(); }
    const theirs = resumed.surrealSessionId;
    expect(theirs).toBeTruthy();
    expect(theirs).not.toBe(mine);
    expect(st.getSession(conv), "the resumed run is still in memory").toBe(resumed);
    expect(await extractions(conv)).toEqual([{ status: "pending", row: mine, turns: 3 }]);
    expect(await rowState(mine), "closed by its end, its claim finished").toEqual(closedBy("session_end"));
    expect(await rowState(theirs)).toEqual(OPEN);
    // The resumed run's own end claims its own row.
    await prompt(st, conv, 4, 1);
    await handleSessionEnd(st, { session_id: conv, hook_event_name: "SessionEnd" });
    expect(await rowState(theirs)).toEqual(closedBy("session_end"));
  });

  itDb("a prompt that comes before the end has claimed its row, with no session start, is put on a row of its own", async () => {
    const { handleSessionStart } = await import("../src/hook-handlers/session-start.js");
    const { handleUserPromptSubmit } = await import("../src/hook-handlers/user-prompt-submit.js");
    const conv = `live-${uniq()}`;
    const st = daemon();
    await handleSessionStart(st, { session_id: conv, cwd: cache, source: "startup", hook_event_name: "SessionStart" });
    const mine = st.getSession(conv)!.surrealSessionId;
    for (let i = 1; i <= 2; i++) await prompt(st, conv, i, i);
    const restore = slowDown("claimSessionForCleanup", 400);
    let next: SessionState;
    try {
      const ending = handleSessionEnd(st, { session_id: conv, hook_event_name: "SessionEnd" });
      await restore.reached();
      await handleUserPromptSubmit(st, { session_id: conv, cwd: cache, prompt: "* prompt 3 of the conversation", hook_event_name: "UserPromptSubmit" });
      next = st.getSession(conv)!;
      expect(next.afterEnd).toBe(true);
      await ending;
    } finally { restore(); }
    expect(next.surrealSessionId).toBeTruthy();
    expect(next.surrealSessionId).not.toBe(mine);
    expect(await rowState(mine)).toEqual(closedBy("session_end"));
    expect(await rowState(next.surrealSessionId)).toEqual(OPEN);
    expect(await extractions(conv)).toEqual([{ status: "pending", row: mine, turns: 2 }]);
    expect(st.getSession(conv)).toBe(next);
  });

  itDb("a resume whose session start began before the end: the end queues, closes and removes only its own, and the resumed run keeps its state and row", async () => {
    const { handleSessionStart } = await import("../src/hook-handlers/session-start.js");
    const conv = `live-${uniq()}`;
    const st = daemon();
    await handleSessionStart(st, { session_id: conv, cwd: cache, source: "startup", hook_event_name: "SessionStart" });
    const first = st.getSession(conv)!;
    const mine = first.surrealSessionId;
    for (let i = 1; i <= 3; i++) await prompt(st, conv, i, i);
    // The resume's start makes its task (400 ms); the end comes meanwhile.
    const restore = slowDown("createTask", 400);
    try {
      const starting = handleSessionStart(st, { session_id: conv, cwd: cache, source: "resume", hook_event_name: "SessionStart" });
      await restore.reached();
      const ending = handleSessionEnd(st, { session_id: conv, hook_event_name: "SessionEnd" });
      await Promise.all([starting, ending]);
    } finally { restore(); }
    const resumed = st.getSession(conv)!;
    expect(resumed).not.toBe(first);
    const theirs = resumed.surrealSessionId;
    expect(theirs).toBeTruthy();
    expect(theirs).not.toBe(mine);
    expect(first.surrealSessionId).toBe(mine);
    expect(await extractions(conv)).toEqual([{ status: "pending", row: mine, turns: 3 }]);
    expect(await rowState(mine), "closed by its end, its claim finished").toEqual(closedBy("session_end"));
    expect(await rowState(theirs)).toEqual(OPEN);
  });

  itDb("a prompt of the ending run that makes its row after the resumed run's start made one is put on a row of its own", async () => {
    const { handleSessionStart } = await import("../src/hook-handlers/session-start.js");
    const { handleUserPromptSubmit } = await import("../src/hook-handlers/user-prompt-submit.js");
    const conv = `live-${uniq()}`;
    let st = daemon();
    await handleSessionStart(st, { session_id: conv, cwd: cache, source: "startup", hook_event_name: "SessionStart" });
    const mine = st.getSession(conv)!.surrealSessionId;
    for (let i = 1; i <= 2; i++) await prompt(st, conv, i, i);
    // The daemon restarts: the next prompt makes the session again, and is
    // held at its agent, before its row; the end comes, then the resume's
    // start, whose row is by then the conversation's newest.
    st = daemon();
    const restore = holdFirst("ensureAgent");
    let resumed: SessionState;
    try {
      const hook = handleUserPromptSubmit(st, { session_id: conv, cwd: cache, prompt: "* prompt 3 of the conversation", hook_event_name: "UserPromptSubmit" });
      await restore.reached();
      const ending = handleSessionEnd(st, { session_id: conv, hook_event_name: "SessionEnd" });
      expect(st.getSession(conv)?.ending, "the end has begun").toBe(true);
      await handleSessionStart(st, { session_id: conv, cwd: cache, source: "resume", hook_event_name: "SessionStart" });
      resumed = st.getSession(conv)!;
      expect(resumed.surrealSessionId, "the resumed run's start made its row").toBeTruthy();
      restore.release();
      await Promise.all([hook, ending]);
    } finally { restore(); }
    const theirs = resumed.surrealSessionId;
    expect(theirs).toBeTruthy();
    const pending = (await extractions(conv)).filter((e) => e.status === "pending");
    expect(pending).toHaveLength(1);
    expect([pending[0].turns, pending[0].row === theirs, pending[0].row === mine]).toEqual([3, false, false]);
    expect(await rowState(pending[0].row)).toEqual(closedBy("session_end"));
    expect(await rowState(theirs), "the resumed run's row is left alone").toEqual(OPEN);
    expect(st.getSession(conv)).toBe(resumed);
  });

  itDb("an end whose claim fails: the next prompt gets a state and row of its own, and the next session start's cleanup takes the old row at once", async () => {
    const { handleSessionStart } = await import("../src/hook-handlers/session-start.js");
    const conv = `live-${uniq()}`;
    const st = daemon();
    await handleSessionStart(st, { session_id: conv, cwd: cache, source: "startup", hook_event_name: "SessionStart" });
    const first = st.getSession(conv)!;
    const mine = first.surrealSessionId;
    // Started ten minutes ago, so a cleanup looks at it.
    await store!.queryExec(`UPDATE ${mine} SET started_at = time::now() - 10m`);
    for (let i = 1; i <= 2; i++) await prompt(st, conv, i, i);
    const restore = failFirst("claimSessionForCleanup");
    try {
      await handleSessionEnd(st, { session_id: conv, hook_event_name: "SessionEnd" });
    } finally { restore(); }
    expect([st.getSession(conv), first.ending]).toEqual([first, true]);
    expect(await rowState(mine)).toEqual(OPEN);
    await prompt(st, conv, 3, 1);
    const next = st.getSession(conv)!;
    expect(next).not.toBe(first);
    expect(next.surrealSessionId).not.toBe(mine);
    expect(st.runningSessionRowIds()).toEqual([next.surrealSessionId]);
    await runDeferredCleanup(store!, st.runningSessionRowIds());
    expect((await extractions(conv)).map((e) => [e.status, e.row])).toEqual([["pending", mine]]);
    expect((await rowState(mine)).by).toBe("deferred");
  });

  itDb("two ends of one run are one end, and a Stop of that run after a resume is stored on its row and counted", async () => {
    const { handleSessionStart } = await import("../src/hook-handlers/session-start.js");
    const { handleStop } = await import("../src/hook-handlers/stop.js");
    const conv = `live-${uniq()}`;
    const st = daemon();
    await handleSessionStart(st, { session_id: conv, cwd: cache, source: "startup", hook_event_name: "SessionStart" });
    const first = st.getSession(conv)!;
    const mine = first.surrealSessionId;
    for (let i = 1; i <= 2; i++) await prompt(st, conv, i, i);
    // An extraction read everything stored so far: only the late answer is new.
    await store!.queryExec(`CREATE pending_work CONTENT { work_type: "coalesced_extraction", session_id: $c, payload: { turn_count: 2 }, priority: 1, status: "completed" }`, { c: conv });
    first.lastAssistantText = "the answer of the second turn, stored after the resume";
    // The end's claim is held until the resume and the Stop are done.
    const restore = holdFirst("claimSessionForCleanup");
    let resumed: SessionState;
    try {
      const ending = handleSessionEnd(st, { session_id: conv, hook_event_name: "SessionEnd" });
      const again = handleSessionEnd(st, { session_id: conv, hook_event_name: "SessionEnd" });
      expect(again).toBe(ending);
      await restore.reached();
      await handleSessionStart(st, { session_id: conv, cwd: cache, source: "resume", hook_event_name: "SessionStart" });
      resumed = st.getSession(conv)!;
      expect(resumed).not.toBe(first);
      await handleStop(st, { session_id: conv, cwd: cache, hook_event_name: "Stop" });
      restore.release();
      await ending;
    } finally { restore(); }
    expect(await answersOn(mine)).toBe(1);
    expect(await answersOn(resumed.surrealSessionId)).toBe(0);
    expect((await extractions(conv)).filter((e) => e.status === "pending")).toEqual([{ status: "pending", row: mine, turns: 2 }]);
    expect(await rowState(mine)).toEqual(closedBy("session_end"));
    expect(await rowState(resumed.surrealSessionId)).toEqual(OPEN);
    expect(st.getSession(conv)).toBe(resumed);
  });

  itDb("a prompt whose state the session cap dropped during its lookup makes a row of its own; a later state's lookup finds that row as the conversation's newest and goes on on it, and the run's earlier row is left", async () => {
    const { handleSessionStart } = await import("../src/hook-handlers/session-start.js");
    const { handleUserPromptSubmit } = await import("../src/hook-handlers/user-prompt-submit.js");
    const conv = `live-${uniq()}`;
    let st = daemon();
    await handleSessionStart(st, { session_id: conv, cwd: cache, source: "startup", hook_event_name: "SessionStart" });
    const mine = st.getSession(conv)!.surrealSessionId;
    for (let i = 1; i <= 2; i++) await prompt(st, conv, i, i);
    // The daemon restarts with room for three sessions: the next prompt makes
    // the session again and looks its row up, and is held there while three
    // other sessions take the state's place.
    const prevCap = process.env.LAQRUMCODE_MAX_SESSIONS;
    process.env.LAQRUMCODE_MAX_SESSIONS = "3";
    try { st = daemon(); } finally {
      if (prevCap === undefined) delete process.env.LAQRUMCODE_MAX_SESSIONS;
      else process.env.LAQRUMCODE_MAX_SESSIONS = prevCap;
    }
    const restore = holdFirst("ensureSessionRow");
    let dropped!: SessionState;
    try {
      const hook = handleUserPromptSubmit(st, { session_id: conv, cwd: cache, prompt: "* prompt 3 of the conversation", hook_event_name: "UserPromptSubmit" });
      await restore.reached();
      dropped = st.getSession(conv)!;
      for (const k of ["a", "b", "c"]) st.getOrCreateSession(`${conv}-other-${k}`, `${conv}-other-${k}`);
      expect(st.holds(dropped), "dropped during its lookup").toBe(false);
      restore.release();
      await hook;
    } finally { restore(); }
    await until("prompt 3 stored", async () => (await storedTurns(conv, "user")) === 3);
    const own = dropped.surrealSessionId;
    expect(own, "a row of its own").toBeTruthy();
    expect(own).not.toBe(mine);
    // The next prompt makes a later state of the run, which looks the row up:
    // the conversation's newest open row is the dropped prompt's.
    await prompt(st, conv, 4, 1);
    const later = st.getSession(conv)!;
    expect(later).not.toBe(dropped);
    expect(later.surrealSessionId).toBe(own);
    await handleSessionEnd(st, { session_id: conv, hook_event_name: "SessionEnd" });
    expect(await extractions(conv)).toEqual([{ status: "pending", row: own, turns: 4 }]);
    expect(await rowState(own)).toEqual(closedBy("session_end"));
    expect(await rowState(mine), "the run's earlier row is left to the cleanup of a later session start").toEqual(OPEN);
  });

  itDb("a session of one prompt, with nothing stored before it, still queues no extraction", async () => {
    const { handleSessionStart } = await import("../src/hook-handlers/session-start.js");
    const conv = `live-${uniq()}`;
    const st = daemon();
    await handleSessionStart(st, { session_id: conv, cwd: cache, source: "startup", hook_event_name: "SessionStart" });
    const mine = st.getSession(conv)!.surrealSessionId;
    await prompt(st, conv, 1, 1);
    await handleSessionEnd(st, { session_id: conv, hook_event_name: "SessionEnd" });
    expect(await extractions(conv)).toEqual([]);
    expect(await rowState(mine)).toEqual(closedBy("session_end"));
    expect(vi.mocked(triggerDrainCheck)).toHaveBeenCalledTimes(1);
  });
});

describe("against a database: rows from before the upgrade", () => {
  itDb("a row created before the two new columns existed is claimed, reopened and counted like any other, and one closed then is not handed to a session", async () => {
    const old = new SurrealStore(surrealConfig(`upgrade_${uniq()}`));
    await old.initialize();
    try {
      // The table as 0.9.3 had it.
      await old.queryExec(`REMOVE FIELD IF EXISTS cleanup_by ON session; REMOVE FIELD IF EXISTS reopen_count ON session;`);
      const running093 = `live-${uniq()}`, taken093 = `live-${uniq()}`;
      const openRow = await row(running093, "5h", "3h", "", old);
      // Closed by the cleanup of 0.9.3 while its session was running: no claimant is recorded.
      const takenRow = await row(taken093, "5h", "1m", `cleanup_completed = true, ended_at = time::now() - 1h`, old);
      // The upgrade.
      await old.queryExec(await readFile(SCHEMA, "utf8"));

      expect(await rowState(openRow, old)).toEqual(OPEN);
      expect(await old.claimSessionForCleanup(openRow, "deferred")).toBe(true);
      expect(await old.reopenSessionTakenByCleanup(openRow)).toBe(true);
      expect(await rowState(openRow, old)).toEqual({ ...OPEN, reopened: 1 });
      await old.bumpSessionTurn(openRow);
      expect(await old.claimSessionForCleanup(openRow, "session_end")).toBe(true);
      expect(await rowState(openRow, old)).toMatchObject({ closed: true, by: "session_end" });

      // The session that was running through the upgrade is not in the
      // daemon's memory (the upgrade restarted the daemon): its next prompt
      // gives it a row of its own, which it claims at its end. A prompt does
      // not open the old row, and the cleanup does not take it.
      expect(await old.reopenSessionTakenByCleanup(takenRow)).toBe(false);
      expect(await old.claimSessionForCleanup(takenRow, "deferred")).toBe(false);
      const mine = await old.ensureSessionRow(taken093, "agent:test");
      expect(mine).not.toBe(takenRow);
      expect(await old.claimSessionForCleanup(mine, "session_end")).toBe(true);
    } finally {
      try { await old.close(); } catch { /* ok */ }
    }
  });

  itDb("code of 0.9.3 at work on the same database closes a running session's row: the session's own end takes it over and does its work", async () => {
    // The claim and the token clear of 0.9.3's cleanup, as that release sends them.
    const claim093 = async (id: string) => (await store!.queryFirst(
      `UPDATE ${id} SET cleanup_completed = true, ended_at = time::now(), cleanup_claim_token = $myToken WHERE cleanup_completed != true OR cleanup_claim_token = $myToken RETURN BEFORE`,
      { myToken: `t093-${uniq()}` })).length === 1;
    const clear093 = (id: string) => store!.queryExec(`UPDATE ${id} SET cleanup_claim_token = NONE`);

    // Finished before the session ends: claimed, its extraction queued, its token cleared.
    const conv = `live-${uniq()}`;
    const mine = await row(conv, "5h", "3h");
    await turns(conv, 4);
    running(conv, mine);
    expect(await claim093(mine)).toBe(true);
    await store!.queryExec(`CREATE pending_work CONTENT $data`, { data: {
      work_type: "coalesced_extraction", session_id: conv, surreal_session_id: mine,
      payload: { turn_count: 4, include_handoff: true, include_reflection: true, source: "deferred_cleanup" }, priority: 1 } });
    await clear093(mine);
    expect(await rowState(mine)).toEqual({ ...closedBy("session_end"), by: null });
    // Neither a prompt of the session nor the cleanup of this version opens or takes it.
    expect(await store!.reopenSessionTakenByCleanup(mine)).toBe(false);
    expect(await listed([])).toEqual([]);
    expect(await store!.claimSessionForCleanup(mine, "deferred")).toBe(false);
    // The session ends: it takes the row over and does its work, with no second extraction (one is waiting).
    await end(conv);
    expect((await extractions(conv)).map((e) => [e.status, e.row])).toEqual([["pending", mine]]);
    expect(vi.mocked(writeHandoffFileSync)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(triggerDrainCheck)).toHaveBeenCalledTimes(1);
    expect(await rowState(mine)).toEqual(closedBy("session_end"));
    // A second end of the same session finds the row its own already: nothing more.
    running(conv, mine);
    await end(conv);
    expect((await extractions(conv)).length).toBe(1);
    expect(vi.mocked(writeHandoffFileSync)).toHaveBeenCalledTimes(1);

    // Still at work when the session ends: 0.9.3 clears its token after the end took the row over.
    const conv2 = `live-${uniq()}`;
    const theirs = await row(conv2, "5h", "3h");
    await turns(conv2, 4);
    running(conv2, theirs);
    expect(await claim093(theirs)).toBe(true);
    await end(conv2);
    await clear093(theirs);
    expect(await rowState(theirs)).toEqual(closedBy("session_end"));
    expect((await extractions(conv2)).map((e) => [e.status, e.row])).toEqual([["pending", theirs]]);

    // Two ends at once on such a row: one holds it.
    const third = await row(`live-${uniq()}`, "5h", "3h");
    expect(await claim093(third)).toBe(true);
    const both = await Promise.all([store!.claimSessionForCleanup(third, "session_end"), store!.claimSessionForCleanup(third, "session_end")]);
    expect(both.filter(Boolean).length).toBe(1);
  });
});
