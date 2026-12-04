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
 * the project its own session row records instead. Through a store that is
 * connected but not available nothing is created: a session with a cwd gets
 * the project that already exists for that directory, or none.
 */

import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { resolve as resolvePath } from "node:path";
import type { SurrealStore } from "./surreal.js";
import type { SessionState } from "./state.js";
import { swallow } from "./errors.js";
import { log } from "./log.js";

export interface ProjectRoot {
  /** sha256 hex of the normalised root path — the identity. */
  rootKey: string;
  /** The real root path as resolved (for display / forensics only). */
  rootPath: string;
  /** Last path segment of the root — display name, also the legacy-row key. */
  name: string;
}

const GIT_TIMEOUT_MS = 2_000;
/** Resolutions are cached per cwd for the daemon's life; bounded so a host that
 *  sees many distinct directories cannot grow it without limit. */
const ROOT_CACHE_MAX = 256;
const rootCache = new Map<string, Promise<ProjectRoot>>();

/**
 * Normalise a root path for hashing: forward slashes, no trailing slash, and
 * lower-cased on the case-insensitive default filesystems (win32, darwin), so
 * `C:\Repo\App`, `c:/repo/app/` and `C:/Repo/App` are one project there.
 */
export function normalizeRootPath(p: string, platform: NodeJS.Platform = process.platform): string {
  let out = p.replace(/\\/g, "/");
  if (out.length > 1) out = out.replace(/\/+$/, "");
  if (out === "") out = "/";
  if (platform === "win32" || platform === "darwin") out = out.toLowerCase();
  return out;
}

export function computeRootKey(rootPath: string, platform: NodeJS.Platform = process.platform): string {
  return createHash("sha256").update(normalizeRootPath(rootPath, platform)).digest("hex");
}

/** Last path segment, splitting on BOTH separators (the old `split("/")` left
 *  a Windows path whole). Falls back to "unknown" for a root like `/` or `C:\`. */
export function projectDisplayName(rootPath: string): string {
  const parts = rootPath.split(/[\\/]+/).filter((s) => s.length > 0);
  const last = parts[parts.length - 1] ?? "";
  // A bare drive ("C:") is not a useful name.
  if (!last || /^[A-Za-z]:$/.test(last)) return "unknown";
  return last;
}

/** `git rev-parse --show-toplevel` in `cwd`. `top` is null outside a repo or
 *  when git could not answer; `definitive` is false only in the latter case
 *  (timeout, git missing, any error other than "not a git repository"), so
 *  that answer is not cached. GIT_DIR / GIT_WORK_TREE are cleared so a
 *  variable inherited by the long-lived daemon cannot point every lookup at
 *  one repository. */
function gitTopLevel(cwd: string): Promise<{ top: string | null; definitive: boolean }> {
  return new Promise((resolveP) => {
    const env = { ...process.env };
    delete env.GIT_DIR;
    delete env.GIT_WORK_TREE;
    delete env.GIT_INDEX_FILE;
    // English messages, so "not a git repository" is recognisable (LC_ALL
    // would override LC_MESSAGES; LC_CTYPE then falls back to LANG).
    delete env.LC_ALL;
    env.LC_MESSAGES = "C";
    env.LANGUAGE = "C";
    try {
      execFile(
        "git",
        ["rev-parse", "--show-toplevel"],
        { cwd, timeout: GIT_TIMEOUT_MS, windowsHide: true, env, maxBuffer: 64 * 1024 },
        (err, stdout, stderr) => {
          if (err) {
            // Exit 128 + "not a git repository" is git's real answer; anything
            // else (killed by the timeout, ENOENT, a broken repo) is not.
            const notRepo = (err as { code?: unknown }).code === 128 && /not a git repository/i.test(String(stderr ?? ""));
            return resolveP({ top: null, definitive: notRepo });
          }
          const out = String(stdout ?? "").trim();
          resolveP({ top: out.length > 0 ? out : null, definitive: true });
        },
      );
    } catch {
      resolveP({ top: null, definitive: false });
    }
  });
}

async function realOrResolved(p: string): Promise<string> {
  try { return await realpath(p); } catch { return resolvePath(p); }
}

async function computeProjectRoot(cwd: string): Promise<ProjectRoot & { definitive: boolean }> {
  const { top, definitive } = await gitTopLevel(cwd);
  const rootPath = await realOrResolved(top ?? cwd);
  return { rootKey: computeRootKey(rootPath), rootPath, name: projectDisplayName(rootPath), definitive };
}

/** Resolve (and cache per cwd) the project root for a working directory. A
 *  result that fell back to the cwd because git did not answer (timeout, no
 *  git) is used for this call but NOT cached: cached, one slow `git` turned a
 *  repo subdirectory into its own project for the daemon's whole life. (A
 *  session resolved in that one call still keeps the project it was given
 *  there: a known limit, stated in the changelog and held by a test.) */
