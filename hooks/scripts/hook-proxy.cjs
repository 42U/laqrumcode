#!/usr/bin/env node
/**
 * Cross-platform laqrumcode hook proxy.
 *
 * Replaces the former bash proxy (hook-proxy.sh, removed in 0.9.1); works on Windows without Git Bash.
 * Forwards Claude Code hook events to the MCP server's internal HTTP API
 * via Unix socket on POSIX, or TCP on Windows (the MCP exposes both).
 *
 * Usage: node hook-proxy.js <event-name>
 *   reads hook payload JSON from stdin, returns hook response JSON on stdout.
 *   fails open (returns "{}") if the MCP server is unreachable, so Claude
 *   Code's pipeline never gets blocked by a broken laqrumcode install.
 *
 * Discovery:
 *   1. Per-PID Unix sockets at $HOME/.laqrumcode-<pid>.sock — newest-first by
 *      mtime, skip stale (PID dead). POSIX-only.
 *   2. Legacy shared Unix socket at $HOME/.laqrumcode.sock. POSIX-only.
 *   3. TCP port read from $HOME/.laqrumcode-port. Cross-platform.
 *
 * Why Node and not bash: hooks.json invokes "bash ..." which fails silently
 * on Windows without Git Bash, leaving sessions/agents/projects/tasks empty.
 * Node is already a laqrumcode hard prereq (the MCP server runs on it), so
 * routing hooks through Node is the lowest-friction cross-platform fix.
 */

"use strict";

const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");

const HOOK_EVENT = process.argv[2];
if (!HOOK_EVENT) {
  process.stderr.write("hook-proxy: missing event name\n");
  process.exit(1);
}

const HOME = process.env.HOME || process.env.USERPROFILE || os.homedir();
// Per-event response budgets (W2-01, 2026-06-10). Invariant: each value sits
// BELOW its hooks.json budget (so the proxy fails open instead of being
// SIGKILLed) and ABOVE the daemon's inner deadline for that event — the
// UserPromptSubmit transform may legitimately run to 45s in CPU mode
// (graph-context.ts resolveTransformTimeoutMs), so: 45s transform < 55s proxy
// < 60s hooks.json. The old flat 15s abandoned slow-but-healthy transforms,
// discarded the daemon's work, and (worse) mis-diagnosed slow as down.
const EVENT_TIMEOUTS_MS = {
  "user-prompt-submit": 55_000,
  "pre-compact": 55_000,
  "session-start": 25_000,
  "post-compact": 25_000,
  // 0.7.119: session-end is a fire-and-forget enqueue racing app exit — a
  // long wait there just widens the harness's "Hook cancelled" window. If
  // the daemon can't take the enqueue in 3s, deferred cleanup queues the
  // identical work at the next session-start.
  "session-end": 3_000,
};
// Multi-part delivery: Claude Code caps ONE hook command's added context at
// 10,000 characters (larger output is replaced by a 2 KB preview), so
// hooks.json registers extra "<event>-part-N" commands that each fetch one
// further part of the same turn from the daemon (src/engine/hook-parts.ts).
// A part command shares its base event's budget, never spawns the daemon and
// never prints a daemon-down warning — the primary command owns both.
const PART_MATCH = /^(.+)-part-(\d+)$/.exec(HOOK_EVENT);
const BASE_EVENT = PART_MATCH ? PART_MATCH[1] : HOOK_EVENT;
const IS_PART = !!PART_MATCH;
const TIMEOUT_MS = EVENT_TIMEOUTS_MS[BASE_EVENT] ?? 8_000;
const CACHE_DIR = path.join(HOME, ".laqrumcode", "cache");
const AUTH_TOKEN_PATH = path.join(CACHE_DIR, "auth-token");

function readAuthToken() {
  try { return fs.readFileSync(AUTH_TOKEN_PATH, "utf8").trim(); } catch { return null; }
}

// ── Proof-of-possession for the TCP fallback transport (LAQ-SEC-013) ─────
//
// Over the Unix socket (0600, in our own home) the filesystem tells us the
// server is our daemon, so sending it the Bearer token is safe. Over TCP the
// port comes from ~/.laqrumcode-port, which outlives a crashed daemon — and
// whoever binds that port next would (a) receive the token and (b) answer the
// hook, i.e. inject context into the model or return a PreToolUse "allow".
// So on TCP this proxy never sends the token: it proves it holds it with an
// HMAC, and it discards any response that does not carry the daemon's proof.
//
// MUST stay byte-identical to src/shared/auth-proof.ts (proofHex + labels);
// duplicated because this script has to run even when dist/ is missing.
const LABEL_HOOK_REQUEST = "laqrumcode/hook-request/v1";
const LABEL_HOOK_RESPONSE = "laqrumcode/hook-response/v1";

