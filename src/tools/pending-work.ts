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

import { randomUUID } from "node:crypto";
import type { GlobalPluginState, SessionState } from "../engine/state.js";
import type { PriorExtractions, TurnData } from "../engine/daemon-types.js";
import { validateExtraction, HANDOFF_NOTE_MAX, REFLECTION_MAX } from "../engine/daemon-types.js";
import { buildCoalescedPrompt, buildTranscript, writeExtractionResults } from "../engine/memory-daemon.js";
import { createSoul, hasSoul, checkGraduation, getQualitySignals, recordGraduationEvent } from "../engine/soul.js";
import {
  SOUL_WORK_TYPES, SOUL_EXPERIENCE_TEXT_CAP, SOUL_CONSOLIDATION_MIN, SOUL_MAX_VALIDATION_REJECTS, SOUL_CAP,
  SOUL_EVOLVE_INSTRUCTIONS, SOUL_LEGACY_SNAPSHOT_ID, SOUL_DIRECTIVE_CATEGORIES, isSoulWorkType,
  readSoulState, isSoulLive, renderSoulContent, existingSoulTexts, soulConsolidationActionable,
  validateSoulEntry, validateSoulDocument, normalizeSoulEntryText, applySoulEntry, advanceSoulWatermark,
  applySoulConsolidation, applySoulMigration, recordSoulHistory, recordSoulConsolidationFailure,
  soulConsolidateInstructions, soulMigrationInstructions, soulGenerateInstructions,
  checkLegacySnapshot, refuseStaleMigration, SOUL_RESNAPSHOT_HINT,
  type SoulState,
} from "../engine/soul-v2.js";
import { swallow, isUniqueViolation } from "../engine/errors.js";
import { clamp01 } from "../engine/math.js";
import { parseDatetimeMs } from "../engine/observability.js";
import { log } from "../engine/log.js";
import { stripStructuralTags } from "../engine/sanitize.js";
import { extractModelJson, MODEL_RESULTS_MAX_CHARS } from "../engine/model-json.js";
import { SKILL_NAME_RE } from "./create-skill.js";
import { isSeedName, isSeedForkName } from "../engine/seed-skills.js";
import { extractionRole, splitUserTurn, verifyUserQuotes, type ExtractionRole } from "../engine/quote-check.js";
import { commitKnowledge, linkConceptCrossLink } from "../engine/commit.js";
import {
  countSessionGems,
  GEMS_PER_CALL_MAX, GEMS_PER_SESSION_MAX, GEM_CONTENT_MAX, GEM_NAME_MAX, GEM_LINKS_MAX,
  GEM_SOURCE_MAX, GEM_SOURCE_TYPE_MAX, GEM_SOURCE_DESCRIPTION_MAX,
} from "../engine/write-caps.js";
import { assertRecordId, type SurrealStore, type CoreMemoryEntry } from "../engine/surreal.js";
import {
  getDrainBinding, isRegisteredDrainSession, isRetiredDrainSession, boundDrainItem, drainSessionUsesModel,
  UNREGISTERED_DRAIN_REFUSAL,
} from "../engine/drain-registry.js";
import {
  parseSegmentArg, segmentErrorResult, planFetchPayload, renderSegment, outOfRangeError, logSegmented,
  resolveFetchSegmentMaxChars, rememberSessionSegments, sessionSegmentPlan, forgetSessionSegments,
  type FetchResult,
} from "./fetch-segments.js";

import { MAX_WORK_ATTEMPTS, MAX_DRAIN_REFUNDS, PARKED_WORK_JOB } from "../engine/work-queue.js";
import { orphanProject } from "../engine/deferred-cleanup.js";
export { MAX_WORK_ATTEMPTS, MAX_DRAIN_REFUNDS, PARKED_WORK_JOB };
const MAINTENANCE_ERROR = "error";

const QUEUE_DONE = { empty: true, message: "No pending work items. You are done." };
/** Second (and later) fetch from an auto-drain session: one item per process. */
export const DRAIN_SESSION_DONE = {
  empty: true,
  message: "This session's one work item has already been handed out. There is no more work for you: stop now.",
};

// ── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Walk the .cause chain so wrapped errors (e.g. createArtifact wrapping a
 * UNIQUE-conflict cause) don't lose their inner message when stringified
 * into the JSON response the subagent reads. `String(e)` collapses to just
 * the top-level message; this walks the chain and joins them.
 *
 * Bounded by both a cycle-detection WeakSet and a fixed depth ceiling — without
 * these, a self-referencing `.cause` (legal in Node since 16; user code can
 * trivially build one) would spin the loop indefinitely and a deeply-nested
 * legitimate chain would still spend CPU producing a multi-megabyte string.
 * Reviewer probe measured 6.4s CPU + RangeError on a circular chain before
 * this guard; bound now caps at 8 cause hops + 4096 chars total.
 */
function serializeError(e: unknown): string {
  if (!(e instanceof Error)) return String(e ?? "unknown");
  const seen = new WeakSet<object>();
  seen.add(e);
  let out = e.message;
  let cur: unknown = (e as { cause?: unknown }).cause;
  let depth = 0;
  let truncated = false;
  while (cur instanceof Error && !seen.has(cur) && depth < 8) {
    seen.add(cur);
    out += ` | caused by: ${cur.message}`;
    cur = (cur as { cause?: unknown }).cause;
    depth++;
  }
  if ((cur instanceof Error && depth >= 8) || (cur && typeof cur === "object" && seen.has(cur as object))) {
    truncated = true;
  }
  if (truncated) out += " | (chain truncated)";
  if (out.length > 4096) out = out.slice(0, 4093) + "...";
  return out;
}

// ── Types ────────────────────────────────────────────────────────────────────

interface PendingWorkItem {
  id: string;
  work_type: string;
  session_id: string;
  surreal_session_id?: string;
  task_id?: string;
  project_id?: string;
  payload?: Record<string, unknown>;
  priority: number;
  // R8: ids of the causal_chain rows a causal_graduate item CLAIMED (stamped
  // graduated_at) at fetch time. Persisted as a top-level field on the
  // SCHEMALESS pending_work row so the commit handler can un-stamp them on a
  // failed / no-op synthesis (failure-recovery the K31 claim-at-fetch lacked).
  won_chain_ids?: string[];
  /** Times handed to an extractor (NONE on legacy rows = 0). */
  attempts?: number;
  /** Auto-drain session the row is bound to while processing. */
  drain_session?: string;
  // Soul work (engine/soul-v2.ts), persisted at fetch so the commit validates
  // against exactly what the model was shown (the won_chain_ids pattern).
  /** soul_evolve: ids of the experience records offered (evidence must name these). */
  soul_offered_ids?: string[];
  /** soul_evolve: newest offered created_at — the watermark a commit advances to. */
  soul_experience_until?: unknown;
  /** soul_* : the soul version the payload was built from (the commit CAS basis). */
  soul_basis_version?: number;
  /** soul_consolidate: the staged overflow this consolidation integrates. */
  soul_overflow_id?: string;
  /** soul_consolidate: "normal" | "migration". */
  soul_mode?: string;
  /** soul_consolidate / soul_generate: characters of input (sets the lower bound). */
  soul_input_chars?: number;
  /** Soul results rejected by validation so far (the model may retry). */
  validation_rejects?: number;
}

// Skill extraction JSON schema (matches skills.ts)
const skillSchema = {
  type: "object",
  properties: {
    name: { type: "string" },
    description: { type: "string" },
    preconditions: { type: "string" },
    steps: { type: "array", items: { type: "object", properties: { tool: { type: "string" }, description: { type: "string" } } } },
    postconditions: { type: "string" },
  },
  required: ["name", "description", "steps"],
};

/** Per-text cap for soul work-item inputs (reflections / causal chains /
 *  monologues). The row LIMITs bound the count but not the size — one 5KB
 *  monologue bloats the payload the drain agent must read. 600 chars covers
 *  a normal multi-sentence reflection; the extraction path's 30k transcript
 *  cap is the same idea at transcript scale. */
function capSoulInput(s: unknown): string {
  return String(s ?? "").slice(0, SOUL_EXPERIENCE_TEXT_CAP);
}

// ── coalesced_extraction payload sizing ─────────────────────────────────────
//
// 2026-09-24 root cause (memory:7o5uuue0tttmapk17mnq): the transcript budget
// used to be computed as 30000 MINUS the preamble length. Tier-0 grew past
// 30k chars (68k on the founder's install), the end index went NEGATIVE, and
// `String.slice(0, negative)` BLANKS any transcript shorter than the overshoot
// and keeps only the OLDEST head of longer ones. Every coalesced extraction
// since the crossing shipped an empty or head-only transcript, and the blank-
// transcript guard ran BEFORE the slice so it never caught it. The two budgets
// below are independent so neither can ever consume the other.

/** Turns fetched at commit to verify user quotes (wider than the payload's 50
 *  so a resumed session still holds the quoted turn). */
const QUOTE_CHECK_TURN_WINDOW = 200;
/** Chars of conversation transcript a coalesced_extraction payload carries. */
export const EXTRACTION_TRANSCRIPT_CHAR_BUDGET = 30_000;
/** Chars of tier-0 rules the extractor judges `rules_compliance` against.
 *  Equal to the tier-0 admission cap (graph-context TIER0_ADMISSION_CAP), so
 *  every admitted rule is seen. Rules over it (only possible through writers
 *  that bypass admission) are omitted WHOLE, lowest priority first, and the
 *  omission is stated inside the preamble so the judge knows what it lacks —
 *  never truncated mid-clause (a half rule cannot be judged against). */
export const EXTRACTION_RULES_CHAR_BUDGET = 60_000;
/** Tier-0 categories that are identity, not rules. The soul sections (working
 *  style / self-observations / earned values / persona) are the largest tier-0
 *  rows and say nothing about what the assistant was REQUIRED to do, so they
 *  are excluded from the compliance preamble. */
const NON_RULE_CATEGORIES: ReadonlySet<string> = new Set([...SOUL_DIRECTIVE_CATEGORIES, "identity"]);

/** The tier-0 rules the extractor judges `rules_compliance` against, as a
 *  list delivered in `data.active_rules` (separate from the turns, so a turn's
 *  text can never pose as a rule and a rule can never pose as a turn).
 *  Verbatim rule text — no per-rule truncation — fitted whole against
 *  EXTRACTION_RULES_CHAR_BUDGET in priority order; omitted rules are named in
 *  a trailing "[notice]" entry. Exported for the regression test. */
export function buildActiveRules(tier0: CoreMemoryEntry[]): string[] {
  const rules = tier0
    .filter((d) => !NON_RULE_CATEGORIES.has(String(d.category ?? "")))
    .sort((a, b) => (b.priority ?? 50) - (a.priority ?? 50));
  if (rules.length === 0) return [];
  const lines: string[] = [];
  const omitted: string[] = [];
  let used = 0;
  for (const d of rules) {
    const line = `[${d.category}] ${d.text}`;
    if (used + line.length + 1 > EXTRACTION_RULES_CHAR_BUDGET) {
      omitted.push(`${String(d.id)} (p${d.priority ?? 50}, ${d.text.length} chars, "${d.text.slice(0, 40).replace(/\s+/g, " ")}…")`);
      continue;
    }
    lines.push(line);
    used += line.length + 1;
  }
  if (omitted.length > 0) {
    lines.push(
      `[notice] ${omitted.length} lower-priority rule(s) omitted for size ` +
      `(rules budget ${EXTRACTION_RULES_CHAR_BUDGET} chars): ${omitted.join("; ")}. ` +
      `Judge compliance against the rules shown; do not penalize for rules you cannot see.`,
    );
  }
  return lines;
}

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

const TURN_TEXT_MAX = 1500;
const TURN_ATTACHED_MAX = 1000;
const TURN_RESULT_MAX = 500;

/** Build the structured turn list, text sliced as buildTranscript slices it.
 *  A user turn's `text` is only what the user typed (the same text the quote
 *  check matches against); frames attached to the prompt go to `attached`. */
export function toExtractionTurns(turns: TurnData[]): ExtractionTurn[] {
  return turns.map((t, i) => {
    const role = extractionRole(t);
    const out: ExtractionTurn = { i, role, text: "" };
    if (role === "user") {
      const { own, attached } = splitUserTurn(t.text ?? "");
      out.text = stripStructuralTags(own.slice(0, TURN_TEXT_MAX));
      const att = stripStructuralTags(attached.slice(0, TURN_ATTACHED_MAX)).trim();
      if (att) out.attached = att;
    } else {
      out.text = stripStructuralTags((t.text ?? "").slice(0, TURN_TEXT_MAX));
    }
    if (role === "tool" && t.tool_name) out.tool = stripStructuralTags(String(t.tool_name)).slice(0, 64);
    if (t.tool_result) out.tool_result = stripStructuralTags(String(t.tool_result).slice(0, TURN_RESULT_MAX));
    if (Array.isArray(t.file_paths) && t.file_paths.length > 0) {
      out.files = t.file_paths.slice(0, 20).map((f) => stripStructuralTags(String(f)).slice(0, 300));
    }
    return out;
  });
}

/** Fit the turn list into EXTRACTION_TRANSCRIPT_CHAR_BUDGET, measured as the
 *  serialized JSON. Over budget, the FIRST turn is kept (task framing: what
 *  the user asked for — the head the 2026-09-24 fix preserved) and the oldest
 *  turns after it are dropped until the list fits, so the session's ending
 *  (outcome, corrections, what is unfinished) always survives. Returns the
 *  kept turns and how many were dropped. */
export function fitTurns(
  turns: ExtractionTurn[],
  budget: number = EXTRACTION_TRANSCRIPT_CHAR_BUDGET,
): { turns: ExtractionTurn[]; elided: number } {
  const sizes = turns.map((t) => JSON.stringify(t).length);
  // Serialized array: brackets + elements + separating commas.
  const total = (n: number, sum: number) => 2 + sum + Math.max(0, n - 1);
  let sum = sizes.reduce((a, b) => a + b, 0);
  if (total(turns.length, sum) <= budget) return { turns, elided: 0 };
  // The head is kept only when it is a small share of the budget; otherwise it
  // is dropped like any other old turn.
  const keepHead = turns.length > 1 && sizes[0] <= budget / 4;
  let from = keepHead ? 1 : 0;
  let n = turns.length;
  while (from < turns.length && total(n, sum) > budget) {
    sum -= sizes[from];
    n--;
    from++;
  }
  const kept = keepHead ? [turns[0], ...turns.slice(from)] : turns.slice(from);
  return { turns: kept, elided: turns.length - kept.length };
}

// ── fetch_pending_work ───────────────────────────────────────────────────────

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
export async function countActionablePendingWork(
  store: SurrealStore,
  opts: { includeSoul?: boolean } = {},
): Promise<number> {
  if (!store.isAvailable()) return 0;
  // Rows at the retry bound are never claimed (they are parked on the next
  // fetch), so they are not actionable either.
  const rows = await store.queryFirst<{ work_type: string; n: number }>(
    `SELECT work_type, count() AS n FROM pending_work
       WHERE status = "pending" AND (active = true OR active IS NONE)
         AND (attempts ?? 0) < $max
       GROUP BY work_type`,
    { max: MAX_WORK_ATTEMPTS },
  );
  if (rows.length === 0) return 0;

  // Probe each global-eligibility condition at most once per call.
  let causalEligible: boolean | null = null;
  let soulState: SoulState | null | undefined;
  const soul = async () => {
    if (soulState === undefined) soulState = await readSoulState(store).catch(() => null);
    return soulState;
  };
  let soulGenReady: boolean | null = null;
  let total = 0;

  for (const r of rows) {
    const n = r.n ?? 0;
    // Soul work is served ONLY to a daemon-launched opus extractor (the soul
    // lane in claimNextWorkItem), never to an in-session drain — so it is
    // actionable for the auto-drain's spawn decision and never for the
    // "DRAIN NOW" banners, whose reader could not be handed it.
    if (isSoulWorkType(r.work_type) && !opts.includeSoul) continue;
    switch (r.work_type) {
      case "coalesced_extraction":
        // Content-gated at enqueue (userTurnCount >= 2); the blank-transcript
        // guard in buildWorkPayload is a rare edge we accept counting.
        total += n;
        break;
      case "causal_graduate":
        if (causalEligible === null) causalEligible = await hasEligibleCausalChains(store);
        if (causalEligible) total += n;
        break;
      case "soul_generate":
        // Zombie guard (mirrors buildWorkPayload): graduation signals are
        // volume counts that never regress, so `ready` stays true forever
        // once met — but a generate item is only actionable while NO soul
        // exists.
        if (soulGenReady === null) {
          soulGenReady = await (async () => {
            if (await hasSoul(store)) return false;
            return (await checkGraduation(store)).ready;
          })().catch(() => false);
        }
        if (soulGenReady) total += n;
        break;
      case "soul_evolve":
        if (await hasNewSoulExperience(store, await soul())) total += n;
        break;
      case "soul_consolidate":
        if (soulConsolidationActionable(await soul())) total += Math.min(n, 1);
        break;
      default:
        // Unknown work types self-complete empty in buildWorkPayload (they
        // never yield knowledge), so they are NOT actionable — counting them
        // would re-create the empty-drain banner this function exists to kill.
        break;
    }
  }
  return total;
}

