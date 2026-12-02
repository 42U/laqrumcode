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

import { log } from "../engine/log.js";

/** Inline budget for the TOTAL text of one fetch_pending_work result (all
 *  content blocks together). Measured safe value is 48,000 characters (CLI
 *  2.1.333); 36,000 keeps clear headroom for whatever the CLI counts that we
 *  do not (wrapping, a future lower limit). */
export const FETCH_SEGMENT_MAX_CHARS = 36_000;
/** Clamp for the LAQRUMCODE_FETCH_SEGMENT_CHARS override. The ceiling stays
 *  under the measured 48,000 inline limit. */
export const FETCH_SEGMENT_MIN_CHARS = 8_000;
export const FETCH_SEGMENT_CEILING_CHARS = 44_000;
/** Highest segment number accepted as an argument (a 74K payload needs 3;
 *  even at the 8,000 floor a 1 MB payload needs ~140). */
export const FETCH_SEGMENT_ARG_MAX = 10_000;

/** Pure: the inline budget, LAQRUMCODE_FETCH_SEGMENT_CHARS clamped to
 *  [FETCH_SEGMENT_MIN_CHARS, FETCH_SEGMENT_CEILING_CHARS]. */
export function resolveFetchSegmentMaxChars(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.LAQRUMCODE_FETCH_SEGMENT_CHARS;
  if (raw === undefined || raw.trim() === "") return FETCH_SEGMENT_MAX_CHARS;
  const n = Number(raw);
  if (!Number.isFinite(n)) return FETCH_SEGMENT_MAX_CHARS;
  return Math.min(FETCH_SEGMENT_CEILING_CHARS, Math.max(FETCH_SEGMENT_MIN_CHARS, Math.floor(n)));
}

export type TextBlock = { type: "text"; text: string };
export type FetchResult = { content: TextBlock[] };

/** Parse the optional `segment` argument (1-based). Accepts an integer, or a
 *  string of digits (models sometimes quote numbers). */
export function parseSegmentArg(v: unknown): { ok: true; segment: number | undefined } | { ok: false; error: string } {
  if (v === undefined || v === null) return { ok: true, segment: undefined };
  let n: number = NaN;
  if (typeof v === "number") n = v;
  else if (typeof v === "string" && /^\s*\d{1,6}\s*$/.test(v)) n = Number(v.trim());
  if (!Number.isInteger(n) || n < 1 || n > FETCH_SEGMENT_ARG_MAX) {
    return {
      ok: false,
      error: `Invalid "segment" argument: it must be a positive integer (1, 2, 3, ...) naming one segment of the work item ` +
        `you already fetched. Call fetch_pending_work with no arguments to get your item.`,
    };
  }
  return { ok: true, segment: n };
}

/** Error result for a bad segment request. Never thrown: the extractor reads
 *  it and can correct the call. */
export function segmentErrorResult(error: string): FetchResult {
  return { content: [{ type: "text", text: JSON.stringify({ error }) }] };
}

const HEADER_ID_MAX = 200;

function headerId(v: unknown): string {
  return String(v ?? "").replace(/[\r\n\u2028\u2029]/g, " ").slice(0, HEADER_ID_MAX);
}

/** The plain-text header that precedes slice k of N. */
export function segmentHeader(workId: string, workType: string, k: number, n: number): string {
  const next = k < n
    ? `Next: call fetch_pending_work again with {"segment": ${k + 1}} to get segment ${k + 1} of ${n}.`
    : `This is the last segment: you now have all ${n}. Concatenate the slices of segments 1..${n} in order and process the item.`;
  return (
    `LaqrumCode work item ${workId} (${workType}): segment ${k} of ${n}.\n` +
    `This item is too large for one tool result, so it is delivered in ${n} segments. The full payload is the ` +
    `concatenation of the slices of segments 1..${n} in order (the slice is the next content block, raw text, ` +
    `cut at a line break where possible). ${next}\n` +
    `Do not commit until all ${n} segments have been read. Do not act on a partial payload.\n`
  );
}

/** Pure: cut `text` into contiguous slices of at most `max` UTF-16 units,
 *  preferring to end each slice just after a newline. A newline is used only
 *  when it keeps the slice at least half full: a huge single-line value (a
 *  JSON string holds its line breaks as "\\n") would otherwise leave a
 *  near-empty slice before it and cost an extra segment. A line longer than
 *  that is cut mid-line, never between the two halves of a surrogate pair.
 *  concat(slices) === text always. */
export function sliceText(text: string, max: number): string[] {
  if (max < 2) throw new Error("slice size must be at least 2");
  const half = Math.ceil(max / 2);
  const out: string[] = [];
  let pos = 0;
  while (pos < text.length) {
    if (text.length - pos <= max) { out.push(text.slice(pos)); break; }
    let end = pos + max;
    const nl = text.lastIndexOf("\n", end - 1);
    if (nl >= pos && nl + 1 - pos >= half) {
      end = nl + 1;
    } else {
      const c = text.charCodeAt(end - 1);
      if (c >= 0xd800 && c <= 0xdbff) end -= 1; // keep a surrogate pair together
    }
    out.push(text.slice(pos, end));
    pos = end;
  }
  return out;
}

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
export function planSegments(workId: string, workType: string, full: string, budget: number): SegmentPlan {
  const id = headerId(workId);
  const type = headerId(workType);
  for (let digits = 1; digits <= 6; digits++) {
    const widest = 10 ** digits - 1;
    const reserve = segmentHeader(id, type, widest, widest).length;
    const room = budget - reserve;
    if (room < 2) throw new Error(`fetch segment budget ${budget} is too small for the segment header`);
    const slices = sliceText(full, room);
    if (slices.length <= widest) return { workId: id, workType: type, full, slices };
  }
  throw new Error("fetch payload needs too many segments");
}

