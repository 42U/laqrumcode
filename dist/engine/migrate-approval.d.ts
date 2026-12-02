export declare const MIGRATE_APPROVAL_FILENAME = "workspace-migrate-approval.json";
/** How long an approval stays valid. */
export declare const MIGRATE_APPROVAL_TTL_MS: number;
export declare function migrateApprovalPath(cacheDir: string): string;
interface ApprovalRecord {
    dir: string;
    expires_at: number;
}
/**
 * Write an approval for `dir`. Used by scripts/approve-workspace-migrate.mjs
 * (and tests). Replaces any earlier approval; created 0600, never through a
 * link. Returns the real path that was approved and the expiry.
 */
export declare function writeMigrateApproval(cacheDir: string, dir: string, now?: number): ApprovalRecord;
export type ApprovalOutcome = {
    approved: true;
} | {
    approved: false;
    reason: "none" | "untrusted_file" | "malformed" | "expired" | "other_directory";
};
/**
 * Consume the approval, if any, and say whether it covers `dir`. Single use:
 * a matching approval is removed before this returns (the call is synchronous,
 * so no second caller in this process can read it in between).
 */
export declare function consumeMigrateApproval(cacheDir: string, dir: string, now?: number): ApprovalOutcome;
export {};
