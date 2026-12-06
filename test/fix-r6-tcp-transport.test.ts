/**
 * Regression test for R6: the MCP CLIENT must be transport-aware and symmetric
 * with the daemon. Before this fix the client was hardwired to Unix-domain
 * sockets:
 *   - ensureDaemon only resolved a socketPath and gated readiness on
 *     existsSync(socketPath) — meaningless on Windows, where the daemon binds
 *     TCP-only and no socket file ever exists. Result: daemon unreachable on
 *     100% of Windows installs, and the LAQRUMCODE_DAEMON_TRANSPORT=tcp opt-in
 *     was dead because the client never set tcpHost/tcpPort on IpcClient.
 *
 * The fix makes the client mirror the daemon's transport selection
 * (daemon/index.ts: `useUds = TRANSPORT !== "tcp" && platform !== "win32"`,
 * port = LAQRUMCODE_DAEMON_PORT ?? DEFAULT_DAEMON_TCP_PORT, host 127.0.0.1) and
 * threads tcpHost/tcpPort into IpcClient at every construction site.
 *
 * These tests use REAL sockets (node:net) standing in for the daemon — no
 * mocks. The daemon-binary-spawn variant is gated behind itDaemon (skips when
 * the compiled dist/daemon is absent, e.g. CI before build) but documents the
 * end-to-end intent: spawn the daemon in tcp mode, complete meta.handshake
 * over TCP.
 */
import { describe, it, expect, afterEach } from "vitest";
import { createServer, type Server } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import {
  ensureDaemon,
  resolveTransport,
  resolveTcpPort,
} from "../src/mcp-client/daemon-spawn.js";
import { IpcClient } from "../src/mcp-client/ipc-client.js";
import { unixSocketPathFits } from "../src/shared/net.js";
import { DEFAULT_DAEMON_TCP_PORT, PROTOCOL_VERSION } from "../src/shared/ipc-types.js";
import { DaemonAuth } from "../src/daemon/mutual-auth.js";

/** The per-user daemon token the TCP stand-in holds. Since LAQ-SEC-010 a TCP
 *  client only uses a daemon that PROVES it holds this (meta.challenge), so
 *  the stand-in runs the production DaemonAuth and the tests publish the
 *  token where the client looks for it (a 0600 file in $HOME). */
const TEST_TOKEN = "ab".repeat(32);

const SILENT_LOG = { info: () => {}, warn: () => {}, error: () => {} };

/** Minimal line-delimited JSON-RPC daemon stand-in. Answers meta.health and
 *  meta.handshake — exactly what ensureDaemon's readiness probe and the
 *  client's handshake need. Works the same over TCP and a Unix socket because
 *  the wire format is transport-independent (which is the whole point). */
function startFakeDaemon(opts: { port?: number; socketPath?: string }): Promise<{ server: Server; port: number }> {
  // TCP stand-ins authenticate like the real daemon; UDS ones need no token.
  const auth = new DaemonAuth(opts.socketPath ? null : TEST_TOKEN, () => {
    const a = server.address();
    return a && typeof a === "object" ? a.port : null;
  });
  const server: Server = createServer((sock) => {
    let buf = "";
    sock.on("data", (c) => {
      buf += c.toString("utf8");
      let nl: number;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg: { id?: number; method?: string; params?: unknown };
        try { msg = JSON.parse(line); } catch { continue; }
        if (typeof msg.id !== "number") continue;
        let result: unknown;
        if (msg.method === "meta.health") {
          result = { ok: true, stats: { activeClients: 1 } };
        } else if (msg.method === "meta.challenge") {
          result = auth.challenge(msg.params, sock);
        } else if (msg.method === "meta.handshake") {
          if (!auth.verifyHandshake(msg.params, sock)) {
            sock.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32003, message: "handshake token mismatch" } }) + "\n");
            continue;
          }
          result = {
            daemonVersion: "0.0.0-fake",
            protocolVersion: PROTOCOL_VERSION,
            startedAt: Date.now(),
            bootstrapPhase: "ready",
            bootstrapError: null,
          };
        } else {
          sock.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "method not found" } }) + "\n");
          continue;
        }
        sock.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\n");
      }
    });
    sock.on("error", () => {});
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    if (opts.socketPath) {
      server.listen(opts.socketPath, () => { server.removeListener("error", reject); resolve({ server, port: 0 }); });
    } else {
      // port 0 → OS assigns a free port; read it back for the client to target.
      server.listen(opts.port ?? 0, "127.0.0.1", () => {
        server.removeListener("error", reject);
        const addr = server.address();
        resolve({ server, port: addr && typeof addr === "object" ? addr.port : 0 });
      });
    }
  });
}

