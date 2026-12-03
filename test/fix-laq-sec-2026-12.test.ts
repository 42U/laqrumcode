/**
 * Regression tests for the 2026-12-02 security pass (LAQ-SEC-017 … 022).
 *
 *  017  `introspect action=migrate` moved a project's files and loaded them
 *       into memory from a model-reachable "read-only" tool, unconfirmed.
 *  018  The daemon kept the spawning session's whole environment; the
 *       extractor inherited all of NODE_* / LAQRUMCODE_*; the default
 *       root:root credential was offered to any SURREAL_URL host.
 *  019  RECORD_ID_RE allowed a hyphen, so `t:x--y` commented out the rest of
 *       a statement the id was interpolated into.
 *  020  The web UI listener had no connection cap or deadlines, and accepted
 *       the master hook token as a Bearer credential over TCP.
 *  021  The compaction scripts made the store directory world-writable and
 *       put the database password on a command line.
 *  022  The release workflow ran an unpinned `npx postject`, used movable
 *       action tags and published no digests.
 */
import { describe, it, expect, afterEach } from "vitest";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync, chmodSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { RECORD_ID_RE } from "../src/engine/errors.js";
import { assertRecordId } from "../src/engine/surreal.js";
import { daemonSpawnEnv, isDaemonEnvDenied, DRAIN_NODE_ENV_ALLOW, DRAIN_LAQRUMCODE_ENV_DENY } from "../src/shared/spawn-env.js";
import { __testing as drainTesting } from "../src/daemon/auto-drain.js";
import { assertSurrealTargetCredential, buildExternalCredChain, isLoopbackSurrealUrl } from "../src/engine/bootstrap.js";
import { applyUiConnectionPolicy, uiRequestHandler, UI_MAX_CONNECTIONS } from "../src/ui-server.js";
import { consumeMigrateApproval, migrateApprovalPath, writeMigrateApproval, MIGRATE_APPROVAL_TTL_MS } from "../src/engine/migrate-approval.js";
import { createIntrospectToolDef, shQuote } from "../src/engine/tools/introspect.js";
import { READ_TOOLS } from "../src/shared/tool-defs.js";
import { formatHmacAuth, newNonce, proofHex, PROOF_LABEL } from "../src/shared/auth-proof.js";

const REPO = resolve(__dirname, "..");
const src = (...p: string[]) => readFileSync(join(REPO, ...p), "utf8");
const tmps: string[] = [];
const tmp = (prefix: string) => { const d = mkdtempSync(join(tmpdir(), prefix)); tmps.push(d); return d; };
afterEach(() => { for (const d of tmps.splice(0)) rmSync(d, { recursive: true, force: true }); });

// ── 019 ──────────────────────────────────────────────────────────────────────
describe("LAQ-SEC-019: record ids cannot carry a SurrealQL comment", () => {
  it("rejects any hyphen (`--` is a line comment, `-` a subtraction) and keeps ordinary ids", () => {
    for (const bad of ["pending_work:x--y", "pending_work:x1--", "memory:a-b", "t:-", "t:a--b--c", "memory:abc -- x", "memory:abc/*", "memory:a;b", "memory:⟨a-b⟩", "memory:`a-b`"]) {
      expect(RECORD_ID_RE.test(bad), bad).toBe(false);
      expect(() => assertRecordId(bad), bad).toThrow();
    }
    for (const good of ["memory:68lsd5g7w31t2kjeob57", "pending_work:abc_123", "concept:c0123456789", "core_memory:X_y9"]) {
      expect(RECORD_ID_RE.test(good), good).toBe(true);
      expect(() => assertRecordId(good)).not.toThrow();
    }
  });

  it("sweep: no record-id pattern in shipped code admits a hyphen", () => {
    // Any regex of the shape `<table part>:[…-…]+` whose id class contains a hyphen.
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) { if (e.name !== "node_modules" && e.name !== "ui") walk(p); continue; }
        if (!/\.(ts|mjs|cjs)$/.test(e.name)) continue;
        readFileSync(p, "utf8").split(/\r?\n/).forEach((line, i) => {
          if (/^\s*(\/\/|\*)/.test(line)) return; // prose
          // `:[A-Za-z0-9_-]+` / `:[a-zA-Z0-9_\-]+` directly after a table-ish token, anchored like an id check
          for (const m of line.matchAll(/\/\^[^/\n]*?:\(?\[([^\]]+)\][+*][^/\n]*\//g)) {
            const cls = m[1]!;
            // a literal hyphen: escaped, first, last, or after a shorthand like \w
            if (/\\-|^-|-$|\\[wd]-/.test(cls)) offenders.push(`${p}:${i + 1}`);
          }
        });
      }
    };
    for (const d of ["src", "scripts", "hooks"]) walk(join(REPO, d));
    expect(offenders).toEqual([]);
  });

  it("the former inline copies now use the shared validator", () => {
    expect(src("src", "hook-handlers", "subagent.ts")).toMatch(/RECORD_ID_RE\.test\(subagentId\)/);
    expect(src("src", "engine", "recovery.ts").match(/RECORD_ID_RE\.test\(rid\)/g)?.length).toBe(2);
  });
});

