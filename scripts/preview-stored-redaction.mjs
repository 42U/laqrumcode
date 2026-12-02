/**
 * READ-ONLY preview of what the opt-in stored-data redaction
 * (LAQRUMCODE_REDACT_STORED=1, src/engine/redact-stored.ts) would rewrite.
 *
 * That job replaces secret-shaped text in rows that were stored before
 * write-path redaction existed. It rewrites in place and deliberately keeps no
 * copy of what it replaced, so a pattern false positive would permanently
 * alter a memory. Run this first: it changes nothing and prints, per table,
 * how many rows would change, plus masked samples so you can judge whether the
 * matches are real secrets.
 *
 *   node scripts/preview-stored-redaction.mjs            # counts + 5 samples per table
 *   node scripts/preview-stored-redaction.mjs --samples 20
 *
 * Matched text is never printed, and neither is any of the ORIGINAL text:
 * samples show ~40 characters of the already-redacted text on each side of a
 * match, so a second secret (or a free-form password) next to it cannot leak.
 *
 * Needs a built dist/ (npm run build). Credentials resolve like every other
 * script (scripts/surreal-cred.mjs).
 */
import { Surreal } from "surrealdb";
import { resolveScriptCred, resolveScriptUrl } from "./surreal-cred.mjs";
import { redactSecrets, loadPrivacyConfig, REDACTION_PLACEHOLDER } from "../dist/engine/redact.js";

const URL = resolveScriptUrl();
const NS = process.env.SURREAL_NS || "laqrum";
const DB = process.env.SURREAL_DB || "memory";
const args = process.argv.slice(2);
const SAMPLES = Math.max(0, Number(args[args.indexOf("--samples") + 1]) || 5);
const BATCH = 500;

/** table → free-text fields, and identifier fields the job never rewrites
 *  but lists for review (kept in step with REDACT_STORED_TABLES). */
const TARGETS = [
  ["memory", ["text", "embedding_target"]],
  ["concept", ["content", "embedding_target", "name"]],
  ["core_memory", ["text"]],
  ["skill", ["body", "description", "preconditions", "postconditions", "content", "full_content", "trigger_context"]],
  ["monologue", ["content"]],
  ["reflection", ["text"]],
  ["artifact", ["description", "content"], ["path"]],
  ["turn", ["text"]],
  ["turn_archive", ["text"]],
];

const patterns = loadPrivacyConfig().redactPatterns;

/**
 * Masked samples of what redaction would replace. Context is taken from the
 * REDACTED text only — context cut from the original could contain a second
 * secret sitting next to the first, or a free-form password beside a match.
 * The hit itself is shown only as its length.
 */
function maskedSamples(before, after) {
  const out = [];
  const ctx = (s) => s.replace(/\s+/g, " ");
  let from = 0;
  while (out.length < 3) {
    const at = after.indexOf(REDACTION_PLACEHOLDER, from);
    if (at < 0) break;
    const end = at + REDACTION_PLACEHOLDER.length;
    out.push(`…${ctx(after.slice(Math.max(0, at - 40), at))}«match»${ctx(after.slice(end, end + 40))}…`);
    from = end;
  }
  if (out.length > 0) out[0] += `  (${before.length - after.length + countOf(after) * REDACTION_PLACEHOLDER.length} chars replaced in ${countOf(after)} match(es))`;
  return out;
}
function countOf(text) { return text.split(REDACTION_PLACEHOLDER).length - 1; }

/** Soul fields are nested arrays/objects; count string leaves that would change. */
function deepWouldChange(v, depth = 0) {
  if (depth > 8 || v == null) return false;
  if (typeof v === "string") return redactSecrets(v, patterns) !== v;
  if (Array.isArray(v)) return v.some((x) => deepWouldChange(x, depth + 1));
  if (typeof v === "object") return Object.values(v).some((x) => deepWouldChange(x, depth + 1));
  return false;
}

const cred = resolveScriptCred();
const db = new Surreal();
await db.connect(URL, { namespace: NS, database: DB, authentication: { username: cred.user, password: cred.pass } });

let grand = 0;
try {
  for (const [table, fields, identifiers = []] of TARGETS) {
    const [ids] = await db.query(`SELECT VALUE id FROM ${table}`);
    let scanned = 0;
    let wouldChange = 0;
    let identifierRows = 0;
    const samples = [];
    for (let k = 0; k < (ids ?? []).length; k += BATCH) {
      const [rows] = await db.query(
        `SELECT id, ${[...fields, ...identifiers].join(", ")} FROM array::flatten([$ids])`,
        { ids: ids.slice(k, k + BATCH) },
      );
      for (const row of rows ?? []) {
        scanned++;
        // Identifiers are never rewritten: such a row is listed for review.
        if (identifiers.some((f) => typeof row[f] === "string" && redactSecrets(row[f], patterns) !== row[f])) identifierRows++;
        let changed = false;
        for (const f of fields) {
          const v = row[f];
          if (typeof v !== "string" || !v) continue;
          const r = redactSecrets(v, patterns);
          if (r === v) continue;
          changed = true;
          if (samples.length < SAMPLES) {
            for (const m of maskedSamples(v, r)) samples.push(`  ${String(row.id)} .${f}: ${m}`);
          }
        }
        if (changed) wouldChange++;
      }
    }
    grand += wouldChange;
    console.log(`${table.padEnd(13)} scanned ${String(scanned).padStart(6)}   would change ${String(wouldChange).padStart(5)}` +
      (identifiers.length ? `   identifier left as is, listed for review ${String(identifierRows).padStart(5)}` : ""));
    for (const s of samples.slice(0, SAMPLES)) console.log(s);
  }
  // The job also rewrites the soul document's nested text fields — exactly
  // these (REDACT_STORED_TABLES "soul"; the v2 body and entries are written
  // through the redacting soul-v2 writers and are not part of the job).
  const [souls] = await db.query("SELECT id, working_style, emotional_dimensions, self_observations, earned_values, revisions FROM soul");
  const soulChange = (souls ?? []).filter((r) => deepWouldChange(r)).length;
  grand += soulChange;
  console.log(`${"soul".padEnd(13)} scanned ${String((souls ?? []).length).padStart(6)}   would change ${String(soulChange).padStart(5)}`);
} finally {
  await db.close();
}
console.log(`\ntotal rows that would be rewritten: ${grand}`);
console.log("Nothing was changed. To apply: start the daemon once with LAQRUMCODE_REDACT_STORED=1.");
