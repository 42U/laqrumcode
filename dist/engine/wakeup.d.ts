/**
 * Wake-up briefing: constitutive memory initialization.
 *
 * At startup, fetches the latest handoff note, identity chunks, and recent
 * monologue entries, then assembles the raw sections into a formatted
 * briefing. The briefing is injected into the system prompt so the agent
 * "wakes up" knowing who it is and what it was doing.
 *
 * Ported from laqrumbrain — takes SurrealStore as param.
 */
import type { SurrealStore } from "./surreal.js";
/** Max characters of any one rendered line of extractor/transcript text. */
export declare const STORED_LINE_MAX = 300;
/**
 * The single cleaning step for stored text in the briefing: strip structural
 * tags, bound the entry (`maxChars`), neutralize speaker labels inside the
 * text, cap each line (`lineMax`), drop blank lines and indent continuation
 * lines. Returns "" for empty input.
 */
export declare function cleanStoredText(text: unknown, opts: {
    maxChars: number;
    lineMax?: number;
}): string;
/**
 * Assemble a wake-up briefing from constitutive memory sections.
 * Returns null if no prior state exists (first boot) or DB is unavailable.
 *
 * Handoff notes, monologue traces and previous-session turns are read for
 * `projectId` only; without a project none of them is shown (an unscoped
 * lookup showed one repo's notes and last messages to another).
 */
export declare function synthesizeWakeup(store: SurrealStore, currentSessionId?: string, workspaceDir?: string, 
/** The session's working directory: selects that project's handoff file.
 *  Without it no handoff file is read. */
handoffScope?: string, 
/** The session's project (project record id). */
projectId?: string): Promise<string | null>;
