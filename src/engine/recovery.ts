/**
 * Graph recovery helpers — extracted from introspect.ts migrate handlers
 * (v0.7.26 backfill_project_id, v0.7.32 backfill_derived_from with v0.7.38
 * daemon path + v0.7.39 placeholder synthesis) into a reusable module.
 *
 * Use these when:
 *   - Importing data from another laqrumcode/laqrumbrain instance whose session
 *     metadata didn't fully migrate (X-close pattern, gateway purges).
 *   - After a schema change that renders previously-written rows orphan
 *     (the v0.7.23 derived_from schema mismatch was the canonical case).
 *   - Periodic maintenance — they're idempotent so safe to run on a cron.
 *
 * Each helper is pure + deterministic (no LLM calls, no embedding writes;
 * it only reads existing embeddings and writes RELATE/UPDATE statements).
 * The full-recovery orchestrator runs them in dependency order so a single
 * call brings any orphan-state graph to canonical structure.
 */

import type { SurrealStore } from "./surreal.js";
import { swallow, RECORD_ID_RE } from "./errors.js";
import { cosineSimilarity } from "./graph-context.js";

// ── Types ────────────────────────────────────────────────────────────

export interface ProjectIdRecoveryResult {
  tasks: { found: number; fixed: number };
  sessions: { found: number; fixed: number };
  concepts: { found: number; fixed: number };
  /** Gem concepts (create_knowledge_gems) via provenance.session_id. */
  gemConcepts: { found: number; fixed: number };
  memories: { found: number; fixed: number };
  reflections: { found: number; fixed: number };
  skills: { found: number; fixed: number };
  centroidAssigned: number;
  centroidScanned: number;
  globalsTagged: number;
}

export interface DerivedFromRecoveryResult {
  gemOrphans: number;
  gemEdgesCreated: number;
  missingArtifact: number;
  daemonOrphans: number;
  daemonEdgesResolved: number;
  daemonEdgesSynthesized: number;
  synthesizedPlaceholders: number;
  missingTask: number;
  relateFailed: number;
}

export interface FullRecoveryResult {
  projectId: ProjectIdRecoveryResult;
  derivedFrom: DerivedFromRecoveryResult;
}

// ── Internals ────────────────────────────────────────────────────────

const CENTROID_THRESHOLD = 0.5;

/**
 * A project value as the text every other writer stores, or "" when it is
 * not a project id. The database hands back what it holds: a record for a
 * traversal that ends in `project[0].id`, and for the rest whatever the
 * session or task row holds, which is text on a row the store wrote and a
 * record on a row this repair wrote before 0.9.4. (The same form is checked
 * by SurrealStore.projectOfSession and by orphanProject.)
 */
function projectIdText(value: unknown): string {
  const id = value == null ? "" : String(value);
  return /^project:[a-zA-Z0-9_]+$/.test(id) ? id : "";
}

/**
 * The repair's writes are made some time after the select that chose their
 * rows, and nothing holds a row in between: a hook or a tool call can give
 * it a project meanwhile. Each write therefore applies only to a row that
 * still has none, so a row is never re-pointed and a row that has a project
 * is never marked as belonging to all of them.
 *
 * The numbers the repair reports (fixed, centroidAssigned, globalsTagged)
 * count the writes it sent. A write that finds its row given a project in
 * the meantime changes nothing and is counted all the same.
 */
const STILL_WITHOUT_PROJECT = "WHERE project_id IS NONE";

/** A select that returns each row with the project found for it. */
async function backfillTable(
  store: SurrealStore,
  selectSql: string,
): Promise<{ found: number; fixed: number }> {
  return writeProjects(store, await store.queryFirst<{ id: unknown; project_id?: unknown }>(selectSql));
}

