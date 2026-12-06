/**
 * The runs of one conversation and their ends, through the hooks, in memory.
 *
 * A conversation runs under one id; a resume is its next run, and the end of
 * a run (SessionEnd) can still be at work when the next run's hooks arrive.
 * Each run has its own row, task and project, and each end works on its own
 * run's: these tests drive the real hooks (session start, prompt, Stop, end)
 * on a real GlobalPluginState, with a store that records every call and can
 * hold any of them, so that the hooks interleave in the orders that matter.
 *
 * What is tested here (0.9.4):
 *   - a session start that began before the end gives its run's pillars to a
 *     state of its own, not to the ending one (and a compaction's start, the
 *     same run, goes on the ending state; the end keeps the row it claimed);
 *   - the pillars are given in one step, also when making them failed, and
 *     not to a state that left memory meanwhile;
 *   - the end's two waits share one budget;
 *   - a prompt or a Stop held before its write is waited for; a prompt's hold
 *     goes as soon as its write is registered;
 *   - a prompt of a run whose end has begun gets a row of its own;
 *   - an end that lost its claim removes only its own state;
 *   - a second end of the run is the same end;
 *   - a Stop of the ending run is stored on that run;
 *   - the handoff file is left to an end still at work.
 *
 * The same orders against a database are in session-cleanup-liveness.test.ts.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Never a real drain, never a real handoff file.
vi.mock("../src/daemon/auto-drain.js", async (original) => ({
  ...(await original<typeof import("../src/daemon/auto-drain.js")>()),
  triggerDrainCheck: vi.fn(),
}));
vi.mock("../src/engine/handoff-file.js", async (original) => ({
  ...(await original<typeof import("../src/engine/handoff-file.js")>()),
  writeHandoffFileSync: vi.fn(),
}));
// A prompt's context is not assembled: it can be held, to keep a prompt's
// hook running after its write.
const assembly = vi.hoisted(() => ({ gate: undefined as Promise<void> | undefined }));
vi.mock("../src/context-assembler.js", async (original) => ({
  ...(await original<typeof import("../src/context-assembler.js")>()),
  assembleContextString: async () => {
    if (assembly.gate) await assembly.gate;
    return "";
  },
}));
// The wakeup is only looked at: which handoff file it would read.
vi.mock("../src/engine/wakeup.js", async (original) => ({
  ...(await original<typeof import("../src/engine/wakeup.js")>()),
  synthesizeWakeup: vi.fn(async () => null),
}));
// Not under test: maintenance and the seeds a session start makes.
vi.mock("../src/engine/maintenance.js", () => ({ runBootstrapMaintenance: vi.fn() }));
vi.mock("../src/engine/identity.js", async (original) => ({
  ...(await original<typeof import("../src/engine/identity.js")>()),
  seedIdentity: vi.fn(async () => undefined),
}));
vi.mock("../src/engine/cognitive-bootstrap.js", async (original) => ({
  ...(await original<typeof import("../src/engine/cognitive-bootstrap.js")>()),
  seedCognitiveBootstrap: vi.fn(async () => undefined),
}));
vi.mock("../src/engine/hooks/profile.js", async (original) => ({
  ...(await original<typeof import("../src/engine/hooks/profile.js")>()),
  seedHookProfileDirective: vi.fn(async () => undefined),
}));

import { GlobalPluginState, SessionState } from "../src/engine/state.js";
import { SurrealStore } from "../src/engine/surreal.js";
import { handleSessionEnd, TURN_WRITE_WAIT_MS } from "../src/hook-handlers/session-end.js";
import { handleSessionStart } from "../src/hook-handlers/session-start.js";
import { handleUserPromptSubmit, START_ROW_WAIT_MS } from "../src/hook-handlers/user-prompt-submit.js";
import { handleStop } from "../src/hook-handlers/stop.js";
import { synthesizeWakeup } from "../src/engine/wakeup.js";
import { log } from "../src/engine/log.js";
import type { MemoryConfig } from "../src/engine/config.js";

process.env.LAQRUMCODE_AUTO_DRAIN = "0";

let cache = "";
beforeAll(() => { cache = mkdtempSync(join(tmpdir(), "run-order-")); });
afterAll(() => { rmSync(cache, { recursive: true, force: true }); });
afterEach(() => {
  vi.useRealTimers();
  assembly.gate = undefined;
  vi.mocked(synthesizeWakeup).mockClear();
});

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const uniq = () => `conv-${Math.random().toString(36).slice(2, 10)}`;

type Call = { name: string; args: unknown[] };
type Hold = { reached: Promise<unknown[]>; release: (...value: unknown[]) => void; fail: (e: Error) => void };

/**
 * A store that records every call, answers as a database with nothing in it
 * would (or as `answers` says), and can hold the next call of a method until
 * the test lets it go. Turns written through it are counted as stored since
 * the conversation's last extraction, after `before` of each role.
 */
function recordingStore(opts: { available?: boolean; before?: { user: number; assistant: number } } = {}) {
  const calls: Call[] = [];
  const holds = new Map<string, Array<{ reach: (a: unknown[]) => void; gate: Promise<{ value?: unknown; given?: boolean; error?: Error }> }>>();
  const before = opts.before ?? { user: 3, assistant: 3 };
  let tasks = 0;
  let rows = 0;
  const written = (conv: unknown, role?: unknown) => calls.filter((c) => c.name === "upsertTurn"
    && (c.args[0] as { session_id: string }).session_id === conv
    && (role === undefined || (c.args[0] as { role: string }).role === role)).length;
  const answers: Record<string, (...a: unknown[]) => unknown> = {
    ensureAgent: () => "agent:a",
    ensureProjectByRoot: () => "project:p",
    createTask: () => `task:t${++tasks}`,
    createSession: () => `session:new${++rows}`,
    // The conversation's newest row: the next run's, in these tests.
    ensureSessionRow: () => "session:newest",
    claimSessionForCleanup: () => true,
    countTurnsSinceLastExtraction: (conv, role) => (role === "user" ? before.user : role === "assistant" ? before.assistant : before.user + before.assistant) + written(conv, role),
    hasPendingWorkFor: () => false,
    hasPendingWorkOfType: () => false,
    upsertTurn: () => `turn:${calls.filter((c) => c.name === "upsertTurn").length}`,
    relate: () => true,
    queryFirst: () => [],
    getOrphanedSessions: () => [],
    getPreviousSessionTurns: () => [],
  };
  const call = (name: string) => async (...args: unknown[]) => {
    calls.push({ name, args });
    const h = holds.get(name)?.shift();
    if (h) {
      h.reach(args);
      const r = await h.gate;
      if (r.error) throw r.error;
      if (r.given) return r.value;
    }
    return answers[name]?.(...args);
  };
  const available = opts.available ?? true;
  const base: Record<string, unknown> = { isAvailable: () => available, isConnected: () => available };
  const store = new Proxy(base, { get: (t, k) => (k in t ? t[k as string] : k === "then" ? undefined : call(String(k))) }) as never as SurrealStore;
  /** Hold the next call of `name`: it waits until release (its usual answer,
   *  or the one given) or fail. */
  const hold = (name: string): Hold => {
    let reach!: (a: unknown[]) => void;
    const reached = new Promise<unknown[]>((r) => { reach = r; });
    let open!: (v: { value?: unknown; given?: boolean; error?: Error }) => void;
    const gate = new Promise<{ value?: unknown; given?: boolean; error?: Error }>((r) => { open = r; });
    if (!holds.has(name)) holds.set(name, []);
    holds.get(name)!.push({ reach, gate });
    return { reached, release: (...value: unknown[]) => open(value.length ? { value: value[0], given: true } : {}), fail: (error) => open({ error }) };
  };
  const named = (name: string) => calls.filter((c) => c.name === name).map((c) => c.args);
  /** The calls that name `id` anywhere in their arguments. */
  const naming = (id: string) => calls.filter((c) => JSON.stringify(c.args).includes(`"${id}"`));
  /** What the end queued, by kind. */
  const queued = (kind: string) => calls
    .filter((c) => c.name === "queryExec" && String(c.args[0]).startsWith("CREATE pending_work"))
    .map((c) => (c.args[1] as { data: Record<string, unknown> }).data)
    .filter((d) => d.work_type === kind);
  return { store, calls, hold, named, naming, queued, answers };
}

function rig(opts: { available?: boolean; embeddings?: boolean; before?: { user: number; assistant: number } } = {}) {
  const st = recordingStore(opts);
  const config = { thresholds: { midSessionCleanupThreshold: 25_000 }, paths: { cacheDir: cache } } as unknown as MemoryConfig;
  const embeddings = { isAvailable: () => opts.embeddings === true, embed: async () => null, dispose: async () => undefined };
  const state = new GlobalPluginState(config, st.store, embeddings as never);
  // No daily rollup in a test.
  state.lastRollupDay = new Date().toISOString().slice(0, 10);
  return { state, st };
}

/** A run of a conversation on its row, as after its prompts. */
function running(state: GlobalPluginState, id: string, extra: Partial<SessionState> = {}): SessionState {
  const s = state.getOrCreateSession(id, id);
  Object.assign(s, { surrealSessionId: "session:mine", taskId: "task:mine", projectId: "project:mine", agentId: "agent:mine", cwd: cache, userTurnCount: 3 }, extra);
  return s;
}
const end = (state: GlobalPluginState, id: string) => handleSessionEnd(state, { session_id: id, hook_event_name: "SessionEnd" });
/** A session start of the conversation; with `cwd` null it reports no directory. */
const start = (state: GlobalPluginState, id: string, source = "resume", cwd: string | null = cache) => handleSessionStart(state, { session_id: id, source, ...(cwd === null ? {} : { cwd }), hook_event_name: "SessionStart" });
const prompt = (state: GlobalPluginState, id: string, text: string) => handleUserPromptSubmit(state, { session_id: id, cwd: cache, prompt: text, hook_event_name: "UserPromptSubmit" });
const stop = (state: GlobalPluginState, id: string) => handleStop(state, { session_id: id, cwd: cache, hook_event_name: "Stop" });

/** The end of run A: its row, task and project, and the turns it counted. */
const A_EXTRACTION = { surreal_session_id: "session:mine", task_id: "task:mine", project_id: "project:mine" };

