/**
 * SessionStart hook handler.
 *
 * Bootstraps the session: creates 5-pillar graph nodes, applies schema,
 * synthesizes wakeup briefing, runs deferred cleanup.
 */
import { stripStructuralTags } from "../engine/sanitize.js";
import { EXTRA_PARTS, awaitTurnPart, buildHookParts, claimPrimaryTurn, legacySessionNote, settleWakeupDelivery, turnKeyOf } from "../engine/hook-parts.js";
import { makeHookOutput } from "../http-api.js";
import { seedIdentity } from "../engine/identity.js";
import { seedCognitiveBootstrap } from "../engine/cognitive-bootstrap.js";
import { seedHookProfileDirective } from "../engine/hooks/profile.js";
import { listGates } from "../engine/hooks/gate-registry.js";
import { synthesizeWakeup } from "../engine/wakeup.js";
import { runDeferredCleanup } from "../engine/deferred-cleanup.js";
import { readSoulState, isSoulLive } from "../engine/soul-v2.js";
import { hasMigratableFiles } from "../engine/workspace-migrate.js";
import { swallow } from "../engine/errors.js";
import { log } from "../engine/log.js";
import { assertRecordId } from "../engine/surreal.js";
import { runBootstrapMaintenance } from "../engine/maintenance.js";
import { checkStageTransition } from "../engine/soul.js";
import { countActionablePendingWork } from "../tools/pending-work.js";
import { autoDrainHandlesQueue } from "../daemon/auto-drain.js";
import { ensureProjectForCwd } from "../engine/project-identity.js";
import { supervisorDegradedNotice } from "../engine/bootstrap.js";
/** The SessionStart note for queued work, used only when auto-drain is off
 *  or unavailable. One item per subagent invocation: a subagent that loops
 *  over several items reads all of their (untrusted) transcripts in one
 *  context. */
export function pendingWorkSessionNote(count) {
    return `[PENDING WORK — DRAIN NOW]\n${count} background item${count === 1 ? "" : "s"} waiting, and automatic background extraction is not running here (LAQRUMCODE_AUTO_DRAIN=0, or no claude binary was found). ` +
        `Items older than 7 days are silently purged, so don't postpone. Process ONE item per subagent: spawn a laqrumcode:memory-extractor subagent (opus, run_in_background=true) with the prompt ` +
        `"Process exactly one pending LaqrumCode work item: call fetch_pending_work to get it (if the result says it is delivered in N segments, call it again with segment 2 through N and read them all), then commit_work_results once with its work_id, then stop." ` +
        `When it finishes, spawn a new one for the next item. Never have one subagent work through several items.`;
}
/** Label a SessionStart briefing part. One part needs no label. */
function wrapSessionStartPart(body, index, total) {
    if (total <= 1)
        return body;
    return `[laqrumcode session briefing — part ${index + 1} of ${total}; parts can arrive out of order, read all of them]\n\n${body}`;
}
/**
 * SessionStart entry point. The briefing (handoff, previous session, identity,
 * soul, pending work) is far larger than Claude Code's 10,000-character
 * per-command hook limit, so it is delivered in parts — see engine/hook-parts.ts.
 */
