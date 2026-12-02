/**
 * The 6-hourly maintenance tick (review 2026-12, findings 1 and 6).
 *
 *  1. runMemoryMaintenance multiplies every memory's importance by 0.95 with
 *     no gate of its own. On the tick a correction at importance 9 reached the
 *     floor within three days, so it must run once per daemon process (boot)
 *     and never on the tick.
 *  6. archiveOldTurns / garbageCollectMemories / garbageCollectConcepts act on
 *     up to N rows on EVERY call while a table is above its floor. On the tick
 *     they ran 4x as often as the once-per-boot cadence they were tuned for;
 *     they are held to at most once per 24 h, on the maintenance connection.
 *
 * Drives the real runBootstrapMaintenance with fake timers through 72 hours.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GlobalPluginState } from "../src/engine/state.js";

// No filesystem or graph side effects from the jobs that are not under test.
vi.mock("../src/engine/gc.js", () => ({
  gcSweepOrphanedEdges: vi.fn(async () => ({ orphaned: 0, removed: 0, snapshot: "", perTable: {} })),
  gcHardDelete: vi.fn(async () => ({ deleted: 0 })),
  sweepGcBackups: vi.fn(async () => 0),
}));
vi.mock("../src/engine/acan.js", () => ({ checkACANReadiness: vi.fn(async () => undefined) }));

const HOUR = 3_600_000;

function fakeStore(label: string) {
  const calls: Record<string, number> = {};
  const count = (name: string) => () => { calls[name] = (calls[name] ?? 0) + 1; return Promise.resolve(0); };
  const store = {
    label,
    isAvailable: () => true,
    queryFirst: vi.fn(async () => []),
    queryExec: vi.fn(async () => undefined),
    queryMulti: vi.fn(async () => undefined),
    runMemoryMaintenance: count("runMemoryMaintenance"),
    archiveOldTurns: count("archiveOldTurns"),
    garbageCollectMemories: count("garbageCollectMemories"),
    garbageCollectConcepts: count("garbageCollectConcepts"),
    purgeStalePendingWork: count("purgeStalePendingWork"),
    purgeOldRetrievalOutcomes: count("purgeOldRetrievalOutcomes"),
    purgeOldTurnScores: count("purgeOldTurnScores"),
    purgeOldMaintenanceRuns: count("purgeOldMaintenanceRuns"),
    purgeOldCompactionCheckpoints: count("purgeOldCompactionCheckpoints"),
    consolidateMemories: count("consolidateMemories"),
  };
  return { store, calls };
}

describe("maintenance tick cadence", () => {
  let cacheDir = "";
  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetModules();
    cacheDir = mkdtempSync(join(tmpdir(), "maint-tick-"));
  });
  afterEach(() => {
    vi.useRealTimers();
    rmSync(cacheDir, { recursive: true, force: true });
  });

  it("decay runs once (boot) and never on the tick; archive/GC run at most once per 24 h, on the maintenance store", async () => {
    // Imported after the fake clock is installed: the 24 h window counts from
    // module load (process start).
    const m = await import("../src/engine/maintenance.js");
    m.__resetBootstrapMaintenanceForTests();
    const main = fakeStore("main");
    const maint = fakeStore("maintenance");
    const state = {
      store: main.store,
      maintenanceStore: maint.store,
      embeddings: { isAvailable: () => false, embed: async () => [] },
      config: { thresholds: { acanTrainingThreshold: 1 }, paths: { cacheDir } },
    } as unknown as GlobalPluginState;

    m.runBootstrapMaintenance(state);
    await vi.advanceTimersByTimeAsync(31_000); // boot groups 1–3
    const both = (k: string) => (main.calls[k] ?? 0) + (maint.calls[k] ?? 0);
    expect(both("runMemoryMaintenance")).toBe(1);
    expect(both("archiveOldTurns")).toBe(1);

    const seen: Array<{ h: number; archive: number }> = [];
    for (let h = 6; h <= 72; h += 6) {
      await vi.advanceTimersByTimeAsync(6 * HOUR);
      seen.push({ h, archive: both("archiveOldTurns") });
    }
    // Decay: still exactly the boot run after 12 ticks.
    expect(both("runMemoryMaintenance")).toBe(1);
    // Archive / GC: boot + one per full 24 h (at the 24 h, 48 h and 72 h ticks).
    expect(both("archiveOldTurns")).toBe(4);
    expect(both("garbageCollectMemories")).toBe(4);
    expect(both("garbageCollectConcepts")).toBe(4);
    expect(seen.filter((x) => x.h < 24).every((x) => x.archive === 1)).toBe(true);
    // The count-bounded retention trims do run on every tick (12 ticks + boot).
    expect(both("purgeOldMaintenanceRuns")).toBe(13);
    // The tick's archive/GC go through the maintenance connection, not the
    // hook-serving one.
    expect(main.calls.archiveOldTurns ?? 0).toBe(0);
    expect(main.calls.garbageCollectConcepts ?? 0).toBe(0);
  });

  it("dailyJobDue: false until 24 h after process start, then once per 24 h", async () => {
    const m = await import("../src/engine/maintenance.js");
    const t0 = Date.now();
    expect(m.dailyJobDue("probe", t0 + 6 * HOUR)).toBe(false);
    expect(m.dailyJobDue("probe", t0 + 23 * HOUR)).toBe(false);
    expect(m.dailyJobDue("probe", t0 + 24 * HOUR)).toBe(true);
    expect(m.dailyJobDue("probe", t0 + 30 * HOUR)).toBe(false);
    expect(m.dailyJobDue("probe", t0 + 47 * HOUR)).toBe(false);
    expect(m.dailyJobDue("probe", t0 + 48 * HOUR)).toBe(true);
    // Independent per job name.
    expect(m.dailyJobDue("other", t0 + 24 * HOUR)).toBe(true);
  });
});
