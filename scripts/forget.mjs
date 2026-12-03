#!/usr/bin/env node
/**
 * laqrumcode forget — selective, REVERSIBLE forget for privacy / decluttering.
 *
 * Honors the D4 founder rule ("Nothing should be getting deleted"): NOTHING is
 * DELETEd. Matching content is SOFT-DEACTIVATED so it stops surfacing in
 * retrieval, the row + an audit annotation (archive_reason='forget:…') survive,
 * and `--undo` fully reactivates it.
 *
 * Per-table mechanism (matches the live retrieval candidate filters,
 * src/engine/surreal.ts): memory → status='archived'; concept → superseded_at
 * set. Both are excluded by the retrieval query the moment the flag is set, with
 * no change to the hot path.
 *
 * A match that is ALREADY out of retrieval (superseded, resolved…) keeps its
 * state and is marked archive_reason='forget-hidden:…': the restore_superseded
 * tool refuses marked rows, so a superseded row the owner asked to forget
 * cannot be brought back. `--undo` removes that mark without reactivating.
 *
 * Selectors (v1):  --query <substr>   case-insensitive substring of the content
 *                  --before <date>    created_at older than an ISO date
 * (Project/session scoping via edges is a planned follow-up.)
 *
 * Safety: DRY-RUN by default — prints what WOULD be forgotten. Pass --commit to
 * apply. `--undo` reactivates everything previously forgotten by this tool.
 *
 *   node scripts/forget.mjs --query "api key"            # preview
 *   node scripts/forget.mjs --query "api key" --commit   # apply
 *   node scripts/forget.mjs --before 2026-01-01 --commit
 *   node scripts/forget.mjs --undo --commit              # reactivate all forgets
 *
 * Env: SURREAL_URL/USER/PASS/NS/DB (same defaults as backup-jsonl.mjs).
 */
import { Surreal } from "surrealdb";

const URL = resolveScriptUrl(); // explicit SURREAL_URL, or the default only when its listener is ours/root's
import { resolveScriptCred, resolveScriptUrl } from "./surreal-cred.mjs";
const { user: USER, pass: PASS } = resolveScriptCred();
const NS = process.env.SURREAL_NS || "laqrum";
const DB = process.env.SURREAL_DB || "memory";

const argv = process.argv.slice(2);
/** A sample of stored text as printed: one line, no control or invisible
 *  characters (a stored escape sequence must not reach the terminal), no
 *  angle brackets. Same filter as scripts/audit-supersedes.mjs. */
const inert = (s) => String(s ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u206f\u061c\u034f\u115f\u1160\u180b-\u180f\u3164\ufe00-\ufe0f\ufff9-\ufffb\ufeff\s]+/g, " ").replace(/[\u{e0000}-\u{e0fff}]/gu, "").replace(/[<\uff1c\ufe64\u226e]/g, "‹").replace(/[>\uff1e\ufe65\u226f]/g, "›").replace(/[\u{1d173}-\u{1d17a}]/gu, "").match(/^[^]{0,90}/u)[0];
const has = (n) => argv.includes(n);
const val = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };

const query = val("--query");
const before = val("--before");
const undo = has("--undo");
const commit = has("--commit");

function usage(msg) {
  if (msg) console.error(`forget: ${msg}\n`);
  console.error(`Usage:
  node scripts/forget.mjs --query "<substring>" [--commit]   soft-forget matching memories/concepts
  node scripts/forget.mjs --before <ISO-date>   [--commit]   soft-forget content older than a date
  node scripts/forget.mjs --undo                [--commit]   reactivate everything forgotten by this tool

  (no --commit = DRY RUN: preview only. Nothing is ever DELETEd — forget is reversible.)`);
  process.exit(msg ? 1 : 0);
}

if (has("--help") || has("-h")) usage();
const selectorCount = [query, before, undo].filter(Boolean).length;
if (selectorCount === 0) usage("specify one of --query, --before, or --undo");
if (selectorCount > 1) usage("specify exactly one of --query, --before, --undo");

// Normalize a bare YYYY-MM-DD to a full ISO instant.
function isoDate(s) {
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return `${s}T00:00:00Z`;
  return s;
}

const db = new Surreal();
// Credentials go to connect() so a websocket reconnect re-authenticates
// (a bare signin left the session anonymous after a reconnect).
await db.connect(URL, { authentication: { username: USER, password: PASS } });
await db.use({ namespace: NS, database: DB });

const flat = (r) => (Array.isArray(r) ? r.flat() : []);
const count = async (sql, binds) => {
  const r = await db.query(`SELECT count() AS c FROM (${sql}) GROUP ALL`, binds);
  const rows = flat(r);
  return rows[0]?.c ?? 0;
};

