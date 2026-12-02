/**
 * Core memory management tool — CRUD on always-loaded directives.
 * Ported from laqrumbrain with SurrealStore injection.
 */
import { Type } from "@sinclair/typebox";
import { stripStructuralTags, renderStoredText } from "../sanitize.js";
import { log } from "../log.js";
import { getTier0AdmissionCap, getTier1BudgetChars, applyCoreBudgetVerbose, isSoulDirectiveRow, } from "../graph-context.js";
const TIER0_MAX_PER_SESSION = 5;
const tier0WritesPerSession = new Map();
/**
 * Per-state guard so we wire the session-removed cleanup hook exactly once
 * per {@link GlobalPluginState} instance. A WeakSet (not a boolean) so that
 * if the module survives a re-import while a new state is constructed in
 * tests, each fresh state still gets its callback registered; and so old
 * state instances are eligible for GC without leaking entries here.
 *
 * The registered callback deletes the per-session entry from
 * {@link tier0WritesPerSession} on SessionEnd / stale-session reaping, so
 * Claude Code's `sessionId` reuse across SessionEnd→SessionStart cycles no
 * longer bleeds the prior cycle's write count into a fresh session (which
 * was silently capping new tier-0 writes).
 *
 * Known dev-only limitation: under hot-reload (vite-node, ts-node-dev, etc.)
 * this module can be re-imported while the same {@link GlobalPluginState}
 * instance persists. The freshly-loaded module gets a new (empty)
 * `hookedStates` and a new (empty) `tier0WritesPerSession`, so the same
 * state gets a SECOND `onSessionRemoved` registration pointing at the new
 * map. Both registrations fire on session removal; the old registration's
 * `.delete()` against the old map is a no-op (the map is unreachable from
 * the new module's code) so the only cost is one wasted callback firing
 * per session-end per reload generation. This does not affect production —
 * the daemon does not hot-reload — and not in tests, which fully discard
 * the state between runs. We accept this rather than wire a deregister
 * disposer through to module unload, which has no reliable hook in Node.
 */
const hookedStates = new WeakSet();
function ensureSessionRemovedHook(state) {
    if (hookedStates.has(state))
        return;
    hookedStates.add(state);
    state.onSessionRemoved((sessionId) => {
        tier0WritesPerSession.delete(sessionId);
    });
}
/** Sentinel id for an entry that is not in the store yet. Real ids are always
 *  `core_memory:<id>`, so this cannot collide with one. */
const CANDIDATE_ID = "(pending admission)";
/**
 * Test a candidate tier-0 entry against the admission cap (graph-context
 * TIER0_ADMISSION_CAP, below the render ceiling), measured the same way the
 * renderer measures, rather than a separate entry count.
 *
 * The candidate is only blamed for evictions it actually causes. Tier 0 can
 * already be over the cap when this runs — `cognitive-bootstrap.ts` and
 * `hooks/profile.ts` create tier-0 rows without passing through this tool —
 * so the drop set is diffed against a baseline computed
 * WITHOUT the candidate. Skipping that diff means a single pre-existing
 * overflow makes every later write fail with a `would_evict` naming entries
 * that had already stopped loading, and tier 0 closes to writes permanently.
 *
 * @param existing    active tier-0 entries, as the store returns them
 * @param candidate   the entry being added, or the post-update form of one
 * @param replacingId on update, the id whose current cost the candidate
 *                    replaces; omitted for a fresh add
 */
export function checkTier0Admission(existing, candidate, replacingId) {
    // R4: the owner's rules are admitted against TIER0_ADMISSION_CAP (60K),
    // below the 70K render ceiling, so every admitted rule is delivered. The
    // legacy soul rows are not rules: they are never counted (and never compete
    // with rules at render time either).
    return checkTierAdmission(existing.filter((e) => !isSoulDirectiveRow(e)), candidate, getTier0AdmissionCap(), replacingId);
}
/** Tier-1 (session-pinned) admission against the tier-1 render budget. Until
 *  2026-12 tier 1 had no write-time check, so an entry could be accepted and
 *  then silently dropped at render time. `existing` = the tier-1 entries of
 *  the session the candidate is pinned to. */
