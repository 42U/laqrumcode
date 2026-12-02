/**
 * Shared credential resolution for the standalone scripts (backup / restore /
 * migrate / live-fire). Phase 3 counterpart of the daemon's external-target
 * credential chain in src/engine/bootstrap.ts:
 *
 *   1. SURREAL_USER + SURREAL_PASS env — explicit operator intent, verbatim.
 *      (Half-set env is treated as explicit too, so a typo fails loudly
 *      instead of silently falling back to a different identity.)
 *   2. The managed per-user cred file (~/.laqrumcode/surreal-cred.json) — the
 *      secret the daemon itself uses; present on any machine with a managed
 *      or hardened instance.
 *   3. Legacy root:root default — pre-hardening compatibility only.
 *
 * Scripts previously hardcoded `process.env.SURREAL_USER || "root"`, which
 * broke the moment the instance's root credential was rotated.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

/** Same rule as isLoopbackSurrealUrl in src/engine/bootstrap.ts. */
export function isLocalDbUrl(url) {
  let host;
  try { host = new URL(url).hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase(); } catch { return false; }
  return host === "localhost" || host === "::1" || host === "::" || host === "0.0.0.0" ||
    /^127(?:\.\d{1,3}){3}$/.test(host) || /^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(host);
}

export function resolveScriptCred() {
  const envUser = process.env.SURREAL_USER;
  const envPass = process.env.SURREAL_PASS;
  // LAQ-SEC-018: a database on another host only ever gets a credential the
  // operator named in full — never this machine's own credential file, never
  // the root/root default (which is also what a half-set pair falls back to).
  const target = process.env.SURREAL_URL;
  if (target && !isLocalDbUrl(target) && !(envUser && envPass && envPass !== "root")) {
    console.error(`Refusing to sign in to ${target}: it is not on this machine and no full credential was given for it.`);
    console.error("No credential was sent. Set both SURREAL_USER and SURREAL_PASS for that database.");
    process.exit(2);
  }
  if (envUser || envPass) {
    return { user: envUser || "root", pass: envPass || "root", source: "env" };
  }
  const credPath = join(homedir(), ".laqrumcode", "surreal-cred.json");
  try {
    const parsed = JSON.parse(readFileSync(credPath, "utf8"));
    if (parsed && typeof parsed.user === "string" && parsed.user && typeof parsed.pass === "string" && parsed.pass) {
      return { user: parsed.user, pass: parsed.pass, source: credPath };
    }
  } catch { /* absent/malformed → legacy default */ }
  return { user: "root", pass: "root", source: "legacy-default" };
}

/** Default database endpoint for the standalone scripts. */
export const DEFAULT_SCRIPT_URL = "ws://127.0.0.1:8000/rpc";

/** Owner uid of the process LISTENING on loopback `port`, from the uid column
 *  of /proc/net/tcp (Linux). null when it cannot be determined. Mirrors
 *  listenerUidFromProcNet in src/engine/bootstrap.ts. */
export function listenerUid(port, procRoot = "/proc") {
  let text;
  try { text = readFileSync(join(procRoot, "net/tcp"), "utf8"); } catch { return null; }
  let wildcard = null;
  for (const line of text.split(/\r?\n/).slice(1)) {
    const c = line.trim().split(/\s+/);
    if (c.length < 10 || c[3] !== "0A") continue;
    const sep = c[1].lastIndexOf(":");
    if (sep < 0 || parseInt(c[1].slice(sep + 1), 16) !== port || !/^\d+$/.test(c[7])) continue;
    const host = c[1].slice(0, sep).toUpperCase();
    if (host === "0100007F") return Number(c[7]);
    if (host === "00000000") wildcard = Number(c[7]);
  }
  return wildcard;
}

/**
 * The endpoint a script should use, with a guard on the DEFAULT one.
 *
 * Every script signs in with the managed database credential. The scripts
 * used to default to port 8000 unconditionally, so on a shared host whoever
 * was listening there received that credential (2026-12 audit). An explicit
 * SURREAL_URL is the operator's own choice and is used as given. The default
 * loopback endpoint is only used when its listener belongs to this user or to
 * root (a Docker-published port is held by root's docker-proxy; root can read
 * our files anyway). Otherwise the script stops before sending anything.
 */
export function resolveScriptUrl() {
  const explicit = process.env.SURREAL_URL;
  if (explicit) return explicit;
  const port = Number(new URL(DEFAULT_SCRIPT_URL.replace(/^ws/, "http")).port);
  const me = typeof process.getuid === "function" ? process.getuid() : null;
  const owner = me === null ? null : listenerUid(port);
  if (me !== null && (owner === me || owner === 0)) return DEFAULT_SCRIPT_URL;
  const why = me === null
    ? "this platform has no uid to check the listener against"
    : owner === null
      ? `nothing verifiable is listening on 127.0.0.1:${port}`
      : `127.0.0.1:${port} is held by a process of uid ${owner}, not you (uid ${me}) or root`;
  console.error(`Refusing to use the default database endpoint ${DEFAULT_SCRIPT_URL}: ${why}.`);
  console.error("No credential was sent. Set SURREAL_URL to the database you mean to use (for a managed laqrumcode instance: ws://127.0.0.1:<18765 + your uid>/rpc).");
  process.exit(2);
}

