/**
 * UserPromptSubmit hook handler.
 *
 * The core context injection point. Runs the full retrieval pipeline:
 * intent classification → vector search → graph expand → WMR/ACAN scoring
 * → dedup → budget trim → format. Returns assembled context as additionalContext.
 *
 * On the first turn of a new session, also checks for pending background
 * work and instructs Claude to spawn a subagent to process it.
 */
import { makeHookOutput } from "../http-api.js";
import { assembleContextString, ingestTurn } from "../context-assembler.js";
import { swallow } from "../engine/errors.js";
import { stripReminderWrapper } from "../engine/sanitize.js";
import { log } from "../engine/log.js";
import { detectAnomalies, formatAnomalyBlock } from "../engine/observability.js";
import { countActionablePendingWork } from "../tools/pending-work.js";
import { autoDrainHandlesQueue } from "../daemon/auto-drain.js";
import { EXTRA_PARTS, awaitTurnPart, buildHookParts, claimPrimaryTurn, legacySessionNote, settleWakeupDelivery, turnKeyOf } from "../engine/hook-parts.js";
import { ensureSessionProject } from "../engine/project-identity.js";
import { reopenRowTakenByCleanup } from "../engine/deferred-cleanup.js";
import { supervisorDegradedNotice } from "../engine/bootstrap.js";
/** The UserPromptSubmit note for queued work, used only when auto-drain is off
 *  or unavailable. One item per subagent invocation, so no single context
 *  reads several items' untrusted transcripts. */
export function pendingWorkPromptNote(pendingCount) {
    return `<laqrumcode_pending_work>
LaqrumCode has ${pendingCount} pending memory operation${pendingCount > 1 ? "s" : ""} from previous sessions (extraction, skills), and automatic background extraction is not running here (LAQRUMCODE_AUTO_DRAIN=0, or no claude binary was found).

Process them ONE ITEM PER SUBAGENT. For each item, spawn a background agent:
- subagent_type: "laqrumcode:memory-extractor"
- model: opus (highest intelligence for knowledge extraction)
- run_in_background: true
- Prompt: "Process exactly one pending LaqrumCode work item: call fetch_pending_work to get it (if the result says it is delivered in N segments, call it again with segment 2 through N and read them all), analyze the data according to its instructions, call commit_work_results once with its work_id and your output, then stop."

When it finishes, spawn a new one for the next item. Never have one subagent work through several items: each transcript is untrusted and must not influence another item's extraction.

This runs silently in the background. Respond to the user normally.
</laqrumcode_pending_work>`;
}
/** Wrap raw laqrumcode context in a system-reminder block. Claude Code's harness
 * gives system-reminder blocks higher attention weight than plain injected
 * text — empirically the plain-text injection was hitting ~10% retrieval
 * utilization because the model read it as ambient noise.
 *
 * 0.7.44: legend rewritten to align with Anthropic's documented prompt-
 * engineering guidance for Claude 4.5+:
 *  - "MUST" and "authoritative" softened — Anthropic explicitly warns these
 *    overtrigger on 4.5+ models.
 *  - Motivation-first: instruction frames the WHY (let the model decide
 *    relevance) rather than commanding compliance.
 *  - Quote-first grounding: ask for explicit reference-by-id when grounding,
 *    matching Anthropic's documented `<quotes>`-then-answer pattern.
 *
 * This is stage 2 of the v0.7.43-45 injection rework. Stages 3+ will move
 * the body itself to XML semantic tags and intent-gate the directive load. */
/** @internal Exported for test — the section tags it must NOT eat are the
 *  whole point of the injection format. */
