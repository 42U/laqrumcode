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
export const MODEL_RESULTS_MAX_CHARS = 512 * 1024;

const FENCE = "```";

function tryParse(s: string): { ok: true; value: unknown } | { ok: false } {
  try { return { ok: true, value: JSON.parse(s) }; } catch { return { ok: false }; }
}

const structured = (v: unknown): boolean => v !== null && typeof v === "object";

/** The span from the first `open` to the last `close`, or null. */
function span(s: string, open: string, close: string): string | null {
  const i = s.indexOf(open);
  if (i < 0) return null;
  const j = s.lastIndexOf(close);
  return j > i ? s.slice(i, j + 1) : null;
}

/** The content of the first ``` fence (its info string, e.g. "json", is the
 *  rest of the opening line), or null when there is no closed fence. */
function firstFence(s: string): string | null {
  const open = s.indexOf(FENCE);
  if (open < 0) return null;
  const eol = s.indexOf("\n", open + FENCE.length);
  if (eol < 0) return null;
  const close = s.indexOf(FENCE, eol + 1);
  return close < 0 ? null : s.slice(eol + 1, close);
}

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
export function extractModelJson(text: string): { ok: true; value: unknown } | { ok: false } {
  const s = String(text).trim();
  const direct = tryParse(s);
  if (direct.ok && structured(direct.value)) return direct;
  const fenced = firstFence(s);
  if (fenced !== null) {
    const f = tryParse(fenced.trim());
    if (f.ok && structured(f.value)) return f;
  }
  const obj = span(s, "{", "}");
  const arr = span(s, "[", "]");
  const order = s.indexOf("[") >= 0 && (s.indexOf("{") < 0 || s.indexOf("[") < s.indexOf("{")) ? [arr, obj] : [obj, arr];
  for (const candidate of order) {
    if (candidate === null) continue;
    const p = tryParse(candidate);
    if (p.ok && structured(p.value)) return p;
  }
  return direct.ok ? direct : { ok: false };
}

/** extractModelJson, keeping only a plain JSON object (not an array). An
 *  object value passed in (the tool may receive results already parsed) is
 *  returned as is. */
export function extractModelJsonObject(results: unknown): Record<string, unknown> | null {
  if (results && typeof results === "object") return Array.isArray(results) ? null : results as Record<string, unknown>;
  if (typeof results !== "string") return null;
  const p = extractModelJson(results);
  return p.ok && structured(p.value) && !Array.isArray(p.value) ? p.value as Record<string, unknown> : null;
}