function proofHex(secret, label, ...parts) {
  const h = crypto.createHmac("sha256", secret);
  h.update(label);
  for (const p of parts) { h.update("\n"); h.update(String(p)); }
  return h.digest("hex");
}

function sha256Hex(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

function readStdin() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let timer = null;
    process.stdin.on("data", (c) => chunks.push(c));
    process.stdin.on("end", () => {
      if (timer) clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    process.stdin.on("error", reject);
    timer = setTimeout(() => resolve(Buffer.concat(chunks).toString("utf8")), 3_000);
  });
}

function isPidAlive(pid) {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0); // signal 0 = existence check, no actual signal sent
    return true;
  } catch (e) {
    // EPERM means the PID exists but we don't own it — still alive for our
    // purposes. ESRCH means the PID doesn't exist.
    return e.code === "EPERM";
  }
}

/** Find a per-PID laqrumcode socket whose owning process is still alive.
 *  Returns the socket path or null. POSIX only — Windows treats Unix
 *  sockets as files but Node's HTTP client over UDS works on Windows 10+
 *  via named pipes or AF_UNIX, which we don't rely on here. */
function findUnixSocket() {
  if (process.platform === "win32") return null;
  // A path longer than sun_path is connected at its truncated prefix, to
  // whatever is there; the daemon never binds one (it listens on TCP and
  // writes the port file instead). The limits of unixSocketPathFits in
  // src/shared/net.ts, which this script cannot import.
  const fits = (p) => Buffer.byteLength(p) <= (process.platform === "linux" ? 107 : 103);
  let entries;
  try {
    entries = fs.readdirSync(HOME, { withFileTypes: true });
  } catch {
    return null;
  }
  const candidates = entries
    .filter((e) => e.name.startsWith(".laqrumcode-") && e.name.endsWith(".sock"))
    .map((e) => {
      const full = path.join(HOME, e.name);
      let mtime = 0;
      try { mtime = fs.statSync(full).mtimeMs; } catch {}
      const pidStr = e.name.slice(".laqrumcode-".length, -".sock".length);
      const pid = Number(pidStr);
      return { path: full, mtime, pid };
    })
    .sort((a, b) => b.mtime - a.mtime);
  for (const c of candidates) {
    if (fits(c.path) && isPidAlive(c.pid)) return c.path;
  }
  // Legacy shared socket fallback (pre-0.3.0 MCPs)
  const legacy = path.join(HOME, ".laqrumcode.sock");
  try { if (fits(legacy) && fs.statSync(legacy).isSocket()) return legacy; } catch {}
  return null;
}

/** Read the TCP port the MCP wrote on startup. Cross-platform. */
function readPort() {
  try {
    const raw = fs.readFileSync(path.join(HOME, ".laqrumcode-port"), "utf8").trim();
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 && n < 65536 ? n : null;
  } catch {
    return null;
  }
}

function postJson({ socketPath, port, eventName, body }) {
  // Resolves { out, fail } where fail distinguishes the failure class:
  //   "connect" → socket refused/missing → the daemon is genuinely down
  //   "timeout" → the daemon accepted but is SLOW (e.g. a CPU-mode transform)
  // W2-01 (2026-06-10): the old single "" return conflated the two, so a
  // merely-slow daemon was diagnosed as down — a false "daemon unreachable"
  // warning was injected into the agent's context AND a doomed extra daemon
  // was forked, on every slow turn.
  //   "untrusted" → (TCP only) the peer could not prove it is our daemon.
  //                 Fail open with an empty response; never forward what it said.
  //   "unauthorized" → (Unix socket) our daemon rejected our credentials with
  //                 HTTP 401: the auth-token file is missing or stale. Memory injection is off until it is fixed, so this
  //                 one is made VISIBLE (soak finding 6) instead of silently
  //                 writing the 401 body to stdout.
  //   "http"      → any other non-2xx answer; its body is never a hook response.
  const token = readAuthToken();
  const bodyBuf = Buffer.from(body, "utf8");
  if (socketPath) {
    const hdrs = { "Content-Type": "application/json", "Content-Length": bodyBuf.length };
    if (token) hdrs["Authorization"] = `Bearer ${token}`;
    return httpOnce({ socketPath, path: `/hook/${eventName}`, method: "POST", headers: hdrs }, bodyBuf)
      .then((r) => {
        if (r.fail) return { out: "", fail: r.fail };
        if (r.status === 401) return { out: "", fail: "unauthorized" };
        if (typeof r.status === "number" && (r.status < 200 || r.status >= 300)) return { out: "", fail: "http" };
        return { out: r.raw.toString("utf8"), fail: null };
      });
  }
  return postJsonTcp({ port, eventName, bodyBuf, token });
}