/** ≥1 ungraduated chain_type with ≥3 high-confidence successful chains.
 *  Mirrors buildWorkPayload case "causal_graduate". */
async function hasEligibleCausalChains(store: SurrealStore): Promise<boolean> {
  try {
    const groups = await store.queryFirst<{ chain_type: string; cnt: number }>(
      `SELECT chain_type, count() AS cnt FROM causal_chain
         WHERE success = true AND confidence >= 0.7 AND graduated_at IS NONE
         GROUP BY chain_type`,
    );
    return groups.some(g => (g.cnt ?? 0) >= 3);
  } catch { return false; }
}

/** The watermark new soul experience is measured from: the v2 watermark, or
 *  (a soul that never had one) its last update. */
function soulSince(s: SoulState): unknown {
  return s.experienceWatermark ?? s.updatedAt;
}

/** The v2 soul is live, nothing is staged or consolidating, and there is
 *  experience (reflection / causal_chain / monologue) newer than its
 *  watermark. Mirrors buildWorkPayload case "soul_evolve". */
async function hasNewSoulExperience(store: SurrealStore, s: SoulState | null): Promise<boolean> {
  try {
    if (!isSoulLive(s) || s.overflow || s.consolidation?.state === "pending") return false;
    const since = soulSince(s);
    if (since === null || since === undefined) return false;
    const [r, c, m] = await Promise.all([
      store.queryFirst<{ n: number }>(`SELECT count() AS n FROM reflection WHERE created_at > <datetime>$since GROUP ALL`, { since }).catch(() => [] as { n: number }[]),
      store.queryFirst<{ n: number }>(`SELECT count() AS n FROM causal_chain WHERE created_at > <datetime>$since GROUP ALL`, { since }).catch(() => [] as { n: number }[]),
      store.queryFirst<{ n: number }>(`SELECT count() AS n FROM monologue WHERE timestamp > <datetime>$since GROUP ALL`, { since }).catch(() => [] as { n: number }[]),
    ]);
    return (r[0]?.n ?? 0) + (c[0]?.n ?? 0) + (m[0]?.n ?? 0) > 0;
  } catch { return false; }
}

/**
 * Revert a claimed row to "pending", or park it once it has used up its
 * attempts — one atomic check-and-act. The compound UNIQUE on
 * (session_id, work_type, status) means we can't blindly UPDATE status to
 * "pending" because that revives a duplicate when a sibling row for the same
 * (session_id, work_type) already exists in ANY status. A revived row would
 * later collide at commit_work_results time when it transitions to
 * "completed" (or "failed") and the sibling terminal row already occupies
 * that triple (canonical symptom 2026-05-15: "Database index
 * pw_session_worktype_status_unique already contains [262f8e79-...,
 * soul_evolve, completed]" on every fetch). The index only constrains the
 * TARGET triple, so only a sibling already in the target status blocks the
 * move: a pending sibling blocks a revert (it will do this work), a parked
 * sibling blocks a park. Then this row is the redundant copy and is archived;
 * otherwise it is parked at MAX_WORK_ATTEMPTS or returned to the queue.
 * A later terminal transition is safe either way: markTerminal archives a row
 * whose terminal triple is already held.
 *
 * Until 2026-12 ANY active sibling (completed, failed, parked) archived the
 * row: a resumed session's second extraction, whose first run had completed,
 * was silently archived by its first API blip and never claimed again.
 *
 * v0.7.95 append-only: the sibling branch was a DELETE; it now soft-archives
 * via active=false + archive_reason so the forensic trail survives.
 *
 * `guard` is appended to every UPDATE (e.g. `WHERE status = "processing" AND
 * drain_session = $ds`) so a revert can only touch the claim it was meant for.
 * Bindings: $sid, $wt, $max, $reason, $archiveReason (+ whatever the guard
 * names).
 */
function revertOrParkSql(id: string, guard: string): string {
  return `BEGIN TRANSACTION;
     LET $attempts = (SELECT VALUE attempts FROM ${id})[0] ?? 0;
     LET $target = IF $attempts >= $max THEN "parked" ELSE "pending" END;
     LET $siblings = (SELECT id FROM pending_work
       WHERE session_id = $sid AND work_type = $wt AND status = $target AND id != ${id}
         AND (active = true OR active IS NONE) LIMIT 1);
     IF array::len($siblings) > 0 THEN
       UPDATE ${id} SET
         active = false,
         archived_at = time::now(),
         completed_at = time::now(),
         archived_status = $target,
         archive_reason = $archiveReason${guard}
     ELSE IF $target = "parked" THEN
       UPDATE ${id} SET status = "parked", parked_at = time::now(), parked_reason = $reason${guard}
     ELSE
       UPDATE ${id} SET status = "pending", drain_session = NONE, validation_rejects = NONE${guard}
     END;
     COMMIT TRANSACTION;`;
}

/** Write the maintenance_runs error row + log line for a newly parked item.
 *  Best-effort: failing to RECORD a park must never break the claim path. */
async function recordParkEvent(state: GlobalPluginState, workId: string, workType: string, reason: string): Promise<void> {
  log.warn(`[pending_work] PARKED ${workType} (${workId}) after ${MAX_WORK_ATTEMPTS} attempts: ${reason}. It will not be retried until unparked (node scripts/unpark-work.mjs).`);
  try {
    await state.store.queryExec(`CREATE maintenance_runs CONTENT $data`, {
      data: {
        job: PARKED_WORK_JOB,
        // maintenance_runs status, not a pending_work one (kept out of the
        // literal `status: "…"` shape the schema-drift test scans for).
        status: MAINTENANCE_ERROR,
        rows_affected: 1,
        duration_ms: 0,
        error: (`${workType} ${workId} parked after ${MAX_WORK_ATTEMPTS} attempts without a commit (${reason}); ` +
          `it is kept but no longer retried — inspect and requeue with node scripts/unpark-work.mjs`).slice(0, 600),
      },
    });
  } catch (e) { swallow("pending-work:recordPark", e); }
}

/** After a revert-or-park transaction: record a park if that is what happened. */
async function noteIfParked(state: GlobalPluginState, workId: string, reason: string): Promise<"parked" | "other"> {
  const after = await state.store.queryFirst<{ status?: string; work_type?: string; active?: boolean }>(
    `SELECT status, work_type, active FROM ${workId}`,
  ).catch(() => [] as { status?: string; work_type?: string; active?: boolean }[]);
  const row = after[0];
  if (row?.status === "parked" && row.active !== false) {
    await recordParkEvent(state, workId, String(row.work_type ?? "?"), reason);
    // A consolidation whose extractor never commits (crash, refusal, timeout)
    // counts as a consolidation failure too: the backoff and the stall limit
    // then bound how often it is re-enqueued.
    if (row.work_type === "soul_consolidate") {
      await recordSoulConsolidationFailure(state.store, `work item parked: ${reason}`)
        .catch((e) => swallow.warn("pending-work:soulParkFailure", e));
    }
    return "parked";
  }
  return "other";
}

/**
 * Stale recovery: rows stuck in "processing"/"committing" for more than 10
 * minutes (a crashed or killed extractor) go back to the queue — or are parked
 * once they have used up their attempts.
 */
async function recoverStaleWork(state: GlobalPluginState): Promise<void> {
  const { store } = state;
  try {
    // ORDER BY created_at ASC: without this, the sibling SELECT below
    // picks at random. Under multi-stuck conditions that can DELETE the
    // wrong row. Stable ordering ensures the oldest stuck row is recovered
    // first, matching FIFO intuition.
    const stuck = await store.queryFirst<{ id: string; session_id: string; work_type: string; won_chain_ids?: string[] }>(
      // M2: key the stale window off processing_started_at (when the row was
      // CLAIMED), falling back to created_at for legacy rows — otherwise a
      // long-but-healthy extraction created >10m ago but claimed seconds ago
      // is wrongly reverted while the drainer is still working it (feeds the
      // C1 double-write). Also catch the transient "committing" state so a
      // crash between the commit-CAS and markTerminal can't wedge a row.
      // S5: also SELECT won_chain_ids — a stuck causal_graduate row claimed
      // (graduated_at-stamped) its chains at fetch time; recovering the work
      // item must also un-stamp those chains or they strand permanently.
      `SELECT id, session_id, work_type, won_chain_ids FROM pending_work
         WHERE (status = "processing" OR status = "committing")
           AND (processing_started_at ?? created_at) < time::now() - 10m
           AND (active = true OR active IS NONE)
         ORDER BY created_at ASC`,
    );
    for (const row of stuck as { id: string; session_id: string; work_type: string; won_chain_ids?: string[] }[]) {
      try {
        assertRecordId(String(row.id));
        // S5: lost-RPC / crash between a causal_graduate fetch-claim and its
        // commit leaves the work item stuck AND its won chains graduated_at-
        // stamped but never synthesized into a skill — the commit-path R8
        // un-stamp (handleCommitWorkResults catch / no-op) never ran because
        // no commit arrived. Re-open those chains here BEFORE reverting/
        // archiving the work item, mirroring the commit-path un-stamp helper,
        // so a later causal_graduate fetch retries them instead of stranding
        // them. Idempotent (resets only still-stamped rows) and best-effort:
        // a failed un-stamp just defers retry until new chains re-cross the
        // cnt>=3 bar (same fallback as the commit-path R8 recovery).
        if (row.work_type === "causal_graduate") {
          await unstampGraduatedChains(
            { id: String(row.id), won_chain_ids: row.won_chain_ids } as PendingWorkItem,
            state,
          ).catch(err => swallow.warn("pending-work:stale-recovery-unstamp", err));
        }
        const reason = "stale: no commit within 10 minutes of the claim";
        await store.queryExec(revertOrParkSql(String(row.id), ""), {
          sid: row.session_id, wt: row.work_type, max: MAX_WORK_ATTEMPTS,
          reason, archiveReason: "stale_recovery_sibling_won",
        });
        await noteIfParked(state, String(row.id), reason);
      } catch (e) { swallow.warn("pending-work:stale-recovery-row", e); }
    }
  } catch (e) { swallow.warn("pending-work:stale-recovery", e); }
}

/**
 * Park pending rows that already reached the retry bound (the claim below
 * never takes them, and countActionablePendingWork ignores them, so left as
 * "pending" they would sit invisible). The 'parked' triple is subject to the
 * same (session, work_type, status) UNIQUE index as the terminal statuses, so
 * this mirrors markTerminal's sibling handling: if an active parked sibling
 * already exists, this row is the redundant copy and is soft-archived.
 */
async function parkExhaustedPending(state: GlobalPluginState): Promise<void> {
  const { store } = state;
  try {
    const rows = await store.queryFirst<{ id: string; session_id: string; work_type: string }>(
      `SELECT id, session_id, work_type FROM pending_work
         WHERE status = "pending" AND (active = true OR active IS NONE)
           AND (attempts ?? 0) >= $max
         LIMIT 50`,
      { max: MAX_WORK_ATTEMPTS },
    );
    for (const row of rows) {
      try {
        const id = String(row.id);
        assertRecordId(id);
        const reason = `reached ${MAX_WORK_ATTEMPTS} attempts while pending`;
        await store.queryExec(
          `BEGIN TRANSACTION;
           LET $siblings = (SELECT id FROM pending_work
             WHERE session_id = $sid AND work_type = $wt AND status = "parked" AND id != ${id}
               AND (active = true OR active IS NONE) LIMIT 1);
           IF array::len($siblings) > 0 THEN
             UPDATE ${id} SET
               active = false,
               archived_at = time::now(),
               archived_status = "parked",
               archive_reason = "park_sibling_canonical",
               parked_at = time::now(),
               parked_reason = $reason
             WHERE status = "pending"
           ELSE
             UPDATE ${id} SET status = "parked", parked_at = time::now(), parked_reason = $reason
             WHERE status = "pending"
           END;
           COMMIT TRANSACTION;`,
          { sid: row.session_id, wt: row.work_type, reason },
        );
        await noteIfParked(state, id, reason);
      } catch (e) { swallow.warn("pending-work:park-exhausted-row", e); }
    }
  } catch (e) { swallow.warn("pending-work:park-exhausted", e); }
}

/**
 * Return a claimed row to the queue right away (or park it, at the retry
 * bound) instead of waiting for the 10-minute stale recovery. Used when the
 * payload build throws, and by the auto-drain when its child exits without
 * committing. `drainSession` restricts the revert to the claim that session
 * holds; `countAttempt` charges an attempt first (for a claim that never
 * reached the point where attempts are counted); `refundAttempt` takes back
 * the one a drain fetch charged. Best-effort, never throws.
 */
