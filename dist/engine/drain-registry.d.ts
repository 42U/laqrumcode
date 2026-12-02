/**
 * Registry of the background-extraction (auto-drain) sessions this daemon
 * launched, and the one work item each is bound to.
 *
 * Trust domain = the work item. A drain child reads one stored transcript —
 * untrusted text — under bypassPermissions, so it must not be able to see or
 * steer any other item. The scheduler (daemon/auto-drain.ts) claims the item
 * daemon-side, registers the UUID it writes into the child's
 * LAQRUMCODE_SESSION_ID, binds it to that item, and only then spawns the
 * child. The MCP handlers consult this registry:
 *
 *   - fetch_pending_work from a registered session returns ONLY its bound item,
 *     and only while the row is still that session's claim (a repeated fetch
 *     gets the same item again, charged once); once committed it is "done".
 *   - commit_work_results from a registered session is refused for any other
 *     work id.
 *   - a registered session may call only those two tools (daemon-side, in
 *     addition to the relay's own LAQ-SEC-015 scope).
 *   - a session that says it is a drain session (relay tag) but that this
 *     daemon did not register — a child outliving a daemon restart, a relay
 *     started by hand — is refused everything (fail closed).
 *
 * In-memory on purpose: a daemon restart forgets every binding, which makes
 * any surviving child "unregistered" and therefore refused; its claimed row is
 * recovered by stale recovery with the normal attempt accounting.
 */
export type DrainModel = "opus" | "haiku";
export interface DrainBinding {
    sessionId: string;
    /** The model the child was launched with (`--model`). Recorded so work
     *  types that must only ever reach a specific model can check it. */
    model: DrainModel;
    /** The pending_work id the session is bound to; null until claimed. */
    workId: string | null;
    /** The payload built at claim time. Kept until the session is unregistered
     *  so a fetch whose response was lost (the relay retries once after a
     *  transient IPC error) gets the SAME item again instead of "done". One
     *  ~70k-char string per live session; drains run one session at a time. */
    payload: Record<string, unknown> | null;
    /** True once a fetch has returned the payload (commits are refused before). */
    served: boolean;
    /** The attempt charge for this session's one serve, shared by concurrent
     *  fetches so an item is charged at most once per launch. null until the
     *  first fetch; reset to null when the charge itself errored. */
    charge: Promise<boolean> | null;
    /** True once the attempt was actually charged on the row (the auto-drain
     *  refunds exactly that charge when the run failed for reasons outside the
     *  item: API or transport errors, a non-zero exit). */
    charged: boolean;
    registeredAt: number;
}
export declare function registerDrainSession(sessionId: string, model: DrainModel): DrainBinding;
export declare function bindDrainSession(sessionId: string, workId: string, payload: Record<string, unknown>): void;
export declare function getDrainBinding(sessionId: string | undefined): DrainBinding | undefined;
export declare function isRegisteredDrainSession(sessionId: string | undefined): boolean;
export declare function isRetiredDrainSession(sessionId: string | undefined): boolean;
/** Remove a session once its child has exited. Idempotent. */
export declare function unregisterDrainSession(sessionId: string): void;
/** The session's bound item, or null when it has none (nothing claimed, or
 *  nothing to hand out). Idempotent: the same item every time — whether it may
 *  still be served is decided against the row (pending-work.ts
 *  serveBoundDrainItem), never by "already served once". */
export declare function boundDrainItem(sessionId: string): {
    binding: DrainBinding;
    workId: string;
    payload: Record<string, unknown>;
} | null;
/** Test helper kept for the registry unit tests: marks the bound item served
 *  (what a successful fetch does) and returns it. */
export declare function takeDrainPayload(sessionId: string): {
    workId: string;
    payload: Record<string, unknown>;
} | null;
/** Whether `sessionId` is a registered drain session launched with `model`.
 *  For work types that must only reach a specific model (e.g. opus-only
 *  synthesis): an unregistered or differently-launched session is false. */
export declare function drainSessionUsesModel(sessionId: string | undefined, model: DrainModel): boolean;
/** Refusal for a drain-tagged session this daemon never registered. */
export declare const UNREGISTERED_DRAIN_REFUSAL: string;
/**
 * Daemon-side gate run before every tool call. Returns refusal text, or null
 * when the call may proceed.
 *
 * `taggedDrain` is the relay's claim (LAQRUMCODE_DRAIN_SESSION=1 on its
 * side). The registry is authoritative in the other direction: a registered
 * session is scoped whether or not its relay sent the tag.
 */
export declare function checkDrainToolAccess(toolName: string, sessionId: string | undefined, taggedDrain: boolean): string | null;
/** Test hook. @internal */
export declare function _resetDrainRegistryForTest(): void;