try {
  if (undo) {
    // Reactivate everything this tool forgot (archive_reason starts with "forget:").
    const memWhere = `archive_reason != NONE AND string::starts_with(archive_reason, 'forget:')`;
    const memN = await count(`SELECT id FROM memory WHERE ${memWhere}`);
    const conN = await count(`SELECT id FROM concept WHERE ${memWhere}`);
    const hidden = `archive_reason != NONE AND string::starts_with(archive_reason, 'forget-hidden:')`;
    const hidN = (await count(`SELECT id FROM memory WHERE ${hidden}`)) + (await count(`SELECT id FROM concept WHERE ${hidden}`));
    console.log(`forget --undo: ${memN} memor${memN === 1 ? "y" : "ies"} + ${conN} concept${conN === 1 ? "" : "s"} to reactivate`);
    if (hidN > 0) console.log(`  plus ${hidN} already-hidden item${hidN === 1 ? "" : "s"} whose forget mark ${commit ? "is" : "would be"} removed (they stay hidden, but become restorable with restore_superseded again)`);
    if (!commit) { console.log(`(dry run — re-run with --commit to apply)`); }
    else {
      await db.query(`UPDATE memory SET status = 'active', archived_at = NONE, archive_reason = NONE WHERE ${memWhere}`);
      await db.query(`UPDATE concept SET superseded_at = NONE, archive_reason = NONE WHERE ${memWhere}`);
      // Rows that were already hidden when they were forgotten go back to
      // exactly that: only the mark is removed, they are not reactivated.
      await db.query(`UPDATE memory SET archive_reason = NONE WHERE ${hidden}`);
      await db.query(`UPDATE concept SET archive_reason = NONE WHERE ${hidden}`);
      console.log(`Reactivated ${memN + conN} item(s)${hidN > 0 ? `; removed the forget mark from ${hidN} already-hidden item(s)` : ""}.`);
    }
  } else {
    // Build the per-table WHERE for the selector (only touch currently-live rows).
    let reason, memWhere, conWhere, binds;
    if (query) {
      const q = query.toLowerCase();
      reason = `forget:query=${query}`;
      binds = { q };
      memWhere = `string::contains(string::lowercase(text), $q) AND (status = 'active' OR status IS NONE)`;
      conWhere = `string::contains(string::lowercase(content), $q) AND superseded_at IS NONE`;
    } else {
      const iso = isoDate(before);
      reason = `forget:before=${before}`;
      binds = { iso };
      memWhere = `created_at < type::datetime($iso) AND (status = 'active' OR status IS NONE)`;
      conWhere = `created_at < type::datetime($iso) AND superseded_at IS NONE`;
    }

    const memN = await count(`SELECT id FROM memory WHERE ${memWhere}`, binds);
    const conN = await count(`SELECT id FROM concept WHERE ${conWhere}`, binds);
    // Matching rows that are ALREADY out of retrieval (superseded, resolved…)
    // and carry no mark yet. They need no deactivation, but a superseded row
    // can be brought back with the restore_superseded tool, so they are
    // marked too ("forget-hidden:…") and that tool refuses marked rows.
    const hiddenReason = reason.replace(/^forget:/, "forget-hidden:");
    const memHiddenWhere = `${memWhere.replace(" AND (status = 'active' OR status IS NONE)", "")} AND status != NONE AND status != 'active' AND archive_reason IS NONE`;
    const conHiddenWhere = `${conWhere.replace(" AND superseded_at IS NONE", "")} AND superseded_at != NONE AND archive_reason IS NONE`;
    const memHiddenN = await count(`SELECT id FROM memory WHERE ${memHiddenWhere}`, binds);
    const conHiddenN = await count(`SELECT id FROM concept WHERE ${conHiddenWhere}`, binds);
    console.log(`forget (${reason}):`);
    console.log(`  memory:  ${memN} match${memN === 1 ? "" : "es"}`);
    console.log(`  concept: ${conN} match${conN === 1 ? "" : "es"}`);
    if (memHiddenN + conHiddenN > 0) {
      console.log(`  already hidden from retrieval (superseded, resolved…): ${memHiddenN} memor${memHiddenN === 1 ? "y" : "ies"} + ${conHiddenN} concept${conHiddenN === 1 ? "" : "s"} — ${commit ? "marked" : "would be marked"} so they cannot be restored`);
    }

    // Show a few samples so the operator sees what they're forgetting.
    if (memN > 0) {
      const s = flat(await db.query(`SELECT VALUE text FROM memory WHERE ${memWhere} LIMIT 3`, binds));
      s.forEach((t) => console.log(`    mem: ${inert(t)}`));
    }
    if (conN > 0) {
      const s = flat(await db.query(`SELECT VALUE content FROM concept WHERE ${conWhere} LIMIT 3`, binds));
      s.forEach((t) => console.log(`    con: ${inert(t)}`));
    }

    if (!commit) {
      console.log(`\n(dry run — nothing changed. Re-run with --commit to soft-forget. Reverse later with --undo.)`);
    } else if (memN + conN + memHiddenN + conHiddenN === 0) {
      console.log(`\nNothing matched — nothing to do.`);
    } else {
      await db.query(`UPDATE memory SET archive_reason = $r WHERE ${memHiddenWhere}`, { ...binds, r: hiddenReason });
      await db.query(`UPDATE concept SET archive_reason = $r WHERE ${conHiddenWhere}`, { ...binds, r: hiddenReason });
      await db.query(`UPDATE memory SET status = 'archived', archived_at = time::now(), archive_reason = $r WHERE ${memWhere}`, { ...binds, r: reason });
      await db.query(`UPDATE concept SET superseded_at = time::now(), archive_reason = $r WHERE ${conWhere}`, { ...binds, r: reason });
      console.log(`\nSoft-forgot ${memN + conN} item(s)${memHiddenN + conHiddenN > 0 ? ` and marked ${memHiddenN + conHiddenN} already-hidden item(s)` : ""} — they no longer surface in retrieval. Reverse with: node scripts/forget.mjs --undo --commit`);
    }
  }
} catch (e) {
  console.error("forget failed:", e?.message ?? e);
  process.exitCode = 1;
} finally {
  await db.close();
}
