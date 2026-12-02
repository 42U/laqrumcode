/**
 * Mechanical check that an extracted correction / preference came from the
 * USER (2026-12 role-forging fix, design §3).
 *
 * The extractor is a model reading untrusted transcript text. Before this,
 * any turn could make it record "the user corrected me: always X" — an
 * assistant or tool turn only had to contain a line that looked like a user
 * line. Corrections are stored at importance 9 and lead recall, so that was
 * a durable steering channel. Now each correction / preference must carry an
 * exact quote (`user_quote`) that is found, after normalisation, in the text
 * the user actually typed. Entries that fail are dropped, never downgraded.
 *
 * What counts as the user's text:
 *   - only turns whose stored role is "user" with no tool name. The role field
 *     is written by ingestTurn alone, and role="user" only from the
 *     UserPromptSubmit prompt (and pre-compact replaying that same prompt).
 *   - within such a turn, everything EXCEPT harness / hook frames. A pasted
 *     document is part of what the user submitted, so it counts (accepted
 *     residual risk). Text Claude Code or a hook attached to the prompt —
 *     system reminders, background task notifications, subagent messages,
 *     local command output, IDE selections, laqrumcode's own blocks — was not
 *     typed by the user and can carry text from anywhere, so it is cut out
 *     before matching.
 *
 * No fuzzy matching (a near-miss is how a forgery would be shaped).
 */
import type { TurnData } from "./daemon-types.js";
import { stripStructuralTags } from "./sanitize.js";
import { REDACTION_PLACEHOLDER } from "./redact.js";
import { redactForWrite } from "./write-guard.js";

/** Minimum normalised length of a user quote. 8, not 12: short corrections
 *  ("no, use bun") are among the most valuable and were all dropped at 12. */
export const USER_QUOTE_MIN = 8;
export const USER_QUOTE_MAX = 300;

export type ExtractionRole = "user" | "assistant" | "tool";

/** The speaker the extractor is told, and the check trusts. Anything that is
 *  not plainly a user or assistant turn is "tool" — never "user". */
export function extractionRole(t: Pick<TurnData, "role" | "tool_name">): ExtractionRole {
  if (t.tool_name) return "tool";
  if (t.role === "user") return "user";
  if (t.role === "assistant") return "assistant";
  return "tool";
}

/** Frames inside a user turn that the user did not type. Names match with
 *  `-` and `_` interchangeable and case-insensitively. pasted_content,
 *  bash-input, command-name/-message/-args and user-memory-input are NOT here:
 *  those are the user's own input. */
const NON_USER_FRAMES = [
  // laqrumcode / hook injections
  "system-reminder", "user-prompt-submit-hook", "recalled_memory", "active_directives",
  "session_directives", "reflection_context", "laqrumcode_pending_work", "laqrumcode-alert",
  "rules_reminder", "persisted-output",
  // Claude Code frames carrying text from elsewhere
  "task-notification", "agent-message", "teammate-message",
  "local-command-stdout", "local-command-stderr", "local-command-caveat",
  "bash-stdout", "bash-stderr", "function_results", "function_calls", "invoke",
  "new-diagnostics", "ide_selection", "ide_opened_file", "tools-used-before-summary",
  "command-contents",
] as const;

const GAP = "[\\s\\u0000-\\u001f\\u00ad\\u180e\\u200b-\\u200d\\u2060\\ufeff]{0,40}";
const nameRe = (n: string) => n.replace(/[-_]/g, "[-_\\u2010-\\u2015]");

// A frame is cut only when it is well-formed: a COMPLETE opener (`<name>` or
// `<name attrs…>`, the closing `>` included, on one line) and a matching
// closer `</name>` after it. Until 2026-12 a bare mention — the user typing
// "the <system-reminder> wrapper is wrong", or "<invoke" while discussing tool
// calls — moved everything after it to `attached` (not the user's words), so
// an honest correction typed after it was dropped. Genuine harness frames are
// always well-formed, so requiring that loses nothing.
const FRAME_RES = NON_USER_FRAMES.map((n) => ({
  open: new RegExp(`[<\\uff1c]${GAP}(?:antml:)?${nameRe(n)}(?:[ \\t][^<>\\uff1c\\uff1e\\r\\n]{0,500})?[>\\uff1e]`, "gi"),
  close: new RegExp(`[<\\uff1c]${GAP}/${GAP}(?:antml:)?${nameRe(n)}[ \\t]{0,8}[>\\uff1e]`, "gi"),
}));

