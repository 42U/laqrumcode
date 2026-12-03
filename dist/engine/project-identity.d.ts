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
 * project yet, and at Stop for a session that had lost its cwd. A session
 * that reaches a tool call with no cwd (its in-memory state was lost) gets
 * the project its own session row records instead.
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
 * Give a session its project if it has none: from the session's own cwd
 * (reported by its hooks) or, when it has no cwd, from its own session row —
 * never from the daemon's cwd, which belongs to no project. The cwd route
 * also stamps the session row when one exists. Never throws; on any failure
 * the session simply stays unscoped for this call and is retried on the next
 * one.
 *
 * A session with no cwd yet is one whose in-memory state the daemon lost (a
 * restart, a stale-session reap, an eviction): only the SessionStart and
 * UserPromptSubmit hooks report the cwd, so until the next prompt there is
 * nothing to resolve from. Until 0.9.4 every MCP tool call in that window ran
 * with no project — writes landed unscoped (visible from every project) and
 * the session's own project-scoped rows were refused as another project's.
 * The session's row in the database still records its project, so it is read
 * back from there (recoverSessionProject). The working directory itself comes
 * back with the session's next Stop hook (restoreSessionCwd) or prompt.
 *
 * The row is also what a session with a cwd gets while the store is connected
 * but not available — its schema apply failed, or has not finished. Resolving
 * from the cwd can create the project row, so it is left to a store whose
 * schema is in place; but the tools and hooks that do not ask isAvailable()
 * run against such a store all the same, and until 0.9.4 they ran, and wrote,
 * without a project for as long as it stayed that way.
 */
export declare function ensureSessionProject(store: SurrealStore, session: SessionState): Promise<string>;
/** Ids used when a caller sends no session id (hooks, the daemon's tool
 *  wrapper, the single-process server). They name no one session, so a
 *  session row carrying one says nothing about who is calling. */
export declare const SHARED_SESSION_IDS: ReadonlySet<string>;
/**
 * Give a session the working directory its hook payload reports, when it has
 * none. Returns true when it set one.
 *
 * Only SessionStart and UserPromptSubmit record the directory. A session
 * object recreated by a tool call after the daemon lost its state has none
 * until the next prompt, and until then the ignore_projects rules — matched
 * on the directory — cannot apply to it: the Stop hook of that same turn
 * stored the assistant turn of an ignored project. Hook payloads carry the
 * directory, so the Stop handler puts it back before it stores anything —
 * see restoreSessionCwd. Stop fires for the main conversation only. The
 * tool, subagent and PreCompact hooks do not adopt a directory: they can
 * come from a subagent working in another one. (PreCompact has nothing to
 * store for a session in this state; see pre-compact.ts.)
 *
 * Never for a background extraction session: it is not a conversation and
 * must stay without a directory and without a project (see session-start.ts).
 * A session that already has a directory is left alone; the prompt hooks keep
 * it current.
 */
export declare function adoptHookCwd(session: SessionState | undefined, payload: Record<string, unknown>): boolean;
/**
 * What the Stop handler does first: hand a session that has lost its
 * working directory the one this hook reports (adoptHookCwd), and, if the
 * session still has no project, resolve it from that directory.
 *
 * It lives in the handler, not in a dispatcher, because hooks reach a
 * handler by more than one route (hook-proxy posts to the HTTP API; the
 * JSON-RPC methods and the single-process server call the same function),
 * and every route has to behave the same. Never throws.
 */
export declare function restoreSessionCwd(store: SurrealStore, session: SessionState, payload: Record<string, unknown>): Promise<void>;
/** Test-only: forget cached resolutions. */
export declare function __resetProjectIdentityForTest(): void;
