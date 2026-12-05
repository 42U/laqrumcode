import { Surreal, RecordId } from "surrealdb";
import { MAX_WORK_ATTEMPTS } from "./work-queue.js";
import { randomUUID, createHash } from "node:crypto";
import { swallow, isUniqueViolation, safeId, RECORD_ID_RE } from "./errors.js";
import { log } from "./log.js";
import { loadSchema } from "./schema-loader.js";
import { parseDatetimeMs } from "./observability.js";
import { MONOLOGUE_CATEGORIES } from "./daemon-types.js";
import { registerSurrealSupervisorStore } from "./bootstrap.js";
import { redactFields, redactForWrite, WriteGuardRefusal } from "./write-guard.js";
/** SurrealDB transaction-conflict detector. Used to differentiate expected
 *  contention (silent retry/swallow) from real errors that should surface
 *  via swallow.warn. Structured-field check first (err.kind/err.name) before
 *  the message regex so the driver's typed errors are recognized without
 *  string parsing. Regex covers "tx", "transaction", "conflict", "lock",
 *  plus SurrealDB-specific retry shapes: versionstamp (KV-version mismatch),
 *  rpcerror, busy, retryable. */
function isTransactionConflict(e) {
    if (!e || typeof e !== "object")
        return false;
    const o = e;
    if (typeof o.kind === "string" && /tx|conflict|retry|busy/i.test(o.kind))
        return true;
    if (typeof o.name === "string" && /tx|conflict|retry|busy|rpcerror/i.test(o.name))
        return true;
    if (typeof o.message !== "string")
        return false;
    return /tx|transaction|conflict|lock|versionstamp|rpcerror|busy|retryable/i.test(o.message);
}
/** Record with a vector similarity score from SurrealDB search */
// ── Lexical (BM25) query-keyword extraction ───────────────────────────────────
// Basic English stopword removal so the per-term OR full-text query isn't built
// from function words. BM25's IDF already down-weights common terms, so this is a
// lighter list than the tag arm's aggressive noise filter (tagBoostedConcepts).
const FTS_STOPWORDS = new Set([
    "the", "a", "an", "is", "are", "was", "were", "be", "been", "being", "have", "has", "had", "do", "does", "did",
    "will", "would", "could", "should", "can", "may", "might", "to", "of", "in", "for", "on", "with", "at", "by",
    "from", "as", "into", "about", "and", "or", "but", "if", "so", "not", "no", "this", "that", "these", "those",
    "it", "its", "you", "we", "they", "my", "your", "our", "their", "what", "which", "who", "how", "when", "where",
    "why", "all", "any", "some", "more", "just", "than", "then", "over", "under", "such", "also", "there", "here",
]);
const FTS_MAX_TERMS = 6;
/** Distinctive query keywords for the lexical (BM25) arm — lowercase, depunct, destopword, capped. */
export function extractFtsTerms(queryText) {
    return queryText.toLowerCase().replace(/[^a-z0-9\s-]/g, "").split(/\s+/)
        .filter((w) => w.length > 2 && !FTS_STOPWORDS.has(w))
        .slice(0, FTS_MAX_TERMS);
}
/** Summed term-frequency of `terms` in `text` — BM25 fallback for the SurrealDB
 *  #7290 fresh/near-empty-index edge case where search::score returns all-zero. */
function ftsTermFrequency(text, terms) {
    const t = text.toLowerCase();
    return terms.reduce((acc, term) => acc + (t.split(term).length - 1), 0);
}
function assertRecordId(id) {
    if (!RECORD_ID_RE.test(id)) {
        // String() so a non-string id (e.g. an object passed by mistake) produces
        // the intended error instead of crashing the error path itself.
        throw new Error(`Invalid record ID format: ${String(id).slice(0, 40)}`);
    }
}
/** K9 — TOTAL, scan-direction-independent keep/drop tie-break for the
 *  consolidateMemories dedup passes. Returns true iff the OUTER-loop row should
 *  be the keeper. The comparison is a strict total order: importance, then a
 *  secondary key (access_count; pass a constant for importance-only tables),
 *  then a final deterministic tie-break on the record-id STRING. The id tier is
 *  what makes the decision symmetric — for any unordered pair {a,b}, evaluating
 *  keepOuter(a,b) and keepOuter(b,a) elects the SAME row, so two passes that
 *  visit the pair in opposite order can never each archive the other (the
 *  mutual-archive K9 targets). When the outer row loses every tier it is
 *  dropped, never kept-by-default. */
function consolidateKeepOuter(outerImp, innerImp, outerSecondary, innerSecondary, outerId, innerId) {
    if (outerImp !== innerImp)
        return outerImp > innerImp;
    if (outerSecondary !== innerSecondary)
        return outerSecondary > innerSecondary;
    // Total final tie-break: outer keeps iff its id sorts strictly greater.
    // Equal ids cannot occur (id != self is enforced in the dupe query), so this
    // is never a self-keep; the relation is antisymmetric and direction-stable.
    return outerId > innerId;
}
/**
 * Consolidation: the condition under which a duplicate may be archived in
 * favour of `keep`, namely that `keep` is itself still current, read in
 * the statement that archives. `keep` is a record id the caller has passed
 * through assertRecordId. A pass reads its rows first and archives later, and
 * a tool call is not held up by the weekly job: a row superseded or forgotten
 * in between would otherwise still have its current duplicate archived in its
 * favour, and neither would be left in retrieval.
 */
const keeperStillCurrent = (keep, isCurrent) => `count(SELECT id FROM ${keep} WHERE ${isCurrent}) > 0`;
/** Consolidation Pass 4: skill rows that are never archived as a duplicate —
 *  shipped seed rows and boot-reconcile forks of them (see seed-skills.ts and
 *  maintenance.seedSkillsFromJson). Exported for the unit test. */
export function isProtectedSkill(row) {
    return row.source === "seed" || (typeof row.forked_from_seed === "string" && row.forked_from_seed.length > 0);
}
/** K21 — read-time mean for memory_utility_cache rows. The race-free writer
 *  stores commutative accumulators (util_sum, retrieval_count) instead of a
 *  materialized running average; the mean is util_sum/retrieval_count. Legacy
 *  rows written before K21 carry a materialized avg_utilization and util_sum
 *  IS NONE — fall back to that. Returns null when neither is derivable.
 *  Exported for unit tests (test/fix-k21-utility-cache-race.test.ts). */
export function utilityMean(row) {
    if (row.util_sum != null && row.retrieval_count != null && row.retrieval_count > 0) {
        return row.util_sum / row.retrieval_count;
    }
    return row.avg_utilization ?? null;
}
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
export function selectUnreferencedTurns(candidates, referencedMemoryIds, limit) {
    const inUse = new Set();
    for (const m of referencedMemoryIds)
        inUse.add(String(m));
    const out = [];
    for (const row of candidates) {
        if (inUse.has(row.sid))
            continue;
        out.push(row);
        if (out.length >= limit)
            break;
    }
    return out;
}
/** K14 — restore chronological (oldest→newest) order for a page fetched
 *  `ORDER BY timestamp DESC` off the session index. We sort ascending on the
 *  selected `timestamp` rather than a bare `.reverse()`: a reverse assumes the
 *  driver returned a perfectly monotonic page, whereas an explicit key sort is
 *  correct regardless. STABLE by construction (the original array index breaks
 *  ties), so rows with a missing/unparseable timestamp — e.g. unit-test stubs
 *  that omit the field — keep their incoming order instead of being shuffled. */
function sortByTimestampAsc(rows) {
    // Map a missing/unparseable timestamp to a single sentinel so the comparator
    // stays a clean total order (no NaN returns). When every row lacks a
    // timestamp they all share the sentinel and the index tiebreak preserves
    // input order — exactly the stable-no-op the test stubs rely on.
    const parse = (v) => {
        if (v == null)
            return -Infinity;
        const t = new Date(v).getTime();
        return Number.isNaN(t) ? -Infinity : t;
    };
    return rows
        .map((row, i) => ({ row, i, t: parse(row.timestamp) }))
        .sort((a, b) => (a.t === b.t ? a.i - b.i : a.t - b.t))
        .map((d) => d.row);
}
/** Parse a `"table:key"` string into a SurrealDB RecordId for binding into
 *  parameters of typed `record<...>` fields. Throws if the input is not a
 *  well-formed record id. */
function toRecordId(id) {
    assertRecordId(id);
    const colon = id.indexOf(":");
    return new RecordId(id.slice(0, colon), id.slice(colon + 1));
}
/** Whitelist of valid SurrealDB edge table names — prevents SQL injection via edge interpolation. */
const VALID_EDGES = new Set([
    // Semantic edges
    "responds_to", "mentions", "related_to",
    "narrower", "broader", "about_concept", "reflects_on",
    // Skill edges
    "skill_from_task", "skill_uses_concept",
    // Structural pillar edges
    "owns", "performed", "task_part_of", "session_task",
    "produced", "derived_from", "relevant_to", "used_in", "artifact_mentions",
    // Causal edges
    "caused_by", "supports", "contradicts", "describes",
    // Evolution edges
    "supersedes",
    // Session edges
    "part_of",
    // Subagent provenance
    "spawned", "spawned_from",
]);
function assertValidEdge(edge) {
    if (!VALID_EDGES.has(edge))
        throw new Error(`Invalid edge name: ${edge}`);
}
/** 0.7.118: hard ceiling on any single SDK query round-trip. Generous by
 *  default (60s — only genuine zombies blow it, not slow CPU-tier queries);
 *  env-overridable for constrained machines. Clamped to [1s, 10min]. */
export const QUERY_DEADLINE_MS = (() => {
    const n = Number(process.env.LAQRUMCODE_DB_QUERY_TIMEOUT_MS);
    return Number.isFinite(n) && n > 0 ? Math.min(Math.max(Math.round(n), 1_000), 600_000) : 60_000;
})();
/** Race a promise against a deadline. The losing arm's rejection is consumed
 *  by the race; the timer is cleared on every exit path. Exported for unit
 *  tests (test/surreal-deadline.test.ts). */
export function raceWithDeadline(p, ms, label) {
    return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`${label} deadline exceeded after ${ms}ms`)), ms);
        p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
    });
}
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
export const WEDGE_DEFAULTS = {
    minTimeouts: 10,
    minHeals: 3,
    /** Env-overridable floor, clamped [30s, 1h]. */
    minStreakMs: (() => {
        const n = Number(process.env.LAQRUMCODE_WEDGE_STREAK_MS);
        return Number.isFinite(n) && n > 0 ? Math.min(Math.max(Math.round(n), 30_000), 3_600_000) : 180_000;
    })(),
};
/** Pure accounting for the escalation decision (exported for unit tests, like
 *  raceWithDeadline — test/wedge-escalation.test.ts). One instance per
 *  SurrealStore; the store feeds it three events and fires its
 *  irrecoverable-wedge handler when a record*() call returns true. The
 *  detector latches: it returns true exactly once per store lifetime. */
export class WedgeDetector {
    cfg;
    now;
    timeouts = 0;
    futileHeals = 0;
    streakStartedAt = null;
    escalatedFlag = false;
    constructor(cfg = WEDGE_DEFAULTS, now = Date.now) {
        this.cfg = cfg;
        this.now = now;
    }
    /** Any successful query round-trip disproves a process wedge — end the streak. */
    recordQuerySuccess() {
        this.timeouts = 0;
        this.futileHeals = 0;
        this.streakStartedAt = null;
    }
    /** A query blew QUERY_DEADLINE_MS. Returns true exactly once: when this
     *  event crosses the escalation threshold. */
    recordDeadlineTimeout() {
        if (this.streakStartedAt === null)
            this.streakStartedAt = this.now();
        this.timeouts++;
        return this.check();
    }
    /** ensureConnected completed a connection rebuild while a streak is active.
     *  Heals outside a streak are not evidence (nothing was failing). */
    recordHealCompleted() {
        if (this.streakStartedAt === null)
            return false;
        this.futileHeals++;
        return this.check();
    }
    get escalated() {
        return this.escalatedFlag;
    }
    stats() {
        const secs = this.streakStartedAt === null ? 0 : Math.round((this.now() - this.streakStartedAt) / 1000);
        return `${this.timeouts} query-deadline timeouts and ${this.futileHeals} futile reconnects over ${secs}s with zero successful queries`;
    }
    check() {
        if (this.escalatedFlag || this.streakStartedAt === null)
            return false;
        if (this.timeouts < this.cfg.minTimeouts)
            return false;
        if (this.futileHeals < this.cfg.minHeals)
            return false;
        if (this.now() - this.streakStartedAt < this.cfg.minStreakMs)
            return false;
        this.escalatedFlag = true;
        return true;
    }
}
/** What a query in flight is rejected with when a reconnect replaces the
 *  client it was sent on (SurrealStore.retireInFlight). Retryable: withRetry()
 *  runs the query again, on the new client. */
export const CONNECTION_REPLACED = "SurrealDB connection replaced while the query was in flight";
/** What a query in flight is rejected with when the store is closed under it
 *  (SurrealStore.close). Not retryable: a closed store opens no connection,
 *  so there is nothing to run the query again on. */
export const STORE_CLOSED = "SurrealDB store closed while the query was in flight";
/** What a query is rejected with when it is made on a store that has been
 *  closed: it is not sent (SurrealStore.deadlineQuery). A schema statement
 *  that was about to be sent on such a store ends the same way
 *  (SurrealStore.runSchema). Not retryable, for the same reason. */
export const STORE_CLOSED_NOT_SENT = "SurrealDB store is closed: the query was not sent";
/** What initialize() is rejected with on a closed store that is not
 *  initialized: no connection is opened, since nothing would close it. That
 *  is a store that never was initialized, and one a failed query has marked
 *  so since (withRetry). */
export const STORE_CLOSED_NOT_CONNECTED = "SurrealDB store is closed: no connection was opened";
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
export const LIVE_NODE_WHERE = "WHERE superseded_at IS NONE AND pruned_at IS NONE AND archived_at IS NONE AND (active = true OR active IS NONE) AND (status IS NONE OR status = 'active')";
/** The condition a row of a table meets while it is current, table by table:
 *  the one vectorSearch() and the other retrieval arms read that table with.
 *  A table that is not listed has no way to mark a row as no longer current.
 *  notLiveAmong() checks with it the rows a context kept in memory was built
 *  from. */
export const LIVE_ROW_CONDITION = new Map([
    ["memory", "(status = 'active' OR status IS NONE)"],
    ["concept", "superseded_at IS NONE"],
    ["turn", "pruned_at IS NONE"],
    ["skill", "(active = NONE OR active = true)"],
    ["reflection", "(active = true OR active IS NONE)"],
    ["identity_chunk", "(active = true OR active IS NONE)"],
]);
/** The one row a project's handoff read takes: the newest of its handoff
 *  notes that are current. getLatestHandoff() reads it, and createMemory()
 *  compares a handoff note it is given with that same row. */
const NEWEST_HANDOFF_OF_PROJECT = `FROM memory WHERE category = "handoff" AND project_id = $pid AND (status = 'active' OR status IS NONE) ORDER BY created_at DESC LIMIT 1`;
/** The WebSocket each client made by newClient() is using, so that a client
 *  whose close() does not complete can be let go (releaseClient). */
const clientSockets = new WeakMap();
/**
 * A database client whose WebSocket this module can reach.
 *
 * The client's close() resolves on its socket's close event and it has no
 * other way to give a socket up. On a connection the server has stopped
 * answering on, that event does not come (see CLOSE_TIMEOUT_MS), and the
 * client stays as it was: it reports itself connected, its 30-second ping
 * timer keeps running, and each ping adds a pending call that nothing
 * settles. The client takes the socket class as an option, so it is given a
 * subclass of the platform's that notes each socket it opens.
 */
function newClient() {
    const Base = globalThis.WebSocket;
    if (typeof Base !== "function")
        return new Surreal();
    const held = {};
    class NotedSocket extends Base {
        constructor(...args) {
            super(...args);
            held.current = this;
        }
    }
    const db = new Surreal({ websocketImpl: NotedSocket });
    clientSockets.set(db, held);
    return db;
}
/**
 * Tell a client its socket has closed, when the real close event is not
 * coming. The client then does what it does on any close: it stops its ping
 * timer, drops its pending calls, reports itself disconnected and resolves
 * the close() that was waiting (seen with the real client and a proxy that
 * goes silent). The socket itself is not touched, and stays open until the
 * server or the network ends it: the platform's WebSocket has no way to drop
 * one. When its real close event arrives later, the client's handler has
 * nothing left to do. Returns false for a client this module did not make,
 * or one that never opened a socket.
 */
function releaseClient(db) {
    const socket = clientSockets.get(db)?.current;
    if (!socket)
        return false;
    try {
        socket.dispatchEvent(new Event("close"));
        return true;
    }
    catch (e) {
        swallow("surreal:releaseClient", e);
        return false;
    }
}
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
export function isRetryableSurrealError(e) {
    const msg = String(e?.message ?? e);
    return (msg.includes("must be connected") ||
        msg.includes("ConnectionUnavailable") ||
        msg.includes("deadline exceeded") ||
        msg.includes(CONNECTION_REPLACED) ||
        /anonymous access|not enough permissions/i.test(msg));
}
/** Split a SELECT/ORDER clause on top-level commas only — commas nested in
 *  (), [], {} (function args, array literals, subqueries) do not split.
 *  Quote-awareness is deliberately omitted: every caller is an internal query
 *  and none put string literals with unbalanced brackets in these clauses. */
function splitTopLevel(clause) {
    const parts = [];
    let depth = 0;
    let cur = "";
    for (const ch of clause) {
        if (ch === "(" || ch === "[" || ch === "{")
            depth++;
        else if (ch === ")" || ch === "]" || ch === "}")
            depth = Math.max(0, depth - 1);
        if (ch === "," && depth === 0) {
            parts.push(cur);
            cur = "";
            continue;
        }
        cur += ch;
    }
    parts.push(cur);
    return parts.map((p) => p.trim()).filter(Boolean);
}
/** SurrealDB 3.x requires every ORDER BY field to appear in the selection.
 *  Auto-append missing ones rather than chasing each call site.
 *
 *  W2/T5 hardening (the original was alias-blind and paren-blind):
 *  - `SELECT count() AS c … ORDER BY c` previously appended a phantom raw `c`
 *    (it recorded the pre-AS *expression*, not the alias ORDER BY sees).
 *  - Naive split(",") sheared `math::max([a, b])`-style args into garbage
 *    fields. Both now handled; non-identifier ORDER terms (e.g. rand()) are
 *    left alone instead of being appended as fake columns.
 *
 *  Exported for unit tests (test/patch-order-by.test.ts). */
/** Length-preserving paren mask: every character inside (), at any depth, is
 *  replaced by a space (parens themselves kept). Structural keywords (FROM /
 *  ORDER BY / LIMIT) are then located on the masked string so subquery
 *  internals can't be mistaken for the outer query's — but clause TEXT is
 *  sliced from the ORIGINAL by index, so expressions like `rand()` survive
 *  intact (0.7.118; previously the patcher appended a subquery's inner ORDER
 *  field to the outer selection). */
function maskParens(s) {
    let depth = 0;
    let out = "";
    for (const ch of s) {
        if (ch === "(") {
            depth++;
            out += "(";
            continue;
        }
        if (ch === ")") {
            depth = Math.max(0, depth - 1);
            out += ")";
            continue;
        }
        out += depth > 0 ? " " : ch;
    }
    return out;
}
export function patchOrderByFields(sql) {
    const s = sql.trim();
    if (!/^\s*SELECT\b/i.test(s) || !/\bORDER\s+BY\b/i.test(s))
        return sql;
    if (/^\s*SELECT\s+\*/i.test(s))
        return sql;
    // Locate structure on the masked string; slice clause TEXT from the
    // original via match indices (the mask is length-preserving, so indices
    // line up exactly). The `d` flag exposes per-group [start, end].
    const masked = maskParens(s);
    const selectMatch = /^\s*SELECT\s+([\s\S]+?)\s+FROM\b/id.exec(masked);
    if (!selectMatch)
        return sql;
    const selIdx = selectMatch.indices[1];
    const selectClause = s.slice(selIdx[0], selIdx[1]);
    const orderMatch = /\bORDER\s+BY\s+([\s\S]+?)(?=\s+LIMIT\b|\s+GROUP\b|\s+HAVING\b|$)/id.exec(masked);
    if (!orderMatch)
        return sql; // the only ORDER BY lives inside a subquery — outer query needs nothing
    const ordIdx = orderMatch.indices[1];
    const orderClause = s.slice(ordIdx[0], ordIdx[1]);
    const orderFields = splitTopLevel(orderClause)
        .map((f) => f.replace(/\s+(?:COLLATE|NUMERIC|ASC|DESC)(?=\s|$)/gi, "").trim())
        .filter(Boolean);
    // What ORDER BY can legally reference: output aliases first, then plain
    // selected field names (last dotted segment, matching prior behavior).
    const selectedFields = new Set();
    for (const part of splitTopLevel(selectClause)) {
        const aliasMatch = part.match(/\s+AS\s+([a-z_][a-z0-9_]*)\s*$/i);
        if (aliasMatch)
            selectedFields.add(aliasMatch[1].toLowerCase());
        const expr = (aliasMatch ? part.slice(0, aliasMatch.index) : part).trim();
        const last = expr.split(".").pop().trim().toLowerCase();
        if (/^[a-z_][a-z0-9_]*$/i.test(last))
            selectedFields.add(last);
    }
    const missing = [
        ...new Set(orderFields.filter((f) => 
        // Only plain field paths can be appended to the selection; function
        // calls / expressions in ORDER BY are valid as-is and must not become
        // fake columns.
        /^[a-z_][a-z0-9_.]*$/i.test(f) &&
            !selectedFields.has(f.split(".").pop().toLowerCase()))),
    ];
    if (missing.length === 0)
        return sql;
    // Index-based rebuild: insert at the end of the OUTER select clause. A
    // regex replace with non-greedy FROM would re-find an inner subquery's
    // FROM for `SELECT (SELECT … FROM t) AS x, …` shapes.
    const lead = sql.length - sql.trimStart().length; // s = sql.trim() offset
    const insertAt = lead + selIdx[1];
    return `${sql.slice(0, insertAt)}, ${missing.join(", ")}${sql.slice(insertAt)}`;
}
/** A claim still carries its token this long after it was made: whoever made
 *  it never finished (the daemon exited between the claim and the queue
 *  writes, which take seconds). The row is then taken again. SurrealQL
 *  duration; only claims made by 0.9.4 or later are read this way. */