describe("a session start that began before the end", () => {
  // The start awaits its pillars; the end begins meanwhile, on the state the
  // start looked up. Until 0.9.4 the start wrote its pillars onto that state
  // as it went: the end queued under the next run's row, task or project,
  // left its own row's claim, and removed the next run's state.
  for (const at of ["ensureAgent", "createTask", "createSession"] as const) {
    for (const endDone of [true, false]) {
      it(`gives its run's pillars to a state of its own (held at ${at}, the end ${endDone ? "done" : "still at work"} when they are made)`, async () => {
        const { state, st } = rig();
        const id = uniq();
        const a = running(state, id);
        const held = st.hold(at);
        const starting = start(state, id);
        await held.reached;
        // The end holds after its extraction is queued, before it removes A.
        const endHeld = endDone ? undefined : st.hold("hasPendingWorkOfType");
        const ending = end(state, id);
        if (endHeld) await endHeld.reached; else await ending;
        held.release();
        await starting;
        const b = state.getSession(id)!;
        expect(b).not.toBe(a);
        expect([b.surrealSessionId, b.taskId, b.projectId, b.agentId, b.cwd]).toEqual(["session:new1", "task:t1", "project:p", "agent:a", cache]);
        expect(b.afterEnd, "it replaced the ending state, or found none").toBe(!endDone);
        if (endHeld) { endHeld.release(); await ending; }
        // The end worked on run A's row, task and project only.
        expect([a.surrealSessionId, a.taskId, a.projectId, a.agentId]).toEqual(["session:mine", "task:mine", "project:mine", "agent:mine"]);
        expect(st.queued("coalesced_extraction")).toEqual([expect.objectContaining({ ...A_EXTRACTION, payload: expect.objectContaining({ turn_count: 3 }) })]);
        for (const kind of ["causal_graduate", "soul_generate"]) expect(st.queued(kind)).toEqual([expect.objectContaining(A_EXTRACTION)]);
        const onMine = st.naming("session:mine").map((c) => c.name);
        expect(new Set(onMine)).toEqual(new Set(["claimSessionForCleanup", "queryExec", "clearSessionClaim"]));
        expect(st.named("clearSessionClaim")).toEqual([["session:mine", "session_end"]]);
        // The start's own row is put to use, and named to its cleanup as running.
        expect(st.naming("session:new1").map((c) => c.name)).toEqual(["markSessionActive", "linkSessionToTask", "getOrphanedSessions"]);
        // The next run stays in memory.
        expect(state.getSession(id)).toBe(b);
      });
    }
  }

  for (const claimFirst of [true, false]) it(`a compaction's start is the same run: its row goes on the ending state, and the end keeps the row it claimed (${claimFirst ? "the claim answered before" : "the row given while the claim is still on its way"})`, async () => {
    const { state, st } = rig();
    const id = uniq();
    const a = running(state, id);
    const held = st.hold("createSession");
    const compacting = start(state, id, "compact");
    await held.reached;
    // The end claims and then waits for a prompt still under way.
    const release = a.holdTurnWrite("user");
    const claimed = st.hold("claimSessionForCleanup");
    const ending = end(state, id);
    await claimed.reached;
    if (claimFirst) claimed.release();
    held.release();
    await compacting;
    if (!claimFirst) claimed.release();
    expect(state.getSession(id)).toBe(a);
    expect(a.surrealSessionId, "the compaction's row").toBe("session:new1");
    release();
    await ending;
    expect(st.named("claimSessionForCleanup")).toEqual([["session:mine", "session_end"]]);
    expect(st.queued("coalesced_extraction")).toEqual([expect.objectContaining({ surreal_session_id: "session:mine" })]);
    expect(st.named("clearSessionClaim")).toEqual([["session:mine", "session_end"]]);
    expect(state.getSession(id)).toBeUndefined();
  });

  it("gives what it made when making the rest failed", async () => {
    const { state, st } = rig();
    const id = uniq();
    const held = st.hold("createSession");
    const starting = start(state, id);
    await held.reached;
    held.fail(new Error("the row was not made"));
    await expect(starting).resolves.toBeDefined();
    const s = state.getSession(id)!;
    expect([s.agentId, s.cwd, s.projectId, s.taskId, s.surrealSessionId]).toEqual(["agent:a", cache, "project:p", "task:t1", ""]);
    expect(st.named("markSessionActive")).toEqual([]);
  });

  it("a new state has the directory of the run before when the start reports none", async () => {
    const { state, st } = rig();
    const id = uniq();
    const a = running(state, id);
    const held = st.hold("createTask");
    const starting = start(state, id, "resume", null);
    await held.reached;
    await end(state, id);
    held.release();
    await starting;
    const b = state.getSession(id)!;
    expect(b).not.toBe(a);
    expect(st.named("ensureProjectByRoot").length, "the project of the run before's directory").toBe(1);
    expect([b.cwd, b.projectId, b.surrealSessionId]).toEqual([cache, "project:p", "session:new1"]);
  });

  it("and its project when there is no directory at all", async () => {
    const { state, st } = rig();
    const id = uniq();
    // The daemon made this state again: its project from its row, no directory.
    const a = running(state, id, { cwd: "" });
    const held = st.hold("createTask");
    const starting = start(state, id, "resume", null);
    await held.reached;
    await end(state, id);
    held.release();
    await starting;
    const b = state.getSession(id)!;
    expect(b).not.toBe(a);
    expect(st.named("ensureProjectByRoot")).toEqual([]);
    expect(st.named("createSession")).toEqual([["agent:a", id, "project:mine"]]);
    expect([b.projectId, b.cwd, b.surrealSessionId]).toEqual(["project:mine", "", "session:new1"]);
  });

  it("and its agent when the start made none", async () => {
    const { state, st } = rig();
    const id = uniq();
    const a = running(state, id);
    const held = st.hold("ensureAgent");
    const starting = start(state, id);
    await held.reached;
    await end(state, id);
    held.fail(new Error("the agent was not made"));
    await expect(starting).resolves.toBeDefined();
    const b = state.getSession(id)!;
    expect(b).not.toBe(a);
    expect([b.agentId, b.cwd, b.projectId, b.surrealSessionId]).toEqual(["agent:mine", cache, "project:mine", ""]);
  });

  it("counts as a hook of its session from its first moment: another start's cleanup leaves the row of a long-silent run alone meanwhile", async () => {
    const { state, st } = rig();
    const id = uniq();
    const a = running(state, id);
    a.lastSeenMs = Date.now() - 3 * 60 * 60_000;
    expect(state.runningSessionRowIds()).toEqual([]);
    const held = st.hold("ensureAgent");
    const starting = start(state, id);
    await held.reached;
    expect(state.runningSessionRowIds()).toEqual(["session:mine"]);
    held.release();
    await starting;
  });

  it("does not give them to a state that left memory meanwhile, but to the one in memory now", async () => {
    const { state, st } = rig();
    const id = uniq();
    const held = st.hold("createTask");
    const starting = start(state, id, "startup");
    await held.reached;
    const looked = state.getSession(id)!;
    state.removeSession(id); // reaped, or evicted at the cap
    held.release();
    await starting;
    const s = state.getSession(id)!;
    expect(s).not.toBe(looked);
    expect([s.surrealSessionId, s.taskId, s.afterEnd]).toEqual(["session:new1", "task:t1", false]);
    expect(looked.surrealSessionId).toBe("");
  });
});

describe("the end's waits for its turns", () => {
  it("share one budget: an end that waited for its row waits no longer before it counts", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { state, st } = rig();
    const id = uniq();
    const s = state.getOrCreateSession(id, id);
    Object.assign(s, { cwd: cache, userTurnCount: 3 });
    // A prompt's hook is making the row, and never lets its prompt go.
    const release = s.holdTurnWrite("user");
    let done = false;
    const ending = end(state, id).then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(4_000);
    s.surrealSessionId = "session:mine";
    await vi.advanceTimersByTimeAsync(TURN_WRITE_WAIT_MS - 4_000 - 10);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(done, "done once the one budget has passed").toBe(true);
    await ending;
    expect(st.named("claimSessionForCleanup")).toEqual([["session:mine", "session_end"]]);
    // The prompt still under way counts as the prompt it will be.
    expect(st.queued("coalesced_extraction")).toEqual([expect.objectContaining({ payload: expect.objectContaining({ turn_count: 4 }) })]);
    release();
  });

  it("an end marks its state as ending even when the store is not available: the next prompt gets a state of its own", async () => {
    const { state } = rig({ available: false });
    const id = uniq();
    const a = running(state, id);
    await end(state, id);
    expect(a.ending).toBe(true);
    await prompt(state, id, "* the next run's first prompt");
    const b = state.getSession(id)!;
    expect(b).not.toBe(a);
    expect(b.afterEnd).toBe(true);
  });

  it("wait for a prompt whose hook has not started its write yet", async () => {
    const { state, st } = rig({ before: { user: 1, assistant: 1 } });
    const id = uniq();
    // The daemon made this state again: it has a row, but no project yet.
    const a = running(state, id, { userTurnCount: 1, projectId: "", cwd: "" });
    const held = st.hold("ensureProjectByRoot");
    const prompting = prompt(state, id, "* the second prompt of the run");
    await held.reached;
    const ending = end(state, id);
    await wait(30);
    expect(st.named("clearSessionClaim"), "the end waits for the prompt").toEqual([]);
    held.release();
    await prompting;
    await ending;
    expect(a.userTurnCount).toBe(2);
    expect(st.queued("coalesced_extraction")).toEqual([expect.objectContaining({ surreal_session_id: "session:mine", payload: expect.objectContaining({ turn_count: 2 }) })]);
  });

  it("wait for a Stop whose hook has not started its write yet", async () => {
    // Nothing stored since the last extraction but the answer under way.
    const { state, st } = rig({ before: { user: 0, assistant: 0 } });
    const id = uniq();
    const a = running(state, id, { userTurnCount: 2, projectId: "", cwd: "", lastAssistantText: "the answer to the second prompt" });
    const held = st.hold("ensureProjectByRoot");
    const stopping = stop(state, id);
    await held.reached;
    const ending = end(state, id);
    await wait(30);
    expect(st.named("clearSessionClaim"), "the end waits for the answer").toEqual([]);
    held.release();
    await stopping;
    await ending;
    expect(st.named("upsertTurn").map((a) => (a[0] as { role: string }).role)).toEqual(["assistant"]);
    expect(st.queued("coalesced_extraction"), "the answer was counted as stored").toEqual([expect.objectContaining({ surreal_session_id: "session:mine" })]);
    expect(a.lastAssistantTurnId).toBe("turn:1");
  });

  it("do not wait for a prompt whose write is registered: its hold has gone", async () => {
    const { state, st } = rig({ before: { user: 1, assistant: 1 } });
    const id = uniq();
    const a = running(state, id, { userTurnCount: 1 });
    let open!: () => void;
    assembly.gate = new Promise<void>((r) => { open = r; });
    const prompting = prompt(state, id, "a question whose context is still being prepared");
    for (let i = 0; i < 50 && a.userTurnCount < 2; i++) await wait(5);
    expect(a.userTurnCount, "the prompt is stored").toBe(2);
    const ending = end(state, id);
    const first = await Promise.race([ending.then(() => "ended"), wait(1_000).then(() => "still waiting")]);
    open();
    await prompting;
    await ending;
    expect(first).toBe("ended");
    expect(st.queued("coalesced_extraction")).toEqual([expect.objectContaining({ payload: expect.objectContaining({ turn_count: 2 }) })]);
  });
});

