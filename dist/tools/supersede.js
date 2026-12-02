/**
 * supersede MCP tool — explicit stale-knowledge correction.
 *
 * Lets users/bots say "this thing we believed is no longer true — here is
 * the new version." The substrate:
 *   1. Embeds the old text, finds the top-N concepts whose embedding
 *      matches (via linkSupersedesEdges threshold)
 *   2. Writes a new memory node with the correction text (category
 *      "correction", importance 9)
 *   3. Creates supersedes edges: correction_memory → stale_concept
 *   4. Decays the stability of each superseded concept so it loses
 *      priority in recall
 *
 * This is the explicit, structured alternative to letting the daemon
 * detect corrections from transcript text — useful when the bot KNOWS
 * a belief is stale and wants to mark it definitively rather than hope
 * the extractor catches it.
 *
 * Bounds (writepath #5): both texts ≤ SUPERSEDE_TEXT_MAX chars; at most
 * SUPERSEDE_SESSION_MAX calls per session, counted from the correction rows
 * this tool already wrote (so a restart does not reset it); at most
 * COMMIT_SUPERSEDE_MAX_TARGETS targets per call, all in the session's project
 * (or unscoped rows, which are visible everywhere) — enforced in commitCorrection.
 */
import { commitKnowledge } from "../engine/commit.js";
import { countSessionSupersedes, SUPERSEDE_SESSION_MAX, SUPERSEDE_SOURCE, SUPERSEDE_TEXT_MAX, } from "../engine/write-caps.js";
export async function handleSupersede(state, session, args) {
    const oldText = String(args.old_text ?? "").trim();
    const newText = String(args.new_text ?? "").trim();
    if (!oldText || !newText) {
        return { content: [{ type: "text", text: "Error: both `old_text` (stale belief) and `new_text` (correction) are required." }] };
    }
    if (oldText.length > SUPERSEDE_TEXT_MAX || newText.length > SUPERSEDE_TEXT_MAX) {
        return { content: [{ type: "text", text: `Error: \`old_text\` and \`new_text\` are limited to ${SUPERSEDE_TEXT_MAX} characters each (got ${oldText.length} and ${newText.length}). Nothing was written.` }] };
    }
    let used;
    try {
        used = await countSessionSupersedes(state.store, session.sessionId);
    }
    catch (e) {
        return { content: [{ type: "text", text: `Error: could not check this session's supersede budget (${e instanceof Error ? e.message : String(e)}). Nothing was written.` }] };
    }
    if (used >= SUPERSEDE_SESSION_MAX) {
        return { content: [{ type: "text", text: `Error: this session has already made ${used} supersede calls (limit ${SUPERSEDE_SESSION_MAX} per session). Nothing was written.` }] };
    }
    const importance = typeof args.importance === "number" && Number.isFinite(args.importance)
        ? Math.min(10, Math.max(1, args.importance)) // documented 1–10 scale
        : 9;
    // v0.7.81: migrated to commitKnowledge({ kind: "correction" }) — one
    // helper now writes the correction memory, resolves the target by
    // cosine on oldText, seals the supersedes edge, and runs decay. The
    // previous two-step (commitKnowledge memory + linkSupersedesEdges) is
    // retired along with src/engine/supersedes.ts in this release.
    const result = await commitKnowledge(state, {
        kind: "correction",
        text: `CORRECTION: ${newText} (replaces: ${oldText})`,
        oldText,
        importance,
        sessionId: session.sessionId,
        projectId: session.projectId || undefined,
        source: SUPERSEDE_SOURCE,
    });
    const correctionMemId = result.id;
    if (!correctionMemId) {
        return { content: [{ type: "text", text: "Error: failed to write correction memory." }] };
    }
    const superseded = result.supersededIds?.length ?? 0;
    const skipped = result.skippedByGuard ?? [];
    return {
        content: [{
                type: "text",
                text: JSON.stringify({
                    ok: true,
                    correction_memory_id: correctionMemId,
                    superseded_concepts: superseded,
                    superseded_ids: result.supersededIds ?? [],
                    // 2026-06-09: candidates above threshold that the long-body collateral
                    // guard excluded — verify nothing legitimate was skipped; if one IS the
                    // intended target, re-run with old_text matching its content exactly.
                    ...(skipped.length > 0 ? { skipped_by_guard: skipped } : {}),
                    message: superseded === 0
                        ? (skipped.length > 0
                            ? "No target superseded: every candidate above threshold was excluded (see skipped_by_guard — another project's row, or a long document that only partially matched). If one is the real target in this project, re-run with old_text matching its content exactly."
                            : "Correction stored but no concepts matched the old text above threshold — consider rephrasing the old_text to better match existing concept content.")
                        : `Marked ${superseded} concept${superseded === 1 ? "" : "s"} as superseded.`,
                }, null, 2),
            }],
    };
}
