/**
 * Soul v2 — the agent's self-knowledge as ONE consolidated prose document plus
 * a few recent, not-yet-integrated observations, rendered once per context
 * window into a non-binding <self_knowledge> block.
 *
 * The owner's requirements this module enforces:
 *   R1  an update is one COMPLETE idea of at most 400 characters — validated,
 *       never truncated (validateSoulEntry);
 *   R2  the rendered soul is at most SOUL_CAP characters, measured on the exact
 *       string that is rendered (renderSoulContent);
 *   R3  when an update does not fit, a model rewrites the previous document
 *       plus that one update into one integrated document (soul_consolidate);
 *       nothing is dropped oldest-first and nothing is cut;
 *   R5  rendered once, in its own clearly non-binding section;
 *   R6  bounded: at most one staged entry, entries capped, history retained
 *       under a fixed policy, and every failure leaves the previous soul in
 *       place (a freeze, never a loss).
 *
 * The daemon never repairs model output: a result that fails validation is
 * rejected and the model may try again (pending-work.ts). Every write is a CAS
 * on `version`, so concurrent drains serialise and a stale result is dropped.
 *
 * The legacy fields of soul:laqrumbrain (working_style, self_observations,
 * earned_values, emotional_dimensions, revisions) are never read or written
 * here; scripts/migrate-soul-v2.mjs snapshots them once and they stay as they
 * are, so a code rollback finds them untouched.
 */
import { type SurrealStore } from "./surreal.js";
/** Hard cap on the rendered soul content (body + recent observations). */
export declare const SOUL_CAP = 10000;
/** One update (R1): at most this many characters, never truncated. */
export declare const SOUL_ENTRY_MAX = 400;
/** Shorter than this cannot carry a complete idea. */
export declare const SOUL_ENTRY_MIN = 40;
/** Entries kept beside the body before a consolidation is forced even when
 *  their characters would still fit. Bounds the line count of the render. */
export declare const SOUL_MAX_ENTRIES = 25;
/** Lines a consolidated body may have. */
export declare const SOUL_BODY_MAX_LINES = 80;
/** Lower bound on a consolidation, so a collapse to "OK" is rejected. */
export declare const SOUL_CONSOLIDATION_MIN = 3000;
/** Consolidation target the model is asked for (design risk 1: rewriting at
 *  the cap would make every later update a full rewrite). */
export declare const SOUL_CONSOLIDATION_TARGET = "6,000\u20137,500";
export declare const SOUL_MIGRATION_TARGET = "7,000\u20138,500";
export declare const SOUL_INTEGRATION_NOTE_MAX = 300;
export declare const SOUL_OMITTED_MAX_ITEMS = 20;
export declare const SOUL_OMITTED_ITEM_MAX = 200;
/** Validation rejects of one work item before it is failed. */
export declare const SOUL_MAX_VALIDATION_REJECTS = 3;
/** Consolidation failures after which automatic retries stop ("stalled"). */
export declare const SOUL_STALL_FAILURES = 5;
/** Backoff after the n-th consolidation failure: 2^n hours, capped. */
export declare const SOUL_BACKOFF_CAP_HOURS = 48;
/** soul_history rows kept besides the pinned ones. */
export declare const SOUL_HISTORY_RETAIN = 300;
/** Per-record text cap for soul_evolve inputs. */
export declare const SOUL_EXPERIENCE_TEXT_CAP = 600;
/** The work types only a daemon-launched opus extractor may receive. */
export declare const SOUL_WORK_TYPES: readonly ["soul_generate", "soul_evolve", "soul_consolidate"];
export type SoulWorkType = (typeof SOUL_WORK_TYPES)[number];
export declare function isSoulWorkType(t: unknown): t is SoulWorkType;
/** archive_reason on the legacy tier-0 rows once the v2 body takes over. */
export declare const SOUL_ARCHIVE_REASON = "soul_moved_to_self_knowledge_v2";
/** Fixed id of the migration snapshot, so it can never be duplicated. */
export declare const SOUL_LEGACY_SNAPSHOT_ID = "soul_history:legacy_original";
/** pending_work session id for daemon-enqueued consolidations. */
export declare const SOUL_WORK_SESSION = "soul";
/** core_memory categories that belong to the legacy soul, never to the
 *  owner's rules: never counted for tier-0 admission, and rendered only while
 *  the legacy soul is still the live one. */
