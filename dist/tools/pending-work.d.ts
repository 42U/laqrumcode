/**
 * MCP tools for subagent-driven background processing.
 *
 * fetch_pending_work — Claims the next pending item and returns
 *   instructions + data for the subagent to process.
 * commit_work_results — Accepts the subagent's extraction output
 *   and persists it to SurrealDB via existing write functions.
 *
 * These tools replace the Anthropic SDK direct calls. The LLM
 * reasoning now happens in the subagent (Opus) itself, not in
 * a separate API call from the MCP server.
 */
import type { GlobalPluginState, SessionState } from "../engine/state.js";
import type { TurnData } from "../engine/daemon-types.js";
import { normalizeSoulEntryText } from "../engine/soul-v2.js";
import { type ExtractionRole } from "../engine/quote-check.js";
import { type SurrealStore, type CoreMemoryEntry } from "../engine/surreal.js";
import { type FetchResult } from "./fetch-segments.js";
import { MAX_WORK_ATTEMPTS, MAX_DRAIN_REFUNDS, PARKED_WORK_JOB } from "../engine/work-queue.js";
export { MAX_WORK_ATTEMPTS, MAX_DRAIN_REFUNDS, PARKED_WORK_JOB };
/** Second (and later) fetch from an auto-drain session: one item per process. */
export declare const DRAIN_SESSION_DONE: {
    empty: boolean;
    message: string;
};
/** Chars of conversation transcript a coalesced_extraction payload carries. */
export declare const EXTRACTION_TRANSCRIPT_CHAR_BUDGET = 30000;
/** Chars of tier-0 rules the extractor judges `rules_compliance` against.
 *  Equal to the tier-0 admission cap (graph-context TIER0_ADMISSION_CAP), so
 *  every admitted rule is seen. Rules over it (only possible through writers
 *  that bypass admission) are omitted WHOLE, lowest priority first, and the
 *  omission is stated inside the preamble so the judge knows what it lacks —
 *  never truncated mid-clause (a half rule cannot be judged against). */
export declare const EXTRACTION_RULES_CHAR_BUDGET = 60000;
/** The tier-0 rules the extractor judges `rules_compliance` against, as a
 *  list delivered in `data.active_rules` (separate from the turns, so a turn's
 *  text can never pose as a rule and a rule can never pose as a turn).
 *  Verbatim rule text — no per-rule truncation — fitted whole against
 *  EXTRACTION_RULES_CHAR_BUDGET in priority order; omitted rules are named in
 *  a trailing "[notice]" entry. Exported for the regression test. */
export declare function buildActiveRules(tier0: CoreMemoryEntry[]): string[];
/** One turn as the extractor receives it. `role` is the ONLY speaker signal
 *  (quote-check.extractionRole, from the stored row); the text fields are
 *  JSON strings, so nothing inside them can add or change a field. */
export interface ExtractionTurn {
    /** Index in the fetched session window; corrections cite it as user_turn. */
    i: number;
    role: ExtractionRole;
    tool?: string;
    text: string;
    /** User turns only: frames attached to / injected into the prompt that the
     *  user did not type (quote-check.splitUserTurn). Never quotable. */
    attached?: string;
    tool_result?: string;
    files?: string[];
}
/** Build the structured turn list, text sliced as buildTranscript slices it.
 *  A user turn's `text` is only what the user typed (the same text the quote
 *  check matches against); frames attached to the prompt go to `attached`. */
export declare function toExtractionTurns(turns: TurnData[]): ExtractionTurn[];
/** Fit the turn list into EXTRACTION_TRANSCRIPT_CHAR_BUDGET, measured as the
 *  serialized JSON. Over budget, the FIRST turn is kept (task framing: what
 *  the user asked for — the head the 2026-09-24 fix preserved) and the oldest
 *  turns after it are dropped until the list fits, so the session's ending
 *  (outcome, corrections, what is unfinished) always survives. Returns the
 *  kept turns and how many were dropped. */
export declare function fitTurns(turns: ExtractionTurn[], budget?: number): {
    turns: ExtractionTurn[];
    elided: number;
};
/**
 * Count pending_work rows that would ACTUALLY yield work if drained — the
 * "actionable" count behind the SessionStart / UserPromptSubmit "DRAIN NOW"
 * banners and the auto-drain spawn decision.
 *
 * The raw `status='pending' AND active` count over-reports: session-end
 * ALWAYS enqueues causal_graduate + soul_evolve/soul_generate regardless of
 * eligibility (session-end.ts), and 4 of 5 builders self-complete to empty
 * when ineligible (see buildWorkPayload below). Counting those raw produced
 * the "DRAIN NOW, N items" banner for a queue that drains to nothing — the
 * recurring empty-drain report (2026-06-18). This runs the SAME global
 * eligibility probes the builders use, so a type is only counted when it
 * would produce a real payload.
 *
 * MUST stay in sync with buildWorkPayload's self-completion conditions.
 * Internal queue-hygiene metrics (observability.ts buildup/aging, the
 * http-api health cache) deliberately keep the RAW count — they measure
 * queue depth / 7-day purge risk, not actionability.
 */
export declare function countActionablePendingWork(store: SurrealStore, opts?: {
    includeSoul?: boolean;
}): Promise<number>;
/**
 * Return a claimed row to the queue right away (or park it, at the retry
 * bound) instead of waiting for the 10-minute stale recovery. Used when the
 * payload build throws, and by the auto-drain when its child exits without
 * committing. `drainSession` restricts the revert to the claim that session
 * holds; `countAttempt` charges an attempt first (for a claim that never
 * reached the point where attempts are counted); `refundAttempt` takes back
 * the one a drain fetch charged. Best-effort, never throws.
 */
