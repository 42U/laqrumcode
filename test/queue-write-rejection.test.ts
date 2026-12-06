/**
 * A queue write that the database refuses is read where the code reads it,
 * and is not reported as an unhandled rejection first.
 *
 * Session start (runDeferredCleanup) and session end (handleSessionEnd) send
 * their pending_work writes first and read them together, with
 * Promise.allSettled, after reads that take time. A write refused during
 * those reads had no handler yet, so Node reported it as unhandled. A refusal
 * is an ordinary outcome there: the unique index refuses a second pending
 * item of a kind for one conversation, and the code after the allSettled
 * handles it. The daemon logs such a report and goes on (142 lines in the log
 * of the install where this was found, every one naming that index). A process
 * with no handler for it, as the single-process server is, exits.
 *
 * What that code makes of a refusal changed later in 0.9.4. A write the
 * unique index refuses is one whose item is already waiting, so the claim on
 * the session row is kept; when every write fails for another reason the
 * claim is given back. Until then a refusal gave it back too, and a row whose
 * conversation had an item waiting was claimed and released at every session
 * start. Both outcomes are tested here, with the same timing.
 *
 * Each of four single reversions (the helper attaching nothing, either
 * caller sending its writes unmarked, session end sending only its last
 * write unmarked) fails the test written for it, on the count these tests
 * keep themselves.
 */

import { describe, it, expect, vi } from "vitest";

vi.mock("../src/daemon/auto-drain.js", () => ({
  triggerDrainCheck: vi.fn(),
}));
vi.mock("../src/engine/soul.js", async (original) => ({
  ...(await original<typeof import("../src/engine/soul.js")>()),
  hasSoul: vi.fn(async () => false),
  checkStageTransition: vi.fn(async () => ({ transitioned: false })),
}));
vi.mock("../src/engine/soul-v2.js", async (original) => ({
  ...(await original<typeof import("../src/engine/soul-v2.js")>()),
  ensureSoulConsolidationQueued: vi.fn(async () => {}),
}));
vi.mock("../src/engine/handoff-file.js", () => ({
  writeHandoffFileSync: vi.fn(),
}));

import { runDeferredCleanup } from "../src/engine/deferred-cleanup.js";
import { triggerDrainCheck } from "../src/daemon/auto-drain.js";
import { settledLater } from "../src/engine/errors.js";
import { hasSoul } from "../src/engine/soul.js";
import { ensureSoulConsolidationQueued } from "../src/engine/soul-v2.js";
import { GlobalPluginState, SessionState } from "../src/engine/state.js";
import type { SurrealStore } from "../src/engine/surreal.js";
import { handleSessionEnd } from "../src/hook-handlers/session-end.js";

const REFUSAL =
  "Database index `pw_session_worktype_status_unique` already contains 'kc-1|coalesced_extraction|NONE'";