export function checkTier1Admission(existing, candidate, replacingId) {
    return checkTierAdmission(existing, candidate, getTier1BudgetChars(), replacingId);
}
function checkTierAdmission(existing, candidate, budgetChars, replacingId) {
    const byPriorityDesc = (a, b) => (b.priority ?? 50) - (a.priority ?? 50);
    // Incumbents = what remains alongside the candidate. On update the row being
    // rewritten drops out so its OLD cost is not counted on top of its new one.
    // String() every id before comparing. SurrealStore.queryFirst does no id
    // normalization, so `e.id` is a surrealdb RecordId OBJECT, not a string — a
    // bare `===` against an id string is always false and the comparison silently
    // matches nothing. (createCoreMemory and archiveOldTurns already String() for
    // this reason.) Mocked tests using plain-string ids cannot catch it.
    const incumbents = replacingId
        ? existing.filter((e) => String(e.id) !== String(replacingId))
        : [...existing];
    // Baseline: what the renderer drops today, candidate absent. Array sort is
    // stable, so equal priorities keep store order and the candidate — appended
    // last — never outranks an incumbent it ties with.
    const baseline = applyCoreBudgetVerbose([...incumbents].sort(byPriorityDesc), budgetChars);
    const alreadyDropped = new Set(baseline.dropped.map((d) => String(d.id)));
    const fit = applyCoreBudgetVerbose([...incumbents, candidate].sort(byPriorityDesc), budgetChars);
    const base = {
        preExistingDropped: baseline.dropped,
        usedChars: fit.usedChars,
        budgetChars,
    };
    const candidateId = String(candidate.id);
    if (fit.dropped.some((d) => String(d.id) === candidateId)) {
        return { ok: false, reason: "budget_full", evicted: [], ...base };
    }
    // Greedy fill in priority order is monotonic — inserting the candidate can
    // only ever grow the drop set — so this difference is exactly what IT displaced.
    const evicted = fit.dropped.filter((d) => String(d.id) !== candidateId && !alreadyDropped.has(String(d.id)));
    if (evicted.length) {
        return { ok: false, reason: "would_evict", evicted, ...base };
    }
    return { ok: true, evicted: [], ...base };
}
/** Trailing sentence distinguishing "you caused this" from "this was already
 *  broken when you got here". Silence on a pre-existing overflow is what let
 *  the old count cap look correct while entries were being dropped anyway. */
