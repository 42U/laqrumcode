/**
 * Read-only local web UI server (GH #15, v1).
 *
 * The daemon's primary HTTP API (src/http-api.ts) listens on a Unix socket a
 * browser cannot reach, so the UI gets its own dedicated loopback TCP listener.
 * It serves the built Preact app at /ui and a small READ-ONLY JSON API at
 * /api/ui/* that wraps SurrealStore reads — it never mutates the graph and
 * never binds anything but 127.0.0.1.
 *
 * Auth: the launcher exchanges a SINGLE-USE, 60s nonce (`POST /ui/mint`,
 * authenticated by an HMAC proof in both directions) for a browser session
 * via /ui/auth?nonce=…. The session id reaches the page in the redirect's URL
 * fragment and is presented as an Authorization header — there is no cookie,
 * and the master hook-API token never appears in a URL, argv, browser history
 * or on the wire (LAQ-SEC-001, LAQ-SEC-011).
 *
 * The server is inert until the frontend is built: if dist/ui/index.html is
 * absent it logs once and skips binding. Start is EADDRINUSE-tolerant so the
 * per-session mcp-client relay no-ops when the long-lived daemon already owns
 * the port.
 */
import {
  createServer,
  type Server as HttpServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, normalize, extname, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import type { GlobalPluginState } from "./engine/state.js";
import { log } from "./engine/log.js";
import { errorMessage } from "./engine/errors.js";
import { isLoopbackHost } from "./shared/net.js";
import { PROOF_LABEL, parseHmacAuth, proofHex, safeEqual } from "./shared/auth-proof.js";

let uiServer: HttpServer | null = null;

/** dist/ui/ at runtime (this module compiles to dist/ui-server.js). */
const UI_ASSET_DIR = fileURLToPath(new URL("./ui/", import.meta.url));

/** Legacy cookie name. No longer set or honoured (see UiSessions); the name
 *  is kept only so a stale cookie from an older daemon can be expired. */
const COOKIE = "laqrumcode_ui";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".map": "application/json; charset=utf-8",
};

/** U1: base of the read-only UI port window. MUST stay >= the daemon IPC window
 *  ceiling (daemon-spawn.ts PORT_OFFSET_BASE + PORT_OFFSET_RANGE = 28765+4000 =
 *  32765) so the UI never collides with the load-bearing IPC port. Pre-U1 this
 *  was 28900, which after T3 raised the IPC window to [28765,32764] overlapped
 *  it → ~1/4000 TCP-transport users got a working daemon whose UI silently
 *  failed to bind. 33000 sits just above that ceiling. It IS in the low-ephemeral
 *  range, which is acceptable ONLY because the UI binds 127.0.0.1 and is
 *  NON-FATAL on EADDRINUSE (ui-server.ts:438-446) — unlike the IPC port, which
 *  must stay below the 32768 ephemeral floor. Guarded by
 *  test/fix-u1-ui-daemon-port-disjoint.test.ts. */
export const UI_PORT_BASE = 33000;

/** Loopback-only UI port. Env override, else a UID-offset default that avoids
 *  cross-user collision (mirrors the managed-surreal port scheme), disjoint from
 *  both the managed-SurrealDB window [18765,28764] AND the daemon IPC window. */
export function uiPort(): number {
  const env = Number(process.env.LAQRUMCODE_UI_PORT);
  if (Number.isFinite(env) && env > 0 && env < 65536) return Math.floor(env);
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  return UI_PORT_BASE + (uid % 10000);
}

// ── helpers ──────────────────────────────────────────────────────────────────

function constantTimeEq(a: string, b: string): boolean {
  // Byte lengths, not character counts: timingSafeEqual throws on buffers of
  // different length, which a multi-byte cookie of matching .length produced.
  return safeEqual(a, b);
}

/** Response headers for everything the UI serves (LAQ-SEC-016).
 *
 *  The UI renders stored graph content — text that originally came from
 *  arbitrary web pages, files and tool output. Preact escapes it, and the CSP
 *  is the backstop if an HTML sink is ever introduced: no inline or remote
 *  script, no remote connections, no framing. `style-src 'unsafe-inline'`
 *  is required by the component styles and cannot execute code.
 *  `no-store` keeps graph content out of the browser's disk cache, and
 *  `no-referrer` keeps UI URLs (search terms, record ids) out of Referer. */
const SECURITY_HEADERS: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
  "content-security-policy":
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
    "img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; " +
    "base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

