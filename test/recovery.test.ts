import { describe, it, expect, vi } from "vitest";
import {
  findBestProjectMatch,
  synthesizePlaceholderTask,
  recoverProjectIdRows,
  recoverDaemonOrphans,
  runFullRecovery,
} from "../src/engine/recovery.js";
import type { SurrealStore } from "../src/engine/surreal.js";
import { RecordId } from "surrealdb";
import { swallow } from "../src/engine/errors.js";

/** Regression for v0.7.40 recovery helpers — extracted from
 *  introspect.ts migrate handlers so the recovery primitives are
 *  reusable from maintenance/auto-run/post-import contexts. Tests pin
 *  the public-facing helper contracts. */

describe("findBestProjectMatch", () => {
  it("returns the highest-similarity project above threshold", () => {
    const a = [1, 0, 0];
    const centroids = new Map<string, number[]>([
      ["project:a", [1, 0, 0]],   // perfect match
      ["project:b", [0, 1, 0]],   // orthogonal
      ["project:c", [0.7, 0.7, 0]], // partial
    ]);
    const result = findBestProjectMatch(a, centroids);
    expect(result?.projectId).toBe("project:a");
    expect(result?.similarity).toBeCloseTo(1.0, 2);
  });

  it("returns null when no project meets threshold", () => {
    const a = [1, 0, 0];
    const centroids = new Map<string, number[]>([
      ["project:far", [0, 1, 0]], // sim=0
    ]);
    expect(findBestProjectMatch(a, centroids, 0.5)).toBeNull();
  });

  it("returns null on empty centroid map", () => {
    expect(findBestProjectMatch([1, 0, 0], new Map(), 0.5)).toBeNull();
  });
});

describe("synthesizePlaceholderTask", () => {
  function setup(opts: { existingId?: string }) {
    const queryFirst = vi.fn().mockImplementation(async (sql: string) => {
      if (sql.includes("FROM task WHERE description = $desc")) {
        return opts.existingId ? [{ id: opts.existingId }] : [];
      }
      return [];
    });
    const createTask = vi.fn().mockResolvedValue("task:new123");
    const store = { queryFirst, createTask } as unknown as SurrealStore;
    return { store, queryFirst, createTask };
  }

  it("returns existing placeholder id when one exists for the kc_session_id", async () => {
    const { store, createTask } = setup({ existingId: "task:existing" });
    const id = await synthesizePlaceholderTask(store, "abc-uuid");
    expect(id).toBe("task:existing");
    expect(createTask).not.toHaveBeenCalled();
  });

  it("creates a new placeholder task when none exists", async () => {
    const { store, createTask } = setup({});
    const id = await synthesizePlaceholderTask(store, "abc-uuid");
    expect(id).toBe("task:new123");
    expect(createTask).toHaveBeenCalledWith(
      "[pre-substrate import] session abc-uuid",
    );
  });

  it("returns null on store error (best-effort, doesn't throw)", async () => {
    const queryFirst = vi.fn().mockRejectedValue(new Error("db down"));
    const createTask = vi.fn();
    const store = { queryFirst, createTask } as unknown as SurrealStore;
    const id = await synthesizePlaceholderTask(store, "abc-uuid");
    expect(id).toBeNull();
  });
});

