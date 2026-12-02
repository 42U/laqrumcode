/**
 * Multi-part hook delivery.
 *
 * Claude Code caps what ONE hook command may add to the model's context at
 * 10,000 characters. Anything larger is not truncated — it is REPLACED by a
 * ~2 KB preview plus the path of a file holding the rest, which the model only
 * sees if it decides to go and read it. laqrumcode's injection routinely
 * exceeds the cap: the Tier-0 directive block alone is ~68,000 characters on a
 * mature install, the SessionStart briefing ~86,000, and an ordinary recall
 * 10–25,000. So on exactly the turns that matter most (first prompt, after
 * compaction, every directive refresh) the model received two kilobytes of
 * legend text and none of the rules — "the injected context is truncated and
 * not useful".
 *
 * Measured against claude 2.1.333 (2026-12-01):
 *   - the cap is per hook COMMAND, not per turn: 13 commands x 9,500 chars
 *     (123,500 total) all arrive in full in one turn;
 *   - 9,900 chars passes, 10,100 is replaced;
 *   - the same cap applies to SessionStart;
 *   - the outputs of several commands appear in COMPLETION order, not
 *     registration order.
 *
 * So the context is split into self-contained, labelled parts of under the
 * cap, and hooks.json registers several commands per event: the primary one
 * computes everything and returns part 1; each "-part-N" command asks the
 * daemon for part N+1 of the same turn. This module holds the splitter and
 * the per-turn rendezvous between those commands.
 */
import { createHash } from "node:crypto";

/** The harness limit on one hook command's added context. */
export const HOOK_OUTPUT_LIMIT = 10_000;

/** Safety margin under the limit, measured on the JSON-encoded response (the
 *  harness limit was only measured on plain text; JSON escaping of newlines
 *  and quotes makes the wire form longer, so the encoded size is what we
 *  bound). */
const ENCODED_CEILING = 9_700;

/** Default budget for one part's body, in raw characters. Override with
 *  LAQRUMCODE_HOOK_PART_CHARS (clamped to [2000, 9200]). */
export const DEFAULT_PART_CHARS = 8_600;

export function resolvePartChars(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.LAQRUMCODE_HOOK_PART_CHARS);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_PART_CHARS;
  return Math.min(Math.max(Math.round(n), 2_000), 9_200);
}

/** How many EXTRA commands hooks.json registers per event (parts 2..N+1).
 *  Must match hooks/hooks.json; test/hook-parts.test.ts pins the two together.
 *  Capacity invariant (test/soul-v2.test.ts): the tier-0 render ceiling, the
 *  tier-1 ceiling, the soul cap with its frame and 2,000 chars of slack must
 *  fit in 75% of (1 + the user-prompt-submit extras) x DEFAULT_PART_CHARS —
 *  the rules come first, so only recall and the wakeup can be cut. */
export const EXTRA_PARTS: Readonly<Record<string, number>> = {
  "user-prompt-submit": 15,
  "session-start": 11,
};

/** Section tags whose open/close state is carried across a part boundary, so
 *  every part is well-formed on its own. */
const SECTION_TAGS = [
  "active_directives",
  "session_directives",
  "self_knowledge",
  "recalled_memory",
  "reflection_context",
  "laqrumcode_pending_work",
];
const OPEN_RE = new RegExp(`^\\s*<(${SECTION_TAGS.join("|")})(?:\\s[^>]*)?>\\s*$`);
const CLOSE_RE = new RegExp(`^\\s*</(${SECTION_TAGS.join("|")})>\\s*$`);

/** Split one over-long line (a single directive can be 25,000 characters) at
 *  sentence, clause, then word boundaries. Every segment says where it sits. */
function splitLongLine(line: string, room: number): string[] {
  const indent = /^\s*(?:-\s)?/.exec(line)?.[0] ?? "";
  const label = (k: number, m: number) => `[segment ${k} of ${m} of one long entry] `;
  const usable = Math.max(400, room - indent.length - label(99, 99).length - 8);
  const segs: string[] = [];
  let rest = line.slice(indent.length);
  while (rest.length > usable) {
    const window = rest.slice(0, usable);
    let cut = Math.max(window.lastIndexOf(". "), window.lastIndexOf("; "), window.lastIndexOf(".) "));
    if (cut < usable * 0.5) cut = window.lastIndexOf(" ");
    if (cut < usable * 0.5) cut = usable - 1;
    segs.push(rest.slice(0, cut + 1).trimEnd());
    rest = rest.slice(cut + 1).trimStart();
  }
  if (rest) segs.push(rest);
  if (segs.length === 1) return [line];
  return segs.map((s, i) => `${i === 0 ? indent : " ".repeat(indent.length)}${label(i + 1, segs.length)}${s}`);
}