export async function revertClaimedItem(
  state: GlobalPluginState,
  workId: string,
  opts: { reason: string; drainSession?: string; countAttempt?: boolean; refundAttempt?: boolean },
): Promise<"reverted" | "parked" | "archived" | "noop"> {
  try {
    assertRecordId(workId);
    const rows = await state.store.queryFirst<PendingWorkItem & { status?: string; active?: boolean }>(
      `SELECT id, session_id, work_type, won_chain_ids, status, drain_session, active FROM ${workId}`,
    );
    const row = rows[0];
    if (!row || row.status !== "processing" || row.active === false) return "noop";
    if (opts.drainSession !== undefined && row.drain_session !== opts.drainSession) return "noop";
    const dsBinding = opts.drainSession !== undefined ? { ds: opts.drainSession } : {};
    const guard = opts.drainSession !== undefined
      ? ` WHERE status = "processing" AND drain_session = $ds`
      : ` WHERE status = "processing"`;
    if (opts.countAttempt) {
      await state.store.queryExec(`UPDATE ${workId} SET attempts = (attempts ?? 0) + 1${guard}`, dsBinding);
    } else if (opts.refundAttempt) {
      // The auto-drain's refund of the attempt the fetch charged, when the run
      // failed for reasons outside the item (non-zero exit, an API/transport
      // error on stderr): applied before the park decision, so a short outage
      // parks nothing. At most MAX_DRAIN_REFUNDS per item, counted on the row
      // (final review N1): an item that itself makes the CLI fail is charged
      // from then on and parked, instead of being refunded forever.
      const refunded = await state.store.queryFirst<{ id: string }>(
        `UPDATE ${workId} SET attempts = math::max([0, (attempts ?? 0) - 1]), refunds = (refunds ?? 0) + 1${guard} AND (refunds ?? 0) < $maxRefunds RETURN AFTER`,
        { ...dsBinding, maxRefunds: MAX_DRAIN_REFUNDS },
      );
      if (refunded.length === 0) {
        log.warn(`[pending_work] ${workId}: already refunded ${MAX_DRAIN_REFUNDS} times — this failure is charged (${opts.reason})`);
      }
    }
    if (row.work_type === "causal_graduate") {
      await unstampGraduatedChains(row, state).catch(err => swallow.warn("pending-work:revert-unstamp", err));
    }
    await state.store.queryExec(revertOrParkSql(workId, guard), {
      sid: row.session_id, wt: row.work_type, max: MAX_WORK_ATTEMPTS,
      reason: opts.reason, archiveReason: "revert_sibling_won", ...dsBinding,
    });
    if ((await noteIfParked(state, workId, opts.reason)) === "parked") return "parked";
    const after = await state.store.queryFirst<{ status?: string; active?: boolean }>(`SELECT status, active FROM ${workId}`);
    if (after[0]?.active === false) return "archived";
    return after[0]?.status === "pending" ? "reverted" : "noop";
  } catch (e) {
    swallow.warn("pending-work:revertClaimedItem", e);
    return "noop";
  }
}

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
export async function claimNextWorkItem(
  state: GlobalPluginState,
  opts: { drainSession?: string; lane?: "soul" | "normal" } = {},
): Promise<ClaimResult> {
  const { store } = state;
  // Soul lane: soul_generate / soul_evolve / soul_consolidate are handed ONLY
  // to an extractor this daemon launched itself with --model opus (registered
  // in drain-registry before the claim, so a session cannot claim the lane by
  // saying so). Every other claimer — an in-session fetch, a non-opus drain —
  // gets the normal lane, which never contains a soul item.
  const soulLane = opts.lane === "soul";
  if (soulLane && !drainSessionUsesModel(opts.drainSession, "opus")) {
    throw new Error("the soul lane is only served to a registered opus drain session");
  }
  await recoverStaleWork(state);
  await parkExhaustedPending(state);

  const drain = opts.drainSession !== undefined;
  // validation_rejects counts malformed commits within ONE attempt: a new
  // claim starts with the full RESULT_MAX_REJECTS budget (final review N8 — a
  // re-claimed item used to fail on its first malformed reply). Per item the
  // total stays bounded: at most MAX_WORK_ATTEMPTS charged attempts (plus
  // MAX_DRAIN_REFUNDS refunded ones), each ending at its third reject.
  const claimSet = drain
    ? `drain_session = $ds, validation_rejects = NONE`
    : `attempts = (attempts ?? 0) + 1, drain_session = NONE, validation_rejects = NONE`;
  const laneFilter = soulLane ? `work_type IN $soulTypes` : `work_type NOT IN $soulTypes`;

  // 0.7.119 skip-ahead loop: several payload builders SELF-COMPLETE their
  // item when nothing is eligible (causal_graduate with no ungraduated
  // chains, soul_evolve with no new experience, blank-transcript
  // extraction) and return `empty:true`. Handing that to the drain agent
  // burned a full agent round-trip per empty item, and the agent narrating
  // "the work was empty" per item read like a pipeline failure (founder
  // report 2026-06-11). Loop past self-completed items daemon-side; only a
  // REAL payload or the final done-message reaches the agent. Bounded so a
  // pathological queue of empties can't spin forever.
  const MAX_SELF_COMPLETED_SKIPS = 10;
  for (let pass = 0; ; pass++) {
    // Claim the highest-priority pending item. SELECT-then-conditional-
    // UPDATE: the WHERE status="pending" on the UPDATE acts as an
    // optimistic lock so concurrent claimers don't double-process.
    const candidates = await store.queryFirst<{ id: string }>(
      `SELECT id FROM pending_work
         WHERE status = "pending"
           AND (active = true OR active IS NONE)
           AND (attempts ?? 0) < $max
           AND ${laneFilter}
         ORDER BY priority ASC, created_at ASC LIMIT 3`,
      { max: MAX_WORK_ATTEMPTS, soulTypes: [...SOUL_WORK_TYPES] },
    );
    if (candidates.length === 0) return { workId: null, payload: { ...QUEUE_DONE } };

    let item: PendingWorkItem | null = null;
    for (const candidate of candidates) {
      const claimedId = String(candidate.id);
      assertRecordId(claimedId);
      // Direct interpolation safe: assertRecordId validates format above.
      // WHERE status="pending" ensures only the first claimer wins the race.
      const items = await store.queryFirst<PendingWorkItem>(
        `UPDATE ${claimedId} SET status = "processing", processing_started_at = time::now(), ${claimSet} WHERE status = "pending" AND (attempts ?? 0) < $max AND ${laneFilter} RETURN AFTER`,
        drain
          ? { max: MAX_WORK_ATTEMPTS, ds: opts.drainSession, soulTypes: [...SOUL_WORK_TYPES] }
          : { max: MAX_WORK_ATTEMPTS, soulTypes: [...SOUL_WORK_TYPES] },
      );
      if (items.length > 0) {
        item = items[0];
        break;
      }
    }

    if (!item) return { workId: null, payload: { ...QUEUE_DONE } };
    const workId = String(item.id);
    log.info(`[pending_work] Claimed ${item.work_type} (${workId})${drain ? ` for drain session ${opts.drainSession}` : ""}${soulLane ? " (soul lane, opus)" : ""}`);

    let result: Record<string, unknown>;
    try {
      result = await buildWorkPayload(item, state);
    } catch (e) {
      // A payload that cannot be built must not sit "processing" for the
      // 10-minute stale window, and an item whose build always throws must
      // not loop forever: revert now, charging the attempt on the drain path
      // (where the claim did not).
      await revertClaimedItem(state, workId, {
        reason: `payload build failed: ${serializeError(e).slice(0, 200)}`,
        drainSession: opts.drainSession,
        countAttempt: drain,
      });
      throw e;
    }
    if ((result as { empty?: boolean }).empty === true && pass < MAX_SELF_COMPLETED_SKIPS) {
      // Builder already marked the item terminal — move on to real work.
      log.info(`[pending_work] ${item.work_type} (${workId}) self-completed empty — skipping ahead`);
      continue;
    }
    return { workId, payload: result };
  }
}

/** fetch_pending_work for a registered auto-drain session: its one bound
 *  item, and nothing else ever. The attempt is counted on the first fetch —
 *  the moment a model receives the payload — and the stale window restarts.
 *
 *  Idempotent: a repeated fetch from the same session gets the SAME payload
 *  again, without a second charge, while the row is still "processing" under
 *  this session id. The relay retries a call once after a transient IPC error;
 *  when the first response was lost after the serve, the retry used to get
 *  "done", the child stopped, and the item was reverted with the attempt
 *  charged for nothing. Once the row is committed, reverted or re-claimed,
 *  every fetch is "done". */
async function serveBoundDrainItem(
  state: GlobalPluginState,
  sessionId: string,
  segment: number | undefined,
): Promise<FetchResult> {
  const { store } = state;
  if (!store.isAvailable()) return text("Database unavailable. Cannot fetch pending work.");
  const bound = boundDrainItem(sessionId);
  if (!bound) return text(JSON.stringify(DRAIN_SESSION_DONE));
  const { binding, workId, payload } = bound;
  try {
    assertRecordId(workId);
    const first = binding.charge === null;
    if (first) {
      // Concurrent fetches share this one charge (never two attempts per launch).
      binding.charge = store.queryFirst<{ id: string }>(
        `UPDATE ${workId} SET attempts = (attempts ?? 0) + 1, processing_started_at = time::now()
           WHERE status = "processing" AND drain_session = $ds RETURN AFTER`,
        { ds: sessionId },
      ).then((owned) => {
        if (owned.length > 0) binding.charged = true;
        return owned.length > 0;
      });
    }
    let owned: boolean;
    try {
      owned = await binding.charge!;
    } catch (e) {
      // The charge itself failed: let a retry charge again.
      binding.charge = null;
      throw e;
    }
    if (owned && !first) {
      // A repeat fetch: serve only while the row is still this session's claim
      // (not yet committed, reverted or re-claimed).
      const still = await store.queryFirst<{ id: string }>(
        `SELECT id FROM ${workId} WHERE status = "processing" AND drain_session = $ds`,
        { ds: sessionId },
      );
      owned = still.length > 0;
    }
    // The claim was lost (recovered and re-claimed elsewhere) or the item is
    // already committed: hand out nothing rather than a payload whose commit
    // would be refused.
    if (!owned) {
      if (first) log.warn(`[pending_work] drain session ${sessionId}: bound item ${workId} is no longer held by it — serving nothing`);
      return text(JSON.stringify(DRAIN_SESSION_DONE));
    }
    // Large payloads are delivered in segments (fetch-segments.ts). Every
    // segment is a slice of THIS bound payload, served under the same charge
    // and the same row-ownership check as a whole fetch: segment k never
    // claims, re-builds or charges anything.
    const budget = resolveFetchSegmentMaxChars();
    const planned = planFetchPayload(payload, budget);
    const k = segment ?? 1;
    let result: FetchResult;
    if ("whole" in planned) {
      if (k !== 1) return segmentErrorResult(outOfRangeError(workId, k, 1));
      result = planned.whole;
    } else {
      const r = renderSegment(planned.plan, k);
      if (!r) return segmentErrorResult(outOfRangeError(workId, k, planned.plan.slices.length));
      if (k === 1) logSegmented(planned.plan, budget, `drain session ${sessionId}`);
      result = r;
    }
    binding.served = true;
    const what = "plan" in planned ? ` (segment ${k} of ${planned.plan.slices.length})` : "";
    log.info(`[pending_work] ${first || k > 1 ? "served" : "re-served (repeat fetch)"} ${workId}${what} to drain session ${sessionId}`);
    return result;
  } catch (e) {
    log.error("[pending_work] drain fetch error:", e);
    return text(JSON.stringify({ error: serializeError(e) }));
  }
}

/** Drop a session's continuable segmented item when the session is removed
 *  (once per GlobalPluginState; mock states without the hook are skipped). */
const segmentHookedStates = new WeakSet<GlobalPluginState>();
function ensureSegmentSessionHook(state: GlobalPluginState): void {
  if (segmentHookedStates.has(state) || typeof state?.onSessionRemoved !== "function") return;
  segmentHookedStates.add(state);
  state.onSessionRemoved((sid) => forgetSessionSegments(sid));
}

export async function handleFetchPendingWork(
  state: GlobalPluginState,
  session: SessionState,
  args: Record<string, unknown>,
): Promise<FetchResult> {
  const { store } = state;
  const sessionId = session?.sessionId;

  // A malformed `segment` is answered with an error before anything is
  // claimed, charged or read.
  const seg = parseSegmentArg(args?.segment);

  // An auto-drain child gets its one bound item and nothing else; a finished
  // one gets nothing at all (the daemon's tool gate refuses it first; this is
  // the handler-level backstop).
  if (isRegisteredDrainSession(sessionId)) {
    return seg.ok ? serveBoundDrainItem(state, sessionId!, seg.segment) : segmentErrorResult(seg.error);
  }
  if (isRetiredDrainSession(sessionId)) return text(UNREGISTERED_DRAIN_REFUSAL);
  if (!seg.ok) return segmentErrorResult(seg.error);

  // An in-session continuation: slice k of the item this session most
  // recently fetched. Claims nothing and touches no row.
  const budget = resolveFetchSegmentMaxChars();
  if (seg.segment !== undefined && sessionId) {
    const plan = sessionSegmentPlan(sessionId);
    if (plan) {
      const r = renderSegment(plan, seg.segment);
      if (!r) return segmentErrorResult(outOfRangeError(plan.workId, seg.segment, plan.slices.length));
      log.info(`[pending_work] served segment ${seg.segment} of ${plan.slices.length} of ${plan.workId} to session ${sessionId}`);
      return r;
    }
  }
  if (seg.segment !== undefined && seg.segment > 1) {
    return segmentErrorResult(
      `There is no segmented work item to continue for this session (nothing fetched yet, already committed, or expired). ` +
      `Call fetch_pending_work with no arguments to get an item.`,
    );
  }

  if (!store.isAvailable()) {
    return text("Database unavailable. Cannot fetch pending work.");
  }

  try {
    const { payload } = await claimNextWorkItem(state);
    const planned = planFetchPayload(payload, budget);
    if (sessionId) forgetSessionSegments(sessionId); // one item per session
    if ("whole" in planned) return planned.whole;
    logSegmented(planned.plan, budget, `session ${sessionId ?? "(none)"}`);
    if (sessionId) {
      ensureSegmentSessionHook(state);
      rememberSessionSegments(sessionId, planned.plan);
    }
    return renderSegment(planned.plan, 1)!;
  } catch (e) {
    log.error("[pending_work] fetch error:", e);
    return text(JSON.stringify({ error: serializeError(e) }));
  }
}

/**
 * Atomically transition a pending_work row to a terminal status.
 *
 * The compound UNIQUE index pw_session_worktype_status_unique on
 * (session_id, work_type, status) means a naive UPDATE-to-terminal collides
 * when a sibling row already occupies the target triple. Canonical
 * pre-v0.7.75 symptom: fetch_pending_work returns "Database index
 * pw_session_worktype_status_unique already contains
 * [..., soul_evolve, completed]" when an early-exit UPDATE...SET
 * status="completed" runs against a row whose (session, work_type) already
 * has a completed sibling. Resolution: pre-check for a sibling row at
 * (session_id, work_type, target_status) excluding self. If one exists,
 * DELETE this row (the sibling is canonical). Otherwise UPDATE to terminal.
 *
 * Use this for every UPDATE-to-terminal call site (early-exits in
 * buildWorkPayload and the success/failure paths in handleCommitWorkResults).
 * The stale-recovery transaction in handleFetchPendingWork above uses the
 * same pattern for stuck-processing rows.
 *
 * R9: `guardToken` makes the terminal transition ownership-gated. The K15
 * `stillOwned` pre-check in handleCommitWorkResults is a snapshot taken BEFORE
 * a multi-minute commitResults; if the row is reclaimed by another drainer
 * DURING that window (its committing_token changes), an UNGUARDED
 * markTerminal(completed) would still stamp this row completed → the residual
 * C1 double-write. When guardToken is passed, the terminal UPDATE itself
 * carries `WHERE status="committing" AND committing_token=$guard`, so the
 * stamp lands ONLY if we still own the row at write time. Zero matched rows
 * means EITHER "reclaimed mid-write" (→ false, caller discards) OR "our own
 * withRetry re-fire already stamped it server-side" (S4) — disambiguated by a
 * confirmation SELECT for our own terminal state+token (mirrors K41
 * self-recognition): if the row is already in OUR terminal status with OUR
 * token, the earlier retried write succeeded → returns true. Callers that pass
 * NO guardToken (buildWorkPayload's self-complete early-exits, which act on a
 * row freshly claimed in "processing") keep the original unconditional
 * behavior. Returns true when the row was terminalized or archived by THIS
 * call, false only when a guardToken was supplied and no longer matched.
 */
