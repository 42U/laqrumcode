/**
 * Regression test for R3: detached Stop-path background work (evaluateRetrieval,
 * which writes the LAST turn's ACAN rows — retrieval_outcome + turn_score) must
 * be drained by graceful shutdown BEFORE the reranker is disposed and Surreal is
 * force-closed.
 *
 * Before R3 that eval was a bare `void evaluateRetrieval(...).catch(...)`. The
 * server's in-flight drain (DaemonServer.close → awaitInFlightDrain) only counts
 * RPCs still executing in dispatchLine, and the Stop RPC has already returned by
 * the time the eval runs — so the drain skipped it and gracefulCleanup raced
 * into disposeReranker()/shutdownManagedSurreal({force}), tearing the reranker
 * and DB out from under the in-flight eval and losing those rows.
 *
 * The R3 fix adds a daemon-level pending-task registry on GlobalPluginState:
 * Stop registers the eval promise, and gracefulCleanup awaits
 * awaitPendingTasks(<=3s) before disposing shared resources.
 *
 * This pins the registry's real behavior (no mocks): the drain blocks on a
 * registered task, is bounded by its timeout, and entries self-remove on settle
 * so the set can't grow unbounded on a long-lived daemon. CI-safe — no DB.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { GlobalPluginState } from "../src/engine/state.js";
import type { MemoryConfig } from "../src/engine/config.js";

function makeState(): GlobalPluginState {
  const fakeConfig = {
    thresholds: { midSessionCleanupThreshold: 25_000 },
  } as unknown as MemoryConfig;
  const fakeStore = { isAvailable: () => false, dispose: async () => {} } as any;
  const fakeEmbeddings = { isAvailable: () => false, dispose: async () => {} } as any;
  return new GlobalPluginState(fakeConfig, fakeStore, fakeEmbeddings);
}

describe("R3: detached pending-task drain on shutdown", () => {
  it("awaitPendingTasks blocks until a registered detached task settles", async () => {
    const state = makeState();
    let release!: () => void;
    let finished = false;
    const task = new Promise<void>((r) => { release = r; }).then(() => { finished = true; });
    state.registerPendingTask(task);

    // Drain with a generous timeout; it must NOT resolve before the task does.
    let drainResolved = false;
    const drainP = state.awaitPendingTasks(2_000).then(() => { drainResolved = true; });

    await new Promise((r) => setTimeout(r, 50));
    expect(drainResolved).toBe(false);
    expect(finished).toBe(false);

    release();
    await drainP;
    expect(drainResolved).toBe(true);
    expect(finished).toBe(true);
  });

  it("is bounded by timeoutMs so a wedged task can't hang shutdown", async () => {
    const state = makeState();
    // A task that never settles (the zombie-DB-write scenario).
    state.registerPendingTask(new Promise<void>(() => {}));
    const t0 = Date.now();
    await state.awaitPendingTasks(120);
    const elapsed = Date.now() - t0;
    // Returned at the bound, not hung. Allow scheduler slack.
    expect(elapsed).toBeGreaterThanOrEqual(100);
    expect(elapsed).toBeLessThan(1_500);
  });

  it("a rejected detached task does not abort the drain (allSettled)", async () => {
    const state = makeState();
    state.registerPendingTask(Promise.reject(new Error("eval boom")));
    // Must resolve, not throw — a failed last-turn eval can't crash shutdown.
    await expect(state.awaitPendingTasks(500)).resolves.toBeUndefined();
  });

  it("settled tasks self-remove from the registry (no unbounded growth)", async () => {
    const state = makeState();
    expect(state.pendingTaskCount).toBe(0);
    for (let i = 0; i < 100; i++) {
      state.registerPendingTask(Promise.resolve(i));
    }
    // Let the .then(done) microtasks flush.
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
    expect(state.pendingTaskCount).toBe(0);
  });

  it("returns immediately when nothing is registered", async () => {
    const state = makeState();
    const t0 = Date.now();
    await state.awaitPendingTasks(5_000);
    expect(Date.now() - t0).toBeLessThan(100);
  });
});

// 0.9.4: the hooks in flight, the turn writes and the session ends under way
// are pending tasks too, and both shutdowns wait for them before the stores
// are closed: the daemon through runGracefulExit, the single-process server
// through runSingleProcessExit (their order and budget are tested in
// graceful-exit.test.ts). Nothing here can run a whole graceful exit, so
// these read the two call sites.
describe("the shutdowns drain before they close (0.9.4)", () => {
  const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
  // A checkout may have CRLF line endings (Windows).
  const source = (...parts: string[]) => readFileSync(join(ROOT, ...parts), "utf8").replace(/\r\n/g, "\n");
  const codeOf = (body: string) => body.split(/\r?\n/).filter((l) => !l.trim().startsWith("//")).join("\n");
  it("the daemon's graceful exit drains within what its watchdog leaves once the store close has its time, and closes the state only as its last step", () => {
    const src = source("src", "daemon", "index.ts");
    const start = src.indexOf("const WATCHDOG_MS = 8_000;");
    expect(start).toBeGreaterThan(-1);
    const end = src.indexOf("disposeReranker()", start);
    expect(end).toBeGreaterThan(start);
    const body = src.slice(start, end);
    expect(body).toContain("const shutdownDeadline = Date.now() + WATCHDOG_MS;");
    expect(body).toMatch(/const watchdog = setTimeout\(\(\) => \{[\s\S]*?\}, WATCHDOG_MS\);/);
    const code = codeOf(body);
    expect(code).toContain("await runGracefulExit({");
    // The supervisor is stood down also when the state's beginShutdown throws.
    expect(code).toContain("beginShutdown: () => { try { globalState?.beginShutdown(); } finally { standDownSurrealSupervisor(); } },");
    expect(code).toMatch(/stopHooks: async \(\) => \{\s*try \{ await stopHttpApi\(\); \}/);
    expect(code).toContain("stopExtractor: (graceMs) => stopDrainScheduler(graceMs)");
    expect(code).toMatch(/closeRpc: \(timeoutMs\) => server\.close\(\{\s*drainTimeoutMs: Math\.max\(0, timeoutMs - RPC_SOCKET_END_GRACE_MS\),\s*endGraceMs: RPC_SOCKET_END_GRACE_MS,\s*\}\)/);
    expect(code).toContain("drainTasks: (timeoutMs) => (globalState ? globalState.awaitPendingTasks(timeoutMs) : Promise.resolve()),");
    expect(code).toMatch(/closeStores: async \(\) => \{\s*if \(!globalState\) return;\s*try \{ await globalState\.shutdown\(\); \}/);
    expect(code).toMatch(/deadline: shutdownDeadline,\s*closeReserveMs: STORE_CLOSE_TIMEOUT_MS \+ 1_000,\s*extractorGraceMs: DRAIN_SHUTDOWN_KILL_GRACE_MS,/);
    // Each of these is called once, by its step; none of them before the
    // graceful exit runs.
    const before = code.slice(0, code.indexOf("await runGracefulExit({"));
    expect(before).not.toMatch(/stopHttpApi\(|stopDrainScheduler\(|server\.close\(|globalState\.(shutdown|awaitPendingTasks|drainAndShutdown)\(/);
    for (const call of [/stopHttpApi\(/g, /stopDrainScheduler\(/g, /server\.close\(/g, /globalState\.shutdown\(/g, /globalState\.awaitPendingTasks\(/g]) {
      expect(code.match(call), String(call)).toHaveLength(1);
    }
    expect(code).not.toMatch(/globalState\.drainAndShutdown\(/);
  });

  it("the single-process server exits through the same steps, within the same watchdog, once", () => {
    const src = source("src", "mcp-server.ts");
    const start = src.indexOf("async function shutdown(): Promise<void> {");
    expect(start).toBeGreaterThan(-1);
    const end = src.indexOf("\n}\n", start);
    expect(end).toBeGreaterThan(start);
    const code = codeOf(src.slice(start, end));
    expect(src).toContain("const SHUTDOWN_WATCHDOG_MS = 8_000;");
    expect(code).toMatch(/^\s*if \(shutdownBegun\) return new Promise<void>\(\(\) => \{/m);
    expect(code).toContain("await runSingleProcessExit({");
    expect(code).toContain("state: globalState,");
    expect(code).toContain("standDownSupervisor: standDownSurrealSupervisor,");
    expect(code).toMatch(/stopHooks: async \(\) => \{\s*try \{ await stopHttpApi\(\); \}/);
    expect(code).toContain("stopExtractor: (graceMs) => stopDrainScheduler(graceMs)");
    expect(code).toContain("releaseDatabase: () => { shutdownManagedSurreal(); },");
    expect(code).toContain("exit: (code) => process.exit(code),");
    expect(code).toMatch(/watchdogMs: SHUTDOWN_WATCHDOG_MS,\s*closeReserveMs: STORE_CLOSE_TIMEOUT_MS \+ 1_000,\s*extractorGraceMs: DRAIN_SHUTDOWN_KILL_GRACE_MS,/);
    // Nothing is stopped or closed outside those steps.
    expect(code).not.toMatch(/globalState\.(shutdown|awaitPendingTasks|beginShutdown)\(/);
    for (const call of [/stopHttpApi\(/g, /stopDrainScheduler\(/g, /shutdownManagedSurreal\(/g]) {
      expect(code.match(call), String(call)).toHaveLength(1);
    }
  });

  it("the single-process server launches no extractor, from before it takes hooks", () => {
    const code = codeOf(source("src", "mcp-server.ts"));
    const off = code.indexOf("disableDrainLaunches();");
    expect(off).toBeGreaterThan(-1);
    expect(off).toBeLessThan(code.indexOf('registerHookHandler("session-end", handleSessionEnd);'));
    expect(off).toBeLessThan(code.indexOf("await startHttpApi("));
    // The daemon launches them.
    expect(codeOf(source("src", "daemon", "index.ts"))).not.toContain("disableDrainLaunches");
  });
});
