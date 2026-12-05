/**
 * Deferred Cleanup — queue work for orphaned sessions.
 *
 * When the process dies abruptly (Ctrl+C×2, terminal X-button, WSL pause),
 * SessionEnd never fires. On every SessionStart, this module finds orphaned
 * sessions (started but never marked cleanup_completed), queues the same
 * pending_work items SessionEnd would have queued, and marks them ended.
 *
 * No LLM calls — all intelligence runs through Claude subagents via pending_work.
 *
 * A session start runs this while other sessions are still running, and a row
 * that is not marked cleaned up is not by that an orphan. Until 0.9.4 every
 * such row older than two minutes was taken, the current row of each running
 * session included; that session's own end then found its row claimed and
 * queued nothing. Now:
 *   - a row is left alone while its session shows signs of running
 *     (GlobalPluginState.runningSessionRowIds, SurrealStore.getOrphanedSessions);
 *   - one taken all the same is given back: its session's next prompt or Stop
 *     opens it again (reopenRowTakenByCleanup below), and its own end takes
 *     the claim over (SurrealStore.claimSessionForCleanup);
 *   - a conversation that already has an extraction waiting gets no second
 *     one, and the row's claim is kept. Until 0.9.4 the write was sent,
 *     refused by the queue's unique index, and the claim given back, at every
 *     session start for as long as the first one waited;
 *   - a claim that was never finished (the daemon exited between the claim
 *     and the queue writes) is taken again, by this cleanup, a quarter of an
 *     hour later (SurrealStore.claimSessionForCleanup).
 *
 * Concurrency: the atomic `claimSessionForCleanup(id)` UPDATE is the sole
 * arbiter for "who handles this orphan" — the prior per-process Symbol-keyed
 * Set was misleading (didn't survive daemon restart, and lost races against
 * SessionEnd in the same process). The DB claim is now authoritative.
 */
import type { SurrealStore } from "./surreal.js";
import { hasSoul } from "./soul.js";
import { ensureSoulConsolidationQueued } from "./soul-v2.js";
import { isUniqueViolation, settledLater, swallow } from "./errors.js";
import { log } from "./log.js";
import { SESSION_RUNNING_GRACE_MS } from "./state.js";

const ORPHAN_LIMIT = 20;

/** A session row's project_id as a project record id string, or "" when the
 *  row has none or holds anything else (the column is not typed). */
export function orphanProject(value: unknown): string {
  const id = value == null ? "" : String(value);
  return /^project:[a-zA-Z0-9_]+$/.test(id) ? id : "";
}

/**
 * A session that is still running says so with every prompt and every Stop.
 * If the cleanup of another session's start closed its row in the meantime,
 * open the row again. Never throws; callers do not wait for it.
 */
export async function reopenRowTakenByCleanup(store: SurrealStore, rowId: string, where: string): Promise<void> {
  try {
    if (await store.reopenSessionTakenByCleanup(rowId)) {
      log.info(`[deferred] ${where}: ${rowId} was closed by another session's start while its session was running; reopened`);
    }
  } catch (e) {
    swallow(`${where}:reopenRow`, e);
  }
}

/**
 * @param runningRows current rows of the sessions the caller knows to be
 *   running (GlobalPluginState.runningSessionRowIds); never taken.
 */
