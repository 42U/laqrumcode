/**
 * Graph-based context transformation for LaqrumCode.
 *
 * Core retrieval pipeline: vector search → graph expand → WMR/ACAN scoring
 * → dedup → budget trim → format.
 */
import type { AgentMessage } from "./types.js";
import type { SurrealStore, VectorSearchResult, CoreMemoryEntry } from "./surreal.js";
import type { EmbeddingService } from "./embeddings.js";
import type { SessionState } from "./state.js";
import { renderStoredText } from "./sanitize.js";
import type { LlamaRankingContext } from "node-llama-cpp";
import type { ResourceProfile } from "./resource-tier.js";
/** @internal test helper — reset breaker + queue state between cases. */
export declare function _resetRerankBreaker(): void;
/** @internal test helper — inspect breaker state. */
export declare function _rerankBreakerState(): {
    consecutiveTimeouts: number;
    open: boolean;
    queueDepth: number;
};
/** @internal test helper — inject a fake ranking context so the FIFO/breaker
 *  path can be exercised without loading the 606MB bge-reranker model. Pass
 *  null to clear. Used by the R2 queue-depth regression test. */
export declare function _setRankingCtxForTest(ctx: LlamaRankingContext | null): void;
export declare function configureReranker(modelPath: string, profile?: ResourceProfile): void;
export declare function initReranker(modelPath: string): Promise<void>;
export declare function disposeReranker(): Promise<void>;
export declare function isRerankerActive(): boolean;
export declare function crossEncoderScorePairs(anchor: string, docs: string[]): Promise<number[] | null>;
/** 0.7.28: classify a cross-encoder sigmoid score [0,1] into a salience band.
 *  Per GroGU (arxiv 2601.23129), raw scores are weakly predictive of LLM
 *  grounding utility, but cross-encoder calibrated probabilities at >0.7
 *  are reliable signal. Bands give the model a coarse anchor that survives
 *  embedder swaps and per-query distribution variance. */
export type SalienceBand = "load-bearing" | "supporting" | "background";
export declare const BAND_LOAD_BEARING_MIN = 0.7;
export declare const BAND_SUPPORTING_MIN = 0.3;
export declare const BAND_DROP_BELOW = 0.15;
export declare function bandFor(crossScore: number): SalienceBand;
/** 0.7.35: distribution-derived bands when the cross-encoder is offline.
 *  Computes quartiles within the current batch and assigns top quartile to
 *  load-bearing, middle two to supporting, bottom quartile to background.
 *  Only used when no item has a `band` set (rerank skipped or model
 *  failed to load). The thresholds aren't calibrated, so the bands carry
 *  weaker semantics than the cross-encoder version — but they're still
 *  better than the noisy `(relevance: N%)` for giving the model a coarse
 *  anchor. Mutates items in place. */
export declare function applyDistributionBands<T extends {
    finalScore?: number;
    band?: SalienceBand;
}>(items: T[]): void;
/** Cross-encoder rerank stage. Takes the top-N candidates by WMR/ACAN score,
 *  rescores each (query, doc) pair via a single batched call to the bge-reranker
 *  model, blends the two signals 60/40 (WMR/cross), re-sorts the top-N, and
 *  decides what to do with the tail.
 *
 *  0.7.28: also stamps `crossScore` and `band` on each reranked candidate so
 *  the formatter can render salience tags ([load-bearing]/[supporting]/etc.)
 *  instead of the noisy relevance percentage. Drops candidates below
 *  BAND_DROP_BELOW (0.15) — the cross-encoder strongly disagreeing with WMR
 *  is a hard noise filter.
 *
 *  0.7.43: by default, tail items (positions past RERANK_TOP_N) are now
 *  DROPPED rather than stamped 'background' and shipped. The old behavior
 *  was leaking irrelevant graph-neighbor concepts into context (e.g., a
 *  4-week-old heartbeat-system concept from a different project surfacing
 *  in unrelated turns) because tail items never saw the cross-encoder yet
 *  arrived in the injection anyway. */
