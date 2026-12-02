#!/usr/bin/env node
/**
 * laqrumcode migrate-soul-v2 — move the legacy soul (working_style /
 * self_observations / earned_values lists rendered as tier-0 rows, ~74K chars
 * on a mature install) to the v2 self-knowledge document (one body of at most
 * 10,000 chars in its own non-binding <self_knowledge> block).
 *
 * Deliberately an operator step, never automatic: nothing changes until this
 * runs with --commit, and until the migration completes the legacy soul keeps
 * rendering exactly as before.
 *
 *   node scripts/migrate-soul-v2.mjs                  # DRY RUN: what would be snapshotted (counts, chars)
 *   node scripts/migrate-soul-v2.mjs --commit         # snapshot + verify, mark, enqueue the consolidation
 *   node scripts/migrate-soul-v2.mjs --status         # where the migration / soul stands
 *   node scripts/migrate-soul-v2.mjs --retry [--commit]   # restart a stalled consolidation (failures reset)
 *   node scripts/migrate-soul-v2.mjs --commit --resnapshot  # legacy data changed since an earlier snapshot:
 *                                                       # keep the old snapshot under a new id, take a new one
 *
 * --commit performs:
 *   1. SNAPSHOT  the untouched legacy fields of soul:laqrumbrain and the
 *      active tier-0 soul/persona rows go into soul_history:legacy_original
 *      (fixed id, pinned, never pruned) as canonical JSON plus the exact text
 *      that was being injected, with a sha256 — and a sha256 of each row's
 *      text. The row is read back and the checksums recomputed; on any
 *      mismatch the script stops before step 3.
 *   2. (archive) NOT done here. The legacy tier-0 rows named in the snapshot
 *      are archived by the daemon in the same transaction that commits the
 *      consolidated body, so readers switch from the legacy rows to
 *      <self_knowledge> in one step (no window without a soul). That commit
 *      is REFUSED if any snapshotted row's text changed (or the row vanished)
 *      after the snapshot: nothing is archived, the legacy soul stays live and
 *      migration_state becomes 'snapshot_stale' (--status and memory_health
 *      say so); re-run with --commit --resnapshot.
 *   3. MARK      format=2, migration_state='pending', a pending migration
 *      consolidation; enqueue soul_consolidate. Auto-drain hands it to an opus
 *      extractor, whose result is validated (never truncated) and committed.
 *      A RE-migration (after rollback-soul-v2.mjs, or after a refusal) first
 *      pins the current v2 body, entries and staged entry into a pinned
 *      soul_history row (kind 'pre_remigration'), then restarts the
 *      consolidation from the legacy text; `version` only ever increases, so
 *      soul_history versions never collide.
 *
 * Nothing is ever deleted; the legacy fields are never modified. Roll back
 * with scripts/rollback-soul-v2.mjs.
 *
 * Exit codes: 0 ok (including "nothing to do"), 1 usage, 2 endpoint refused,
 * 3 snapshot verification failed, 4 unexpected soul state.
 *
 * Env: SURREAL_URL/USER/PASS/NS/DB (same resolution as the other scripts).
 */
import { createHash } from "node:crypto";
import { Surreal } from "surrealdb";
import { resolveScriptCred, resolveScriptUrl } from "./surreal-cred.mjs";

/** Must match src/engine/soul-v2.ts. */
const SNAPSHOT_ID = "soul_history:legacy_original";
const SOUL_CATEGORIES = ["soul", "persona"];
const SOUL_WORK_SESSION = "soul";

const argv = process.argv.slice(2);
const has = (n) => argv.includes(n);
const KNOWN = new Set(["--commit", "--status", "--retry", "--resnapshot", "--help", "-h"]);
for (const a of argv) {
  if (!KNOWN.has(a)) usage(`unknown argument: ${a}`);
}