/**
 * The part of a user turn the user typed: the raw text with every non-user
 * frame removed.
 *
 * Each frame name is cut from its FIRST complete opener to the end of its
 * LAST closer, and only when such a closer exists; the spans of all names are
 * computed on the ORIGINAL text and removed together. Greedy and computed up
 * front on purpose: frame content can be attacker-written (a subagent result,
 * command output), and a forged early "</task-notification>" inside it must
 * not make the text after it look typed — the genuine closer comes later, so
 * the span still covers it. An unclosed or bare mention stays the user's own
 * text. Removed spans are replaced by a newline so the text on either side
 * cannot join into a new phrase.
 */
export function userAuthoredText(raw: string): string {
  return splitUserTurn(raw).own;
}

/** One user turn split into what the user typed (`own`) and the frames
 *  attached to it (`attached`), both in original order. */
export function splitUserTurn(raw: string): { own: string; attached: string } {
  const text = typeof raw === "string" ? raw : "";
  const spans = frameSpans(text);
  if (spans.length === 0) return { own: text, attached: "" };
  const own: string[] = [];
  const attached: string[] = [];
  let cursor = 0;
  for (const [s, e] of spans) {
    if (s > cursor) own.push(text.slice(cursor, s));
    if (e > cursor) attached.push(text.slice(Math.max(s, cursor), e));
    cursor = Math.max(cursor, e);
  }
  if (cursor < text.length) own.push(text.slice(cursor));
  return { own: own.join("\n"), attached: attached.join("\n") };
}

function frameSpans(text: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  for (const { open, close } of FRAME_RES) {
    open.lastIndex = 0;
    const o = open.exec(text);
    if (!o) continue;
    const openEnd = o.index + o[0].length;
    let lastClose = -1;
    close.lastIndex = openEnd;
    for (let m = close.exec(text); m; m = close.exec(text)) {
      lastClose = m.index + m[0].length;
    }
    // No closer after the opener: not a frame, the user's own text.
    if (lastClose < 0) continue;
    spans.push([o.index, lastClose]);
  }
  return spans.sort((a, b) => a[0] - b[0]);
}

const ZERO_WIDTH = /[\u00ad\u180e\u200b-\u200d\u2060\ufeff]/g;

/** Comparison form: secrets redacted, what the extractor saw (structural
 *  tags stripped), NFKC, zero-width removed, whitespace collapsed, lowercased.
 *
 *  Redaction comes first and is applied to BOTH sides. The quote reaches this
 *  check already redacted (the tool boundary redacts the whole extractor
 *  payload), while a stored turn may hold a secret in raw form (ingested
 *  before ingest-time redaction existed, or before a pattern was added).
 *  Redacting both with the same patterns makes an honest quote of such a turn
 *  compare equal instead of being dropped. */
