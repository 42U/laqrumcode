/**
 * The daemon's graceful exit within its watchdog's deadline (0.9.4).
 *
 * The watchdog ends the process eight seconds after the exit begins, without
 * closing the store. Until 0.9.4 the steps before the store's close ran one
 * after the other: stopping a running extractor (three seconds and more),
 * draining the RPCs in flight (five seconds), and a client that never closed
 * its side of the socket, or a request to the UI still being answered, held
 * the closes until the watchdog fired. The work under way (the hooks in
 * flight, the turn writes and session ends, Stop's evaluation) was then waited
 * for only if time was left, and a session's end could wait ten seconds for a
 * write while the shutdown waited three.
 *
 * What is tested here:
 *   - runGracefulExit: the order of its steps, one budget for all that comes
 *     before the store's close (what is left once the hooks are stopped), the
 *     three steps of the drain at once, a step that does not keep its bound
 *     left behind, and one that fails passed over, with an Error or not;
 *   - runSingleProcessExit, the single-process server's exit: the same steps,
 *     the database's supervisor stood down with the shutdown's beginning, the
 *     database let go last, the registered work waited for within the budget
 *     (the watchdog less the closes' reserve), a step that fails passed over
 *     (also one that fails with what is not an Error), the supervisor stood
 *     down when the state's beginning of the shutdown fails, and its watchdog;
 *   - GlobalPluginState: the stores closed together, then the model (by the
 *     order of the closes, not by the clock); the registered work waited for
 *     in rounds; a shutdown that begins ends a session end's wait;
 *   - DaemonServer.close within the bound it is given, and with a client that
 *     never closes its side;
 *   - stopUiServer with a request still being sent, on a UI that first shows
 *     it is the one the test started;
 *   - a hook's work registered while it runs.
 */
import { describe, it, expect, afterEach, vi } from "vitest";
import { connect, createServer, type Socket } from "node:net";
import { sep } from "node:path";

// The UI's assets are built into dist/ui: from source there are none, and the
// UI server would not start. Its index.html is said to be there.
const ui = vi.hoisted(() => ({ assets: false }));
vi.mock("node:fs", async (original) => {
  const real = await original<typeof import("node:fs")>();
  return {
    ...real,
    existsSync: (p: Parameters<typeof real.existsSync>[0]) =>
      (ui.assets && String(p).endsWith(`ui${sep}index.html`)) || real.existsSync(p),
  };
});

import { runGracefulExit, runSingleProcessExit, type GracefulExitSteps, type SingleProcessExit } from "../src/daemon/graceful-exit.js";
import { GlobalPluginState } from "../src/engine/state.js";
import { DaemonServer } from "../src/daemon/server.js";
import { handleSessionEnd } from "../src/hook-handlers/session-end.js";
import { startUiServer, stopUiServer } from "../src/ui-server.js";
import { __testing as httpApiTesting } from "../src/http-api.js";
import type { HookResponse } from "../src/http-api.js";

vi.mock("../src/daemon/auto-drain.js", async (original) => ({
  ...(await original<typeof import("../src/daemon/auto-drain.js")>()),
  triggerDrainCheck: vi.fn(),
}));
vi.mock("../src/engine/handoff-file.js", async (original) => ({
  ...(await original<typeof import("../src/engine/handoff-file.js")>()),
  writeHandoffFileSync: vi.fn(),
}));

process.env.LAQRUMCODE_AUTO_DRAIN = "0";

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const never = () => new Promise<void>(() => { /* never settles */ });
/** `p`, or "timed out" after ms: a test that would hang fails instead. */
const within = <T>(p: Promise<T>, ms: number) => Promise.race([p, wait(ms).then(() => "timed out" as const)]);

// A test on a fake clock that times out never reaches its own finally: the
// clock is put back here, or the tests after it would wait on it.
afterEach(() => { vi.useRealTimers(); });

/** Steps that log when they begin and when they are done, each done on the
 *  next turn of the timers (or never, for those named in `hang`). */
