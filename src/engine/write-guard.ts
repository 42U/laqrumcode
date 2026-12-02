/**
 * Write-path secret redaction (design §2, "MCP write tools do not redact
 * secrets").
 *
 * Turns are redacted at ingest (context-assembler.ts ingestTurn), but the
 * model-callable write tools — record_finding, create_knowledge_gems,
 * core_memory, supersede, the skill tools and commit_work_results (the whole
 * extractor payload) — stored their arguments verbatim and embedded them. A
 * secret the model was shown, or one planted in text it read, became a
 * permanent row plus a vector computed from it.
 *
 * Three layers, all pattern-based (redact.ts; free-form passwords are not
 * caught):
 *   A. Tool boundary — runGuardedTool, called by the daemon dispatcher and the
 *      legacy mcp-server dispatcher, redacts a write tool's whole argument
 *      object before the handler runs. Nothing downstream ever sees the secret.
 *   B. commitKnowledge — redacts each kind's text fields before embedding, for
 *      in-process writers that never pass through a tool.
 *   C. Store backstops — the SurrealStore create/update methods and the raw
 *      CREATE/UPDATE sites redact again; when that changes the text, the
 *      caller's vector (computed from the unredacted text) is dropped and the
 *      row is stored with embedding NONE for the backfill to re-embed.
 *
 * There is deliberately no "do not redact" argument and no allow-list: an
 * injected model would set it.
 *
 * Identifiers are never rewritten (tool-defs.ts WRITE_TOOL_IDENTIFIER_FIELDS,
 * object keys, commitKnowledge's skill name and artifact path): a
 * secret-shaped identifier is refused with a message naming it.
 */
import { loadPrivacyConfig, redactSecrets, REDACTION_PLACEHOLDER } from "./redact.js";
import { log } from "./log.js";
import { extractModelJson, MODEL_RESULTS_MAX_CHARS } from "./model-json.js";
import { WRITE_TOOLS, READ_TOOLS, WRITE_TOOL_IDENTIFIER_FIELDS, READ_TOOL_IDENTIFIER_FIELDS, READ_TOOL_QUERY_FIELDS } from "../shared/tool-defs.js";

/** Deepest nesting redactDeep walks. Tool arguments are a few levels deep
 *  (commit_work_results: results → array → entry → field). */
export const REDACT_MAX_DEPTH = 8;
/** Most values (strings, objects, arrays, scalars) redactDeep visits. */
export const REDACT_MAX_NODES = 20_000;

/** Most characters (keys plus string values) one guarded tool call may
 *  carry. Checked BEFORE any pattern runs: the patterns are linear, but a
 *  shared daemon should not spend its event loop on an 8 MB IPC frame of
 *  tool arguments (review 2026-12, finding 2). The largest legitimate call
 *  (50 gems of 2,000 characters, an extraction result) is far below it. */
export const MAX_GUARDED_ARGS_CHARS = 1_048_576;

/** Input too deep or too large to walk. The caller must refuse the write —
 *  storing it unredacted is never the fallback. */
export class WriteGuardLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WriteGuardLimitError";
  }
}

/** An identifier argument (or an object key) holds secret-shaped text.
 *  Identifiers are never rewritten, so the call is refused instead. Extends
 *  WriteGuardLimitError so every existing "refuse, never store unredacted"
 *  catch site handles it too. */
export class WriteGuardRefusal extends WriteGuardLimitError {
  constructor(message: string) {
    super(message);
    this.name = "WriteGuardRefusal";
  }
}

/** Characters in every key and string value of `v` (scalars count 1), walked
 *  iteratively; stops counting once past `cap`. */
export function argsSize(v: unknown, cap = MAX_GUARDED_ARGS_CHARS): number {
  let total = 0;
  const stack: unknown[] = [v];
  while (stack.length > 0 && total <= cap) {
    const x = stack.pop();
    if (typeof x === "string") total += x.length;
    else if (Array.isArray(x)) { total += 1; for (const e of x) stack.push(e); }
    else if (x !== null && typeof x === "object") {
      for (const [k, val] of Object.entries(x as Record<string, unknown>)) { total += k.length; stack.push(val); }
    } else total += 1;
  }
  return total;
}

