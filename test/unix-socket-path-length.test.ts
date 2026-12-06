/**
 * A Unix socket path longer than the platform's sun_path (108 bytes on Linux,
 * 104 on macOS and the BSDs) is not bound or connected as given: Node binds
 * and connects it at its truncated prefix, silently, and server.address()
 * still reports the full path. Until 0.9.4, in a home directory longer than
 * about 83 bytes, the daemon's IPC socket was so bound at its prefix with the
 * umask's mode, where its clients, which look for the file at its full path,
 * never found it (a plain connect, truncated alike, reached it), or not at all
 * where that prefix was a path that already existed; and at some lengths the
 * hook API's socket was bound where the hook script did not reach it.
 * A path of a few bytes over the limit whose private temporary name still
 * fitted was renamed into place at its full length, where nothing could
 * connect to it.
 *
 * These tests pin the checks that refuse such a path, and the decision the
 * daemon and its clients make with one function: TCP. The hook API's TCP
 * fallback is tested end to end through the hook script in
 * test/session-project-recovery.test.ts, ensureDaemon's in
 * test/fix-r6-tcp-transport.test.ts.
 */
import { describe, it, expect, afterEach } from "vitest";
import { createServer, connect, type Server } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir, tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { listenPrivateUnixSocket, unixSocketPathFits } from "../src/shared/net.js";
import { resolveDaemonSocketPath, resolveHookSocketPath, resolveHomeDir } from "../src/shared/ipc-types.js";
import { daemonListenPlan, resolveDaemonTarget, resolveTransport } from "../src/mcp-client/daemon-spawn.js";
import { IpcClient } from "../src/mcp-client/ipc-client.js";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const posix = process.platform !== "win32";

/** The most bytes unixSocketPathFits allows on this platform. */
const LIMIT = (() => { let n = 2; while (unixSocketPathFits("/" + "a".repeat(n))) n++; return n; })();

const made: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) {
    if (s.listening) await new Promise<void>((r) => s.close(() => r()));
  }
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** The longest directory the paths below can be built in. The shortest
 *  directory they make in it (dirOf: a slash and a name of at least one byte)
 *  is a home whose hook socket for this process, or whose daemon socket, is
 *  at the limit: 80 bytes on Linux for a 7-digit process id, 77 on macOS for a
 *  5-digit one. */
const BASE_MAX = Math.min(
  LIMIT - Buffer.byteLength(`/.laqrumcode-${process.pid}.sock`),
  LIMIT - Buffer.byteLength("/.laqrumcode-daemon.sock"),
) - 2;

/** A fresh temporary directory, or null when TMPDIR is too long to build the
 *  paths below inside it (a sandbox's TMPDIR). */
function base(): string | null {
  const d = mkdtempSync(join(tmpdir(), "kc-spl-"));
  made.push(d);
  return Buffer.byteLength(d) <= BASE_MAX ? d : null;
}

/** A directory in `root` whose path is `bytes` bytes long. */
function dirOf(root: string, bytes: number): string {
  const d = join(root, "d".repeat(bytes - Buffer.byteLength(root) - 1));
  mkdirSync(d);
  expect(Buffer.byteLength(d)).toBe(bytes);
  return d;
}

/** A server listening on `p` as Node binds it (at its truncated prefix when
 *  it does not fit), counting the connections it accepts; null when the bind
 *  fails here. */
async function decoy(p: string): Promise<{ hits: () => number } | null> {
  let hits = 0;
  const s = createServer((c) => { hits++; c.destroy(); });
  const ok = await new Promise<boolean>((res) => {
    s.once("error", () => res(false));
    s.listen(p, () => res(true));
  });
  if (!ok) return null;
  servers.push(s);
  return { hits: () => hits };
}

/** Whether a plain connect to `p` (Node's own truncation) is accepted. */
function reaches(p: string): Promise<boolean> {
  return new Promise((res) => {
    const c = connect(p);
    c.once("connect", () => { c.destroy(); res(true); });
    c.once("error", () => res(false));
  });
}

/** Until a decoy has counted `n` connections (it counts on accept). */
async function counted(d: { hits: () => number }, n: number): Promise<void> {
  for (let i = 0; i < 200 && d.hits() < n; i++) await new Promise((r) => setTimeout(r, 10));
}

