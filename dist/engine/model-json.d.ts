/**
 * The JSON value a model wrote, out of whatever it wrapped it in.
 *
 * Extractors answer with JSON, but not always bare: a code fence, a sentence
 * before it, a remark after it. Every reader of a model's `results` string —
 * the commit path of each work type, the soul validators, and the write
 * guard that must see the same identifiers the commit path will act on
 * (review 2026-12 N4) — goes through this ONE function, so what the guard
 * checks is exactly what is committed.
 *
 * Index-based only. The regexes this replaces (`/\{[\s\S]*\}/`,
 * `/\[[\s\S]*\]/`, `/\{[\s\S]*?\}/`) are quadratic on a long run of openers
 * with no closer: 40K "{" took 0.77 s, about 8 minutes at the 1 MB argument
 * cap, on the shared daemon's event loop (review N2). Each step here is one
 * indexOf/lastIndexOf plus at most one JSON.parse: linear.
 */
/** Longest `results` string a commit accepts. Larger is rejected (retryable)
 *  before any parsing: the largest honest result is well under 100 KB. */
export declare const MODEL_RESULTS_MAX_CHARS: number;
/**
 * Parse model output as JSON, tolerantly. In order:
 *   1. the whole (trimmed) text;
 *   2. the content of its first ``` code fence;
 *   3. the span from the first "{" to the last "}" and from the first "[" to
 *      the last "]" — the one whose opener comes first is tried first (it is
 *      the outer value), then the other.
 * The first step that yields an object or array wins. A bare JSON scalar
 * (`null`, `42`, a quoted string) is returned only when no step finds
 * structure. `{ ok: false }` when nothing parses.
 */
export declare function extractModelJson(text: string): {
    ok: true;
    value: unknown;
} | {
    ok: false;
};
/** extractModelJson, keeping only a plain JSON object (not an array). An
 *  object value passed in (the tool may receive results already parsed) is
 *  returned as is. */
export declare function extractModelJsonObject(results: unknown): Record<string, unknown> | null;
