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
export declare const RESTORE_MAX_IDS = 3;
export declare const RESTORE_SESSION_MAX = 20;
/** Test hook. */
export declare function resetRestoreBudgets(): void;
export declare const NOT_FOUND_HERE = "not found among the rows this session can change";
type Result = {
    content: Array<{
        type: "text";
        text: string;
    }>;
};
export declare function handleRestoreSuperseded(state: GlobalPluginState, session: SessionState, args: Record<string, unknown>): Promise<Result>;
export {};