// ── Transport selection parity with the daemon ───────────────────────────

describe("R6: resolveTransport mirrors the daemon's useUds decision", () => {
  it("picks tcp on win32 regardless of env", () => {
    expect(resolveTransport({}, "win32")).toBe("tcp");
    expect(resolveTransport({ LAQRUMCODE_DAEMON_TRANSPORT: "tcp" }, "win32")).toBe("tcp");
    // Even an explicit non-tcp value can't give a win32 box a Unix socket.
    expect(resolveTransport({ LAQRUMCODE_DAEMON_TRANSPORT: "uds" }, "win32")).toBe("tcp");
  });

  it("picks tcp when LAQRUMCODE_DAEMON_TRANSPORT=tcp on any non-windows platform", () => {
    expect(resolveTransport({ LAQRUMCODE_DAEMON_TRANSPORT: "tcp" }, "linux")).toBe("tcp");
    expect(resolveTransport({ LAQRUMCODE_DAEMON_TRANSPORT: "tcp" }, "darwin")).toBe("tcp");
  });

  it("picks uds by default on linux/macOS", () => {
    expect(resolveTransport({ HOME: "/home/u" }, "linux")).toBe("uds");
    expect(resolveTransport({ HOME: "/home/u" }, "darwin")).toBe("uds");
    // A non-"tcp" value is treated as uds (matches the daemon's strict === check).
    expect(resolveTransport({ HOME: "/home/u", LAQRUMCODE_DAEMON_TRANSPORT: "" }, "linux")).toBe("uds");
  });

  it("picks tcp on linux/macOS when the socket path does not fit sun_path (the daemon's own home, or the path given)", () => {
    const path = (bytes: number) => "/" + "s".repeat(bytes - 1);
    expect([resolveTransport({}, "linux", path(107)), resolveTransport({}, "linux", path(108))]).toEqual(["uds", "tcp"]);
    expect([resolveTransport({}, "darwin", path(103)), resolveTransport({}, "darwin", path(104))]).toEqual(["uds", "tcp"]);
    // With no path given, the daemon's socket in the home of `env`: 85 bytes of
    // home and "/.laqrumcode-daemon.sock" make 109.
    expect(resolveTransport({ HOME: "/" + "h".repeat(84) }, "linux")).toBe("tcp");
    expect(resolveTransport({ HOME: "/" + "h".repeat(82) }, "linux")).toBe("uds");
  });
});