// ── one-time auth mint nonces (LAQ-SEC-001) ─────────────────────────────────
//
// The launch flow used to open the browser at /ui/auth?token=<MASTER TOKEN> —
// putting the hook-API secret into the opener's argv (world-readable via
// /proc/*/cmdline on multi-user hosts while xdg-open and the URL-handler
// chain run), the launcher's terminal output, and browser omnibox/visit
// history. The URL now carries only a single-use, 60-second nonce minted via
// `POST /ui/mint` (HMAC proof of the master token — the launcher holds the
// 0600 token file; the token itself is never sent). A leaked nonce is dead after first use or expiry; the master token
// never appears in a URL.
const NONCE_TTL_MS = 60_000;
const MAX_OUTSTANDING_NONCES = 32; // launcher mints one per open — tiny bound
const mintNonces = new Map<string, number>(); // nonce → expiry epoch-ms

function pruneNonces(now: number): void {
  for (const [n, exp] of mintNonces) if (exp <= now) mintNonces.delete(n);
}

function mintAuthNonce(now: number = Date.now()): string | null {
  pruneNonces(now);
  if (mintNonces.size >= MAX_OUTSTANDING_NONCES) return null;
  const nonce = randomBytes(24).toString("hex");
  mintNonces.set(nonce, now + NONCE_TTL_MS);
  return nonce;
}

/** Single-use consume: true exactly once per unexpired minted nonce. */
function consumeAuthNonce(nonce: string, now: number = Date.now()): boolean {
  pruneNonces(now);
  if (!nonce) return false;
  // Constant-time scan: compare against every outstanding nonce so a probe
  // can't binary-search validity by timing Map lookups on prefixes.
  let matched: string | null = null;
  for (const [candidate] of mintNonces) {
    if (constantTimeEq(candidate, nonce)) matched = candidate;
  }
  if (matched === null) return false;
  mintNonces.delete(matched);
  return true;
}

/** Test-only: reset the nonce store. */
export function _resetAuthNonces(): void {
  mintNonces.clear();
}

/**
 * LAQ-SEC-011: browser sessions for the read-only UI — no cookies.
 *
 * History of this credential:
 *  - <= 0.9.0: an HttpOnly cookie holding the master hook-API token.
 *  - first fix: a cookie holding a separate UI-only secret.
 * Both share one flaw: a cookie is scoped to a HOST, not a port, so the
 * browser attaches it to requests for every other service on 127.0.0.1 —
 * another user's web server on a shared host, a dev server, a tool's
 * dashboard — and whoever receives it can read the whole graph through this
 * UI. There is no cookie attribute that scopes to a port.
 *
 * So the session is no longer something the browser sends on its own. The
 * one-time nonce is exchanged (GET /ui/auth) for a random session id that is
 * handed to the page in the URL FRAGMENT of the redirect — never transmitted
 * to any server — and the page keeps it in sessionStorage, which IS
 * origin-scoped (scheme + host + port), sending it only as an explicit
 * `Authorization: Bearer` header on its own /api/ui/* calls. That also makes
 * the API immune to cross-site request forgery: another origin cannot attach
 * the header.
 *
 * Sessions are per handler (= per daemon start), expire server-side, and are
 * bounded in number; each launcher run gets its own.
 */
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_UI_SESSIONS = 16;

class UiSessions {
  private readonly byId = new Map<string, number>(); // id → expiry epoch-ms

  private prune(now: number): void {
    for (const [id, exp] of this.byId) if (exp <= now) this.byId.delete(id);
  }

  issue(now: number = Date.now()): string {
    this.prune(now);
    while (this.byId.size >= MAX_UI_SESSIONS) {
      // Map iterates in insertion order: drop the oldest.
      const oldest = this.byId.keys().next().value as string;
      this.byId.delete(oldest);
    }
    const id = randomBytes(32).toString("hex");
    this.byId.set(id, now + SESSION_TTL_MS);
    return id;
  }

  /** Constant-time membership test (scan every live session). */
  has(candidate: string, now: number = Date.now()): boolean {
    this.prune(now);
    let ok = false;
    for (const id of this.byId.keys()) if (constantTimeEq(id, candidate)) ok = true;
    return ok;
  }
}

