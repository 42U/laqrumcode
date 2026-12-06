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
/** Run the graceful exit's steps in order, each within what the budget has
 *  left (see the module comment). Resolves once the stores are closed. */
export declare function runGracefulExit(steps: GracefulExitSteps, budget: GracefulExitBudget): Promise<void>;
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
export declare function runSingleProcessExit(x: SingleProcessExit): Promise<void>;