/** Gives each row the project found for it. */
async function writeProjects(
  store: SurrealStore,
  rows: Array<{ id: unknown; project_id?: unknown }>,
): Promise<{ found: number; fixed: number }> {
  let fixed = 0;
  for (const row of rows) {
    // Nothing found for the row (no session row of its conversation carries
    // a project): not an error, and not reported. Any value that is there
    // goes on to the check below, an empty one included.
    if (row.project_id == null) continue;
    const id = String(row.id);
    if (!RECORD_ID_RE.test(id)) continue;
    // Text, never the record the select returned. The project-scoped reads
    // compare project_id with text, and a row holding a record is matched by
    // none of them: until 0.9.4 the value was written as it came back, which
    // left a repaired row outside its own project's reads.
    const pid = projectIdText(row.project_id);
    if (!pid) {
      swallow.warn("recovery:backfillTable", new Error(`${id}: the value found for it is not a project id, no project written`));
      continue;
    }
    try {
      await store.queryExec(
        `UPDATE ${id} SET project_id = $pid ${STILL_WITHOUT_PROJECT}`,
        { pid },
      );
      fixed++;
    } catch (e) {
      // Surface row-level failures — full silence here meant a recovery
      // sweep could "find 100 / fix 0" and produce no clue why.
      swallow.warn("recovery:backfillTable", e);
    }
  }
  return { found: rows.length, fixed };
}

/**
 * The project of the session that wrote a row, for every session at once:
 * from what a row names its session by (the conversation's id, or a session
 * row's record id as text) to that session's project.
 *
 * A conversation has one session row per start and not every row carries a
 * project, so a key gets, of the rows it names that do carry one, the row
 * started most recently — the choice SurrealStore.projectOfSession makes for
 * a live session. Unlike that lookup this also knows a session by its record
 * id, and it does not check that the project still exists. The record id is
 * the text the JavaScript client makes of it (String(RecordId)). The
 * statement this replaces compared `<string>id`, the text the database
 * makes. The two are the same for a generated id and for a number, and
 * differ for an id that needs escaping (⟨ ⟩ against backticks), a UUID, an
 * array and an object. Session rows are created with generated ids. The
 * sessions are read once: a session row written while the repair runs is
 * not used. A value is kept
 * as stored; writeProjects writes it as text, and only when it is a project
 * id. (Until 0.9.4 whichever row came back first was taken, so a session
 * whose first row had no project had none of its rows repaired.)
 *
 * Read once and looked up in memory. Until 0.9.4 each of the four statements
 * that go by a row's session asked the database per row, in a subselect.
 * Measured on an install with 2,848 session rows, that took 30 to 90 ms a
 * row, so the statement for its 5,371 memories without a project could not
 * finish within the 60 seconds the store gives a query, and the repair
 * ended there. The read below took 0.06 s on that install.
 */
type SessionProjects = Map<string, unknown>;

async function readSessionProjects(store: SurrealStore): Promise<SessionProjects> {
  const rows = await store.queryFirst<{ id: unknown; kc_session_id?: unknown; project_id?: unknown }>(
    `SELECT id, kc_session_id, project_id, started_at FROM session
     WHERE project_id != NONE AND project_id != NULL
     ORDER BY started_at DESC`);
  const projects: SessionProjects = new Map();
  for (const row of rows) {
    // Newest first: the first row met for a key is the one that decides.
    for (const key of [row.kc_session_id, row.id == null ? null : String(row.id)]) {
      if (typeof key === "string" && key && !projects.has(key)) projects.set(key, row.project_id);
    }
  }
  return projects;
}

/** A select that returns each row with the session it names, as session_id:
 *  each row is given that session's project. A row that names its session by
 *  anything but text, or names one the map does not know, gets nothing. */
async function backfillFromSession(
  store: SurrealStore,
  sessionProjects: SessionProjects,
  selectSql: string,
): Promise<{ found: number; fixed: number }> {
  const rows = await store.queryFirst<{ id: unknown; session_id?: unknown }>(selectSql);
  return writeProjects(store, rows.map((row) => ({
    id: row.id,
    project_id: typeof row.session_id === "string" ? sessionProjects.get(row.session_id) : undefined,
  })));
}

/** Gem concepts and memories, each by the session that wrote it. */
async function backfillGemsAndMemories(
  store: SurrealStore,
  sessionProjects: SessionProjects,
): Promise<{ gemConcepts: { found: number; fixed: number }; memories: { found: number; fixed: number } }> {
  const gemConcepts = await backfillFromSession(store, sessionProjects,
    `SELECT id, provenance.session_id AS session_id
     FROM concept WHERE project_id IS NONE
       AND provenance.source_kind = 'gem' AND provenance.session_id IS NOT NONE`);
  // By the conversation's id or the session row's id, whichever the memory holds.
  const memories = await backfillFromSession(store, sessionProjects,
    `SELECT id, session_id
     FROM memory WHERE project_id IS NONE AND session_id IS NOT NONE`);
  return { gemConcepts, memories };
}