export declare const SOUL_DIRECTIVE_CATEGORIES: ReadonlySet<string>;
export declare const RECENT_OBSERVATIONS_HEADER = "Recent observations (not yet integrated):";
export interface SoulEntry {
    id: string;
    text: string;
    evidence: string[];
    work_id?: string;
    created_at?: string;
}
export interface SoulConsolidation {
    state: "idle" | "pending";
    mode?: "normal" | "migration";
    failures?: number;
    next_attempt_after?: string;
    last_error?: string;
}
export interface SoulState {
    format: number;
    migrationState: "pending" | "done" | "rolled_back" | "snapshot_stale" | null;
    version: number;
    body: string | null;
    entries: SoulEntry[];
    overflow: SoulEntry | null;
    consolidation: SoulConsolidation | null;
    /** Raw datetime value (SDK DateTime / string) — passed back as a binding. */
    experienceWatermark: unknown;
    updatedAt: unknown;
}
/** Normalize one soul row as read from the store. */
export declare function toSoulState(row: Record<string, unknown>): SoulState;
/** The v2 soul is the live one: migrated (or generated as v2) with a body. */
export declare function isSoulLive(s: SoulState | null | undefined): s is SoulState & {
    body: string;
};
/**
 * Read the soul row (named fields only — the frozen legacy arrays, ~74K on a
 * mature install, never travel with a v2 read). null = no soul. Throws on a
 * database error: callers decide what an unknown state means for them.
 */
export declare function readSoulState(store: SurrealStore, opts?: {
    light?: boolean;
}): Promise<SoulState | null>;
/** The soul content's raw layout: body, then the recent observations. The
 *  stored texts are already in their rendered form (see normalizeSoulDocument),
 *  so for every validated row this IS what renders. */
export declare function renderSoulContent(body: string, entries: readonly {
    text: string;
}[]): string;
/** The soul content exactly as renderSelfKnowledgeBlock emits it (before the
 *  frame and indentation). SOUL_CAP bounds the length of THIS string — the one
 *  place the cap invariant is measured (2026-12 review finding 1: measuring the
 *  raw text let role-marker rewriting push a validated soul over the cap, and
 *  the render then dropped it entirely). */
export declare function renderedSoulContent(body: string, entries: readonly {
    text: string;
}[]): string;
/** Non-blank lines a rendered soul may have: the body's, the observations
 *  header, one per entry. Enforced by the render too, so the frame overhead
 *  below is a true upper bound for ANY row. */
export declare const SOUL_RENDER_MAX_LINES: number;
/** Whether `entries` fit beside `body` under the cap (measured on the
 *  rendered content) and the line bound. */
export declare function soulFits(body: string, entries: readonly {
    text: string;
}[]): boolean;
/** Most characters the block adds around its content (content ≤ SOUL_CAP):
 *  the fixed frame and its newline, the closing tag and its newline, and two
 *  spaces of indentation on each non-blank line (≤ SOUL_RENDER_MAX_LINES; the
 *  render refuses more). Line breaks are the content's own (a CRLF becomes
 *  one "\n"), so they add nothing. A true upper bound: the property test in
 *  test/soul-v2-store-render.test.ts checks it on random and adversarial
 *  rows; the capacity invariant test budgets SOUL_CAP + this. */
export declare const SELF_KNOWLEDGE_OVERHEAD_MAX: number;
/**
 * The <self_knowledge> block, or "" when there is nothing to render. Stored
 * text is sanitized again here (structural tags stripped, speaker labels
 * neutralized) whatever wrote it — a pass-through for validated rows, whose
 * stored form already is the rendered form — and every line is indented under
 * the frame. Over the cap or the line bound — impossible for a validated row —
 * it renders the body alone, and if even that is over it renders nothing: the
 * soul is never cut.
 */
