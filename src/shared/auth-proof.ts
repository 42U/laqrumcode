/**
 * Proof-of-possession helpers for laqrumcode's loopback TCP surfaces.
 *
 * A bearer secret authenticates the CLIENT to the server, but says nothing
 * about who the server is. On loopback TCP any local user can bind a port the
 * moment its owner is not holding it — and laqrumcode's ports are derived
 * from the OS user (daemon IPC, web UI) or left behind in a port file after a
 * crash (hook API). A client that opens with its secret therefore hands it to
 * whoever squatted the port, and then trusts whatever that process answers
 * (2026-11-30 audit: LAQ-SEC-010 daemon IPC, LAQ-SEC-011 UI launcher,
 * LAQ-SEC-013 hook API).
 *
 * The fix is the same on every surface: neither side ever SENDS the shared
 * secret over TCP. Each proves it holds the secret by returning an
 * HMAC-SHA256 over a domain-separated label plus fresh nonces, and the peer
 * verifies it in constant time before trusting anything else on that
 * connection. The secret itself only ever lives in a 0600 file in the user's
 * home, which a squatter (a different OS user) cannot read.
 *
 * Unix-socket transports do not need this: the socket lives in the user's
 * own home at 0600, so the filesystem already authenticates both ends.
 *
 * hooks/scripts/hook-proxy.cjs is a standalone CommonJS script that must run
 * even when dist/ is missing, so it carries its own copy of proofHex(); the
 * label strings below are the contract between the two.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/** Domain-separation labels. One per direction per surface, so a proof minted
 *  for one purpose can never be replayed as another. */
export const PROOF_LABEL = {
  /** Daemon → IPC client: "I hold the per-user daemon token". */
  daemon: "laqrumcode/daemon-proof/v1",
  /** IPC client → daemon: replaces sending the raw token in meta.handshake. */
  client: "laqrumcode/client-proof/v1",
  /** UI launcher → UI server, on POST /ui/mint. */
  uiMintRequest: "laqrumcode/ui-mint-request/v1",
  /** UI server → launcher, covering the minted browser nonce. */
  uiMintResponse: "laqrumcode/ui-mint-response/v1",
  /** Hook proxy → hook API request (TCP fallback transport). */
  hookRequest: "laqrumcode/hook-request/v1",
  /** Hook API → hook proxy response. */
  hookResponse: "laqrumcode/hook-response/v1",
} as const;

/** Authorization scheme name for HMAC request auth on the HTTP surfaces. */
export const HMAC_AUTH_SCHEME = "LaqHmac";

/** Request header carrying the caller's nonce; response header carrying the
 *  server's proof over it. Lower-case: Node lower-cases incoming header names. */
export const NONCE_HEADER = "x-laqrumcode-nonce";
export const PROOF_HEADER = "x-laqrumcode-proof";

/** Nonces are hex strings. Bounded so an unauthenticated peer cannot make us
 *  HMAC (or store) an arbitrarily large value. */
const NONCE_RE = /^[0-9a-f]{16,128}$/;

export function isValidNonce(v: unknown): v is string {
  return typeof v === "string" && NONCE_RE.test(v);
}

/** Fresh 128-bit nonce, hex. */
export function newNonce(): string {
  return randomBytes(16).toString("hex");
}

/** hex(HMAC-SHA256(secret, label + "\n" + parts.join("\n"))). */
export function proofHex(secret: string, label: string, ...parts: Array<string | number>): string {
  const h = createHmac("sha256", secret);
  h.update(label);
  for (const p of parts) {
    h.update("\n");
    h.update(String(p));
  }
  return h.digest("hex");
}

/** hex(SHA-256(data)) — binds a proof to a request/response body. */
export function sha256Hex(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Constant-time string equality. Compares byte lengths first (a length
 *  mismatch is not secret), so timingSafeEqual never throws on a multi-byte
 *  input whose character count happens to match. */
export function safeEqual(a: unknown, b: unknown): boolean {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

/** Parse `Authorization: LaqHmac <nonce>.<proof>`. Returns null when the
 *  header is absent, uses another scheme, or is malformed. */
export function parseHmacAuth(header: string | undefined): { nonce: string; proof: string } | null {
  if (!header) return null;
  const m = /^LaqHmac\s+([0-9a-f]{16,128})\.([0-9a-f]{64})$/i.exec(header.trim());
  if (!m) return null;
  return { nonce: m[1].toLowerCase(), proof: m[2].toLowerCase() };
}

export function formatHmacAuth(nonce: string, proof: string): string {
  return `${HMAC_AUTH_SCHEME} ${nonce}.${proof}`;
}