describe("the row of a prompt", () => {
  it("a prompt during the end gets a state and a row of its own, never the conversation's newest", async () => {
    const { state, st } = rig();
    const id = uniq();
    const a = running(state, id);
    const claim = st.hold("claimSessionForCleanup");
    const ending = end(state, id);
    await claim.reached;
    await prompt(state, id, "* the next run's first prompt");
    const b = state.getSession(id)!;
    expect(b).not.toBe(a);
    expect([b.afterEnd, b.surrealSessionId]).toEqual([true, "session:new1"]);
    expect(st.named("createSession")).toEqual([["agent:a", id, "project:p"]]);
    expect(st.named("ensureSessionRow")).toEqual([]);
    claim.release();
    await ending;
    expect(st.queued("coalesced_extraction")).toEqual([expect.objectContaining(A_EXTRACTION)]);
    expect(state.getSession(id)).toBe(b);
  });

  it("a prompt of the ending run that makes its row after the end began gets a row of its own, and the end claims that row", async () => {
    const { state, st } = rig();
    const id = uniq();
    // A run whose session start wrote no row.
    const a = running(state, id, { surrealSessionId: "", agentId: "", userTurnCount: 1 });
    const held = st.hold("ensureAgent");
    const prompting = prompt(state, id, "* the second prompt of the run");
    await held.reached;
    const ending = end(state, id);
    await wait(30);
    held.release();
    await prompting;
    await ending;
    expect(a.surrealSessionId).toBe("session:new1");
    expect(st.named("ensureSessionRow"), "the conversation's newest row can be the next run's").toEqual([]);
    expect(st.named("claimSessionForCleanup")).toEqual([["session:new1", "session_end"]]);
    expect(st.queued("coalesced_extraction")).toEqual([expect.objectContaining({ surreal_session_id: "session:new1" })]);
  });

  it("the next run's first prompt waits for that run's session start under way, and its row is the one that start makes", async () => {
    const { state, st } = rig();
    const id = uniq();
    running(state, id);
    const claim = st.hold("claimSessionForCleanup");
    const ending = end(state, id);
    await claim.reached;
    const held = st.hold("createSession");
    const starting = start(state, id);
    await held.reached;
    const b = state.getSession(id)!;
    expect([b.afterEnd, b.startsUnderWay]).toEqual([true, 1]);
    // Held at its agent, the last call before it chooses its row, so that it
    // chooses while the start is still making the row.
    const agent = st.hold("ensureAgent");
    const prompting = prompt(state, id, "* the next run's first prompt");
    await agent.reached;
    agent.release();
    await wait(0);
    expect(st.named("createSession"), "the prompt waits, and makes no row").toHaveLength(1);
    held.release("session:started");
    await starting;
    await prompting;
    expect([state.getSession(id) === b, b.surrealSessionId]).toEqual([true, "session:started"]);
    expect(st.named("createSession"), "one row for the run").toHaveLength(1);
    expect(st.named("bumpSessionTurn")).toEqual([["session:started"]]);
    claim.release();
    await ending;
    expect(st.named("claimSessionForCleanup")).toEqual([["session:mine", "session_end"]]);
  });

  it("and for a resume's session start that began before the run's end, counted on the ending state: its row is the next run's, and the prompt makes none", async () => {
    const { state, st } = rig();
    const id = uniq();
    const a = running(state, id);
    const held = st.hold("createSession");
    const starting = start(state, id);
    await held.reached;
    expect(a.startsUnderWay).toBe(1);
    const claim = st.hold("claimSessionForCleanup");
    const ending = end(state, id);
    await claim.reached;
    const agent = st.hold("ensureAgent");
    const prompting = prompt(state, id, "* the next run's first prompt");
    await agent.reached;
    const b = state.getSession(id)!;
    // Under way for the next run's state too, which it gives its pillars to.
    expect([b === a, b.afterEnd, b.startsUnderWay, a.startsUnderWay]).toEqual([false, true, 1, 1]);
    agent.release();
    await wait(0);
    expect(st.named("createSession"), "the prompt waits, and makes no row").toHaveLength(1);
    held.release("session:started");
    await starting;
    await prompting;
    expect([state.getSession(id) === b, b.surrealSessionId, b.startsUnderWay, a.startsUnderWay]).toEqual([true, "session:started", 0, 0]);
    expect(st.named("createSession"), "one row for the run").toHaveLength(1);
    expect(st.named("bumpSessionTurn")).toEqual([["session:started"]]);
    claim.release();
    await ending;
    expect(a.surrealSessionId).toBe("session:mine");
    expect(st.named("claimSessionForCleanup")).toEqual([["session:mine", "session_end"]]);
  });

  it("and for a session start of the next run that begins while it waits for that one, which then fails: the run's row is the later start's, and the prompt makes none", async () => {
    const { state, st } = rig();
    const id = uniq();
    running(state, id);
    const first = st.hold("createSession");
    const second = st.hold("createSession");
    const startingFirst = start(state, id);
    await first.reached;
    const claim = st.hold("claimSessionForCleanup");
    const ending = end(state, id);
    await claim.reached;
    const agent = st.hold("ensureAgent");
    const prompting = prompt(state, id, "* the next run's first prompt");
    await agent.reached;
    const b = state.getSession(id)!;
    agent.release();
    await wait(0);
    const startingSecond = start(state, id);
    await second.reached;
    expect([state.getSession(id) === b, b.startsUnderWay]).toEqual([true, 2]);
    first.fail(new Error("the row was not made"));
    await startingFirst;
    await wait(20);
    expect([b.surrealSessionId, st.named("createSession").length], "still waiting for the later start").toEqual(["", 2]);
    second.release("session:second");
    await startingSecond;
    await prompting;
    expect([b.surrealSessionId, b.startsUnderWay]).toEqual(["session:second", 0]);
    expect(st.named("createSession"), "the two starts' only").toHaveLength(2);
    expect(st.named("bumpSessionTurn")).toEqual([["session:second"]]);
    claim.release();
    await ending;
  });

  it("and for one that began before the end of the run whose place the run before took: a third run's first prompt waits for it too", async () => {
    const { state, st } = rig();
    const id = uniq();
    const a = running(state, id);
    const held = st.hold("createSession");
    const starting = start(state, id);
    await held.reached;
    const claimA = st.hold("claimSessionForCleanup");
    const endingA = end(state, id);
    await claimA.reached;
    // The next run, on a row of its own, whose end begins while that start
    // is still under way.
    const b = state.getOrCreateSession(id, id, { replaceEnding: true });
    Object.assign(b, { surrealSessionId: "session:b", taskId: "task:b", projectId: "project:mine", agentId: "agent:mine", cwd: cache, userTurnCount: 3 });
    expect([b.afterEnd, b.startsUnderWay]).toEqual([true, 1]);
    const claimB = st.hold("claimSessionForCleanup");
    const endingB = end(state, id);
    await claimB.reached;
    const agent = st.hold("ensureAgent");
    const prompting = prompt(state, id, "* the third run's first prompt");
    await agent.reached;
    const c = state.getSession(id)!;
    expect([c === b, c.afterEnd, c.startsUnderWay]).toEqual([false, true, 1]);
    agent.release();
    await wait(0);
    expect(st.named("createSession"), "the prompt waits, and makes no row").toHaveLength(1);
    held.release("session:started");
    await starting;
    await prompting;
    expect([state.getSession(id) === c, c.surrealSessionId]).toEqual([true, "session:started"]);
    expect([a.startsUnderWay, b.startsUnderWay, c.startsUnderWay]).toEqual([0, 0, 0]);
    expect(st.named("createSession"), "one row for the run").toHaveLength(1);
    claimA.release();
    claimB.release();
    await endingA;
    await endingB;
    expect(st.named("claimSessionForCleanup")).toEqual([["session:mine", "session_end"], ["session:b", "session_end"]]);
  });

  it("and when the run's end failed, for a session start that began before that end", async () => {
    const { state, st } = rig();
    const id = uniq();
    const a = running(state, id);
    const held = st.hold("createSession");
    const starting = start(state, id);
    await held.reached;
    const claim = st.hold("claimSessionForCleanup");
    const ending = end(state, id);
    await claim.reached;
    claim.fail(new Error("the claim got no answer"));
    await ending;
    expect([a.ending, a.endInFlight, a.startsUnderWay]).toEqual([true, undefined, 1]);
    const agent = st.hold("ensureAgent");
    const prompting = prompt(state, id, "* the next run's first prompt");
    await agent.reached;
    const b = state.getSession(id)!;
    expect([b === a, b.afterEnd, b.startsUnderWay]).toEqual([false, true, 1]);
    agent.release();
    await wait(0);
    expect(st.named("createSession"), "the prompt waits, and makes no row").toHaveLength(1);
    held.release("session:started");
    await starting;
    await prompting;
    expect([b.surrealSessionId, st.named("createSession").length]).toEqual(["session:started", 1]);
  });

  it("and for one that began before the end, once the next run's state has left memory with an end of its own: a later state's first prompt waits for it too, and takes its row", async () => {
    const { state, st } = rig();
    const id = uniq();
    running(state, id);
    const held = st.hold("createSession");
    const startingA = start(state, id);
    await held.reached;
    const claimA = st.hold("claimSessionForCleanup");
    const endingA = end(state, id);
    await claimA.reached;
    // The next run, on the row its own session start makes, ends and leaves
    // memory while the first run's end is still at work.
    await start(state, id);
    const b = state.getSession(id)!;
    expect([b.afterEnd, b.surrealSessionId, b.startsUnderWay]).toEqual([true, "session:new1", 1]);
    await end(state, id);
    expect(state.getSession(id)).toBeUndefined();
    const agent = st.hold("ensureAgent");
    const prompting = prompt(state, id, "* a prompt after the second run's end");
    await agent.reached;
    const c = state.getSession(id)!;
    expect([c.afterEnd, c.duringEnd?.run, c.startsUnderWay]).toEqual([false, undefined, 1]);
    agent.release();
    await wait(0);
    expect(st.named("createSession"), "the prompt waits, and makes no row").toHaveLength(2);
    held.release("session:started");
    await startingA;
    await prompting;
    expect([state.getSession(id) === c, c.surrealSessionId]).toEqual([true, "session:started"]);
    expect(st.named("createSession"), "the two starts' only").toHaveLength(2);
    expect(st.named("bumpSessionTurn")).toEqual([["session:started"]]);
    claimA.release();
    await endingA;
  });

  it("and makes a row of its own when that start fails", async () => {
    const { state, st } = rig();
    const id = uniq();
    running(state, id);
    const held = st.hold("createSession");
    const starting = start(state, id);
    await held.reached;
    const claim = st.hold("claimSessionForCleanup");
    const ending = end(state, id);
    await claim.reached;
    const agent = st.hold("ensureAgent");
    const prompting = prompt(state, id, "* the next run's first prompt");
    await agent.reached;
    const b = state.getSession(id)!;
    agent.release();
    await wait(0);
    expect(st.named("createSession"), "the prompt waits").toHaveLength(1);
    held.fail(new Error("the row was not made"));
    await starting;
    await prompting;
    expect([state.getSession(id) === b, b.surrealSessionId]).toEqual([true, "session:new1"]);
    expect(st.named("ensureSessionRow")).toEqual([]);
    claim.release();
    await ending;
  });
});

describe("one end per run", () => {
  it("an end that lost its claim removes only its own state", async () => {
    const { state, st } = rig();
    const id = uniq();
    running(state, id);
    const claim = st.hold("claimSessionForCleanup");
    const ending = end(state, id);
    await claim.reached;
    await prompt(state, id, "* the next run's first prompt");
    const b = state.getSession(id)!;
    claim.release(false);
    await ending;
    expect(state.getSession(id)).toBe(b);
    expect(st.queued("coalesced_extraction")).toEqual([]);
  });

  it("a second end of the run is the same end", async () => {
    const { state, st } = rig();
    const id = uniq();
    const a = running(state, id);
    const claim = st.hold("claimSessionForCleanup");
    const first = end(state, id);
    await claim.reached;
    const second = end(state, id);
    expect(second).toBe(first);
    claim.release();
    await first;
    expect(st.named("claimSessionForCleanup")).toHaveLength(1);
    expect(st.queued("coalesced_extraction")).toHaveLength(1);
    expect(a.endInFlight).toBeUndefined();
  });

  it("an end that failed is not joined: a later one runs again", async () => {
    const { state, st } = rig();
    const id = uniq();
    const a = running(state, id);
    const claim = st.hold("claimSessionForCleanup");
    const first = end(state, id);
    await claim.reached;
    claim.fail(new Error("the claim got no answer"));
    await first;
    expect([state.getSession(id), a.ending, a.endInFlight]).toEqual([a, true, undefined]);
    const second = end(state, id);
    expect(second).not.toBe(first);
    await second;
    expect(st.named("claimSessionForCleanup")).toEqual([["session:mine", "session_end"], ["session:mine", "session_end"]]);
    expect(st.queued("coalesced_extraction")).toHaveLength(1);
    expect(state.getSession(id)).toBeUndefined();
  });

  it("an end that comes after the next run has begun is that run's", async () => {
    const { state, st } = rig();
    const id = uniq();
    running(state, id);
    const claim = st.hold("claimSessionForCleanup");
    const first = end(state, id);
    await claim.reached;
    await prompt(state, id, "* the next run's first prompt");
    const second = end(state, id);
    expect(second).not.toBe(first);
    await second;
    claim.release();
    await first;
    expect(st.named("claimSessionForCleanup")).toEqual([["session:mine", "session_end"], ["session:new1", "session_end"]]);
  });
});

describe("the run a Stop answers", () => {
  it("a Stop that comes after the next run began, before its first prompt, is stored on the ending run", async () => {
    const { state, st } = rig();
    const id = uniq();
    const a = running(state, id, { lastAssistantText: "the answer of the ending run" });
    const claim = st.hold("claimSessionForCleanup");
    const ending = end(state, id);
    await claim.reached;
    await start(state, id);
    const b = state.getSession(id)!;
    expect(b).not.toBe(a);
    expect(state.sessionForAnswer(id)).toBe(a);
    await stop(state, id);
    expect(st.named("relate").filter((r) => r[1] === "part_of")).toEqual([["turn:1", "part_of", "session:mine"]]);
    expect(st.named("addSessionTokens").map((r) => r[0])).toEqual(["session:mine"]);
    expect([a.lastAssistantTurnId, b.lastAssistantTurnId]).toEqual(["turn:1", ""]);
    // Once the next run has a prompt, a Stop is its own.
    await prompt(state, id, "* the next run's first prompt");
    expect(state.sessionForAnswer(id)).toBe(b);
    claim.release();
    await ending;
    expect(state.sessionForAnswer(id)).toBe(b);
  });

  it("goes to the ending run while the next run's prompt is under way only once that prompt has started", () => {
    const state = new GlobalPluginState({ thresholds: {}, paths: { cacheDir: "/tmp" } } as never, { isAvailable: () => false } as never, { isAvailable: () => false } as never);
    const a = state.getOrCreateSession("c", "c");
    a.ending = true;
    const settled = Promise.resolve();
    a.endInFlight = settled;
    const b = state.getOrCreateSession("c", "c", { replaceEnding: true });
    expect(state.sessionForAnswer("c")).toBe(a);
    const release = b.holdTurnWrite("user");
    expect(state.sessionForAnswer("c"), "a prompt of the next run is under way").toBe(b);
    release();
    expect(state.sessionForAnswer("c")).toBe(a);
    state.removeSession("c", b);
    expect(state.sessionForAnswer("c"), "the next run left memory").toBe(a);
    state.endSettled("c", a, Promise.resolve());
    expect(state.sessionForAnswer("c"), "another end settling changes nothing").toBe(a);
    state.endSettled("c", a, settled);
    expect([state.sessionForAnswer("c"), a.endInFlight, state.endInFlightFor("c")]).toEqual([undefined, undefined, false]);
  });
});

describe("the handoff file and an end still at work", () => {
  const scopes = () => vi.mocked(synthesizeWakeup).mock.calls.map((c) => c[3]);

  it("a session start reads its directory's handoff file", async () => {
    const { state } = rig({ embeddings: true });
    await start(state, uniq(), "startup");
    expect(scopes()).toEqual([cache]);
  });

  it("not while the previous run's end is at work: that end writes it", async () => {
    const { state, st } = rig({ embeddings: true });
    const id = uniq();
    running(state, id);
    const claim = st.hold("claimSessionForCleanup");
    const ending = end(state, id);
    await claim.reached;
    await start(state, id);
    claim.release();
    await ending;
    expect(scopes()).toEqual([undefined]);
  });

  it("nor at a compaction during the end of the same run", async () => {
    const { state, st } = rig({ embeddings: true });
    const id = uniq();
    const a = running(state, id);
    const held = st.hold("createSession");
    const claim = st.hold("claimSessionForCleanup");
    const compacting = start(state, id, "compact");
    await held.reached;
    const ending = end(state, id);
    await claim.reached;
    held.release();
    await compacting;
    expect(state.getSession(id)).toBe(a);
    claim.release();
    await ending;
    expect(scopes()).toEqual([undefined]);
  });

  it("nor when that end began while the start was under way, and it reads it once that end is done", async () => {
    const { state, st } = rig({ embeddings: true });
    const id = uniq();
    running(state, id);
    const held = st.hold("createTask");
    const claim = st.hold("claimSessionForCleanup");
    const starting = start(state, id);
    await held.reached;
    const ending = end(state, id);
    await claim.reached;
    held.release();
    await starting;
    claim.release();
    await ending;
    await start(state, id);
    expect(scopes()).toEqual([undefined, cache]);
  });

  it("nor while the first run's end is at work once a third run took the second's place and the second run's end has settled", async () => {
    const { state, st } = rig({ embeddings: true });
    const id = uniq();
    running(state, id);
    const claimA = st.hold("claimSessionForCleanup");
    const claimB = st.hold("claimSessionForCleanup");
    const endingA = end(state, id);
    await claimA.reached;
    const b = state.getOrCreateSession(id, id, { replaceEnding: true });
    Object.assign(b, { surrealSessionId: "session:b", agentId: "agent:mine", cwd: cache });
    const endingB = end(state, id);
    await claimB.reached;
    state.getOrCreateSession(id, id, { replaceEnding: true });
    claimB.release();
    await endingB;
    await start(state, id);
    claimA.release();
    await endingA;
    expect(scopes()).toEqual([undefined]);
  });
});