function preExistingNote(v) {
    if (!v.preExistingDropped.length)
        return "";
    const n = v.preExistingDropped.length;
    const ids = v.preExistingDropped.map((d) => `${d.id} (p${d.priority})`).join("; ");
    return ` NOTE: tier 0 was already over budget before this write — ${n} ` +
        `entr${n === 1 ? "y is" : "ies are"} already not loading: ${ids}. That is not ` +
        `caused by this entry; shorten or deactivate them to recover the space.`;
}
function tier0Refusal(v, candidate, incumbents, subject, tierLabel = "Tier 0") {
    const tierLower = tierLabel === "Tier 0" ? "tier-0" : "tier-1";
    if (v.reason === "budget_full") {
        const weakest = [...incumbents]
            .sort((a, b) => (a.priority ?? 50) - (b.priority ?? 50))
            .slice(0, 3)
            .map((e) => `${e.id} (p${e.priority}, ${e.text.length} chars)`)
            .join("; ");
        return {
            content: [{ type: "text", text: `${tierLabel} budget full: ${v.usedChars}/${v.budgetChars} chars across ${incumbents.length} entries. ` +
                        `${subject[0].toUpperCase()}${subject.slice(1)} (p${candidate.priority}, ${candidate.text.length} chars) ` +
                        `does not fit. Shorten it, raise its priority, or deactivate one of the lowest-priority ` +
                        `entries: ${weakest}.` + preExistingNote(v) }],
            details: { error: true, reason: "budget_full", usedChars: v.usedChars, budgetChars: v.budgetChars },
        };
    }
    const n = v.evicted.length;
    const list = v.evicted.map((d) => `${d.id} (p${d.priority})`).join("; ");
    return {
        content: [{ type: "text", text: `Refused: ${subject} (p${candidate.priority}) would push ${n} lower-priority ` +
                    `entr${n === 1 ? "y" : "ies"} out of the ${tierLower} budget, and ${n === 1 ? "it" : "they"} would ` +
                    `silently stop loading: ${list}. Deactivate ${n === 1 ? "it" : "them"} explicitly first, or ` +
                    `lower this entry's priority.` + preExistingNote(v) }],
        details: { error: true, reason: "would_evict", evicted: v.evicted },
    };
}
const coreMemorySchema = Type.Object({
    action: Type.Union([
        Type.Literal("list"),
        Type.Literal("get"),
        Type.Literal("add"),
        Type.Literal("update"),
        Type.Literal("deactivate"),
    ], { description: "Action to perform on core memory. `get` returns one entry's FULL text (list shows a preview)." }),
    tier: Type.Optional(Type.Number({ description: "Filter by tier (0=always loaded, 1=session-pinned). Default: list all." })),
    category: Type.Optional(Type.String({ description: "Category (identity/rules/tools/operations/general)." })),
    text: Type.Optional(Type.String({ description: "Text content for add/update actions." })),
    priority: Type.Optional(Type.Number({ description: "Priority for add/update (higher=loaded first). Default: 50." })),
    id: Type.Optional(Type.String({ description: "Record ID for update/deactivate (e.g. core_memory:abc123)." })),
    session_id: Type.Optional(Type.String({ description: "Session ID for Tier 1 entries." })),
});
export function createCoreMemoryToolDef(state, session) {
    // Idempotent — registers the session-removed cleanup callback exactly
    // once per GlobalPluginState instance. Safe to call on every toolDef
    // construction (and the factory IS called per session/toolset build).
    ensureSessionRemovedHook(state);
    return {
        name: "core_memory",
        label: "Core Memory",
        description: "Manage always-loaded core directives (Tier 0) and session-pinned context (Tier 1). Tier 0 entries are injected VERBATIM (never truncated) into <active_directives> — use for identity, rules, tool patterns. Tier 1 entries are pinned for the current session. `list` previews entries with their sizes; `get` returns one entry's full text.",
        parameters: coreMemorySchema,
        execute: async (_toolCallId, params) => {
            const { store } = state;
            if (!store.isAvailable()) {
                return { content: [{ type: "text", text: "Database unavailable." }], details: null };
            }
            // ── Input bounds (2026-12 audit) ──────────────────────────────────────
            // This tool edits the text injected into every future prompt, and its
            // arguments come from a model that may be acting on something it read.
            //  - `id` must name a core_memory row. It used to be any record id: the
            //    store then ran UPDATE <id> SET active=false / text=… on whatever
            //    table it named (a memory, a skill, a pending_work row).
            //  - tier is 0 or 1; priority is clamped to the documented 0–100.
            //  - the `soul` category belongs to the soul pipeline alone.
            //  - an empty session_id would create a tier-1 row matching EVERY session.
            if (params.id !== undefined && !/^core_memory:[A-Za-z0-9_-]+$/.test(params.id)) {
                return { content: [{ type: "text", text: `Error: '${String(params.id).slice(0, 80)}' is not a core_memory id (expected core_memory:<id>).` }], details: { error: true, reason: "bad_id" } };
            }
            if (params.tier !== undefined && params.tier !== 0 && params.tier !== 1) {
                return { content: [{ type: "text", text: "Error: tier must be 0 or 1." }], details: { error: true, reason: "bad_tier" } };
            }
            if (params.priority !== undefined && typeof params.priority !== "number") {
                params.priority = Number(params.priority); // a string "1000" must not skip the clamp
            }
            if (typeof params.category === "string") {
                // Compare and store the category in one canonical spelling, so a
                // zero-width or look-alike "soul" cannot pass as another word.
                params.category = params.category.normalize("NFKC").replace(/[\u0000-\u001f\u00ad\u180e\u200b-\u200d\u2060\ufeff\[\]]/g, "").trim();
            }
            if (typeof params.priority === "number") {
                params.priority = Number.isFinite(params.priority) ? Math.min(100, Math.max(0, params.priority)) : 50;
            }
            if (params.category !== undefined && /^\s*soul\s*$/i.test(params.category)) {
                return { content: [{ type: "text", text: "Error: the 'soul' category is written only by soul graduation/evolution, not through this tool." }], details: { error: true, reason: "reserved_category" } };
            }
            // 'persona' belonged to the legacy soul seeding: such rows are not
            // counted as rules and stop rendering once the soul is migrated, so an
            // owner rule filed under it would silently vanish. Refuse it up front.
            if (params.category !== undefined && /^\s*persona\s*$/i.test(params.category)) {
                return { content: [{ type: "text", text: "Error: the 'persona' category is reserved for the soul pipeline; file this under identity, rules or general instead." }], details: { error: true, reason: "reserved_category" } };
            }
            if (params.session_id !== undefined && !String(params.session_id).trim())
                params.session_id = undefined;
            try {
                switch (params.action) {
                    case "list": {
                        const entries = await store.getAllCoreMemory(params.tier);
                        if (entries.length === 0) {
                            return { content: [{ type: "text", text: "No core memory entries found." }], details: null };
                        }
                        const formatted = entries.map((e, i) => {
                            const sid = e.session_id ? ` session:${e.session_id}` : "";
                            // A preview, rendered like recalled text (renderStoredText): a
                            // seeded or legacy row's newline cannot start a forged entry
                            // line. `get` stays verbatim — it is what an update is made from.
                            return `${i + 1}. [T${e.tier}/${renderStoredText(String(e.category ?? ""))}/p${e.priority}${sid}] ${e.id} (${e.text.length} chars)\n   ${renderStoredText(e.text.slice(0, 120))}${e.text.length > 120 ? "…" : ""}`;
                        }).join("\n\n");
                        const totalChars = entries.reduce((s, e) => s + e.text.length, 0);
                        return {
                            content: [{ type: "text", text: `${entries.length} core memory entries (${totalChars} chars total; previews truncated at 120 chars — use action=get with an id for the full text):\n\n${formatted}` }],
                            details: { count: entries.length, total_chars: totalChars },
                        };
                    }
                    case "get": {
                        // Full text of ONE entry. Until 2026-09-24 there was no tool path
                        // to read a directive in full: `list` previewed 120 chars and the
                        // injection truncated at 800, so a rule's specifics were unreachable
                        // from inside a turn.
                        if (!params.id) {
                            return { content: [{ type: "text", text: "Error: 'id' is required for get action (e.g. core_memory:abc123)." }], details: null };
                        }
                        const all = await store.getAllCoreMemory();
                        const e = all.find((x) => String(x.id) === params.id);
                        if (!e) {
                            return { content: [{ type: "text", text: `No active core memory entry with id ${params.id}.` }], details: { error: true, reason: "not_found" } };
                        }
                        const sid = e.session_id ? ` session:${e.session_id}` : "";
                        return {
                            content: [{ type: "text", text: `[T${e.tier}/${e.category}/p${e.priority}${sid}] ${e.id} (${e.text.length} chars)\n\n${e.text}` }],
                            details: { id: String(e.id), tier: e.tier, category: e.category, priority: e.priority, chars: e.text.length },
                        };
                    }
                    case "add": {
                        if (!params.text) {
                            return { content: [{ type: "text", text: "Error: 'text' is required for add action." }], details: null };
                        }
                        const tier = params.tier ?? 0;
                        const sanitized = stripStructuralTags(params.text);
                        if (tier === 0) {
                            const sessionWrites = tier0WritesPerSession.get(session.sessionId) ?? 0;
                            if (sessionWrites >= TIER0_MAX_PER_SESSION) {
                                return {
                                    content: [{ type: "text", text: `Tier 0 write limit reached (${TIER0_MAX_PER_SESSION}/session). Use update to modify existing entries or deactivate unused ones first.` }],
                                    details: { error: true, reason: "session_rate_limit" },
                                };
                            }
                            // Admit against the SAME character budget the renderer enforces,
                            // not a separate entry count. A count cap governs the wrong unit:
                            // entries vary by an order of magnitude in size, so N entries can
                            // sit well under budget (and be wrongly refused) or over it (and
                            // be silently dropped at render time).
                            const existing = await store.getAllCoreMemory(0);
                            const candidate = {
                                id: CANDIDATE_ID,
                                text: sanitized,
                                category: stripStructuralTags(params.category ?? "general"),
                                priority: params.priority ?? 50,
                                tier: 0,
                                active: true,
                            };
                            const verdict = checkTier0Admission(existing, candidate);
                            if (!verdict.ok)
                                return tier0Refusal(verdict, candidate, existing.filter((e) => !isSoulDirectiveRow(e)), "this entry");
                            if (verdict.preExistingDropped.length) {
                                log.warn(`[core-memory] tier 0 is over budget: ${verdict.preExistingDropped.length} ` +
                                    `entr${verdict.preExistingDropped.length === 1 ? "y" : "ies"} not loading ` +
                                    `(${verdict.preExistingDropped.map((d) => d.id).join(", ")})`);
                            }
                            log.warn(`[core-memory] tier-0 write: "${sanitized.slice(0, 120)}..." (session=${session.sessionId})`);
                        }
                        const sid = tier === 1 ? (params.session_id ?? session.sessionId) : undefined;
                        if (tier === 1) {
                            const existing1 = await store.getAllCoreMemory(1, sid);
                            const candidate1 = {
                                id: CANDIDATE_ID, text: sanitized, category: stripStructuralTags(params.category ?? "general"),
                                priority: params.priority ?? 50, tier: 1, active: true, ...(sid ? { session_id: sid } : {}),
                            };
                            const v1 = checkTier1Admission(existing1, candidate1);
                            if (!v1.ok)
                                return tier0Refusal(v1, candidate1, existing1, "this entry", "Tier 1");
                        }
                        const id = await store.createCoreMemory(sanitized, stripStructuralTags(params.category ?? "general"), params.priority ?? 50, tier, sid);
                        if (!id) {
                            return {
                                content: [{ type: "text", text: "FAILED: Core memory entry was not created." }],
                                details: { error: true },
                            };
                        }
                        if (tier === 0) {
                            tier0WritesPerSession.set(session.sessionId, (tier0WritesPerSession.get(session.sessionId) ?? 0) + 1);
                        }
                        // Invalidate cached section so updated content re-injects next turn
                        session.injectedSections.delete(tier === 0 ? "tier0" : "tier1");
                        return {
                            content: [{ type: "text", text: `Created core memory: ${id} (tier ${tier}, ${params.category ?? "general"}, p${params.priority ?? 50})` }],
                            details: { id },
                        };
                    }
                    case "update": {
                        if (!params.id) {
                            return { content: [{ type: "text", text: "Error: 'id' is required for update action." }], details: null };
                        }
                        // Budget-check BEFORE writing. An update changes tier-0 cost in
                        // three ways the `add` guard never sees: growing an entry's text,
                        // raising its priority (which raises that entry's own per-item cap,
                        // so cost grows with the text untouched), and moving a row INTO
                        // tier 0. Any of them can push other entries out of the budget,
                        // and those entries then stop loading with no signal to anyone.
                        //
                        // The per-item cap bounds how far a single entry can grow, so this
                        // was never an unbounded hole — an oversized update is truncated at
                        // render, not admitted whole. It was an unguarded one: the eviction
                        // it causes in the tail is silent, which is the same failure the
                        // add-side check exists to prevent.
                        const all = await store.getAllCoreMemory();
                        // String(): rows carry RecordId objects, so `e.id === params.id`
                        // is always false and this guard would never fire (v0.8.5 fix —
                        // the check shipped dead because its tests mocked string ids).
                        const current = all.find((e) => String(e.id) === params.id);
                        const newText = params.text !== undefined ? stripStructuralTags(params.text) : current?.text;
                        const newTier = params.tier ?? current?.tier;
                        if (current && newTier === 0 && newText !== undefined) {
                            const tier0 = all.filter((e) => e.tier === 0);
                            const candidate = {
                                ...current,
                                text: newText,
                                category: params.category ?? current.category,
                                priority: params.priority ?? current.priority ?? 50,
                                tier: 0,
                            };
                            const verdict = checkTier0Admission(tier0, candidate, current.id);
                            if (!verdict.ok) {
                                return tier0Refusal(verdict, candidate, tier0.filter((e) => e.id !== current.id && !isSoulDirectiveRow(e)), "this update");
                            }
                        }
                        if (current && newTier === 1 && newText !== undefined) {
                            // The session the row is (or stays) pinned to.
                            const pinned = current.session_id || session.sessionId;
                            const tier1 = all.filter((e) => e.tier === 1 && (!e.session_id || e.session_id === pinned));
                            const candidate = {
                                ...current,
                                text: newText,
                                category: params.category ?? current.category,
                                priority: params.priority ?? current.priority ?? 50,
                                tier: 1,
                            };
                            const verdict = checkTier1Admission(tier1, candidate, current.id);
                            if (!verdict.ok) {
                                return tier0Refusal(verdict, candidate, tier1.filter((e) => String(e.id) !== String(current.id)), "this update", "Tier 1");
                            }
                        }
                        if (!current) {
                            return { content: [{ type: "text", text: `No active core memory entry with id ${params.id}.` }], details: { error: true, reason: "not_found" } };
                        }
                        if (/^soul$/i.test(String(current.category ?? "").trim())) {
                            // Soul rows are regenerated from the soul document; their text,
                            // tier and priority are not edited here (deactivate still works).
                            return { content: [{ type: "text", text: "Soul entries are maintained by soul graduation/evolution and cannot be edited through core_memory. Deactivate is allowed." }], details: { error: true, reason: "reserved_category" } };
                        }
                        // Moving an entry INTO tier 0 is a tier-0 write: it counts against
                        // the same per-session cap as `add` (which it otherwise bypassed —
                        // add at tier 1, then update tier to 0).
                        const promoting = current.tier !== 0 && newTier === 0;
                        if (promoting) {
                            const used = tier0WritesPerSession.get(session.sessionId) ?? 0;
                            if (used >= TIER0_MAX_PER_SESSION) {
                                return {
                                    content: [{ type: "text", text: `Tier 0 write limit reached (${TIER0_MAX_PER_SESSION}/session).` }],
                                    details: { error: true, reason: "session_rate_limit" },
                                };
                            }
                            tier0WritesPerSession.set(session.sessionId, used + 1);
                        }
                        const fields = {};
                        if (params.text !== undefined) {
                            fields.text = newText;
                            log.warn(`[core-memory] update ${params.id}: "${String(fields.text).slice(0, 120)}..." (session=${session.sessionId})`);
                        }
                        if (params.category !== undefined)
                            fields.category = stripStructuralTags(params.category);
                        if (params.priority !== undefined)
                            fields.priority = params.priority;
                        if (params.tier !== undefined)
                            fields.tier = params.tier;
                        const updated = await store.updateCoreMemory(params.id, fields);
                        if (!updated) {
                            return {
                                content: [{ type: "text", text: `FAILED: Could not update ${params.id}.` }],
                                details: { error: true },
                            };
                        }
                        // Invalidate both tiers — update may have changed the tier
                        session.injectedSections.delete("tier0");
                        session.injectedSections.delete("tier1");
                        return {
                            content: [{ type: "text", text: `Updated core memory: ${params.id}` }],
                            details: { id: params.id },
                        };
                    }
                    case "deactivate": {
                        if (!params.id) {
                            return { content: [{ type: "text", text: "Error: 'id' is required for deactivate action." }], details: null };
                        }
                        log.warn(`[core-memory] deactivate ${params.id} (session=${session.sessionId})`);
                        await store.deleteCoreMemory(params.id);
                        // Invalidate both tiers so removal is reflected next turn
                        session.injectedSections.delete("tier0");
                        session.injectedSections.delete("tier1");
                        return {
                            content: [{ type: "text", text: `Deactivated core memory: ${params.id}` }],
                            details: { id: params.id },
                        };
                    }
                }
            }
            catch (err) {
                return { content: [{ type: "text", text: `Core memory operation failed: ${err}` }], details: null };
            }
        },
    };
}
