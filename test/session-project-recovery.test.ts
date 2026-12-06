/**
 * 0.9.4 — a session keeps its project when the daemon loses its in-memory
 * state (daemon restart, stale-session reap, LRU eviction).
 *
 * A session's project was resolved only from its working directory, and the
 * working directory is reported only by the SessionStart and UserPromptSubmit
 * hooks. After a daemon restart in the middle of a turn the session object is
 * recreated empty, so until the next prompt every MCP tool call ran with no
 * project: `record_finding` / `supersede` wrote unscoped rows (visible from
 * every project), and `supersede` and `restore_superseded` refused the
 * session's own project-scoped rows as "another project's". (The recall tool
 * does not filter by project, so it was not affected.) Observed on the live
 * graph right after the 0.9.3 upgrade restarted the daemon.
 *
 * The session's own row in the database (kc_session_id + project_id, stamped
 * when a hook last resolved the project) already says which project it is in.
 * These tests run against a real SurrealDB (skipped when none is reachable).
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { readFile } from "node:fs/promises";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { createServer, connect as netConnect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { CONNECTION_REPLACED, QUERY_DEADLINE_MS, STORE_CLOSED, STORE_CLOSED_NOT_CONNECTED, STORE_CLOSED_NOT_SENT, SurrealStore, isRetryableSurrealError } from "../src/engine/surreal.js";
import { adoptHookCwd, ensureSessionProject, resolveProjectRoot, restoreSessionCwd, SHARED_SESSION_IDS, UNAVAILABLE_LOOKUP_MS, __resetProjectIdentityForTest } from "../src/engine/project-identity.js";
import { isIgnoredProject, _resetPrivacyCache, type PrivacyConfig } from "../src/engine/redact.js";
import { GlobalPluginState, SessionState as RealSessionState } from "../src/engine/state.js";
import { handleStop } from "../src/hook-handlers/stop.js";
import { handlePreCompact } from "../src/hook-handlers/pre-compact.js";
import { registerHookHandler, startHttpApi, stopHttpApi } from "../src/http-api.js";
import { log } from "../src/engine/log.js";
import { unixSocketPathFits } from "../src/shared/net.js";
import { orphanProject, runDeferredCleanup } from "../src/engine/deferred-cleanup.js";
import { adoptSessionRowProject, handleFetchPendingWork, handleCommitWorkResults } from "../src/tools/pending-work.js";
import { backfillSessionScopedProjectIds, recoverDaemonOrphans, recoverProjectIdRows } from "../src/engine/recovery.js";
import { handleRestoreSuperseded, resetRestoreBudgets, NOT_FOUND_HERE } from "../src/tools/restore-superseded.js";
import { handleRecordFinding } from "../src/tools/record-finding.js";
import type { SessionState } from "../src/engine/state.js";

// A stand-in for git, for one directory at a time: it does not answer until
// the caller's own timeout would have killed it. git for every other
// directory, and everything else in child_process, is the real thing.
const slowGit = vi.hoisted(() => ({ cwd: "", calls: 0 }));
vi.mock("node:child_process", async (importActual) => {
  const actual = await importActual<typeof import("node:child_process")>();
  const { promisify } = await import("node:util");
  type Done = (err: Error | null, stdout: string, stderr: string) => void;
  const execFile = ((...args: unknown[]) => {
    const opts = args[2] as { cwd?: string; timeout?: number } | undefined;
    if (args[0] === "git" && slowGit.cwd && opts?.cwd === slowGit.cwd) {
      slowGit.calls++;
      setTimeout(() => (args[3] as Done)(Object.assign(new Error("git was killed by its timeout"), { killed: true, signal: "SIGTERM", code: null }), "", ""), opts.timeout ?? 0);
      return undefined as never;
    }
    return (actual.execFile as unknown as (...a: unknown[]) => unknown)(...args);
  }) as unknown as typeof actual.execFile;
  Object.defineProperty(execFile, promisify.custom, { value: (actual.execFile as unknown as Record<symbol, unknown>)[promisify.custom] });
  return { ...actual, execFile };
});

const URL = process.env.SURREAL_URL ?? "ws://127.0.0.1:8000/rpc";
const USER = process.env.SURREAL_USER ?? "root";
const PASS = process.env.SURREAL_PASS ?? "root";
const TEST_NS = "laqrum_test";
const TEST_DB = `spr_test_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SCHEMA = join(REPO, "src", "engine", "schema.surql");

let store: SurrealStore | undefined;
const dirs: string[] = [];
function dir(prefix: string): string {
  const d = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(d);
  return d;
}
/** A session object as the daemon creates it: nothing but its id. */
function fresh(sessionId: string, fields: Partial<SessionState> = {}): SessionState {
  return { sessionId, projectId: "", cwd: "", surrealSessionId: "", ...fields } as unknown as SessionState;
}
/** What the hooks do for a live session: resolve the project from the cwd and
 *  write the session row that carries it. Returns the project id. */
async function liveSession(sessionId: string, cwd: string): Promise<string> {
  const s = fresh(sessionId, { cwd });
  const projectId = await ensureSessionProject(store!, s);
  expect(projectId).toMatch(/^project:/);
  await store!.ensureSessionRow(sessionId, "agent:test", projectId);
  return projectId;
}

beforeAll(async () => {
  store = new SurrealStore({
    url: URL,
    get httpUrl() { return URL.replace("ws://", "http://").replace("wss://", "https://").replace("/rpc", ""); },
    user: USER, pass: PASS, ns: TEST_NS, db: TEST_DB,
  });
  try {
    await Promise.race([
      store.initialize(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("SurrealDB connect timeout after 10s")), 10_000)),
    ]);
  } catch (e) {
    // eslint-disable-next-line no-console
    console.warn("SurrealDB not available, skipping session-project-recovery tests:", (e as Error).message);
    store = undefined;
    return;
  }
  await store.queryExec(await readFile(SCHEMA, "utf8"));
}, 30_000);

afterAll(async () => {
  for (const d of dirs) { try { rmSync(d, { recursive: true, force: true }); } catch { /* ok */ } }
  if (!store) return;
  try { await store.queryExec(`REMOVE DATABASE ${TEST_DB}`); } catch { /* ok */ }
  try { await store.dispose(); } catch { /* ok */ }
}, 15_000);

beforeEach(() => { __resetProjectIdentityForTest(); resetRestoreBudgets(); });

// A test given its own timeout keeps it (until 0.9.4 it was dropped: every
// one of them ran under 30 seconds).
function itDb(name: string, fn: () => Promise<void>, timeout = 30_000) {
  it(name, async (ctx) => { if (!store) return ctx.skip(); await fn(); }, timeout);
}

describe("a session keeps its project across a daemon restart", () => {
  itDb("a recreated session with no cwd gets the project its own session row records", async () => {
    const project = await liveSession("spr-restart", dir("spr-a-"));
    // The daemon restarts: the session object is new, and no hook has
    // reported a cwd yet. This is what the first tool call after it sees.
    const after = fresh("spr-restart");
    expect(await ensureSessionProject(store!, after)).toBe(project);
    expect(after.projectId).toBe(project);
  });

  itDb("the tool that refused the session's own row now reaches it", async () => {
    // The observed symptom, end to end at the handler: a project-scoped row
    // written by this session, then a restart, then a tool call on that row.
    const project = await liveSession("spr-symptom", dir("spr-b-"));
    await store!.queryExec(`CREATE memory:spr_own SET text = 'a note this session wrote', status = 'active', project_id = $p`, { p: project });
    const state = { store } as unknown as GlobalPluginState;
    const call = async (s: SessionState) => JSON.parse((await handleRestoreSuperseded(state, s, { id: "memory:spr_own" })).content[0].text);

    // Without a project the row is "not found" (the refusal that was observed).
    const projectless = await call(fresh("spr-symptom"));
    expect(projectless.skipped[0].reason).toContain(NOT_FOUND_HERE);

    // What the daemon does before every tool call: resolve, then call.
    const after = fresh("spr-symptom");
    await ensureSessionProject(store!, after);
    const scoped = await call(after);
    expect(scoped.skipped[0].reason).toBe("not_superseded"); // found; simply not superseded
  });

  itDb("the most recent session row with a project wins, and another session's row is never used", async () => {
    const older = await liveSession("spr-two-rows", dir("spr-c-"));
    const other = await liveSession("spr-someone-else", dir("spr-d-"));
    expect(other).not.toBe(older);
    // A later SessionStart of the same Claude session, in another project.
    await store!.queryExec(`CREATE session SET agent_id = 'agent:test', kc_session_id = 'spr-two-rows', project_id = $p, started_at = time::now() + 1h`, { p: other });
    // …and a newer row with no project at all, which must not hide it.
    await store!.queryExec(`CREATE session SET agent_id = 'agent:test', kc_session_id = 'spr-two-rows', started_at = time::now() + 2h`);
    expect(await ensureSessionProject(store!, fresh("spr-two-rows"))).toBe(other);
    expect(await ensureSessionProject(store!, fresh("spr-someone-else"))).toBe(other);
    expect(await ensureSessionProject(store!, fresh("spr-nobody"))).toBe("");
  });

  itDb("a session with no row, or a row with no project, stays unscoped", async () => {
    await store!.queryExec(`CREATE session SET agent_id = 'agent:test', kc_session_id = 'spr-no-project'`);
    const a = fresh("spr-no-project");
    expect(await ensureSessionProject(store!, a)).toBe("");
    expect(a.projectId).toBe("");
    // An auto-drain session has a random id and never gets a session row.
    const b = fresh("0f6a3f0e-2f4d-4c57-9d0e-5f6f3b1c2a10");
    expect(await ensureSessionProject(store!, b)).toBe("");
    expect(b.projectId).toBe("");
    expect(await ensureSessionProject(store!, fresh(""))).toBe("");
  });

  itDb("a project that no longer exists is not handed back", async () => {
    await store!.queryExec(`CREATE project:spr_gone SET name = 'gone'`);
    await store!.queryExec(`CREATE session SET agent_id = 'agent:test', kc_session_id = 'spr-dangling', project_id = project:spr_gone`);
    expect(await ensureSessionProject(store!, fresh("spr-dangling"))).toBe("project:spr_gone");
    await store!.queryExec(`DELETE project:spr_gone`);
    expect(await ensureSessionProject(store!, fresh("spr-dangling"))).toBe("");
  });

  itDb("a value in project_id that is not a project id is ignored", async () => {
    await store!.queryExec(`CREATE memory:spr_decoy SET text = 'x', status = 'active'`);
    await store!.queryExec(`CREATE session SET agent_id = 'agent:test', kc_session_id = 'spr-bad-1', project_id = 'memory:spr_decoy'`);
    await store!.queryExec(`CREATE session SET agent_id = 'agent:test', kc_session_id = 'spr-bad-2', project_id = 'project:x; DELETE memory'`);
    await store!.queryExec(`CREATE session SET agent_id = 'agent:test', kc_session_id = 'spr-bad-3', project_id = ''`);
    for (const id of ["spr-bad-1", "spr-bad-2", "spr-bad-3"]) expect(await ensureSessionProject(store!, fresh(id)), id).toBe("");
    const left = await store!.queryFirst<{ id: string }>(`SELECT id FROM memory:spr_decoy`);
    expect(left.length).toBe(1);
  });

  itDb("a session that reports a cwd is resolved from the cwd, as before", async () => {
    const first = await liveSession("spr-cwd", dir("spr-e-"));
    const elsewhere = dir("spr-f-");
    const s = fresh("spr-cwd", { cwd: elsewhere });
    const now = await ensureSessionProject(store!, s);
    expect(now).toMatch(/^project:/);
    expect(now).not.toBe(first); // the cwd decides when there is one
  });

  itDb("a session that already has a project is never re-pointed", async () => {
    await liveSession("spr-sticky", dir("spr-g-"));
    const s = fresh("spr-sticky", { projectId: "project:already" });
    expect(await ensureSessionProject(store!, s)).toBe("project:already");
  });
});