describe("a session start's new row", () => {
  it("is never opened again once someone has claimed it", async () => {
    const real = new SurrealStore({ url: "ws://127.0.0.1:0/rpc", ns: "t", db: "t", user: "u", pass: "p" } as never, { skipSupervisorRegister: true });
    const queryExec = vi.fn(async (_sql: string) => undefined);
    (real as unknown as Record<string, unknown>).queryExec = queryExec;
    await real.markSessionActive("session:x");
    expect(queryExec.mock.calls.map((c) => c[0].replace(/\s+/g, " ").trim())).toEqual([
      "UPDATE session:x SET cleanup_completed = false, last_active = time::now() WHERE cleanup_by IS NONE",
    ]);
  });
});

describe("the row of a prompt of a run that has none", () => {
  /** A run of the conversation with no row in memory (a daemon restart, a
   *  reap), its first prompt counted. */
  const rowless = (state: GlobalPluginState, id: string) => running(state, id, { surrealSessionId: "", userTurnCount: 1 });
  /** What names a row other than to mark it running: what claims or closes
   *  it, queues under it or stores a turn on it. */
  const touching = (st: ReturnType<typeof recordingStore>, row: string) =>
    st.naming(row).map((c) => c.name).filter((n) => !["markSessionActive", "linkSessionToTask", "getOrphanedSessions"].includes(n));

  it("the run's end and a resume's session start come while the prompt looks the row up, which returns the resumed run's row: the run gets a row of its own", async () => {
    const { state, st } = rig();
    const id = uniq();
    const a = rowless(state, id);
    const look = st.hold("ensureSessionRow");
    const prompting = prompt(state, id, "* the second prompt of the run");
    await look.reached;
    const claim = st.hold("claimSessionForCleanup");
    const ending = end(state, id);
    await wait(10);
    await start(state, id);
    const b = state.getSession(id)!;
    expect([b === a, b.surrealSessionId, state.holds(a)]).toEqual([false, "session:new1", false]);
    look.release("session:new1");
    await prompting;
    claim.release();
    await ending;
    expect(a.surrealSessionId).toBe("session:new2");
    expect(st.named("claimSessionForCleanup")).toEqual([["session:new2", "session_end"]]);
    expect(st.queued("coalesced_extraction")).toEqual([expect.objectContaining({ surreal_session_id: "session:new2" })]);
    expect(touching(st, "session:new1")).toEqual([]);
  });

  it("a session start that began during the lookup: the prompt waits for it, and gets a row of its own when the run's end began first and the start gave its row to the next run", async () => {
    const { state, st } = rig();
    const id = uniq();
    const a = rowless(state, id);
    const look = st.hold("ensureSessionRow");
    const make = st.hold("createSession");
    const prompting = prompt(state, id, "* the second prompt of the run");
    await look.reached;
    const starting = start(state, id);
    // The start's row is made, and not yet given to a state; the lookup
    // returns it, the conversation's newest.
    await make.reached;
    look.release("session:theirs");
    await wait(10);
    expect(a.surrealSessionId, "the prompt waits for the start").toBe("");
    const claim = st.hold("claimSessionForCleanup");
    const ending = end(state, id);
    await wait(10);
    make.release("session:theirs");
    await starting;
    await prompting;
    const b = state.getSession(id)!;
    claim.release();
    await ending;
    expect([b === a, b.surrealSessionId, a.surrealSessionId]).toEqual([false, "session:theirs", "session:new1"]);
    expect(st.named("claimSessionForCleanup")).toEqual([["session:new1", "session_end"]]);
    expect(touching(st, "session:theirs")).toEqual([]);
  });

  it("and takes the row that start gives the run when no end came", async () => {
    const { state, st } = rig();
    const id = uniq();
    const a = rowless(state, id);
    const look = st.hold("ensureSessionRow");
    const make = st.hold("createSession");
    const prompting = prompt(state, id, "* the second prompt of the run");
    await look.reached;
    const starting = start(state, id);
    await make.reached;
    look.release("session:theirs");
    await wait(10);
    make.release("session:theirs");
    await starting;
    await prompting;
    expect([state.getSession(id) === a, a.surrealSessionId]).toEqual([true, "session:theirs"]);
    expect(st.named("createSession"), "the start's only").toHaveLength(1);
  });

  it("a session start under way when the prompt comes: the prompt waits for it without looking the row up, and gets a row of its own when the run's end began first", async () => {
    const { state, st } = rig();
    const id = uniq();
    const a = rowless(state, id);
    const make = st.hold("createSession");
    const starting = start(state, id);
    await make.reached;
    expect(a.startsUnderWay).toBe(1);
    const prompting = prompt(state, id, "* the second prompt of the run");
    await wait(10);
    const claim = st.hold("claimSessionForCleanup");
    const ending = end(state, id);
    await wait(10);
    make.release("session:theirs");
    await starting;
    await prompting;
    const b = state.getSession(id)!;
    claim.release();
    await ending;
    expect(st.named("ensureSessionRow")).toEqual([]);
    expect([b === a, b.surrealSessionId, a.surrealSessionId]).toEqual([false, "session:theirs", "session:new1"]);
    expect(st.named("claimSessionForCleanup")).toEqual([["session:new1", "session_end"]]);
    expect(a.startsUnderWay).toBe(0);
  });

  it("and a row of its own, with no lookup, when the run's end began first and the start then fails", async () => {
    const { state, st } = rig();
    const id = uniq();
    const a = rowless(state, id);
    const make = st.hold("createSession");
    const starting = start(state, id);
    await make.reached;
    const prompting = prompt(state, id, "* the second prompt of the run");
    await wait(10);
    const claim = st.hold("claimSessionForCleanup");
    const ending = end(state, id);
    await wait(10);
    expect([a.ending, state.holds(a)]).toEqual([true, true]);
    make.fail(new Error("the row was not made"));
    await starting;
    await prompting;
    claim.release();
    await ending;
    expect(st.named("ensureSessionRow")).toEqual([]);
    expect(a.surrealSessionId).toBe("session:new1");
    expect(st.named("bumpSessionTurn")).toEqual([["session:new1"]]);
  });

  it("and a row of its own, with no lookup, when the run's end begins as a start that gave the run no row lets the prompt go, before the prompt's wait goes on: the state is then still in memory", async () => {
    const { state, st } = rig();
    st.answers.ensureSessionRow = () => "session:newest";
    const id = uniq();
    const a = rowless(state, id);
    const make = st.hold("createSession");
    const mark = st.hold("markSessionActive");
    const starting = start(state, id);
    await make.reached;
    const prompting = prompt(state, id, "* the second prompt of the run");
    await wait(10);
    expect(a.startsUnderWay).toBe(1);
    // The start's row comes back with no id: the start gives the run none and
    // lets the prompt go, and the run's end begins in that same turn of the
    // event loop, before the prompt's wait goes on. (The daemon calls a hook
    // once its request has been read, so its hooks do not make this order.)
    let ending: Promise<unknown> | undefined;
    let atEnd: unknown[] = [];
    void mark.reached.then(() => { atEnd = [a.startsUnderWay, state.holds(a), a.surrealSessionId]; ending = end(state, id); });
    make.release("");
    await mark.reached;
    await wait(20);
    mark.release();
    await starting;
    await prompting;
    await ending;
    expect(atEnd).toEqual([0, true, ""]);
    expect([a.ending, a.surrealSessionId]).toEqual([true, "session:new1"]);
    expect(st.named("ensureSessionRow"), "the newest row can be one a run begun since has made").toEqual([]);
    expect(st.named("bumpSessionTurn")).toEqual([["session:new1"]]);
    expect(st.named("claimSessionForCleanup")).toEqual([["session:new1", "session_end"]]);
  });

  it("and with no end the run's row is the one that start makes, and no other is made", async () => {
    const { state, st } = rig();
    const id = uniq();
    const a = rowless(state, id);
    const make = st.hold("createSession");
    const starting = start(state, id);
    await make.reached;
    const prompting = prompt(state, id, "* the second prompt of the run");
    await wait(10);
    make.release("session:theirs");
    await starting;
    await prompting;
    expect([state.getSession(id) === a, a.surrealSessionId]).toEqual([true, "session:theirs"]);
    expect(st.named("ensureSessionRow")).toEqual([]);
    expect(st.named("createSession")).toHaveLength(1);
  });

  it("a second session start that begins while the prompt waits for the first is waited for too: the first makes no row, the run's row is the second's, and the prompt makes none", async () => {
    const { state, st } = rig();
    const id = uniq();
    const a = rowless(state, id);
    const make1 = st.hold("createSession");
    const make2 = st.hold("createSession");
    const first = start(state, id);
    await make1.reached;
    const prompting = prompt(state, id, "* the second prompt of the run");
    await wait(10);
    const second = start(state, id);
    await make2.reached;
    expect(a.startsUnderWay).toBe(2);
    make1.fail(new Error("the row was not made"));
    await first;
    await wait(20);
    expect(a.surrealSessionId, "still waiting for the second start").toBe("");
    make2.release("session:second");
    await second;
    await prompting;
    expect(a.surrealSessionId).toBe("session:second");
    expect(st.named("ensureSessionRow")).toEqual([]);
    expect(st.named("createSession"), "the two starts' only").toHaveLength(2);
  });

  it("waits for that start START_ROW_WAIT_MS at most, then gets a row of its own, without looking the conversation's newest up", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { state, st } = rig();
    const id = uniq();
    const a = rowless(state, id);
    const make = st.hold("createSession");
    const starting = start(state, id);
    await make.reached;
    // The start's row is made (a lookup would return it), and the start hangs.
    st.answers.ensureSessionRow = () => "session:theirs";
    let done = false;
    const prompting = prompt(state, id, "* the second prompt of the run").then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(START_ROW_WAIT_MS - 100);
    expect([done, st.named("ensureSessionRow").length]).toEqual([false, 0]);
    await vi.advanceTimersByTimeAsync(200);
    await prompting;
    expect(a.surrealSessionId).toBe("session:new1");
    // A lookup can make a row or reopen one, and its answer would not be used.
    expect(st.named("ensureSessionRow")).toEqual([]);
    // Known limit: the start, if it ever gives the run its pillars, gives it
    // its row as well, and the row the prompt made is left.
    make.release("session:theirs");
    await starting;
    expect(a.surrealSessionId).toBe("session:theirs");
  });

  it("and for one that begins while it looks the row up after that wait, until START_ROW_WAIT_MS from when it began to choose its row, in all", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { state, st } = rig();
    const id = uniq();
    const a = rowless(state, id);
    const make1 = st.hold("createSession");
    const make2 = st.hold("createSession");
    const first = start(state, id);
    await make1.reached;
    const look = st.hold("ensureSessionRow");
    let done = false;
    const prompting = prompt(state, id, "* the second prompt of the run").then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(3000);
    make1.fail(new Error("the row was not made"));
    await first;
    await look.reached;
    const second = start(state, id);
    await make2.reached;
    look.release();
    await vi.advanceTimersByTimeAsync(START_ROW_WAIT_MS - 3000 - 100);
    expect(done, "still waiting for the second start").toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(done, "START_ROW_WAIT_MS after it began").toBe(true);
    await prompting;
    expect(a.surrealSessionId).toBe("session:new1");
    make2.release("session:second");
    await second;
  });

  it("stops waiting for that start once a shutdown has begun", async () => {
    const { state, st } = rig();
    const id = uniq();
    const a = rowless(state, id);
    const make = st.hold("createSession");
    const starting = start(state, id);
    await make.reached;
    let done = false;
    const prompting = prompt(state, id, "* the second prompt of the run").then(() => { done = true; });
    await wait(20);
    expect(done).toBe(false);
    state.beginShutdown();
    await wait(20);
    expect(done).toBe(true);
    await prompting;
    expect(a.surrealSessionId).toBe("session:new1");
    expect(st.named("ensureSessionRow"), "no lookup whose answer would not be used").toEqual([]);
    make.release("session:theirs");
    await starting;
  });

  it("a compaction's start that gives the run its row while the prompt looks it up: the run keeps that row", async () => {
    const { state, st } = rig();
    const id = uniq();
    const a = rowless(state, id);
    const look = st.hold("ensureSessionRow");
    const prompting = prompt(state, id, "* the second prompt of the run");
    await look.reached;
    await start(state, id, "compact");
    expect(a.surrealSessionId).toBe("session:new1");
    look.release("session:mine-earlier");
    await prompting;
    expect(a.surrealSessionId).toBe("session:new1");
    expect(st.named("createSession")).toHaveLength(1);
  });

  it("nor is a row looked up or made when a session start gave the run its row while the prompt got its agent", async () => {
    const { state, st } = rig();
    const id = uniq();
    const a = running(state, id, { surrealSessionId: "", agentId: "", userTurnCount: 1 });
    const agent = st.hold("ensureAgent");
    const prompting = prompt(state, id, "* the second prompt of the run");
    await agent.reached;
    await start(state, id, "compact");
    agent.release();
    await prompting;
    expect(a.surrealSessionId).toBe("session:new1");
    expect(st.named("ensureSessionRow")).toEqual([]);
    expect(st.named("createSession")).toHaveLength(1);
  });

  it("a compaction's start under way is not waited for: its row is the run's whatever the end does", async () => {
    const { state, st } = rig();
    const id = uniq();
    const a = rowless(state, id);
    const make = st.hold("createSession");
    const starting = start(state, id, "compact");
    await make.reached;
    expect(a.startsUnderWay).toBe(0);
    await prompt(state, id, "* the second prompt of the run");
    expect(a.surrealSessionId).toBe("session:newest");
    make.release("session:compacted");
    await starting;
    expect(a.surrealSessionId).toBe("session:compacted");
    expect(st.named("ensureSessionRow")).toHaveLength(1);
  });

  it("the run's end begins while the prompt looks the row up and no session start comes: the run keeps the row the lookup returns, and its end claims it", async () => {
    const { state, st } = rig();
    const id = uniq();
    const a = rowless(state, id);
    const look = st.hold("ensureSessionRow");
    const prompting = prompt(state, id, "* the second prompt of the run");
    await look.reached;
    const ending = end(state, id);
    await wait(10);
    look.release("session:mine-earlier");
    await prompting;
    await ending;
    expect(a.surrealSessionId).toBe("session:mine-earlier");
    expect(st.named("createSession")).toEqual([]);
    expect(st.named("claimSessionForCleanup")).toEqual([["session:mine-earlier", "session_end"]]);
  });
});

