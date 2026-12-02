/** Deepest nesting redactDeep walks. Tool arguments are a few levels deep
 *  (commit_work_results: results → array → entry → field). */
export declare const REDACT_MAX_DEPTH = 8;
/** Most values (strings, objects, arrays, scalars) redactDeep visits. */
export declare const REDACT_MAX_NODES = 20000;
/** Most characters (keys plus string values) one guarded tool call may
 *  carry. Checked BEFORE any pattern runs: the patterns are linear, but a
 *  shared daemon should not spend its event loop on an 8 MB IPC frame of
 *  tool arguments (review 2026-12, finding 2). The largest legitimate call
 *  (50 gems of 2,000 characters, an extraction result) is far below it. */
export declare const MAX_GUARDED_ARGS_CHARS = 1048576;
/** Input too deep or too large to walk. The caller must refuse the write —
 *  storing it unredacted is never the fallback. */
export declare class WriteGuardLimitError extends Error {
    constructor(message: string);
}
/** An identifier argument (or an object key) holds secret-shaped text.
 *  Identifiers are never rewritten, so the call is refused instead. Extends
 *  WriteGuardLimitError so every existing "refuse, never store unredacted"
 *  catch site handles it too. */
export declare class WriteGuardRefusal extends WriteGuardLimitError {
    constructor(message: string);
}
/** Characters in every key and string value of `v` (scalars count 1), walked
 *  iteratively; stops counting once past `cap`. */
export declare function argsSize(v: unknown, cap?: number): number;
/** Redact one string with the live privacy patterns (built-ins plus the
 *  user's privacy.json rules). */
export declare function redactForWrite(text: string): string;
/** redactForWrite plus how many secrets it replaced. */
export declare function redactCounted(text: string, patterns?: RegExp[]): {
    text: string;
    count: number;
};
/**
 * Store backstop helper: redact a set of named text fields at a write site.
 * `changed` tells the caller to drop any vector it was handed — that vector
 * was computed from the unredacted text — and store embedding NONE (or embed
 * the redacted text itself). Logs the count and the site, never the text.
 */
export declare function redactFields<T extends Record<string, string | undefined>>(fields: T, site: string): {
    fields: T;
    changed: boolean;
};
export interface RedactDeepOptions {
    /** Paths ("a.b", "a[]") whose string values are identifiers: never
     *  rewritten; secret-shaped → WriteGuardRefusal naming the path. */
    identifiers?: ReadonlySet<string>;
}
/**
 * Redact every string VALUE in a JSON-like value: string leaves and the
 * contents of arrays and plain objects. Returns a copy; the input is not
 * mutated. Other values (numbers, booleans, null, class instances such as a
 * RecordId) are passed through unchanged.
 *
 * Object keys are never rewritten — two keys redacting to the same
 * placeholder used to collapse into one (review 2026-12, finding 11). A key
 * that holds secret-shaped text is refused (WriteGuardRefusal), as is an
 * identifier path (opts.identifiers) whose value does.
 *
 * `affected` lists the top-level keys under which something was redacted.
 *
 * Bounded: more than REDACT_MAX_DEPTH levels of nesting or REDACT_MAX_NODES
 * values throws WriteGuardLimitError (a cycle hits the depth bound).
 */
export declare function redactDeep<T>(v: T, patterns?: RegExp[], opts?: RedactDeepOptions): {
    value: T;
    count: number;
    affected: string[];
};
/** Is `name` a tool whose arguments get redacted? Unclassified names count as
 *  write tools, so a tool added without classification fails safe. */
export declare function isWriteTool(name: string): boolean;
/** The identifier paths of a tool (none for an unknown tool). Read-tool
 *  identifiers are included so a read tool reclassified as a write tool
 *  still never has them rewritten. */
export declare function identifierFields(name: string): ReadonlySet<string>;
/**
 * The tool-boundary redaction of one call's arguments.
 *
 * commit_work_results accepts `results` as a string. Redacting it as text
 * could cut through JSON syntax (the quoted-credential pattern spans
 * `"token": "…"`), so the extraction would fail to parse, and it would rewrite
 * identifiers (a skill name, an artifact path) instead of refusing them. So
 * the string goes through extractModelJson — the SAME parse the commit path
 * applies (whole text, code fence, first-to-last span) — and when that finds
 * an object or array, it is redacted leaf by leaf with the identifier paths
 * enforced, and handed on parsed (the handler accepts either form). Until the
 * 2026-12 final review only a string that was bare JSON was parsed here; a
 * fenced one had its identifiers rewritten (N4).
 *
 * A string with no JSON structure, or one over MODEL_RESULTS_MAX_CHARS, is
 * redacted as text: the commit path parses nothing out of it (an extraction
 * or soul result is rejected; a skill synthesis creates no skill; an
 * oversized string is rejected before parsing), so it carries no identifier
 * anything acts on.
 *
 * Identifier arguments (WRITE_TOOL_IDENTIFIER_FIELDS) pass through unchanged;
 * a secret-shaped one throws WriteGuardRefusal.
 */
export declare function redactToolArgs(name: string, args: Record<string, unknown>): {
    args: Record<string, unknown>;
    count: number;
    affected: string[];
};
export type GuardedToolResult = {
    content: Array<{
        type: "text";
        text: string;
    }>;
    isError?: boolean;
};
/**
 * Run one tool call through the write guard.
 *
 * Every tool: arguments over MAX_GUARDED_ARGS_CHARS are refused before any
 * pattern runs.
 *
 * Write tools: the handler receives the redacted arguments; when anything was
 * redacted a note naming the affected top-level argument(s) is appended to
 * the result as its own content block (so a JSON result stays parseable). A
 * secret-shaped identifier argument refuses the call.
 *
 * Read tools: arguments pass through unchanged. Their query text is redacted
 * only where it becomes an embed() input (a secret is never embedded or
 * cached); when that changed the query, a note says so, so the model does not
 * mistake the results for a search of the literal text.
 */
export declare function runGuardedTool<R extends GuardedToolResult>(name: string, args: Record<string, unknown>, invoke: (args: Record<string, unknown>) => Promise<R>): Promise<R | GuardedToolResult>;