describe("unixSocketPathFits: what sun_path holds, less its NUL", () => {
  it("107 bytes on Linux, 103 on macOS and the other platforms, counted in bytes", () => {
    const p = (n: number) => "/" + "a".repeat(n - 1);
    expect([unixSocketPathFits(p(107), "linux"), unixSocketPathFits(p(108), "linux")]).toEqual([true, false]);
    expect([unixSocketPathFits(p(103), "darwin"), unixSocketPathFits(p(104), "darwin")]).toEqual([true, false]);
    expect([unixSocketPathFits(p(103), "freebsd"), unixSocketPathFits(p(104), "freebsd")]).toEqual([true, false]);
    const wide = "/" + "é".repeat(53) + "a"; // 55 characters, 108 bytes
    expect([wide.length, Buffer.byteLength(wide)]).toEqual([55, 108]);
    expect(unixSocketPathFits(wide, "linux")).toBe(false);
    expect(LIMIT).toBe(process.platform === "linux" ? 107 : 103);
  });
});

describe("listenPrivateUnixSocket binds no path that does not fit", () => {
  const NAME = ".laqrumcode-daemon.sock"; // 23 bytes: its private temporary name is shorter

  it("at the limit it binds the path as given, owner-only", async (ctx) => {
    if (!posix) return ctx.skip();
    const root = base();
    if (!root) return ctx.skip();
    const p = join(dirOf(root, LIMIT - NAME.length - 1), NAME);
    expect(Buffer.byteLength(p)).toBe(LIMIT);
    const server = createServer((c) => c.end());
    servers.push(server);
    await new Promise<void>((res, rej) => { server.once("error", rej); listenPrivateUnixSocket(server, p, () => res()); });
    expect(statSync(p).isSocket()).toBe(true);
    expect(statSync(p).mode & 0o777).toBe(0o600);
    expect(await reaches(p)).toBe(true);
  });

  for (const over of [1, 2, 3, 40]) {
    it(`${over} byte(s) over the limit it emits ENAMETOOLONG and creates nothing, at the path, at its truncated prefix or for its temporary name`, async (ctx) => {
      if (!posix) return ctx.skip();
      const root = base();
      if (!root) return ctx.skip();
      const dir = dirOf(root, LIMIT + over - NAME.length - 1);
      const p = join(dir, NAME);
      expect(Buffer.byteLength(p)).toBe(LIMIT + over);
      // A few bytes over, the private temporary name (dir + 14 bytes) fits:
      // the window where the socket was renamed onto a path no connect reaches.
      if (over <= 3) expect(unixSocketPathFits(join(dir, ".kcb-XXXXXX", "s"))).toBe(true);
      const server = createServer();
      servers.push(server);
      const outcome = await new Promise<string>((res) => {
        server.once("error", (e: NodeJS.ErrnoException) => res(`error ${e.code}`));
        listenPrivateUnixSocket(server, p, () => res("listening"));
      });
      expect(outcome).toBe("error ENAMETOOLONG");
      expect(server.listening).toBe(false);
      expect(readdirSync(dir)).toEqual([]);
      expect(readdirSync(root)).toEqual([dir.slice(root.length + 1)]);
      // The same server binds a path that fits afterwards.
      const ok = join(root, "ok.sock");
      await new Promise<void>((res, rej) => { server.once("error", rej); listenPrivateUnixSocket(server, ok, () => res()); });
      expect(server.listening).toBe(true);
    });
  }

  // The private temporary name is the final path's directory + "/.kcb-XXXXXX/s",
  // 14 bytes more. Where it fits it is used, up to the limit; one byte more and
  // the path itself is bound, then made owner-only. (Until 0.9.4 a budget of
  // 100 bytes sent a temporary name of 101 to 107 bytes to the second way.)
  for (const [tmpBytes, priv] of [[LIMIT, true], [LIMIT + 1, false]] as const) {
    it(`with a temporary name of ${tmpBytes} bytes it ${priv ? "binds that name and renames it into place" : "binds the path itself and then sets its mode"}`, async (ctx) => {
      if (!posix) return ctx.skip();
      const root = base();
      if (!root) return ctx.skip();
      const dir = dirOf(root, tmpBytes - 14);
      const p = join(dir, "x.sock");
      expect(unixSocketPathFits(p)).toBe(true);
      const server = createServer((c) => c.end());
      servers.push(server);
      const bound: string[] = [];
      const listen = server.listen.bind(server) as (...a: unknown[]) => Server;
      server.listen = ((...a: unknown[]) => { bound.push(String(a[0])); return listen(...a); }) as typeof server.listen;
      await new Promise<void>((res, rej) => { server.once("error", rej); listenPrivateUnixSocket(server, p, () => res()); });
      expect(bound).toHaveLength(1);
      if (priv) {
        expect(bound[0]).toMatch(/\/\.kcb-[^/]{6}\/s$/);
        expect(Buffer.byteLength(bound[0])).toBe(tmpBytes);
      } else {
        expect(bound[0]).toBe(p);
      }
      expect(statSync(p).isSocket()).toBe(true);
      expect(statSync(p).mode & 0o777).toBe(0o600);
      expect(readdirSync(dir)).toEqual(["x.sock"]);
      expect(await reaches(p)).toBe(true);
    });
  }
});

