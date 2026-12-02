#!/usr/bin/env node
/**
 * Open the laqrumcode read-only web UI (GH #15) in the default browser.
 *
 * Reads the daemon's auth token (~/.laqrumcode/cache/auth-token, written by
 * src/http-api.ts), mints a SINGLE-USE 60s nonce over the loopback API
 * (POST /ui/mint, authenticated by an HMAC proof in both directions), and
 * opens /ui/auth?nonce=… which exchanges it for a browser session (handed to
 * the page in the URL fragment, kept in sessionStorage — no cookie) and
 * redirects to the app. The master token never appears in a URL, argv, or browser
 * history (LAQ-SEC-001), and is never sent over the socket at all
 * (LAQ-SEC-011) — only the one-shot nonce travels.
 *
 * Port: imported directly from uiPort() in dist/ui-server.js — the single
 * source of truth the daemon binds with (LAQRUMCODE_UI_PORT override, else the
 * UID-offset default). Loopback only. Never recompute the port here.
 */
import { readFileSync, openSync, writeSync, closeSync, unlinkSync, constants } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { platform, homedir } from "node:os";
// V1: single source of truth for the UI port — the SAME uiPort() the daemon
// binds with (dist/ui-server.js, value-imports only node builtins + the tiny
// logger). Round-9 U1 moved the base 28900→33000 in ui-server.ts but this
// launcher kept a duplicated 28900 literal, so the default-config UI opened on
// the wrong port (and would hand the bearer token to whatever held the stale
// one). Importing the function eliminates the duplication for good.
import { uiPort } from "../dist/ui-server.js";
// LAQ-SEC-011: proof-of-possession helpers shared with the UI server.
import { PROOF_LABEL, formatHmacAuth, newNonce, proofHex, safeEqual } from "../dist/shared/auth-proof.js";

const tokenPath = join(homedir(), ".laqrumcode", "cache", "auth-token");
let token;
try {
  token = readFileSync(tokenPath, "utf8").trim();
} catch {
  console.error(`No auth token at ${tokenPath}.`);
  console.error("The laqrumcode daemon writes it on start — trigger the daemon with any laqrumcode MCP call (e.g. memory_health), then retry.");
  process.exit(1);
}
if (!token) {
  console.error(`Auth token at ${tokenPath} is empty — is the daemon healthy?`);
  process.exit(1);
}

const port = uiPort();

// LAQ-SEC-001: never put the master token in a URL — it would transit the
// opener's argv (world-readable via /proc/*/cmdline on multi-user hosts),
// this terminal, and browser history. Instead mint a SINGLE-USE, 60s nonce
// over the loopback API; the URL then carries only a value that is dead after
// first use.
//
// LAQ-SEC-011: and never SEND the master token to the port either. The UI
// port is derived from the uid, so on a shared host another user can be the
// one listening on it (the daemon skips its UI when the port is taken); a
// Bearer header would hand them the hook-API secret, and we would then open
// a browser at a URL they chose. We prove we hold the token with an HMAC
// instead, and require the server to prove the same over the nonce it mints
// before we trust that nonce.
let nonce;
try {
  const clientNonce = newNonce();
  const resp = await fetch(`http://127.0.0.1:${port}/ui/mint`, {
    method: "POST",
    headers: { authorization: formatHmacAuth(clientNonce, proofHex(token, PROOF_LABEL.uiMintRequest, clientNonce)) },
    signal: AbortSignal.timeout(5000),
  });
  if (resp.status === 401) {
    // Something answered but rejected our proof: a daemon older than this
    // launcher (it only understands the old Bearer exchange), or a daemon
    // started with a different token than the one on disk.
    console.error(`The laqrumcode UI on port ${port} rejected this launcher's credentials (HTTP 401).`);
    console.error("Most likely a laqrumcode daemon older than this launcher is still running — restart it (close your Claude Code sessions so it exits, then make any laqrumcode call), and retry.");
    process.exit(2);
  }
  if (!resp.ok) throw new Error(`mint failed: HTTP ${resp.status}`);
  const body = await resp.json();
  if (typeof body?.nonce !== "string" || !/^[0-9a-f]{16,128}$/.test(body.nonce)) throw new Error("mint returned no nonce");
  if (!safeEqual(body.proof, proofHex(token, PROOF_LABEL.uiMintResponse, clientNonce, body.nonce))) {
    console.error(`The process listening on 127.0.0.1:${port} is NOT this user's laqrumcode daemon — it could not prove it holds the daemon token.`);
    console.error("Your token was not sent to it and no browser was opened. Likely causes:");
    console.error("  - another local process (or another user) is holding the UI port — set LAQRUMCODE_UI_PORT to a free port and restart the daemon;");
    console.error("  - a laqrumcode daemon older than this launcher is still running — restart it.");
    process.exit(2);
  }
  nonce = body.nonce;
} catch (e) {
  console.error(`Could not reach the laqrumcode UI on port ${port}: ${e?.message ?? e}`);
  console.error("Is the daemon running? Trigger it with any laqrumcode MCP call (e.g. memory_health), then retry.");
  process.exit(1);
}
const url = `http://127.0.0.1:${port}/ui/auth?nonce=${nonce}`;

console.log(`laqrumcode web UI → http://127.0.0.1:${port}/ui`);
console.log("Opening your browser…  (if it doesn't open, paste this single-use URL within 60s):");
console.log(`  ${url}`);

// The nonce must not appear in any process's ARGUMENTS. Handing the URL to
// xdg-open/open/start puts it in /proc/<pid>/cmdline of the opener and of the
// browser it launches, readable by every local user — who can then fetch it
// first and walk away with the session ("single-use" protects against a
// replay, not against losing the race). So the opener is given only the path
// of a small 0600 file that redirects to the URL; other users can see the
// path but cannot read the file. It lives in the home directory rather than
// under ~/.laqrumcode because sandboxed browsers (snap, flatpak) are denied
// hidden directories and /tmp. It is removed a few seconds later.
const launchFile = join(homedir(), `laqrumcode-ui-launch-${randomBytes(6).toString("hex")}.html`);
let target = launchFile;
try {
  const html = `<!doctype html><meta charset="utf-8"><title>laqrumcode</title>` +
    `<meta http-equiv="refresh" content="0;url=${url}">` +
    `<p>Opening the laqrumcode web UI… <a href="${url}">continue</a></p>\n`;
  const fd = openSync(launchFile, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
  try { writeSync(fd, html); } finally { closeSync(fd); }
} catch (e) {
  console.error(`Could not write the launch file (${e?.message ?? e}).`);
  console.error("Not opening a browser automatically: passing the URL as a command argument would expose it to other local users. Paste the URL above instead.");
  process.exit(0);
}

const opener =
  platform() === "darwin" ? "open" :
  platform() === "win32" ? "cmd" :
  "xdg-open";
const args = platform() === "win32" ? ["/c", "start", "", target] : [target];
try {
  spawn(opener, args, { stdio: "ignore", detached: true }).unref();
} catch (e) {
  console.error("Could not auto-open a browser:", e?.message ?? e);
  console.error("Open the URL above manually.");
}
// Give the browser time to read the file, then remove it. (The nonce inside
// is dead after first use or 60 s either way.)
setTimeout(() => { try { unlinkSync(launchFile); } catch { /* already gone */ } }, 8000);
