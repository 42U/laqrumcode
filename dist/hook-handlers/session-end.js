/**
 * SessionEnd hook handler.
 *
 * Queues cognitive work (extraction, reflection, skills, soul) to the
 * pending_work table for processing by a subagent on the next session.
 * No LLM calls — all intelligence runs through Claude subagents.
 *
 * Concurrency: the atomic `claimSessionForCleanup(id)` UPDATE on the
 * session record is the sole arbiter for "who handles this session" —
 * the prior `session.cleanedUp` in-memory guard was defeated by
 * `state.removeSession()` (a follow-up event recreated a fresh
 * SessionState with cleanedUp=false), and never coordinated against
 * deferredCleanup running on a sibling SessionStart.
 */
import { isIgnoredProject, loadPrivacyConfig, redactSecrets } from "../engine/redact.js";
import { hasSoul, checkStageTransition } from "../engine/soul.js";
import { ensureSoulConsolidationQueued } from "../engine/soul-v2.js";
import { writeHandoffFileSync } from "../engine/handoff-file.js";
import { errorMessage, isUniqueViolation, settledLater, swallow } from "../engine/errors.js";
import { log } from "../engine/log.js";
import { triggerDrainCheck } from "../daemon/auto-drain.js";
import { DRAIN_MAX_DAILY_DEFAULT } from "../engine/work-queue.js";
/** How long, in all, a session's end waits for its turn writes still under
 *  way (SessionState.settleTurnWrites) before it counts what was stored: one
 *  budget for its two waits, the one for a row and the one before it counts.
 *  A turn is stored within a second or two; the answer of a turn whose Stop
 *  hook timed out has taken eight seconds or more already (the hook proxy
 *  gives up on Stop then). The proxy gives up on the end after three seconds,
 *  but the daemon finishes the end's work regardless. A shutdown that begins
 *  meanwhile ends the wait at once (GlobalPluginState.shutdownSignal). */