function usage(msg) {
  if (msg) console.error(`migrate-soul-v2: ${msg}\n`);
  console.error(`Usage:
  node scripts/migrate-soul-v2.mjs                       dry run (counts and character totals only)
  node scripts/migrate-soul-v2.mjs --commit              snapshot + verify, mark, enqueue the consolidation
  node scripts/migrate-soul-v2.mjs --status              show the soul / migration state
  node scripts/migrate-soul-v2.mjs --retry [--commit]    restart a stalled soul consolidation
  add --resnapshot to --commit only when told to (legacy data changed after an earlier snapshot)`);
  process.exit(msg ? 1 : 0);
}
if (has("--help") || has("-h")) usage();

const COMMIT = has("--commit");
const URL = resolveScriptUrl(); // explicit SURREAL_URL, or the default only when its listener is ours/root's
const { user: USER, pass: PASS } = resolveScriptCred();
const NS = process.env.SURREAL_NS || "laqrum";
const DB = process.env.SURREAL_DB || "memory";

const rowsOf = (r) => (Array.isArray(r) ? r[r.length - 1] ?? [] : []);
const n = (x) => Number(x).toLocaleString("en-US");

/** Deterministic JSON: sorted keys, SDK values (datetimes, record ids) as
 *  their string form. The checksum is over exactly these strings. */
function canon(v) {
  if (v === null || v === undefined) return null;
  if (Array.isArray(v)) return v.map(canon);
  if (v instanceof Date) return v.toISOString();
  if (typeof v === "object") {
    const proto = Object.getPrototypeOf(v);
    if (proto !== Object.prototype && proto !== null) return String(v);
    const out = {};
    for (const k of Object.keys(v).sort()) if (v[k] !== undefined) out[k] = canon(v[k]);
    return out;
  }
  return v;
}

function sha256(s) {
  return createHash("sha256").update(s, "utf8").digest("hex");
}

/** The checksum over the three stored strings. */
function snapshotChecksum(legacyJson, coreJson, render) {
  return sha256(`${legacyJson}\n${coreJson}\n${render}`);
}

/** The legacy content. updated_at is deliberately not part of it: every v2
 *  write bumps it, so including it would make a re-migration after a rollback
 *  look like changed legacy data when nothing in the soul changed. */
const LEGACY_FIELDS = ["agent_id", "working_style", "emotional_dimensions", "self_observations", "earned_values", "revisions", "created_at"];

/** The legacy soul as it was injected: the active tier-0 soul/persona rows,
 *  highest priority first (that is the order tier 0 rendered them in). With
 *  no rows, the same text the old seeding derived from the fields. */
function legacyRender(soul, rows) {
  if (rows.length > 0) {
    return [...rows]
      .sort((a, b) => (Number(b.priority ?? 50) - Number(a.priority ?? 50)) || String(a.id).localeCompare(String(b.id)))
      .map((r) => `[${r.category}] ${r.text}`)
      .join("\n");
  }
  const lines = [];
  const ws = Array.isArray(soul.working_style) ? soul.working_style : [];
  const so = Array.isArray(soul.self_observations) ? soul.self_observations : [];
  const ev = Array.isArray(soul.earned_values) ? soul.earned_values : [];
  if (ws.length) lines.push("Working style: " + ws.join("; "));
  if (so.length) lines.push("Self-observations: " + so.join("; "));
  if (ev.length) lines.push("Earned values: " + ev.map((v) => (v && v.grounded_in ? `${v.value} (learned from: ${v.grounded_in})` : String(v?.value ?? v))).join("; "));
  return lines.join("\n");
}

async function readLegacy(db) {
  const soulRows = rowsOf(await db.query(`SELECT ${LEGACY_FIELDS.join(", ")}, updated_at, format, migration_state, version, consolidation FROM soul:laqrumbrain`));
  const soul = soulRows[0] ?? null;
  const rows = rowsOf(await db.query(
    `SELECT id, text, category, priority, tier FROM core_memory
       WHERE category IN $cats AND tier = 0 AND (active = true OR active IS NONE)`,
    { cats: SOUL_CATEGORIES },
  )).map((r) => ({ id: String(r.id), text: String(r.text ?? ""), category: String(r.category ?? ""), priority: Number(r.priority ?? 50), tier: Number(r.tier ?? 0) }))
    .sort((a, b) => a.id.localeCompare(b.id));
  return { soul, rows };
}