async function markTerminal(
  state: GlobalPluginState,
  workId: string,
  sessionId: string,
  workType: string,
  status: "completed" | "failed",
  guardToken?: string,
): Promise<boolean> {
  assertRecordId(workId);
  // v0.7.95 append-only: was DELETE on terminal-sibling collision — now
  // soft-archives. Sibling already occupies the canonical (session, work,
  // status) triple, so this row is the duplicate; preserve the forensic trail
  // via UPDATE active=false. `archived_status` records the intended terminal
  // status for audit WITHOUT setting `status` (which would collide on the
  // (session,work_type,status) UNIQUE index — the very reason this branch
  // archives instead). (audit C4)
  //
  // R9 ownership gate: when guardToken is supplied the ELSE branch's UPDATE
  // matches only a row still in "committing" carrying THIS token. The
  // returned $changed array (RETURN AFTER) is empty when the gate didn't
  // match — i.e. the row was reclaimed/terminalized by someone else
  // mid-commit — and we report false so the caller discards its outcome.
  // The sibling-archive branch is NOT gated: if a canonical sibling already
  // holds the triple, this row is redundant regardless of who owns it, and
  // archiving it (active=false) can never double-write knowledge.
  try {
    if (!guardToken) {
      // UNGUARDED path (buildWorkPayload self-complete early-exits): unchanged
      // from the original — a fire-and-forget BEGIN/COMMIT via queryExec. These
      // callers act on a row they JUST claimed in "processing", so there is no
      // mid-write reclaim to defend against and no return value to read.
      await state.store.queryExec(
        `BEGIN TRANSACTION;
         LET $siblings = (SELECT id FROM pending_work
           WHERE session_id = $sid AND work_type = $wt AND status = $st AND id != ${workId}
             AND (active = true OR active IS NONE) LIMIT 1);
         IF array::len($siblings) > 0 THEN
           UPDATE ${workId} SET
             active = false,
             archived_at = time::now(),
             completed_at = time::now(),
             archived_status = $st,
             archive_reason = "terminal_sibling_canonical"
         ELSE
           UPDATE ${workId} SET status = $st, completed_at = time::now()
         END;
         COMMIT TRANSACTION;`,
        { sid: sessionId, wt: workType, st: status },
      );
      return true;
    }
    // GUARDED path (R9, commit success/failure): the ELSE-branch UPDATE is
    // ownership-gated — it matches only a row STILL in "committing" carrying
    // OUR token. If a reclaim flipped the token mid-commit the UPDATE matches
    // no row and $changed is empty → we report false so the caller discards a
    // completion it no longer owns. The return value is read back via
    // queryMulti's LET + conditional-UPDATE + `RETURN { … }` shape (the proven
    // maintenance.ts purgeStalePendingWork / purgeEmbedCache idiom). No
    // explicit BEGIN/COMMIT: the statements run in one request and the C2
    // UNIQUE-collision race is still caught below by isUniqueViolation — the
    // wrapper transaction never prevented that collision, the catch did.
    const res = await state.store.queryMulti<{ changed: number; archived: number }>(
      `LET $siblings = (SELECT id FROM pending_work
         WHERE session_id = $sid AND work_type = $wt AND status = $st AND id != ${workId}
           AND (active = true OR active IS NONE) LIMIT 1);
       LET $archived = (IF array::len($siblings) > 0 THEN
         (UPDATE ${workId} SET
           active = false,
           archived_at = time::now(),
           completed_at = time::now(),
           archived_status = $st,
           archive_reason = "terminal_sibling_canonical" RETURN AFTER)
       ELSE [] END);
       LET $changed = (IF array::len($siblings) > 0 THEN []
         ELSE (UPDATE ${workId} SET status = $st, completed_at = time::now()
           WHERE status = "committing" AND committing_token = $guard RETURN AFTER) END);
       RETURN { changed: array::len($changed), archived: array::len($archived) };`,
      { sid: sessionId, wt: workType, st: status, guard: guardToken },
    );
    // Gate matched nothing AND nothing was archived → EITHER the row was
    // reclaimed mid-write (genuine C1 discard) OR this is our OWN withRetry
    // re-fire: queryMulti wraps the statement in withRetry, and a deadline'd
    // write MAY have executed server-side (flipping status="committing" →
    // status=$st, committing_token still ours) before the response was lost.
    // The re-fire then finds status already $st, so the
    // `WHERE status="committing"` gate matches nothing — a genuinely-completed
    // commit would be misreported false/skipped (S4). Mirror the K41
    // committing_token self-recognition: confirm whether the row is ALREADY in
    // OUR terminal state carrying OUR token. If so, our earlier (retried) write
    // stamped it → return true (genuine success). Only when the row is NOT in
    // our terminal state with our token is it genuinely reclaimed → false.
    if ((res?.changed ?? 0) === 0 && (res?.archived ?? 0) === 0) {
      const mine = await state.store.queryFirst<{ id: string }>(
        `SELECT id FROM ${workId} WHERE status = $st AND committing_token = $guard`,
        { st: status, guard: guardToken },
      ).catch(() => [] as { id: string }[]);
      // Our own prior retried write already terminalized this row with our
      // token → genuine success, not a reclaim.
      if (mine.length > 0) return true;
      return false;
    }
    return true;
  } catch (e) {
    // C2: the LET $siblings check is a snapshot read. Under concurrency two
    // terminal transitions for the same (session, work_type, status) can both
    // see no sibling, both take the ELSE branch, and the second COMMIT violates
    // the UNIQUE index. Pre-fix that threw and left this row stuck in
    // "processing", wedging the claim path. A sibling now demonstrably holds the
    // canonical triple, so archive this row instead of re-throwing.
    if (isUniqueViolation(e)) {
      await state.store.queryExec(
        `UPDATE ${workId} SET active = false, archived_at = time::now(), completed_at = time::now(), archived_status = $st, archive_reason = "terminal_unique_race_lost"`,
        { st: status },
      ).catch(err => swallow.warn("markTerminal:raceArchive", err));
      // A sibling holds the canonical triple — this row is archived, not
      // reclaimed-out-from-under-us. The caller's outcome stays committed.
      return true;
    }
    throw e;
  }
}

/** Persist what a soul payload was built from onto its pending_work row
 *  (SCHEMALESS, top-level fields — the won_chain_ids pattern), and mirror it
 *  on the in-memory item. The commit validates against exactly this. */
async function persistSoulItemFields(
  item: PendingWorkItem,
  state: GlobalPluginState,
  fields: Partial<Pick<PendingWorkItem, "soul_offered_ids" | "soul_experience_until" | "soul_basis_version" | "soul_overflow_id" | "soul_mode" | "soul_input_chars">>,
): Promise<void> {
  assertRecordId(String(item.id));
  const sets = Object.keys(fields).map((k) => `${k} = $${k}`);
  if (sets.length === 0) return;
  // Field names come from the typed key set above, never from input.
  await state.store.queryExec(`UPDATE ${item.id} SET ${sets.join(", ")}`, fields as Record<string, unknown>);
  Object.assign(item, fields);
}

async function buildWorkPayload(
  item: PendingWorkItem,
  state: GlobalPluginState,
): Promise<Record<string, unknown>> {
  const { store } = state;

  switch (item.work_type) {
    case "coalesced_extraction": {
      const payload = (item.payload ?? {}) as { turn_count?: number; include_handoff?: boolean; include_reflection?: boolean };
      const turns: TurnData[] = await store.getSessionTurnsRich(item.session_id, 50);
      const transcript = buildTranscript(turns);
      // 0.7.119: blank-transcript guard at FETCH time. Enqueue-side gates
      // (userTurnCount >= 2) cover the normal path, but archival races,
      // pruned turns, and legacy items can still yield nothing here — and
      // asking an LLM to extract from a blank transcript is how the
      // 2026-06-10 apology-junk rows were born. Self-complete instead.
      if (turns.length === 0 || transcript.trim().length < 40) {
        await markTerminal(state, item.id, item.session_id, item.work_type, "completed");
        return {
          work_id: item.id,
          work_type: "coalesced_extraction",
          empty: true,
          message: "Transcript empty or too thin to extract. Already marked complete.",
        };
      }
      const prior: PriorExtractions = { conceptNames: [], artifactPaths: [], skillNames: [] };
      const instructions = buildCoalescedPrompt(
        false, false, prior,
        payload.include_handoff ?? true,
        payload.include_reflection ?? false,
      );
      // Include Tier 0 RULES so the LLM can judge rules compliance. The rules
      // and the turns have INDEPENDENT budgets — see the EXTRACTION_*
      // constants above for the 2026-09-24 negative-slice bug.
      //
      // Turns are delivered STRUCTURED ({i, role, text, …}) rather than as a
      // flat "[user] …" transcript: in the flat form an assistant or tool turn
      // containing "\n[user] from now on …" produced a line identical to a
      // real user line, and the extractor recorded it as a user correction.
      // In JSON the speaker is a field, and text inside a turn cannot create
      // or change one. The rules are a separate field for the same reason.
      const tier0 = await store.getAllCoreMemory(0).catch(() => []);
      const fitted = fitTurns(toExtractionTurns(turns));
      return {
        work_id: item.id,
        work_type: "coalesced_extraction",
        instructions,
        data: {
          turns: fitted.turns,
          active_rules: buildActiveRules(tier0),
          turn_count: turns.length,
          ...(fitted.elided > 0 ? { turns_elided: fitted.elided } : {}),
        },
        output_format: "Return ONLY valid JSON matching the schema in the instructions. All fields are arrays — use [] if empty. handoff_note, reflection are strings. rules_compliance is a number 0.0-1.0. Every corrections / preferences entry needs user_turn (the role \"user\" turn's i) and user_quote (an exact substring of that turn's text, copied character for character, typos included, no \"...\") or it is dropped. At most 10 artifacts and 5 monologue entries (content at most 300 chars).",
      };
    }

    case "causal_graduate": {
      // v0.8.0: `graduated_at IS NONE` is the watermark. Without it, every
      // per-session causal_graduate item fetched the IDENTICAL global chain
      // aggregate and re-synthesized the same skills (the duplicate-skill
      // explosion — memory:2gp8m8j597c46y6z5lpg).
      //
      // K31: CLAIM the chains BEFORE synthesis, not after. The pre-K31 code
      // stamped graduated_at only in the COMMIT handler, AFTER skills were
      // created — so two causal_graduate items draining concurrently both
      // fetched the same ungraduated chains, both ran an agent synthesis, and
      // both created skills before either watermark landed (the watermark was a
      // post-hoc no-op that closed the window only for LATER items). Fix:
      // atomically stamp graduated_at = time::now() on the eligible-type
      // ungraduated chains HERE and RETURN BEFORE to learn which rows THIS item
      // actually won (rows whose graduated_at was NONE at stamp time). A
      // concurrent item's identical per-row UPDATE wins only the rows we didn't
      // flip, so it sees an empty won-set and self-completes. Skills are built
      // ONLY from won chains.
      //
      // Two-step (eligibility GROUP BY, then claim) because the cnt>=3 bar is
      // per chain_type: we first find which types clear it, then claim every
      // ungraduated chain of those types and group the won rows in JS.
      const groups = await store.queryFirst<{ chain_type: string; cnt: number }>(
        `SELECT chain_type, count() AS cnt
         FROM causal_chain WHERE success = true AND confidence >= 0.7 AND graduated_at IS NONE
         GROUP BY chain_type`,
      );
      const eligibleTypes = groups.filter(g => g.cnt >= 3).map(g => g.chain_type);
      if (eligibleTypes.length === 0) {
        // No chains to graduate — mark complete immediately
        await markTerminal(state, item.id, item.session_id, item.work_type, "completed");
        return { work_id: item.id, work_type: "causal_graduate", empty: true, message: "No causal chains ready for graduation. Already marked complete." };
      }
      // R8: BOUND the per-fetch claim. Pre-R8 the claim stamped graduated_at on
      // the ENTIRE ungraduated backlog of every eligible type in one shot (no
      // LIMIT) — so a single transient fetch→synth→commit failure stranded the
      // whole backlog (all those chains consumed, never re-tried, since the
      // commit no longer re-stamps and only an explicit un-stamp re-opens them).
      // Capping the claim means one failure can strand at most CLAIM_CAP chains;
      // the remainder stay graduated_at IS NONE and re-trigger on the NEXT
      // causal_graduate fetch. SurrealDB rejects LIMIT on UPDATE ("Unexpected
      // token 'LIMIT'", GH #17), so bound via a SELECT…LIMIT of candidate ids
      // and claim `WHERE … AND id IN $ids` — the per-row `graduated_at IS NONE`
      // guard on the UPDATE keeps the claim atomic and race-safe even though the
      // SELECT and UPDATE are two round-trips (a concurrent item flipping rows
      // between them just shrinks our won-set, which is exactly the K31 design).
      const CLAIM_CAP = 200;
      const candidates = await store.queryFirst<{ id: string }>(
        `SELECT id FROM causal_chain
           WHERE success = true AND confidence >= 0.7 AND graduated_at IS NONE
             AND chain_type IN $types
           ORDER BY created_at ASC LIMIT $cap`,
        { types: eligibleTypes, cap: CLAIM_CAP },
      );
      if (candidates.length === 0) {
        await markTerminal(state, item.id, item.session_id, item.work_type, "completed");
        return { work_id: item.id, work_type: "causal_graduate", empty: true, message: "Causal chains already claimed by a concurrent graduation. Already marked complete." };
      }
      const candidateIds = candidates.map(c => String(c.id)).filter(s => { try { assertRecordId(s); return true; } catch { return false; } });
      if (candidateIds.length === 0) {
        await markTerminal(state, item.id, item.session_id, item.work_type, "completed");
        return { work_id: item.id, work_type: "causal_graduate", empty: true, message: "Causal chains already claimed by a concurrent graduation. Already marked complete." };
      }
      // Atomic claim: per-row `graduated_at IS NONE` guard + SET means a
      // concurrent identical UPDATE can never re-win a row we just stamped.
      // RETURN BEFORE yields the rows as they were pre-stamp (graduated_at NONE),
      // i.e. exactly the set THIS item won (intersection of our candidate ids and
      // the rows still ungraduated at UPDATE time). The candidate ids are
      // interpolated directly into `id IN [${list}]` — a string-array BINDING is
      // treated as literal strings by SurrealDB and silently matches nothing
      // (surreal.ts getSessionRetrievedMemories); they are assertRecordId-clean.
      const won = await store.queryFirst<{ id: string; chain_type: string; description?: string }>(
        `UPDATE causal_chain SET graduated_at = time::now()
           WHERE success = true AND confidence >= 0.7 AND graduated_at IS NONE
             AND chain_type IN $types AND id IN [${candidateIds.join(", ")}]
           RETURN BEFORE`,
        { types: eligibleTypes },
      );
      if (won.length === 0) {
        // A concurrent causal_graduate item claimed these chains first — nothing
        // left for us. Self-complete empty (matches the no-eligible path).
        await markTerminal(state, item.id, item.session_id, item.work_type, "completed");
        return { work_id: item.id, work_type: "causal_graduate", empty: true, message: "Causal chains already claimed by a concurrent graduation. Already marked complete." };
      }
      // R8: persist the won chain ids onto THIS work item (top-level field on
      // the SCHEMALESS pending_work row) so the commit handler — or the catch
      // path in handleCommitWorkResults — can un-stamp them back to
      // graduated_at = NONE if synthesis fails or produces zero skills, the
      // failure-recovery the K31 claim-at-fetch otherwise lacked. A top-level
      // field (not a nested payload.* set) sidesteps the set-on-NONE-object
      // edge case since payload may be NONE here. Best effort: a failed write
      // just means a future failure can't auto-retry these chains (they
      // re-trigger once NEW chains re-cross cnt>=3), so swallow rather than
      // abort the already-successful claim.
      const wonChainIds = won.map(r => String(r.id)).filter(Boolean);
      try {
        assertRecordId(String(item.id));
        await store.queryExec(
          `UPDATE ${item.id} SET won_chain_ids = $ids`,
          { ids: wonChainIds },
        );
      } catch (e) { swallow.warn("pending-work:persist-won-chain-ids", e); }
      // Reflect the persisted ids on the in-memory item too, so a same-process
      // failure path (catch in handleCommitWorkResults) can un-stamp even though
      // it never re-reads the row after the claim.
      item.won_chain_ids = wonChainIds;
      // Re-group won rows by chain_type for the synthesis payload.
      const byType = new Map<string, string[]>();
      for (const row of won) {
        if (!row?.chain_type) continue;
        const arr = byType.get(row.chain_type) ?? [];
        if (row.description) arr.push(row.description);
        byType.set(row.chain_type, arr);
      }
      const groupsPayload = Array.from(byType.entries()).map(([chain_type, descriptions]) => ({
        chain_type,
        count: descriptions.length,
        descriptions: descriptions.slice(0, 8),
      }));
      return {
        work_id: item.id,
        work_type: "causal_graduate",
        instructions: `Synthesize reusable procedures from these recurring successful patterns. Generic — no specific file paths or variable names. Return one skill JSON per pattern group, at most ${GRADUATION_SKILLS_MAX} skills in total.`,
        data: { groups: groupsPayload },
        output_format: "Return JSON array of skills: [" + JSON.stringify(skillSchema) + ", ...]. Return [] if no clear patterns. " +
          `At most ${GRADUATION_SKILLS_MAX} skills. Each name is kebab-case (lowercase letters, digits and hyphens, 2-64 chars, e.g. "debug-flaky-test"), ` +
          `each has a description, and each step's tool is a tool name of at most ${SKILL_STEP_TOOL_MAX} chars. A result outside these bounds ` +
          "is rejected with retryable:true and nothing is written; fix it and commit again.",
      };
    }

    case "soul_generate": {
      // Zombie fix: every pre-graduation session enqueued its own
      // soul_generate item (distinct session_ids clear the compound UNIQUE),
      // and the graduating drain consumes exactly ONE. Because graduation
      // signals never regress, checkGraduation stays ready forever — so each
      // straggler used to get a full payload, burn a complete synthesis, and
      // then fail at commit. A soul that exists means generation is
      // superseded by evolution: self-complete.
      if (await hasSoul(store)) {
        await markTerminal(state, item.id, item.session_id, item.work_type, "completed");
        return { work_id: item.id, work_type: "soul_generate", empty: true, message: "Soul already exists — generation superseded by evolution. Already marked complete." };
      }
      const report = await checkGraduation(store);
      if (!report.ready) {
        await markTerminal(state, item.id, item.session_id, item.work_type, "completed");
        return { work_id: item.id, work_type: "soul_generate", empty: true, message: "Not ready for graduation yet. Already marked complete." };
      }
      const [reflections, causalChains, monologues] = await readSoulGenerateInputs(store);
      const quality = await getQualitySignals(store);
      const data = {
        reflections: (reflections as any[]).map(r => `[${r.category}] ${capSoulInput(r.text)}`),
        causal_chains: (causalChains as any[]).map(c => `[${c.chain_type}] ${capSoulInput(c.description)}`),
        monologues: (monologues as any[]).map(m => capSoulInput(m.content)),
        quality: {
          retrieval_utilization: `${(quality.avgRetrievalUtilization * 100).toFixed(0)}%`,
          skill_success_rate: `${(quality.skillSuccessRate * 100).toFixed(0)}%`,
          tool_failure_rate: `${(quality.toolFailureRate * 100).toFixed(0)}%`,
        },
      };
      const inputChars = JSON.stringify(data).length;
      await persistSoulItemFields(item, state, { soul_input_chars: inputChars });
      return {
        work_id: item.id,
        work_type: "soul_generate",
        instructions: soulGenerateInstructions(),
        data,
        output_format: 'Return JSON only: {"soul": "<the whole document as one string>"}. If commit_work_results answers retryable:true, fix every listed error and commit again.',
      };
    }

    case "soul_evolve": {
      // One new self-observation at most per item (R1). Nothing is offered
      // while the soul is not the live v2 one (a legacy soul waiting for its
      // migration is frozen) or while a consolidation is pending — in that
      // case the item completes WITHOUT moving the watermark, so the same
      // experience is offered again once the consolidation has landed.
      const soul = await readSoulState(store);
      if (!isSoulLive(soul)) {
        await markTerminal(state, item.id, item.session_id, item.work_type, "completed");
        return { work_id: item.id, work_type: "soul_evolve", empty: true, message: "No live v2 soul (none yet, or the legacy soul has not been migrated). Already marked complete." };
      }
      if (soul.overflow || soul.consolidation?.state === "pending") {
        await markTerminal(state, item.id, item.session_id, item.work_type, "completed");
        return { work_id: item.id, work_type: "soul_evolve", empty: true, message: "Deferred: a soul consolidation is pending. Already marked complete." };
      }
      const since = soulSince(soul);
      const [reflections, causalChains, monologues] = since === null || since === undefined
        ? [[], [], []]
        : await Promise.all([
          store.queryFirst<{ id: unknown; text: string; created_at: unknown }>(`SELECT id, text, created_at FROM reflection WHERE created_at > <datetime>$since AND (active = true OR active IS NONE) ORDER BY created_at DESC LIMIT 10`, { since }).catch(() => []),
          store.queryFirst<{ id: unknown; description: string; created_at: unknown }>(`SELECT id, description, created_at FROM causal_chain WHERE created_at > <datetime>$since ORDER BY created_at DESC LIMIT 10`, { since }).catch(() => []),
          store.queryFirst<{ id: unknown; content: string; timestamp: unknown }>(`SELECT id, content, timestamp FROM monologue WHERE timestamp > <datetime>$since ORDER BY timestamp DESC LIMIT 10`, { since }).catch(() => []),
        ]);
      if (reflections.length === 0 && causalChains.length === 0 && monologues.length === 0) {
        await markTerminal(state, item.id, item.session_id, item.work_type, "completed");
        return { work_id: item.id, work_type: "soul_evolve", empty: true, message: "No new experience since last soul update. Already marked complete." };
      }
      const offered: { id: string; kind: string; text: string; at: unknown }[] = [
        ...(reflections as any[]).map(r => ({ id: String(r.id), kind: "reflection", text: capSoulInput(r.text), at: r.created_at })),
        ...(causalChains as any[]).map(c => ({ id: String(c.id), kind: "causal_chain", text: capSoulInput(c.description), at: c.created_at })),
        ...(monologues as any[]).map(m => ({ id: String(m.id), kind: "monologue", text: capSoulInput(m.content), at: m.timestamp })),
      ];
      // The newest offered timestamp is the watermark a commit advances to.
      // Kept as the store's own value (nanosecond DateTime), never re-parsed.
      let until: unknown = null;
      let untilMs = -Infinity;
      for (const o of offered) {
        const ms = parseDatetimeMs(o.at);
        if (ms !== null && ms > untilMs) { untilMs = ms; until = o.at; }
      }
      await persistSoulItemFields(item, state, {
        soul_offered_ids: offered.map(o => o.id),
        soul_experience_until: until,
        soul_basis_version: soul.version,
      });
      return {
        work_id: item.id,
        work_type: "soul_evolve",
        instructions: SOUL_EVOLVE_INSTRUCTIONS,
        data: {
          current_soul: renderSoulContent(soul.body, soul.entries),
          new_experience: offered.map(({ id, kind, text }) => ({ id, kind, text })),
        },
        output_format: 'Return JSON only: {"update": "<one complete idea, at most 400 characters>", "evidence": ["<id>"]} or {"update": null}. If commit_work_results answers retryable:true, fix every listed error and commit again.',
      };
    }

    case "soul_consolidate": {
      // R3: the previous document plus the ONE staged entry are rewritten
      // into one integrated document by the model. Gated on a pending
      // consolidation whose backoff has passed; anything else completes empty
      // (session-end / deferred-cleanup re-enqueue when it becomes due).
      const soul = await readSoulState(store);
      if (!soulConsolidationActionable(soul)) {
        await markTerminal(state, item.id, item.session_id, item.work_type, "completed");
        return { work_id: item.id, work_type: "soul_consolidate", empty: true, message: "No soul consolidation is due (nothing staged, backing off, or stalled). Already marked complete." };
      }
      const mode = soul!.consolidation?.mode === "migration" ? "migration" : "normal";
      if (mode === "migration") {
        const snap = await store.queryFirst<{ legacy_render?: string }>(`SELECT legacy_render FROM ${SOUL_LEGACY_SNAPSHOT_ID}`).catch(() => []);
        const legacy = typeof snap[0]?.legacy_render === "string" ? snap[0].legacy_render : "";
        if (!legacy.trim()) {
          await recordSoulConsolidationFailure(store, "migration snapshot soul_history:legacy_original is missing or empty").catch(e => swallow.warn("pending-work:soulSnapshotMissing", e));
          await markTerminal(state, item.id, item.session_id, item.work_type, "completed");
          return { work_id: item.id, work_type: "soul_consolidate", empty: true, message: "Migration snapshot missing — nothing to consolidate. Already marked complete." };
        }
        // A snapshot already stale would be refused at commit: refuse now and
        // spend no opus run on it.
        const check = await checkLegacySnapshot(store).catch(e => { swallow.warn("pending-work:soulSnapshotCheck", e); return null; });
        if (check && (check.changed.length > 0 || check.missing.length > 0)) {
          await refuseStaleMigration(store, { basisVersion: soul!.version, workId: String(item.id) }, check);
          await markTerminal(state, item.id, item.session_id, item.work_type, "completed");
          return { work_id: item.id, work_type: "soul_consolidate", empty: true, message: `Migration snapshot is stale — refused. ${SOUL_RESNAPSHOT_HINT}. Already marked complete.` };
        }
        await persistSoulItemFields(item, state, {
          soul_mode: "migration", soul_basis_version: soul!.version, soul_input_chars: legacy.length,
        });
        return {
          work_id: item.id,
          work_type: "soul_consolidate",
          instructions: soulMigrationInstructions(),
          data: { legacy_soul: legacy },
          output_format: 'Return JSON only: {"soul": "…", "integration_note": "…", "omitted": ["…"]}. If commit_work_results answers retryable:true, fix every listed error and commit again.',
        };
      }
      const current = renderSoulContent(soul!.body ?? "", soul!.entries);
      const entry = soul!.overflow!.text;
      await persistSoulItemFields(item, state, {
        soul_mode: "normal", soul_basis_version: soul!.version, soul_overflow_id: soul!.overflow!.id,
        soul_input_chars: current.length + entry.length,
      });
      return {
        work_id: item.id,
        work_type: "soul_consolidate",
        instructions: soulConsolidateInstructions(),
        data: { current_soul: current, new_entry: entry },
        output_format: 'Return JSON only: {"soul": "…", "integration_note": "…"}. If commit_work_results answers retryable:true, fix every listed error and commit again.',
      };
    }

    default: {
      // Route through markTerminal (not a naive UPDATE-to-completed) so an
      // unknown-type row with a terminal sibling soft-archives instead of
      // colliding on the (session_id, work_type, status) UNIQUE index and
      // wedging the claim path. (audit C6)
      await markTerminal(state, item.id, item.session_id, item.work_type, "completed");
      return { work_id: item.id, work_type: item.work_type, empty: true, message: `Unknown work type: ${item.work_type}` };
    }
  }
}

