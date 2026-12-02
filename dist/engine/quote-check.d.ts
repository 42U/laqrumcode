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
/** Minimum normalised length of a user quote. 8, not 12: short corrections
 *  ("no, use bun") are among the most valuable and were all dropped at 12. */
export declare const USER_QUOTE_MIN = 8;
export declare const USER_QUOTE_MAX = 300;
export type ExtractionRole = "user" | "assistant" | "tool";
/** The speaker the extractor is told, and the check trusts. Anything that is
 *  not plainly a user or assistant turn is "tool" — never "user". */
export declare function extractionRole(t: Pick<TurnData, "role" | "tool_name">): ExtractionRole;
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
export declare function userAuthoredText(raw: string): string;
/** One user turn split into what the user typed (`own`) and the frames
 *  attached to it (`attached`), both in original order. */
export declare function splitUserTurn(raw: string): {
    own: string;
    attached: string;
};
/** Comparison form: secrets redacted, what the extractor saw (structural
 *  tags stripped), NFKC, zero-width removed, whitespace collapsed, lowercased.
 *
 *  Redaction comes first and is applied to BOTH sides. The quote reaches this
 *  check already redacted (the tool boundary redacts the whole extractor
 *  payload), while a stored turn may hold a secret in raw form (ingested
 *  before ingest-time redaction existed, or before a pattern was added).
 *  Redacting both with the same patterns makes an honest quote of such a turn
 *  compare equal instead of being dropped. */
export declare function normQuoteText(s: string): string;
/** The quote as it will be stored: secrets redacted, tags stripped, whitespace collapsed,
 *  original case kept. */
export declare function cleanQuote(s: string): string;
export interface UserTextIndex {
    /** Normalised user-authored text per payload index (undefined for
     *  non-user turns). */
    byIndex: Array<string | undefined>;
    all: string[];
}
export declare function indexUserText(turns: TurnData[]): UserTextIndex;
/** True when `quote` (normalised, at least USER_QUOTE_MIN chars) occurs in a
 *  user turn's own text. `hint` is the turn index the extractor named; it is
 *  tried first but not trusted — turns shift when a session resumes. */
export declare function quoteIsFromUser(quote: unknown, idx: UserTextIndex, hint?: unknown): boolean;
/**
 * Keep only corrections / preferences whose user_quote is verified; rewrite
 * each kept quote to its stored form. Mutates and returns `data`. `turns`
 * null means the turn fetch failed: every correction and preference is
 * dropped (fail closed) and the rest of the extraction is kept.
 */
export declare function verifyUserQuotes(data: Record<string, unknown>, turns: TurnData[] | null): {
    dropped: number;
};
