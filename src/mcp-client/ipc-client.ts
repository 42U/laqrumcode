/**
 * JSON-RPC client used by laqrumcode-mcp to talk to laqrumcode-daemon.
 *
 * Connects to the daemon's Unix socket (linux/mac) or TCP loopback (Windows
 * / explicit override), sends typed RPC requests, and resolves promises with
 * results. Keeps connection state internally; exposes a small surface for
 * the MCP layer above.
 *
 * Design notes:
 *  - Each request gets a monotonic id. Responses are matched by id, so
 *    pipelined requests are fine and don't block each other.
 *  - On connection drop, in-flight requests reject with DAEMON_RESTARTING
 *    and the next request triggers a reconnect. Caller is responsible for
 *    deciding whether to retry (the MCP wrapper will, with backoff).
 *  - Line-delimited JSON over the socket — partial-read safe.
 */

import { Socket, createConnection } from "node:net";
import { StringDecoder } from "node:string_decoder";
import {
  IpcErrorCode,
  PROTOCOL_VERSION,
  type IpcMethod,
  type MetaHandshakeResponse,
  type MetaChallengeResponse,
} from "../shared/ipc-types.js";
import { readDaemonToken } from "./daemon-spawn.js";
import { PROOF_LABEL, newNonce, proofHex, safeEqual } from "../shared/auth-proof.js";
import { unixSocketPathFits } from "../shared/net.js";
import { errorMessage } from "../engine/errors.js";

/** LAQ-SEC-010 escape hatch: allow a TCP client to fall back to the legacy
 *  raw-token handshake against a daemon that does not implement
 *  meta.challenge (<= 0.9.0). OFF by default — "method not found" is exactly
 *  what a port squatter would answer, so honoring it silently would undo the
 *  mutual authentication. Set for ONE launch only when an old daemon you
 *  trust is still running and cannot be restarted. */
export function legacyTcpDaemonAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.LAQRUMCODE_ALLOW_LEGACY_TCP_DAEMON === "1";
}

/** What a verified challenge yields: the material for the client's own proof. */
export interface VerifiedChallenge {
  token: string;
  clientNonce: string;
  serverNonce: string;
  port: number;
}

interface PendingRequest {
  id: number;
  method: string;
  resolve: (value: unknown) => void;
  reject: (err: Error & { code?: number; data?: unknown }) => void;
  timer: NodeJS.Timeout | null;
}

export interface IpcClientOpts {
  /** Unix socket path. If null, uses tcpHost/tcpPort. */
  socketPath: string | null;
  tcpHost?: string;
  tcpPort?: number;
  /** Per-request timeout. Defaults to 30s — embedding queries can be slow. */
  defaultTimeoutMs?: number;
  /** Logger — wired by mcp-client/index.ts to its log facility. */
  log?: { info: (m: string) => void; warn: (m: string) => void; error: (m: string, e?: unknown) => void };
}

/** T5 (2026-06-10): operator knob for the per-request IPC timeout.
 *  On CPU-only / heavily-loaded machines, long embed batches (e.g.
 *  create_knowledge_gems with many gems) can legitimately exceed the 30s
 *  default; the client-side timeout then fires while the daemon write is
 *  still in flight, and the retry double-writes (the 0.7.115 gems
 *  double-write incident). Clamped to [1s, 10min]; invalid values are
 *  ignored. Explicit per-call / per-client timeouts always win. */
function envIpcTimeoutMs(): number | undefined {
  const raw = process.env.LAQRUMCODE_IPC_TIMEOUT_MS;
  if (!raw) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return Math.min(Math.max(Math.round(n), 1_000), 600_000);
}

/** Enriched Error subclass — carries the JSON-RPC error code so callers can
 *  branch on DAEMON_BOOTSTRAPPING vs DAEMON_RESTARTING vs HANDLER_ERROR. */
export class IpcError extends Error {
  constructor(public code: number, message: string, public data?: unknown) {
    super(message);
    this.name = "IpcError";
  }
}

/** The only methods a TCP client may send before its peer is verified: the
 *  authentication exchange, and the liveness probe (which carries no data). */
const PRE_VERIFY_METHODS: ReadonlySet<string> = new Set(["meta.challenge", "meta.handshake", "meta.health"]);

export class IpcClient {
  private socket: Socket | null = null;
  private buffer = "";
  private decoder = new StringDecoder("utf8");
  private nextId = 1;
  private pending = new Map<number, PendingRequest>();
  private connected = false;
  /** LAQ-SEC-010: true once THIS socket's peer has been authenticated as our
   *  daemon (mutual handshake completed on it). Reset whenever the socket
   *  goes away. Only meaningful on TCP — a Unix socket is authenticated by
   *  the filesystem. */
  private peerVerified = false;
  private connecting: Promise<void> | null = null;
  private readonly defaultTimeoutMs: number;
  private readonly log: NonNullable<IpcClientOpts["log"]>;