export declare function rerankResults<T extends {
    id: string;
    text?: string;
    finalScore: number;
    crossScore?: number;
    band?: SalienceBand;
}>(deduped: T[], queryText: string, opts?: {
    deadlineAt?: number;
}): Promise<T[]>;
/** @internal Exported for testing. */
export interface Budgets {
    conversation: number;
    retrieval: number;
    core: number;
    toolHistory: number;
    maxContextItems: number;
}
/** Split the context window into 4 budgets: conversation, retrieval, core memory, and tool history. @internal */
export declare function calcBudgets(contextWindow: number): Budgets;
export interface ContextStats {
    fullHistoryTokens: number;
    sentTokens: number;
    savedTokens: number;
    reductionPct: number;
    graphNodes: number;
    neighborNodes: number;
    recentTurns: number;
    mode: "graph" | "recency-only" | "passthrough";
    prefetchHit: boolean;
}
export interface ScoredResult extends VectorSearchResult {
    finalScore: number;
    fromNeighbor?: boolean;
    acanFeatures?: number[];
}
export declare function formatRelativeTime(ts: string): string;
/** Dot-product cosine similarity between two equal-length vectors. Returns 0 if either has zero magnitude. */
export declare function cosineSimilarity(a: number[], b: number[]): number;
export declare function expandVagueQuery(query: string, session?: SessionState): string;
export declare function reciprocalRankFusion(rankedLists: string[][], k?: number): Map<string, number>;
export declare function deduplicateResults(ranked: ScoredResult[]): ScoredResult[];
export declare function mmrReorder(ranked: ScoredResult[], lambda?: number): ScoredResult[];
/** Context window assumed when a caller does not supply one. @internal */
export declare const DEFAULT_CONTEXT_WINDOW = 200000;
/** Write-time cap on the owner's tier-0 rules (core_memory add/update refuse
 *  past it — R4: rules outgrowing what can be delivered are refused when
 *  written, not dropped when rendered). Soul/persona rows are not rules and
 *  are never counted. */
export declare const TIER0_ADMISSION_CAP = 60000;
/** Read-time ceiling: nothing below it is ever dropped. The 10K gap above the
 *  admission cap absorbs rows that bypass admission (cognitive-bootstrap,
 *  hooks/profile). LAQRUMCODE_TIER0_BUDGET_CHARS may lower it, never raise it:
 *  the ceiling is what the hook capacity invariant (hook-parts.ts) reserves. */
export declare const TIER0_RENDER_CEILING = 70000;
/** Default (= maximum) tier-0 render budget. Kept under its old name for the
 *  callers that import it. */
export declare const DEFAULT_TIER0_BUDGET_CHARS = 70000;
/** Tier-1 (session-pinned) render budget and ceiling; tier-1 writes are now
 *  admitted against it too. Override downward with LAQRUMCODE_TIER1_BUDGET_CHARS. */
export declare const TIER1_RENDER_CEILING = 20000;
export declare const DEFAULT_TIER1_BUDGET_CHARS = 20000;
/** The legacy (pre-migration) soul rows are rendered after the rules within
 *  what tier 0 as a whole could hold before the v2 soul existed, so until the
 *  owner migrates, the soul they see is exactly the one they saw — but it can
 *  never push a rule out. Gone once the migration is committed. */
export declare const LEGACY_SOUL_TIER0_TOTAL = 120000;
/** @internal Exported so the core_memory tool can check admission against the
 * same budget the renderer actually enforces. The `budgets` argument is kept
 * for callers that still pass it; the directive budgets are no longer a slice
 * of the retrieval window — they are sized to hold the directives. */
export declare function getTier0BudgetChars(_budgets?: Budgets): number;
/** @internal */
export declare function getTier1BudgetChars(_budgets?: Budgets): number;
/** The tier-0 write-time cap actually in force: never above what renders. */
export declare function getTier0AdmissionCap(): number;
/** Whether a core_memory row belongs to the legacy soul (not a rule). */
export declare function isSoulDirectiveRow(e: Pick<CoreMemoryEntry, "category">): boolean;
export interface CoreBudgetResult {
    kept: CoreMemoryEntry[];
    /** Entries omitted WHOLE because the budget was exhausted. */
    dropped: {
        id: string;
        priority: number;
        chars: number;
    }[];
    /** Always empty since 2026-09-24 — entries are never truncated. Kept in the
     *  result shape so existing callers that read it keep compiling. */
    truncated: {
        id: string;
        priority: number;
        from: number;
        to: number;
    }[];
    usedChars: number;
    budgetChars: number;
}
/**
 * Fit core-memory entries into a character budget, in the priority-DESC order
 * the store returns them. Entries are admitted whole or not at all; nothing is
 * shortened. Returns what it had to omit rather than discarding it silently —
 * a directive that stops being injected is indistinguishable to the model from
 * one that was never written, so the loss has to be observable.
 */
export declare function applyCoreBudgetVerbose(entries: CoreMemoryEntry[], budgetChars: number): CoreBudgetResult;
/**
 * Render one tier as a tagged block: entries grouped by category, verbatim,
 * followed by a BUDGET NOTICE naming every omitted entry when the tier did not
 * fit. `tag` is the semantic XML tag the prompt templates tell the model to
 * look for: `active_directives` for tier 0, `session_directives` for tier 1.
 * @internal Exported for tests.
 */
export declare function renderTierBlock(tag: string, fit: CoreBudgetResult, allEntries: CoreMemoryEntry[]): string;
/** How often (in user prompts) the full directive blocks are re-injected even
 *  when nothing changed, so a long session never drifts far from a fresh copy.
 *  0 = only when needed (first prompt, after compaction, after a core_memory
 *  change); 1 = every prompt. Override with LAQRUMCODE_DIRECTIVES_REFRESH_TURNS. */