/** Who is calling: a browser session, or nobody. Credentials are accepted
 *  ONLY as an explicit Authorization header — never from a cookie.
 *
 *  LAQ-SEC-020: the master hook-API token is NOT a credential here. This is a
 *  TCP port any local process can bind first when the daemon is down, so a
 *  client that presented the master token as a Bearer would be handing the
 *  secret that authorises every hook and IPC call to whoever holds the port.
 *  The token is only ever proven (HMAC, at /ui/mint), never sent. */
function identify(req: IncomingMessage, sessions: UiSessions): "session" | null {
  const header = req.headers.authorization;
  if (!header || !/^Bearer\s+/i.test(header)) return null;
  const presented = header.replace(/^Bearer\s+/i, "");
  return sessions.has(presented) ? "session" : null;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const buf = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": buf.length,
    ...SECURITY_HEADERS,
  });
  res.end(buf);
}

/** Resolve a URL path under the asset dir, rejecting traversal. Returns null on escape. */
function resolveAsset(urlPath: string): string | null {
  let clean: string;
  // A malformed %-escape throws; treat it as an escape attempt (403).
  try { clean = decodeURIComponent(urlPath.split("?")[0]).replace(/^\/ui\/?/, ""); } catch { return null; }
  if (clean.includes("\0")) return null;
  const target = normalize(join(UI_ASSET_DIR, clean || "index.html"));
  // Must stay within UI_ASSET_DIR (normalize collapses ../).
  if (target !== UI_ASSET_DIR.replace(/\/$/, "") && !target.startsWith(UI_ASSET_DIR.endsWith(sep) ? UI_ASSET_DIR : UI_ASSET_DIR + sep)) {
    return null;
  }
  return target;
}

async function serveStatic(res: ServerResponse, urlPath: string): Promise<void> {
  let file = resolveAsset(urlPath);
  if (!file) {
    res.writeHead(403, SECURITY_HEADERS);
    res.end("Forbidden");
    return;
  }
  // SPA fallback: unknown non-asset routes serve index.html.
  if (!existsSync(file)) {
    if (extname(file)) {
      res.writeHead(404, SECURITY_HEADERS);
      res.end("Not found");
      return;
    }
    file = join(UI_ASSET_DIR, "index.html");
    if (!existsSync(file)) {
      res.writeHead(404, SECURITY_HEADERS);
      res.end("Not found");
      return;
    }
  }
  try {
    const data = await readFile(file);
    res.writeHead(200, {
      "content-type": MIME[extname(file)] || "application/octet-stream",
      "content-length": data.length,
      ...SECURITY_HEADERS,
    });
    res.end(data);
  } catch {
    res.writeHead(500, SECURITY_HEADERS);
    res.end("Read error");
  }
}

// ── read-only data endpoints (wrap SurrealStore; never write) ────────────────

const NODE_DETAIL_TABLES = new Set(["concept", "memory", "core_memory"]);

// K35: this read-only UI shares the daemon's local DB with the per-turn hot
// path. `string::contains` over text/content is an unindexed full-table scan,
// and the offset previously allowed deep pagination (START up to 1e7), which
// makes SurrealDB walk+discard that many rows per request. Two guards:
//   - MIN_SEARCH_LEN: ignore 1-char substring filters (scan-heavy, useless) —
//     fall back to the unfiltered, created_at-indexed listing.
//   - MAX_UI_OFFSET: cap START so a crafted ?offset= can't force a giant scan.
// Both keep the existing { total, limit, offset, rows } response shape.
const MIN_SEARCH_LEN = 2;
const MAX_UI_OFFSET = 10000;

/** Normalize a UI search term: lowercased, but blanked when below the min
 *  length so the SQL takes the no-filter ($q = '') branch. */
function uiSearchTerm(q: string): string {
  const ql = q.trim().toLowerCase();
  return ql.length >= MIN_SEARCH_LEN ? ql : "";
}

/** Strip the huge embedding vector before returning any row to the browser. */
function lite<T extends Record<string, unknown>>(row: T): Omit<T, "embedding"> {
  const { embedding, ...rest } = row;
  void embedding;
  return rest;
}