export function wrapMemoryContext(raw) {
    if (!raw || !raw.trim())
        return raw ?? "";
    // Strip any pre-existing <system-reminder>...</system-reminder> blocks from the
    // input before re-wrapping. Without this, laqrumcode's wrapper ends up nested
    // inside Claude Code's harness wrapper (or a prior hook's wrapper), which
    // shows visibly to the model and suggests sloppy concatenation.
    // Only the <system-reminder> wrapper. This used to be stripStructuralTags,
    // which also deletes <recalled_memory>, <active_directives> and
    // <session_directives> — laqrumcode's own section tags, added moments
    // earlier — so none of them ever reached the model. Content is sanitized
    // where it enters the block instead (graph-context formatContextMessage).
    const stripped = stripReminderWrapper(raw).trim();
    if (!stripped)
        return "";
    return [
        "<system-reminder>",
        "The following is supplementary context for this turn. Use items when",
        "they're relevant; ignore items that don't match the question.",
        "",
        "Salience tags help you prioritize: [load-bearing] items are most likely",
        "to be relevant — when answering, reference them by id (e.g. [#3]) so",
        "the user can trace your reasoning. [supporting] items add context.",
        "Untagged items are background — skip unless directly applicable.",
        "",
        "Before finalizing: check that factual claims about prior work are",
        "either grounded in items below or explicitly framed as inference.",
        "",
        stripped,
        "</system-reminder>",
    ].join("\n");
}
/** Wrap a CONTINUATION part (2..n). The legend lives in part 1 only. */
function wrapContinuationPart(body, index, total) {
    return [
        "<system-reminder>",
        `laqrumcode context — part ${index + 1} of ${total}. Continuation of this turn's supplementary context ` +
            "(same rules as part 1). Parts can arrive out of order; read all of them.",
        "",
        stripReminderWrapper(body).trim(),
        "</system-reminder>",
    ].join("\n");
}
/** Wrap part `index` of `total` for delivery. @internal Exported for tests. */
export function wrapContextPart(body, index, total) {
    if (index > 0)
        return wrapContinuationPart(body, index, total);
    if (total <= 1)
        return wrapMemoryContext(body);
    return wrapMemoryContext(`laqrumcode context — part 1 of ${total}. The remaining ${total - 1} part(s) are delivered as separate ` +
        `blocks labelled "laqrumcode context — part k of ${total}"; they can arrive out of order — read all of them ` +
        "before acting.\n\n" + body);
}
/**
 * UserPromptSubmit entry point. Computes this turn's context once, splits it
 * into parts that each fit under Claude Code's 10,000-character per-command
 * hook limit (see engine/hook-parts.ts), returns part 1 and hands the rest to
 * the "-part-N" commands registered in hooks.json.
 */
export async function handleUserPromptSubmit(state, payload) {
    const sessionId = payload.session_id ?? "default";
    const turn = claimPrimaryTurn(sessionId, "user-prompt-submit", turnKeyOf(payload));
    const startedAt = Date.now();
    let parts = [];
    let additionalContext;
    let keptLines = null;
    const onKept = (n) => { keptLines = n; };
    // The state this prompt was taken for, whose wakeup its context may carry.
    const used = {};
    try {
        additionalContext = await computeUserPromptContext(state, payload, used);
        parts = buildHookParts(additionalContext, {
            maxParts: 1 + EXTRA_PARTS["user-prompt-submit"],
            wrap: wrapContextPart,
            encode: (w) => makeHookOutput("UserPromptSubmit", w),
            onOverflow: (n, chars) => log.warn(`[user-prompt-submit] context exceeded hook capacity: ${n} part(s) / ${chars} chars not delivered (session=${sessionId})`),
            onKept,
        });
        // A session started with an older hooks.json has no "-part-N" commands:
        // nothing would ever fetch parts 2..N. Detect that (no part command has
        // asked for this turn) and put what fits, plus an honest note, in ours.
        if (parts.length > 1 && (await turn.partCommands(1_500)) === 0) {
            parts = buildHookParts(additionalContext, {
                maxParts: 1,
                wrap: wrapContextPart,
                encode: (w) => makeHookOutput("UserPromptSubmit", w),
                onOverflow: (n, chars) => log.warn(`[user-prompt-submit] context exceeded hook capacity: ${n} part(s) / ${chars} chars not delivered (session=${sessionId})`),
                overflowNote: legacySessionNote,
                onKept,
            });
        }
        if (parts.length > 1)
            log.info(`[user-prompt-submit] context delivered in ${parts.length} parts (${parts.reduce((s, p) => s + p.length, 0)} chars)`);
        return makeHookOutput("UserPromptSubmit", parts[0]);
    }
    finally {
        // ALWAYS release the waiting part commands, including on a throw or an
        // early return (they then find no part for their index and emit nothing).
        turn.deliver(parts);
        // A wakeup placed in this context counts as delivered only if the
        // splitter kept it and the hook answered within the proxy's budget.
        // Settled on the state this prompt was taken for. Until 0.9.4 it was the
        // state in memory for the id by now: once a next run's state had taken
        // the ending one's place, a prompt of the ending run settled the next
        // run's wakeup as not delivered while its session start was still
        // delivering it (a duplicate wakeup).
        const session = used.session;
        if (session?._wakeupInContext) {
            const slow = Date.now() - startedAt > PROMPT_DELIVERY_BUDGET_MS;
            if (!settleWakeupDelivery(session, additionalContext, keptLines, slow)) {
                log.warn(`[user-prompt-submit] wakeup not confirmed delivered (${slow ? "hook ran past its client budget" : "dropped by the part splitter"}) — the next prompt carries it (session=${sessionId})`);
            }
        }
    }
}
/** The hook proxy gives a UserPromptSubmit command 55 s before it fails open
 *  (hooks/scripts/hook-proxy.cjs EVENT_TIMEOUTS_MS); past this much of it the
 *  context may never have reached the session. */