export declare const DEFAULT_DIRECTIVES_REFRESH_TURNS = 10;
export declare function resolveDirectivesRefreshTurns(env?: NodeJS.ProcessEnv): number;
/**
 * Decide whether this prompt gets the FULL directive blocks or the one-line
 * reminder. Full delivery is due when either tier has not been delivered in
 * this context window yet (first prompt; after PostCompact clears
 * injectedSections; after a core_memory add/update/deactivate invalidates its
 * tier) or when the refresh interval has elapsed. @internal
 */
export declare function directivesDue(session: SessionState, refreshTurns?: number): boolean;
/**
 * Build the directive section prepended to EVERY turn's injection, ahead of
 * <recalled_memory>: the graph pillar ids, then either the full tagged blocks
 * (verbatim rules, budget notice if over) or a one-line reminder pointing at
 * the copy already in context. A full delivery marks both tiers injected and
 * stamps the prompt sequence so the refresh interval can be measured. Until
 * 2026-09-24 this section carried the tier-0 rules under a plain "CORE
 * DIRECTIVES" heading every turn and pre-marked the tier injected, so the
 * <active_directives> tag the prompt templates name was never emitted at all.
 * @internal Exported for tests.
 */
export declare function buildDirectivesSection(session: SessionState, tier0: CoreMemoryEntry[] | null, tier1: CoreMemoryEntry[] | null, mode: "full" | "reminder", refreshTurns?: number, 
/** "legacy": the pre-migration soul rows are still the live soul and are
 *  rendered after the rules (never competing with them). "v2": the soul is
 *  in <self_knowledge>; soul/persona rows never reach this block even if
 *  something reactivates one. */
soulMode?: "legacy" | "v2"): string | undefined;
/** Whether the <self_knowledge> block goes out this prompt: not yet in this
 *  context window (first prompt; PostCompact clears the flag), or the
 *  optional periodic refresh (LAQRUMCODE_SOUL_REFRESH_TURNS, default 0 = off:
 *  the soul is non-binding, so one copy per window is enough). @internal */
export declare function selfKnowledgeDue(session: SessionState, refreshTurns?: number): boolean;
/** The v2 soul as a <self_knowledge> block when due (R5: once per window, its
 *  own clearly non-binding section, after the directives). @internal */
export declare function buildSelfKnowledgeSection(session: SessionState, store: SurrealStore, refreshTurns?: number): Promise<string | undefined>;
/**
 * The one render step for a recalled item's stored text: strip structural
 * tags, neutralize speaker labels inside the text, indent continuation lines
 * under the item, and — for turns — prefix the speaker label taken from the
 * `role` field. The label is added AFTER neutralizing, so it is the only live
 * label on the item. Exported for the regression test.
 */
export declare function renderRecalledText(n: Pick<ScoredResult, "text" | "table" | "role">): string;
/** Stored text made inert for a flat listing — now defined in sanitize.ts and
 *  shared by every renderer of stored text (reflections, skills,
 *  get_skill_body, the compaction summary); re-exported here for callers. */
export { renderStoredText };
export declare function formatContextMessage(nodes: ScoredResult[], store: SurrealStore, session: SessionState, skillContext?: string): Promise<AgentMessage>;
export interface GraphTransformParams {
    messages: AgentMessage[];
    session: SessionState;
    store: SurrealStore;
    embeddings: EmbeddingService;
    contextWindow?: number;
    signal?: AbortSignal;
}
export interface GraphTransformResult {
    messages: AgentMessage[];
    stats: ContextStats;
    /** Static content for the system prompt — benefits from API prefix caching (10% cost). */
    systemPromptSection?: string;
}
export declare function recordTransformOutcome(ok: boolean): void;
export declare function resetTransformErrorRate(): void;
export declare function getTransformErrorRate(): {
    total: number;
    failures: number;
    rate: number;
};
/** Transform deadline: env override, else a CPU-aware default. The original
 *  fixed 15s was tuned for GPU-era embed+rerank latency; the 2026-06-04
 *  switch of the daemon to CPU-only mode tripped it constantly (daemon.log:
 *  "graphTransformContext timed out" spam → raw-message fallback on every
 *  affected prompt). LAQRUMCODE_NO_GPU=1 is set by gpu-pin.ts at daemon startup
 *  when CPU mode is configured, so the default self-adjusts. Exported for
 *  tests. Resolved per call (not at import) so it sees the post-pin env. */
export declare function resolveTransformTimeoutMs(env?: NodeJS.ProcessEnv): number;
export declare function graphTransformContext(params: GraphTransformParams): Promise<GraphTransformResult>;