async function dashboard(state: GlobalPluginState): Promise<unknown> {
  const tables = [
    "concept", "memory", "turn", "artifact", "skill",
    "core_memory", "retrieval_outcome", "pending_work", "session",
  ];
  const embeddable = ["concept", "memory", "turn", "artifact"];
  const counts: string[] = tables.map(t => `SELECT count() AS c FROM ${t} GROUP ALL`);
  const embedded: string[] = embeddable.map(t => `SELECT count() AS c FROM ${t} WHERE embedding != NONE GROUP ALL`);
  const results = await state.store.queryBatch<{ c: number }>([...counts, ...embedded]);
  const num = (r: { c: number }[][] | undefined, i: number): number =>
    Array.isArray(r?.[i]) && r![i][0] ? Number(r![i][0].c) : 0;
  const tableCounts: Record<string, number> = {};
  tables.forEach((t, i) => { tableCounts[t] = num(results, i); });
  const coverage: Record<string, { total: number; embedded: number }> = {};
  embeddable.forEach((t, i) => {
    coverage[t] = { total: tableCounts[t] ?? 0, embedded: num(results, tables.length + i) };
  });
  return {
    table_counts: tableCounts,
    embedding_coverage: coverage,
    daemon: { uptime_s: Math.round(process.uptime()), pid: process.pid },
  };
}

async function listMemories(state: GlobalPluginState, q: string, limit: number, offset: number): Promise<unknown> {
  const ql = uiSearchTerm(q);
  const [countRes, rowRes] = await state.store.queryBatch<unknown>([
    `SELECT count() AS c FROM memory WHERE $q = '' OR string::contains(string::lowercase(text), $q) GROUP ALL`,
    `SELECT meta::id(id) AS id, text, category, importance, (status ?? 'active') AS status, access_count, created_at, source
       FROM memory WHERE $q = '' OR string::contains(string::lowercase(text), $q)
       ORDER BY created_at DESC LIMIT $limit START $offset`,
  ], { q: ql, limit, offset });
  const total = Array.isArray(countRes) && countRes[0] ? Number((countRes[0] as { c: number }).c) : 0;
  return { total, limit, offset, rows: Array.isArray(rowRes) ? rowRes : [] };
}

async function listConcepts(state: GlobalPluginState, q: string, limit: number, offset: number): Promise<unknown> {
  const ql = uiSearchTerm(q);
  const [countRes, rowRes] = await state.store.queryBatch<unknown>([
    `SELECT count() AS c FROM concept WHERE $q = '' OR string::contains(string::lowercase(content), $q) GROUP ALL`,
    `SELECT meta::id(id) AS id, content, stability, confidence, access_count, created_at, source
       FROM concept WHERE $q = '' OR string::contains(string::lowercase(content), $q)
       ORDER BY created_at DESC LIMIT $limit START $offset`,
  ], { q: ql, limit, offset });
  const total = Array.isArray(countRes) && countRes[0] ? Number((countRes[0] as { c: number }).c) : 0;
  return { total, limit, offset, rows: Array.isArray(rowRes) ? rowRes : [] };
}

/** 1-hop concept neighborhood for the graph explorer. */
async function graphNeighborhood(state: GlobalPluginState, id: string): Promise<unknown> {
  // queryBatch (not queryMulti): queryMulti returns only the LAST flattened row,
  // which silently empties a multi-row SELECT. queryBatch returns one row array
  // per statement.
  const edgeRes = await state.store.queryBatch<{ rel: string; src: string; dst: string }>([
    `SELECT meta::tb(id) AS rel, meta::id(in) AS src, meta::id(out) AS dst
       FROM related_to, broader, narrower
       WHERE in = type::record('concept', $id) OR out = type::record('concept', $id)
       LIMIT 200`,
  ], { id });
  const edges = edgeRes[0] ?? [];
  const ids = new Set<string>([id]);
  for (const e of edges) { ids.add(e.src); ids.add(e.dst); }
  const nodeRes = await state.store.queryBatch<{ id: string; content: string; stability: number }>([
    `SELECT meta::id(id) AS id, content, stability FROM concept WHERE meta::id(id) IN $ids`,
  ], { ids: [...ids] });
  return { focus: id, nodes: nodeRes[0] ?? [], edges };
}

async function nodeDetail(state: GlobalPluginState, table: string, id: string): Promise<unknown> {
  if (!NODE_DETAIL_TABLES.has(table)) return null;
  const res = await state.store.queryBatch<Record<string, unknown>>([
    `SELECT * FROM type::record($table, $id)`,
  ], { table, id });
  const row = res[0]?.[0] ?? null;
  return row ? lite(row) : null;
}

// ── v2 read-only views (GH #15): directives, soul, sessions, retrieval, query ─
// All use explicit column projection (never SELECT *) so embedding / query_embedding
// vectors and any future sensitive columns are never shipped to the browser.