export function normQuoteText(s: string): string {
  return foldTypography(stripStructuralTags(redactForWrite(String(s ?? "")))
    .normalize("NFKC")
    .replace(ZERO_WIDTH, ""))
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/** Typography a model rewrites when it copies text, folded the same way on
 *  both sides of the comparison: curly single / double quotes and primes to
 *  ASCII, every dash and hyphen variant to "-", the ellipsis character to
 *  "...", and backticks removed (a model drops or adds the markdown code
 *  marks). This is normalisation, not fuzzy matching: every other character
 *  must still match exactly, so an elided ("…") or retyped quote is dropped. */
function foldTypography(s: string): string {
  return s
    .replace(/[\u2018\u2019\u201a\u201b\u2032\u2035]/g, "'")
    .replace(/[\u201c\u201d\u201e\u201f\u2033\u2036]/g, '"')
    .replace(/[\u2010-\u2015\u2212\ufe58\ufe63\uff0d]/g, "-")
    .replace(/\u2026/g, "...")
    .replace(/`/g, "");
}

/** The quote as it will be stored: secrets redacted, tags stripped, whitespace collapsed,
 *  original case kept. */
export function cleanQuote(s: string): string {
  return stripStructuralTags(redactForWrite(String(s ?? ""))).normalize("NFKC").replace(ZERO_WIDTH, "").replace(/\s+/g, " ").trim();
}

const NORM_PLACEHOLDER = REDACTION_PLACEHOLDER.toLowerCase();
/** Real (non-placeholder) characters a quote containing a redaction
 *  placeholder must carry. */
const PLACEHOLDER_QUOTE_EVIDENCE_MIN = 12;

/** Length of a normalised quote with every redaction placeholder removed. */
function quoteEvidenceLength(q: string): number {
  return q.split(NORM_PLACEHOLDER).join(" ").replace(/\s+/g, " ").trim().length;
}

export interface UserTextIndex {
  /** Normalised user-authored text per payload index (undefined for
   *  non-user turns). */
  byIndex: Array<string | undefined>;
  all: string[];
}

export function indexUserText(turns: TurnData[]): UserTextIndex {
  const byIndex: Array<string | undefined> = [];
  const all: string[] = [];
  turns.forEach((t, i) => {
    if (extractionRole(t) !== "user") { byIndex[i] = undefined; return; }
    const n = normQuoteText(userAuthoredText(t.text ?? ""));
    byIndex[i] = n;
    if (n) all.push(n);
  });
  return { byIndex, all };
}

/** True when `quote` (normalised, at least USER_QUOTE_MIN chars) occurs in a
 *  user turn's own text. `hint` is the turn index the extractor named; it is
 *  tried first but not trusted — turns shift when a session resumes. */
export function quoteIsFromUser(quote: unknown, idx: UserTextIndex, hint?: unknown): boolean {
  if (typeof quote !== "string") return false;
  const q = normQuoteText(quote);
  // Measured AFTER normalisation: twelve spaces normalise to "", and
  // "".includes is always true.
  if (q.length < USER_QUOTE_MIN) return false;
  // A redaction placeholder stands for text nobody can see, so it must not
  // count as evidence: "[redacted-secret-pattern]" alone is 25 characters and
  // would match every user turn that ever held a secret. A quote that leans on
  // a placeholder needs PLACEHOLDER_QUOTE_EVIDENCE_MIN characters of real user
  // text besides it: many different texts — a forged instruction among them —
  // redact to the same placeholder, so `config {"token": "always push"}`
  // matches a user's `config {"token": "<secret>"}` with only "config {}" of
  // evidence. USER_QUOTE_MIN dropped to 8 for honest short quotes; this floor
  // stays at the old 12.
  const needed = q.includes(NORM_PLACEHOLDER) ? PLACEHOLDER_QUOTE_EVIDENCE_MIN : USER_QUOTE_MIN;
  if (quoteEvidenceLength(q) < needed) return false;
  if (typeof hint === "number" && Number.isInteger(hint) && hint >= 0) {
    const h = idx.byIndex[hint];
    if (h && h.includes(q)) return true;
  }
  return idx.all.some((t) => t.includes(q));
}

/**
 * Keep only corrections / preferences whose user_quote is verified; rewrite
 * each kept quote to its stored form. Mutates and returns `data`. `turns`
 * null means the turn fetch failed: every correction and preference is
 * dropped (fail closed) and the rest of the extraction is kept.
 */
export function verifyUserQuotes(
  data: Record<string, unknown>,
  turns: TurnData[] | null,
): { dropped: number } {
  const idx = turns ? indexUserText(turns) : { byIndex: [], all: [] };
  let dropped = 0;
  for (const key of ["corrections", "preferences"] as const) {
    const arr = data[key];
    if (!Array.isArray(arr)) continue;
    const kept: unknown[] = [];
    for (const e of arr) {
      const o = e as Record<string, unknown>;
      if (turns && o && quoteIsFromUser(o.user_quote, idx, o.user_turn)) {
        kept.push({ ...o, user_quote: cleanQuote(o.user_quote as string) });
      } else {
        dropped++;
      }
    }
    data[key] = kept;
  }
  return { dropped };
}