/** A write that fails, and not because its item is already there. */
const FAILURE = "The query was not executed due to a failed transaction";

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Counts what Node reports as unhandled while a test runs. */
function watchUnhandled() {
  const seen: unknown[] = [];
  const onUnhandled = (reason: unknown) => { seen.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  return { seen, stop: () => { process.off("unhandledRejection", onUnhandled); } };
}

/**
 * A store that refuses every queue write a millisecond after it is sent, and
 * whose "is one already pending" reads take ten: each refusal arrives while
 * the caller is still waiting for a read, as it does against a database.
 */
function refusingStore(message = REFUSAL) {
  const writes: string[] = [];
  const released: string[] = [];
  const cleared: string[] = [];
  const store = {
    isAvailable: () => true,
    isConnected: () => true,
    getOrphanedSessions: async () => [{ id: "session:orphan1", kc_session_id: "kc-1" }],
    countTurnsSinceLastExtraction: async () => 5,
    claimSessionForCleanup: async () => true,
    releaseSessionClaim: async (id: string) => { released.push(id); },
    clearSessionClaim: async (id: string) => { cleared.push(id); },
    queryFirst: async () => [],
    queryExec: (_sql: string, bindings: { data: { work_type: string } }) => {
      writes.push(bindings.data.work_type);
      return new Promise<void>((_, reject) => setTimeout(() => reject(new Error(message)), 1));
    },
    hasPendingWorkOfType: () => new Promise<boolean>((r) => setTimeout(() => r(false), 10)),
    // "Is an extraction waiting for this conversation": none was when it was
    // asked, and the write is refused all the same, as it is when another
    // writer's item lands in between.
    hasPendingWorkFor: () => new Promise<boolean>((r) => setTimeout(() => r(false), 10)),
  };
  return { store: store as unknown as SurrealStore, writes, released, cleared };
}

describe("a queue write the database refuses", () => {
  it("at session start it is read with the others and is not reported as unhandled", async () => {
    const watch = watchUnhandled();
    try {
      const s = refusingStore();
      const queued = await runDeferredCleanup(s.store);
      await wait(30);
      // All three writes went out, the first two each followed by a read.
      expect(s.writes).toEqual(["coalesced_extraction", "causal_graduate", "soul_generate"]);
      // The refusals were read: nothing counted as queued. Each says its item
      // is already waiting, so the claim is kept and finished.
      expect(queued).toBe(0);
      expect(s.released).toEqual([]);
      expect(s.cleared).toEqual(["session:orphan1"]);
      expect(watch.seen).toEqual([]);
    } finally {
      watch.stop();
    }
  });

  it("at session start, writes that fail for another reason are read the same way, and the claim is given back", async () => {
    const watch = watchUnhandled();
    try {
      const s = refusingStore(FAILURE);
      const queued = await runDeferredCleanup(s.store);
      await wait(30);
      expect(s.writes).toEqual(["coalesced_extraction", "causal_graduate", "soul_generate"]);
      expect(queued).toBe(0);
      expect(s.released).toEqual(["session:orphan1"]);
      expect(s.cleared).toEqual([]);
      expect(watch.seen).toEqual([]);
    } finally {
      watch.stop();
    }
  });

  it("at session end it is read with the others and is not reported as unhandled", async () => {
    const watch = watchUnhandled();
    try {
      const s = refusingStore();
      const session = new SessionState("sess-queue", "sess-queue");
      (session as unknown as { surrealSessionId: string }).surrealSessionId = "session:ending1";
      (session as unknown as { userTurnCount: number }).userTurnCount = 3;
      const removeSession = vi.fn();
      const state = {
        store: s.store,
        config: { paths: { cacheDir: "/tmp/laqrumcode-test-cache" } },
        workspaceDir: "/tmp",
        getSession: (k: string) => (k === "sess-queue" ? session : undefined),
        removeSession,
        registerPendingTask: () => {},
        endSettled: () => {},
      } as unknown as GlobalPluginState;

      vi.mocked(triggerDrainCheck).mockClear();
      const out = await handleSessionEnd(state, { session_id: "sess-queue", hook_event_name: "SessionEnd" });
      await wait(30);
      expect(out).toEqual({});
      expect(s.writes).toEqual(["coalesced_extraction", "causal_graduate", "soul_generate"]);
      // The refusals were read: each item is already waiting, so the claim is
      // kept and the end goes on to the rest of its work.
      expect(s.released).toEqual([]);
      expect(s.cleared).toEqual(["session:ending1"]);
      expect(vi.mocked(triggerDrainCheck)).toHaveBeenCalledTimes(1);
      expect(removeSession).toHaveBeenCalledWith("sess-queue", session);
      expect(watch.seen).toEqual([]);
    } finally {
      watch.stop();
    }
  });

  it("at session end, writes that fail for another reason are read the same way, and the claim is given back", async () => {
    const watch = watchUnhandled();
    try {
      const s = refusingStore(FAILURE);
      const session = new SessionState("sess-fail", "sess-fail");
      (session as unknown as { surrealSessionId: string }).surrealSessionId = "session:ending3";
      (session as unknown as { userTurnCount: number }).userTurnCount = 3;
      const removeSession = vi.fn();
      const state = {
        store: s.store,
        config: { paths: { cacheDir: "/tmp/laqrumcode-test-cache" } },
        workspaceDir: "/tmp",
        getSession: (k: string) => (k === "sess-fail" ? session : undefined),
        removeSession,
        registerPendingTask: () => {},
        endSettled: () => {},
      } as unknown as GlobalPluginState;

      vi.mocked(triggerDrainCheck).mockClear();
      const out = await handleSessionEnd(state, { session_id: "sess-fail", hook_event_name: "SessionEnd" });
      await wait(30);
      expect(out).toEqual({});
      expect(s.writes).toEqual(["coalesced_extraction", "causal_graduate", "soul_generate"]);
      // Nothing was queued and nothing is waiting: a later session start
      // tries again, and this end stops here.
      expect(s.released).toEqual(["session:ending3"]);
      expect(s.cleared).toEqual([]);
      expect(vi.mocked(triggerDrainCheck)).not.toHaveBeenCalled();
      expect(removeSession).toHaveBeenCalledWith("sess-fail", session);
      expect(watch.seen).toEqual([]);
    } finally {
      watch.stop();
    }
  });

  // With a soul, session end makes one more check after its last write, and
  // against a database that check is a read that takes time. Without one
  // (the test above) the last write is read at once.
  it("at session end, with a soul, the last write is followed by one more read and is still not reported", async () => {
    const watch = watchUnhandled();
    vi.mocked(hasSoul).mockResolvedValueOnce(true);
    vi.mocked(ensureSoulConsolidationQueued).mockClear();
    vi.mocked(ensureSoulConsolidationQueued).mockImplementationOnce(() => wait(10).then(() => true));
    try {
      const s = refusingStore();
      const session = new SessionState("sess-soul", "sess-soul");
      (session as unknown as { surrealSessionId: string }).surrealSessionId = "session:ending2";
      (session as unknown as { userTurnCount: number }).userTurnCount = 3;
      const removeSession = vi.fn();
      const state = {
        store: s.store,
        config: { paths: { cacheDir: "/tmp/laqrumcode-test-cache" } },
        workspaceDir: "/tmp",
        getSession: (k: string) => (k === "sess-soul" ? session : undefined),
        removeSession,
        registerPendingTask: () => {},
        endSettled: () => {},
      } as unknown as GlobalPluginState;

      const out = await handleSessionEnd(state, { session_id: "sess-soul", hook_event_name: "SessionEnd" });
      await wait(30);
      expect(out).toEqual({});
      expect(s.writes).toEqual(["coalesced_extraction", "causal_graduate", "soul_evolve"]);
      expect(vi.mocked(ensureSoulConsolidationQueued)).toHaveBeenCalledTimes(1);
      expect(s.released).toEqual([]);
      expect(s.cleared).toEqual(["session:ending2"]);
      expect(removeSession).toHaveBeenCalledWith("sess-soul", session);
      expect(watch.seen).toEqual([]);
    } finally {
      watch.stop();
    }
  });

  it("settledLater hands back the same promise, and whoever waits for it later still gets the rejection", async () => {
    const watch = watchUnhandled();
    try {
      const refused = new Promise<number>((_, reject) => setTimeout(() => reject(new Error(REFUSAL)), 1));
      const held = settledLater(refused);
      expect(held).toBe(refused);
      await wait(20);
      expect(watch.seen).toEqual([]);
      const [result] = await Promise.allSettled([held]);
      expect(result.status).toBe("rejected");
      expect((result as PromiseRejectedResult).reason).toBeInstanceOf(Error);
      expect(((result as PromiseRejectedResult).reason as Error).message).toBe(REFUSAL);
      await expect(held).rejects.toThrow(REFUSAL);

      // A promise that resolves is passed through untouched.
      await expect(settledLater(Promise.resolve(7))).resolves.toBe(7);
    } finally {
      watch.stop();
    }
  });
});