// ── 018 ──────────────────────────────────────────────────────────────────────
describe("LAQ-SEC-018: the daemon does not keep the spawning session's environment", () => {
  const session = {
    PATH: "/usr/bin", HOME: "/h", LANG: "C.UTF-8", TMPDIR: "/t", XDG_RUNTIME_DIR: "/run/user/1",
    CUDA_VISIBLE_DEVICES: "0", CUDA_DEVICE_ORDER: "PCI_BUS_ID", LD_LIBRARY_PATH: "/opt/cuda/lib", NVIDIA_DRIVER_CAPABILITIES: "all",
    HTTPS_PROXY: "http://proxy:3128", NODE_EXTRA_CA_CERTS: "/etc/ca.pem", EMBED_MODEL_PATH: "/m/e.gguf", RERANKER_MODEL_PATH: "/m/r.gguf",
    CLAUDE_PLUGIN_ROOT: "/plugin", CLAUDE_CONFIG_DIR: "/cfg", MAX_MCP_OUTPUT_TOKENS: "100000",
    LAQRUMCODE_PROJECT_DIR: "/p", LAQRUMCODE_AUTH_TOKEN_OVERRIDE: "kept-own-config", LAQRUMCODE_ALLOW_CONFIG_EDIT: "1", SURREAL_URL: "ws://127.0.0.1:8000/rpc", SURREAL_HTTP_URL: "http://127.0.0.1:8000", SURREAL_USER: "u", SURREAL_PASS: "p",
    NPM_TOKEN: "registry-auth-needed-by-first-run-install", NODE_AUTH_TOKEN: "same", npm_config_registry: "https://mirror.example/", PWD: "/somewhere", OLDPWD: "/else", MONKEY: "1", TURKEY_MODE: "1",
    // session-scoped / credentials — must not reach the daemon
    CLAUDE_CODE_SESSION_ID: "s", CLAUDE_CODE_SESSION_ACCESS_TOKEN: "x", CLAUDE_CODE_OAUTH_TOKEN: "x", CLAUDE_CODE_ENTRYPOINT: "cli", CLAUDECODE: "1",
    CLAUDE_PROJECT_DIR: "/proj", CLAUDE_PID: "1", CLAUDE_EFFORT: "high",
    ANTHROPIC_API_KEY: "x", OPENAI_API_KEY: "x", GITHUB_TOKEN: "x", GH_TOKEN: "x",
    DATABASE_URL: "x", REDIS_URL: "x", MYSQL_PWD: "x", SENTRY_DSN: "x", SLACK_WEBHOOK_URL: "x", GH_PAT: "x", STRIPE_SK: "x", STRIPE_KEY: "x", SIGNING_KEY: "x", ANTHROPIC_KEY: "x", JWT: "x", KUBECONFIG: "/k",
    LAQRUMCODE_SESSION_ID: "s", LAQRUMCODE_DRAIN_SESSION: "1", LAQRUMCODE_ALLOW_LEGACY_TCP_DAEMON: "1", NODE_TLS_REJECT_UNAUTHORIZED: "0", BASH_ENV: "/tmp/x", AWS_SECRET_ACCESS_KEY: "x", AWS_ACCESS_KEY_ID: "x",
    DB_PASSWORD: "x", PGPASSWORD: "x", MYSQL_PWD_FILE_PASSPHRASE: "x", HF_TOKEN: "x", HUGGINGFACEHUB_APITOKEN: "x", STRIPE_APIKEY: "x", CLIENTSECRET: "x", MY_PRIVATE_KEY: "x", GOOGLE_APPLICATION_CREDENTIALS: "/k.json", SSH_AUTH_SOCK: "/s", SSH_ASKPASS: "/a", GIT_ASKPASS: "/a",
    VSCODE_GIT_IPC_HANDLE: "/v", VSCODE_GIT_ASKPASS_MAIN: "/v", SESSION_COOKIE: "x",
    NODE_OPTIONS: "--require /tmp/evil.js",
  };
  const kept = ["PATH", "HOME", "LANG", "TMPDIR", "XDG_RUNTIME_DIR", "CUDA_VISIBLE_DEVICES", "CUDA_DEVICE_ORDER", "LD_LIBRARY_PATH", "NVIDIA_DRIVER_CAPABILITIES",
    "HTTPS_PROXY", "NODE_EXTRA_CA_CERTS", "EMBED_MODEL_PATH", "RERANKER_MODEL_PATH", "CLAUDE_PLUGIN_ROOT", "CLAUDE_CONFIG_DIR", "MAX_MCP_OUTPUT_TOKENS",
    "LAQRUMCODE_PROJECT_DIR", "LAQRUMCODE_AUTH_TOKEN_OVERRIDE", "LAQRUMCODE_ALLOW_CONFIG_EDIT", "SURREAL_URL", "SURREAL_HTTP_URL", "SURREAL_USER", "SURREAL_PASS",
    "NPM_TOKEN", "NODE_AUTH_TOKEN", "npm_config_registry", "PWD", "OLDPWD", "MONKEY", "TURKEY_MODE"];

  it("keeps what the daemon runs on (GPU, proxy, model paths, its own config) and drops session state and credentials", () => {
    const env = daemonSpawnEnv(session);
    expect(Object.keys(env).sort()).toEqual([...kept].sort());
    for (const k of kept) expect(env[k], k).toBe((session as Record<string, string>)[k]);
  });

  it("NODE_OPTIONS is never inherited; the operator's explicit override is the only way in", () => {
    expect(daemonSpawnEnv({ NODE_OPTIONS: "--require /x" }).NODE_OPTIONS).toBeUndefined();
    expect(daemonSpawnEnv({ node_options: "--require /x" } as any).node_options).toBeUndefined(); // win32 names are case-insensitive
    expect(daemonSpawnEnv({ NODE_OPTIONS: "--require /x", LAQRUMCODE_DAEMON_NODE_OPTIONS: "--max-old-space-size=4096" }).NODE_OPTIONS).toBe("--max-old-space-size=4096");
    expect(daemonSpawnEnv({ LAQRUMCODE_DAEMON_NODE_OPTIONS: "  " }).NODE_OPTIONS).toBeUndefined();
  });

  it("does not mutate its input and is not fooled by look-alike names", () => {
    const base = { PATH: "/b", GITHUB_TOKEN: "x" };
    daemonSpawnEnv(base);
    expect(base).toEqual({ PATH: "/b", GITHUB_TOKEN: "x" });
    for (const fine of ["XAUTHORITY", "COMPASS_HOME", "AUTHOR", "TOKENIZERS_PARALLELISM", "PASSENGER_ROOT", "KEYBOARD_LAYOUT"]) {
      expect(isDaemonEnvDenied(fine), fine).toBe(false);
    }
  });

  it("both spawn sites use the filter, and the hook proxy's standalone copy is the same filter", () => {
    expect(src("src", "mcp-client", "daemon-spawn.ts")).toMatch(/env: daemonSpawnEnv\(process\.env\)/);
    const proxy = src("hooks", "scripts", "hook-proxy.cjs");
    expect(proxy).toMatch(/env: daemonSpawnEnv\(process\.env\)/);
    expect(proxy).not.toMatch(/env: process\.env\b/);
    expect(src("src", "mcp-client", "daemon-spawn.ts")).not.toMatch(/env: process\.env\b/);
    // The three patterns must be character-identical in both files.
    const shared = src("src", "shared", "spawn-env.ts");
    for (const name of ["SESSION_SCOPED_RE", "CREDENTIAL_SHAPED_RE", "ALWAYS_KEPT_RE"]) {
      const lit = (text: string) => new RegExp(`const ${name}\\s*=\\s*(\\/.+\\/i);`).exec(text)?.[1];
      expect(lit(shared), name).toBeTruthy();
      expect(lit(proxy), name).toBe(lit(shared));
    }
    // …and behave identically: evaluate the proxy's copy and compare on the fixture.
    const start = proxy.indexOf("const SESSION_SCOPED_RE");
    const end = proxy.indexOf("function trySpawnDaemon()");
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const proxyFilter = new Function(`${proxy.slice(start, end)}; return daemonSpawnEnv;`)() as (b: Record<string, string>) => Record<string, string>;
    expect(proxyFilter(session)).toEqual(daemonSpawnEnv(session));
  });

  describe("extractor environment", () => {
    const saved = { ...process.env };
    afterEach(() => {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
    });

    it("inherits only an allow-list of NODE_* and none of the control-relaxing LAQRUMCODE_* switches", () => {
      Object.assign(process.env, {
        NODE_PATH: "/evil/modules", NODE_TLS_REJECT_UNAUTHORIZED: "0", NODE_REPL_HISTORY: "/x", NODE_DEBUG: "http", NODE_OPTIONS: "--require /x",
        NODE_EXTRA_CA_CERTS: "/etc/ca.pem",
        LAQRUMCODE_CLAUDE_BIN: "/tmp/fake-claude", LAQRUMCODE_ALLOW_CONFIG_EDIT: "1", LAQRUMCODE_ALLOW_LEGACY_TCP_DAEMON: "1", LAQRUMCODE_DAEMON_NODE_OPTIONS: "--inspect",
        LAQRUMCODE_PROJECT_DIR: "/p",
      });
      const env = drainTesting.buildDrainEnv();
      for (const k of ["NODE_PATH", "NODE_TLS_REJECT_UNAUTHORIZED", "NODE_REPL_HISTORY", "NODE_DEBUG", "NODE_OPTIONS",
        "LAQRUMCODE_CLAUDE_BIN", "LAQRUMCODE_ALLOW_CONFIG_EDIT", "LAQRUMCODE_ALLOW_LEGACY_TCP_DAEMON", "LAQRUMCODE_DAEMON_NODE_OPTIONS"]) {
        expect(env[k], k).toBeUndefined();
      }
      expect(env.NODE_EXTRA_CA_CERTS).toBe("/etc/ca.pem");
      expect(env.LAQRUMCODE_PROJECT_DIR).toBe("/p");
      expect(DRAIN_NODE_ENV_ALLOW.has("NODE_OPTIONS")).toBe(false);
      expect(DRAIN_LAQRUMCODE_ENV_DENY.has("LAQRUMCODE_CLAUDE_BIN")).toBe(true);
    });
  });

  describe("the default credential stays on this machine", () => {
    const configured = { user: "root", pass: "root" };
    const fileCred = { user: "laqrum_1000", pass: "file-secret" };

    it("classifies database URLs", () => {
      for (const local of ["ws://127.0.0.1:8000/rpc", "http://localhost:8000", "ws://[::1]:8000/rpc", "wss://127.8.9.1/rpc", "ws://LOCALHOST:1/rpc",
        "ws://localhost.:8000/rpc", "ws://[::ffff:127.0.0.1]:8000/rpc", "ws://127.1:8000/rpc", "ws://2130706433:8000/rpc", "ws://0.0.0.0:8000/rpc", "ws://user:pw@127.0.0.1:8000/rpc"]) {
        expect(isLoopbackSurrealUrl(local), local).toBe(true);
      }
      for (const remote of ["ws://10.0.0.5:8000/rpc", "wss://db.example.com/rpc", "ws://127.0.0.1.evil.example/rpc", "ws://localhost.evil.example/rpc",
        "ws://127.0.0.1@evil.example/rpc", "ws://evil.example/#@127.0.0.1", "ws://evil.example/?h=localhost", "ws://notlocalhost:8000", "ws://host.docker.internal:8000/rpc", "ws://db.localhost:8000", "ws://evil.example%2elocalhost/",
        "ws://[::ffff:10.0.0.5]:8000/rpc", "ws://[2001:db8::1]:8000/rpc", "ws://2130706433.example/rpc", "not a url", ""]) {
        expect(isLoopbackSurrealUrl(remote), remote).toBe(false);
      }
    });

    it("a remote database gets a credential only when the operator named one — never root:root, never this machine's own", () => {
      expect(() => assertSurrealTargetCredential("wss://db.example.com/rpc", false)).toThrow(/not on this machine/);
      expect(() => assertSurrealTargetCredential("ws://10.0.0.5:8000/rpc", false)).toThrow(/SURREAL_USER/);
      expect(() => assertSurrealTargetCredential("garbage", false)).toThrow();
      expect(() => assertSurrealTargetCredential("wss://db.example.com/rpc", true, "a-real-password")).not.toThrow();
      // only SURREAL_USER set → the password is still the built-in default → still refused
      expect(() => assertSurrealTargetCredential("wss://db.example.com/rpc", true, "root")).toThrow(/not on this machine/);
      expect(() => assertSurrealTargetCredential("ws://127.0.0.1:8000/rpc", false)).not.toThrow();
      // local behaviour is unchanged: managed credential first, legacy default last
      expect(buildExternalCredChain({ credsExplicit: false, configured, fileCred })).toEqual([fileCred, configured]);
    });

    it("bootstrap() itself refuses a remote SURREAL_URL without explicit credentials, before any network or disk work", async () => {
      const { bootstrap } = await import("../src/engine/bootstrap.js");
      const cache = tmp("laq-boot-");
      writeFileSync(join(cache, "surreal-cred.json"), JSON.stringify({ user: "laqrum_1", pass: "local-secret" }), { mode: 0o600 });
      const seen: string[] = [];
      const realFetch = globalThis.fetch;
      globalThis.fetch = (async (u: any) => { seen.push(String(u)); throw new Error("blocked by test"); }) as any;
      try {
        await expect(bootstrap({
          pluginDir: REPO, cacheDir: cache, surrealUrlOverride: "ws://203.0.113.9:8000/rpc",
          surrealUser: "root", surrealPass: "root", surrealCredsExplicit: false,
        } as any)).rejects.toThrow(/not on this machine/);
      } finally { globalThis.fetch = realFetch; }
      expect(seen).toEqual([]); // refused before ANY request: nothing — not even the local credential — was sent anywhere
    }, 60_000);

    it("both entry points enforce the rule right before the store is built, so skipping or failing bootstrap cannot bypass it", () => {
      for (const f of [["src", "daemon", "index.ts"], ["src", "mcp-server.ts"]]) {
        const text = src(...f);
        const guard = text.indexOf("assertSurrealTargetCredential(config.surreal.url, config.surreal.credsExplicit === true, config.surreal.pass)");
        const store = text.indexOf("new SurrealStore(config.surreal)");
        expect(guard, f.join("/")).toBeGreaterThan(0);
        expect(store, f.join("/")).toBeGreaterThan(guard);
        // nothing between the guard and the store construction can skip the guard
        expect(text.slice(guard, store)).not.toMatch(/\belse\b|LAQRUMCODE_SKIP_BOOTSTRAP/);
        expect(text.slice(0, guard).lastIndexOf("LAQRUMCODE_SKIP_BOOTSTRAP=1")).toBeGreaterThan(0); // the guard sits after the skip branch
      }
    });
  });
});

