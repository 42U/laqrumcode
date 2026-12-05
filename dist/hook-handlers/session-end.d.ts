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
import type { GlobalPluginState } from "../engine/state.js";
import type { HookResponse } from "../http-api.js";
/** How long, in all, a session's end waits for its turn writes still under
 *  way (SessionState.settleTurnWrites) before it counts what was stored: one
 *  budget for its two waits, the one for a row and the one before it counts.
 *  A turn is stored within a second or two; the answer of a turn whose Stop
 *  hook timed out has taken eight seconds or more already (the hook proxy
 *  gives up on Stop then). The proxy gives up on the end after three seconds,
 *  but the daemon finishes the end's work regardless. A shutdown that begins
 *  meanwhile ends the wait at once (GlobalPluginState.shutdownSignal). */
export declare const TURN_WRITE_WAIT_MS = 10000;
export declare function handleSessionEnd(state: GlobalPluginState, payload: Record<string, unknown>): Promise<HookResponse>;