describe("an end that failed", () => {
  it("is not held as running once the next run's state takes its place", async () => {
    const { state, st } = rig({ embeddings: true });
    const id = uniq();
    const a = running(state, id);
    const claim = st.hold("claimSessionForCleanup");
    const first = end(state, id);
    await claim.reached;
    claim.fail(new Error("the claim got no answer"));
    await first;
    expect([a.ending, a.endInFlight]).toEqual([true, undefined]);
    await start(state, id);
    const b = state.getSession(id)!;
    expect([b === a, b.afterEnd]).toEqual([false, true]);
    expect(state.endInFlightFor(id), "no end of the conversation is running").toBe(false);
    expect(vi.mocked(synthesizeWakeup).mock.calls.map((c) => c[3]), "the start reads its directory's handoff file").toEqual([cache]);
    expect(state.sessionForAnswer(id), "a Stop before the next run's first prompt is the next run's").toBe(b);
  });
});

describe("an end names what it claimed", () => {
  it("the task of the run, also when a compaction's start gave the run a new one while the end was at work", async () => {
    const { state, st } = rig();
    const id = uniq();
    const a = running(state, id);
    const held = st.hold("createSession");
    const claim = st.hold("claimSessionForCleanup");
    const compacting = start(state, id, "compact");
    await held.reached;
    const ending = end(state, id);
    await claim.reached;
    held.release();
    await compacting;
    expect([state.getSession(id) === a, a.taskId, a.surrealSessionId]).toEqual([true, "task:t1", "session:new1"]);
    claim.release();
    await ending;
    const items = [...st.queued("coalesced_extraction"), ...st.queued("causal_graduate"), ...st.queued("soul_generate")];
    expect(items.length).toBeGreaterThanOrEqual(2);
    for (const item of items) expect([item.surreal_session_id, item.task_id]).toEqual(["session:mine", "task:mine"]);
  });
});