const STRANDED_CLAIM_AFTER = "15m";
/**
 * SurrealDB store — wraps all database operations for the LaqrumCode plugin.
 * Replaces the module-level singleton pattern from standalone LaqrumCode.
 */
export class SurrealStore {
    db;
    config;
    reconnecting = null;
    shutdownFlag = false;
    initialized = false;
    /** True while initialize() — the first connect and schema apply — is in
     *  flight. See isStarting(). */
    starting = false;
    /** S1: true ONLY after runSchema() has resolved against the live connection.
     *  isAvailable() gates on this so a connect-OK-but-schema-FAILED store reports
     *  unavailable (degraded mode) instead of serving writes ungated for the
     *  daemon's whole lifetime — the UNIQUE seals / DEFINE INDEX the dedup +
     *  committing_token CAS campaign relies on would otherwise never exist on that
     *  store. Starts false and is only ever set true (applySchemaWithRetry): by
     *  the first connect, or by a reconnect of a store whose schema had not
     *  applied yet (ensureConnected). A later failure does not set it back. */
    schemaApplied = false;
    constructor(config, opts) {
        this.config = config;
        this.db = newClient();
        // C2: let the managed-SurrealDB supervisor (bootstrap.ts) surface a DEGRADED
        // state through this store (writes a maintenance_runs error row →
        // memory_health RED). Registering from the constructor avoids any cross-module
        // daemon wiring; the supervisor only calls back when the managed child
        // crash-loops, and isAvailable()-gates the write. Last store constructed wins
        // (the PRIMARY store). The dedicated maintenance store passes
        // skipSupervisorRegister so it does NOT hijack this single-store singleton.
        if (!opts?.skipSupervisorRegister)
            registerSurrealSupervisorStore(this);
    }
    /** K32: shared connect timeout for BOTH the first connect (initialize) and
     *  every reconnect (ensureConnected). A non-settling WS handshake at boot used
     *  to hang initialize() forever — the daemon sat in "connecting" and never
     *  entered degraded mode, while only the reconnect path had a guard. */
    static CONNECT_TIMEOUT_MS = 5_000;
    /** K32: one connect path, deadlined. Builds a fresh Surreal handshake and
     *  races it against CONNECT_TIMEOUT_MS via raceWithDeadline (which clears the
     *  timer on every exit path, so a fast connect leaks no pending Timeout that
     *  would keep the process alive). Used by initialize() and ensureConnected(). */
    async connectWithTimeout() {
        await raceWithDeadline(this.db.connect(this.config.url, {
            namespace: this.config.ns,
            database: this.config.db,
            authentication: { username: this.config.user, password: this.config.pass },
        }), SurrealStore.CONNECT_TIMEOUT_MS, "SurrealDB connect");
    }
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
    async initialize() {
        // Only connect once — subsequent calls are no-ops.
        // This prevents register()/factory re-invocations from disrupting
        // in-flight operations (deferred cleanup, daemon extraction).
        // Don't check isConnected — ensureConnected() handles reconnection.
        if (this.initialized)
            return false;
        // A closed store opens no connection: nothing would close it.
        if (this.shutdownFlag)
            throw new Error(STORE_CLOSED_NOT_CONNECTED);
        this.starting = true;
        try {
            // K32: deadline the FIRST connect too (was a bare await that could hang the
            // daemon in connecting-store forever). On timeout this rejects, the caller's
            // boot path catches it and the daemon enters degraded mode (store
            // unavailable) instead of wedging — and a later ensureConnected() retries.
            await this.connectWithTimeout();
            // As in a reconnect: close() can come while the connect above is under
            // way. It has closed this client, and a connect that completes all the
            // same has left it open, with nothing else to close it. (The real
            // client's connect did not complete after a close in any run: it ended
            // at its five-second limit each time. The store does not depend on
            // that.) The close has the limit every close of a client has
            // (closeClient), and is waited for. The schema apply below is then
            // refused, unsent.
            if (this.shutdownFlag)
                await this.closeClient();
            // S1: bounded retry of the schema apply. A transient server hiccup
            // (consolidate/HNSW build blowing the deadline once) shouldn't drop the
            // whole daemon into degraded-mode for its lifetime when one retry would
            // heal it. applySchemaWithRetry() sets schemaApplied on success and rethrows
            // after the last attempt; the rethrow still propagates to the boot catch
            // (degraded mode), and a later ensureConnected() re-attempts the apply.
            await this.applySchemaWithRetry();
            this.initialized = true;
            return true;
        }
        finally {
            this.starting = false;
        }
    }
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
    isStarting() {
        return this.starting;
    }
    /** S1: run runSchema() with a small bounded retry, owning the schemaApplied
     *  flag. On success sets schemaApplied=true (MONOTONIC — T1: never reset to
     *  false, since the schema is idempotent and persists in the DB once applied);
     *  rethrows the last error so callers (initialize / ensureConnected) can react.
     *  Kept separate from runSchema() so the reconnect path can re-arm the schema
     *  (and thus isAvailable()) without duplicating the retry logic. */
    async applySchemaWithRetry() {
        const MAX_ATTEMPTS = 3;
        const BACKOFF_MS = [500, 1500];
        let lastErr;
        for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
            try {
                await this.runSchema();
                this.schemaApplied = true;
                return;
            }
            catch (e) {
                // T1: schemaApplied is MONOTONIC (false->true only). Do NOT flip it back
                // false on a failure: the schema lives in the DB server-side and is
                // idempotent (IF NOT EXISTS / OVERWRITE), so once any apply succeeded the
                // store is schema-ready for the DB's lifetime regardless of connection
                // churn. Flipping it false on a transient re-apply timeout was the T1
                // regression that latched a healthy store permanently unavailable. It
                // starts false (field init) and only the success branch above sets true.
                lastErr = e;
                // The store was closed while this attempt ran: no diagnostic row, no
                // pause and no further attempt. A further attempt would be refused
                // unsent (runSchema). The diagnostic row has no such check of its
                // own: it is this break that keeps it from being sent. What is
                // rethrown below is this attempt's own error.
                if (this.shutdownFlag)
                    break;
                // SCHEMA-UPGRADE-WEDGE (part b): if the apply was REJECTED by a UNIQUE
                // DEFINE INDEX landing on pre-existing duplicate rows (the signature
                // isUniqueViolation matches), retrying the SAME apply will fail
                // identically forever — the daemon wedges in degraded mode and a human
                // has to run scripts/predeploy-dedup.mjs. Auto-deduping the affected
                // tables in-band is too risky to do unconditionally here: `artifact` is
                // a CONTENT table whose only sanctioned row-delete is the gcHardDelete
                // keystone (the C2/D4 invariant), so a blind DELETE from schema-apply
                // would violate it. Instead, surface a LOUD, actionable diagnostic via a
                // maintenance_runs error row (memory_health RED) carrying the EXACT
                // recovery command. The pending_work.status case does NOT reach here —
                // it is normalized in-band by schema.surql before its ASSERT evaluates
                // (the unambiguously-safe move-to-'failed' migration). The recovery
                // record is written until one write of it has succeeded and then not
                // again by this store (see recordSchemaWedgeRecovery); the apply is not
                // retried (no point — the dups persist), so we break to the rethrow.
                if (isUniqueViolation(e)) {
                    await this.recordSchemaWedgeRecovery(e);
                    break;
                }
                if (attempt < MAX_ATTEMPTS) {
                    log.warn(`[surreal] schema apply failed (attempt ${attempt}/${MAX_ATTEMPTS}); retrying: ${e.message}`);
                    await new Promise((r) => setTimeout(r, BACKOFF_MS[attempt - 1]));
                }
                else {
                    log.error(`[surreal] schema apply failed after ${MAX_ATTEMPTS} attempts — store stays UNAVAILABLE (degraded): ${e.message}`);
                }
            }
        }
        throw lastErr;
    }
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
    static WEDGE_RECORD_TIMEOUT_MS = 10_000;
    wedgeRecorded = false;
    wedgeRecording = null;
    async recordSchemaWedgeRecovery(e) {
        const msg = String(e?.message ?? e).slice(0, 300);
        const recoveryCmd = "node scripts/predeploy-dedup.mjs --apply";
        log.error(`[surreal] SCHEMA-UPGRADE-WEDGE: schema apply REJECTED by a UNIQUE index on ` +
            `pre-existing duplicate rows. The daemon stays DEGRADED until the duplicates ` +
            `are removed (data-preserving, keep-oldest). RUN: \`${recoveryCmd}\` then ` +
            `restart the daemon. Underlying error: ${msg}`);
        if (this.wedgeRecorded)
            return;
        if (this.wedgeRecording)
            return this.wedgeRecording;
        let written;
        this.wedgeRecording = new Promise((r) => { written = r; });
        try {
            await raceWithDeadline(this.db.query(`USE NS ${this.config.ns} DB ${this.config.db}; CREATE maintenance_runs CONTENT $data`, {
                data: {
                    job: "schema_apply_wedge",
                    status: "error",
                    rows_affected: 0,
                    duration_ms: 0,
                    error: `Schema apply rejected by UNIQUE index on duplicate rows (upgrade across <0.7.70 with legacy data). ` +
                        `RECOVERY (data-preserving, keep-oldest): ${recoveryCmd} — then restart the daemon. ` +
                        `Detail: ${msg}`,
                },
            }), SurrealStore.WEDGE_RECORD_TIMEOUT_MS, "SurrealDB schema-wedge record");
            this.wedgeRecorded = true;
        }
        catch (writeErr) {
            // Never let the diagnostic write mask the real failure. The log.error above
            // already carries the recovery command even if the row write fails (e.g.
            // the connection is the very thing that's wedged).
            swallow.warn("surreal:recordSchemaWedgeRecovery", writeErr);
        }
        finally {
            this.wedgeRecording = null;
            written();
        }
    }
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
    static CLOSE_TIMEOUT_MS = 2_000;
    /** Close the current client, waiting CLOSE_TIMEOUT_MS at most; a client
     *  that has not closed by then is released. Never throws. */
    async closeClient() {
        const db = this.db;
        if (!db)
            return;
        try {
            await raceWithDeadline(Promise.resolve(db.close()), SurrealStore.CLOSE_TIMEOUT_MS, "SurrealDB close");
        }
        catch (e) {
            if (e instanceof Error && e.message.includes("deadline exceeded")) {
                const released = releaseClient(db);
                log.warn(`[surreal] the connection did not close within ${SurrealStore.CLOSE_TIMEOUT_MS}ms; ` +
                    (released ? "its client was told it has closed, and the socket is left to the server or the network" : "leaving it behind"));
            }
            else {
                swallow("surreal:close", e);
            }
        }
    }
    /** One entry for each query in flight: called with an error, it ends that
     *  query. A query adds its own on the way in and takes it out when it
     *  settles (deadlineQuery). No query is sent while a reconnect is replacing
     *  the client, so at that moment these are the old client's (retireInFlight).
     *  close() ends whatever is left when the store shuts down, and none is
     *  added after that. */
    inFlight = new Set();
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
    retireInFlight() {
        const n = this.inFlight.size;
        if (n === 0)
            return;
        log.warn(`[surreal] ${n} quer${n === 1 ? "y" : "ies"} in flight on the connection being replaced: ` +
            "ended, and run again on the new one unless already a retry");
        this.endInFlight(CONNECTION_REPLACED);
    }
    /** End every query in flight, with `reason` as its error. */
    endInFlight(reason) {
        const err = new Error(reason);
        // Each takes its own entry out as it settles.
        for (const end of [...this.inFlight])
            end(err);
    }
    markShutdown() {
        this.shutdownFlag = true;
    }
    async ensureConnected() {
        if (this.shutdownFlag)
            return;
        // zombieSuspect overrides isConnected: a wedged WS still REPORTS
        // connected while its queries never settle (0.7.118 incident) — without
        // the override this early-return made the zombie state permanent.
        if (this.db.isConnected && !this.zombieSuspect)
            return;
        if (this.reconnecting)
            return this.reconnecting;
        this.reconnecting = (async () => {
            const MAX_ATTEMPTS = 3;
            const BACKOFF_MS = [500, 1500, 4000];
            for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
                // Closed in the pause before this attempt: it is not begun, and not
                // announced as one.
                if (this.shutdownFlag)
                    return;
                try {
                    log.warn(`SurrealDB disconnected — reconnecting (attempt ${attempt}/${MAX_ATTEMPTS})...`);
                    // Close the client being replaced, waiting CLOSE_TIMEOUT_MS at most:
                    // a zombie's close never completes (see closeClient).
                    await this.closeClient();
                    // close() can be called while this waits on the close above. The
                    // store is shut down then, and a connection opened after that is
                    // one nothing closes. (Called between two attempts: the check
                    // that begins each. During the connect below: the check after it.)
                    if (this.shutdownFlag)
                        return;
                    // The old client is given up here, and with it what was in flight
                    // on it: nothing sent on it will be answered now.
                    this.retireInFlight();
                    this.db = newClient();
                    // K32: shared deadlined connect (raceWithDeadline clears its timer on
                    // every exit path, so a fast connect leaks no pending Timeout — the
                    // bug the old inline finally-clear existed to avoid). Same 5s budget
                    // (SurrealStore.CONNECT_TIMEOUT_MS) now used by initialize() too.
                    await this.connectWithTimeout();
                    if (this.shutdownFlag) {
                        await this.closeClient();
                        return;
                    }
                    // S1/T1: only RE-APPLY the schema if it was NEVER successfully applied
                    // (a store that booted degraded at init). The schema is persisted in
                    // the DB server-side and is idempotent, so a healthy reconnect of an
                    // already-schema'd store must NOT re-apply — re-applying and letting a
                    // transient 60s-deadline timeout flip availability was the T1
                    // regression that permanently wedged an otherwise-healthy daemon.
                    if (!this.schemaApplied) {
                        try {
                            await this.applySchemaWithRetry();
                        }
                        catch (e) {
                            if (!this.shutdownFlag)
                                log.error(`[surreal] reconnect schema re-apply failed — store stays degraded until next heal: ${e.message}`);
                        }
                        // Closed while the schema was being applied: not a re-apply that
                        // failed, and not a reconnect that succeeded. close() has closed
                        // this client.
                        if (this.shutdownFlag)
                            return;
                    }
                    log.warn("SurrealDB reconnected successfully.");
                    // Clear the zombie flag only when the store is actually usable. If the
                    // schema still hasn't applied (degraded init not yet healed), LEAVE
                    // zombieSuspect set so the next ensureConnected re-enters past the
                    // line-445 early-return and retries the re-apply (T1: don't latch).
                    if (this.schemaApplied)
                        this.zombieSuspect = false;
                    // 0.8.7: the heal COMPLETED. If a wedge streak is active (queries
                    // dying with zero successes), count it — reconnects that keep
                    // "succeeding" while queries keep dying are exactly the
                    // process-wedge signature this store cannot fix from the inside.
                    if (this.wedge.recordHealCompleted())
                        this.fireIrrecoverableWedge();
                    return;
                }
                catch (e) {
                    // The store was closed while this attempt was connecting: no pause
                    // and no further attempt, and not the error of a reconnect that
                    // failed. A query that waited on this is refused as on any closed
                    // store (deadlineQuery). close() has closed the client this attempt
                    // was connecting.
                    if (this.shutdownFlag)
                        return;
                    if (attempt < MAX_ATTEMPTS) {
                        await new Promise((r) => setTimeout(r, BACKOFF_MS[attempt - 1]));
                    }
                    else {
                        log.error(`SurrealDB reconnection failed after ${MAX_ATTEMPTS} attempts.`);
                        throw new Error("SurrealDB reconnection failed");
                    }
                }
            }
        })().finally(() => {
            this.reconnecting = null;
        });
        return this.reconnecting;
    }
    async runSchema() {
        // A closed store sends nothing (see deadlineQuery), and that goes for the
        // two statements here: close() can come while a first connect or a
        // reconnect is at this step, before either statement or between the two.
        if (this.shutdownFlag)
            throw new Error(STORE_CLOSED_NOT_SENT);
        const schema = loadSchema();
        // SurrealDB 3.1.x no longer lazily creates a namespace/database on first
        // write OR DDL — 3.0.x did. connect() only SELECTS the ns/db context, it
        // does not create them, so a fresh install (or a 2nd OS user's brand-new
        // UID-offset managed instance, GH #13) would fail the schema apply below
        // with "The namespace '<ns>' does not exist". Provision idempotently first.
        // Best-effort: a restricted user on a shared external instance may lack
        // DEFINE perms while the ns/db already exist — the schema apply remains the
        // authoritative gate, so we log and proceed rather than hard-fail here.
        // (ns/db are operator config, interpolated bare to match the existing
        // `USE NS ${ns} DB ${db}` sites in this file.)
        const provision = `DEFINE NAMESPACE IF NOT EXISTS ${this.config.ns}; ` +
            `DEFINE DATABASE IF NOT EXISTS ${this.config.db};`;
        try {
            await raceWithDeadline(this.db.query(provision), 30_000, "SurrealDB ns/db provision");
        }
        catch (e) {
            if (!this.shutdownFlag)
                log.warn(`[surreal] ns/db provision (DEFINE IF NOT EXISTS) failed; proceeding to schema apply: ${e.message}`);
        }
        if (this.shutdownFlag)
            throw new Error(STORE_CLOSED_NOT_SENT);
        // Generous fixed deadline so schema DDL over a wedged server fails this
        // step loudly (degraded mode) instead of hanging it. (The connect before
        // it has its own deadline, CONNECT_TIMEOUT_MS, on the first connect and
        // on every reconnect.)
        await raceWithDeadline(this.db.query(schema), 60_000, "SurrealDB schema apply");
    }
    /** Whether the client reports a connection, on a store that has not been
     *  closed. A closed store has none to offer, whatever its client says: a
     *  client whose close is not over yet still reports one (seen with the real
     *  store: close() while a reconnect waited for the old connection to close,
     *  then isAvailable() true on a store that sends nothing). */
    clientConnected() {
        return !this.shutdownFlag && (this.db?.isConnected ?? false);
    }
    isConnected() {
        return this.clientConnected();
    }
    getInfo() {
        return {
            url: this.config.url,
            ns: this.config.ns,
            db: this.config.db,
            connected: this.clientConnected(),
        };
    }
    async ping() {
        try {
            await this.ensureConnected();
            // Tight 3s deadline so a zombie turns ping into a fast `false` instead
            // of hanging the health probe. flagZombie=false (QA 0.7.118 A1): on the
            // CPU tier a merely-busy server (consolidate, HNSW build) can blow 3s,
            // and a spurious zombie flag would tear down a healthy connection and
            // kill in-flight queries. The 60s default deadline on real queries is
            // the authoritative zombie detector.
            await this.deadlineQuery("RETURN 'ok'", undefined, 3_000, { flagZombie: false });
            return true;
        }
        catch {
            return false;
        }
    }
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
    async close() {
        this.markShutdown();
        await this.closeClient();
        const n = this.inFlight.size;
        if (n === 0)
            return;
        log.warn(`[surreal] ${n} quer${n === 1 ? "y" : "ies"} in flight when the store was closed: ended`);
        this.endInFlight(STORE_CLOSED);
    }
    /** 0.7.118: a zombie WS (queries never settle, no error event, isConnected
     *  still true) was observed in production — rpcsInFlight grew unboundedly
     *  while meta.health stayed green and every DB-touching tool hung. Set by
     *  deadlineQuery() on a blown deadline; ensureConnected() treats it as
     *  disconnected even though the SDK disagrees. */
    zombieSuspect = false;
    /** 0.8.7: escalation accounting for the failure class ABOVE a zombie WS —
     *  a process so poisoned that even FRESH connections' queries never settle.
     *  See WEDGE_DEFAULTS for the incident and thresholds. */
    wedge = new WedgeDetector();
    /** Wired by the daemon to its graceful-exit path (exit → spawn-guard
     *  respawn). Unwired embedders (mcp-server.ts standalone, tests) get the
     *  loud log only — a library must not process.exit() on its own. */
    onIrrecoverableWedge = null;
    setIrrecoverableWedgeHandler(cb) {
        this.onIrrecoverableWedge = cb;
    }
    fireIrrecoverableWedge() {
        if (this.shutdownFlag)
            return;
        const info = `SurrealDB self-heal is not working: ${this.wedge.stats()} — every reconnect built a ` +
            `fresh healthy-looking connection whose queries still never settle, so the fault is ` +
            `process-level state a connection rebuild cannot reach (2026-08-02 incident class). ` +
            `Escalating to process replacement.`;
        if (process.env.LAQRUMCODE_WEDGE_EXIT_DISABLED === "1") {
            log.error(`[surreal] ${info} — exit suppressed (LAQRUMCODE_WEDGE_EXIT_DISABLED=1)`);
            return;
        }
        if (this.onIrrecoverableWedge) {
            this.onIrrecoverableWedge(info);
        }
        else {
            log.error(`[surreal] ${info} (no escalation handler wired in this embedder — cannot self-restart)`);
        }
    }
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
    async withRetry(fn) {
        try {
            return await fn();
        }
        catch (e) {
            if (isRetryableSurrealError(e)) {
                // Connection-level fault: force a reconnect (fresh Surreal), retry once.
                this.initialized = false;
                await this.ensureConnected();
                return await fn();
            }
            // Transaction write conflict (SurrealDB: "...can be retried"). The
            // connection is HEALTHY — a concurrent writer touched the same rows and
            // the server rolled THIS tx back, so re-running is safe (not a
            // double-apply). Back off briefly and retry a bounded number of times; on
            // a CAS the loser then cleanly LOSES (re-reads the now-claimed row) rather
            // than surfacing a conflict ERROR. Closes the K21 gap: under real
            // multi-session load, concurrent claimSessionForCleanup /
            // updateUtilityCache / commit-CAS writes could otherwise error out. NO
            // reconnect here (the socket is fine) and bounded (≤3 ≈135ms) so a
            // persistent conflict still surfaces instead of looping forever.
            if (isTransactionConflict(e)) {
                const BACKOFF_MS = [10, 35, 90];
                let lastErr = e;
                for (const ms of BACKOFF_MS) {
                    await new Promise((r) => setTimeout(r, ms));
                    try {
                        return await fn();
                    }
                    catch (e2) {
                        lastErr = e2;
                        if (!isTransactionConflict(e2))
                            throw e2;
                    }
                }
                throw lastErr;
            }
            throw e;
        }
    }
    /** All SDK query round-trips route through here. The Promise.race deadline
     *  converts a never-settling zombie query into a typed, retryable error —
     *  withRetry() then forces a reconnect (fresh Surreal instance) and the
     *  daemon self-heals on the next traffic instead of wedging forever. */
    async deadlineQuery(fullSql, bindings, ms = QUERY_DEADLINE_MS, opts = {}) {
        const { flagZombie = true } = opts;
        // A closed store sends nothing. Its client is closed or is closing, and a
        // client that is closing takes a call and never answers it, so the query
        // waited out its deadline (seen with the real store and a proxy that goes
        // silent: close() while a reconnect waited for the old connection to
        // close, then a query, which failed 8 seconds later, at its 8-second
        // deadline).
        if (this.shutdownFlag)
            throw new Error(STORE_CLOSED_NOT_SENT);
        // The query belongs to the client it is sent on. If a reconnect replaces
        // that client before the answer comes, retireInFlight() ends the query
        // through `end`; the client itself would leave it pending for good.
        let end;
        try {
            const out = await raceWithDeadline(new Promise((resolve, reject) => {
                end = reject;
                this.inFlight.add(reject);
                this.db.query(fullSql, bindings).then(resolve, reject);
            }), ms, "SurrealDB query");
            // 0.8.7: any successful round-trip disproves a process wedge — reset the
            // escalation streak. (Also runs for ping()'s flagZombie:false calls: a
            // success is conclusive evidence either way, only failures are not.)
            this.wedge.recordQuerySuccess();
            return out;
        }
        catch (e) {
            if (flagZombie && e instanceof Error && e.message.includes("deadline exceeded")) {
                this.zombieSuspect = true;
                log.error(`[surreal] query deadline exceeded after ${ms}ms — connection flagged zombie; ` +
                    `forcing reconnect on retry. SQL head: ${fullSql.slice(0, 90)}`);
                if (this.wedge.recordDeadlineTimeout())
                    this.fireIrrecoverableWedge();
            }
            throw e;
        }
        finally {
            if (end)
                this.inFlight.delete(end);
        }
    }
    // ── Query helpers ──────────────────────────────────────────────────────
    async queryFirst(sql, bindings) {
        await this.ensureConnected();
        return this.withRetry(async () => {
            const ns = this.config.ns;
            const dbName = this.config.db;
            const fullSql = `USE NS ${ns} DB ${dbName}; ${patchOrderByFields(sql)}`;
            const result = await this.deadlineQuery(fullSql, bindings);
            const rows = Array.isArray(result) ? result[result.length - 1] : result;
            return (Array.isArray(rows) ? rows : []).filter(Boolean);
        });
    }
    async queryMulti(sql, bindings) {
        await this.ensureConnected();
        return this.withRetry(async () => {
            const ns = this.config.ns;
            const dbName = this.config.db;
            const fullSql = `USE NS ${ns} DB ${dbName}; ${patchOrderByFields(sql)}`;
            const raw = await this.deadlineQuery(fullSql, bindings);
            const flat = raw.flat();
            return flat[flat.length - 1];
        });
    }
    async queryExec(sql, bindings) {
        await this.ensureConnected();
        return this.withRetry(async () => {
            const ns = this.config.ns;
            const dbName = this.config.db;
            const fullSql = `USE NS ${ns} DB ${dbName}; ${patchOrderByFields(sql)}`;
            await this.deadlineQuery(fullSql, bindings);
        });
    }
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
    async queryBatch(statements, bindings) {
        if (statements.length === 0)
            return [];
        await this.ensureConnected();
        return this.withRetry(async () => {
            const ns = this.config.ns;
            const dbName = this.config.db;
            const joined = statements.map(s => patchOrderByFields(s)).join(";\n");
            const fullSql = `USE NS ${ns} DB ${dbName};\n${joined}`;
            const raw = await this.deadlineQuery(fullSql, bindings);
            // First result is the USE statement (empty), skip it
            return raw.slice(1).map(r => (Array.isArray(r) ? r : []).filter(Boolean));
        });
    }
    async safeQuery(sql, bindings) {
        try {
            return await this.queryFirst(sql, bindings);
        }
        catch (e) {
            swallow.warn("surreal:safeQuery", e);
            return [];
        }
    }
    // ── Vector search ──────────────────────────────────────────────────────
    /** Multi-table cosine similarity search across turns, concepts, memories, artifacts, monologues, and identity chunks. Returns merged results sorted by score.
     *
     * 0.7.26: optional projectId scopes concept/memory/artifact retrieval. Soft
     * filter: rows without project_id (pre-migration) still surface, items with
     * scope='global' always surface, items with project_id matching $pid surface.
     * Pass undefined for cross-project retrieval (legacy behavior). */
    async vectorSearch(vec, sessionId, limits = {}, withEmbeddings = false, projectId) {
        const lim = {
            turn: limits.turn ?? 20,
            identity: limits.identity ?? 10,
            concept: limits.concept ?? 15,
            memory: limits.memory ?? 15,
            artifact: limits.artifact ?? 10,
            monologue: limits.monologue ?? 8,
        };
        // Split the turn budget: 50% current session, 30% cross-session live,
        // 20% cross-session archived. Archive fraction is intentionally small —
        // archived turns are older/colder, so they back-stop rather than dominate.
        const sessionTurnLim = Math.ceil(lim.turn * 0.5);
        const crossTurnLim = Math.ceil(lim.turn * 0.3);
        // The floor of 1 is for a small turn budget. With no turns asked for
        // (recall scoped to memories, concepts or artifacts) there is no archive
        // slot either; until 0.9.4 such a recall still returned one archived turn.
        const archiveTurnLim = lim.turn > 0 ? Math.max(1, lim.turn - sessionTurnLim - crossTurnLim) : 0;
        const emb = withEmbeddings ? ", embedding" : "";
        // 0.7.26 project scope filter (soft: NONE allowed for back-compat with
        // pre-migration rows). Empty string when no projectId provided.
        const projectFilter = projectId
            ? ` AND (project_id IS NONE OR project_id = $pid OR scope = 'global')`
            : "";
        // Monologue traces are model-written notes about ONE project's work, so
        // they are strict-scoped: only this project's rows. Legacy rows (no
        // project_id) are excluded, and an unscoped call gets none at all (fail
        // closed). The slot stays in the batch (`RETURN []`) so result positions
        // are stable.
        // Batch all 8 vector searches into a single round-trip (limits inlined — per-table)
        // HNSW KNN over-fetch (validated against the live DB: ~26x faster than the
        // full linear cosine scan — 18ms vs 474ms at 10K concepts — with recall@10
        // 10/10 at K≈50). The `<|K,EF|>` operator selects K nearest via the index;
        // K is over-fetched (>> limit) so the post-filter WHERE still yields `limit`
        // rows, then we score + sort + LIMIT. Two cases stay LINEAR: current-session
        // turns (session_id = $sid is selective → KNN would under-return; it's also
        // index-cheap per session) and turn_archive (no HNSW index defined).
        const knn = (n) => {
            const k = Math.min(Math.max(n * 8, 80), 256);
            return `embedding <|${k},${k * 2}|> $vec`;
        };
        const linearVec = `embedding != NONE AND array::len(embedding) > 0`;
        const buildStmts = (useKnn) => {
            const vc = (n) => (useKnn ? knn(n) : linearVec);
            return [
                // Current-session turns — selective session_id filter, always linear.
                `SELECT id, text, role, timestamp, 0 AS accessCount, 'turn' AS table,
                vector::similarity::cosine(embedding, $vec) AS score${emb}
         FROM turn WHERE ${linearVec}
           AND pruned_at IS NONE
           AND session_id = $sid ORDER BY score DESC LIMIT ${sessionTurnLim}`,
                // Cross-session live turns — non-selective → HNSW KNN.
                // COSINE_GUARD_OK: read-only vector retrieval batch — no destructive follow-on.
                `SELECT id, text, role, timestamp, 0 AS accessCount, 'turn' AS table,
                vector::similarity::cosine(embedding, $vec) AS score${emb}
         FROM turn WHERE ${vc(crossTurnLim)}
           AND pruned_at IS NONE
           AND session_id != $sid ORDER BY score DESC LIMIT ${crossTurnLim}`,
                // Archived turns — turn_archive_vec_idx HNSW index → KNN.
                // COSINE_GUARD_OK: read-only vector retrieval batch.
                `SELECT id, text, role, timestamp, 0 AS accessCount, 'turn' AS table,
                vector::similarity::cosine(embedding, $vec) AS score${emb}
         FROM turn_archive WHERE ${vc(archiveTurnLim)}
         ORDER BY score DESC LIMIT ${archiveTurnLim}`,
                `SELECT id, content AS text, stability AS importance, access_count AS accessCount,
                created_at AS timestamp, 'concept' AS table,
                vector::similarity::cosine(embedding, $vec) AS score${emb}
         FROM concept WHERE ${vc(lim.concept)}
           AND superseded_at IS NONE${projectFilter}
         ORDER BY score DESC LIMIT ${lim.concept}`,
                // COSINE_GUARD_OK: read-only vector retrieval batch (memory + artifact).
                `SELECT id, text, importance, access_count AS accessCount,
                created_at AS timestamp, session_id AS sessionId, category, 'memory' AS table,
                vector::similarity::cosine(embedding, $vec) AS score${emb}
         FROM memory WHERE ${vc(lim.memory)}
           AND (status = 'active' OR status IS NONE)${projectFilter} ORDER BY score DESC LIMIT ${lim.memory}`,
                `SELECT id, description AS text, 0 AS accessCount,
                created_at AS timestamp, 'artifact' AS table,
                vector::similarity::cosine(embedding, $vec) AS score${emb}
         FROM artifact WHERE ${vc(lim.artifact)}${projectFilter}
         ORDER BY score DESC LIMIT ${lim.artifact}`,
                // COSINE_GUARD_OK: read-only vector retrieval batch (monologue + identity_chunk).
                projectId
                    ? `SELECT id, content AS text, category AS source, 0.5 AS importance, 0 AS accessCount,
                timestamp, 'monologue' AS table,
                vector::similarity::cosine(embedding, $vec) AS score${emb}
         FROM monologue WHERE ${vc(lim.monologue)} AND project_id = $pid
         ORDER BY score DESC LIMIT ${lim.monologue}`
                    : `RETURN []`,
                `SELECT id, text, importance, 0 AS accessCount,
                'identity_chunk' AS table,
                vector::similarity::cosine(embedding, $vec) AS score${emb}
         FROM identity_chunk WHERE ${vc(lim.identity)}
           AND (active = true OR active IS NONE)
         ORDER BY score DESC LIMIT ${lim.identity}`,
            ];
        };
        let batchResults;
        const bindings = { vec, sid: sessionId };
        if (projectId)
            bindings.pid = projectId;
        try {
            batchResults = await this.queryBatch(buildStmts(true), bindings);
        }
        catch (e) {
            // Safety net: any KNN failure (e.g. an HNSW index not yet built on a
            // fresh install) falls back to the full linear scan rather than dropping
            // ALL retrieval for the turn. Worst case equals the prior behavior.
            swallow.warn("surreal:vectorSearch:knn-fallback-to-linear", e);
            try {
                batchResults = await this.queryBatch(buildStmts(false), bindings);
            }
            catch (e2) {
                swallow.warn("surreal:vectorSearch:batch", e2);
                return [];
            }
        }
        // Destructure with explicit per-bucket type assertion. The batch shape is
        // a positional tuple of VectorSearchResult arrays (one per statement); the
        // SurrealDB response is `unknown[][]` and each bucket carries the same
        // row shape from the SELECT — assert per bucket rather than blanket-cast
        // the outer array so a future statement-order change can't silently mis-type.
        const sessionTurns = (batchResults[0] ?? []);
        const crossTurns = (batchResults[1] ?? []);
        const archiveTurns = (batchResults[2] ?? []);
        const concepts = (batchResults[3] ?? []);
        const memories = (batchResults[4] ?? []);
        const artifacts = (batchResults[5] ?? []);
        const monologues = (batchResults[6] ?? []);
        const identityChunks = (batchResults[7] ?? []);
        return [
            ...sessionTurns,
            ...crossTurns,
            ...archiveTurns,
            ...concepts,
            ...memories,
            ...artifacts,
            ...monologues,
            ...identityChunks,
        ];
    }
    // ── Turn operations ────────────────────────────────────────────────────
    async upsertTurn(turn) {
        const { embedding, ...rest } = turn;
        const record = embedding?.length ? { ...rest, embedding } : rest;
        const rows = await this.queryFirst(`CREATE turn CONTENT $turn RETURN id`, { turn: record });
        return String(rows[0]?.id ?? "");
    }
    async getSessionTurns(sessionId, limit = 50) {
        // K14: the ASC-over-timestamp-index path silently returned ZERO rows
        // (SurrealDB 3.x query-path bug observed 2026-06-11). The prior workaround
        // (WITH NOINDEX + ORDER BY timestamp ASC) sidestepped it by forcing a full
        // turn-table scan — ~300ms at 6.9k rows and O(turn-table) per cold call.
        // Fix: ORDER BY timestamp DESC (the direction the engine serves correctly
        // off turn_session_idx; session_id = $sid drives the index so the scan is
        // bounded to this session) then restore chronological order in JS by
        // sorting the rows ascending on the timestamp we already select. Sorting
        // (rather than a bare .reverse()) is correct even if the driver returns the
        // page slightly out of order, and is a stable no-op when timestamps are
        // absent.
        const rows = await this.queryFirst(`SELECT role, text, timestamp FROM turn WHERE session_id = $sid AND pruned_at IS NONE ORDER BY timestamp DESC LIMIT $lim`, { sid: sessionId, lim: limit });
        return sortByTimestampAsc(rows).map(({ role, text }) => ({ role, text }));
    }
    async getSessionTurnsRich(sessionId, limit = 20) {
        // `id` MUST be in the projection. Downstream callers (writeExtractionResults
        // → linkToRelevantConcepts) gate on `turnId` truthiness to write
        // mentions(turn→concept) edges. Drop it and the filter rejects every row
        // → daemon extraction silently never writes turn-mentions, even though
        // both transcript text and turn rows exist. We map the SurrealDB `id`
        // field to `turnId` here so the rest of the codebase sees the existing
        // TurnData.turnId shape unchanged. R5 regression fix: R4 added the
        // tool_name/tool_result/file_paths columns to this SELECT but dropped
        // `id` from the projection silently.
        // K14: see getSessionTurns — the ASC-via-index path silently returns zero
        // rows; query DESC off turn_session_idx (session_id = $sid is selective,
        // bounding the scan to this session) then restore chronological order by
        // sorting ascending on the selected timestamp. (A stable sort, so rows
        // without a timestamp keep their incoming order — see getSessionTurns.)
        const rows = sortByTimestampAsc(await this.queryFirst(`SELECT id, role, text, tool_name, tool_result, file_paths, timestamp FROM turn WHERE session_id = $sid AND pruned_at IS NONE ORDER BY timestamp DESC LIMIT $lim`, { sid: sessionId, lim: limit }));
        // safeId + post-filter: SurrealDB occasionally returns rows where `id`
        // is undefined/null (driver edge case mid-migration, or a projection that
        // accidentally drops the field upstream). `String(undefined)` yields
        // "undefined" — a truthy string that passes the downstream
        // `if (turnId)` gates and then explodes when linkToRelevantConcepts tries
        // to RELATE turn:undefined→concept. safeId returns "" on nullish, and
        // we drop empty-id rows here so callers see a clean list.
        return rows.map(r => ({
            turnId: safeId(r.id),
            role: r.role,
            text: r.text,
            ...(r.tool_name !== undefined ? { tool_name: r.tool_name } : {}),
            ...(r.tool_result !== undefined ? { tool_result: r.tool_result } : {}),
            ...(r.file_paths !== undefined ? { file_paths: r.file_paths } : {}),
        })).filter(r => r.turnId);
    }
    // ── Relation helpers ───────────────────────────────────────────────────
    /** Returns true when a new edge row was written, false when a UNIQUE
     *  (in,out) index reported the edge already exists (idempotent no-op).
     *  W2-06 (2026-06-10): with ensureEdgeIndexes() armed, every duplicate
     *  RELATE — hook re-fires, RPC-timeout retries, per-turn re-linking —
     *  surfaces as a unique violation; treating it as success-without-write
     *  is the central backstop that made 92% of production edge rows
     *  impossible to recreate. Callers that need created-vs-existed (e.g.
     *  decay-once) read the boolean; void-style callers are unaffected. */
    async relate(fromId, edge, toId) {
        assertRecordId(fromId);
        assertRecordId(toId);
        // Self-loop guard (T5, 2026-06-10): writers do occasionally resolve both
        // endpoints to the same record (observed live — 7 fresh related_to
        // self-loops within an hour of the dedup migration deleting 97k of them).
        // A self-pair is still UNIQUE-(in,out)-legal, so the W2-05 indexes don't
        // block it; refuse at the choke point instead. No edge type in this graph
        // has self-loop semantics.
        if (fromId === toId)
            return false;
        const safeName = edge.replace(/[^a-zA-Z0-9_]/g, "");
        assertValidEdge(safeName);
        try {
            await this.queryExec(`RELATE ${fromId}->${safeName}->${toId}`);
            return true;
        }
        catch (e) {
            if (isUniqueViolation(e))
                return false;
            throw e;
        }
    }
    // ── 5-Pillar entity operations ─────────────────────────────────────────
    async ensureAgent(name, model) {
        const rows = await this.queryFirst(`SELECT id FROM agent WHERE name = $name LIMIT 1`, { name });
        if (rows.length > 0)
            return String(rows[0].id);
        const created = await this.queryFirst(`CREATE agent CONTENT { name: $name, model: $model } RETURN id`, { name, ...(model != null ? { model } : {}) });
        return String(created[0]?.id ?? "");
    }
    /**
     * The project row that already carries this root key (the oldest one), or
     * "". One read, nothing written: the first step of ensureProjectByRoot, and
     * all that is asked, for a session that has a directory, of a store that is
     * connected but not available. A project that exists only as a row from
     * before root keys (matched by name, claimed by ensureProjectByRoot) is not
     * found here.
     */
    async findProjectByRoot(rootKey) {
        const rows = await this.queryFirst(`SELECT id, created_at FROM project WHERE root_key = $rk ORDER BY created_at ASC LIMIT 1`, { rk: rootKey });
        return rows[0]?.id ? String(rows[0].id) : "";
    }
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
    async ensureProjectByRoot(rootKey, rootPath, name) {
        const findByKey = () => this.findProjectByRoot(rootKey);
        const existing = await findByKey();
        if (existing)
            return existing;
        const legacy = await this.queryFirst(`SELECT id, created_at FROM project WHERE name = $name AND root_key IS NONE ORDER BY created_at ASC LIMIT 5`, { name });
        for (const row of legacy) {
            const id = String(row.id);
            assertRecordId(id);
            const claimed = await this.queryFirst(`UPDATE ${id} SET root_key = $rk, root_path = $rp WHERE root_key IS NONE RETURN id`, { rk: rootKey, rp: rootPath });
            if (claimed.length > 0) {
                // Every claim is logged: the match is by name only (oldest row,
                // first resolver wins), so the log is how a wrong attachment — two
                // repos with the same name — is found and undone.
                log.info(`[project] claimed legacy project ${id} (name "${name}", no recorded path) for repo root "${name}" at ${rootPath}`);
                return id;
            }
        }
        // A concurrent resolver may have claimed or created the row meanwhile.
        const raced = await findByKey();
        if (raced)
            return raced;
        const created = await this.queryFirst(`CREATE project CONTENT { name: $name, root_key: $rk, root_path: $rp } RETURN id`, { name, rk: rootKey, rp: rootPath });
        return String(created[0]?.id ?? "");
    }
    /** Set a session row's project when it has none (lazy resolution for a
     *  session that started without SessionStart). Never re-points a session. */
    async stampSessionProject(surrealSessionId, projectId) {
        if (!surrealSessionId || !projectId)
            return;
        assertRecordId(surrealSessionId);
        await this.queryExec(`UPDATE ${surrealSessionId} SET project_id = $pid WHERE project_id IS NONE`, { pid: projectId });
    }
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
    async projectOfSession(kcSessionId) {
        if (!kcSessionId)
            return "";
        const rows = await this.queryFirst(`SELECT project_id, started_at FROM session
        WHERE kc_session_id = $kc AND project_id != NONE AND project_id != NULL
        ORDER BY started_at DESC LIMIT 1`, { kc: kcSessionId });
        const projectId = rows[0]?.project_id == null ? "" : String(rows[0].project_id);
        if (!/^project:[a-zA-Z0-9_]+$/.test(projectId))
            return "";
        assertRecordId(projectId);
        const live = await this.queryFirst(`SELECT id FROM ${projectId}`);
        return live[0]?.id ? projectId : "";
    }
    async createTask(description, projectId) {
        // W2-23 (2026-06-10): omit absent keys instead of binding null. Stored
        // NULLs poison `project_id IS NONE` backfill predicates (NULL ≠ NONE),
        // making no-project rows permanently un-backfillable.
        const data = { description, status: "in_progress" };
        if (projectId)
            data.project_id = projectId;
        const rows = await this.queryFirst(`CREATE task CONTENT $data RETURN id`, { data });
        return String(rows[0]?.id ?? "");
    }
    async createSession(agentId = "default", kcSessionId, projectId) {
        // W2-23: kc_session_id is option<string> — binding null fails coercion
        // ("found NULL"), so the no-kc-id fallback path this method exists for
        // always failed. Omit absent keys.
        const data = { agent_id: agentId };
        if (kcSessionId)
            data.kc_session_id = kcSessionId;
        if (projectId)
            data.project_id = projectId;
        const rows = await this.queryFirst(`CREATE session CONTENT $data RETURN id`, { data });
        return String(rows[0]?.id ?? "");
    }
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
    async ensureSessionRow(kcSessionId, agentId = "default", projectId) {
        if (!kcSessionId)
            return this.createSession(agentId, undefined, projectId);
        // Every SessionStart of a conversation creates a row, so a conversation
        // can have several. The one started most recently is the row its current
        // run is on, and the row a session recreated after the daemon lost its
        // state is put back on. (Until 0.9.4 this took whichever row came back
        // first.)
        //
        // Unless that row is closed. A row the cleanup of another session's
        // start closed is opened again and used: the session was running all
        // along. A row closed by a session's own end is an earlier run's, whose
        // SessionStart for this run wrote no row: this run gets a new one, as
        // that SessionStart would have given it. So does a row closed before
        // 0.9.4, which does not say who closed it. A session put on a closed row
        // could not claim it at its own end, and would queue nothing.
        const existing = await this.queryFirst(`SELECT id, started_at, cleanup_completed, cleanup_by FROM session WHERE kc_session_id = $kc ORDER BY started_at DESC LIMIT 1`, { kc: kcSessionId });
        if (existing[0]?.id) {
            const id = String(existing[0].id);
            assertRecordId(id);
            const open = existing[0].cleanup_completed !== true
                || (existing[0].cleanup_by === "deferred" && await this.reopenSessionTakenByCleanup(id).catch(() => false));
            if (open) {
                if (projectId) {
                    await this.queryExec(`UPDATE ${id} SET project_id = IF project_id IS NONE THEN $pid ELSE project_id END`, { pid: projectId }).catch(() => { });
                }
                return id;
            }
        }
        return this.createSession(agentId, kcSessionId, projectId);
    }
    /** Increment turn_count by 1 and bump last_active. Called from
     *  UserPromptSubmit (0.7.12+) — the reliable hook that fires at turn
     *  start. Earlier versions did this from Stop, which is dropped/timed-out
     *  often enough to leave session.turn_count chronically undercounted. */
    async bumpSessionTurn(sessionId) {
        assertRecordId(sessionId);
        await this.queryExec(`UPDATE ${sessionId} SET turn_count += 1, last_active = time::now()`);
    }
    /** Add the per-turn input/output token deltas to the session row's
     *  cumulative totals. Called from Stop (when the assistant response
     *  has been transcribed and token usage is known) and PreCompact (to
     *  flush any tokens accrued mid-compaction). No-op when both deltas
     *  are zero, which is the common-no-tokens-accrued path. */
    async addSessionTokens(sessionId, inputTokens, outputTokens) {
        if (!inputTokens && !outputTokens)
            return;
        assertRecordId(sessionId);
        await this.queryExec(`UPDATE ${sessionId} SET
         total_input_tokens += $input,
         total_output_tokens += $output,
         last_active = time::now()`, { input: inputTokens, output: outputTokens });
    }
    async markSessionActive(sessionId) {
        assertRecordId(sessionId);
        await this.queryExec(`UPDATE ${sessionId} SET cleanup_completed = false, last_active = time::now()`);
    }
    async markSessionEnded(sessionId) {
        assertRecordId(sessionId);
        await this.queryExec(`UPDATE ${sessionId} SET ended_at = time::now(), cleanup_completed = true`);
    }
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
    async claimSessionForCleanup(sessionId, by) {
        assertRecordId(sessionId);
        const myToken = randomUUID();
        // Single conditional UPDATE that's idempotent on retry. The WHERE clause
        // accepts either "row not yet claimed" (cleanup_completed != true) OR
        // "row already claimed by us" (cleanup_claim_token == myToken). On retry
        // after a lost response, the second branch fires and we still observe
        // RETURN BEFORE non-empty — so we correctly report won=true.
        //
        // Distinguishing the two branches:
        //  - Won on this attempt: the BEFORE row has cleanup_completed != true.
        //  - Already won on a prior attempt: the BEFORE row has
        //    cleanup_claim_token == myToken (and cleanup_completed == true).
        // Either way the caller should treat us as the winner.
        //
        // Two more branches (0.9.4) hold a row that someone else closed: the
        // session's own end over the cleanup's claim or one that names no
        // claimant, and anyone over a claim that was never finished. The comment
        // above the method says why.
        //
        // myToken is parameter-bound (not interpolated) so the SurrealQL parser
        // doesn't have to handle the UUID's hyphens. The session record id is
        // assertRecordId-validated above, so direct interpolation is safe.
        const sql = `UPDATE ${sessionId}
       SET cleanup_completed = true, ended_at = time::now(),
           cleanup_claim_token = $myToken, cleanup_by = $by
       WHERE cleanup_completed != true OR cleanup_claim_token = $myToken
          OR ($by = "session_end" AND (cleanup_by = "deferred" OR cleanup_by IS NONE))
          OR (cleanup_by IS NOT NONE AND cleanup_claim_token IS NOT NONE
              AND ended_at < time::now() - ${STRANDED_CLAIM_AFTER})
       RETURN BEFORE`;
        const rows = await this.queryFirst(sql, { myToken, by });
        if (rows.length === 0) {
            // No row matched the predicate: the record is missing, or the row is
            // closed and no branch lets this caller have it. Loser path.
            return false;
        }
        const before = rows[0];
        // Either we just won (cleanup_completed != true in BEFORE) or we already
        // won on a prior attempt (token matches ours). Both are winner paths.
        if (before.cleanup_completed === true && before.cleanup_claim_token !== myToken) {
            // A row that was already closed, and not by an earlier attempt of this
            // call: held by a session's own end taking over the cleanup's claim or
            // one that names no claimant, or as a stranded claim (a claimant and a
            // token; its age was judged by the statement, on the database's clock).
            // Anything else the predicate precludes; false if it ever shows.
            return (by === "session_end" && (before.cleanup_by === "deferred" || before.cleanup_by == null))
                || (!!before.cleanup_by && !!before.cleanup_claim_token);
        }
        return true;
    }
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
    async releaseSessionClaim(sessionId, by) {
        assertRecordId(sessionId);
        await this.queryExec(`UPDATE ${sessionId} SET cleanup_completed = false, ended_at = NONE,
       cleanup_claim_token = NONE, cleanup_by = NONE
       WHERE cleanup_by = $by`, { by });
    }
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
    async reopenSessionTakenByCleanup(sessionId) {
        assertRecordId(sessionId);
        // Asked at every prompt and Stop, and nearly always there is nothing to
        // reopen: one read by id says so (0.2 ms, where the statement below took
        // 6 on 3,000 rows). The statement checks again for itself.
        const state = await this.queryFirst(`SELECT cleanup_by FROM ${sessionId}`);
        if (state[0]?.cleanup_by !== "deferred")
            return false;
        const rows = await this.queryFirst(`LET $me = (SELECT kc_session_id, started_at FROM ${sessionId})[0];
       LET $newer = (SELECT VALUE id FROM session
         WHERE kc_session_id = $me.kc_session_id AND started_at > $me.started_at LIMIT 1);
       UPDATE ${sessionId}
         SET cleanup_completed = false, ended_at = NONE, cleanup_claim_token = NONE,
             cleanup_by = NONE, reopen_count += 1
         WHERE cleanup_by = "deferred" AND $me.kc_session_id IS NOT NONE AND array::len($newer) = 0
         RETURN AFTER`);
        return rows.length > 0;
    }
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
    async clearSessionClaim(sessionId, by) {
        assertRecordId(sessionId);
        await this.queryExec(`UPDATE ${sessionId} SET cleanup_claim_token = NONE WHERE cleanup_by = $by`, { by });
    }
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
    async getOrphanedSessions(limit = 20, running = [], recentMs = 2 * 60 * 60_000) {
        const skip = new Set(running);
        const recent = await this.queryFirst(`SELECT <string>id AS id, kc_session_id FROM session
       WHERE last_active >= time::now() - duration::from_millis($recentMs)
         AND kc_session_id IS NOT NONE`, { recentMs: Math.max(0, Math.floor(recentMs)) });
        if (recent.length > 0) {
            // The database orders the rows, so that two started within the same
            // millisecond are told apart as it tells them apart.
            const ordered = await this.queryFirst(`SELECT <string>id AS id, kc_session_id, started_at FROM session
         WHERE kc_session_id IN $convs ORDER BY started_at DESC`, { convs: [...new Set(recent.map(r => r.kc_session_id))] });
            const newest = new Map();
            for (const r of ordered)
                if (!newest.has(r.kc_session_id))
                    newest.set(r.kc_session_id, r.id);
            for (const r of recent)
                if (newest.get(r.kc_session_id) === r.id)
                    skip.add(r.id);
        }
        return this.queryFirst(`SELECT id, started_at, kc_session_id, project_id FROM session
       WHERE (cleanup_completed != true
              OR (cleanup_by IS NOT NONE AND cleanup_claim_token IS NOT NONE
                  AND ended_at < time::now() - ${STRANDED_CLAIM_AFTER}))
         AND started_at < time::now() - 2m
         AND <string>id NOT IN $skip
       ORDER BY started_at DESC LIMIT $lim`, { lim: limit, skip: [...skip] });
    }
    /** The turns a conversation has stored; with a role, those of that role only. */
    async countTurnsForSession(kcSessionId, role) {
        if (!kcSessionId)
            return 0;
        const rows = await this.queryFirst(role
            ? `SELECT count() AS count FROM turn WHERE session_id = $sid AND role = $role GROUP ALL`
            : `SELECT count() AS count FROM turn WHERE session_id = $sid GROUP ALL`, role ? { sid: kcSessionId, role } : { sid: kcSessionId });
        return rows[0]?.count ?? 0;
    }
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
    async countTurnsSinceLastExtraction(kcSessionId, role) {
        if (!kcSessionId)
            return 0;
        const rows = await this.queryFirst(`LET $since = time::max((SELECT VALUE created_at FROM pending_work WITH INDEX pw_session_idx
         WHERE session_id = $sid AND work_type = "coalesced_extraction"));
       SELECT count() AS count FROM turn
         WHERE session_id = $sid${role ? " AND role = $role" : ""} AND ($since IS NONE OR timestamp > $since)
         GROUP ALL`, role ? { sid: kcSessionId, role } : { sid: kcSessionId });
        return rows[0]?.count ?? 0;
    }
    async linkSessionToTask(sessionId, taskId) {
        assertRecordId(sessionId);
        assertRecordId(taskId);
        await this.queryExec(`RELATE ${sessionId}->session_task->${taskId}`);
    }
    async linkTaskToProject(taskId, projectId) {
        assertRecordId(taskId);
        assertRecordId(projectId);
        await this.queryExec(`RELATE ${taskId}->task_part_of->${projectId}`);
    }
    async linkAgentToTask(agentId, taskId) {
        assertRecordId(agentId);
        assertRecordId(taskId);
        await this.queryExec(`RELATE ${agentId}->performed->${taskId}`);
    }
    async linkAgentToProject(agentId, projectId) {
        assertRecordId(agentId);
        assertRecordId(projectId);
        await this.queryExec(`RELATE ${agentId}->owns->${projectId}`);
    }
    // ── Graph traversal ────────────────────────────────────────────────────
    /**
     * BFS expansion from seed nodes along typed edges, with batched per-hop queries.
     * Uses multi-edge traversal (LIMIT 25 forward, LIMIT 10 reverse) to bound fan-out.
     */
    /**
     * Tag-boosted concept retrieval: extract keywords from query text,
     * find concepts tagged with matching terms, score by cosine similarity.
     * Returns concepts that pure vector search might miss due to embedding mismatch.
     */
    async tagBoostedConcepts(queryText, queryVec, limit = 10) {
        // Extract candidate tags from query — lowercase, deduplicate. Same
        // expanded stopword set as the rationale-display path in context-assembler.ts
        // (kept in sync to prevent the tag-boost from triggering on conversational
        // noise like "completely", "incorrect", "search", "context" — words that
        // would otherwise pull unrelated concepts via tag match).
        const stopwords = new Set([
            "the", "a", "an", "is", "are", "was", "were", "be", "been", "being", "have", "has", "had",
            "do", "does", "did", "will", "would", "could", "should", "may", "might", "can", "shall",
            "to", "of", "in", "for", "on", "with", "at", "by", "from", "as", "into", "about", "between",
            "through", "during", "it", "its", "this", "that", "these", "those", "i", "you", "we", "they",
            "my", "your", "our", "their", "what", "which", "who", "how", "when", "where", "why", "not",
            "no", "and", "or", "but", "if", "so", "any", "all", "some", "more", "just", "also", "than",
            "very", "too", "much", "many",
            "completely", "incorrect", "correct", "wrong", "right", "broken", "working", "missing",
            "really", "actually", "probably", "maybe", "perhaps", "clearly", "obviously", "exactly",
            "again", "still", "even", "well", "good", "bad", "great", "fine", "okay", "yeah", "yes",
            "basically", "mostly", "kind", "sort", "like", "want", "need", "make", "made",
            "take", "took", "give", "gave", "tell", "told", "show", "shown", "said", "says", "know",
            "knew", "think", "thought", "going", "doing", "done", "got", "get", "getting", "find",
            "found", "look", "looks", "looking", "seem", "seems", "mean", "means", "meant",
            "thing", "things", "stuff", "way", "ways", "time", "times", "place", "places", "part",
            "parts", "point", "points", "case", "issue", "issues", "problem", "problems", "fix",
            "fixes", "bug", "bugs", "error", "errors", "change", "changes", "update", "updates",
            "version", "versions", "question", "questions", "answer", "answers", "reason", "reasons",
            "context", "search", "report", "reports", "check", "checks", "status", "state", "states",
            "running", "runs", "ran", "start", "started", "stop", "stopped", "keep", "kept",
            "work", "works", "worked", "help", "helps", "helped", "needs", "needed",
            "wanted", "wants", "tried", "trying", "using", "used", "uses",
            "such", "then", "over", "under", "both", "each", "every",
            "before", "after", "above", "below", "while", "other", "others", "same", "different", "new", "old",
        ]);
        const words = queryText.toLowerCase().replace(/[^a-z0-9\s-]/g, "").split(/\s+/)
            .filter(w => w.length > 2 && !stopwords.has(w));
        if (words.length === 0)
            return [];
        const tagWords = words.slice(0, 8);
        try {
            // K4: `tags CONTAINSANY $tags` is index-served by concept_tags_idx
            // (schema.surql) so the cosine score is computed only over the bounded
            // tag-matching candidate set, not the full concept table. The tag filter
            // is listed FIRST so the planner uses the array-membership index before
            // the per-row cosine. Result semantics are unchanged.
            // COSINE_GUARD_OK: read-only keyword/tag concept retrieval — no
            // destructive follow-on. (Inline marker replaces a line-pinned
            // whitelist entry that drifted on every edit above it.)
            const rows = await this.queryFirst(`SELECT id, content AS text, stability AS importance, access_count AS accessCount,
                created_at AS timestamp, 'concept' AS table,
                vector::similarity::cosine(embedding, $vec) AS score
         FROM concept
         WHERE tags CONTAINSANY $tags
           AND embedding != NONE AND array::len(embedding) > 0
           AND superseded_at IS NONE
         ORDER BY score DESC
         LIMIT $limit`, { vec: queryVec, limit, tags: tagWords });
            return rows;
        }
        catch (e) {
            swallow.warn("surreal:tagBoostedConcepts", e);
            return [];
        }
    }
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
    async fulltextSearch(queryText, limits = {}, 
    /** Same soft project scope as vectorSearch: rows of this project, legacy
     *  rows without a project, and (for knowledge tables) scope='global' rows.
     *  Omit for the legacy cross-project search. Skills stay global. */
    projectId) {
        const terms = extractFtsTerms(queryText);
        if (terms.length === 0)
            return [];
        const scoreSum = terms.map((_, i) => `search::score(${i + 1})`).join(" + ");
        const params = {};
        terms.forEach((t, i) => { params[`t${i}`] = t; });
        if (projectId)
            params.pid = projectId;
        const knowledgeScope = projectId ? " AND (project_id IS NONE OR project_id = $pid OR scope = 'global')" : "";
        const turnScope = projectId ? " AND (project_id IS NONE OR project_id = $pid)" : "";
        const TABLES = [
            { table: "concept", field: "content", limit: limits.concept ?? 0, extra: `AND superseded_at IS NONE${knowledgeScope}` },
            { table: "turn", field: "text", limit: limits.turn ?? 0, extra: `AND pruned_at IS NONE${turnScope}` },
            { table: "memory", field: "text", limit: limits.memory ?? 0, extra: `AND (status = 'active' OR status IS NONE)${knowledgeScope}` },
            { table: "artifact", field: "description", limit: limits.artifact ?? 0, extra: knowledgeScope },
            // Never a skill that is not active, nor a reconcile fork of a shipped skill
            // (both as in skills.ts findRelevantSkills).
            { table: "skill", field: "description", limit: limits.skill ?? 0, extra: "AND (active = NONE OR active = true) AND forked_from_seed IS NONE" },
        ];
        const out = [];
        for (const { table, field, limit, extra } of TABLES) {
            if (limit <= 0)
                continue;
            const where = terms.map((_, i) => `${field} @${i + 1}@ $t${i}`).join(" OR ");
            const sql = `SELECT id, ${field} AS text, '${table}' AS table, (${scoreSum}) AS score ` +
                `FROM ${table} WHERE (${where}) ${extra} ORDER BY score DESC LIMIT ${Math.max(1, Math.floor(limit))}`;
            try {
                const rows = await this.queryFirst(sql, params);
                if (rows.length > 0 && rows.every((r) => !r.score)) {
                    // #7290 fallback: near-empty index → BM25 all-zero → rank by raw term frequency.
                    for (const r of rows)
                        r.score = ftsTermFrequency(String(r.text ?? ""), terms);
                    rows.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
                }
                out.push(...rows);
            }
            catch (e) {
                swallow.warn(`surreal:fulltextSearch:${table}`, e);
            }
        }
        return out;
    }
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
    async notLiveAmong(ids) {
        const byTable = new Map();
        for (const id of new Set(ids.map((i) => String(i)))) {
            if (!RECORD_ID_RE.test(id))
                continue;
            const table = id.slice(0, id.indexOf(":"));
            const list = byTable.get(table);
            if (list)
                list.push(id);
            else
                byTable.set(table, [id]);
        }
        if (byTable.size === 0)
            return [];
        const groups = [...byTable.entries()];
        const stmts = groups.map(([table, list]) => {
            const condition = LIVE_ROW_CONDITION.get(table);
            return `SELECT <string>id AS id FROM ${list.join(", ")}${condition ? ` WHERE ${condition}` : ""}`;
        });
        const results = await this.queryBatch(stmts);
        const current = new Set();
        for (const rows of results)
            for (const r of rows)
                current.add(String(r.id));
        return groups.flatMap(([, list]) => list).filter((id) => !current.has(id));
    }
    async graphExpand(nodeIds, queryVec, hops = 1) {
        if (nodeIds.length === 0)
            return [];
        const MAX_FRONTIER_SEEDS = 5; // max seed nodes to start BFS from
        const MAX_FRONTIER_PER_HOP = 3; // max nodes carried forward per hop (by score)
        const forwardEdgeList = "responds_to, mentions, related_to, narrower, broader, about_concept, reflects_on, skill_from_task, skill_uses_concept, owns, performed, task_part_of, session_task, produced, derived_from, relevant_to, used_in, artifact_mentions";
        const reverseEdgeList = "reflects_on, skill_from_task, produced, derived_from, performed, owns";
        const FORWARD_LIMIT = 25;
        const REVERSE_LIMIT = 10;
        // G3: read-path LIVENESS gate. graphExpand previously projected EVERY graph
        // neighbor with no liveness filter, so a superseded/archived/pruned (dead)
        // node with an edge from a live seed resurfaced as a live retrieval hit (a
        // recall back-door — dead knowledge re-entering context). Filter the
        // traversed destinations by a NONE-tolerant UNION of every dead-marker:
        // a node TYPE lacking a marker field reads NONE and PASSES (so live
        // turns/sessions/artifacts are unaffected); only a present-and-dead
        // value filters. Not so for a task or a subagent: each has a status of its
        // own that is not 'active', and is filtered too (see LIVE_NODE_WHERE).
        // Mirrors the per-table live predicates vectorSearch already
        // uses (concept superseded_at IS NONE; memory status='active'|NONE; turn
        // pruned_at IS NONE; skill/reflection active=true|NONE; archived_at IS NONE).
        const LIVENESS = LIVE_NODE_WHERE;
        // COSINE_GUARD_OK: read-only graph-expansion scoring — traversal only,
        // no destructive follow-on.
        const scoreExpr = ", IF embedding != NONE AND array::len(embedding) > 0 THEN vector::similarity::cosine(embedding, $vec) ELSE 0 END AS score";
        const bindings = { vec: queryVec };
        const selectFields = `SELECT id, text, content, description, importance, stability,
                  access_count AS accessCount, created_at AS timestamp,
                  IF id IS NOT NONE THEN meta::tb(id) ELSE 'unknown' END AS table${scoreExpr}`;
        const seen = new Set(nodeIds);
        const allNeighbors = [];
        let frontier = nodeIds.slice(0, MAX_FRONTIER_SEEDS).filter((id) => RECORD_ID_RE.test(id));
        for (let hop = 0; hop < hops && frontier.length > 0; hop++) {
            // 2 stmts per seed (forward + reverse multi-edge) instead of 25
            const stmts = [];
            for (const id of frontier) {
                stmts.push(`${selectFields} FROM ${id}->(${forwardEdgeList})->? ${LIVENESS} LIMIT ${FORWARD_LIMIT}`);
                stmts.push(`${selectFields} FROM ${id}<-(${reverseEdgeList})<-? ${LIVENESS} LIMIT ${REVERSE_LIMIT}`);
            }
            let queryResults;
            try {
                queryResults = await this.queryBatch(stmts, bindings);
            }
            catch (e) {
                swallow.warn("surreal:graphExpand:batch", e);
                break;
            }
            const nextFrontier = [];
            for (const rawRows of queryResults) {
                const rows = rawRows;
                for (const row of rows) {
                    if (row.id == null)
                        continue;
                    const nodeId = String(row.id);
                    if (seen.has(nodeId))
                        continue;
                    seen.add(nodeId);
                    const text = (row.text ?? row.content ?? row.description ?? null);
                    if (text) {
                        const score = typeof row.score === "number" ? row.score : 0;
                        allNeighbors.push({
                            text,
                            importance: (row.importance ?? row.stability),
                            accessCount: row.accessCount,
                            timestamp: row.timestamp,
                            table: String(row.table ?? "unknown"),
                            id: nodeId,
                            score,
                        });
                        if (RECORD_ID_RE.test(nodeId)) {
                            nextFrontier.push({ id: nodeId, score });
                        }
                    }
                }
            }
            frontier = nextFrontier
                .sort((a, b) => b.score - a.score)
                .slice(0, MAX_FRONTIER_PER_HOP)
                .map((n) => n.id);
        }
        return allNeighbors;
    }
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
    async bumpAccessCounts(ids) {
        // 0.7.122: coerce FIRST — callers hand over raw result rows whose id can
        // be a RecordId OBJECT, and `.replace` on it threw, failing the entire
        // bump batch (16 silent batch failures post-cutover, daemon.log).
        const validated = ids.map(id => String(id)).filter(id => { try {
            assertRecordId(id);
            return true;
        }
        catch {
            return false;
        } });
        if (validated.length === 0)
            return;
        try {
            // Direct interpolation (safe: assertRecordId validates format above).
            // Cannot use `UPDATE $ids` binding — SurrealDB treats string arrays as
            // literal strings, not record references, causing silent no-ops.
            const stmts = validated.flatMap(id => {
                const key = id.replace(":", "_");
                return [
                    // `hits += 1`, NOT `hits = (hits ?? 0) + 1`: inside UPSERT's SET the
                    // ??-form evaluates against a blank doc on THIS engine (3.0.1) and
                    // the counter never increments (live-probed 2026-06-12); += works.
                    `UPSERT access_stats:⟨${key}⟩ SET hits += 1, last_accessed = time::now(), target = ${id}`,
                    // Amortized sync — fires at most weekly per row (the WHERE gate on a
                    // non-matching row writes NOTHING to the vlog). `synced_hits` on the
                    // row is the watermark of side-table hits already folded into
                    // access_count, so the fold never double-counts.
                    `LET $h = (SELECT VALUE hits FROM ONLY access_stats:⟨${key}⟩) ?? 0;
           UPDATE ${id} SET access_count = (access_count ?? 0) + math::max([$h - (synced_hits ?? 0), 0]), synced_hits = $h, last_accessed = time::now() WHERE last_accessed IS NONE OR last_accessed < time::now() - 7d`,
                ];
            });
            await this.queryBatch(stmts);
        }
        catch (e) {
            swallow.warn("surreal:bumpAccessCounts", e);
        }
    }
    /** 0.7.121 — exact access counts for scoring: row's (possibly week-stale)
     *  access_count + un-synced side-table delta. Direct record fetches, O(1)
     *  per id. Returns Map<targetId, {hits, syncedHits}> for ids that have any
     *  side-table row. */
    async fetchAccessDeltas(ids) {
        const out = new Map();
        const validated = ids.map(id => String(id)).filter(id => { try {
            assertRecordId(id);
            return true;
        }
        catch {
            return false;
        } });
        if (validated.length === 0)
            return out;
        try {
            // Two direct-record point fetches (no table scans, no embedding bytes):
            // side-table totals, then the rows' synced watermarks.
            const statTargets = validated.map(id => `access_stats:⟨${id.replace(":", "_")}⟩`).join(", ");
            const stats = await this.queryFirst(`SELECT <string>target AS target, hits FROM ${statTargets}`);
            if (stats.length === 0)
                return out;
            const hitIds = stats.map(s => String(s.target));
            const watermarks = await this.queryFirst(`SELECT <string>id AS id, synced_hits FROM ${hitIds.join(", ")}`);
            const synced = new Map(watermarks.map(w => [String(w.id), w.synced_hits ?? 0]));
            for (const s of stats) {
                const delta = (s.hits ?? 0) - (synced.get(String(s.target)) ?? 0);
                if (delta > 0)
                    out.set(String(s.target), delta);
            }
        }
        catch (e) {
            swallow("surreal:fetchAccessDeltas", e);
        }
        return out;
    }
    // ── Concept / Memory / Artifact CRUD ───────────────────────────────────
    /** W2-07 (2026-06-10): returns { id, existed } — `existed: true` when the
     *  content resolved to a pre-existing concept (exact or >0.92-cosine dedup,
     *  including race-recovery paths). commitConcept uses the flag to skip
     *  re-running hierarchy/related_to link scans for recurring concepts — the
     *  per-turn re-wiring that produced ×4,541 duplicate edges on hot pairs. */
    async upsertConcept(content, embedding, source, provenance, projectId, embeddingTarget) {
        if (!content?.trim())
            return { id: "", existed: false };
        // Store backstop (write-guard.ts): a secret in the content or embed
        // target is redacted here even if the caller skipped commitKnowledge, and
        // the caller's vector — computed from the unredacted text — is dropped so
        // the row is stored un-embedded and backfillConceptEmbeddings re-embeds
        // it from the redacted target.
        {
            const g = redactFields({ content, embeddingTarget }, "upsertConcept");
            if (g.changed) {
                content = g.fields.content;
                embeddingTarget = g.fields.embeddingTarget;
                embedding = null;
            }
        }
        content = content.trim();
        // Two-stage dedup. Stage 1: candidate generation by embedding similarity.
        // K20 (batch-3 KNN rewrite): use the `concept_vec_idx` HNSW index via the
        // KNN operator (`embedding <|K,EF|> $vec`) instead of a bare cosine + ORDER
        // BY, which was a FULL linear scan over every concept on every upsert (O(N),
        // ~8k rows in production). K is over-fetched (50, EF 100) so the in-process
        // exact-lowercase + >0.92 post-filter below still sees the true nearest
        // neighbours — recall@10 validated 10/10 at K≈50 against the live DB in
        // batch-3, so the prior "approximate-KNN would mint duplicates" concern
        // (the old T5 comment) does not hold at this K. A near-duplicate sits at
        // cosine >0.92, far inside the top-50 by similarity, so the keeper is found.
        // Stage 2 (precise, in-process): scan those candidates for an exact
        // lowercase-equal content match, else the highest >0.92 cosine sibling.
        //
        // Fallback path: when the caller did not supply an embedding (degraded
        // env / no embeddings service), keep the lowercase-equality scan so
        // dedup remains correct even though it costs a full table scan in
        // that branch. The hot path is the KNN one.
        let existingId = null;
        if (embedding?.length) {
            // COSINE_GUARD_OK: read-only dedup candidate scan — the only follow-on
            // writes are the guarded UPDATE-existing / CREATE-new below.
            const candidates = await this.queryFirst(`SELECT id, content, vector::similarity::cosine(embedding, $vec) AS score
         FROM concept
         WHERE embedding <|50,100|> $vec
           AND superseded_at IS NONE
         ORDER BY score DESC
         LIMIT 10`, { vec: embedding });
            const target = content.toLowerCase();
            // High-similarity dedup branch: even if labels disagree, cosine >0.92
            // on the new content's embedding vs an existing concept's embedding
            // means they describe the same thing. Mirrors createMemory's dedup.
            // We check this AFTER the exact-label scan so an exact match wins,
            // but BEFORE creating a new row.
            let highSimId = null;
            for (const c of candidates) {
                const cContent = (c.content ?? "").toLowerCase();
                if (cContent === target) {
                    existingId = String(c.id);
                    break;
                }
                if (highSimId === null && typeof c.score === "number" && c.score > 0.92) {
                    highSimId = String(c.id);
                }
            }
            if (!existingId && highSimId)
                existingId = highSimId;
        }
        else {
            const rows = await this.queryFirst(`SELECT id FROM concept WHERE string::lowercase(content) = string::lowercase($content) AND superseded_at IS NONE LIMIT 1`, { content });
            if (rows.length > 0)
                existingId = String(rows[0].id);
        }
        if (existingId) {
            const id = existingId;
            assertRecordId(id);
            // 0.7.121: counter goes to the access_stats side table (see
            // bumpAccessCounts) — the old unconditional UPDATE here rewrote the
            // full embedded row on EVERY dedup-hit, i.e. every time turn ingestion
            // re-encountered a known concept: a top write-amplifier behind the
            // 63.8GB vlog. Backfills below are WHERE-gated: a non-matching WHERE
            // writes NO row version, so the fat rewrite only happens when
            // something is genuinely missing (rare).
            await this.bumpAccessCounts([id]);
            if (embedding?.length) {
                await this.queryExec(`UPDATE ${id} SET embedding = $emb WHERE embedding IS NONE OR array::len(embedding) = 0`, { emb: embedding });
            }
            if (projectId) {
                await this.queryExec(`UPDATE ${id} SET project_id = $pid WHERE project_id IS NONE`, { pid: projectId });
            }
            // R12/K16: WHERE-gated backfill of embedding_target onto a deduped row
            // that predates this column (or was created content-only), so a later
            // heal of an un-embedded row reproduces the daemon's richer target rather
            // than diverging to content-only. Only when it diverges from content;
            // WHERE-gated so a no-op writes no row version (same write-amp discipline
            // as the embedding/project_id backfills above).
            if (embeddingTarget && embeddingTarget !== content) {
                await this.queryExec(`UPDATE ${id} SET embedding_target = $et WHERE embedding_target IS NONE`, { et: embeddingTarget });
            }
            return { id, existed: true };
        }
        const emb = embedding?.length ? embedding : undefined;
        const record = { content, source: source ?? undefined };
        if (emb)
            record.embedding = emb;
        if (provenance)
            record.provenance = provenance;
        if (projectId)
            record.project_id = projectId;
        // R12/K16: persist the embed target only when it diverges from `content`,
        // so backfillConceptEmbeddings can re-embed an un-embedded row with the same
        // richer target the create path used (`${content} ${searchTerms}` from the
        // daemon). Skip when identical to content to avoid duplicating it. Mirrors
        // createMemory's embedding_target handling (K51).
        if (embeddingTarget && embeddingTarget !== content)
            record.embedding_target = embeddingTarget;
        // K3 — deterministic content-hash record id as the DB-level dedup seal.
        //
        // SELECT-then-CREATE has a TOCTOU window: two concurrent upserts can both
        // observe the SELECT-miss above and race into CREATE, minting an exact
        // duplicate (the M5 race). A schema-level computed UNIQUE on lowercased
        // content was considered, but landing a fresh UNIQUE index on a live
        // concept table that ALREADY carries active duplicates (the very symptom
        // here) would be REJECTED at daemon boot by runSchema() — a deterministic
        // 100%-of-installs break — unless preceded by an in-DB active-duplicate
        // merge expressed with idioms this codebase's migrations have never used
        // (FOR/GROUP-keeper/$parent). upsertConcept is the SOLE `CREATE concept`
        // funnel (grep-verified), so keying the row's PRIMARY id on a hash of the
        // normalized content gives the same idempotency seal with zero DDL/boot
        // risk: two racers compute the same id and SurrealDB's native record-id
        // uniqueness rejects the loser's CREATE with AlreadyExists, which
        // isUniqueViolation() catches (it matches record-id AND index violations).
        // Hash the LOWERCASED+trimmed content so case-only variants collide and
        // fold, matching the lowercase dedup semantics above.
        //
        // R11 (K3 refinement): PREFIX the hash with a constant non-digit letter
        // ("c"). VERIFIED driver behavior (probed against surrealdb's RecordId): a
        // RecordId whose KEY is an all-digit STRING stringifies WITH angle brackets
        // — `concept:⟨000…⟩` — because a bare-digit key would round-trip as a NUMBER.
        // That bracketed form fails this codebase's RECORD_ID_RE (⟨/⟩ are outside
        // [a-zA-Z0-9_]), so the existing-row re-upsert path's assertRecordId(String(
        // id)) threw and edge-wiring dropped the row. (A digit-FIRST but mixed-alnum
        // key like `0ab…` is NOT bracketed, so only an entirely-digit hash tail is
        // pathological — ~1-in-10^31, but reachable across ~1M installs.) The "c"
        // prefix guarantees a non-digit key on EVERY id, so the driver emits the
        // bare `concept:c…` form that RECORD_ID_RE accepts on write and on the
        // returned id. "c" is itself a hex char, so the 31-hex tail + "c" stays in
        // [0-9a-f]+ and dedup semantics are unchanged (still a pure function of
        // lowercased content). 31 hex + 1 letter = 32 chars = 124 bits of hash
        // entropy → no accidental cross-content collisions at single-host volume.
        const contentKey = "c" + createHash("sha256").update(content.toLowerCase()).digest("hex").slice(0, 31);
        try {
            const created = await this.queryFirst(`CREATE concept:⟨${contentKey}⟩ CONTENT $record RETURN id`, { record });
            return { id: String(created[0]?.id ?? ""), existed: false };
        }
        catch (createErr) {
            if (isUniqueViolation(createErr)) {
                swallow.warn("upsertConcept:dedupRace", createErr);
                // Stage A: lowercase-exact rematch. Cheap, covers the common case
                // where two callers wrote the same content string concurrently —
                // both targeted concept:⟨contentKey⟩ and the winner's row is active.
                const existing = await this.queryFirst(`SELECT id FROM concept WHERE string::lowercase(content) = string::lowercase($content) AND superseded_at IS NONE LIMIT 1`, { content }).catch(e => { swallow.warn("upsertConcept:selectAfterRace", e); return []; });
                if (existing[0]?.id)
                    return { id: String(existing[0].id), existed: true };
                // Stage B (R7 F1): when the race winner deduped via KNN cosine
                // (>0.92 sim, different content text — synonym/paraphrase), the
                // lowercase rematch above won't find it. Replay the same KNN
                // similarity match the initial dedup pass would have done so the
                // caller still receives the correct id instead of the empty string.
                if (embedding?.length) {
                    // COSINE_GUARD_OK: read-only race-fallback KNN rematch — resolves
                    // the dedup-race winner's id; no destructive follow-on.
                    const knn = await this.queryFirst(
                    // K20: HNSW KNN over-fetch (concept_vec_idx) instead of a full
                    // linear cosine scan; over-fetch 50 then take the top sibling.
                    `SELECT id, vector::similarity::cosine(embedding, $vec) AS score
             FROM concept
             WHERE embedding <|50,100|> $vec
               AND superseded_at IS NONE
             ORDER BY score DESC
             LIMIT 1`, { vec: embedding }).catch(e => { swallow.warn("upsertConcept:knnAfterRace", e); return []; });
                    if (knn[0] && typeof knn[0].score === "number" && knn[0].score > 0.92 && knn[0].id) {
                        return { id: String(knn[0].id), existed: true };
                    }
                }
                // K3 — append-only re-learn fallback. The deterministic id collided
                // but NO active row matches (Stage A + B both missed): the only
                // occupant of concept:⟨contentKey⟩ is a SUPERSEDED twin of this
                // content. The pre-K3 bare `CREATE concept` (random id) always
                // succeeded here, minting a fresh active sibling — re-learning
                // previously-superseded content is legitimate and append-only. Preserve
                // that by retrying the CREATE with a random id so the seal never turns
                // a re-learn into a hard throw.
                try {
                    // R11 (K3): same constant non-digit "c" prefix as the deterministic
                    // key above. randomUUID() hex can also be all-digit, which the driver
                    // would bracket into an id that fails RECORD_ID_RE on the next
                    // re-upsert; the leading letter prevents that on the re-learn path too.
                    const reborn = await this.queryFirst(`CREATE concept:⟨c${randomUUID().replace(/-/g, "")}⟩ CONTENT $record RETURN id`, { record });
                    // Defensive: only return on a real id. If the retry yields nothing
                    // (or the collision was a content-UNIQUE-index violation rather than
                    // the deterministic-id mechanism this fallback assumes), fall through
                    // to rethrow the original error so the R7 "rethrow on unrecoverable"
                    // contract is preserved rather than masked.
                    if (Array.isArray(reborn) && reborn[0]?.id) {
                        return { id: String(reborn[0].id), existed: false };
                    }
                }
                catch (rebornErr) {
                    swallow.warn("upsertConcept:rebornAfterRace", rebornErr);
                }
            }
            throw createErr;
        }
    }
    /** W2-09 (2026-06-10): returns { id, existed } — `existed: true` when the
     *  path-unique dedup resolved to a pre-existing artifact row. commitArtifact
     *  uses the flag to skip re-running the artifact_mentions link scan on every
     *  re-edit of the same file (~5 duplicate edges + one wasted embed per
     *  Write/Edit before the fix). */
    async createArtifact(path, type, description, embedding, projectId) {
        // Store backstop (write-guard.ts): redact; a vector computed from the
        // unredacted text is dropped (backfillArtifactEmbeddings re-embeds).
        // `path` is the UNIQUE identity key and is never rewritten — every
        // secret-shaped path used to collapse into one placeholder row — so a
        // secret-shaped path refuses the write (review 2026-12, finding 11).
        if (typeof path === "string" && redactForWrite(path) !== path) {
            throw new WriteGuardRefusal("artifact path holds secret-shaped text; identifiers are never rewritten, so the artifact was not stored");
        }
        {
            const g = redactFields({ description }, "createArtifact");
            if (g.changed) {
                description = g.fields.description;
                embedding = null;
            }
        }
        // Dedup by `path`: PostToolUse re-fires (duplicate-row bug class)
        // would otherwise produce duplicate artifact rows for the same file.
        // The schema has no session_id on artifact (artifacts are global by
        // path, not session-scoped), and content_hash is optional/unpopulated
        // by current callers — so path alone is the correct identity key.
        //
        // Strategy: try the CREATE, and on a UNIQUE-index rejection from the
        // artifact_path_unique constraint, re-SELECT to return the existing
        // row's id. This eliminates the prior SELECT-then-CREATE TOCTOU window
        // (where a sibling could CREATE between our SELECT-miss and our CREATE)
        // and removes the silent `.catch(() => [])` that previously masked a
        // SELECT failure and let a duplicate CREATE land.
        const record = { path, type, description };
        if (embedding?.length)
            record.embedding = embedding;
        if (projectId)
            record.project_id = projectId;
        try {
            const rows = await this.queryFirst(`CREATE artifact CONTENT $record RETURN id`, { record });
            return { id: String(rows[0]?.id ?? ""), existed: false };
        }
        catch (createErr) {
            if (path && isUniqueViolation(createErr)) {
                // Sibling already wrote the row — fetch its id and return.
                const existing = await this.queryFirst(`SELECT id FROM artifact WHERE path = $path LIMIT 1`, { path }).catch(e => { swallow.warn("createArtifact:selectAfterUnique", e); return []; });
                if (existing[0]?.id)
                    return { id: String(existing[0].id), existed: true };
                // TOCTOU close-out: the sibling row was deleted between our CREATE
                // rejection and our SELECT, so the path is no longer occupied. Retry
                // CREATE once — succeeds in the normal case, only re-fails if a third
                // racer slipped in. The double-disappearing-row case is so unlikely we
                // wrap it as a distinct error rather than infinite-looping.
                try {
                    const retried = await this.queryFirst(`CREATE artifact CONTENT $record RETURN id`, { record });
                    return { id: String(retried[0]?.id ?? ""), existed: false };
                }
                catch (retryErr) {
                    if (isUniqueViolation(retryErr)) {
                        const existingAgain = await this.queryFirst(`SELECT id FROM artifact WHERE path = $path LIMIT 1`, { path }).catch(() => []);
                        if (existingAgain[0]?.id)
                            return { id: String(existingAgain[0].id), existed: true };
                        // isUniqueViolation accepts non-Error inputs (plain-object errors
                        // from raw RPC layers), so retryErr may not be an Error instance.
                        // Cast unconditionally would produce `cause=undefined` and a
                        // useless wrapper. Build a faithful message + chain instead.
                        const retryMsg = retryErr instanceof Error
                            ? retryErr.message
                            : String(retryErr);
                        const retryCause = retryErr instanceof Error
                            ? retryErr
                            : new Error(String(retryErr));
                        throw new Error(`createArtifact: UNIQUE conflict with disappearing row (cause=${retryMsg})`, { cause: retryCause });
                    }
                    throw retryErr;
                }
            }
            throw createErr;
        }
    }
    async createMemory(text, embedding, importance, category, sessionId, projectId, embeddingTarget, 
    /** Provenance tag stored in `source` (defaults to the category). Lets a
     *  caller's writes be counted separately, e.g. supersede's session cap. */
    sourceTag) {
        const source = category ?? "general";
        // Store backstop (write-guard.ts): redact text and embed target; a vector
        // computed from the unredacted text is dropped (backfillMemoryEmbeddings
        // re-embeds from the redacted embedding_target ?? text).
        {
            const g = redactFields({ text, embeddingTarget }, "createMemory");
            if (g.changed) {
                text = g.fields.text;
                embeddingTarget = g.fields.embeddingTarget;
                embedding = null;
            }
        }
        // v0.7.93 append-only: was a cosine-≥0.92 dedup that silently DISCARDED
        // the incoming text and bumped the existing row's importance/access_count.
        // That's the family-2 silent-data-loss bug (text never persists).
        // New behavior: tightened to exact lexical text equality on the same
        // category. If a byte-identical row exists, treat it as a re-save (bump
        // access + importance, keep the original text). Otherwise CREATE a new
        // row even when cosine is high — semantically-similar-but-different
        // content is preserved as siblings; consolidation (now soft-archiving)
        // can collapse later, audit trail intact.
        if (text && text.length > 0) {
            // A re-save only of a row this writer can see: one of its own project
            // first, else an unscoped row. Another project's identical text is a
            // different memory (its id must not be handed out, nor its importance
            // raised, from here). Two lookups, so that which row answers does not
            // depend on the order the store happens to return them in.
            const findExact = (scope, binds) => this.queryFirst(`SELECT id, importance FROM memory
         WHERE string::lowercase(text) = string::lowercase($text)
           AND category = $cat
           AND (status = 'active' OR status IS NONE)
           AND ${scope}
         LIMIT 1`, { text, cat: source, ...binds });
            let exact;
            if (source === "handoff" && projectId) {
                // A project's handoff note is read as the newest of its current notes
                // (getLatestHandoff). Handing back an older row for a note written
                // again in the same words would leave another, older note as the
                // newest, and an unscoped row is never shown by that read at all. So
                // a note is a re-save only of the row that read returns now; in every
                // other case it is written as a new row.
                const newest = await this.queryFirst(`SELECT id, importance, text, created_at ${NEWEST_HANDOFF_OF_PROJECT}`, { pid: String(projectId) });
                exact = newest.filter((row) => typeof row.text === "string" && row.text.toLowerCase() === text.toLowerCase());
            }
            else {
                exact = projectId ? await findExact("<string>project_id = $pid", { pid: String(projectId) }) : [];
                // "No project" is stored as an absent field, and by older writers as NULL or "".
                if (exact.length === 0)
                    exact = await findExact("(project_id IS NONE OR project_id IS NULL OR project_id = '')", {});
            }
            if (exact.length > 0) {
                const existingId = String(exact[0].id);
                assertRecordId(existingId);
                // 0.7.121 (QA C1): same amplifier class as the concept dedup-hit —
                // counter to the side table; importance write WHERE-gated so a
                // no-raise rewrite emits no row version.
                await this.bumpAccessCounts([existingId]);
                await this.queryExec(`UPDATE ${existingId} SET importance = $imp WHERE importance IS NONE OR importance < $imp`, { imp: importance });
                return existingId;
            }
        }
        const record = { text, importance, category: source, source: sourceTag || source };
        if (embedding?.length)
            record.embedding = embedding;
        if (sessionId)
            record.session_id = sessionId;
        if (projectId)
            record.project_id = projectId;
        // K51: persist the embed target only when it diverges from `text`, so the
        // backfill can re-embed an un-embedded row with the same short target the
        // create path used. Skip when identical to avoid duplicating `text`.
        if (embeddingTarget && embeddingTarget !== text)
            record.embedding_target = embeddingTarget;
        const rows = await this.queryFirst(`CREATE memory CONTENT $record RETURN id`, { record });
        return String(rows[0]?.id ?? "");
    }
    async createMonologue(sessionId, category, content, embedding, 
    /** The work item's project. Stored so the wake-up briefing and retrieval
     *  only show a project its own traces. */
    projectId) {
        // Category allow-list (daemon-types MONOLOGUE_CATEGORIES): the writer
        // already filters, this keeps any other caller from minting categories.
        if (!MONOLOGUE_CATEGORIES.has(category)) {
            swallow.warn("surreal:createMonologue", new Error(`monologue category "${String(category).slice(0, 40)}" is not allowed — not stored`));
            return "";
        }
        // Store backstop (write-guard.ts): redact; a vector computed from the
        // unredacted text is dropped (backfillMonologueEmbeddings re-embeds).
        {
            const g = redactFields({ content }, "createMonologue");
            if (g.changed) {
                content = g.fields.content;
                embedding = null;
            }
        }
        // Exact-content dedup on write, mirroring createMemory above. The daemon
        // re-extracts a session's transcript on retries / re-runs, and a bare CREATE
        // would duplicate every monologue each time. Monologue feeds soul generation
        // (pending-work.ts soul_generate/soul_evolve), so dupes directly skew
        // identity synthesis. A byte-identical (session_id, category, content) row is
        // a re-save → return its id. Semantically-similar-but-different traces remain
        // siblings; consolidation can collapse them later (same philosophy as memory).
        if (content && content.length > 0) {
            const exact = await this.queryFirst(`SELECT id FROM monologue
         WHERE string::lowercase(content) = string::lowercase($content)
           AND session_id = $sid
           AND category = $cat
         LIMIT 1`, { content, sid: sessionId, cat: category });
            if (exact.length > 0) {
                const existingId = String(exact[0].id);
                assertRecordId(existingId);
                return existingId;
            }
        }
        const record = { session_id: sessionId, category, content };
        if (embedding?.length)
            record.embedding = embedding;
        if (projectId)
            record.project_id = projectId;
        const rows = await this.queryFirst(`CREATE monologue CONTENT $record RETURN id`, { record });
        return String(rows[0]?.id ?? "");
    }
    // ── Core Memory (Tier 0/1) ─────────────────────────────────────────────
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
    async getAllCoreMemory(tier, sessionId) {
        try {
            if (tier === 1 && sessionId) {
                return await this.queryFirst(`SELECT * FROM core_memory
           WHERE active = true AND tier = 1
             AND (session_id = $sid OR session_id IS NONE OR session_id = "")
           ORDER BY priority DESC`, { sid: sessionId });
            }
            if (tier != null) {
                return await this.queryFirst(`SELECT * FROM core_memory WHERE active = true AND tier = $tier ORDER BY priority DESC`, { tier });
            }
            return await this.queryFirst(`SELECT * FROM core_memory WHERE active = true ORDER BY tier ASC, priority DESC`);
        }
        catch (e) {
            swallow.warn("surreal:getAllCoreMemory", e);
            return [];
        }
    }
    async createCoreMemory(text, category, priority, tier, sessionId) {
        // Store backstop (write-guard.ts). core_memory has no embedding.
        text = redactFields({ text }, "createCoreMemory").fields.text;
        const record = { text, category, priority, tier, active: true };
        if (sessionId)
            record.session_id = sessionId;
        const rows = await this.queryFirst(`CREATE core_memory CONTENT $record RETURN id`, { record });
        const id = String(rows[0]?.id ?? "");
        if (!id)
            throw new Error("createCoreMemory: CREATE returned no ID");
        return id;
    }
    async updateCoreMemory(id, fields) {
        assertRecordId(id);
        // Store backstop (write-guard.ts).
        if (typeof fields.text === "string") {
            fields = { ...fields, text: redactFields({ text: fields.text }, "updateCoreMemory").fields.text };
        }
        const ALLOWED_FIELDS = new Set(["text", "category", "priority", "tier", "active"]);
        const sets = [];
        const bindings = {};
        for (const [key, val] of Object.entries(fields)) {
            if (val !== undefined && ALLOWED_FIELDS.has(key)) {
                sets.push(`${key} = $${key}`);
                bindings[key] = val;
            }
        }
        if (sets.length === 0)
            return false;
        sets.push("updated_at = time::now()");
        const rows = await this.queryFirst(`UPDATE ${id} SET ${sets.join(", ")} RETURN id`, bindings);
        return rows.length > 0;
    }
    async deleteCoreMemory(id) {
        assertRecordId(id);
        await this.queryExec(`UPDATE ${id} SET active = false, updated_at = time::now()`);
    }
    // ── Wakeup & lifecycle queries ─────────────────────────────────────────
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
    async getLatestHandoff(projectId) {
        if (!projectId)
            return null;
        try {
            const rows = await this.queryFirst(`SELECT text, created_at ${NEWEST_HANDOFF_OF_PROJECT}`, { pid: projectId });
            return rows[0] ?? null;
        }
        catch (e) {
            swallow.warn("surreal:getLatestHandoff", e);
            return null;
        }
    }
    async countResolvedSinceHandoff(handoffCreatedAt, projectId) {
        if (!projectId)
            return 0;
        try {
            const rows = await this.queryFirst(`SELECT count() AS count FROM memory WHERE status = 'resolved' AND resolved_at > $ts AND project_id = $pid GROUP ALL`, { ts: handoffCreatedAt, pid: projectId });
            return rows[0]?.count ?? 0;
        }
        catch (e) {
            swallow.warn("surreal:countResolvedSinceHandoff", e);
            return 0;
        }
    }
    async getAllIdentityChunks() {
        try {
            return await this.queryFirst(`SELECT text, chunk_index FROM identity_chunk
         WHERE active = true OR active IS NONE
         ORDER BY chunk_index ASC`);
        }
        catch (e) {
            swallow.warn("surreal:getAllIdentityChunks", e);
            return [];
        }
    }
    /** Recent monologue traces of ONE project. Legacy rows without a project_id
     *  and calls without a project return nothing (fail closed). */
    async getRecentMonologues(limit = 5, projectId) {
        if (!projectId)
            return [];
        try {
            return await this.queryFirst(`SELECT category, content, timestamp FROM monologue WHERE project_id = $pid ORDER BY timestamp DESC LIMIT $lim`, { lim: limit, pid: projectId });
        }
        catch (e) {
            swallow.warn("surreal:getRecentMonologues", e);
            return [];
        }
    }
    /** Last turns of the most recent OTHER session of the same project. Without
     *  a project there is no "previous session" to show: picking the newest
     *  session globally showed a new session in repo B the last turns of repo A. */
    async getPreviousSessionTurns(currentSessionId, limit = 10, projectId) {
        if (!projectId)
            return [];
        try {
            let prevSessionQuery;
            const bindings = { lim: limit, pid: projectId };
            if (currentSessionId) {
                // currentSessionId is the kc-session UUID (the hook payload's
                // session_id) — NOT a session Thing. The previous form cast it with
                // type::record(), which throws "Could not cast into `record`" on
                // every call (swallowed below → []), silently killing prev-session
                // context since introduction. Compare against kc_session_id instead;
                // rows predating kc ids (NONE) stay eligible as "previous".
                prevSessionQuery = `SELECT id, started_at FROM session WHERE project_id = $pid AND (kc_session_id IS NONE OR kc_session_id != $current) ORDER BY started_at DESC LIMIT 1`;
                bindings.current = currentSessionId;
            }
            else {
                prevSessionQuery = `SELECT id, started_at FROM session WHERE project_id = $pid ORDER BY started_at DESC LIMIT 1`;
            }
            const sessionRows = await this.queryFirst(prevSessionQuery, bindings);
            if (sessionRows.length === 0)
                return [];
            const prevSessionId = String(sessionRows[0].id);
            const turns = await this.queryFirst(`SELECT role, text, tool_name, timestamp FROM turn
         WHERE id IN (SELECT VALUE in FROM part_of WHERE out = type::record($sid))
           AND text != NONE AND text != ""
           AND pruned_at IS NONE
         ORDER BY timestamp DESC LIMIT $lim`, 
            // type::record($sid): SurrealDB treats string bindings as literal
            // strings, never record references (same trap as the ACAN fetch,
            // see the interpolation note near queryBatch) — a bare $sid string
            // matches zero part_of.out records.
            { sid: prevSessionId, lim: limit });
            return turns.reverse();
        }
        catch (e) {
            swallow.warn("surreal:getPreviousSessionTurns", e);
            return [];
        }
    }
    async getUnresolvedMemories(limit = 5) {
        try {
            return await this.queryFirst(
            // K33: the raw-column predicate `importance >= 6` is listed FIRST so
            // memory_importance_idx serves it as a bounded range scan (only the
            // high-importance tail, a small fraction of a forever-growing table)
            // rather than a full memory scan. The status/category predicates are
            // residual filters applied to that already-bounded candidate set, and
            // the ORDER BY (by the decay-adjusted projection) then sorts only those
            // few rows — never a full-table sort. Net: the index bounds the scan;
            // the sort cost is O(candidates>=6), not O(memory).
            `SELECT id, text,
                math::max([importance - math::min([math::floor(duration::days(time::now() - created_at) / 7), 3]), 0]) AS importance,
                category
         FROM memory
         WHERE importance >= 6
           AND (status IS NONE OR status = 'active')
           AND category NOT IN ['handoff', 'monologue', 'reflection', 'compaction', 'consolidation']
         ORDER BY importance DESC
         LIMIT $lim`, { lim: limit });
        }
        catch (e) {
            swallow.warn("surreal:getUnresolvedMemories", e);
            return [];
        }
    }
    async getRecentFailedCausal(limit = 3) {
        try {
            return await this.queryFirst(`SELECT description, chain_type, created_at FROM causal_chain WHERE success = false ORDER BY created_at DESC LIMIT $lim`, { lim: limit });
        }
        catch (e) {
            swallow.warn("surreal:getRecentFailedCausal", e);
            return [];
        }
    }
    async resolveMemory(memoryId) {
        try {
            assertRecordId(memoryId);
            await this.queryFirst(`UPDATE ${memoryId} SET status = 'resolved', resolved_at = time::now()`);
            return true;
        }
        catch (e) {
            swallow.warn("surreal:resolveMemory", e);
            return false;
        }
    }
    // ── Utility cache ──────────────────────────────────────────────────────
    async updateUtilityCache(memoryId, utilization) {
        try {
            assertRecordId(memoryId);
            // K21: race-free running average. The pre-K21 form did a non-atomic
            // read-compute-write of the mean (`avg_utilization = (avg_utilization *
            // count + $util)/(count+1)`) inside a fire-and-forget UPSERT keyed only by
            // `WHERE memory_id = $mid`. Two concurrent retrieval-quality writebacks for
            // the same id both read the old mean and the second clobbered the first
            // (lost update); the WHERE-without-deterministic-id form could also create
            // a fresh random-ULID row that then collided on the muc_mid_idx UNIQUE.
            // Fix (two parts):
            //  1) DETERMINISTIC record id `memory_utility_cache:⟨memory_id with ':'→'_'⟩`
            //     (mirrors access_stats in bumpAccessCounts) — one row per target,
            //     UPSERT-by-id, no random-ULID create path. R1: the muc_mid_idx UNIQUE
            //     on memory_id is now REMOVED (schema.surql / migration) — the
            //     record-id PK already enforces one-row-per-target (like access_stats,
            //     which has no secondary index), and the retained UNIQUE was actively
            //     harmful (a legacy random-id row owning the slot froze writeback). The
            //     try/catch below is a belt-and-suspenders fallback for a daemon that
            //     races ahead of the index drop.
            //  2) COMMUTATIVE `+=` accumulators (util_sum, retrieval_count) instead of
            //     a materialized mean. `+=` is order-independent so concurrent bumps
            //     can't lose an update; the mean is computed at read time as
            //     util_sum/retrieval_count (getUtilityFromCache/getUtilityCacheEntries
            //     and the runMemoryMaintenance join). Matches bumpAccessCounts' "store
            //     the delta, derive at read" pattern.
            // memory_id is still set (as a Thing) so the existing `WHERE memory_id IN
            // $ids` readers continue to match.
            const mid = toRecordId(memoryId);
            const key = memoryId.replace(":", "_");
            try {
                await this.queryExec(`UPSERT memory_utility_cache:⟨${key}⟩ SET
            memory_id = $mid,
            util_sum += $util,
            retrieval_count += 1,
            last_updated = time::now()`, { mid, util: utilization });
            }
            catch (upsertErr) {
                // R1/K21 defensive fallback. The muc_mid_idx UNIQUE on memory_id is
                // dropped by runSchema()/the migration, but a daemon running before that
                // drop lands (stale dist/, or an upgrade in flight) can still collide:
                // a legacy random-ULID row owns the `memory_id = $mid` slot, so the
                // deterministic-id insert violates the UNIQUE and — without this catch —
                // the write would be lost (the frozen-writeback regression). When that
                // happens, accumulate into the row that already owns the slot (keyed by
                // memory_id) so the bump is NOT silently dropped. Commutative `+=` keeps
                // it order-independent; the migration later folds this legacy row into
                // the deterministic id.
                if (!isUniqueViolation(upsertErr))
                    throw upsertErr;
                swallow.warn("surreal:updateUtilityCache:uniqueFallback", upsertErr);
                await this.queryExec(`UPDATE memory_utility_cache SET
            util_sum += $util,
            retrieval_count += 1,
            last_updated = time::now()
           WHERE memory_id = $mid`, { mid, util: utilization });
            }
        }
        catch (e) {
            swallow.warn("surreal:updateUtilityCache", e);
        }
    }
    async getUtilityFromCache(ids) {
        const result = new Map();
        if (ids.length === 0)
            return result;
        try {
            const recIds = ids.map(id => { try {
                return toRecordId(id);
            }
            catch {
                return null;
            } }).filter((x) => x !== null);
            if (recIds.length === 0)
                return result;
            // K21: mean computed at read time from the commutative accumulators
            // (util_sum/retrieval_count). Legacy rows (util_sum IS NONE) fall back to
            // the materialized avg_utilization written by the pre-K21 writer.
            const rows = await this.queryFirst(`SELECT memory_id, util_sum, retrieval_count, avg_utilization FROM memory_utility_cache WHERE memory_id IN $ids`, { ids: recIds });
            for (const row of rows) {
                const mean = utilityMean(row);
                if (mean != null)
                    result.set(String(row.memory_id), mean);
            }
        }
        catch (e) {
            swallow.warn("surreal:getUtilityFromCache", e);
        }
        return result;
    }
    async getUtilityCacheEntries(ids) {
        const result = new Map();
        if (ids.length === 0)
            return result;
        try {
            const recIds = ids.map(id => { try {
                return toRecordId(id);
            }
            catch {
                return null;
            } }).filter((x) => x !== null);
            if (recIds.length === 0)
                return result;
            // K21: mean computed at read time (util_sum/retrieval_count) with a
            // fallback to the legacy materialized avg_utilization.
            const rows = await this.queryFirst(`SELECT memory_id, util_sum, avg_utilization, retrieval_count FROM memory_utility_cache WHERE memory_id IN $ids`, { ids: recIds });
            for (const row of rows) {
                const mean = utilityMean(row);
                if (mean != null) {
                    result.set(String(row.memory_id), {
                        avg_utilization: mean,
                        retrieval_count: row.retrieval_count ?? 0,
                    });
                }
            }
        }
        catch (e) {
            swallow.warn("surreal:getUtilityCacheEntries", e);
        }
        return result;
    }
    // ── Maintenance operations ─────────────────────────────────────────────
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
    static FAILURE_BACKOFF_MS = 30 * 60 * 1000; // 30 min
    async shouldRunMaintenance(job, countFloor, maxDaysSince, currentCount) {
        try {
            const rows = await this.queryFirst(`SELECT ran_at, status FROM maintenance_runs WHERE job = $job ORDER BY ran_at DESC LIMIT 1`, { job });
            if (rows.length === 0)
                return true; // baseline
            // parseDatetimeMs (NaN-safe) over Date.parse: SurrealDB DateTime values
            // that come back as objects (newer driver versions) yield NaN through
            // Date.parse, which then makes ageDays = NaN and `>=` false, silently
            // skipping all maintenance runs. parseDatetimeMs returns null in that
            // case and we treat unknown age as "stale" (run it) rather than fresh.
            const lastRanAt = parseDatetimeMs(rows[0].ran_at);
            // E11: failure backoff. Only applies when the newest row's age is KNOWN
            // and within the cooldown — an unparseable/unknown age falls through to
            // the unknown-age "re-run" branch below (we never want a bad timestamp to
            // permanently wedge a job). status defaults to 'ok' in schema, so legacy
            // rows and success rows never trigger the backoff.
            if (rows[0].status === "error" && lastRanAt != null) {
                const ageMs = Date.now() - lastRanAt;
                if (ageMs >= 0 && ageMs < SurrealStore.FAILURE_BACKOFF_MS)
                    return false;
            }
            if (lastRanAt == null)
                return true; // unknown age — re-run
            const ageDays = (Date.now() - lastRanAt) / (1000 * 60 * 60 * 24);
            if (ageDays >= maxDaysSince)
                return true;
            return currentCount > countFloor;
        }
        catch (e) {
            // On query failure, fall back to absolute-count behavior so we're
            // never worse than the pre-0.4.0 gate.
            swallow("surreal:shouldRunMaintenance", e);
            return currentCount > countFloor;
        }
    }
    async recordMaintenanceRun(job, rowsAffected, durationMs, 
    // E1 (observability): every existing caller fires this as the LAST stmt in
    // its try block — i.e. only on success — so the default is 'ok'. The runJob
    // wrapper in maintenance.ts is what records the 'error' rows (in a finally)
    // for jobs that throw; the optional params let any future in-class caller
    // record a failure inline too. error is truncated to 300 chars.
    status = "ok", error) {
        try {
            const data = {
                job,
                rows_affected: rowsAffected,
                duration_ms: durationMs,
                status,
            };
            if (error)
                data.error = error.slice(0, 300);
            await this.queryExec(`CREATE maintenance_runs CONTENT $data`, { data });
        }
        catch (e) {
            swallow("surreal:recordMaintenanceRun", e);
        }
    }
    async runMemoryMaintenance() {
        // Runs once per process at boot. The decay UPDATEs are cheap SET writes;
        // the utility-floor bump is batched (K30) so the per-transaction write set
        // is bounded on large single-host graphs.
        const started = Date.now();
        try {
            // Decay pass — single round-trip to reduce the transaction-conflict
            // window. Structured findings (correction/decision/preference/fact) have
            // a higher decay floor matching their type defaults so they don't erode
            // to noise. The `importance > N` predicates are range-served by
            // memory_importance_idx (DB1).
            await this.queryExec(`
        UPDATE memory SET importance = math::max([importance * 0.95, 5.0])
          WHERE importance > 5.0 AND category IN ["correction", "decision", "preference", "fact"];
        UPDATE memory SET importance = math::max([importance * 0.95, 2.0])
          WHERE importance > 2.0 AND category NOT IN ["correction", "decision", "preference", "fact"];
      `);
            // K30: the utility-floor bump previously ran as ONE unbounded
            // `UPDATE memory ... WHERE importance < 7` carrying a correlated
            // memory_utility_cache subquery per row — on a large single-host graph
            // that is a full-table scan whose entire write set lands in one
            // transaction at boot. Batch it: page by record id (id > $cursor ORDER BY
            // id) so each transaction writes at most BATCH rows and the cursor
            // advances independently of the importance mutation (a row bumped but
            // still <7 is NOT revisited, because we page forward by id, not re-filter
            // on importance). `importance < 7` is range-served by memory_importance_idx
            // and id-pagination guarantees termination after one full pass.
            // memory_id on memory_utility_cache is record<memory> — the join is a
            // direct record-equality against $m.id.
            const BATCH = 500;
            const MAX_BATCHES = 10_000; // hard ceiling — termination guard
            // Bind the cursor as the raw record id (Thing) the previous batch
            // returned — NOT a re-parsed string. A Thing != a same-text string in
            // SurrealDB v3 (`id > "memory:x"` matches nothing), and round-tripping
            // through String()+toRecordId() is fragile for bracket-escaped keys, so
            // we carry the SDK's RecordId object straight back into the next bind.
            let cursor = null;
            let touched = 0;
            for (let i = 0; i < MAX_BATCHES; i++) {
                const cursorClause = cursor != null ? "AND id > $cursor " : "";
                const res = await this.queryMulti(`LET $batch = (
             SELECT id FROM memory
             WHERE importance < 7 ${cursorClause}
             ORDER BY id
             LIMIT $batch
           );
           FOR $m IN $batch {
             UPDATE $m.id SET importance = math::max([importance, 3 + (math::min([math::max([(
               SELECT VALUE (IF util_sum != NONE AND retrieval_count > 0 THEN util_sum / retrieval_count ELSE (avg_utilization ?? 0) END) FROM memory_utility_cache WHERE memory_id = $m.id LIMIT 1
             )[0] ?? 0, 0]), 1]) * 4)]);
           };
           RETURN { count: array::len($batch), last: array::last($batch).id };`, { batch: BATCH, ...(cursor != null ? { cursor } : {}) });
                const count = Number(res?.count ?? 0);
                touched += count;
                if (count < BATCH || res?.last == null)
                    break;
                cursor = res.last;
            }
            await this.recordMaintenanceRun("runMemoryMaintenance", touched, Date.now() - started);
        }
        catch (e) {
            // Transaction conflicts expected when daemon writes concurrently — silent.
            // Anything else (syntax error, missing field, NaN poison from
            // parseDatetimeMs upstream) is a real bug and must surface via
            // swallow.warn so we don't lose visibility on broken maintenance.
            if (isTransactionConflict(e)) {
                swallow("surreal:runMemoryMaintenance", e);
            }
            else {
                swallow.warn("surreal:runMemoryMaintenance", e);
            }
        }
    }
    async garbageCollectMemories() {
        const started = Date.now();
        try {
            const countRows = await this.queryFirst(`SELECT count() AS count FROM memory GROUP ALL`);
            const count = countRows[0]?.count ?? 0;
            // Floor lowered to 50 and scheduled weekly so new installs benefit.
            if (!(await this.shouldRunMaintenance("garbageCollectMemories", 50, 7, count)))
                return 0;
            // v0.7.93 append-only: was DELETE — now soft-deactivates via
            // status='archived' + archived_at + archive_reason. Memory rows are
            // permanent; readers already filter `status = 'active' OR status IS NONE`
            // (surreal.ts:447, 2019), so archived rows naturally drop out of recall
            // while remaining recoverable for forensic inspection.
            // W2-20 (2026-06-10): raw db.query returns one result per statement —
            // Number([three-element array]) was NaN, so the run count was never
            // recorded and the weekly gate re-ran these jobs every boot. queryMulti
            // takes the last statement's value (the RETURN array::len), exactly as
            // purgeStalePendingWork does for the identical LET+FOR pattern.
            const pruned = await this.queryMulti(`LET $stale = (
          SELECT id FROM memory
          WHERE created_at < time::now() - 14d
            AND importance <= 2.0
            AND (access_count = 0 OR access_count IS NONE)
            AND (status = 'active' OR status IS NONE)
            AND <string>id NOT IN (
              SELECT VALUE memory_id FROM (
                SELECT memory_id FROM retrieval_outcome
                WHERE utilization > 0.2
                GROUP BY memory_id
              )
            )
          LIMIT 50
        );
        FOR $m IN $stale {
          UPDATE $m.id SET
            status = 'archived',
            archived_at = time::now(),
            archive_reason = 'stale_14d_low_importance';
        };
        RETURN array::len($stale);`);
            const n = Number(pruned ?? 0);
            await this.recordMaintenanceRun("garbageCollectMemories", n, Date.now() - started);
            return n;
        }
        catch (e) {
            swallow.warn("surreal:garbageCollectMemories", e);
            return 0;
        }
    }
    async garbageCollectConcepts() {
        const started = Date.now();
        try {
            const countRows = await this.queryFirst(`SELECT count() AS count FROM concept GROUP ALL`);
            const count = countRows[0]?.count ?? 0;
            if (!(await this.shouldRunMaintenance("garbageCollectConcepts", 200, 3, count)))
                return 0;
            // v0.7.93 append-only: was DELETE — now soft-deactivates via
            // superseded_at + archive_reason. Concept readers already filter
            // `superseded_at IS NONE` (surreal.ts:441 vectorSearch), so archived
            // concepts naturally drop out of recall while remaining auditable.
            // W2-20 (2026-06-10): raw db.query returns one result per statement —
            // Number([three-element array]) was NaN, so the run count was never
            // recorded and the weekly gate re-ran these jobs every boot. queryMulti
            // takes the last statement's value (the RETURN array::len), exactly as
            // purgeStalePendingWork does for the identical LET+FOR pattern.
            const pruned = await this.queryMulti(`LET $stale = (
          SELECT id FROM concept
          WHERE created_at < time::now() - 1d
            AND string::len(content) <= 12
            AND content = string::uppercase(content)
            AND superseded_at IS NONE
            AND array::len(<-about_concept<-memory) = 0
            AND array::len(<-mentions<-turn) <= 2
            AND array::len(->narrower->?) = 0
            AND array::len(->broader->?) = 0
          LIMIT 100
        );
        FOR $c IN $stale {
          UPDATE $c.id SET
            superseded_at = time::now(),
            archive_reason = 'stale_orphan_short_uppercase';
        };
        RETURN array::len($stale);`);
            const n = Number(pruned ?? 0);
            await this.recordMaintenanceRun("garbageCollectConcepts", n, Date.now() - started);
            return n;
        }
        catch (e) {
            swallow.warn("surreal:garbageCollectConcepts", e);
            return 0;
        }
    }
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
    async hasPendingWorkOfType(workType) {
        try {
            const rows = await this.queryFirst(`SELECT count() AS n FROM pending_work
           WHERE work_type = $wt AND status = "pending" AND (active = true OR active IS NONE)
             AND (attempts ?? 0) < $max GROUP ALL`, { wt: workType, max: MAX_WORK_ATTEMPTS });
            return (rows[0]?.n ?? 0) > 0;
        }
        catch {
            return false;
        }
    }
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
    async hasPendingWorkFor(conversationId, workType) {
        if (!conversationId)
            return false;
        try {
            const rows = await this.queryFirst(`SELECT count() AS n FROM pending_work
           WHERE session_id = $sid AND work_type = $wt AND status = "pending"
             AND (active = true OR active IS NONE) AND (attempts ?? 0) < $max GROUP ALL`, { sid: conversationId, wt: workType, max: MAX_WORK_ATTEMPTS });
            return (rows[0]?.n ?? 0) > 0;
        }
        catch {
            return false;
        }
    }
    /**
     * Archive pending_work rows older than 7 days, whatever their status except "parked".
     *
     * The queue is consumer-pull (subagents call fetch_pending_work). Without
     * this purge, stale items from long-gone sessions accumulate and pollute
     * health metrics. 7d is well past the useful window — extraction work for
     * a week-old session has missed its tagging window, and graduation work
     * will be re-enqueued by future maintenance if still relevant.
     */
    async purgeStalePendingWork() {
        const started = Date.now();
        try {
            const countRows = await this.queryFirst(`SELECT count() AS count FROM pending_work GROUP ALL`);
            const count = countRows[0]?.count ?? 0;
            if (!(await this.shouldRunMaintenance("purgeStalePendingWork", 10, 1, count)))
                return 0;
            // v0.7.95 append-only: was DELETE — now soft-archives stale pending_work
            // rows so historical queue activity stays auditable. Readers filter on
            // (active = true OR active IS NONE) so archived rows never claim CPU.
            // Parked rows (retry bound reached) are exempt: they wait for an
            // operator decision (scripts/unpark-work.mjs), and archiving them here
            // would silently clear the memory_health warning that asks for one.
            // Age is measured from requeued_at when an operator requeued the row
            // (scripts/unpark-work.mjs): created_at of an item parked for a week
            // would archive it right after the requeue, before any drain.
            const purged = await this.queryMulti(`LET $stale = (SELECT id FROM pending_work
           WHERE (requeued_at ?? created_at) < time::now() - 7d
             AND status != "parked"
             AND (active = true OR active IS NONE));
         FOR $p IN $stale {
           UPDATE $p.id SET
             active = false,
             archived_at = time::now(),
             archive_reason = "stale_7d_purge";
         };
         RETURN array::len($stale);`);
            const n = Number(purged ?? 0);
            await this.recordMaintenanceRun("purgeStalePendingWork", n, Date.now() - started);
            return n;
        }
        catch (e) {
            swallow.warn("surreal:purgeStalePendingWork", e);
            return 0;
        }
    }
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
    async purgeOldRetrievalOutcomes() {
        const RETAIN = 30_000;
        const started = Date.now();
        try {
            const countRows = await this.queryFirst(`SELECT count() AS count FROM retrieval_outcome GROUP ALL`);
            const count = countRows[0]?.count ?? 0;
            // Only act when meaningfully over target (avoid churn right at the bound).
            if (count <= RETAIN + 5_000)
                return 0;
            if (!(await this.shouldRunMaintenance("purgeOldRetrievalOutcomes", 60, 1, count)))
                return 0;
            // created_at of the RETAIN-th most-recent row → delete everything older
            // (uses ro_created_idx for the ORDER BY and the DELETE predicate).
            const cutoffRows = await this.queryFirst(`SELECT created_at FROM retrieval_outcome ORDER BY created_at DESC LIMIT 1 START ${RETAIN}`);
            const cutoff = cutoffRows[0]?.created_at;
            if (!cutoff)
                return 0;
            // DELETE OK on retrieval_outcome (telemetry, not content — D4 exempt).
            await this.queryExec(`DELETE retrieval_outcome WHERE created_at < $cutoff`, { cutoff });
            const afterRows = await this.queryFirst(`SELECT count() AS count FROM retrieval_outcome GROUP ALL`);
            const n = count - (afterRows[0]?.count ?? count);
            await this.recordMaintenanceRun("purgeOldRetrievalOutcomes", n, Date.now() - started);
            return n;
        }
        catch (e) {
            swallow.warn("surreal:purgeOldRetrievalOutcomes", e);
            return 0;
        }
    }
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
    async purgeOldTurnScores() {
        const RETAIN = 30_000;
        const started = Date.now();
        try {
            const countRows = await this.queryFirst(`SELECT count() AS count FROM turn_score GROUP ALL`);
            const count = countRows[0]?.count ?? 0;
            // Only act when meaningfully over target (avoid churn right at the bound).
            if (count <= RETAIN + 5_000)
                return 0;
            if (!(await this.shouldRunMaintenance("purgeOldTurnScores", 60, 1, count)))
                return 0;
            // created_at of the RETAIN-th most-recent row → delete everything older
            // (uses ts_created_idx for the ORDER BY and the DELETE predicate).
            const cutoffRows = await this.queryFirst(`SELECT created_at FROM turn_score ORDER BY created_at DESC LIMIT 1 START ${RETAIN}`);
            const cutoff = cutoffRows[0]?.created_at;
            if (!cutoff)
                return 0;
            // DELETE OK on turn_score (telemetry, not content — D4 exempt).
            await this.queryExec(`DELETE turn_score WHERE created_at < $cutoff`, { cutoff });
            const afterRows = await this.queryFirst(`SELECT count() AS count FROM turn_score GROUP ALL`);
            const n = count - (afterRows[0]?.count ?? count);
            await this.recordMaintenanceRun("purgeOldTurnScores", n, Date.now() - started);
            return n;
        }
        catch (e) {
            swallow.warn("surreal:purgeOldTurnScores", e);
            return 0;
        }
    }
    /** E1: bound maintenance_runs (telemetry — runJob writes a row per job per
     *  cycle, ~24/day, forever). Mirror purgeOldTurnScores: keep the most-recent
     *  RETAIN rows by ran_at, hard-delete older. DELETE OK (telemetry, D4-exempt;
     *  uses maintenance_runs_ran_at_idx). The newest-row-per-job memory_health
     *  reader is unaffected (latest rows are always retained). */
    async purgeOldMaintenanceRuns() {
        const RETAIN = 10_000;
        const started = Date.now();
        try {
            const countRows = await this.queryFirst(`SELECT count() AS count FROM maintenance_runs GROUP ALL`);
            const count = countRows[0]?.count ?? 0;
            if (count <= RETAIN + 5_000)
                return 0;
            if (!(await this.shouldRunMaintenance("purgeOldMaintenanceRuns", 60, 1, count)))
                return 0;
            const cutoffRows = await this.queryFirst(`SELECT ran_at FROM maintenance_runs ORDER BY ran_at DESC LIMIT 1 START ${RETAIN}`);
            const cutoff = cutoffRows[0]?.ran_at;
            if (!cutoff)
                return 0;
            // Pinned rows are state records, not history (the one-time stored-text
            // rewrite keeps its cursor and completion marker in one): trimming one
            // would make a one-time job run again.
            await this.queryExec(`DELETE maintenance_runs WHERE ran_at < $cutoff AND pinned != true`, { cutoff });
            const afterRows = await this.queryFirst(`SELECT count() AS count FROM maintenance_runs GROUP ALL`);
            const n = count - (afterRows[0]?.count ?? count);
            await this.recordMaintenanceRun("purgeOldMaintenanceRuns", n, Date.now() - started);
            return n;
        }
        catch (e) {
            swallow.warn("surreal:purgeOldMaintenanceRuns", e);
            return 0;
        }
    }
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
    async purgeOldCompactionCheckpoints() {
        const RETAIN = 10_000;
        const started = Date.now();
        try {
            const countRows = await this.queryFirst(`SELECT count() AS count FROM compaction_checkpoint GROUP ALL`);
            const count = countRows[0]?.count ?? 0;
            // Only act when meaningfully over target (avoid churn right at the bound).
            if (count <= RETAIN + 5_000)
                return 0;
            if (!(await this.shouldRunMaintenance("purgeOldCompactionCheckpoints", 60, 1, count)))
                return 0;
            // created_at of the RETAIN-th most-recent row → delete everything older
            // (uses cc_created_idx for the ORDER BY and the DELETE predicate).
            const cutoffRows = await this.queryFirst(`SELECT created_at FROM compaction_checkpoint ORDER BY created_at DESC LIMIT 1 START ${RETAIN}`);
            const cutoff = cutoffRows[0]?.created_at;
            if (!cutoff)
                return 0;
            // DELETE OK on compaction_checkpoint (telemetry, not content — D4 exempt).
            await this.queryExec(`DELETE compaction_checkpoint WHERE created_at < $cutoff`, { cutoff });
            const afterRows = await this.queryFirst(`SELECT count() AS count FROM compaction_checkpoint GROUP ALL`);
            const n = count - (afterRows[0]?.count ?? count);
            await this.recordMaintenanceRun("purgeOldCompactionCheckpoints", n, Date.now() - started);
            return n;
        }
        catch (e) {
            swallow.warn("surreal:purgeOldCompactionCheckpoints", e);
            return 0;
        }
    }
    async archiveOldTurns() {
        const started = Date.now();
        try {
            const countRows = await this.queryFirst(`SELECT count() AS count FROM turn GROUP ALL`);
            const count = countRows[0]?.count ?? 0;
            // Floor lowered to 500 and scheduled weekly — new installs archive
            // after week 1 regardless of volume.
            if (!(await this.shouldRunMaintenance("archiveOldTurns", 500, 7, count)))
                return 0;
            // v0.8.5: split the old single-query anti-join into two INDEXED scans + an
            // O(1) Set membership in app code (selectUnreferencedTurns). The previous
            //   `... AND <string>id NOT IN (SELECT VALUE memory_id FROM
            //    retrieval_outcome WHERE memory_table='turn') LIMIT 500`
            // applied LIMIT *after* the membership filter, so every stale turn (not
            // just 500) paid a per-row `<string>id NOTINSIDE(subquery)` test —
            // O(stale × referenced). Once the backlog grew (~2026-06) it crossed the
            // 8s TIMEOUT, threw, and the backlog never drained. memory_id is stored as
            // a string ("turn:xxx"), so the membership is plain string equality.
            // The 8s server-side TIMEOUTs below are KEPT as a safety cap: a timeout
            // throws → the catch records a status='error' row → shouldRunMaintenance's
            // 30-min FAILURE_BACKOFF stops per-boot re-fire. A SurrealDB TIMEOUT error
            // ("...exceeded the timeout: 8s") does NOT match isRetryableSurrealError,
            // so it never flags the shared WS socket zombie — that flag/reconnect was
            // the 2026-06-27 daemon-flap "unreachable" symptom.
            //
            // Candidates are PAGED, not capped. A single `LIMIT 2000` window looks
            // like a safe over-fetch but is not: referenced turns never get
            // `pruned_at` set, so they stay candidates forever and pile up at the head
            // of this (timestamp-ascending, stable) scan while archivable rows only
            // appear behind them. Measured on a real store: 1082 candidates, 3
            // archivable, all three in the last 4 rows, referenced density flat at
            // 99.7%. Once the stuck referenced prefix exceeds the window the page
            // yields nothing on every run, the job records status='ok', and the
            // backlog grows forever with no error to notice. Paging walks past the
            // prefix; the page cap plus the overall TIMEOUT bound the work per cycle.
            const referenced = await this.queryFirst(`SELECT VALUE memory_id FROM retrieval_outcome WHERE memory_table = 'turn' TIMEOUT 8s`);
            const PAGE = 2000;
            const MAX_PAGES = 25; // 50k candidates scanned per cycle, worst case
            const staleRows = [];
            let scanned = 0;
            for (let page = 0; page < MAX_PAGES && staleRows.length < 500; page++) {
                // `timestamp` is in the projection deliberately: SurrealDB 3.x rejects
                // ORDER BY on a field absent from the selection ("Missing order idiom").
                // It currently only parses because queryFirst's patchOrderByFields
                // rewrites it — relying on that would make this a hard parse error the
                // day the rewriter changes.
                const candidates = await this.queryFirst(`SELECT id, <string>id AS sid, timestamp FROM turn
           WHERE timestamp < time::now() - 7d AND pruned_at IS NONE
           ORDER BY timestamp ASC LIMIT ${PAGE} START ${page * PAGE} TIMEOUT 8s`);
                if (!candidates.length)
                    break;
                scanned += candidates.length;
                staleRows.push(...selectUnreferencedTurns(candidates, referenced, 500 - staleRows.length));
                if (candidates.length < PAGE)
                    break; // last page
            }
            if (!staleRows.length) {
                // Distinguish "nothing to do" from "there is a backlog and none of it is
                // archivable" — the second is the silent-stall shape and must be
                // visible. Keying this on the page budget (50k) was useless: the real
                // store carries ~1k candidates, so the stall it was written to surface
                // would never have tripped it. Any non-empty candidate set that yields
                // nothing is the condition worth reporting.
                if (scanned > 0) {
                    log.warn(`[maintenance] archiveOldTurns: ${scanned} stale candidates, none archivable (all still referenced by retrieval_outcome) — backlog is not draining`);
                }
                await this.recordMaintenanceRun("archiveOldTurns", 0, Date.now() - started);
                return 0;
            }
            for (const row of staleRows) {
                try {
                    assertRecordId(String(row.id));
                    const rid = String(row.id);
                    // Direct interpolation safe: assertRecordId validated above
                    // v0.7.96 tag-don't-delete (core_memory:hoj8fvmbt7d14mskciba): was
                    // DELETE after the INSERT, leaving no trace of the row in the turn
                    // table. Now tags `pruned_at` + `prune_reason` so the row stays
                    // searchable in the off-chance some unique signal in it gets
                    // recalled later. Readers on the hot path filter `pruned_at IS NONE`.
                    await this.queryExec(`LET $data = (SELECT * FROM ONLY ${rid});
             IF $data != NONE {
               INSERT INTO turn_archive $data;
               UPDATE ${rid} SET pruned_at = time::now(), prune_reason = "archived_to_turn_archive";
             };`);
                }
                catch { /* row already archived or deleted by concurrent call */ }
            }
            const archived = staleRows.length;
            const n = Number(archived ?? 0);
            await this.recordMaintenanceRun("archiveOldTurns", n, Date.now() - started);
            return n;
        }
        catch (e) {
            swallow.warn("surreal:archiveOldTurns", e);
            // E11 hot-loop fix: record a status='error' row so shouldRunMaintenance's
            // 30-min FAILURE_BACKOFF engages. This catch (uniquely among maintenance
            // jobs) previously recorded NOTHING on failure — so once the anti-join
            // scan above started exceeding its 8s TIMEOUT (backlog of stale turns +
            // retrieval_outcome grew past ~2026-06), the newest maintenance_runs row
            // stayed the last SUCCESS, went >7d old, and the AGE gate re-fired this
            // full-core 8s scan on EVERY boot/cycle (a CPU sink + the 2026-06-27 flap
            // accelerant) while never draining the backlog. An error row caps retries
            // at one per 30 min until the underlying scan is made to complete.
            await this.recordMaintenanceRun("archiveOldTurns", 0, Date.now() - started, "error", e instanceof Error ? e.message : String(e));
            return 0;
        }
    }
    async consolidateMemories(embedFn) {
        const started = Date.now();
        try {
            const countRows = await this.queryFirst(`SELECT count() AS count FROM memory GROUP ALL`);
            const count = countRows[0]?.count ?? 0;
            // Floor lowered to 10 and scheduled weekly — consolidation runs even
            // on small graphs to keep near-duplicates from compounding.
            if (!(await this.shouldRunMaintenance("consolidateMemories", 10, 7, count)))
                return 0;
            let merged = 0;
            const seen = new Set();
            // Pass 1: Vector similarity dedup, among memories that are current.
            // Until 0.9.4 the row a pass started from could itself be superseded,
            // resolved or forgotten. When it outranked a current duplicate (by
            // importance, then access count, then id) that duplicate was archived in
            // its favour, and neither was left in retrieval.
            // Handoff notes are left out of both memory passes. They are a dated
            // record of where a session stopped, read newest first
            // (getLatestHandoff): archiving the newer of two similar notes would put
            // the older one in front of the next session.
            const embMemories = await this.queryFirst(`SELECT id, text, importance, category, access_count, embedding, created_at
         FROM memory
         WHERE embedding != NONE AND array::len(embedding) > 0
           AND (status = 'active' OR status IS NONE)
           AND category != 'handoff'
         ORDER BY created_at ASC
         LIMIT 50`);
            for (const mem of embMemories) {
                if (seen.has(String(mem.id)))
                    continue;
                // K19: HNSW KNN over-fetch (memory_vec_idx) replaces the full linear
                // cosine scan. `<|48,96|>` selects the 48 nearest by vector via the
                // index; the post-filter (category/status/self) then narrows and we
                // keep the top 3 — over-fetch K is large enough to absorb the filter.
                const dupes = await this.queryFirst(`SELECT id, importance, access_count,
                  vector::similarity::cosine(embedding, $vec) AS score
           FROM memory
           WHERE embedding <|48,96|> $vec
             AND id != type::record($mid)
             AND category = $cat
             AND (status = 'active' OR status IS NONE)
           ORDER BY score DESC
           LIMIT 3`, { vec: mem.embedding, mid: mem.id, cat: mem.category });
                for (const dupe of dupes) {
                    if (dupe.score < 0.88)
                        break;
                    if (seen.has(String(dupe.id)))
                        continue;
                    // K9: TOTAL, scan-direction-independent tie-break. The final tier
                    // compares <string>id so two opposite-direction scans over the same
                    // pair always elect the SAME keeper — without it, when importance
                    // AND access_count tie, each scan direction would keep its own outer
                    // row and BOTH could archive each other into a mutual-archive.
                    const keepMem = consolidateKeepOuter(mem.importance, dupe.importance, mem.access_count ?? 0, dupe.access_count ?? 0, String(mem.id), String(dupe.id));
                    const [keep, drop] = keepMem ? [mem.id, dupe.id] : [dupe.id, mem.id];
                    assertRecordId(String(keep));
                    assertRecordId(String(drop));
                    // v0.7.93 append-only: was UPDATE-keep + DELETE-drop (silent loss
                    // of the loser's text). Now both rows survive: keeper is enriched,
                    // loser is soft-archived with superseded_by pointing at keeper.
                    // Wrapped in a single transaction so a network blip can't leave
                    // half-done state (keeper updated but loser still active).
                    // K9: the drop UPDATE is guarded `WHERE (status='active' OR status IS
                    // NONE)` so it is a no-op if the loser was already archived by a
                    // concurrent/opposite-direction pass — never a double-archive.
                    // It is also a no-op, and the keeper is left as it is, when the
                    // keeper is no longer current by now (keeperStillCurrent).
                    await this.queryExec(`BEGIN TRANSACTION;
             UPDATE ${String(keep)} SET
               access_count += 1,
               importance = math::max([importance, $imp])
             WHERE status = 'active' OR status IS NONE;
             UPDATE ${String(drop)} SET
               status = 'archived',
               archived_at = time::now(),
               archive_reason = 'dedup_consolidate_pass1',
               superseded_by = type::record($kid)
             WHERE (status = 'active' OR status IS NONE)
               AND ${keeperStillCurrent(String(keep), "status = 'active' OR status IS NONE")};
             COMMIT TRANSACTION;`, { imp: dupe.importance, kid: String(keep) });
                    seen.add(String(drop));
                    merged++;
                    // The row this iteration started from is the one archived: it keeps no
                    // further duplicate. Until 0.9.4 the loop went on, and the next duplicate
                    // it outranked was archived in favour of a row archived a moment before.
                    if (!keepMem)
                        break;
                }
            }
            // Pass 2: Backfill embeddings for memories missing them
            const unembedded = await this.queryFirst(`SELECT id, text, importance, category, access_count,
                (status = 'active' OR status IS NONE) AS is_current
         FROM memory
         WHERE embedding IS NONE OR array::len(embedding) = 0
         LIMIT 20`);
            for (const mem of unembedded) {
                if (seen.has(String(mem.id)))
                    continue;
                try {
                    // 0.7.70: BGE-M3 has an 8192-token context window. Long memory texts
                    // (e.g. transcript-style entries that slipped through) throw
                    // "Input is longer than the context size" and we lose the whole
                    // backfill pass. Truncate at 6000 chars (safely below ~7800 tokens
                    // worst case for English) and tag the warn so it's distinguishable
                    // from embed errors.
                    const safeText = mem.text.length > 6000 ? mem.text.slice(0, 6000) : mem.text;
                    if (safeText.length < mem.text.length) {
                        swallow.warn("surreal:consolidate-backfill:truncated", new Error(`memory ${String(mem.id)} text len=${mem.text.length} truncated to 6000 chars before embed`));
                    }
                    const emb = await embedFn(safeText);
                    if (!emb)
                        continue;
                    await this.queryExec(`UPDATE ${String(mem.id)} SET embedding = $emb`, { emb });
                    // The embedding is filled in whatever state the row is in. It is
                    // compared with others only if it is current and not a handoff note
                    // (see Pass 1).
                    if (mem.is_current !== true || mem.category === "handoff")
                        continue;
                    // K19: HNSW KNN over-fetch (memory_vec_idx) — see Pass 1.
                    const dupes = await this.queryFirst(`SELECT id, importance, access_count,
                    vector::similarity::cosine(embedding, $vec) AS score
             FROM memory
             WHERE embedding <|48,96|> $vec
               AND id != type::record($mid)
               AND category = $cat
               AND (status = 'active' OR status IS NONE)
             ORDER BY score DESC
             LIMIT 3`, { vec: emb, mid: mem.id, cat: mem.category });
                    for (const dupe of dupes) {
                        if (dupe.score < 0.88)
                            break;
                        if (seen.has(String(dupe.id)))
                            continue;
                        // K9: total, direction-independent tie-break — see Pass 1.
                        const keepMem = consolidateKeepOuter(mem.importance, dupe.importance, mem.access_count ?? 0, dupe.access_count ?? 0, String(mem.id), String(dupe.id));
                        const [keep, drop] = keepMem ? [mem.id, dupe.id] : [dupe.id, mem.id];
                        assertRecordId(String(keep));
                        assertRecordId(String(drop));
                        // v0.7.93 append-only — same shape as Pass 1.
                        // K9: drop guarded so a re-archive is a no-op, never a double-archive.
                        await this.queryExec(`BEGIN TRANSACTION;
               UPDATE ${String(keep)} SET
                 access_count += 1,
                 importance = math::max([importance, $imp])
               WHERE status = 'active' OR status IS NONE;
               UPDATE ${String(drop)} SET
                 status = 'archived',
                 archived_at = time::now(),
                 archive_reason = 'dedup_consolidate_pass2',
                 superseded_by = type::record($kid)
               WHERE (status = 'active' OR status IS NONE)
                 AND ${keeperStillCurrent(String(keep), "status = 'active' OR status IS NONE")};
               COMMIT TRANSACTION;`, { imp: dupe.importance, kid: String(keep) });
                        seen.add(String(drop));
                        merged++;
                        // The same as in Pass 1: an archived row keeps no further duplicate.
                        if (!keepMem)
                            break;
                    }
                }
                catch (e) {
                    swallow.warn("surreal:consolidate-backfill", e);
                }
            }
            // Pass 3: Vector similarity dedup for reflections
            const embReflections = await this.queryFirst(`SELECT id, text, importance, category, embedding, created_at
         FROM reflection
         WHERE embedding != NONE AND array::len(embedding) > 0
           AND (active = true OR active IS NONE)
         ORDER BY created_at ASC
         LIMIT 50`);
            for (const ref of embReflections) {
                if (seen.has(String(ref.id)))
                    continue;
                // K19: HNSW KNN over-fetch (reflection_vec_idx) — see Pass 1.
                const dupes = await this.queryFirst(`SELECT id, importance,
                  vector::similarity::cosine(embedding, $vec) AS score
           FROM reflection
           WHERE embedding <|48,96|> $vec
             AND id != type::record($rid)
             AND category = $cat
             AND (active = true OR active IS NONE)
           ORDER BY score DESC
           LIMIT 3`, { vec: ref.embedding, rid: ref.id, cat: ref.category });
                for (const dupe of dupes) {
                    if (dupe.score < 0.88)
                        break;
                    if (seen.has(String(dupe.id)))
                        continue;
                    // K9: importance-only rank, but the id tie-break still makes the
                    // keep/drop decision total + direction-independent (secondary fixed
                    // at 0 → falls through to <string>id when importance ties).
                    const keepRef = consolidateKeepOuter(ref.importance, dupe.importance, 0, 0, String(ref.id), String(dupe.id));
                    const [keep, drop] = keepRef ? [ref.id, dupe.id] : [dupe.id, ref.id];
                    assertRecordId(String(keep));
                    assertRecordId(String(drop));
                    // v0.7.93 append-only: was DELETE — now soft-archives the loser
                    // with superseded_by pointing at keeper. Also added category guard
                    // to SELECT so different-category reflections don't collide.
                    // K9: guarded so re-archiving an already-inactive loser is a no-op.
                    await this.queryExec(`UPDATE ${String(drop)} SET
              active = false,
              archived_at = time::now(),
              archive_reason = 'dedup_consolidate_pass3_reflection',
              superseded_by = type::record($kid)
            WHERE (active = true OR active IS NONE)
              AND ${keeperStillCurrent(String(keep), "active = true OR active IS NONE")};`, { kid: String(keep) });
                    seen.add(String(drop));
                    merged++;
                    // The same as in Pass 1: an archived row keeps no further duplicate.
                    if (!keepRef)
                        break;
                }
            }
            // Pass 4: Vector similarity dedup for skills (v0.8.x).
            // Skills dedup by EXACT NAME on the write path (supersedeOldSkills) but
            // had no semantic pass — so the same insight under different LLM-chosen
            // names (e.g. "diagnose-silent-failure" vs "diagnose-silent-process-
            // failure") accumulated as distinct active rows. That is the duplicate
            // class behind the causal_graduate skill explosion. This pass is the
            // skill-table sibling of Pass 1/Pass 3: it runs OFF the hot path on the
            // weekly cadence, so the v0.7.92 footgun (similarity-collapse on the
            // write path wrongly deactivated 730 rows) is never re-armed. Threshold
            // 0.80 — the maintenance backstop matching the one-time consolidation
            // (2026-05-31) that took the corpus 1342→492 active. Measured separation
            // is wide (distinct skills ≤0.66, redundant families ≥0.80), so 0.80
            // safely collapses re-accumulating redundancy without merging distinct
            // skills. (Was 0.92 — far too lenient; it missed the 0.70–0.91 families
            // that bloated the corpus.) The commitSkill creation-time dedup (0.85)
            // blocks most at the source; this weekly pass sweeps the 0.80–0.85 band.
            // Soft-archive shape mirrors supersedeOldSkills (active=false +
            // superseded_by), so recall's (active=true OR IS NONE) gate hides losers.
            const embSkills = await this.queryFirst(`SELECT id, name, success_count, embedding, created_at, source, forked_from_seed
         FROM skill
         WHERE embedding != NONE AND array::len(embedding) > 0
           AND (active = true OR active IS NONE)
         ORDER BY created_at ASC
         LIMIT 50`);
            for (const sk of embSkills) {
                if (seen.has(String(sk.id)))
                    continue;
                // COSINE_GUARD_OK: read-only skill-dedup ranking — flat namespace (no category/name axis; Pass 4 exists to catch DIFFERENT-named near-dupes), so the >=0.80 threshold + per-row soft-archive keep-winner is the safety, mirroring Pass 1/Pass 3.
                // K19: HNSW KNN over-fetch (skill_vec_idx) replaces the full linear
                // cosine scan — flat namespace so the only post-filter is self + active.
                const dupes = await this.queryFirst(`SELECT id, success_count, source, forked_from_seed,
                  vector::similarity::cosine(embedding, $vec) AS score
           FROM skill
           WHERE embedding <|48,96|> $vec
             AND id != type::record($sid)
             AND (active = true OR active IS NONE)
           ORDER BY score DESC
           LIMIT 3`, { vec: sk.embedding, sid: sk.id });
                for (const dupe of dupes) {
                    if (dupe.score < 0.80)
                        break;
                    if (seen.has(String(dupe.id)))
                        continue;
                    // Keep the more-proven skill (higher success_count); K9: on a tie the
                    // id tie-break makes the decision total + direction-independent so two
                    // opposite-direction scans can't mutually archive.
                    //
                    // Shipped seed rows and reconcile forks are never the loser: a seed
                    // is the canonical shipped procedure (two different seeds can be
                    // this close — the backup-* family — and both must stay), and a fork
                    // holds a hand-edited body moved aside by the boot reconcile. If
                    // both sides are protected, keep both; if one is, it wins.
                    const skProt = isProtectedSkill(sk);
                    const dupeProt = isProtectedSkill(dupe);
                    if (skProt && dupeProt)
                        continue;
                    const keepSk = skProt ? true : dupeProt ? false : consolidateKeepOuter(sk.success_count ?? 0, dupe.success_count ?? 0, 0, 0, String(sk.id), String(dupe.id));
                    const [keep, drop] = keepSk ? [sk.id, dupe.id] : [dupe.id, sk.id];
                    assertRecordId(String(keep));
                    assertRecordId(String(drop));
                    // K9: guarded so re-archiving an already-inactive loser is a no-op.
                    await this.queryExec(`UPDATE ${String(drop)} SET
              active = false,
              archived_at = time::now(),
              archive_reason = 'dedup_consolidate_pass4_skill',
              superseded_by = type::record($kid)
            WHERE (active = true OR active IS NONE)
              AND ${keeperStillCurrent(String(keep), "active = true OR active IS NONE")};`, { kid: String(keep) });
                    seen.add(String(drop));
                    merged++;
                    // The same as in Pass 1: an archived row keeps no further duplicate.
                    if (!keepSk)
                        break;
                }
            }
            await this.recordMaintenanceRun("consolidateMemories", merged, Date.now() - started);
            return merged;
        }
        catch (e) {
            swallow.warn("surreal:consolidateMemories", e);
            return 0;
        }
    }
    // ── Retrieval session memory ───────────────────────────────────────────
    async getSessionRetrievedMemories(sessionId) {
        try {
            const rows = await this.queryFirst(`SELECT memory_id FROM retrieval_outcome WHERE session_id = $sid AND memory_table = 'memory' GROUP BY memory_id`, { sid: sessionId });
            if (rows.length === 0)
                return [];
            const ids = rows.map((r) => r.memory_id).filter(Boolean);
            if (ids.length === 0)
                return [];
            // Direct interpolation — SurrealDB treats string-array bindings as
            // literal strings, not record references, causing silent empty results.
            const validated = ids.filter(id => { try {
                assertRecordId(String(id));
                return true;
            }
            catch {
                return false;
            } });
            if (validated.length === 0)
                return [];
            const idList = validated.join(", ");
            return this.queryFirst(`SELECT id, text FROM memory WHERE id IN [${idList}] AND (status = 'active' OR status IS NONE)`);
        }
        catch (e) {
            swallow.warn("surreal:getSessionRetrievedMemories", e);
            return [];
        }
    }
    // ── Fibonacci resurfacing ──────────────────────────────────────────────
    async markSurfaceable(memoryId) {
        assertRecordId(memoryId);
        // Direct interpolation safe: assertRecordId validates format above.
        // SurrealDB rejects `UPDATE $id` with a string param.
        await this.queryExec(`UPDATE ${memoryId} SET surfaceable = true, fib_index = 0, surface_count = 0, next_surface_at = time::now() + 1d`);
    }
    async getDueMemories(limit = 5) {
        return ((await this.queryFirst(`SELECT id, text, importance, fib_index, surface_count, created_at
         FROM memory
         WHERE surfaceable = true
           AND next_surface_at <= time::now()
           AND (status = 'active' OR status IS NONE)
         ORDER BY importance DESC
         LIMIT $lim`, { lim: limit })) ?? []);
    }
    // ── Compaction checkpoints ─────────────────────────────────────────────
    async createCompactionCheckpoint(sessionId, rangeStart, rangeEnd) {
        const rows = await this.queryFirst(`CREATE compaction_checkpoint CONTENT $data RETURN id`, {
            data: {
                session_id: sessionId,
                msg_range_start: rangeStart,
                msg_range_end: rangeEnd,
                status: "pending",
            },
        });
        return String(rows[0]?.id ?? "");
    }
    async completeCompactionCheckpoint(checkpointId, memoryId) {
        assertRecordId(checkpointId);
        await this.queryExec(`UPDATE ${checkpointId} SET status = "complete", memory_id = $mid`, { mid: memoryId });
    }
    async getPendingCheckpoints(sessionId) {
        return this.queryFirst(`SELECT id, msg_range_start, msg_range_end FROM compaction_checkpoint WHERE session_id = $sid AND (status = "pending" OR status = "failed")`, { sid: sessionId });
    }
    // ── Availability check ────────────────────────────────────────────────
    isAvailable() {
        try {
            // S1: connected is necessary but NOT sufficient — a store whose socket is
            // up but whose schema apply failed lacks the UNIQUE seals / DEFINE INDEX
            // the write path + dedup campaign rely on. Gate on schemaApplied so such a
            // store reports unavailable (daemon routes to degraded mode) instead of
            // serving writes ungated for its whole lifetime.
            return this.clientConnected() && this.schemaApplied;
        }
        catch {
            return false;
        }
    }
    // ── Reflection session lookup ─────────────────────────────────────────
    _reflectionSessions = null;
    clearReflectionCache() {
        this._reflectionSessions = null;
    }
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
    async getReflectionSessionIds(sessionIds) {
        if (sessionIds !== undefined) {
            const ids = [...new Set(sessionIds.filter(Boolean).map(String))];
            if (ids.length === 0)
                return new Set();
            try {
                const rows = await this.queryFirst(`SELECT session_id FROM reflection WHERE session_id IN $ids GROUP BY session_id`, { ids });
                return new Set(rows.map(r => r.session_id).filter(Boolean));
            }
            catch (e) {
                swallow.warn("surreal:getReflectionSessionIds:targeted", e);
                return new Set();
            }
        }
        if (this._reflectionSessions)
            return this._reflectionSessions;
        try {
            // Bounded back-compat: cap the materialized set so a huge reflection
            // table can't produce an unbounded Set. 20k distinct sessions is far
            // beyond any single-host install's lifetime session count.
            const rows = await this.queryFirst(`SELECT session_id FROM reflection GROUP BY session_id LIMIT 20000`);
            this._reflectionSessions = new Set(rows.map(r => r.session_id).filter(Boolean));
        }
        catch (e) {
            swallow.warn("surreal:getReflectionSessionIds", e);
            this._reflectionSessions = new Set();
        }
        return this._reflectionSessions;
    }
    // ── Fibonacci resurfacing: advance ────────────────────────────────────
    static FIB_DAYS = [1, 1, 2, 3, 5, 8, 13, 21, 34, 55, 89];
    async advanceSurfaceFade(memoryId) {
        assertRecordId(memoryId);
        const current = await this.queryFirst(`SELECT fib_index FROM ${memoryId}`);
        const idx = current?.[0]?.fib_index ?? 0;
        const nextIdx = Math.min(idx + 1, SurrealStore.FIB_DAYS.length - 1);
        const days = nextIdx < SurrealStore.FIB_DAYS.length
            ? SurrealStore.FIB_DAYS[nextIdx]
            : SurrealStore.FIB_DAYS[SurrealStore.FIB_DAYS.length - 1];
        await this.queryExec(`UPDATE ${memoryId} SET fib_index = $nextIdx, surface_count += 1, last_surfaced = time::now(), next_surface_at = time::now() + type::duration($dur)`, { nextIdx, dur: `${days}d` });
    }
    async resolveSurfaceMemory(memoryId, outcome) {
        assertRecordId(memoryId);
        await this.queryExec(`UPDATE ${memoryId} SET surfaceable = false, last_engaged = time::now(), surface_outcome = $outcome`, { outcome });
    }
    // ── Dispose ───────────────────────────────────────────────────────────
    async dispose() {
        try {
            await this.close();
        }
        catch (e) {
            swallow("surreal:dispose", e);
        }
    }
}
export { assertRecordId, assertValidEdge, VALID_EDGES };