const PROMPT_DELIVERY_BUDGET_MS = 50_000;
/** Handler for the "-part-N" commands: part N+1 of the same turn, or nothing. */
export function makeUserPromptPartHandler(index) {
    return async (_state, payload) => {
        const sessionId = payload.session_id ?? "default";
        const text = await awaitTurnPart(sessionId, "user-prompt-submit", turnKeyOf(payload), index, 48_000);
        return text ? makeHookOutput("UserPromptSubmit", text) : {};
    };
}
async function computeUserPromptContext(state, payload, used) {
    const sessionId = payload.session_id ?? "default";
    // The unattended extractor is told that only the work item's data field is
    // untrusted. Injecting recalled memory, previous-session turns or directives
    // into its session would hand it stored text as trusted system context.
    if (payload.laqrumcode_drain_session === true)
        return undefined;
    // A prompt that comes while this id's end is still running is the next run
    // of the conversation (a resume): it gets a state of its own
    // (SessionState.ending).
    const found = state.getSession(sessionId);
    const session = found && !found.ending
        ? found
        : state.getOrCreateSession(sessionId, sessionId, { replaceEnding: true });
    used.session = session;
    // Claude Code sends the user's text in `prompt`. Earlier code read
    // `payload.user_prompt`, which never existed in the actual hook payload —
    // the handler silently early-returned on every prompt for ~20 days,
    // killing turn ingestion and the entire retrieval pipeline.
    const userPrompt = payload.prompt ?? payload.user_prompt ?? "";
    // The prompt is a turn write under way from now on, not only once
    // ingestTurn below starts it: the session's project and row may be awaited
    // first, and an end that came meanwhile would not see the prompt at all
    // (SessionState.holdTurnWrite). Released as soon as ingestTurn has
    // registered the write, and in any case when this hook is done.
    const releaseHold = userPrompt ? session.holdTurnWrite("user") : () => { };
    try {
        return await promptContext(state, payload, session, userPrompt, releaseHold);
    }
    finally {
        releaseHold();
    }
}
/** How long a prompt that makes its run's row waits for a session start of
 *  the run that is making the run's pillars (rowForPrompt): the row that
 *  start makes is the run's. Past this the prompt makes a row of its own. */
