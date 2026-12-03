/**
 * restore_superseded MCP tool — undo a supersede.
 *
 * `supersede` demotes a row: a memory gets status "superseded" (hidden from
 * recall), a concept gets `superseded_at` (hidden) and a decayed stability.
 * Until 0.9.2 nothing reversed that; a wrong supersede meant a hand-written
 * database edit. This tool restores named rows, and only rows that a
 * correction superseded:
 *
 *   - a memory whose status is "superseded" and whose `resolved_by` is a
 *     memory (the correction). Archived (forgotten) and resolved memories are
 *     not touched.
 *   - a concept whose `superseded_at` is set and whose `superseded_by` is a
 *     memory.
 *   - neither, when the row carries an `archive_reason`: garbage-collected
 *     and forgotten rows are marked through that column, and
 *     scripts/forget.mjs also stamps rows that were already superseded when
 *     the owner asked to forget them ("forget-hidden:…"), so that this tool
 *     cannot bring them back.
 *
 * The row comes back as it was: memory → active; concept → visible, with the
 * stability it had before (recorded at supersede time since 0.9.2; for an
 * older row the 0.4 decay is inverted, capped at 1.0). The correction memory
 * and its `supersedes` edge are history and stay. A restored row is marked
 * (`restored_at`, `restored_from` = the correction's id) and each restore is
 * logged, so the action leaves a trace outside the session transcript.
 *
 * Bounds: record ids only, at most RESTORE_MAX_IDS per call, never another
 * project's row, RESTORE_SESSION_MAX calls per session (counted in this
 * daemon process). Not offered to background extraction sessions
 * (DRAIN_SESSION_TOOL_NAMES).
 */

import type { GlobalPluginState, SessionState } from "../engine/state.js";
import { RECORD_ID_RE } from "../engine/errors.js";
import { renderStoredText, quoteIdNotes } from "../engine/sanitize.js";
import { log } from "../engine/log.js";
import { parseRecordIdList } from "./supersede.js";

export const RESTORE_MAX_IDS = 3;
export const RESTORE_SESSION_MAX = 20;
/** Inverse of commit.ts COMMIT_STABILITY_DECAY_FACTOR, for rows superseded
 *  before the prior stability was recorded. */
const LEGACY_DECAY_FACTOR = 0.4;
const PREVIEW_CHARS = 160;

/** Sessions whose call count is kept; the oldest is dropped past this. */
const SESSION_BUDGETS_MAX = 5000;
/** How much of a row is read for its preview. */
const PREVIEW_FETCH_CHARS = 400;

const sessionCalls = new Map<string, number>();
/** Test hook. */
export function resetRestoreBudgets(): void { sessionCalls.clear(); }

export const NOT_FOUND_HERE = "not found among the rows this session can change";
const CHANGED_MEANWHILE = "changed while being restored; nothing was done to it";

type Result = { content: Array<{ type: "text"; text: string }> };
const err = (text: string): Result => ({ content: [{ type: "text", text: `Error: ${text} Nothing was changed.` }] });

/** Cut first, render second (as recall does): cutting rendered text could
 *  leave the start of a tag that the renderer had no reason to defuse. */
function preview(text: unknown): string {
  // Cut by code point, so an emoji at the boundary is not split in half.
  const chars = Array.from(String(text ?? "").replace(/\s+/g, " ").trim());
  return quoteIdNotes(renderStoredText(chars.length > PREVIEW_CHARS ? `${chars.slice(0, PREVIEW_CHARS).join("")}…` : chars.join("")));
}

interface Row {
  id?: unknown; project_id?: unknown; status?: unknown; resolved_by?: unknown;
  superseded_at?: unknown; superseded_by?: unknown; archive_reason?: unknown;
  stability?: unknown; stability_before_supersede?: unknown; body?: unknown;
}

