/**
 * SessionStart never takes project identity from the daemon's own working
 * directory (review 2026-12, finding 10). The shared daemon's process.cwd()
 * belongs to no session; resolving it handed every cwd-less session the
 * daemon's project. No cwd → no project, like the lazy resolver
 * (project-identity.ensureSessionProject), which scopes the session once a
 * hook reports its cwd.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GlobalPluginState } from "../src/engine/state.js";

// Not under test: maintenance would start timers against the fake store.
vi.mock("../src/engine/maintenance.js", () => ({ runBootstrapMaintenance: vi.fn() }));

let dir = "";
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "ss-cwd-")); });
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

function harness(workspaceDir?: string) {
  const calls: Record<string, unknown[][]> = {};
  const rec = (name: string, ret: unknown) => (...a: unknown[]) => { (calls[name] ??= []).push(a); return Promise.resolve(ret); };
  const known: Record<string, unknown> = {
    isAvailable: () => true,
    ensureAgent: rec("ensureAgent", "agent:a1"),
    ensureProjectByRoot: rec("ensureProjectByRoot", "project:p1"),
    createTask: rec("createTask", "task:t1"),
    createSession: rec("createSession", "session:s1"),
    linkAgentToProject: rec("linkAgentToProject", undefined),
    linkTaskToProject: rec("linkTaskToProject", undefined),
    queryFirst: async () => [],
    queryExec: async () => undefined,
  };
  // Everything else (pillar links, seeding, cleanup) is a recorded no-op.
  const store = new Proxy(known, { get: (t, k) => (k in t ? t[k as string] : k === "then" ? undefined : rec(String(k), undefined)) });
  const sessions = new Map<string, Record<string, unknown>>();
  const state = {
    store,
    embeddings: { isAvailable: () => false },
    workspaceDir,
    config: { paths: { cacheDir: dir } },
    getOrCreateSession: (id: string) => {
      // A session start counts itself on the state while it makes the run's
      // pillars (SessionState.beginStart).
      if (!sessions.has(id)) sessions.set(id, { sessionId: id, pendingToolArgs: new Map(), beginStart: () => () => {} });
      return sessions.get(id);
    },
    getSession: (id: string) => sessions.get(id),
  } as unknown as GlobalPluginState;
  return { state, calls, sessions };
}

describe("session-start project identity", () => {
  it("no payload cwd and no LAQRUMCODE_PROJECT_DIR: no project is resolved (the daemon's own cwd is never used)", async () => {
    const { handleSessionStart } = await import("../src/hook-handlers/session-start.js");
    const { state, calls, sessions } = harness(undefined);
    await handleSessionStart(state, { session_id: "ss-nocwd" });
    expect(calls.ensureAgent?.length).toBe(1); // the bootstrap block did run
    expect(calls.ensureProjectByRoot ?? []).toEqual([]);
    expect(calls.linkAgentToProject ?? []).toEqual([]);
    expect(calls.linkTaskToProject ?? []).toEqual([]);
    expect(sessions.get("ss-nocwd")!.projectId ?? "").toBe("");
    // Task and session rows are still created, project-less.
    expect(calls.createTask?.[0]?.[1]).toBeUndefined();
    expect(calls.createSession?.[0]?.[2]).toBeUndefined();
  });

  it("the session's own cwd resolves its project", async () => {
    const { handleSessionStart } = await import("../src/hook-handlers/session-start.js");
    const { state, calls, sessions } = harness(undefined);
    await handleSessionStart(state, { session_id: "ss-cwd", cwd: dir });
    expect(calls.ensureProjectByRoot?.length).toBe(1);
    expect(String(calls.ensureProjectByRoot![0][1])).toContain("ss-cwd-");
    expect(sessions.get("ss-cwd")!.projectId).toBe("project:p1");
    expect(sessions.get("ss-cwd")!.cwd).toBe(dir);
  });

  it("an explicit LAQRUMCODE_PROJECT_DIR (state.workspaceDir) is still honoured when the payload has no cwd", async () => {
    const { handleSessionStart } = await import("../src/hook-handlers/session-start.js");
    const { state, calls } = harness(dir);
    await handleSessionStart(state, { session_id: "ss-env" });
    expect(calls.ensureProjectByRoot?.length).toBe(1);
  });
});
