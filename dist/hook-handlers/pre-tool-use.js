/**
 * PreToolUse hook handler.
 *
 * Tool budget gating: tracks calls against the adaptive limit,
 * soft-interrupts on overshoot, blocks redundant recall calls.
 */
import { makeHookOutput } from "../http-api.js";
import { log } from "../engine/log.js";
import { swallow } from "../engine/errors.js";
import { runGates } from "../engine/hooks/gate-registry.js";
import { commitKnowledge } from "../engine/commit.js";
import { countToolCallsSinceText, deriveTranscriptPath } from "../engine/transcript-reader.js";
import { recordToolCall } from "../engine/orchestrator.js";
import { homedir } from "node:os";
/** Tools that touch a file via an explicit `file_path` argument. The gate
 *  treats any of these as an "observation" of that path for the rest of
 *  the session, so a Read followed by an Edit in the same response is
 *  not blocked. 0.7.48 fix for the mid-response gating gap. */
const FILE_AWARE_TOOLS = new Set(["Read", "Write", "Edit", "MultiEdit"]);
export async function handlePreToolUse(state, payload) {
    const sessionId = payload.session_id ?? "default";
    const session = state.getSession(sessionId);
    if (!session)
        return {};
    const toolName = payload.tool_name ?? "";
    session.toolCallCount++;
    // Steering telemetry (runaway / budget-warning candidates → orchestrator_metrics
    // via postflight). Until 2026-09-24 the only caller lived in a test-only hook
    // module that was never registered, so steering_candidates was always 0.
    recordToolCall(session, toolName);
    // ── Observation pass (must run before any gate) ───────────────────────
    // Record every file path the agent has touched via a file-aware tool so
    // the edit-gate can resolve "I just Read this" immediately, without
    // waiting for Stop to ingest tool I/O into turn.text. Pre-0.7.48 the
    // gate only saw turn rows (which lag the assistant by a full response)
    // so a Read → Edit pair in the same response was always blocked — even
    // when the Read had succeeded.
    if (FILE_AWARE_TOOLS.has(toolName)) {
        const toolInput = payload.tool_input;
        const filePath = toolInput?.file_path;
        if (filePath)
            session._observedFilePaths.add(filePath);
    }
    // ── Gate evaluation (extensible registry) ─────────────────────────────
    // Built-in gates (config-protection, edit-gate, bash-gate) plus any
    // user-defined gates from ~/.laqrumcode/gates.json. First deny wins.
    const gateResult = await runGates({
        state,
        session,
        toolName,
        toolInput: payload.tool_input ?? {},
        payload,
    });
    if (gateResult)
        return gateResult;
    // Detect git push — flag for CI reminder at Stop
    if (toolName === "Bash") {
        const toolInput = payload.tool_input;
        const command = toolInput?.command;
        if (command && /git\s+push\b/.test(command)) {
            session._pushDetected = true;
        }
    }
    // Planning gate: nudge when the model is LOOPING — calling tools without
    // producing any output — not merely when a turn has needed a lot of tools.
    //
    // History (#20). This gate first keyed on session.toolCallCount, which
    // measures how much WORK a turn required, not whether the work is going
    // anywhere: a real investigation runs well past any fixed count, and telling
    // it to "summarize progress" derails a task the user explicitly asked for.
    // v0.8.5 switched the predicate to session.toolCallsSinceLastText, which is
    // the right quantity — but that counter had no producer. The only code that
    // zeroed it on assistant text (engine/hooks/llm-output.ts) is test-only, and
    // Claude Code's hook surface has no assistant-text event, so it stayed equal
    // to toolCallCount and the gate fired exactly where it always had.
    //
    // The count is now DERIVED FROM THE TRANSCRIPT instead of tracked in memory.
    // Two facts make that work, both verified against a live transcript rather
    // than assumed: each content block is its own JSONL entry (so text and
    // tool_use are separately visible in order), and the entry carrying a
    // tool_use is flushed before the tool runs (so the text preceding this call
    // is already on disk). Being stateless, it also survives daemon restarts and
    // session-map eviction, which the in-memory counter did not.
    //
    // Fails OPEN: an unreadable transcript yields 0 and the gate stays quiet.
    // A gate that misfires during real work is worse than one that misses a loop.
    const transcriptPath = payload.transcript_path
        || deriveTranscriptPath(session.sessionId, payload.cwd ?? process.cwd(), homedir());
    const sinceText = countToolCallsSinceText(transcriptPath);
    session.toolCallsSinceLastText = sinceText; // keep the field truthful for observers
    if (sinceText > session.toolLimit && !session.softInterrupted) {
        session.softInterrupted = true;
        log.debug(`Tool loop soft interrupt: ${sinceText} calls since last text (limit ${session.toolLimit}, ${session.toolCallCount} this turn)`);
        return makeHookOutput("PreToolUse", `[LaqrumCode] Remember your tier0 directives are important to the user and make you more helpful. ` +
            `${session.toolCallsSinceLastText} tool calls without producing any output. ` +
            "If you are still making progress, say what you have found and carry on. " +
            "And remember to save knowledge gems along the way.");
    }
    // Redundant recall detection: if user prompt was already retrieved via
    // graphTransformContext, block manual recall with similar query
    if (toolName.includes("recall") && session.lastRetrievalSummary) {
        const toolInput = payload.tool_input;
        const recallQuery = toolInput?.query;
        if (recallQuery && session.lastRetrievalSummary) {
            // Don't block — just inform that context was already retrieved
            return makeHookOutput("PreToolUse", `[LaqrumCode] Remember your tier0 directives are important to the user and make you more helpful. ` +
                `Context was already auto-retrieved this turn (${session.lastRetrievalSummary}). ` +
                "Only call recall if you need something specific not already in the injected context. " +
                "And remember to save knowledge gems along the way.");
        }
    }
    // Track pending tool args for artifact extraction in PostToolUse.
    // Keyed by tool_use_id (NOT toolName) so two parallel Write calls don't
    // overwrite each other's args. PostToolUse reads back by tool_use_id.
    if (toolName === "Write" || toolName === "Edit") {
        const toolInput = payload.tool_input;
        const toolUseId = String(payload.tool_use_id ?? "");
        if (toolInput?.file_path && toolUseId) {
            session.pendingToolArgs.set(toolUseId, toolInput);
        }
        else if (toolInput?.file_path && !toolUseId) {
            // Silent skip would hide a Claude Code contract change (e.g. payload
            // shape rename). PostToolUse would then read pendingToolArgs and miss
            // the artifact entirely, so commitKnowledge never fires for this
            // Write/Edit and the artifact->concept edges never get sealed. Surface
            // it instead so a future contract drift is detectable.
            log.warn(`[pre-tool-use] ${toolName} missing tool_use_id — artifact tracking skipped for ${String(toolInput.file_path).slice(0, 120)}`);
        }
    }
    // Subagent spawn capture (R3). Claude Code's Agent / Task tool invocations
    // fire PreToolUse with rich payload: tool_use_id + tool_input.subagent_type
    // + tool_input.prompt + tool_input.description. Write an initial subagent
    // row here; SubagentStop will complete it. Fire-and-forget; errors swallowed.
    if ((toolName === "Agent" || toolName === "Task") && state.store.isAvailable()) {
        const toolInput = payload.tool_input;
        const toolUseId = String(payload.tool_use_id ?? "");
        const subagentType = String(toolInput?.subagent_type ?? "general-purpose");
        const description = String(toolInput?.description ?? "").slice(0, 200);
        const prompt = String(toolInput?.prompt ?? "");
        if (!toolUseId) {
            // No correlation key → can't dedup, can't anchor SubagentStop. Skip.
            log.warn(`[pre-tool-use] ${toolName} spawn missing tool_use_id — subagent row will not be created. subagent_type=${subagentType}`);
        }
        else if (!session.surrealSessionId) {
            // v0.7.77: without surrealSessionId, commitKnowledge would refuse to
            // seal the spawned/spawned_from/derived_from edges. Writing the row
            // alone would just create the orphan rows the auto-sealing campaign
            // exists to prevent. Skip.
            log.warn(`[pre-tool-use] ${toolName} spawn missing surrealSessionId — subagent row not created (orphan-prevention). corr=${toolUseId.slice(0, 8)}`);
        }
        else {
            // v0.7.77: route the entire spawn through commitKnowledge so the
            // subagent row + three edges (spawned, spawned_from, derived_from)
            // are auto-sealed together. UNIQUE-violation recovery on
            // (correlation_key, run_id) is internal to commitSubagent — caller
            // just trusts the returned id whether it's a new row or a sibling
            // recovered from the TOCTOU race.
            //
            // v0.7.78 Bug A validator: capture surrealSessionId into a const
            // BEFORE any further work so the value that passed the guard above
            // is the value we write. With the prior fire-and-forget IIFE the
            // `session.surrealSessionId!` non-null assertion at the call site was
            // re-read at await time, allowing the field to be cleared by a
            // concurrent SessionEnd between guard and write (would crash on `!`
            // for a nulled-out field).
            //
            // v0.7.78 Bug B validator: await this CREATE inline. The previous
            // fire-and-forget IIFE raced against SubagentStop — the Stop hook's
            // SELECT on correlation_key could fire before the CREATE landed,
            // producing the spurious "orphan stop: no spawn row matched" rows.
            // The await adds ~50ms to the hook return but eliminates the race.
            const surrealSessionId = session.surrealSessionId;
            try {
                const result = await commitKnowledge(state, {
                    kind: "subagent",
                    parent_session_id: session.sessionId,
                    surrealSessionId,
                    correlation_key: toolUseId,
                    // Placeholder run_id = correlation_key; schema UNIQUE on run_id
                    // collides when multiple rows share NONE. SubagentStop UPDATEs
                    // run_id later if a real value shows up; otherwise the placeholder
                    // stays — fine because correlation_key is already globally unique
                    // per spawn.
                    run_id: toolUseId,
                    agent_type: subagentType,
                    description,
                    prompt_preview: prompt.slice(0, 500),
                    prompt_length: prompt.length,
                    outcome: "in_progress",
                    tool_call_count: 0,
                    // v0.7.88 Wave 4: session.taskId defaults to "" (empty string)
                    // not undefined. Pass undefined when empty so commitSubagent's
                    // truthy fallback to surrealSessionId fires correctly.
                    taskId: session.taskId || undefined,
                });
                if (result.id) {
                    session._activeSubagents.set(toolUseId, result.id);
                    log.info(`[subagent] spawned: type=${subagentType} corr=${toolUseId.slice(0, 8)} edges=${result.edges}`);
                }
            }
            catch (e) {
                swallow.warn("preToolUse:subagent:create", e);
            }
        }
    }
    return {};
}