export declare function renderSelfKnowledgeBlock(body: string, entries: readonly {
    text: string;
}[]): string;
/** Periodic re-delivery of the block, in prompts. 0 (default) = only on the
 *  first prompt of a context window and after compaction. */
export declare function resolveSoulRefreshTurns(env?: NodeJS.ProcessEnv): number;
/** The stored form of an entry: NFKC, invisible/bidi characters removed,
 *  every line terminator and whitespace run collapsed to one space, and the
 *  render's sanitising (tags stripped, speaker labels neutralised) applied —
 *  so what is stored, measured and rendered is one string. Normalization only:
 *  it never shortens a valid text to make it fit. */
export declare function normalizeSoulEntryText(raw: string): string;
/** Same for a document, keeping its line structure (every line terminator
 *  folded to "\n", lines trimmed, at most one blank line in a row). */
export declare function normalizeSoulDocument(raw: string): string;
/** The heuristic for "the text is about me, as its subject": in some
 *  sentence or clause,
 *    - "I" stands among its first SUBJECT_WINDOW_WORDS words, or
 *    - it opens with "My …", or
 *    - the speaker is the object of its verb ("Call graphs here taught me …",
 *      "Writing a failing test first helps me …"), or
 *    - it opens with a gerund and has an "I" ("Treating tool output as data
 *      is part of how I stay safe.").
 *  "I" is case-sensitive, so "i.e." no longer counts (review finding 12). A
 *  shape check only: measured in test/soul-validator-corpus.test.ts. */
export declare function hasFirstPersonSubject(text: string): boolean;
/** An order: a clause that opens with an imperative verb (after any
 *  "from now on"-style lead-in) and has no I / me / myself in its main
 *  clause.
 *  "Do I verify enough?", "Never guessing is hard for me…" and "Call graphs
 *  here taught me…" are self-descriptions; "Always push to main." is not
 *  (review finding 6). */
export declare function imperativeOpeners(text: string): string[];
/** Split into sentences on terminal punctuation followed by space/end. */
export declare function splitSentences(text: string): string[];
/** Brackets nest properly; straight and curly double quotes are paired. */
declare function balanced(text: string): boolean;
export declare function jaccard(a: string, b: string): number;
/** Token-Jaccard at or above which a new entry counts as already said. */
export declare const SOUL_DEDUP_JACCARD = 0.8;
export type EntryVerdict = {
    kind: "null";
} | {
    kind: "duplicate";
    text: string;
    similarTo: string;
} | {
    kind: "ok";
    text: string;
    evidence: string[];
} | {
    kind: "reject";
    errors: string[];
    text?: string;
};
/**
 * The stored form of model-written soul text: normalised (NFKC, line breaks,
 * render sanitising), redacted, and normalised again until neither changes
 * anything (final review N5). Redacting BEFORE normalising let a full-width
 * secret ("\uff34\uff2f\uff2b\uff25\uff2e\uff1d…") through validation,
 * because only NFKC turns it into "TOKEN=…"; the write-time redaction then
 * changed the validated text, so what was stored was not what had been
 * measured. Validators measure, check and return THIS string, and the write
 * path's own redaction is a no-op on it. `settled: false` (no fixpoint within
 * SETTLE_MAX_PASSES) is a reject.
 */
export declare function settleSoulText(raw: string, normalize: (t: string) => string): {
    text: string;
    settled: boolean;
};
/** Parse a model result that may be an object or a JSON string: the shared
 *  tolerant parse (model-json.ts) that the commit path and the write guard
 *  use, so a fenced or prose-wrapped result is read the same everywhere. */
export declare function parseJsonObject(results: unknown): Record<string, unknown> | null;
/**
 * Validate a soul_evolve result: `{"update": "…", "evidence": [ids]}` or
 * `{"update": null}`. Pure. `existing` is every entry text and body sentence
 * the soul already holds (for the duplicate check).
 */
