#!/usr/bin/env node
/**
 * laqrumcode rollback-soul-v2 — undo scripts/migrate-soul-v2.mjs.
 *
 *   node scripts/rollback-soul-v2.mjs            # DRY RUN: what would be restored
 *   node scripts/rollback-soul-v2.mjs --commit   # restore the legacy rows, mark the soul legacy again
 *
 * --commit:
 *   1. reactivates exactly the legacy tier-0 rows the migration snapshot
 *      (soul_history:legacy_original) recorded, and only those that were
 *      archived by the migration (archive_reason soul_moved_to_self_knowledge_v2);
 *   2. sets the soul back to format 1, migration_state 'rolled_back' and an
 *      idle consolidation, so the daemon renders the legacy rows again and no
 *      <self_knowledge> block; a queued consolidation completes empty.
 *
 * The v2 body, its entries and soul_history are KEPT (nothing is deleted),
 * but they are NOT the starting point of a later migration: running
 * migrate-soul-v2.mjs --commit again starts a new migration from the legacy
 * soul (the snapshot, re-taken with --resnapshot if the legacy data changed
 * meanwhile). Before it resets the v2 fields it pins the current v2 body,
 * entries and staged entry in a pinned soul_history row (kind
 * 'pre_remigration'), so they stay readable and restorable, and `version`
 * keeps increasing. The new consolidation is built from the legacy text only;
 * v2 observations made since the first migration are not carried over
 * automatically. The legacy fields were never modified, so older code reading
 * them finds them as they were. With the code itself reverted, step 1 is all
 * the old code needs; step 2 is harmless to it (the v2 fields are optional
 * and ignored).
 *
 * Verification counts only the rows the migration archived (archive_reason
 * soul_moved_to_self_knowledge_v2): a snapshotted row the owner deactivated
 * for another reason stays as the owner left it and is reported, not
 * counted as a failure.
 *
 * Exit codes: 0 ok (including "nothing to do"), 1 usage, 2 endpoint refused,
 * 3 verification failed.
 *
 * Env: SURREAL_URL/USER/PASS/NS/DB (same resolution as the other scripts).
 */
import { Surreal } from "surrealdb";
import { resolveScriptCred, resolveScriptUrl } from "./surreal-cred.mjs";

/** Must match src/engine/soul-v2.ts. */
const SNAPSHOT_ID = "soul_history:legacy_original";
const ARCHIVE_REASON = "soul_moved_to_self_knowledge_v2";

const argv = process.argv.slice(2);
for (const a of argv) {
  if (!["--commit", "--help", "-h"].includes(a)) {
    console.error(`rollback-soul-v2: unknown argument: ${a}\n\nUsage: node scripts/rollback-soul-v2.mjs [--commit]   (no --commit = DRY RUN)`);
    process.exit(1);
  }
}
if (argv.includes("--help") || argv.includes("-h")) {
  console.error("Usage: node scripts/rollback-soul-v2.mjs [--commit]   (no --commit = DRY RUN; nothing is ever deleted)");
  process.exit(0);
}
const COMMIT = argv.includes("--commit");

const URL = resolveScriptUrl(); // explicit SURREAL_URL, or the default only when its listener is ours/root's
const { user: USER, pass: PASS } = resolveScriptCred();
const NS = process.env.SURREAL_NS || "laqrum";
const DB = process.env.SURREAL_DB || "memory";

const rowsOf = (r) => (Array.isArray(r) ? r[r.length - 1] ?? [] : []);

