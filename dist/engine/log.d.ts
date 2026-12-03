/**
 * H1 — single-generation log rotation, called at OPEN time (not per-write).
 *
 * daemon.log (daemon-spawn.ts) and auto-drain.log / auto-drain.stderr.log
 * (auto-drain.ts) are opened with O_APPEND and inherited by long-lived
 * detached children, so they grow FOREVER on the common single-host install
 * that never restarts for weeks.
 * Nothing pruned them — only this comment's predecessor (the historical TODO
 * that lived here) acknowledged the gap.
 *
 * Strategy (dead-simple + crash-safe): just before opening a log for append,
 * stat it; if it is at/over `capBytes`, rename it to `<path>.1` (replacing any
 * prior `.1`), so the subsequent open creates a fresh empty file. ONE backup
 * generation is kept — bounded total disk is ~2x the cap per log, which is the
 * point. We deliberately do NOT gzip or keep N generations: the logs are a
 * forensic tail, not an archive, and extra machinery is extra failure surface.
 *
 * SAFETY (paramount): this can NEVER block or break logging.
 *   - A missing file (ENOENT on stat) is the normal first-run case → no-op.
 *   - ANY error (stat race, rename EACCES/EXDEV, a platform without rename
 *     semantics) is swallowed and the function returns normally, so the caller
 *     proceeds to open the (possibly still-oversized) log. A rotate failure
 *     degrades to "log keeps growing", never to "daemon won't start".
 *   - It does NOT truncate in place (which could race a concurrent appender and
 *     corrupt a partial line); rename is atomic on POSIX same-filesystem, and
 *     the fresh file is created by the caller's own openSync(...,"a").
 *
 * Returns true if it rotated, false otherwise — only for tests/diagnostics;
 * callers ignore it.
 */
export declare const LOG_ROTATE_CAP_BYTES: number;
export declare function rotateLogIfOversized(path: string, capBytes?: number): boolean;
/**
 * In-process trim of a log the CURRENT process writes through an inherited fd
 * (the daemon's stdout/stderr are daemon.log, opened O_APPEND by whoever
 * spawned it). rotateLogIfOversized only runs at spawn, so a daemon that stays
 * up for weeks grew daemon.log without limit. Called periodically by the
 * daemon.
 *
 * Copy-then-truncate, not rename: renaming would leave this process appending
 * to the renamed file forever. Because every writer has the file open with
 * O_APPEND, writes after the truncate land at the new end — no hole, no
 * overwrite. The fd must be the SAME file as `path` (device + inode): a daemon
 * started with stdout on a terminal, a pipe, or some other file is never
 * touched. Bytes written between the copy and the truncate are lost — at most
 * one check interval's worth on a log that is already over the cap. How the
 * truncate is done per platform: see emptyFileBehindFd.
 *
 * Returns true if it trimmed. Never throws.
 */
export declare function trimInheritedLogIfOversized(path: string, capBytes?: number, fd?: number): boolean;
/**
 * Empty the file an fd refers to. ftruncate on the fd itself is the direct
 * way and is what POSIX does. Windows refuses it (EPERM) for a handle that was
 * opened for append only, which is exactly how the daemon's log is opened, so
 * until 0.9.3 the trim never happened there: every check copied the oversized
 * log to .1 again and left it growing. When the fd cannot be truncated, the
 * file is opened by path for writing and THAT handle is truncated, after
 * checking it is the same file (device + inode) as the fd: the path is not
 * trusted to still name the file that was checked a moment ago. The append
 * handle keeps writing at the new end. Throws when neither way works.
 */
export declare function emptyFileBehindFd(fd: number, path: string, dev: bigint, ino: bigint): void;
export declare const log: {
    error: (...args: unknown[]) => void;
    warn: (...args: unknown[]) => void;
    info: (...args: unknown[]) => void;
    debug: (...args: unknown[]) => void;
};