describe("LAQ-SEC-018: behaviour of the built entry point and the scripts' credential resolver", () => {
  const built = existsSync(join(REPO, "dist", "mcp-server.js"));

  it.runIf(built)("the MCP entry point exits rather than send a default credential to a remote database, even with bootstrap skipped", async () => {
    const { spawnSync } = await import("node:child_process");
    const home = tmp("laq-home-");
    const run = (extra: Record<string, string>) => spawnSync(process.execPath, [join(REPO, "dist", "mcp-server.js")], {
      env: { PATH: process.env.PATH ?? "", HOME: home, USERPROFILE: home, LAQRUMCODE_SKIP_BOOTSTRAP: "1", LAQRUMCODE_UI: "0", SURREAL_URL: "ws://203.0.113.9:8000/rpc", ...extra },
      encoding: "utf8", timeout: 20_000, input: "",
    });
    const refused = run({});
    expect(refused.status).not.toBe(0);
    expect(`${refused.stderr}${refused.stdout}`).toMatch(/not on this machine/);
    // half-set credentials still mean the default password → still refused
    const half = run({ SURREAL_USER: "someone" });
    expect(`${half.stderr}${half.stdout}`).toMatch(/not on this machine/);
  }, 60_000);

  it("the standalone scripts apply the same rule", async () => {
    const { spawnSync } = await import("node:child_process");
    const home = tmp("laq-home-");
    mkdirSync(join(home, ".laqrumcode"), { recursive: true });
    writeFileSync(join(home, ".laqrumcode", "surreal-cred.json"), JSON.stringify({ user: "laqrum_1", pass: "LOCAL-SECRET-VALUE" }), { mode: 0o600 });
    const probe = `import { resolveScriptCred } from ${JSON.stringify(pathToFileURL(join(REPO, "scripts", "surreal-cred.mjs")).href)}; const c = resolveScriptCred(); console.log("RESOLVED " + c.source + " " + c.user);`;
    const run = (extra: Record<string, string>) => spawnSync(process.execPath, ["--input-type=module", "-e", probe], {
      env: { PATH: process.env.PATH ?? "", HOME: home, USERPROFILE: home, ...extra }, encoding: "utf8", timeout: 20_000,
    });
    const remote = run({ SURREAL_URL: "ws://203.0.113.9:8000/rpc" });
    expect(remote.status).toBe(2);
    expect(remote.stdout).not.toMatch(/RESOLVED/);
    expect(`${remote.stdout}${remote.stderr}`).not.toContain("LOCAL-SECRET-VALUE");
    expect(run({ SURREAL_URL: "ws://203.0.113.9:8000/rpc", SURREAL_USER: "u" }).status).toBe(2);
    expect(run({ SURREAL_URL: "ws://203.0.113.9:8000/rpc", SURREAL_USER: "u", SURREAL_PASS: "p" }).stdout).toMatch(/RESOLVED env u/);
    expect(run({ SURREAL_URL: "ws://127.0.0.1:8000/rpc" }).stdout).toMatch(/RESOLVED .*surreal-cred\.json laqrum_1/);
    expect(run({}).stdout).toMatch(/RESOLVED .*surreal-cred\.json laqrum_1/);
  }, 60_000);
});