describe("R6: resolveTcpPort matches daemon/index.ts port logic", () => {
  // S6 update: the no-override default is no longer the FLAT DEFAULT_DAEMON_TCP_PORT
  // (that flat port was the multi-OS-user breach). It is now the PER-USER port
  // base + hash(osUserDiscriminator)%10000. The full per-user behavior is
  // covered in fix-s6-win-isolation.test.ts; here we just assert R6's parity
  // claim still holds under the corrected contract.
  it("defaults into the per-user window, disjoint from the SurrealDB port (T3)", () => {
    const got = resolveTcpPort({});
    // who===null (degenerate sandbox) → flat DEFAULT; otherwise the T3 per-user
    // window [28765, 32764] — ABOVE the SurrealDB window [18765, 28764], BELOW
    // the 32768 ephemeral floor. Full coverage in fix-s6-win-isolation.test.ts.
    const inWindow = got === DEFAULT_DAEMON_TCP_PORT || (got >= 28765 && got < 32765);
    expect(inWindow).toBe(true);
  });

  it("honors a valid LAQRUMCODE_DAEMON_PORT override (verbatim, no per-user offset)", () => {
    expect(resolveTcpPort({ LAQRUMCODE_DAEMON_PORT: "23456" })).toBe(23456);
  });

  it("ignores an invalid/zero/negative override and falls through to the per-user derivation", () => {
    // Invalid overrides no longer pin the flat default; they fall through to the
    // per-user port (identical to the no-override default on this host).
    const perUser = resolveTcpPort({});
    expect(resolveTcpPort({ LAQRUMCODE_DAEMON_PORT: "0" })).toBe(perUser);
    expect(resolveTcpPort({ LAQRUMCODE_DAEMON_PORT: "-1" })).toBe(perUser);
    expect(resolveTcpPort({ LAQRUMCODE_DAEMON_PORT: "notanumber" })).toBe(perUser);
  });
});

// ── ensureDaemon returns the correct endpoint shape per transport ─────────

describe("R6: ensureDaemon returns a TCP endpoint under LAQRUMCODE_DAEMON_TRANSPORT=tcp", () => {
  let fake: { server: Server; port: number } | null = null;
  const prevTransport = process.env.LAQRUMCODE_DAEMON_TRANSPORT;
  const prevPort = process.env.LAQRUMCODE_DAEMON_PORT;
  const prevHome = process.env.HOME;
  const prevProfile = process.env.USERPROFILE;
  let home: string | null = null;

  afterEach(async () => {
    if (fake) { await new Promise<void>((r) => fake!.server.close(() => r())); fake = null; }
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevProfile;
    if (home) { try { rmSync(home, { recursive: true, force: true }); } catch {} home = null; }
    if (prevTransport === undefined) delete process.env.LAQRUMCODE_DAEMON_TRANSPORT;
    else process.env.LAQRUMCODE_DAEMON_TRANSPORT = prevTransport;
    if (prevPort === undefined) delete process.env.LAQRUMCODE_DAEMON_PORT;
    else process.env.LAQRUMCODE_DAEMON_PORT = prevPort;
  });

  it("fast-path reaches an existing TCP daemon and returns {tcpHost,tcpPort}", async () => {
    fake = await startFakeDaemon({});
    process.env.LAQRUMCODE_DAEMON_TRANSPORT = "tcp";
    process.env.LAQRUMCODE_DAEMON_PORT = String(fake.port);
    // The daemon's token, where a real daemon publishes it for its own user.
    home = mkdtempSync(join(tmpdir(), "kc-r6-home-"));
    writeFileSync(join(home, ".laqrumcode-daemon.token"), TEST_TOKEN, { mode: 0o600 });
    process.env.HOME = home;
    process.env.USERPROFILE = home; // os.homedir() on Windows

    // A cache of its own and no daemon script: whatever goes wrong, the test
    // neither reads the real ~/.laqrumcode/cache nor spawns a daemon.
    const ep = await ensureDaemon({ log: SILENT_LOG, readyTimeoutMs: 3_000, cacheDir: join(home, "cache"), daemonScriptPath: join(home, "no-daemon.js") });

    expect(ep.spawned).toBe(false);
    expect(ep.tcpHost).toBe("127.0.0.1");
    expect(ep.tcpPort).toBe(fake.port);
  });

  it("with no opt-in, a home whose socket path does not fit gives a TCP endpoint too, as the daemon listens there", async () => {
    fake = await startFakeDaemon({});
    delete process.env.LAQRUMCODE_DAEMON_TRANSPORT;
    process.env.LAQRUMCODE_DAEMON_PORT = String(fake.port);
    const root = mkdtempSync(join(tmpdir(), "kc-r6-long-"));
    home = root; // removed with everything in it
    const longHome = join(root, "h".repeat(Math.max(1, 100 - Buffer.byteLength(root) - 1)));
    mkdirSync(longHome);
    writeFileSync(join(longHome, ".laqrumcode-daemon.token"), TEST_TOKEN, { mode: 0o600 });
    process.env.HOME = longHome;
    process.env.USERPROFILE = longHome;

    const ep = await ensureDaemon({ log: SILENT_LOG, readyTimeoutMs: 3_000, cacheDir: join(root, "cache"), daemonScriptPath: join(root, "no-daemon.js") });

    expect(ep.socketPath).toBe(join(longHome, ".laqrumcode-daemon.sock"));
    expect(Buffer.byteLength(ep.socketPath)).toBeGreaterThan(107);
    expect(ep.spawned).toBe(false);
    expect(ep.tcpHost).toBe("127.0.0.1");
    expect(ep.tcpPort).toBe(fake.port);
  });
});

