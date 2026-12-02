/**
 * pending_work retry-bound constants, kept in a dependency-free module so the
 * health and introspect reporters can name them without importing the whole
 * work-queue implementation (tools/pending-work.ts).
 */
/** An item handed to an extractor this many times without a commit (crash,
 *  refusal, timeout) is parked instead of being retried. */
export declare const MAX_WORK_ATTEMPTS = 3;
/** Attempts the auto-drain may give back to one item for failures that look
 *  environmental (pending_work.refunds counts them). Past this every failure
 *  is charged, so an item that itself makes the CLI fail is parked after at
 *  most MAX_DRAIN_REFUNDS + MAX_WORK_ATTEMPTS failed launches (final review N1). */
export declare const MAX_DRAIN_REFUNDS = 2;
/** maintenance_runs job name for park events. memory_health turns RED when
 *  its newest row is an error; scripts/unpark-work.mjs writes an 'ok' row
 *  once nothing is parked any more. */
export declare const PARKED_WORK_JOB = "pendingWorkParked";
/** Default auto-drain daily cap (LAQRUMCODE_AUTO_DRAIN_MAX_DAILY). The unit is
 *  extractor launches, and each launch processes exactly one work item, so
 *  this is items per UTC day — sized so a normal day is not throttled. */
export declare const DRAIN_MAX_DAILY_DEFAULT = 200;