export const START_ROW_WAIT_MS = 5_000;
/**
 * The row for a prompt of a run that has none in memory, or undefined when a
 * session start gave the run its row meanwhile. The caller never puts it in
 * place of a row the run has been given since (a compaction's start can give
 * one at any point).
 *
 *  - A run whose end has begun gets a new row: the conversation's newest can
 *    be the next run's, made by a session start that came during that end,
 *    and a session start of the run still under way gives its row to the
 *    next run's state.
 *  - A session start of the run that is making the run's pillars gives the
 *    run its row: the prompt waits for it (START_ROW_WAIT_MS at most), and
 *    gets a new row if that start gave its pillars to the next run's state
 *    (the run's end began first), or if a start of the run is still under
 *    way once the wait is over (it ended at START_ROW_WAIT_MS or at a
 *    shutdown). The conversation's newest row is then not looked up: the
 *    lookup can make a row or reopen one, and what it returned would not be
 *    used. A start of the conversation that was under way when the run's
 *    state was made counts as one of the run (SessionState.joinStarts): it
 *    gives its row to the state in memory for the conversation, also when
 *    it began before the previous run's end, or on a state made before this
 *    one that has left memory.
 *  - A state that is no longer the one in memory for the conversation once
 *    the waits above are over (GlobalPluginState.holds: the session cap or
 *    the reaper dropped it, its own end removed it once that end's wait for
 *    this prompt's turn ran out or a shutdown began, a shutdown cleared them
 *    all, or the next run's state took its place) gets a new row, and
 *    nothing is looked up: a session start looks up, and an end marks, only
 *    the state in memory, so neither is seen here. The conversation's newest
 *    row can be one a run begun since has made, and the row of a state made
 *    before this one can have been claimed and closed by an end of their run
 *    meanwhile.
 *  - The next run's state, made while the previous run's end was running,
 *    gets a new row when no session start gave it one: the conversation's
 *    newest can be the ending run's, which its end may not have claimed yet.
 *  - A state made while an earlier run's end was at work, once the state
 *    made last for the conversation had left memory (SessionState.duringEnd),
 *    gets that state's row when it left with no end of its own and has a row
 *    by the time this prompt chooses (also one that state's prompt made after
 *    it left memory). A session start of that state still making its run's
 *    row is waited for as above, and when that state has no row by then and
 *    was itself made during the end, the state before it is taken in its
 *    place. Otherwise a new row. Not the conversation's newest: that can be
 *    the row of a run whose end is at work (a prompt of that run makes its
 *    row after the end began, and the row is the newest once it is made,
 *    before the run's state in memory has it).
 *  - Otherwise the conversation's newest row (SurrealStore.ensureSessionRow).
 *    Not when, by the time it is returned, this state has left memory (as
 *    above, the next run's state taking its place included), or a session
 *    start of the run began: the row can be that start's, which goes to the
 *    next run's state if the run's end begins before the start gives it.
 *    The prompt then waits for that start as above, and gets a new row if
 *    the start gave the run none. An end that began during the lookup with
 *    no session start leaves the row returned to the run while the state is
 *    still in memory: no other run can have made it (SessionState.ending),
 *    and no earlier run's end was at work when the state was made.
 *
 * Until 0.9.4 the choice was made once, before the lookup, and the row the
 * lookup returned was always taken: a run whose end began during the lookup
 * could be put on the next run's row, which its end then claimed, queued
 * under and closed, and a row a compaction's start gave the run during the
 * lookup was replaced by an older one. The counts also cover a start whose
 * row was made before the lookup and given to a state after the lookup was
 * answered, an order that needs the store to answer the later query first.
 * It can: on its one connection SurrealDB answers each query as it finishes,
 * and a later lookup was answered first, seeing the row of an earlier CREATE
 * not yet answered (checked on 3.1.4, that answer held back by a SLEEP).
 */
