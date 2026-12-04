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
/** A session row's project_id as a project record id string, or "" when the
 *  row has none or holds anything else (the column is not typed). */
export declare function orphanProject(value: unknown): string;
/**
 * A session that is still running says so with every prompt and every Stop.
 * If the cleanup of another session's start closed its row in the meantime,
 * open the row again. Never throws; callers do not wait for it.
 */
export declare function reopenRowTakenByCleanup(store: SurrealStore, rowId: string, where: string): Promise<void>;
/**
 * @param runningRows current rows of the sessions the caller knows to be
 *   running (GlobalPluginState.runningSessionRowIds); never taken.
 */
export declare function runDeferredCleanup(store: SurrealStore, runningRows?: readonly string[]): Promise<number>;
