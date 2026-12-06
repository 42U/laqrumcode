/**
 * The daemon's graceful exit, within its watchdog's deadline.
 *
 * The watchdog (daemon/index.ts) ends the process WATCHDOG_MS after the exit
 * begins, without closing the store. Everything before the store's close
 * therefore shares one budget: the deadline less what the closes and the
 * frees after them need (closeReserveMs). Until 0.9.4 only the wait for the
 * registered work was measured against it: stopping a running extractor
 * (three seconds and more) and draining the RPCs in flight (five seconds) came
 * first and could use the whole budget, a client that never closed its side
 * of the socket held the RPC server's close until the watchdog fired, and the
 * registered work then got no time at all.
 *
 * Now, once the shutdown has begun (the sessions' ends stop waiting for their
 * turn writes) and the hooks are no longer taken, the extractor is stopped,
 * the RPCs in flight are drained and the registered work (the hooks in
 * flight, the turn writes and session ends under way, Stop's retrieval
 * evaluation) is waited for, all three at once and all within the same
 * budget. Then the stores are closed.
 *
 * The single-process server (mcp-server.ts, the emergency-rollback entry
 * point) exits through the same steps within the same watchdog
 * (runSingleProcessExit). Until 0.9.4 it had no watchdog, closed its hook API
 * before the shutdown began, and did not stop a running extractor.
 */
import { log } from "../engine/log.js";
import { errorMessage } from "../engine/errors.js";


export interface GracefulExitSteps {
  /** A shutdown has begun (GlobalPluginState.beginShutdown). */
  beginShutdown(): void;
  /** Take no more hooks (the hook API and the UI). First, so that no hook
   *  starts work that the closes would cut off. */
  stopHooks(): Promise<void>;
  /** End a running extractor's process tree: SIGTERM now, SIGKILL once
   *  graceMs has passed. */
  stopExtractor(graceMs: number): Promise<void>;
  /** Close the RPC server: take no more connections, wait for the RPCs in
   *  flight, then end the client sockets, all within timeoutMs. */
  closeRpc(timeoutMs: number): Promise<void>;
  /** Wait for the work registered with the daemon, timeoutMs at most. */
  drainTasks(timeoutMs: number): Promise<void>;
  /** Close the stores, then free the embedding model. */
  closeStores(): Promise<void>;
}

export interface GracefulExitBudget {
  /** When the watchdog ends the process (epoch ms). */
  deadline: number;
  /** Kept for closeStores and what the daemon does after it. */
  closeReserveMs: number;
  /** The most a running extractor gets between SIGTERM and SIGKILL. */
  extractorGraceMs: number;
  /** The clock, for tests. */
  now?: () => number;
}

/** `p`, or nothing once `ms` has passed: a step that does not keep its own
 *  bound is left behind, not waited for. Never rejects. */
async function within(p: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      p.then(() => undefined, () => undefined),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, Math.max(0, ms)); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Run the graceful exit's steps in order, each within what the budget has
 *  left (see the module comment). Resolves once the stores are closed. */
export async function runGracefulExit(steps: GracefulExitSteps, budget: GracefulExitBudget): Promise<void> {
  const now = budget.now ?? Date.now;
  const left = () => Math.max(0, budget.deadline - now() - budget.closeReserveMs);
  // A step that fails does not stop the exit: what the caller does once it
  // resolves (the database let go, the pid file removed, the exit itself)
  // would otherwise not be done.
  try { steps.beginShutdown(); } catch (e) { log.warn(`[graceful-exit] beginShutdown: ${errorMessage(e)}`); }
  await within(Promise.resolve().then(() => steps.stopHooks()), left());
  const drainMs = left();
  await within(Promise.allSettled([
    Promise.resolve().then(() => steps.stopExtractor(Math.min(budget.extractorGraceMs, drainMs))),
    Promise.resolve().then(() => steps.closeRpc(drainMs)),
    Promise.resolve().then(() => steps.drainTasks(drainMs)),
  ]), drainMs);
  try { await steps.closeStores(); } catch (e) { log.warn(`[graceful-exit] closeStores: ${errorMessage(e)}`); }
}

/** What the single-process server's exit works with (mcp-server.ts). */
export interface SingleProcessExit {
  /** The server's state, or null when it never finished starting. */
  state: {
    beginShutdown(): void;
    awaitPendingTasks(timeoutMs: number): Promise<void>;
    shutdown(): Promise<void>;
  } | null;
  /** The managed database's supervisor starts no child from now on
   *  (bootstrap.ts standDownSurrealSupervisor). */
  standDownSupervisor(): void;
  /** Take no more hooks (stopHttpApi). */
  stopHooks(): Promise<void>;
  /** End a running extractor (stopDrainScheduler). */
  stopExtractor(graceMs: number): Promise<void>;
  /** Let go of the managed database, last (shutdownManagedSurreal). */
  releaseDatabase(): void;
  /** Called by the watchdog, with 1, if the exit is not done by then. */
  exit(code: number): void;
  /** When the watchdog fires, from the exit's start (ms). */
  watchdogMs: number;
  closeReserveMs: number;
  extractorGraceMs: number;
}

/** The single-process server's exit: the daemon's steps (runGracefulExit),
 *  within a watchdog that ends the process if they are not done in time. It
 *  has no RPC server (Claude Code talks to it on stdio). Resolves once the
 *  stores are closed and the database let go; the caller then exits. */
export async function runSingleProcessExit(x: SingleProcessExit): Promise<void> {
  const watchdog = setTimeout(() => {
    log.error(`[mcp-server] shutdown exceeded ${Math.round(x.watchdogMs / 1000)}s: forcing exit`);
    x.exit(1);
  }, x.watchdogMs);
  watchdog.unref?.();
  try {
    const { state } = x;
    await runGracefulExit({
      beginShutdown: () => { try { state?.beginShutdown(); } finally { x.standDownSupervisor(); } },
      stopHooks: () => x.stopHooks(),
      stopExtractor: (graceMs) => x.stopExtractor(graceMs),
      closeRpc: async () => { /* none */ },
      drainTasks: (timeoutMs) => (state ? state.awaitPendingTasks(timeoutMs) : Promise.resolve()),
      closeStores: async () => { await state?.shutdown(); },
    }, {
      deadline: Date.now() + x.watchdogMs,
      closeReserveMs: x.closeReserveMs,
      extractorGraceMs: x.extractorGraceMs,
    });
    try { x.releaseDatabase(); } catch (e) { log.warn(`[mcp-server] releaseDatabase: ${errorMessage(e)}`); }
  } finally {
    clearTimeout(watchdog);
  }
}