describe("a client connects to no path that does not fit", () => {
  it("IpcClient refuses with ENAMETOOLONG, and a listener at that path, as Node binds it, is not reached", async (ctx) => {
    if (!posix) return ctx.skip();
    const root = base();
    if (!root) return ctx.skip();
    const p = join(dirOf(root, LIMIT + 10 - 24), ".laqrumcode-daemon.sock");
    expect(unixSocketPathFits(p)).toBe(false);
    const d = await decoy(p);
    if (!d || !(await reaches(p))) return ctx.skip(); // this platform does not truncate: nothing to reach
    await counted(d, 1);
    const before = d.hits();
    expect(before).toBe(1); // the control reached it
    const client = new IpcClient({ socketPath: p, defaultTimeoutMs: 1_000 });
    await expect(client.connect()).rejects.toMatchObject({ code: "ENAMETOOLONG" });
    client.close();
    await new Promise((r) => setTimeout(r, 100));
    expect(d.hits()).toBe(before);
  });

  /** Runs hook-proxy.cjs for a Stop with this home, a home with no daemon. */
  const runHook = (home: string, noPlugin: string) => new Promise<number | null>((res) => {
    const child = spawn(process.execPath, [join(REPO, "hooks", "scripts", "hook-proxy.cjs"), "stop"], {
      env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_PLUGIN_ROOT: noPlugin, LAQRUMCODE_DRAIN_SESSION: "" },
      stdio: ["pipe", "ignore", "ignore"],
    });
    child.on("close", (c) => res(c));
    child.stdin.end(JSON.stringify({ session_id: "spl-session", hook_event_name: "Stop" }));
  });
  // A live process's socket, as the script lists them, and the legacy shared
  // socket it tries last, which it takes only if it is a socket.
  const kinds = [["a live process's socket", `.laqrumcode-${process.pid}.sock`], ["the legacy shared socket", ".laqrumcode.sock"]] as const;

  for (const [kind, name] of kinds) {
    for (const [label, over, reached] of [["at the limit", 0, true], ["1 byte over", 1, false], ["40 bytes over", 40, false]] as const) {
      it(`hook-proxy.cjs ${reached ? "connects to" : "skips"} ${kind} of its home ${label}`, async (ctx) => {
        if (!posix) return ctx.skip();
        const root = base();
        if (!root) return ctx.skip();
        const home = dirOf(root, LIMIT + over - Buffer.byteLength(name) - 1);
        const p = join(home, name);
        expect(Buffer.byteLength(p)).toBe(LIMIT + over);
        const d = await decoy(p);
        if (!d || !(await reaches(p))) return ctx.skip();
        await counted(d, 1);
        expect(d.hits()).toBe(1);
        if (!existsSync(p)) {
          // Truncated: the name the script finds is an entry of its own. A
          // plain file for a live process's socket (only its PID is checked);
          // a socket for the legacy one, bound at a short path and renamed
          // there, as no bind can make it.
          if (name.startsWith(".laqrumcode-")) writeFileSync(p, "");
          else {
            const holder = createServer((c) => c.destroy());
            servers.push(holder);
            const short = join(root, "h.sock");
            await new Promise<void>((r) => holder.listen(short, () => r()));
            renameSync(short, p);
          }
        }
        if (name === ".laqrumcode.sock") expect(statSync(p).isSocket()).toBe(true); // so only the fit decides
        const noPlugin = mkdtempSync(join(tmpdir(), "kc-spl-noplug-"));
        made.push(noPlugin);
        expect(await runHook(home, noPlugin)).toBe(0);
        await new Promise((r) => setTimeout(r, 100));
        expect(d.hits()).toBe(reached ? 2 : 1);
        expect(readdirSync(noPlugin)).toEqual([]); // no daemon to spawn there
      }, 30_000);
    }
  }
});

