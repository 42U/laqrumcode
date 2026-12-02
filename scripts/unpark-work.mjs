#!/usr/bin/env node
/**
 * laqrumcode unpark-work — operator tool for PARKED pending_work items.
 *
 * An item is parked after it was handed to an extractor 3 times without a
 * commit (the extractor crashed, refused, or hit the auto-drain runtime cap):
 * something about the item itself keeps failing, so it is set aside instead
 * of burning quota forever. memory_health and `introspect status` warn while
 * parked items exist. Deliberately NOT an MCP tool: a background extractor
 * reading untrusted transcripts must never be able to requeue work.
 *
 * Nothing is ever DELETEd.
 *
 *   node scripts/unpark-work.mjs                         # list parked items
 *   node scripts/unpark-work.mjs --requeue [--id <id>]   # preview a requeue
 *   node scripts/unpark-work.mjs --requeue --commit      # put them back in the queue (attempts, refunds and
 *                                                        # rejects reset; requeued_at restarts the 7-day purge clock)
 *   node scripts/unpark-work.mjs --dismiss --commit      # archive them (kept, active=false, never retried)
 *
 * --id limits the action to one item (pending_work:<id> or the bare <id>).
 * A requeue is skipped for an item whose session already has the same kind of
 * work waiting (the queue allows one pending item per session and work type).
 *
 * Env: SURREAL_URL/USER/PASS/NS/DB (same resolution as the other scripts).
 */
import { Surreal } from "surrealdb";
import { resolveScriptCred, resolveScriptUrl } from "./surreal-cred.mjs";

const URL = resolveScriptUrl(); // explicit SURREAL_URL, or the default only when its listener is ours/root's
const { user: USER, pass: PASS } = resolveScriptCred();
const NS = process.env.SURREAL_NS || "laqrum";
const DB = process.env.SURREAL_DB || "memory";
/** Must match src/engine/work-queue.ts PARKED_WORK_JOB. */
const PARKED_WORK_JOB = "pendingWorkParked";

const argv = process.argv.slice(2);
const has = (n) => argv.includes(n);
const val = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };

function usage(msg) {
  if (msg) console.error(`unpark-work: ${msg}\n`);
  console.error(`Usage:
  node scripts/unpark-work.mjs                              list parked pending_work items
  node scripts/unpark-work.mjs --requeue [--id <id>] [--commit]   return them to the queue (attempts reset)
  node scripts/unpark-work.mjs --dismiss [--id <id>] [--commit]   archive them (kept, never retried)

  (no --commit = DRY RUN. Nothing is ever DELETEd.)`);
  process.exit(msg ? 1 : 0);
}

if (has("--help") || has("-h")) usage();
const requeue = has("--requeue");
const dismiss = has("--dismiss");
const commit = has("--commit");
if (requeue && dismiss) usage("specify at most one of --requeue, --dismiss");
let id = val("--id");
if (has("--id") && !id) usage("--id needs a value");
if (id !== undefined) {
  if (!id.includes(":")) id = `pending_work:${id}`;
  // Interpolated as a record id below — accept only the shape the daemon writes.
  if (!/^pending_work:[A-Za-z0-9_]+$/.test(id)) usage(`not a pending_work id: ${id}`);
}

const PARKED = `status = 'parked' AND (active = true OR active IS NONE)`;
const where = id ? `${PARKED} AND id = ${id}` : PARKED;

const db = new Surreal();
// Credentials go to connect() so a websocket reconnect re-authenticates
// (a bare signin left the session anonymous after a reconnect).
await db.connect(URL, { authentication: { username: USER, password: PASS } });
await db.use({ namespace: NS, database: DB });

const rowsOf = (r) => (Array.isArray(r) ? r[r.length - 1] ?? [] : []);
const str = (v) => (v === undefined || v === null ? "-" : String(v));

try {
  const rows = rowsOf(await db.query(
    `SELECT id, work_type, session_id, attempts, parked_at, parked_reason, created_at FROM pending_work WHERE ${where} ORDER BY parked_at ASC`,
  ));
  if (rows.length === 0) {
    console.log(id ? `No parked item ${id}.` : "No parked pending_work items.");
  } else {
    console.log(`${rows.length} parked pending_work item(s):`);
    for (const r of rows) {
      console.log(`  ${str(r.id)}  ${str(r.work_type)}  session=${str(r.session_id)}  attempts=${str(r.attempts)}  parked_at=${str(r.parked_at)}`);
      if (r.parked_reason) console.log(`      reason: ${String(r.parked_reason).slice(0, 200).replace(/\s+/g, " ")}`);
    }
  }

  if ((requeue || dismiss) && rows.length > 0) {
    if (!commit) {
      console.log(`\n(dry run — nothing changed. Re-run with --commit to ${requeue ? "requeue" : "dismiss"} ${rows.length} item(s).)`);
    } else {
      let done = 0;
      let skipped = 0;
      for (const r of rows) {
        const rid = String(r.id);
        if (!/^pending_work:[A-Za-z0-9_]+$/.test(rid)) { skipped++; continue; }
        if (dismiss) {
          await db.query(
            `UPDATE ${rid} SET active = false, archived_at = time::now(), archived_status = 'parked', archive_reason = 'parked_dismissed' WHERE ${PARKED}`,
          );
          done++;
          continue;
        }
        // One active pending item per (session, work_type): if one is already
        // waiting, requeueing this would collide on the queue's UNIQUE index.
        const sibling = rowsOf(await db.query(
          `SELECT id FROM pending_work WHERE session_id = $sid AND work_type = $wt AND status = 'pending' AND (active = true OR active IS NONE) LIMIT 1`,
          { sid: r.session_id, wt: r.work_type },
        ));
        if (sibling.length > 0) {
          console.log(`  skip ${rid}: ${str(sibling[0].id)} (same session and work type) is already queued`);
          skipped++;
          continue;
        }
        await db.query(
          `UPDATE ${rid} SET status = 'pending', attempts = 0, refunds = NONE, validation_rejects = NONE, parked_at = NONE, parked_reason = NONE, drain_session = NONE, processing_started_at = NONE, requeued_at = time::now() WHERE ${PARKED}`,
        );
        done++;
      }
      console.log(`\n${requeue ? "Requeued" : "Dismissed"} ${done} item(s)${skipped ? `, skipped ${skipped}` : ""}.`);
      // Clear memory_health's RED once nothing is left parked.
      const left = rowsOf(await db.query(`SELECT count() AS n FROM pending_work WHERE ${PARKED} GROUP ALL`));
      if ((left[0]?.n ?? 0) === 0) {
        await db.query(`CREATE maintenance_runs CONTENT $data`, {
          data: { job: PARKED_WORK_JOB, status: "ok", rows_affected: done, duration_ms: 0 },
        });
        console.log("No parked items remain.");
      }
    }
  }
} catch (e) {
  console.error("unpark-work failed:", e?.message ?? e);
  process.exitCode = 1;
} finally {
  await db.close();
}