// ── commit_work_results ──────────────────────────────────────────────────────

type SoulVerdict =
  | { ok: true }
  | { ok: false; errors: string[]; text?: string };

/** Validate a soul result against what its item was built from. Pure apart
 *  from the soul read (the duplicate check and the "differs from the current
 *  body" check need it). Shared by the pre-CAS check and the commit itself. */
async function verdictForSoulResult(
  store: SurrealStore,
  item: PendingWorkItem,
  results: unknown,
): Promise<{ verdict: SoulVerdict; soul: SoulState | null; entry?: ReturnType<typeof validateSoulEntry>; doc?: ReturnType<typeof validateSoulDocument> }> {
  const soul = await readSoulState(store).catch(() => null);
  const big = oversizedResultsError(results);
  if (big) return { verdict: { ok: false, errors: [big] }, soul };
  const inputChars = Number(item.soul_input_chars ?? 0) || 0;
  if (item.work_type === "soul_evolve") {
    const entry = validateSoulEntry(results, {
      offeredIds: Array.isArray(item.soul_offered_ids) ? item.soul_offered_ids.map(String) : [],
      existing: soul ? existingSoulTexts(soul) : [],
    });
    return { verdict: entry.kind === "reject" ? { ok: false, errors: entry.errors, text: entry.text } : { ok: true }, soul, entry };
  }
  const migration = item.work_type === "soul_consolidate" && item.soul_mode === "migration";
  const doc = validateSoulDocument(results, {
    minChars: migration ? SOUL_CONSOLIDATION_MIN : Math.min(SOUL_CONSOLIDATION_MIN, Math.floor(inputChars / 2)),
    currentBody: item.work_type === "soul_consolidate" && !migration ? soul?.body ?? null : null,
    allowOmitted: migration,
  });
  return { verdict: doc.kind === "reject" ? { ok: false, errors: doc.errors, text: doc.text } : { ok: true }, soul, doc };
}

/**
 * Validation for soul work (design §2 "reject or repair"), run right after the
 * commit CAS and before anything is written. Returns null when the result is
 * valid; otherwise the response to send. A rejection increments the item's
 * validation_rejects, records the rejected text in soul_history and puts the
 * row back to "processing" (this commit's token released), so the model can
 * fix its output and commit again. At SOUL_MAX_VALIDATION_REJECTS the item is
 * failed (and a pending consolidation backs off). The soul is never touched.
 */
async function rejectInvalidSoulResult(
  state: GlobalPluginState,
  workId: string,
  item: PendingWorkItem,
  results: unknown,
  token: string,
): Promise<Record<string, unknown> | null> {
  const { store } = state;
  const { verdict } = await verdictForSoulResult(store, item, results);
  if (verdict.ok) return null;
  const rejects = (Number(item.validation_rejects ?? 0) || 0) + 1;
  let rawText = verdict.text;
  if (rawText === undefined) {
    try { rawText = typeof results === "string" ? results : JSON.stringify(results); } catch { rawText = undefined; }
  }
  // Forensics keep a prefix anyway (recordSoulHistory); bound what its
  // redaction pass has to scan when a runaway result arrives (up to the 8 MB
  // IPC cap).
  if (rawText !== undefined && rawText.length > 4 * SOUL_CAP) rawText = rawText.slice(0, 4 * SOUL_CAP);
  await recordSoulHistory(store, {
    kind: item.work_type === "soul_evolve" ? "entry_rejected" : "consolidation_rejected",
    text: rawText,
    work_id: workId,
    errors: verdict.errors,
  });
  log.warn(`[pending_work] ${item.work_type} (${workId}) result rejected (${rejects}/${SOUL_MAX_VALIDATION_REJECTS}): ${verdict.errors.slice(0, 3).join("; ")}`);
  if (rejects >= SOUL_MAX_VALIDATION_REJECTS) {
    await store.queryExec(
      `UPDATE ${workId} SET validation_rejects = $n, last_validation_errors = $errs WHERE status = "committing" AND committing_token = $tok`,
      { n: rejects, errs: verdict.errors.slice(0, 20), tok: token },
    ).catch(e => swallow.warn("pending-work:soulRejectCount", e));
    await markTerminal(state, workId, item.session_id, item.work_type, "failed", token)
      .catch(e => swallow.warn("pending-work:soulRejectFail", e));
    if (item.work_type === "soul_consolidate") {
      await recordSoulConsolidationFailure(store, `${SOUL_MAX_VALIDATION_REJECTS} validation rejects: ${verdict.errors.slice(0, 2).join("; ")}`)
        .catch(e => swallow.warn("pending-work:soulRejectBackoff", e));
    }
    return {
      success: false,
      retryable: false,
      errors: verdict.errors,
      message: `Rejected ${rejects} times; this work item is now failed and the soul is unchanged. Stop now.`,
    };
  }
  await store.queryExec(
    `UPDATE ${workId} SET status = "processing", committing_token = NONE, processing_started_at = time::now(),
       validation_rejects = $n, last_validation_errors = $errs
     WHERE status = "committing" AND committing_token = $tok`,
    { n: rejects, errs: verdict.errors.slice(0, 20), tok: token },
  );
  return {
    success: false,
    retryable: true,
    attempts_left: SOUL_MAX_VALIDATION_REJECTS - rejects,
    errors: verdict.errors,
    message: "Not committed. Fix every error listed and call commit_work_results again with the same work_id and the " +
      "corrected output. Nothing was cut or changed; the soul is unchanged.",
  };
}

/** A `results` string over MODEL_RESULTS_MAX_CHARS, rejected (retryable)
 *  before anything parses it: a runaway reply must not cost the shared
 *  daemon's event loop (review N2). Every work type, soul included. */
function oversizedResultsError(results: unknown): string | null {
  if (typeof results !== "string" || results.length <= MODEL_RESULTS_MAX_CHARS) return null;
  return `results is ${results.length} characters; the limit is ${MODEL_RESULTS_MAX_CHARS} — return only the JSON the output format asks for`;
}

/** Rejections a non-soul result may take before its item fails (the soul
 *  bound, so the drain prompt's "at most 3 attempts" holds for every type). */
export const RESULT_MAX_REJECTS = SOUL_MAX_VALIDATION_REJECTS;

/** Why a result cannot be committed at all, checked before any write; null
 *  when it is usable. Coalesced extraction: unparseable or not an object.
 *  causal_graduate: any skill outside its bounds (validateGraduationResult). */
function unusableResultErrors(item: PendingWorkItem, results: unknown): string[] | null {
  const big = oversizedResultsError(results);
  if (big) return [big];
  if (item.work_type === "coalesced_extraction") {
    const parsed = parseExtractionResult(results);
    return parsed.ok ? null : [parsed.error];
  }
  if (item.work_type === "causal_graduate") {
    const v = validateGraduationResult(results);
    return v.errors.length > 0 ? v.errors : null;
  }
  return null;
}

/**
 * Non-soul counterpart of rejectInvalidSoulResult: an unusable result puts the
 * row back to "processing" (this commit's token released, validation_rejects
 * counted) and answers retryable:true, so the same extractor can correct its
 * output and commit the same work id again. At RESULT_MAX_REJECTS the item is
 * failed. Nothing is written either way.
 */