describe("the daemon and its clients decide the transport with one function, on one path", () => {
  const long = "/" + "h".repeat(84); // + "/.laqrumcode-daemon.sock": 109 bytes
  const envs: Array<Record<string, string>> = [
    { HOME: "/home/u" },
    { HOME: "/home/u/" },
    { HOME: "/" + "h".repeat(82) + "/" }, // 107 bytes once joined, 108 as a template string
    { HOME: long },
    { HOME: long + "/" },
    { HOME: long, LAQRUMCODE_DAEMON_SOCKET: "/run/u/d.sock" },
    { HOME: "/home/u", LAQRUMCODE_DAEMON_SOCKET: "/" + "s".repeat(120) },
    { USERPROFILE: "/home/p" },
    { USERPROFILE: long },
    { HOME: "/home/u", LAQRUMCODE_DAEMON_TRANSPORT: "tcp" },
    { HOME: "/home/u", LAQRUMCODE_DAEMON_PORT: "23456" },
    { HOME: long, LAQRUMCODE_DAEMON_PORT: "23456" },
  ];
  it("for every environment and platform: the same socket path, the same transport, and the port the daemon binds is the one the client dials", () => {
    for (const env of envs) {
      for (const plat of ["linux", "darwin", "win32"] as const) {
        const plan = daemonListenPlan(env, plat);
        const target = resolveDaemonTarget(env, plat);
        const where = `${JSON.stringify(env)} on ${plat}`;
        expect(target.socketPath, where).toBe(plan.socketPath);
        expect(target.transport, where).toBe(plan.useUds ? "uds" : "tcp");
        expect(target.socketTooLong, where).toBe(plan.socketTooLong);
        if (!plan.useUds) expect(plan.tcpPort, where).toBe(target.tcpPort);
        expect(resolveTransport(env, plat), where).toBe(target.transport);
      }
    }
  });

  it("a home whose socket path does not fit is TCP on Linux and macOS, with the reason; one that fits is a Unix socket", () => {
    for (const plat of ["linux", "darwin"] as const) {
      expect(daemonListenPlan({ HOME: long }, plat)).toMatchObject({ useUds: false, socketTooLong: true });
      expect(resolveDaemonTarget({ HOME: long }, plat)).toMatchObject({ transport: "tcp", socketTooLong: true });
      expect(daemonListenPlan({ HOME: "/home/u/" }, plat)).toMatchObject({ useUds: true, tcpPort: null, socketTooLong: false });
      // An explicit socket path that fits wins over a long home.
      expect(daemonListenPlan({ HOME: long, LAQRUMCODE_DAEMON_SOCKET: "/run/u/d.sock" }, plat)).toMatchObject({ socketPath: "/run/u/d.sock", useUds: true });
      // So does the path a caller of ensureDaemon names: the transport is decided
      // on that path, not on the home's, both ways.
      expect(resolveDaemonTarget({ HOME: long }, plat, "/run/u/d.sock")).toMatchObject({ socketPath: "/run/u/d.sock", transport: "uds", socketTooLong: false });
      expect(resolveDaemonTarget({ HOME: "/home/u" }, plat, "/" + "s".repeat(120))).toMatchObject({ transport: "tcp", socketTooLong: true });
    }
    // 82 bytes of home and a trailing slash: 107 bytes joined, so a Unix socket
    // on Linux for both sides (as a template string it was 108).
    expect(resolveDaemonSocketPath({ HOME: "/" + "h".repeat(82) + "/" })).toBe(join("/" + "h".repeat(82), ".laqrumcode-daemon.sock"));
    expect(daemonListenPlan({ HOME: "/" + "h".repeat(82) + "/" }, "linux").useUds).toBe(true);
    // Not the reason on Windows, nor under the TCP opt-in.
    expect(daemonListenPlan({ HOME: long }, "win32")).toMatchObject({ useUds: false, socketTooLong: false });
    expect(daemonListenPlan({ HOME: long, LAQRUMCODE_DAEMON_TRANSPORT: "tcp" }, "linux")).toMatchObject({ useUds: false, socketTooLong: false });
  });

  it("the hook API's socket is in the same home: HOME, else USERPROFILE, else the account's home, never /tmp", () => {
    expect(resolveHookSocketPath(12, { HOME: "/home/u/" })).toBe(join("/home/u", ".laqrumcode-12.sock"));
    expect(resolveHookSocketPath(12, { USERPROFILE: "/home/p" })).toBe(join("/home/p", ".laqrumcode-12.sock"));
    expect(resolveHookSocketPath(12, {})).toBe(join(homedir(), ".laqrumcode-12.sock"));
    expect(resolveHomeDir({})).toBe(homedir());
  });

  // Both run their main() on import, so this reads their source: each names
  // the hook API's socket with resolveHookSocketPath, a path joined as the
  // hook script joins it, and has no name or home of its own (until 0.9.4 a
  // template string in both, with /tmp as the last home in mcp-server.ts).
  it("the daemon and the single-process server name that socket with resolveHookSocketPath, nothing of their own", () => {
    for (const f of ["src/daemon/index.ts", "src/mcp-server.ts"]) {
      const src = readFileSync(join(REPO, f), "utf8");
      expect(src, f).toMatch(/=\s*resolveHookSocketPath\(process\.pid\);/);
      expect(src, f).not.toMatch(/\.laqrumcode-\$\{/);
      expect(src, f).not.toMatch(/["'`]\/tmp["'`]/);
    }
  });

  // The client's entry runs its main() on import as well. When it recycles a
  // stale daemon it waits for the daemon's endpoint to go by the transport its
  // own client reached that daemon over (a socket file to see removed, or a
  // grace delay on TCP), not by a decision of its own on the environment
  // (until 0.9.4 resolveTransport(), with no socket path).
  it("the client's recycle of a stale daemon waits by the transport its client is on", () => {
    const src = readFileSync(join(REPO, "src/mcp-client/index.ts"), "utf8");
    expect(src).toMatch(/if \(client\.isTcp\) \{/);
    expect(src).not.toMatch(/resolveTransport\(/);
  });
});

describe("scripts/health-check.sh finds the hook API on its TCP fallback", () => {
  it("reads the port file when there is no socket, and says the server is running", async (ctx) => {
    if (!posix) return ctx.skip();
    if (spawnSync("bash", ["-c", "command -v curl"]).status !== 0) return ctx.skip();
    const home = mkdtempSync(join(tmpdir(), "kc-spl-home-"));
    made.push(home);
    const http = createHttpServer((req, res) => { res.writeHead(req.url === "/health" ? 200 : 404); res.end("{}"); });
    await new Promise<void>((r) => http.listen(0, "127.0.0.1", () => r()));
    const port = (http.address() as { port: number }).port;
    try {
      // Port 9: the discard port, closed here, so the database check fails at once.
      const run = () => new Promise<string>((res) => {
        const child = spawn("bash", [join(REPO, "scripts", "health-check.sh")], {
          env: { ...process.env, HOME: home, SURREAL_URL: "ws://127.0.0.1:9/rpc", LAQRUMCODE_CACHE_DIR: join(home, "cache") },
        });
        let out = "";
        child.stdout.on("data", (b) => { out += b; });
        child.on("close", () => res(out));
      });
      expect(await run()).toMatch(/MCP Server: not running/);
      writeFileSync(join(home, ".laqrumcode-port"), String(port));
      expect(await run()).toContain(`MCP Server: running (TCP 127.0.0.1:${port}`);
    } finally {
      await new Promise<void>((r) => http.close(() => r()));
    }
  }, 30_000);
});

describe("scripts/migrate-claude-auto-memory.mjs looks for the daemon where the daemon is", () => {
  const SCRIPT = join(REPO, "scripts", "migrate-claude-auto-memory.mjs");
  // The script writes to whatever daemon it reaches. Each run here is held to
  // the test's own directory: a connect anywhere else throws, whatever path
  // the script computes.
  const guard = (root: string) => "data:text/javascript," + encodeURIComponent([
    'import net from "node:net";',
    'import { syncBuiltinESMExports } from "node:module";',
    `const root = ${JSON.stringify(root + "/")};`,
    "const orig = net.connect;",
    "const held = (...a) => {",
    '  const p = typeof a[0] === "string" ? a[0] : a[0] && a[0].path;',
    '  if (typeof p !== "string" || !p.startsWith(root)) throw new Error("test guard: a connect outside the test directory");',
    "  return orig.apply(net, a);",
    "};",
    "net.connect = held; net.createConnection = held; syncBuiltinESMExports();",
  ].join("\n"));
  /** Runs the script on `memDir` (originals kept), killed after 15 s. */
  const run = (root: string, env: Record<string, string>, memDir: string) => new Promise<{ code: number | null; out: string }>((res) => {
    const e: Record<string, string | undefined> = { ...process.env, ...env };
    for (const k of ["LAQRUMCODE_DAEMON_SOCKET", "LAQRUMCODE_DAEMON_TRANSPORT"]) if (!(k in env)) delete e[k];
    const child = spawn(process.execPath, ["--import", guard(root), SCRIPT, "--keep", memDir], { env: e as NodeJS.ProcessEnv });
    const kill = setTimeout(() => child.kill("SIGKILL"), 15_000);
    let out = "";
    child.stdout.on("data", (b) => { out += b; });
    child.stderr.on("data", (b) => { out += b; });
    child.on("close", (code) => { clearTimeout(kill); res({ code, out }); });
  });
  const memoryDir = (root: string) => {
    const m = join(root, "mem");
    mkdirSync(m);
    writeFileSync(join(m, "note.md"), "---\nname: a-note\n---\n\nA note long enough to be taken as a gem.\n");
    return m;
  };

  it("the guard holds: a connect outside the test directory throws", (ctx) => {
    if (!posix) return ctx.skip();
    const root = base();
    if (!root) return ctx.skip();
    const r = spawnSync(process.execPath, ["--import", guard(root), "--input-type=module", "-e",
      'import { connect } from "node:net"; try { connect("/kc-spl-guard-probe.sock").destroy(); console.log("not held"); } catch (e) { console.log(e.message); }'], { encoding: "utf8" });
    expect(r.stdout).toContain("test guard: a connect outside the test directory");
  });

  /** A stand-in daemon listening on `sock`, recording the calls it answers
   *  and every connection it accepts. */
  const standInDaemon = async (sock: string) => {
    const calls: Array<{ method: string; gems: unknown }> = [];
    let connections = 0;
    const standIn = createServer((c) => {
      connections++;
      let buf = "";
      c.on("error", () => { /* the script ends its side once answered */ });
      c.on("data", (d) => {
        buf += d;
        const nl = buf.indexOf("\n");
        if (nl < 0) return;
        const req = JSON.parse(buf.slice(0, nl));
        calls.push({ method: req.method, gems: req.params?.args?.gems?.map((g: { name: string }) => g.name) });
        const text = JSON.stringify({ concepts_created: 1, concept_ids: ["concept:t"] });
        c.end(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { content: [{ type: "text", text }] } }) + "\n");
      });
    });
    servers.push(standIn);
    await new Promise<void>((r) => standIn.listen(sock, () => r()));
    return { calls, connections: () => connections };
  };

  // A short path, and one at the limit: the script's own limit is the one
  // unixSocketPathFits has.
  for (const [label, bytes] of [["", 0], [", up to a path at the limit", LIMIT]] as const) {
    it(`takes LAQRUMCODE_DAEMON_SOCKET, as the daemon does (until 0.9.4 it looked only in the home)${label}`, async (ctx) => {
      if (!posix) return ctx.skip();
      const root = base();
      if (!root) return ctx.skip();
      const sock = bytes ? join(dirOf(root, bytes - Buffer.byteLength("/d.sock")), "d.sock") : join(root, "d.sock");
      if (bytes) expect(Buffer.byteLength(sock)).toBe(bytes);
      const daemon = await standInDaemon(sock);
      const r = await run(root, { HOME: root, USERPROFILE: root, LAQRUMCODE_DAEMON_SOCKET: sock }, memoryDir(root));
      expect(r.out).toContain(`"migrated": 1`); // the summary prints the count even when nothing migrated
      expect(r.code).toBe(0);
      expect(daemon.calls).toEqual([{ method: "tool.createKnowledgeGems", gems: ["a-note"] }]);
    }, 30_000);
  }

  for (const over of [1, 10]) {
    it(`refuses a socket path ${over} byte(s) over the limit, and connects to nothing at the path as Node binds it`, async (ctx) => {
      if (!posix) return ctx.skip();
      const root = base();
      if (!root) return ctx.skip();
      const home = dirOf(root, LIMIT + over - Buffer.byteLength("/.laqrumcode-daemon.sock"));
      const p = join(home, ".laqrumcode-daemon.sock");
      expect(Buffer.byteLength(p)).toBe(LIMIT + over);
      expect(unixSocketPathFits(p)).toBe(false);
      const d = await decoy(p);
      if (!d || !(await reaches(p))) return ctx.skip();
      await counted(d, 1);
      expect(d.hits()).toBe(1);
      if (!existsSync(p)) writeFileSync(p, ""); // so only the length decides
      const r = await run(root, { HOME: home, USERPROFILE: home }, memoryDir(root));
      expect(r.out).toMatch(/listens on TCP, not on a Unix socket \(.* bytes, more than a Unix socket path holds here\)/);
      expect(r.out).toContain("LAQRUMCODE_DAEMON_SOCKET");
      expect(r.code).toBe(1);
      await new Promise((res) => setTimeout(res, 100));
      expect(d.hits()).toBe(1);
    }, 30_000);
  }

  it("under LAQRUMCODE_DAEMON_TRANSPORT=tcp it says the daemon is on TCP, and connects to nothing", async (ctx) => {
    if (!posix) return ctx.skip();
    const root = base();
    if (!root) return ctx.skip();
    const sock = join(root, "d.sock");
    const daemon = await standInDaemon(sock); // a socket that fits, there to be reached
    const r = await run(root, { HOME: root, USERPROFILE: root, LAQRUMCODE_DAEMON_SOCKET: sock, LAQRUMCODE_DAEMON_TRANSPORT: "tcp" }, memoryDir(root));
    expect(r.out).toContain("listens on TCP, not on a Unix socket (LAQRUMCODE_DAEMON_TRANSPORT=tcp)");
    expect(r.out).not.toContain("Daemon socket missing");
    expect(r.code).toBe(1);
    await new Promise((res) => setTimeout(res, 100));
    expect(daemon.connections()).toBe(0);
  }, 30_000);

  // Only the value "tcp" puts the daemon on TCP (resolveTransport compares it
  // exactly), so with any other value the script must still reach it.
  for (const value of ["TCP", "uds"]) {
    it(`with LAQRUMCODE_DAEMON_TRANSPORT=${value}, which leaves the daemon on its Unix socket, it reaches the daemon there`, async (ctx) => {
      if (!posix) return ctx.skip();
      const root = base();
      if (!root) return ctx.skip();
      const sock = join(root, "d.sock");
      expect(resolveTransport({ LAQRUMCODE_DAEMON_TRANSPORT: value }, process.platform, sock)).toBe("uds");
      const daemon = await standInDaemon(sock);
      const r = await run(root, { HOME: root, USERPROFILE: root, LAQRUMCODE_DAEMON_SOCKET: sock, LAQRUMCODE_DAEMON_TRANSPORT: value }, memoryDir(root));
      expect(r.out).toContain(`"migrated": 1`); // the summary prints the count even when nothing migrated
      expect(r.code).toBe(0);
      expect(daemon.calls).toEqual([{ method: "tool.createKnowledgeGems", gems: ["a-note"] }]);
    }, 30_000);
  }
});