// ── Public helpers ───────────────────────────────────────────────────

/** Compute embedding centroid per project from concepts linked via
 *  project_id. Returns a Map keyed by project record id. Skips projects
 *  with zero embedded concepts.
 *
 *  A concept holds its project as text when the store wrote it, or this
 *  repair from 0.9.4 on, and as a record when this repair wrote it before
 *  that. A comparison matches one form only, so both are asked for. Until
 *  0.9.4 only the record was: a project was then known by the concepts an
 *  earlier step of the repair had written and by no other, and once that
 *  step wrote text, by none it wrote. */
export async function computeProjectCentroids(
  store: SurrealStore,
): Promise<Map<string, number[]>> {
  const centroids = new Map<string, number[]>();
  const projects = await store.queryFirst<{ id: string }>(`SELECT id FROM project`);
  for (const proj of projects) {
    const concepts = await store.queryFirst<{ embedding: number[] }>(
      `SELECT embedding FROM concept
       WHERE (project_id = $pid OR project_id = $pidText)
         AND embedding IS NOT NONE
         AND array::len(embedding) > 0
       LIMIT 100`,
      { pid: proj.id, pidText: String(proj.id) },
    );
    if (concepts.length === 0) continue;
    const dim = concepts[0].embedding.length;
    const centroid = new Array(dim).fill(0);
    for (const c of concepts) {
      for (let i = 0; i < dim; i++) centroid[i] += c.embedding[i];
    }
    for (let i = 0; i < dim; i++) centroid[i] /= concepts.length;
    centroids.set(String(proj.id), centroid);
  }
  return centroids;
}

/** Find the highest-similarity project for a given embedding. Returns
 *  null when no project meets the threshold (caller should fall through
 *  to scope='global' tagging or leave the row unscoped). */
export function findBestProjectMatch(
  embedding: number[],
  centroids: Map<string, number[]>,
  threshold = CENTROID_THRESHOLD,
): { projectId: string; similarity: number } | null {
  let bestPid = "";
  let bestSim = 0;
  for (const [pid, centroid] of centroids) {
    const sim = cosineSimilarity(embedding, centroid);
    if (sim > bestSim) { bestSim = sim; bestPid = pid; }
  }
  if (bestSim >= threshold && bestPid) {
    return { projectId: bestPid, similarity: bestSim };
  }
  return null;
}

/** Look up or create a placeholder task for a pre-substrate session_id.
 *  Used by `recoverDaemonOrphans` when a daemon-source orphan's session
 *  row doesn't exist (data imported from another instance). Idempotent
 *  via deterministic description naming. */
export async function synthesizePlaceholderTask(
  store: SurrealStore,
  kcSessionId: string,
): Promise<string | null> {
  const placeholderDesc = `[pre-substrate import] session ${kcSessionId}`;
  try {
    const existing = await store.queryFirst<{ id: string }>(
      `SELECT id FROM task WHERE description = $desc LIMIT 1`,
      { desc: placeholderDesc },
    );
    if (existing.length > 0) return String(existing[0].id);
    return await store.createTask(placeholderDesc);
  } catch (e) {
    swallow.warn("recovery:synthesizePlaceholderTask", e);
    return null;
  }
}

/** The session-based part of the project_id backfill, on its own: memories
 *  (session_id) and gem concepts (provenance.session_id) take the project of
 *  the session that wrote them. Gems and record_finding/supersede memories were
 *  written without a project (finding F2); this is the one place their project
 *  is unambiguous. Strictly additive — only rows whose project_id IS NONE are
 *  touched, nothing else is rewritten, and unlike recoverProjectIdRows it never
 *  runs the centroid guess or the scope='global' tagging. Idempotent. */
export async function backfillSessionScopedProjectIds(
  store: SurrealStore,
): Promise<{ gemConcepts: { found: number; fixed: number }; memories: { found: number; fixed: number } }> {
  return backfillGemsAndMemories(store, await readSessionProjects(store));
}

/** Recover project_id metadata across all knowledge tables. Runs the
 *  full backfill cascade: traversal → centroid assignment → scope=global
 *  tagging for unrecoverable rows. Idempotent. */