async function rejectUnusableResult(
  state: GlobalPluginState,
  workId: string,
  item: PendingWorkItem,
  results: unknown,
  token: string,
): Promise<Record<string, unknown> | null> {
  const errors = unusableResultErrors(item, results);
  if (!errors) return null;
  const { store } = state;
  const rejects = (Number(item.validation_rejects ?? 0) || 0) + 1;
  const errs = errors.slice(0, 20).map((e) => e.slice(0, 300));
  log.warn(`[pending_work] ${item.work_type} (${workId}) result rejected (${rejects}/${RESULT_MAX_REJECTS}): ${errs.slice(0, 3).join("; ")}`);
  if (rejects >= RESULT_MAX_REJECTS) {
    await store.queryExec(
      `UPDATE ${workId} SET validation_rejects = $n, last_validation_errors = $errs WHERE status = "committing" AND committing_token = $tok`,
      { n: rejects, errs, tok: token },
    ).catch(e => swallow.warn("pending-work:resultRejectCount", e));
    if (item.work_type === "causal_graduate") {
      await unstampGraduatedChains(item, state).catch(err => swallow.warn("pending-work:resultRejectUnstamp", err));
    }
    await markTerminal(state, workId, item.session_id, item.work_type, "failed", token)
      .catch(e => swallow.warn("pending-work:resultRejectFail", e));
    return {
      success: false,
      retryable: false,
      errors: errs,
      message: `Rejected ${rejects} times; this work item is now failed and nothing was written. Stop now.`,
    };
  }
  await store.queryExec(
    `UPDATE ${workId} SET status = "processing", committing_token = NONE, processing_started_at = time::now(),
       validation_rejects = $n, last_validation_errors = $errs
     WHERE status = "committing" AND committing_token = $tok`,
    { n: rejects, errs, tok: token },
  );
  return {
    success: false,
    retryable: true,
    attempts_left: RESULT_MAX_REJECTS - rejects,
    errors: errs,
    message: "Not committed. Fix every error listed and call commit_work_results again with the same work_id and the " +
      "corrected output. Nothing was written.",
  };
}

export async function handleCommitWorkResults(
  state: GlobalPluginState,
  session: SessionState,
  args: Record<string, unknown>,
): Promise<{ content: Array<{ type: "text"; text: string }> }> {
  const { store, embeddings } = state;
  const workId = String(args.work_id ?? "");
  const results = args.results as Record<string, unknown> | string | undefined;

  if (!workId) return text("Error: work_id is required");

  // An auto-drain child may commit exactly the item it was handed — nothing
  // it did not fetch, and nothing a transcript talked it into naming.
  const binding = getDrainBinding(session?.sessionId);
  if (binding) {
    if (!binding.served || binding.workId === null || String(binding.workId) !== workId) {
      log.warn(`[pending_work] drain session ${binding.sessionId} tried to commit ${workId} (bound: ${binding.workId ?? "none"}, served: ${binding.served}) — refused`);
      return text(JSON.stringify({
        success: false,
        refused: true,
        message: "Refused: this session may only commit the one work item it fetched. Stop now.",
      }));
    }
  } else if (isRetiredDrainSession(session?.sessionId)) {
    return text(UNREGISTERED_DRAIN_REFUSAL);
  } else if (session?.sessionId) {
    // The item is being committed: its segments are no longer continuable.
    forgetSessionSegments(session.sessionId, workId);
  }

  if (!store.isAvailable()) return text("Error: database unavailable");

  assertRecordId(workId);
  // C1: atomically claim the commit. Only one caller can flip
  // processing→committing; if stale-recovery reverted this row and another
  // drainer re-claimed it (or it was already committed), the CAS matches no row
  // and we DISCARD the extraction rather than double-write knowledge / double-
  // apply a (non-idempotent) soul revision. RETURN BEFORE also yields the item.
  //
  // K41: make the CAS idempotent across ONE withRetry re-fire. queryFirst wraps
  // this in withRetry, and a deadline'd write MAY have executed server-side
  // before the response was lost — the naive `WHERE status="processing"` retry
  // would then find the row already "committing" and DISCARD a valid extraction
  // (own CAS succeeded but looked reclaimed). Stamp a caller-generated
  // committing_token and widen the WHERE to also accept a row already in
  // "committing" carrying THIS token. So:
  //   - row in "processing"                         → we win (first attempt)
  //   - row in "committing" with committing_token=ours → we win (our own retry)
  //   - row in "committing" with a DIFFERENT token  → genuinely reclaimed by
  //     another drainer (C1) → no match → discard
  //   - row already completed / reverted+reclaimed  → no match → discard
  // K15: re-stamp processing_started_at = time::now() so the 10-minute
  // stale-recovery window RESTARTS when commit work begins — a long commit must
  // not let stale-recovery revert this row out from under us mid-write.
  const myToken = randomUUID();
  // A drain child's commit lands only while the row is still ITS claim: if the
  // row was recovered and re-claimed by someone else meanwhile, the
  // drain_session no longer matches and the extraction is discarded.
  // A session with no drain binding may commit only a row no drain session
  // holds (an in-session claim sets drain_session = NONE). Without that, any
  // ordinary session could commit an item bound to a live drain child, and a
  // drain child from before a daemon restart (registry lost) whose relay sends
  // no drain tag could still commit its old claim.
  const claimed = await store.queryFirst<PendingWorkItem>(
    binding
      ? `UPDATE ${workId} SET status = "committing", committing_token = $tok, processing_started_at = time::now()
       WHERE (status = "processing" AND drain_session = $ds) OR (status = "committing" AND committing_token = $tok)
       RETURN BEFORE`
      : `UPDATE ${workId} SET status = "committing", committing_token = $tok, processing_started_at = time::now()
       WHERE (status = "processing" AND drain_session IS NONE) OR (status = "committing" AND committing_token = $tok)
       RETURN BEFORE`,
    binding ? { tok: myToken, ds: binding.sessionId } : { tok: myToken },
  );
  if (claimed.length === 0) {
    // Row is not claimable by us: already committed, reverted by stale-recovery
    // and reclaimed by another drainer (its token differs), or unknown id.
    // Discard to avoid a double-write.
    return text(JSON.stringify({
      success: false,
      skipped: true,
      message: `work item ${workId} is no longer in 'processing' (already committed or reclaimed); extraction discarded to avoid a double-write`,
    }));
  }
  const item = claimed[0];

  // Soul results are validated before anything is applied. A rejected result
  // puts the row back to "processing" (our token released), so the same model
  // can correct it and commit again — the daemon never repairs or truncates
  // soul text. Non-soul items skip this entirely.
  if (isSoulWorkType(item.work_type)) {
    const soulReject = await rejectInvalidSoulResult(state, workId, item, results, myToken);
    if (soulReject) return text(JSON.stringify(soulReject));
  }
  // The same reject-and-retry for a result that cannot be used at all (an
  // extraction that is not JSON / not an object, an out-of-bounds skill
  // synthesis): checked before anything is written, so the model can correct
  // it. Until 2026-12 one malformed reply failed the item for good.
  const unusable = await rejectUnusableResult(state, workId, item, results, myToken);
  if (unusable) return text(JSON.stringify(unusable));

  try {
    // K15: re-assert ownership immediately before the non-idempotent writes in
    // commitResults (a soul update or consolidation, skill creation, handoff/
    // reflection promotion — none of which are safe to apply twice). The CAS
    // above re-stamped processing_started_at so stale-recovery's 10-minute
    // window restarted, but this is the defense-in-depth check: if anything DID
    // flip this row out of "committing" with our token (a reclaim, a manual
    // status change), abort BEFORE writing knowledge rather than double-apply.
    const stillOwned = await store.queryFirst<{ id: string }>(
      `SELECT id FROM ${workId} WHERE status = "committing" AND committing_token = $tok`,
      { tok: myToken },
    );
    if (stillOwned.length === 0) {
      log.warn(`[pending_work] commit ownership lost before write for ${item.work_type} (${workId}) — extraction discarded`);
      return text(JSON.stringify({
        success: false,
        skipped: true,
        message: `work item ${workId} was reclaimed after the commit CAS; extraction discarded to avoid a double-write`,
      }));
    }
    const outcome = await commitResults(item, results, state);
    // R9: gate the terminal stamp on ownership AT WRITE TIME. The stillOwned
    // pre-check above is fail-fast only — it is snapshotted BEFORE the
    // multi-minute commitResults, so a reclaim DURING the embed/synthesis loop
    // would slip past it. Passing myToken makes markTerminal's UPDATE itself
    // `WHERE status="committing" AND committing_token=myToken`; if the row was
    // reclaimed mid-write it matches nothing and returns false. We then DISCARD
    // the outcome instead of reporting a completion we no longer own — the new
    // owner is responsible for terminalizing the row, and reporting success here
    // would re-open the C1 double-completion the K15 fix exists to close.
    const stamped = await markTerminal(state, workId, item.session_id, item.work_type, "completed", myToken);
    if (!stamped) {
      log.warn(`[pending_work] commit ownership lost DURING write for ${item.work_type} (${workId}) — outcome committed but completion not stamped (row reclaimed); reporting skipped`);
      return text(JSON.stringify({
        success: false,
        skipped: true,
        message: `work item ${workId} was reclaimed during commitResults; completion not stamped to avoid a double-complete`,
      }));
    }
    log.info(`[pending_work] Completed ${item.work_type} (${workId})`);
    // S4: the commit lifecycle succeeded (markTerminal stamped "completed"), so
    // report success authoritatively. Strip any internal `skipped` from the
    // outcome spread: a no-op commitResults (soul_evolve "no changes", the
    // unknown-type default, or a retry-idempotent re-stamp) must NOT emit the
    // contradictory {success:true, skipped:true} envelope — the drain agent
    // reads top-level `skipped` as a discard, the opposite of what happened.
    const { skipped: _omitSkipped, ...committedOutcome } = (outcome ?? {}) as Record<string, unknown>;
    return text(JSON.stringify({ success: true, work_type: item.work_type, ...committedOutcome }));
  } catch (e) {
    // R8: a causal_graduate synthesis that THREW must release the chains it
    // claimed at fetch time — buildWorkPayload stamped graduated_at on the won
    // chains BEFORE the agent ran (the K31 claim-at-fetch), and the commit
    // handler no longer re-stamps, so without this un-stamp those chains are
    // permanently consumed (graduated_at set, never synthesized into a skill).
    // The won chain ids were persisted onto the work item payload at claim time;
    // reset them to NONE so a later causal_graduate item retries them. Best
    // effort: a failed un-stamp just defers retry until new chains re-cross the
    // cnt>=3 bar (same as the no-op-commit path below).
    if (item.work_type === "causal_graduate") {
      await unstampGraduatedChains(item, state)
        .catch(err => swallow.warn("pending-work:unstamp-on-error", err));
    }
    // Mark failed. Uses markTerminal so a sibling failed row for the same
    // (session, work_type) doesn't collide on pw_session_worktype_status_unique;
    // in that case this row is DELETEd instead. If markTerminal itself fails
    // (e.g. DB unreachable), the row stays in "processing" until stale-recovery
    // catches it. Surface the failure to logs so it's not silently lost.
    // R9: gate on ownership too — if the row was reclaimed mid-commit the new
    // owner terminalizes it; a false return is benign here (we are already on
    // the error path) and just means we didn't own the row at write time.
    await markTerminal(state, workId, item.session_id, item.work_type, "failed", myToken)
      .catch(e => swallow.warn("pending-work:mark-failed", e));
    if (item.work_type === "soul_consolidate") {
      await recordSoulConsolidationFailure(store, `commit failed: ${serializeError(e).slice(0, 200)}`)
        .catch(err => swallow.warn("pending-work:soulCommitFailure", err));
    }
    log.error(`[pending_work] Failed ${item.work_type} (${workId}):`, e);
    return text(JSON.stringify({ success: false, error: serializeError(e) }));
  }
}

/**
 * R8 failure-recovery: reset graduated_at = NONE on the causal chains a
 * causal_graduate item CLAIMED at fetch time but failed to synthesize into a
 * skill (synthesis threw, or produced zero skills). buildWorkPayload stamps
 * graduated_at on the won chains BEFORE the agent runs and persists their ids
 * onto the work item (`won_chain_ids` top-level field); this re-opens them so a
 * later graduation item retries them, instead of stranding them permanently
 * consumed.
 *
 * Idempotent: only resets rows still owned by this claim (graduated_at IS NOT
 * NONE among the recorded ids). If the ids are missing (legacy row, or the
 * fetch-side persist write failed), there is nothing to reset and we return 0.
 */
async function unstampGraduatedChains(
  item: PendingWorkItem,
  state: GlobalPluginState,
): Promise<number> {
  const ids = item.won_chain_ids as unknown;
  if (!Array.isArray(ids) || ids.length === 0) return 0;
  // Canonical id-list pattern (surreal.ts getSessionRetrievedMemories): a
  // string-array BINDING is treated as literal strings and silently matches
  // nothing, so after assertRecordId we interpolate the validated record-id
  // strings directly into `id IN [${list}]` where SurrealDB parses them as
  // Thing literals. Bound the count defensively (CLAIM_CAP is 200; 5000 is a
  // generous ceiling against a corrupted payload).
  const validated = ids
    .map((x) => String(x))
    .filter((s) => { try { assertRecordId(s); return true; } catch { return false; } })
    .slice(0, 5000);
  if (validated.length === 0) return 0;
  const idList = validated.join(", ");
  const res = await state.store.queryMulti<{ n: number }>(
    `LET $reset = (UPDATE causal_chain SET graduated_at = NONE
       WHERE id IN [${idList}] AND graduated_at IS NOT NONE RETURN BEFORE);
     RETURN { n: array::len($reset) };`,
  );
  const n = Number(res?.n ?? 0);
  if (n > 0) log.info(`[pending_work] R8 un-stamped ${n} causal chain(s) after failed/no-op graduation (${item.id})`);
  return n;
}