export declare function validateSoulEntry(results: unknown, ctx: {
    offeredIds: readonly string[];
    existing: readonly string[];
}): EntryVerdict;
export type DocumentVerdict = {
    kind: "ok";
    text: string;
    note: string;
    omitted: string[];
} | {
    kind: "reject";
    errors: string[];
    text?: string;
};
/**
 * Validate a consolidation / generation / migration result:
 * `{"soul": "…", "integration_note": "…", "omitted": [...]}`. Pure.
 *   minChars      lower bound (min(3000, half the input); 3000 for a migration)
 *   currentBody   the body being replaced; an identical result is rejected
 *   allowOmitted  migration only: the list of ideas deliberately left out
 */
export declare function validateSoulDocument(results: unknown, ctx: {
    minChars: number;
    currentBody: string | null;
    allowOmitted?: boolean;
}): DocumentVerdict;
/** Every entry text and body sentence: what a new entry is deduplicated against. */
export declare function existingSoulTexts(s: SoulState): string[];
export declare const SOUL_EVOLVE_INSTRUCTIONS: string;
export declare function soulConsolidateInstructions(): string;
export declare function soulMigrationInstructions(): string;
export declare function soulGenerateInstructions(): string;
declare function sha256(t: string): string;
export interface SoulHistoryRow {
    kind: "generated" | "entry_accepted" | "entry_rejected" | "consolidated" | "consolidation_rejected" | "migration_refused";
    version?: number;
    text?: string;
    work_id?: string;
    evidence?: string[];
    errors?: string[];
    integration_note?: string;
    omitted?: string[];
    pinned?: boolean;
}
/** Append a soul_history row. Best-effort: forensics must never block or
 *  undo the soul write it describes. A rejected text is kept as its first
 *  REJECTED_TEXT_KEEP characters plus its full length and checksum. */
export declare function recordSoulHistory(store: SurrealStore, row: SoulHistoryRow): Promise<void>;
/** The text a validated document is stored as. Validation produced the
 *  stored form already (settleSoulText), so for it this is a no-op;
 *  redaction runs again at the write, as for every write, for any other
 *  caller, and should it change anything the result is re-normalised and
 *  re-checked — the stored body is always exactly what renders, within the
 *  bounds. Throws (the commit fails, the soul is untouched) otherwise. */
declare function storedDocument(text: string): string;
/** Same for an entry (the cap beside the body is soulFits' job); a no-op for
 *  a validated entry (settleSoulText). */
declare function storedEntryText(text: string): string;
export type EntryApplyOutcome = "appended" | "staged" | "deferred" | "not_live" | "conflict";
/**
 * Apply an accepted entry under a CAS on `version` (≤3 tries). Fits → appended
 * beside the body. Does not fit → staged as the single overflow, a
 * consolidation is marked pending and enqueued. Overflow already staged or a
 * consolidation pending → "deferred": nothing changes, the watermark stays, so
 * the experience is offered again once the consolidation has landed.
 */
export declare function applySoulEntry(store: SurrealStore, e: {
    text: string;
    evidence: string[];
    workId: string;
    until: unknown;
}): Promise<{
    outcome: EntryApplyOutcome;
    version?: number;
}>;
/** A soul_evolve with nothing new (null / duplicate) moves the watermark
 *  forward — unless an overflow or a consolidation is pending, in which case
 *  it stays so the experience is offered again later. Monotonic. */
export declare function advanceSoulWatermark(store: SurrealStore, until: unknown): Promise<void>;
/**
 * Apply a validated consolidation (normal) as one atomic CAS: the body is
 * replaced, the previous one kept for a one-step rollback, entries and the
 * overflow cleared. A stale basis (version moved, or a different overflow) is
 * discarded as a no-op.
 */
export declare function applySoulConsolidation(store: SurrealStore, c: {
    body: string;
    basisVersion: number;
    overflowId: string;
    workId: string;
    note: string;
}): Promise<{
    applied: boolean;
    version?: number;
}>;
/** The legacy tier-0 row ids captured by the migration snapshot. */
export declare function readLegacySnapshotIds(store: SurrealStore): Promise<string[] | null>;
export interface LegacySnapshotCheck {
    /** Snapshot rows whose text (or soul/persona category) changed since the snapshot. */
    changed: string[];
    /** Snapshot rows that no longer exist. */
    missing: string[];
    /** Active soul/persona rows the snapshot does not name (created after it):
     *  hidden once the v2 soul is live, so reported, never archived. */
    unsnapshotted: string[];
}
/**
 * Compare the legacy rows the migration snapshot names with what is in the
 * store now (review finding 4). A row edited after the snapshot carries
 * content the consolidation never saw; archiving it would silently drop that
 * content from the live soul. null = no snapshot.
 */