function buildSnapshot(soul, rows) {
  const legacy = {};
  for (const f of LEGACY_FIELDS) legacy[f] = soul[f];
  const legacyJson = JSON.stringify(canon(legacy));
  const coreJson = JSON.stringify(canon(rows));
  const render = legacyRender(soul, rows);
  // Per-row text checksums: the daemon refuses the migration commit when one
  // no longer matches (src/engine/soul-v2.ts checkLegacySnapshot).
  const rowShas = rows.map((r) => ({ id: r.id, sha256: sha256(r.text) }));
  return { legacyJson, coreJson, render, ids: rows.map((r) => r.id), rowShas, sha: snapshotChecksum(legacyJson, coreJson, render) };
}

const shasEqual = (a, b) => JSON.stringify(Array.isArray(a) ? a.map((x) => ({ id: String(x?.id), sha256: String(x?.sha256) })) : null) === JSON.stringify(b);

function describeLegacy(soul, rows, render) {
  const arr = (f) => (Array.isArray(soul[f]) ? soul[f] : []);
  const chars = (f) => JSON.stringify(canon(arr(f))).length;
  console.log("Legacy soul (soul:laqrumbrain, never modified):");
  for (const f of ["working_style", "self_observations", "earned_values", "emotional_dimensions", "revisions"]) {
    console.log(`  ${f.padEnd(22)} ${String(arr(f).length).padStart(4)} entries  ${n(chars(f)).padStart(9)} chars (as JSON)`);
  }
  const byCat = {};
  for (const r of rows) byCat[r.category] = (byCat[r.category] ?? 0) + 1;
  const rowChars = rows.reduce((s, r) => s + r.text.length, 0);
  console.log(`Active tier-0 soul rows: ${rows.length} (${Object.entries(byCat).sort(([a], [b]) => a.localeCompare(b)).map(([c, k]) => `${c} ${k}`).join(", ") || "none"}), ${n(rowChars)} chars`);
  console.log(`Text being injected today (consolidation input): ${n(render.length)} chars`);
}

async function enqueueConsolidation(db) {
  const waiting = rowsOf(await db.query(
    `SELECT id FROM pending_work WHERE work_type = 'soul_consolidate' AND status = 'pending' AND (active = true OR active IS NONE) LIMIT 1`,
  ));
  if (waiting.length > 0) return false;
  await db.query(`CREATE pending_work CONTENT $d`, {
    d: { work_type: "soul_consolidate", session_id: SOUL_WORK_SESSION, priority: 0, payload: { mode: "migration" } },
  });
  return true;
}