describe("recoverProjectIdRows — return shape contract", () => {
  it("returns the documented shape with all six tables + centroid + globals counters", async () => {
    const queryFirst = vi.fn().mockResolvedValue([]);
    const queryExec = vi.fn().mockResolvedValue(undefined);
    const store = { queryFirst, queryExec } as unknown as SurrealStore;

    const result = await recoverProjectIdRows(store);
    expect(result).toMatchObject({
      tasks: { found: 0, fixed: 0 },
      sessions: { found: 0, fixed: 0 },
      concepts: { found: 0, fixed: 0 },
      memories: { found: 0, fixed: 0 },
      reflections: { found: 0, fixed: 0 },
      skills: { found: 0, fixed: 0 },
      centroidAssigned: 0,
      centroidScanned: 0,
      globalsTagged: 0,
    });
  });

  it("issues UPDATE for each backfillable row and increments fixed counter", async () => {
    // Mock the SELECT-returning-rows path for the FIRST table only (tasks).
    // The remaining selects return [] so we can isolate the assertion.
    let selectCallIndex = 0;
    const queryFirst = vi.fn().mockImplementation(async (sql: string) => {
      selectCallIndex++;
      // First call is the tasks select — return two rows with project_id set.
      if (selectCallIndex === 1 && sql.includes("FROM task WHERE project_id IS NONE")) {
        return [
          { id: "task:abc123", project_id: "project:foo" },
          { id: "task:xyz789", project_id: "project:bar" },
        ];
      }
      return [];
    });
    const queryExec = vi.fn().mockResolvedValue(undefined);
    const store = { queryFirst, queryExec } as unknown as SurrealStore;

    const result = await recoverProjectIdRows(store);
    expect(result.tasks.found).toBe(2);
    expect(result.tasks.fixed).toBe(2);
    // Both rows should have triggered an UPDATE with their project_id.
    const updates = queryExec.mock.calls.filter(c => String(c[0]).startsWith("UPDATE task:"));
    expect(updates.length).toBe(2);
    expect(updates[0][1]).toMatchObject({ pid: "project:foo" });
    expect(updates[1][1]).toMatchObject({ pid: "project:bar" });
  });

  // Until 0.9.4 the value was written as the database returned it. A
  // traversal that ends in `project[0].id` returns a record, and a row
  // holding a record is matched by none of the project-scoped reads, which
  // compare with text.
  it("writes the project as text, in whatever form the database returned it, and only to a row that still has none", async () => {
    const queryFirst = vi.fn().mockImplementation(async (sql: string) => {
      if (sql.includes("FROM task WHERE project_id IS NONE")) {
        return [
          { id: new RecordId("task", "a1"), project_id: new RecordId("project", "foo") },
          { id: "task:a2", project_id: "project:bar" },
        ];
      }
      if (sql.includes("FROM memory WHERE project_id IS NONE AND session_id IS NOT NONE")) {
        // what a session row holds: text, or a record on a row repaired before 0.9.4
        return [{ id: new RecordId("memory", "m1"), project_id: new RecordId("project", "baz") }];
      }
      return [];
    });
    const queryExec = vi.fn().mockResolvedValue(undefined);
    const result = await recoverProjectIdRows({ queryFirst, queryExec } as unknown as SurrealStore);

    expect(queryExec.mock.calls).toEqual([
      ["UPDATE task:a1 SET project_id = $pid WHERE project_id IS NONE", { pid: "project:foo" }],
      ["UPDATE task:a2 SET project_id = $pid WHERE project_id IS NONE", { pid: "project:bar" }],
      ["UPDATE memory:m1 SET project_id = $pid WHERE project_id IS NONE", { pid: "project:baz" }],
    ]);
    for (const call of queryExec.mock.calls) expect(typeof (call[1] as { pid: unknown }).pid).toBe("string");
    expect([result.tasks, result.memories]).toEqual([{ found: 2, fixed: 2 }, { found: 1, fixed: 1 }]);
  });

  it("a value that is not a project id is found, reported and not written", async () => {
    const notProjects: unknown[] = [
      "task:abc123", new RecordId("task", "abc123"), "project:bad-id", new RecordId("project", "bad-id"),
      "project:", "project:a; REMOVE TABLE memory", "some text", 5, true, {}, ["project:foo", "project:bar"],
    ];
    const queryFirst = vi.fn().mockImplementation(async (sql: string) => {
      if (sql.includes("FROM task WHERE project_id IS NONE")) {
        return [...notProjects.map((project_id, i) => ({ id: `task:n${i}`, project_id })), { id: "task:good", project_id: "project:foo" }];
      }
      return [];
    });
    const queryExec = vi.fn().mockResolvedValue(undefined);
    const warned = vi.spyOn(swallow, "warn").mockImplementation(() => {});
    try {
      const result = await recoverProjectIdRows({ queryFirst, queryExec } as unknown as SurrealStore);
      expect(result.tasks).toEqual({ found: notProjects.length + 1, fixed: 1 });
      expect(queryExec.mock.calls).toEqual([["UPDATE task:good SET project_id = $pid WHERE project_id IS NONE", { pid: "project:foo" }]]);
      // one line per row left as it was, naming the row and not the value
      expect(warned.mock.calls.map((c) => [c[0], (c[1] as Error).message])).toEqual(
        notProjects.map((_, i) => ["recovery:backfillTable", `task:n${i}: the value found for it is not a project id, row left as it is`]));
    } finally { warned.mockRestore(); }
  });

  // The repair's other two writes choose their rows by a select as well, and
  // are made after it: the guess by nearest project, and the mark that a row
  // belongs to every project.
  it("the nearest-project guess and the every-project mark are written only to a row that still has no project", async () => {
    const queryFirst = vi.fn().mockImplementation(async (sql: string, binds?: { t?: string }) => {
      if (sql.includes("SELECT id FROM project")) return [{ id: new RecordId("project", "p1") }];
      if (sql.includes("SELECT embedding FROM concept")) return [{ embedding: [1, 0] }];
      if (sql.includes("SELECT id, embedding FROM type::table($t)")) return binds?.t === "memory" ? [{ id: "memory:near", embedding: [1, 0] }, { id: "memory:far", embedding: [0, 1] }] : [];
      if (sql.includes("(scope IS NONE OR scope != 'global')")) return binds?.t === "skill" ? [{ id: "skill:anywhere" }] : [];
      return [];
    });
    const queryExec = vi.fn().mockResolvedValue(undefined);
    const result = await recoverProjectIdRows({ queryFirst, queryExec } as unknown as SurrealStore);
    expect(queryExec.mock.calls).toEqual([
      ["UPDATE memory:near SET project_id = $pid, scope = NONE WHERE project_id IS NONE", { pid: "project:p1" }],
      ["UPDATE skill:anywhere SET scope = 'global' WHERE project_id IS NONE"],
    ]);
    expect([result.centroidScanned, result.centroidAssigned, result.globalsTagged]).toEqual([2, 1, 1]);
  });

  it("rejects malformed record ids (regex guard) — found but NOT fixed", async () => {
    // Rows whose id doesn't match the RECORD_ID_RE pattern should be counted
    // as 'found' but skipped from UPDATE. This is the injection guard.
    const queryFirst = vi.fn().mockImplementation(async (sql: string) => {
      if (sql.includes("FROM task WHERE project_id IS NONE")) {
        return [
          { id: "task:abc123", project_id: "project:safe" },
          { id: "task:bad-id; DROP TABLE task--", project_id: "project:unsafe" },
          { id: "garbage no-colon", project_id: "project:unsafe2" },
          { id: "", project_id: "project:unsafe3" },
        ];
      }
      return [];
    });
    const queryExec = vi.fn().mockResolvedValue(undefined);
    const store = { queryFirst, queryExec } as unknown as SurrealStore;

    const result = await recoverProjectIdRows(store);
    expect(result.tasks.found).toBe(4);
    // Only the well-formed id should have produced an UPDATE.
    const updates = queryExec.mock.calls.filter(c => String(c[0]).startsWith("UPDATE task:"));
    expect(updates.length).toBe(1);
    expect(result.tasks.fixed).toBe(1);
  });

  it("UPDATE failure is swallowed — fixed counter does NOT increment but found does", async () => {
    const queryFirst = vi.fn().mockImplementation(async (sql: string) => {
      if (sql.includes("FROM task WHERE project_id IS NONE")) {
        return [
          { id: "task:abc123", project_id: "project:foo" },
          { id: "task:def456", project_id: "project:bar" },
        ];
      }
      return [];
    });
    let exCount = 0;
    const queryExec = vi.fn().mockImplementation(async () => {
      exCount++;
      if (exCount === 1) throw new Error("network blip");
      return undefined;
    });
    const store = { queryFirst, queryExec } as unknown as SurrealStore;

    const result = await recoverProjectIdRows(store);
    expect(result.tasks.found).toBe(2);
    // First UPDATE threw → fixed counter only reflects the second success.
    expect(result.tasks.fixed).toBe(1);
  });

  it("tags scope='global' for rows that have no project_id and no embedding-based match", async () => {
    // Simulate: tasks/sessions/concepts/memories/reflections/skillsViaTask/skillsViaSession all empty (returns []),
    // centroid computation returns nothing (no projects), then the globals-fallback
    // pass finds orphan memory rows and tags them with scope='global'.
    let callIdx = 0;
    const queryFirst = vi.fn().mockImplementation(async (sql: string) => {
      callIdx++;
      // The globals-tag fallback queries 'FROM type::table($t) WHERE project_id IS NONE AND (scope IS NONE OR scope != 'global')'.
      if (sql.includes("WHERE project_id IS NONE AND (scope IS NONE OR scope != 'global')")) {
        return [{ id: "memory:abc" }, { id: "memory:def" }];
      }
      return [];
    });
    const queryExec = vi.fn().mockResolvedValue(undefined);
    const store = { queryFirst, queryExec } as unknown as SurrealStore;

    const result = await recoverProjectIdRows(store);
    expect(result.globalsTagged).toBeGreaterThanOrEqual(2);
    const globalsUpdates = queryExec.mock.calls.filter(c => String(c[0]).includes("scope = 'global'"));
    expect(globalsUpdates.length).toBeGreaterThanOrEqual(2);
  });
});

