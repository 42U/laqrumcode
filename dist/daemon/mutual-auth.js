/**
 * LAQ-SEC-010 — daemon side of the TCP-transport mutual authentication.
 *
 * The per-user handshake token (S6) authenticated the CLIENT to the daemon.
 * Nothing authenticated the DAEMON to the client: the TCP port is derived
 * from the OS user, so any local user can bind it whenever the real daemon is
 * not running (with no client it exits after its idle timeout: a minute by
 * default, five on the constrained tier) and be adopted as "the daemon" — receiving the raw token and every tool payload, and
 * answering tool calls with text of its choosing.
 *
 * Protocol (both directions prove possession; the token itself never crosses
 * the wire):
 *
 *   client → meta.challenge { nonce: C }
 *   daemon → { authRequired: true, serverNonce: S,
 *              proof: HMAC(token, daemon-label, C, S, port) }
 *   client   verifies proof against the token in its own 0600 file — only
 *            then does it send anything else
 *   client → meta.handshake { handshakeProof: HMAC(token, client-label, S, C, port), clientInfo }
 *   daemon   verifies, marks the socket authed
 *
 * `port` is the TCP port each side believes it is using. Folding it in means
 * a process listening on some OTHER port cannot relay a challenge to the real
 * daemon and pass the answer off as its own.
 *
 * Clients up to 0.9.0 send the raw token as `handshake`; that is still
 * accepted (the exposure there is the old client's, and refusing it would
 * strand every still-open older session on upgrade).
 */
import { PROOF_LABEL, isValidNonce, newNonce, proofHex, safeEqual } from "../shared/auth-proof.js";
export class DaemonAuth {
    token;
    boundPort;
    /** Keyed by the connection (HandlerContext.conn), so a challenge can only be
     *  answered on the socket that asked for it, and is dropped with the socket. */
    pending = new WeakMap();
    constructor(
    /** The per-user token, or null for a UDS-only daemon (no auth required). */
    token, 
    /** The TCP port this daemon is bound to (resolved lazily: an OS-assigned
     *  port is only known after listen). */
    boundPort) {
        this.token = token;
        this.boundPort = boundPort;
    }
    get required() {
        return this.token !== null;
    }
    port() {
        return this.boundPort() ?? 0;
    }
    /** meta.challenge handler body. */
    challenge(params, conn) {
        if (this.token === null)
            return { authRequired: false };
        const nonce = params?.nonce;
        if (!isValidNonce(nonce)) {
            throw new Error("meta.challenge requires params.nonce (16-128 lowercase hex chars)");
        }
        const serverNonce = newNonce();
        this.pending.set(conn, { clientNonce: nonce, serverNonce });
        return {
            authRequired: true,
            serverNonce,
            proof: proofHex(this.token, PROOF_LABEL.daemon, nonce, serverNonce, this.port()),
        };
    }
    /** True when meta.handshake's params authenticate the caller (or no auth is
     *  required). A challenge is single-use: it is consumed whether or not the
     *  proof verifies. */
    verifyHandshake(params, conn) {
        if (this.token === null)
            return true;
        const p = params ?? {};
        if (typeof p.handshakeProof === "string") {
            const ch = this.pending.get(conn);
            this.pending.delete(conn);
            if (!ch)
                return false;
            const expected = proofHex(this.token, PROOF_LABEL.client, ch.serverNonce, ch.clientNonce, this.port());
            return safeEqual(p.handshakeProof.toLowerCase(), expected);
        }
        // Legacy (client <= 0.9.0): raw token. Constant-time.
        return safeEqual(p.handshake, this.token);
    }
}
