import type { SurrealStore } from "./surreal.js";
export declare const REDACT_STORED_JOB = "redactStoredSecrets_v1";
/** The pinned singleton state record (see the header). */
export declare const REDACT_STORED_STATE_ID = "maintenance_runs:redact_stored_secrets_v1_state";
/** Failed attempts on one row before it is skipped and listed. */
export declare const MAX_ROW_ATTEMPTS = 3;
export declare const REDACT_STORED_BATCH = 500;
interface TableSpec {
    table: string;
    /** String fields redacted as text. */
    fields: string[];
    /** Identifier fields: never rewritten; a secret-shaped one lists the row
     *  for review (it must also be in readOnly). */
    identifiers?: string[];
    /** Array / object fields redacted leaf by leaf. */
    deepFields?: string[];
    /** Read only, to rebuild embed targets. */
    readOnly?: string[];
    /** Has an `embedding` column (set NONE when the row changes). */
    embedding: boolean;
    /** Composite embed targets beyond the fields themselves. */
    cacheTargets?: (row: Record<string, unknown>) => string[];
}
/** The tables and fields that hold free text. `name` of a skill is its key
 *  (get_skill_body, the seed reconcile) and `path` of an artifact is UNIQUE:
 *  neither is rewritten. */
export declare const REDACT_STORED_TABLES: TableSpec[];
export interface RedactStoredCounts {
    [table: string]: {
        scanned: number;
        redacted: number;
        skipped: number;
        failed: number;
    };
}
export interface SkippedRow {
    table: string;
    id: string;
}
export interface RedactStoredResult {
    ran: boolean;
    redacted: number;
    failed: number;
    cachePurged: number;
    counts: RedactStoredCounts;
    /** 'done' | 'partial' (completed, some rows skipped) | 'retry' (a failed
     *  row will be tried again on the next run). Absent when !ran. */
    phase?: "done" | "partial" | "retry";
    /** Rows skipped after MAX_ROW_ATTEMPTS failures. */
    skippedFailed?: SkippedRow[];
    /** Rows whose identifier holds secret-shaped text (left as is). */
    skippedIdentifier?: SkippedRow[];
}
export interface RedactStoredOptions {
    /** Pause between batches, ms (default 25). */
    yieldMs?: number;
    batchSize?: number;
}
/** Has the job already completed on this database? The pinned state record
 *  says so ('done' or 'partial'); a completion row from before the state
 *  record existed counts too. */
export declare function redactStoredSecretsDone(store: SurrealStore): Promise<boolean>;
export declare function redactStoredSecretsV1(store: SurrealStore, opts?: RedactStoredOptions): Promise<RedactStoredResult>;
export {};
