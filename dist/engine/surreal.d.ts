import type { SurrealConfig } from "./config.js";
/** Distinctive query keywords for the lexical (BM25) arm — lowercase, depunct, destopword, capped. */
export declare function extractFtsTerms(queryText: string): string[];
export interface VectorSearchResult {
    id: string;
    text: string;
    score: number;
    role?: string;
    timestamp?: string;
    importance?: number;
    accessCount?: number;
    source?: string;
    sessionId?: string;
    table: string;
    embedding?: number[];
    category?: string;
}
export interface TurnRecord {
    session_id: string;
    role: string;
    text: string;
    embedding: number[] | null;
    token_count?: number;
    tool_name?: string;
    model?: string;
    usage?: Record<string, unknown>;
    /** Project of the session that produced the turn (omitted when unknown). */
    project_id?: string;
}
export interface CoreMemoryEntry {
    id: string;
    text: string;
    category: string;
    priority: number;
    tier: number;
    active: boolean;
    session_id?: string;
    created_at?: string;
    updated_at?: string;
}
export interface UtilityCacheEntry {
    avg_utilization: number;
    retrieval_count: number;
}
/** Phase 3: provenance attached to every concept write so drift audit,
 * supersede-stale, and "where did this come from" debugging are possible. */
export interface ConceptProvenance {
    session_id?: string;
    turn_id?: string;
    skill_name?: string;
    prompt_hash?: string;
    source_kind?: "daemon" | "skill" | "user" | "gem" | "synthesis";
}
declare function assertRecordId(id: string): void;
/** Consolidation Pass 4: skill rows that are never archived as a duplicate —
 *  shipped seed rows and boot-reconcile forks of them (see seed-skills.ts and
 *  maintenance.seedSkillsFromJson). Exported for the unit test. */
export declare function isProtectedSkill(row: {
    source?: unknown;
    forked_from_seed?: unknown;
}): boolean;
/** K21 — read-time mean for memory_utility_cache rows. The race-free writer
 *  stores commutative accumulators (util_sum, retrieval_count) instead of a
 *  materialized running average; the mean is util_sum/retrieval_count. Legacy
 *  rows written before K21 carry a materialized avg_utilization and util_sum
 *  IS NONE — fall back to that. Returns null when neither is derivable.
 *  Exported for unit tests (test/fix-k21-utility-cache-race.test.ts). */
export declare function utilityMean(row: {
    util_sum?: number | null;
    retrieval_count?: number | null;
    avg_utilization?: number | null;
}): number | null;
/** v0.8.5 — pure anti-join for archiveOldTurns, extracted so it is unit-testable
 *  without a live DB. Returns candidate turn rows whose stringified id
 *  (`sid` = `<string>id`, e.g. "turn:xxx") is NOT present in
 *  `referencedMemoryIds` (the retrieval_outcome.memory_id values, stored as
 *  strings), capped at `limit`. Replaces the old in-DB
 *  `<string>id NOT IN (SELECT VALUE memory_id ...)` membership test — which was
 *  O(stale × referenced) with LIMIT applied AFTER the filter, so the whole
 *  backlog paid the cost and crossed the 8s TIMEOUT once it grew — with an
 *  O(stale + referenced) Set lookup. memory_id strings that aren't turns (e.g.
 *  "guaranteed:...") can never equal a "turn:xxx" sid, so they're ignored. */
export declare function selectUnreferencedTurns<T extends {
    sid: string;
}>(candidates: T[], referencedMemoryIds: Iterable<unknown>, limit: number): T[];
/** Whitelist of valid SurrealDB edge table names — prevents SQL injection via edge interpolation. */
declare const VALID_EDGES: Set<string>;
declare function assertValidEdge(edge: string): void;
/** 0.7.118: hard ceiling on any single SDK query round-trip. Generous by
 *  default (60s — only genuine zombies blow it, not slow CPU-tier queries);
 *  env-overridable for constrained machines. Clamped to [1s, 10min]. */
export declare const QUERY_DEADLINE_MS: number;
/** Race a promise against a deadline. The losing arm's rejection is consumed
 *  by the race; the timer is cleared on every exit path. Exported for unit
 *  tests (test/surreal-deadline.test.ts). */
export declare function raceWithDeadline<T>(p: Promise<T>, ms: number, label: string): Promise<T>;
/** 0.8.7 (2026-08-02 incident): thresholds for concluding that the PROCESS —
 *  not the connection — is wedged. That incident's shape: every query blew the
 *  60s deadline, every reconnect "succeeded" (fresh Surreal, connect + signin
 *  round-tripped fine), and the very next query died again — for two days —
 *  while an identical fresh PROCESS queried the same server instantly. The
 *  connection-level self-heal (ensureConnected) cannot reach process-level
 *  poison (SDK module state, libuv/io_uring, kernel-side socket state …), so
 *  past these thresholds the only honest repair is process replacement: the
 *  daemon exits, and the pid-file spawn guard brings up a clean process on the
 *  next hook/MCP demand (proven recovery path, ~seconds of downtime vs a
 *  silent multi-day outage).
 *
 *  Tuning: a streak only exists while ZERO queries succeed — any success
 *  resets it, so a merely-slow server (some queries blow the deadline, others
 *  land) can never escalate. minTimeouts=10 is reachable inside one deadline
 *  window when concurrent hook traffic wedges (17 in-flight RPCs observed);
 *  the minStreakMs floor (3 min default) is what keeps a single transient
 *  server stall from killing the daemon; minHeals=3 requires the medicine to
 *  have actually run and failed repeatedly. All three must hold. */
export declare const WEDGE_DEFAULTS: {
    readonly minTimeouts: 10;
    readonly minHeals: 3;
    /** Env-overridable floor, clamped [30s, 1h]. */
    readonly minStreakMs: number;
};
/** Pure accounting for the escalation decision (exported for unit tests, like
 *  raceWithDeadline — test/wedge-escalation.test.ts). One instance per
 *  SurrealStore; the store feeds it three events and fires its
 *  irrecoverable-wedge handler when a record*() call returns true. The
 *  detector latches: it returns true exactly once per store lifetime. */
export declare class WedgeDetector {
    private readonly cfg;
    private readonly now;
    private timeouts;
    private futileHeals;
    private streakStartedAt;
    private escalatedFlag;
    constructor(cfg?: {
        minTimeouts: number;
        minHeals: number;
        minStreakMs: number;
    }, now?: () => number);
    /** Any successful query round-trip disproves a process wedge — end the streak. */
    recordQuerySuccess(): void;
    /** A query blew QUERY_DEADLINE_MS. Returns true exactly once: when this
     *  event crosses the escalation threshold. */
    recordDeadlineTimeout(): boolean;
    /** ensureConnected completed a connection rebuild while a streak is active.
     *  Heals outside a streak are not evidence (nothing was failing). */
    recordHealCompleted(): boolean;
    get escalated(): boolean;
    stats(): string;
    private check;
}
/** What a query in flight is rejected with when a reconnect replaces the
 *  client it was sent on (SurrealStore.retireInFlight). Retryable: withRetry()
 *  runs the query again, on the new client. */
