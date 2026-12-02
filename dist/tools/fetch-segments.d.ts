/**
 * Segmented delivery of large fetch_pending_work results.
 *
 * Claude Code shows an MCP tool result inline only up to a size limit. Measured
 * with the real CLI (2.1.333): a 48,000-character result is shown inline, a
 * 60,000-character one is replaced by "saved to a file". The limit is NOT
 * raised by MAX_MCP_OUTPUT_TOKENS (the drain already sets that to 400000). The
 * background extractor runs with no file tools on purpose (it reads untrusted
 * transcripts), so an item whose fetch result is over the limit could not be
 * read at all: the child exited 0 without committing, and the item burned its
 * attempts. Both observed cases were real work: a soul_consolidate migration
 * (73.8 KB) and an ordinary coalesced_extraction (64 KB; active_rules up to
 * 60,000 chars plus the transcript budget can reach ~70K+).
 *
 * The fix: a fetch result is never larger than FETCH_SEGMENT_MAX_CHARS. When
 * the payload fits, the result is exactly what it always was (one text block of
 * compact JSON). When it does not, the payload is serialized pretty-printed and
 * delivered in N segments: each result is a short header written by this tool
 * plus one contiguous slice of that text, sent as its own raw-text content
 * block (no JSON re-escaping inflates it). The slices of segments 1..N
 * concatenated reproduce the serialized payload exactly.
 *
 * This module is pure (rendering) plus a small bounded in-memory store for the
 * in-session path (a session's most recently fetched segmented item, so
 * `segment: k` can return slice k without claiming anything).
 */
/** Inline budget for the TOTAL text of one fetch_pending_work result (all
 *  content blocks together). Measured safe value is 48,000 characters (CLI
 *  2.1.333); 36,000 keeps clear headroom for whatever the CLI counts that we
 *  do not (wrapping, a future lower limit). */
export declare const FETCH_SEGMENT_MAX_CHARS = 36000;
/** Clamp for the LAQRUMCODE_FETCH_SEGMENT_CHARS override. The ceiling stays
 *  under the measured 48,000 inline limit. */
export declare const FETCH_SEGMENT_MIN_CHARS = 8000;
export declare const FETCH_SEGMENT_CEILING_CHARS = 44000;
/** Highest segment number accepted as an argument (a 74K payload needs 3;
 *  even at the 8,000 floor a 1 MB payload needs ~140). */
export declare const FETCH_SEGMENT_ARG_MAX = 10000;
/** Pure: the inline budget, LAQRUMCODE_FETCH_SEGMENT_CHARS clamped to
 *  [FETCH_SEGMENT_MIN_CHARS, FETCH_SEGMENT_CEILING_CHARS]. */
export declare function resolveFetchSegmentMaxChars(env?: NodeJS.ProcessEnv): number;
export type TextBlock = {
    type: "text";
    text: string;
};
export type FetchResult = {
    content: TextBlock[];
};
/** Parse the optional `segment` argument (1-based). Accepts an integer, or a
 *  string of digits (models sometimes quote numbers). */
export declare function parseSegmentArg(v: unknown): {
    ok: true;
    segment: number | undefined;
} | {
    ok: false;
    error: string;
};
/** Error result for a bad segment request. Never thrown: the extractor reads
 *  it and can correct the call. */
export declare function segmentErrorResult(error: string): FetchResult;
/** The plain-text header that precedes slice k of N. */
export declare function segmentHeader(workId: string, workType: string, k: number, n: number): string;
/** Pure: cut `text` into contiguous slices of at most `max` UTF-16 units,
 *  preferring to end each slice just after a newline. A newline is used only
 *  when it keeps the slice at least half full: a huge single-line value (a
 *  JSON string holds its line breaks as "\\n") would otherwise leave a
 *  near-empty slice before it and cost an extra segment. A line longer than
 *  that is cut mid-line, never between the two halves of a surrogate pair.
 *  concat(slices) === text always. */
export declare function sliceText(text: string, max: number): string[];
export interface SegmentPlan {
    workId: string;
    workType: string;
    /** The exact text the slices concatenate to. */
    full: string;
    slices: string[];
}
/** Pure: plan the segments of `full` so that header + slice <= budget for
 *  every segment. The header's length depends on the digits of N, so the
 *  reserve is computed for the widest N of each digit count and re-planned
 *  if N needs more digits. */
export declare function planSegments(workId: string, workType: string, full: string, budget: number): SegmentPlan;
/** The tool result for segment k (1-based) of a plan, or null when k is out
 *  of range. */
export declare function renderSegment(plan: SegmentPlan, k: number): FetchResult | null;
export declare function outOfRangeError(workId: string, k: number, n: number): string;
/**
 * Pure: the fetch result for `payload`.
 *
 * Fits the budget -> exactly `{content: [{type: "text", text: JSON.stringify(payload)}]}`,
 * the pre-segmentation shape, byte for byte. Otherwise the payload is
 * serialized with JSON.stringify(payload, null, 1) (pretty-printed, so the
 * slices can end at line breaks; JSON.parse of the concatenation equals the
 * payload) and planned into segments.
 */
export declare function planFetchPayload(payload: Record<string, unknown>, budget?: number): {
    whole: FetchResult;
} | {
    plan: SegmentPlan;
};
/** The daemon log line written whenever a fetch result is segmented, so a
 *  large item is visible at fetch time (it used to fail silently). */
export declare function logSegmented(plan: SegmentPlan, budget: number, who: string): void;
/** How long an in-session segmented item stays continuable. Twice the
 *  10-minute stale-recovery window; after that the claim is gone anyway. */
export declare const SESSION_SEGMENT_TTL_MS: number;
/** Most sessions with a continuable segmented item at once (~75 KB each). */
export declare const SESSION_SEGMENT_CAP = 16;
export declare function rememberSessionSegments(sessionId: string, plan: SegmentPlan, now?: number): void;
export declare function sessionSegmentPlan(sessionId: string, now?: number): SegmentPlan | null;
/** Drop the session's entry (on commit: only when it is for `workId`, if given). */
export declare function forgetSessionSegments(sessionId: string, workId?: string): void;
export declare function sessionSegmentCount(): number;
/** Test hook. @internal */
export declare function _resetSessionSegmentsForTest(): void;
