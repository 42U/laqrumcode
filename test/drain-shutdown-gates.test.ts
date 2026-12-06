/**
 * No extractor is launched once a shutdown has begun (0.9.4).
 *
 * A graceful exit begins the shutdown first (GlobalPluginState.beginShutdown),
 * then stops the hooks and the drain scheduler (stopDrainScheduler), and waits
 * for the sessions' ends among the rest. An end that finished in that time
 * started a drain (triggerDrainCheck), and a batch that was still counting
 * the queue or claiming an item when the scheduler was stopped went on to
 * launch: the extractor was launched after the scheduler had been stopped,
 * and nothing stopped it before the daemon exited.
 *
 * What is tested here, with the queue's count and claim stood in and stand-in
 * extractor processes (setDrainSpawnForTest):
 *   - a batch with no shutdown launches (the control);
 *   - once the shutdown has begun: an end's drain starts nothing, a periodic
 *     check reads nothing, a batch still counting launches nothing and takes
 *     no lock, an item claimed meanwhile is given back with no attempt
 *     charged and is not launched, and a batch between two items claims no
 *     more;
 *   - a process that launches no extractor (the single-process server)
 *     starts no drain.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ctl = vi.hoisted(() => ({
  holds: {} as Record<string, Array<{ reach: () => void; gate: Promise<void> }>>,
  claims: 0,
  items: 1,
}));
async function maybeHold(name: string): Promise<void> {
  const h = ctl.holds[name]?.shift();
  if (h) { h.reach(); await h.gate; }
}
vi.mock("../src/tools/pending-work.js", async (original) => ({
  ...(await original<typeof import("../src/tools/pending-work.js")>()),
  countActionablePendingWork: vi.fn(async () => { await maybeHold("count"); return 5; }),
  claimNextWorkItem: vi.fn(async () => {
    await maybeHold("claim");
    if (ctl.claims >= ctl.items) return { workId: null, payload: { done: true } };
    ctl.claims++;
    return { workId: `pending_work:w${ctl.claims}`, payload: { work_type: "coalesced_extraction" } };
  }),
  revertClaimedItem: vi.fn(async () => "reverted"),
}));

import { claimNextWorkItem, countActionablePendingWork, revertClaimedItem } from "../src/tools/pending-work.js";
import { __testing as drain, disableDrainLaunches, resetDrainBackoffForTest, stopDrainScheduler, triggerDrainCheck } from "../src/daemon/auto-drain.js";
import { _resetDrainRegistryForTest } from "../src/engine/drain-registry.js";
import type { GlobalPluginState } from "../src/engine/state.js";

/** Hold the next call of `name` (the count or the claim) until released. */
function hold(name: string): { reached: Promise<void>; release: () => void } {
  let reach!: () => void;
  let release!: () => void;
  const reached = new Promise<void>((r) => { reach = r; });
  const gate = new Promise<void>((r) => { release = r; });
  (ctl.holds[name] ??= []).push({ reach, gate });
  return { reached, release };
}
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