export function resolveProjectRoot(cwd: string): Promise<ProjectRoot> {
  const hit = rootCache.get(cwd);
  if (hit) return hit;
  const computed = computeProjectRoot(cwd);
  const p: Promise<ProjectRoot> = computed.then(({ definitive: _d, ...root }) => root);
  if (rootCache.size >= ROOT_CACHE_MAX) {
    const oldest = rootCache.keys().next().value;
    if (oldest !== undefined) rootCache.delete(oldest);
  }
  rootCache.set(cwd, p);
  computed.then(
    (r) => {
      if (!r.definitive) {
        if (rootCache.get(cwd) === p) rootCache.delete(cwd);
        log.warn(`[project] git did not answer for ${cwd} (timeout or no git); using the directory itself as the project root for now — not cached, retried next time`);
      }
    },
    // computeProjectRoot never rejects, but a cached rejection would be sticky.
    () => { if (rootCache.get(cwd) === p) rootCache.delete(cwd); },
  );
  return p;
}

/** In-process serialisation per root_key: the daemon is the only writer, so
 *  this makes find-claim-create race-free without a UNIQUE index. */
const inflight = new Map<string, Promise<string>>();

/** Resolve the project row id for `cwd` (creating or claiming it). */
export async function ensureProjectForCwd(store: SurrealStore, cwd: string): Promise<{ projectId: string; root: ProjectRoot }> {
  const root = await resolveProjectRoot(cwd);
  let pending = inflight.get(root.rootKey);
  if (!pending) {
    pending = store.ensureProjectByRoot(root.rootKey, root.rootPath, root.name)
      .finally(() => inflight.delete(root.rootKey));
    inflight.set(root.rootKey, pending);
  }
  return { projectId: await pending, root };
}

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
 * A store can be connected and not available: its schema apply failed, or
 * has not finished. The tools and hooks that do not ask isAvailable() run
 * against such a store all the same, and until 0.9.4 they ran, and wrote,
 * without a project for as long as it stayed that way. Resolving from the cwd
 * can create or claim the project row, which is left to a store whose schema
 * is in place; so through such a store a session with a cwd gets the project
 * that already exists for the directory (existingProjectForCwd), and one
 * without a cwd gets its row's project as above. The row is not used for a
 * session that has a cwd: a conversation that has moved to another project's
 * directory would get, and keep, the project it started in. That holds for a
 * session whose cwd is reported while its row is being read, too: the row's
 * answer is dropped (recoverSessionProject) and the cwd route taken next.
 */
export async function ensureSessionProject(
  store: SurrealStore,
  session: SessionState,
): Promise<string> {
  if (session.projectId) return session.projectId;
  if (!session.cwd) {
    const fromRow = await recoverSessionProject(store, session);
    // Still no cwd, or a hook resolved the project meanwhile: that is the
    // answer. A cwd reported while the row was being read decides instead
    // (the row's answer was not applied), by the cwd route below. The two
    // routes are taken one after the other, each once at most: neither
    // calls the other.
    if (session.projectId || !session.cwd) return session.projectId || fromRow;
  }
  if (!store.isAvailable()) return existingProjectForCwd(store, session, session.cwd);
  try {
    const { projectId, root } = await ensureProjectForCwd(store, session.cwd);
    if (!projectId || session.projectId) return session.projectId || projectId;
    session.projectId = projectId;
    log.info(`[project] session ${session.sessionId} resolved lazily to ${projectId} (${root.name})`);
    if (session.surrealSessionId) {
      await store.stampSessionProject(session.surrealSessionId, projectId)
        .catch((e) => swallow.warn("project:stampSession", e));
    }
    return projectId;
  } catch (e) {
    swallow.warn("project:ensureSessionProject", e);
    return "";
  }
}

/** Ids used when a caller sends no session id (hooks, the daemon's tool
 *  wrapper, the single-process server). They name no one session, so a
 *  session row carrying one says nothing about who is calling. */
export const SHARED_SESSION_IDS: ReadonlySet<string> = new Set(["default", "daemon-default", "mcp-default"]);

/** How long a lookup may take through a store that is not available, the git
 *  call that names a directory's root included. Such a store can be
 *  reconnecting, and trying its schema again, on every query; a lookup with
 *  no answer by then gives up for this call and remembers nothing, so that it
 *  holds a tool call or the Stop hook for this long at most, or twice that
 *  for a call whose session is given its directory while its row is being
 *  read, since the directory's lookup follows the row's. (An answer of
 *  "no project" that does arrive is remembered for a session with no
 *  directory, as through any store: see recoverSessionProject.) */