// No database needed: the lookup's bookkeeping, with a stand-in store.
describe("recovery bookkeeping", () => {
  const mockStore = (projectOfSession: (id: string) => Promise<string>) => {
    const fn = vi.fn(projectOfSession);
    const ensureProjectByRoot = vi.fn(async () => "project:from_cwd");
    return { store: { isAvailable: () => true, projectOfSession: fn, ensureProjectByRoot, stampSessionProject: vi.fn(async () => undefined) } as never, fn, ensureProjectByRoot };
  };

  it("asks for the session's own id and nothing else, and never falls back to a cwd it was not given", async () => {
    const { store: st, fn, ensureProjectByRoot } = mockStore(async () => "project:mine");
    const s = fresh("claude-session-1");
    expect(await ensureSessionProject(st, s)).toBe("project:mine");
    expect(s.projectId).toBe("project:mine");
    expect(fn.mock.calls).toEqual([["claude-session-1"]]);
    expect(ensureProjectByRoot).not.toHaveBeenCalled();
    // resolved: later calls do not look anything up
    await ensureSessionProject(st, s);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("a definite 'no project' is looked up once per session object, not on every tool call", async () => {
    const { store: st, fn } = mockStore(async () => "");
    const s = fresh("claude-session-2");
    for (let i = 0; i < 5; i++) expect(await ensureSessionProject(st, s)).toBe("");
    expect(fn).toHaveBeenCalledTimes(1);
    expect(s.projectId).toBe("");
    // …and the cwd route still works afterwards, when a hook reports one
    s.cwd = dir("spr-late-cwd-");
    expect(await ensureSessionProject(st, s)).toBe("project:from_cwd");
  });

  it("a failed lookup is not remembered: the next call tries again", async () => {
    let n = 0;
    const { store: st, fn } = mockStore(async () => { if (n++ === 0) throw new Error("db briefly away"); return "project:later"; });
    const s = fresh("claude-session-3");
    expect(await ensureSessionProject(st, s)).toBe(""); // never throws
    expect(s.projectId).toBe("");
    expect(await ensureSessionProject(st, s)).toBe("project:later");
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("a project a hook set while the lookup was running is kept", async () => {
    const s = fresh("claude-session-4");
    const { store: st } = mockStore(async () => { s.projectId = "project:from_hook"; return "project:from_row"; });
    expect(await ensureSessionProject(st, s)).toBe("project:from_hook");
    expect(s.projectId).toBe("project:from_hook");
  });

  it("does nothing when the store has no connection or the session has no id, and remembers no miss", async () => {
    const fn = vi.fn(async () => "project:x");
    const s = fresh("claude-session-5");
    expect(await ensureSessionProject({ isAvailable: () => false, isConnected: () => false, projectOfSession: fn } as never, s)).toBe("");
    expect(s.projectRecoveryMissed).toBeFalsy();
    expect(await ensureSessionProject({ isAvailable: () => true, projectOfSession: fn } as never, fresh(""))).toBe("");
    expect(fn).not.toHaveBeenCalled();
    // the same session object is asked for as soon as the store has a connection
    expect(await ensureSessionProject({ isAvailable: () => false, isConnected: () => true, projectOfSession: fn } as never, s)).toBe("project:x");
    expect(fn.mock.calls).toEqual([["claude-session-5"]]);
  });

  it("a store that is connected but not available is still asked for a session that has no directory", async () => {
    const fn = vi.fn(async () => "project:mine");
    const findProjectByRoot = vi.fn(async () => "project:of_dir");
    const degraded = { isAvailable: () => false, isConnected: () => true, projectOfSession: fn, findProjectByRoot } as never;
    const lost = fresh("claude-session-6");
    expect(await ensureSessionProject(degraded, lost)).toBe("project:mine");
    expect(lost.projectId).toBe("project:mine");
    expect(fn.mock.calls).toEqual([["claude-session-6"]]);
    expect(findProjectByRoot).not.toHaveBeenCalled();
  });

  it("an answer of \"no project\" through such a store is remembered, as through any store: the session is not asked for again", async () => {
    const row = vi.fn(async () => "");
    const degraded = { isAvailable: () => false, isConnected: () => true, projectOfSession: row } as never;
    const s = fresh("claude-session-6b");
    expect(await ensureSessionProject(degraded, s)).toBe("");
    expect(s.projectRecoveryMissed).toBe(true);
    expect(await ensureSessionProject(degraded, s)).toBe("");
    expect(row).toHaveBeenCalledTimes(1);
  });

  it("through such a store a session with a directory gets the project that exists for the directory: read-only, and never its row's", async () => {
    const where = dir("spr-deg-");
    const { rootKey } = await resolveProjectRoot(where);
    const row = vi.fn(async () => "project:the_row_says");
    const findProjectByRoot = vi.fn(async () => "project:of_dir");
    const ensureProjectByRoot = vi.fn(async () => "project:created");
    const stampSessionProject = vi.fn(async () => undefined);
    const degraded = { isAvailable: () => false, isConnected: () => true, projectOfSession: row, findProjectByRoot, ensureProjectByRoot, stampSessionProject } as never;
    const s = fresh("claude-session-7", { cwd: where, surrealSessionId: "session:abc" });
    expect(await ensureSessionProject(degraded, s)).toBe("project:of_dir");
    expect(s.projectId).toBe("project:of_dir");
    expect(findProjectByRoot.mock.calls).toEqual([[rootKey]]);
    // nothing is created, claimed or stamped, and the row is not consulted
    expect(ensureProjectByRoot).not.toHaveBeenCalled();
    expect(stampSessionProject).not.toHaveBeenCalled();
    expect(row).not.toHaveBeenCalled();
  });

  it("a directory with no project yet resolves to nothing there (not to the row's project), is asked for again, and gets its project once the store is available", async () => {
    const row = vi.fn(async () => "project:the_row_says");
    const findProjectByRoot = vi.fn(async () => "");
    const ensureProjectByRoot = vi.fn(async () => "project:from_cwd");
    let available = false;
    const st = { isAvailable: () => available, isConnected: () => true, projectOfSession: row, findProjectByRoot, ensureProjectByRoot, stampSessionProject: vi.fn(async () => undefined) } as never;
    const s = fresh("claude-session-8", { cwd: dir("spr-deg2-") });
    for (let i = 0; i < 3; i++) expect(await ensureSessionProject(st, s)).toBe("");
    expect(findProjectByRoot).toHaveBeenCalledTimes(3); // no miss is remembered
    expect(s.projectRecoveryMissed).toBeFalsy();
    expect(s.projectId).toBe("");
    expect(row).not.toHaveBeenCalled();
    expect(ensureProjectByRoot).not.toHaveBeenCalled();
    available = true;
    expect(await ensureSessionProject(st, s)).toBe("project:from_cwd");
    expect(ensureProjectByRoot).toHaveBeenCalledTimes(1);
  });

  it("without a connection a session with a directory is not looked up either, and a project a hook set meanwhile is kept", async () => {
    const findProjectByRoot = vi.fn(async () => "project:of_dir");
    const s = fresh("claude-session-9", { cwd: dir("spr-deg3-") });
    expect(await ensureSessionProject({ isAvailable: () => false, isConnected: () => false, findProjectByRoot } as never, s)).toBe("");
    expect(findProjectByRoot).not.toHaveBeenCalled();
    const racing = { isAvailable: () => false, isConnected: () => true, findProjectByRoot: async () => { s.projectId = "project:from_hook"; return "project:of_dir"; } } as never;
    expect(await ensureSessionProject(racing, s)).toBe("project:from_hook");
    expect(s.projectId).toBe("project:from_hook");
  });

  it("a directory reported while the session's row is being read decides the project: the row's answer is not applied, whichever answer comes first", async () => {
    const hold = <T,>() => { let release!: (v: T) => void; const p = new Promise<T>((r) => { release = r; }); return { p, release }; };
    const turn = () => new Promise<void>((r) => setImmediate(r));
    const racing = (id: string) => {
      const row = hold<string>(), ofDir = hold<string>(), asked = hold<void>();
      const ensureProjectByRoot = vi.fn(() => { asked.release(); return ofDir.p; });
      const stampSessionProject = vi.fn(async (..._a: unknown[]) => undefined);
      const projectOfSession = vi.fn(() => row.p);
      const st = { isAvailable: () => true, isConnected: () => true, projectOfSession, ensureProjectByRoot, stampSessionProject } as never;
      return { row, ofDir, asked, projectOfSession, ensureProjectByRoot, stampSessionProject, st, s: fresh(id, { surrealSessionId: "session:abc" }) };
    };

    // The row answers first. Until 0.9.4's last fix the session kept the row's project, directory or not.
    {
      const r = racing("claude-session-race-1");
      const toolCall = ensureSessionProject(r.st, r.s);   // no directory yet: the row is read
      r.s.cwd = dir("spr-race1-");                        // the next prompt reports the directory
      const prompt = ensureSessionProject(r.st, r.s);     // and resolves from it
      await r.asked.p;                                    // the directory's resolution is under way
      r.row.release("project:the_row_says");
      await turn();
      expect(r.s.projectId).toBe("");                     // the row's answer is not applied
      r.ofDir.release("project:of_dir");
      expect(await Promise.all([toolCall, prompt])).toEqual(["project:of_dir", "project:of_dir"]);
      expect(r.s.projectId).toBe("project:of_dir");
      expect(r.stampSessionProject.mock.calls).toEqual([["session:abc", "project:of_dir"]]);
      expect(r.s.projectRecoveryMissed).toBeFalsy();
      // each route once: the row is read once, and the two calls share one resolution of the directory
      expect([r.projectOfSession.mock.calls.length, r.ensureProjectByRoot.mock.calls.length]).toEqual([1, 1]);
    }

    // The directory answers first: as before, what the hook resolved is kept.
    {
      const r = racing("claude-session-race-2");
      const toolCall = ensureSessionProject(r.st, r.s);
      r.s.cwd = dir("spr-race2-");
      const prompt = ensureSessionProject(r.st, r.s);
      await r.asked.p;
      r.ofDir.release("project:of_dir");
      expect(await prompt).toBe("project:of_dir");
      r.row.release("project:the_row_says");
      expect(await toolCall).toBe("project:of_dir");
      expect(r.s.projectId).toBe("project:of_dir");
      // the waiting call does not resolve the directory a second time
      expect([r.projectOfSession.mock.calls.length, r.ensureProjectByRoot.mock.calls.length]).toEqual([1, 1]);
    }

    // A row with no project, and a directory by the time it says so: no miss is remembered, the directory decides.
    {
      const r = racing("claude-session-race-3");
      const toolCall = ensureSessionProject(r.st, r.s);
      r.s.cwd = dir("spr-race3-");
      r.row.release("");
      await r.asked.p;                                    // the tool call itself asks for the directory's project
      r.ofDir.release("project:of_dir");
      expect(await toolCall).toBe("project:of_dir");
      expect(r.s.projectRecoveryMissed).toBeFalsy();
      expect([r.projectOfSession.mock.calls.length, r.ensureProjectByRoot.mock.calls.length]).toEqual([1, 1]);
    }

    // The directory arrives with no call of its own (the Stop hook restores it): the waiting call resolves from it.
    {
      const r = racing("claude-session-race-4");
      const toolCall = ensureSessionProject(r.st, r.s);
      r.s.cwd = dir("spr-race4-");
      r.row.release("project:the_row_says");
      await r.asked.p;
      r.ofDir.release("project:of_dir");
      expect(await toolCall).toBe("project:of_dir");
      expect(r.s.projectId).toBe("project:of_dir");
      expect([r.projectOfSession.mock.calls.length, r.ensureProjectByRoot.mock.calls.length]).toEqual([1, 1]);
    }

    // Through a store that is not available: the directory's existing project, read only; nothing is created or stamped.
    {
      const row = hold<string>();
      const projectOfSession = vi.fn(() => row.p);
      const findProjectByRoot = vi.fn(async () => "project:of_dir");
      const ensureProjectByRoot = vi.fn(async () => "project:created");
      const stampSessionProject = vi.fn(async () => undefined);
      const degraded = { isAvailable: () => false, isConnected: () => true, projectOfSession, findProjectByRoot, ensureProjectByRoot, stampSessionProject } as never;
      const s = fresh("claude-session-race-5", { surrealSessionId: "session:abc" });
      const toolCall = ensureSessionProject(degraded, s);
      s.cwd = dir("spr-race5-");
      row.release("project:the_row_says");
      expect(await toolCall).toBe("project:of_dir");
      expect(s.projectId).toBe("project:of_dir");
      expect(ensureProjectByRoot).not.toHaveBeenCalled();
      expect(stampSessionProject).not.toHaveBeenCalled();
      expect([projectOfSession.mock.calls.length, findProjectByRoot.mock.calls.length]).toEqual([1, 1]);
    }

    // No directory by the time the row answers: the row's project, as before.
    {
      const r = racing("claude-session-race-6");
      const toolCall = ensureSessionProject(r.st, r.s);
      r.row.release("project:the_row_says");
      expect(await toolCall).toBe("project:the_row_says");
      expect(r.s.projectId).toBe("project:the_row_says");
      expect(r.ensureProjectByRoot).not.toHaveBeenCalled();
    }
  });

  it("never throws, whatever the store lacks or does", async () => {
    // a stand-in with no isConnected at all, and lookups that throw
    const bare = { isAvailable: () => false } as never;
    await expect(ensureSessionProject(bare, fresh("claude-session-10"))).resolves.toBe("");
    await expect(ensureSessionProject(bare, fresh("claude-session-11", { cwd: dir("spr-deg4-") }))).resolves.toBe("");
    const boom = { isAvailable: () => false, isConnected: () => true, projectOfSession: async () => { throw new Error("db away"); }, findProjectByRoot: async () => { throw new Error("db away"); } } as never;
    const a = fresh("claude-session-12"), b = fresh("claude-session-13", { cwd: dir("spr-deg5-") });
    await expect(ensureSessionProject(boom, a)).resolves.toBe("");
    await expect(ensureSessionProject(boom, b)).resolves.toBe("");
    expect(a.projectRecoveryMissed).toBeFalsy();
  });

  it("through a store that is not available a lookup waits UNAVAILABLE_LOOKUP_MS at most, and one given up remembers nothing; an available store is not cut short", async () => {
    expect(UNAVAILABLE_LOOKUP_MS).toBe(3_000);
    // Only the timers the cap uses are faked: git (which names the directory's
    // root) runs for real, and is waited for with setImmediate.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const never = () => new Promise<string>(() => {});
      const row = vi.fn(never), byRoot = vi.fn(never);
      const degraded = { isAvailable: () => false, isConnected: () => true, projectOfSession: row, findProjectByRoot: byRoot } as never;
      for (const [label, s, fn] of [["the row", fresh("claude-session-14"), row], ["the directory", fresh("claude-session-15", { cwd: dir("spr-deg6-") }), byRoot]] as const) {
        let out: string | undefined;
        void ensureSessionProject(degraded, s).then((v) => { out = v; });
        for (let i = 0; i < 200_000 && fn.mock.calls.length === 0; i++) await new Promise<void>((r) => setImmediate(r));
        expect(fn, label).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(UNAVAILABLE_LOOKUP_MS - 1);
        expect(out, label).toBeUndefined();
        await vi.advanceTimersByTimeAsync(1);
        expect(out, label).toBe("");
        expect(s.projectId, label).toBe("");
        expect(s.projectRecoveryMissed, label).toBeFalsy();
      }
      // the same lookup through an available store is waited for
      let late: string | undefined;
      let answer!: (v: string) => void;
      const available = { isAvailable: () => true, projectOfSession: () => new Promise<string>((r) => { answer = r; }) } as never;
      void ensureSessionProject(available, fresh("claude-session-16")).then((v) => { late = v; });
      await vi.advanceTimersByTimeAsync(UNAVAILABLE_LOOKUP_MS * 10);
      expect(late).toBeUndefined();
      answer("project:slow");
      await vi.advanceTimersByTimeAsync(0);
      expect(late).toBe("project:slow");
    } finally {
      vi.useRealTimers();
    }
  });

  it("the limit covers the git call that names the directory's root, not only the query after it", async () => {
    // git is given 2 seconds of its own, and an answer it did not give in
    // time is not cached. Outside the limit a call was held for 2 + 3 seconds,
    // every time.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const turn = () => new Promise<void>((r) => setImmediate(r));
    try {
      const d = dir("spr-deg7-");
      slowGit.cwd = d;
      slowGit.calls = 0;
      const byRoot = vi.fn(() => new Promise<string>(() => {}));
      const degraded = { isAvailable: () => false, isConnected: () => true, findProjectByRoot: byRoot } as never;
      const s = fresh("claude-session-cap-git", { cwd: d });
      let out: string | undefined;
      void ensureSessionProject(degraded, s).then((v) => { out = v; });
      expect(slowGit.calls).toBe(1);               // git is asked at once
      await vi.advanceTimersByTimeAsync(2_000);    // and gives no answer for its whole 2 seconds
      for (let i = 0; i < 200_000 && byRoot.mock.calls.length === 0; i++) await turn();
      expect(byRoot).toHaveBeenCalledTimes(1);     // then the query is made, and is never answered
      await vi.advanceTimersByTimeAsync(UNAVAILABLE_LOOKUP_MS - 2_000 - 1);
      expect(out).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(out).toBe("");                        // 3 seconds after the call
      expect(s.projectId).toBe("");

      // the next call asks git again, and is held no longer
      let again: string | undefined;
      void ensureSessionProject(degraded, s).then((v) => { again = v; });
      expect(slowGit.calls).toBe(2);
      await vi.advanceTimersByTimeAsync(UNAVAILABLE_LOOKUP_MS - 1);
      expect(again).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(again).toBe("");
    } finally {
      slowGit.cwd = "";
      vi.useRealTimers();
    }
  });

  // A known limit, older than 0.9.4 and stated in the changelog: this test
  // says what happens, not what should.
  it("known limit: a git that gives no answer in its 2 seconds makes the directory itself the root, and through an available store the session keeps that project", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const turn = () => new Promise<void>((r) => setImmediate(r));
    try {
      // a directory below a repository's root: git, when it answers, names the root
      const repo = dir("spr-slowgit-");
      await new Promise<void>((res, rej) => spawn("git", ["init", "-q", repo]).on("exit", (c) => (c === 0 ? res() : rej(new Error("git init failed")))).on("error", rej));
      const below = join(repo, "packages", "one");
      mkdirSync(below, { recursive: true });
      const ensureProjectByRoot = vi.fn(async (_key: string, rootPath: string) => `project:for_${rootPath === realpathSync(below) ? "the_subdirectory" : "the_repository"}`);
      const st = { isAvailable: () => true, ensureProjectByRoot, stampSessionProject: vi.fn(async () => undefined) } as never;
      slowGit.cwd = below;
      slowGit.calls = 0;
      const s = fresh("claude-session-slow-git", { cwd: below });
      let out: string | undefined;
      void ensureSessionProject(st, s).then((v) => { out = v; });
      await vi.advanceTimersByTimeAsync(2_000);
      for (let i = 0; i < 200_000 && out === undefined; i++) await turn();
      expect(out).toBe("project:for_the_subdirectory");
      expect(s.projectId).toBe("project:for_the_subdirectory");
      // git answers from now on; another session in the same directory gets the repository's project
      slowGit.cwd = "";
      const other = fresh("claude-session-fast-git", { cwd: below });
      let second: string | undefined;
      void ensureSessionProject(st, other).then((v) => { second = v; });
      for (let i = 0; i < 200_000 && second === undefined; i++) await turn();
      expect(second).toBe("project:for_the_repository");
      // and the first session is not asked again: it keeps the subdirectory's
      expect(await ensureSessionProject(st, s)).toBe("project:for_the_subdirectory");
      expect(ensureProjectByRoot).toHaveBeenCalledTimes(2);
    } finally {
      slowGit.cwd = "";
      vi.useRealTimers();
    }
  });

  it("a lookup that answers, or fails, before the limit leaves no timer behind", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const before = vi.getTimerCount();
      const quick = { isAvailable: () => false, isConnected: () => true, projectOfSession: async () => "project:quick", findProjectByRoot: async () => "project:quick" } as never;
      expect(await ensureSessionProject(quick, fresh("claude-session-cap-1"))).toBe("project:quick");
      expect(vi.getTimerCount()).toBe(before);
      expect(await ensureSessionProject(quick, fresh("claude-session-cap-2", { cwd: dir("spr-deg8-") }))).toBe("project:quick");
      expect(vi.getTimerCount()).toBe(before);
      const failing = { isAvailable: () => false, isConnected: () => true, projectOfSession: async () => { throw new Error("db away"); }, findProjectByRoot: async () => { throw new Error("db away"); } } as never;
      expect(await ensureSessionProject(failing, fresh("claude-session-cap-3"))).toBe("");
      expect(vi.getTimerCount()).toBe(before);
      expect(await ensureSessionProject(failing, fresh("claude-session-cap-4", { cwd: dir("spr-deg9-") }))).toBe("");
      expect(vi.getTimerCount()).toBe(before);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("which session row decides", () => {
  itDb("the row started most recently wins, whatever order the rows are stored or last touched in", async () => {
    const a = await liveSession("spr-order-seed-a", dir("spr-h-"));
    const b = await liveSession("spr-order-seed-b", dir("spr-i-"));
    const c = await liveSession("spr-order-seed-c", dir("spr-j-"));
    expect(new Set([a, b, c]).size).toBe(3);
    // Explicit ids so the winner is neither first nor last in id order, and
    // the oldest row is the one touched last (last_active).
    await store!.queryExec(`CREATE session:spr_ord_a SET agent_id = 'agent:test', kc_session_id = 'spr-order', project_id = $p, started_at = time::now() - 3h, last_active = time::now() + 10h`, { p: a });
    await store!.queryExec(`CREATE session:spr_ord_m SET agent_id = 'agent:test', kc_session_id = 'spr-order', project_id = $p, started_at = time::now() + 5h, last_active = time::now() - 5h`, { p: b });
    await store!.queryExec(`CREATE session:spr_ord_z SET agent_id = 'agent:test', kc_session_id = 'spr-order', project_id = $p, started_at = time::now() + 1h, last_active = time::now()`, { p: c });
    for (let i = 0; i < 3; i++) expect(await store!.projectOfSession("spr-order")).toBe(b);
  });

  itDb("a newer row whose project_id is a stored NULL does not hide the session's project", async () => {
    const p = await liveSession("spr-null", dir("spr-k-"));
    await store!.queryExec(`CREATE session SET agent_id = 'agent:test', kc_session_id = 'spr-null', project_id = NULL, started_at = time::now() + 1h`);
    const stored = await store!.queryFirst<{ n: number }>(`SELECT count() AS n FROM session WHERE kc_session_id = 'spr-null' AND project_id = NULL GROUP ALL`);
    expect(stored[0]?.n).toBe(1); // the NULL really is stored
    expect(await store!.projectOfSession("spr-null")).toBe(p);
  });

  itDb("when the newest row's project is gone, an older row is not used instead", async () => {
    const older = await liveSession("spr-newer-gone", dir("spr-l-"));
    await store!.queryExec(`CREATE project:spr_gone2 SET name = 'gone2'`);
    await store!.queryExec(`CREATE session SET agent_id = 'agent:test', kc_session_id = 'spr-newer-gone', project_id = project:spr_gone2, started_at = time::now() + 1h`);
    expect(await store!.projectOfSession("spr-newer-gone")).toBe("project:spr_gone2");
    await store!.queryExec(`DELETE project:spr_gone2`);
    expect(await store!.projectOfSession("spr-newer-gone")).toBe("");
    expect(older).toMatch(/^project:/);
  });

  itDb("project_id stored as a record link and as a string both resolve", async () => {
    await store!.queryExec(`CREATE project:spr_link SET name = 'link'`);
    await store!.queryExec(`CREATE session SET agent_id = 'agent:test', kc_session_id = 'spr-as-link', project_id = project:spr_link`);
    await store!.queryExec(`CREATE session SET agent_id = 'agent:test', kc_session_id = 'spr-as-string', project_id = 'project:spr_link'`);
    expect(await store!.projectOfSession("spr-as-link")).toBe("project:spr_link");
    expect(await store!.projectOfSession("spr-as-string")).toBe("project:spr_link");
  });
});

// ── No database below this line: these run everywhere, CI included ──────

/** A real SurrealStore whose three query methods are stand-ins. */
function fakeStore(opts: {
  queryFirst?: (sql: string, b?: Record<string, unknown>) => unknown[] | Promise<unknown[]>;
  queryBatch?: (stmts: string[], b?: Record<string, unknown>) => unknown[][] | Promise<unknown[][]>;
} = {}) {
  const real = new SurrealStore({ url: "ws://127.0.0.1:0/rpc", ns: "t", db: "t", user: "u", pass: "p" } as never, { skipSupervisorRegister: true });
  const queryFirst = vi.fn(async (sql: string, b?: Record<string, unknown>) => (opts.queryFirst ? await opts.queryFirst(sql, b) : []));
  const queryBatch = vi.fn(async (stmts: string[], b?: Record<string, unknown>) => (opts.queryBatch ? await opts.queryBatch(stmts, b) : stmts.map(() => [])));
  const s = real as unknown as Record<string, unknown>;
  s.queryFirst = queryFirst;
  s.queryExec = vi.fn(async () => undefined);
  s.queryBatch = queryBatch;
  s.isAvailable = () => true;
  return { store: real, queryFirst, queryBatch };
}
const flat = (sql: unknown) => String(sql).replace(/\s+/g, " ").trim();

describe("projectOfSession: what it asks the database and what it accepts", () => {
  it("looks up by the session id as a bound value, newest row with a project first", async () => {
    const hostile = "x' OR true; DELETE session; --";
    const { store: st, queryFirst } = fakeStore({ queryFirst: (sql) => (sql.includes("FROM session") ? [{ project_id: "project:abc123" }] : [{ id: "project:abc123" }]) });
    expect(await st.projectOfSession(hostile)).toBe("project:abc123");
    expect(queryFirst).toHaveBeenCalledTimes(2);
    const [sql, bindings] = queryFirst.mock.calls[0];
    expect(flat(sql)).toBe("SELECT project_id, started_at FROM session WHERE kc_session_id = $kc AND project_id != NONE AND project_id != NULL ORDER BY started_at DESC LIMIT 1");
    expect(bindings).toEqual({ kc: hostile });
    expect(String(sql)).not.toContain("DELETE");
    // then checks that the project still exists, by its validated id
    expect(flat(queryFirst.mock.calls[1][0])).toBe("SELECT id FROM project:abc123");
  });

  it("accepts a record link as well as a string", async () => {
    const link = { tb: "project", id: "abc", toString: () => "project:abc" };
    const { store: st } = fakeStore({ queryFirst: (sql) => (sql.includes("FROM session") ? [{ project_id: link }] : [{ id: "project:abc" }]) });
    expect(await st.projectOfSession("s")).toBe("project:abc");
  });

  it("returns '' when the project row is gone", async () => {
    const { store: st, queryFirst } = fakeStore({ queryFirst: (sql) => (sql.includes("FROM session") ? [{ project_id: "project:abc" }] : []) });
    expect(await st.projectOfSession("s")).toBe("");
    expect(queryFirst).toHaveBeenCalledTimes(2);
  });

  it("ignores any stored value that is not exactly a project record id, without a second query and without throwing", async () => {
    const bad: unknown[] = [
      "", " ", "memory:abc", "task:abc", "project:", "project", "xproject:abc", "project:abc; DELETE memory", "project:abc DELETE",
      "project:abc\n", "project:abc\nDELETE memory", " project:abc", "project:a b", "project:\u27e8p\u27e9", "project:a-b", "project:abc.name", 42, true, {}, [],
    ];
    for (const value of bad) {
      const { store: st, queryFirst } = fakeStore({ queryFirst: (sql) => (sql.includes("FROM session") ? [{ project_id: value }] : [{ id: "project:abc" }]) });
      await expect(st.projectOfSession("s"), JSON.stringify(value)).resolves.toBe("");
      expect(queryFirst, JSON.stringify(value)).toHaveBeenCalledTimes(1);
    }
    // null / undefined / no row at all
    for (const rows of [[], [{}], [{ project_id: null }], [{ project_id: undefined }]]) {
      const { store: st, queryFirst } = fakeStore({ queryFirst: () => rows });
      await expect(st.projectOfSession("s")).resolves.toBe("");
      expect(queryFirst).toHaveBeenCalledTimes(1);
    }
  });

  it("findProjectByRoot is one read: the oldest project row that carries the root key", async () => {
    const { store: st, queryFirst } = fakeStore({ queryFirst: () => [{ id: "project:abc", created_at: "2026-01-01T00:00:00Z" }] });
    expect(await st.findProjectByRoot("k1")).toBe("project:abc");
    expect(queryFirst.mock.calls.length).toBe(1);
    expect(flat(queryFirst.mock.calls[0][0])).toBe("SELECT id, created_at FROM project WHERE root_key = $rk ORDER BY created_at ASC LIMIT 1");
    expect(queryFirst.mock.calls[0][1]).toEqual({ rk: "k1" });
    const none = fakeStore({ queryFirst: () => [] });
    expect(await none.store.findProjectByRoot("k2")).toBe("");
    // and it is the first thing the creating route asks, with the same statement
    const creating = fakeStore({ queryFirst: () => [{ id: "project:abc", created_at: "x" }] });
    expect(await creating.store.ensureProjectByRoot("k3", "/somewhere", "somewhere")).toBe("project:abc");
    expect(creating.queryFirst.mock.calls.length).toBe(1);
    expect(flat(creating.queryFirst.mock.calls[0][0])).toBe("SELECT id, created_at FROM project WHERE root_key = $rk ORDER BY created_at ASC LIMIT 1");
  });

  it("asks nothing for an empty session id", async () => {
    const { store: st, queryFirst } = fakeStore();
    expect(await st.projectOfSession("")).toBe("");
    expect(queryFirst).not.toHaveBeenCalled();
  });

  it("a database error reaches the caller, which keeps the session unscoped and tries again next time", async () => {
    let fail = true;
    const { store: st } = fakeStore({ queryFirst: (sql) => { if (fail) throw new Error("connection lost"); return sql.includes("FROM session") ? [{ project_id: "project:abc" }] : [{ id: "project:abc" }]; } });
    await expect(st.projectOfSession("s")).rejects.toThrow("connection lost");
    const s = fresh("claude-session-6");
    expect(await ensureSessionProject(st, s)).toBe("");
    expect(s.projectRecoveryMissed).toBeFalsy();
    fail = false;
    expect(await ensureSessionProject(st, s)).toBe("project:abc");
  });

  it("never looks up a shared fallback id: it names no one session", async () => {
    expect([...SHARED_SESSION_IDS].sort()).toEqual(["daemon-default", "default", "mcp-default"]);
    for (const id of SHARED_SESSION_IDS) {
      const { store: st, queryFirst } = fakeStore({ queryFirst: (sql) => (sql.includes("FROM session") ? [{ project_id: "project:abc" }] : [{ id: "project:abc" }]) });
      const s = fresh(id);
      expect(await ensureSessionProject(st, s), id).toBe("");
      expect(s.projectId, id).toBe("");
      expect(queryFirst, id).not.toHaveBeenCalled();
    }
  });
});

describe("a recreated session gets its working directory back from its next hook", () => {
  const cfg = (...ignoreProjects: string[]): PrivacyConfig => ({ redactPatterns: [], ignorePaths: [], ignoreProjects });

  it("takes the directory from the payload when the session has none", () => {
    const s = fresh("claude-session-7");
    expect(adoptHookCwd(s, { session_id: "claude-session-7", cwd: "/work/client-x/app", hook_event_name: "Stop" })).toBe(true);
    expect(s.cwd).toBe("/work/client-x/app");
  });

  it("until then the ignore rules cannot match the session; afterwards they do", () => {
    // What ingestTurn checks before storing a turn (context-assembler.ts).
    const ignored = (s: SessionState, c: PrivacyConfig) => isIgnoredProject({ id: s.projectId, cwd: s.cwd }, c);
    for (const rule of ["client-x", "/work/client-x", "app"]) {
      const s = fresh("claude-session-8", { projectId: "project:recovered" });
      expect(ignored(s, cfg(rule)), rule).toBe(false); // the gap: no directory, nothing to match
      adoptHookCwd(s, { cwd: "/work/client-x/app" });
      expect(ignored(s, cfg(rule)), rule).toBe(true);
      expect(ignored(s, cfg("some-other-project")), rule).toBe(false);
    }
  });

  it("leaves a session that has a directory alone", () => {
    const s = fresh("claude-session-9", { cwd: "/work/real" });
    expect(adoptHookCwd(s, { cwd: "/work/elsewhere" })).toBe(false);
    expect(s.cwd).toBe("/work/real");
  });

  it("never gives a background extraction session a directory", () => {
    const s = fresh("0f6a3f0e-2f4d-4c57-9d0e-5f6f3b1c2a10");
    expect(adoptHookCwd(s, { cwd: "/home/u/.laqrumcode/cache/drain", laqrumcode_drain_session: true })).toBe(false);
    expect(s.cwd).toBe("");
  });

  it("ignores a payload without a usable directory, and an unknown session", () => {
    for (const cwd of [undefined, null, "", 42, {}, ["/x"]]) {
      const s = fresh("claude-session-10");
      expect(adoptHookCwd(s, { cwd }), JSON.stringify(cwd)).toBe(false);
      expect(s.cwd).toBe("");
    }
    expect(adoptHookCwd(undefined, { cwd: "/x" })).toBe(false);
  });
});

describe("the dispatchers call it", () => {
  const daemon = readFileSync(join(REPO, "src", "daemon", "index.ts"), "utf8");
  const legacy = readFileSync(join(REPO, "src", "mcp-server.ts"), "utf8");
  const between = (src: string, from: string, to: string) => {
    const a = src.indexOf(from);
    const b = src.indexOf(to, a);
    expect(a, from).toBeGreaterThan(-1);
    expect(b, to).toBeGreaterThan(a);
    return src.slice(a, b);
  };
  const RESOLVE = "if (!session.projectId) await ensureSessionProject(globalState.store, session);";

  it("the daemon resolves the session's project before every tool handler runs", () => {
    const wrap = between(daemon, "const wrapToolHandler = (", "// All tool handlers wired through");
    const got = wrap.indexOf("const session = globalState.getOrCreateSession(sessionId, sessionId);");
    const resolved = wrap.indexOf(RESOLVE);
    const run = wrap.indexOf("runGuardedTool(handlerName, args, (a) => handler(state, session, a))");
    expect(got).toBeGreaterThan(-1);
    expect(resolved).toBeGreaterThan(got);
    expect(run).toBeGreaterThan(resolved);
    // one wrapper, and every registered tool goes through it
    expect(daemon.split("const wrapToolHandler = (").length - 1).toBe(1);
    const registered = daemon.match(/server\.register\("tool\.[A-Za-z]+",[^\n]*/g) ?? [];
    expect(registered.length).toBeGreaterThan(10);
    for (const line of registered) expect(line).toMatch(/^server\.register\("tool\.[A-Za-z]+", wrapToolHandler\(/);
  });

  it("every client the store makes is one it can release", () => {
    // The constructor and the reconnect both go through newClient(); a client
    // made any other way could not be let go when its close does not complete.
    const store = readFileSync(join(REPO, "src", "engine", "surreal.ts"), "utf8");
    const factory = between(store, "function newClient(): Surreal {", "\n}\n");
    expect(store.split("new Surreal(").length - 1).toBe(2);
    expect(factory.split("new Surreal(").length - 1).toBe(2);
    expect(store.split("this.db = newClient();").length - 1).toBe(2);
    expect(store.split(/this\.db = (?!newClient\(\);)/).length - 1).toBe(0);
  });

  it("the daemon closes its maintenance connection when that connection's start-up fails", () => {
    // initialize() throws when the schema apply fails after a connect that
    // succeeded; the connection then stayed open, unused, for the daemon's life.
    const block = between(daemon, "let maintenanceStore: SurrealStore | undefined;", "// 0.8.5: defer + gate bootstrap-maintenance");
    const caught = block.indexOf("} catch (e) {");
    expect(caught).toBeGreaterThan(-1);
    expect(block.slice(caught)).toContain("await maintenanceStore?.dispose().catch(() => {});");
    expect(block.slice(0, caught)).toContain("maintenanceStore = new SurrealStore(config.surreal, { skipSupervisorRegister: true });");
  });

  it("so does the single-process server", () => {
    const call = between(legacy, "async function handleToolCall(", "\n}\n");
    const got = call.indexOf("const session = getSession();");
    const resolved = call.indexOf(RESOLVE);
    const run = call.indexOf("runGuardedTool(name, args,");
    expect(got).toBeGreaterThan(-1);
    expect(resolved).toBeGreaterThan(got);
    expect(run).toBeGreaterThan(resolved);
  });

  it("hooks reach the daemon over the HTTP route, and that route runs the Stop handler itself", () => {
    // hook-proxy.cjs (what hooks.json invokes) posts /hook/<event>; the daemon
    // and the single-process server register the handler functions for it
    // directly. The directory hand-back is inside handleStop, so it does not
    // depend on which route delivered the hook.
    const proxy = readFileSync(join(REPO, "hooks", "scripts", "hook-proxy.cjs"), "utf8");
    expect(proxy).toContain("path: `/hook/${eventName}`");
    for (const src of [daemon, legacy]) {
      expect(src).toContain('registerHookHandler("stop", handleStop);');
    }
    expect(daemon).toContain('server.register("hook.stop", wrapHookHandler(handleStop));');
  });

  it("the daemon answers 'still initializing' instead of running a tool while the store is starting", () => {
    const wrap = between(daemon, "const wrapToolHandler = (", "// All tool handlers wired through");
    const gate = wrap.indexOf("if (!globalState || globalState.store.isStarting()) {");
    const answer = wrap.indexOf("text: `laqrumcode daemon is still initializing (phase=${bootstrapPhase}, ${elapsed}s elapsed). Try again shortly.`,");
    const got = wrap.indexOf("const session = globalState.getOrCreateSession(sessionId, sessionId);");
    expect(gate).toBeGreaterThan(-1);
    expect(answer).toBeGreaterThan(gate);
    expect(got).toBeGreaterThan(answer);
    // it is the wrapper's only test of globalState, and it comes first
    expect(wrap.split("if (!globalState").length - 1).toBe(1);
    expect(wrap.slice(wrap.indexOf("return async (params: unknown) => {"), gate).replace(/^\s*\/\/.*$/gm, "").trim()).toBe("return async (params: unknown) => {");
  });

  it("the JSON-RPC hook route answers nothing while the store is starting, as before the daemon has its state", () => {
    const wrap = between(daemon, "const wrapHookHandler = (", 'server.register("hook.sessionStart"');
    const gate = wrap.indexOf("if (!globalState || globalState.store.isStarting()) {");
    const empty = wrap.indexOf("return {};");
    const run = wrap.indexOf("return await handler(globalState, payload);");
    expect(gate).toBeGreaterThan(-1);
    expect(empty).toBeGreaterThan(gate);
    expect(run).toBeGreaterThan(empty);
    expect(wrap.split("if (!globalState").length - 1).toBe(1);
    expect(wrap.split("return {};").length - 1).toBe(1);
    // one wrapper, and every registered hook method goes through it
    const registered = daemon.match(/server\.register\("hook\.[A-Za-z]+",[^\n]*/g) ?? [];
    expect(registered.length).toBeGreaterThan(8);
    for (const line of registered) expect(line).toMatch(/^server\.register\("hook\.[A-Za-z]+", wrapHookHandler\(/);
  });

  it("the store's first connect is the first thing the daemon waits for once it can serve a tool, and hooks are served only after it", () => {
    // isStarting() covers the window only if nothing can run between the
    // daemon creating its state (from when the wrapper lets a call through)
    // and calling initialize(): no await in between.
    const gap = between(daemon, "globalState = new GlobalPluginState(config, store, embeddings);", "await store.initialize();");
    // comments out (block comments first, then line comments); code that
    // shares a line with a comment stays
    const code = gap.replace(/\/\*[\s\S]*?\*\//g, "").split(/\r?\n/).map((l) => l.replace(/(^|\s)\/\/.*$/, "")).filter((l) => l.trim());
    expect(code.length).toBeGreaterThan(20);
    expect(code.filter((l) => /\bawait\b/.test(l))).toEqual([]);
    // one first connect of the main store, and the hook API starts after it
    expect(daemon.split("await store.initialize();").length - 1).toBe(1);
    const apiStarts = [...daemon.matchAll(/startHttpApi\(/g)].map((m) => m.index ?? -1);
    expect(apiStarts.length).toBe(1); // awaited or not, there is one start
    for (const at of apiStarts) expect(at).toBeGreaterThan(daemon.indexOf("await store.initialize();"));
    // the two gates are the only mentions of the flag: nothing replaces it
    expect(daemon.match(/\bisStarting\b/g)?.length).toBe(2);
  });

  it("the single-process server runs no tool before its whole boot is done", () => {
    const call = between(legacy, "async function handleToolCall(", "\n}\n");
    const gate = call.indexOf('if (!globalState || bootstrapPhase !== "ready") {');
    expect(gate).toBeGreaterThan(-1);
    expect(call.indexOf("const session = getSession();")).toBeGreaterThan(gate);
    expect(legacy.indexOf('setBootstrapPhase("ready");')).toBeGreaterThan(legacy.indexOf("await store.initialize();"));
    expect(legacy.split('setBootstrapPhase("ready");').length - 1).toBe(1);
    // and the phase is set nowhere but through that function
    const assigns = legacy.split(/\r?\n/).filter((l) => /\bbootstrapPhase\s*(:[^=]*)?=(?!=)/.test(l)).map((l) => l.trim());
    expect(assigns).toEqual(['let bootstrapPhase: BootstrapPhase = "starting";', "bootstrapPhase = p;"]);
  });

  it("the conversation's last texts are set only after the session has its directory", () => {
    // PreCompact flushes session.lastUserText and session.lastAssistantText and
    // takes no directory of its own. That is safe only while every place that
    // sets those fields gives the session its directory first, so that the
    // ignore_projects rules apply to whatever is flushed. This is a census of
    // every line of src that could set one of them: an assignment (plain,
    // compound, bracket access, or with the value on the next line) and an
    // object-literal key (Object.assign, a spread). If it fails, look at the
    // new line: a new writer of the session's field must set the directory
    // before the text. A destructuring assignment is not seen.
    const SRC = join(REPO, "src");
    const NAMES = "(lastUserText|lastAssistantText)";
    const ASSIGN = new RegExp("(?:\\.|\\[\\s*[\"'`])" + NAMES + "(?:[\"'`]\\s*\\])?\\s*(?:\\*\\*|\\|\\||&&|\\?\\?|[-+*/%&|^])?=(?!=)", "g");
    const KEY = new RegExp("(?:^|[{,(\\s])" + NAMES + "\\s*:", "g");
    const census = (text: string, file: string): string[] => {
      const found: string[] = [];
      for (const line of text.split(/\r?\n/)) {
        if (/^\s*(\*|\/\*)/.test(line)) continue;          // block-comment line
        const code = line.replace(/\/\/.*$/, "");           // drop a line comment
        for (const m of code.matchAll(ASSIGN)) found.push(`${file}: assign ${m[1]}`);
        for (const m of code.matchAll(KEY)) found.push(`${file}: key ${m[1]}`);
      }
      return found;
    };
    // The census itself, on the forms it must and must not report.
    expect(census([
      "session.lastUserText = x;", "session.lastAssistantText += x;", "session.lastUserText ??= x;",
      'session["lastAssistantText"] = x;', "session.lastUserText =", "Object.assign(session, { lastAssistantText: x });",
      "s = { ...session, lastUserText: x };",
    ].join("\n"), "f")).toEqual([
      "f: assign lastUserText", "f: assign lastAssistantText", "f: assign lastUserText",
      "f: assign lastAssistantText", "f: assign lastUserText", "f: key lastAssistantText", "f: key lastUserText",
    ]);
    expect(census([
      "// session.lastUserText = x;", " * session.lastAssistantText = x", "if (session.lastUserText === x) {}",
      "if (session.lastAssistantText !== x && session.lastUserText == y) {}", "const q = session.lastUserText;",
      "f(c ? session.lastUserText : session.lastAssistantText);", "ingest(session.lastAssistantText); // session.lastUserText = x",
    ].join("\r\n"), "f")).toEqual([]);

    const writers: string[] = [];
    const walk = (d: string) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const p = join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith(".ts")) writers.push(...census(readFileSync(p, "utf8"), relative(SRC, p).split(sep).join("/")));
      }
    };
    walk(SRC);
    expect(writers.sort()).toEqual([
      // The handoff file is a different object, written at session end after
      // its own ignore_projects check; its type and its parser:
      "engine/handoff-file.ts: key lastAssistantText",
      "engine/handoff-file.ts: key lastAssistantText",
      "engine/handoff-file.ts: key lastUserText",
      "engine/handoff-file.ts: key lastUserText",
      "hook-handlers/session-end.ts: key lastAssistantText",
      "hook-handlers/session-end.ts: key lastUserText",
      // The session's own fields:
      "hook-handlers/stop.ts: assign lastAssistantText",
      "hook-handlers/user-prompt-submit.ts: assign lastUserText",
    ]);
    const stop = readFileSync(join(SRC, "hook-handlers", "stop.ts"), "utf8");
    expect(stop.indexOf("await restoreSessionCwd(store, session, payload);")).toBeGreaterThan(0);
    expect(stop.indexOf("await restoreSessionCwd(store, session, payload);")).toBeLessThan(stop.indexOf("session.lastAssistantText = assistantText"));
    const prompt = readFileSync(join(SRC, "hook-handlers", "user-prompt-submit.ts"), "utf8");
    const setsCwd = prompt.indexOf('if (typeof payload.cwd === "string" && payload.cwd) session.cwd = payload.cwd;');
    expect(setsCwd).toBeGreaterThan(0);
    expect(setsCwd).toBeLessThan(prompt.indexOf("session.lastUserText = userPrompt"));
  });
});

// ── The store's first connect ────────────────────────────────────────────
// The store reports itself available only once its schema has been applied.
// Until then (and until its next reconnect, when the schema apply fails) a
// connected store still answers queries, and the tools that do not ask run
// and write. The project lookup did ask, and was skipped: found by the live
// check of the fix above (the tool call that followed the daemon restart
// still had no project) and, for the store whose schema apply failed, in
// review. Three changes. Through a connected store that is not available a
// session is still given its project, read-only: its row's when it has no
// directory, the one that exists for its directory when it has. The daemon
// runs no tool while the store's first connect is in flight (before the
// connection is up there is nothing to look the project up with). And that
// first connect always ends.

describe("no tool call is served while the store's first connect is in flight", () => {
  const offline = () => new SurrealStore({ url: "ws://127.0.0.1:0/rpc", ns: "t", db: "t", user: "u", pass: "p" } as never, { skipSupervisorRegister: true }) as unknown as {
    isStarting(): boolean; isAvailable(): boolean; isConnected(): boolean; initialize(): Promise<boolean>;
    connectWithTimeout: () => Promise<void>; applySchemaWithRetry: () => Promise<void>;
  };
  const turn = () => new Promise<void>((r) => setImmediate(r));

  it("the store is starting from the call to initialize() until the connect fails", async () => {
    const st = offline();
    expect(st.isStarting()).toBe(false);
    let fail!: (e: Error) => void;
    st.connectWithTimeout = () => new Promise<void>((_, reject) => { fail = reject; });
    const init = st.initialize().then(() => "connected", (e: Error) => e.message);
    expect(st.isStarting()).toBe(true);
    await turn();
    expect(st.isStarting()).toBe(true);
    expect(st.isAvailable()).toBe(false);
    // Not connected yet: there is nothing to look a session's project up
    // with, which is why the daemon holds tool calls back for this long.
    expect(st.isConnected()).toBe(false);
    const lookup = vi.spyOn(st as unknown as SurrealStore, "projectOfSession");
    const early = fresh("claude-session-boot");
    expect(await ensureSessionProject(st as unknown as SurrealStore, early)).toBe("");
    expect(lookup).not.toHaveBeenCalled();
    expect(early.projectRecoveryMissed).toBeFalsy();
    fail(new Error("connection refused"));
    expect(await init).toBe("connection refused");
    expect(st.isStarting()).toBe(false);
    expect(st.isAvailable()).toBe(false);
  });

  it("or until the schema has been applied, not merely until it is connected", async () => {
    const st = offline();
    let applied!: () => void;
    let failSchema!: (e: Error) => void;
    st.connectWithTimeout = async () => undefined;
    st.applySchemaWithRetry = () => new Promise<void>((res, rej) => { applied = res; failSchema = rej; });
    const init = st.initialize();
    await turn();                       // connected; the schema apply is in flight
    expect(st.isStarting()).toBe(true);
    applied();
    expect(await init).toBe(true);
    expect(st.isStarting()).toBe(false);
    // already initialized: a later call connects nothing and is not a start
    const again = st.initialize();
    expect(st.isStarting()).toBe(false);
    expect(await again).toBe(false);

    // a schema apply that fails ends the start too (degraded mode)
    const st2 = offline();
    st2.connectWithTimeout = async () => undefined;
    st2.applySchemaWithRetry = () => new Promise<void>((res, rej) => { applied = res; failSchema = rej; });
    const init2 = st2.initialize().then(() => "applied", (e: Error) => e.message);
    await turn();
    expect(st2.isStarting()).toBe(true);
    failSchema(new Error("schema deadline"));
    expect(await init2).toBe("schema deadline");
    expect(st2.isStarting()).toBe(false);
  });

  // A schema apply that a UNIQUE index rejects writes a diagnostic row. That
  // write went through queryExec: when it hit its deadline during the first
  // connect it started a reconnect, whose own schema apply came back to the
  // same write and waited for that reconnect. Neither settled. The store said
  // "starting" for good (the daemon then runs no tool, and never starts the
  // API its hooks come through), and on a running store every later query
  // hung. Found in review of the gate above.
  type Wedged = ReturnType<typeof offline> & {
    db: { query: unknown; close: unknown; connect: unknown };
    runSchema: () => Promise<void>;
    zombieSuspect: boolean;
    queryFirst(sql: string): Promise<unknown[]>;
  };
  const UNIQUE = "Database index `x_unique` already contains 'a', with record `t:1`";
  const wedged = (write: "deadline" | "ok") => {
    const st = offline() as unknown as Wedged;
    const seen = { connects: 0, schema: 0, queries: [] as Array<{ sql: string; data?: Record<string, unknown> }> };
    st.connectWithTimeout = async () => {
      seen.connects++;
      Object.defineProperty(st.db, "isConnected", { configurable: true, get: () => true });
      st.db.close = async () => undefined;
      st.db.query = (sql: string, b?: { data?: Record<string, unknown> }) => {
        seen.queries.push({ sql, data: b?.data });
        return write === "ok" ? Promise.resolve([[]]) : Promise.reject(new Error("SurrealDB query deadline exceeded after 60000ms"));
      };
    };
    st.runSchema = async () => { seen.schema++; throw new Error(UNIQUE); };
    const records = () => seen.queries.filter((q) => q.sql.includes("maintenance_runs"));
    return { st, seen, records };
  };
  // 3 seconds: under a test's own 5, so a hang reads NEVER SETTLED, not a timeout.
  const settled = (p: Promise<unknown>, ms = 3_000) => Promise.race([
    p.then(() => "resolved", (e: Error) => `rejected: ${e.message}`),
    new Promise<string>((r) => setTimeout(() => r("NEVER SETTLED"), ms)),
  ]);

  it("the first connect ends when a unique index rejects the schema and the diagnostic row cannot be written", async () => {
    const { st, seen, records } = wedged("deadline");
    expect(await settled(st.initialize())).toBe(`rejected: ${UNIQUE}`);
    expect(st.isStarting()).toBe(false);
    // one connect: nothing inside the first connect starts a reconnect
    expect(seen.connects).toBe(1);
    expect(seen.schema).toBe(1);
    expect(seen.queries.length).toBe(1);
    expect(records()[0].sql).toBe("USE NS t DB t; CREATE maintenance_runs CONTENT $data");
    expect(records()[0].data).toMatchObject({ job: "schema_apply_wedge", status: "error" });
    expect(String(records()[0].data?.error)).toContain("node scripts/predeploy-dedup.mjs --apply");
  });

  it("so does a reconnect of a store whose schema never applied, and the queries behind it", async () => {
    const { st, seen, records } = wedged("deadline");
    st.runSchema = async () => { seen.schema++; throw new Error("schema deadline"); };
    await st.initialize().catch(() => undefined); // degraded: connected, no schema
    expect(st.isAvailable()).toBe(false);
    expect(st.isConnected()).toBe(true);
    expect((st as unknown as { getInfo(): { connected: boolean } }).getInfo().connected).toBe(true); // connected, which is not the same as available
    st.runSchema = async () => { seen.schema++; throw new Error(UNIQUE); };
    // A query hits its deadline: the store reconnects, the schema is rejected
    // again, and the row is tried again because no write of it has succeeded.
    expect(await settled(st.queryFirst("RETURN 1"))).toMatch(/^rejected: SurrealDB query deadline exceeded/);
    expect(await settled(st.queryFirst("RETURN 2"))).toMatch(/^rejected: SurrealDB query deadline exceeded/);
    expect(seen.connects).toBeGreaterThan(1);
    expect(records().length).toBeGreaterThan(1);
  }, 30_000);

  it("the diagnostic row is written once per store, however often the schema is rejected", async () => {
    const { st, seen, records } = wedged("ok");
    expect(await settled(st.initialize())).toBe(`rejected: ${UNIQUE}`);
    expect(records().length).toBe(1);
    for (let i = 0; i < 3; i++) {
      st.zombieSuspect = true; // as after a query deadline: the next query reconnects and tries the schema again
      expect(await settled(st.queryFirst("RETURN 1"))).toBe("resolved");
    }
    expect(seen.schema).toBe(4);
    expect(records().length).toBe(1);
  });

  it("two rejections at once share one write of the diagnostic row, and a write that failed is tried again", async () => {
    type Recorder = Wedged & { recordSchemaWedgeRecovery(e: unknown): Promise<void> };
    const st = offline() as unknown as Recorder;
    const sent: string[] = [];
    let answer!: (v: unknown) => void;
    let fail!: (e: Error) => void;
    st.db.query = (sql: string) => { sent.push(sql); return new Promise((res, rej) => { answer = res; fail = rej; }); };
    // the first connect's schema apply and a reconnect's, rejected at the same time
    const done = [false, false];
    const both = Promise.all([0, 1].map((i) => st.recordSchemaWedgeRecovery(new Error(UNIQUE)).then(() => { done[i] = true; })));
    for (let i = 0; i < 20; i++) await turn();
    expect(sent.length).toBe(1);
    expect(done).toEqual([false, false]); // the second waits for the one write, as the first does
    fail(new Error("connection lost"));
    await both; // neither throws
    expect(done).toEqual([true, true]);
    // nothing was written, so the next rejection writes; once that has succeeded, no other does
    const third = st.recordSchemaWedgeRecovery(new Error(UNIQUE));
    await turn();
    expect(sent.length).toBe(2);
    answer([[]]);
    await third;
    await st.recordSchemaWedgeRecovery(new Error(UNIQUE));
    expect(sent.length).toBe(2);
    for (const sql of sent) expect(sql).toBe("USE NS t DB t; CREATE maintenance_runs CONTENT $data");
  });

  // A reconnect begins by closing the connection it replaces, and the client's
  // close() waits for the server to answer the close handshake. On a
  // connection the server has stopped answering on, which is what a reconnect
  // is for, that answer never comes: the reconnect stayed at its first step,
  // opened no new connection, and every query waited on it.
  it("a reconnect does not wait for a connection that never closes: 2 seconds, then a new one; nor does close()", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { st, seen } = wedged("ok");
      st.runSchema = async () => { seen.schema++; }; // a healthy store
      await st.initialize();
      expect(st.isAvailable()).toBe(true);
      let closes = 0;
      st.db.close = () => { closes++; return new Promise(() => {}); };
      st.zombieSuspect = true; // what a query that passed its deadline sets
      let out: string | undefined;
      void st.queryFirst("RETURN 1").then(() => { out = "answered"; }, (e: Error) => { out = e.message; });
      await vi.advanceTimersByTimeAsync(1_999);
      for (let i = 0; i < 20; i++) await turn();
      expect(out).toBeUndefined();
      expect(seen.connects).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      for (let i = 0; i < 200 && out === undefined; i++) await turn();
      expect(out).toBe("answered");
      expect(closes).toBe(1);
      expect(seen.connects).toBe(2);
      expect(st.zombieSuspect).toBe(false);

      // close() itself, at shutdown
      st.db.close = () => new Promise(() => {});
      let closed = false;
      void (st as unknown as { close(): Promise<void> }).close().then(() => { closed = true; });
      await vi.advanceTimersByTimeAsync(1_999);
      for (let i = 0; i < 20; i++) await turn();
      expect(closed).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      for (let i = 0; i < 200 && !closed; i++) await turn();
      expect(closed).toBe(true);
      // and a close() that throws, or is quick, is no different from before
      st.db.close = () => { throw new Error("already closed"); };
      await (st as unknown as { close(): Promise<void> }).close();
      st.db.close = async () => undefined;
      await (st as unknown as { close(): Promise<void> }).close();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  // The client's close() settles none of the calls it has pending. A query
  // left waiting on the replaced connection passed its own deadline later and
  // flagged the store's connection a zombie: the new, healthy one. That began
  // another reconnect, which left behind what was in flight on that
  // connection, and so on for as long as queries kept arriving. Found in
  // review, with the real store under steady load.
  it("a reconnect ends the queries still waiting on the connection it replaces, the new one answers them, and it is not replaced in turn", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { st, seen } = wedged("ok");
      st.runSchema = async () => { seen.schema++; };
      await st.initialize();
      // The connection goes silent: nothing sent on it is answered, and its
      // close(), like the client's, leaves what was sent on it pending.
      const sentOnOld: string[] = [];
      st.db.query = (sql: string) => { sentOnOld.push(sql); return new Promise(() => {}); };
      const out: Record<string, string> = {};
      const ask = async (name: string) => {
        void st.queryFirst(`RETURN '${name}'`).then(() => { out[name] = "answered"; }, (e: Error) => { out[name] = e.message; });
        for (let i = 0; i < 20; i++) await turn();
      };
      const third = Math.round(QUERY_DEADLINE_MS / 3);
      await ask("first");
      await vi.advanceTimersByTimeAsync(third);
      await ask("second");
      await vi.advanceTimersByTimeAsync(third);
      await ask("third");
      await vi.advanceTimersByTimeAsync(QUERY_DEADLINE_MS - 2 * third - 1);
      for (let i = 0; i < 20; i++) await turn();
      expect(out).toEqual({});
      expect(seen.connects).toBe(1);
      expect(sentOnOld.length).toBe(3);
      // The first passes its deadline: one reconnect, and all three are answered by the new connection.
      await vi.advanceTimersByTimeAsync(1);
      for (let i = 0; i < 400 && Object.keys(out).length < 3; i++) await turn();
      expect(out).toEqual({ first: "answered", second: "answered", third: "answered" });
      expect(seen.connects).toBe(2);
      expect(sentOnOld.length).toBe(3);
      expect(st.zombieSuspect).toBe(false);
      // The second and the third would have passed their own deadlines a
      // third and two thirds of one later. Nothing is waiting for them now.
      expect(vi.getTimerCount()).toBe(0);
      expect((st as unknown as { inFlight: Set<unknown> }).inFlight.size).toBe(0);
      await vi.advanceTimersByTimeAsync(QUERY_DEADLINE_MS);
      for (let i = 0; i < 20; i++) await turn();
      expect(seen.connects).toBe(2);
      expect(st.zombieSuspect).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a query ended a second time, as a retry, fails with the reason and is not run a third time", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { st, seen } = wedged("ok");
      st.runSchema = async () => { seen.schema++; };
      await st.initialize();
      // every connection is silent, this one and each that replaces it
      const sent: string[] = [];
      const silent = () => { st.db.query = (sql: string) => { sent.push(sql); return new Promise(() => {}); }; };
      const connect = st.connectWithTimeout;
      st.connectWithTimeout = async () => { await connect(); silent(); };
      silent();
      const out: Record<string, string> = {};
      const ask = async (name: string) => {
        void st.queryFirst(`RETURN '${name}'`).then(() => { out[name] = "answered"; }, (e: Error) => { out[name] = e.message; });
        for (let i = 0; i < 40; i++) await turn();
      };
      await ask("a");
      await vi.advanceTimersByTimeAsync(QUERY_DEADLINE_MS); // its deadline: a reconnect, and its one retry on the new connection
      for (let i = 0; i < 40; i++) await turn();
      expect(seen.connects).toBe(2);
      expect(sent.filter((q) => q.includes("'a'")).length).toBe(2);
      expect(out).toEqual({});
      st.zombieSuspect = true; // another query's deadline flags this connection too
      await ask("b");
      expect(seen.connects).toBe(3);
      expect(out).toEqual({ a: CONNECTION_REPLACED });
      expect(sent.filter((q) => q.includes("'a'")).length).toBe(2);
      expect(sent.filter((q) => q.includes("'b'")).length).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  // The order of a reconnect's steps. The queries of the old connection are
  // ended after its close is over or given up, and before the new connect.
  // The stand-in here answers a query while its close is still pending. The
  // real client cannot: Node's WebSocket delivers no message once its close()
  // has been called. With it the order decides only when those queries are
  // ended, never whether an answer is lost.
  it("a reconnect does not end the old connection's queries before its close is over: one the stand-in answers in that wait keeps its answer and is not sent again", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { st, seen } = wedged("ok");
      st.runSchema = async () => { seen.schema++; };
      await st.initialize();
      const sentOnOld: string[] = [];
      let answer: ((result: unknown) => void) | undefined;
      st.db.query = (sql: string) => { sentOnOld.push(sql); return new Promise((r) => { answer = r; }); };
      let closed: (() => void) | undefined;
      st.db.close = () => new Promise<void>((r) => { closed = r; });
      const out: Record<string, unknown> = {};
      const ask = async (name: string) => {
        void st.queryFirst(`RETURN '${name}'`).then((rows) => { out[name] = rows; }, (e: Error) => { out[name] = e.message; });
        for (let i = 0; i < 20; i++) await turn();
      };
      await ask("slow"); // in flight on the old connection
      st.zombieSuspect = true; // another query's deadline flags the connection
      await ask("next"); // begins the reconnect, which is waiting for the close
      expect(closed).toBeDefined();
      expect(seen.connects).toBe(1);
      expect(out).toEqual({});
      answer!([[{ from: "the old connection" }]]);
      for (let i = 0; i < 20; i++) await turn();
      expect(out).toEqual({ slow: [{ from: "the old connection" }] });
      closed!();
      for (let i = 0; i < 200 && !("next" in out); i++) await turn();
      expect(seen.connects).toBe(2);
      expect(out.next).toEqual([]); // the new connection's answer
      expect(sentOnOld.length).toBe(1);
      expect(seen.queries.filter((q) => q.sql.includes("'slow'")).length).toBe(0); // never sent on the new one
      expect(seen.queries.filter((q) => q.sql.includes("'next'")).length).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a reconnect that cannot connect fails the queries left on the old connection when it gives up, not at their own deadlines", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { st, seen } = wedged("ok");
      st.runSchema = async () => { seen.schema++; };
      await st.initialize();
      const sentOnOld: string[] = [];
      st.db.query = (sql: string) => { sentOnOld.push(sql); return new Promise(() => {}); };
      const out: Record<string, string> = {};
      const ask = async (name: string) => {
        void st.queryFirst(`RETURN '${name}'`).then(() => { out[name] = "answered"; }, (e: Error) => { out[name] = e.message; });
        for (let i = 0; i < 40; i++) await turn();
      };
      await ask("left"); // in flight on the old connection, its deadline QUERY_DEADLINE_MS away
      expect(vi.getTimerCount()).toBe(1);
      let attempts = 0;
      st.connectWithTimeout = async () => { attempts++; throw new Error("connection refused"); };
      st.zombieSuspect = true;
      await ask("next"); // begins the reconnect
      // The first attempt has failed. The query left on the old connection was
      // ended before that attempt was made: the only timer is the half second
      // to the second attempt, and its own deadline is gone.
      expect(attempts).toBe(1);
      expect(out).toEqual({});
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(500);
      for (let i = 0; i < 40; i++) await turn();
      expect(attempts).toBe(2);
      await vi.advanceTimersByTimeAsync(1_500);
      for (let i = 0; i < 200 && Object.keys(out).length < 2; i++) await turn();
      expect(attempts).toBe(3);
      expect(out).toEqual({ left: "SurrealDB reconnection failed", next: "SurrealDB reconnection failed" });
      expect(sentOnOld.length).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
      expect((st as unknown as { inFlight: Set<unknown> }).inFlight.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a reconnect that close() overtakes opens no connection, and one overtaken while it connects closes what it opened", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    type Closable = { close(): Promise<void> };
    try {
      // overtaken while it waits for the old connection to close
      const { st, seen } = wedged("ok");
      st.runSchema = async () => { seen.schema++; };
      await st.initialize();
      st.db.close = () => new Promise(() => {});
      st.zombieSuspect = true;
      let out: string | undefined;
      void st.queryFirst("RETURN 1").then(() => { out = "answered"; }, (e: Error) => { out = e.message; });
      await vi.advanceTimersByTimeAsync(1_000);
      void (st as unknown as Closable).close();
      for (let i = 0; i < 20; i++) await turn();
      expect(out).toBeUndefined(); // waiting on the reconnect, which is waiting for the close
      // A query made now is not given to the client that is still closing.
      // The real one takes such a call and never answers it; the stand-in
      // would answer.
      const before = seen.queries.length;
      let late: string | undefined;
      void st.queryFirst("RETURN 2").then(() => { late = "answered"; }, (e: Error) => { late = e.message; });
      for (let i = 0; i < 20; i++) await turn();
      expect(late).toBe(STORE_CLOSED_NOT_SENT);
      await vi.advanceTimersByTimeAsync(10_000);
      for (let i = 0; i < 100 && out === undefined; i++) await turn();
      expect(seen.connects).toBe(1);
      expect(out).toBe(STORE_CLOSED_NOT_SENT); // the one that waited on the reconnect is not sent either
      expect(seen.queries.length).toBe(before);
      expect(vi.getTimerCount()).toBe(0);

      // overtaken between two attempts
      const again = wedged("ok");
      again.st.runSchema = async () => { again.seen.schema++; };
      await again.st.initialize();
      again.st.zombieSuspect = true;
      let attempts = 0;
      again.st.connectWithTimeout = async () => { attempts++; throw new Error("connection refused"); };
      let failed: string | undefined;
      void again.st.queryFirst("RETURN 1").then(() => { failed = "answered"; }, (e: Error) => { failed = e.message; });
      for (let i = 0; i < 40; i++) await turn();
      expect(attempts).toBe(1); // the first attempt failed; the second is half a second away
      await (again.st as unknown as Closable).close();
      await vi.advanceTimersByTimeAsync(10_000);
      for (let i = 0; i < 100 && failed === undefined; i++) await turn();
      expect(attempts).toBe(1);
      expect(failed).toBe(STORE_CLOSED_NOT_SENT); // refused when the reconnect it waited on returned

      // overtaken while it connects: the connection it opened is closed again
      const b = wedged("ok");
      b.st.runSchema = async () => { b.seen.schema++; };
      await b.st.initialize();
      b.st.zombieSuspect = true;
      const connect = b.st.connectWithTimeout;
      let arrive: (() => void) | undefined;
      const closedAgain: unknown[] = [];
      b.st.connectWithTimeout = async () => {
        await new Promise<void>((r) => { arrive = r; });
        await connect();
        const opened = b.st.db;
        opened.close = async () => { closedAgain.push(opened); };
      };
      void b.st.queryFirst("RETURN 1").then(() => undefined, () => undefined);
      for (let i = 0; i < 100 && !arrive; i++) await turn();
      const connecting = b.st.db; // the new client, not connected yet
      await (b.st as unknown as Closable).close();
      arrive!();
      for (let i = 0; i < 100 && closedAgain.length === 0; i++) await turn();
      expect(b.seen.connects).toBe(2);
      expect(closedAgain).toEqual([connecting]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("close() shuts the store down before it waits for the connection to close: a query in that wait starts no reconnect", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { st, seen } = wedged("ok");
      st.runSchema = async () => { seen.schema++; };
      await st.initialize();
      let closes = 0;
      st.db.close = () => { closes++; return new Promise(() => {}); };
      void (st as unknown as { close(): Promise<void> }).close();
      for (let i = 0; i < 20; i++) await turn();
      expect(closes).toBe(1);
      // the connection looks down, which would send any query into a reconnect
      Object.defineProperty(st.db, "isConnected", { configurable: true, get: () => false });
      let out: string | undefined;
      void st.queryFirst("RETURN 1").then(() => { out = "answered"; }, (e: Error) => { out = e.message; });
      for (let i = 0; i < 100 && out === undefined; i++) await turn();
      expect(out).toBe(STORE_CLOSED_NOT_SENT); // and it is not given to the client that is closing
      expect(closes).toBe(1); // a reconnect begins by closing the client
      expect(seen.connects).toBe(1);
      await vi.advanceTimersByTimeAsync(10_000);
      for (let i = 0; i < 20; i++) await turn();
      expect(closes).toBe(1);
      expect(seen.connects).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  // The client's close() settles none of its pending calls, at shutdown as in
  // a reconnect. A query in flight when the store was closed waited out its
  // own deadline, up to QUERY_DEADLINE_MS after close() had returned, and its
  // timer kept the process from ending. Found in review, with the real store.
  // As in the reconnect's test above, only a stand-in can answer while its
  // close is pending: with the real client the order decides when they end.
  it("close() ends the queries still in flight when its wait for the connection to close is over, with a reason that is not retried; one the stand-in answers in that wait keeps its answer", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { st, seen } = wedged("ok");
      st.runSchema = async () => { seen.schema++; };
      await st.initialize();
      const sent: string[] = [];
      const answers: Record<string, (result: unknown) => void> = {};
      st.db.query = (sql: string) => {
        sent.push(sql);
        return new Promise((r) => { answers[/RETURN '(\w+)'/.exec(sql)![1]] = r; });
      };
      let closed: (() => void) | undefined;
      st.db.close = () => new Promise<void>((r) => { closed = r; });
      const out: Record<string, unknown> = {};
      const ask = async (name: string) => {
        void st.queryFirst(`RETURN '${name}'`).then((rows) => { out[name] = rows; }, (e: Error) => { out[name] = e.message; });
        for (let i = 0; i < 20; i++) await turn();
      };
      await ask("kept");
      await ask("left");
      await ask("other");
      expect(vi.getTimerCount()).toBe(3); // each has its own deadline ahead of it
      let done = false;
      void (st as unknown as { close(): Promise<void> }).close().then(() => { done = true; });
      for (let i = 0; i < 20; i++) await turn();
      expect(closed).toBeDefined();
      expect(out).toEqual({}); // none is ended before the close is over
      answers.kept([[{ from: "the old connection" }]]);
      for (let i = 0; i < 20; i++) await turn();
      expect(out).toEqual({ kept: [{ from: "the old connection" }] });
      expect(done).toBe(false);
      closed!();
      for (let i = 0; i < 200 && !done; i++) await turn();
      for (let i = 0; i < 20; i++) await turn();
      expect(done).toBe(true);
      expect(out).toEqual({ kept: [{ from: "the old connection" }], left: STORE_CLOSED, other: STORE_CLOSED });
      expect(sent.length).toBe(3); // neither was sent again
      expect(seen.connects).toBe(1); // and no connection was opened to send it on
      expect((st as unknown as { inFlight: Set<unknown> }).inFlight.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0); // nothing is left to keep a process waiting
      // Nothing happens when their deadlines would have passed.
      await vi.advanceTimersByTimeAsync(QUERY_DEADLINE_MS);
      for (let i = 0; i < 20; i++) await turn();
      expect(seen.connects).toBe(1);
      expect(st.zombieSuspect).toBe(false);
      expect(sent.length).toBe(3);
      // The reason is one the store does not retry, unlike a replaced connection's.
      expect(isRetryableSurrealError(new Error(STORE_CLOSED))).toBe(false);
      expect(isRetryableSurrealError(new Error(CONNECTION_REPLACED))).toBe(true);
      expect(STORE_CLOSED.includes(CONNECTION_REPLACED) || CONNECTION_REPLACED.includes(STORE_CLOSED)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("close() ends a single query in flight too, before it returns: its caller sees the failure with no turn of the event loop in between", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { st, seen } = wedged("ok");
      st.runSchema = async () => { seen.schema++; };
      await st.initialize();
      const sent: string[] = [];
      st.db.query = (sql: string) => { sent.push(sql); return new Promise(() => {}); };
      let out: string | undefined;
      void st.queryFirst("RETURN 'only'").then(() => { out = "answered"; }, (e: Error) => { out = e.message; });
      for (let i = 0; i < 20; i++) await turn();
      expect(sent.length).toBe(1);
      expect(vi.getTimerCount()).toBe(1);
      await (st as unknown as { close(): Promise<void> }).close();
      // The failure has a few promise jobs to go through before the caller's
      // handler runs, so what follows an awaited close() can run first.
      // Promise jobs only from here, no turn of the event loop: a query that
      // has failed after them was ended before close() returned.
      for (let i = 0; i < 200; i++) await Promise.resolve();
      expect(out).toBe(STORE_CLOSED);
      expect(vi.getTimerCount()).toBe(0);
      expect((st as unknown as { inFlight: Set<unknown> }).inFlight.size).toBe(0);
      expect(sent.length).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  // A query made on a closed store went to its client all the same. Closed,
  // the client refuses it. Still closing, it takes the call and never answers
  // it, and the query waited out its deadline. Found in review, with the real
  // store: close() while a reconnect waited for the old connection to close.
  it("a closed store sends nothing: a query made after close() fails at once with a reason that is not retried, and leaves no timer", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { st, seen } = wedged("ok");
      st.runSchema = async () => { seen.schema++; };
      await st.initialize();
      // a client that takes a call and never answers it, as the real one does while it closes
      const sent: string[] = [];
      st.db.query = (sql: string) => { sent.push(sql); return new Promise(() => {}); };
      const store = st as unknown as { close(): Promise<void>; queryExec(sql: string): Promise<void>; ping(): Promise<boolean> };
      await store.close();
      const out: Record<string, string> = {};
      void st.queryFirst("RETURN 'late'").then(() => { out.first = "answered"; }, (e: Error) => { out.first = e.message; });
      void store.queryExec("RETURN 'late'").then(() => { out.exec = "answered"; }, (e: Error) => { out.exec = e.message; });
      void store.ping().then((ok) => { out.ping = String(ok); });
      for (let i = 0; i < 20; i++) await turn();
      expect(out).toEqual({ first: STORE_CLOSED_NOT_SENT, exec: STORE_CLOSED_NOT_SENT, ping: "false" });
      expect(sent.length).toBe(0);
      expect(seen.connects).toBe(1);
      expect(vi.getTimerCount()).toBe(0); // no deadline, and no wait before another try
      expect((st as unknown as { inFlight: Set<unknown> }).inFlight.size).toBe(0);
      expect(isRetryableSurrealError(new Error(STORE_CLOSED_NOT_SENT))).toBe(false);
      for (const other of [STORE_CLOSED, CONNECTION_REPLACED]) {
        expect(STORE_CLOSED_NOT_SENT.includes(other) || other.includes(STORE_CLOSED_NOT_SENT)).toBe(false);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  // A client whose close is not over still reports a connection, and the
  // store passed that on. Found in review, with the real store: close() while
  // a reconnect waited for the old connection to close, then isAvailable()
  // true on a store that sends nothing.
  it("a closed store says it is neither connected nor available, whatever its client still reports", async () => {
    const { st, seen } = wedged("ok");
    st.runSchema = async () => { seen.schema++; };
    await st.initialize();
    const store = st as unknown as { close(): Promise<void>; getInfo(): { connected: boolean }; db: { isConnected: boolean } };
    expect([st.isAvailable(), st.isConnected(), store.getInfo().connected]).toEqual([true, true, true]);
    await store.close();
    expect(store.db.isConnected).toBe(true); // the stand-in goes on reporting a connection
    expect([st.isAvailable(), st.isConnected(), store.getInfo().connected]).toEqual([false, false, false]);
  });

  // close() while an attempt of a reconnect is connecting, and that connect
  // then fails. The attempt went on as if the store were open: it waited its
  // pause and made the next attempt, which found the store closed, and the
  // last attempt reported a reconnect that had failed. Found in review.
  it("a reconnect whose connect fails after close() ends there, at whichever attempt: no pause, no further attempt, and its query is refused as on any closed store", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      for (const closeDuring of [1, 2, 3]) {
        const { st, seen } = wedged("ok");
        st.runSchema = async () => { seen.schema++; };
        await st.initialize();
        st.zombieSuspect = true;
        let attempts = 0;
        let refuse: ((e: Error) => void) | undefined;
        st.connectWithTimeout = () => {
          attempts++;
          if (attempts < closeDuring) return Promise.reject(new Error("connection refused"));
          return new Promise<void>((_, rej) => { refuse = rej; });
        };
        let out: string | undefined;
        void st.queryFirst("RETURN 1").then(() => { out = "answered"; }, (e: Error) => { out = e.message; });
        for (let i = 0; i < 40; i++) await turn();
        for (const pause of [500, 1_500].slice(0, closeDuring - 1)) {
          await vi.advanceTimersByTimeAsync(pause);
          for (let i = 0; i < 40; i++) await turn();
        }
        expect(attempts).toBe(closeDuring);
        expect(refuse).toBeDefined();
        expect(vi.getTimerCount()).toBe(0); // connecting: no pause is running
        // close() closes the client that is connecting. Nothing else would
        // once this attempt has failed. Left open, the real client stayed in
        // its connecting state when the connection was refused or dropped (its
        // connect() had not settled after 17 seconds, and it had made no
        // second attempt), and connects again by itself, on a new socket,
        // when the upgrade had completed and the connection is closed later
        // (both seen with the client itself on Node 22).
        const connecting = st.db;
        let closedByClose = 0;
        connecting.close = async () => { closedByClose++; };
        await (st as unknown as { close(): Promise<void> }).close();
        expect(closedByClose).toBe(1);
        expect(out).toBeUndefined(); // waiting on the reconnect, which is still connecting
        refuse!(new Error("connection refused"));
        for (let i = 0; i < 200 && out === undefined; i++) await turn();
        expect(out).toBe(STORE_CLOSED_NOT_SENT);
        expect(vi.getTimerCount()).toBe(0); // no pause before a next attempt
        await vi.advanceTimersByTimeAsync(10_000);
        for (let i = 0; i < 20; i++) await turn();
        expect(attempts).toBe(closeDuring);
        expect(closedByClose).toBe(1);
      }
      // and none of the three logged a reconnect that had failed
      const lines = errors.mock.calls.map((call) => call.map(String).join(" "));
      expect(lines.filter((line) => line.includes("reconnection failed"))).toEqual([]);
    } finally {
      errors.mockRestore();
      vi.useRealTimers();
    }
  });

  // close() in the pause between two attempts of a reconnect. The next
  // attempt was begun all the same: it announced itself and closed the client
  // once more, and only then found the store closed. Found in review.
  it("a reconnect closed in a pause between two attempts, the first pause or the second, does not begin the next attempt, and does not announce it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const lines: string[] = [];
    const note = (...a: unknown[]) => { lines.push(a.map(String).join(" ")); };
    const warns = vi.spyOn(console, "warn").mockImplementation(note);
    const errors = vi.spyOn(console, "error").mockImplementation(note);
    try {
      for (const pause of [1, 2] as const) {
        const { st, seen } = wedged("ok");
        st.runSchema = async () => { seen.schema++; };
        await st.initialize();
        st.zombieSuspect = true;
        let attempts = 0;
        st.connectWithTimeout = () => { attempts++; return Promise.reject(new Error("connection refused")); };
        let out: string | undefined;
        void st.queryFirst("RETURN 1").then(() => { out = "answered"; }, (e: Error) => { out = e.message; });
        for (let i = 0; i < 40; i++) await turn();
        expect(attempts).toBe(1);
        expect(vi.getTimerCount()).toBe(1); // the half-second pause before the second attempt
        if (pause === 2) {
          st.db.close = async () => undefined; // the client the second attempt replaces
          await vi.advanceTimersByTimeAsync(500);
          for (let i = 0; i < 40; i++) await turn();
          expect(attempts).toBe(2);
          expect(vi.getTimerCount()).toBe(1); // the pause of a second and a half before the third
        }
        // each attempt so far announced itself: these lines are seen here
        expect(lines.filter((line) => line.includes("reconnecting (attempt"))).toHaveLength(pause);
        let closes = 0;
        st.db.close = async () => { closes++; };
        lines.length = 0;
        await (st as unknown as { close(): Promise<void> }).close();
        expect(closes).toBe(1);
        await vi.advanceTimersByTimeAsync((pause === 1 ? 500 : 1_500) - 1);
        expect(out).toBeUndefined(); // the pause is waited out
        await vi.advanceTimersByTimeAsync(1);
        for (let i = 0; i < 200 && out === undefined; i++) await turn();
        expect(out).toBe(STORE_CLOSED_NOT_SENT);
        expect(attempts).toBe(pause);
        expect(closes).toBe(1);    // a further attempt would have closed the client once more
        expect(lines).toEqual([]); // and would have announced itself
        expect(vi.getTimerCount()).toBe(0);
      }
    } finally {
      warns.mockRestore();
      errors.mockRestore();
      vi.useRealTimers();
    }
  });

  // close() while a reconnect is applying the schema (a store whose schema
  // had never applied). The statement in flight was waited out, and then the
  // step went on as if the store were open: two more schema attempts with
  // their pauses, an error for a re-apply that had failed and a line for a
  // reconnect that had succeeded. Found in review; seen with the real store
  // and a proxy that goes silent.
  it("a reconnect closed while it applies the schema ends with the statement it is at: nothing more is sent, no further attempt is made, and neither a failure nor a success is logged", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const lines: string[] = [];
    const note = (...a: unknown[]) => { lines.push(a.map(String).join(" ")); };
    const warns = vi.spyOn(console, "warn").mockImplementation(note);
    const errors = vi.spyOn(console, "error").mockImplementation(note);
    try {
      const cases = [
        "the ns/db step",
        "the schema",
        // An answer that was already on its way when close() was called. The
        // real client delivers none once it is closed; the store must not
        // depend on that.
        "the schema, answered all the same",
        "the schema, rejected by a unique index all the same",
      ] as const;
      for (const at of cases) {
        const st = offline() as unknown as Wedged;
        const sent: Array<{ sql: string; answer: (v: unknown) => void; reject: (e: Error) => void }> = [];
        let closes = 0;
        st.db.close = async () => undefined; // the client the reconnect replaces
        st.connectWithTimeout = async () => {
          Object.defineProperty(st.db, "isConnected", { configurable: true, get: () => true });
          st.db.close = async () => { closes++; };
          st.db.query = (sql: string) => new Promise((answer, reject) => { sent.push({ sql, answer, reject }); });
        };
        st.zombieSuspect = true; // as on a store that started degraded: the next query reconnects, and no schema has applied
        let out: string | undefined;
        void st.queryFirst("RETURN 1").then(() => { out = "answered"; }, (e: Error) => { out = e.message; });
        for (let i = 0; i < 40; i++) await turn();
        expect(sent.length).toBe(1);
        expect(sent[0].sql).toContain("DEFINE NAMESPACE IF NOT EXISTS");
        if (at !== "the ns/db step") {
          sent[0].answer([]);
          for (let i = 0; i < 40; i++) await turn();
          expect(sent.length).toBe(2); // the schema itself
        }
        const sentBeforeClose = sent.length;
        expect(lines.filter((line) => line.includes("reconnecting (attempt 1/3)"))).toHaveLength(1); // these lines are seen here
        lines.length = 0;
        await (st as unknown as { close(): Promise<void> }).close();
        expect(closes).toBe(1);
        expect(out).toBeUndefined(); // waiting on the reconnect, which is at its statement
        if (at === "the schema, answered all the same") sent[1].answer([]);
        else if (at === "the schema, rejected by a unique index all the same") sent[1].reject(new Error(UNIQUE));
        else {
          const limit = at === "the ns/db step" ? 30_000 : 60_000;
          await vi.advanceTimersByTimeAsync(limit - 1);
          expect(out).toBeUndefined(); // the statement in flight is waited out
          await vi.advanceTimersByTimeAsync(1);
        }
        for (let i = 0; i < 200 && out === undefined; i++) await turn();
        expect(out).toBe(STORE_CLOSED_NOT_SENT);
        expect(sent.length).toBe(sentBeforeClose); // nothing was sent after the close
        expect(vi.getTimerCount()).toBe(0);        // no pause before a further attempt
        await vi.advanceTimersByTimeAsync(300_000);
        for (let i = 0; i < 20; i++) await turn();
        expect(sent.length).toBe(sentBeforeClose);
        expect(closes).toBe(1);
        expect(lines).toEqual([]); // no failed re-apply, no diagnostic, no reconnect that succeeded
      }
    } finally {
      warns.mockRestore();
      errors.mockRestore();
      vi.useRealTimers();
    }
  });

  it("a first connect closed at the ns/db step ends with it, does not send the schema and is rejected with the closed store's reason; so is one closed in the pause between two schema attempts, which sends nothing when the pause is over", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const lines: string[] = [];
    const note = (...a: unknown[]) => { lines.push(a.map(String).join(" ")); };
    const warns = vi.spyOn(console, "warn").mockImplementation(note);
    const errors = vi.spyOn(console, "error").mockImplementation(note);
    try {
      const start = (st: Wedged) => { const box: { out?: string } = {}; void st.initialize().then(() => { box.out = "connected"; }, (e: Error) => { box.out = e.message; }); return box; };
      const close = (st: Wedged) => (st as unknown as { close(): Promise<void> }).close();

      // closed at the ns/db step, which is never answered
      const a = offline() as unknown as Wedged;
      let sentA = 0;
      a.db.connect = async () => undefined;
      a.db.close = async () => undefined;
      a.db.query = () => { sentA++; return new Promise<never>(() => {}); };
      const ra = start(a);
      for (let i = 0; i < 40; i++) await turn();
      expect(sentA).toBe(1);
      await close(a);
      expect(a.isStarting()).toBe(true);
      await vi.advanceTimersByTimeAsync(29_999);
      expect(ra.out).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      for (let i = 0; i < 200 && ra.out === undefined; i++) await turn();
      expect(ra.out).toBe(STORE_CLOSED_NOT_SENT);
      expect(a.isStarting()).toBe(false);
      expect(sentA).toBe(1);               // the schema itself was not sent
      expect(vi.getTimerCount()).toBe(0);  // no pause before a second attempt
      expect(lines).toEqual([]);           // and nothing said of going on to the schema, or of a failed apply

      // closed in the pause after a schema attempt that failed
      const b = offline() as unknown as Wedged;
      let sentB = 0;
      b.db.connect = async () => undefined;
      b.db.close = async () => undefined;
      b.db.query = () => (++sentB === 1 ? Promise.resolve([]) : Promise.reject(new Error("the schema was refused")));
      const rb = start(b);
      for (let i = 0; i < 40; i++) await turn();
      expect(sentB).toBe(2);
      expect(vi.getTimerCount()).toBe(1); // the half-second pause before the second attempt
      expect(lines.filter((line) => line.includes("schema apply failed (attempt 1/3)"))).toHaveLength(1); // these lines are seen here
      lines.length = 0;
      await close(b);
      await vi.advanceTimersByTimeAsync(499);
      expect(rb.out).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      for (let i = 0; i < 200 && rb.out === undefined; i++) await turn();
      expect(rb.out).toBe(STORE_CLOSED_NOT_SENT);
      expect(b.isStarting()).toBe(false);
      expect(sentB).toBe(2);
      expect(vi.getTimerCount()).toBe(0);
      expect(lines).toEqual([]);
    } finally {
      warns.mockRestore();
      errors.mockRestore();
      vi.useRealTimers();
    }
  });

  // close() while the diagnostic row is being written, for a schema a UNIQUE
  // index rejected. The row is one direct query with 10 seconds of its own: it
  // is waited out, and nothing follows it.
  it("a first connect or a reconnect closed while the diagnostic row is being written ends with that write, within its 10 seconds: nothing more is sent, and a reconnect is not said to have failed or to have succeeded", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const lines: string[] = [];
    const note = (...a: unknown[]) => { lines.push(a.map(String).join(" ")); };
    const warns = vi.spyOn(console, "warn").mockImplementation(note);
    const errors = vi.spyOn(console, "error").mockImplementation(note);
    try {
      for (const mode of ["a first connect", "a reconnect"] as const) {
        const st = offline() as unknown as Wedged;
        const sent: string[] = [];
        let closes = 0;
        st.db.close = async () => undefined; // the client a reconnect replaces
        st.connectWithTimeout = async () => {
          Object.defineProperty(st.db, "isConnected", { configurable: true, get: () => true });
          st.db.close = async () => { closes++; };
          st.db.query = (sql: string) => {
            sent.push(sql);
            if (sql.includes("CREATE maintenance_runs")) return new Promise<never>(() => {}); // the diagnostic row, never answered
            return sent.length === 1 ? Promise.resolve([]) : Promise.reject(new Error(UNIQUE));
          };
        };
        let out: string | undefined;
        if (mode === "a first connect") {
          void st.initialize().then(() => { out = "connected"; }, (e: Error) => { out = e.message; });
        } else {
          st.zombieSuspect = true; // as on a store that started degraded: the next query reconnects, and no schema has applied
          void st.queryFirst("RETURN 1").then(() => { out = "answered"; }, (e: Error) => { out = e.message; });
        }
        for (let i = 0; i < 60; i++) await turn();
        expect(sent.length).toBe(3); // the ns/db step, the schema (rejected), the diagnostic row
        expect(sent[2]).toContain("CREATE maintenance_runs");
        expect(lines.filter((line) => line.includes("SCHEMA-UPGRADE-WEDGE"))).toHaveLength(1); // these lines are seen here
        lines.length = 0;
        await (st as unknown as { close(): Promise<void> }).close();
        expect(closes).toBe(1);
        await vi.advanceTimersByTimeAsync(9_999);
        expect(out).toBeUndefined(); // the write in flight is waited out
        await vi.advanceTimersByTimeAsync(1);
        for (let i = 0; i < 200 && out === undefined; i++) await turn();
        // The first connect ends with what stopped it; the query that waited on
        // the reconnect, with the closed store's reason.
        expect(out).toBe(mode === "a first connect" ? UNIQUE : STORE_CLOSED_NOT_SENT);
        expect(st.isStarting()).toBe(false);
        expect(sent.length).toBe(3);        // nothing was sent after the close
        expect(vi.getTimerCount()).toBe(0); // no pause, no further attempt
        await vi.advanceTimersByTimeAsync(300_000);
        for (let i = 0; i < 20; i++) await turn();
        expect(sent.length).toBe(3);
        expect(closes).toBe(1);
        // One line, for the write that passed its limit. No re-apply that
        // failed, no reconnect that succeeded.
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain("schema-wedge record deadline exceeded after 10000ms");
      }
    } finally {
      warns.mockRestore();
      errors.mockRestore();
      vi.useRealTimers();
    }
  });

  // close() while the schema itself is in flight on a first connect. Nothing
  // follows the statement, as in a reconnect. What initialize() is rejected
  // with is what ended the statement: there is no query behind it to refuse.
  // With the real client that is the statement's own deadline, since a closed
  // client answers nothing (seen with the real store behind a proxy that goes
  // silent: rejected 60.1 seconds in, with the deadline's error).
  it("a first connect closed while the schema itself is in flight ends with that statement and with what ended it: its deadline, a rejection, or its answer", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const lines: string[] = [];
    const note = (...a: unknown[]) => { lines.push(a.map(String).join(" ")); };
    const warns = vi.spyOn(console, "warn").mockImplementation(note);
    const errors = vi.spyOn(console, "error").mockImplementation(note);
    try {
      for (const ending of ["never answered", "rejected by a unique index", "answered"] as const) {
        const st = offline() as unknown as Wedged;
        const sent: Array<{ sql: string; answer: (v: unknown) => void; reject: (e: Error) => void }> = [];
        let closes = 0;
        st.connectWithTimeout = async () => {
          Object.defineProperty(st.db, "isConnected", { configurable: true, get: () => true });
          st.db.close = async () => { closes++; };
          st.db.query = (sql: string) => new Promise((answer, reject) => { sent.push({ sql, answer, reject }); });
        };
        let out: string | undefined;
        const again = () => st.initialize().then((made) => `resolved ${made}`, (e: Error) => e.message);
        void again().then((r) => { out = r; });
        for (let i = 0; i < 40; i++) await turn();
        expect(sent.length).toBe(1);
        sent[0].answer([]);
        for (let i = 0; i < 40; i++) await turn();
        expect(sent.length).toBe(2); // the schema itself
        await (st as unknown as { close(): Promise<void> }).close();
        expect(closes).toBe(1);
        expect(st.isStarting()).toBe(true);
        if (ending === "never answered") {
          await vi.advanceTimersByTimeAsync(59_999);
          expect(out).toBeUndefined(); // the statement in flight is waited out
          await vi.advanceTimersByTimeAsync(1);
        } else if (ending === "rejected by a unique index") sent[1].reject(new Error(UNIQUE));
        else sent[1].answer([]);
        for (let i = 0; i < 200 && out === undefined; i++) await turn();
        expect(out).toBe({
          "never answered": "SurrealDB schema apply deadline exceeded after 60000ms",
          "rejected by a unique index": UNIQUE,
          "answered": "resolved true",
        }[ending]);
        expect(st.isStarting()).toBe(false);
        expect(sent.length).toBe(2);        // no diagnostic row, no second attempt
        expect(vi.getTimerCount()).toBe(0); // and no pause before one
        expect(lines).toEqual([]);          // nothing said of a failed apply, or of a rejected schema
        expect(closes).toBe(1);
        // Closed all the same: not connected, not available, and no connection
        // is opened for it again. One whose schema was answered is initialized.
        expect(st.isConnected()).toBe(false);
        expect(st.isAvailable()).toBe(false);
        expect(await again()).toBe(ending === "answered" ? "resolved false" : STORE_CLOSED_NOT_CONNECTED);
        expect(sent.length).toBe(2);
      }
    } finally {
      warns.mockRestore();
      errors.mockRestore();
      vi.useRealTimers();
    }
  });

  // The third schema attempt is the last: what follows it on an open store is
  // an error for an apply that failed three times, or the diagnostic row.
  it("a first connect closed during its third schema attempt ends there as well: no error for an apply that failed three times, and no diagnostic row", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const lines: string[] = [];
    const note = (...a: unknown[]) => { lines.push(a.map(String).join(" ")); };
    const warns = vi.spyOn(console, "warn").mockImplementation(note);
    const errors = vi.spyOn(console, "error").mockImplementation(note);
    try {
      for (const ending of ["the schema was refused", UNIQUE]) {
        const st = offline() as unknown as Wedged;
        const sent: Array<{ sql: string; answer: (v: unknown) => void; reject: (e: Error) => void }> = [];
        st.connectWithTimeout = async () => {
          Object.defineProperty(st.db, "isConnected", { configurable: true, get: () => true });
          st.db.close = async () => undefined;
          st.db.query = (sql: string) => new Promise((answer, reject) => { sent.push({ sql, answer, reject }); });
        };
        let out: string | undefined;
        void st.initialize().then(() => { out = "connected"; }, (e: Error) => { out = e.message; });
        for (const pause of [500, 1_500]) { // two attempts whose schema is refused, each with its pause
          for (let i = 0; i < 40; i++) await turn();
          sent[sent.length - 1].answer([]);
          for (let i = 0; i < 40; i++) await turn();
          sent[sent.length - 1].reject(new Error("the schema was refused"));
          for (let i = 0; i < 40; i++) await turn();
          expect(vi.getTimerCount()).toBe(1);
          await vi.advanceTimersByTimeAsync(pause);
        }
        for (let i = 0; i < 40; i++) await turn();
        expect(sent.length).toBe(5);
        sent[4].answer([]);
        for (let i = 0; i < 40; i++) await turn();
        expect(sent.length).toBe(6); // the third attempt's schema, in flight
        expect(lines.filter((line) => line.includes("schema apply failed (attempt"))).toHaveLength(2); // these lines are seen here
        lines.length = 0;
        await (st as unknown as { close(): Promise<void> }).close();
        sent[5].reject(new Error(ending));
        for (let i = 0; i < 200 && out === undefined; i++) await turn();
        expect(out).toBe(ending);
        expect(st.isStarting()).toBe(false);
        expect(sent.length).toBe(6);        // no diagnostic row
        expect(vi.getTimerCount()).toBe(0);
        expect(lines).toEqual([]);          // and neither error line
      }
    } finally {
      warns.mockRestore();
      errors.mockRestore();
      vi.useRealTimers();
    }
  });

  // close() while the first connect is connecting has closed that client. A
  // connect that completes all the same has left it open, and nothing else
  // would close it: a reconnect closes it again in that case, and the first
  // connect did not. The real client's connect did not complete after a
  // close in any run (it ended at its five-second limit each time); the store
  // does not depend on that. Found in review.
  it("a first connect closed while it connects closes the client again if the connect completes all the same, and sends nothing", async () => {
    const st = offline() as unknown as Wedged;
    let closes = 0;
    let sent = 0;
    let connected!: () => void;
    st.db.close = async () => { closes++; };
    st.db.query = () => { sent++; return Promise.resolve([]); };
    st.connectWithTimeout = () => new Promise<void>((r) => { connected = r; });
    const init = st.initialize().then(() => "connected", (e: Error) => e.message);
    await turn();
    await (st as unknown as { close(): Promise<void> }).close();
    expect(closes).toBe(1);
    connected();
    expect(await init).toBe(STORE_CLOSED_NOT_SENT);
    expect(closes).toBe(2);
    expect(sent).toBe(0);
    expect(st.isStarting()).toBe(false);

    // one that is not closed is not closed by this
    const open = offline() as unknown as Wedged;
    let openCloses = 0;
    open.db.close = async () => { openCloses++; };
    open.db.query = () => Promise.resolve([]);
    open.connectWithTimeout = async () => undefined;
    expect(await open.initialize()).toBe(true);
    expect(openCloses).toBe(0);
  });

  // That second close has the limit every close of a client has, 2 seconds.
  // The first connect waits for it, and for no longer. Found in review: with
  // the close not waited for, or made without its limit, the test above passed.
  it("a first connect that closes its client again waits for that close, and for no longer than its 2 seconds", async () => {
    vi.useFakeTimers();
    try {
      const st = offline() as unknown as Wedged;
      let closes = 0;
      let sent = 0;
      let connected!: () => void;
      // the close made by close() completes; the one after the connect never does
      st.db.close = () => { closes++; return closes === 1 ? Promise.resolve() : new Promise<void>(() => {}); };
      st.db.query = () => { sent++; return Promise.resolve([]); };
      st.connectWithTimeout = () => new Promise<void>((r) => { connected = r; });
      let out: string | undefined;
      void st.initialize().then(() => { out = "connected"; }, (e: Error) => { out = e.message; });
      await vi.advanceTimersByTimeAsync(0);
      await (st as unknown as { close(): Promise<void> }).close();
      expect(closes).toBe(1);
      connected();
      await vi.advanceTimersByTimeAsync(1_999);
      expect(closes).toBe(2);
      expect(out).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(out).toBe(STORE_CLOSED_NOT_SENT);
      expect(sent).toBe(0);
      expect(st.isStarting()).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  // A closed store opens no connection: nothing would close it.
  it("a closed store that is not initialized opens no connection when initialize() is called: one that never was, and one a failed query has marked so since; one that still is, is answered as before", async () => {
    const st = offline() as unknown as Wedged;
    let connects = 0;
    st.connectWithTimeout = async () => { connects++; };
    st.db.close = async () => undefined;
    await (st as unknown as { close(): Promise<void> }).close();
    expect(await st.initialize().then(() => "connected", (e: Error) => e.message)).toBe(STORE_CLOSED_NOT_CONNECTED);
    expect(connects).toBe(0);
    expect(st.isStarting()).toBe(false);
    expect(isRetryableSurrealError(new Error(STORE_CLOSED_NOT_CONNECTED))).toBe(false);

    const { st: was, seen } = wedged("ok");
    was.runSchema = async () => { seen.schema++; };
    expect(await was.initialize()).toBe(true);
    await (was as unknown as { close(): Promise<void> }).close();
    expect(await was.initialize()).toBe(false); // already initialized, as before
    expect(seen.connects).toBe(1);

    // A query that fails on the connection marks the store not initialized
    // (withRetry), and nothing marks it initialized again. Until 0.9.4 an
    // initialize() on such a store, closed, opened a second connection.
    const { st: lost, seen: seenLost } = wedged("ok");
    lost.runSchema = async () => { seenLost.schema++; };
    expect(await lost.initialize()).toBe(true);
    const answer = lost.db.query as (sql: string) => Promise<unknown>;
    let failed = false;
    lost.db.query = (sql: string) => {
      if (failed) return answer(sql);
      failed = true;
      return Promise.reject(new Error("ConnectionUnavailable: must be connected"));
    };
    await lost.queryFirst("RETURN 1"); // fails once, and is run again
    expect(failed).toBe(true);
    await (lost as unknown as { close(): Promise<void> }).close();
    expect(await lost.initialize().then(() => "connected", (e: Error) => e.message)).toBe(STORE_CLOSED_NOT_CONNECTED);
    expect(seenLost.connects).toBe(1);
  });

  // The real client and a real socket, no database: a server that completes
  // the WebSocket upgrade and answers nothing after it. Left as it was, the
  // client's close() stayed pending, its ping timer kept running and each
  // ping added a call nothing would settle, for as long as the server kept
  // the socket open.
  it("a client whose close does not complete is released: told its socket has closed, it ends its own close and reports itself disconnected", async () => {
    let spoke!: () => void;
    const open = new Promise<void>((r) => { spoke = r; });
    const sockets = new Set<Socket>();
    const server = createServer((sock) => {
      sockets.add(sock);
      let head = "";
      let upgraded = false;
      sock.on("data", (chunk) => {
        if (upgraded) return spoke(); // the client's first call: its socket is open
        head += chunk.toString("latin1");
        const key = /sec-websocket-key: *(\S+)/i.exec(head)?.[1];
        if (!key || !head.includes("\r\n\r\n")) return;
        upgraded = true;
        const accept = createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
        sock.write(["HTTP/1.1 101 Switching Protocols", "Upgrade: websocket", "Connection: Upgrade", `Sec-WebSocket-Accept: ${accept}`, "Sec-WebSocket-Protocol: cbor", "", ""].join("\r\n"));
      });
      sock.on("error", () => undefined);
      sock.on("close", () => sockets.delete(sock));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const url = `ws://127.0.0.1:${(server.address() as { port: number }).port}/rpc`;
    type Client = { connect(url: string, opts: object): Promise<unknown>; close(): Promise<unknown>; status: string };
    const st = new SurrealStore({ url, ns: "t", db: "t", user: "u", pass: "p" } as never, { skipSupervisorRegister: true }) as unknown as { db: Client; close(): Promise<void> };
    const Store = SurrealStore as unknown as { CLOSE_TIMEOUT_MS: number };
    const limit = Store.CLOSE_TIMEOUT_MS;
    Store.CLOSE_TIMEOUT_MS = 300; // the real limit is 2 seconds; this test waits it out in real time
    try {
      const client = st.db;
      void client.connect(url, { namespace: "t", database: "t" }).catch(() => undefined);
      await open;
      expect(client.status).not.toBe("disconnected");
      let ownCloseEnded = false;
      const close = client.close.bind(client);
      client.close = () => close().then((v) => { ownCloseEnded = true; return v; });
      const t0 = Date.now();
      await st.close();
      expect(Date.now() - t0).toBeGreaterThanOrEqual(290); // the server never answered the close
      for (let i = 0; i < 100 && !ownCloseEnded; i++) await new Promise<void>((r) => setImmediate(r));
      expect(ownCloseEnded).toBe(true);
      expect(client.status).toBe("disconnected");
      // the socket itself is still open: nothing here can close it harder
      expect(sockets.size).toBe(1);
    } finally {
      Store.CLOSE_TIMEOUT_MS = limit;
      for (const sock of sockets) sock.destroy();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  // The client reconnects by itself when its socket closes, on a new socket.
  // The one to tell of a close is the socket it is using now.
  it("a client that has reconnected by itself is released through the socket it uses now, not the first it opened", async () => {
    const upgraded: Socket[] = []; // every socket the server upgraded, in order
    let reopen!: () => void;
    const reopened = new Promise<string>((r) => { reopen = () => r("reopened"); });
    const server = createServer((sock) => {
      let head = "";
      let up = false;
      sock.on("data", (chunk) => {
        if (up) {
          // The client's first call on this socket. The first socket is
          // dropped here, as a restarted server drops it; the second is kept
          // open and never answered.
          if (upgraded[0] === sock) sock.destroy();
          else reopen();
          return;
        }
        head += chunk.toString("latin1");
        const key = /sec-websocket-key: *(\S+)/i.exec(head)?.[1];
        if (!key || !head.includes("\r\n\r\n")) return;
        up = true;
        upgraded.push(sock);
        const accept = createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
        sock.write(["HTTP/1.1 101 Switching Protocols", "Upgrade: websocket", "Connection: Upgrade", `Sec-WebSocket-Accept: ${accept}`, "Sec-WebSocket-Protocol: cbor", "", ""].join("\r\n"));
      });
      sock.on("error", () => undefined);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const url = `ws://127.0.0.1:${(server.address() as { port: number }).port}/rpc`;
    type Client = { connect(url: string, opts: object): Promise<unknown>; close(): Promise<unknown>; status: string };
    const st = new SurrealStore({ url, ns: "t", db: "t", user: "u", pass: "p" } as never, { skipSupervisorRegister: true }) as unknown as { db: Client; close(): Promise<void> };
    const Store = SurrealStore as unknown as { CLOSE_TIMEOUT_MS: number };
    const limit = Store.CLOSE_TIMEOUT_MS;
    Store.CLOSE_TIMEOUT_MS = 300;
    try {
      const client = st.db;
      // The client's own reconnect, on by default, with a shorter wait than its default.
      void client.connect(url, { namespace: "t", database: "t", reconnect: { retryDelay: 50 } }).catch(() => undefined);
      expect(await Promise.race([reopened, new Promise<string>((r) => setTimeout(() => r("NO SECOND SOCKET"), 4_000))])).toBe("reopened");
      expect(upgraded.length).toBe(2);
      expect(upgraded[0].destroyed).toBe(true);
      expect(client.status).not.toBe("disconnected");
      let ownCloseEnded = false;
      const close = client.close.bind(client);
      client.close = () => close().then((v) => { ownCloseEnded = true; return v; });
      const t0 = Date.now();
      await st.close();
      expect(Date.now() - t0).toBeGreaterThanOrEqual(290); // the server never answered the close
      for (let i = 0; i < 100 && !ownCloseEnded; i++) await new Promise<void>((r) => setImmediate(r));
      expect(ownCloseEnded).toBe(true);
      expect(client.status).toBe("disconnected");
      expect(upgraded[1].destroyed).toBe(false); // the socket itself is still open
    } finally {
      Store.CLOSE_TIMEOUT_MS = limit;
      for (const sock of upgraded) sock.destroy();
      await new Promise<void>((r) => server.close(() => r()));
    }
  }, 15_000);

  it("the first connect ends within 287 seconds, whatever the database does", async () => {
    // 5 for the handshake, three schema attempts of 30 + 60 with 0.5 and 1.5
    // between them, and 10 for the diagnostic row when the attempt a unique
    // index rejects is the last. The daemon answers "still initializing" for
    // this long at most. Each limit first, then all of them on one path.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const never = () => new Promise<never>(() => {});
      const start = (st: Wedged) => { const box: { out?: string } = {}; void st.initialize().then(() => { box.out = "connected"; }, (e: Error) => { box.out = e.message; }); return box; };

      // a handshake that never completes is given up after 5 seconds
      const a = offline() as unknown as Wedged;
      a.db.connect = never;
      const ra = start(a);
      await vi.advanceTimersByTimeAsync(4_999);
      expect(ra.out).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(ra.out).toBe("SurrealDB connect deadline exceeded after 5000ms");
      expect(a.isStarting()).toBe(false);

      // connected, and no query is ever answered
      const b = offline() as unknown as Wedged;
      b.db.connect = async () => undefined;
      b.db.query = never;
      const rb = start(b);
      await vi.advanceTimersByTimeAsync(271_999);
      expect(rb.out).toBeUndefined();
      expect(b.isStarting()).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      expect(rb.out).toBe("SurrealDB schema apply deadline exceeded after 60000ms");
      expect(b.isStarting()).toBe(false);

      // a unique index rejects the schema, and the diagnostic row is never answered: 10 seconds, no retry
      const c = offline() as unknown as Wedged;
      c.db.connect = async () => undefined;
      let n = 0;
      c.db.query = () => (++n === 1 ? Promise.resolve([]) : n === 2 ? Promise.reject(new Error(UNIQUE)) : never());
      const rc = start(c);
      await vi.advanceTimersByTimeAsync(9_999);
      expect(rc.out).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(rc.out).toBe(UNIQUE);
      expect(n).toBe(3);
      expect(c.isStarting()).toBe(false);

      // The slowest path there is: a handshake a millisecond short of its 5
      // seconds; two schema attempts never answered; a third whose ns/db step
      // is never answered and whose schema a unique index rejects a
      // millisecond short of its deadline; a diagnostic row never answered.
      // 4.999 + 90 + 0.5 + 90 + 1.5 + 30 + 59.999 + 10 = 286.998 seconds.
      const d = offline() as unknown as Wedged;
      d.db.connect = () => new Promise<void>((r) => setTimeout(r, 4_999));
      let m = 0;
      d.db.query = () => (++m === 6 ? new Promise((_, rej) => setTimeout(() => rej(new Error(UNIQUE)), 59_999)) : never());
      const rd = start(d);
      await vi.advanceTimersByTimeAsync(286_997);
      expect(rd.out).toBeUndefined();
      expect(d.isStarting()).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      expect(rd.out).toBe(UNIQUE);
      expect(m).toBe(7);
      expect(d.isStarting()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  const sameDatabase = () => new SurrealStore({
    url: URL,
    get httpUrl() { return URL.replace("ws://", "http://").replace("wss://", "https://").replace("/rpc", ""); },
    user: USER, pass: PASS, ns: TEST_NS, db: TEST_DB,
  }, { skipSupervisorRegister: true });

  itDb("connected with the schema still being applied, the session's project is already found", async () => {
    const project = await liveSession("spr-boot-window", dir("spr-w-"));
    await store!.queryExec(`CREATE memory:spr_boot_own SET text = 'a note this session wrote', status = 'active', project_id = $p`, { p: project });

    // A second store on the same database, as a freshly started daemon has
    // it: initialize() in flight, with the schema apply held open.
    const booting = sameDatabase();
    const inner = booting as unknown as { runSchema: () => Promise<void> };
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    const realRunSchema = inner.runSchema.bind(booting);
    inner.runSchema = async () => { await held; return realRunSchema(); };
    const init = booting.initialize();
    try {
      for (let i = 0; i < 250 && !booting.isConnected(); i++) await new Promise((r) => setTimeout(r, 20));
      expect(booting.isConnected()).toBe(true);
      expect(booting.isStarting()).toBe(true);
      expect(booting.isAvailable()).toBe(false);

      // The store answers although it is not "available" …
      expect((await booting.queryFirst(`SELECT id FROM session WHERE kc_session_id = 'spr-boot-window'`)).length).toBe(1);
      // … and so does the lookup: a tool that runs here reaches the session's own row.
      const session = new RealSessionState("spr-boot-window", "spr-boot-window");
      expect(await ensureSessionProject(booting, session)).toBe(project);
      const state = { store: booting } as unknown as GlobalPluginState;
      const call = async () => JSON.parse((await handleRestoreSuperseded(state, session, { id: "memory:spr_boot_own" })).content[0].text);
      expect((await call()).skipped[0].reason).toBe("not_superseded");

      release();
      expect(await init).toBe(true);
      expect(booting.isStarting()).toBe(false);
      expect(booting.isAvailable()).toBe(true);
    } finally {
      release();
      await init.catch(() => undefined);
      await booting.dispose().catch(() => undefined);
    }
  });

  itDb("a store whose schema apply failed still gives a session its project, and a finding written there is stored under it", async () => {
    // Connected, never available: the state lasts until the store next
    // reconnects. Until 0.9.4 every session, with or without a directory, had
    // no project in it, and record_finding stored its rows with none. Now the
    // one without a directory gets its row's project, and the one with a
    // directory the project that exists for it.
    const cwd = dir("spr-g-");
    const project = await liveSession("spr-degraded", cwd);
    const degraded = sameDatabase();
    const inner = degraded as unknown as { runSchema: () => Promise<void> };
    let attempts = 0;
    inner.runSchema = async () => { attempts++; throw new Error("schema deadline (forced)"); };
    try {
      await expect(degraded.initialize()).rejects.toThrow("schema deadline (forced)");
      expect(attempts).toBe(3);
      expect(degraded.isStarting()).toBe(false);
      expect(degraded.isAvailable()).toBe(false);
      expect(degraded.isConnected()).toBe(true);

      const state = new GlobalPluginState({ thresholds: { midSessionCleanupThreshold: 1 } } as never, degraded, { isAvailable: () => false } as never);
      const lost = new RealSessionState("spr-degraded", "spr-degraded");
      const withCwd = Object.assign(new RealSessionState("spr-degraded", "spr-degraded"), { cwd });
      for (const [label, session] of [["its state was lost", lost], ["it has a directory", withCwd]] as const) {
        expect(await ensureSessionProject(degraded, session), label).toBe(project);
        const res = JSON.parse((await handleRecordFinding(state, session, {
          finding_type: "fact",
          text: `a finding written while the store is connected but its schema apply has failed (${label})`,
        })).content[0].text);
        expect(res.ok, label).toBe(true);
        expect(String(res.memory_id)).toMatch(/^memory:[a-z0-9]+$/);
        const row = (await store!.queryFirst<{ project_id?: unknown }>(`SELECT project_id FROM ${res.memory_id}`))[0];
        expect(String(row.project_id), label).toBe(project);
      }
    } finally {
      await degraded.dispose().catch(() => undefined);
    }
  });

  itDb("against a database the diagnostic row is really written, by the one direct query", async () => {
    const wedge = sameDatabase();
    (wedge as unknown as { runSchema: () => Promise<void> }).runSchema = async () => { throw new Error(UNIQUE); };
    const rows = () => store!.queryFirst<{ job: string; status: string; error: string }>(`SELECT job, status, error FROM maintenance_runs WHERE job = 'schema_apply_wedge'`);
    const before = (await rows()).length;
    try {
      await expect(wedge.initialize()).rejects.toThrow(UNIQUE);
      expect(wedge.isStarting()).toBe(false);
      const after = await rows();
      expect(after.length).toBe(before + 1);
      for (const r of after) expect(r).toMatchObject({ job: "schema_apply_wedge", status: "error" });
      expect(after.some((r) => r.error.includes("node scripts/predeploy-dedup.mjs --apply") && r.error.includes("x_unique"))).toBe(true);
    } finally {
      await wedge.dispose().catch(() => undefined);
    }
  });

  itDb("against a database, through a proxy whose connection goes silent: the store reconnects and the query is answered", async () => {
    // The real client and a real socket: the proxy keeps the connection open
    // and passes nothing more in either direction, so the close handshake is
    // never answered. New connections pass.
    const [, host, port] = /^wss?:\/\/([^:/]+):(\d+)/.exec(URL)!;
    const pairs = new Set<{ client: Socket; upstream: Socket; silent: boolean }>();
    const proxy = createServer((client) => {
      const upstream = netConnect(Number(port), host);
      const pair = { client, upstream, silent: false };
      pairs.add(pair);
      client.on("data", (chunk) => { if (!pair.silent) upstream.write(chunk); });
      upstream.on("data", (chunk) => { if (!pair.silent) client.write(chunk); });
      const end = () => { pairs.delete(pair); client.destroy(); upstream.destroy(); };
      client.on("close", end);
      upstream.on("close", end);
      client.on("error", () => undefined);
      upstream.on("error", () => undefined);
    });
    await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
    const via = `ws://127.0.0.1:${(proxy.address() as { port: number }).port}/rpc`;
    const st = new SurrealStore({ url: via, httpUrl: via.replace("ws://", "http://").replace("/rpc", ""), user: USER, pass: PASS, ns: TEST_NS, db: TEST_DB } as never, { skipSupervisorRegister: true });
    try {
      await st.initialize();
      expect(st.isAvailable()).toBe(true);
      expect(pairs.size).toBe(1);
      const old = (st as unknown as { db: { isConnected: boolean; query(sql: string): Promise<unknown> } }).db;
      expect(old.isConnected).toBe(true);
      for (const p of pairs) p.silent = true;
      (st as unknown as { zombieSuspect: boolean }).zombieSuspect = true; // what a query that passed its deadline sets
      const t0 = Date.now();
      expect(await st.queryFirst("RETURN [{ n: 1 }]")).toEqual([{ n: 1 }]);
      expect(Date.now() - t0).toBeLessThan(10_000);
      expect(pairs.size).toBe(2); // the silent one, left behind, and a new one
      // The client left behind was told its socket has closed: it no longer
      // reports itself connected (it did, for as long as the socket stayed
      // open) and refuses a query at once.
      const second = (st as unknown as { db: typeof old }).db;
      expect(second).not.toBe(old);
      expect(old.isConnected).toBe(false);
      await expect(old.query("RETURN 1")).rejects.toThrow(/connected/i);
      // The same again for the client the reconnect made.
      expect(second.isConnected).toBe(true);
      for (const p of pairs) p.silent = true;
      (st as unknown as { zombieSuspect: boolean }).zombieSuspect = true;
      expect(await st.queryFirst("RETURN [{ n: 2 }]")).toEqual([{ n: 2 }]);
      expect(pairs.size).toBe(3);
      expect(second.isConnected).toBe(false);
    } finally {
      for (const p of pairs) { p.client.destroy(); p.upstream.destroy(); }
      await new Promise<void>((r) => proxy.close(() => r()));
      await st.dispose().catch(() => undefined);
    }
  });

  itDb("against a database: queries in flight when the connection goes silent are answered by the one that replaces it, and that one is not replaced in turn", async () => {
    const [, host, port] = /^wss?:\/\/([^:/]+):(\d+)/.exec(URL)!;
    const pairs = new Set<{ client: Socket; upstream: Socket; silent: boolean }>();
    let opened = 0;
    const proxy = createServer((client) => {
      opened++;
      const upstream = netConnect(Number(port), host);
      const pair = { client, upstream, silent: false };
      pairs.add(pair);
      client.on("data", (chunk) => { if (!pair.silent) upstream.write(chunk); });
      upstream.on("data", (chunk) => { if (!pair.silent) client.write(chunk); });
      const end = () => { pairs.delete(pair); client.destroy(); upstream.destroy(); };
      client.on("close", end);
      upstream.on("close", end);
      client.on("error", () => undefined);
      upstream.on("error", () => undefined);
    });
    await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
    const via = `ws://127.0.0.1:${(proxy.address() as { port: number }).port}/rpc`;
    const st = new SurrealStore({ url: via, httpUrl: via.replace("ws://", "http://").replace("/rpc", ""), user: USER, pass: PASS, ns: TEST_NS, db: TEST_DB } as never, { skipSupervisorRegister: true });
    const inner = st as unknown as {
      withRetry<T>(fn: () => Promise<T>): Promise<T>;
      deadlineQuery(sql: string, bindings: undefined, ms: number): Promise<unknown[]>;
    };
    const Store = SurrealStore as unknown as { CLOSE_TIMEOUT_MS: number };
    const limit = Store.CLOSE_TIMEOUT_MS;
    Store.CLOSE_TIMEOUT_MS = 200; // so that the reconnect is over well before the next deadline below
    const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
    try {
      await st.initialize();
      expect(opened).toBe(1);
      for (const p of pairs) p.silent = true;
      // Five queries half a second apart, each with a deadline of three
      // seconds, as queryFirst() makes them but for the deadline.
      const ask = (n: number) => inner.withRetry(() => inner.deadlineQuery(`USE NS ${TEST_NS} DB ${TEST_DB}; RETURN ${n}`, undefined, 3_000));
      const answers: Promise<unknown[]>[] = [];
      for (let n = 1; n <= 5; n++) { answers.push(ask(n)); await sleep(500); }
      // The first passes its deadline after 3 seconds and the store
      // reconnects. The other four were sent on the old connection too. Left
      // waiting there, each passed its own deadline up to 2 seconds later and
      // had the new connection replaced.
      const got = await Promise.all(answers);
      expect(got.map((r) => r[r.length - 1])).toEqual([1, 2, 3, 4, 5]);
      await sleep(2_500); // past the last of those deadlines
      expect(opened).toBe(2);
      expect(await st.queryFirst("RETURN [{ n: 6 }]")).toEqual([{ n: 6 }]);
      expect(opened).toBe(2);
    } finally {
      Store.CLOSE_TIMEOUT_MS = limit;
      for (const p of pairs) { p.client.destroy(); p.upstream.destroy(); }
      await new Promise<void>((r) => proxy.close(() => r()));
      await st.dispose().catch(() => undefined);
    }
  }, 30_000);

  itDb("against a database: close() ends a query in flight on a connection that has gone silent when the close is given up, not at the query's deadline", async () => {
    const [, host, port] = /^wss?:\/\/([^:/]+):(\d+)/.exec(URL)!;
    const pairs = new Set<{ client: Socket; upstream: Socket; silent: boolean }>();
    let opened = 0;
    const proxy = createServer((client) => {
      opened++;
      const upstream = netConnect(Number(port), host);
      const pair = { client, upstream, silent: false };
      pairs.add(pair);
      client.on("data", (chunk) => { if (!pair.silent) upstream.write(chunk); });
      upstream.on("data", (chunk) => { if (!pair.silent) client.write(chunk); });
      const end = () => { pairs.delete(pair); client.destroy(); upstream.destroy(); };
      client.on("close", end);
      upstream.on("close", end);
      client.on("error", () => undefined);
      upstream.on("error", () => undefined);
    });
    await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
    const via = `ws://127.0.0.1:${(proxy.address() as { port: number }).port}/rpc`;
    const st = new SurrealStore({ url: via, httpUrl: via.replace("ws://", "http://").replace("/rpc", ""), user: USER, pass: PASS, ns: TEST_NS, db: TEST_DB } as never, { skipSupervisorRegister: true });
    const Store = SurrealStore as unknown as { CLOSE_TIMEOUT_MS: number };
    const limit = Store.CLOSE_TIMEOUT_MS;
    Store.CLOSE_TIMEOUT_MS = 200;
    const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
    try {
      await st.initialize();
      expect(opened).toBe(1);
      const client = (st as unknown as { db: { isConnected: boolean } }).db;
      for (const p of pairs) p.silent = true;
      // As queryFirst() sends it: its own deadline is QUERY_DEADLINE_MS away.
      const asked = st.queryFirst("RETURN 1").then(() => "answered", (e: Error) => e.message);
      await sleep(50);
      expect((st as unknown as { inFlight: Set<unknown> }).inFlight.size).toBe(1);
      const t0 = Date.now();
      await st.close();
      expect(Date.now() - t0).toBeGreaterThanOrEqual(190); // the close was never answered
      expect(await Promise.race([asked, sleep(1_000).then(() => "STILL WAITING")])).toBe(STORE_CLOSED);
      expect((st as unknown as { inFlight: Set<unknown> }).inFlight.size).toBe(0);
      expect(client.isConnected).toBe(false);
      expect(opened).toBe(1); // no connection was opened to send it again on
    } finally {
      Store.CLOSE_TIMEOUT_MS = limit;
      for (const p of pairs) { p.client.destroy(); p.upstream.destroy(); }
      await new Promise<void>((r) => proxy.close(() => r()));
      await st.dispose().catch(() => undefined);
    }
  }, 15_000);

  itDb("against a database: a query made after close() has overtaken a reconnect's wait for the old connection fails at once, not at its deadline", async () => {
    const [, host, port] = /^wss?:\/\/([^:/]+):(\d+)/.exec(URL)!;
    const pairs = new Set<{ client: Socket; upstream: Socket; silent: boolean }>();
    let opened = 0;
    const proxy = createServer((client) => {
      opened++;
      const upstream = netConnect(Number(port), host);
      const pair = { client, upstream, silent: false };
      pairs.add(pair);
      client.on("data", (chunk) => { if (!pair.silent) upstream.write(chunk); });
      upstream.on("data", (chunk) => { if (!pair.silent) client.write(chunk); });
      const end = () => { pairs.delete(pair); client.destroy(); upstream.destroy(); };
      client.on("close", end);
      upstream.on("close", end);
      client.on("error", () => undefined);
      upstream.on("error", () => undefined);
    });
    await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
    const via = `ws://127.0.0.1:${(proxy.address() as { port: number }).port}/rpc`;
    const st = new SurrealStore({ url: via, httpUrl: via.replace("ws://", "http://").replace("/rpc", ""), user: USER, pass: PASS, ns: TEST_NS, db: TEST_DB } as never, { skipSupervisorRegister: true });
    const Store = SurrealStore as unknown as { CLOSE_TIMEOUT_MS: number };
    const limit = Store.CLOSE_TIMEOUT_MS;
    Store.CLOSE_TIMEOUT_MS = 1_500;
    const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
    try {
      await st.initialize();
      expect(opened).toBe(1);
      for (const p of pairs) p.silent = true;
      // A query's deadline has flagged the connection. The next query begins
      // a reconnect, which waits 1.5 seconds here for the old one to close.
      (st as unknown as { zombieSuspect: boolean }).zombieSuspect = true;
      const waiting = st.queryFirst("RETURN 1").then(() => "answered", (e: Error) => e.message);
      await sleep(100);
      const t0 = Date.now();
      await st.close();
      expect(Date.now() - t0).toBeLessThan(1_000); // the client is closing already: its close() returns at once
      // The client's own close is not over and it still reports a connection. The store does not.
      expect((st as unknown as { db: { isConnected: boolean } }).db.isConnected).toBe(true);
      expect([st.isAvailable(), st.isConnected(), st.getInfo().connected]).toEqual([false, false, false]);
      // The client would still take a call here, and never answer it.
      const late = st.queryFirst("RETURN 2").then(() => "answered", (e: Error) => e.message);
      expect(await Promise.race([late, sleep(1_000).then(() => "STILL WAITING")])).toBe(STORE_CLOSED_NOT_SENT);
      // The one that began the reconnect fails when the reconnect returns.
      expect(await Promise.race([waiting, sleep(3_000).then(() => "STILL WAITING")])).toBe(STORE_CLOSED_NOT_SENT);
      expect((st as unknown as { inFlight: Set<unknown> }).inFlight.size).toBe(0);
      expect(opened).toBe(1);
    } finally {
      Store.CLOSE_TIMEOUT_MS = limit;
      for (const p of pairs) { p.client.destroy(); p.upstream.destroy(); }
      await new Promise<void>((r) => proxy.close(() => r()));
      await st.dispose().catch(() => undefined);
    }
  }, 15_000);

  itDb("in that state the directory decides, not the row, and nothing is created through the store", async () => {
    const dirA = dir("spr-h-"), dirB = dir("spr-i-"), dirNew = dir("spr-j-");
    const projectA = await liveSession("spr-moved", dirA);
    const projectB = await liveSession("spr-elsewhere", dirB);
    expect(projectB).not.toBe(projectA);
    const degraded = sameDatabase();
    (degraded as unknown as { runSchema: () => Promise<void> }).runSchema = async () => { throw new Error("schema deadline (forced)"); };
    try {
      await expect(degraded.initialize()).rejects.toThrow("schema deadline (forced)");
      expect(degraded.isAvailable()).toBe(false);
      expect(degraded.isConnected()).toBe(true);
      const projects = async () => (await store!.queryFirst<{ n: number }>(`SELECT count() AS n FROM project GROUP ALL`))[0]?.n ?? 0;
      const before = await projects();
      // The conversation began in A, as its row says, and is in B now.
      const moved = Object.assign(new RealSessionState("spr-moved", "spr-moved"), { cwd: dirB });
      expect(await ensureSessionProject(degraded, moved)).toBe(projectB);
      // A directory no project exists for: none, and none is created.
      const unseen = Object.assign(new RealSessionState("spr-moved", "spr-moved"), { cwd: dirNew });
      expect(await ensureSessionProject(degraded, unseen)).toBe("");
      expect(unseen.projectId).toBe("");
      expect(await projects()).toBe(before);
      // Through an available store the same session gets one for it.
      const created = await ensureSessionProject(store!, unseen);
      expect(created).toMatch(/^project:/);
      expect([projectA, projectB]).not.toContain(created);
      expect(await projects()).toBe(before + 1);
    } finally {
      await degraded.dispose().catch(() => undefined);
    }
  });
});

describe("recall scoped to memories, concepts or artifacts asks for no archived turn", () => {
  const archiveLimit = async (turn: number | undefined) => {
    const { store: st, queryBatch } = fakeStore();
    await st.vectorSearch([0.1, 0.2, 0.3], "sid", { ...(turn === undefined ? {} : { turn }), identity: 0, concept: 0, memory: 15, artifact: 0 });
    const stmts = queryBatch.mock.calls[0][0] as string[];
    const archive = stmts.filter((s) => /FROM turn_archive\b/.test(s));
    expect(archive.length).toBe(1);
    return Number(/LIMIT (\d+)\s*$/.exec(flat(archive[0]))?.[1]);
  };

  it("no turns asked for: none from the archive either (until 0.9.4: one)", async () => {
    expect(await archiveLimit(0)).toBe(0);
  });

  it("a turn budget keeps its archive share, with the floor of one", async () => {
    expect(await archiveLimit(1)).toBe(1);
    expect(await archiveLimit(2)).toBe(1);
    expect(await archiveLimit(10)).toBe(2);
    expect(await archiveLimit(20)).toBe(4);
    expect(await archiveLimit(undefined)).toBe(4); // default budget of 20
  });
});

// ── The real session object ───────────────────────────────────────────────

describe("with the session object the daemon really creates", () => {
  it("a new session has not been looked up yet, and recovery works on it", async () => {
    expect(new RealSessionState("s", "s").projectRecoveryMissed).toBe(false);
    const { store: st, queryFirst } = fakeStore({ queryFirst: (sql) => (sql.includes("FROM session") ? [{ project_id: "project:abc" }] : [{ id: "project:abc" }]) });
    const state = new GlobalPluginState({ thresholds: { midSessionCleanupThreshold: 1 } } as never, st, { isAvailable: () => false } as never);
    const SID = "5c1f0a52-7a0e-4f0b-9c55-0d7f6a1f2b10";
    const s = state.getOrCreateSession(SID, SID); // what the tool wrapper does after a restart
    expect(s.projectId).toBe("");
    expect(s.cwd ?? "").toBe("");
    expect(await ensureSessionProject(st, s)).toBe("project:abc");
    expect(state.getSession(SID)!.projectId).toBe("project:abc");
    expect(queryFirst.mock.calls[0][1]).toEqual({ kc: SID });
  });

  it("a session that reports a directory is resolved from the directory and its row is never read", async () => {
    const projectOfSession = vi.fn(async () => "project:from_row");
    const ensureProjectByRoot = vi.fn(async () => "project:from_cwd");
    const st = { isAvailable: () => true, projectOfSession, ensureProjectByRoot, stampSessionProject: vi.fn(async () => undefined) } as never;
    const s = new RealSessionState("claude-session-11", "claude-session-11");
    s.cwd = dir("spr-n-");
    expect(await ensureSessionProject(st, s)).toBe("project:from_cwd");
    expect(projectOfSession).not.toHaveBeenCalled();
    expect(ensureProjectByRoot).toHaveBeenCalledTimes(1);
  });
});

// ── The hooks that store the conversation ─────────────────────────────────
// A recreated session has no directory, and ignore_projects is matched on the
// directory. Stop stores the assistant's reply; it takes the directory from
// its own payload first. PreCompact has nothing to store for such a session
// and takes no directory.

describe("Stop hands a recreated session its directory before it stores anything", () => {
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, UI: process.env.LAQRUMCODE_UI };
  const restoreEnv = () => {
    for (const [k, v] of [["HOME", saved.HOME], ["USERPROFILE", saved.USERPROFILE], ["LAQRUMCODE_UI", saved.UI]] as const) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    _resetPrivacyCache();
  };
  afterAll(restoreEnv);

  /** A home directory whose privacy.json ignores `rules`, a transcript with one
   *  assistant reply, and a daemon state whose store records what is stored. */
  function setup(rules: string[], opts: { rowProject?: string; longHome?: boolean } = {}) {
    let home = dir("spr-home-");
    if (opts.longHome) { // a home of 100 bytes or more: no socket name in it fits sun_path
      home = join(home, "h".repeat(Math.max(1, 100 - Buffer.byteLength(home) - 1)));
      mkdirSync(home);
    }
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.LAQRUMCODE_UI = "0";
    mkdirSync(join(home, ".laqrumcode", "cache"), { recursive: true });
    writeFileSync(join(home, ".laqrumcode", "privacy.json"), JSON.stringify({ ignore_projects: rules }));
    _resetPrivacyCache();
    const transcript = join(home, "transcript.jsonl");
    writeFileSync(transcript, JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "A confidential reply about the client's internals." }] } }) + "\n");
    const upsertTurn = vi.fn(async (_t: { text?: string; project_id?: string }) => "turn:stored1");
    const ensureProjectByRoot = vi.fn(async () => "project:from_cwd");
    const projectOfSession = vi.fn(async () => opts.rowProject ?? "");
    const st = {
      isAvailable: () => true,
      projectOfSession, ensureProjectByRoot, upsertTurn,
      stampSessionProject: vi.fn(async () => undefined),
      relate: vi.fn(async () => undefined),
      queryFirst: vi.fn(async () => []), queryExec: vi.fn(async () => undefined), queryBatch: vi.fn(async () => []),
      addSessionTokens: vi.fn(async () => undefined),
      createCompactionCheckpoint: vi.fn(async () => "compaction_checkpoint:c1"),
      getSessionTurns: vi.fn(async () => []),
    };
    const state = new GlobalPluginState(
      { thresholds: { midSessionCleanupThreshold: 1 }, paths: { cacheDir: join(home, ".laqrumcode", "cache") } } as never,
      st as never,
      { isAvailable: () => false } as never,
    );
    (state as unknown as { lastRollupDay: string }).lastRollupDay = new Date().toISOString().slice(0, 10); // no daily rollup in a test
    return { home, transcript, state, st, upsertTurn, ensureProjectByRoot, projectOfSession };
  }
  /** The daemon restarted mid-turn and a tool call recreated the session. */
  async function recreated(state: GlobalPluginState, st: unknown, sid: string) {
    const s = state.getOrCreateSession(sid, sid);
    await ensureSessionProject(st as never, s);
    expect(s.cwd ?? "").toBe("");
    return s;
  }
  const clientDir = () => { const d = join(dir("spr-work-"), "client-x", "app"); mkdirSync(d, { recursive: true }); return d; };

  it("Stop: the reply of an ignored project is not stored (by name, by path, by a directory above it)", async () => {
    for (const rule of ["client-x", "PATH", "PARENT"]) {
      const cwd = clientDir();
      const { state, st, transcript, upsertTurn } = setup([rule === "PATH" ? cwd : rule === "PARENT" ? dirname(cwd) : rule], { rowProject: "project:recovered" });
      const s = await recreated(state, st, "claude-session-12");
      expect(s.projectId).toBe("project:recovered");
      await handleStop(state, { session_id: "claude-session-12", cwd, transcript_path: transcript, hook_event_name: "Stop" });
      expect(s.cwd, rule).toBe(cwd);
      expect(upsertTurn, rule).not.toHaveBeenCalled();
    }
  });

  it("Stop: a project that is not ignored is stored as before, under the project its row records", async () => {
    const cwd = clientDir();
    const { state, st, transcript, upsertTurn, ensureProjectByRoot } = setup(["some-other-project"], { rowProject: "project:recovered" });
    await recreated(state, st, "claude-session-13");
    await handleStop(state, { session_id: "claude-session-13", cwd, transcript_path: transcript, hook_event_name: "Stop" });
    expect(upsertTurn).toHaveBeenCalledTimes(1);
    expect(upsertTurn.mock.calls[0][0]).toMatchObject({ role: "assistant", project_id: "project:recovered", session_id: "claude-session-13" });
    expect(ensureProjectByRoot).not.toHaveBeenCalled(); // the row's project is kept, not re-resolved
  });

  it("Stop: a session whose row has no project gets one from the directory, and the turn is stored under it", async () => {
    const cwd = clientDir();
    const { state, st, transcript, upsertTurn, ensureProjectByRoot } = setup([]);
    const s = await recreated(state, st, "claude-session-14");
    expect(s.projectId).toBe("");
    await handleStop(state, { session_id: "claude-session-14", cwd, transcript_path: transcript, hook_event_name: "Stop" });
    expect(ensureProjectByRoot).toHaveBeenCalledTimes(1);
    expect(s.projectId).toBe("project:from_cwd");
    expect(upsertTurn.mock.calls[0][0]).toMatchObject({ project_id: "project:from_cwd" });
  });

  it("Stop: a session that has a directory keeps it, and a background extraction session is never given one", async () => {
    const cwd = clientDir();
    const elsewhere = clientDir();
    const { state, st, transcript, ensureProjectByRoot } = setup([]);
    const kept = await recreated(state, st, "claude-session-15");
    kept.cwd = cwd;
    await handleStop(state, { session_id: "claude-session-15", cwd: elsewhere, transcript_path: transcript });
    expect(kept.cwd).toBe(cwd);

    const drain = await recreated(state, st, "0f6a3f0e-2f4d-4c57-9d0e-5f6f3b1c2a11");
    ensureProjectByRoot.mockClear();
    await handleStop(state, { session_id: drain.sessionId, cwd: elsewhere, transcript_path: transcript, laqrumcode_drain_session: true });
    expect(drain.cwd ?? "").toBe("");
    expect(drain.projectId).toBe("");
    expect(ensureProjectByRoot).not.toHaveBeenCalled();
  });

  it("PreCompact stores nothing for a recreated session and takes no directory or project from its payload", async () => {
    // It can come from something working in another directory, and a session
    // in this state has no text for it to flush (see the test of the writers).
    const cwd = clientDir();
    for (const rowProject of ["project:recovered", undefined]) {
      const { state, st, upsertTurn, ensureProjectByRoot } = setup(["client-x"], { rowProject });
      const s = await recreated(state, st, "claude-session-16");
      await handlePreCompact(state, { session_id: "claude-session-16", cwd, hook_event_name: "PreCompact" });
      expect(upsertTurn).not.toHaveBeenCalled();
      expect(s.cwd ?? "").toBe("");
      expect(s.projectId).toBe(rowProject ?? "");
      expect(ensureProjectByRoot).not.toHaveBeenCalled();
    }
  });

  it("PreCompact after Stop: the directory Stop handed back decides whether the flushed reply is stored", async () => {
    const cwd = clientDir();
    const ignored = setup(["client-x"], { rowProject: "project:recovered" });
    await recreated(ignored.state, ignored.st, "claude-session-17");
    await handleStop(ignored.state, { session_id: "claude-session-17", cwd, transcript_path: ignored.transcript, hook_event_name: "Stop" });
    await handlePreCompact(ignored.state, { session_id: "claude-session-17", cwd, hook_event_name: "PreCompact" });
    expect(ignored.upsertTurn).not.toHaveBeenCalled();

    const open = setup(["some-other-project"], { rowProject: "project:recovered" });
    await recreated(open.state, open.st, "claude-session-23");
    await handleStop(open.state, { session_id: "claude-session-23", cwd, transcript_path: open.transcript, hook_event_name: "Stop" });
    await handlePreCompact(open.state, { session_id: "claude-session-23", cwd, hook_event_name: "PreCompact" });
    expect(open.upsertTurn.mock.calls.length).toBeGreaterThanOrEqual(2); // Stop's, then the flush
    for (const call of open.upsertTurn.mock.calls) expect(call[0]).toMatchObject({ role: "assistant", project_id: "project:recovered" });
  });

  it("restoreSessionCwd never throws, whatever the store does", async () => {
    const boom = { isAvailable: () => true, projectOfSession: async () => { throw new Error("db away"); }, ensureProjectByRoot: async () => { throw new Error("db away"); } } as never;
    for (const cwd of [dir("spr-o-"), join(tmpdir(), "spr-does-not-exist-" + Date.now())]) {
      const s = new RealSessionState("claude-session-18", "claude-session-18");
      await expect(restoreSessionCwd(boom, s, { cwd })).resolves.toBeUndefined();
      expect(s.cwd).toBe(cwd);
      expect(s.projectId).toBe("");
    }
    const down = new RealSessionState("claude-session-19", "claude-session-19");
    await expect(restoreSessionCwd({ isAvailable: () => false, isConnected: () => false } as never, down, { cwd: dir("spr-p-") })).resolves.toBeUndefined();
  });

  // The whole route a real hook takes: the hook script Claude Code runs, the
  // daemon's HTTP API, the handler registered for the event as the daemon
  // registers it. (The hook script speaks to a Unix socket; not on Windows.)
  it("end to end through hook-proxy.cjs and the HTTP route: an ignored project's reply is not stored", async (ctx) => {
    if (process.platform === "win32") return ctx.skip();
    const cwd = clientDir();
    const { home, state, st, transcript, upsertTurn } = setup(["client-x"], { rowProject: "project:recovered" });
    const s = await recreated(state, st, "claude-session-21");
    registerHookHandler("stop", handleStop); // src/daemon/index.ts registers exactly this
    await startHttpApi(state, join(home, `.laqrumcode-${process.pid}.sock`), home);
    try {
      const fire = (payload: object) => new Promise<{ out: string; code: number | null }>((res) => {
        const child = spawn(process.execPath, [join(REPO, "hooks", "scripts", "hook-proxy.cjs"), "stop"], {
          env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_PLUGIN_ROOT: dir("spr-noplug-"), LAQRUMCODE_DRAIN_SESSION: "" },
        });
        let out = "";
        child.stdout.on("data", (d) => { out += d; });
        child.on("close", (code) => res({ out, code }));
        child.stdin.end(JSON.stringify(payload));
      });
      const r = await fire({ session_id: "claude-session-21", cwd, transcript_path: transcript, hook_event_name: "Stop" });
      expect(r.out).not.toMatch(/unreachable/);
      await vi.waitFor(() => expect(s.cwd).toBe(cwd), { timeout: 10_000 }); // the hook reached the handler
      expect(upsertTurn).not.toHaveBeenCalled();

      // Control: the same route does store a project that is not ignored.
      const open = clientDir().replace("client-x", "client-y");
      mkdirSync(open, { recursive: true });
      const t = await recreated(state, st, "claude-session-22");
      await fire({ session_id: "claude-session-22", cwd: open, transcript_path: transcript, hook_event_name: "Stop" });
      await vi.waitFor(() => expect(upsertTurn).toHaveBeenCalledTimes(1), { timeout: 10_000 });
      expect(t.cwd).toBe(open);
    } finally {
      await stopHttpApi();
    }
  }, 60_000);

  // In a home too long for a Unix socket path, Node would bind the hook API's
  // socket at its truncated prefix, where the hook script does not look: until
  // 0.9.4 every hook there reported the daemon unreachable. The hook API now
  // listens on TCP and writes its port file, which the hook script reads when
  // it finds no socket, and the hooks go through, authenticated both ways.
  it("end to end through hook-proxy.cjs in a home too long for a Unix socket: the hook API listens on TCP and the hook reaches it", async (ctx) => {
    if (process.platform === "win32") return ctx.skip(); // TCP is the only transport there
    const cwd = clientDir();
    const { home, state, st, transcript, upsertTurn } = setup(["client-x"], { rowProject: "project:recovered", longHome: true });
    const sock = join(home, `.laqrumcode-${process.pid}.sock`);
    expect(unixSocketPathFits(sock)).toBe(false);
    const s = await recreated(state, st, "claude-session-24");
    registerHookHandler("stop", handleStop);
    const errors = vi.spyOn(log, "error");
    await startHttpApi(state, sock, home);
    try {
      // Straight to TCP: no bind at the socket path (nor at its prefix), no error.
      expect(errors).not.toHaveBeenCalled();
      expect(readdirSync(home).filter((n) => n.startsWith(".laqrumcode-")).sort()).toEqual([".laqrumcode-port"]);
      expect(readdirSync(dirname(home))).toEqual([home.slice(dirname(home).length + 1)]);
      const fire = (payload: object) => new Promise<string>((res) => {
        const child = spawn(process.execPath, [join(REPO, "hooks", "scripts", "hook-proxy.cjs"), "stop"], {
          env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_PLUGIN_ROOT: dir("spr-noplug-"), LAQRUMCODE_DRAIN_SESSION: "" },
        });
        let out = "";
        child.stdout.on("data", (d) => { out += d; });
        child.on("close", () => res(out));
        child.stdin.end(JSON.stringify(payload));
      });
      expect(await fire({ session_id: "claude-session-24", cwd, transcript_path: transcript, hook_event_name: "Stop" })).not.toMatch(/unreachable/);
      await vi.waitFor(() => expect(s.cwd).toBe(cwd), { timeout: 10_000 }); // the hook reached the handler
      expect(upsertTurn).not.toHaveBeenCalled();
      // A project that is not ignored: its reply is stored, over the same route.
      const open = clientDir().replace("client-x", "client-y");
      mkdirSync(open, { recursive: true });
      const t = await recreated(state, st, "claude-session-25");
      await fire({ session_id: "claude-session-25", cwd: open, transcript_path: transcript, hook_event_name: "Stop" });
      await vi.waitFor(() => expect(upsertTurn).toHaveBeenCalledTimes(1), { timeout: 10_000 });
      expect(t.cwd).toBe(open);
    } finally {
      errors.mockRestore();
      await stopHttpApi();
    }
  }, 60_000);

  // Until 0.9.4 stopHttpApi kept a path whose file was already gone, so a
  // later stop deleted whatever had been put there since: another listener's
  // socket, another daemon's port file.
  it("stopHttpApi forgets its socket and its port file even when they are already gone: a later stop deletes nothing put there since", async (ctx) => {
    if (process.platform === "win32") return ctx.skip();
    const { home, state } = setup([]);
    const sock = join(home, `.laqrumcode-${process.pid}.sock`);
    if (!unixSocketPathFits(sock)) return ctx.skip(); // TMPDIR too long for a Unix socket path
    const portFile = join(home, ".laqrumcode-port");
    // A Unix socket whose file is gone when the API stops; then another's file there.
    await startHttpApi(state, sock, home);
    try { expect(statSync(sock).isSocket()).toBe(true); rmSync(sock); } finally { await stopHttpApi(); }
    writeFileSync(sock, "another listener's");
    // A TCP listener whose port file is gone when it stops; then another's file there.
    await startHttpApi(state, undefined, home);
    try { expect(existsSync(portFile)).toBe(true); rmSync(portFile); } finally { await stopHttpApi(); }
    expect(readFileSync(sock, "utf8")).toBe("another listener's");
    writeFileSync(portFile, "12345");
    // A Unix socket elsewhere: its stop removes its own socket and nothing else.
    const other = join(home, "b");
    mkdirSync(other);
    const sock2 = join(other, `.laqrumcode-${process.pid}.sock`);
    await startHttpApi(state, sock2, home);
    try { expect(statSync(sock2).isSocket()).toBe(true); } finally { await stopHttpApi(); }
    expect(existsSync(sock2)).toBe(false);
    expect(readFileSync(portFile, "utf8")).toBe("12345");
    expect(readFileSync(sock, "utf8")).toBe("another listener's");
  }, 30_000);
});

// ── Work queued for an unfinished session row ────────────────────────────
// SessionStart queues extraction for every session row that never ended
// cleanly (runDeferredCleanup). A long conversation leaves such a row behind
// each time it compacts or resumes, so most extraction is queued this way.
// Until 0.9.4 those items carried no project: everything extracted from them
// was stored unscoped, and the handoff note was not written at all.

describe("extraction queued for an unfinished session row keeps the row's project", () => {
  /** The store as runDeferredCleanup uses it, recording what it queues. */
  const cleanupStore = (orphans: Array<Record<string, unknown>>, opts: { turns?: number; pairQueued?: boolean } = {}) => {
    const created: Array<Record<string, unknown>> = [];
    const st = {
      isAvailable: () => true,
      queryFirst: vi.fn(async () => []), // no soul, no soul state
      hasPendingWorkOfType: vi.fn(async () => opts.pairQueued ?? true),
      hasPendingWorkFor: vi.fn(async () => false), // no extraction waiting for the conversation
      getOrphanedSessions: vi.fn(async () => orphans),
      claimSessionForCleanup: vi.fn(async () => true),
      countTurnsSinceLastExtraction: vi.fn(async () => opts.turns ?? 5),
      queryExec: vi.fn(async (sql: string, b?: { data?: Record<string, unknown> }) => {
        if (sql.startsWith("CREATE pending_work")) created.push(b!.data!);
      }),
      clearSessionClaim: vi.fn(async () => undefined),
      releaseSessionClaim: vi.fn(async () => undefined),
    };
    return { st: st as never, created };
  };
  const row = (project_id?: unknown) => ({ id: "session:abc", started_at: "2026-12-01T00:00:00Z", kc_session_id: "claude-session-20", ...(project_id === undefined ? {} : { project_id }) });

  it("the session's extraction item carries the project its row records", async () => {
    for (const stored of ["project:abc123", { tb: "project", id: "abc123", toString: () => "project:abc123" }]) {
      const { st, created } = cleanupStore([row(stored)]);
      expect(await runDeferredCleanup(st)).toBe(1);
      expect(created.length).toBe(1);
      expect(created[0]).toMatchObject({ work_type: "coalesced_extraction", session_id: "claude-session-20", surreal_session_id: "session:abc", project_id: "project:abc123" });
      expect(typeof created[0].project_id).toBe("string");
    }
  });

  it("several unfinished rows in one pass: each item carries its own row's project, not another row's", async () => {
    const rows = [
      { id: "session:r1", started_at: "2026-12-01T00:00:00Z", kc_session_id: "claude-session-31", project_id: "project:one" },
      { id: "session:r2", started_at: "2026-12-01T00:00:01Z", kc_session_id: "claude-session-32" },
      { id: "session:r3", started_at: "2026-12-01T00:00:02Z", kc_session_id: "claude-session-33", project_id: "project:three" },
    ];
    const { st, created } = cleanupStore(rows);
    expect(await runDeferredCleanup(st)).toBe(3);
    const bySession = Object.fromEntries(created.map((c) => [c.session_id, "project_id" in c ? c.project_id : "(none)"]));
    expect(bySession).toEqual({ "claude-session-31": "project:one", "claude-session-32": "(none)", "claude-session-33": "project:three" });
    expect(created.map((c) => c.surreal_session_id)).toEqual(["session:r1", "session:r2", "session:r3"]);
  });

  it("a row with no project, or with something else in that column, queues the item without one (never null or empty)", async () => {
    for (const stored of [undefined, null, "", "memory:abc", "project:", "project:abc; DELETE memory", "project:abc\n", 42, {}]) {
      const { st, created } = cleanupStore([row(stored)]);
      expect(await runDeferredCleanup(st), JSON.stringify(stored)).toBe(1);
      expect(created[0].work_type).toBe("coalesced_extraction");
      expect("project_id" in created[0], JSON.stringify(stored)).toBe(false);
    }
  });

  it("the graduation pair is queued as before, without a project: it is not about one session", async () => {
    const { st, created } = cleanupStore([row("project:abc123")], { pairQueued: false });
    expect(await runDeferredCleanup(st)).toBe(3);
    const pair = created.filter((c) => c.work_type !== "coalesced_extraction");
    expect(pair.map((c) => c.work_type).sort()).toEqual(["causal_graduate", "soul_generate"]);
    for (const item of pair) expect("project_id" in item).toBe(false);
  });

  it("orphanProject accepts exactly a project record id", () => {
    expect(orphanProject("project:abc_123")).toBe("project:abc_123");
    expect(orphanProject({ toString: () => "project:x1" })).toBe("project:x1");
    for (const v of [undefined, null, "", "project", "project:", "xproject:abc", "project:a b", "project:a-b", "project:abc\n", " project:abc", "task:abc", 0, false, [], {}]) {
      expect(orphanProject(v), JSON.stringify(v)).toBe("");
    }
  });

  it("the orphan query returns the row's project", async () => {
    // Its last statement lists the rows; the ones before it find the rows to
    // leave alone (test/session-cleanup-liveness.test.ts), here none.
    const { store: st, queryFirst } = fakeStore({ queryFirst: (sql) => (sql.includes("project_id") ? [{ id: "session:abc", started_at: "x", kc_session_id: "k", project_id: "project:abc" }] : []) });
    const rows = await st.getOrphanedSessions(7);
    expect(rows[0].project_id).toBe("project:abc");
    const last = queryFirst.mock.calls[queryFirst.mock.calls.length - 1];
    expect(flat(last[0])).toMatch(/^SELECT id, started_at, kc_session_id, project_id FROM session WHERE /);
    expect(flat(last[0])).toMatch(/ ORDER BY started_at DESC LIMIT \$lim$/);
    expect(last[1]).toEqual({ lim: 7, skip: [] });
  });

  itDb("end to end against a database: the queued row has the project, and a row without one has none", async () => {
    const project = await liveSession("spr-orphan-seed", dir("spr-m-"));
    // Not used for three hours: a row used more recently may be a running
    // session's, and the cleanup leaves it alone.
    await store!.queryExec(`CREATE session:spr_orphan_p SET agent_id = 'agent:test', kc_session_id = 'spr-orphan-with', project_id = $p, started_at = time::now() - 4h, last_active = time::now() - 3h`, { p: project });
    await store!.queryExec(`CREATE session:spr_orphan_n SET agent_id = 'agent:test', kc_session_id = 'spr-orphan-without', started_at = time::now() - 4h, last_active = time::now() - 3h`);
    for (const sid of ["spr-orphan-with", "spr-orphan-without"]) {
      for (const role of ["user", "assistant", "user"]) await store!.queryExec(`CREATE turn SET session_id = $sid, role = $role, text = 'a turn of the conversation'`, { sid, role });
    }
    expect(await runDeferredCleanup(store!)).toBeGreaterThanOrEqual(2);
    const queued = await store!.queryFirst<{ session_id: string; project_id?: string }>(
      `SELECT session_id, project_id FROM pending_work WHERE work_type = 'coalesced_extraction' AND session_id IN ['spr-orphan-with', 'spr-orphan-without']`,
    );
    const bySession = Object.fromEntries(queued.map((q) => [q.session_id, q.project_id]));
    expect(Object.keys(bySession).sort()).toEqual(["spr-orphan-with", "spr-orphan-without"]);
    expect(bySession["spr-orphan-with"]).toBe(project);
    expect(bySession["spr-orphan-without"] ?? null).toBeNull();
  });

  // An item that was already waiting when the install was upgraded carries no
  // project, and the queue's unique index refuses a second pending item of
  // its kind for the conversation: the corrected item is never queued beside
  // it. Such an item takes its session row's project when it is committed.

  type QueuedItem = { project_id?: string; surreal_session_id?: string };
  const rowStore = (answer: unknown[] | Error) => {
    const queryFirst = vi.fn(async (_sql: string) => { if (answer instanceof Error) throw answer; return answer; });
    return { st: { queryFirst } as never, queryFirst };
  };

  it("an item without a project takes the one its session row records", async () => {
    for (const stored of ["project:abc123", { tb: "project", id: "abc123", toString: () => "project:abc123" }]) {
      for (const none of [{}, { project_id: undefined }, { project_id: "" }, { project_id: null as unknown as string }]) {
        const item: QueuedItem = { surreal_session_id: "session:abc", ...none };
        const { st, queryFirst } = rowStore([{ project_id: stored }]);
        await adoptSessionRowProject(item, st);
        expect(item.project_id).toBe("project:abc123");
        expect(queryFirst.mock.calls).toEqual([["SELECT project_id FROM session:abc"]]);
      }
    }
    // The row may be named by a record link as well as by its text.
    const linked = { surreal_session_id: { toString: () => "session:abc" } } as unknown as QueuedItem;
    await adoptSessionRowProject(linked, rowStore([{ project_id: "project:abc123" }]).st);
    expect(linked.project_id).toBe("project:abc123");
  });

  it("an item that carries a project, or anything else in that field, keeps it, and its session row is not read", async () => {
    for (const own of ["project:own", "something that is not a project id"]) {
      const item: QueuedItem = { surreal_session_id: "session:abc", project_id: own };
      const { st, queryFirst } = rowStore([{ project_id: "project:other" }]);
      await adoptSessionRowProject(item, st);
      expect(item.project_id).toBe(own);
      expect(queryFirst, own).not.toHaveBeenCalled();
    }
  });

  it("an item that names no session row, or something that is not one, is left as it is and nothing is read", async () => {
    for (const named of [undefined, null, "", "session", "session:", "session:a b", "session:a-b", "session:abc\n", " session:abc", "memory:abc", "session:abc; UPDATE x", 42, {}]) {
      const item = { surreal_session_id: named } as unknown as QueuedItem;
      const { st, queryFirst } = rowStore([{ project_id: "project:abc123" }]);
      await adoptSessionRowProject(item, st);
      expect("project_id" in item, JSON.stringify(named)).toBe(false);
      expect(queryFirst, JSON.stringify(named)).not.toHaveBeenCalled();
    }
  });

  it("a session row without a project, with something else in that column, or that is not there, leaves the item without one", async () => {
    for (const answer of [[], [{}], [{ project_id: null }], [{ project_id: "" }], [{ project_id: "memory:abc" }], [{ project_id: "project:" }], [{ project_id: "project:abc; UPDATE x" }], [{ project_id: 42 }]]) {
      const item: QueuedItem = { surreal_session_id: "session:abc" };
      await adoptSessionRowProject(item, rowStore(answer).st);
      expect("project_id" in item, JSON.stringify(answer)).toBe(false);
    }
  });

  it("a lookup that fails leaves the item as it is and does not fail the commit", async () => {
    const item: QueuedItem = { surreal_session_id: "session:abc" };
    await expect(adoptSessionRowProject(item, rowStore(new Error("the database did not answer")).st)).resolves.toBeUndefined();
    expect("project_id" in item).toBe(false);
  });

  it("the commit of an extraction takes the session row's project before it writes anything under the item's project", () => {
    const src = readFileSync(join(REPO, "src", "tools", "pending-work.ts"), "utf8");
    const at = (text: string) => { expect(src.split(text).length - 1, text).toBe(1); return src.indexOf(text); };
    // One call, a statement of its own.
    const adopt = at("\n      await adoptSessionRowProject(item, store);\n");
    // It is in the extraction branch of the commit.
    const branch = src.lastIndexOf('\n    case "', adopt);
    expect(src.slice(branch, branch + 40)).toContain('case "coalesced_extraction": {');
    // Everything that branch writes under a project comes after it, in the same branch: the extracted rows, the handoff note, the reflection.
    const writes = ["const counts = await writeExtractionResults(", "await commitHandoffNote(parsed.handoff_note, item, state);", "await commitReflection(parsed.reflection.slice(0, REFLECTION_MAX), item, state);"].map(at);
    for (const w of writes) expect(w).toBeGreaterThan(adopt);
    expect(src.slice(adopt, Math.max(...writes))).not.toContain('\n    case "');
  });

  /** commit_work_results as a model calls it, against a stand-in store that records every statement it is sent. */
  const commitWith = async (queued: Record<string, unknown>, rowAnswer: unknown[]) => {
    const WORK = "pending_work:spr1";
    const statements: Array<{ sql: string; binds: string }> = [];
    const sent = (answer: (sql: string) => unknown) =>
      vi.fn(async (sql: string, binds?: unknown) => { statements.push({ sql, binds: JSON.stringify(binds ?? {}) }); return answer(sql); });
    let claimed = false;
    const queryFirst = sent((sql) => {
      if (!claimed) { claimed = true; return [{ id: WORK, work_type: "coalesced_extraction", session_id: "claude-session-41", ...queued }]; }
      if (sql.includes('status = "committing" AND committing_token')) return [{ id: WORK }];
      if (sql.startsWith("SELECT project_id FROM session:")) return rowAnswer;
      if (sql.startsWith("CREATE reflection ")) return [{ id: "reflection:r1" }];
      if (sql.startsWith("CREATE skill ")) return [{ id: "skill:s1" }];
      return [];
    });
    const createMemory = vi.fn(async (..._args: unknown[]) => "memory:m1");
    const upsertConcept = vi.fn(async (..._args: unknown[]) => ({ id: "concept:x", existed: false }));
    const relate = vi.fn(async (..._args: unknown[]) => true);
    const createMonologue = vi.fn(async (..._args: unknown[]) => "monologue:m");
    const createArtifact = vi.fn(async (..._args: unknown[]) => ({ id: "artifact:a1", existed: false }));
    // What the user typed: a correction or a preference is kept only when its quote is in a user turn.
    const SAID = "Always take the bow lines first at berth four, never the springs.";
    // Every way this stand-in has of sending a statement records it. A member the commit asks for that the
    // stand-in does not have is noted, so that nothing can be sent past the record: give the stand-in that member.
    const notInTheStandIn: string[] = [];
    const store = new Proxy({
      isAvailable: () => true, queryFirst, queryExec: sent(() => undefined), queryMulti: sent(() => ({ changed: 1, archived: 0 })), createMemory,
      upsertConcept, getSessionTurnsRich: vi.fn(async () => [{ role: "user", text: SAID }, { role: "assistant", text: "Noted: bow lines first." }]),
      createMonologue, createArtifact, relate, clearReflectionCache: vi.fn(),
    } as Record<string, unknown>, {
      get(members, name) {
        if (typeof name === "string" && !(name in members)) notInTheStandIn.push(name);
        return Reflect.get(members, name);
      },
    });
    const state = { store, embeddings: { isAvailable: () => false } } as unknown as GlobalPluginState;
    const res = await handleCommitWorkResults(state, {} as SessionState, {
      work_id: WORK,
      results: {
        concepts: [{ name: "mooring plan for berth four", content: "Berth four takes bow lines first, then the springs." }],
        decisions: [{ decision: "Berth four takes bow lines first, then the springs." }],
        monologue: [{ category: "insight", content: "The springs were listed first because the old plan was copied from berth two." }],
        corrections: [{ original: "springs first at berth four", correction: "bow lines first at berth four", user_turn: 0, user_quote: SAID }],
        preferences: [{ preference: "Bow lines go on before the springs at berth four.", user_turn: 0, user_quote: SAID }],
        artifacts: [{ path: "/srv/harbour/berth-four/mooring.md", action: "modified", summary: "the order of the lines" }],
        skills: [{ name: "moor a ship at berth four", trigger_context: "a ship arrives at berth four", steps: ["Take the bow lines.", "Take the springs."] }],
        handoff_note: "Stopped after the mooring plan for berth four was agreed; the crane schedule is next.", reflection: "The mooring plan took two passes because the springs were listed before the bow lines.",
      },
    });
    const out = JSON.parse(res.content[0].text);
    expect(out.success, JSON.stringify(out)).toBe(true);
    expect(notInTheStandIn).toEqual([]);
    // Every memory row that is written, by category: a correction, a decision, the handoff note, a preference.
    const written = createMemory.mock.calls.map((c) => ({ category: c[3], project: c[5] })).sort((a, b) => String(a.category).localeCompare(String(b.category)));
    // The reasoning trace, the artifact and the skill: the project each is stored under.
    const monologueProjects = createMonologue.mock.calls.map((c) => c[4]);
    const artifactProjects = createArtifact.mock.calls.map((c) => c[4]);
    const skillProjects = statements.filter((st) => st.sql.startsWith("CREATE skill ")).map((st) => JSON.parse(st.binds).record.project_id);
    // The edges that tie a row to a project: the concept's and the artifact's.
    const projectEdges = relate.mock.calls.filter((c) => c[1] === "relevant_to" || c[1] === "used_in").map((c) => c.join(" ")).sort();
    // Nothing of what was sent is dropped on the way, so each kind is written once.
    expect([out.dropped_invalid, out.dropped_unverified]).toEqual([0, 0]);
    expect(out.counts).toEqual({ causal: 0, monologue: 1, concept: 1, correction: 1, preference: 1, artifact: 1, decision: 1, skill: 1 });
    // About the item or the queue: named in the statement's text or in its values (the item's id begins with the table's name).
    const aboutTheItem = statements.filter((st) => (st.sql + st.binds).includes("pending_work"));
    // The one concept: the project it is stored under, and where its derived_from edge goes.
    expect(upsertConcept).toHaveBeenCalledTimes(1);
    const conceptProject = upsertConcept.mock.calls[0][4];
    const provenance = relate.mock.calls.filter((c) => c[1] === "derived_from").map((c) => [c[0], c[2]]);
    // No edge starts or ends at the item's row in the queue.
    expect(relate.mock.calls.filter((c) => c.some((a) => String(a).includes("pending_work")))).toEqual([]);
    // The reflection, when one is written: the project in the row that is created.
    const reflectionProjects = statements.filter((st) => st.sql.startsWith("CREATE reflection ")).map((st) => JSON.parse(st.binds).record.project_id);
    // Every statement that names a project, in its text or its values, by how it begins.
    const namingAProject = statements.filter((st) => /project/i.test(st.sql + st.binds)).map((st) => st.sql.replace(/\s+/g, " ").trim().slice(0, 48));
    return { written, statements, aboutTheItem, conceptProject, provenance, reflectionProjects, monologueProjects, artifactProjects, skillProjects, projectEdges, namingAProject: namingAProject.sort() };
  };
  // The five statements of a commit that name a project: the read of the session row, the looks for the concept's and
  // the artifact's edge to their project, and the reflection's and the skill's row. A statement that gave a row a
  // project in any other way would be a sixth. (Memory rows, the reasoning trace, the concept and the artifact are
  // written through store members that the stand-in has in place of statements: their project is read off the call.)
  const READS_THE_ROW = "SELECT project_id FROM session:abc";
  const LOOKS_FOR_THE_CONCEPTS_EDGE = "SELECT id FROM relevant_to WHERE in = type::reco";
  const LOOKS_FOR_THE_ARTIFACTS_EDGE = "SELECT id FROM used_in WHERE in = type::record($";
  const CREATES_THE_REFLECTION = "CREATE reflection CONTENT $record RETURN id";
  const CREATES_THE_SKILL = "CREATE skill CONTENT $record RETURN id";
  /** What a commit writes, kind by kind, when everything is under one project (or under none). */
  const allUnder = (p: string | undefined, note: boolean) => ({
    written: ["correction", "decision", ...(note ? ["handoff"] : []), "preference"].map((category) => ({ category, project: p })),
    conceptProject: p, reflectionProjects: [p], monologueProjects: [p], artifactProjects: [p], skillProjects: [p],
    projectEdges: p ? [`artifact:a1 used_in ${p}`, `concept:x relevant_to ${p}`] : [],
  });
  const kinds = (r: Awaited<ReturnType<typeof commitWith>>) => ({
    written: r.written, conceptProject: r.conceptProject, reflectionProjects: r.reflectionProjects, monologueProjects: r.monologueProjects,
    artifactProjects: r.artifactProjects, skillProjects: r.skillProjects, projectEdges: r.projectEdges,
  });

  it("the commit run against a stand-in store: what it writes is under the session row's project, and nothing it sends about the item or the queue names a project", async () => {
    const adopted = await commitWith({ surreal_session_id: "session:abc" }, [{ project_id: "project:abc123" }]);
    // Every kind: the correction, the decision, the handoff note and the preference (memory rows), the concept,
    // the reflection, the reasoning trace, the artifact and the skill, and the two edges to the project.
    expect(kinds(adopted)).toEqual(allUnder("project:abc123", true));
    expect(adopted.namingAProject).toEqual([CREATES_THE_REFLECTION, CREATES_THE_SKILL, READS_THE_ROW, LOOKS_FOR_THE_CONCEPTS_EDGE, LOOKS_FOR_THE_ARTIFACTS_EDGE].sort());
    expect(adopted.statements.filter((st) => st.sql.startsWith("SELECT project_id FROM session:")).map((st) => st.sql)).toEqual(["SELECT project_id FROM session:abc"]);
    // The item's own row is left as it was queued: the claim and the completion are sent, and neither
    // they nor anything else sent about the item or the queue carries a project, in its text or its values.
    expect(adopted.aboutTheItem.length).toBeGreaterThanOrEqual(2);
    for (const st of adopted.aboutTheItem) expect(/project/i.test(st.sql + st.binds), st.sql).toBe(false);

    // A session row without a project: as before, what is written has none and there is no handoff note.
    const none = await commitWith({ surreal_session_id: "session:abc" }, [{}]);
    expect(kinds(none)).toEqual(allUnder(undefined, false));
    expect(none.namingAProject).toEqual([READS_THE_ROW]);
    for (const st of none.aboutTheItem) expect(/project/i.test(st.sql + st.binds), st.sql).toBe(false);

    // An item that carries a project: its session row is not read, and what is written is under its own.
    const own = await commitWith({ surreal_session_id: "session:abc", project_id: "project:own" }, [{ project_id: "project:other" }]);
    expect(kinds(own)).toEqual(allUnder("project:own", true));
    expect(own.namingAProject).toEqual([CREATES_THE_REFLECTION, CREATES_THE_SKILL, LOOKS_FOR_THE_CONCEPTS_EDGE, LOOKS_FOR_THE_ARTIFACTS_EDGE].sort());
    expect(own.statements.some((st) => st.sql.startsWith("SELECT project_id FROM session:"))).toBe(false);
    for (const st of own.aboutTheItem) expect(/project/i.test(st.sql + st.binds), st.sql).toBe(false);
  });

  it("an extracted concept's derived_from edge goes to the item's task, else to the session row the item names, and is not tried with anything that is not a record id", async () => {
    const row = [{ project_id: "project:abc123" }];
    // No task, as every item queued at session start: the session row the item names.
    expect((await commitWith({ surreal_session_id: "session:abc" }, row)).provenance).toEqual([["concept:x", "session:abc"]]);
    // A task, as an item queued at session end has: the task, whatever row is named.
    expect((await commitWith({ surreal_session_id: "session:abc", task_id: "task:t1" }, row)).provenance).toEqual([["concept:x", "task:t1"]]);
    // An empty task, or one that is not a record id, is no task.
    for (const task of ["", "not a record id"]) {
      expect((await commitWith({ surreal_session_id: "session:abc", task_id: task }, row)).provenance, task).toEqual([["concept:x", "session:abc"]]);
    }
    // The conversation's id is not a record id. With no task and no session row named, no edge is tried;
    // nor with something in that field that is not a session row.
    expect((await commitWith({}, row)).provenance).toEqual([]);
    for (const named of ["claude-session-41", "project:abc123", "session:abc; REMOVE TABLE turn"]) {
      expect((await commitWith({ surreal_session_id: named }, row)).provenance, named).toEqual([]);
    }
    // A session row that has no conversation id of its own is what the item's session_id holds: as before, the edge goes there.
    expect((await commitWith({ session_id: "session:old" }, row)).provenance).toEqual([["concept:x", "session:old"]]);
  });

  itDb("end to end against a database: an item queued without a project is committed under its session row's project, handoff note included", async () => {
    const project = await liveSession("spr-adopt-seed", dir("spr-m-"));
    const commit = async (kc: string, row: string, rowProject: string | null) => {
      await store!.queryExec(`CREATE ${row} SET agent_id = 'agent:test', kc_session_id = $kc, started_at = time::now() - 10m, cleanup_completed = true${rowProject ? ", project_id = $p" : ""}`, { kc, p: rowProject });
      const SAID_FIRST = "We agreed the mooring plan for berth four.";
      const turns = [SAID_FIRST, "Noted: bow lines first, then the springs.", "Next is the crane schedule.", "I will draft it tomorrow."];
      for (let i = 0; i < turns.length; i++) {
        await store!.queryExec(`CREATE turn SET session_id = $kc, role = $role, text = $text, timestamp = time::now() - <duration>$ago`, { kc, role: i % 2 ? "assistant" : "user", text: turns[i], ago: `${(turns.length - i) * 60}s` });
      }
      // As a version before 0.9.4 queued it at session start: no project. First in the queue.
      await store!.queryExec(`CREATE pending_work SET work_type = 'coalesced_extraction', session_id = $kc, surreal_session_id = $row, status = 'pending', priority = -1, payload = { turn_count: 4, include_handoff: true, source: 'deferred_cleanup' }`, { kc, row });
      const mine = String((await store!.queryFirst<{ id: string }>(`SELECT id FROM pending_work WHERE session_id = $kc AND work_type = 'coalesced_extraction'`, { kc }))[0].id);
      const state = { store: store!, embeddings: { isAvailable: () => false } } as unknown as GlobalPluginState;
      const fetched = JSON.parse((await handleFetchPendingWork(state, {} as SessionState, {})).content[0].text);
      expect(fetched.work_type).toBe("coalesced_extraction");
      expect((await store!.queryFirst<{ status: string }>(`SELECT status FROM ${mine}`))[0].status).toBe("processing");
      const note = `Stopped after the mooring plan for berth four was agreed (${kc}); the crane schedule is next.`;
      const out = JSON.parse((await handleCommitWorkResults(state, {} as SessionState, {
        work_id: mine,
        results: {
          concepts: [{ name: `mooring plan ${kc}`, content: `Berth four takes bow lines first, then the springs (${kc}).` }],
          decisions: [{ decision: `Bow lines first at berth four (${kc}).` }],
          monologue: [{ category: "insight", content: `The springs were listed first because the plan was copied from berth two (${kc}).` }],
          corrections: [{ original: `springs first (${kc})`, correction: `bow lines first (${kc})`, user_turn: 0, user_quote: SAID_FIRST }],
          preferences: [{ preference: `The mooring plan is agreed before the crane schedule (${kc}).`, user_turn: 0, user_quote: SAID_FIRST }],
          artifacts: [{ path: `/srv/harbour/${kc}/mooring.md`, action: "modified", summary: "the order of the lines" }],
          skills: [{ name: `moor a ship at berth four ${kc}`, trigger_context: "a ship arrives at berth four", steps: ["Take the bow lines.", "Take the springs."] }],
          handoff_note: note,
          reflection: `The mooring plan took two passes because the springs were listed first (${kc}).`,
        },
      })).content[0].text);
      expect(out.success, JSON.stringify(out)).toBe(true);
      // Nothing dropped: one row of every kind was written.
      expect([out.dropped_invalid, out.dropped_unverified, out.counts], JSON.stringify(out)).toEqual([0, 0, { causal: 0, monologue: 1, concept: 1, correction: 1, preference: 1, artifact: 1, decision: 1, skill: 1 }]);
      const notes = await store!.queryFirst<{ text: string; project_id?: unknown }>(`SELECT text, project_id FROM memory WHERE session_id = $kc AND category = 'handoff'`, { kc });
      const concepts = await store!.queryFirst<{ project_id?: unknown }>(`SELECT project_id FROM concept WHERE string::contains(content, $kc)`, { kc });
      const own = (await store!.queryFirst<{ status: string; project_id?: unknown }>(`SELECT status, project_id FROM ${mine}`))[0];
      // Where each extracted concept's derived_from edge goes.
      const derivedFrom = (await store!.queryFirst<{ to: unknown[] }>(`SELECT ->derived_from->session AS to FROM concept WHERE string::contains(content, $kc)`, { kc })).map((c) => (c.to ?? []).map(String));
      const reflections = await store!.queryFirst<{ project_id?: unknown }>(`SELECT project_id FROM reflection WHERE session_id = $kc`, { kc });
      // The other kinds, each with the project its row has: the memory rows that are not the note, the reasoning trace, the artifact, the skill.
      const p = (r: { project_id?: unknown }) => (r.project_id ? String(r.project_id) : null);
      const memories = (await store!.queryFirst<{ category: string; project_id?: unknown }>(`SELECT category, project_id FROM memory WHERE session_id = $kc AND category != 'handoff'`, { kc })).map((m) => [m.category, p(m)]).sort();
      const traces = (await store!.queryFirst<{ project_id?: unknown }>(`SELECT project_id FROM monologue WHERE session_id = $kc`, { kc })).map(p);
      const artifacts = (await store!.queryFirst<{ project_id?: unknown }>(`SELECT project_id FROM artifact WHERE path = $path`, { path: `/srv/harbour/${kc}/mooring.md` })).map(p);
      const skills = (await store!.queryFirst<{ project_id?: unknown }>(`SELECT project_id FROM skill WHERE name = $name`, { name: `moor a ship at berth four ${kc}` })).map(p);
      return { note, notes, concepts, own, derivedFrom, reflections, others: { memories, traces, artifacts, skills } };
    };
    // The session row records a project: the note is written, under it, and is that project's latest; so is what was extracted.
    const withRow = await commit("spr-adopt-with", "session:spr_adopt_with", project);
    expect(withRow.notes.map((n) => [n.text, String(n.project_id)])).toEqual([[withRow.note, project]]);
    expect((await store!.getLatestHandoff(project))?.text).toBe(withRow.note);
    expect(withRow.concepts.length).toBeGreaterThan(0);
    for (const c of withRow.concepts) expect(String(c.project_id)).toBe(project);
    // The item has no task, so each concept's derived_from edge goes to the session row the item names.
    expect(withRow.derivedFrom).toEqual(withRow.concepts.map(() => ["session:spr_adopt_with"]));
    expect(withRow.reflections.map((r) => String(r.project_id))).toEqual([project]);
    expect(withRow.others).toEqual({ memories: [["correction", project], ["decision", project], ["preference", project]], traces: [project], artifacts: [project], skills: [project] });
    // The item's own row in the queue is done, and still has no project: it is left as it was queued.
    expect(withRow.own.status).toBe("completed");
    expect(withRow.own.project_id ?? null).toBeNull();
    // The session row records none: as before, no note, and what was extracted has no project.
    const without = await commit("spr-adopt-without", "session:spr_adopt_without", null);
    expect(without.notes).toEqual([]);
    expect(without.concepts.length).toBeGreaterThan(0);
    for (const c of without.concepts) expect(c.project_id ?? null).toBeNull();
    expect(without.derivedFrom).toEqual(without.concepts.map(() => ["session:spr_adopt_without"]));
    expect(without.reflections.map((r) => r.project_id ?? null)).toEqual([null]);
    expect(without.others).toEqual({ memories: [["correction", null], ["decision", null], ["preference", null]], traces: [null], artifacts: [null], skills: [null] });
    expect(without.own.status).toBe("completed");
    expect(without.own.project_id ?? null).toBeNull();
  });
});

// ── The repair for rows already written without a project ────────────────
// introspect's migrate filters (backfill_session_project, and the full
// project recovery) give a row with no project the project of the session
// that wrote it. A conversation has one session row per start, and not every
// row carries a project; until 0.9.4 these statements took whichever row the
// database returned first, and asked for it per row, which a large graph
// did not let them finish. The sessions' projects are read once now; what is
// done with them is tested, without a database, in test/recovery.test.ts.

describe("the session→project backfill uses the session's newest row that has a project", () => {
  it("the sessions that carry a project are read once, newest first, between the step that gives session rows theirs and the statements that go by a row's session", async () => {
    const { store: st, queryFirst } = fakeStore({ queryFirst: () => [] });
    await recoverProjectIdRows(st);
    const all = queryFirst.mock.calls.map((c) => flat(String(c[0])));
    const sessions = "SELECT id, kc_session_id, project_id, started_at FROM session WHERE project_id != NONE AND project_id != NULL ORDER BY started_at DESC";
    const bySession = [
      "SELECT id, provenance.session_id AS session_id FROM concept WHERE project_id IS NONE AND provenance.source_kind = 'gem' AND provenance.session_id IS NOT NONE",
      "SELECT id, session_id FROM memory WHERE project_id IS NONE AND session_id IS NOT NONE",
      "SELECT id, session_id FROM reflection WHERE project_id IS NONE AND session_id IS NOT NONE",
      "SELECT id, session_id FROM skill WHERE project_id IS NONE AND session_id IS NOT NONE",
    ];
    const at = (q: string) => { expect(all.filter((x) => x === q), q).toEqual([q]); return all.indexOf(q); };
    const givesSessionsTheirs = all.findIndex((q) => q.startsWith("SELECT id, ->session_task->task->task_part_of->project[0].id AS project_id FROM session"));
    expect(givesSessionsTheirs).toBeGreaterThanOrEqual(0);
    expect(at(sessions)).toBeGreaterThan(givesSessionsTheirs);
    expect(bySession.map(at)).toEqual([...bySession.map(at)].sort((a, b) => a - b));
    expect(at(bySession[0])).toBeGreaterThan(at(sessions));
    // no statement is left that asks for a session per row, or takes an arbitrary row of one
    expect(all.filter((q) => q.includes("$parent") || /FROM session WHERE \(?kc_session_id/.test(q))).toEqual([]);
  });

  itDb("against a database: a memory, a gem concept, a reflection and a skill get the newest such row's project", async () => {
    const older = await liveSession("spr-bf-seed-a", dir("spr-q-"));
    const newer = await liveSession("spr-bf-seed-b", dir("spr-r-"));
    expect(older).not.toBe(newer);
    // Record ids chosen so that a scan of the table meets the rows without a
    // project first, then the older project, then the newer one.
    await store!.queryExec(`CREATE session:spr_bf_a SET agent_id = 'agent:test', kc_session_id = 'spr-bf', started_at = time::now() - 40m`);
    await store!.queryExec(`CREATE session:spr_bf_b SET agent_id = 'agent:test', kc_session_id = 'spr-bf', project_id = NULL, started_at = time::now() - 5m`);
    await store!.queryExec(`CREATE session:spr_bf_m SET agent_id = 'agent:test', kc_session_id = 'spr-bf', project_id = $p, started_at = time::now() - 30m`, { p: older });
    await store!.queryExec(`CREATE session:spr_bf_z SET agent_id = 'agent:test', kc_session_id = 'spr-bf', project_id = $p, started_at = time::now() - 20m`, { p: newer });
    await store!.queryExec(`CREATE memory:spr_bf_mem SET text = 'a note written while the project was lost', category = 'fact', importance = 5, session_id = 'spr-bf'`);
    await store!.queryExec(`CREATE concept:spr_bf_gem SET content = 'a gem written while the project was lost', provenance = { source_kind: 'gem', session_id: 'spr-bf' }`);
    await store!.queryExec(`CREATE reflection:spr_bf_refl SET text = 'a reflection of that session', category = 'session_review', severity = 'minor', session_id = 'spr-bf'`);
    await store!.queryExec(`CREATE skill:spr_bf_skill SET name = 'spr-backfill-skill', description = 'a skill of that session', session_id = 'spr-bf'`);
    // A session none of whose rows has a project: its rows stay as they are.
    await store!.queryExec(`CREATE session:spr_bf_none SET agent_id = 'agent:test', kc_session_id = 'spr-bf-none', started_at = time::now() - 20m`);
    await store!.queryExec(`CREATE memory:spr_bf_mem_none SET text = 'a note of a session with no project anywhere', category = 'fact', importance = 5, session_id = 'spr-bf-none'`);
    // A row can name its session by the session row's id: it gets that row's project, not its conversation's newest.
    await store!.queryExec(`CREATE memory:spr_bf_mem_byid SET text = 'a note that names its session row', category = 'fact', importance = 5, session_id = 'session:spr_bf_m'`);

    const r = await backfillSessionScopedProjectIds(store!);
    expect(r.memories.fixed).toBeGreaterThanOrEqual(1);
    expect(r.gemConcepts.fixed).toBeGreaterThanOrEqual(1);
    const projectOf = async (id: string) => {
      const rows = await store!.queryFirst<{ project_id?: unknown }>(`SELECT project_id FROM ${id}`);
      return rows[0]?.project_id == null ? "" : String(rows[0].project_id);
    };
    expect(await projectOf("memory:spr_bf_mem")).toBe(newer);
    expect(await projectOf("concept:spr_bf_gem")).toBe(newer);
    expect(await projectOf("memory:spr_bf_mem_none")).toBe("");
    expect(await projectOf("memory:spr_bf_mem_byid")).toBe(older);

    await recoverProjectIdRows(store!);
    expect(await projectOf("reflection:spr_bf_refl")).toBe(newer);
    expect(await projectOf("skill:spr_bf_skill")).toBe(newer);
  });

  /** How a row holds its project: as text or not, and which one. */
  const held = async (id: string) => {
    const r = (await store!.queryFirst<{ text: boolean; value: string }>(
      `SELECT type::is_string(project_id) AS text, <string>project_id AS value FROM ${id}`))[0];
    return { text: r.text, value: r.value };
  };

  // Found by the validation of the whole change. A traversal that ends in a
  // project returns a record, and until 0.9.4 the repair wrote what came
  // back. The project's reads compare with text, so the rows it had repaired
  // were found by none of them.
  itDb("against a database: every project the repair writes is text, and the project's own reads then find the rows", async () => {
    const project = await liveSession("spr-bft-seed", dir("spr-t-"));
    // A session whose project is known only through its task: the edges are there, no row holds the project.
    await store!.queryExec(`CREATE task:spr_bft_task SET description = 'a task without a project', status = 'in_progress'`);
    await store!.queryExec(`CREATE session:spr_bft_sess SET agent_id = 'agent:test', kc_session_id = 'spr-bft', started_at = time::now() - 10m`);
    expect(await store!.relate("task:spr_bft_task", "task_part_of", project)).toBe(true);
    expect(await store!.relate("session:spr_bft_sess", "session_task", "task:spr_bft_task")).toBe(true);
    await store!.queryExec(`CREATE concept:spr_bft_concept SET content = 'a concept linked to the project and holding none'`);
    expect(await store!.relate("concept:spr_bft_concept", "relevant_to", project)).toBe(true);
    await store!.queryExec(`CREATE memory:spr_bft_note SET text = 'the handoff note of the session repaired through its task', category = 'handoff', importance = 8, session_id = 'spr-bft'`);
    await store!.queryExec(`CREATE reflection:spr_bft_refl SET text = 'a reflection of that session', category = 'session_review', severity = 'minor', session_id = 'spr-bft'`);
    await store!.queryExec(`CREATE skill:spr_bft_skill SET name = 'spr-bft-skill', description = 'a skill of that session', session_id = 'spr-bft'`);
    await store!.queryExec(`CREATE skill:spr_bft_skill_task SET name = 'spr-bft-skill-task', description = 'a skill of that task'`);
    expect(await store!.relate("skill:spr_bft_skill_task", "skill_from_task", "task:spr_bft_task")).toBe(true);
    // A session row that an earlier version of the repair left holding a record.
    await store!.queryExec(`CREATE session:spr_bft_old SET agent_id = 'agent:test', kc_session_id = 'spr-bft-old', project_id = type::record($p), started_at = time::now() - 10m`, { p: project });
    await store!.queryExec(`CREATE memory:spr_bft_old_note SET text = 'a note of the session whose row holds a record', category = 'fact', importance = 5, session_id = 'spr-bft-old'`);
    await store!.queryExec(`CREATE concept:spr_bft_old_gem SET content = 'a gem of that session', provenance = { source_kind: 'gem', session_id: 'spr-bft-old' }`);
    expect(await held("session:spr_bft_old")).toEqual({ text: false, value: project });
    // A session row whose project field holds something that is not a project id.
    await store!.queryExec(`CREATE session:spr_bft_odd SET agent_id = 'agent:test', kc_session_id = 'spr-bft-odd', project_id = 'task:spr_bft_task', started_at = time::now() - 10m`);
    await store!.queryExec(`CREATE memory:spr_bft_odd_note SET text = 'a note of the session whose row holds something else', category = 'fact', importance = 5, session_id = 'spr-bft-odd'`);

    // The part of the repair that copies from session rows, on its own.
    await backfillSessionScopedProjectIds(store!);
    expect(await held("memory:spr_bft_old_note")).toEqual({ text: true, value: project });
    expect(await held("concept:spr_bft_old_gem")).toEqual({ text: true, value: project });
    // Nothing is copied from the row that holds something else.
    expect((await store!.queryFirst<{ project_id?: unknown }>(`SELECT project_id FROM memory:spr_bft_odd_note`))[0].project_id ?? null).toBeNull();
    // The handoff note's session has no project yet: there is nothing to read.
    expect(await store!.getLatestHandoff(project)).toBeNull();

    await recoverProjectIdRows(store!);
    for (const id of [
      "task:spr_bft_task", "session:spr_bft_sess", "concept:spr_bft_concept", "memory:spr_bft_note",
      "reflection:spr_bft_refl", "skill:spr_bft_skill", "skill:spr_bft_skill_task",
    ]) expect(await held(id), id).toEqual({ text: true, value: project });

    // What that is for: the project's reads find the rows.
    expect((await store!.getLatestHandoff(project))?.text).toBe("the handoff note of the session repaired through its task");
    const sessions = await store!.queryFirst<{ id: unknown }>(
      `SELECT id FROM session WHERE project_id = $pid AND kc_session_id IN ['spr-bft', 'spr-bft-old']`, { pid: project });
    // The row that already held a record is not rewritten by the repair, and is still not found.
    expect(sessions.map((r) => String(r.id))).toEqual(["session:spr_bft_sess"]);
    expect(await held("session:spr_bft_old")).toEqual({ text: false, value: project });
  });

  // The repair chooses its rows by a select and writes to them afterwards,
  // row by row, and nothing holds a row in between.
  itDb("against a database: a row given a project while the repair runs keeps it, and is not marked as belonging to every project", async () => {
    const mine = await liveSession("spr-bfr-mine", dir("spr-u-"));
    const other = await liveSession("spr-bfr-other", dir("spr-v-"));
    expect(mine).not.toBe(other);
    const towards = Array.from({ length: 1024 }, (_, i) => (i === 7 ? 1 : 0));
    // By its session: both memories would be given that session's project.
    await store!.queryExec(`CREATE session:spr_bfr_sess SET agent_id = 'agent:test', kc_session_id = 'spr-bfr', project_id = $p, started_at = time::now() - 10m`, { p: other });
    for (const id of ["spr_bfr_mem", "spr_bfr_mem_left"]) await store!.queryExec(`CREATE memory:${id} SET text = 'by its session: ${id}', category = 'fact', importance = 5, session_id = 'spr-bfr'`);
    // By the nearest project: here that project is known by one concept, which holds it in the older form, a record.
    await store!.queryExec(`CREATE concept:spr_bfr_centre SET content = 'the one concept that project is known by', project_id = type::record($p), embedding = $e`, { p: other, e: towards });
    for (const id of ["spr_bfr_near", "spr_bfr_near_left"]) await store!.queryExec(`CREATE memory:${id} SET text = 'by the nearest project: ${id}', category = 'fact', importance = 5, embedding = $e`, { e: towards });
    // By neither: such a row is marked as belonging to every project.
    for (const id of ["spr_bfr_any", "spr_bfr_any_left"]) await store!.queryExec(`CREATE memory:${id} SET text = 'by neither: ${id}', category = 'fact', importance = 5`);

    // What a hook or tool call does meanwhile: right after the repair has
    // read the rows for one of its three writes, one of them gets a project.
    const meanwhile: Array<[RegExp, string]> = [
      [/FROM memory WHERE project_id IS NONE AND session_id IS NOT NONE/, "memory:spr_bfr_mem"],
      [/SELECT id, embedding FROM type::table\(\$t\)/, "memory:spr_bfr_near"],
      [/scope IS NONE OR scope != 'global'/, "memory:spr_bfr_any"],
    ];
    const given: string[] = [];
    const real = store!.queryFirst.bind(store!);
    const spy = vi.spyOn(store!, "queryFirst").mockImplementation((async (q: string, b?: Record<string, unknown>) => {
      const rows = (await real(q, b)) as Array<{ id?: unknown }>;
      for (const [select, id] of meanwhile) {
        if (select.test(q.replace(/\s+/g, " ")) && rows.some((r) => String(r.id) === id) && !given.includes(id)) {
          given.push(id);
          await store!.queryExec(`UPDATE ${id} SET project_id = $p`, { p: mine });
        }
      }
      return rows;
    }) as never);
    try { await recoverProjectIdRows(store!); } finally { spy.mockRestore(); }

    // The control of this test: each of the three rows was among those the repair had read for that write.
    expect(given).toEqual(meanwhile.map(([, id]) => id));
    const row = async (id: string) => {
      const r = (await store!.queryFirst<{ project_id?: unknown; scope?: unknown }>(`SELECT project_id, scope FROM ${id}`))[0];
      return [r.project_id == null ? null : String(r.project_id), r.scope ?? null];
    };
    expect(await row("memory:spr_bfr_mem")).toEqual([mine, null]);
    expect(await row("memory:spr_bfr_near")).toEqual([mine, null]);
    expect(await row("memory:spr_bfr_any")).toEqual([mine, null]);
    // And its other control: the rows nothing touched got what the repair gives.
    expect(await row("memory:spr_bfr_mem_left")).toEqual([other, null]);
    expect(await row("memory:spr_bfr_near_left")).toEqual([other, null]);
    expect(await row("memory:spr_bfr_any_left")).toEqual([null, "global"]);
  });

  // Found by the verification of the commit that made the repair write
  // text. The guess asked for a project's concepts with a record as the key,
  // which matches a concept holding a record and no other: the concepts the
  // repair itself had written until then. Once it wrote text the guess knew
  // nothing the same run had repaired, and a memory that used to be given a
  // project was marked as belonging to every project.
  itDb("against a database: the guess by nearest project knows a project by its concepts in either form, and by a concept the same run has just given its project", async () => {
    const asText = await liveSession("spr-cen-text", dir("spr-w-"));
    const asRecord = await liveSession("spr-cen-record", dir("spr-x-"));
    const thisRun = await liveSession("spr-cen-run", dir("spr-y-"));
    expect(new Set([asText, asRecord, thisRun]).size).toBe(3);
    const at = (n: number) => Array.from({ length: 1024 }, (_, i) => (i === n ? 1 : 0));
    // One project known by a concept that holds it as text, the form every writer stores.
    await store!.queryExec(`CREATE concept:spr_cen_text SET content = 'known as text', project_id = $p, embedding = $e`, { p: asText, e: at(21) });
    // One known by a concept that holds it as a record, the form the repair wrote before 0.9.4.
    await store!.queryExec(`CREATE concept:spr_cen_record SET content = 'known as a record', project_id = type::record($p), embedding = $e`, { p: asRecord, e: at(22) });
    // One known only by a concept that has no project yet and is linked to it: step 3 of this run gives it one.
    await store!.queryExec(`CREATE concept:spr_cen_run SET content = 'given its project by this run', embedding = $e`, { e: at(23) });
    expect(await store!.relate("concept:spr_cen_run", "relevant_to", thisRun)).toBe(true);
    // Memories that nothing but the guess can place, one near each, and one near none.
    for (const [id, n] of [["spr_cen_m_text", 21], ["spr_cen_m_record", 22], ["spr_cen_m_run", 23], ["spr_cen_m_far", 24]] as const) {
      await store!.queryExec(`CREATE memory:${id} SET text = 'placed by the guess or not at all: ${id}', category = 'fact', importance = 5, embedding = $e`, { e: at(n) });
    }

    const result = await recoverProjectIdRows(store!);

    expect(await held("concept:spr_cen_run")).toEqual({ text: true, value: thisRun });
    expect(await held("memory:spr_cen_m_text"), "a project known by a concept holding text").toEqual({ text: true, value: asText });
    expect(await held("memory:spr_cen_m_record"), "a project known by a concept holding a record").toEqual({ text: true, value: asRecord });
    expect(await held("memory:spr_cen_m_run"), "a project known by a concept this run repaired").toEqual({ text: true, value: thisRun });
    const far = (await store!.queryFirst<{ project_id?: unknown; scope?: unknown }>(`SELECT project_id, scope FROM memory:spr_cen_m_far`))[0];
    expect([far.project_id ?? null, far.scope ?? null]).toEqual([null, "global"]);
    expect(result.centroidAssigned).toBeGreaterThanOrEqual(3);
    // The placed rows are found by their project's reads, which compare with text.
    const found = await store!.queryFirst<{ id: unknown }>(`SELECT id FROM memory WHERE project_id = $pid AND id IN [memory:spr_cen_m_text, memory:spr_cen_m_record, memory:spr_cen_m_run] ORDER BY id`, { pid: thisRun });
    expect(found.map((r) => String(r.id))).toEqual(["memory:spr_cen_m_run"]);
  });
});

// ── The other two readers of "the conversation's session row" ────────────
// A conversation has one session row per start. The project lookup and the
// project repair take the most recently started row that has what they are
// after; until 0.9.4 these two took whichever row the database returned
// first.

describe("a recreated session is put back on its conversation's most recent row", () => {
  it("the lookup asks for the row started most recently", async () => {
    const { store: st, queryFirst } = fakeStore({ queryFirst: (sql) => (sql.includes("FROM session") ? [{ id: "session:abc123" }] : []) });
    expect(await st.ensureSessionRow("conv-1", "agent:test")).toBe("session:abc123");
    expect(queryFirst.mock.calls.map((c) => [flat(c[0]), c[1]])).toEqual([
      ["SELECT id, started_at, cleanup_completed, cleanup_by FROM session WHERE kc_session_id = $kc ORDER BY started_at DESC LIMIT 1", { kc: "conv-1" }],
    ]);
  });

  itDb("against a database: it is the row started most recently, whatever order the rows are stored or last touched in, and the one given the project", async () => {
    const project = await liveSession("spr-row-seed", dir("spr-w-"));
    // Explicit ids so the newest row is neither first nor last in id order,
    // and the oldest row is the one touched last.
    await store!.queryExec(`CREATE session:spr_row_a SET agent_id = 'agent:test', kc_session_id = 'spr-row', started_at = time::now() - 3h, last_active = time::now() + 10h`);
    await store!.queryExec(`CREATE session:spr_row_m SET agent_id = 'agent:test', kc_session_id = 'spr-row', started_at = time::now() - 5m, last_active = time::now() - 5h`);
    await store!.queryExec(`CREATE session:spr_row_z SET agent_id = 'agent:test', kc_session_id = 'spr-row', started_at = time::now() - 1h, last_active = time::now()`);
    for (let i = 0; i < 3; i++) expect(await store!.ensureSessionRow("spr-row", "agent:test", project)).toBe("session:spr_row_m");
    const rows = await store!.queryFirst<{ id: unknown; project_id?: unknown }>(`SELECT id, project_id FROM session WHERE kc_session_id = 'spr-row' ORDER BY id`);
    expect(rows.map((r) => [String(r.id), r.project_id ?? null])).toEqual([["session:spr_row_a", null], ["session:spr_row_m", project], ["session:spr_row_z", null]]);
    // A conversation with no row is given one, once, as before.
    const made = await store!.ensureSessionRow("spr-row-new", "agent:test", project);
    expect(made).toMatch(/^session:/);
    expect(await store!.ensureSessionRow("spr-row-new", "agent:test", project)).toBe(made);
    expect((await store!.queryFirst(`SELECT id FROM session WHERE kc_session_id = 'spr-row-new'`)).length).toBe(1);
  });
});

describe("the provenance repair takes the task of the conversation's most recent row that has one", () => {
  itDb("against a database: a concept without an edge gets that task, and a placeholder only when no row of its conversation has a task", async () => {
    await store!.queryExec(`CREATE task:spr_do_old SET description = 'the task of an earlier start', status = 'in_progress'`);
    await store!.queryExec(`CREATE task:spr_do_new SET description = 'the task of the latest start that had one', status = 'in_progress'`);
    // First in id order: a row without a task. Newest of all: another one
    // without. Of the two that have a task, the earlier start comes first in
    // id order, so a read that takes the first row with a task is wrong too.
    await store!.queryExec(`CREATE session:spr_do_a SET agent_id = 'agent:test', kc_session_id = 'spr-do', started_at = time::now() - 3h`);
    await store!.queryExec(`CREATE session:spr_do_c SET agent_id = 'agent:test', kc_session_id = 'spr-do', started_at = time::now() - 5m`);
    await store!.queryExec(`CREATE session:spr_do_m SET agent_id = 'agent:test', kc_session_id = 'spr-do', started_at = time::now() - 2h`);
    await store!.queryExec(`CREATE session:spr_do_z SET agent_id = 'agent:test', kc_session_id = 'spr-do', started_at = time::now() - 20m`);
    expect(await store!.relate("session:spr_do_m", "session_task", "task:spr_do_old")).toBe(true);
    expect(await store!.relate("session:spr_do_z", "session_task", "task:spr_do_new")).toBe(true);
    await store!.queryExec(`CREATE concept:spr_do_concept SET content = 'a concept extraction wrote without an edge', source = 'daemon:spr-do'`);
    // A conversation none of whose rows has a task.
    await store!.queryExec(`CREATE session:spr_do_bare SET agent_id = 'agent:test', kc_session_id = 'spr-do-bare', started_at = time::now() - 1h`);
    await store!.queryExec(`CREATE concept:spr_do_concept_bare SET content = 'a concept of a conversation without a task', source = 'daemon:spr-do-bare'`);

    await recoverDaemonOrphans(store!);

    const target = async (concept: string) =>
      (await store!.queryFirst<{ out: unknown; description?: string }>(`SELECT out, out.description AS description FROM derived_from WHERE in = ${concept}`))
        .map((r) => [String(r.out).split(":")[0], r.description]);
    expect(await target("concept:spr_do_concept")).toEqual([["task", "the task of the latest start that had one"]]);
    expect(await target("concept:spr_do_concept_bare")).toEqual([["task", "[pre-substrate import] session spr-do-bare"]]);
    expect((await store!.queryFirst(`SELECT id FROM task WHERE description = '[pre-substrate import] session spr-do'`)).length).toBe(0);
  });
});
