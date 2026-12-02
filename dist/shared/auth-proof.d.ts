/** Domain-separation labels. One per direction per surface, so a proof minted
 *  for one purpose can never be replayed as another. */
export declare const PROOF_LABEL: {
    /** Daemon → IPC client: "I hold the per-user daemon token". */
    readonly daemon: "laqrumcode/daemon-proof/v1";
    /** IPC client → daemon: replaces sending the raw token in meta.handshake. */
    readonly client: "laqrumcode/client-proof/v1";
    /** UI launcher → UI server, on POST /ui/mint. */
    readonly uiMintRequest: "laqrumcode/ui-mint-request/v1";
    /** UI server → launcher, covering the minted browser nonce. */
    readonly uiMintResponse: "laqrumcode/ui-mint-response/v1";
    /** Hook proxy → hook API request (TCP fallback transport). */
    readonly hookRequest: "laqrumcode/hook-request/v1";
    /** Hook API → hook proxy response. */
    readonly hookResponse: "laqrumcode/hook-response/v1";
};
/** Authorization scheme name for HMAC request auth on the HTTP surfaces. */
export declare const HMAC_AUTH_SCHEME = "LaqHmac";
/** Request header carrying the caller's nonce; response header carrying the
 *  server's proof over it. Lower-case: Node lower-cases incoming header names. */
export declare const NONCE_HEADER = "x-laqrumcode-nonce";
export declare const PROOF_HEADER = "x-laqrumcode-proof";
export declare function isValidNonce(v: unknown): v is string;
/** Fresh 128-bit nonce, hex. */
export declare function newNonce(): string;
/** hex(HMAC-SHA256(secret, label + "\n" + parts.join("\n"))). */
export declare function proofHex(secret: string, label: string, ...parts: Array<string | number>): string;
/** hex(SHA-256(data)) — binds a proof to a request/response body. */
export declare function sha256Hex(data: string | Buffer): string;
/** Constant-time string equality. Compares byte lengths first (a length
 *  mismatch is not secret), so timingSafeEqual never throws on a multi-byte
 *  input whose character count happens to match. */
export declare function safeEqual(a: unknown, b: unknown): boolean;
/** Parse `Authorization: LaqHmac <nonce>.<proof>`. Returns null when the
 *  header is absent, uses another scheme, or is malformed. */
export declare function parseHmacAuth(header: string | undefined): {
    nonce: string;
    proof: string;
} | null;
export declare function formatHmacAuth(nonce: string, proof: string): string;
