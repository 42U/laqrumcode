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
 *  repo subdirectory into its own project for the daemon's whole life. */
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
 * Give a session its project if it has none. Uses only the session's own cwd
 * (reported by its hooks) — never the daemon's cwd, which belongs to no
 * project. Also stamps the session row when one exists. Never throws; on any
 * failure the session simply stays unscoped for this call and is retried on
 * the next one.
 */
export async function ensureSessionProject(
  store: SurrealStore,
  session: SessionState,
): Promise<string> {
  if (session.projectId) return session.projectId;
  if (!session.cwd || !store.isAvailable()) return "";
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

/** Test-only: forget cached resolutions. */
export function __resetProjectIdentityForTest(): void {
  rootCache.clear();
  inflight.clear();
}
