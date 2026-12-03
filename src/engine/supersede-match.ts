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
export const SUPERSEDE_MAX_TARGETS = 3;
/** Share of old_text's distinctive tokens a row must contain. */
export const SUPERSEDE_MIN_CONTAINMENT = 0.8;
/** Sanity floor on cosine: shared words in an otherwise unrelated row. */
export const SUPERSEDE_MIN_COSINE = 0.5;
/** Below this many distinctive tokens, old_text is too generic to match on
 *  containment alone; the row must also be mostly covered BY old_text. */
export const SUPERSEDE_MIN_OLD_TOKENS = 8;
/** Coverage (share of the row's tokens found in old_text) a short old_text needs. */
export const SUPERSEDE_SHORT_MIN_COVERAGE = 0.8;
/** A short old_text still needs this many distinctive tokens to match at all. */
export const SUPERSEDE_ABS_MIN_OLD_TOKENS = 3;
/** Long-body guard (2026-06-09, memory:ety7rj662y98liipw70c): a row more than
 *  this many times longer than old_text is probably a document that MENTIONS
 *  the belief. It is a target only if old_text covers a real share of it, or
 *  the embeddings agree at the strict bar. */
export const SUPERSEDE_LONG_BODY_RATIO = 4;
export const SUPERSEDE_LONG_BODY_MIN_COVERAGE = 0.25;
export const SUPERSEDE_LONG_BODY_STRICT_COSINE = 0.85;
/** Near misses returned so the caller can re-issue the call with `old_id`. */
export const SUPERSEDE_NEAR_MISS_MAX = 5;
/** How much of a candidate row is read and tokenized. A row longer than this
 *  is never a target of text matching (old_text is at most 2,000 characters,
 *  so such a row is not a restatement of it); it is reported instead. */
export const SUPERSEDE_CANDIDATE_MAX_CHARS = 16_000;
/** Stands in for the id of another project's row in skip reports. */
export const SUPERSEDE_OTHER_PROJECT_ROW = "(a row of another project)";
/** Skip reason for an id that does not exist OR belongs to another project:
 *  one answer for both, so it is not an existence check on foreign ids. */
export const SUPERSEDE_NOT_FOUND_HERE = "not found among the rows this session can change";
const NEAR_MISS_MIN_CONTAINMENT = 0.3;

const STOPWORDS = new Set((
  "the a an is are was were be been being have has had do does did will would could should can may might " +
  "to of in for on with at by from as into about and or but not no this that these those it its if then than " +
  "so such via per which who what when where how why all any each also only more most other some own same too " +
  "very just now new use used using after before between both during out over under again there here their " +
  "they them our your you we one two"
).split(" "));

/**
 * The distinctive tokens of a text: lowercased words of 3+ characters that
 * are not function words. Identifiers keep their inner `.`, `-`, `_`, `/`
 * (`cmake-js`, `node_modules/tar`, `8.0.5` are one token each), which is what
 * makes technical text recognisable.
 */
const isJoiner = (ch: string) => ch === "." || ch === "-" || ch === "/";
/** Strip leading/trailing `.`, `-`, `/` in linear time (a regex with a
 *  trailing-run alternative is quadratic on a long interior run). */
function trimJoiners(raw: string): string {
  let a = 0, b = raw.length;
  while (a < b && isJoiner(raw[a])) a++;
  while (b > a && isJoiner(raw[b - 1])) b--;
  return a === 0 && b === raw.length ? raw : raw.slice(a, b);
}

export function distinctiveTokens(text: string): Set<string> {
  const out = new Set<string>();
  for (const raw of String(text ?? "").toLowerCase().replace(/[^\p{L}\p{N}_\s.\-/]/gu, " ").split(/\s+/)) {
    const w = trimJoiners(raw);
    if (w.length > 2 && !STOPWORDS.has(w)) out.add(w);
  }
  return out;
}

export interface LexicalOverlap {
  /** Share of old_text's tokens present in the row (0–1). */
  containment: number;
  /** Share of the row's tokens present in old_text (0–1). */
  coverage: number;
}

export function lexicalOverlap(oldTokens: ReadonlySet<string>, rowTokens: ReadonlySet<string>): LexicalOverlap {
  if (oldTokens.size === 0 || rowTokens.size === 0) return { containment: 0, coverage: 0 };
  let shared = 0;
  for (const t of oldTokens) if (rowTokens.has(t)) shared++;
  return { containment: shared / oldTokens.size, coverage: shared / rowTokens.size };
}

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