describe("R6: ensureDaemon returns a UDS endpoint in default (linux/macOS) mode", () => {
  let fake: { server: Server; port: number } | null = null;
  let dir: string | null = null;
  const prevTransport = process.env.LAQRUMCODE_DAEMON_TRANSPORT;

  afterEach(async () => {
    if (fake) { await new Promise<void>((r) => fake!.server.close(() => r())); fake = null; }
    if (dir) { try { rmSync(dir, { recursive: true, force: true }); } catch {} dir = null; }
    if (prevTransport === undefined) delete process.env.LAQRUMCODE_DAEMON_TRANSPORT;
    else process.env.LAQRUMCODE_DAEMON_TRANSPORT = prevTransport;
  });

  it("fast-path reaches an existing Unix socket and returns no tcpPort", async (ctx) => {
    // Skip on win32 (no Unix sockets there — and resolveTransport would force
    // tcp anyway, which is its own test above).
    if (process.platform === "win32") return ctx.skip();
    delete process.env.LAQRUMCODE_DAEMON_TRANSPORT;
    dir = mkdtempSync(join(tmpdir(), "kc-r6-uds-"));
    const socketPath = join(dir, "d.sock");
    if (!unixSocketPathFits(socketPath)) return ctx.skip(); // TMPDIR too long for a Unix socket path
    fake = await startFakeDaemon({ socketPath });

    // A cache of its own and no daemon script, as in the tests above: should
    // the fast path not be taken, the test neither takes the real cache's
    // spawn lock nor spawns a daemon.
    const ep = await ensureDaemon({ socketPath, log: SILENT_LOG, readyTimeoutMs: 3_000, cacheDir: join(dir, "cache"), daemonScriptPath: join(dir, "no-daemon.js") });

    expect(ep.spawned).toBe(false);
    expect(ep.socketPath).toBe(socketPath);
    expect(ep.tcpPort).toBeUndefined();
    expect(ep.tcpHost).toBeUndefined();
  });
});

// ── The core R6 proof: IpcClient actually speaks TCP ──────────────────────

describe("R6: IpcClient connects over TCP and completes meta.handshake", () => {
  let fake: { server: Server; port: number } | null = null;
  afterEach(async () => {
    if (fake) { await new Promise<void>((r) => fake!.server.close(() => r())); fake = null; }
  });

  it("constructs with {socketPath:null, tcpHost, tcpPort} and handshakes", async () => {
    fake = await startFakeDaemon({});
    const client = new IpcClient({
      socketPath: null,
      tcpHost: "127.0.0.1",
      tcpPort: fake.port,
      log: SILENT_LOG,
      defaultTimeoutMs: 3_000,
    });
    await client.connect();
    let resp;
    try { resp = await client.handshake(undefined, TEST_TOKEN); } finally { client.close(); }
    expect(resp.protocolVersion).toBe(PROTOCOL_VERSION);
    expect(resp.daemonVersion).toBe("0.0.0-fake");
  });

  it("rejects TCP construction with no usable port (port-0 footgun guard)", async () => {
    const client = new IpcClient({ socketPath: null, log: SILENT_LOG, defaultTimeoutMs: 500 });
    await expect(client.connect()).rejects.toThrow(/positive tcpPort/);
    client.close();
  });
});