function steps(log: string[], over: Partial<GracefulExitSteps> = {}, hang: string[] = []): GracefulExitSteps {
  const step = (name: string) => async (...a: number[]) => {
    log.push(`${name}${a.length ? `(${a.join(",")})` : ""}`);
    if (hang.includes(name)) await never();
    await wait(0);
    log.push(`${name} done`);
  };
  return {
    beginShutdown: () => { log.push("beginShutdown"); },
    stopHooks: step("stopHooks"),
    stopExtractor: step("stopExtractor"),
    closeRpc: step("closeRpc"),
    drainTasks: step("drainTasks"),
    closeStores: step("closeStores"),
    ...over,
  };
}

describe("runGracefulExit", () => {
  it("begins the shutdown, stops the hooks, drains with what is left before the store's close, then closes the stores", async () => {
    const log: string[] = [];
    const T = 1_000_000;
    await runGracefulExit(steps(log), { deadline: T + 8_000, closeReserveMs: 3_000, extractorGraceMs: 3_000, now: () => T });
    expect(log.slice(0, 3)).toEqual(["beginShutdown", "stopHooks", "stopHooks done"]);
    expect(log.slice(3, 6).sort()).toEqual(["closeRpc(5000)", "drainTasks(5000)", "stopExtractor(3000)"]);
    expect(log.slice(-2)).toEqual(["closeStores", "closeStores done"]);
  });

  it("the drain's budget is what is left once the hooks are stopped", async () => {
    const T = 1_000_000;
    let t = T;
    const log: string[] = [];
    await runGracefulExit(steps(log, {
      stopHooks: async () => { log.push("stopHooks"); t += 2_000; },
    }), { deadline: T + 8_000, closeReserveMs: 3_000, extractorGraceMs: 4_000, now: () => t });
    // Measured before the hooks were stopped, it would be 5000, 5000 and 4000.
    expect(log.slice(2, 5).sort()).toEqual(["closeRpc(3000)", "drainTasks(3000)", "stopExtractor(3000)"]);
  });

  it("the extractor gets no more than is left, and with nothing left no step waits", async () => {
    const log: string[] = [];
    const T = 1_000_000;
    await runGracefulExit(steps(log), { deadline: T + 4_000, closeReserveMs: 3_000, extractorGraceMs: 3_000, now: () => T });
    expect(log).toContain("stopExtractor(1000)");
    const none: string[] = [];
    const t0 = Date.now();
    await runGracefulExit(steps(none, {}, ["closeRpc", "drainTasks"]), { deadline: T + 2_000, closeReserveMs: 3_000, extractorGraceMs: 3_000, now: () => T });
    expect(Date.now() - t0).toBeLessThan(500);
    expect(none).toEqual(expect.arrayContaining(["stopExtractor(0)", "closeRpc(0)", "drainTasks(0)", "closeStores done"]));
  });

  it("drains three ways at once", async () => {
    const log: string[] = [];
    const t0 = Date.now();
    await runGracefulExit(steps(log, {
      stopExtractor: async () => { log.push("stopExtractor"); await wait(200); log.push("stopExtractor done"); },
      closeRpc: async () => { log.push("closeRpc"); await wait(200); log.push("closeRpc done"); },
      drainTasks: async () => { log.push("drainTasks"); await wait(200); log.push("drainTasks done"); },
    }), { deadline: Date.now() + 8_000, closeReserveMs: 3_000, extractorGraceMs: 3_000 });
    const took = Date.now() - t0;
    expect(log.slice(3, 6).sort(), "all three begin before any is done").toEqual(["closeRpc", "drainTasks", "stopExtractor"]);
    expect(took).toBeLessThan(500);
  });

  it("leaves behind a step that does not keep its bound, and still closes the stores", async () => {
    const log: string[] = [];
    const t0 = Date.now();
    await runGracefulExit(steps(log, {}, ["stopHooks", "closeRpc", "drainTasks"]), { deadline: Date.now() + 3_300, closeReserveMs: 3_000, extractorGraceMs: 3_000 });
    const took = Date.now() - t0;
    expect(took).toBeGreaterThanOrEqual(250);
    expect(took).toBeLessThan(1_500);
    expect(log.slice(-1)).toEqual(["closeStores done"]);
  });

  it("a step that fails does not stop the exit", async () => {
    const log: string[] = [];
    await runGracefulExit(steps(log, {
      stopHooks: () => { throw new Error("stopping the hooks failed"); },
      closeRpc: async () => { throw new Error("closing failed"); },
    }), { deadline: Date.now() + 8_000, closeReserveMs: 3_000, extractorGraceMs: 3_000 });
    expect(log.slice(-1)).toEqual(["closeStores done"]);
  });

  it("nor does a failed beginning of the shutdown or a failed close: it resolves, and its caller goes on", async () => {
    const log: string[] = [];
    const exit = runGracefulExit(steps(log, {
      beginShutdown: () => { log.push("beginShutdown"); throw new Error("beginning failed"); },
      closeStores: async () => { log.push("closeStores"); throw new Error("closing failed"); },
    }), { deadline: Date.now() + 8_000, closeReserveMs: 3_000, extractorGraceMs: 3_000 });
    await expect(exit).resolves.toBeUndefined();
    expect(log.slice(0, 3)).toEqual(["beginShutdown", "stopHooks", "stopHooks done"]);
    expect(log).toEqual(expect.arrayContaining(["stopExtractor done", "closeRpc done", "drainTasks done"]));
    expect(log.slice(-1)).toEqual(["closeStores"]);
  });

  it("nor does a step that fails with what is not an Error (undefined, null)", async () => {
    const log: string[] = [];
    const exit = runGracefulExit(steps(log, {
      beginShutdown: () => { log.push("beginShutdown"); throw undefined; },
      closeStores: async () => { log.push("closeStores"); throw null; },
    }), { deadline: Date.now() + 8_000, closeReserveMs: 3_000, extractorGraceMs: 3_000 });
    await expect(exit).resolves.toBeUndefined();
    expect(log.slice(0, 2)).toEqual(["beginShutdown", "stopHooks"]);
    expect(log.slice(-1)).toEqual(["closeStores"]);
  });
});

