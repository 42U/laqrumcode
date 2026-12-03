/**
 * Strip laqrumcode structural XML tags from user-supplied text.
 *
 * Prevents stored content from breaking out of its injection envelope
 * when retrieved and assembled into the LLM context. Applied at write
 * time (core_memory, record_finding, commit_work_results) so the graph
 * never contains tag-breakout payloads.
 */
/** Make Claude Code frame tags inert without losing what they said. */
export declare function defangHarnessFrames(text: string): string;
export declare function stripStructuralTags(text: string): string;
/** How many folded views have been built (the costly step). For tests: a
 *  call that builds more than one per input has lost its linear bound. */
export declare const sanitizeStats: {
    foldedViews: number;
    stripPasses: number;
};
/**
 * A final check for text that was cut or joined after it was cleaned: every
 * tag or frame still readable in it, as written or in a look-alike spelling,
 * is made inert in place. Nothing is removed.
 */
export declare function defangAllTags(text: string): string;
/**
 * The tags and frames as written, made inert in place: the opening bracket
 * becomes "[". For text that must not have anything removed from it (removing
 * a tag can splice its neighbours into a look-alike spelling of another).
 */
export declare function defangPlainTags(text: string): string;
/**
 * Every character a reader treats as the start of a new line: CRLF, LF, CR,
 * VT, FF, NEL (U+0085), LINE SEPARATOR, PARAGRAPH SEPARATOR. One definition
 * for every renderer of stored text (renderStoredText, wakeup's
 * cleanStoredText, neutralizeRoleMarkers' per-line view): renderStoredText
 * once missed U+0085 although the wakeup renderer handled it, so a stored
 * NEL started an unindented line in recalled memory.
 */
export declare const LINE_BREAK_RE: RegExp;
export declare function neutralizeRoleMarkers(text: string): string;
export declare function quoteIdNotes(text: string): string;
/**
 * The one render step for stored text going into hook output or a tool result
 * (recalled items, reflections, skills, get_skill_body, the compaction
 * summary): structural tags stripped, speaker labels neutralized, and every
 * line break (LINE_BREAK_RE) indented, so stored text can neither close an
 * envelope, nor forge a speaker, nor start a sibling item / section header at
 * the renderer's own indentation.
 */
export declare function renderStoredText(text: string): string;
/**
 * Strip ONLY the `<system-reminder>` wrapper, leaving every other structural
 * tag in place.
 *
 * For text laqrumcode assembled itself and is about to wrap. The full
 * {@link stripStructuralTags} is for *content* — anything sourced from a turn,
 * a memory, a tool result — and running it over a finished envelope deletes
 * the envelope: `<active_directives>`, `<session_directives>` and
 * `<recalled_memory>` are all on its list, so the section tags laqrumcode had
 * just written were removed on the way out and the model received tier-0 and
 * tier-1 directives as one unlabelled run of bullets.
 *
 * Breakout is prevented by sanitizing the content going in (see
 * graph-context `formatContextMessage`), not by scrubbing the container.
 * This keeps the one property the wrapper actually needs: no nested
 * `<system-reminder>` from a prior hook or the harness.
 */
export declare function stripReminderWrapper(text: string): string;
