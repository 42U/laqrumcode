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
import { commitKnowledge, COMMIT_SUPERSEDE_MAX_TARGETS } from "../engine/commit.js";
import { RECORD_ID_RE } from "../engine/errors.js";
import { SUPERSEDE_OTHER_PROJECT_ROW } from "../engine/supersede-match.js";
import { renderStoredText, quoteIdNotes } from "../engine/sanitize.js";
import { countSessionSupersedes, SUPERSEDE_SESSION_MAX, SUPERSEDE_SOURCE, SUPERSEDE_TEXT_MAX, } from "../engine/write-caps.js";
export async function handleSupersede(state, session, args) {
    const oldText = String(args.old_text ?? "").trim();
    const newText = String(args.new_text ?? "").trim();
    const oldIds = parseRecordIdList(args.old_id);
    if (!newText || (!oldText && oldIds.length === 0)) {
        return { content: [{ type: "text", text: "Error: `new_text` (the correction) is required, plus either `old_id` (record id of the stale memory/concept — preferred) or `old_text` (the stale belief, verbatim)." }] };
    }
    if (oldIds.length > COMMIT_SUPERSEDE_MAX_TARGETS) {
        return { content: [{ type: "text", text: `Error: \`old_id\` takes at most ${COMMIT_SUPERSEDE_MAX_TARGETS} record ids per call (got ${oldIds.length}). Nothing was written.` }] };
    }
    // The offending value is not repeated in the error (it can be injected text).
    const badAt = oldIds.findIndex((id) => !RECORD_ID_RE.test(id) || !/^(?:memory|concept):/.test(id));
    if (badAt !== -1) {
        return { content: [{ type: "text", text: `Error: \`old_id\` must be memory:… or concept:… record ids (entry ${badAt + 1} of ${oldIds.length} is not one). Nothing was written.` }] };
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
    // commitKnowledge({ kind: "correction" }) writes the correction memory,
    // resolves the targets (by id, else by text — supersede-match.ts), seals
    // the supersedes edges and runs decay. Ids win when both are given;
    // old_text then only documents what was replaced.
    //
    // The trailing "(replaces: …)" says HOW the targets were chosen: record
    // ids when they were named, the text when they were matched by it.
    // scripts/audit-supersedes.mjs relies on that to tell a deliberate by-id
    // supersede (never second-guessed) from a text match (compared with the
    // rows it hit), so a by-id call must not end in "(replaces: <text>)".
    const correctionText = oldIds.length > 0
        ? `CORRECTION: ${newText}${oldText ? ` (was: ${oldText})` : ""} (replaces: ${oldIds.join(", ")})`
        : `CORRECTION: ${newText} (replaces: ${oldText})`;
    const result = await commitKnowledge(state, {
        kind: "correction",
        text: correctionText,
        ...(oldIds.length > 0 ? { oldIds } : { oldText }),
        importance,
        sessionId: session.sessionId,
        projectId: session.projectId || undefined,
        source: SUPERSEDE_SOURCE,
    });
    const correctionMemId = result.id;
    if (!correctionMemId) {
        return { content: [{ type: "text", text: "Error: failed to write correction memory." }] };
    }
    const supersededIds = result.supersededIds ?? [];
    const skipped = result.skippedByGuard ?? [];
    const nearMisses = (result.nearMisses ?? []).map((n) => ({ id: n.id, word_overlap: n.containment, similarity: n.score, preview: preview(n.content) }));
    const previews = await loadPreviews(state, supersededIds);
    const superseded = supersededIds.length;
    let message;
    if (superseded === 0 && result.resolveError) {
        // Not "nothing matched": the search itself did not run to completion.
        message = `Correction stored, but the search for the stale item failed (${result.resolveError}), so nothing was superseded. Repeating this call as it is will not help; find the stale item with recall${nearMisses.length > 0 ? " (or in near_misses, which lists what the similarity search found)" : ""} and pass its record id as old_id.`;
    }
    else if (superseded > 0) {
        message = `Marked ${superseded} item${superseded === 1 ? "" : "s"} as superseded. Check each one in \`superseded\` is what you meant.`;
    }
    else if (oldIds.length > 0) {
        message = "Correction stored, but none of the given ids was superseded (see skipped_by_guard for the reason per id).";
    }
    else if (result.oldTextTooShort) {
        const earlier = await earlierTargets(state, correctionMemId, session.projectId ? String(session.projectId) : "");
        message = earlier.length > 0
            ? `Nothing was superseded by this call: ${earlierNote(earlier)}`
            : "Correction stored, but old_text has too few distinctive words to identify a row by text, so nothing was superseded. Find the stale item with recall (or in near_misses, if listed) and pass its record id as old_id.";
    }
    else if (skipped.length > 0 && nearMisses.length === 0 && skipped.every((x) => x.id === SUPERSEDE_OTHER_PROJECT_ROW)) {
        message = "Correction stored, but nothing was superseded: the only row that matches old_text belongs to another project, and can only be superseded from a session in that project.";
    }
    else if (skipped.some((x) => FAILED_STEP_RE.test(x.reason))) {
        // A matching row was found and a read or write on it failed.
        message = "Correction stored, but no row was superseded: a read or write failed on a matching row (see skipped_by_guard for the row and what to do).";
    }
    else if (nearMisses.length > 0 || skipped.length > 0) {
        message = "Correction stored, but no row was superseded by text: no row qualified (near_misses / skipped_by_guard list what was found and why). If one of them is the stale item, call supersede again with its id as old_id.";
        if (skipped.some((x) => x.id === SUPERSEDE_OTHER_PROJECT_ROW))
            message += " (A row of another project also matches; it has no id here and can only be superseded from a session in that project.)";
        const earlier = await earlierTargets(state, correctionMemId, session.projectId ? String(session.projectId) : "");
        if (earlier.length > 0)
            message += ` Note: ${earlierNote(earlier)}`;
    }
    else {
        // The same text is the same correction memory. If it already superseded
        // rows in an earlier call, they are hidden now, and "find it with
        // recall" would send the caller looking for something recall cannot show.
        const earlier = await earlierTargets(state, correctionMemId, session.projectId ? String(session.projectId) : "");
        message = earlier.length > 0
            ? `Nothing was superseded by this call: ${earlierNote(earlier)}`
            : "Correction stored, but nothing matched old_text. Find the stale item with recall and pass its record id as old_id.";
    }
    return {
        content: [{
                type: "text",
                text: JSON.stringify({
                    ok: true,
                    correction_memory_id: correctionMemId,
                    superseded_concepts: superseded,
                    superseded_ids: supersededIds,
                    ...(superseded > 0 ? { superseded: supersededIds.map((id) => ({ id, preview: previews.get(id) ?? "" })) } : {}),
                    // Rows that looked like targets and were left alone (a row of another
                    // project, a long document that only mentions the text, an earlier
                    // correction, the per-call cap), and ids that could not be superseded.
                    ...(skipped.length > 0 ? { skipped_by_guard: skipped } : {}),
                    ...(superseded === 0 && nearMisses.length > 0 ? { near_misses: nearMisses } : {}),
                    message,
                }, null, 2),
            }],
    };
}
/**
 * A record-id argument as a list. Accepts one id, an array, and the two shapes a client
 * that does not send arrays produces: a JSON array in a string, or ids
 * separated by commas/whitespace. Every entry is shape-checked by the caller.
 * An entry that is not a string (a number, an object, a nested array) is kept
 * as a placeholder that fails that check: it is never stringified, which for
 * a deeply nested value would overflow the stack.
 */
const NOT_A_STRING = "(not a string)";
export function parseRecordIdList(raw) {
    let items;
    if (Array.isArray(raw))
        items = raw;
    else if (raw == null)
        items = [];
    else if (typeof raw !== "string")
        items = [raw];
    else {
        const s = raw.trim();
        let parsed;
        if (s.startsWith("[")) {
            try {
                parsed = JSON.parse(s);
            }
            catch { /* fall through to splitting */ }
        }
        items = Array.isArray(parsed) ? parsed : s.split(/[\s,]+/);
    }
    return [...new Set(items.map((x) => (typeof x === "string" ? x.trim() : x == null ? "" : NOT_A_STRING)).filter(Boolean))];
}
const PREVIEW_CHARS = 160;
/** How much of a row is read for its preview. */
const PREVIEW_FETCH_CHARS = 400;
/** One line of a stored row, safe to show in a tool result. Cut first,
 *  render second (as recall does): cutting rendered text could leave the
 *  start of a tag that the renderer had no reason to defuse. */
function preview(text) {
    // Cut by code point, so an emoji at the boundary is not split in half.
    const chars = Array.from(String(text ?? "").replace(/\s+/g, " ").trim());
    return quoteIdNotes(renderStoredText(chars.length > PREVIEW_CHARS ? `${chars.slice(0, PREVIEW_CHARS).join("")}…` : chars.join("")));
}
const earlierNote = (earlier) => `this same correction already superseded ${earlier.join(", ")} earlier, and ${earlier.length === 1 ? "that row is" : "those rows are"} no longer live. Use restore_superseded if that was a mistake.`;
/** Skip reasons commitCorrection gives when a step on a matching row failed. */
const FAILED_STEP_RE = /^(?:write failed;|the link was recorded but|the row's state could not be read)/;
/** Rows this correction memory already superseded and that are still
 *  superseded (at most 3). Only rows this session may see: a correction
 *  memory without a project is shared by every project that repeats its
 *  text, so its links can point at another project's rows, whose ids are not
 *  this session's to learn. */
async function earlierTargets(state, correctionId, pid) {
    if (!RECORD_ID_RE.test(correctionId))
        return [];
    try {
        const rows = await state.store.queryFirst(`SELECT out AS id, out.status AS status, out.superseded_at AS superseded_at, out.project_id AS project_id, <string>(out.resolved_by ?? out.superseded_by ?? '') AS by FROM supersedes WHERE in = type::record($m) AND <string>(out.resolved_by ?? out.superseded_by ?? '') = $m AND (out.project_id IS NONE OR out.project_id IS NULL OR <string>out.project_id IN ['', $pid]) LIMIT 50`, { m: correctionId, pid });
        return rows
            .filter((r) => r.project_id == null || String(r.project_id) === "" || String(r.project_id) === pid)
            // Only rows whose current state is this correction's doing: one that was
            // restored and later superseded by another correction is not.
            .filter((r) => String(r.by ?? "") === correctionId)
            .map((r) => ({ id: String(r.id), live: String(r.id).startsWith("memory:") ? r.status !== "superseded" : r.superseded_at == null }))
            .filter((r) => !r.live && /^(?:memory|concept):[a-zA-Z0-9_]+$/.test(r.id))
            .slice(0, 3)
            .map((r) => r.id);
    }
    catch {
        return [];
    }
}
async function loadPreviews(state, ids) {
    const out = new Map();
    for (const id of ids) {
        if (!RECORD_ID_RE.test(id))
            continue;
        try {
            const field = id.startsWith("memory:") ? "text" : "content";
            const rows = await state.store.queryFirst(`SELECT string::slice(<string>(${field} ?? ''), 0, ${PREVIEW_FETCH_CHARS}) AS t FROM ${id}`);
            out.set(id, preview(String(rows[0]?.t ?? "")));
        }
        catch { /* preview is best-effort */ }
    }
    return out;
}