export async function handleSessionStart(state, payload) {
    const sessionId = payload.session_id ?? "default";
    const turn = claimPrimaryTurn(sessionId, "session-start", turnKeyOf(payload));
    const startedAt = Date.now();
    let parts = [];
    let briefing;
    let keptLines = null;
    const onKept = (n) => { keptLines = n; };
    // The state the briefing was made for, whose wakeup it may carry.
    const used = {};
    try {
        briefing = await computeSessionStartBriefing(state, payload, used);
        parts = buildHookParts(briefing, {
            maxParts: 1 + EXTRA_PARTS["session-start"],
            wrap: wrapSessionStartPart,
            encode: (w) => makeHookOutput("SessionStart", w),
            onOverflow: (n, chars) => log.warn(`[session-start] briefing exceeded hook capacity: ${n} part(s) / ${chars} chars not delivered (session=${sessionId})`),
            onKept,
        });
        // A session started with an older hooks.json has no "-part-N" commands:
        // nothing would ever fetch parts 2..N. Detect that (no part command has
        // asked for this turn) and put what fits, plus an honest note, in ours.
        if (parts.length > 1 && (await turn.partCommands(1_500)) === 0) {
            parts = buildHookParts(briefing, {
                maxParts: 1,
                wrap: wrapSessionStartPart,
                encode: (w) => makeHookOutput("SessionStart", w),
                onOverflow: (n, chars) => log.warn(`[session-start] briefing exceeded hook capacity: ${n} part(s) / ${chars} chars not delivered (session=${sessionId})`),
                overflowNote: legacySessionNote,
                onKept,
            });
        }
        return makeHookOutput("SessionStart", parts[0]);
    }
    finally {
        turn.deliver(parts);
        // Settled on the state the briefing was made for. Until 0.9.4 it was the
        // state in memory for the id by now, which can be a later run's (whose
        // wakeup this start then settled while that run's hook delivered it) or
        // none (this one's was then never settled).
        const session = used.session;
        if (session?._wakeupInContext) {
            const slow = Date.now() - startedAt > SESSION_START_DELIVERY_BUDGET_MS;
            if (!settleWakeupDelivery(session, briefing, keptLines, slow)) {
                log.warn(`[session-start] wakeup not confirmed delivered (${slow ? "hook ran past its client budget" : "dropped by the part splitter"}) — the next prompt carries it (session=${sessionId})`);
            }
        }
    }
}
/**
 * Give a session start's pillars to the state of its run, in one step. That
 * is the state the start looked up, unless the previous run's end began while
 * the pillars were being made (it then holds that state, whose row, task and
 * project are its run's): the start then gets a state of its own, as a start
 * that comes during an end does (getOrCreateSession with replaceEnding).
 * Except for a compaction's start, which is the same run as the one ending:
 * its pillars go to that state, and the end goes on with the row it claimed.
 * A state that left memory meanwhile (reaped, or evicted at the cap) is not
 * given them either: the state now in memory for the id is, or a new one.
 * A new state also gets the agent, directory and project the looked-up one
 * had, where the start made none.
 */
function commitRun(state, sessionId, looked, made, sameRun) {
    const toLooked = looked.ending ? sameRun : state.getSession(sessionId) === looked;
    const session = toLooked ? looked : state.getOrCreateSession(sessionId, sessionId, { replaceEnding: true });
    const from = session === looked ? undefined : looked;
    const agentId = made.agentId ?? from?.agentId;
    const cwd = made.cwd ?? from?.cwd;
    const projectId = made.projectId ?? from?.projectId;
    if (agentId !== undefined)
        session.agentId = agentId;
    if (cwd !== undefined)
        session.cwd = cwd;
    if (projectId !== undefined)
        session.projectId = projectId;
    if (made.taskId !== undefined)
        session.taskId = made.taskId;
    // A row the store answered with no id (logged by the caller) does not take
    // the place of the row the state has: with none, its next prompt would look
    // the conversation's newest up, which can be the row of a run whose end is
    // at work.
    if (made.rowId)
        session.surrealSessionId = made.rowId;
    // With its row, a state made during an end no longer needs the state made
    // before it (SessionState.duringEnd), and does not keep it in memory.
    if (session.surrealSessionId)
        session.duringEnd = undefined;
    return session;
}
/** The hook proxy gives a SessionStart command 25 s before it fails open
 *  (hooks/scripts/hook-proxy.cjs EVENT_TIMEOUTS_MS); past this much of it the
 *  briefing may never have reached the session, so the wakeup is not counted
 *  as delivered (a possible duplicate on the first prompt beats a lost one). */
