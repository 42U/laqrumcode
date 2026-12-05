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
import { handleUserPromptSubmit } from "../src/hook-handlers/user-prompt-submit.js";
import { handleStop } from "../src/hook-handlers/stop.js";
import { synthesizeWakeup } from "../src/engine/wakeup.js";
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