export async function runDeferredCleanup(
  store: SurrealStore,
  runningRows: readonly string[] = [],
): Promise<number> {
  if (!store.isAvailable()) return 0;

  // A staged soul entry waits on a consolidation: re-enqueue one when it is
  // due and none is waiting (a failed item whose backoff has passed, or one
  // lost to the 7-day purge). Runs at every session start, orphans or not.
  await ensureSoulConsolidationQueued(store).catch(e => swallow.warn("deferredCleanup:soulConsolidate", e));

  let orphans;
  try {
    orphans = await store.getOrphanedSessions(ORPHAN_LIMIT, runningRows, SESSION_RUNNING_GRACE_MS);
  } catch (e) {
    swallow.warn("deferredCleanup:fetch", e);
    return 0;
  }
  if (orphans.length === 0) return 0;

  let queued = 0;

  const soulExists = await hasSoul(store).catch(() => false);

  for (const session of orphans) {
    // Atomic claim — only one worker (any process, any handler) wins per
    // session. If another worker already claimed it, skip silently.
    const sessionIdStr = String(session.id);
    let won = false;
    try {
      won = await store.claimSessionForCleanup(sessionIdStr, "deferred");
    } catch (e) {
      swallow.warn("deferredCleanup:claim", e);
      continue;
    }
    if (!won) continue;

    try {
      const kcSid = session.kc_session_id ?? "";
      // The turns its conversation stored since its last extraction was
      // queued, of every role. Until 0.9.4 every turn it had ever stored: a
      // row the conversation left behind (it compacted or was resumed) after
      // that extraction had the turns it read queued again, with nothing new.
      // A count that fails gives the claim back (the catch below), for a
      // later session start to take the row again. Until 0.9.4 it counted as
      // no turns, and the row was closed with nothing queued for it.
      const turnCount = kcSid ? Number(await store.countTurnsSinceLastExtraction(kcSid)) || 0 : 0;
      // The project the session row records. SessionEnd stamps the session's
      // project on the extraction it queues; until 0.9.4 this path did not, so
      // everything extracted from an unfinished session row (which is every
      // row a long conversation leaves behind when it compacts or resumes) was
      // stored without a project, and its handoff note was dropped
      // (commitHandoffNote writes none without one). Omitted, never null or
      // empty, when the row has none or the value is not a project id.
      const rowProject = orphanProject(session.project_id);

      const ops: Promise<unknown>[] = [];
      // Each write is read at the allSettled below, after reads that take
      // time. settledLater keeps one that is refused in the meantime (the
      // unique index refuses a second pending item of a kind for one
      // conversation) from being reported as an unhandled rejection.
      const queue = (data: Record<string, unknown>) => {
        ops.push(
          settledLater(store.queryExec(`CREATE pending_work CONTENT $data`, { data })),
        );
      };

      // Coalesced extraction — mirrors SessionEnd's coalesced approach.
      // If we don't have a kc_session_id (older row), skip to unconditional pair.
      //
      // An extraction reads its conversation's turns when it is fetched, not
      // when it is queued, so one already waiting covers this row too: no
      // second one is written, and the claim is kept.
      const wantsExtraction = !!kcSid && turnCount >= 2;
      const covered = wantsExtraction && await store.hasPendingWorkFor(kcSid, "coalesced_extraction");
      if (wantsExtraction && !covered) {
        queue({
          work_type: "coalesced_extraction",
          session_id: kcSid,
          surreal_session_id: sessionIdStr,
          ...(rowProject ? { project_id: rowProject } : {}),
          payload: {
            turn_count: turnCount,
            include_handoff: true,
            include_reflection: turnCount >= 3,
            source: "deferred_cleanup",
          },
          priority: 1,
        });
      }
      // Graduation pair — dedup-gated (2026-06-18) exactly like session-end.
      // Both builders run GLOBAL eligibility queries, so ONE pending row of
      // each type drains ALL eligible work; enqueuing one per orphan piled up
      // self-completing empties that inflated the DRAIN-NOW banner. Skip when a
      // pending+active row of that type already exists (any session) — a stuck
      // processing row is recovered by the 10-min stale-recovery, so this can't
      // starve graduation. Eligibility itself is NOT checked here: this
      // session's chains/reflections are produced by the LATER extraction
      // drain, so the builders self-complete at drain time if nothing's ready.
      const soulWt = soulExists ? "soul_evolve" : "soul_generate";
      if (!(await store.hasPendingWorkOfType("causal_graduate"))) {
        queue({ work_type: "causal_graduate", session_id: kcSid || sessionIdStr, priority: 7 });
      }
      if (!(await store.hasPendingWorkOfType(soulWt))) {
        // Soul work runs only in the opus soul lane; 0 orders it first there.
        queue({ work_type: soulWt, session_id: kcSid || sessionIdStr, priority: 0 });
      }

      // Surface CREATE failures (e.g. UNIQUE-index rejection from a duplicate
      // work_type+session_id) so we can roll back the claim and let next boot
      // retry. Promise.allSettled would silently swallow them.
      const results = await Promise.allSettled(ops);
      const failures = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
      // A write the queue's unique index refuses is one whose item is already
      // waiting (it was written between the check above and this write):
      // that is covered, not failed, and is no warning.
      const failed = failures.filter(f => !isUniqueViolation(f.reason));
      for (const f of failed) swallow.warn("deferred:queue", f.reason);
      // Every write failed for a reason of its own: the claim is wrongly
      // held, so give it back and let a later session start try again. One
      // that landed, or one refused as a duplicate, keeps it. (Until 0.9.4 a
      // refusal counted as a failure: a row whose conversation had an item
      // waiting was claimed and released at every session start.)
      if (results.length > 0 && failed.length === results.length) {
        await store.releaseSessionClaim(sessionIdStr, "deferred").catch(e => swallow("deferred:release", e));
        log.info(`[deferred] all ${ops.length} CREATEs failed for ${sessionIdStr}; released claim`);
        continue;
      }

      // Claim already set cleanup_completed = true + ended_at; no separate
      // markSessionEnded call needed (it would just be a redundant UPDATE).
      const landed = results.length - failures.length;
      log.info(`[deferred] queued ${landed}/${ops.length} items for orphan ${sessionIdStr} (turns=${turnCount}${covered ? ", an extraction is already waiting" : ""})`);
      queued += landed;
      // Clear the cleanup_claim_token now that the work is queued. The token
      // is only useful between claim and completion; leaving it on the row
      // makes every successful cleanup add a UUID-sized field that never gets
      // reused, accumulating per-session forever. clearSessionClaim leaves
      // cleanup_completed = true so the session stays "done" — we just drop
      // the token. Silent swallow.warn on failure: a leftover token doesn't
      // break correctness, just leaves a stale field.
      // Retry-once with 1s backoff: clearSessionClaim is a non-critical
      // UPDATE (leftover token is just a stale field, not a correctness
      // bug) but a transient SurrealDB hiccup shouldn't leak the token
      // permanently. One quick retry catches most network/lock blips;
      // swallow.warn only after both attempts fail.
      await store.clearSessionClaim(sessionIdStr, "deferred").catch(async (e1) => {
        await new Promise(r => setTimeout(r, 1000));
        await store.clearSessionClaim(sessionIdStr, "deferred").catch(e2 => {
          // swallow.warn does String(err) for non-Error → "[object Object]".
          // Build a synthetic Error so both attempts surface in the warn line.
          const combined = new Error(
            `first=${e1 instanceof Error ? e1.message : String(e1)} | retry=${e2 instanceof Error ? e2.message : String(e2)}`,
          );
          swallow.warn("deferred:clearSessionClaim", combined);
        });
      });
    } catch (e) {
      swallow.warn("deferredCleanup:session", e);
      // Unexpected error post-claim — release so we retry next boot.
      await store.releaseSessionClaim(sessionIdStr, "deferred").catch(rel => swallow("deferred:release", rel));
    }
  }

  return queued;
}