/** Step 1: write (or re-verify) the snapshot, then read it back and check. */
async function snapshot(db, snap) {
  const existing = rowsOf(await db.query(`SELECT legacy_json, legacy_core_memory_json, legacy_core_memory_shas, legacy_render, sha256 FROM ${SNAPSHOT_ID}`))[0];
  if (existing) {
    const same = existing.legacy_json === snap.legacyJson && existing.legacy_core_memory_json === snap.coreJson &&
      existing.legacy_render === snap.render && existing.sha256 === snap.sha;
    if (!same) {
      if (!has("--resnapshot")) {
        console.error(`ABORT: ${SNAPSHOT_ID} exists but no longer matches the live legacy soul (it changed since that snapshot, e.g. after a rollback and older code). Nothing was changed.`);
        console.error("If that is expected, re-run with --commit --resnapshot: the old snapshot is kept under a new id and a new one is taken.");
        process.exit(3);
      }
      const keep = `soul_history:legacy_original_${new Date().toISOString().replace(/[^0-9]/g, "").slice(0, 14)}`;
      await db.query(`CREATE ${keep} CONTENT (SELECT * OMIT id FROM ONLY ${SNAPSHOT_ID})`);
      const copied = rowsOf(await db.query(`SELECT sha256 FROM ${keep}`))[0];
      if (!copied || copied.sha256 !== existing.sha256) {
        console.error(`ABORT: could not preserve the previous snapshot as ${keep}. Nothing else was changed.`);
        process.exit(3);
      }
      console.log(`Previous snapshot preserved as ${keep}.`);
      await db.query(`UPDATE ${SNAPSHOT_ID} SET legacy_json = $lj, legacy_core_memory_json = $cj, legacy_core_memory_ids = $ids, legacy_core_memory_shas = $shas, legacy_render = $r, sha256 = $sha, chars = $chars, created_at = time::now()`, {
        lj: snap.legacyJson, cj: snap.coreJson, ids: snap.ids, shas: snap.rowShas, r: snap.render, sha: snap.sha, chars: snap.render.length,
      });
    } else {
      console.log(`Snapshot ${SNAPSHOT_ID} already present and identical to the live legacy soul.`);
      // A snapshot taken before per-row checksums were stored gets them now
      // (derived from the identical, verified row texts).
      if (!shasEqual(existing.legacy_core_memory_shas, snap.rowShas)) {
        await db.query(`UPDATE ${SNAPSHOT_ID} SET legacy_core_memory_shas = $shas`, { shas: snap.rowShas });
      }
    }
  } else {
    await db.query(`CREATE ${SNAPSHOT_ID} CONTENT $d`, {
      d: {
        kind: "legacy_original", pinned: true,
        legacy_json: snap.legacyJson, legacy_core_memory_json: snap.coreJson, legacy_core_memory_ids: snap.ids,
        legacy_core_memory_shas: snap.rowShas, legacy_render: snap.render, sha256: snap.sha, chars: snap.render.length,
      },
    });
  }
  // Read back and verify: what is stored must hash to what was computed from
  // the live data, field by field.
  const back = rowsOf(await db.query(`SELECT legacy_json, legacy_core_memory_json, legacy_core_memory_ids, legacy_core_memory_shas, legacy_render, sha256, pinned FROM ${SNAPSHOT_ID}`))[0];
  const recomputed = back ? snapshotChecksum(String(back.legacy_json ?? ""), String(back.legacy_core_memory_json ?? ""), String(back.legacy_render ?? "")) : "";
  const idsOk = back && Array.isArray(back.legacy_core_memory_ids) && JSON.stringify(back.legacy_core_memory_ids.map(String)) === JSON.stringify(snap.ids);
  const shasOk = back && shasEqual(back.legacy_core_memory_shas, snap.rowShas);
  if (!back || recomputed !== snap.sha || back.sha256 !== snap.sha || !idsOk || !shasOk || back.pinned !== true) {
    console.error(`ABORT: snapshot verification failed (stored checksum ${back?.sha256 ?? "missing"}, recomputed ${recomputed || "n/a"}, expected ${snap.sha}). Nothing beyond the snapshot row was changed; the legacy soul is untouched and still live.`);
    process.exit(3);
  }
  console.log(`Snapshot verified: sha256 ${snap.sha.slice(0, 16)}…, ${n(snap.render.length)} chars of injected text, ${snap.ids.length} legacy row id(s) recorded.`);
}