export const UNAVAILABLE_LOOKUP_MS = 3_000;

/** `p`, or a rejection after `ms`. The timer is cleared either way, and `p`
 *  keeps its handlers, so a late rejection is not an unhandled one. */
function withinMs<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${what} gave no answer within ${ms}ms`)), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

/**
 * The project this session's own row records, for a session that has neither
 * a project nor a cwd. A definite "none" (no row for this id, no project on
 * it, or a project that is gone) is remembered on the session object so a
 * session that really has no project costs one lookup, not one per call; a
 * failed lookup is not remembered and is tried again. Never looked up for a
 * shared fallback id. Never throws. "" as well, with nothing applied and
 * nothing remembered, when the session has a cwd by the time the row answers.
 *
 * The lookup is two reads and is made whenever the store is connected: this
 * process need not have applied the schema, though the tables have to exist
 * in the database. Without a connection nothing is looked up and nothing is
 * remembered. Through a store that is not available it waits
 * UNAVAILABLE_LOOKUP_MS at most.
 */
async function recoverSessionProject(store: SurrealStore, session: SessionState): Promise<string> {
  if (session.projectRecoveryMissed || !session.sessionId || SHARED_SESSION_IDS.has(session.sessionId)) return "";
  try {
    const available = store.isAvailable();
    if (!available && !store.isConnected()) return "";
    const lookup = store.projectOfSession(session.sessionId);
    const projectId = await (available ? lookup : withinMs(lookup, UNAVAILABLE_LOOKUP_MS, "the session's project lookup"));
    if (session.projectId) return session.projectId; // a hook resolved it meanwhile
    // A hook reported the session's cwd while its row was being read: the
    // cwd decides, as for any session that has one. The row's answer is not
    // applied and no miss is remembered; the caller goes on to the cwd route
    // (ensureSessionProject). Applied here, the row's project was kept by a
    // session with a cwd whenever the row answered before the cwd route did.
    if (session.cwd) return "";
    if (!projectId) {
      session.projectRecoveryMissed = true;
      return "";
    }
    session.projectId = projectId;
    log.info(`[project] session ${session.sessionId} has no cwd yet (state lost in a restart or reap); project ${projectId} restored from its session row`);
    return projectId;
  } catch (e) {
    swallow.warn("project:recoverSessionProject", e);
    return "";
  }
}

/**
 * The project that already exists for this session's cwd, read through a
 * store that is connected but not available. It is the first step of the cwd
 * route (the oldest project row carrying the directory's root key), so it
 * never names a project that route would not. Nothing is written: no project
 * row is created or claimed and the session row is not stamped. A directory
 * with no such row resolves to nothing, is asked for again on the next call,
 * and is resolved by the cwd route once the store is available; so does one
 * whose project is still a row from before root keys, which that route
 * claims by name (a write). Waits UNAVAILABLE_LOOKUP_MS at most, git
 * included. Never throws.
 */
async function existingProjectForCwd(store: SurrealStore, session: SessionState, cwd: string): Promise<string> {
  try {
    if (!store.isConnected()) return "";
    // One limit for both steps: git can take GIT_TIMEOUT_MS to say which
    // root the directory belongs to, and an answer it did not give in time
    // is not cached, so every call would wait for it again.
    const { root, projectId } = await withinMs(
      resolveProjectRoot(cwd).then(async (r) => ({ root: r, projectId: await store.findProjectByRoot(r.rootKey) })),
      UNAVAILABLE_LOOKUP_MS,
      "the directory's project lookup",
    );
    if (!projectId || session.projectId) return session.projectId || "";
    session.projectId = projectId;
    log.info(`[project] session ${session.sessionId} resolved to ${projectId} (${root.name}), which exists for its directory; the store is connected but not available`);
    return projectId;
  } catch (e) {
    swallow.warn("project:existingProjectForCwd", e);
    return "";
  }
}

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
export function adoptHookCwd(session: SessionState | undefined, payload: Record<string, unknown>): boolean {
  if (!session || session.cwd) return false;
  if (payload.laqrumcode_drain_session === true) return false;
  if (typeof payload.cwd !== "string" || !payload.cwd) return false;
  session.cwd = payload.cwd;
  return true;
}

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
export async function restoreSessionCwd(
  store: SurrealStore,
  session: SessionState,
  payload: Record<string, unknown>,
): Promise<void> {
  if (!adoptHookCwd(session, payload)) return;
  if (!session.projectId) await ensureSessionProject(store, session);
}

/** Test-only: forget cached resolutions. */
export function __resetProjectIdentityForTest(): void {
  rootCache.clear();
  inflight.clear();
}
