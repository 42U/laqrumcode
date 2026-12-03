#!/usr/bin/env node
/**
 * audit-supersedes.mjs — READ-ONLY review of what the `supersede` tool demoted.
 *
 * Before 0.9.2 `supersede` chose its targets by embedding similarity alone, so
 * one call could demote records unrelated to the correction. This script lists
 * every `supersedes` edge and, where the correction quotes the text it was
 * meant to replace ("… (replaces: <old_text>)"), measures how much of that
 * text the superseded record actually contains — the test the tool applies
 * since 0.9.2 (dist/engine/supersede-match.js).
 *
 * By default it changes nothing. A record it flags can be brought back one at
 * a time with the `restore_superseded` tool (by id), or in bulk with
 * --restore-collateral, which is a dry run unless --commit is given and writes
 * a snapshot of every row it is about to change first.
 *
 *   node scripts/audit-supersedes.mjs                               # counts + flagged ids
 *   node scripts/audit-supersedes.mjs --preview                     # also 100 chars of each flagged record
 *   node scripts/audit-supersedes.mjs --json                        # machine-readable
 *   node scripts/audit-supersedes.mjs --restore-collateral           # what a bulk restore would do
 *   node scripts/audit-supersedes.mjs --restore-collateral --commit  # do it (snapshot written first)
 *
 * --restore-collateral restores a record only when ALL of these hold:
 *   - it is "unrelated" (see below);
 *   - the SAME correction also superseded a record that IS its old text (an
 *     exact copy, or a record containing an old text of at least 8
 *     distinctive words), so the correction's target is known and this
 *     record is not it;
 *   - its current superseded state was set by that correction, it carries no
 *     archive_reason, and it is still superseded.
 * That makes a restored record very likely collateral, not certainly: if the
 * stale belief was stored twice, once in the correction's words and once in
 * entirely different words, the second copy is restored too. The dry run
 * lists what would be restored; read it (--preview) before --commit. The
 * snapshot and the restored_from mark on each row make a restore traceable.
 * Everything else is only listed. In particular an "unrelated" record whose
 * correction has no such target is NOT restored: before 0.9.2 a correction
 * written with a paraphrase found its target by meaning, so the record may be
 * exactly what was meant, in different words. Read those (--preview) and
 * restore the ones that were collateral with the restore_superseded tool.
 * Text without spaces between words (Chinese, Japanese…) scores low by this
 * measure even when it matches.
 *
 * Verdicts:
 *   ok        the record is the old text, or contains >= 80% of its words
 *   suspect   it contains < 80% of them (never a target under the 0.9.2 rule)
 *   unrelated it contains < 20% of them (what an unrelated record scores)
 *   unknown   the correction does not end in a quoted old text: it named its
 *             targets by record id ("(replaces: memory:…)"), or was written
 *             by the extractor or before the "(replaces: …)" format. A
 *             by-id supersede is deliberate and is never flagged.
 * Only records that are STILL superseded are listed as flagged.
 *
 * Connection: SURREAL_URL / SURREAL_NS / SURREAL_DB, credentials as in
 * scripts/surreal-cred.mjs. The snapshot goes to
 * <LAQRUMCODE_CACHE_DIR or ~/.laqrumcode/cache>/supersede-restore/ (0700/0600). Requires a build (npm run build).
 */
import { Surreal } from "surrealdb";
import { resolveScriptCred, resolveScriptUrl } from "./surreal-cred.mjs";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { distinctiveTokens, lexicalOverlap, SUPERSEDE_MIN_CONTAINMENT, SUPERSEDE_MIN_OLD_TOKENS } from "../dist/engine/supersede-match.js";

const args = new Set(process.argv.slice(2));
const asJson = args.has("--json");
const withPreview = args.has("--preview");
const restoreCollateral = args.has("--restore-collateral");
const commit = args.has("--commit");
const known = new Set(["--json", "--preview", "--restore-collateral", "--commit"]);
for (const a of args) if (!known.has(a)) { console.error(`Unknown option: ${a}`); process.exit(2); }
if (commit && !restoreCollateral) { console.error("--commit only applies to --restore-collateral."); process.exit(2); }
if (asJson && restoreCollateral) { console.error("--json cannot be combined with --restore-collateral (its report is plain text)."); process.exit(2); }
const ID_RE = /^(?:memory|concept):[a-zA-Z0-9_]+$/;
/** A record id as printed: an id of any other shape is stored text, and is not echoed. */
const showId = (v) => (ID_RE.test(String(v)) ? String(v) : "(unprintable id)");
/** Inverse of the 0.4 stability decay, for rows superseded before the prior
 *  stability was recorded (same rule as the restore_superseded tool). */
const LEGACY_DECAY_FACTOR = 0.4;
const UNRELATED_BELOW = 0.2;

const { user, pass } = resolveScriptCred();
const db = new Surreal();
await db.connect(resolveScriptUrl(), {
  namespace: process.env.SURREAL_NS ?? "laqrum",
  database: process.env.SURREAL_DB ?? "memory",
  authentication: { username: user, password: pass },
});