export async function handleRestoreSuperseded(
  state: GlobalPluginState,
  session: SessionState,
  args: Record<string, unknown>,
): Promise<Result> {
  const ids = parseRecordIdList(args.id);
  if (ids.length === 0) return err("`id` is required: the record id(s) of the superseded memory/concept to restore.");
  if (ids.length > RESTORE_MAX_IDS) return err(`\`id\` takes at most ${RESTORE_MAX_IDS} record ids per call (got ${ids.length}).`);
  // The offending value is not repeated: this tool's arguments are not
  // redacted, and a mistyped id can be a pasted secret or injected text.
  const badAt = ids.findIndex((id) => !RECORD_ID_RE.test(id) || !/^(?:memory|concept):/.test(id));
  if (badAt !== -1) return err(`\`id\` must be memory:… or concept:… record ids (entry ${badAt + 1} of ${ids.length} is not one).`);

  const used = sessionCalls.get(session.sessionId) ?? 0;
  if (used >= RESTORE_SESSION_MAX) return err(`this session has already made ${used} restore_superseded calls (limit ${RESTORE_SESSION_MAX} per session).`);
  // Re-insert so the map stays ordered by last use, then drop the oldest
  // sessions. (Clearing the whole map would reset every session's count.)
  sessionCalls.delete(session.sessionId);
  sessionCalls.set(session.sessionId, used + 1);
  while (sessionCalls.size > SESSION_BUDGETS_MAX) {
    const oldest = sessionCalls.keys().next().value;
    if (oldest === undefined) break;
    sessionCalls.delete(oldest);
  }

  const pid = session.projectId ? String(session.projectId) : "";
  const restored: Array<{ id: string; superseded_by: string; preview: string; stability?: number }> = [];
  const skipped: Array<{ id: string; reason: string }> = [];

  for (const id of ids) {
    const isMemory = id.startsWith("memory:");
    let row: Row | undefined;
    try {
      const rows = await state.store.queryFirst<Row>(
        `SELECT id, project_id, status, resolved_by, superseded_at, superseded_by, archive_reason, stability, stability_before_supersede, string::slice(<string>(${isMemory ? "text" : "content"} ?? ''), 0, ${PREVIEW_FETCH_CHARS}) AS body FROM ${id}`,
      );
      row = rows[0];
    } catch (e) {
      skipped.push({ id, reason: `lookup failed: ${e instanceof Error ? e.message.slice(0, 120) : "error"}` });
      continue;
    }
    // A missing row and another project's row get the same answer, so the
    // reason does not tell a session whether a foreign id exists.
    const rowProject = row?.id == null || row.project_id == null ? "" : String(row.project_id);
    if (!row?.id || (rowProject && rowProject !== pid)) {
      skipped.push({ id, reason: pid ? NOT_FOUND_HERE : `${NOT_FOUND_HERE} (this session has no project; only unscoped rows can be restored from it)` });
      continue;
    }
    const by = String((isMemory ? row.resolved_by : row.superseded_by) ?? "");
    const isSuperseded = isMemory ? row.status === "superseded" : row.superseded_at != null;
    if (!isSuperseded) { skipped.push({ id, reason: "not_superseded" }); continue; }
    if (row.archive_reason != null) { skipped.push({ id, reason: "archived or forgotten; not restorable with this tool" }); continue; }
    if (!/^memory:[a-zA-Z0-9_]+$/.test(by)) { skipped.push({ id, reason: "not superseded by a correction memory" }); continue; }

    try {
      if (isMemory) {
        // The WHERE repeats every check made above, so a row that changed
        // between the read and this write is left alone.
        const done = await state.store.queryFirst<unknown>(
          `UPDATE ${id} SET status = 'active', resolved_at = NONE, resolved_by = NONE, restored_at = time::now(), restored_from = $by
           WHERE status = 'superseded' AND archive_reason IS NONE AND <string>resolved_by = $by RETURN VALUE id`,
          { by },
        );
        if (done.length === 0) { skipped.push({ id, reason: CHANGED_MEANWHILE }); continue; }
        restored.push({ id, superseded_by: by, preview: preview(row.body) });
      } else {
        const current = typeof row.stability === "number" && Number.isFinite(row.stability) ? row.stability : 0;
        const prior = row.stability_before_supersede;
        const stability = typeof prior === "number" && Number.isFinite(prior) && prior > 0
          ? Math.min(1, prior)
          : Math.min(1, Math.max(current, current / LEGACY_DECAY_FACTOR));
        const done = await state.store.queryFirst<unknown>(
          `UPDATE ${id} SET stability = $s, superseded_at = NONE, superseded_by = NONE, stability_before_supersede = NONE, restored_at = time::now(), restored_from = $by
           WHERE superseded_at != NONE AND archive_reason IS NONE AND <string>superseded_by = $by RETURN VALUE id`,
          { s: stability, by },
        );
        if (done.length === 0) { skipped.push({ id, reason: CHANGED_MEANWHILE }); continue; }
        restored.push({ id, superseded_by: by, preview: preview(row.body), stability: Number(stability.toFixed(3)) });
      }
      log.info(`[restore_superseded] session ${String(session.sessionId).slice(0, 64)} restored ${id} (was superseded by ${by})`);
    } catch (e) {
      skipped.push({ id, reason: `update failed: ${e instanceof Error ? e.message.slice(0, 120) : "error"}` });
    }
  }

  const n = restored.length;
  return {
    content: [{
      type: "text",
      text: JSON.stringify({
        ok: true,
        restored_count: n,
        ...(n > 0 ? { restored } : {}),
        ...(skipped.length > 0 ? { skipped } : {}),
        message: n > 0
          ? `Restored ${n} item${n === 1 ? "" : "s"}. The correction that superseded ${n === 1 ? "it" : "them"} still exists; if its text is wrong too, supersede it by id.`
          : "Nothing was restored (see skipped for the reason per id).",
      }, null, 2),
    }],
  };
}
