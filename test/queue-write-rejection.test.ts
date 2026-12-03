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
import { settledLater } from "../src/engine/errors.js";
import { hasSoul } from "../src/engine/soul.js";
import { ensureSoulConsolidationQueued } from "../src/engine/soul-v2.js";
import { GlobalPluginState, SessionState } from "../src/engine/state.js";
import type { SurrealStore } from "../src/engine/surreal.js";
import { handleSessionEnd } from "../src/hook-handlers/session-end.js";

const REFUSAL =
  "Database index `pw_session_worktype_status_unique` already contains 'kc-1|coalesced_extraction|NONE'";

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
function refusingStore() {
  const writes: string[] = [];
  const released: string[] = [];
  const store = {
    isAvailable: () => true,
    isConnected: () => true,
    getOrphanedSessions: async () => [{ id: "session:orphan1", kc_session_id: "kc-1" }],
    countTurnsForSession: async () => 5,
    claimSessionForCleanup: async () => true,
    releaseSessionClaim: async (id: string) => { released.push(id); },
    clearSessionClaim: async () => {},
    queryFirst: async () => [],
    queryExec: (_sql: string, bindings: { data: { work_type: string } }) => {
      writes.push(bindings.data.work_type);
      return new Promise<void>((_, reject) => setTimeout(() => reject(new Error(REFUSAL)), 1));
    },
    hasPendingWorkOfType: () => new Promise<boolean>((r) => setTimeout(() => r(false), 10)),
  };
  return { store: store as unknown as SurrealStore, writes, released };
}

describe("a queue write the database refuses", () => {
  it("at session start it is read with the others and is not reported as unhandled", async () => {
    const watch = watchUnhandled();
    try {
      const s = refusingStore();
      const queued = await runDeferredCleanup(s.store);
      await wait(30);
      // All three writes went out, the first two before a read.
      expect(s.writes).toEqual(["coalesced_extraction", "causal_graduate", "soul_generate"]);
      // The refusals were read: nothing counted as queued, the claim given back.
      expect(queued).toBe(0);
      expect(s.released).toEqual(["session:orphan1"]);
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
      } as unknown as GlobalPluginState;

      const out = await handleSessionEnd(state, { session_id: "sess-queue", hook_event_name: "SessionEnd" });
      await wait(30);
      expect(out).toEqual({});
      expect(s.writes).toEqual(["coalesced_extraction", "causal_graduate", "soul_generate"]);
      // The refusals were read: every write failed, so the claim was given back.
      expect(s.released).toEqual(["session:ending1"]);
      expect(removeSession).toHaveBeenCalledWith("sess-queue");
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
    vi.mocked(ensureSoulConsolidationQueued).mockImplementationOnce(() => wait(10));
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
      } as unknown as GlobalPluginState;

      const out = await handleSessionEnd(state, { session_id: "sess-soul", hook_event_name: "SessionEnd" });
      await wait(30);
      expect(out).toEqual({});
      expect(s.writes).toEqual(["coalesced_extraction", "causal_graduate", "soul_evolve"]);
      expect(vi.mocked(ensureSoulConsolidationQueued)).toHaveBeenCalledTimes(1);
      expect(s.released).toEqual(["session:ending2"]);
      expect(removeSession).toHaveBeenCalledWith("sess-soul");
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
