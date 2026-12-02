/**
 * SessionStart hook handler.
 *
 * Bootstraps the session: creates 5-pillar graph nodes, applies schema,
 * synthesizes wakeup briefing, runs deferred cleanup.
 */
import type { GlobalPluginState } from "../engine/state.js";
import { type HookResponse } from "../http-api.js";
/** The SessionStart note for queued work, used only when auto-drain is off
 *  or unavailable. One item per subagent invocation: a subagent that loops
 *  over several items reads all of their (untrusted) transcripts in one
 *  context. */
export declare function pendingWorkSessionNote(count: number): string;
/**
 * SessionStart entry point. The briefing (handoff, previous session, identity,
 * soul, pending work) is far larger than Claude Code's 10,000-character
 * per-command hook limit, so it is delivered in parts — see engine/hook-parts.ts.
 */
export declare function handleSessionStart(state: GlobalPluginState, payload: Record<string, unknown>): Promise<HookResponse>;
/** Handler for the "-part-N" commands: part N+1 of the same briefing. */
export declare function makeSessionStartPartHandler(index: number): (_state: GlobalPluginState, payload: Record<string, unknown>) => Promise<HookResponse>;