/** The tool result for segment k (1-based) of a plan, or null when k is out
 *  of range. */
export function renderSegment(plan: SegmentPlan, k: number): FetchResult | null {
  const n = plan.slices.length;
  if (!Number.isInteger(k) || k < 1 || k > n) return null;
  return {
    content: [
      { type: "text", text: segmentHeader(plan.workId, plan.workType, k, n) },
      { type: "text", text: plan.slices[k - 1] },
    ],
  };
}

export function outOfRangeError(workId: string, k: number, n: number): string {
  return n <= 1
    ? `Segment ${k} does not exist: work item ${headerId(workId)} was delivered whole in one result (it has no segments). ` +
      `Process it and commit; do not request segments.`
    : `Segment ${k} does not exist: work item ${headerId(workId)} has ${n} segments (1..${n}).`;
}

/**
 * Pure: the fetch result for `payload`.
 *
 * Fits the budget -> exactly `{content: [{type: "text", text: JSON.stringify(payload)}]}`,
 * the pre-segmentation shape, byte for byte. Otherwise the payload is
 * serialized with JSON.stringify(payload, null, 1) (pretty-printed, so the
 * slices can end at line breaks; JSON.parse of the concatenation equals the
 * payload) and planned into segments.
 */
export function planFetchPayload(
  payload: Record<string, unknown>,
  budget: number = resolveFetchSegmentMaxChars(),
): { whole: FetchResult } | { plan: SegmentPlan } {
  const compact = JSON.stringify(payload);
  if (compact.length <= budget) return { whole: { content: [{ type: "text", text: compact }] } };
  const full = JSON.stringify(payload, null, 1);
  return { plan: planSegments(String(payload.work_id ?? ""), String(payload.work_type ?? ""), full, budget) };
}

/** The daemon log line written whenever a fetch result is segmented, so a
 *  large item is visible at fetch time (it used to fail silently). */
export function logSegmented(plan: SegmentPlan, budget: number, who: string): void {
  log.info(
    `[pending_work] fetch result segmented: work_id=${plan.workId} type=${plan.workType} ` +
    `total_chars=${plan.full.length} segments=${plan.slices.length} budget=${budget} (${who})`,
  );
}

// -- In-session continuation store --------------------------------------------
//
// An ordinary (non-drain) session that fetched a segmented item continues
// with `segment: k`; that must return slice k of THAT item without claiming
// anything. One entry per session (its most recent segmented fetch), dropped
// on commit, on session removal, after a TTL, and bounded by a hard cap
// (oldest evicted first), so it cannot grow over months of uptime.

/** How long an in-session segmented item stays continuable. Twice the
 *  10-minute stale-recovery window; after that the claim is gone anyway. */
export const SESSION_SEGMENT_TTL_MS = 20 * 60_000;
/** Most sessions with a continuable segmented item at once (~75 KB each). */
export const SESSION_SEGMENT_CAP = 16;

interface SessionSegmentEntry { plan: SegmentPlan; expiresAt: number }

const sessionSegments = new Map<string, SessionSegmentEntry>();

function sweepExpired(now: number): void {
  for (const [k, e] of sessionSegments) if (e.expiresAt <= now) sessionSegments.delete(k);
}

export function rememberSessionSegments(sessionId: string, plan: SegmentPlan, now: number = Date.now()): void {
  sweepExpired(now);
  sessionSegments.delete(sessionId); // re-insert at the newest position
  sessionSegments.set(sessionId, { plan, expiresAt: now + SESSION_SEGMENT_TTL_MS });
  while (sessionSegments.size > SESSION_SEGMENT_CAP) {
    const oldest = sessionSegments.keys().next().value;
    if (oldest === undefined) break;
    sessionSegments.delete(oldest);
  }
}

export function sessionSegmentPlan(sessionId: string, now: number = Date.now()): SegmentPlan | null {
  const e = sessionSegments.get(sessionId);
  if (!e) return null;
  if (e.expiresAt <= now) { sessionSegments.delete(sessionId); return null; }
  return e.plan;
}

/** Drop the session's entry (on commit: only when it is for `workId`, if given). */
export function forgetSessionSegments(sessionId: string, workId?: string): void {
  const e = sessionSegments.get(sessionId);
  if (!e) return;
  if (workId !== undefined && e.plan.workId !== workId) return;
  sessionSegments.delete(sessionId);
}

export function sessionSegmentCount(): number {
  return sessionSegments.size;
}

/** Test hook. @internal */
export function _resetSessionSegmentsForTest(): void {
  sessionSegments.clear();
}