async function status(db) {
  const { soul, rows } = await readLegacy(db);
  if (!soul) { console.log("No soul exists yet (soul:laqrumbrain is absent). Nothing to migrate."); return; }
  const full = rowsOf(await db.query(`SELECT format, migration_state, version, body, entries, overflow, consolidation FROM soul:laqrumbrain`))[0] ?? {};
  console.log(`Soul: format ${full.format ?? 1}${full.format === 2 ? " (v2)" : " (legacy)"}, migration ${full.migration_state ?? "not started"}, version ${full.version ?? 0}`);
  if (typeof full.body === "string") console.log(`  body ${n(full.body.length)} chars, ${Array.isArray(full.entries) ? full.entries.length : 0} recent observation(s)${full.overflow ? ", 1 entry staged" : ""}`);
  if (full.consolidation) {
    const c = full.consolidation;
    console.log(`  consolidation: ${c.state} (${c.mode ?? "normal"}), failures ${c.failures ?? 0}${c.next_attempt_after ? `, next after ${c.next_attempt_after}` : ""}${c.last_error ? `, last error: ${String(c.last_error).slice(0, 160)}` : ""}`);
  }
  console.log(`  active tier-0 soul/persona rows: ${rows.length}`);
  if (full.migration_state === "snapshot_stale") {
    console.log("  MIGRATION REFUSED: a legacy soul row changed (or vanished) after the snapshot, so its content was never consolidated.");
    console.log("  Nothing was archived; the legacy soul is still the live one. To migrate, run: node scripts/migrate-soul-v2.mjs --commit --resnapshot");
  }
  const snap = rowsOf(await db.query(`SELECT legacy_json, legacy_core_memory_json, legacy_core_memory_ids, legacy_core_memory_shas, legacy_render, sha256 FROM ${SNAPSHOT_ID}`))[0];
  if (snap) {
    const ok = snapshotChecksum(String(snap.legacy_json ?? ""), String(snap.legacy_core_memory_json ?? ""), String(snap.legacy_render ?? "")) === snap.sha256;
    const ids = Array.isArray(snap.legacy_core_memory_ids) ? snap.legacy_core_memory_ids.map(String) : [];
    let archived = 0;
    const valid = ids.filter((id) => /^core_memory:[A-Za-z0-9_]+$/.test(id));
    if (valid.length) {
      archived = Number(rowsOf(await db.query(`SELECT count() AS c FROM core_memory WHERE id IN [${valid.join(", ")}] AND active = false AND archive_reason = 'soul_moved_to_self_knowledge_v2' GROUP ALL`))[0]?.c ?? 0);
    }
    console.log(`  snapshot ${SNAPSHOT_ID}: checksum ${ok ? "OK" : "MISMATCH"}, ${n(String(snap.legacy_render ?? "").length)} chars, ${ids.length} row id(s), ${archived} of them archived`);
    // Per-row drift since the snapshot (what the daemon's commit checks).
    const drift = await snapshotDrift(db, snap, valid);
    if (drift.changed.length || drift.missing.length) {
      console.log(`  STALE: ${drift.changed.length} snapshotted row(s) changed and ${drift.missing.length} missing since the snapshot — the migration commit will be refused. Run --commit --resnapshot.`);
      for (const id of [...drift.changed, ...drift.missing].slice(0, 10)) console.log(`    ${id}`);
    }
    if (drift.unsnapshotted.length) {
      console.log(`  ${drift.unsnapshotted.length} active soul/persona row(s) not in the snapshot (created after it): they stay active but are hidden once the v2 soul is live.`);
      for (const id of drift.unsnapshotted.slice(0, 10)) console.log(`    ${id}`);
    }
  } else {
    console.log("  no migration snapshot");
  }
  const items = rowsOf(await db.query(`SELECT status, count() AS c FROM pending_work WHERE work_type = 'soul_consolidate' AND (active = true OR active IS NONE) GROUP BY status`));
  if (items.length) console.log(`  soul_consolidate items: ${items.map((r) => `${r.status} ${r.c}`).join(", ")}`);
}

/** The snapshot's rows compared with the store now — the same check the
 *  daemon runs before archiving (src/engine/soul-v2.ts checkLegacySnapshot). */
async function snapshotDrift(db, snap, ids) {
  const shas = new Map();
  if (Array.isArray(snap.legacy_core_memory_shas)) {
    for (const r of snap.legacy_core_memory_shas) if (r && r.id) shas.set(String(r.id), String(r.sha256));
  } else {
    try { for (const r of JSON.parse(String(snap.legacy_core_memory_json ?? "[]"))) if (r && r.id) shas.set(String(r.id), sha256(String(r.text ?? ""))); } catch { /* none */ }
  }
  const current = ids.length ? rowsOf(await db.query(`SELECT id, text, category FROM core_memory WHERE id IN [${ids.join(", ")}]`)) : [];
  const byId = new Map(current.map((r) => [String(r.id), r]));
  const changed = [];
  const missing = [];
  for (const id of ids) {
    const r = byId.get(id);
    if (!r) missing.push(id);
    else if (sha256(String(r.text ?? "")) !== shas.get(id) || !SOUL_CATEGORIES.includes(String(r.category ?? ""))) changed.push(id);
  }
  const extra = rowsOf(await db.query(
    `SELECT id FROM core_memory WHERE category IN $cats AND (active = true OR active IS NONE)${ids.length ? ` AND id NOT IN [${ids.join(", ")}]` : ""}`,
    { cats: SOUL_CATEGORIES },
  )).map((r) => String(r.id));
  return { changed, missing, unsnapshotted: extra };
}