describe("recoverDaemonOrphans — return shape contract", () => {
  it("returns the documented shape with gem + daemon + synthesis counters", async () => {
    const queryFirst = vi.fn().mockResolvedValue([]);
    const queryExec = vi.fn().mockResolvedValue(undefined);
    const relate = vi.fn().mockResolvedValue(undefined);
    const createTask = vi.fn().mockResolvedValue("task:placeholder");
    const store = { queryFirst, queryExec, relate, createTask } as unknown as SurrealStore;

    const result = await recoverDaemonOrphans(store);
    expect(result).toMatchObject({
      gemOrphans: 0,
      gemEdgesCreated: 0,
      missingArtifact: 0,
      daemonOrphans: 0,
      daemonEdgesResolved: 0,
      daemonEdgesSynthesized: 0,
      synthesizedPlaceholders: 0,
      missingTask: 0,
      relateFailed: 0,
    });
  });
});

describe("recoverDaemonOrphans: which session row of the conversation gives the task", () => {
  it("asks for the most recently started row that has a task, and makes a placeholder only when no row has one", async () => {
    const queryFirst = vi.fn().mockImplementation(async (sql: string, b?: { sid?: string }) => {
      if (sql.includes("string::starts_with(source, 'daemon:')")) return [{ id: "concept:c1", source: "daemon:conv-1" }, { id: "concept:c2", source: "daemon:conv-2" }];
      if (sql.includes("FROM session")) return b?.sid === "conv-1" ? [{ task_id: new RecordId("task", "t9") }] : [];
      return [];
    });
    const relate = vi.fn().mockResolvedValue(true);
    const createTask = vi.fn().mockResolvedValue("task:placeholder1");
    const result = await recoverDaemonOrphans({ queryFirst, relate, createTask } as unknown as SurrealStore);

    const statement = "SELECT (->session_task->task[0].id) AS task_id, started_at FROM session WHERE kc_session_id = $sid AND ->session_task->task[0] IS NOT NONE ORDER BY started_at DESC LIMIT 1";
    const asked = queryFirst.mock.calls.filter((c) => String(c[0]).includes("FROM session"));
    expect(asked.map((c) => [String(c[0]).replace(/\s+/g, " ").trim(), c[1]])).toEqual([[statement, { sid: "conv-1" }], [statement, { sid: "conv-2" }]]);
    expect(relate.mock.calls).toEqual([["concept:c1", "derived_from", "task:t9"], ["concept:c2", "derived_from", "task:placeholder1"]]);
    expect(createTask.mock.calls).toEqual([["[pre-substrate import] session conv-2"]]);
    expect(result).toMatchObject({ daemonOrphans: 2, daemonEdgesResolved: 1, daemonEdgesSynthesized: 1, synthesizedPlaceholders: 1, missingTask: 0, relateFailed: 0 });
  });
});

describe("runFullRecovery — orchestrator", () => {
  it("returns combined { projectId, derivedFrom } shape", async () => {
    const queryFirst = vi.fn().mockResolvedValue([]);
    const queryExec = vi.fn().mockResolvedValue(undefined);
    const relate = vi.fn().mockResolvedValue(undefined);
    const createTask = vi.fn().mockResolvedValue("task:placeholder");
    const store = { queryFirst, queryExec, relate, createTask } as unknown as SurrealStore;

    const result = await runFullRecovery(store);
    expect(result.projectId).toBeDefined();
    expect(result.derivedFrom).toBeDefined();
    expect(result.projectId.tasks).toEqual({ found: 0, fixed: 0 });
    expect(result.derivedFrom.gemOrphans).toBe(0);
  });
});