// ── Gated end-to-end: real daemon binary, real TCP handshake ──────────────

/** Skip when the compiled daemon script isn't present (CI before `npm run
 *  build`). Documents the full intent: a real daemon spawned in tcp mode is
 *  reachable over TCP. Real-DB / real-binary, so it follows the itDb-style
 *  skip convention. */
const daemonScript = (() => {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    return join(here, "..", "dist", "daemon", "index.js");
  } catch { return ""; }
})();
// dist/daemon is committed, so existsSync is always true here — but CI has no full
// daemon runtime (managed SurrealDB + embeddings) to actually spawn and handshake.
// Honour the documented "skips in CI" intent so this real-binary integration smoke
// test only runs where the runtime exists (local/built); CI keeps the 10 unit-level
// transport tests above. (Without this, the gate never skipped and CI went red.)
const DAEMON_AVAILABLE = !!daemonScript && existsSync(daemonScript) && !process.env.CI;
const itDaemon = (name: string, fn: () => Promise<void>, timeout?: number) =>
  it(name, async (ctx) => { if (!DAEMON_AVAILABLE) return ctx.skip(); await fn(); }, timeout);

describe("R6 (gated): spawning the real daemon in tcp mode is reachable over TCP", () => {
  const prevTransport = process.env.LAQRUMCODE_DAEMON_TRANSPORT;
  const prevPort = process.env.LAQRUMCODE_DAEMON_PORT;
  afterEach(() => {
    if (prevTransport === undefined) delete process.env.LAQRUMCODE_DAEMON_TRANSPORT;
    else process.env.LAQRUMCODE_DAEMON_TRANSPORT = prevTransport;
    if (prevPort === undefined) delete process.env.LAQRUMCODE_DAEMON_PORT;
    else process.env.LAQRUMCODE_DAEMON_PORT = prevPort;
  });

  itDaemon("ensureDaemon spawns/returns a TCP endpoint the client can handshake", async () => {
    // Claim a genuinely FREE port from the OS instead of a hardcoded high one.
    // 2026-08-04: the fixed port 28764 collided with another OS user's live
    // daemon on a shared host — ensureDaemon trusted the existing listener and
    // the E2 guard correctly refused the cross-user handshake ("token
    // mismatch — this daemon belongs to a different OS user"), failing this
    // test for an environmental reason. bind(0) → read port → close leaves a
    // tiny reuse race, but unlike a constant it cannot collide with a
    // long-lived daemon by construction.
    const port = await new Promise<number>((resolve, reject) => {
      const probe = createServer();
      probe.listen(0, "127.0.0.1", () => {
        const addr = probe.address();
        if (addr && typeof addr === "object") probe.close(() => resolve(addr.port));
        else probe.close(() => reject(new Error("no address from probe listener")));
      });
      probe.on("error", reject);
    });
    process.env.LAQRUMCODE_DAEMON_TRANSPORT = "tcp";
    process.env.LAQRUMCODE_DAEMON_PORT = String(port);
    // Pass the resolved dist path explicitly: under vitest the module runs from
    // src/, so ensureDaemon's relative resolveDaemonScript() would point at the
    // non-existent src/daemon/index.js. Use the compiled daemon the gate located.
    const ep = await ensureDaemon({ log: SILENT_LOG, readyTimeoutMs: 120_000, daemonScriptPath: daemonScript });
    expect(ep.tcpHost).toBe("127.0.0.1");
    expect(ep.tcpPort).toBe(port);
    const client = new IpcClient({ socketPath: null, tcpHost: ep.tcpHost, tcpPort: ep.tcpPort, log: SILENT_LOG });
    await client.connect();
    const resp = await client.handshake();
    client.close();
    expect(resp.protocolVersion).toBe(PROTOCOL_VERSION);
  }, 130_000);
});