/** Tier 0/1 core directives, active only. Small set — no pagination. */
async function listDirectives(state: GlobalPluginState): Promise<unknown> {
  const res = await state.store.queryBatch<Record<string, unknown>>([
    `SELECT meta::id(id) AS id, tier, category, priority, text, (active ?? true) AS active, created_at, updated_at
       FROM core_memory WHERE (active ?? true) = true
       ORDER BY tier ASC, priority DESC, created_at ASC`,
  ]);
  return { rows: res[0] ?? [] };
}

/** Self-authored identity: active identity_chunk rows + the distinct version
 *  history, plus the soul v2 document (body, recent observations, state) and
 *  its recent history (soul_history, newest 50; the legacy snapshot's JSON is
 *  never shipped). Embedding is projected out. */
async function soulView(state: GlobalPluginState): Promise<unknown> {
  const [chunkRes, verRes, soulRes, histRes] = await state.store.queryBatch<Record<string, unknown>>([
    `SELECT meta::id(id) AS id, source, chunk_index, text, importance, identity_version, (active ?? true) AS active
       FROM identity_chunk WHERE (active ?? true) = true
       ORDER BY source ASC, chunk_index ASC`,
    `SELECT identity_version, count() AS chunks FROM identity_chunk
       WHERE (active ?? true) = true AND identity_version != NONE
       GROUP BY identity_version`,
    `SELECT format, migration_state, version, body, entries, overflow, consolidation, updated_at FROM soul:laqrumbrain`,
    `SELECT meta::id(id) AS id, kind, version, chars, work_id, integration_note, omitted, errors, pinned, created_at
       FROM soul_history ORDER BY created_at DESC LIMIT 50`,
  ]);
  return { chunks: chunkRes ?? [], versions: verRes ?? [], soul: soulRes?.[0] ?? null, history: histRes ?? [] };
}

async function listSessions(state: GlobalPluginState, limit: number, offset: number): Promise<unknown> {
  const [countRes, rowRes] = await state.store.queryBatch<unknown>([
    `SELECT count() AS c FROM session GROUP ALL`,
    `SELECT meta::id(id) AS id, kc_session_id, agent_id, started_at, ended_at, last_active,
            turn_count, total_input_tokens, total_output_tokens
       FROM session ORDER BY started_at DESC LIMIT $limit START $offset`,
  ], { limit, offset });
  const total = Array.isArray(countRes) && countRes[0] ? Number((countRes[0] as { c: number }).c) : 0;
  return { total, limit, offset, rows: Array.isArray(rowRes) ? rowRes : [] };
}

/** retrieval_outcome rows (ACAN training feed). query_embedding is deliberately
 *  NOT selected — it is a per-row vector the browser must never receive. */
async function listRetrievalOutcomes(state: GlobalPluginState, limit: number, offset: number): Promise<unknown> {
  const [countRes, rowRes] = await state.store.queryBatch<unknown>([
    `SELECT count() AS c FROM retrieval_outcome GROUP ALL`,
    `SELECT meta::id(id) AS id, memory_table, memory_id, retrieval_score, utilization, recency,
            importance, access_count, was_neighbor, context_tokens, session_id, turn_id, created_at
       FROM retrieval_outcome ORDER BY created_at DESC LIMIT $limit START $offset`,
  ], { limit, offset });
  const total = Array.isArray(countRes) && countRes[0] ? Number((countRes[0] as { c: number }).c) : 0;
  return { total, limit, offset, rows: Array.isArray(rowRes) ? rowRes : [] };
}

/** Read-only retrieval sandbox: mirrors the recall tool's pipeline
 *  (embed → vectorSearch → graphExpand) WITHOUT its consumers' side effects —
 *  no access-count bump, no ACAN staging (those live in graph-context.ts, not
 *  here). Returns scored primary hits + graph neighbors, embeddings stripped,
 *  text truncated. */