export declare const CONNECTION_REPLACED = "SurrealDB connection replaced while the query was in flight";
/** What a query in flight is rejected with when the store is closed under it
 *  (SurrealStore.close). Not retryable: a closed store opens no connection,
 *  so there is nothing to run the query again on. */
export declare const STORE_CLOSED = "SurrealDB store closed while the query was in flight";
/** What a query is rejected with when it is made on a store that has been
 *  closed: it is not sent (SurrealStore.deadlineQuery). A schema statement
 *  that was about to be sent on such a store ends the same way
 *  (SurrealStore.runSchema). Not retryable, for the same reason. */
export declare const STORE_CLOSED_NOT_SENT = "SurrealDB store is closed: the query was not sent";
/** What initialize() is rejected with on a closed store that is not
 *  initialized: no connection is opened, since nothing would close it. That
 *  is a store that never was initialized, and one a failed query has marked
 *  so since (withRetry). */
export declare const STORE_CLOSED_NOT_CONNECTED = "SurrealDB store is closed: no connection was opened";
/** WHERE clause for a row reached by walking an edge, whatever its table. It
 *  leaves out a row that is marked as no longer current: a superseded
 *  concept, a memory that is superseded, resolved or archived, a pruned turn,
 *  a skill or reflection that is not active. A table that has none of these
 *  fields reads NONE for each and passes. A table that has a `status` of its
 *  own passes only while that status is 'active': a task (created with
 *  'in_progress') and a subagent (running, completed or error) reached by an
 *  edge are left out, and graphExpand() has left them out since 0.8.0. The
 *  edge walks that feed retrieval use it: graphExpand() here and the causal
 *  walk (causal.ts), whose edges run from memory to memory. */
export declare const LIVE_NODE_WHERE = "WHERE superseded_at IS NONE AND pruned_at IS NONE AND archived_at IS NONE AND (active = true OR active IS NONE) AND (status IS NONE OR status = 'active')";
/** The condition a row of a table meets while it is current, table by table:
 *  the one vectorSearch() and the other retrieval arms read that table with.
 *  A table that is not listed has no way to mark a row as no longer current.
 *  notLiveAmong() checks with it the rows a context kept in memory was built
 *  from. */
export declare const LIVE_ROW_CONDITION: ReadonlyMap<string, string>;
/** Errors worth one reconnect+retry (0.7.118 widened from connection-drop
 *  only). A query ended because its client was replaced is one more
 *  (CONNECTION_REPLACED). Three production-observed classes on 2026-06-10:
 *  - connection drop: "must be connected" / "ConnectionUnavailable"
 *  - blown deadline: zombie WS whose queries never settle (no error event)
 *  - auth drop: the SDK auto-reconnects WITHOUT re-signin after a WS blip,
 *    so the next statement runs anonymous ("Anonymous access not allowed" /
 *    "Not enough permissions") — a fresh connect+signin fixes it; if creds
 *    are genuinely wrong the retry fails identically and throws.
 *  Exported for unit tests. */
export declare function isRetryableSurrealError(e: unknown): boolean;
export declare function patchOrderByFields(sql: string): string;
/** Who claims a session row for cleanup: the session's own end, or the
 *  cleanup that another session's start runs (deferred-cleanup.ts). */
export type CleanupClaimant = "session_end" | "deferred";
/** How long closing a store waits for its connection at most
 *  (SurrealStore.CLOSE_TIMEOUT_MS); a graceful shutdown keeps time for it. */
export declare const STORE_CLOSE_TIMEOUT_MS = 2000;
/**
 * SurrealDB store — wraps all database operations for the LaqrumCode plugin.
 * Replaces the module-level singleton pattern from standalone LaqrumCode.
 */