/** Before a re-migration resets the v2 state: pin the current body, entries
 *  and staged entry into a pinned soul_history row, read it back, verify. */
async function pinBeforeRemigration(db) {
  const cur = rowsOf(await db.query(`SELECT version, body, entries, overflow FROM soul:laqrumbrain`))[0] ?? {};
  const entries = Array.isArray(cur.entries) ? cur.entries : [];
  const hasBody = typeof cur.body === "string" && cur.body.length > 0;
  if (!hasBody && entries.length === 0 && !cur.overflow) return;
  const body = hasBody ? cur.body : "";
  const entriesJson = JSON.stringify(canon({ entries, overflow: cur.overflow ?? null }));
  const sha = sha256(`${body}\n${entriesJson}`);
  const version = Number(cur.version ?? 0);
  const already = rowsOf(await db.query(
    `SELECT id FROM soul_history WHERE kind = 'pre_remigration' AND version = $v AND sha256 = $sha LIMIT 1`, { v: version, sha },
  ));
  if (already.length === 0) {
    await db.query(`CREATE soul_history CONTENT $d`, {
      d: { kind: "pre_remigration", pinned: true, version, text: body, chars: body.length, entries_json: entriesJson, sha256: sha },
    });
  }
  const back = rowsOf(await db.query(
    `SELECT text, entries_json, pinned FROM soul_history WHERE kind = 'pre_remigration' AND version = $v AND sha256 = $sha LIMIT 1`, { v: version, sha },
  ))[0];
  if (!back || back.pinned !== true || sha256(`${String(back.text ?? "")}\n${String(back.entries_json ?? "")}`) !== sha) {
    console.error("ABORT: could not pin the current v2 soul before re-migrating. Nothing was changed.");
    process.exit(3);
  }
  console.log(`Current v2 soul pinned in soul_history (kind pre_remigration, version ${version}): body ${n(body.length)} chars, ${entries.length} recent observation(s)${cur.overflow ? ", 1 staged entry" : ""}.`);
}

async function retry(db) {
  const s = rowsOf(await db.query(`SELECT format, migration_state, consolidation FROM soul:laqrumbrain`))[0];
  if (!s || s.consolidation?.state !== "pending") { console.log("No soul consolidation is pending; nothing to retry."); return; }
  console.log(`Pending consolidation (${s.consolidation.mode ?? "normal"}), failures ${s.consolidation.failures ?? 0}${s.consolidation.last_error ? `, last error: ${String(s.consolidation.last_error).slice(0, 200)}` : ""}.`);
  if (!COMMIT) { console.log("(dry run — re-run with --retry --commit to reset its failures and enqueue it again.)"); return; }
  await db.query(`UPDATE soul:laqrumbrain SET consolidation.failures = 0, consolidation.next_attempt_after = NONE, consolidation.last_error = NONE WHERE consolidation.state = 'pending'`);
  const queued = await enqueueConsolidation(db);
  console.log(`Failures reset${queued ? "; soul_consolidate enqueued" : "; a soul_consolidate item is already waiting"}. Auto-drain runs it in an opus extractor.`);
}