const norm = (s) => String(s ?? "").trim().toLowerCase();
/** 100 characters of stored text, safe to print. */
const inert = (s) => String(s ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u206f\u061c\u034f\u115f\u1160\u180b-\u180f\u3164\ufe00-\ufe0f\ufff9-\ufffb\ufeff\s]+/g, " ").replace(/[\u{e0000}-\u{e0fff}]/gu, "").replace(/[<\uff1c\ufe64\u226e]/g, "‹").replace(/[>\uff1e\ufe65\u226f]/g, "›").replace(/[\u{1d173}-\u{1d17a}]/gu, "").match(/^[^]{0,100}/u)[0];
/** The old text a tool-written correction quotes, or null. */
const BY_ID_TAIL_RE = /\(replaces: (?:memory|concept):[a-zA-Z0-9_]+(?:,\s*(?:memory|concept):[a-zA-Z0-9_]+)*\)\s*$/;
function quotedOldText(correction) {
  const text = String(correction ?? "");
  // A correction that named its targets by id ends in the ids, whatever
  // text it quotes before them. Checked first, anchored at the end.
  if (BY_ID_TAIL_RE.test(text)) return null;
  const m = /\(replaces: ([\s\S]*)\)\s*$/.exec(text);
  if (!m) return null;
  return m[1].trim() || null;
}