/**
 * Split `body` into parts of at most `budget` characters each, on line
 * boundaries, never inside a line unless the line itself is too long. A
 * section tag left open at a boundary is closed at the end of the part and
 * re-opened (`continued="true"`) at the start of the next, so each part can be
 * read alone and in any order.
 */
export function splitContext(body: string, budget: number = DEFAULT_PART_CHARS): string[] {
  return splitContextTracked(body, budget).parts;
}

/**
 * splitContext, plus for every part the number of SOURCE lines of `body`
 * that parts 0..i hold completely (`linesThrough[i]`). A caller that drops a
 * tail of parts can then tell exactly whether a given piece of the body was
 * delivered (a long line split into segments counts only once its last
 * segment is in). @internal
 */
export function splitContextTracked(body: string, budget: number = DEFAULT_PART_CHARS): { parts: string[]; linesThrough: number[] } {
  if (!body) return { parts: [], linesThrough: [] };
  const sourceLines = body.split(/\r?\n/);
  if (body.length <= budget) return { parts: [body], linesThrough: [sourceLines.length] };
  const RESERVE = 160; // re-open + close lines for the (shallow) open-tag stack
  const room = Math.max(600, budget - RESERVE);

  // ends: the 1-based source line this atom completes, 0 for a non-final segment.
  const atoms: { text: string; ends: number }[] = [];
  sourceLines.forEach((line, i) => {
    const segs = line.length + 1 > room ? splitLongLine(line, room) : [line];
    segs.forEach((text, k) => atoms.push({ text, ends: k === segs.length - 1 ? i + 1 : 0 }));
  });

  const parts: string[] = [];
  const linesThrough: number[] = [];
  const open: string[] = [];
  let cur: string[] = [];
  let curLen = 0;
  let hasContent = false;
  let completed = 0;

  const flush = () => {
    if (!hasContent) { cur = []; curLen = 0; return; }
    const closers = [...open].reverse().map((t) => `</${t}>`);
    parts.push([...cur, ...closers].join("\n"));
    linesThrough.push(completed);
    cur = open.map((t) => `<${t} continued="true">`);
    curLen = cur.reduce((s, l) => s + l.length + 1, 0);
    hasContent = false;
  };

  for (const { text: atom, ends } of atoms) {
    if (curLen + atom.length + 1 > room && hasContent) flush();
    if (ends > 0) completed = ends;
    const o = OPEN_RE.exec(atom);
    const c = CLOSE_RE.exec(atom);
    if (c && !hasContent) {
      // The part so far holds only re-opened tags, and this line closes one of
      // them: that section ended exactly at the boundary. Drop the re-open
      // instead of emitting an empty section.
      const i = open.lastIndexOf(c[1]);
      if (i >= 0) {
        open.splice(i, 1);
        cur = open.map((t) => `<${t} continued="true">`);
        curLen = cur.reduce((s, l) => s + l.length + 1, 0);
        continue;
      }
    }
    cur.push(atom);
    curLen += atom.length + 1;
    hasContent = true;
    if (o) open.push(o[1]);
    else if (c) { const i = open.lastIndexOf(c[1]); if (i >= 0) open.splice(i, 1); }
  }
  if (hasContent) {
    parts.push(cur.join("\n"));
    linesThrough.push(completed);
  } else if (linesThrough.length > 0) {
    // Only dropped re-opens / closing tags followed the last part.
    linesThrough[linesThrough.length - 1] = completed;
  }
  return { parts, linesThrough };
}

export interface HookPartsOptions {
  /** Total commands available for this event (primary + extras). */
  maxParts: number;
  /** Raw-character budget per part body. */
  partChars?: number;
  /** Wrap one part body for delivery. `index` is 0-based. */
  wrap: (body: string, index: number, total: number) => string;
  /** Build the hook response for a wrapped part, to measure its wire size. */
  encode: (wrapped: string) => unknown;
  /** Called when content had to be dropped because it exceeds the capacity. */
  onOverflow?: (droppedParts: number, droppedChars: number) => void;
  /** Replaces the default "could not be delivered" text appended to the last part. */
  overflowNote?: (droppedParts: number, droppedChars: number) => string;
  /** Called on every non-empty return with how many source lines of `body`
   *  the returned parts hold completely (0 when nothing could be packed), so a
   *  caller can confirm a given piece of the body was actually kept. */
  onKept?: (keptLines: number, totalLines: number) => void;
}

/**
 * Turn one context string into wrapped parts that each fit one hook command.
 * Shrinks the per-part budget until every ENCODED response is under the
 * ceiling; if the content needs more parts than there are commands, the tail
 * is dropped and the last delivered part says so explicitly.
 */