async function querySandbox(state: GlobalPluginState, query: string, limit: number): Promise<unknown> {
  const { store, embeddings } = state;
  if (!query.trim()) return { query, available: true, primary: [], neighbors: [] };
  if (!embeddings.isAvailable() || !store.isAvailable()) {
    return { query, available: false, primary: [], neighbors: [] };
  }
  const max = Math.min(Math.max(limit, 1), 15);
  const queryVec = await embeddings.embed(query);
  const limits = { turn: max, identity: 0, concept: max, memory: max, artifact: max };
  const results = await store.vectorSearch(queryVec, "ui-query-sandbox", limits);
  const sorted = [...results].sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
  const primary = sorted.slice(0, max);
  const topIds = primary.slice(0, 8).map((r) => r.id);
  let neighbors: typeof results = [];
  if (topIds.length > 0) {
    try {
      const expanded = await store.graphExpand(topIds, queryVec);
      const seen = new Set(results.map((r) => r.id));
      neighbors = expanded.filter((n) => !seen.has(n.id)).slice(0, 8);
    } catch { /* graph expansion is best-effort */ }
  }
  const shape = (r: { id: string; table?: string; role?: string; score?: number; timestamp?: string | number; text?: string }) => ({
    id: r.id, table: r.table ?? "?", role: r.role,
    score: typeof r.score === "number" ? r.score : null,
    timestamp: r.timestamp ?? null,
    text: (r.text ?? "").slice(0, 320),
  });
  return { query, available: true, primary: primary.map(shape), neighbors: neighbors.map(shape) };
}

// Exported for tests — test/ui-server.test.ts exercises the SQL against a live
// laqrum_test DB (the layer where the type::record + queryBatch bugs lived).
export {
  dashboard, listMemories, listConcepts, graphNeighborhood, nodeDetail,
  listDirectives, soulView, listSessions, listRetrievalOutcomes, querySandbox,
};

async function handleApi(state: GlobalPluginState, url: URL, res: ServerResponse): Promise<void> {
  const p = url.pathname;
  const int = (name: string, def: number, max: number): number => {
    const v = Number(url.searchParams.get(name));
    return Number.isFinite(v) && v >= 0 ? Math.min(Math.floor(v), max) : def;
  };
  try {
    if (p === "/api/ui/dashboard") return sendJson(res, 200, await dashboard(state));
    if (p === "/api/ui/memories") {
      return sendJson(res, 200, await listMemories(state, url.searchParams.get("q") ?? "", int("limit", 50, 200), int("offset", 0, MAX_UI_OFFSET)));
    }
    if (p === "/api/ui/concepts") {
      return sendJson(res, 200, await listConcepts(state, url.searchParams.get("q") ?? "", int("limit", 50, 200), int("offset", 0, MAX_UI_OFFSET)));
    }
    if (p === "/api/ui/graph") {
      const id = url.searchParams.get("id");
      if (!id) return sendJson(res, 400, { error: "id required" });
      return sendJson(res, 200, await graphNeighborhood(state, id));
    }
    if (p === "/api/ui/directives") return sendJson(res, 200, await listDirectives(state));
    if (p === "/api/ui/soul") return sendJson(res, 200, await soulView(state));
    if (p === "/api/ui/sessions") {
      return sendJson(res, 200, await listSessions(state, int("limit", 50, 200), int("offset", 0, MAX_UI_OFFSET)));
    }
    if (p === "/api/ui/retrieval-outcomes") {
      return sendJson(res, 200, await listRetrievalOutcomes(state, int("limit", 50, 200), int("offset", 0, MAX_UI_OFFSET)));
    }
    if (p === "/api/ui/query") {
      return sendJson(res, 200, await querySandbox(state, url.searchParams.get("q") ?? "", int("limit", 8, 15)));
    }
    const m = /^\/api\/ui\/node\/([a-z_]+)\/(.+)$/.exec(p);
    if (m) {
      const detail = await nodeDetail(state, m[1], decodeURIComponent(m[2]));
      return detail ? sendJson(res, 200, detail) : sendJson(res, 404, { error: "not found" });
    }
    sendJson(res, 404, { error: "unknown endpoint" });
  } catch (e) {
    log.warn(`[ui-server] api error on ${p}: ${errorMessage(e)}`);
    sendJson(res, 500, { error: "query failed" });
  }
}

// ── lifecycle ────────────────────────────────────────────────────────────────

/**
 * The request listener — exported so the HTTP security envelope (auth gate,
 * GET-only read-only enforcement, path-traversal rejection, /api routing) is
 * directly testable without binding the real UID-offset port. The URL base is
 * arbitrary: only pathname + search params are read.
 */