export declare class SurrealStore {
    private db;
    private config;
    private reconnecting;
    private shutdownFlag;
    private initialized;
    /** True while initialize() — the first connect and schema apply — is in
     *  flight. See isStarting(). */
    private starting;
    /** S1: true ONLY after runSchema() has resolved against the live connection.
     *  isAvailable() gates on this so a connect-OK-but-schema-FAILED store reports
     *  unavailable (degraded mode) instead of serving writes ungated for the
     *  daemon's whole lifetime — the UNIQUE seals / DEFINE INDEX the dedup +
     *  committing_token CAS campaign relies on would otherwise never exist on that
     *  store. Starts false and is only ever set true (applySchemaWithRetry): by
     *  the first connect, or by a reconnect of a store whose schema had not
     *  applied yet (ensureConnected). A later failure does not set it back. */
    private schemaApplied;
    constructor(config: SurrealConfig, opts?: {
        skipSupervisorRegister?: boolean;
    });
    /** K32: shared connect timeout for BOTH the first connect (initialize) and
     *  every reconnect (ensureConnected). A non-settling WS handshake at boot used
     *  to hang initialize() forever — the daemon sat in "connecting" and never
     *  entered degraded mode, while only the reconnect path had a guard. */
    private static readonly CONNECT_TIMEOUT_MS;
    /** K32: one connect path, deadlined. Builds a fresh Surreal handshake and
     *  races it against CONNECT_TIMEOUT_MS via raceWithDeadline (which clears the
     *  timer on every exit path, so a fast connect leaks no pending Timeout that
     *  would keep the process alive). Used by initialize() and ensureConnected(). */
    private connectWithTimeout;
    /** Connect and run schema. Returns true if a new connection was made, false if already initialized.
     *
     *  On a closed store that is not initialized, rejects with
     *  STORE_CLOSED_NOT_CONNECTED and opens no connection. That includes a
     *  store that was initialized once and has had a query fail on its
     *  connection since: withRetry marks it not initialized, and only this
     *  method marks it initialized.
     *
     *  Closed while it runs, it ends with the step it is at (see close()). What
     *  it is rejected with depends on that step. A step that failed by itself
     *  gives its own error: the connect's (with the real client its passed
     *  deadline: a closed client's connect did not complete in any run), the
     *  schema statement's passed deadline (a closed client did not answer it
     *  in any run), or the rejection the schema was answered with. A
     *  unique-index rejection of the schema is what it is rejected with also
     *  when the close comes later, while the diagnostic row for that rejection
     *  is being written: the write ends at its own limit, and its failure is
     *  not what is reported. Otherwise the next statement is not sent and the
     *  reason is STORE_CLOSED_NOT_SENT: closed during the ns/db step, in the
     *  pause between two schema attempts, or during a connect that completes
     *  all the same. A schema that is answered all the same leaves the store
     *  initialized, and closed. */
    initialize(): Promise<boolean>;
    /**
     * True while initialize() is in flight: from the moment the first connect
     * starts until it has settled either way (connected with the schema
     * applied, or failed).
     *
     * The daemon serves no tool call while this is true. Until the connection
     * is up, a session's project cannot be looked up, and a query made then
     * does not wait for this connect: ensureConnected() opens a second
     * connection of its own and replaces the one being connected. Once it is
     * up, and while the schema is still being applied, isAvailable() says false
     * and yet a query is answered. Not true during a later reconnect.
     *
     * It always ends, after 287 seconds at most: the connect (5 s), each of the
     * three schema attempts (30 s for the ns/db step and 60 s for the schema,
     * with 0.5 s and 1.5 s between attempts) and the wedge record (10 s) are
     * each raced against a deadline, and nothing in initialize() goes through
     * ensureConnected().
     */
    isStarting(): boolean;
    /** S1: run runSchema() with a small bounded retry, owning the schemaApplied
     *  flag. On success sets schemaApplied=true (MONOTONIC — T1: never reset to
     *  false, since the schema is idempotent and persists in the DB once applied);
     *  rethrows the last error so callers (initialize / ensureConnected) can react.
     *  Kept separate from runSchema() so the reconnect path can re-arm the schema
     *  (and thus isAvailable()) without duplicating the retry logic. */
    private applySchemaWithRetry;
    /** SCHEMA-UPGRADE-WEDGE recovery record (C2 pattern). A UNIQUE DEFINE INDEX in
     *  schema.surql was rejected because pre-existing duplicate rows violate it
     *  (subagent / retrieval_outcome / turn_score / identity_chunk / maturity_stage
     *  / causal_chain / artifact.path). The fix is data-PRESERVING dedup
     *  (keep-oldest) which scripts/predeploy-dedup.mjs performs — but for the
     *  CONTENT table `artifact` that delete MUST route through the gcHardDelete
     *  keystone, so we do NOT auto-run it from schema apply. We instead persist a
     *  LOUD maintenance_runs error row that memory_health surfaces as RED, naming
     *  the exact recovery command, so an operator (or an enterprise fleet monitor
     *  polling memory_health) gets an unambiguous, copy-pasteable remediation
     *  rather than a silent degraded daemon. Best-effort: the write itself is
     *  guarded so a failure to record never masks the original schema error.
     *  Not recordMaintenanceRun: the schema has NOT applied — but
     *  maintenance_runs is plain SCHEMALESS-compatible CONTENT.
     *
     *  The row is written with one direct, deadlined query on the connection the
     *  schema apply just used, NOT through queryExec. This runs inside
     *  initialize() and inside a reconnect, and queryExec's ensureConnected()
     *  and withRetry() start or wait for a reconnect from there: when this write
     *  hit its deadline during the first connect it started a reconnect whose own
     *  schema apply came back here and waited for that same reconnect, so
     *  neither settled; inside a reconnect it waited for the reconnect it was
     *  running in. The first connect then never finished (the daemon never
     *  served a hook), and on a store already running every later query hung.
     *
     *  One row per store, once a write of it has succeeded: a store flagged
     *  zombie whose schema never applied tries the apply again on every query,
     *  and each rejection comes here. Two rejections at once (the first
     *  connect's apply and a reconnect's) share one write. A write that fails,
     *  or passes its deadline (it may have landed all the same), is tried again
     *  at the next rejection. memory_health reads the newest row of the job, so
     *  one is enough; the log line is written every time. */
    private static readonly WEDGE_RECORD_TIMEOUT_MS;
    private wedgeRecorded;
    private wedgeRecording;
    private recordSchemaWedgeRecovery;
    /** How long the client's close() is waited for. It resolves when the server
     *  answers the WebSocket close handshake, and a connection the server has
     *  stopped answering on, which is the state a reconnect exists for, never
     *  gets that answer: with Node 22's WebSocket the close of a connected
     *  client was still pending after more than a minute of watching. Awaited
     *  without a limit, as it was until
     *  0.9.4, it held a reconnect at its first step: no new connection was
     *  opened and every query waited on that reconnect (seen with the real
     *  store, a real database and a proxy that goes silent). After this long
     *  the client is told its socket has closed (releaseClient), which stops
     *  its ping timer and has it drop its pending calls (it settles none of
     *  them: retireInFlight and close() do that for the store's queries), and
     *  the socket is left to the server or the network: nothing here can close
     *  it harder. */
    private static readonly CLOSE_TIMEOUT_MS;
    /** Close the current client, waiting CLOSE_TIMEOUT_MS at most; a client
     *  that has not closed by then is released. Never throws. */
    private closeClient;
    /** One entry for each query in flight: called with an error, it ends that
     *  query. A query adds its own on the way in and takes it out when it
     *  settles (deadlineQuery). No query is sent while a reconnect is replacing
     *  the client, so at that moment these are the old client's (retireInFlight).
     *  close() ends whatever is left when the store shuts down, and none is
     *  added after that. */
    private readonly inFlight;
    /**
     * End every query in flight on the client a reconnect is replacing.
     *
     * The client's close() does not settle the calls it has pending: it drops
     * them. Left alone, each such query waited out its own deadline, up to
     * QUERY_DEADLINE_MS after the reconnect, and then flagged the store's
     * connection a zombie: the new, healthy one. That started another
     * reconnect, which left behind whatever was in flight on that connection,
     * and so on for as long as queries kept arriving (seen with the real
     * store, a proxy that goes silent and a five-second deadline: 82
     * reconnects in 40 seconds and 84 of 133 queries failed). Ended here, they
     * are run again on the new client by withRetry() as soon as the reconnect
     * is over, and none is left to pass a deadline on a client that is gone.
     * One that was already a retry fails with CONNECTION_REPLACED.
     *
     * A statement the old connection had already sent may have run on the
     * server, so the second run can repeat a write. That was so before as
     * well, once the deadline had passed (see withRetry).
     */
    private retireInFlight;
    /** End every query in flight, with `reason` as its error. */
    private endInFlight;
    markShutdown(): void;
    private ensureConnected;
    private runSchema;
    /** Whether the client reports a connection, on a store that has not been
     *  closed. A closed store has none to offer, whatever its client says: a
     *  client whose close is not over yet still reports one (seen with the real
     *  store: close() while a reconnect waited for the old connection to close,
     *  then isAvailable() true on a store that sends nothing). */
    private clientConnected;
    isConnected(): boolean;
    getInfo(): {
        url: string;
        ns: string;
        db: string;
        connected: boolean;
    };
    ping(): Promise<boolean>;
    /**
     * Shut the store down and close its connection.
     *
     * Queries still in flight are ended with STORE_CLOSED before this returns,
     * as a reconnect ends those of the client it replaces. Their callers see
     * the failure a few promise jobs later, in the same turn of the event loop:
     * what follows an awaited close() runs before their handlers do. The
     * client's close() settles none of them, so each waited out its own
     * deadline, up to QUERY_DEADLINE_MS after close() had returned, and its
     * timer kept the process from ending for that long (seen with the real
     * store and a proxy that goes silent: close() back after 2 seconds, the
     * query failing 3 seconds later, at its 5-second deadline). They are ended
     * when this call's wait for the client to close is over: after
     * CLOSE_TIMEOUT_MS at most, and at once when a reconnect or another close()
     * had already begun closing that client. Waiting that long saves no answer
     * and ending them sooner would lose none: Node's WebSocket delivers no
     * message once its close() has been called. From the call on, the store
     * sends nothing more (deadlineQuery, runSchema), opens no connection
     * (initialize, ensureConnected) and says it is neither connected nor
     * available. Neither reason is retried.
     *
     * Not ended: a first connect or a reconnect that is under way. It runs to
     * the end of the one step it is at, within that step's own limit, and goes
     * no further: the wait for the old client to close (2 seconds), the
     * connect (5, and up to 2 more to close the client again should the
     * connect complete all the same), the pause between two attempts (1.5 at
     * most), a statement of the schema apply (30 for the ns/db step, 60 for
     * the schema), the pause between two schema attempts (1.5 at most), the
     * diagnostic row (10). A query waiting on a reconnect is refused with
     * STORE_CLOSED_NOT_SENT when that reconnect returns, at whichever step the
     * close came. What a first connect is rejected with depends on the step
     * it was at, and is not always a closed store's reason (see initialize).
     */
    close(): Promise<void>;
    /** 0.7.118: a zombie WS (queries never settle, no error event, isConnected
     *  still true) was observed in production — rpcsInFlight grew unboundedly
     *  while meta.health stayed green and every DB-touching tool hung. Set by
     *  deadlineQuery() on a blown deadline; ensureConnected() treats it as
     *  disconnected even though the SDK disagrees. */
    private zombieSuspect;
    /** 0.8.7: escalation accounting for the failure class ABOVE a zombie WS —
     *  a process so poisoned that even FRESH connections' queries never settle.
     *  See WEDGE_DEFAULTS for the incident and thresholds. */
    private readonly wedge;
    /** Wired by the daemon to its graceful-exit path (exit → spawn-guard
     *  respawn). Unwired embedders (mcp-server.ts standalone, tests) get the
     *  loud log only — a library must not process.exit() on its own. */
    private onIrrecoverableWedge;
    setIrrecoverableWedgeHandler(cb: (info: string) => void): void;
    private fireIrrecoverableWedge;
    /** Run a query function with one retry on retryable failures (connection
     *  drops, blown deadlines, auth-dropped reconnects, a client replaced while
     *  the query was in flight on it). Reconnection is routed
     *  through ensureConnected() so concurrent callers share a single
     *  reconnection attempt instead of racing.
     *
     *  Retry-once safety note (0.7.118): a deadline'd write MAY have executed
     *  server-side, so the retry can double-fire. Post-W2 this is acceptable —
     *  edges carry UNIQUE (in,out) indexes, concepts/memories carry content
     *  seals, subagents carry correlation keys — and the alternative (hanging
     *  forever on a zombie connection) is strictly worse. */
    private withRetry;
    /** All SDK query round-trips route through here. The Promise.race deadline
     *  converts a never-settling zombie query into a typed, retryable error —
     *  withRetry() then forces a reconnect (fresh Surreal instance) and the
     *  daemon self-heals on the next traffic instead of wedging forever. */
    private deadlineQuery;
    queryFirst<T>(sql: string, bindings?: Record<string, unknown>): Promise<T[]>;
    queryMulti<T = unknown>(sql: string, bindings?: Record<string, unknown>): Promise<T | undefined>;
    queryExec(sql: string, bindings?: Record<string, unknown>): Promise<void>;
    /**
     * Execute N SQL statements in a single SurrealDB round-trip.
     * Returns one result array per statement; bindings are shared across all statements.
     *
     * CONTRACT (QA-0.7.121 A2): result-index alignment assumes ONE statement
     * per array element. An element containing embedded ';' statements (e.g.
     * bumpAccessCounts' LET+UPDATE pairs) makes the server return MORE results
     * than elements — fine only when the caller discards the return value.
     * Do not read positional results after passing multi-statement elements.
     */
    queryBatch<T = any>(statements: string[], bindings?: Record<string, unknown>): Promise<T[][]>;
    private safeQuery;
    /** Multi-table cosine similarity search across turns, concepts, memories, artifacts, monologues, and identity chunks. Returns merged results sorted by score.
     *
     * 0.7.26: optional projectId scopes concept/memory/artifact retrieval. Soft
     * filter: rows without project_id (pre-migration) still surface, items with
     * scope='global' always surface, items with project_id matching $pid surface.
     * Pass undefined for cross-project retrieval (legacy behavior). */
    vectorSearch(vec: number[], sessionId: string, limits?: {
        turn?: number;
        identity?: number;
        concept?: number;
        memory?: number;
        artifact?: number;
        monologue?: number;
    }, withEmbeddings?: boolean, projectId?: string): Promise<VectorSearchResult[]>;
    upsertTurn(turn: TurnRecord): Promise<string>;
    getSessionTurns(sessionId: string, limit?: number): Promise<{
        role: string;
        text: string;
    }[]>;
    getSessionTurnsRich(sessionId: string, limit?: number): Promise<{
        turnId: string;
        role: string;
        text: string;
        tool_name?: string;
        tool_result?: string;
        file_paths?: string[];
    }[]>;
    /** Returns true when a new edge row was written, false when a UNIQUE
     *  (in,out) index reported the edge already exists (idempotent no-op).
     *  W2-06 (2026-06-10): with ensureEdgeIndexes() armed, every duplicate
     *  RELATE — hook re-fires, RPC-timeout retries, per-turn re-linking —
     *  surfaces as a unique violation; treating it as success-without-write
     *  is the central backstop that made 92% of production edge rows
     *  impossible to recreate. Callers that need created-vs-existed (e.g.
     *  decay-once) read the boolean; void-style callers are unaffected. */
    relate(fromId: string, edge: string, toId: string): Promise<boolean>;
    ensureAgent(name: string, model?: string): Promise<string>;
    /**
     * The project row that already carries this root key (the oldest one), or
     * "". One read, nothing written: the first step of ensureProjectByRoot, and
     * all that is asked, for a session that has a directory, of a store that is
     * connected but not available. A project that exists only as a row from
     * before root keys (matched by name, claimed by ensureProjectByRoot) is not
     * found here.
     */
    findProjectByRoot(rootKey: string): Promise<string>;
    /**
     * Resolve a project by its root identity (engine/project-identity.ts):
     * `root_key` = sha256 of the normalised real path of the repo root, so two
     * repos with the same directory name are different projects and a renamed
     * checkout is not silently merged with another.
     *
     * Order: an existing row with this root_key; else CLAIM the oldest legacy
     * row with the same display name and no root_key (keeps every edge and
     * project_id that already points at it — the past same-name merge stays
     * merged, later same-name repos get their own rows); else create a row.
     * The claim is a conditional UPDATE on one record (`WHERE root_key IS
     * NONE`), so two claimers cannot both take the same legacy row. root_key is
     * indexed but NOT unique (an index build over existing rows must never be
     * able to fail at boot); callers serialise per key in-process and lookups
     * take the oldest row, so a lost race cannot split a project.
     */
    ensureProjectByRoot(rootKey: string, rootPath: string, name: string): Promise<string>;
    /** Set a session row's project when it has none (lazy resolution for a
     *  session that started without SessionStart). Never re-points a session. */
    stampSessionProject(surrealSessionId: string, projectId: string): Promise<void>;
    /**
     * The project a Claude Code session's own row records: of the session rows
     * with this session id that carry a project, the one started most recently.
     * (A row keeps the project it was first given; it is never re-pointed.) ""
     * when there is none, when the stored value is not a project record id, or
     * when that project no longer exists — an older row is not tried instead.
     *
     * This is how a session gets its project back when the daemon has lost its
     * in-memory state (restart, stale-session reap, eviction) and no hook has
     * reported a working directory yet — see ensureSessionProject. Only the
     * session's own id is used as the key; nothing here can hand a session a
     * project it was not in.
     */
    projectOfSession(kcSessionId: string): Promise<string>;
    createTask(description: string, projectId?: string): Promise<string>;
    createSession(agentId?: string, kcSessionId?: string, projectId?: string): Promise<string>;
    /** Idempotent session-row resolver. If a session row already exists for the
     *  given Claude Code session id, returns it; otherwise creates one. Used by
     *  UserPromptSubmit for a session that has no row in memory: one recreated
     *  after the daemon lost its state, or one whose SessionStart wrote no row
     *  (the hook did not arrive, failed, or ran while the store was not
     *  available). Without this its turns are ingested but belong to no
     *  session. (This used to say Claude Code does not fire SessionStart on
     *  resume. It does, with source "resume".)
     *
     *  0.7.29: also backfills the project_id field on existing rows that
     *  predate project-scope persistence. Idempotent: only sets when NONE. */
    ensureSessionRow(kcSessionId: string, agentId?: string, projectId?: string): Promise<string>;
    /** Increment turn_count by 1 and bump last_active. Called from
     *  UserPromptSubmit (0.7.12+) — the reliable hook that fires at turn
     *  start. Earlier versions did this from Stop, which is dropped/timed-out
     *  often enough to leave session.turn_count chronically undercounted. */
    bumpSessionTurn(sessionId: string): Promise<void>;
    /** Add the per-turn input/output token deltas to the session row's
     *  cumulative totals. Called from Stop (when the assistant response
     *  has been transcribed and token usage is known) and PreCompact (to
     *  flush any tokens accrued mid-compaction). No-op when both deltas
     *  are zero, which is the common-no-tokens-accrued path. */
    addSessionTokens(sessionId: string, inputTokens: number, outputTokens: number): Promise<void>;
    /** A session start's new row is in use. Never opens a row someone has
     *  claimed: an end that claimed the row before this landed keeps it (until
     *  0.9.4 this opened it again under the end's claim). */
    markSessionActive(sessionId: string): Promise<void>;
    markSessionEnded(sessionId: string): Promise<void>;
    /**
     * Atomically claim a session for cleanup. Only one worker wins per session.
     *
     * Sets cleanup_completed = true and ended_at = time::now() in a single
     * conditional UPDATE. Returns true when this caller won the claim (a row
     * was matched and updated), false when another worker already claimed it
     * (or the record does not exist).
     *
     * `by` says who is claiming, and is kept on the row as cleanup_by: the
     * session's own end ("session_end") or the cleanup that another session's
     * start runs ("deferred"). The one claim that succeeds on a row already
     * closed is a session's own end on a row the cleanup closed: that cleanup
     * can only guess that a session is over, the session's end knows it, and
     * its work (the handoff file, the drain) is done by nobody else. The same
     * holds for a row closed with no claimant recorded. Only code of a version
     * before 0.9.4 closes a row so (markSessionEnded has no caller), and a
     * session this version holds is never put on a closed row (session start
     * writes a new one; ensureSessionRow reopens the cleanup's or writes one):
     * such code, at work on the same database, closed it under the running
     * session, as the cleanup of 0.9.3 did.
     *
     * And a stranded claim: one that still carries its token
     * STRANDED_CLAIM_AFTER after it was made. Whoever finishes its work clears
     * the token (clearSessionClaim), so that one never did, and what the
     * session said would be queued by nobody.
     *
     * Callers MUST roll back via releaseSessionClaim() if the follow-up work
     * (e.g. CREATEing pending_work rows) fails, otherwise the session will
     * never be retried by deferred cleanup. On successful cleanup completion,
     * callers SHOULD call clearSessionClaim() so the cleanup_claim_token does
     * not linger on the row (it accumulates otherwise).
     *
     * Retry idempotency: queryFirst() wraps every call in withRetry(), which
     * retries on connection error. The WHERE clause accepts either "row not
     * yet claimed" OR "row already claimed by us (token matches)". So if the
     * first attempt landed but the response was lost and withRetry re-runs,
     * the second branch fires, RETURN BEFORE is non-empty, and we correctly
     * report won=true on the retry.
     *
     * The cleanup_claim_token field is schemaless — schema rev still pending
     * (Agent F3 owns the schema patch), but SCHEMALESS accepts the field
     * without a definition, so the runtime path can land ahead of schema.
     */
    claimSessionForCleanup(sessionId: string, by: CleanupClaimant): Promise<boolean>;
    /**
     * Roll back a prior claimSessionForCleanup() when the follow-up work failed.
     * Resets cleanup_completed = false and clears ended_at so deferredCleanup
     * picks the session up again on next boot. Also clears the claim token so
     * a fresh claim attempt starts from a clean slate.
     *
     * Only the claim `by` made is given back: when the session's own end has
     * taken the cleanup's claim over in the meantime, the cleanup's release
     * changes nothing. A claim is told by who made it, not by its token: a
     * cleanup held up for longer than STRANDED_CLAIM_AFTER gives back the claim
     * of the cleanup that took the row again in the meantime, and the next
     * session start takes the row once more.
     */
    releaseSessionClaim(sessionId: string, by: CleanupClaimant): Promise<void>;
    /**
     * Open again a row that the cleanup of another session's start closed
     * while this row's session was still running. Called at that session's
     * prompts and Stops. True when the row was reopened. (A row closed with no
     * claimant, by code of an earlier version, is not opened here: the
     * session's own end takes it over, see claimSessionForCleanup.)
     *
     * Only a row the cleanup closed (never one the session's own end closed,
     * so a write that arrives after the end changes nothing), and only the
     * newest row of its conversation: a row the conversation has left behind
     * (it compacted or was resumed) was rightly closed. The row's own values
     * are read first because a subquery in an UPDATE's WHERE does not see the
     * row being updated ($parent and $this are empty there, SurrealDB 3.1.4).
     */
    reopenSessionTakenByCleanup(sessionId: string): Promise<boolean>;
    /**
     * Clear the cleanup_claim_token after successful cleanup completion. Leaves
     * cleanup_completed = true so the session stays "done"; only the token is
     * reset so it does not accumulate across re-runs on the same record. Safe
     * to call multiple times (idempotent on the NONE write).
     *
     * A claim without its token is a finished one; a token left on is read,
     * STRANDED_CLAIM_AFTER later, as a claim nobody finished. So only the
     * claim `by` made is cleared: the cleanup that finishes after the
     * session's own end took its claim over leaves that end's token alone.
     * (Told by who made it, as in releaseSessionClaim. A cleanup clears only
     * after its own writes for the row are settled, so a token it clears for
     * another cleanup is still the token of a row whose work is queued.)
     */
    clearSessionClaim(sessionId: string, by: CleanupClaimant): Promise<void>;
    /**
     * The session rows the cleanup of a session start may take: not marked
     * cleaned up, or marked by a claim that was never finished (a stranded
     * claim, see claimSessionForCleanup); started more than two minutes ago;
     * and not the current row of a session that shows signs of running. Two
     * things say that it does:
     *
     *  - `running`: row ids the caller knows to be current rows of running
     *    sessions (GlobalPluginState.runningSessionRowIds);
     *  - the row itself: it was used within `recentMs` and is the newest row
     *    of its conversation. This is all that is known after a daemon restart,
     *    and all the in-process server knows of other processes' sessions.
     *
     * A row its conversation has left behind (a newer row exists: it compacted
     * or was resumed) is not held back however recently it was used, and
     * neither is a row with no conversation id.
     *
     * Three plain statements. As one statement, with the newest-row test as a
     * subquery per row, it read the whole table and took 105 ms on 3,000 rows
     * where these take 15 (SurrealDB 3.1.4).
     */
    getOrphanedSessions(limit?: number, running?: readonly string[], recentMs?: number): Promise<{
        id: string;
        started_at: string;
        kc_session_id: string | null;
        project_id?: unknown;
    }[]>;
    /**
     * The turns a conversation has stored since its last extraction was queued
     * (with a role, those of that role only); all of them when none ever was.
     *
     * An extraction reads its conversation's most recent turns when it is
     * fetched, which is after it was queued, so a turn stored before an item
     * was queued is read by that item. Every coalesced_extraction item of the
     * conversation counts, whatever its status, archived ones included (queue
     * rows are never deleted): one waiting reads the turns when it is fetched;
     * one parked reads them when an operator queues it again
     * (scripts/unpark-work.mjs); and the turns of one that failed, was
     * parked and dismissed, or was archived by the seven-day purge are not
     * queued again by a count, only turns stored after it. A turn stored at
     * the instant an item was queued counts as read by it.
     *
     * Both instants are the database's own: turn.timestamp and
     * pending_work.created_at default to time::now(), no writer sets them, and
     * a JSON-Lines restore keeps both as they were.
     * The index is named because the planner otherwise serves this through
     * the work-type index, reading every extraction item ever queued (10-16 ms
     * at 5,440 rows on SurrealDB 3.1.4; 0.3-0.7 ms by the conversation).
     */
    countTurnsSinceLastExtraction(kcSessionId: string, role?: "user" | "assistant"): Promise<number>;
    linkSessionToTask(sessionId: string, taskId: string): Promise<void>;
    linkTaskToProject(taskId: string, projectId: string): Promise<void>;
    linkAgentToTask(agentId: string, taskId: string): Promise<void>;
    linkAgentToProject(agentId: string, projectId: string): Promise<void>;
    /**
     * BFS expansion from seed nodes along typed edges, with batched per-hop queries.
     * Uses multi-edge traversal (LIMIT 25 forward, LIMIT 10 reverse) to bound fan-out.
     */
    /**
     * Tag-boosted concept retrieval: extract keywords from query text,
     * find concepts tagged with matching terms, score by cosine similarity.
     * Returns concepts that pure vector search might miss due to embedding mismatch.
     */
    tagBoostedConcepts(queryText: string, queryVec: number[], limit?: number): Promise<VectorSearchResult[]>;
    /**
     * Lexical / sparse retrieval arm — the BM25 companion to vectorSearch() in the
     * hybrid pipeline. Runs a FULLTEXT (BM25) query over the *_fts_idx indexes
     * (schema.surql) and returns matches ranked by summed BM25 across query terms.
     * Terms are OR'd (one @n@ match-ref each) for RECALL: exact-term / rare-token /
     * code-identifier queries that the dense embedding ranks poorly still surface.
     * Re-ranks by term-frequency when the server returns all-zero BM25 (SurrealDB
     * #7290 — the fresh/near-empty-index corpus-stats edge case). Per-table failures
     * (e.g. index not yet built on a fresh install) are swallowed, not fatal.
     *
     * Each table is read with the live-row predicate the vector search uses for
     * it (vectorSearch() here, findRelevantSkills() in skills.ts): no superseded
     * concept, no pruned turn, no memory that is superseded, resolved or
     * archived, no skill that is not active. Until 0.9.4 the memory and skill
     * arms had no such predicate, and this arm handed those rows to context.
     */
    fulltextSearch(queryText: string, limits?: {
        turn?: number;
        concept?: number;
        memory?: number;
        artifact?: number;
        skill?: number;
    }, 
    /** Same soft project scope as vectorSearch: rows of this project, legacy
     *  rows without a project, and (for knowledge tables) scope='global' rows.
     *  Omit for the legacy cross-project search. Skills stay global. */
    projectId?: string): Promise<VectorSearchResult[]>;
    /**
     * Which of these rows are no longer current: marked so (LIVE_ROW_CONDITION,
     * by table), or no longer there. For a context that is kept in memory and
     * used again later (the prefetch cache): its rows were current when it was
     * built, and may have been superseded, resolved, forgotten, deactivated,
     * pruned or deleted since, by this process or by another one.
     *
     * An id that is not a plain record id is not looked up and is not reported:
     * the recent turns a context takes from the previous session carry a made-up
     * one. One round trip, a statement per table. Throws what the query throws:
     * the caller decides what a context that could not be checked is worth.
     */
    notLiveAmong(ids: Array<string | unknown>): Promise<string[]>;
    graphExpand(nodeIds: string[], queryVec: number[], hops?: number): Promise<VectorSearchResult[]>;
    /** 0.7.121 — counter side-table. The old per-retrieval
     *  `UPDATE <row> SET access_count += 1` rewrote the ENTIRE row (embedding
     *  included, 4–12KB) into surrealkv's append-only value log on every bump:
     *  measured production damage was a 63.8GB vlog wrapping ~0.3GB of live
     *  data (~200× write amplification; 2026-06-12 forensics). Bumps now land
     *  in tiny `access_stats` rows (deterministic id = target id with ':'→'_';
     *  ~100B/version). Two safety valves keep legacy readers correct:
     *  - AMORTIZED ROW SYNC: at most once per 7 days per row, the real row's
     *    access_count/last_accessed are refreshed from the side table — the
     *    WHERE gate means a no-op sync writes NO row version. Keeps
     *    maintenance/GC predicates that read row.last_accessed within a week
     *    of truth instead of frozen forever.
     *  - SCORING MERGE: fetchAccessDeltas() lets the hot path see exact
     *    counts (graph-context merges before WMR scoring).
     *  Field is named `hits` (not `count`) — `count` collides with the
     *  SurrealQL function in SET expressions. */
    bumpAccessCounts(ids: Array<string | unknown>): Promise<void>;
    /** 0.7.121 — exact access counts for scoring: row's (possibly week-stale)
     *  access_count + un-synced side-table delta. Direct record fetches, O(1)
     *  per id. Returns Map<targetId, {hits, syncedHits}> for ids that have any
     *  side-table row. */
    fetchAccessDeltas(ids: Array<string | unknown>): Promise<Map<string, number>>;
    /** W2-07 (2026-06-10): returns { id, existed } — `existed: true` when the
     *  content resolved to a pre-existing concept (exact or >0.92-cosine dedup,
     *  including race-recovery paths). commitConcept uses the flag to skip
     *  re-running hierarchy/related_to link scans for recurring concepts — the
     *  per-turn re-wiring that produced ×4,541 duplicate edges on hot pairs. */
    upsertConcept(content: string, embedding: number[] | null, source?: string, provenance?: ConceptProvenance, projectId?: string, embeddingTarget?: string): Promise<{
        id: string;
        existed: boolean;
    }>;
    /** W2-09 (2026-06-10): returns { id, existed } — `existed: true` when the
     *  path-unique dedup resolved to a pre-existing artifact row. commitArtifact
     *  uses the flag to skip re-running the artifact_mentions link scan on every
     *  re-edit of the same file (~5 duplicate edges + one wasted embed per
     *  Write/Edit before the fix). */
    createArtifact(path: string, type: string, description: string, embedding: number[] | null, projectId?: string): Promise<{
        id: string;
        existed: boolean;
    }>;
    createMemory(text: string, embedding: number[] | null, importance: number, category?: string, sessionId?: string, projectId?: string, embeddingTarget?: string, 
    /** Provenance tag stored in `source` (defaults to the category). Lets a
     *  caller's writes be counted separately, e.g. supersede's session cap. */
    sourceTag?: string): Promise<string>;
    createMonologue(sessionId: string, category: string, content: string, embedding: number[] | null, 
    /** The work item's project. Stored so the wake-up briefing and retrieval
     *  only show a project its own traces. */
    projectId?: string): Promise<string>;
    /**
     * Active core-memory entries, priority DESC.
     *
     * @param tier      0 (always loaded) or 1 (session-pinned); omit for all
     * @param sessionId scope tier-1 rows to one session. Tier 1 is documented as
     *   "pinned for the CURRENT session", but this query had no session filter
     *   and nothing deactivates the rows at SessionEnd, so every tier-1 directive
     *   ever written kept loading into every later session — including entries
     *   that say "this session" in their own text, and campaign pins for versions
     *   that already shipped. Callers rendering context MUST pass this. Rows with
     *   no session_id are the bootstrap-seeded ones and stay global; management
     *   surfaces (the core_memory `list` action, the UI) deliberately omit it so
     *   an operator can still see and clean up everything.
     */
    getAllCoreMemory(tier?: number, sessionId?: string): Promise<CoreMemoryEntry[]>;
    createCoreMemory(text: string, category: string, priority: number, tier: number, sessionId?: string): Promise<string>;
    updateCoreMemory(id: string, fields: Partial<Pick<CoreMemoryEntry, "text" | "category" | "priority" | "tier" | "active">>): Promise<boolean>;
    deleteCoreMemory(id: string): Promise<void>;
    /** Latest handoff note of ONE project. No project → null: handoff notes are
     *  model-written summaries of a project's session, and an unscoped lookup
     *  handed repo A's note to whichever repo started next. Legacy notes without
     *  a project_id are therefore never shown again (not deleted).
     *
     *  Only a note that is still active is shown: one that was archived
     *  (forgotten), superseded or resolved is passed over for the newest note
     *  that is active. Memory consolidation leaves handoff notes alone (see
     *  consolidateMemories), so the newest note is not archived as a duplicate
     *  of an older one. A note that an earlier version archived that way is
     *  passed over like any other archived note. A note written again in the
     *  words of an older one is a new row (see createMemory), so the newest row
     *  is the note written last. */
    getLatestHandoff(projectId?: string): Promise<{
        text: string;
        created_at: string;
    } | null>;
    countResolvedSinceHandoff(handoffCreatedAt: string, projectId?: string): Promise<number>;
    getAllIdentityChunks(): Promise<{
        text: string;
    }[]>;
    /** Recent monologue traces of ONE project. Legacy rows without a project_id
     *  and calls without a project return nothing (fail closed). */
    getRecentMonologues(limit?: number, projectId?: string): Promise<{
        category: string;
        content: string;
        timestamp: string;
    }[]>;
    /** Last turns of the most recent OTHER session of the same project. Without
     *  a project there is no "previous session" to show: picking the newest
     *  session globally showed a new session in repo B the last turns of repo A. */
    getPreviousSessionTurns(currentSessionId?: string, limit?: number, projectId?: string): Promise<{
        role: string;
        text: string;
        tool_name?: string;
        timestamp: string;
    }[]>;
    getUnresolvedMemories(limit?: number): Promise<{
        id: string;
        text: string;
        importance: number;
        category: string;
    }[]>;
    getRecentFailedCausal(limit?: number): Promise<{
        description: string;
        chain_type: string;
    }[]>;
    resolveMemory(memoryId: string): Promise<boolean>;
    updateUtilityCache(memoryId: string, utilization: number): Promise<void>;
    getUtilityFromCache(ids: string[]): Promise<Map<string, number>>;
    getUtilityCacheEntries(ids: string[]): Promise<Map<string, UtilityCacheEntry>>;
    /**
     * Time-relative scheduling gate for maintenance jobs. Returns true when
     * either (a) no prior run is recorded, (b) the last run is older than
     * maxDaysSince, or (c) the row count exceeds the absolute floor.
     *
     * Without this gate, absolute-count floors (count<=200/2000/50) meant
     * brand-new installs got zero maintenance for weeks or months until the
     * graph organically grew large enough to cross the floor. Now a fresh
     * install runs each job once in the first session (baselining), then
     * weekly, plus any time volume crosses the legacy floor.
     *
     * E11 (failure backoff): E1 now records status='error' rows for jobs that
     * throw (via runJob's finally). Without a backoff, a PERMANENTLY-failing job
     * hot-loops: its newest row is an error (not a success), so the time gate
     * above treats it as "due" and re-runs it every boot — wasting the scan on a
     * job that cannot succeed (e.g. a SurrealQL parse error that survives until
     * the next release). Mirroring auto-drain's fast-fail cooldown, if the most
     * recent row for this job is status='error' AND younger than
     * FAILURE_BACKOFF_MS, we skip the retry until the cooldown elapses. A fresh
     * daemon (newer dist) is unaffected: the error row pre-dates its boot only by
     * the cooldown window at most, so a real fix retries within ~30 min.
     */
    private static readonly FAILURE_BACKOFF_MS;
    private shouldRunMaintenance;
    private recordMaintenanceRun;
    runMemoryMaintenance(): Promise<void>;
    garbageCollectMemories(): Promise<number>;
    garbageCollectConcepts(): Promise<number>;
    /**
     * True if a pending+active pending_work row of `workType` already exists in
     * ANY session — the enqueue gate for session-end + deferred-cleanup.
     *
     * causal_graduate / soul_* builders run GLOBAL eligibility queries, so ONE
     * pending row of a type drains ALL eligible work; enqueuing one per session
     * just piles up self-completing empties that inflate the DRAIN-NOW banner
     * (the recurring empty-drain report, 2026-06-18). Checks `pending` ONLY (not
     * `processing`): a stuck processing row is recovered by the 10-min stale-
     * recovery in fetch_pending_work, so this gate cannot starve graduation.
     * Only an item the queue would serve counts: one below its retry bound, as
     * the queue's claim asks (MAX_WORK_ATTEMPTS). One pending at the bound is
     * parked by the next claim and does no work (since 0.9.4).
     */
    hasPendingWorkOfType(workType: string): Promise<boolean>;
    /**
     * True when an item of this type is waiting for this conversation.
     *
     * An extraction reads its conversation's turns when it is fetched, not when
     * it is queued, so one that is waiting covers whatever the conversation has
     * said by then: session end and the cleanup of a session start write no
     * second one. By status, as above, and not by the queue's unique key: a
     * new item's key ends in "NONE" until the item is next written, so the
     * index refuses a second item only for as long as the first was never
     * touched. "pending" only: an item being processed has read its turns.
     * And one below its retry bound, as above: one at the bound is parked by
     * the next claim and reads nothing, and the index accepts a new item beside
     * it once it has been written again.
     */
    hasPendingWorkFor(conversationId: string, workType: string): Promise<boolean>;
    /**
     * Archive pending_work rows older than 7 days, whatever their status except "parked".
     *
     * The queue is consumer-pull (subagents call fetch_pending_work). Without
     * this purge, stale items from long-gone sessions accumulate and pollute
     * health metrics. 7d is well past the useful window — extraction work for
     * a week-old session has missed its tagging window, and graduation work
     * will be re-enqueued by future maintenance if still relevant.
     */
    purgeStalePendingWork(): Promise<number>;
    /**
     * Hard-delete old retrieval_outcome rows beyond the retention window.
     *
     * retrieval_outcome is the fastest-growing table — ~5-15 rows per turn, each
     * carrying a 1024-dim query_embedding (~4-8 KB) — and is pure ACAN training
     * telemetry, NOT knowledge (the D4 no-DELETE-content-tables lint exempts it).
     * The trainer only ever reads the most recent MAX_TRAINING_SAMPLES (15K);
     * older rows have zero value. Keep 2x the window (30K) for margin and
     * hard-delete the rest so the table — the dominant disk consumer at scale —
     * stays bounded instead of growing forever.
     */
    purgeOldRetrievalOutcomes(): Promise<number>;
    /**
     * Hard-delete old turn_score rows beyond the retention window.
     *
     * turn_score is per-turn scoring TELEMETRY (one composite per turn), NOT
     * knowledge — it is absent from the D4 no-DELETE-content-tables lint's
     * CONTENT_TABLES list, exactly like retrieval_outcome. It was the one
     * telemetry table with no retention (K29): on a long-lived per-host daemon
     * it grows ~1 row/turn forever, and observability.ts / soul.ts range-scan it
     * by created_at. Mirror purgeOldRetrievalOutcomes: keep the most-recent
     * RETAIN rows and hard-delete the rest so the table stays bounded. Uses
     * ts_created_idx (K8) for the ORDER BY and the DELETE predicate.
     */
    purgeOldTurnScores(): Promise<number>;
    /** E1: bound maintenance_runs (telemetry — runJob writes a row per job per
     *  cycle, ~24/day, forever). Mirror purgeOldTurnScores: keep the most-recent
     *  RETAIN rows by ran_at, hard-delete older. DELETE OK (telemetry, D4-exempt;
     *  uses maintenance_runs_ran_at_idx). The newest-row-per-job memory_health
     *  reader is unaffected (latest rows are always retained). */
    purgeOldMaintenanceRuns(): Promise<number>;
    /** M4: bound compaction_checkpoint (telemetry — one row per compaction per
     *  session, written forever by the compaction path; src/engine/surreal.ts
     *  CREATE compaction_checkpoint). It was the one checkpoint/telemetry table
     *  with NO retention: on a long-lived per-host daemon it grows without bound,
     *  one row per compaction. Mirror purgeOldMaintenanceRuns: keep the
     *  most-recent RETAIN rows by created_at, hard-delete older.
     *
     *  DELETE OK: compaction_checkpoint is TELEMETRY, NOT a content table — it is
     *  absent from the D4 no-DELETE-content-tables lint's CONTENT_TABLES list and
     *  from gc.ts GC_CONTENT_TABLES, exactly like turn_score / maintenance_runs.
     *  Nothing points AT a checkpoint row (its only cross-ref is the OUTBOUND
     *  memory_id string back-pointer, which gc.ts NULLs when a memory is deleted),
     *  so deleting old rows dangles nothing. Uses cc_created_idx for the ORDER BY
     *  and the DELETE predicate. The pending/failed-checkpoint reader
     *  (getPendingCompactionCheckpoints) is unaffected: those are the freshest
     *  rows and are always retained well within RETAIN. */
    purgeOldCompactionCheckpoints(): Promise<number>;
    archiveOldTurns(): Promise<number>;
    consolidateMemories(embedFn: (text: string) => Promise<number[]>): Promise<number>;
    getSessionRetrievedMemories(sessionId: string): Promise<{
        id: string;
        text: string;
    }[]>;
    markSurfaceable(memoryId: string): Promise<void>;
    getDueMemories(limit?: number): Promise<{
        id: string;
        text: string;
        importance: number;
        fib_index: number;
        surface_count: number;
        created_at: string;
    }[]>;
    createCompactionCheckpoint(sessionId: string, rangeStart: number, rangeEnd: number): Promise<string>;
    completeCompactionCheckpoint(checkpointId: string, memoryId: string): Promise<void>;
    getPendingCheckpoints(sessionId: string): Promise<{
        id: string;
        msg_range_start: number;
        msg_range_end: number;
    }[]>;
    isAvailable(): boolean;
    private _reflectionSessions;
    clearReflectionCache(): void;
    /** Returns the subset of session ids that have at least one reflection.
     *
     *  K18: the per-turn caller (graph-context.ts reflectionBoost) only ever
     *  checks `.has(sessionId)` for the sessionIds present in the CURRENT result
     *  set. The old form `SELECT session_id FROM reflection GROUP BY session_id`
     *  full-scanned the entire (forever-growing) reflection table into an
     *  unbounded Set on every turn. When called WITH the result-set ids we run a
     *  targeted `WHERE session_id IN $ids` (served by reflection_session_idx),
     *  bounding the work to |ids| — not the table. The set returned is membership-
     *  equivalent for those ids, so the caller's `.has()` checks are unchanged.
     *
     *  Back-compat: a no-arg call keeps the cached full-membership behaviour but
     *  BOUNDS it with a LIMIT so a pathological reflection table can't blow up
     *  the Set. The targeted path is NOT cached (the answer is id-set-specific).
     *  Param is OPTIONAL so the build stays valid regardless of caller-edit order. */
    getReflectionSessionIds(sessionIds?: string[]): Promise<Set<string>>;
    private static readonly FIB_DAYS;
    advanceSurfaceFade(memoryId: string): Promise<void>;
    resolveSurfaceMemory(memoryId: string, outcome: "engaged" | "dismissed"): Promise<void>;
    dispose(): Promise<void>;
}
export { assertRecordId, assertValidEdge, VALID_EDGES };
