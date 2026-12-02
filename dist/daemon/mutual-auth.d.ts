import type { MetaChallengeResponse } from "../shared/ipc-types.js";
export declare class DaemonAuth {
    /** The per-user token, or null for a UDS-only daemon (no auth required). */
    private readonly token;
    /** The TCP port this daemon is bound to (resolved lazily: an OS-assigned
     *  port is only known after listen). */
    private readonly boundPort;
    /** Keyed by the connection (HandlerContext.conn), so a challenge can only be
     *  answered on the socket that asked for it, and is dropped with the socket. */
    private readonly pending;
    constructor(
    /** The per-user token, or null for a UDS-only daemon (no auth required). */
    token: string | null, 
    /** The TCP port this daemon is bound to (resolved lazily: an OS-assigned
     *  port is only known after listen). */
    boundPort: () => number | null);
    get required(): boolean;
    private port;
    /** meta.challenge handler body. */
    challenge(params: unknown, conn: object): MetaChallengeResponse;
    /** True when meta.handshake's params authenticate the caller (or no auth is
     *  required). A challenge is single-use: it is consumed whether or not the
     *  proof verifies. */
    verifyHandshake(params: unknown, conn: object): boolean;
}