describe("no extractor is launched once a shutdown has begun", () => {
  let cacheDir = "";
  let spawned = 0;
  let activityHolds = 0;
  let state: { store: unknown; embeddings: unknown; isShuttingDown: boolean };
  const prevBin = process.env.LAQRUMCODE_CLAUDE_BIN;
  const prevAuto = process.env.LAQRUMCODE_AUTO_DRAIN;

  beforeEach(() => {
    ctl.holds = {};
    ctl.claims = 0;
    ctl.items = 1;
    spawned = 0;
    activityHolds = 0;
    vi.mocked(claimNextWorkItem).mockClear();
    vi.mocked(revertClaimedItem).mockClear();
    vi.mocked(countActionablePendingWork).mockClear();
    _resetDrainRegistryForTest();
    resetDrainBackoffForTest();
    cacheDir = mkdtempSync(join(tmpdir(), "drain-gates-"));
    // Any executable will do: nothing is run, the launch is stood in for.
    process.env.LAQRUMCODE_CLAUDE_BIN = process.execPath;
    delete process.env.LAQRUMCODE_AUTO_DRAIN;
    drain.resetClaudeBinCache();
    drain.setDrainSpawnForTest(() => {
      spawned++;
      const child = new EventEmitter() as ChildProcess & EventEmitter;
      Object.assign(child, { pid: 2_000_000_000 + Math.floor(Math.random() * 1_000), unref: () => child });
      setTimeout(() => child.emit("exit", 0, null), 10);
      return child;
    });
    state = {
      store: {
        isAvailable: () => true,
        // The stand-in extractor commits its item.
        queryFirst: async (sql: string) => (/^SELECT status FROM pending_work:/.test(sql) ? [{ status: "completed" }] : []),
        queryExec: async () => undefined,
        hasPendingWorkOfType: async () => false,
      },
      embeddings: { isAvailable: () => false },
      isShuttingDown: false,
    };
  });
  afterEach(async () => {
    await stopDrainScheduler(100);
    drain.setDrainSpawnForTest(null);
    resetDrainBackoffForTest();
    drain.resetClaudeBinCache();
    if (prevBin === undefined) delete process.env.LAQRUMCODE_CLAUDE_BIN; else process.env.LAQRUMCODE_CLAUDE_BIN = prevBin;
    if (prevAuto === undefined) delete process.env.LAQRUMCODE_AUTO_DRAIN; else process.env.LAQRUMCODE_AUTO_DRAIN = prevAuto;
    rmSync(cacheDir, { recursive: true, force: true });
  });

  const opts = () => ({
    threshold: 1, intervalMs: 0, cacheDir, maxDaily: 0, itemsPerRun: 3, itemTimeoutMs: 20_000, killGraceMs: 200,
    holdActivity: () => { activityHolds++; return () => { /* released */ }; },
  });
  const st = () => state as unknown as GlobalPluginState;

  it("a batch with no shutdown launches", async () => {
    const r = await drain.runDrainBatch(st(), opts(), "test");
    expect([r.spawned, spawned]).toEqual([true, 1]);
  });

  it("an end's drain starts nothing", async () => {
    state.isShuttingDown = true;
    triggerDrainCheck(st(), opts(), "session-end");
    await wait(50);
    expect([spawned, vi.mocked(countActionablePendingWork).mock.calls.length]).toEqual([0, 0]);
  });

  it("a periodic check reads nothing and starts nothing", async () => {
    state.isShuttingDown = true;
    const r = await drain.runDrainBatch(st(), opts(), "periodic");
    expect(r).toEqual({ spawned: false, reason: "shutting down" });
    expect([spawned, vi.mocked(countActionablePendingWork).mock.calls.length]).toEqual([0, 0]);
  });

  it("a batch still counting the queue launches nothing, and takes no lock", async () => {
    const counting = hold("count");
    const batch = drain.runDrainBatch(st(), opts(), "periodic");
    await counting.reached;
    state.isShuttingDown = true;
    await stopDrainScheduler(100);
    counting.release();
    await batch;
    expect([spawned, vi.mocked(claimNextWorkItem).mock.calls.length, existsSync(join(cacheDir, "auto-drain.pid")), activityHolds]).toEqual([0, 0, false, 0]);
  });

  it("an item claimed as the shutdown begins is given back, with no attempt charged, and not launched", async () => {
    const claiming = hold("claim");
    const batch = drain.runDrainBatch(st(), opts(), "periodic");
    await claiming.reached;
    state.isShuttingDown = true;
    await stopDrainScheduler(100);
    claiming.release();
    await batch;
    expect(spawned).toBe(0);
    expect(vi.mocked(revertClaimedItem).mock.calls.map((c) => {
      const o = c[2] as { countAttempt?: boolean; refundAttempt?: boolean };
      return [c[1], o.countAttempt ?? false, o.refundAttempt ?? false];
    })).toEqual([["pending_work:w1", false, false]]);
  });

  it("an item claimed as the shutdown begins, before the scheduler is stopped, is not launched either", async () => {
    const claiming = hold("claim");
    const batch = drain.runDrainBatch(st(), opts(), "periodic");
    await claiming.reached;
    state.isShuttingDown = true;
    claiming.release();
    await batch;
    expect(spawned).toBe(0);
    expect(vi.mocked(revertClaimedItem).mock.calls.map((c) => c[1])).toEqual(["pending_work:w1"]);
  });

  it("a batch between two items claims no more once the shutdown has begun, before the scheduler is stopped", async () => {
    ctl.items = 2;
    const batch = drain.runDrainBatch(st(), opts(), "periodic");
    for (let i = 0; i < 200 && spawned < 1; i++) await wait(5);
    expect(spawned).toBe(1);
    state.isShuttingDown = true;
    await batch;
    expect([spawned, vi.mocked(claimNextWorkItem).mock.calls.length]).toEqual([1, 1]);
  });

  it("a process that launches no extractor starts no drain", async () => {
    disableDrainLaunches();
    triggerDrainCheck(st(), opts(), "session-end");
    await wait(50);
    expect([spawned, vi.mocked(countActionablePendingWork).mock.calls.length]).toEqual([0, 0]);
  });
});