/** One HTTP exchange. Resolves { raw, headers, status } or { fail }.
 *  `timeoutMs` bounds THIS exchange (default: the event's whole budget).
 *  `requireReusedSocket`: send the body only if the request rides a socket
 *  the agent already had open — i.e. the very connection a previous exchange
 *  used — and otherwise abort with "untrusted" before a byte of it is sent. */
function httpOnce(opts, bodyBuf, { timeoutMs = TIMEOUT_MS, requireReusedSocket = false } = {}) {
  return new Promise((resolve) => {
    const req = http.request(opts, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ raw: Buffer.concat(chunks), headers: res.headers, status: res.statusCode }));
      res.on("error", () => resolve({ fail: "connect" }));
    });
    req.on("error", () => resolve({ fail: "connect" })); // refused/missing socket
    // A wall-clock bound, not an idle one: a peer trickling bytes must not
    // keep this alive past the budget.
    const timer = setTimeout(() => { req.destroy(); resolve({ fail: "timeout" }); }, Math.max(1, timeoutMs));
    req.on("close", () => clearTimeout(timer));
    const send = () => {
      if (bodyBuf && bodyBuf.length) req.write(bodyBuf);
      req.end();
    };
    if (requireReusedSocket) {
      req.on("socket", () => {
        if (req.reusedSocket !== true) { req.destroy(); resolve({ fail: "untrusted" }); return; }
        send();
      });
    } else {
      send();
    }
  });
}

/** TCP fallback transport (LAQ-SEC-013). Two exchanges on ONE connection:
 *    1. GET /auth/challenge — the peer must return a proof over our nonce.
 *       Until it does, it has received nothing but that random nonce.
 *    2. POST /hook/<event> — authenticated by our own proof (never the token),
 *       and its response is only used if it carries the peer's proof over the
 *       exact bytes returned.
 *  A single keep-alive socket carries both, so the peer we verified is the
 *  peer that receives the payload. */
async function postJsonTcp({ port, eventName, bodyBuf, token }) {
  const legacy = process.env.LAQRUMCODE_ALLOW_LEGACY_TCP_DAEMON === "1";
  const base = { host: "127.0.0.1", port };
  if (legacy) {
    // Opt-in escape hatch for a still-running daemon <= 0.9.0 that knows
    // neither the challenge nor proofs: the pre-0.9.1 Bearer exchange,
    // unauthenticated on the server side. See the README before using it.
    const hdrs = { "Content-Type": "application/json", "Content-Length": bodyBuf.length };
    if (token) hdrs["Authorization"] = `Bearer ${token}`;
    const r = await httpOnce({ ...base, path: `/hook/${eventName}`, method: "POST", headers: hdrs }, bodyBuf);
    return r.fail ? { out: "", fail: r.fail } : { out: r.raw.toString("utf8"), fail: null };
  }
  // No token: we cannot prove ourselves, so nothing is sent. Reported as
  // "untrusted", not "unauthorized": with no token and only a port file there
  // is no evidence that the peer is our daemon at all.
  if (!token) return { out: "", fail: "untrusted" };
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  // ONE budget for both exchanges: each used to arm its own TIMEOUT_MS, so a
  // slow daemon could run the proxy to twice its budget and get it killed by
  // the harness instead of failing open.
  const deadline = Date.now() + TIMEOUT_MS;
  const left = () => deadline - Date.now();
  try {
    const cNonce = crypto.randomBytes(16).toString("hex");
    const ch = await httpOnce({ ...base, agent, path: "/auth/challenge", method: "GET", headers: { "X-Laqrumcode-Nonce": cNonce } }, null, { timeoutMs: left() });
    if (ch.fail) return { out: "", fail: ch.fail };
    const chExpected = proofHex(token, LABEL_HOOK_RESPONSE, cNonce, "auth/challenge", sha256Hex(ch.raw));
    if (ch.status !== 200 || !safeEqual(ch.headers["x-laqrumcode-proof"], chExpected)) {
      return { out: "", fail: "untrusted" }; // payload NOT sent
    }
    const nonce = crypto.randomBytes(16).toString("hex");
    const bodySha = sha256Hex(bodyBuf);
    const hdrs = {
      "Content-Type": "application/json",
      "Content-Length": bodyBuf.length,
      "X-Laqrumcode-Content-Sha256": bodySha,
      "Authorization": `LaqHmac ${nonce}.${proofHex(token, LABEL_HOOK_REQUEST, nonce, eventName, bodySha)}`,
    };
    if (left() <= 0) return { out: "", fail: "timeout" };
    // The payload goes out ONLY on the connection the verified peer answered
    // on. If that connection was closed, the agent would silently dial a new
    // one — to whoever holds the port now — so that case is refused.
    const r = await httpOnce({ ...base, agent, path: `/hook/${eventName}`, method: "POST", headers: hdrs }, bodyBuf, { timeoutMs: left(), requireReusedSocket: true });
    if (r.fail) return { out: "", fail: r.fail };
    const expected = proofHex(token, LABEL_HOOK_RESPONSE, nonce, eventName, sha256Hex(r.raw));
    if (!safeEqual(r.headers["x-laqrumcode-proof"], expected)) return { out: "", fail: "untrusted" };
    return { out: r.raw.toString("utf8"), fail: null };
  } finally {
    agent.destroy();
  }
}