export async function recoverProjectIdRows(
  store: SurrealStore,
): Promise<ProjectIdRecoveryResult> {
  // 1. Tasks via task_part_of edge
  const tasks = await backfillTable(store,
    `SELECT id, ->task_part_of->project[0].id AS project_id
     FROM task WHERE project_id IS NONE
       AND ->task_part_of->project[0] IS NOT NONE`);

  // 2. Sessions via session_task→task→task_part_of chain
  const sessions = await backfillTable(store,
    `SELECT id, ->session_task->task->task_part_of->project[0].id AS project_id
     FROM session WHERE project_id IS NONE
       AND ->session_task->task->task_part_of->project[0] IS NOT NONE`);

  // 3. Concepts via relevant_to edge
  const concepts = await backfillTable(store,
    `SELECT id, ->relevant_to->project[0].id AS project_id
     FROM concept WHERE project_id IS NONE
       AND ->relevant_to->project[0] IS NOT NONE`);

  // The sessions' projects, read here: after step 2, which gives session
  // rows theirs, and once for the four statements below that go by a row's
  // session.
  const sessionProjects = await readSessionProjects(store);

  // 3b + 4. Gem concepts and memories via their writing session's project.
  const { gemConcepts, memories } = await backfillGemsAndMemories(store, sessionProjects);

  // 5. Reflections (same shape as memories)
  const reflections = await backfillFromSession(store, sessionProjects,
    `SELECT id, session_id
     FROM reflection WHERE project_id IS NONE AND session_id IS NOT NONE`);

  // 6. Skills via skill_from_task→task OR session traversal
  const skillsViaTask = await backfillTable(store,
    `SELECT id, ->skill_from_task->task[0].project_id AS project_id
     FROM skill WHERE project_id IS NONE
       AND ->skill_from_task->task[0] IS NOT NONE`);
  const skillsViaSession = await backfillFromSession(store, sessionProjects,
    `SELECT id, session_id
     FROM skill WHERE project_id IS NONE AND session_id IS NOT NONE`);

  // 7. Centroid-based assignment for remaining orphans
  let centroidAssigned = 0;
  let centroidScanned = 0;
  try {
    const centroids = await computeProjectCentroids(store);
    if (centroids.size > 0) {
      for (const table of ["memory", "reflection", "skill"]) {
        const orphans = await store.queryFirst<{ id: string; embedding: number[] }>(
          `SELECT id, embedding FROM type::table($t)
           WHERE project_id IS NONE
             AND embedding IS NOT NONE
             AND array::len(embedding) > 0`,
          { t: table },
        );
        centroidScanned += orphans.length;
        for (const row of orphans) {
          const match = findBestProjectMatch(row.embedding, centroids);
          if (match) {
            const rid = String(row.id);
            if (!RECORD_ID_RE.test(rid)) continue;
            try {
              await store.queryExec(
                `UPDATE ${rid} SET project_id = $pid, scope = NONE ${STILL_WITHOUT_PROJECT}`,
                { pid: match.projectId },
              );
              centroidAssigned++;
            } catch (e) { swallow.warn("recovery:centroidAssign", e); }
          }
        }
      }
    }
  } catch (e) { swallow.warn("recovery:centroid", e); }

  // 8. scope='global' fallback for genuinely cross-project rows
  let globalsTagged = 0;
  for (const table of ["memory", "reflection", "skill"]) {
    try {
      const rows = await store.queryFirst<{ id: string }>(
        `SELECT id FROM type::table($t) WHERE project_id IS NONE AND (scope IS NONE OR scope != 'global')`,
        { t: table },
      );
      for (const row of rows) {
        const rid = String(row.id);
        if (!RECORD_ID_RE.test(rid)) continue;
        try {
          await store.queryExec(`UPDATE ${rid} SET scope = 'global' ${STILL_WITHOUT_PROJECT}`);
          globalsTagged++;
        } catch (e) { swallow.warn("recovery:globalTag", e); }
      }
    } catch (e) { swallow.warn("recovery:globalsTableScan", e); }
  }

  return {
    tasks, sessions, concepts, gemConcepts, memories, reflections,
    skills: {
      found: skillsViaTask.found + skillsViaSession.found,
      fixed: skillsViaTask.fixed + skillsViaSession.fixed,
    },
    centroidAssigned, centroidScanned, globalsTagged,
  };
}

