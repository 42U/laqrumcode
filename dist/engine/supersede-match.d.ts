/**
 * Which stored rows does a correction's `old_text` actually refer to?
 *
 * Until 0.9.2 the answer was "any concept or memory whose embedding is within
 * cosine 0.70 of old_text". That is not a usable identity test on a real
 * graph. Measured on the founder's install (21,000 rows, BGE-M3): unrelated
 * pairs sit around 0.40 with a tail past 0.65, so for a long technical
 * old_text about 80 unrelated rows clear 0.70 — while the row the text was
 * copied from can score 0.5–0.8, because a memory is embedded from its whole
 * body and an excerpt is not the body. In a 450-case replay the old rule
 * demoted an unrelated row in 61% of calls and missed the real target in 43%.
 * (2026-12-02: one call superseded a founder correction about model serving
 * and a LoRA concept alongside its target.)
 *
 * What does separate them is the words. The row a correction is about shares
 * nearly all of old_text's distinctive tokens; an unrelated row shares almost
 * none (median 3%, 95th percentile 14% in the replay). So text matching now
 * requires lexical overlap, with cosine demoted to a sanity floor, and the
 * dependable way to name a target is its record id (`old_id`).
 *
 * This module is pure: candidates in, decision out.
 */
/** Most rows one correction may supersede. */
export declare const SUPERSEDE_MAX_TARGETS = 3;
/** Share of old_text's distinctive tokens a row must contain. */
export declare const SUPERSEDE_MIN_CONTAINMENT = 0.8;
/** Sanity floor on cosine: shared words in an otherwise unrelated row. */
export declare const SUPERSEDE_MIN_COSINE = 0.5;
/** Below this many distinctive tokens, old_text is too generic to match on
 *  containment alone; the row must also be mostly covered BY old_text. */
export declare const SUPERSEDE_MIN_OLD_TOKENS = 8;
/** Coverage (share of the row's tokens found in old_text) a short old_text needs. */
export declare const SUPERSEDE_SHORT_MIN_COVERAGE = 0.8;
/** A short old_text still needs this many distinctive tokens to match at all. */
export declare const SUPERSEDE_ABS_MIN_OLD_TOKENS = 3;
/** Long-body guard (2026-06-09, memory:ety7rj662y98liipw70c): a row more than
 *  this many times longer than old_text is probably a document that MENTIONS
 *  the belief. It is a target only if old_text covers a real share of it, or
 *  the embeddings agree at the strict bar. */
export declare const SUPERSEDE_LONG_BODY_RATIO = 4;
export declare const SUPERSEDE_LONG_BODY_MIN_COVERAGE = 0.25;
export declare const SUPERSEDE_LONG_BODY_STRICT_COSINE = 0.85;
/** Near misses returned so the caller can re-issue the call with `old_id`. */
export declare const SUPERSEDE_NEAR_MISS_MAX = 5;
/** How much of a candidate row is read and tokenized. A row longer than this
 *  is never a target of text matching (old_text is at most 2,000 characters,
 *  so such a row is not a restatement of it); it is reported instead. */
export declare const SUPERSEDE_CANDIDATE_MAX_CHARS = 16000;
/** Stands in for the id of another project's row in skip reports. */
export declare const SUPERSEDE_OTHER_PROJECT_ROW = "(a row of another project)";
/** Skip reason for an id that does not exist OR belongs to another project:
 *  one answer for both, so it is not an existence check on foreign ids. */
export declare const SUPERSEDE_NOT_FOUND_HERE = "not found among the rows this session can change";
export declare function distinctiveTokens(text: string): Set<string>;
export interface LexicalOverlap {
    /** Share of old_text's tokens present in the row (0–1). */
    containment: number;
    /** Share of the row's tokens present in old_text (0–1). */
    coverage: number;
}
export declare function lexicalOverlap(oldTokens: ReadonlySet<string>, rowTokens: ReadonlySet<string>): LexicalOverlap;
export interface SupersedeCandidate {
    id: string;
    kind: "concept" | "memory";
    /** Cosine similarity of the row's embedding to old_text's. */
    score: number;
    content: string;
    /** Length of the stored row when `content` is only its first
     *  SUPERSEDE_CANDIDATE_MAX_CHARS characters. */
    fullLength?: number;
    /** Project relation to the correcting session: same project, unscoped
     *  (visible everywhere), or another project's row. */
    scope: "same" | "legacy" | "other";
    stability?: number;
    /** True for a correction memory (the supersede tool's, the extractor's or a
     *  recorded finding): it typically QUOTES the belief it refutes — the
     *  tool's own always does ("(replaces: …)") — so it contains the words
     *  without being the stale row. */
    isCorrection?: boolean;
}
export interface SupersedeSkip {
    id: string;
    kind: "concept" | "memory";
    score: number;
    reason: string;
}
export interface SupersedeNearMiss {
    id: string;
    kind: "concept" | "memory";
    score: number;
    containment: number;
    content: string;
}
export interface SupersedeSelection {
    chosen: SupersedeCandidate[];
    skipped: SupersedeSkip[];
    /** Best non-chosen same-project/unscoped rows, for a follow-up by id. */
    nearMisses: SupersedeNearMiss[];
    /** Set when old_text itself is too generic to match by text. */
    oldTextTooShort: boolean;
}
/**
 * Decide which candidates a text-addressed correction supersedes.
 *
 *  1. Rows whose content IS old_text (trimmed, case-insensitive) are the
 *     target, and nothing else is.
 *  2. Otherwise a row qualifies only if it contains ≥ 80% of old_text's
 *     distinctive tokens and clears the cosine sanity floor; a row much longer
 *     than old_text must also be meaningfully covered by it (or agree at the
 *     strict cosine bar); a short old_text must cover the row almost entirely.
 *  3. Another project's rows are never targets by text, and neither is a
 *     correction memory that merely QUOTES old_text in order to refute it
 *     (one whose whole content is old_text is an exact match, rule 1). Both
 *     are reported.
 *
 * Known limit: a row that quotes the old belief to refute it without being
 * stored as a correction (a handoff note, say) contains the words too. The
 * response previews every superseded row for that reason, and
 * restore_superseded undoes a wrong one.
 *  4. At most SUPERSEDE_MAX_TARGETS, best overlap first.
 */
export declare function selectSupersedeTargets(oldText: string, candidates: readonly SupersedeCandidate[], opts?: {
    exactOnly?: boolean;
}): SupersedeSelection;
/**
 * Up to `max` search terms for the lexical candidate query, longest first
 * (long words are the rare ones).
 *
 * The terms must be the tokens the full-text index holds. Its analyzer
 * (schema.surql `fts_analyzer`) splits on blanks, punctuation, character-class
 * changes and camelCase BEFORE lowercasing, so `selectSupersedeTargets` is
 * indexed as select / supersed / target (stemmed) and `qwen36` as qwen / 36, while an
 * acronym run stays whole (`HTTPServer` → httpserver). The same splits are
 * applied here, on the original casing — a lowercased identifier sent whole
 * would match nothing (probed on SurrealDB 3.1.4 with `search::analyze`).
 */
export declare function supersedeSearchTerms(oldText: string, max?: number): string[];