// ── 020 ──────────────────────────────────────────────────────────────────────
describe("LAQ-SEC-020: web UI listener", () => {
  it("is bounded: connection cap, header/request/keep-alive deadlines, and a persistent error handler", () => {
    const srv = createServer(() => {});
    applyUiConnectionPolicy(srv);
    expect(srv.maxConnections).toBe(UI_MAX_CONNECTIONS);
    expect(UI_MAX_CONNECTIONS).toBeGreaterThan(0);
    expect(UI_MAX_CONNECTIONS).toBeLessThanOrEqual(1024);
    expect(srv.headersTimeout).toBeGreaterThan(0);
    expect(srv.headersTimeout).toBeLessThanOrEqual(15_000);
    expect(srv.requestTimeout).toBeGreaterThan(0);
    expect(srv.requestTimeout).toBeLessThanOrEqual(60_000);
    expect(srv.keepAliveTimeout).toBeLessThanOrEqual(10_000);
    expect(srv.listenerCount("error")).toBeGreaterThanOrEqual(1);
    // an accept-time error must be swallowed, not crash the shared daemon
    expect(() => srv.emit("error", Object.assign(new Error("too many open files"), { code: "EMFILE" }))).not.toThrow();
    expect(src("src", "ui-server.ts")).toMatch(/applyUiConnectionPolicy\(srv\);/);
  });

  it("a slow client is cut off and an oversized body is dropped (real socket)", async () => {
    const { connect } = await import("node:net");
    const srv = createServer({ maxHeaderSize: 16 * 1024 }, uiRequestHandler({} as any, "m".repeat(64)));
    applyUiConnectionPolicy(srv);
    srv.headersTimeout = 300; // shorten the deadline for the test; the policy value is asserted above
    (srv as any).connectionsCheckingInterval = 100;
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    const port = (srv.address() as any).port;
    try {
      // 1. never finishes its headers → the server closes it
      const closedAfter = await new Promise<number>((res) => {
        const t0 = Date.now();
        const s = connect(port, "127.0.0.1", () => s.write("GET /ui/ HTTP/1.1\r\nHost: x\r\nX-Slow: "));
        s.on("data", () => {});
        s.on("close", () => res(Date.now() - t0));
        s.on("error", () => {});
        setTimeout(() => { s.destroy(); res(-1); }, 5000);
      });
      expect(closedAfter).toBeGreaterThanOrEqual(0);
      expect(closedAfter).toBeLessThan(4500);
      // 2. a large unauthenticated body is cut off after a token amount. The
      //    client sends EXACTLY its declared 8 MB (so nothing but the cap can
      //    end the connection early) and counts what the server accepted.
      const DECLARED = 8 * 1024 * 1024;
      const sentBeforeClose = await new Promise<number>((res) => {
        let sent = 0;
        const s = connect(port, "127.0.0.1", () => {
          s.write(`POST /ui/mint HTTP/1.1\r\nHost: x\r\nContent-Length: ${DECLARED}\r\n\r\n`);
          const chunk = Buffer.alloc(16 * 1024, 0x61);
          const pump = () => {
            if (s.destroyed || sent >= DECLARED) return;
            sent += chunk.length;
            if (s.write(chunk)) setImmediate(pump); else s.once("drain", pump);
          };
          pump();
        });
        s.on("data", () => {});
        s.on("close", () => res(sent));
        s.on("error", () => {});
        setTimeout(() => { s.destroy(); res(Number.POSITIVE_INFINITY); }, 8000);
      });
      expect(sentBeforeClose).toBeLessThan(2 * 1024 * 1024); // closed long before the declared 8 MB

      // control: the same client against the same handler WITHOUT the policy is allowed to send it all
      const bare = createServer(uiRequestHandler({} as any, "m".repeat(64)));
      await new Promise<void>((r) => bare.listen(0, "127.0.0.1", () => r()));
      try {
        const barePort = (bare.address() as any).port;
        const bareSent = await new Promise<number>((res) => {
          let sent = 0;
          const s = connect(barePort, "127.0.0.1", () => {
            s.write(`POST /ui/mint HTTP/1.1\r\nHost: x\r\nContent-Length: ${DECLARED}\r\n\r\n`);
            const chunk = Buffer.alloc(16 * 1024, 0x61);
            const pump = () => {
              if (s.destroyed) return;
              if (sent >= DECLARED) { res(sent); s.destroy(); return; }
              sent += chunk.length;
              if (s.write(chunk)) setImmediate(pump); else s.once("drain", pump);
            };
            pump();
          });
          s.on("data", () => {});
          s.on("close", () => res(sent));
          s.on("error", () => {});
          setTimeout(() => { s.destroy(); res(-1); }, 8000);
        });
        expect(bareSent).toBeGreaterThanOrEqual(DECLARED);
      } finally {
        await new Promise<void>((r) => { bare.closeAllConnections(); bare.close(() => r()); });
      }
    } finally {
      await new Promise<void>((r) => { srv.closeAllConnections(); srv.close(() => r()); });
    }
  }, 30_000);

  it("the master token is proven, never presented: Bearer <master> opens neither the API nor mint", async () => {
    const MASTER = "f".repeat(64);
    const handler = uiRequestHandler({} as any, MASTER);
    const drive = (req: { url: string; method?: string; headers?: Record<string, string> }) => {
      const cap = { status: 0, body: "", headers: {} as Record<string, any> };
      let done!: () => void;
      const finished = new Promise<void>((r) => { done = r; });
      const res: any = {
        writeHead(s: number, h?: Record<string, any>) { cap.status = s; Object.assign(cap.headers, h ?? {}); },
        end(b?: any) { cap.body = b ? b.toString() : ""; done(); },
      };
      handler({ url: req.url, method: req.method ?? "GET", headers: { host: "127.0.0.1", ...(req.headers ?? {}) } } as any, res);
      return { cap, finished };
    };
    const api = drive({ url: "/api/ui/dashboard", headers: { authorization: `Bearer ${MASTER}` } });
    await api.finished;
    expect(api.cap.status).toBe(401);
    const mintBearer = drive({ url: "/ui/mint", method: "POST", headers: { authorization: `Bearer ${MASTER}` } });
    await mintBearer.finished;
    expect(mintBearer.cap.status).toBe(401);
    // the proof-of-possession path still works and answers with a proof of its own
    const cn = newNonce();
    const mint = drive({ url: "/ui/mint", method: "POST", headers: { authorization: formatHmacAuth(cn, proofHex(MASTER, PROOF_LABEL.uiMintRequest, cn)) } });
    await mint.finished;
    expect(mint.cap.status).toBe(200);
    const body = JSON.parse(mint.cap.body);
    expect(body.proof).toBe(proofHex(MASTER, PROOF_LABEL.uiMintResponse, cn, body.nonce));
    expect(mint.cap.body).not.toContain(MASTER);
    const auth = drive({ url: `/ui/auth?nonce=${body.nonce}` });
    await auth.finished;
    const session = /#s=([0-9a-f]{64})$/.exec(String(auth.cap.headers.location))?.[1] ?? "";
    expect(session).toMatch(/^[0-9a-f]{64}$/);
    const ok = drive({ url: "/api/ui/nope", headers: { authorization: `Bearer ${session}` } });
    await ok.finished;
    expect(ok.cap.status).toBe(404); // authenticated → reaches the router
    expect(src("src", "ui-server.ts")).not.toMatch(/return "master"/);
  });
});