/** Recover derived_from edges on orphaned concepts. Handles:
 *  - gem-source orphans (pre-v0.7.23 schema mismatch): match concept.source
 *    "gem:<X>" to artifact.path "<X>" and RELATE.
 *  - daemon-source orphans (taskId-empty extractions): traverse session
 *    to task, RELATE. Of the conversation's session rows that have a
 *    task, the one started most recently decides.
 *  - daemon-source orphans whose conversation has no session row with a
 *    task (or no session row at all): synthesize a placeholder task and
 *    RELATE. */
export async function recoverDaemonOrphans(
  store: SurrealStore,
): Promise<DerivedFromRecoveryResult> {
  // ── Path 1: gem-source orphans ──
  const gemOrphans = await store.queryFirst<{ id: string; source: string }>(
    `SELECT id, source FROM concept
     WHERE source IS NOT NONE
       AND string::starts_with(source, 'gem:')
       AND array::len(->derived_from->?) = 0`,
  );
  let gemEdgesCreated = 0;
  let missingArtifact = 0;
  let relateFailed = 0;
  for (const o of gemOrphans) {
    const path = String(o.source).slice(4);
    const artifacts = await store.queryFirst<{ id: string }>(
      `SELECT id FROM artifact WHERE path = $path LIMIT 1`,
      { path },
    );
    if (artifacts.length === 0) { missingArtifact++; continue; }
    try {
      await store.relate(String(o.id), "derived_from", String(artifacts[0].id));
      gemEdgesCreated++;
    } catch (e) {
      swallow.warn("recovery:gemRelate", e);
      relateFailed++;
    }
  }

  // ── Path 2 + 3: daemon-source orphans (resolve or synthesize) ──
  const daemonOrphans = await store.queryFirst<{ id: string; source: string }>(
    `SELECT id, source FROM concept
     WHERE source IS NOT NONE
       AND string::starts_with(source, 'daemon:')
       AND array::len(->derived_from->?) = 0`,
  );
  let daemonEdgesResolved = 0;
  let daemonEdgesSynthesized = 0;
  let missingTask = 0;
  let synthesizedPlaceholders = 0;
  const placeholderCache = new Map<string, string>();

  for (const o of daemonOrphans) {
    const sid = String(o.source).slice(7);
    // A conversation has one session row per start, and a row has a task
    // only when its start gave it one. Until 0.9.4 this took whichever row
    // came back first, and made a placeholder task for a conversation whose
    // first row had none although another had one.
    const taskRows = await store.queryFirst<{ task_id: string }>(
      `SELECT (->session_task->task[0].id) AS task_id, started_at
       FROM session WHERE kc_session_id = $sid AND ->session_task->task[0] IS NOT NONE
       ORDER BY started_at DESC LIMIT 1`,
      { sid },
    );
    let taskId = taskRows[0]?.task_id;
    let isSynthesized = false;

    if (!taskId) {
      const cached = placeholderCache.get(sid);
      if (cached) {
        taskId = cached;
        isSynthesized = true;
      } else {
        const synth = await synthesizePlaceholderTask(store, sid);
        if (!synth) { missingTask++; continue; }
        taskId = synth;
        // Track only if it was newly created (existing-task lookup
        // doesn't increment). Approximated via cache absence — first
        // sight of a sid that wasn't in cache means we just created
        // OR found an existing placeholder. To distinguish, we'd need
        // to check pre/post; for the reported count we accept either
        // as "synthesized in this run."
        placeholderCache.set(sid, taskId);
        synthesizedPlaceholders++;
        isSynthesized = true;
      }
    }
    try {
      await store.relate(String(o.id), "derived_from", String(taskId));
      if (isSynthesized) daemonEdgesSynthesized++;
      else daemonEdgesResolved++;
    } catch (e) {
      swallow.warn("recovery:daemonRelate", e);
      relateFailed++;
    }
  }

  return {
    gemOrphans: gemOrphans.length,
    gemEdgesCreated,
    missingArtifact,
    daemonOrphans: daemonOrphans.length,
    daemonEdgesResolved,
    daemonEdgesSynthesized,
    synthesizedPlaceholders,
    missingTask,
    relateFailed,
  };
}

/** Top-level orchestrator: runs both recovery passes in the right order.
 *  Useful for periodic maintenance or post-import cleanup. */
export async function runFullRecovery(
  store: SurrealStore,
): Promise<FullRecoveryResult> {
  const projectId = await recoverProjectIdRows(store);
  const derivedFrom = await recoverDaemonOrphans(store);
  return { projectId, derivedFrom };
}
