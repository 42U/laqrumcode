export interface HandoffFileData {
    sessionId: string;
    timestamp: string;
    userTurnCount: number;
    lastUserText: string;
    lastAssistantText: string;
    unextractedTokens: number;
}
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
export declare function handoffFileName(scope?: string): string;
export declare function writeHandoffFileSync(data: HandoffFileData, dir: string, scope?: string): void;
/**
 * Read and delete the handoff file. Returns null if not found.
 */
export declare function readAndDeleteHandoffFile(workspaceDir: string, scope?: string): HandoffFileData | null;
/** Remove per-project handoff files nobody came back for. One file is written
 *  per working directory; a directory that never starts another session would
 *  otherwise leave its file (the last exchange of that project) forever. */
export declare function sweepOldHandoffFiles(dir: string, maxAgeMs?: number): number;
