import type { Server as NetServer } from "node:net";
export declare function isLoopbackHost(host: string | undefined): boolean;
/**
 * Whether a Unix socket path is bound and connected as given. sun_path holds
 * 108 bytes on Linux and 104 on macOS and the BSDs; Node documents its limit
 * as those less one (107 and 103), which keeps room for the NUL. A longer
 * path is not refused by Node: it is bound and connected at its truncated
 * prefix, silently (probed on Linux, Node 22 with libuv 1.51: the socket
 * file was a new entry of an ancestor directory, with the umask's mode,
 * while server.address() reported the full path). Both sides of every Unix
 * socket of laqrumcode check this first and use TCP instead.
 */
export declare function unixSocketPathFits(path: string, plat?: NodeJS.Platform): boolean;
/**
 * LAQ-SEC-014 — bind a Unix socket that is never connectable by anyone but
 * its owner, not even for an instant.
 *
 * `server.listen(path)` creates the socket file with mode 0777 & ~umask, and
 * the previous code tightened it with chmod() afterwards. Between those two
 * calls the socket was connectable by whoever the umask allowed (group under
 * the common 0002, everyone under 0000), and a connection accepted in that
 * window survives the chmod. The daemon IPC socket carries no token in
 * Unix-socket mode — its file mode IS the access control.
 *
 * The socket is therefore bound INSIDE a fresh 0700 directory (mkdtemp, next
 * to the final path so the later rename stays on one filesystem), where no
 * other user can reach it whatever its own mode is; it is then chmod-ed 0600
 * and renamed onto the final path. A listening socket keeps accepting after
 * its directory entry is renamed (verified on Linux).
 *
 * Why not tighten the process umask across the bind instead: umask is
 * process-wide and Node runs fs work on a thread pool, so any concurrent
 * mkdir/open elsewhere in the daemon would be created with the temporary
 * 0177 mask (an untraversable 0600 directory, for one). That approach was
 * tried first and rejected in review.
 *
 * Falls back to the legacy bind-then-chmod at the final path only when the
 * private directory cannot be used: it cannot be created, or the temporary
 * name does not fit sun_path while the final path does.
 *
 * A final path that does not fit sun_path is never bound (see
 * unixSocketPathFits): the server emits an ENAMETOOLONG 'error', on the next
 * tick and through the channel a failed bind uses, so each caller takes its
 * own fallback. Until 0.9.4 such a path was bound at its truncated prefix.
 */
export declare function listenPrivateUnixSocket(server: NetServer, path: string, onListening: () => void, backlog?: number): void;