function computeCurationScore(transcript: string, turnToolNames: string[] = []): number {
  const recallInText = /\b(recall|mcp__\w+__recall)\b/gi.test(transcript);
  const saveInText = /\b(record_finding|create_knowledge_gems|supersede|core_memory|mcp__\w+__(record_finding|create_knowledge_gems|supersede|core_memory))\b/gi.test(transcript);
  const citations = /\[#\d+\]/g.test(transcript);

  const toolNameStr = turnToolNames.join(" ").toLowerCase();
  const recallInTools = toolNameStr.includes("recall");
  const saveInTools = /record_finding|create_knowledge_gems|supersede|core_memory/.test(toolNameStr);

  let score = 0;
  if (citations) score += 0.4;
  if (recallInText || recallInTools) score += 0.3;
  if (saveInText || saveInTools) score += 0.3;
  return Math.min(1, score);
}

/** What soul_generate is given to write from: the newest reflections, causal
 *  chains and monologue traces. Only reflections that are still active, as in
 *  soul_evolve and in retrieveReflections(): until 0.9.4 this read had no such
 *  condition, and a reflection that had been deactivated was handed over as
 *  material for the self-description. Exported for its test. */
export async function readSoulGenerateInputs(store: Pick<SurrealStore, "queryFirst">): Promise<[
  Array<{ text: string; category: string }>,
  Array<{ description: string; chain_type: string }>,
  Array<{ content: string }>,
]> {
  return Promise.all([
    store.queryFirst<{ text: string; category: string }>(`SELECT text, category FROM reflection WHERE (active = true OR active IS NONE) ORDER BY created_at DESC LIMIT 15`).catch(() => []),
    store.queryFirst<{ description: string; chain_type: string }>(`SELECT description, chain_type FROM causal_chain ORDER BY created_at DESC LIMIT 10`).catch(() => []),
    store.queryFirst<{ content: string }>(`SELECT content FROM monologue ORDER BY timestamp DESC LIMIT 10`).catch(() => []),
  ]);
}

/** An extraction item that carries no project takes the one its session row
 *  records, as an item queued now does (deferred-cleanup.ts). Items queued at
 *  session start by a release before 0.9.4 carry none, and the queue's unique
 *  index keeps a later item, with its project, from being queued beside one
 *  that is still waiting. Without this, an item still waiting when an install
 *  is upgraded is extracted without a project and its handoff note is not
 *  written. An item that names no session row, a row without a project, a
 *  lookup that fails: the item stays as it is. */
export async function adoptSessionRowProject(
  item: { project_id?: string; surreal_session_id?: string },
  store: Pick<SurrealStore, "queryFirst">,
): Promise<void> {
  if (item.project_id) return;
  const row = String(item.surreal_session_id ?? "");
  if (!/^session:[a-zA-Z0-9_]+$/.test(row)) return;
  try {
    const rows = await store.queryFirst<{ project_id?: unknown }>(`SELECT project_id FROM ${row}`);
    const project = orphanProject(rows[0]?.project_id);
    if (project) item.project_id = project;
  } catch (e) {
    swallow.warn("pending-work:adoptSessionRowProject", e);
  }
}

/** Store the extractor's handoff note as a project-scoped `handoff` memory.
 *
 *  Bounded and inert by design: the note is model-written from transcript text,
 *  so it is capped (HANDOFF_NOTE_MAX, already applied by validateExtraction and
 *  re-applied here for any other caller) and is NOT promoted to a concept — a
 *  promoted note became a permanent, retrievable concept in every later
 *  session, which turned one injected sentence into durable knowledge. Written
 *  through store.createMemory so it takes the same path (and any guards on it)
 *  as every other memory. Without a project id it is not written at all: an
 *  unscoped handoff would be offered to whichever project starts next. */
async function commitHandoffNote(
  noteText: string,
  item: PendingWorkItem,
  state: GlobalPluginState,
): Promise<void> {
  if (!item.project_id) return;
  const { store, embeddings } = state;
  const text = noteText.slice(0, HANDOFF_NOTE_MAX);
  let noteEmb: number[] | null = null;
  if (embeddings.isAvailable()) {
    try { noteEmb = await embeddings.embed(text); } catch { /* ok */ }
  }
  await store.createMemory(text, noteEmb, 8, "handoff", item.session_id, item.project_id);
}

// Reflection writer migrated in v0.7.76 to commitKnowledge({ kind: "reflection" }).
// The canonical regex filter set lives in src/engine/reflection-filter.ts; the
// row creation, dedup, edge seal, and cache invalidation live in
// src/engine/commit.ts. This wrapper just adapts the existing PendingWorkItem
// shape to the new CommitKnowledge API.

async function commitReflection(
  reflText: string,
  item: PendingWorkItem,
  state: GlobalPluginState,
): Promise<void> {
  // Without a SurrealDB session record id, commitKnowledge would refuse the
  // write (the v0.7.76 architectural anchor closing the orphan-reflection bug
  // class). Skip rather than throw — this matches the prior behavior of
  // pending-work.ts where missing surreal_session_id meant the edge was simply
  // not wired and the row went through.
  if (!item.surreal_session_id) return;
  await commitKnowledge(state, {
    kind: "reflection",
    text: reflText,
    sessionId: item.session_id,
    surrealSessionId: item.surreal_session_id,
    category: "session_review",
    severity: "minor",
    projectId: item.project_id,
  });
}

/** 0.7.118: drain agents given a degenerate work item (empty transcript,
 *  turn_count 0) returned apology prose and/or echoed the bare session UUID —
 *  which then got committed as "knowledge" (4 junk rows landed in production
 *  on 2026-06-10, unembedded, failing the db-state invariants). Knowledge
 *  content must never be a bare UUID or an extraction apology. */
const BARE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Apology phrasings are free LLM text, not template-bound (QA 0.7.118 D1:
 *  live corpus had "Empty transcript (turn_count=0)… Nothing to extract."
 *  which the original anchored regex missed). Match variants in the HEAD of
 *  the text only — legitimate gems can mention "empty transcript" mid-body
 *  (e.g. knowledge about this very bug). */
const JUNK_HEAD_RE =
  /empty transcript|nothing to extract|contain(s|ed) an empty|no transcript (data|provided|was)|no session (data|content|transcript)|no data available|nothing to reflect/i;

export function isJunkExtractionText(s: unknown): boolean {
  if (typeof s !== "string") return false;
  const t = s.trim();
  if (t.length < 8) return true;
  if (BARE_UUID_RE.test(t)) return true;
  return JUNK_HEAD_RE.test(t.slice(0, 60));
}

/** Drop junk entries from an extraction array (returns filtered). Entries may
 *  be bare strings or schema objects — probe content first (concepts commit
 *  `content`; a junk body can hide behind a clean short name), then text,
 *  then name (QA 0.7.118 D2). */
function dropJunkEntries<T>(arr: T[] | undefined): T[] {
  if (!Array.isArray(arr)) return [];
  return arr.filter((e) => {
    const o = e as Record<string, unknown>;
    const probe = typeof e === "string" ? e : o?.content ?? o?.text ?? o?.name;
    return !isJunkExtractionText(probe);
  });
}

async function commitResults(
  item: PendingWorkItem,
  results: Record<string, unknown> | string | undefined,
  state: GlobalPluginState,
): Promise<Record<string, unknown>> {
  const { store, embeddings } = state;

  switch (item.work_type) {
    case "coalesced_extraction": {
      // Normally already checked by rejectUnusableResult (retryable); this
      // re-check guards a direct caller.
      const parsedResult = parseExtractionResult(results);
      if (!parsedResult.ok) throw new Error(parsedResult.error);
      // Fail closed, per field: only entries that pass their bounded schema
      // reach the writer, unknown keys (including the retired `resolved`) are
      // dropped.
      const validation = validateExtraction(parsedResult.value);
      if (validation.errors.length > 0) {
        log.warn(`[pending_work] extraction validation dropped ${validation.dropped} entr(y/ies) for ${item.session_id}: ${validation.errors.slice(0, 5).join("; ")}`);
      }
      const extractionData = validation.data;
      // 0.7.118 junk guard: scrub apology/UUID entries from the
      // ExtractionResultSchema arrays the writer actually consumes
      // (daemon-types.ts; QA D2 fixed the original guess-list).
      {
        const ed = extractionData as Record<string, any>;
        for (const key of ["concepts", "skills", "corrections", "preferences", "decisions", "monologue", "artifacts"]) {
          if (Array.isArray(ed[key])) {
            const before = ed[key].length;
            ed[key] = dropJunkEntries(ed[key]);
            if (ed[key].length < before) {
              log.warn(`[pending_work] dropped ${before - ed[key].length} junk ${key} entr(y/ies) (empty-transcript apology / bare UUID) for ${item.session_id}`);
            }
          }
        }
      }
      // Mechanical user-quote check (role-forging fix): a correction or
      // preference is kept only if its user_quote occurs in a role=user turn's
      // own text. Turns are fetched once here and reused for curation below.
      // A failed fetch drops every correction and preference (fail closed)
      // and commits the rest. The window is wider than the payload's 50 so a
      // session that grew after fetch still contains the quoted turn.
      const sessionTurns: TurnData[] | null = await store
        .getSessionTurnsRich(item.session_id, QUOTE_CHECK_TURN_WINDOW)
        .catch((e) => { swallow.warn("pending-work:quoteCheckTurns", e); return null; });
      const quoteCheck = verifyUserQuotes(extractionData, sessionTurns);
      if (quoteCheck.dropped > 0) {
        log.warn(`[pending_work] dropped ${quoteCheck.dropped} correction/preference entr(y/ies) whose user_quote is not in a user turn, for ${item.session_id}`);
      }
      // Before anything is written with the item's project: an item queued
      // without one takes its session row's (see adoptSessionRowProject).
      await adoptSessionRowProject(item, store);
      const prior: PriorExtractions = { conceptNames: [], artifactPaths: [], skillNames: [] };
      const counts = await writeExtractionResults(
        extractionData as Record<string, any>,
        item.session_id,
        store,
        embeddings,
        prior,
        item.task_id,
        item.project_id,
        undefined,
        // Where a concept's derived_from edge goes when the item has no task.
        item.surreal_session_id,
      );
      if (item.work_type === "coalesced_extraction") {
        const parsed = extractionData as Record<string, any>;
        if (typeof parsed.handoff_note === "string" && parsed.handoff_note.length >= 20 && !isJunkExtractionText(parsed.handoff_note)) {
          await commitHandoffNote(parsed.handoff_note, item, state);
        }
        if (typeof parsed.reflection === "string" && parsed.reflection.length >= 20 && parsed.reflection.toLowerCase().trim() !== "skip" && !isJunkExtractionText(parsed.reflection)) {
          await commitReflection(parsed.reflection.slice(0, REFLECTION_MAX), item, state);
        }

        // Three-bucket scoring: backfill rules_compliance + curation on turn_score rows
        const rulesCompliance = typeof parsed.rules_compliance === "number"
          ? clamp01(parsed.rules_compliance)
          : 0.7;

        // Curation analysis over the same 50 most recent turns as before,
        // taken from the single fetch above.
        const curationTurns: TurnData[] = (sessionTurns ?? []).slice(-50);
        const curationTranscript = buildTranscript(curationTurns);
        const toolNames = curationTurns.map(t => t.tool_name ?? "").filter(Boolean);
        const curation = computeCurationScore(curationTranscript, toolNames);

        // Compute composite in JS (avoids SurrealQL IF/THEN/ELSE risk) and write scalar values
        const sid = item.session_id;
        const turnScoreRows = await store.queryFirst<{ id: string; context_util: number | null }>(
          `SELECT id, context_util FROM turn_score WHERE session_id = $sid`,
          { sid },
        ).catch(() => []);

        for (const row of turnScoreRows as { id: string; context_util: number | null }[]) {
          const cu = row.context_util != null ? row.context_util : 0;
          const cuWeight = row.context_util != null ? 0.3 : 0;
          const composite = (0.6 * rulesCompliance) + (cuWeight * cu) + (0.1 * curation);
          try {
            assertRecordId(String(row.id));
            await store.queryExec(
              `UPDATE ${row.id} SET rules_compliance = $rc, curation = $cur, composite = $comp`,
              { rc: rulesCompliance, cur: curation, comp: composite },
            );
          } catch (e) { swallow("pending-work:turnScoreUpdate", e); }
        }
      }
      return {
        counts,
        dropped_invalid: validation.dropped,
        dropped_unverified: quoteCheck.dropped,
        ...(validation.unknownKeys.length > 0 ? { ignored_keys: validation.unknownKeys } : {}),
      };
    }

    case "causal_graduate": {
      // Every skill was validated before this point (rejectUnusableResult), so
      // none is written unless all are within bounds; re-checked for a direct
      // caller.
      const { skills, errors } = validateGraduationResult(results);
      if (errors.length > 0) throw new Error(`skill synthesis invalid: ${errors.slice(0, 3).join("; ")}`);
      let created = 0;
      for (const parsed of skills) {
        await createSkillRecord(parsed, item, state);
        created++;
      }
      // K31: the graduation watermark is now stamped at FETCH time
      // (buildWorkPayload claims the chains atomically BEFORE handing them to
      // the agent), NOT here. The pre-K31 post-creation stamp opened a
      // duplicate-skill window: two items fetched the same ungraduated chains
      // and both reached this point before either watermark landed. Stamping at
      // claim time closes that window; this handler now just persists the
      // synthesized skills.
      //
      // R8 failure-recovery: a no-op synthesis (zero skills created — agent
      // returned [], or every candidate skill was dropped by the parser) must
      // RELEASE the chains it claimed, not strand them. Pre-R8 the comment here
      // said the claim was "consumed by design"; that left a transient empty
      // commit permanently burning the whole claimed backlog (graduated_at set,
      // never synthesized). Un-stamp the won chains back to graduated_at = NONE
      // so a later graduation item retries them. When >=1 skill WAS created we
      // keep the watermark (those chains are genuinely graduated).
      if (created === 0) {
        await unstampGraduatedChains(item, state)
          .catch(err => swallow.warn("pending-work:unstamp-on-noop", err));
      }
      return { skills_created: created };
    }

    case "soul_generate": {
      // Validated like a consolidation (pre-CAS already rejected anything
      // invalid; this re-check guards a direct caller). Never repaired.
      const { doc } = await verdictForSoulResult(store, item, results);
      if (!doc || doc.kind !== "ok") throw new Error(`soul document invalid: ${doc && doc.kind === "reject" ? doc.errors.slice(0, 3).join("; ") : "no result"}`);
      const outcome = await createSoul(doc.text, store);
      if (outcome === "failed") throw new Error("Failed to create soul record");
      if (outcome === "exists") {
        // Raced by a concurrent generate (or a zombie that slipped the
        // fetch-side hasSoul gate). The existing soul is canonical — this
        // item's document is discarded and NO author-only side effects run:
        // the double-celebration bug was two racers both recording
        // graduation_events, each of which a later session-start celebrated.
        return { skipped: true, reason: "soul already exists" };
      }
      const report = await checkGraduation(store);
      await recordGraduationEvent(store, report);
      log.info(`[GRADUATION] Soul created by subagent (${doc.text.length} chars)`);
      return { graduated: true, chars: doc.text.length };
    }

    case "soul_evolve": {
      const { entry } = await verdictForSoulResult(store, item, results);
      if (!entry || entry.kind === "reject") throw new Error(`soul update invalid: ${entry && entry.kind === "reject" ? entry.errors.slice(0, 3).join("; ") : "no result"}`);
      const until = item.soul_experience_until ?? null;
      if (entry.kind === "null" || entry.kind === "duplicate") {
        // Nothing new: the experience was considered, so the watermark moves
        // on (unless a consolidation became pending meanwhile).
        await advanceSoulWatermark(store, until);
        return entry.kind === "null" ? { update: null } : { update: null, duplicate: true };
      }
      const applied = await applySoulEntry(store, {
        text: entry.text,
        evidence: entry.evidence,
        workId: String(item.id),
        until: until ?? new Date().toISOString(),
      });
      return { soul_update: applied.outcome, ...(applied.version !== undefined ? { version: applied.version } : {}) };
    }

    case "soul_consolidate": {
      const { doc } = await verdictForSoulResult(store, item, results);
      if (!doc || doc.kind !== "ok") throw new Error(`soul consolidation invalid: ${doc && doc.kind === "reject" ? doc.errors.slice(0, 3).join("; ") : "no result"}`);
      const basisVersion = Number(item.soul_basis_version ?? NaN);
      if (!Number.isFinite(basisVersion)) throw new Error("soul consolidation item carries no basis version");
      if (item.soul_mode === "migration") {
        const r = await applySoulMigration(store, {
          body: doc.text, basisVersion, workId: String(item.id), note: doc.note, omitted: doc.omitted,
        });
        // A legacy row changed after the snapshot: refused, nothing archived,
        // the legacy soul stays live until the operator re-snapshots.
        if (r.refused) {
          return {
            refused: r.refused, changed_rows: r.changed ?? [], missing_rows: r.missing ?? [],
            message: `Migration not committed: the legacy soul changed after the snapshot. ${SOUL_RESNAPSHOT_HINT}`,
          };
        }
        // A stale basis (migration no longer pending, or a second item) is a
        // no-op: the soul already moved on.
        return r.applied
          ? {
              migrated: true, chars: doc.text.length, legacy_rows_archived: r.archived ?? 0,
              ...(r.unsnapshotted ? { unsnapshotted_soul_rows: r.unsnapshotted } : {}),
            }
          : { discarded: true, reason: "stale basis: the migration is no longer pending" };
      }
      const r = await applySoulConsolidation(store, {
        body: doc.text, basisVersion, overflowId: String(item.soul_overflow_id ?? ""), workId: String(item.id), note: doc.note,
      });
      return r.applied ? { consolidated: true, chars: doc.text.length, version: r.version } : { discarded: true, reason: "stale basis: the soul changed since this consolidation was fetched" };
    }

    default:
      return { skipped: true, reason: `unknown work_type: ${item.work_type}` };
  }
}

// ── create_knowledge_gems ────────────────────────────────────────────────────
// Direct-write path for structured knowledge extracted from external sources
// (PDFs, articles, docs). Bypasses the pending_work queue because there is no
// session transcript — the source is a document and the "extraction" happens
// in a foreground conversation.
//
// Each gem becomes a `concept` record. An `artifact` record is created for
// the source, and every gem gets a `derived_from` edge to the source artifact.
// `links` create named edges between gems (by gem name — resolved to record
// id via the concept id map built during gem creation).

interface GemInput {
  name: string;        // short identifier, used for link resolution
  content: string;     // the actual insight text (embedded + stored on concept)
  importance?: number; // 1-10, defaults to 7
}

interface GemLink {
  from: string;   // gem name
  to: string;     // gem name
  // Relation name. Must be one of the schema-defined concept→concept edges:
  //   "broader"   — from is a broader concept than to (parent of)
  //   "narrower"  — from is narrower than to (child of)
  //   "related_to" — from and to are related but not hierarchical
  // Other edge names are silently dropped because there's no schema table
  // for them. If you need a new relation type, define it in schema.surql.
  edge: "broader" | "narrower" | "related_to";
}

const VALID_GEM_EDGES = new Set<string>(["broader", "narrower", "related_to"]);

/** First size-cap violation in a create_knowledge_gems call, or null. */
function checkGemCaps(
  source: string,
  sourceType: string,
  sourceDescription: string,
  gems: GemInput[],
  links: GemLink[],
): string | null {
  if (source.length > GEM_SOURCE_MAX) return `source is ${source.length} chars (limit ${GEM_SOURCE_MAX})`;
  if (sourceType.length > GEM_SOURCE_TYPE_MAX) return `source_type is ${sourceType.length} chars (limit ${GEM_SOURCE_TYPE_MAX})`;
  if (sourceDescription.length > GEM_SOURCE_DESCRIPTION_MAX) {
    return `source_description is ${sourceDescription.length} chars (limit ${GEM_SOURCE_DESCRIPTION_MAX})`;
  }
  if (gems.length > GEMS_PER_CALL_MAX) return `${gems.length} gems in one call (limit ${GEMS_PER_CALL_MAX})`;
  if (links.length > GEM_LINKS_MAX) return `${links.length} links in one call (limit ${GEM_LINKS_MAX})`;
  for (let i = 0; i < gems.length; i++) {
    const g = gems[i] as unknown as Record<string, unknown> | null;
    const name = g && typeof g.name === "string" ? g.name : "";
    const content = g && typeof g.content === "string" ? g.content : "";
    if (name.length > GEM_NAME_MAX) return `gems[${i}].name is ${name.length} chars (limit ${GEM_NAME_MAX})`;
    if (content.length > GEM_CONTENT_MAX) return `gems[${i}].content is ${content.length} chars (limit ${GEM_CONTENT_MAX})`;
  }
  return null;
}

export async function handleCreateKnowledgeGems(
  state: GlobalPluginState,
  session: SessionState,
  args: Record<string, unknown>,
): Promise<{ content: Array<{ type: "text"; text: string }> }> {
  const { store, embeddings } = state;

  if (!store.isAvailable()) return text("Error: database unavailable");

  const source = String(args.source ?? "").trim();
  const sourceType = String(args.source_type ?? "document").trim();
  const sourceDescription = String(args.source_description ?? "").trim();
  const gems = Array.isArray(args.gems) ? (args.gems as GemInput[]) : [];
  const links = Array.isArray(args.links) ? (args.links as GemLink[]) : [];

  if (!source) return text("Error: source is required");
  if (gems.length === 0) return text("Error: at least one gem is required");

  // Size caps and the per-session budget (engine/write-caps.ts). Checked in
  // full BEFORE any write: an over-limit call writes nothing.
  const capError = checkGemCaps(source, sourceType, sourceDescription, gems, links);
  if (capError) return text(`Error: ${capError}. Nothing was written.`);
  let alreadyWritten: number;
  try {
    alreadyWritten = await countSessionGems(store, session.sessionId);
  } catch (e) {
    return text(`Error: could not check this session's gem budget (${serializeError(e)}). Nothing was written.`);
  }
  if (alreadyWritten + gems.length > GEMS_PER_SESSION_MAX) {
    return text(
      `Error: this session has already written ${alreadyWritten} gems; ${gems.length} more would exceed the ` +
      `per-session limit of ${GEMS_PER_SESSION_MAX}. Nothing was written.`,
    );
  }
  // Stamp the session's project so the gems are scoped like every other write
  // (finding F2: unstamped rows surfaced in every project).
  const projectId = session.projectId || undefined;

  try {
    // 1. Create artifact for the source document via commitKnowledge so the
    //    artifact auto-seals artifact_mentions edges to the concept graph.
    const { id: artifactId } = await commitKnowledge(
      { store, embeddings },
      {
        kind: "artifact",
        path: source,
        type: sourceType,
        description: sourceDescription || source,
        projectId,
      },
    );

    // 2. Create each gem as a concept, build name -> id map
    const nameToId = new Map<string, string>();
    const conceptIds: string[] = [];
    let skipped = 0;

    for (const gem of gems) {
      if (!gem?.name || !gem?.content) {
        skipped++;
        continue;
      }
      const cleanContent = stripStructuralTags(gem.content);
      let gemEmb: number[] | null = null;
      if (embeddings.isAvailable()) {
        try { gemEmb = await embeddings.embed(cleanContent); } catch { /* ok */ }
      }
      const { id: conceptId } = await commitKnowledge(state, {
        kind: "concept",
        name: cleanContent,
        source: `gem:${source}`,
        provenance: {
          session_id: session.sessionId,
          source_kind: "gem",
          skill_name: "create_knowledge_gems",
        },
        precomputedVec: gemEmb,
        projectId,
        // v0.7.78: route the concept→artifact derived_from edge through
        // commitKnowledge's auto-seal instead of hand-wiring after. The
        // edge is what links a gem to the source artifact (PDF / doc / etc.)
        // it was extracted from.
        derivedFromTargetId: artifactId,
      });
      if (!conceptId) {
        skipped++;
        continue;
      }
      nameToId.set(gem.name, conceptId);
      conceptIds.push(conceptId);
    }

    // 3. Create cross-link edges between gems. Surface why each skip happened
    // so the caller can correct the call instead of silently losing edges.
    let edgesCreated = 0;
    const edgeFailures: Array<{ from: string; to: string; edge: string; reason: string }> = [];
    for (const link of links) {
      if (!link?.from || !link?.to || !link?.edge) {
        edgeFailures.push({
          from: link?.from ?? "?",
          to: link?.to ?? "?",
          edge: link?.edge ?? "?",
          reason: "missing from/to/edge field",
        });
        continue;
      }
      if (!VALID_GEM_EDGES.has(link.edge)) {
        edgeFailures.push({
          from: link.from,
          to: link.to,
          edge: link.edge,
          reason: `edge type not in schema; valid concept→concept edges are: ${Array.from(VALID_GEM_EDGES).join(", ")}`,
        });
        continue;
      }
      const fromId = nameToId.get(link.from);
      const toId = nameToId.get(link.to);
      if (!fromId || !toId) {
        edgeFailures.push({
          from: link.from,
          to: link.to,
          edge: link.edge,
          reason: !fromId && !toId
            ? `neither '${link.from}' nor '${link.to}' matches any gem name in this call`
            : !fromId
              ? `'${link.from}' does not match any gem name in this call`
              : `'${link.to}' does not match any gem name in this call`,
        });
        continue;
      }
      // v0.7.81: migrated from hand-wired store.relate to linkConceptCrossLink
      // helper in commit.ts so this writer lives behind the canonical
      // write-path module. VALID_GEM_EDGES has already gated link.edge to
      // broader|narrower|related_to so the helper's internal whitelist is a
      // redundant safety check.
      const added = await linkConceptCrossLink({ store, embeddings }, fromId, toId, link.edge as "broader" | "narrower" | "related_to");
      if (added > 0) {
        edgesCreated++;
      } else {
        edgeFailures.push({
          from: link.from,
          to: link.to,
          edge: link.edge,
          reason: "linkConceptCrossLink returned 0 (see daemon log for swallow.warn detail)",
        });
      }
    }

    log.info(`[gems] source=${source} concepts=${conceptIds.length} edges=${edgesCreated} edge_failures=${edgeFailures.length} concepts_skipped=${skipped}`);

    return text(JSON.stringify({
      success: true,
      source,
      artifact_id: artifactId,
      concepts_created: conceptIds.length,
      concepts_skipped: skipped,
      edges_created: edgesCreated,
      edges_skipped: edgeFailures.length,
      edge_failures: edgeFailures,
      concept_ids: conceptIds,
    }));
  } catch (e) {
    log.error("[gems] failed:", e);
    return text(JSON.stringify({ success: false, error: serializeError(e) }));
  }
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function text(s: string): { content: Array<{ type: "text"; text: string }> } {
  return { content: [{ type: "text", text: s }] };
}

interface ExtractedSkill {
  name: string;
  description: string;
  preconditions?: string;
  steps: { tool: string; description: string }[];
  postconditions?: string;
}

/** 0.7.32: trace why a parser drop happened. Truncates payload preview to
 *  300 chars and tags with the specific reason so a daemon-log scan can
 *  retroactively answer "why did skills_created return 0?". */
function tracedrop(reason: string, payload: unknown): void {
  let preview: string;
  try {
    preview = typeof payload === "string"
      ? payload.slice(0, 300)
      : JSON.stringify(payload).slice(0, 300);
  } catch {
    preview = "<unserializable>";
  }
  log.warn(`[graduation-parser] drop reason=${reason} payload=${preview}`);
}

/** 0.7.32: shared name + steps coercion logic, used by both single-skill
 *  and causal-graduate paths. Subagents emit varied shapes — accept any
 *  reasonable name alias and coerce string-array steps to {tool,
 *  description} objects rather than dropping the row entirely. */
function coerceSkill(parsed: any, traceTag: string): ExtractedSkill | null {
  if (!parsed || typeof parsed !== "object") {
    tracedrop(`${traceTag}:not-an-object`, parsed);
    return null;
  }
  // Name aliases — try name → title → skill_name → id.
  const name = parsed.name ?? parsed.title ?? parsed.skill_name ?? parsed.id;
  if (!name || typeof name !== "string") {
    tracedrop(`${traceTag}:missing-name`, parsed);
    return null;
  }
  if (!Array.isArray(parsed.steps)) {
    tracedrop(`${traceTag}:steps-not-array`, parsed);
    return null;
  }
  if (parsed.steps.length === 0) {
    tracedrop(`${traceTag}:steps-empty`, parsed);
    return null;
  }
  // Coerce string-array steps into {tool, description} objects so we can
  // land the row instead of dropping it. Future maintenance can re-extract
  // the tool tag from description; an unwritten skill is unrecoverable.
  const steps = parsed.steps.map((s: any) => {
    if (typeof s === "string") return { tool: "unknown", description: s };
    if (s && typeof s === "object") {
      return {
        tool: String(s.tool ?? s.name ?? "unknown"),
        description: String(s.description ?? s.text ?? s.desc ?? ""),
      };
    }
    return { tool: "unknown", description: String(s) };
  });
  return {
    name: String(name),
    description: String(parsed.description ?? ""),
    preconditions: parsed.preconditions ? String(parsed.preconditions) : undefined,
    steps,
    postconditions: parsed.postconditions ? String(parsed.postconditions) : undefined,
  };
}

function parseSkillResult(results: unknown): ExtractedSkill | null {
  let parsed: any;
  if (typeof results === "string") {
    if (results.trim() === "null" || results.trim() === "None") return null;
    // The shared tolerant parse (fence, first-to-last span; no quadratic
    // regex — review N2).
    const p = extractModelJson(results);
    if (!p.ok) {
      tracedrop("skill:json-parse-failed", results);
      return null;
    }
    parsed = p.value;
  } else {
    parsed = results;
  }
  return coerceSkill(parsed, "skill");
}

function parseCausalGraduationResult(results: unknown): ExtractedSkill[] {
  // 0.7.32: tolerant unwrap. Subagents may emit a top-level array (canonical),
  // a wrapped object {skills: [...]} or {result: [...]}, or a single skill
  // object instead of a batch. Accept all shapes; only return [] when
  // truly nothing skill-shaped is present, with a trace line each time.
  let arr: unknown[];
  let parsed: unknown = results;

  if (typeof parsed === "string") {
    // The same parse the write guard applies (review N4), index-based (N2).
    const p = extractModelJson(parsed);
    if (!p.ok) {
      tracedrop("causal_graduate:json-parse-failed", parsed);
      return [];
    }
    parsed = p.value;
  }

  if (Array.isArray(parsed)) {
    arr = parsed;
  } else if (parsed && typeof parsed === "object") {
    // Try common wrapper keys before falling through.
    const obj = parsed as Record<string, unknown>;
    const wrapped = obj.skills ?? obj.result ?? obj.extracted ?? obj.items ?? obj.data;
    if (Array.isArray(wrapped)) {
      arr = wrapped;
    } else if (obj.name && Array.isArray(obj.steps)) {
      // Single-skill object (subagent submitted one instead of a batch).
      arr = [obj];
    } else {
      tracedrop("causal_graduate:not-an-array", obj);
      return [];
    }
  } else {
    tracedrop("causal_graduate:not-an-object", parsed);
    return [];
  }

  return arr.map(item => coerceSkill(item, "causal_graduate")).filter((s): s is ExtractedSkill => s !== null);
}

/** A coalesced extraction result as an object, or why it is not one. A string
 *  goes through extractModelJson (whole text, code fence, first-to-last span),
 *  the parse the write guard applies too. Exported for the regression test. */
export function parseExtractionResult(results: unknown): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  let r: unknown = results;
  if (typeof r === "string") {
    const p = extractModelJson(r);
    if (!p.ok) return { ok: false, error: "Could not parse extraction JSON: return one JSON object" };
    r = p.value;
  }
  if (validateExtraction(r).notObject) return { ok: false, error: "Extraction result is not a JSON object" };
  return { ok: true, value: r as Record<string, unknown> };
}

/** Skills one causal_graduate commit may create. The input is a few chain
 *  groups; more than this is a runaway synthesis, not more knowledge. */
export const GRADUATION_SKILLS_MAX = 5;
/** Characters of a synthesized step's `tool` (a tool name, not prose). */
export const SKILL_STEP_TOOL_MAX = 64;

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
export function validateGraduationResult(results: unknown): { skills: ExtractedSkill[]; errors: string[] } {
  const parsed = parseCausalGraduationResult(results);
  const errors: string[] = [];
  if (parsed.length > GRADUATION_SKILLS_MAX) {
    errors.push(`${parsed.length} skills in one result (limit ${GRADUATION_SKILLS_MAX}): keep the ${GRADUATION_SKILLS_MAX} most useful`);
  }
  const seen = new Set<string>();
  const skills = parsed.map((sk, i) => {
    const name = sk.name.trim();
    if (!SKILL_NAME_RE.test(name)) {
      errors.push(`skills[${i}].name ${JSON.stringify(name.slice(0, 80))} must be kebab-case: lowercase letters, digits and hyphens, 2-64 characters, starting with a letter or digit`);
    } else if (isSeedName(name)) {
      errors.push(`skills[${i}].name "${name}" is the name of a skill shipped with laqrumcode; use another name`);
    } else if (isSeedForkName(name)) {
      errors.push(`skills[${i}].name "${name}" is the name of a preserved fork of a shipped skill; use another name`);
    } else if (seen.has(name)) {
      errors.push(`skills[${i}].name "${name}" is used twice in this result`);
    }
    seen.add(name);
    if (!sk.description.trim()) errors.push(`skills[${i}].description is required`);
    sk.steps.forEach((st, j) => {
      if (String(st.tool ?? "").length > SKILL_STEP_TOOL_MAX) {
        errors.push(`skills[${i}].steps[${j}].tool is ${String(st.tool).length} chars (limit ${SKILL_STEP_TOOL_MAX}; a tool name, not prose)`);
      }
    });
    return { ...sk, name };
  });
  return { skills, errors };
}

async function createSkillRecord(
  parsed: ExtractedSkill,
  item: PendingWorkItem,
  state: GlobalPluginState,
): Promise<Record<string, unknown>> {
  // v0.7.79: migrated to commitKnowledge({ kind: "skill" }). Behavior change:
  // commitSkill auto-seals skill_uses_concept via linkToRelevantConcepts
  // similarity scan (no conceptIds passed). Pre-v0.7.79 this writer SKIPPED
  // skill_uses_concept entirely — that was the load-bearing gap closed by
  // this iteration.
  const result = await commitKnowledge(state, {
    kind: "skill",
    name: String(parsed.name).slice(0, 100),
    description: String(parsed.description).slice(0, 200),
    preconditions: parsed.preconditions ? String(parsed.preconditions).slice(0, 200) : undefined,
    steps: parsed.steps.slice(0, 8).map(s => ({ tool: String(s.tool ?? "unknown"), description: String(s.description ?? "").slice(0, 200) })),
    postconditions: parsed.postconditions ? String(parsed.postconditions).slice(0, 200) : undefined,
    taskId: item.task_id,
    projectId: item.project_id,
  });
  return { skill_id: result.id, name: parsed.name };
}

// 0.7.32: file-internal parser exposure for the test harness only. Do not
// import from production code — the canonical entry points are
// `commit_work_results` and the work-type case dispatchers above. The
// parsers are tested directly because they're pure helpers and the full
// dispatch path requires a SurrealStore + EmbeddingService.
export const __test__ = {
  parseSkillResult,
  parseCausalGraduationResult,
  validateGraduationResult,
};

/** The single-line normalization every soul entry passes through: an entry
 *  cannot carry a line break (or a structural tag) into the rendered block. */
export { normalizeSoulEntryText };
