/**
 * Predictive Context Prefetching — Phase 7d
 *
 * After preflight classifies intent, predict 2-4 follow-up queries and fire
 * vector searches in the background. Results are cached in an LRU with 5-min TTL.
 *
 * Ported from laqrumbrain — takes SurrealStore/EmbeddingService as params.
 */
import type { EmbeddingService } from "./embeddings.js";
import type { SurrealStore, VectorSearchResult } from "./surreal.js";
import { type Skill } from "./skills.js";
import { type Reflection } from "./reflection.js";
import type { IntentCategory } from "./intent.js";
export declare function recordPrefetchHit(): void;
export declare function recordPrefetchMiss(): void;
export declare function getPrefetchHitRate(): {
    hits: number;
    misses: number;
    attempts: number;
    hitRate: number;
};
export declare function predictQueries(input: string, intent: IntentCategory): string[];
export declare function prefetchContext(queries: string[], sessionId: string, embeddings: EmbeddingService, store: SurrealStore, projectId?: string): Promise<void>;
export interface CachedContext {
    /** The entry these came from, for dropCachedContext(). */
    key: string;
    results: VectorSearchResult[];
    skills: Skill[];
    reflections: Reflection[];
}
export declare function getCachedContext(queryVec: number[], sessionId: string, projectId?: string): CachedContext | null;
/** Remove one entry: a row in it is no longer current (graph-context.ts,
 *  cachedContextStillCurrent). Without this the entry would be found again by
 *  every similar prompt until it expires, and be checked and refused each
 *  time. */
export declare function dropCachedContext(key: string): void;
export declare function setCachedContext(queryVec: number[], results: VectorSearchResult[], skills: Skill[], reflections: Reflection[], sessionId: string, projectId?: string): void;
export declare function getPrefetchStats(): {
    entries: number;
    maxSize: number;
};
export declare function clearPrefetchCache(): void;