async function migrate(db) {
  const { soul, rows } = await readLegacy(db);
  if (!soul) { console.log("No soul exists yet (soul:laqrumbrain is absent). Nothing to migrate — a new soul is created in the v2 format."); return; }
  const state = soul.migration_state ?? null;
  if (soul.format === 2 && state === "done") { console.log("The soul is already migrated (format 2, migration done). Nothing to do."); return; }
  if (state !== null && state !== "pending" && state !== "rolled_back" && state !== "snapshot_stale") {
    console.error(`ABORT: unexpected migration_state '${state}'.`);
    process.exit(4);
  }
  const snap = buildSnapshot(soul, rows);
  describeLegacy(soul, rows, snap.render);
  if (!snap.render.trim()) {
    console.error("ABORT: the legacy soul has no text to consolidate (no soul rows and empty lists). Nothing was changed.");
    process.exit(4);
  }
  if (!COMMIT) {
    console.log(`\nWould snapshot into ${SNAPSHOT_ID}: the legacy fields above + ${rows.length} tier-0 row(s) + ${n(snap.render.length)} chars of injected text, checksum-verified on read-back.`);
    console.log(`Would archive those ${rows.length} row(s) (archive_reason=soul_moved_to_self_knowledge_v2) — only when the consolidated body is committed, in the same transaction.`);
    console.log("Would mark the soul format=2, migration_state=pending and enqueue one soul_consolidate (opus, target 7,000–8,500 chars, hard cap 10,000).");
    if (state === "pending") console.log("(The migration was already committed earlier and is waiting for its consolidation; --commit would only re-verify and re-enqueue.)");
    if (state === "rolled_back" || state === "snapshot_stale") {
      console.log("Re-migration: would first pin the current v2 body and entries in soul_history (kind pre_remigration); the new consolidation starts from the legacy text, and version keeps increasing.");
    }
    console.log("\n(dry run — nothing changed. Re-run with --commit to start the migration.)");
    return;
  }
  await snapshot(db, snap);
  if (state !== "pending") {
    // Review finding 3: a re-migration used to reset version to 0 and clear
    // the entries, silently dropping every v2 observation and restarting the
    // version numbers (colliding soul_history versions). Pin first; never
    // lower the version (a re-mark bumps it, which also invalidates any
    // consolidation fetched before).
    if (state !== null) await pinBeforeRemigration(db);
    const cur = Number(soul.version ?? 0);
    const next = state === null ? cur : cur + 1;
    const marked = rowsOf(await db.query(
      `UPDATE soul:laqrumbrain SET format = 2, migration_state = 'pending', version = $next, entries = [], overflow = NONE,
         consolidation = { state: 'pending', mode: 'migration', failures: 0 }, experience_watermark = updated_at
       WHERE (migration_state IS NONE OR migration_state = 'rolled_back' OR migration_state = 'snapshot_stale')
         AND (version ?? 0) = $cur RETURN AFTER`,
      { cur, next },
    ));
    if (marked.length === 0) {
      console.error("ABORT: the soul changed state while the snapshot was being taken; nothing was marked. Re-run --status.");
      process.exit(4);
    }
    console.log("Soul marked: format 2, migration pending (the legacy rows stay live until the consolidated body commits).");
  } else {
    console.log("Migration already marked pending.");
  }
  const queued = await enqueueConsolidation(db);
  console.log(queued ? "soul_consolidate enqueued (priority 0, opus lane)." : "A soul_consolidate item is already waiting.");
  console.log("\nNext: auto-drain hands the consolidation to an opus extractor (it starts even below the queue threshold).");
  console.log("Watch it with: node scripts/migrate-soul-v2.mjs --status   (and memory_health / introspect status)");
  console.log("Before a long unattended run, read the committed body against the 'omitted' list in soul_history.");
}

async function main() {
  const db = new Surreal();
  // Credentials go to connect() so a websocket reconnect re-authenticates
  // (a bare signin left the session anonymous after a reconnect).
  await db.connect(URL, { authentication: { username: USER, password: PASS } });
  await db.use({ namespace: NS, database: DB });
  try {
    if (has("--status")) await status(db);
    else if (has("--retry")) await retry(db);
    else await migrate(db);
  } finally {
    await db.close();
  }
}

main().catch((e) => {
  console.error(`migrate-soul-v2 failed: ${e?.message ?? e}`);
  process.exit(1);
});