function sizeRefusal(name: string): GuardedToolResult {
  log.warn(`[privacy] refused ${name}: arguments exceed ${MAX_GUARDED_ARGS_CHARS} characters`);
  return {
    content: [{
      type: "text",
      text: `Refused: the arguments of ${name} exceed the limit of 1 MB (${MAX_GUARDED_ARGS_CHARS.toLocaleString("en-US")} characters) per tool call. ` +
        `Nothing was run or stored. Split the input into smaller calls.`,
    }],
    isError: true,
  };
}

function placeholderCount(s: string): number {
  let n = 0;
  for (let i = s.indexOf(REDACTION_PLACEHOLDER); i !== -1; i = s.indexOf(REDACTION_PLACEHOLDER, i + 1)) n++;
  return n;
}

/** Redact one string with the live privacy patterns (built-ins plus the
 *  user's privacy.json rules). */
export function redactForWrite(text: string): string {
  if (typeof text !== "string" || text.length === 0) return text;
  return redactSecrets(text, loadPrivacyConfig().redactPatterns);
}

/** redactForWrite plus how many secrets it replaced. */
export function redactCounted(text: string, patterns?: RegExp[]): { text: string; count: number } {
  if (typeof text !== "string" || text.length === 0) return { text, count: 0 };
  const out = redactSecrets(text, patterns ?? loadPrivacyConfig().redactPatterns);
  if (out === text) return { text, count: 0 };
  // At least 1: a pattern that rewrote text which already held a placeholder
  // still counts as a redaction.
  return { text: out, count: Math.max(1, placeholderCount(out) - placeholderCount(text)) };
}

/**
 * Store backstop helper: redact a set of named text fields at a write site.
 * `changed` tells the caller to drop any vector it was handed — that vector
 * was computed from the unredacted text — and store embedding NONE (or embed
 * the redacted text itself). Logs the count and the site, never the text.
 */
export function redactFields<T extends Record<string, string | undefined>>(
  fields: T,
  site: string,
): { fields: T; changed: boolean } {
  let count = 0;
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(fields)) {
    if (typeof v !== "string") { out[k] = v; continue; }
    const r = redactCounted(v);
    count += r.count;
    out[k] = r.text;
  }
  if (count === 0) return { fields, changed: false };
  log.warn(`[privacy] ${site}: redacted ${count} secret(s) before storage`);
  return { fields: out as T, changed: true };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== "object") return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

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
export function redactDeep<T>(v: T, patterns?: RegExp[], opts: RedactDeepOptions = {}): { value: T; count: number; affected: string[] } {
  const pats = patterns ?? loadPrivacyConfig().redactPatterns;
  const ids = opts.identifiers;
  let nodes = 0;
  let count = 0;
  const affected = new Set<string>();
  const refused: string[] = [];
  const walk = (x: unknown, depth: number, path: string, top: string): unknown => {
    if (++nodes > REDACT_MAX_NODES) {
      throw new WriteGuardLimitError(`input has more than ${REDACT_MAX_NODES} values; refusing to store it`);
    }
    if (typeof x === "string") {
      if (ids?.has(path)) {
        if (redactSecrets(x, pats) !== x) refused.push(path);
        return x;
      }
      const r = redactCounted(x, pats);
      if (r.count > 0) { count += r.count; affected.add(top); }
      return r.text;
    }
    if (Array.isArray(x)) {
      if (depth >= REDACT_MAX_DEPTH) {
        throw new WriteGuardLimitError(`input is nested deeper than ${REDACT_MAX_DEPTH} levels; refusing to store it`);
      }
      return x.map((e) => walk(e, depth + 1, `${path}[]`, top));
    }
    if (isPlainObject(x)) {
      if (depth >= REDACT_MAX_DEPTH) {
        throw new WriteGuardLimitError(`input is nested deeper than ${REDACT_MAX_DEPTH} levels; refusing to store it`);
      }
      const out: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(x)) {
        const p = path ? `${path}.${k}` : k;
        // The key itself is never echoed: it is the secret.
        if (redactSecrets(k, pats) !== k) refused.push(`${path ? `${path}.` : ""}${REDACTION_PLACEHOLDER} (object key)`);
        out[k] = walk(val, depth + 1, p, depth === 0 ? k : top);
      }
      return out;
    }
    return x;
  };
  const value = walk(v, 0, "", "") as T;
  if (refused.length > 0) {
    // Field paths only — never the text.
    const list = [...new Set(refused)].slice(0, 10).map((p) => `"${p}"`).join(", ");
    throw new WriteGuardRefusal(
      `${list} ${refused.length === 1 ? "is an identifier that holds" : "are identifiers that hold"} secret-shaped text. ` +
      `Identifiers (names, ids, paths, enum values, object keys) are stored and looked up exactly as given, so they are never rewritten; ` +
      `use a value without that text`,
    );
  }
  return { value, count, affected: [...affected].filter(Boolean) };
}

