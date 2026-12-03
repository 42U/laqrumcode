/**
 * supersede MCP tool — explicit stale-knowledge correction.
 *
 * "This thing we believed is no longer true — here is the new version."
 *   1. Writes a correction memory (category "correction", importance 9).
 *   2. Resolves the stale rows: by record id (`old_id`, checked one by one),
 *      or by `old_text` — which supersedes only rows the text is
 *      (near-)verbatim from; see src/engine/supersede-match.ts for why cosine
 *      similarity is not enough.
 *   3. Seals a `supersedes` edge to each target and demotes it (concept:
 *      stability decay; memory: status "superseded").
 *
 * The response names every row it demoted, with a preview, and lists near
 * misses with their ids, so the caller can see what happened and follow up by
 * id instead of rewording and hoping.
 *
 * Bounds (writepath #5): both texts ≤ SUPERSEDE_TEXT_MAX chars; at most
 * SUPERSEDE_SESSION_MAX calls per session, counted from the correction rows
 * this tool already wrote (so a restart does not reset it); at most
 * COMMIT_SUPERSEDE_MAX_TARGETS targets per call, all in the session's project
 * (or unscoped rows, which are visible everywhere) — enforced in commitCorrection.
 */
import type { GlobalPluginState, SessionState } from "../engine/state.js";
export declare function handleSupersede(state: GlobalPluginState, session: SessionState, args: Record<string, unknown>): Promise<{
    content: Array<{
        type: "text";
        text: string;
    }>;
}>;
export declare function parseRecordIdList(raw: unknown): string[];