  constructor(private readonly opts: IpcClientOpts) {
    this.defaultTimeoutMs = opts.defaultTimeoutMs ?? envIpcTimeoutMs() ?? 30_000;
    this.log = opts.log ?? {
      info: () => {}, warn: () => {}, error: () => {},
    };
  }

  /** Establish (or re-establish) a connection. Idempotent — concurrent calls
   *  share the same in-flight connect promise. */
  async connect(): Promise<void> {
    if (this.connected && this.socket) return;
    if (this.connecting) return this.connecting;
    this.connecting = this.doConnect().finally(() => { this.connecting = null; });
    return this.connecting;
  }

  private async doConnect(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      // TCP mode requires a concrete port. Port 0 means "OS-assigned" on a
      // LISTEN socket but is invalid for an outbound connect — guard against a
      // misconfigured construction silently dialing port 0 and hanging.
      if (!this.opts.socketPath && !(Number.isInteger(this.opts.tcpPort) && (this.opts.tcpPort as number) > 0)) {
        reject(new IpcError(
          IpcErrorCode.DAEMON_RESTARTING,
          `IpcClient TCP mode requires a positive tcpPort (got ${String(this.opts.tcpPort)})`,
        ));
        return;
      }
      // A socket path too long for sun_path would be connected at its
      // truncated prefix, to whatever is there (unixSocketPathFits). Refused;
      // the daemon listens on TCP when its path is that long.
      if (this.opts.socketPath && !unixSocketPathFits(this.opts.socketPath)) {
        reject(Object.assign(
          new Error(`Unix socket path is ${Buffer.byteLength(this.opts.socketPath)} bytes, more than sun_path holds here: ${this.opts.socketPath}`),
          { code: "ENAMETOOLONG", path: this.opts.socketPath },
        ));
        return;
      }
      const sock = this.opts.socketPath
        ? createConnection({ path: this.opts.socketPath })
        : createConnection({ host: this.opts.tcpHost ?? "127.0.0.1", port: this.opts.tcpPort as number });
      const onError = (err: Error) => {
        sock.removeListener("connect", onConnect);
        // Destroy the failed socket so it doesn't linger in Node's internal
        // registry holding a file descriptor — left attached, repeated
        // connect failures accumulate until ENFILE eventually fires.
        try { sock.destroy(); } catch {}
        reject(err);
      };
      const onConnect = () => {
        sock.removeListener("error", onError);
        this.socket = sock;
        this.connected = true;
        this.buffer = "";
        this.decoder = new StringDecoder("utf8"); // fresh per connection
        sock.on("data", (c) => this.onData(c));
        // Only the CURRENT socket's close resets state: a late close event from
        // a socket we already replaced must not un-verify its successor.
        sock.on("close", () => { if (this.socket === sock) this.onClose(); });
        sock.on("error", (err) => this.log.warn(`[ipc-client] socket error: ${err.message}`));
        resolve();
      };
      sock.once("error", onError);
      sock.once("connect", onConnect);
    });
  }

  /** True when this client talks to the daemon over loopback TCP. */
  get isTcp(): boolean {
    return !this.opts.socketPath;
  }

  /**
   * LAQ-SEC-010 — authenticate the DAEMON before trusting it (TCP transport).
   *
   * Sends meta.challenge with a fresh nonce and verifies the returned proof
   * against the per-user token in our own 0600 file. Resolves with the
   * material for our half of the handshake; throws IpcError(DAEMON_UNTRUSTED)
   * when the peer cannot prove it holds the token — no token file (no daemon
   * of ours has bound TCP), a wrong/missing proof, "no auth required" (a
   * genuine TCP daemon always requires it), or a peer that does not implement
   * the method. In every one of those cases NOTHING secret has been sent:
   * the nonce is random and the token never leaves this process.
   *
   * Returns null only on the opt-in legacy path (legacyTcpDaemonAllowed).
   */
  async challengeDaemon(tokenOverride?: string, timeoutMs?: number): Promise<VerifiedChallenge | null> {
    const port = this.opts.tcpPort as number;
    const token = tokenOverride ?? readDaemonToken();
    if (!token) {
      throw new IpcError(
        IpcErrorCode.DAEMON_UNTRUSTED,
        `no daemon token file — the process on TCP port ${port} is not this user's laqrumcode daemon (a daemon writes its token when it binds)`,
      );
    }
    const clientNonce = newNonce();
    let resp: MetaChallengeResponse;
    try {
      resp = await this.call<MetaChallengeResponse>("meta.challenge", { nonce: clientNonce }, timeoutMs);
    } catch (e) {
      const err = e as IpcError | null | undefined;
      if (err?.code === -32601) {
        if (legacyTcpDaemonAllowed()) {
          this.log.warn(`[ipc-client] daemon on TCP port ${port} lacks meta.challenge — proceeding UNAUTHENTICATED because LAQRUMCODE_ALLOW_LEGACY_TCP_DAEMON=1`);
          return null;
        }
        throw new IpcError(
          IpcErrorCode.DAEMON_UNTRUSTED,
          `the process on TCP port ${port} cannot prove it is this user's laqrumcode daemon (no meta.challenge). ` +
            `If an older laqrumcode daemon (<= 0.9.0) is still running, close the other Claude Code sessions so it exits ` +
            `(or set LAQRUMCODE_ALLOW_LEGACY_TCP_DAEMON=1 for one launch); otherwise another local process is holding the port — ` +
            `set LAQRUMCODE_DAEMON_PORT to a free port.`,
        );
      }
      throw e;
    }
    const expected = typeof resp?.serverNonce === "string"
      ? proofHex(token, PROOF_LABEL.daemon, clientNonce, resp.serverNonce, port)
      : "";
    if (!resp || resp.authRequired !== true || !expected || !safeEqual(resp.proof, expected)) {
      throw new IpcError(
        IpcErrorCode.DAEMON_UNTRUSTED,
        `the process on TCP port ${port} failed laqrumcode daemon authentication (it does not hold this user's daemon token). ` +
          `Another local process may be holding the port — set LAQRUMCODE_DAEMON_PORT to a free port.`,
      );
    }
    return { token, clientNonce, serverNonce: resp.serverNonce as string, port };
  }

  /** Verify protocol compatibility. Throws if the daemon's protocol version
   *  doesn't match ours — the calling layer should treat this as fatal,
   *  trigger daemon-restart, and retry.
   *
   *  Optionally register this client's identity with the daemon (0.7.9+).
   *  Older daemons silently ignore the extra params field.
   *
   *  S6: in TCP mode the caller passes `handshakeToken` — the per-user secret
   *  read from the daemon's 0600 token file. A daemon that bound TCP rejects a
   *  missing/mismatched token (a different OS user who hash-collided onto our
   *  port can't read the file, so they're turned away). UDS daemons ignore it
   *  (they're already filesystem-isolated at 0600), and the token is omitted
   *  there so the handshake shape is unchanged for the Unix-socket path. */
  async handshake(
    clientInfo?: { pid: number; version: string; sessionId: string },
    handshakeToken?: string,
  ): Promise<MetaHandshakeResponse> {
    const params: { clientInfo?: typeof clientInfo; handshake?: string; handshakeProof?: string } = {};
    if (clientInfo) params.clientInfo = clientInfo;
    if (this.isTcp) {
      // LAQ-SEC-010: over TCP the peer is whoever bound the port. Make it
      // prove it holds the token FIRST, then answer with a proof of our own —
      // the raw token is never sent. (`handshakeToken` overrides the token
      // source: a test seam, and how a caller pins a specific secret.)
      const verified = await this.challengeDaemon(handshakeToken);
      if (verified) {
        params.handshakeProof = proofHex(
          verified.token, PROOF_LABEL.client, verified.serverNonce, verified.clientNonce, verified.port,
        );
      } else {
        // Opt-in legacy path (see legacyTcpDaemonAllowed): raw token, as <= 0.9.0.
        const legacy = handshakeToken ?? readDaemonToken() ?? undefined;
        if (legacy) params.handshake = legacy;
      }
      const resp = await this.call<MetaHandshakeResponse>("meta.handshake", params);
      if (resp.protocolVersion !== PROTOCOL_VERSION) {
        throw new IpcError(
          IpcErrorCode.PROTOCOL_VERSION_MISMATCH,
          `daemon protocol v${resp.protocolVersion} != client v${PROTOCOL_VERSION} — restart required`,
        );
      }
      // The peer proved itself (challenge verified above) and accepted our
      // proof on this socket: tool traffic may now flow on it.
      this.peerVerified = true;
      return resp;
    }
    // ── Unix-socket transport ── the socket lives at 0600 in our own home, so
    // the filesystem already authenticates the daemon to us; sending the raw
    // token over it is safe.
    // S6/T2: auto-attach the per-user handshake token whenever it is readable,
    // REGARDLESS of transport. A daemon that bound TCP mints + enforces the token
    // on EVERY connection (it has no per-connection UDS/TCP discriminator), so a
    // co-located UDS client (e.g. LAQRUMCODE_DAEMON_PORT set on Linux, where the
    // daemon binds UDS+TCP) MUST also send its own 0600 token or it locks ITSELF
    // out — the T2 regression. Reading our own per-user token is safe + cheap; a
    // UDS-only daemon that minted no token ignores the param, and a cross-user
    // TCP attacker cannot read our 0600 file so is still rejected.
    const token = handshakeToken ?? readDaemonToken() ?? undefined;
    if (token) params.handshake = token;
    const resp = await this.call<MetaHandshakeResponse>("meta.handshake", params);
    if (resp.protocolVersion !== PROTOCOL_VERSION) {
      throw new IpcError(
        IpcErrorCode.PROTOCOL_VERSION_MISMATCH,
        `daemon protocol v${resp.protocolVersion} != client v${PROTOCOL_VERSION} — restart required`,
      );
    }
    return resp;
  }

  /** Make an RPC call. Returns the daemon's `result` payload, or throws
   *  IpcError on JSON-RPC error / timeout / disconnect. */
  async call<T = unknown>(method: IpcMethod | string, params: unknown, timeoutMs?: number): Promise<T> {
    if (this.isTcp && !PRE_VERIFY_METHODS.has(method)) {
      // LAQ-SEC-010: nothing but the authentication exchange itself may be
      // written to a TCP socket whose peer has not been verified. This is
      // what closes the RECONNECT hole: after the daemon dies, the old code
      // silently re-dialed the port on the next call and sent the tool
      // payload as its first line — to whoever had bound the port by then —
      // without any challenge. Surface it as DAEMON_RESTARTING instead, which
      // the relay answers by reconnecting AND re-running the full handshake.
      if (!this.connected || !this.socket || !this.peerVerified) {
        throw new IpcError(
          IpcErrorCode.DAEMON_RESTARTING,
          `connection to the daemon is not established/authenticated (${method}) — reconnect and handshake required`,
        );
      }
    } else if (!this.connected || !this.socket) {
      await this.connect();
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new IpcError(-32000, `RPC ${method} timed out after ${timeoutMs ?? this.defaultTimeoutMs}ms`));
      }, timeoutMs ?? this.defaultTimeoutMs);
      this.pending.set(id, {
        id,
        method,
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });
      const body = JSON.stringify({ jsonrpc: "2.0", id, method, params });
      try {
        this.socket!.write(body + "\n");
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new IpcError(IpcErrorCode.DAEMON_RESTARTING, `write failed: ${errorMessage(e)}`));
      }
    });
  }

  close(): void {
    if (this.socket && !this.socket.destroyed) {
      try { this.socket.end(); } catch {}
    }
    this.socket = null;
    this.connected = false;
    this.peerVerified = false;
    // Reject any pending requests — caller's promises shouldn't hang.
    for (const p of this.pending.values()) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(new IpcError(IpcErrorCode.DAEMON_RESTARTING, `client closed during ${p.method}`));
    }
    this.pending.clear();
  }

  // ── Internal: data + lifecycle handlers ─────────────────────────

  private onData(chunk: Buffer): void {
    // Decoder, not chunk.toString(): a multi-byte character split across two
    // chunks must not be decoded as two replacement characters.
    this.buffer += this.decoder.write(chunk);
    // Mirror the server-side 8MB cap. A malformed or runaway daemon sending
    // an endless line without newline would otherwise grow client buffer
    // without bound, exhausting RAM in the long-lived MCP client process.
    if (this.buffer.length > 8 * 1024 * 1024) {
      this.log.warn("[ipc-client] daemon buffer exceeded 8 MB without newline, resetting connection");
      this.buffer = "";
      if (this.socket) {
        try { this.socket.destroy(); } catch {}
      }
      return;
    }
    let nl: number;
    while ((nl = this.buffer.indexOf("\n")) !== -1) {
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (!line) continue;
      this.processLine(line);
    }
  }

  private processLine(line: string): void {
    let msg: { id?: number; result?: unknown; error?: { code: number; message: string; data?: unknown } };
    try {
      msg = JSON.parse(line);
    } catch (e) {
      this.log.warn(`[ipc-client] bad JSON from daemon: ${line.slice(0, 100)}`);
      return;
    }
    if (typeof msg.id !== "number") return; // notifications not used in this protocol
    const p = this.pending.get(msg.id);
    if (!p) {
      this.log.warn(`[ipc-client] response for unknown id=${msg.id}`);
      return;
    }
    this.pending.delete(msg.id);
    if (p.timer) clearTimeout(p.timer);
    if (msg.error) {
      p.reject(new IpcError(msg.error.code, msg.error.message, msg.error.data));
    } else {
      p.resolve(msg.result);
    }
  }

  private onClose(): void {
    this.connected = false;
    this.socket = null;
    this.peerVerified = false;
    // Reject in-flight requests — daemon's gone, caller should reconnect
    // and retry rather than wait for responses that will never come.
    for (const p of this.pending.values()) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(new IpcError(IpcErrorCode.DAEMON_RESTARTING, `daemon closed connection during ${p.method}`));
    }
    this.pending.clear();
  }
}