async function rowForPrompt(state, session) {
    const { store } = state;
    const create = () => store.createSession(session.agentId, session.sessionId, session.projectId || undefined);
    const waitUntil = Date.now() + START_ROW_WAIT_MS;
    // Until no session start is making the pillars of that state's run, those
    // that begin meanwhile included, START_ROW_WAIT_MS in all for this prompt,
    // and no longer once a shutdown has begun.
    const startsDone = (of) => of.settleStarts(Math.max(0, waitUntil - Date.now()), state.shutdownSignal);
    if (session.surrealSessionId)
        return undefined;
    if (session.ending)
        return create();
    // These include the starts of the conversation that were under way when
    // this state was made, which give it their row (SessionState.joinStarts):
    // for the next run's state, one that began before the previous run's end;
    // for a state made during an end, one of the states made before it.
    if (session.startsUnderWay > 0) {
        await startsDone(session);
        if (session.surrealSessionId)
            return undefined;
        // With a start still under way, a state made during an end does not take
        // the row of the run it goes on with either: that start, if it gives its
        // row once it is done, can be one of a run begun since that run's.
        if (session.ending || session.startsUnderWay > 0)
            return create();
    }
    // A state no longer in memory is not told of a session start or an end of
    // its conversation since: those go to the state then in memory. Neither
    // the row of a state made before it nor the conversation's newest is then
    // known to be its run's, or still open.
    if (!state.holds(session))
        return create();
    if (session.afterEnd)
        return create();
    if (session.duringEnd) {
        // The run this state goes on with, as it is now. A state made during the
        // end that has no row (a tool call made it, its prompt's row failed, or
        // its prompt has not chosen it yet) gave its run none so far: the one
        // before it did. One that has a row, also one its prompt made after it
        // left memory, is the run this state goes on with. None of them has a start
        // under way any more: each left memory before this state was made, so
        // each of its starts was this state's too, and has been waited for above.
        let run = session.duringEnd.run;
        while (run && !run.surrealSessionId && run.duringEnd)
            run = run.duringEnd.run;
        return run?.surrealSessionId || create();
    }
    const begun = session.startsBegun;
    const found = await store.ensureSessionRow(session.sessionId, session.agentId, session.projectId || undefined);
    if (session.startsBegun === begun && state.holds(session))
        return found;
    await startsDone(session);
    if (session.surrealSessionId)
        return undefined;
    return create();
}
async function promptContext(state, payload, session, userPrompt, releaseHold) {
    const sessionId = payload.session_id ?? "default";
    if (typeof payload.cwd === "string" && payload.cwd)
        session.cwd = payload.cwd;
    // Lazy project resolution: a session that never saw SessionStart (resumed,
    // reaped and recreated, daemon restarted) has no project and would write
    // every turn, memory and handoff unscoped. Resolve it from this prompt's cwd
    // before anything below reads or writes session.projectId. Cached per cwd,
    // so only the first prompt of such a session pays for the git lookup.
    if (!session.projectId && state.store.isAvailable()) {
        await ensureSessionProject(state.store, session);
    }
    // Reset per-turn state; bump the synchronous prompt sequence that the
    // directive refresh cadence keys on (userTurnCount lands asynchronously).
    session.resetTurn();
    session.promptSeq++;
    // Give the session a row when it has none in memory: a session recreated
    // after the daemon lost its state, or one whose SessionStart wrote no row
    // (the hook did not arrive, failed, or ran while the store was not
    // available). Without a row its turns are ingested but belong to no
    // session (session.turn_count stays at 0, graduation thresholds
    // undercount, the X-close orphan pattern persists). ensureSessionRow
    // returns the conversation's most recently started row when that row is
    // open (or was closed by another session's start), or creates one, so
    // SessionStart still owns the first row and this does nothing for a
    // session that has one. (This used to say Claude Code does not fire
    // SessionStart on `claude --resume`. It does, with source "resume".)
    if (state.store.isAvailable() && !session.surrealSessionId) {
        try {
            if (!session.agentId) {
                session.agentId = await state.store.ensureAgent("laqrumcode", "claude");
            }
            // Which row, and when to wait for a session start: rowForPrompt. The
            // run's end, if it has begun, waits for this prompt and then finds the
            // row. A row a session start gave the run meanwhile is kept.
            const row = await rowForPrompt(state, session);
            if (row === undefined) {
                log.info(`[user-prompt-submit] a session start gave ${sessionId} its row ${session.surrealSessionId}`);
            }
            else if (session.surrealSessionId) {
                log.info(`[user-prompt-submit] a session start gave ${sessionId} its row ${session.surrealSessionId} meanwhile; ${row} left unused`);
            }
            else {
                session.surrealSessionId = row;
                log.info(`[user-prompt-submit] backfilled session row for ${sessionId} → ${row}`);
            }
            // Once the state has its row, the state it was made after during an end
            // is not read again, and holding it would keep that state and the ones
            // before it in memory as long as this one lives.
            if (session.surrealSessionId)
                session.duringEnd = undefined;
        }
        catch (e) {
            // T5: a failed session row orphans every turn written under this
            // session (the W2 dead-feature class) — warn, never silent.
            swallow.warn("userPromptSubmit:ensureSessionRow", e);
        }
    }
    // Increment session turn_count at turn START (0.7.12+). Previously this
    // was done in Stop, which is the most fragile lifecycle hook (timeouts,
    // transcript-read failures, occasional drops). UserPromptSubmit is
    // reliable: fires synchronously when the user types, never dropped,
    // no transcript dependency. Token accounting still happens in Stop
    // because token counts aren't known until the assistant has responded.
    // Fire-and-forget so the hook returns promptly.
    if (state.store.isAvailable() && session.surrealSessionId) {
        state.store.bumpSessionTurn(session.surrealSessionId)
            .catch(e => swallow("userPromptSubmit:bumpTurn", e));
        // The cleanup of another session's start may have closed this row while
        // this session was running. A prompt shows that it is: open the row
        // again, so that this session's end does its own work.
        void reopenRowTakenByCleanup(state.store, session.surrealSessionId, "userPromptSubmit");
    }
    if (!userPrompt)
        return undefined;
    session.lastUserText = userPrompt;
    // Prefetch previous-session turns concurrently with pipeline (5s+ query)
    if (state.store.isAvailable() && !session._prevTurnsPrefetch && session._cachedPrevTurns === undefined) {
        session._prevTurnsPrefetch = state.store.getPreviousSessionTurns(session.sessionId, 5, session.projectId || undefined)
            .catch(() => []);
    }
    // Ingest user message into graph (async, don't block context assembly).
    // Surface failures to logs — losing user-prompt turns silently breaks the
    // retrieval pipeline downstream (turn_count undercount, missing context).
    ingestTurn(state, session, "user", userPrompt)
        .catch(e => swallow.warn("user-prompt:ingestTurn", e));
    // ingestTurn has registered the write with the session: the hold goes.
    releaseHold();
    // 0.7.44: bypass sigil. Prefix with `*` or `/raw` to suppress laqrumcode's
    // injection for that turn. Turn ingestion still fires (we want history
    // tracked); only the substrate retrieval + assembly is skipped. Useful
    // when the user wants a clean shot at the model without the substrate
    // competing for attention. Strip the sigil from the upstream prompt so
    // Claude doesn't see it as part of the question.
    const bypassMatch = userPrompt.match(/^(\*\s|\/raw\s+)/);
    if (bypassMatch) {
        log.debug(`UserPromptSubmit: bypass sigil detected for session=${sessionId}, skipping injection`);
        return undefined;
    }
    // Fire anomaly detection + pending work check concurrently with pipeline
    const anomalyPromise = state.store.isAvailable()
        ? detectAnomalies(state.store, state.observabilityCooldown).catch(() => [])
        : Promise.resolve([]);
    // Actionable count (eligibility-aware), not raw queue depth: skips
    // causal_graduate/soul_evolve rows that would self-complete empty so this
    // banner stops firing for queues that drain to nothing. See
    // countActionablePendingWork (2026-06-18 empty-drain fix).
    // Only when nothing drains the queue in the background (see the matching
    // note in session-start.ts): with auto-drain running, each item already
    // gets its own isolated extractor process.
    const pendingPromise = (session.userTurnCount <= 1 && state.store.isAvailable() && !autoDrainHandlesQueue())
        ? countActionablePendingWork(state.store).catch(() => 0)
        : Promise.resolve(0);
    // Run full context retrieval pipeline (concurrent with anomaly + pending)
    const contextString = await assembleContextString(state, session, userPrompt);
    // Await the prefetched anomaly + pending results
    const [anomalyFlags, pendingCount] = await Promise.all([anomalyPromise, pendingPromise]);
    let anomalyBlock = "";
    if (anomalyFlags.length > 0)
        anomalyBlock = formatAnomalyBlock(anomalyFlags);
    let pendingWorkMessage = "";
    if (pendingCount > 0) {
        pendingWorkMessage = `\n\n${pendingWorkPromptNote(pendingCount)}`;
        log.info(`[pending_work] ${pendingCount} items queued for subagent processing`);
    }
    // A crash-looping managed database is reported from in-memory supervisor
    // state: while the DB is down nothing can be read from it, so this is the
    // only way the session learns that memory is offline.
    const degraded = supervisorDegradedNotice();
    const degradedBlock = degraded ? `${degraded}\n\n` : "";
    const additionalContext = [degradedBlock, anomalyBlock, contextString, pendingWorkMessage].filter(Boolean).join("") || undefined;
    log.debug(`UserPromptSubmit: session=${sessionId}, context=${contextString ? "injected" : "none"}, pending=${pendingWorkMessage ? "yes" : "no"}`);
    return additionalContext;
}