describe("the session cap and an end at work", () => {
  const capped = () => {
    const prev = process.env.LAQRUMCODE_MAX_SESSIONS;
    process.env.LAQRUMCODE_MAX_SESSIONS = "3";
    try { return rig(); } finally {
      if (prev === undefined) delete process.env.LAQRUMCODE_MAX_SESSIONS;
      else process.env.LAQRUMCODE_MAX_SESSIONS = prev;
    }
  };

  it("a state whose end is at work is not evicted: its end goes on with it, and the next run's prompt gets a row of its own", async () => {
    const { state, st } = capped();
    // The conversation's newest open row: the ending run's.
    st.answers.ensureSessionRow = () => "session:mine";
    const id = uniq();
    const a = running(state, id);
    const claim = st.hold("claimSessionForCleanup");
    const ending = end(state, id);
    await claim.reached;
    for (const k of ["x1", "x2", "x3"]) state.getOrCreateSession(k, k);
    expect(state.getSession(id)).toBe(a);
    expect(state.endInFlightFor(id)).toBe(true);
    expect(state.sessionForAnswer(id)).toBe(a);
    await prompt(state, id, "* the next run's first prompt, with no session start");
    const b = state.getSession(id)!;
    expect([b === a, b.afterEnd, b.surrealSessionId]).toEqual([false, true, "session:new1"]);
    claim.release();
    await ending;
    expect(st.named("claimSessionForCleanup")).toEqual([["session:mine", "session_end"]]);
  });

  it("when every state has an end at work, a new one is made all the same, over the cap, until those ends settle", async () => {
    const { state, st } = capped();
    const ids = [uniq(), uniq(), uniq()];
    const claims = ids.map(() => st.hold("claimSessionForCleanup"));
    const ends = ids.map((id) => { running(state, id); return end(state, id); });
    await Promise.all(claims.map((c) => c.reached));
    const fresh = state.getOrCreateSession("x", "x");
    expect(state.sessionCount).toBe(4);
    for (const id of ids) expect(state.endInFlightFor(id)).toBe(true);
    for (const c of claims) c.release();
    await Promise.all(ends);
    expect([state.sessionCount, state.getSession("x")]).toEqual([1, fresh]);
  });

  it("the next run's state, evicted while the previous run's end is at work, goes on on its own row", async () => {
    const { state, st } = capped();
    const id = uniq();
    running(state, id);
    const claim = st.hold("claimSessionForCleanup");
    const ending = end(state, id);
    await claim.reached;
    await prompt(state, id, "* the next run's first prompt");
    const b = state.getSession(id)!;
    expect(b.surrealSessionId).toBe("session:new1");
    st.answers.ensureSessionRow = () => b.surrealSessionId;
    for (const k of ["x1", "x2", "x3"]) state.getOrCreateSession(k, k);
    expect(state.sessionCount).toBe(3);
    await prompt(state, id, "* the next run's second prompt");
    const c = state.getSession(id)!;
    expect([c === b, c.afterEnd, c.surrealSessionId]).toEqual([false, false, "session:new1"]);
    // And once that state has left memory too, through it.
    for (const k of ["x4", "x5", "x6"]) state.getOrCreateSession(k, k);
    await prompt(state, id, "* the next run's third prompt");
    const d = state.getSession(id)!;
    expect([d === c, d.surrealSessionId]).toEqual([false, "session:new1"]);
    expect(st.named("ensureSessionRow"), "no row is looked up during the end").toEqual([]);
    claim.release();
    await ending;
  });

  it("a later state's prompt waits for that state's own session start under way, and its row is the one that start makes", async () => {
    const { state, st } = capped();
    const id = uniq();
    running(state, id);
    const claim = st.hold("claimSessionForCleanup");
    const ending = end(state, id);
    await claim.reached;
    state.getOrCreateSession(id, id, { replaceEnding: true });
    for (const k of ["x1", "x2", "x3"]) state.getOrCreateSession(k, k);
    const held = st.hold("createSession");
    const starting = start(state, id);
    await held.reached;
    const c = state.getSession(id)!;
    expect([c.afterEnd, c.startsUnderWay]).toEqual([false, 1]);
    // The prompt is held at its agent, the last call before it chooses its
    // row, so it chooses while the start is still making the row.
    const agent = st.hold("ensureAgent");
    const prompting = prompt(state, id, "* the resumed run's first prompt");
    await agent.reached;
    agent.release();
    await wait(0);
    expect(st.named("createSession"), "the prompt waits, and makes no row").toHaveLength(1);
    held.release("session:started");
    await starting;
    await prompting;
    expect(c.surrealSessionId).toBe("session:started");
    expect(st.named("createSession"), "the prompt makes no row").toHaveLength(1);
    claim.release();
    await ending;
  });

  it("a later state's prompt waits for the session start of the state made last, which left memory while that start made the run's row, and takes the row it gives", async () => {
    const { state, st } = capped();
    const id = uniq();
    running(state, id);
    const claim = st.hold("claimSessionForCleanup");
    const ending = end(state, id);
    await claim.reached;
    const held = st.hold("createSession");
    const starting = start(state, id);
    await held.reached;
    const b = state.getSession(id)!;
    expect([b.afterEnd, b.startsUnderWay]).toEqual([true, 1]);
    for (const k of ["x1", "x2", "x3"]) state.getOrCreateSession(k, k);
    expect(state.getSession(id)).toBeUndefined();
    const agent = st.hold("ensureAgent");
    const prompting = prompt(state, id, "* the resumed run's first prompt");
    await agent.reached;
    const c = state.getSession(id)!;
    // The start is under way for it as well (SessionState.joinStarts).
    expect([c === b, c.duringEnd?.run === b, c.startsUnderWay]).toEqual([false, true, 1]);
    agent.release();
    await wait(0);
    expect(st.named("createSession"), "the prompt waits, and makes no row").toHaveLength(1);
    held.release("session:started");
    await starting;
    await prompting;
    expect([state.getSession(id) === c, c.surrealSessionId, c.duringEnd]).toEqual([true, "session:started", undefined]);
    expect(st.named("createSession"), "one row for the run").toHaveLength(1);
    expect(st.named("bumpSessionTurn")).toEqual([["session:started"]]);
    claim.release();
    await ending;
    expect(st.named("claimSessionForCleanup")).toEqual([["session:mine", "session_end"]]);
  });

  it("also for a session start of a state itself made during the end: the prompt does not go past that state to the row of the one before it", async () => {
    const { state, st } = capped();
    const id = uniq();
    running(state, id);
    const claim = st.hold("claimSessionForCleanup");
    const ending = end(state, id);
    await claim.reached;
    await prompt(state, id, "* the next run's first prompt");
    const b = state.getSession(id)!;
    for (const k of ["x1", "x2", "x3"]) state.getOrCreateSession(k, k);
    const held = st.hold("createSession");
    const starting = start(state, id);
    await held.reached;
    const c = state.getSession(id)!;
    expect([c.duringEnd?.run === b, c.startsUnderWay, c.surrealSessionId]).toEqual([true, 1, ""]);
    for (const k of ["x4", "x5", "x6"]) state.getOrCreateSession(k, k);
    const agent = st.hold("ensureAgent");
    const prompting = prompt(state, id, "* a prompt of the run that session start begins");
    await agent.reached;
    agent.release();
    await wait(0);
    expect(st.named("bumpSessionTurn"), "the prompt waits").toEqual([["session:new1"]]);
    held.release("session:started");
    await starting;
    await prompting;
    const d = state.getSession(id)!;
    expect([d === c, d.surrealSessionId, d.duringEnd]).toEqual([false, "session:started", undefined]);
    expect(st.named("bumpSessionTurn")).toEqual([["session:new1"], ["session:started"]]);
    claim.release();
    await ending;
  });

  it("and for a session start of the state made last when that state had a row: the run the start begins has the row it makes", async () => {
    const { state, st } = capped();
    const id = uniq();
    running(state, id);
    const claim = st.hold("claimSessionForCleanup");
    const ending = end(state, id);
    await claim.reached;
    await prompt(state, id, "* the next run's first prompt");
    const b = state.getSession(id)!;
    const held = st.hold("createSession");
    const starting = start(state, id);
    await held.reached;
    expect([state.getSession(id) === b, b.surrealSessionId, b.startsUnderWay]).toEqual([true, "session:new1", 1]);
    for (const k of ["x1", "x2", "x3"]) state.getOrCreateSession(k, k);
    expect(state.getSession(id)).toBeUndefined();
    const agent = st.hold("ensureAgent");
    const prompting = prompt(state, id, "* the first prompt of the run that session start begins");
    await agent.reached;
    agent.release();
    await wait(0);
    expect(st.named("bumpSessionTurn"), "the prompt waits").toEqual([["session:new1"]]);
    held.release("session:started");
    await starting;
    await prompting;
    const c = state.getSession(id)!;
    expect([c === b, c.surrealSessionId]).toEqual([false, "session:started"]);
    expect(st.named("bumpSessionTurn")).toEqual([["session:new1"], ["session:started"]]);
    claim.release();
    await ending;
  });

  it("a later state goes on with the state made last for the conversation, not with the first one made during the end", async () => {
    const { state, st } = capped();
    const id = uniq();
    running(state, id);
    const claim = st.hold("claimSessionForCleanup");
    const ending = end(state, id);
    await claim.reached;
    await prompt(state, id, "* the next run's first prompt");
    const b = state.getSession(id)!;
    for (const k of ["x1", "x2", "x3"]) state.getOrCreateSession(k, k);
    // A resume's session start makes a run, and its row, of its own; with
    // that row the state no longer holds the one before it.
    await start(state, id);
    const c = state.getSession(id)!;
    expect([c === b, b.surrealSessionId, c.surrealSessionId, c.duringEnd]).toEqual([false, "session:new1", "session:new2", undefined]);
    for (const k of ["x4", "x5", "x6"]) state.getOrCreateSession(k, k);
    await prompt(state, id, "* a prompt of the run that session start began");
    const d = state.getSession(id)!;
    expect([d === c, d.surrealSessionId]).toEqual([false, "session:new2"]);
    expect(st.named("createSession")).toHaveLength(2);
    claim.release();
    await ending;
  });

  it("a later state goes on past a state made during the end that left memory with no row: the run's row is the one before it", async () => {
    const { state, st } = capped();
    const id = uniq();
    running(state, id);
    const claim = st.hold("claimSessionForCleanup");
    const ending = end(state, id);
    await claim.reached;
    await prompt(state, id, "* the next run's first prompt");
    const b = state.getSession(id)!;
    for (const k of ["x1", "x2", "x3"]) state.getOrCreateSession(k, k);
    // A tool call of the conversation makes a state as the daemon's
    // dispatcher does (daemon/index.ts), and it leaves memory before a prompt.
    const t = state.getOrCreateSession(id, id);
    expect([t.duringEnd?.run === b, t.surrealSessionId]).toEqual([true, ""]);
    for (const k of ["x4", "x5", "x6"]) state.getOrCreateSession(k, k);
    expect(state.getSession(id)).toBeUndefined();
    await prompt(state, id, "* the next run's second prompt");
    const d = state.getSession(id)!;
    expect([d === t, d.surrealSessionId, d.duringEnd]).toEqual([false, "session:new1", undefined]);
    expect(st.named("createSession"), "one row for the run").toHaveLength(1);
    expect(st.named("ensureSessionRow")).toEqual([]);
    claim.release();
    await ending;
  });

  it("a later state's prompt waits for a session start that began before the end, under way for the state made last, and takes the row it gives", async () => {
    const { state, st } = capped();
    const id = uniq();
    running(state, id);
    const held = st.hold("createSession");
    const starting = start(state, id);
    await held.reached;
    const claim = st.hold("claimSessionForCleanup");
    const ending = end(state, id);
    await claim.reached;
    const b = state.getOrCreateSession(id, id, { replaceEnding: true });
    expect([b.afterEnd, b.startsUnderWay]).toEqual([true, 1]);
    for (const k of ["x1", "x2", "x3"]) state.getOrCreateSession(k, k);
    expect(state.getSession(id)).toBeUndefined();
    const agent = st.hold("ensureAgent");
    const prompting = prompt(state, id, "* a prompt of the next run");
    await agent.reached;
    const c = state.getSession(id)!;
    // The start is under way for it as well (SessionState.joinStarts).
    expect([c === b, c.duringEnd?.run === b, c.startsUnderWay]).toEqual([false, true, 1]);
    agent.release();
    await wait(0);
    expect(st.named("createSession"), "the prompt waits, and makes no row").toHaveLength(1);
    held.release("session:started");
    await starting;
    await prompting;
    expect([state.getSession(id) === c, c.surrealSessionId]).toEqual([true, "session:started"]);
    expect(st.named("createSession"), "one row for the run").toHaveLength(1);
    expect(st.named("bumpSessionTurn")).toEqual([["session:started"]]);
    claim.release();
    await ending;
  });

  it("a state made after the next run's state was evicted counts a session start that began before the end, and so does the state that takes its place when its own end begins", async () => {
    const { state, st } = capped();
    const id = uniq();
    running(state, id);
    const held = st.hold("createSession");
    const startingA = start(state, id);
    await held.reached;
    const claimA = st.hold("claimSessionForCleanup");
    const endingA = end(state, id);
    await claimA.reached;
    const b = state.getOrCreateSession(id, id, { replaceEnding: true });
    for (const k of ["x1", "x2", "x3"]) state.getOrCreateSession(k, k);
    expect(state.getSession(id)).toBeUndefined();
    // A later state, on the row its own session start makes.
    await start(state, id);
    const c = state.getSession(id)!;
    expect([c === b, c.surrealSessionId, c.startsUnderWay]).toEqual([false, "session:new1", 1]);
    const claimC = st.hold("claimSessionForCleanup");
    const endingC = end(state, id);
    await claimC.reached;
    const agent = st.hold("ensureAgent");
    const prompting = prompt(state, id, "* the next run's first prompt");
    await agent.reached;
    const d = state.getSession(id)!;
    expect([d === c, d.afterEnd, d.startsUnderWay]).toEqual([false, true, 1]);
    agent.release();
    await wait(0);
    expect(st.named("createSession"), "the prompt waits, and makes no row").toHaveLength(2);
    held.release("session:started");
    await startingA;
    await prompting;
    expect([state.getSession(id) === d, d.surrealSessionId]).toEqual([true, "session:started"]);
    expect(st.named("createSession"), "the two starts' only").toHaveLength(2);
    expect(st.named("bumpSessionTurn")).toEqual([["session:started"]]);
    claimA.release();
    claimC.release();
    await endingA;
    await endingC;
    expect(st.named("claimSessionForCleanup")).toEqual([["session:mine", "session_end"], ["session:new1", "session_end"]]);
  });

  it("with no end at work, a state made after the state a session start looked up was evicted waits for that start, and takes its row with no lookup", async () => {
    const { state, st } = capped();
    const id = uniq();
    const held = st.hold("createSession");
    const starting = start(state, id);
    await held.reached;
    const a = state.getSession(id)!;
    for (const k of ["x1", "x2", "x3"]) state.getOrCreateSession(k, k);
    expect(state.getSession(id)).toBeUndefined();
    const agent = st.hold("ensureAgent");
    const prompting = prompt(state, id, "* the run's first prompt");
    await agent.reached;
    const c = state.getSession(id)!;
    expect([c === a, c.afterEnd, c.duringEnd, c.startsUnderWay]).toEqual([false, false, undefined, 1]);
    agent.release();
    await wait(0);
    expect(st.named("ensureSessionRow"), "the prompt waits, and looks no row up").toEqual([]);
    held.release("session:started");
    await starting;
    await prompting;
    expect([state.getSession(id) === c, c.surrealSessionId]).toEqual([true, "session:started"]);
    expect(st.named("createSession"), "the start's only").toHaveLength(1);
    expect(st.named("ensureSessionRow")).toEqual([]);
    expect(st.named("bumpSessionTurn")).toEqual([["session:started"]]);
  });

  it("and makes a row of its own, with no lookup, when that start is still under way START_ROW_WAIT_MS after its prompt began to choose its row", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { state, st } = capped();
    const id = uniq();
    const held = st.hold("createSession");
    const starting = start(state, id);
    await held.reached;
    for (const k of ["x1", "x2", "x3"]) state.getOrCreateSession(k, k);
    let done = false;
    const prompting = prompt(state, id, "* the run's first prompt").then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(START_ROW_WAIT_MS - 100);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    await prompting;
    const c = state.getSession(id)!;
    expect(c.surrealSessionId).toBe("session:new1");
    expect(st.named("ensureSessionRow")).toEqual([]);
    expect(st.named("bumpSessionTurn")).toEqual([["session:new1"]]);
    // Known limit: the start gives the state its row once it is done, and
    // the row the prompt made is left.
    held.release("session:started");
    await starting;
    expect(c.surrealSessionId).toBe("session:started");
  });

  it("a state evicted while its prompt waits for a session start makes a row of its own once that start is done, and looks none up: the start's row goes to the state then in memory", async () => {
    const { state, st } = capped();
    const id = uniq();
    const held = st.hold("createSession");
    const starting = start(state, id);
    await held.reached;
    for (const k of ["x1", "x2", "x3"]) state.getOrCreateSession(k, k);
    const agent = st.hold("ensureAgent");
    const prompting = prompt(state, id, "* the run's first prompt");
    await agent.reached;
    const c = state.getSession(id)!;
    expect([c.duringEnd, c.startsUnderWay]).toEqual([undefined, 1]);
    agent.release();
    await wait(0);
    // Dropped while its prompt waits, and a tool call's state made since.
    for (const k of ["y1", "y2", "y3"]) state.getOrCreateSession(k, k);
    expect(state.getSession(id)).toBeUndefined();
    const d = state.getOrCreateSession(id, id);
    expect(st.named("createSession"), "the prompt waits, and makes no row").toHaveLength(1);
    held.release("session:started");
    await starting;
    await prompting;
    expect([d.surrealSessionId, c.surrealSessionId]).toEqual(["session:started", "session:new1"]);
    expect(st.named("ensureSessionRow"), "no lookup: the newest row can be one a run begun since has made").toEqual([]);
    expect(st.named("bumpSessionTurn")).toEqual([["session:new1"]]);
  });

  it("a state evicted while its prompt looks the conversation's newest row up does not take the row returned, which can be the next run's: it makes its own", async () => {
    const { state, st } = capped();
    const id = uniq();
    const c = state.getOrCreateSession(id, id);
    const look = st.hold("ensureSessionRow");
    const prompting = prompt(state, id, "* a prompt of the run");
    await look.reached;
    for (const k of ["x1", "x2", "x3"]) state.getOrCreateSession(k, k);
    expect(state.getSession(id)).toBeUndefined();
    // A tool call's state of the run, the run's end, and the next run.
    running(state, id);
    await end(state, id);
    await start(state, id);
    const next = state.getSession(id)!;
    expect(next.surrealSessionId).toBe("session:new1");
    look.release("session:new1");
    await prompting;
    expect(c.surrealSessionId).toBe("session:new2");
    expect(st.named("bumpSessionTurn")).toEqual([["session:new2"]]);
    expect(next.surrealSessionId).toBe("session:new1");
  });

  it("and so does a state its own end removed while its prompt looked the row up, once that end's wait for the prompt's turn ran out: the lookup can return a resume's row (on a fake clock)", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { state, st } = rig();
    const id = uniq();
    const c = state.getOrCreateSession(id, id);
    const look = st.hold("ensureSessionRow");
    const prompting = prompt(state, id, "* a prompt of the run");
    await look.reached;
    let ended = false;
    const ending = end(state, id).then(() => { ended = true; });
    await vi.advanceTimersByTimeAsync(TURN_WRITE_WAIT_MS - 100);
    expect([ended, state.holds(c)]).toEqual([false, true]);
    await vi.advanceTimersByTimeAsync(200);
    await ending;
    expect([ended, state.holds(c), st.named("claimSessionForCleanup")]).toEqual([true, false, []]);
    // The next run, on the row its session start makes.
    await start(state, id);
    const next = state.getSession(id)!;
    expect(next.surrealSessionId).toBe("session:new1");
    look.release("session:new1");
    await prompting;
    expect(c.surrealSessionId).toBe("session:new2");
    expect(st.named("bumpSessionTurn")).toEqual([["session:new2"]]);
    expect(next.surrealSessionId).toBe("session:new1");
  });

  it("a state made during an end and evicted before its prompt has its row makes a row of its own: the row of the state before it can have been claimed and closed by an end of their run meanwhile", async () => {
    const { state, st } = capped();
    const id = uniq();
    running(state, id);
    const claimA = st.hold("claimSessionForCleanup");
    const endingA = end(state, id);
    await claimA.reached;
    // The next run, on the row its session start makes, then evicted.
    await start(state, id);
    const b = state.getSession(id)!;
    expect([b.afterEnd, b.surrealSessionId]).toEqual([true, "session:new1"]);
    for (const k of ["x1", "x2", "x3"]) state.getOrCreateSession(k, k);
    const agent = st.hold("ensureAgent");
    const prompting = prompt(state, id, "* a prompt of the next run");
    await agent.reached;
    const c = state.getSession(id)!;
    expect(c.duringEnd?.run === b).toBe(true);
    for (const k of ["y1", "y2", "y3"]) state.getOrCreateSession(k, k);
    expect(state.holds(c)).toBe(false);
    // A tool call's state of that run: its prompt goes on the run's row,
    // and its end claims and closes that row.
    const e = state.getOrCreateSession(id, id);
    expect(e.duringEnd?.run === c).toBe(true);
    await prompt(state, id, "* a later prompt of the next run");
    expect(e.surrealSessionId).toBe("session:new1");
    await end(state, id);
    expect(st.named("claimSessionForCleanup")).toEqual([["session:mine", "session_end"], ["session:new1", "session_end"]]);
    agent.release();
    await prompting;
    expect(c.surrealSessionId).toBe("session:new2");
    expect(st.named("bumpSessionTurn")).toEqual([["session:new1"], ["session:new2"]]);
    claimA.release();
    await endingA;
  });

  it("and the state made after it during the end goes on on the row its prompt makes once it has left memory: the row of the state before it is left", async () => {
    const { state, st } = capped();
    const id = uniq();
    running(state, id);
    const claimA = st.hold("claimSessionForCleanup");
    const endingA = end(state, id);
    await claimA.reached;
    await start(state, id);
    const b = state.getSession(id)!;
    expect([b.afterEnd, b.surrealSessionId]).toEqual([true, "session:new1"]);
    for (const k of ["x1", "x2", "x3"]) state.getOrCreateSession(k, k);
    const agent = st.hold("ensureAgent");
    const prompting = prompt(state, id, "* a prompt of the next run");
    await agent.reached;
    const c = state.getSession(id)!;
    expect(c.duringEnd?.run === b).toBe(true);
    for (const k of ["y1", "y2", "y3"]) state.getOrCreateSession(k, k);
    expect(state.holds(c)).toBe(false);
    // Its prompt makes its row once it has left memory.
    agent.release();
    await prompting;
    expect(c.surrealSessionId).toBe("session:new2");
    // A tool call's state of that run, made after it: its prompt goes on that
    // row, and its end claims and closes it. The next run's first row is left.
    const e = state.getOrCreateSession(id, id);
    expect(e.duringEnd?.run === c).toBe(true);
    await prompt(state, id, "* a later prompt of the next run");
    expect(e.surrealSessionId).toBe("session:new2");
    await end(state, id);
    expect(st.named("claimSessionForCleanup")).toEqual([["session:mine", "session_end"], ["session:new2", "session_end"]]);
    expect(st.named("bumpSessionTurn")).toEqual([["session:new2"], ["session:new2"]]);
    expect(st.named("createSession")).toHaveLength(2);
    claimA.release();
    await endingA;
  });

  it("asking whether a state is still the one in memory does not count as a use of it: the session cap still drops the coldest", () => {
    const { state } = capped();
    const a = state.getOrCreateSession("a", "a");
    state.getOrCreateSession("b", "b");
    state.getOrCreateSession("c", "c");
    const seen = a.lastSeenMs;
    expect(state.holds(a)).toBe(true);
    state.getOrCreateSession("d", "d");
    expect(state.holds(a)).toBe(false);
    expect([state.getSession("b") !== undefined, a.lastSeenMs]).toEqual([true, seen]);
  });

  it("and a prompt whose state was dropped does not count as a use of the state then in memory for its conversation: that state keeps its last use and its place", async () => {
    const { state, st } = capped();
    const id = uniq();
    const agent = st.hold("ensureAgent");
    const prompting = prompt(state, id, "* a prompt of the run");
    await agent.reached;
    const c = state.getSession(id)!;
    for (const k of ["x1", "x2", "x3"]) state.getOrCreateSession(k, k);
    expect(state.holds(c)).toBe(false);
    // A tool call's state of the conversation, then two others after it.
    const d = state.getOrCreateSession(id, id);
    d.lastSeenMs = 1;
    for (const k of ["y1", "y2"]) state.getOrCreateSession(k, k);
    agent.release();
    await prompting;
    expect(c.surrealSessionId).toBe("session:new1");
    expect(d.lastSeenMs).toBe(1);
    // The coldest goes at the cap: still the tool call's state.
    state.getOrCreateSession("y3", "y3");
    expect([state.holds(d), state.getSession("y1") !== undefined]).toEqual([false, true]);
  });

  it("nor does one whose state was dropped while its lookup was under way: the row looked up is not taken, and the state then in memory keeps its last use and its place", async () => {
    const { state, st } = capped();
    const id = uniq();
    const look = st.hold("ensureSessionRow");
    const prompting = prompt(state, id, "* a prompt of the run");
    await look.reached;
    const c = state.getSession(id)!;
    for (const k of ["x1", "x2", "x3"]) state.getOrCreateSession(k, k);
    expect(state.holds(c)).toBe(false);
    // A tool call's state of the conversation, then two others after it.
    const d = state.getOrCreateSession(id, id);
    d.lastSeenMs = 1;
    for (const k of ["y1", "y2"]) state.getOrCreateSession(k, k);
    look.release("session:newest");
    await prompting;
    expect(c.surrealSessionId).toBe("session:new1");
    expect(d.lastSeenMs).toBe(1);
    // The coldest goes at the cap: still the tool call's state.
    state.getOrCreateSession("y3", "y3");
    expect([state.holds(d), state.getSession("y1") !== undefined]).toEqual([false, true]);
  });

  it("a session start that is done is let go by every state it was counted on and by its conversation, also one that failed", async () => {
    const { state, st } = rig();
    const id = uniq();
    const a = running(state, id);
    const first = st.hold("createSession");
    const second = st.hold("createSession");
    const startingFirst = start(state, id);
    await first.reached;
    const claim = st.hold("claimSessionForCleanup");
    const ending = end(state, id);
    await claim.reached;
    const startingSecond = start(state, id);
    await second.reached;
    const b = state.getSession(id)!;
    const byConversation = (state as unknown as { startsByConversation: Map<string, Map<unknown, Set<unknown>>> }).startsByConversation;
    const counts = () => [a.startsUnderWay, b.startsUnderWay, byConversation.get(id)?.size ?? 0, byConversation.has(id)];
    expect(counts()).toEqual([1, 2, 2, true]);
    first.fail(new Error("the row was not made"));
    await startingFirst;
    expect(counts()).toEqual([0, 1, 1, true]);
    second.release("session:second");
    await startingSecond;
    expect(counts()).toEqual([0, 0, 0, false]);
    expect(b.surrealSessionId).toBe("session:second");
    claim.release();
    await ending;
  });

  it("it waits for its own session start and one of the state made last alike, START_ROW_WAIT_MS at most from when it begins to choose its row", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { state, st } = capped();
    const id = uniq();
    running(state, id);
    const claim = st.hold("claimSessionForCleanup");
    const ending = end(state, id);
    await claim.reached;
    const heldB = st.hold("createSession");
    const startingB = start(state, id);
    await heldB.reached;
    const b = state.getSession(id)!;
    for (const k of ["x1", "x2", "x3"]) state.getOrCreateSession(k, k);
    // A tool call's state, and a session start of it.
    const c = state.getOrCreateSession(id, id);
    expect(c.duringEnd?.run === b).toBe(true);
    const heldC = st.hold("createSession");
    const startingC = start(state, id);
    await heldC.reached;
    expect([state.getSession(id) === c, c.startsUnderWay, b.startsUnderWay]).toEqual([true, 2, 1]);
    let done = false;
    const prompting = prompt(state, id, "* a prompt of the run").then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(3000);
    heldC.fail(new Error("the row was not made"));
    await vi.advanceTimersByTimeAsync(10);
    expect([done, c.startsUnderWay]).toEqual([false, 1]);
    await vi.advanceTimersByTimeAsync(START_ROW_WAIT_MS - 3010 - 100);
    expect(done, "still waiting for the start of the state made last").toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(done, "START_ROW_WAIT_MS after it began").toBe(true);
    await prompting;
    expect(c.surrealSessionId).toBe("session:new1");
    heldB.release("session:started");
    await startingB;
    await startingC;
    claim.release();
    await ending;
  });

  it("a later state whose wait is over with a session start still under way makes a row of its own, also when the state made last left with a row", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { state, st } = capped();
    const id = uniq();
    running(state, id);
    const held = st.hold("createSession");
    const startingA = start(state, id);
    await held.reached;
    const claim = st.hold("claimSessionForCleanup");
    const ending = end(state, id);
    await claim.reached;
    // The next run, on the row its own session start makes, then evicted.
    await start(state, id);
    const b = state.getSession(id)!;
    expect([b.afterEnd, b.surrealSessionId]).toEqual([true, "session:new1"]);
    for (const k of ["x1", "x2", "x3"]) state.getOrCreateSession(k, k);
    let done = false;
    const prompting = prompt(state, id, "* a prompt after the next run's state left memory").then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(START_ROW_WAIT_MS - 100);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    await prompting;
    const c = state.getSession(id)!;
    expect([c === b, c.surrealSessionId]).toEqual([false, "session:new2"]);
    expect(st.named("bumpSessionTurn")).toEqual([["session:new2"]]);
    // Known limit: the start gives the state its row once it is done, and
    // the row the prompt made is left.
    held.release("session:started");
    await startingA;
    expect(c.surrealSessionId).toBe("session:started");
    claim.release();
    await ending;
  });

  it("and one whose wait ends as that session start fails takes the row of the state made last", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { state, st } = capped();
    const id = uniq();
    running(state, id);
    const held = st.hold("createSession");
    const startingA = start(state, id);
    await held.reached;
    const claim = st.hold("claimSessionForCleanup");
    const ending = end(state, id);
    await claim.reached;
    await start(state, id);
    const b = state.getSession(id)!;
    expect([b.afterEnd, b.surrealSessionId]).toEqual([true, "session:new1"]);
    for (const k of ["x1", "x2", "x3"]) state.getOrCreateSession(k, k);
    const agent = st.hold("ensureAgent");
    const prompting = prompt(state, id, "* a prompt after the next run's state left memory");
    await agent.reached;
    const c = state.getSession(id)!;
    expect([c === b, c.duringEnd?.run === b, c.startsUnderWay]).toEqual([false, true, 1]);
    agent.release();
    await vi.advanceTimersByTimeAsync(100);
    held.fail(new Error("the row was not made"));
    await startingA;
    // Past the wait's end too: a start that failed is not waited for.
    await vi.advanceTimersByTimeAsync(START_ROW_WAIT_MS);
    await prompting;
    expect([state.getSession(id) === c, c.surrealSessionId]).toEqual([true, "session:new1"]);
    expect(st.named("createSession"), "no row of its own").toHaveLength(2);
    expect(st.named("ensureSessionRow")).toEqual([]);
    expect(st.named("bumpSessionTurn")).toEqual([["session:new1"]]);
    claim.release();
    await ending;
  });

  it("and past a chain of them: the run's row is the one of the state before them all", async () => {
    const { state, st } = capped();
    const id = uniq();
    running(state, id);
    const claim = st.hold("claimSessionForCleanup");
    const ending = end(state, id);
    await claim.reached;
    await prompt(state, id, "* the next run's first prompt");
    const b = state.getSession(id)!;
    let last = b;
    for (const n of [1, 2]) {
      for (const k of ["x1", "x2", "x3"]) state.getOrCreateSession(`${k}-${n}`, `${k}-${n}`);
      const t = state.getOrCreateSession(id, id);
      expect([t.duringEnd?.run === last, t.surrealSessionId]).toEqual([true, ""]);
      last = t;
    }
    for (const k of ["x7", "x8", "x9"]) state.getOrCreateSession(k, k);
    expect(state.getSession(id)).toBeUndefined();
    await prompt(state, id, "* the next run's second prompt");
    const d = state.getSession(id)!;
    expect([d.duringEnd, d.surrealSessionId]).toEqual([undefined, "session:new1"]);
    expect(st.named("createSession"), "one row for the run").toHaveLength(1);
    expect(st.named("ensureSessionRow")).toEqual([]);
    claim.release();
    await ending;
  });

  it("a later state's session start that fails leaves it going on with the state made last: its prompt takes that state's row, and looks none up", async () => {
    const { state, st } = capped();
    const id = uniq();
    running(state, id);
    const claim = st.hold("claimSessionForCleanup");
    const ending = end(state, id);
    await claim.reached;
    // The conversation's newest row: the ending run's.
    st.answers.ensureSessionRow = () => "session:mine";
    await prompt(state, id, "* the next run's first prompt");
    const b = state.getSession(id)!;
    for (const k of ["x1", "x2", "x3"]) state.getOrCreateSession(k, k);
    const made = st.hold("createSession");
    const starting = start(state, id);
    await made.reached;
    made.fail(new Error("the row was not made"));
    await starting;
    const c = state.getSession(id)!;
    expect([c === b, c.surrealSessionId, c.duringEnd?.run === b]).toEqual([false, "", true]);
    await prompt(state, id, "* a prompt of the run that session start began");
    expect([state.getSession(id) === c, c.surrealSessionId]).toEqual([true, "session:new1"]);
    expect(st.named("ensureSessionRow")).toEqual([]);
    claim.release();
    await ending;
  });

  it("a session start whose row the store answers with no id leaves a later state on the row it had: its next prompt looks none up", async () => {
    const { state, st } = capped();
    const id = uniq();
    running(state, id);
    const claim = st.hold("claimSessionForCleanup");
    const ending = end(state, id);
    await claim.reached;
    // The conversation's newest row: the ending run's.
    st.answers.ensureSessionRow = () => "session:mine";
    await prompt(state, id, "* the next run's first prompt");
    for (const k of ["x1", "x2", "x3"]) state.getOrCreateSession(k, k);
    await prompt(state, id, "* the next run's second prompt");
    const c = state.getSession(id)!;
    expect([c.afterEnd, c.surrealSessionId, c.duringEnd]).toEqual([false, "session:new1", undefined]);
    const errors = vi.spyOn(log, "error");
    try {
      const made = st.hold("createSession");
      const starting = start(state, id);
      await made.reached;
      made.release("");
      await starting;
      const said = errors.mock.calls.map((m) => String(m[0])).filter((m) => m.includes("returned empty surrealSessionId"));
      expect(said).toEqual([expect.stringContaining("the session keeps its row session:new1")]);
    } finally {
      errors.mockRestore();
    }
    expect([state.getSession(id) === c, c.surrealSessionId]).toEqual([true, "session:new1"]);
    await prompt(state, id, "* the next run's third prompt");
    expect(st.named("ensureSessionRow")).toEqual([]);
    expect(st.named("bumpSessionTurn")).toEqual([["session:new1"], ["session:new1"], ["session:new1"]]);
    claim.release();
    await ending;
    expect(st.named("claimSessionForCleanup")).toEqual([["session:mine", "session_end"]]);
  });

  it("waits for the session start of the state made last START_ROW_WAIT_MS at most, then makes a row of its own", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { state, st } = capped();
    const id = uniq();
    running(state, id);
    const claim = st.hold("claimSessionForCleanup");
    const ending = end(state, id);
    await claim.reached;
    const held = st.hold("createSession");
    const starting = start(state, id);
    await held.reached;
    const b = state.getSession(id)!;
    for (const k of ["x1", "x2", "x3"]) state.getOrCreateSession(k, k);
    let done = false;
    const prompting = prompt(state, id, "* the resumed run's first prompt").then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(START_ROW_WAIT_MS - 100);
    expect([done, st.named("createSession").length]).toEqual([false, 1]);
    await vi.advanceTimersByTimeAsync(200);
    await prompting;
    const c = state.getSession(id)!;
    expect([c === b, c.duringEnd?.run === b, c.surrealSessionId]).toEqual([false, false, "session:new1"]);
    expect(st.named("ensureSessionRow")).toEqual([]);
    // Known limit: the start, if it ever gives the run its pillars, gives it
    // its row as well, and the row the prompt made is left.
    held.release("session:started");
    await starting;
    expect(c.surrealSessionId).toBe("session:started");
    claim.release();
    await ending;
  });

  it("and no longer once a shutdown has begun", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { state, st } = capped();
    const id = uniq();
    running(state, id);
    const claim = st.hold("claimSessionForCleanup");
    const ending = end(state, id);
    await claim.reached;
    const held = st.hold("createSession");
    const starting = start(state, id);
    await held.reached;
    for (const k of ["x1", "x2", "x3"]) state.getOrCreateSession(k, k);
    let done = false;
    const prompting = prompt(state, id, "* the resumed run's first prompt").then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(100);
    expect([done, st.named("createSession").length]).toEqual([false, 1]);
    state.beginShutdown();
    await vi.advanceTimersByTimeAsync(0);
    expect(done, "well before START_ROW_WAIT_MS").toBe(true);
    await prompting;
    expect(state.getSession(id)!.surrealSessionId).toBe("session:new1");
    expect(st.named("ensureSessionRow")).toEqual([]);
    held.release("session:started");
    await starting;
    claim.release();
    await ending;
  });

  it("a later state of the conversation, once the state made last has left memory with an end of its own, makes a row of its own, not that run's", async () => {
    const { state, st } = rig();
    const id = uniq();
    running(state, id);
    const claim = st.hold("claimSessionForCleanup");
    const ending = end(state, id);
    await claim.reached;
    const b = state.getOrCreateSession(id, id, { replaceEnding: true });
    Object.assign(b, { surrealSessionId: "session:b", agentId: "agent:mine", cwd: cache });
    await end(state, id);
    expect(state.getSession(id)).toBeUndefined();
    await prompt(state, id, "* the first prompt of a run after that end, with no session start");
    const c = state.getSession(id)!;
    expect([c.afterEnd, c.surrealSessionId]).toEqual([false, "session:new1"]);
    claim.release();
    await ending;
    expect(st.named("claimSessionForCleanup")).toEqual([["session:mine", "session_end"], ["session:b", "session_end"]]);
  });

  it("a later state of the conversation, once the next run's state has left memory before it made a row, is not put on the ending run's row", async () => {
    // The next run's state B is evicted before its first prompt; the state
    // the prompt then makes is not marked afterEnd, and the conversation's
    // newest row is still the ending run's, which its end has not claimed.
    const { state, st } = capped();
    st.answers.ensureSessionRow = () => "session:mine";
    const id = uniq();
    const a = running(state, id);
    const claim = st.hold("claimSessionForCleanup");
    const ending = end(state, id);
    await claim.reached;
    const b = state.getOrCreateSession(id, id, { replaceEnding: true });
    expect([b === a, b.afterEnd, b.surrealSessionId]).toEqual([false, true, ""]);
    for (const k of ["x1", "x2", "x3"]) state.getOrCreateSession(k, k);
    expect(state.getSession(id)).toBeUndefined();
    await prompt(state, id, "* the next run's first prompt");
    const c = state.getSession(id)!;
    expect([c === b, c.afterEnd, c.surrealSessionId]).toEqual([false, false, "session:new1"]);
    expect(st.named("ensureSessionRow"), "the conversation's newest row is not looked up").toEqual([]);
    claim.release();
    await ending;
    expect(st.named("claimSessionForCleanup")).toEqual([["session:mine", "session_end"]]);
    expect(st.queued("coalesced_extraction")).toEqual([expect.objectContaining({ surreal_session_id: "session:mine" })]);
  });

  it("nor when a prompt of the ending run makes that run's row as the later state's prompt comes: that row, which a lookup would return, is not taken", async () => {
    // The ending run's prompt looked its row up; the next run's state took
    // the run's place meanwhile, so it makes a row of its own once the
    // lookup is back, and that row is the conversation's newest as soon as
    // it is made, before the ending run's state has it. The next run's state
    // has left memory, and a later prompt makes a state; a lookup of it then
    // would return that row (the store here says so).
    const { state, st } = capped();
    const id = uniq();
    const a = running(state, id, { surrealSessionId: "", userTurnCount: 1 });
    const look = st.hold("ensureSessionRow");
    const prompting = prompt(state, id, "* a prompt of the ending run");
    await look.reached;
    const ending = end(state, id);
    state.getOrCreateSession(id, id, { replaceEnding: true });
    for (const k of ["x1", "x2", "x3"]) state.getOrCreateSession(k, k);
    expect(state.getSession(id)).toBeUndefined();
    const made = st.hold("createSession");
    look.release("session:older");
    await made.reached;
    st.answers.ensureSessionRow = () => "session:arow";
    await prompt(state, id, "* a later prompt of the conversation");
    const c = state.getSession(id)!;
    expect([c.afterEnd, c.surrealSessionId]).toEqual([false, "session:new1"]);
    made.release("session:arow");
    await prompting;
    await ending;
    expect(a.surrealSessionId).toBe("session:arow");
    expect(st.named("ensureSessionRow")).toHaveLength(1);
    expect(st.named("claimSessionForCleanup")).toEqual([["session:arow", "session_end"]]);
  });

  it("nor once a third run took the second's place and left memory: the first run's end, still at work after the second's has settled, is seen, and a later state makes its own row", async () => {
    const { state, st } = capped();
    st.answers.ensureSessionRow = () => "session:mine";
    const id = uniq();
    running(state, id);
    const claimA = st.hold("claimSessionForCleanup");
    const claimB = st.hold("claimSessionForCleanup");
    const endingA = end(state, id);
    await claimA.reached;
    const b = state.getOrCreateSession(id, id, { replaceEnding: true });
    Object.assign(b, { surrealSessionId: "session:b", agentId: "agent:mine", cwd: cache });
    const endingB = end(state, id);
    await claimB.reached;
    state.getOrCreateSession(id, id, { replaceEnding: true });
    for (const k of ["x1", "x2", "x3"]) state.getOrCreateSession(k, k);
    expect(state.getSession(id)).toBeUndefined();
    claimB.release();
    await endingB;
    expect(state.endInFlightFor(id)).toBe(true);
    await prompt(state, id, "* a later prompt of the conversation");
    const d = state.getSession(id)!;
    expect([d.afterEnd, d.surrealSessionId]).toEqual([false, "session:new1"]);
    expect(st.named("ensureSessionRow")).toEqual([]);
    claimA.release();
    await endingA;
    expect(state.endInFlightFor(id)).toBe(false);
    expect(st.named("claimSessionForCleanup")).toEqual([["session:mine", "session_end"], ["session:b", "session_end"]]);
  });

  it("nor is it reaped while its end is at work", async () => {
    const { state, st } = rig();
    const id = uniq();
    const a = running(state, id);
    const claim = st.hold("claimSessionForCleanup");
    const ending = end(state, id);
    await claim.reached;
    a.lastSeenMs = a.turnStartMs = Date.now() - 3 * 60 * 60_000;
    expect(state.reapStaleSessions()).toBe(0);
    expect(state.endInFlightFor(id)).toBe(true);
    claim.release();
    await ending;
    expect(state.getSession(id)).toBeUndefined();
  });
});