export declare function revertClaimedItem(state: GlobalPluginState, workId: string, opts: {
    reason: string;
    drainSession?: string;
    countAttempt?: boolean;
    refundAttempt?: boolean;
}): Promise<"reverted" | "parked" | "archived" | "noop">;
export interface ClaimResult {
    /** The claimed row, or null when the queue had nothing claimable. */
    workId: string | null;
    /** What the extractor is handed: the work payload, or a done/empty object. */
    payload: Record<string, unknown>;
}
/**
 * Claim the next work item and build its payload: stale recovery, parking of
 * exhausted rows, then the claim loop (skipping items that self-complete).
 *
 * Two callers:
 *   - an in-session fetch_pending_work (drainSession unset): the claim itself
 *     counts the attempt, since the payload goes straight to a model.
 *   - the auto-drain scheduler (drainSession = the UUID it is about to launch
 *     a child with): the row is stamped with that session and the attempt is
 *     counted when the child actually fetches it, so a child that never
 *     starts (spawn error, a CLI that dies at launch) does not use up the
 *     item's attempts.
 *
 * Throws on a database error (the caller reports it).
 */
export declare function claimNextWorkItem(state: GlobalPluginState, opts?: {
    drainSession?: string;
    lane?: "soul" | "normal";
}): Promise<ClaimResult>;
export declare function handleFetchPendingWork(state: GlobalPluginState, session: SessionState, args: Record<string, unknown>): Promise<FetchResult>;
/** Rejections a non-soul result may take before its item fails (the soul
 *  bound, so the drain prompt's "at most 3 attempts" holds for every type). */
export declare const RESULT_MAX_REJECTS = 3;
export declare function handleCommitWorkResults(state: GlobalPluginState, session: SessionState, args: Record<string, unknown>): Promise<{
    content: Array<{
        type: "text";
        text: string;
    }>;
}>;
/** What soul_generate is given to write from: the newest reflections, causal
 *  chains and monologue traces. Only reflections that are still active, as in
 *  soul_evolve and in retrieveReflections(): until 0.9.4 this read had no such
 *  condition, and a reflection that had been deactivated was handed over as
 *  material for the self-description. Exported for its test. */
export declare function readSoulGenerateInputs(store: Pick<SurrealStore, "queryFirst">): Promise<[
    Array<{
        text: string;
        category: string;
    }>,
    Array<{
        description: string;
        chain_type: string;
    }>,
    Array<{
        content: string;
    }>
]>;
/** An extraction item that carries no project takes the one its session row
 *  records, as an item queued now does (deferred-cleanup.ts). Items queued at
 *  session start by a release before 0.9.4 carry none, and the queue's unique
 *  index keeps a later item, with its project, from being queued beside one
 *  that is still waiting. Without this, an item still waiting when an install
 *  is upgraded is extracted without a project and its handoff note is not
 *  written. An item that names no session row, a row without a project, a
 *  lookup that fails: the item stays as it is. */
export declare function adoptSessionRowProject(item: {
    project_id?: string;
    surreal_session_id?: string;
}, store: Pick<SurrealStore, "queryFirst">): Promise<void>;
export declare function isJunkExtractionText(s: unknown): boolean;
export declare function handleCreateKnowledgeGems(state: GlobalPluginState, session: SessionState, args: Record<string, unknown>): Promise<{
    content: Array<{
        type: "text";
        text: string;
    }>;
}>;
interface ExtractedSkill {
    name: string;
    description: string;
    preconditions?: string;
    steps: {
        tool: string;
        description: string;
    }[];
    postconditions?: string;
}
declare function parseSkillResult(results: unknown): ExtractedSkill | null;
declare function parseCausalGraduationResult(results: unknown): ExtractedSkill[];
/** A coalesced extraction result as an object, or why it is not one. A string
 *  goes through extractModelJson (whole text, code fence, first-to-last span),
 *  the parse the write guard applies too. Exported for the regression test. */
export declare function parseExtractionResult(results: unknown): {
    ok: true;
    value: Record<string, unknown>;
} | {
    ok: false;
    error: string;
};
/** Skills one causal_graduate commit may create. The input is a few chain
 *  groups; more than this is a runaway synthesis, not more knowledge. */
export declare const GRADUATION_SKILLS_MAX = 5;
/** Characters of a synthesized step's `tool` (a tool name, not prose). */
export declare const SKILL_STEP_TOOL_MAX = 64;
/**
 * The skills a causal_graduate result would create, with every bound checked
 * up front: at most GRADUATION_SKILLS_MAX skills, each named by create_skill's
 * rule (and not a shipped skill's name), with a description, and every step's
 * tool at most SKILL_STEP_TOOL_MAX characters. Any error means nothing is
 * written (the commit is rejected as retryable) — before this, an entry
 * failing inside the write loop failed the item after earlier skills had
 * already been written. Entries that are not skill-shaped at all are still
 * dropped by the tolerant parser (traced).
 */
export declare function validateGraduationResult(results: unknown): {
    skills: ExtractedSkill[];
    errors: string[];
};
export declare const __test__: {
    parseSkillResult: typeof parseSkillResult;
    parseCausalGraduationResult: typeof parseCausalGraduationResult;
    validateGraduationResult: typeof validateGraduationResult;
};
/** The single-line normalization every soul entry passes through: an entry
 *  cannot carry a line break (or a structural tag) into the rendered block. */
export { normalizeSoulEntryText };