try {
  const [edges] = await db.query(
    `SELECT in AS corr, out AS target, in.text AS corr_text, in.created_at AS at,
            out.text AS mem_text, out.content AS con_text, out.status AS status, out.superseded_at AS superseded_at
     FROM supersedes`,
  );
  if (!Array.isArray(edges)) throw new Error("unexpected result reading the supersedes table");
  const rows = edges.map((e) => {
    const target = String(e.target);
    const isMemory = target.startsWith("memory:");
    const body = String((isMemory ? e.mem_text : e.con_text) ?? "");
    const stillSuperseded = isMemory ? e.status === "superseded" : e.superseded_at != null;
    const old = quotedOldText(e.corr_text);
    let verdict = "unknown", containment = null, witness = false;
    if (old !== null) {
      const oldTokens = distinctiveTokens(old);
      if (norm(body) === norm(old)) { verdict = "ok"; containment = 1; witness = true; }
      else {
        containment = Number(lexicalOverlap(oldTokens, distinctiveTokens(body)).containment.toFixed(2));
        // A few common words are contained in many rows. Only an old text
        // with enough distinctive words makes "contains it" identify a row.
        witness = containment >= SUPERSEDE_MIN_CONTAINMENT && oldTokens.size >= SUPERSEDE_MIN_OLD_TOKENS;
        verdict = containment >= SUPERSEDE_MIN_CONTAINMENT ? "ok" : containment < UNRELATED_BELOW ? "unrelated" : "suspect";
      }
    }
    return {
      correction: String(e.corr), target, verdict, containment, witness, still_superseded: stillSuperseded,
      at: e.at ? new Date(e.at).toISOString().slice(0, 10) : null,
      // Stored text is untrusted: no control characters (terminal escapes)
      // and no angle brackets (nothing that reads as a tag) in the preview.
      ...(withPreview ? { preview: inert(body) } : {}),
    };
  });
  // The best overlap any target of the same correction reached (printed for
  // the reader; the bulk restore uses the stricter correction_has_target).
  const best = new Map();
  for (const r of rows) if (r.containment != null) best.set(r.correction, Math.max(best.get(r.correction) ?? 0, r.containment));
  for (const r of rows) r.correction_best = best.get(r.correction) ?? null;
  // Does the correction have a target that identifies its old text (an exact
  // copy, or a row containing a sufficiently distinctive old text)?
  const witnessed = new Set(rows.filter((r) => r.witness).map((r) => r.correction));
  for (const r of rows) { r.correction_has_target = witnessed.has(r.correction); delete r.witness; }

  const flagged = rows.filter((r) => r.still_superseded && (r.verdict === "unrelated" || r.verdict === "suspect"))
    .sort((a, b) => (a.containment ?? 0) - (b.containment ?? 0));
  const count = (v) => rows.filter((r) => r.verdict === v).length;
  const summary = {
    edges: rows.length, ok: count("ok"), suspect: count("suspect"), unrelated: count("unrelated"), unknown: count("unknown"),
    flagged_still_superseded: flagged.length,
  };
  if (asJson) {
    console.log(JSON.stringify({ summary, flagged: flagged.map((r) => ({ ...r, target: showId(r.target), correction: showId(r.correction) })) }, null, 2));
  } else {
    console.log(`supersedes edges: ${summary.edges}  ok ${summary.ok} · suspect ${summary.suspect} · unrelated ${summary.unrelated} · unknown ${summary.unknown}`);
    console.log(`flagged and still superseded: ${flagged.length}`);
    for (const r of flagged) {
      console.log(`  ${r.verdict.padEnd(9)} ${showId(r.target)}  overlap ${r.containment}  (best for this correction ${r.correction_best})  by ${showId(r.correction)}  ${inert(r.at ?? "")}`);
      if (withPreview) console.log(`            ${r.preview}`);
    }
    if (flagged.length > 0 && !restoreCollateral) console.log(`\nRead a flagged record before restoring it (restore_superseded, by id). Nothing was changed.`);
  }

  if (restoreCollateral) {
    const plan = [];
    const skippedPlan = [];
    const unrelated = flagged.filter((x) => x.verdict === "unrelated");
    // Collateral only: the same correction has a target that IS the old text.
    const collateral = unrelated.filter((x) => x.correction_has_target);
    const unsure = unrelated.length - collateral.length;
    for (const r of collateral) {
      if (!ID_RE.test(r.target) || !ID_RE.test(r.correction)) { skippedPlan.push({ id: r.target, reason: "id shape" }); continue; }
      const [[row]] = await db.query(`SELECT * OMIT embedding FROM ${r.target}`);
      if (!row) { skippedPlan.push({ id: r.target, reason: "not found" }); continue; }
      const isMemory = r.target.startsWith("memory:");
      const by = String((isMemory ? row.resolved_by : row.superseded_by) ?? "");
      const still = isMemory ? row.status === "superseded" : row.superseded_at != null;
      if (!still) { skippedPlan.push({ id: r.target, reason: "no longer superseded" }); continue; }
      if (row.archive_reason != null) { skippedPlan.push({ id: r.target, reason: "archived or forgotten" }); continue; }
      // Only undo what THIS correction did. A row another correction
      // superseded later is that correction's business.
      if (by !== r.correction) { skippedPlan.push({ id: r.target, reason: `superseded by ${ID_RE.test(by) ? by : by ? "something that is not a record id" : "nothing recorded"}, not by the flagged correction` }); continue; }
      plan.push({ id: r.target, correction: r.correction, isMemory, row });
    }
    console.log(`\nbulk restore of collateral records: ${plan.length} to restore, ${skippedPlan.length} skipped`);
    if (unsure > 0) console.log(`  ${unsure} more "unrelated" record${unsure === 1 ? "" : "s"} left alone: the correction has no target that identifies its old text, so the record may be what was meant in other words. Read them (--preview).`);
    for (const sk of skippedPlan) console.log(`  skip ${showId(sk.id)}: ${sk.reason}`);
    for (const p of plan) console.log(`  restore ${showId(p.id)}  (superseded by ${showId(p.correction)})${withPreview ? `  ${inert(p.isMemory ? p.row.text : p.row.content)}` : ""}`);
    if (!commit) {
      console.log("Dry run. Nothing was changed. Add --commit to restore them.");
    } else if (plan.length > 0) {
      const dir = join(process.env.LAQRUMCODE_CACHE_DIR || join(homedir(), ".laqrumcode", "cache"), "supersede-restore");
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      chmodSync(dir, 0o700); // mkdir does not tighten a directory that already exists
      const snap = join(dir, `before-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
      writeFileSync(snap, JSON.stringify(plan.map((p) => ({ id: p.id, correction: p.correction, row: p.row })), null, 2), { mode: 0o600, flag: "wx" });
      console.log(`snapshot of ${plan.length} rows: ${snap}`);
      let done = 0;
      for (const p of plan) {
        if (p.isMemory) {
          await db.query(`UPDATE ${p.id} SET status = 'active', resolved_at = NONE, resolved_by = NONE, restored_at = time::now(), restored_from = $by WHERE status = 'superseded' AND archive_reason IS NONE AND <string>resolved_by = $by`, { by: p.correction });
        } else {
          const cur = typeof p.row.stability === "number" && Number.isFinite(p.row.stability) ? p.row.stability : 0;
          const prior = p.row.stability_before_supersede;
          const stability = typeof prior === "number" && Number.isFinite(prior) && prior > 0 ? Math.min(1, prior) : Math.min(1, Math.max(cur, cur / LEGACY_DECAY_FACTOR));
          await db.query(`UPDATE ${p.id} SET stability = $s, superseded_at = NONE, superseded_by = NONE, stability_before_supersede = NONE, restored_at = time::now(), restored_from = $by WHERE superseded_at != NONE AND archive_reason IS NONE AND <string>superseded_by = $by`, { s: stability, by: p.correction });
        }
        done++;
      }
      // Verify from the database, not from the loop counter.
      let ok = 0;
      for (const p of plan) {
        const [[row]] = await db.query(`SELECT id, status, superseded_at FROM ${p.id}`);
        if (row?.id != null && (p.isMemory ? row.status === "active" : row.superseded_at == null)) ok++;
      }
      console.log(`restored ${ok} of ${done} (verified by re-reading each row)`);
      if (ok !== plan.length) process.exitCode = 1;
    }
  }
} finally {
  await db.close();
}