export declare function checkLegacySnapshot(store: SurrealStore): Promise<LegacySnapshotCheck | null>;
/** migration_state after a refused commit: the snapshot no longer matches the
 *  live legacy rows. The legacy soul stays live; the operator re-snapshots. */
export declare const SOUL_SNAPSHOT_STALE = "snapshot_stale";
export declare const SOUL_RESNAPSHOT_HINT = "run: node scripts/migrate-soul-v2.mjs --commit --resnapshot";
/**
 * Commit the migration's consolidated body. ONE transaction: the body lands,
 * migration_state flips to 'done', and — only now, not when the snapshot was
 * taken — exactly the snapshot's legacy tier-0 rows are archived. Readers key
 * on migration_state, so they switch from the legacy rows to <self_knowledge>
 * in one step: never both, never neither.
 *
 * REFUSED (nothing archived, nothing written to the body, the legacy soul
 * stays live, migration_state 'snapshot_stale') when any snapshot row's text
 * no longer matches its snapshotted sha256 or the row is gone — checked
 * before, and again inside, the transaction.
 */
export declare function applySoulMigration(store: SurrealStore, c: {
    body: string;
    basisVersion: number;
    workId: string;
    note: string;
    omitted: string[];
}): Promise<{
    applied: boolean;
    archived?: number;
    refused?: typeof SOUL_SNAPSHOT_STALE;
    changed?: string[];
    missing?: string[];
    unsnapshotted?: string[];
}>;
/** Mark a pending migration stale (refused): migration_state
 *  'snapshot_stale', consolidation idle with the reason, a pinned
 *  'migration_refused' history row. Nothing is archived; the legacy soul stays
 *  live. Also used at fetch time, so no opus run is spent on a stale input. */
export declare function refuseStaleMigration(store: SurrealStore, c: {
    body?: string;
    basisVersion: number;
    workId: string;
}, check: LegacySnapshotCheck): Promise<{
    applied: false;
    refused: typeof SOUL_SNAPSHOT_STALE;
    changed: string[];
    missing: string[];
    unsnapshotted: string[];
}>;
/** Backoff for the n-th failure: 2^n hours, capped. */
export declare function soulBackoffMs(failures: number): number;
/** Record a failed consolidation (3 rejects, a thrown commit, or a parked
 *  item): failures +1 and a backoff. After SOUL_STALL_FAILURES automatic
 *  retries stop and memory_health reports "stalled". The soul is untouched. */
export declare function recordSoulConsolidationFailure(store: SurrealStore, reason: string): Promise<void>;
/** Whether a consolidation is waiting and may be attempted now. */
export declare function soulConsolidationActionable(s: SoulState | null, now?: number): boolean;
/** Whether a consolidation is stuck: failed SOUL_STALL_FAILURES times. */
export declare function soulConsolidationStalled(s: SoulState | null): boolean;
/** Enqueue a soul_consolidate item when one is actionable and none is
 *  waiting. Called after staging an overflow, at session end and by the
 *  deferred cleanup (which also covers an item lost to the 7-day purge). */
export declare function ensureSoulConsolidationQueued(store: SurrealStore): Promise<boolean>;
/** Create the v2 soul (new installs). Returns "exists" when one is already
 *  there (the generate race), never overwriting it. */
export declare function createSoulV2(store: SurrealStore, body: string): Promise<"created" | "exists" | "failed">;
export declare const __test__: {
    balanced: typeof balanced;
    sha256: typeof sha256;
    SOUL_REGEXES: Record<string, RegExp>;
    storedEntryText: typeof storedEntryText;
    storedDocument: typeof storedDocument;
};
export {};
