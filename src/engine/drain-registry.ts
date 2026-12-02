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

import { DRAIN_SESSION_TOOL_NAMES, DRAIN_SCOPE_REFUSAL } from "../shared/tool-defs.js";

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

const bindings = new Map<string, DrainBinding>();

/** Session ids of drains that have finished. A relay that lingers after its
 *  child is gone must not fall back to being treated as a normal session, so
 *  retired ids stay refused. Bounded: drains are sequential, so a few hundred
 *  covers any plausible straggler window. */
const RETIRED_CAP = 512;
const retired = new Set<string>();

export function registerDrainSession(sessionId: string, model: DrainModel): DrainBinding {
  const b: DrainBinding = { sessionId, model, workId: null, payload: null, served: false, charge: null, charged: false, registeredAt: Date.now() };
  bindings.set(sessionId, b);
  retired.delete(sessionId);
  return b;
}

export function bindDrainSession(sessionId: string, workId: string, payload: Record<string, unknown>): void {
  const b = bindings.get(sessionId);
  if (!b) throw new Error(`drain session ${sessionId} is not registered`);
  if (b.workId !== null) throw new Error(`drain session ${sessionId} is already bound to ${b.workId}`);
  b.workId = workId;
  b.payload = payload;
}

export function getDrainBinding(sessionId: string | undefined): DrainBinding | undefined {
  return sessionId ? bindings.get(sessionId) : undefined;
}

export function isRegisteredDrainSession(sessionId: string | undefined): boolean {
  return !!sessionId && bindings.has(sessionId);
}

export function isRetiredDrainSession(sessionId: string | undefined): boolean {
  return !!sessionId && retired.has(sessionId);
}

/** Remove a session once its child has exited. Idempotent. */
export function unregisterDrainSession(sessionId: string): void {
  if (!bindings.delete(sessionId)) return;
  retired.add(sessionId);
  if (retired.size > RETIRED_CAP) {
    const oldest = retired.values().next().value;
    if (oldest !== undefined) retired.delete(oldest);
  }
}

/** The session's bound item, or null when it has none (nothing claimed, or
 *  nothing to hand out). Idempotent: the same item every time — whether it may
 *  still be served is decided against the row (pending-work.ts
 *  serveBoundDrainItem), never by "already served once". */
export function boundDrainItem(sessionId: string): { binding: DrainBinding; workId: string; payload: Record<string, unknown> } | null {
  const b = bindings.get(sessionId);
  if (!b || b.workId === null || b.payload === null) return null;
  return { binding: b, workId: b.workId, payload: b.payload };
}

/** Test helper kept for the registry unit tests: marks the bound item served
 *  (what a successful fetch does) and returns it. */
export function takeDrainPayload(sessionId: string): { workId: string; payload: Record<string, unknown> } | null {
  const item = boundDrainItem(sessionId);
  if (!item) return null;
  item.binding.served = true;
  return { workId: item.workId, payload: item.payload };
}

/** Whether `sessionId` is a registered drain session launched with `model`.
 *  For work types that must only reach a specific model (e.g. opus-only
 *  synthesis): an unregistered or differently-launched session is false. */
export function drainSessionUsesModel(sessionId: string | undefined, model: DrainModel): boolean {
  const b = getDrainBinding(sessionId);
  return !!b && b.model === model;
}

/** Refusal for a drain-tagged session this daemon never registered. */
export const UNREGISTERED_DRAIN_REFUSAL =
  "Refused: this background extraction session is not registered with the running laqrumcode " +
  "daemon (it may have been restarted). Stop now; the work item will be retried.";

/**
 * Daemon-side gate run before every tool call. Returns refusal text, or null
 * when the call may proceed.
 *
 * `taggedDrain` is the relay's claim (LAQRUMCODE_DRAIN_SESSION=1 on its
 * side). The registry is authoritative in the other direction: a registered
 * session is scoped whether or not its relay sent the tag.
 */
export function checkDrainToolAccess(toolName: string, sessionId: string | undefined, taggedDrain: boolean): string | null {
  if (isRegisteredDrainSession(sessionId)) {
    return DRAIN_SESSION_TOOL_NAMES.has(toolName) ? null : DRAIN_SCOPE_REFUSAL;
  }
  if (taggedDrain || isRetiredDrainSession(sessionId)) return UNREGISTERED_DRAIN_REFUSAL;
  return null;
}

/** Test hook. @internal */
export function _resetDrainRegistryForTest(): void {
  bindings.clear();
  retired.clear();
}