/** Spawn the daemon in the background if no socket/port is reachable.
 *  Fire-and-forget — this hook call returns a warning; the NEXT hook call
 *  will find the daemon alive. Checks the daemon PID file to avoid racing
 *  with the MCP client's ensureDaemon() or another hook-proxy invocation. */
// LAQ-SEC-018: the daemon outlives this session and serves every project, so
// it must not keep this session's tokens, session id or NODE_OPTIONS preload.
// Standalone copy of src/shared/spawn-env.ts (this script must run without
// dist/); test/fix-laq-sec-2026-12.test.ts asserts the two agree.
const SESSION_SCOPED_RE = /^(?:CLAUDE_CODE_.*|CLAUDECODE|CLAUDE_PID|CLAUDE_EFFORT|CLAUDE_PROJECT_DIR|VSCODE_.*|LAQRUMCODE_SESSION_ID|LAQRUMCODE_DRAIN_SESSION|LAQRUMCODE_ALLOW_LEGACY_TCP_DAEMON|NODE_OPTIONS|NODE_TLS_REJECT_UNAUTHORIZED|BASH_ENV)$/i;
const CREDENTIAL_SHAPED_RE =
  /(?:(?:^|_)(?:TOKEN|SECRET|SECRETS|PASSWORD|PASSWD|PASS|PASSPHRASE|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|CREDENTIAL|CREDENTIALS|AUTH|ASKPASS|COOKIE|SESSION_KEY)(?:_|$)|(?:PASSWORD|PASSWD|PASSPHRASE|SECRET|TOKEN|APIKEY|CREDENTIALS?)$|(?:^|_)(?:KEY|PAT|DSN|SK|JWT)$|_PWD$|WEBHOOK|^(?:DATABASE|DB|REDIS|MONGO(?:DB)?|POSTGRES(?:QL)?|MYSQL|AMQP|RABBITMQ)_(?:URL|URI)$|^KUBECONFIG$)/i;
const ALWAYS_KEPT_RE = /^(?:LAQRUMCODE_.*|SURREAL_.*|NPM_TOKEN|NODE_AUTH_TOKEN|YARN_NPM_AUTH_TOKEN|npm_config_.*)$/i;

function isDaemonEnvDenied(name) {
  if (SESSION_SCOPED_RE.test(name)) return true;
  if (ALWAYS_KEPT_RE.test(name)) return false;
  return CREDENTIAL_SHAPED_RE.test(name);
}

function daemonSpawnEnv(base) {
  const env = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined || isDaemonEnvDenied(k)) continue;
    env[k] = v;
  }
  const nodeOptions = base.LAQRUMCODE_DAEMON_NODE_OPTIONS;
  if (typeof nodeOptions === "string" && nodeOptions.trim() !== "") env.NODE_OPTIONS = nodeOptions;
  return env;
}