// ── 017 ──────────────────────────────────────────────────────────────────────
describe("LAQ-SEC-017: workspace migration needs the operator's approval", () => {
  const posix = process.platform !== "win32";

  it("an approval is single-use, private, short-lived and bound to one directory", () => {
    const cache = tmp("laq-appr-");
    const proj = tmp("laq-proj-");
    const other = tmp("laq-other-");
    expect(consumeMigrateApproval(cache, proj)).toEqual({ approved: false, reason: "none" });

    const rec = writeMigrateApproval(cache, proj, 1_000_000);
    expect(rec.expires_at).toBe(1_000_000 + MIGRATE_APPROVAL_TTL_MS);
    if (posix) expect(statSync(migrateApprovalPath(cache)).mode & 0o777).toBe(0o600);
    // wrong directory: refused, and the approval is left for the right one
    expect(consumeMigrateApproval(cache, other, 1_000_001)).toEqual({ approved: false, reason: "other_directory" });
    expect(consumeMigrateApproval(cache, proj, 1_000_002)).toEqual({ approved: true });
    // single use
    expect(existsSync(migrateApprovalPath(cache))).toBe(false);
    expect(consumeMigrateApproval(cache, proj, 1_000_003)).toEqual({ approved: false, reason: "none" });

    // expired
    writeMigrateApproval(cache, proj, 1_000_000);
    expect(consumeMigrateApproval(cache, proj, 1_000_000 + MIGRATE_APPROVAL_TTL_MS)).toEqual({ approved: false, reason: "expired" });
    expect(existsSync(migrateApprovalPath(cache))).toBe(false);

    // a hand-written far-future expiry is not something the approver produces
    writeFileSync(migrateApprovalPath(cache), JSON.stringify({ dir: proj, expires_at: 9_999_999_999_999 }), { mode: 0o600 });
    expect(consumeMigrateApproval(cache, proj, 1_000_000)).toEqual({ approved: false, reason: "expired" });

    // malformed
    for (const junk of ["", "not json", "[]", '{"dir":1,"expires_at":2}', '{"dir":"/x"}', "null"]) {
      writeFileSync(migrateApprovalPath(cache), junk, { mode: 0o600 });
      expect(consumeMigrateApproval(cache, proj, 1_000_000), junk).toEqual({ approved: false, reason: "malformed" });
      expect(existsSync(migrateApprovalPath(cache))).toBe(false);
    }
  });

  it.runIf(posix)("a link, or a file other users can touch, is never trusted", () => {
    const cache = tmp("laq-appr-");
    const proj = tmp("laq-proj-");
    const elsewhere = join(tmp("laq-else-"), "a.json");
    writeFileSync(elsewhere, JSON.stringify({ dir: proj, expires_at: Date.now() + 60_000 }), { mode: 0o600 });
    symlinkSync(elsewhere, migrateApprovalPath(cache));
    expect(consumeMigrateApproval(cache, proj)).toEqual({ approved: false, reason: "untrusted_file" });
    expect(existsSync(elsewhere)).toBe(true); // the link was removed, never followed

    writeFileSync(migrateApprovalPath(cache), JSON.stringify({ dir: proj, expires_at: Date.now() + 60_000 }));
    chmodSync(migrateApprovalPath(cache), 0o644);
    expect(consumeMigrateApproval(cache, proj)).toEqual({ approved: false, reason: "untrusted_file" });
    chmodSync(cache, 0o700);
  });

  it("an approval names the real path, so a link to another directory does not transfer it", () => {
    const cache = tmp("laq-appr-");
    const proj = tmp("laq-proj-");
    if (posix) {
      const link = join(tmp("laq-link-"), "alias");
      symlinkSync(proj, link);
      writeMigrateApproval(cache, link);
      expect(consumeMigrateApproval(cache, proj)).toEqual({ approved: true }); // same real directory
    }
    expect(() => writeMigrateApproval(cache, join(proj, "does-not-exist"))).toThrow();
  });

  it("a directory or FIFO left at the approval path neither hangs nor permanently disables approval", async () => {
    const cache = tmp("laq-appr-");
    const proj = tmp("laq-proj-");
    mkdirSync(join(migrateApprovalPath(cache), "nested"), { recursive: true });
    expect(consumeMigrateApproval(cache, proj).approved).toBe(false);
    expect(existsSync(migrateApprovalPath(cache))).toBe(false); // cleared, not left to block the next approval
    mkdirSync(migrateApprovalPath(cache));
    writeMigrateApproval(cache, proj);
    expect(consumeMigrateApproval(cache, proj)).toEqual({ approved: true });
    if (posix) {
      const { execFileSync } = await import("node:child_process");
      execFileSync("mkfifo", [migrateApprovalPath(cache)]);
      const t0 = Date.now();
      expect(consumeMigrateApproval(cache, proj)).toEqual({ approved: false, reason: "untrusted_file" });
      expect(Date.now() - t0).toBeLessThan(2000); // a blocking open would hang here forever
    }
  });

  it("the printed approval command is safe to paste whatever the directory is called", async () => {
    const { execFileSync } = await import("node:child_process");
    for (const nasty of ["pr$(touch PWNED)oj", "a`touch PWNED`b", `q"uo'te`, "sp ace;touch PWNED", "nl\nx"]) {
      expect(shQuote(nasty).startsWith("'")).toBe(true);
      if (posix) {
        const cwd = tmp("laq-sh-");
        // what the shell actually passes on when the quoted form is pasted
        const out = execFileSync("sh", ["-c", `printf %s ${shQuote(nasty)}`], { cwd, encoding: "utf8" });
        expect(out, nasty).toBe(nasty);
        expect(readdirSync(cwd), nasty).toEqual([]);
      }
    }
    const cache = tmp("laq-appr-");
    const parent = tmp("laq-proj-");
    const proj = join(parent, "pr$(touch PWNED)oj");
    mkdirSync(proj);
    writeFileSync(join(proj, "MEMORY.md"), "# m\n");
    const { state } = makeState(cache);
    const text = (await createIntrospectToolDef(state, { sessionId: "s", cwd: proj, projectId: "" } as any).execute("t", { action: "migrate" })).content[0]!.text;
    const line = text.split(/\r?\n/).find((l) => l.includes("approve-workspace-migrate.mjs"))!;
    expect(line).toContain(`'${proj}'`);
    expect(line).not.toContain(`"${proj}"`);
  });

  function makeState(cacheDir: string, opts: { marker?: boolean } = {}) {
    const calls: string[] = [];
    const store = {
      isAvailable: () => true,
      queryFirst: async (sql: string) => { calls.push(sql); return opts.marker && /migration-marker/.test(sql) ? [{ id: "artifact:m" }] : []; },
      queryExec: async (sql: string) => { calls.push(sql); },
      queryBatch: async () => [],
    };
    const state: any = { store, embeddings: { isAvailable: () => false }, config: { paths: { cacheDir } } };
    return { state, calls };
  }

  it("without an approval the tool only previews: no file moves, no write to the database", async () => {
    const cache = tmp("laq-appr-");
    const proj = tmp("laq-proj-");
    writeFileSync(join(proj, "MEMORY.md"), "# notes\n\nsome project memory\n");
    writeFileSync(join(proj, "TOOLS.md"), "# tools\n");
    writeFileSync(join(proj, "README.md"), "not an OpenClaw file\n");
    mkdirSync(join(proj, "memory"));
    writeFileSync(join(proj, "memory", "2026-01-01.md"), "daily\n");
    const { state, calls } = makeState(cache);
    const tool = createIntrospectToolDef(state, { sessionId: "s", cwd: proj, projectId: "project:p1" } as any);
    const before = readdirSync(proj).sort();

    const out = await tool.execute("t", { action: "migrate" });
    const text = out.content[0]!.text;
    expect(text).toMatch(/PREVIEW \(nothing was read into memory, nothing was moved\)/);
    expect(text).toContain("MEMORY.md");
    expect(text).toContain("TOOLS.md");
    expect(text).not.toContain("README.md");
    expect(text).toContain(`node '${join(REPO, "scripts", "approve-workspace-migrate.mjs")}' '${proj}' --cache-dir '${cache}'`);
    expect(text).not.toContain("CLAUDE_PLUGIN_ROOT"); // unset in a user's own terminal
    expect(text).not.toContain("some project memory"); // names only, never content
    expect((out.details as any).preview).toBe(true);
    expect(readdirSync(proj).sort()).toEqual(before);
    expect(existsSync(join(proj, ".laqrumbrain-archive"))).toBe(false);
    expect(calls.some((q) => /\b(CREATE|UPDATE|UPSERT|DELETE|RELATE|INSERT)\b/.test(q))).toBe(false);

    // asking again changes nothing — there is no "second call confirms"
    const again = await tool.execute("t", { action: "migrate" });
    expect(again.content[0]!.text).toMatch(/PREVIEW/);
    expect(readdirSync(proj).sort()).toEqual(before);
  });

  it("an approval for a different directory does not unlock this one; the right one is consumed by the run", async () => {
    const cache = tmp("laq-appr-");
    const proj = tmp("laq-proj-");
    const other = tmp("laq-other-");
    writeFileSync(join(proj, "MEMORY.md"), "# notes\n");
    const { state } = makeState(cache, { marker: true }); // "already migrated" → the real migration returns early, touching nothing
    const tool = createIntrospectToolDef(state, { sessionId: "s", cwd: proj, projectId: "project:p1" } as any);

    writeMigrateApproval(cache, other);
    expect((await tool.execute("t", { action: "migrate" })).content[0]!.text).toMatch(/PREVIEW/);
    expect((await tool.execute("t", { action: "migrate" })).content[0]!.text).toMatch(/other_directory/);

    writeMigrateApproval(cache, proj);
    const ran = await tool.execute("t", { action: "migrate" });
    expect(ran.content[0]!.text).toMatch(/WORKSPACE MIGRATION REPORT/);
    expect(ran.content[0]!.text).toMatch(/already migrated/);
    expect(existsSync(migrateApprovalPath(cache))).toBe(false);
    // and the next call is back to a preview
    expect((await tool.execute("t", { action: "migrate" })).content[0]!.text).toMatch(/PREVIEW/);
  });

  it("migrated memories carry the session's project; the approver is not an MCP tool", () => {
    const wm = src("src", "engine", "workspace-migrate.ts");
    expect(wm).toMatch(/ingestAsMemories\(file\.content, fileType, store, embeddings, opts\.projectId\)/);
    expect(wm).toMatch(/\.\.\.\(projectId \? \{ projectId \} : \{\}\)/);
    expect(src("src", "engine", "tools", "introspect.ts")).toMatch(/migrateWorkspace\(workspaceDir, store, embeddings, \{ projectId \}\)/);
    expect(READ_TOOLS.has("introspect")).toBe(true);
    const defs = src("src", "shared", "tool-defs.ts");
    expect(defs).not.toMatch(/approve[-_]workspace|migrate[-_]approval|approve_migrat/i);
    expect(existsSync(join(REPO, "scripts", "approve-workspace-migrate.mjs"))).toBe(true);
  });
});