async function main() {
  const db = new Surreal();
  // Credentials go to connect() so a websocket reconnect re-authenticates
  // (a bare signin left the session anonymous after a reconnect).
  await db.connect(URL, { authentication: { username: USER, password: PASS } });
  await db.use({ namespace: NS, database: DB });
  try {
    const soul = rowsOf(await db.query(`SELECT format, migration_state, version, body FROM soul:laqrumbrain`))[0];
    if (!soul) { console.log("No soul exists (soul:laqrumbrain is absent). Nothing to roll back."); return; }
    const snap = rowsOf(await db.query(`SELECT legacy_core_memory_ids FROM ${SNAPSHOT_ID}`))[0];
    if (!snap) {
      console.log(`No migration snapshot (${SNAPSHOT_ID}): the soul was never migrated by migrate-soul-v2.mjs. Nothing to roll back.`);
      return;
    }
    const ids = (Array.isArray(snap.legacy_core_memory_ids) ? snap.legacy_core_memory_ids.map(String) : [])
      .filter((id) => /^core_memory:[A-Za-z0-9_]+$/.test(id));
    const archived = ids.length === 0 ? [] : rowsOf(await db.query(
      `SELECT id FROM core_memory WHERE id IN [${ids.join(", ")}] AND active = false AND archive_reason = $r`,
      { r: ARCHIVE_REASON },
    ));
    const alreadyActive = ids.length === 0 ? 0 : Number(rowsOf(await db.query(
      `SELECT count() AS c FROM core_memory WHERE id IN [${ids.join(", ")}] AND (active = true OR active IS NONE) GROUP ALL`,
    ))[0]?.c ?? 0);
    console.log(`Soul: format ${soul.format ?? 1}, migration ${soul.migration_state ?? "not started"}, version ${soul.version ?? 0}${typeof soul.body === "string" ? `, v2 body ${soul.body.length} chars (kept)` : ""}`);
    console.log(`Snapshot names ${ids.length} legacy tier-0 row(s): ${archived.length} archived by the migration (would be restored), ${alreadyActive} still active.`);
    if (soul.migration_state === "rolled_back" && archived.length === 0) {
      console.log("Already rolled back. Nothing to do.");
      return;
    }
    if (!COMMIT) {
      console.log("Would set the soul to format 1, migration_state 'rolled_back' (legacy rows render again; no <self_knowledge>).");
      console.log("\n(dry run — nothing changed. Re-run with --commit to roll back.)");
      return;
    }
    if (archived.length > 0) {
      await db.query(
        `UPDATE core_memory SET active = true, archived_at = NONE, archive_reason = NONE
           WHERE id IN [${archived.map((r) => String(r.id)).join(", ")}] AND archive_reason = $r`,
        { r: ARCHIVE_REASON },
      );
    }
    await db.query(
      `UPDATE soul:laqrumbrain SET format = 1, migration_state = 'rolled_back',
         consolidation = { state: 'idle', mode: 'migration', failures: 0 }`,
    );
    // Review finding 10: verify against the rows WE restored. Comparing with
    // every snapshot id failed (exit 3) after a correct rollback whenever the
    // owner had deactivated a snapshotted row for a reason of their own.
    const restoredIds = archived.map((r) => String(r.id));
    const restoredActive = restoredIds.length === 0 ? 0 : Number(rowsOf(await db.query(
      `SELECT count() AS c FROM core_memory WHERE id IN [${restoredIds.join(", ")}] AND active = true GROUP ALL`,
    ))[0]?.c ?? 0);
    const nowActive = ids.length === 0 ? 0 : Number(rowsOf(await db.query(
      `SELECT count() AS c FROM core_memory WHERE id IN [${ids.join(", ")}] AND (active = true OR active IS NONE) GROUP ALL`,
    ))[0]?.c ?? 0);
    const stillOurs = ids.length === 0 ? 0 : Number(rowsOf(await db.query(
      `SELECT count() AS c FROM core_memory WHERE id IN [${ids.join(", ")}] AND archive_reason = $r GROUP ALL`,
      { r: ARCHIVE_REASON },
    ))[0]?.c ?? 0);
    const after = rowsOf(await db.query(`SELECT format, migration_state FROM soul:laqrumbrain`))[0];
    if (restoredActive !== restoredIds.length || stillOurs !== 0 || after?.migration_state !== "rolled_back") {
      console.error(`VERIFY FAILED: ${restoredActive}/${restoredIds.length} restored row(s) active, ${stillOurs} still archived by the migration, migration_state ${after?.migration_state}. Inspect with node scripts/migrate-soul-v2.mjs --status.`);
      process.exit(3);
    }
    const other = ids.length - nowActive;
    console.log(`Rolled back: ${restoredIds.length} legacy row(s) restored (${nowActive}/${ids.length} snapshotted rows active); the legacy soul renders again from the next prompt.`);
    if (other > 0) console.log(`${other} snapshotted row(s) are inactive for a reason other than the migration (left as they were).`);
  } finally {
    await db.close();
  }
}

main().catch((e) => {
  console.error(`rollback-soul-v2 failed: ${e?.message ?? e}`);
  process.exit(1);
});