export function uiRequestHandler(state: GlobalPluginState, authToken: string): (req: IncomingMessage, res: ServerResponse) => void {
  // LAQ-SEC-011: browser sessions live with the handler (= one daemon start).
  const sessions = new UiSessions();
  const plain = (res: ServerResponse, status: number, text: string, extra: Record<string, string> = {}) => {
    res.writeHead(status, { "content-type": "text/plain; charset=utf-8", ...SECURITY_HEADERS, ...extra });
    res.end(text);
  };
  return (req, res) => {
    // LAQ-SEC-006: DNS-rebinding defense-in-depth — a rebound hostname reaches
    // this loopback listener carrying the attacker's Host. Reject before any
    // auth handling. (All data routes are token-gated regardless.)
    if (!isLoopbackHost(req.headers.host)) {
      plain(res, 403, "Forbidden: non-loopback Host");
      return;
    }
    const url = new URL(req.url || "/", "http://127.0.0.1");
    // Public: the one-time session exchange. LAQ-SEC-001: accepts ONLY a
    // single-use minted nonce — never the master token — so nothing secret
    // survives in argv/history after the launch handshake. LAQ-SEC-011: the
    // session id travels in the redirect's FRAGMENT (not sent to any server)
    // and no cookie is set; a stale cookie from an older daemon is expired.
    if (url.pathname === "/ui/auth") {
      if (req.method !== "GET") { plain(res, 405, "GET only"); return; }
      const nonce = url.searchParams.get("nonce") || "";
      if (!consumeAuthNonce(nonce)) {
        plain(res, 401, "bad or expired nonce — re-run `node scripts/open-ui.mjs`");
        return;
      }
      res.writeHead(302, {
        ...SECURITY_HEADERS,
        "set-cookie": `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`,
        location: `/ui/#s=${sessions.issue()}`,
      });
      res.end(); return;
    }
    // LAQ-SEC-011: the launcher mints its one-time browser nonce here. It
    // authenticates by PROOF, not by sending the token: the UI port is derived
    // from the uid, so another local user can be the one listening on it, and
    // a Bearer header would hand them the hook-API secret. With
    // `Authorization: LaqHmac <nonce>.<HMAC(token, label, nonce)>` nothing
    // secret crosses, and our reply carries a proof over the minted nonce so
    // the launcher can tell this server from an impostor before it opens a
    // browser at the URL. (Bearer MASTER is still accepted for older
    // launchers. A browser session can NOT mint: a leaked session must not be
    // able to renew itself.)
    if (url.pathname === "/ui/mint") {
      if (req.method !== "POST") { plain(res, 405, "POST only"); return; }
      const hmac = parseHmacAuth(req.headers.authorization);
      const hmacOk = !!hmac && safeEqual(hmac.proof, proofHex(authToken, PROOF_LABEL.uiMintRequest, hmac.nonce));
      // LAQ-SEC-020: proof of possession only — a Bearer master token is refused.
      if (!hmacOk) { sendJson(res, 401, { error: "unauthorized" }); return; }
      const nonce = mintAuthNonce();
      if (nonce === null) { sendJson(res, 429, { error: "too many outstanding nonces — retry shortly" }); return; }
      const body: Record<string, unknown> = { nonce, ttl_ms: NONCE_TTL_MS };
      body.proof = proofHex(authToken, PROOF_LABEL.uiMintResponse, hmac!.nonce, nonce);
      sendJson(res, 200, body);
      return;
    }
    // Everything below is read-only.
    if (req.method !== "GET") { plain(res, 405, "read-only"); return; }
    // Data: a live browser session, as an Authorization header.
    if (url.pathname.startsWith("/api/")) {
      if (identify(req, sessions) === null) { sendJson(res, 401, { error: "unauthorized" }); return; }
      if (url.pathname.startsWith("/api/ui/")) { void handleApi(state, url, res); return; }
      sendJson(res, 404, { error: "unknown endpoint" }); return;
    }
    // The app shell (HTML/JS/CSS) is the public open-source bundle and holds
    // no data; it must load before the page can present its session.
    if (url.pathname === "/ui" || url.pathname.startsWith("/ui/")) { void serveStatic(res, url.pathname); return; }
    if (url.pathname === "/") { res.writeHead(302, { ...SECURITY_HEADERS, location: "/ui/" }); res.end(); return; }
    plain(res, 404, "Not found");
  };
}

/**
 * Start the loopback UI server. No-ops (logs once) when the frontend bundle is
 * absent, when LAQRUMCODE_UI=0, or when the port is already bound by a sibling.
 */
/** LAQ-SEC-020: bounds for the UI listener. It is a loopback TCP port any
 *  local user (and any page in a local browser) can connect to, in the same
 *  process — and the same fd table and heap — as the hook API and the daemon
 *  IPC. Those two listeners were capped; this one was not, so holding sockets
 *  open here could starve all three. A handful of browser tabs is the whole
 *  legitimate load. Override the ceiling with LAQRUMCODE_UI_MAX_CONNECTIONS. */
