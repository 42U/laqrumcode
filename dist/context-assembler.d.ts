/**
 * Context assembler — extracts graph context as a string for Claude Code hooks.
 *
 * Calls the engine's graphTransformContext and extracts the text content
 * from the injected context message + system prompt section. This preserves
 * 100% of the retrieval logic while adapting the output for hook additionalContext.
 */
import type { GlobalPluginState, SessionState } from "./engine/state.js";
/**
 * Run the full context retrieval pipeline and return a formatted string
 * suitable for injection as a Claude Code hook additionalContext.
 *
 * Flow: classifyIntent → vectorSearch → graphExpand → WMR/ACAN scoring
 *       → dedup → budgetTrim → formatContextMessage → extract text
 */
export interface AssembleOptions {
    /** Include the system section (pillars, tier 0/1 directives,
     *  <self_knowledge>). Default true. PostCompact passes false: its ONE hook
     *  command is previewed past 10,000 chars, so the static sections go out in
     *  full on the next prompt instead (post-compact.ts). */
    systemSection?: boolean;
    /** Offer the wakeup briefing when it is still owed. Default true. */
    wakeup?: boolean;
}
export declare function assembleContextString(state: GlobalPluginState, session: SessionState, userPrompt: string, opts?: AssembleOptions): Promise<string | undefined>;
/**
 * Ingest a user or assistant message into the graph database.
 * Embeds the text and stores it as a turn record with relations.
 *
 * The write is registered with the session while it is under way, for its
 * end to wait for before counting what was stored, and with the daemon's
 * detached tasks, for a graceful shutdown to wait for before it closes the
 * store. Until 0.9.4 neither did: a prompt still being stored (UserPromptSubmit
 * does not wait for it) was not counted at an end that came first, and was
 * lost at a shutdown.
 */
export declare function ingestTurn(state: GlobalPluginState, session: SessionState, role: "user" | "assistant", text: string): Promise<void>;
