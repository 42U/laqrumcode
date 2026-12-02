/**
 * Project identity and lazy project resolution.
 *
 * A project used to be identified by the basename of the session's cwd
 * (`cwd.split("/").pop()`): two repos named `app` were one project, and on
 * Windows the whole path became the name. It was also only ever set at
 * SessionStart, so a session that was reaped, recreated after a daemon
 * restart, or resumed without SessionStart wrote everything unscoped.
 *
 * Identity is now the repo ROOT: `git rev-parse --show-toplevel` from the cwd
 * (falling back to the cwd itself outside a repo), resolved to its real path
 * and normalised, hashed into `root_key`. The display name is the root's last
 * path segment, split on either separator. Resolution runs at SessionStart and
 * lazily whenever a session reaches UserPromptSubmit or a tool call with no
 * project yet.
 */
import type { SurrealStore } from "./surreal.js";
import type { SessionState } from "./state.js";
export interface ProjectRoot {
    /** sha256 hex of the normalised root path — the identity. */
    rootKey: string;
    /** The real root path as resolved (for display / forensics only). */
    rootPath: string;
    /** Last path segment of the root — display name, also the legacy-row key. */
    name: string;
}
/**
 * Normalise a root path for hashing: forward slashes, no trailing slash, and
 * lower-cased on the case-insensitive default filesystems (win32, darwin), so
 * `C:\Repo\App`, `c:/repo/app/` and `C:/Repo/App` are one project there.
 */
export declare function normalizeRootPath(p: string, platform?: NodeJS.Platform): string;
export declare function computeRootKey(rootPath: string, platform?: NodeJS.Platform): string;
/** Last path segment, splitting on BOTH separators (the old `split("/")` left
 *  a Windows path whole). Falls back to "unknown" for a root like `/` or `C:\`. */
export declare function projectDisplayName(rootPath: string): string;
/** Resolve (and cache per cwd) the project root for a working directory. A
 *  result that fell back to the cwd because git did not answer (timeout, no
 *  git) is used for this call but NOT cached: cached, one slow `git` turned a
 *  repo subdirectory into its own project for the daemon's whole life. */
export declare function resolveProjectRoot(cwd: string): Promise<ProjectRoot>;
/** Resolve the project row id for `cwd` (creating or claiming it). */
export declare function ensureProjectForCwd(store: SurrealStore, cwd: string): Promise<{
    projectId: string;
    root: ProjectRoot;
}>;
/**
 * Give a session its project if it has none. Uses only the session's own cwd
 * (reported by its hooks) — never the daemon's cwd, which belongs to no
 * project. Also stamps the session row when one exists. Never throws; on any
 * failure the session simply stays unscoped for this call and is retried on
 * the next one.
 */
export declare function ensureSessionProject(store: SurrealStore, session: SessionState): Promise<string>;
/** Test-only: forget cached resolutions. */
export declare function __resetProjectIdentityForTest(): void;