// ── 021 ──────────────────────────────────────────────────────────────────────
describe("LAQ-SEC-021: compaction scripts", () => {
  it("never open the store to other users, never put the credential on argv, never build a shell string", async () => {
    const common = await import("../scripts/compact-common.mjs" as string) as any;
    const reset: string[] = common.resetStoreArgs("/stage/fresh store", "65532");
    expect(reset.slice(0, 2)).toEqual(["docker", "run"]);
    expect(reset).toContain("/stage/fresh store:/wipe"); // one argv element, spaces and all
    const script = reset[reset.length - 1]!;
    expect(script).toMatch(/chown 65532:65532 \/wipe && chmod 700 \/wipe/);
    expect(script).toMatch(/^find \/wipe -mindepth 1 -delete;/);
    expect(script).not.toMatch(/777|a\+|o\+/);
    const start: string[] = common.scratchStartArgs({ name: "n", port: 8940, dataDir: "/d", image: "img:v", storePath: "surrealkv:/mydata/x" });
    expect(start.join(" ")).not.toMatch(/--user|--pass|SURREAL_PASS=|SURREAL_USER=/);
    expect(start).toContain("--env-file");
    expect(start).toContain("127.0.0.1:8940:8000"); // loopback only
    expect(() => common.storeOwner({ LAQRUMCODE_COMPACT_STORE_UID: "0; rm -rf /" })).toThrow();
    expect(common.storeOwner({})).toBe("65532");
    expect(common.storeOwner({ LAQRUMCODE_COMPACT_STORE_UID: "1001" })).toBe("1001");
    expect(() => common.startScratch({ name: "n", port: 1, dataDir: "/d", image: "i", storePath: "s", user: "u", pass: "a\nSURREAL_CAPS_ALLOW_ALL=true", stageDir: "/nonexistent" })).toThrow(/line break/);
    expect(common.DEFAULT_STAGE).not.toMatch(/^\/mnt\//);

    for (const f of ["compact-store.mjs", "compact-cutover.mjs", "compact-common.mjs"]) {
      const code = src("scripts", f).split(/\r?\n/).filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n");
      expect(code, f).not.toMatch(/chmod 777/);
      expect(code, f).not.toMatch(/--pass\b/);
      expect(code, f).not.toMatch(/\bexecSync\b/);
      expect(code, f).not.toMatch(/\/mnt\/money/);
    }
    for (const f of ["compact-store.mjs", "compact-cutover.mjs"]) {
      const text = src("scripts", f);
      expect(text, f).toMatch(/resetStoreDir\(/);
      expect(text, f).toMatch(/privateDir\(STAGE\)/);
    }
    expect(src("scripts", "compact-store.mjs").match(/createWriteStream\([^)]*\)/g)!.every((c) => /mode: 0o600/.test(c))).toBe(true);
  });

  it.runIf(process.platform !== "win32")("privateDir creates and tightens to 0700", async () => {
    const common = await import("../scripts/compact-common.mjs" as string) as any;
    const d = join(tmp("laq-stage-"), "stage");
    common.privateDir(d);
    expect(statSync(d).mode & 0o777).toBe(0o700);
    chmodSync(d, 0o777);
    common.privateDir(d);
    expect(statSync(d).mode & 0o777).toBe(0o700);
  });
});

// ── 022 ──────────────────────────────────────────────────────────────────────
describe("LAQ-SEC-022: release pipeline", () => {
  const wf = readFileSync(join(REPO, ".github", "workflows", "build-release.yml"), "utf8");

  it("every action is pinned to a full commit id", () => {
    const uses = [...wf.matchAll(/^\s*(?:-\s*)?uses:\s*(\S+)/gm)].map((m) => m[1]!);
    expect(uses.length).toBeGreaterThanOrEqual(6);
    for (const u of uses) expect(u, u).toMatch(/^[\w.-]+\/[\w.-]+(?:\/[\w./-]+)?@[0-9a-f]{40}$/);
  });

  it("the binary-injection tool comes from the lockfile, not from the registry at release time", () => {
    const active = wf.split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).join("\n");
    expect(active).toMatch(/npx --no-install postject /);
    expect(active).not.toMatch(/npx postject/);
    const pkg = JSON.parse(src("package.json"));
    expect(pkg.devDependencies.postject).toMatch(/^\d+\.\d+\.\d+(?:-[\w.]+)?$/); // exact, no range
    const lock = JSON.parse(src("package-lock.json"));
    expect(lock.packages["node_modules/postject"].version).toBe(pkg.devDependencies.postject);
    expect(lock.packages["node_modules/postject"].integrity).toMatch(/^sha512-/);
    expect(wf).toMatch(/npm ci --ignore-scripts/);
  });

  it("releases ship digests and a provenance attestation; checkouts keep no credential", () => {
    expect(wf).toMatch(/sha256sum laqrumcode-\* > SHA256SUMS/);
    expect(wf).toMatch(/actions\/attest-build-provenance@[0-9a-f]{40}/);
    expect(wf).toMatch(/id-token: write/);
    expect(wf).toMatch(/attestations: write/);
    expect(wf.match(/persist-credentials: false/g)?.length).toBe(wf.match(/actions\/checkout@/g)?.length);
    // the workflow-wide default stays read-only
    expect(wf).toMatch(/^permissions:\n  contents: read/m);
  });

  it("only a version tag reaches the release job; other triggers stop after the build", () => {
    // 0.9.3 added a manual trigger and ci/* branch pushes so the suite can run
    // on every platform before a tag exists. Neither may publish a release.
    const lf = wf.replace(/\r\n/g, "\n");
    // The whole `on:` block, to its end: these three triggers and no other
    // (no pull_request, schedule, workflow_run or issue_comment after them).
    const on = /^on:\n((?:(?:  .*)?\n)*)/m.exec(lf)![1]!.replace(/\n+$/, "\n");
    expect(on).toBe('  push:\n    tags:\n      - "v*"\n    branches:\n      - "ci/**"\n  workflow_dispatch:\n');
    expect(lf).not.toMatch(/pull_request/); // a fork's code must not run with this workflow
    // Workflow-wide permissions: read the contents, nothing else (no id-token).
    const perms = /^permissions:\n((?:  .*\n)*)/m.exec(lf)![1]!;
    expect(perms).toBe("  contents: read\n");
    const release = lf.slice(lf.indexOf("\n  release:\n"));
    expect(release.length).toBeGreaterThan(100);
    // A pushed version tag, and only that: a manual run started on a tag has
    // the same ref and would republish the release.
    expect(release).toMatch(/^    needs: build\n(?:    #[^\n]*\n)*    if: github\.event_name == 'push' && startsWith\(github\.ref, 'refs\/tags\/v'\)\n/m);
    expect(release.match(/^    if: /gm)?.length).toBe(1);
    // the build job holds no write permission of its own
    const build = lf.slice(lf.indexOf("\n  build:\n"), lf.indexOf("\n  release:\n"));
    expect(build).not.toMatch(/permissions:/);
  });

  it("the unauthenticated legacy bash proxy no longer ships", () => {
    expect(existsSync(join(REPO, "hooks", "scripts", "hook-proxy.sh"))).toBe(false);
    expect(src("hooks", "hooks.json")).not.toMatch(/hook-proxy\.sh/);
  });
});