export function buildHookParts(body: string | undefined | null, opts: HookPartsOptions): string[] {
  if (!body || !body.trim()) return [];
  let budget = opts.partChars ?? resolvePartChars();
  const totalLines = body.split(/\r?\n/).length;
  for (let attempt = 0; attempt < 8; attempt++) {
    const split = splitContextTracked(body, budget);
    let bodies = split.parts;
    let dropped = 0;
    let droppedChars = 0;
    const kept = Math.min(bodies.length, opts.maxParts);
    const keptLines = kept > 0 ? split.linesThrough[kept - 1] : 0;
    if (bodies.length > opts.maxParts) {
      const tail = bodies.slice(opts.maxParts);
      dropped = tail.length;
      droppedChars = tail.reduce((s, p) => s + p.length, 0);
      bodies = bodies.slice(0, opts.maxParts);
      bodies[bodies.length - 1] += "\n\n" + (opts.overflowNote?.(dropped, droppedChars) ??
        `[laqrumcode: ${dropped} further context part(s) (${droppedChars} chars) could NOT be delivered this turn — ` +
        `the injection exceeds the ${opts.maxParts} hook commands registered for this event. ` +
        `The omitted tail is the lowest-priority end of the context. Use recall / core_memory get for anything you need from it.]`);
    }
    const wrapped = bodies.map((b, i) => opts.wrap(b, i, bodies.length));
    const worst = Math.max(...wrapped.map((w) => JSON.stringify(opts.encode(w)).length));
    if (worst <= ENCODED_CEILING) {
      if (dropped > 0) opts.onOverflow?.(dropped, droppedChars);
      opts.onKept?.(keptLines, totalLines);
      return wrapped;
    }
    // Shrink in proportion to the overshoot (text dense in characters that
    // JSON escapes can expand several-fold), not by a fixed step.
    budget = Math.floor(Math.min(budget * 0.88, (budget * ENCODED_CEILING) / worst * 0.95));
    if (budget < 400) break;
  }
  // Could not get under the ceiling (pathological escaping): deliver a single
  // honest notice rather than something the harness will replace.
  opts.onKept?.(0, totalLines);
  return [opts.wrap(
    "[laqrumcode: this turn's context could not be packed under the hook output limit and was not delivered. Use recall and core_memory list/get.]",
    0, 1,
  )];
}

// ── per-turn rendezvous between the primary command and the "-part-N" ones ────

interface TurnEntry {
  turnKey: string;
  createdAt: number;
  primaryClaimed: boolean;
  served: Set<number>;
  promise: Promise<string[]>;
  resolve: (parts: string[]) => void;
}

const ENTRY_TTL_MS = 90_000;
/** The commands of one event are started together, so a part and its primary
 *  reach the daemon within moments of each other. Only entries this young can
 *  be joined: an older entry with the same prompt is a PREVIOUS turn ("continue"
 *  sent twice) whose requests were cancelled or lost, and joining it served
 *  that turn's stale context, or left this turn's parts waiting on nobody. */
const JOIN_WINDOW_MS = 6_000;
/** A part whose primary has not shown up by now is not going to get one. */
const CLAIM_GRACE_MS = 8_000;
const turns = new Map<string, TurnEntry[]>();

function newEntry(turnKey: string): TurnEntry {
  let resolve!: (parts: string[]) => void;
  const promise = new Promise<string[]>((r) => { resolve = r; });
  return { turnKey, createdAt: Date.now(), primaryClaimed: false, served: new Set(), promise, resolve };
}

function entriesFor(sessionId: string, event: string): TurnEntry[] {
  const key = `${sessionId}\u0000${event}`;
  const now = Date.now();
  // opportunistic sweep of every session's stale entries
  for (const [k, list] of turns) {
    const live = list.filter((e) => now - e.createdAt < ENTRY_TTL_MS);
    if (live.length === 0) turns.delete(k); else if (live.length !== list.length) turns.set(k, live);
  }
  let list = turns.get(key);
  if (!list) { list = []; turns.set(key, list); }
  return list;
}

/** Stable key for "the same turn" as seen by every command of one event: they
 *  all receive the same payload from the harness. */
export function turnKeyOf(payload: Record<string, unknown>): string {
  const material = JSON.stringify([payload.prompt ?? payload.user_prompt ?? "", payload.source ?? "", payload.hook_event_name ?? ""]);
  return createHash("sha1").update(material).digest("hex");
}

/**
 * The primary command claims this turn. The commands of one event start in
 * parallel, so a "-part-N" request can reach the daemon BEFORE the primary
 * one; whichever arrives first creates the entry and the other joins it. The
 * same prompt sent on two consecutive turns gets two entries: the primary
 * takes the newest entry no primary has claimed, a part takes the newest
 * entry that has not served its index yet.
 */
