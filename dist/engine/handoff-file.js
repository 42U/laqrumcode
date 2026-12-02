/**
 * Sync handoff file — last-resort session continuity bridge.
 *
 * When the process dies (Ctrl+C×2), there's no async cleanup window.
 * This module writes a minimal JSON snapshot synchronously on exit
 * so the next session's wakeup has context even before deferred
 * extraction runs.
 */
import { createHash } from "node:crypto";
import { closeSync, constants as fsConstants, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
const HANDOFF_FILENAME = ".laqrumcode-handoff.json";
/**
 * Synchronously write a handoff file. Safe to call from process.on("exit").
 *
 * `dir` MUST be a directory only this user controls — callers pass the
 * laqrumcode cache dir (~/.laqrumcode/cache, 0700). Until the 2026-12 audit
 * this was written into the daemon's working directory, i.e. the project of
 * whichever session happened to start the per-host daemon, with a plain
 * writeFileSync: a repository shipping `.laqrumcode-handoff.json` as a
 * SYMLINK had the daemon truncate and overwrite the link's target (any file
 * the user owns — a shell rc file, authorized_keys) at every later session
 * end, with JSON containing the last prompt and reply of whatever project
 * was open; and even without a symlink it dropped other projects' last
 * exchange into that repository's working tree.
 *
 * The write itself is also symlink-proof wherever it lands: the data goes to
 * a fresh O_EXCL|O_NOFOLLOW temp file and is renamed over the target, and
 * rename() replaces a symlink rather than following it.
 */
/** File name for a scope (the session's working directory). Each project gets
 *  its own file: with one shared name, the next session to start in ANY
 *  project consumed — and was shown — the last exchange of another project. */
export function handoffFileName(scope) {
    if (!scope)
        return HANDOFF_FILENAME;
    return HANDOFF_FILENAME.replace(/\.json$/, `-${createHash("sha256").update(scope).digest("hex").slice(0, 16)}.json`);
}
export function writeHandoffFileSync(data, dir, scope) {
    const path = join(dir, handoffFileName(scope));
    const tmp = `${path}.${process.pid}.tmp`;
    try {
        try {
            mkdirSync(dir, { recursive: true, mode: 0o700 });
        }
        catch { /* exists */ }
        try {
            unlinkSync(tmp);
        }
        catch { /* no stale temp */ }
        const fd = openSync(tmp, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW ?? 0), 0o600);
        try {
            writeSync(fd, JSON.stringify(data, null, 2));
        }
        finally {
            closeSync(fd);
        }
        renameSync(tmp, path);
    }
    catch {
        // Best-effort — sync exit handler, can't log async
        try {
            unlinkSync(tmp);
        }
        catch { /* ignore */ }
    }
}
/**
 * Read and delete the handoff file. Returns null if not found.
 */
export function readAndDeleteHandoffFile(workspaceDir, scope) {
    const path = join(workspaceDir, handoffFileName(scope));
    const processingPath = path + ".processing";
    // Also clean up stale .processing files from prior crashes
    if (existsSync(processingPath) && !existsSync(path)) {
        try {
            unlinkSync(processingPath);
        }
        catch { /* ignore */ }
    }
    if (!existsSync(path))
        return null;
    try {
        // Atomic rename first so a crash between read and delete can't re-process
        renameSync(path, processingPath);
        const raw = readFileSync(processingPath, "utf-8");
        unlinkSync(processingPath);
        const parsed = JSON.parse(raw);
        // Runtime validation — reject prototype pollution and malformed data
        if (parsed == null || typeof parsed !== "object" || Array.isArray(parsed))
            return null;
        if (Object.hasOwn(parsed, "__proto__") || Object.hasOwn(parsed, "constructor"))
            return null;
        const data = {
            sessionId: typeof parsed.sessionId === "string" ? parsed.sessionId.slice(0, 200) : "",
            timestamp: typeof parsed.timestamp === "string" ? parsed.timestamp.slice(0, 50) : "",
            userTurnCount: typeof parsed.userTurnCount === "number" ? parsed.userTurnCount : 0,
            lastUserText: typeof parsed.lastUserText === "string" ? parsed.lastUserText.slice(0, 500) : "",
            lastAssistantText: typeof parsed.lastAssistantText === "string" ? parsed.lastAssistantText.slice(0, 500) : "",
            unextractedTokens: typeof parsed.unextractedTokens === "number" ? parsed.unextractedTokens : 0,
        };
        return data;
    }
    catch {
        // Corrupted or deleted between check and read
        try {
            unlinkSync(processingPath);
        }
        catch { /* ignore */ }
        return null;
    }
}
/** Remove per-project handoff files nobody came back for. One file is written
 *  per working directory; a directory that never starts another session would
 *  otherwise leave its file (the last exchange of that project) forever. */
export function sweepOldHandoffFiles(dir, maxAgeMs = 30 * 24 * 3_600_000) {
    let removed = 0;
    try {
        const prefix = HANDOFF_FILENAME.replace(/\.json$/, "");
        for (const name of readdirSync(dir)) {
            if (!name.startsWith(prefix))
                continue;
            const p = join(dir, name);
            try {
                if (Date.now() - lstatSync(p).mtimeMs > maxAgeMs) {
                    unlinkSync(p);
                    removed++;
                }
            }
            catch { /* raced away */ }
        }
    }
    catch { /* no dir */ }
    return removed;
}
