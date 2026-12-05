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
 *     before the store's close, the three steps of the drain at once, and a
 *     step that does not keep its bound left behind;
 *   - GlobalPluginState: the stores closed together, then the model; the
 *     registered work waited for in rounds; a shutdown that begins ends a
 *     session end's wait;
 *   - DaemonServer.close within the bound it is given, and with a client that
 *     never closes its side;
 *   - stopUiServer with a request still being sent;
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

import { runGracefulExit, type GracefulExitSteps } from "../src/daemon/graceful-exit.js";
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
});

function plainState(store: unknown = { isAvailable: () => false }, embeddings: unknown = { isAvailable: () => false }) {
  return new GlobalPluginState({ thresholds: { midSessionCleanupThreshold: 25_000 }, paths: { cacheDir: "/tmp" } } as never, store as never, embeddings as never);
}

describe("GlobalPluginState at shutdown", () => {
  it("closes the two stores together, then frees the model", async () => {
    const log: string[] = [];
    const closing = (name: string) => ({ isAvailable: () => true, dispose: async () => { log.push(name); await wait(150); log.push(`${name} closed`); } });
    const state = plainState(closing("store"), { isAvailable: () => true, dispose: async () => { log.push("model"); } });
    state.maintenanceStore = closing("maintenance") as never;
    const t0 = Date.now();
    await state.shutdown();
    expect(log.slice(0, 2).sort()).toEqual(["maintenance", "store"]);
    expect(log.slice(-1)).toEqual(["model"]);
    expect(Date.now() - t0).toBeLessThan(290);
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