/** Is `name` a tool whose arguments get redacted? Unclassified names count as
 *  write tools, so a tool added without classification fails safe. */
export function isWriteTool(name: string): boolean {
  return WRITE_TOOLS.has(name as never) || !READ_TOOLS.has(name as never);
}

/** The identifier paths of a tool (none for an unknown tool). Read-tool
 *  identifiers are included so a read tool reclassified as a write tool
 *  still never has them rewritten. */
export function identifierFields(name: string): ReadonlySet<string> {
  return new Set([...(WRITE_TOOL_IDENTIFIER_FIELDS[name] ?? []), ...(READ_TOOL_IDENTIFIER_FIELDS[name] ?? [])]);
}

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
export function redactToolArgs(
  name: string,
  args: Record<string, unknown>,
): { args: Record<string, unknown>; count: number; affected: string[] } {
  let input = args ?? {};
  if (name === "commit_work_results" && typeof input.results === "string" && input.results.length <= MODEL_RESULTS_MAX_CHARS) {
    const parsed = extractModelJson(input.results);
    if (parsed.ok && parsed.value !== null && typeof parsed.value === "object") input = { ...input, results: parsed.value };
  }
  const { value, count, affected } = redactDeep(input, undefined, { identifiers: identifierFields(name) });
  return { args: value, count, affected };
}

export type GuardedToolResult = { content: Array<{ type: "text"; text: string }>; isError?: boolean };

/** Did embed()'s redaction change one of this READ tool's query fields? */
function alteredQueryFields(name: string, args: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const f of READ_TOOL_QUERY_FIELDS[name] ?? []) {
    const v = args?.[f];
    if (typeof v === "string" && v.length > 0 && redactForWrite(v) !== v) out.push(f);
  }
  return out;
}

function withNote<R extends GuardedToolResult>(result: R, note: string): R {
  return {
    ...result,
    content: [...(Array.isArray(result?.content) ? result.content : []), { type: "text" as const, text: note }],
  };
}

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
export async function runGuardedTool<R extends GuardedToolResult>(
  name: string,
  args: Record<string, unknown>,
  invoke: (args: Record<string, unknown>) => Promise<R>,
): Promise<R | GuardedToolResult> {
  if (argsSize(args) > MAX_GUARDED_ARGS_CHARS) return sizeRefusal(name);

  if (!isWriteTool(name)) {
    const altered = alteredQueryFields(name, args);
    const result = await invoke(args);
    if (altered.length === 0) return result;
    return withNote(result, `note: ${altered.map((f) => `"${f}"`).join(", ")} contained secret-shaped text; ` +
      `the semantic search used it with that text replaced by ${REDACTION_PLACEHOLDER}, so these results may differ from a search for the literal text. Nothing was stored.`);
  }
  let guarded: { args: Record<string, unknown>; count: number; affected: string[] };
  try {
    guarded = redactToolArgs(name, args);
  } catch (e) {
    if (e instanceof WriteGuardLimitError) {
      log.warn(`[privacy] refused ${name}: ${e.message}`);
      const hint = e instanceof WriteGuardRefusal ? "" : " Split the input into smaller calls.";
      return {
        content: [{ type: "text", text: `Refused: ${e.message}. Nothing was stored.${hint}` }],
        isError: true,
      };
    }
    throw e;
  }
  const result = await invoke(guarded.args);
  if (guarded.count === 0) return result;
  // Counts and argument names only — never the matched text.
  const where = guarded.affected.length > 0 ? ` in ${guarded.affected.map((a) => `"${a}"`).join(", ")}` : "";
  log.warn(`[privacy] redacted ${guarded.count} secret(s)${where} from ${name} arguments before storage`);
  return withNote(result, `redactions: ${guarded.count}${where} (secret-shaped text was replaced with ${REDACTION_PLACEHOLDER} before storage, so the stored text differs from what was sent)`);
}