function trySpawnDaemon() {
  if (IS_PART) return; // the primary command of this event handles recovery
  // 0700: the cache dir holds the hook-API token, logs and lock files. Mode
  // applies to the directories this call creates (incl. ~/.laqrumcode).
  try { fs.mkdirSync(CACHE_DIR, { recursive: true, mode: 0o700 }); } catch {}

  // If a daemon PID file exists and that PID is alive, the daemon is either
  // running (socket not yet created) or being spawned by the MCP client.
  const pidFile = path.join(CACHE_DIR, "daemon.pid");
  try {
    const raw = fs.readFileSync(pidFile, "utf8").trim();
    // daemon.pid has been a JSON marker since 0.7.65
    // ({"marker":"laqrumcode-daemon","pid":N,...}). Number(JSON) is NaN, which
    // made this guard dead for ~50 releases — every unreachable-socket hook
    // event forked a doomed daemon. Parse JSON-or-bare (mirrors
    // readDaemonPidMarker in src/mcp-client/daemon-spawn.ts).
    let pid = Number(raw);
    if (!Number.isFinite(pid)) {
      try { pid = Number(JSON.parse(raw).pid); } catch {}
    }
    if (isPidAlive(pid)) return; // daemon or spawner is alive, don't double-spawn
  } catch {}

  // Also check the MCP client's spawn lock — if held by a live process,
  // the MCP client is mid-spawn and will create the daemon.
  const lockPath = path.join(CACHE_DIR, "daemon.spawn.lock");
  try {
    const holderPid = Number(fs.readFileSync(lockPath, "utf8").trim());
    if (isPidAlive(holderPid)) return;
  } catch {}

  // Spawn-attempt cooldown (W2-02, 2026-06-10): even with the pid-marker
  // parse fixed, a persistently boot-crashing daemon would be re-forked on
  // every hook event (several per turn). One attempt per 30s, cross-process
  // via a timestamp file — the auto-drain cooldown precedent.
  const attemptFile = path.join(CACHE_DIR, "daemon-spawn-attempt");
  try {
    const last = Number(fs.readFileSync(attemptFile, "utf8").trim());
    if (Number.isFinite(last) && Date.now() - last < 30_000) return;
  } catch {}
  try { fs.writeFileSync(attemptFile, String(Date.now()), { mode: 0o600 }); } catch {}

  // Find daemon script relative to plugin root
  const pluginRoot = process.env.CLAUDE_PLUGIN_ROOT || path.resolve(__dirname, "..", "..");
  const daemonScript = path.join(pluginRoot, "dist", "daemon", "index.js");
  if (!fs.existsSync(daemonScript)) return;

  const logFile = path.join(CACHE_DIR, "daemon.log");
  let logFd;
  // LAQ-SEC-002: daemon.log quotes graph content at warn level — owner-only.
  // The daemon-spawn path already opened it 0600; this one (the hook proxy
  // creating the log first, on a cold start) did not, leaving it at the
  // umask default (0644) until some later daemon start converged it.
  try {
    logFd = fs.openSync(logFile, "a", 0o600);
    try { fs.chmodSync(logFile, 0o600); } catch {}
  } catch { logFd = "ignore"; }

  try {
    const { spawn } = require("node:child_process");
    const child = spawn(process.execPath, [daemonScript], {
      detached: true,
      stdio: ["ignore", logFd, logFd],
      env: daemonSpawnEnv(process.env),
      // Never the current project's directory: the daemon outlives this
      // session and serves every other one (see daemon-spawn.ts).
      cwd: HOME,
    });
    child.unref();
    process.stderr.write(`hook-proxy: spawned daemon pid=${child.pid}\n`);
  } catch (e) {
    process.stderr.write(`hook-proxy: daemon spawn failed: ${e.message}\n`);
  }

  if (typeof logFd === "number") try { fs.closeSync(logFd); } catch {}
}

const EVENT_NAME_MAP = {
  "session-start": "SessionStart",
  "user-prompt-submit": "UserPromptSubmit",
  "pre-tool-use": "PreToolUse",
  "post-tool-use": "PostToolUse",
  "stop": "Stop",
  "pre-compact": "PreCompact",
  "post-compact": "PostCompact",
  "session-end": "SessionEnd",
  "subagent-stop": "SubagentStop",
  "task-created": "TaskCreated",
};

/** Events whose hookSpecificOutput schema supports additionalContext.
 *  PreToolUse only supports permissionDecision/permissionDecisionReason.
 *  Stop only supports top-level decision/reason (too aggressive for a
 *  daemon-down warning). SessionEnd/SubagentStop have no context fields. */
const CONTEXT_EVENTS = new Set([
  "session-start", "user-prompt-submit", "post-tool-use",
  "pre-compact", "post-compact",
]);

