/** The harness limit on one hook command's added context. */
export declare const HOOK_OUTPUT_LIMIT = 10000;
/** Default budget for one part's body, in raw characters. Override with
 *  LAQRUMCODE_HOOK_PART_CHARS (clamped to [2000, 9200]). */
export declare const DEFAULT_PART_CHARS = 8600;
export declare function resolvePartChars(env?: NodeJS.ProcessEnv): number;
/** How many EXTRA commands hooks.json registers per event (parts 2..N+1).
 *  Must match hooks/hooks.json; test/hook-parts.test.ts pins the two together.
 *  Capacity invariant (test/soul-v2.test.ts): the tier-0 render ceiling, the
 *  tier-1 ceiling, the soul cap with its frame and 2,000 chars of slack must
 *  fit in 75% of (1 + the user-prompt-submit extras) x DEFAULT_PART_CHARS —
 *  the rules come first, so only recall and the wakeup can be cut. */
export declare const EXTRA_PARTS: Readonly<Record<string, number>>;
/**
 * Split `body` into parts of at most `budget` characters each, on line
 * boundaries, never inside a line unless the line itself is too long. A
 * section tag left open at a boundary is closed at the end of the part and
 * re-opened (`continued="true"`) at the start of the next, so each part can be
 * read alone and in any order.
 */
export declare function splitContext(body: string, budget?: number): string[];
/**
 * splitContext, plus for every part the number of SOURCE lines of `body`
 * that parts 0..i hold completely (`linesThrough[i]`). A caller that drops a
 * tail of parts can then tell exactly whether a given piece of the body was
 * delivered (a long line split into segments counts only once its last
 * segment is in). @internal
 */
export declare function splitContextTracked(body: string, budget?: number): {
    parts: string[];
    linesThrough: number[];
};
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
export declare function buildHookParts(body: string | undefined | null, opts: HookPartsOptions): string[];
/** Stable key for "the same turn" as seen by every command of one event: they
 *  all receive the same payload from the harness. */
export declare function turnKeyOf(payload: Record<string, unknown>): string;
/**
 * The primary command claims this turn. The commands of one event start in
 * parallel, so a "-part-N" request can reach the daemon BEFORE the primary
 * one; whichever arrives first creates the entry and the other joins it. The
 * same prompt sent on two consecutive turns gets two entries: the primary
 * takes the newest entry no primary has claimed, a part takes the newest
 * entry that has not served its index yet.
 */
export declare function claimPrimaryTurn(sessionId: string, event: string, turnKey: string): {
    deliver: (parts: string[]) => void;
    /** How many "-part-N" commands have asked for this turn, waiting up to
     *  `waitMs` for the first. Zero means the session has no part commands (it
     *  was started with an older hooks.json): the caller must then deliver
     *  everything it can in the primary's own output. */
    partCommands: (waitMs: number) => Promise<number>;
};
/** Wait for part `index` (1-based among the extras: 1 = the second part) of
 *  this turn. Resolves null when there is no such part or the primary did not
 *  deliver in time. */
export declare function awaitTurnPart(sessionId: string, event: string, turnKey: string, index: number, timeoutMs: number): Promise<string | null>;
/** Appended instead of the default overflow text when a session has no part
 *  commands (started before the plugin registered them). */
export declare function legacySessionNote(_parts: number, chars: number): string;
/** Whether `needle` (a piece of `body`) lies entirely within the first
 *  `keptLines` source lines — i.e. it survived a tail drop. */
export declare function keptInParts(body: string, needle: string, keptLines: number): boolean;
/**
 * Settle one wakeup delivery attempt after the hook parts are built. The
 * wakeup counts as delivered only when its lines were kept by the splitter AND
 * the hook answered inside its client budget (`slow` = it may not have: the
 * hook proxy gives up and fails open). Otherwise a later prompt may carry it
 * (`_wakeupRetry`), so a session never ends up without one. Returns whether
 * it was delivered.
 */
export declare function settleWakeupDelivery(session: {
    _wakeupInContext?: string;
    _wakeupDelivered?: boolean;
    _wakeupRetry?: boolean;
}, body: string | undefined | null, keptLines: number | null, slow: boolean): boolean;
/** Test hook: forget all pending turns. */
export declare function _resetHookPartsForTest(): void;