export const UI_MAX_CONNECTIONS = (() => {
  const n = Number(process.env.LAQRUMCODE_UI_MAX_CONNECTIONS);
  return Number.isFinite(n) && n > 0 ? Math.min(Math.round(n), 1024) : 64;
})();
const UI_HEADERS_TIMEOUT_MS = 10_000;  // a connection that never sends a request line
const UI_REQUEST_TIMEOUT_MS = 30_000;  // whole request (GETs and one tiny POST)
const UI_KEEPALIVE_TIMEOUT_MS = 5_000; // idle keep-alive sockets
const UI_MAX_HEADER_BYTES = 16 * 1024;
const UI_MAX_BODY_BYTES = 4 * 1024;    // no route reads a body; drain and cap what is sent anyway

/** Apply the listener bounds. @internal Exported for tests. */
export function applyUiConnectionPolicy(srv: HttpServer): void {
  srv.maxConnections = UI_MAX_CONNECTIONS;
  srv.headersTimeout = UI_HEADERS_TIMEOUT_MS;
  srv.requestTimeout = UI_REQUEST_TIMEOUT_MS;
  srv.keepAliveTimeout = UI_KEEPALIVE_TIMEOUT_MS;
  srv.maxRequestsPerSocket = 1000;
  // How often node sweeps for sockets past the deadlines above (default 30 s —
  // a silent socket would hold one of the 64 slots that much longer).
  (srv as HttpServer & { connectionsCheckingInterval?: number }).connectionsCheckingInterval = 5_000;
  // No route consumes a request body. Discard whatever a client sends, and
  // drop a client that sends more than a token amount, so an unauthenticated
  // peer cannot make the daemon buffer it.
  srv.on("request", (req) => {
    let seen = 0;
    req.on("data", (c: Buffer) => {
      seen += c.length;
      if (seen > UI_MAX_BODY_BYTES) req.destroy();
    });
  });
  // Persistent handler: an accept-time EMFILE/ENFILE (or any later listener
  // error) must never surface as an unhandled 'error' on the shared daemon.
  srv.on("error", (err: NodeJS.ErrnoException) => {
    if (!srv.listening) return; // bind-time errors are reported by startUiServer
    log.warn(`[ui-server] listener error: ${err.code ?? ""} ${err.message}`);
  });
}

export async function startUiServer(state: GlobalPluginState, authToken: string): Promise<void> {
  if (process.env.LAQRUMCODE_UI === "0") return;
  if (uiServer) return;
  if (!existsSync(join(UI_ASSET_DIR, "index.html"))) {
    log.info("[ui-server] no built UI assets (dist/ui/index.html) — UI disabled; run `npm run build` to enable");
    return;
  }
  const port = uiPort();
  // connectionsCheckingInterval must be a constructor option (older node arms the sweep timer there).
  const srv = createServer({ maxHeaderSize: UI_MAX_HEADER_BYTES, connectionsCheckingInterval: 5_000 }, uiRequestHandler(state, authToken));
  applyUiConnectionPolicy(srv);
  await new Promise<void>((resolve) => {
    const onBindError = (err: NodeJS.ErrnoException) => {
      if (err.code === "EADDRINUSE") {
        log.info(`[ui-server] port ${port} already bound (sibling owns the UI) — skipping`);
      } else {
        log.warn(`[ui-server] failed to bind ${port}: ${err.message}`);
      }
      resolve(); // never fatal to daemon startup
    };
    srv.once("error", onBindError);
    srv.listen(port, "127.0.0.1", () => {
      srv.removeListener("error", onBindError); // later errors belong to the persistent handler
      uiServer = srv;
      log.info(`[ui-server] read-only web UI on http://127.0.0.1:${port}/ui`);
      resolve();
    });
  });
}

export async function stopUiServer(): Promise<void> {
  if (!uiServer) return;
  // A request still being answered (a read of the graph can take until the
  // query deadline) would hold close() until it was: the UI is read-only, and
  // its connections are ended at once, as the hook API's are. Until 0.9.4 a
  // shutdown could wait for one past the daemon's watchdog.
  uiServer.closeAllConnections();
  await new Promise<void>((resolve) => uiServer!.close(() => resolve()));
  uiServer = null;
}