export const TURN_WRITE_WAIT_MS = 10_000;
export function handleSessionEnd(state, payload) {
    const sessionId = payload.session_id ?? "default";
    const session = state.getSession(sessionId);
    // A second SessionEnd of a run whose end is still running is the same end
    // (SessionState.endInFlight). An end that has settled, its work done or
    // not, leaves none: a later one runs again.
    if (session?.endInFlight)
        return session.endInFlight;
    const end = endSession(state, payload, sessionId, session);
    if (session) {
        session.endInFlight = end;
        const settled = () => { state.endSettled(sessionId, session, end); };
        end.then(settled, settled);
    }
    // A graceful shutdown waits for a session's end as for a turn's write
    // (GlobalPluginState.awaitPendingTasks, bounded), so an end that waits for
    // a write about to be stored is not cut off when the store is closed. Until
    // 0.9.4 it was, and its row kept the end's claim.
    state.registerPendingTask(end);
    return end;
}
async function endSession(state, payload, sessionId, session) {
    if (!session)
        return {};
    // From here on a session start or a prompt of this id is the next run of
    // the conversation, and gets a state of its own (SessionState.ending): this
    // end keeps this run's row, task, project and counts, and removes from
    // memory only this state (removeSession with it, below).
    session.ending = true;
    // The end's two waits for its turn writes share one budget, which the
    // first of them starts; a shutdown that begins ends either wait at once.
    let waitUntil;
    const waitForTurns = () => {
        waitUntil ??= Date.now() + TURN_WRITE_WAIT_MS;
        return session.settleTurnWrites(Math.max(0, waitUntil - Date.now()), state.shutdownSignal);
    };
    log.info(`Session end: ${sessionId}`);
    const { store } = state;
    if (!store.isAvailable())
        return {};
    // Drain self-trigger guard (2026-06-09 spawn-storm fix): sessions spawned by
    // the auto-drain are tagged by hook-proxy (laqrumcode_drain_session, from the
    // child's LAQRUMCODE_DRAIN_SESSION=1 env). A drain child ending is NOT a user
    // session ending — re-triggering the scheduler from it created a ~25s spawn
    // storm (fail → exit → SessionEnd → respawn) that burned the daily budget.
    // Close the session row (so deferred cleanup doesn't enqueue extraction for
    // it later) and skip the queue/handoff/trigger pipeline entirely — a drain
    // session's own turns are tool-call plumbing, not extractable knowledge.
    if (payload.laqrumcode_drain_session === true) {
        log.info(`Session end: ${sessionId} (drain session — closing row, skipping queue + drain re-trigger)`);
        if (session.surrealSessionId) {
            try {
                await store.claimSessionForCleanup(session.surrealSessionId, "session_end");
                // Nothing follows this claim, so it is finished: without its token,
                // or a later session start would read it as stranded and queue an
                // extraction of the extractor's own session.
                await store.clearSessionClaim(session.surrealSessionId, "session_end");
            }
            catch (e) {
                swallow.warn("sessionEnd:drainClaim", e);
            }
        }
        state.removeSession(sessionId, session);
        return {};
    }
    // A session with no row may be getting one from a prompt whose hook is
    // still running (UserPromptSubmit makes the row of a session that has
    // none, with its prompt held as under way): the end waits for its turn
    // writes, as it does below before it counts, and then looks again.
    if (!session.surrealSessionId)
        await waitForTurns();
    // The atomic DB claim is now the single source of truth for "this session
    // has been cleaned up". Without a surrealSessionId there is no row to claim,
    // so just bail — there's nothing to queue against.
    if (!session.surrealSessionId) {
        state.removeSession(sessionId, session);
        return {};
    }
    // A session's own end also holds a row that the cleanup of another
    // session's start had closed while this session was still running
    // (claimSessionForCleanup): that cleanup wrote no handoff file and started
    // no drain, and what the session said afterwards has to be queued here.
    // So does a row closed under it, with no claimant recorded, by code of a
    // release before 0.9.4 at work on the same database.
    // The row this end claims, closes and queues under, and the task its items
    // name. Named once: a session start of the same run (a compaction's) can
    // give the state a new row and a new task while the end waits, and those
    // are not the ones of the row this end holds. (Until 0.9.4 the items named
    // the task the state had when they were written: such a compaction's.) The
    // project is read when the items are written: the run's own prompt, which
    // the end waits for, may still be finding it.
    const rowId = session.surrealSessionId;
    const taskId = session.taskId;
    let won = false;
    try {
        won = await store.claimSessionForCleanup(rowId, "session_end");
    }
    catch (e) {
        swallow.warn("sessionEnd:claim", e);
        // Claim failed for an unexpected reason — don't proceed. The session is
        // left in memory, marked as ending, as when the store is not available
        // above. If the conversation goes on, its next prompt or session start
        // gets a state of its own, the row is no longer named as running, and
        // the next session start's cleanup takes it (once the row is two minutes
        // old) and queues its extraction. If it does not, the row is taken by the
        // first session start two hours or more after this end (the release
        // notes of 0.9.4, Known limits).
        return {};
    }
    if (!won) {
        // A duplicate SessionEnd event already claimed this session: it queues
        // the work and writes the handoff file; we just drop our in-memory state.
        log.info(`Session end: ${sessionId} already claimed; skipping`);
        state.removeSession(sessionId, session);
        return {};
    }
    // We won the claim. From here on out, on any total failure we must
    // releaseSessionClaim() so the next boot retries.
    // Queue cognitive work for subagent processing on next session
    const queueOps = [];
    // Each write is read at the allSettled below, after reads that take time.
    // settledLater keeps one that is refused in the meantime (the unique index
    // refuses a second pending item of a kind for one conversation) from being
    // reported as an unhandled rejection.
    const queue = (write) => {
        queueOps.push(settledLater(write));
    };
    // Coalesced extraction — combines extraction + handoff + reflection + skills
    //
    // An extraction reads its conversation's turns when it is fetched, not when
    // it is queued, so one already waiting (queued when an earlier row of this
    // conversation was cleaned up) covers this session too: no second one is
    // written, and the rest of the end's work goes on.
    //
    // The daemon counts a session's prompts in memory from when it last made
    // the session: after a daemon restart, or once it dropped a session it had
    // not heard from for two hours, that count starts again at 0. Since 0.9.4
    // the cleanup of another session's start leaves a running session's row
    // alone, so this end is the one to queue the extraction of the prompts
    // before that as well: below two, the prompts its conversation has stored
    // since its last extraction was queued count too (each is stored when it
    // is made, and again at a compaction's flush, as the count in memory
    // counts it). Not all it has stored: a conversation that goes on under the
    // same id after an extraction would otherwise have the turns that
    // extraction read queued again, with no prompt of its own or one.
    //
    // Every count here, the one in memory included, sees a turn once it is
    // stored. A prompt's hook does not wait for its write, and the answer of a
    // turn can still be on its way once its Stop hook timed out, so the end
    // first waits, bounded, until no turn write of this session is under way (a
    // turn whose hook has not started its write yet included, and a write that
    // starts during the wait); a prompt still under way after that counts as
    // the prompt it will be.
    await waitForTurns();
    const userWriting = session.turnWritesUnderWay("user");
    const writing = session.turnWritesUnderWay();
    let userTurns = session.userTurnCount;
    if (userTurns + userWriting < 2) {
        try {
            userTurns = Math.max(userTurns, Number(await store.countTurnsSinceLastExtraction(session.sessionId, "user")) || 0);
        }
        catch (e) {
            swallow.warn("sessionEnd:countTurns", e);
        }
    }
    userTurns += userWriting;
    const wantsExtraction = userTurns >= 2;
    const covered = wantsExtraction && await store.hasPendingWorkFor(session.sessionId, "coalesced_extraction");
    // From two prompts on by its own count, the end queues the extraction only
    // when its conversation has stored a turn, of any role, since its last
    // extraction was queued. When it has stored none, that item read all there
    // is to read: the cleanup of another session's start queues one early for
    // a session it has not heard from for two hours, and once that item has
    // been processed, an end with nothing said since would have the same turns
    // read again. A prompt, or the answer of a turn that ran on, stored since
    // is queued as before; so is everything when the count fails, and when a
    // turn of the session is still being written (the count cannot see it).
    let nothingSince = false;
    if (wantsExtraction && !covered && session.userTurnCount >= 2 && writing === 0) {
        try {
            nothingSince = Number(await store.countTurnsSinceLastExtraction(session.sessionId)) === 0;
        }
        catch (e) {
            swallow.warn("sessionEnd:countSince", e);
        }
    }
    if (wantsExtraction && !covered && !nothingSince) {
        queue(store.queryExec(`CREATE pending_work CONTENT $data`, {
            data: {
                work_type: "coalesced_extraction",
                session_id: session.sessionId,
                surreal_session_id: rowId,
                task_id: taskId,
                project_id: session.projectId,
                payload: {
                    turn_count: userTurns,
                    include_handoff: true,
                    include_reflection: userTurns >= 3,
                },
                priority: 1,
            },
        }));
    }
    // Causal chain graduation + soul graduation/evolution are DEDUP-GATED
    // (2026-06-18). Their builders run GLOBAL eligibility queries (causal_graduate
    // scans all ungraduated chains; soul_* scans all experience since the last
    // soul update), so ONE pending row of each type drains ALL eligible work.
    // The old code enqueued one per session unconditionally — N sessions without
    // an intervening drain piled up 2N rows that all self-complete empty, which
    // is what inflated the "DRAIN NOW, N items" banner into a recurring empty
    // drain. We now skip the enqueue when a pending+active row of that type
    // already exists.
    //
    // We check `pending` ONLY (not `processing`): a stuck processing row is
    // recovered by the 10-min stale-recovery in handleFetchPendingWork, so this
    // gate cannot reintroduce the graduation-starvation the old comment warned a
    // permanent global-coalesce would cause. Eligibility is deliberately NOT
    // checked here — causal_chain/reflection/monologue for THIS session are
    // produced by the later extraction drain, not yet present at session-end, so
    // an eligibility gate would always miss and starve graduation. The builders
    // re-check eligibility at drain time and self-complete if there's nothing.
    if (!(await store.hasPendingWorkOfType("causal_graduate"))) {
        queue(store.queryExec(`CREATE pending_work CONTENT $data`, {
            data: {
                work_type: "causal_graduate",
                session_id: session.sessionId,
                surreal_session_id: rowId,
                task_id: taskId,
                project_id: session.projectId,
                priority: 7,
            },
        }));
    }
    // Soul work runs only in the opus soul lane (pending-work.ts), so its
    // priority only orders it among soul items; 0 = served first there.
    const soulExists = await hasSoul(store).catch(() => false);
    const soulWorkType = soulExists ? "soul_evolve" : "soul_generate";
    if (!(await store.hasPendingWorkOfType(soulWorkType))) {
        queue(store.queryExec(`CREATE pending_work CONTENT $data`, {
            data: {
                work_type: soulWorkType,
                session_id: session.sessionId,
                surreal_session_id: rowId,
                task_id: taskId,
                project_id: session.projectId,
                priority: 0,
            },
        }));
    }
    // A staged soul entry waits on a consolidation; re-enqueue one if it is due
    // and none is waiting (covers a failed item whose backoff has passed and an
    // item lost to the 7-day purge). Not part of the claim accounting below.
    if (soulExists) {
        await ensureSoulConsolidationQueued(store).catch(e => swallow.warn("sessionEnd:soulConsolidate", e));
    }
    const results = await Promise.allSettled(queueOps);
    const failures = results.filter((r) => r.status === "rejected");
    // A write the queue's unique index refuses is one whose item is already
    // waiting (written between the check above and this write): covered, not
    // failed, and no warning.
    const failed = failures.filter(f => !isUniqueViolation(f.reason));
    for (const f of failed)
        swallow.warn("sessionEnd:queue", f.reason);
    // If every CREATE failed for a reason of its own, our claim is unhelpful:
    // release it so a later session start's cleanup can re-attempt. One that
    // landed, or one refused as a duplicate, keeps the claim. (Until 0.9.4 a
    // refusal counted as a failure, and the row was then claimed and released
    // by the cleanup at every session start for as long as the item waited.)
    if (failed.length === results.length && results.length > 0) {
        await store.releaseSessionClaim(rowId, "session_end").catch(e => swallow("sessionEnd:release", e));
        log.info(`Session end: all ${results.length} CREATEs failed for ${sessionId}; released claim`);
        state.removeSession(sessionId, session);
        return {};
    }
    // Stage transition check (no LLM needed — reads DB directly)
    try {
        const transition = await checkStageTransition(store);
        if (transition.transitioned) {
            log.info(`[MATURITY] ${transition.previousStage ?? "nascent"} → ${transition.currentStage}`);
        }
    }
    catch (e) {
        swallow("sessionEnd:stageTransition", e);
    }
    // Write handoff file (sync, for crash safety). Only the claim-winner
    // writes the handoff — a losing sibling would just stomp identical data.
    try {
        // Per project (keyed by the session's directory), never for a project the
        // user listed in ignore_projects, and with the same secret redaction as
        // stored turns — this text is shown to the next session in that project.
        const privacy = loadPrivacyConfig();
        if (session.cwd && !isIgnoredProject({ id: session.projectId, cwd: session.cwd }, privacy)) {
            writeHandoffFileSync({
                sessionId: session.sessionId,
                timestamp: new Date().toISOString(),
                userTurnCount: session.userTurnCount,
                lastUserText: redactSecrets(session.lastUserText.slice(0, 500), privacy.redactPatterns),
                lastAssistantText: redactSecrets(session.lastAssistantText.slice(0, 500), privacy.redactPatterns),
                unextractedTokens: 0,
            }, state.config.paths.cacheDir, session.cwd); // never a project dir — see writeHandoffFileSync
        }
    }
    catch (e) {
        swallow.warn("sessionEnd:handoff", e);
    }
    // Cleanup session from state
    state.removeSession(sessionId, session);
    // Trigger auto-drain FIRST — this session just queued 2-3 items; let the
    // scheduler decide whether to spawn a headless extractor right now
    // (gated by threshold + PID-file lock). Fire-and-forget; returns
    // immediately. No-op when LAQRUMCODE_AUTO_DRAIN=0 or queue is below
    // threshold.
    //
    // Placed BEFORE clearSessionClaim's retry-with-backoff loop so the 60s
    // Claude Code hook timeout can never cancel us before triggerDrainCheck
    // fires. Pre-0.7.89 the trigger ran after the retry; if the retry hit
    // its 1s backoff in a degraded-store scenario it could exceed the hook
    // window, and triggerDrainCheck would never be reached. Moving it
    // earlier doesn't change correctness (it's fire-and-forget; the actual
    // drain happens in a detached child) but guarantees the call site
    // executes.
    triggerDrainCheck(state, {
        threshold: Number(process.env.LAQRUMCODE_AUTO_DRAIN_THRESHOLD ?? 5),
        intervalMs: 0,
        cacheDir: state.config.paths.cacheDir,
        // Used only when the daemon's scheduler is not armed (it otherwise
        // supplies its own options); launches = items per day.
        maxDaily: Number(process.env.LAQRUMCODE_AUTO_DRAIN_MAX_DAILY ?? DRAIN_MAX_DAILY_DEFAULT),
    }, "session-end");
    // Clear the cleanup_claim_token now that the work is queued and the handoff
    // is written. The token is only useful between claim and completion;
    // leaving it makes every successful SessionEnd accumulate a UUID-sized
    // field that never gets reused. clearSessionClaim leaves cleanup_completed
    // = true so the row stays "done". Only fires on the win path (we held the
    // claim) — losing paths above bail before reaching here and the winner is
    // responsible for token cleanup.
    // Retry-once with 1s backoff: same rationale as the deferred-cleanup
    // path — a transient SurrealDB blip shouldn't leave the cleanup_claim_token
    // stranded on the row when one quick retry would clear it. swallow.warn
    // fires only after both attempts fail.
    await store.clearSessionClaim(rowId, "session_end").catch(async (e1) => {
        await new Promise(r => setTimeout(r, 1000));
        await store.clearSessionClaim(rowId, "session_end").catch(e2 => {
            // One warn line for both attempts: an Error whose message names each.
            const combined = new Error(`first=${errorMessage(e1)} | retry=${errorMessage(e2)}`);
            swallow.warn("session-end:clearSessionClaim", combined);
        });
    });
    return {};
}