describe("a late Stop and a next run that has left memory", () => {
  const plain = () => new GlobalPluginState({ thresholds: {}, paths: { cacheDir: "/tmp" } } as never, { isAvailable: () => false } as never, { isAvailable: () => false } as never);
  it("once the next run has had a prompt, a Stop is that run's: with no state of it in memory, it is not stored on the ending run", () => {
    const state = plain();
    const a = state.getOrCreateSession("c", "c");
    a.ending = true;
    a.endInFlight = new Promise(() => { /* still at work */ });
    const b = state.getOrCreateSession("c", "c", { replaceEnding: true });
    expect([a.nextRun, state.sessionForAnswer("c")]).toEqual([b, a]);
    b.promptSeq = 1;
    expect(state.sessionForAnswer("c")).toBe(b);
    state.removeSession("c", b);
    expect(state.sessionForAnswer("c"), "the next run left memory after its first prompt").toBeUndefined();
    // A later state of the conversation with no prompt yet: a Stop is still not the ending run's.
    const c = state.getOrCreateSession("c", "c");
    expect(state.sessionForAnswer("c")).toBe(c);
  });

  it("when the next run left memory with no prompt, a Stop is the ending run's until a later state of the conversation has had one, and then that state's", () => {
    const state = plain();
    const a = state.getOrCreateSession("c", "c");
    a.ending = true;
    a.endInFlight = new Promise(() => { /* still at work */ });
    const b = state.getOrCreateSession("c", "c", { replaceEnding: true });
    state.removeSession("c", b);
    expect(state.sessionForAnswer("c"), "the next run left memory with no prompt").toBe(a);
    const d = state.getOrCreateSession("c", "c");
    expect(state.sessionForAnswer("c"), "a later state with no prompt yet").toBe(a);
    const release = d.holdTurnWrite("user");
    expect(state.sessionForAnswer("c"), "its prompt under way").toBe(d);
    release();
    d.promptSeq = 1;
    expect(state.sessionForAnswer("c"), "its prompt counted").toBe(d);
  });

  it("a Stop counts as a use of the state it goes to: the session cap then drops the coldest other state", () => {
    const prev = process.env.LAQRUMCODE_MAX_SESSIONS;
    process.env.LAQRUMCODE_MAX_SESSIONS = "3";
    let state: GlobalPluginState;
    try { state = plain(); } finally {
      if (prev === undefined) delete process.env.LAQRUMCODE_MAX_SESSIONS;
      else process.env.LAQRUMCODE_MAX_SESSIONS = prev;
    }
    const a = state.getOrCreateSession("a", "a");
    a.lastSeenMs = 1;
    state.getOrCreateSession("b", "b");
    state.getOrCreateSession("c", "c");
    expect(state.sessionForAnswer("a")).toBe(a);
    expect(a.lastSeenMs).toBeGreaterThan(1);
    state.getOrCreateSession("d", "d");
    expect([state.holds(a), state.holds(state.getSession("c")!), state.getSession("b")]).toEqual([true, true, undefined]);
  });
});

