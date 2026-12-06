/**
 * LAQ-SEC-006 — loopback Host-header validation (DNS-rebinding defense).
 *
 * A DNS-rebinding page can point an attacker-controlled hostname at
 * 127.0.0.1 and reach our loopback HTTP listeners from a victim's browser,
 * carrying that hostname in the Host header. Every data route is already
 * token-gated with constant-time comparison of a 192-bit secret and rebound
 * origins carry no cookie — so this check is defense-in-depth, not the
 * primary gate.
 *
 * Policy: accept loopback literals (127.0.0.1, [::1], any 127.x.y.z) and
 * `localhost`, with or without a port. An ABSENT Host is accepted: rebinding
 * traffic always carries the rebound hostname, while unix-socket clients,
 * bare HTTP/1.0 tools, and handler-level unit tests may omit it.
 */
import { chmodSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
const LOOPBACK_HOST_RE = /^(?:127(?:\.\d{1,3}){3}|localhost|\[::1\]|::1)(?::\d{1,5})?$/i;
export function isLoopbackHost(host) {
    if (host === undefined || host === "")
        return true;
    return LOOPBACK_HOST_RE.test(host.trim());
}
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
export function unixSocketPathFits(path, plat = process.platform) {
    return Buffer.byteLength(path) <= (plat === "linux" ? 107 : 103);
}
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
export function listenPrivateUnixSocket(server, path, onListening, backlog) {
    const listen = (p, cb) => {
        if (backlog !== undefined)
            server.listen(p, backlog, cb);
        else
            server.listen(p, cb);
    };
    if (!unixSocketPathFits(path)) {
        const err = Object.assign(new Error(`Unix socket path is ${Buffer.byteLength(path)} bytes, more than sun_path holds here: ${path}`), { code: "ENAMETOOLONG", path });
        process.nextTick(() => server.emit("error", err));
        return;
    }
    const legacy = () => listen(path, () => {
        try {
            chmodSync(path, 0o600);
        }
        catch { /* best-effort */ }
        onListening();
    });
    let dir;
    try {
        dir = mkdtempSync(join(dirname(path), ".kcb-")); // created 0700
    }
    catch {
        legacy();
        return;
    }
    const tmp = join(dir, "s");
    const cleanup = () => { try {
        rmSync(dir, { recursive: true, force: true });
    }
    catch { /* ignore */ } };
    if (!unixSocketPathFits(tmp)) {
        cleanup();
        legacy();
        return;
    }
    // A bind failure surfaces as an async 'error' on the server (the caller has
    // its own listener for it); just make sure the private dir does not linger.
    const onBindError = () => cleanup();
    server.once("error", onBindError);
    const publish = () => {
        server.removeListener("error", onBindError);
        try {
            chmodSync(tmp, 0o600);
            renameSync(tmp, path); // atomically replaces any stale socket file
        }
        catch (e) {
            cleanup();
            // Could not publish the socket at its real path: report it through the
            // same channel a bind failure uses, so callers take their fallback.
            try {
                server.close();
            }
            catch { /* ignore */ }
            server.emit("error", e);
            return;
        }
        cleanup();
        onListening();
    };
    try {
        listen(tmp, publish);
    }
    catch (e) {
        // listen() threw synchronously (e.g. the server is already listening):
        // leave nothing behind, then let the caller see the same exception.
        server.removeListener("error", onBindError);
        cleanup();
        throw e;
    }
}
