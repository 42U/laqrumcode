/**
 * LAQ-SEC-017 — operator approval for workspace migration.
 *
 * `introspect action=migrate` (no filter) ingests a project's OpenClaw-style
 * markdown into the graph and MOVES the originals into an archive folder. It
 * is reachable from the model, through a tool described as read-only
 * inspection, so a single instruction planted in a file the model reads could
 * relocate a project's files and load that project's text into memory. The
 * code only ever said "call this after the user confirms"; nothing checked.
 *
 * The check is this file. The tool call previews; it commits only when the
 * person at the keyboard has first run
 *
 *     node scripts/approve-workspace-migrate.mjs <directory>
 *
 * which writes a short-lived, single-use approval naming that directory. No
 * MCP tool creates the approval. Running the script is an ordinary shell
 * command: if the model issues it, it goes through the user's permission
 * prompt like any other command. So this moves a file-moving action out of a
 * tool advertised as read-only and into a visible, permission-gated step; it
 * is not a barrier in a session the user has told to run shell commands
 * without asking.
 *
 * The approval is honoured only if it is a regular file (not a link), owned by
 * this user, not readable or writable by anyone else, unexpired, and names
 * exactly the directory (by real path) the session is working in. It is
 * deleted when it is used and when it is invalid or expired; an approval for
 * a different directory is left for the session it was written for.
 */
import { closeSync, constants as fsConstants, fstatSync, openSync, readSync, realpathSync, rmSync, writeSync, mkdirSync } from "node:fs";
import { join } from "node:path";

export const MIGRATE_APPROVAL_FILENAME = "workspace-migrate-approval.json";
/** How long an approval stays valid. */
export const MIGRATE_APPROVAL_TTL_MS = 10 * 60_000;
const MAX_APPROVAL_BYTES = 8 * 1024;

export function migrateApprovalPath(cacheDir: string): string {
  return join(cacheDir, MIGRATE_APPROVAL_FILENAME);
}

interface ApprovalRecord { dir: string; expires_at: number }

/** Remove whatever sits at the approval path — a file, a link (never
 *  followed) or a directory someone left there. */
function remove(path: string): void {
  try { rmSync(path, { recursive: true, force: true }); } catch { /* best-effort */ }
}

function realDir(dir: string): string | null {
  try { return realpathSync(dir); } catch { return null; }
}

/**
 * Write an approval for `dir`. Used by scripts/approve-workspace-migrate.mjs
 * (and tests). Replaces any earlier approval; created 0600, never through a
 * link. Returns the real path that was approved and the expiry.
 */
export function writeMigrateApproval(cacheDir: string, dir: string, now: number = Date.now()): ApprovalRecord {
  const real = realDir(dir);
  if (real === null) throw new Error(`not an existing directory: ${dir}`);
  mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  const path = migrateApprovalPath(cacheDir);
  remove(path);
  const record: ApprovalRecord = { dir: real, expires_at: now + MIGRATE_APPROVAL_TTL_MS };
  const noFollow = typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
  const fd = openSync(path, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | noFollow, 0o600);
  try { writeSync(fd, JSON.stringify(record)); } finally { closeSync(fd); }
  return record;
}

export type ApprovalOutcome =
  | { approved: true }
  | { approved: false; reason: "none" | "untrusted_file" | "malformed" | "expired" | "other_directory" };

/**
 * Consume the approval, if any, and say whether it covers `dir`. Single use:
 * a matching approval is removed before this returns (the call is synchronous,
 * so no second caller in this process can read it in between).
 */
export function consumeMigrateApproval(cacheDir: string, dir: string, now: number = Date.now()): ApprovalOutcome {
  const path = migrateApprovalPath(cacheDir);
  const noFollow = typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
  let fd: number;
  try {
    // O_NONBLOCK: a FIFO planted at this path must not block the daemon's event loop.
    fd = openSync(path, fsConstants.O_RDONLY | noFollow | (fsConstants.O_NONBLOCK ?? 0));
  } catch (e) {
    const code = (e as NodeJS.ErrnoException | null | undefined)?.code;
    // ELOOP: the path is a symlink (O_NOFOLLOW). Remove it; never follow it.
    if (code === "ELOOP") { remove(path); return { approved: false, reason: "untrusted_file" }; }
    return { approved: false, reason: "none" };
  }
  let raw = "";
  let trusted = false;
  try {
    const st = fstatSync(fd);
    const ownUid = typeof process.getuid === "function" ? process.getuid() : null;
    trusted = st.isFile() && st.size <= MAX_APPROVAL_BYTES &&
      (ownUid === null || (st.uid === ownUid && (st.mode & 0o077) === 0));
    if (trusted) {
      const buf = Buffer.alloc(Math.max(1, st.size));
      const n = readSync(fd, buf, 0, buf.length, 0);
      raw = buf.subarray(0, n).toString("utf8");
    }
  } finally {
    closeSync(fd);
  }
  const discard = () => remove(path);
  if (!trusted) { discard(); return { approved: false, reason: "untrusted_file" }; }
  let rec: Partial<ApprovalRecord> | null = null;
  try { rec = JSON.parse(raw) as Partial<ApprovalRecord>; } catch { /* handled below */ }
  if (!rec || typeof rec.dir !== "string" || typeof rec.expires_at !== "number" || !Number.isFinite(rec.expires_at)) {
    discard();
    return { approved: false, reason: "malformed" };
  }
  // An expiry further out than one TTL was not written by writeMigrateApproval.
  if (rec.expires_at <= now || rec.expires_at > now + MIGRATE_APPROVAL_TTL_MS) { discard(); return { approved: false, reason: "expired" }; }
  const real = realDir(dir);
  if (real === null || real !== rec.dir) return { approved: false, reason: "other_directory" };
  discard();
  return { approved: true };
}