describe("what a session start makes for the next run", () => {
  it("its wakeup and its migratable-files note are on the next run's state, not on the ending one", async () => {
    const { state, st } = rig({ embeddings: true });
    const id = uniq();
    const a = running(state, id);
    const held = st.hold("createTask");
    const starting = start(state, id);
    await held.reached;
    const claim = st.hold("claimSessionForCleanup");
    const ending = end(state, id);
    await claim.reached;
    held.release();
    await starting;
    const b = state.getSession(id)!;
    claim.release();
    await ending;
    expect(b).not.toBe(a);
    expect([b._wakeupPromise !== undefined, typeof b._hasMigratableFiles]).toEqual([true, "boolean"]);
    expect([a._wakeupPromise, a._hasMigratableFiles]).toEqual([undefined, undefined]);
  });
});

describe("the wakeup a hook delivers is settled on its own state", () => {
  it("a prompt's: not on the next run's state that took its run's place meanwhile", async () => {
    const { state, st } = rig();
    const id = uniq();
    const a = running(state, id);
    let open!: () => void;
    assembly.gate = new Promise<void>((r) => { open = r; });
    // Without the bypass sigil, so that the hook assembles its context.
    const prompting = prompt(state, id, "a prompt of the run");
    await wait(10);
    const claim = st.hold("claimSessionForCleanup");
    const ending = end(state, id);
    await wait(10);
    await start(state, id);
    const b = state.getSession(id)!;
    expect(b).not.toBe(a);
    a._wakeupInContext = "the wakeup of the run";
    b._wakeupInContext = "the wakeup of the next run";
    open();
    await prompting;
    expect([a._wakeupInContext, b._wakeupInContext]).toEqual([undefined, "the wakeup of the next run"]);
    claim.release();
    await ending;
  });

  it("a session start's: on the next run's state, when the run's end began during the start and its pillars went there", async () => {
    const { state, st } = rig({ embeddings: true });
    const id = uniq();
    const a = running(state, id);
    vi.mocked(synthesizeWakeup).mockImplementationOnce(async () => "the wakeup of the next run" as never);
    const held = st.hold("createTask");
    const starting = start(state, id);
    await held.reached;
    const claim = st.hold("claimSessionForCleanup");
    const ending = end(state, id);
    await claim.reached;
    held.release();
    await starting;
    const b = state.getSession(id)!;
    claim.release();
    await ending;
    expect(b).not.toBe(a);
    expect([b._wakeupInContext, b._wakeupDelivered, b._wakeupRetry], "settled on the state the briefing was made for").toEqual([undefined, true, false]);
    expect([a._wakeupInContext, a._wakeupDelivered]).toEqual([undefined, undefined]);
  });

  it("a session start's: also once its state has left memory", async () => {
    const { state } = rig({ embeddings: true });
    const id = uniq();
    let give!: (text: string) => void;
    vi.mocked(synthesizeWakeup).mockImplementationOnce(() => new Promise<string>((r) => { give = r; }) as never);
    const starting = start(state, id, "startup");
    await wait(10);
    const s = state.getSession(id)!;
    state.removeSession(id, s);
    give("the wakeup text");
    await starting;
    expect(s._wakeupInContext).toBeUndefined();
    expect(s._wakeupDelivered).toBe(true);
  });
});