const normalize = (s: string) => s.trim().toLowerCase();
const r3 = (n: number) => Number(n.toFixed(3));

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
export function selectSupersedeTargets(oldText: string, candidates: readonly SupersedeCandidate[], opts: { exactOnly?: boolean } = {}): SupersedeSelection {
  const oldNorm = normalize(oldText);
  const oldLen = Math.max(oldNorm.length, 1);
  const oldTokens = distinctiveTokens(oldText);
  const skipped: SupersedeSkip[] = [];
  const skip = (c: SupersedeCandidate, reason: string) => skipped.push({ id: c.id, kind: c.kind, score: r3(c.score), reason });

  // De-duplicate (a row can arrive from both the vector and the lexical arm).
  const seen = new Set<string>();
  // A missing or non-finite similarity (zero vector) counts as no similarity,
  // so it can never pass a floor by failing a comparison.
  const rows = candidates
    .filter((c) => (seen.has(c.id) ? false : (seen.add(c.id), true)))
    .map((c) => (Number.isFinite(c.score) ? c : { ...c, score: 0 }));
  // Blank old_text identifies nothing, not "every blank row".
  // Compared with the cap, not with content.length: the database counts
  // code points and JavaScript counts UTF-16 units, so the two lengths of
  // the same text differ as soon as it holds an emoji.
  const capped = (c: SupersedeCandidate) => (c.fullLength ?? 0) > SUPERSEDE_CANDIDATE_MAX_CHARS;
  const scored = rows.map((c) => ({ c, exact: oldNorm.length > 0 && !capped(c) && normalize(c.content) === oldNorm, ov: lexicalOverlap(oldTokens, distinctiveTokens(c.content)) }));

  /** Would this row be a target if it were ours? Used to decide what to report. */
  const qualifies = (s: (typeof scored)[number]): { ok: true } | { ok: false; reason: string | null } => {
    const { c, ov } = s;
    if (s.exact) return { ok: true };
    if (oldTokens.size < SUPERSEDE_ABS_MIN_OLD_TOKENS) return { ok: false, reason: null };
    if (ov.containment < SUPERSEDE_MIN_CONTAINMENT) return { ok: false, reason: null };
    if (capped(c)) {
      return { ok: false, reason: `too long to identify by text (${c.fullLength} characters); pass old_id` };
    }
    const len = c.content.trim().length;
    if (len > SUPERSEDE_LONG_BODY_RATIO * oldLen && ov.coverage < SUPERSEDE_LONG_BODY_MIN_COVERAGE && c.score < SUPERSEDE_LONG_BODY_STRICT_COSINE) {
      return { ok: false, reason: `long-body partial match (content ${len} chars > ${SUPERSEDE_LONG_BODY_RATIO}x old_text ${oldLen}; old_text covers ${Math.round(ov.coverage * 100)}% of it; similarity ${c.score.toFixed(3)} < strict ${SUPERSEDE_LONG_BODY_STRICT_COSINE})` };
    }
    if (oldTokens.size < SUPERSEDE_MIN_OLD_TOKENS && ov.coverage < SUPERSEDE_SHORT_MIN_COVERAGE) {
      return { ok: false, reason: `old_text too generic (${oldTokens.size} distinctive words) to identify this row: it covers only ${Math.round(ov.coverage * 100)}% of it` };
    }
    if (c.score < SUPERSEDE_MIN_COSINE) {
      return { ok: false, reason: `shares the words but not the meaning (similarity ${(Math.floor(c.score * 1000) / 1000).toFixed(3)} < ${SUPERSEDE_MIN_COSINE})` };
    }
    return { ok: true };
  };

  const anyExactOurs = scored.some((s) => s.exact && s.c.scope !== "other");
  const chosenScored: typeof scored = [];
  for (const s of scored) {
    const q = qualifies(s);
    if (s.c.scope === "other") {
      // Reported without its id: that a matching row exists elsewhere is
      // useful to the caller, which row it is is not theirs to learn.
      if (q.ok) skipped.push({ id: SUPERSEDE_OTHER_PROJECT_ROW, kind: s.c.kind, score: 0, reason: "other_project" });
      continue;
    }
    if (anyExactOurs) {
      if (s.exact) chosenScored.push(s);
      continue;
    }
    // exactOnly (a repeat of a call that already superseded a row): only a
    // row that IS old_text may still be chosen; the looser rules stay off.
    if (opts.exactOnly) continue;
    if (!q.ok) {
      if (q.reason) skip(s.c, q.reason);
      continue;
    }
    if (s.c.isCorrection) {
      skip(s.c, "a correction that quotes this text, not the stale row (pass old_id to supersede a correction)");
      continue;
    }
    chosenScored.push(s);
  }
  chosenScored.sort((a, b) => (Number(b.exact) - Number(a.exact)) || (b.ov.containment - a.ov.containment) || (b.c.score - a.c.score));
  for (const s of chosenScored.slice(SUPERSEDE_MAX_TARGETS)) skip(s.c, `target_cap: at most ${SUPERSEDE_MAX_TARGETS} targets per correction`);
  const chosen = chosenScored.slice(0, SUPERSEDE_MAX_TARGETS).map((s) => s.c);

  const chosenIds = new Set(chosen.map((c) => c.id));
  const nearMisses = scored
    .filter((s) => s.c.scope !== "other" && !chosenIds.has(s.c.id) && s.ov.containment >= NEAR_MISS_MIN_CONTAINMENT)
    .sort((a, b) => (b.ov.containment - a.ov.containment) || (b.c.score - a.c.score))
    .slice(0, SUPERSEDE_NEAR_MISS_MAX)
    .map((s) => ({ id: s.c.id, kind: s.c.kind, score: r3(s.c.score), containment: Number(s.ov.containment.toFixed(2)), content: s.c.content }));

  return { chosen, skipped, nearMisses, oldTextTooShort: !anyExactOurs && oldTokens.size < SUPERSEDE_ABS_MIN_OLD_TOKENS };
}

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
export function supersedeSearchTerms(oldText: string, max = 12): string[] {
  const parts = new Set<string>();
  const pieces = String(oldText ?? "")
    .split(/[^\p{L}\p{N}]+/u)
    .flatMap((w) => w.split(/(?<=\p{L})(?=\p{N})|(?<=\p{N})(?=\p{L})|(?<=\p{Ll})(?=\p{Lu})/u));
  for (const piece of pieces) {
    const p = piece.toLowerCase();
    // Two-character pieces count too (db, ui, s3 → s / 3 is dropped, k8s →
    // k / 8 / s is dropped, 36): for short technical text they are all the
    // lexical arm has. They sort last, so longer words still fill the list.
    if (p.length >= 2 && !STOPWORDS.has(p)) parts.add(p);
  }
  return [...parts].sort((a, b) => b.length - a.length || (a < b ? -1 : 1)).slice(0, max);
}