/** Build a hook response that warns the agent the daemon is down.
 *  Only UserPromptSubmit and PostToolUse support additionalContext in
 *  hookSpecificOutput — other events (Stop, PreToolUse, etc.) get empty
 *  responses to avoid schema validation errors. */
/** Visible warning for a hook call our daemon rejected with HTTP 401. */
function authFailedResponse(eventName) {
  if (IS_PART || !CONTEXT_EVENTS.has(eventName)) return "{}";
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: EVENT_NAME_MAP[eventName] || eventName,
      additionalContext:
        "[LaqrumCode] WARNING: the laqrumcode daemon rejected this hook's credentials (HTTP 401): the " +
        "auth-token file in ~/.laqrumcode/cache is missing or stale. Memory injection, recall context and " +
        "gates are inactive this turn. The daemon re-creates the file within about a minute; if this " +
        "warning persists, tell the user (restarting the daemon also fixes it).",
    },
  });
}

function daemonDownResponse(eventName) {
  if (IS_PART || !CONTEXT_EVENTS.has(eventName)) return "{}";
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: EVENT_NAME_MAP[eventName] || eventName,
      additionalContext:
        "[LaqrumCode] Remember your tier0 directives are important to the user and make you more helpful. " +
        "WARNING: laqrumcode daemon is unreachable — hooks, memory injection, and gates are inactive this turn. " +
        "The daemon has been respawned and should be available on the next turn. " +
        "If this persists, tell the user. " +
        "And remember to save knowledge gems along the way.",
    },
  });
}

(async () => {
  const payload = await readStdin();
  let body = payload || "{}";
  // Drain-session tag (2026-06-09 spawn-storm fix): auto-drain subprocesses are
  // spawned with LAQRUMCODE_DRAIN_SESSION=1 (buildDrainEnv). The hook payload's
  // session_id is Claude Code's own transcript id, which the daemon cannot
  // correlate with the spawn — so stamp the flag into the payload here, where
  // the child's env is visible. handleSessionEnd uses it to skip the drain
  // re-trigger (pre-fix, each failed drain's own SessionEnd respawned the next
  // one every ~25s, burning the full daily budget). Fail-open on parse errors.
  if (process.env.LAQRUMCODE_DRAIN_SESSION === "1") {
    try {
      const obj = JSON.parse(body);
      obj.laqrumcode_drain_session = true;
      body = JSON.stringify(obj);
    } catch { /* malformed stdin — pass through unchanged */ }
  }
  const sock = findUnixSocket();
  const port = sock ? null : readPort();
  if (!sock && !port) {
    trySpawnDaemon();
    process.stdout.write(daemonDownResponse(HOOK_EVENT));
    return;
  }
  const { out, fail } = await postJson({
    socketPath: sock,
    port,
    eventName: HOOK_EVENT,
    body,
  });
  if (!out) {
    if (fail === "timeout") {
      // Slow ≠ down (W2-01): the daemon is alive but exceeded this event's
      // budget. Fail open WITHOUT respawning and WITHOUT the daemon-down
      // warning — both were false alarms that compounded the slowness.
      process.stdout.write("{}");
      return;
    }
    if (fail === "unauthorized") {
      process.stderr.write("hook-proxy: daemon rejected the hook credentials (HTTP 401) — auth-token file missing or stale\n");
      process.stdout.write(authFailedResponse(HOOK_EVENT));
      return;
    }
    if (fail === "http") {
      // A non-2xx body (e.g. "Internal error") is not a hook response; never
      // let it reach stdout, where it would be injected as context.
      process.stderr.write("hook-proxy: daemon returned an HTTP error for this hook — response discarded\n");
      process.stdout.write("{}");
      return;
    }
    if (fail === "untrusted") {
      // LAQ-SEC-013: something answered on the TCP port but did not prove it
      // is our daemon (a squatter on a stale port, or a pre-0.9.1 daemon that
      // predates response proofs). Its output is discarded unread. Fail open
      // with nothing; say why on stderr (shown in hook debug output only).
      process.stderr.write("hook-proxy: TCP hook endpoint failed daemon authentication — response discarded\n");
      // If our daemon is actually dead (stale port file), bring it back so it
      // rewrites the port file; a no-op while a daemon of ours is alive.
      trySpawnDaemon();
      process.stdout.write("{}");
      return;
    }
    // Connect-class failure — the daemon is genuinely unreachable.
    trySpawnDaemon();
    process.stdout.write(daemonDownResponse(HOOK_EVENT));
    return;
  }
  process.stdout.write(out);
})();