function plainState(store: unknown = { isAvailable: () => false }, embeddings: unknown = { isAvailable: () => false }) {
  return new GlobalPluginState({ thresholds: { midSessionCleanupThreshold: 25_000 }, paths: { cacheDir: "/tmp" } } as never, store as never, embeddings as never);
}

describe("runSingleProcessExit (the single-process server)", () => {
  function exitOf(log: string[], over: Partial<SingleProcessExit> = {}): SingleProcessExit & { exits: number[] } {
    const exits: number[] = [];
    return {
      exits,
      state: {
        beginShutdown: () => { log.push("beginShutdown"); },
        awaitPendingTasks: async (ms) => { log.push(`awaitPendingTasks(${ms > 0 ? "some" : "none"})`); },
        shutdown: async () => { log.push("shutdown"); },
      },
      standDownSupervisor: () => { log.push("standDownSupervisor"); },
      stopHooks: async () => { log.push("stopHooks"); },
      stopExtractor: async (g) => { log.push(`stopExtractor(${g})`); },
      releaseDatabase: () => { log.push("releaseDatabase"); },
      exit: (code) => { exits.push(code); },
      watchdogMs: 8_000,
      closeReserveMs: 3_000,
      extractorGraceMs: 3_000,
      ...over,
    };
  }

  it("begins the shutdown and stands the database's supervisor down before it stops the hooks, stops the extractor, waits for the work, closes, then lets the database go", async () => {
    const log: string[] = [];
    const x = exitOf(log);
    await runSingleProcessExit(x);
    expect(log.slice(0, 3)).toEqual(["beginShutdown", "standDownSupervisor", "stopHooks"]);
    expect(log.slice(3, 5).sort()).toEqual(["awaitPendingTasks(some)", "stopExtractor(3000)"]);
    expect(log.slice(5)).toEqual(["shutdown", "releaseDatabase"]);
    expect(x.exits).toEqual([]);
  });

  it("with no state, still stops the hooks and the extractor and lets the database go", async () => {
    const log: string[] = [];
    await runSingleProcessExit(exitOf(log, { state: null }));
    expect(log).toEqual(["standDownSupervisor", "stopHooks", "stopExtractor(3000)", "releaseDatabase"]);
  });

  it("waits for the registered work within its budget, the shutdown begun, then closes the state", async () => {
    const state = plainState();
    let stored = false;
    state.registerPendingTask(wait(50).then(() => { stored = true; }));
    // A task that never settles: the wait ends at the budget (watchdog less reserve).
    state.registerPendingTask(never());
    const closed = vi.spyOn(state, "shutdown").mockImplementation(async () => { /* closed */ });
    const t0 = Date.now();
    await runSingleProcessExit(exitOf([], { state, watchdogMs: 600, closeReserveMs: 300 }));
    const took = Date.now() - t0;
    expect(stored).toBe(true);
    expect(state.isShuttingDown).toBe(true);
    expect(closed).toHaveBeenCalledTimes(1);
    expect(took).toBeGreaterThanOrEqual(250);
    expect(took).toBeLessThan(1_500);
  });

  it("ends the process with 1 when it is not done by its watchdog", async () => {
    const log: string[] = [];
    const x = exitOf(log, { watchdogMs: 300, closeReserveMs: 100 });
    x.state!.shutdown = never;
    const t0 = Date.now();
    void runSingleProcessExit(x);
    for (let i = 0; i < 100 && x.exits.length === 0; i++) await wait(20);
    expect(x.exits).toEqual([1]);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(250);
    expect(log).not.toContain("releaseDatabase");
  });

  it("a step that fails does not stop it, and its watchdog does not fire once it is done", async () => {
    // The clock is the test's: no stall of the machine can fire the watchdog first.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const log: string[] = [];
      const x = exitOf(log, {
        stopHooks: async () => { throw new Error("stopping the hooks failed"); },
        stopExtractor: async () => { throw new Error("no extractor"); },
        releaseDatabase: () => { log.push("releaseDatabase"); throw new Error("letting go failed"); },
      });
      x.state!.shutdown = async () => { throw new Error("closing failed"); };
      await expect(runSingleProcessExit(x)).resolves.toBeUndefined();
      expect(log).toEqual(["beginShutdown", "standDownSupervisor", "awaitPendingTasks(some)", "releaseDatabase"]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(x.exits).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stands the database's supervisor down also when the state's beginning of the shutdown throws, and goes on", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const log: string[] = [];
      const x = exitOf(log);
      x.state!.beginShutdown = () => { log.push("beginShutdown"); throw new Error("beginning failed"); };
      await expect(runSingleProcessExit(x)).resolves.toBeUndefined();
      expect(log.slice(0, 3)).toEqual(["beginShutdown", "standDownSupervisor", "stopHooks"]);
      expect(log.slice(-2)).toEqual(["shutdown", "releaseDatabase"]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(x.exits).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("steps that fail with what is not an Error (undefined, null) do not stop it either", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const log: string[] = [];
      const x = exitOf(log, {
        releaseDatabase: () => { log.push("releaseDatabase"); throw undefined; },
      });
      x.state!.beginShutdown = () => { log.push("beginShutdown"); throw undefined; };
      x.state!.shutdown = async () => { log.push("shutdown"); throw null; };
      await expect(runSingleProcessExit(x)).resolves.toBeUndefined();
      expect(log.slice(0, 2)).toEqual(["beginShutdown", "standDownSupervisor"]);
      expect(log.slice(-2)).toEqual(["shutdown", "releaseDatabase"]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(x.exits).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives the work under way what its watchdog leaves less what the closes need", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const given: Record<string, number> = {};
      const x = exitOf([], {
        stopExtractor: async (g) => { given.extractor = g; },
        watchdogMs: 8_000,
        closeReserveMs: 3_000,
        extractorGraceMs: 6_000,
      });
      x.state!.awaitPendingTasks = async (ms) => { given.work = ms; };
      await runSingleProcessExit(x);
      // 8000 less the 3000 kept for the closes; the extractor no more than that.
      expect(given).toEqual({ work: 5_000, extractor: 5_000 });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("GlobalPluginState at shutdown", () => {
  it("closes the two stores together, then frees the model", async () => {
    const log: string[] = [];
    // Each close is held open by the test until it lets it go.
    const open: Record<string, () => void> = {};
    const closing = (name: string) => ({
      isAvailable: () => true,
      dispose: () => new Promise<void>((done) => { log.push(name); open[name] = () => { log.push(`${name} closed`); done(); }; }),
    });
    const state = plainState(closing("store"), { isAvailable: () => true, dispose: async () => { log.push("model"); } });
    state.maintenanceStore = closing("maintenance") as never;
    const shutting = state.shutdown();
    await wait(20);
    expect([...log].sort(), "both closes under way before either is done, and nothing else").toEqual(["maintenance", "store"]);
    open.store();
    await wait(20);
    expect(log, "the model waits for the other close").not.toContain("model");
    open.maintenance();
    expect(await within(shutting, 1_000)).not.toBe("timed out");
    expect(log.slice(-1)).toEqual(["model"]);
    expect(state.isShuttingDown).toBe(true);
  });

  it("waits for work registered while it waits", async () => {
    const state = plainState();
    let later = false;
    state.registerPendingTask(wait(50).then(() => {
      state.registerPendingTask(wait(100).then(() => { later = true; }));
    }));
    await state.awaitPendingTasks(2_000);
    expect(later).toBe(true);
    expect(state.pendingTaskCount).toBe(0);
  });

  it("a shutdown that begins ends a session end's wait for its turns: it claims, queues and closes its row at once", async () => {
    const calls: Array<[string, unknown[]]> = [];
    const answers: Record<string, unknown> = { claimSessionForCleanup: true, hasPendingWorkFor: false, hasPendingWorkOfType: false, queryFirst: [], countTurnsSinceLastExtraction: 3 };
    const store = new Proxy({ isAvailable: () => true } as Record<string, unknown>, {
      get: (t, k) => (k in t ? t[k as string] : k === "then" ? undefined : async (...a: unknown[]) => { calls.push([String(k), a]); return answers[String(k)]; }),
    });
    const state = plainState(store);
    const s = state.getOrCreateSession("conv-x", "conv-x");
    Object.assign(s, { surrealSessionId: "session:x", userTurnCount: 3 });
    // An answer that is never stored.
    const release = s.holdTurnWrite("assistant");
    const ending = handleSessionEnd(state, { session_id: "conv-x", hook_event_name: "SessionEnd" });
    await wait(50);
    expect(calls.map((c) => c[0])).toEqual(["claimSessionForCleanup"]);
    state.beginShutdown();
    expect(await within(ending, 1_000)).toEqual({});
    expect(calls.map((c) => c[0])).toContain("clearSessionClaim");
    release();
  });
});

const SILENT_LOG = { info: () => {}, warn: () => {}, error: () => {} };

describe("DaemonServer.close within its bound", () => {
  let server: DaemonServer | null = null;
  const sockets: Socket[] = [];
  afterEach(async () => {
    for (const s of sockets.splice(0)) s.destroy();
    if (server) { await within(server.close({ drainTimeoutMs: 0, endGraceMs: 0 }), 2_000).catch(() => undefined); server = null; }
  });

  async function listening(): Promise<{ server: DaemonServer; port: number }> {
    server = new DaemonServer({ socketPath: null, tcpPort: 0, log: SILENT_LOG });
    await server.listen();
    return { server, port: server.getTcpPort()! };
  }
  async function client(port: number): Promise<Socket> {
    // A client that does not close its side when the server closes its own:
    // as a process that is stopped holds its socket.
    const sock = connect({ host: "127.0.0.1", port, allowHalfOpen: true });
    sockets.push(sock);
    sock.on("error", () => { /* the server ends it */ });
    await new Promise<void>((r) => sock.on("connect", () => r()));
    await wait(30);
    return sock;
  }

  it("a client that never closes its side does not hold it: its socket is destroyed", async () => {
    const { server: s, port } = await listening();
    await client(port);
    const tcp = (s as unknown as { tcpServer: { getConnections(cb: (e: Error | null, n: number) => void): void } }).tcpServer;
    const open = () => new Promise<number>((r) => tcp.getConnections((_e, n) => r(n)));
    expect(await open()).toBe(1);
    const t0 = Date.now();
    expect(await within(s.close({ endGraceMs: 100 }), 3_000)).not.toBe("timed out");
    server = null;
    expect(Date.now() - t0).toBeLessThan(1_500);
    expect(await open(), "none left open on the daemon's side").toBe(0);
  });

  it("waits for the RPCs in flight no longer than it is told", async () => {
    const { server: s, port } = await listening();
    let started!: () => void;
    const inFlight = new Promise<void>((r) => { started = r; });
    s.register("meta.health", async () => { started(); await never(); return {}; });
    const sock = await client(port);
    let reply = "";
    sock.on("data", (d) => { reply += d.toString("utf-8"); });
    sock.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "meta.health" }) + "\n");
    await inFlight;
    const t0 = Date.now();
    expect(await within(s.close({ drainTimeoutMs: 100, endGraceMs: 100 }), 3_000)).not.toBe("timed out");
    server = null;
    expect(Date.now() - t0).toBeLessThan(1_500);
    expect(reply).toMatch(/shutting down/);
  });
});

/** The whole answer to a complete request with a Host that is not loopback. */
function foreignHostAnswer(port: number): Promise<string> {
  return new Promise((resolve) => {
    const s = connect({ host: "127.0.0.1", port });
    let got = "";
    const done = () => { clearTimeout(timer); resolve(got); };
    const timer = setTimeout(() => { s.destroy(); resolve(got); }, 1_000);
    s.on("data", (d) => { got += d.toString(); });
    s.on("error", done);
    s.on("close", done);
    s.on("connect", () => { s.write("GET /ui HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\n\r\n"); });
  });
}

describe("stopUiServer", () => {
  const prev = { port: process.env.LAQRUMCODE_UI_PORT, ui: process.env.LAQRUMCODE_UI };
  afterEach(async () => {
    await within(stopUiServer(), 2_000);
    ui.assets = false;
    if (prev.port === undefined) delete process.env.LAQRUMCODE_UI_PORT; else process.env.LAQRUMCODE_UI_PORT = prev.port;
    if (prev.ui === undefined) delete process.env.LAQRUMCODE_UI; else process.env.LAQRUMCODE_UI = prev.ui;
  });

  it("is not held by a request still being sent", async () => {
    const free = createServer();
    const port = await new Promise<number>((r) => free.listen(0, "127.0.0.1", () => r((free.address() as { port: number }).port)));
    await new Promise<void>((r) => free.close(() => r()));
    process.env.LAQRUMCODE_UI_PORT = String(port);
    delete process.env.LAQRUMCODE_UI;
    ui.assets = true;
    await startUiServer(plainState(), "t".repeat(64));
    // The port was free a moment ago: first show that the UI on it is the
    // one this test started (another process could have taken the port, and
    // startUiServer then only logs that it could not listen). A whole request
    // with a Host that is not loopback gets the UI's own refusal.
    expect(await foreignHostAnswer(port)).toMatch(/^HTTP\/1\.1 403[\s\S]*Forbidden: non-loopback Host/);
    const sock = connect({ host: "127.0.0.1", port });
    sock.on("error", () => { /* the server ends it */ });
    await new Promise<void>((r) => sock.on("connect", () => r()));
    // The request line and a header, and not the blank line that ends them.
    sock.write("GET /ui HTTP/1.1\r\nHost: 127.0.0.1\r\n");
    await wait(50);
    const t0 = Date.now();
    expect(await within(stopUiServer(), 3_000)).not.toBe("timed out");
    expect(Date.now() - t0).toBeLessThan(1_500);
    sock.destroy();
  });
});

describe("a hook's work is registered while it runs", () => {
  it("until it settles, past the hook's own deadline", async () => {
    const registered: Promise<unknown>[] = [];
    const state = { registerPendingTask: (p: Promise<unknown>) => { registered.push(p); } } as unknown as GlobalPluginState;
    let finish!: () => void;
    let settled = false;
    const handler = async (): Promise<HookResponse> => {
      await new Promise<void>((r) => { finish = r; });
      settled = true;
      return { systemMessage: "done" };
    };
    const resp = await httpApiTesting.dispatchHookWithDeadline(handler as never, state, {}, "stop", 50);
    expect(resp, "the hook fails open at its deadline").toEqual({});
    expect(registered).toHaveLength(1);
    expect(settled).toBe(false);
    finish();
    await registered[0];
    expect(settled).toBe(true);
  });
});
