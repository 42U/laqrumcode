/**
 * Shared types for the memory daemon system.
 */
export interface TurnData {
    role: string;
    text: string;
    turnId?: string;
    tool_name?: string;
    tool_result?: string;
    file_paths?: string[];
}
/** Previously extracted item names for dedup across daemon runs. */
export interface PriorExtractions {
    conceptNames: string[];
    artifactPaths: string[];
    skillNames: string[];
}
/** Monologue categories the extraction prompt offers. Anything else is model
 *  drift or injected text and is dropped (writer and store both check). */
export declare const MONOLOGUE_CATEGORIES: ReadonlySet<string>;
/** Free-text scalars are TRUNCATED to their cap rather than dropped: a long
 *  handoff or reflection is still useful, an unbounded one is not. */
export declare const HANDOFF_NOTE_MAX = 600;
export declare const REFLECTION_MAX = 600;
/** The accepted result shape (documentation + tests). `resolved` is gone on
 *  purpose: the extractor was never offered memory ids, so any id it returned
 *  could only have come from injected text — and it hid that memory from
 *  recall in every project (finding F1). */
export declare const ExtractionResultSchema: import("@sinclair/typebox").TObject<{
    causal: import("@sinclair/typebox").TOptional<import("@sinclair/typebox").TArray<import("@sinclair/typebox").TObject<{
        triggerText: import("@sinclair/typebox").TString;
        outcomeText: import("@sinclair/typebox").TString;
        chainType: import("@sinclair/typebox").TString;
        success: import("@sinclair/typebox").TBoolean;
        confidence: import("@sinclair/typebox").TNumber;
        description: import("@sinclair/typebox").TOptional<import("@sinclair/typebox").TString>;
    }>>>;
    monologue: import("@sinclair/typebox").TOptional<import("@sinclair/typebox").TArray<import("@sinclair/typebox").TObject<{
        category: import("@sinclair/typebox").TString;
        content: import("@sinclair/typebox").TString;
    }>>>;
    concepts: import("@sinclair/typebox").TOptional<import("@sinclair/typebox").TArray<import("@sinclair/typebox").TObject<{
        name: import("@sinclair/typebox").TString;
        content: import("@sinclair/typebox").TString;
        category: import("@sinclair/typebox").TOptional<import("@sinclair/typebox").TString>;
        importance: import("@sinclair/typebox").TOptional<import("@sinclair/typebox").TNumber>;
        searchTerms: import("@sinclair/typebox").TOptional<import("@sinclair/typebox").TArray<import("@sinclair/typebox").TString>>;
    }>>>;
    corrections: import("@sinclair/typebox").TOptional<import("@sinclair/typebox").TArray<import("@sinclair/typebox").TObject<{
        original: import("@sinclair/typebox").TString;
        correction: import("@sinclair/typebox").TString;
        context: import("@sinclair/typebox").TOptional<import("@sinclair/typebox").TString>;
        user_turn: import("@sinclair/typebox").TInteger;
        user_quote: import("@sinclair/typebox").TString;
    }>>>;
    preferences: import("@sinclair/typebox").TOptional<import("@sinclair/typebox").TArray<import("@sinclair/typebox").TObject<{
        preference: import("@sinclair/typebox").TString;
        evidence: import("@sinclair/typebox").TOptional<import("@sinclair/typebox").TString>;
        user_turn: import("@sinclair/typebox").TInteger;
        user_quote: import("@sinclair/typebox").TString;
    }>>>;
    artifacts: import("@sinclair/typebox").TOptional<import("@sinclair/typebox").TArray<import("@sinclair/typebox").TObject<{
        path: import("@sinclair/typebox").TString;
        action: import("@sinclair/typebox").TOptional<import("@sinclair/typebox").TString>;
        summary: import("@sinclair/typebox").TOptional<import("@sinclair/typebox").TString>;
    }>>>;
    decisions: import("@sinclair/typebox").TOptional<import("@sinclair/typebox").TArray<import("@sinclair/typebox").TObject<{
        decision: import("@sinclair/typebox").TString;
        rationale: import("@sinclair/typebox").TOptional<import("@sinclair/typebox").TString>;
        alternatives_considered: import("@sinclair/typebox").TOptional<import("@sinclair/typebox").TString>;
    }>>>;
    skills: import("@sinclair/typebox").TOptional<import("@sinclair/typebox").TArray<import("@sinclair/typebox").TObject<{
        name: import("@sinclair/typebox").TString;
        steps: import("@sinclair/typebox").TArray<import("@sinclair/typebox").TString>;
        trigger_context: import("@sinclair/typebox").TOptional<import("@sinclair/typebox").TString>;
    }>>>;
    handoff_note: import("@sinclair/typebox").TOptional<import("@sinclair/typebox").TString>;
    reflection: import("@sinclair/typebox").TOptional<import("@sinclair/typebox").TString>;
    rules_compliance: import("@sinclair/typebox").TOptional<import("@sinclair/typebox").TNumber>;
}>;
export interface ValidationResult {
    /** Only the entries and scalars that passed validation; unknown keys removed. */
    data: Record<string, unknown>;
    /** Human-readable reasons, for the log. */
    errors: string[];
    /** Entries/scalars discarded as invalid or over a count cap. */
    dropped: number;
    /** Top-level keys that are not part of the schema (dropped). */
    unknownKeys: string[];
    /** True when the input was not an object at all (nothing is usable). */
    notObject: boolean;
}
/**
 * Fail-closed, per-field validation of an extraction result. Each known array
 * keeps only the entries that pass their schema (up to the count cap); valid
 * scalars are kept; handoff_note / reflection are truncated to their caps;
 * unknown keys are dropped. Never throws — callers decide what a non-object
 * means (`notObject`).
 */
export declare function validateExtraction(raw: unknown): ValidationResult;
