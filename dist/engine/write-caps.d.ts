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
export declare const SUPERSEDE_TEXT_MAX = 2000;
/** supersede calls one session may make (each can decay up to
 *  SUPERSEDE_MAX_TARGETS rows, so this bounds total decay per session). */
export declare const SUPERSEDE_SESSION_MAX = 20;
/** Distinguishes supersede-tool corrections from extractor corrections in the
 *  per-session count (memory.source). */
export declare const SUPERSEDE_SOURCE = "supersede_tool";
export declare const GEMS_PER_CALL_MAX = 50;
export declare const GEMS_PER_SESSION_MAX = 500;
export declare const GEM_CONTENT_MAX = 2000;
export declare const GEM_NAME_MAX = 120;
export declare const GEM_LINKS_MAX = 200;
export declare const GEM_SOURCE_MAX = 500;
export declare const GEM_SOURCE_TYPE_MAX = 100;
export declare const GEM_SOURCE_DESCRIPTION_MAX = 2000;
/** supersede corrections already written by this session. */
export declare function countSessionSupersedes(store: SurrealStore, sessionId: string): Promise<number>;
/** Gem concepts already written by this session. */
export declare function countSessionGems(store: SurrealStore, sessionId: string): Promise<number>;
