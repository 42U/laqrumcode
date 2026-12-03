/**
 * Memory Daemon — extraction logic for incremental knowledge extraction.
 *
 * Contains the prompt building, transcript formatting, and DB write logic
 * used by the daemon manager to extract 8 knowledge types from conversation
 * turns: causal chains, monologue traces, concepts, corrections, preferences,
 * artifacts, decisions, skills.
 *
 * There is deliberately no "resolved" output: the extractor is never shown
 * memory ids, so an id it returned could only come from injected transcript
 * text, and applying it hid an arbitrary memory from recall (finding F1).
 *
 * Ported from laqrumbrain — takes SurrealStore/EmbeddingService as params.
 */
import type { TurnData, PriorExtractions } from "./daemon-types.js";
import type { SurrealStore } from "./surreal.js";
import type { EmbeddingService } from "./embeddings.js";
export declare function buildSystemPrompt(hasThinking: boolean, _hasRetrievedMemories: boolean, prior: PriorExtractions): string;
export declare function buildCoalescedPrompt(hasThinking: boolean, hasRetrievedMemories: boolean, prior: PriorExtractions, includeHandoff: boolean, includeReflection: boolean): string;
/** Flat "[role] text" rendering. No longer what the extractor reads (it gets
 *  structured turns, see pending-work buildWorkPayload); still used for the
 *  curation score and the blank-transcript guard. Speaker labels inside the
 *  stored text are neutralized so only the label added here is live, and the
 *  stored tool name cannot close the bracket and start a new label. */
export declare function buildTranscript(turns: TurnData[]): string;
export interface ExtractionCounts {
    causal: number;
    monologue: number;
    concept: number;
    correction: number;
    preference: number;
    artifact: number;
    decision: number;
    skill: number;
}
export declare function writeExtractionResults(result: Record<string, any>, sessionId: string, store: SurrealStore, embeddings: EmbeddingService, priorState: PriorExtractions, taskId?: string, projectId?: string, turns?: TurnData[], 
/** The session row the work item names. An extracted concept's
 *  derived_from edge goes to it when the item has no task. */
sessionRowId?: string): Promise<ExtractionCounts>;