const SESSION_START_DELIVERY_BUDGET_MS = 20_000;
/** Handler for the "-part-N" commands: part N+1 of the same briefing. */
export function makeSessionStartPartHandler(index) {
    return async (_state, payload) => {
        const sessionId = payload.session_id ?? "default";
        const text = await awaitTurnPart(sessionId, "session-start", turnKeyOf(payload), index, 22_000);
        return text ? makeHookOutput("SessionStart", text) : {};
    };
}
async function computeSessionStartBriefing(state, payload, used) {
    const sessionId = payload.session_id ?? "default";
    // A session start that comes while this id's end is still running is the
    // next run of the conversation (a resume): it gets a state of its own
    // (SessionState.ending).
    const looked = state.getOrCreateSession(sessionId, sessionId, { replaceEnding: true });
    // A hook of this session: it is running (state.runningSessionRowIds), and
    // its row is left alone by the cleanup of another session's start while
    // this one makes its pillars. A state made new by commitRun is as fresh.
    looked.lastSeenMs = Date.now();
    // The state of this start's run. The looked-up one until the run's pillars
    // are made (commitRun, below), which may give them to another.
    let session = looked;
    log.info(`Session start: ${sessionId}`);
    const { store, embeddings } = state;
    // Schema is applied during store.initialize() — no separate call needed.
    // An auto-drain child (tagged by hook-proxy) is not a conversation: its
    // payload and commit are bound daemon-side to the work item, which carries
    // its own project/task/session ids. Creating pillars for it minted a
    // "drain-cwd" project plus a task and a session row on every launch (up to
    // the daily cap), and its graduation check could acknowledge — consume — a
    // celebration meant for the user's next real session.
    const drainSession = payload.laqrumcode_drain_session === true;
    // Bootstrap 5-pillar nodes
    if (store.isAvailable()) {
        if (!drainSession)
            try {
                // The pillars are made into locals, and given to a state in one step
                // once they are made, or once making them has failed (commitRun). The
                // previous run's end can begin while this start awaits them; it then
                // holds the looked-up state, whose row, task and project are that run's.
                // Until 0.9.4 this start wrote its own onto it as it went: the end
                // queued its extraction under this run's row, left its own row's claim
                // unfinished, and removed this run's state from memory.
                const made = {};
                // The session's own working directory, or the owner's explicit
                // LAQRUMCODE_PROJECT_DIR (state.workspaceDir). Never the daemon's
                // process.cwd(): the shared daemon's directory belongs to no session,
                // and resolving it gave every cwd-less session the daemon's project
                // (review 2026-12, finding 10). No cwd → no project, exactly like the
                // lazy resolver (project-identity.ensureSessionProject), which scopes
                // the session once a hook reports its cwd.
                if (typeof payload.cwd === "string" && payload.cwd)
                    made.cwd = payload.cwd;
                const cwd = made.cwd || looked.cwd || state.workspaceDir || "";
                // Counted on the looked-up state until the pillars are given: a prompt
                // that makes the run's row meanwhile waits for this start, and does not
                // take the row the conversation's lookup returns once this start has
                // begun, since this start gives its row to the next run's state if the
                // run's end begins first (user-prompt-submit.ts, rowForPrompt). A
                // compaction's start is not counted: it is the same run, and its row
                // is that run's whenever the end begins (commitRun).
                const startMade = payload.source === "compact" ? () => { } : looked.beginStart();
                try {
                    const agentId = made.agentId = await store.ensureAgent("laqrumcode", "claude");
                    let projectName = "(no project)";
                    if (cwd) {
                        // Project identity is the repo root (root_key), not the directory
                        // basename — see engine/project-identity.ts. The name is display-only.
                        const { projectId, root } = await ensureProjectForCwd(store, cwd);
                        projectName = root.name;
                        made.projectId = projectId;
                        // T5: pillar wiring failures were silent for their entire life (the
                        // linkToProject no-op shipped invisibly for months) — warn from now on.
                        await store.linkAgentToProject(agentId, projectId)
                            .catch(e => swallow.warn("sessionStart:linkAgentToProject", e));
                    }
                    const projectId = made.projectId ?? looked.projectId;
                    const taskId = made.taskId = await store.createTask(`Session in ${projectName}`, projectId || undefined);
                    await store.linkAgentToTask(agentId, taskId)
                        .catch(e => swallow.warn("sessionStart:linkAgentToTask", e));
                    if (projectId) {
                        await store.linkTaskToProject(taskId, projectId)
                            .catch(e => swallow.warn("sessionStart:linkTaskToProject", e));
                    }
                    made.rowId = await store.createSession(agentId, sessionId, projectId || undefined);
                }
                finally {
                    try {
                        session = commitRun(state, sessionId, looked, made, payload.source === "compact");
                    }
                    finally {
                        startMade();
                    }
                }
                // Loud-fail if createSession resolved to an empty string. SurrealDB
                // returning NONE that gets coerced silently leaves this field empty
                // and downstream commits (commit:subagent:*:derived_from_session_fallback)
                // then reject with "Invalid record ID format" far away from the actual
                // origin. We log.error here so the failure surfaces at the point of
                // origin; we do NOT throw — the session proceeds in degraded mode
                // rather than killing all hooks for the session. The error is the
                // diagnostic signal.
                if (!made.rowId) {
                    log.error(`[session-start] store.createSession returned empty surrealSessionId for session=${sessionId}; ${session.surrealSessionId ? `the session keeps its row ${session.surrealSessionId}` : "downstream commits will fail"}`);
                }
                await store.markSessionActive(session.surrealSessionId)
                    .catch(e => swallow.warn("sessionStart:markActive", e));
                await store.linkSessionToTask(session.surrealSessionId, session.taskId)
                    .catch(e => swallow.warn("sessionStart:linkSessionToTask", e));
                // Seed identity and cognitive bootstrap (idempotent). T5: failed
                // seeding was the 0/15 fresh-install bug class — warn, never silent.
                await seedIdentity(store, embeddings).catch(e => swallow.warn("sessionStart:identity", e));
                await seedCognitiveBootstrap(store, embeddings).catch(e => swallow.warn("sessionStart:cognitive", e));
                await seedHookProfileDirective(store, listGates()).catch(e => swallow.warn("sessionStart:hookProfile", e));
                // Run deferred cleanup for orphaned sessions (warn per the severity
                // contract: cleanup failure is "unexpected but recoverable")
                // The rows of the sessions that are running are named, and left alone.
                const runningRows = typeof state.runningSessionRowIds === "function" ? state.runningSessionRowIds() : [];
                await runDeferredCleanup(store, runningRows).catch(e => swallow.warn("sessionStart:deferredCleanup", e));
                // Check for unacknowledged graduation events from previous sessions
                try {
                    const gradEvents = await store.queryFirst(`SELECT * FROM graduation_event WHERE acknowledged = false ORDER BY created_at DESC LIMIT 1`);
                    if (gradEvents.length > 0) {
                        const evt = gradEvents[0];
                        const soul = await readSoulState(store).catch(() => null);
                        if (soul) {
                            // A note only, never the content: the soul is rendered once, in
                            // <self_knowledge> (R5).
                            session._graduationCelebration = {
                                qualityScore: evt.quality_score,
                                volumeScore: evt.volume_score,
                                soulSummary: isSoulLive(soul)
                                    ? `Soul v${soul.version} created (${soul.body.length} chars); it is in the self_knowledge block.`
                                    : "Soul document created.",
                            };
                            // Mark as acknowledged
                            try {
                                assertRecordId(evt.id);
                                await store.queryExec(`UPDATE ${evt.id} SET acknowledged = true, acknowledged_at = time::now(), acknowledged_session = $sid`, { sid: session.sessionId });
                            }
                            catch (e) {
                                swallow("sessionStart:ackGraduation", e);
                            }
                            log.info("[GRADUATION] Celebration queued for context injection");
                        }
                    }
                }
                catch (e) {
                    swallow("sessionStart:graduationCheck", e);
                }
                // Check for migratable workspace files
                session._hasMigratableFiles = cwd ? await hasMigratableFiles(cwd).catch(() => false) : false;
            }
            catch (e) {
                swallow.warn("sessionStart:bootstrap", e);
            }
        // Bootstrap-maintenance retry hook (0.7.118): the daemon boot is the
        // canonical caller and a once-per-process guard makes this a no-op in
        // the normal case. It still matters on a DEGRADED boot — when the store
        // was down at daemon start the guard stays unlatched, and this call
        // (plus the 5-min self-retry) runs maintenance once the store recovers.
        runBootstrapMaintenance(state);
        // Record maturity stage at every session-start. Previously this only
        // fired from midSessionCleanup (gated on 25K+ tokens in one session),
        // so short/frequent sessions never wrote a maturity_stage row — the
        // table stayed empty. Now every session baselines the current stage,
        // and transitions are captured in real time.
        checkStageTransition(store)
            .then(t => {
            if (t.transitioned) {
                log.info(`[MATURITY] ${t.previousStage ?? "nascent"} → ${t.currentStage}. Quality ${t.report.qualityScore.toFixed(2)}`);
            }
        })
            .catch(e => swallow.warn("sessionStart:maturity", e));
    }
    // Synthesize wakeup briefing (async, result cached for UserPromptSubmit)
    // (Not for an unattended extraction session: it gets no briefing, and must
    // not consume a project's handoff file.)
    //
    // The handoff file of the session's directory is left alone while an end
    // of this conversation is still running: that end writes the file, and the
    // wakeup, which reads and deletes it, would take an older run's in its
    // place (until 0.9.4 it did). The file that end writes is left for the
    // next session start in the directory.
    if (store.isAvailable() && embeddings.isAvailable() && payload.laqrumcode_drain_session !== true) {
        const handoffScope = state.endInFlightFor(sessionId) ? undefined : session.cwd;
        session._wakeupPromise = synthesizeWakeup(store, session.sessionId, state.config.paths.cacheDir, handoffScope, session.projectId || undefined)
            .catch(e => { swallow("sessionStart:wakeup", e); return null; });
    }
    // If wakeup is fast, include it in the session start response.
    //
    // Promise.race timer cleanup: mirrors the embeddings.ts:159-195 pattern.
    // Without clearTimeout on the timeout handle, the underlying Timer stays
    // armed for the full 5s even after the wakeup promise resolves first —
    // keeping the Node event loop alive that long past actual completion. On
    // a short-lived hook process (the daemon will eventually exit between
    // sessions) that's a meaningful lifetime extension. capture handle,
    // clearTimeout in `.finally()` on every exit path (race win, race loss,
    // wakeup throw).
    let wakeupText = null;
    if (session._wakeupPromise) {
        let timer;
        try {
            wakeupText = await Promise.race([
                session._wakeupPromise,
                new Promise(resolve => {
                    timer = setTimeout(() => resolve(null), 5000);
                }),
            ]);
        }
        catch { /* wakeup will be injected on next UserPromptSubmit */ }
        finally {
            if (timer !== undefined)
                clearTimeout(timer);
        }
    }
    // Surface the pending_work backlog — but ONLY when nothing drains it in the
    // background. With auto-drain running, every item gets its own fresh
    // extractor process (one item per process, so one item's untrusted
    // transcript can never steer the extraction of another); asking this
    // session to drain as well would bring back exactly the one-context-many-
    // items pattern that design removes. When auto-drain is off
    // (LAQRUMCODE_AUTO_DRAIN=0) or unavailable (no claude binary), the
    // conversation's own model is the only drainer, and items older than 7 days
    // are purged (issue #5), so the note is imperative — and asks for one item
    // per subagent invocation for the same isolation reason.
    let pendingNote = null;
    if (store.isAvailable() && !autoDrainHandlesQueue()) {
        try {
            // Actionable count, not raw queue depth: session-end ALWAYS enqueues
            // causal_graduate + soul_evolve regardless of eligibility, and those
            // self-complete empty when drained. countActionablePendingWork runs the
            // builders' own global eligibility probes so the banner only fires when
            // a drain would yield real knowledge (2026-06-18 empty-drain fix).
            const count = await countActionablePendingWork(store);
            if (count >= 1) {
                pendingNote = pendingWorkSessionNote(count);
            }
        }
        catch (e) {
            swallow("sessionStart:pendingWorkCheck", e);
        }
    }
    // The wakeup is delivered on ONE channel: here, in the SessionStart
    // briefing, which has its own hook capacity and arrives before the first
    // prompt. It counts as delivered only once handleSessionStart has confirmed
    // its lines were kept by the part splitter and the hook answered in time;
    // otherwise the first prompt (or the next, if that drops it too) carries
    // it (context-assembler.ts), so it is never lost and normally never doubled.
    const wakeupClean = wakeupText ? stripStructuralTags(wakeupText) : null;
    if (wakeupClean && payload.laqrumcode_drain_session !== true)
        session._wakeupInContext = wakeupClean;
    used.session = session;
    // The briefing is built from STORED text (previous-session turns, handoff
    // notes, monologues). Like every other injection of stored text it must go
    // through the sanitiser: without it a past turn that quoted a
    // </system-reminder> or a task-notification frame came back verbatim here.
    // An unattended extraction session gets no briefing at all (see the same
    // guard in user-prompt-submit.ts): its "previous session" is usually the
    // very transcript it is about to be handed as untrusted data.
    if (payload.laqrumcode_drain_session === true)
        return undefined;
    const parts = [supervisorDegradedNotice(), wakeupClean, pendingNote].filter((p) => !!p);
    return parts.join("\n\n") || undefined;
}