export function claimPrimaryTurn(sessionId: string, event: string, turnKey: string): {
  deliver: (parts: string[]) => void;
  /** How many "-part-N" commands have asked for this turn, waiting up to
   *  `waitMs` for the first. Zero means the session has no part commands (it
   *  was started with an older hooks.json): the caller must then deliver
   *  everything it can in the primary's own output. */
  partCommands: (waitMs: number) => Promise<number>;
} {
  const list = entriesFor(sessionId, event);
  const now = Date.now();
  let entry = [...list].reverse().find((e) => e.turnKey === turnKey && !e.primaryClaimed && now - e.createdAt < JOIN_WINDOW_MS);
  if (!entry) { entry = newEntry(turnKey); list.push(entry); }
  entry.primaryClaimed = true;
  const e = entry;
  return {
    deliver: (parts) => e.resolve(parts),
    partCommands: async (waitMs) => {
      const until = Date.now() + waitMs;
      while (e.served.size === 0 && Date.now() < until) await new Promise<void>((r) => setTimeout(r, 40));
      return e.served.size;
    },
  };
}

/** Wait for part `index` (1-based among the extras: 1 = the second part) of
 *  this turn. Resolves null when there is no such part or the primary did not
 *  deliver in time. */
export async function awaitTurnPart(
  sessionId: string,
  event: string,
  turnKey: string,
  index: number,
  timeoutMs: number,
): Promise<string | null> {
  const list = entriesFor(sessionId, event);
  const now = Date.now();
  let entry = [...list].reverse().find((e) => e.turnKey === turnKey && !e.served.has(index) && now - e.createdAt < JOIN_WINDOW_MS);
  if (!entry) { entry = newEntry(turnKey); list.push(entry); }
  entry.served.add(index);
  const ent = entry;
  let timer: NodeJS.Timeout | undefined;
  let grace: NodeJS.Timeout | undefined;
  const parts = await Promise.race([
    ent.promise,
    new Promise<null>((r) => { timer = setTimeout(() => r(null), timeoutMs); timer.unref?.(); }),
    // No primary ever claimed this turn (cancelled, or lost): give up early
    // instead of holding the user's prompt for the full timeout.
    new Promise<null>((r) => {
      grace = setTimeout(() => { if (!ent.primaryClaimed) r(null); }, CLAIM_GRACE_MS);
      grace.unref?.();
    }),
  ]);
  if (timer) clearTimeout(timer);
  if (grace) clearTimeout(grace);
  if (!parts) return null;
  const text = parts[index] ?? null; // parts[0] is the primary's own
  if (text === null) return null;
  // Outputs land in the model's context in completion order. Releasing the
  // parts a few milliseconds apart, in index order, keeps them in reading
  // order in practice (each is labelled, so nothing depends on it).
  await new Promise<void>((r) => setTimeout(r, index * 25));
  return text;
}

/** Appended instead of the default overflow text when a session has no part
 *  commands (started before the plugin registered them). */
export function legacySessionNote(_parts: number, chars: number): string {
  return `[laqrumcode: ${chars} more characters of context were NOT delivered. This session was started before the ` +
    "plugin update that delivers context in several parts, so only this first block can reach you. Restart the session " +
    "to receive the full context; until then use core_memory list/get and recall for anything you need.]";
}

/** Whether `needle` (a piece of `body`) lies entirely within the first
 *  `keptLines` source lines — i.e. it survived a tail drop. */
export function keptInParts(body: string, needle: string, keptLines: number): boolean {
  const at = body.indexOf(needle);
  if (at < 0 || !needle) return false;
  return body.slice(0, at + needle.length).split(/\r?\n/).length <= keptLines;
}

/**
 * Settle one wakeup delivery attempt after the hook parts are built. The
 * wakeup counts as delivered only when its lines were kept by the splitter AND
 * the hook answered inside its client budget (`slow` = it may not have: the
 * hook proxy gives up and fails open). Otherwise a later prompt may carry it
 * (`_wakeupRetry`), so a session never ends up without one. Returns whether
 * it was delivered.
 */
export function settleWakeupDelivery(
  session: { _wakeupInContext?: string; _wakeupDelivered?: boolean; _wakeupRetry?: boolean },
  body: string | undefined | null,
  keptLines: number | null,
  slow: boolean,
): boolean {
  const text = session._wakeupInContext;
  session._wakeupInContext = undefined;
  if (!text) return false;
  const delivered = !slow && !!body && keptLines !== null && keptInParts(body, text, keptLines);
  if (delivered) {
    session._wakeupDelivered = true;
    session._wakeupRetry = false;
  } else if (!session._wakeupDelivered) {
    session._wakeupRetry = true;
  }
  return delivered;
}

/** Test hook: forget all pending turns. */
export function _resetHookPartsForTest(): void {
  turns.clear();
}
