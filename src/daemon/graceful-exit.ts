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
 */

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
  steps.beginShutdown();
  await within(Promise.resolve().then(() => steps.stopHooks()), left());
  const drainMs = left();
  await within(Promise.allSettled([
    Promise.resolve().then(() => steps.stopExtractor(Math.min(budget.extractorGraceMs, drainMs))),
    Promise.resolve().then(() => steps.closeRpc(drainMs)),
    Promise.resolve().then(() => steps.drainTasks(drainMs)),
  ]), drainMs);
  await steps.closeStores();
}
