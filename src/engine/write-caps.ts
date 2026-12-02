/**
 * Bounds on the model-callable bulk/destructive write tools (supersede and
 * create_knowledge_gems).
 *
 * These tools are reachable from any session, including one steered by
 * injected text, so each call is size-capped and each session has a total
 * budget. Budgets are COUNTED IN THE DATABASE (rows the session already wrote)
 * rather than in daemon memory, so a daemon restart or a recreated session
 * cannot reset them. Over-limit input is rejected whole: a partial write is
 * harder to reason about than a clear error.
 */

import type { SurrealStore } from "./surreal.js";

export const SUPERSEDE_TEXT_MAX = 2000;
/** supersede calls one session may make (each can decay up to
 *  SUPERSEDE_MAX_TARGETS rows, so this bounds total decay per session). */
export const SUPERSEDE_SESSION_MAX = 20;
/** Distinguishes supersede-tool corrections from extractor corrections in the
 *  per-session count (memory.source). */
export const SUPERSEDE_SOURCE = "supersede_tool";

export const GEMS_PER_CALL_MAX = 50;
export const GEMS_PER_SESSION_MAX = 500;
export const GEM_CONTENT_MAX = 2000;
export const GEM_NAME_MAX = 120;
export const GEM_LINKS_MAX = 200;
export const GEM_SOURCE_MAX = 500;
export const GEM_SOURCE_TYPE_MAX = 100;
export const GEM_SOURCE_DESCRIPTION_MAX = 2000;

/** Run a `count() AS n ... GROUP ALL` query. Throws on a failed or malformed
 *  count; callers treat that as "over budget" (fail closed). */
async function countOne(store: SurrealStore, sql: string, bindings: Record<string, unknown>): Promise<number> {
  const rows = await store.queryFirst<{ n: number }>(sql, bindings);
  const n = Number(rows[0]?.n ?? 0);
  if (!Number.isFinite(n)) throw new Error("count query returned a non-number");
  return n;
}

/** supersede corrections already written by this session. */
export function countSessionSupersedes(store: SurrealStore, sessionId: string): Promise<number> {
  return countOne(
    store,
    `SELECT count() AS n FROM memory
     WHERE session_id = $sid AND category = 'correction' AND source = $src
     GROUP ALL`,
    { sid: sessionId, src: SUPERSEDE_SOURCE },
  );
}

/** Gem concepts already written by this session. */
export function countSessionGems(store: SurrealStore, sessionId: string): Promise<number> {
  return countOne(
    store,
    `SELECT count() AS n FROM concept
     WHERE provenance.session_id = $sid AND provenance.source_kind = 'gem'
     GROUP ALL`,
    { sid: sessionId },
  );
}
