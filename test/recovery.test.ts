import { describe, it, expect, vi } from "vitest";
import {
  findBestProjectMatch,
  synthesizePlaceholderTask,
  recoverProjectIdRows,
  backfillSessionScopedProjectIds,
  recoverDaemonOrphans,
  runFullRecovery,
} from "../src/engine/recovery.js";
import type { SurrealStore } from "../src/engine/surreal.js";
import { RecordId } from "surrealdb";
import { swallow } from "../src/engine/errors.js";
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createServer, type Socket } from "node:net";
import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unixSocketPathFits } from "../src/shared/net.js";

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
        return [{ id: new RecordId("memory", "m1"), session_id: "conv-1" }];
      }
      if (sql.includes("FROM session") && sql.includes("ORDER BY started_at DESC")) {
        // what a session row holds: text, or a record on a row repaired before 0.9.4
        return [{ id: new RecordId("session", "s1"), kc_session_id: "conv-1", project_id: new RecordId("project", "baz") }];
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
      // a value that is there and empty is a value all the same
      "", 0, false,
    ];
    // Nothing found for the row: that is not a value, and is not reported.
    const nothingFound = [{ id: "task:none1", project_id: null }, { id: "task:none2", project_id: undefined }, { id: "task:none3" }];
    const queryFirst = vi.fn().mockImplementation(async (sql: string) => {
      if (sql.includes("FROM task WHERE project_id IS NONE")) {
        return [...notProjects.map((project_id, i) => ({ id: `task:n${i}`, project_id })), ...nothingFound, { id: "task:good", project_id: "project:foo" }];
      }
      return [];
    });
    const queryExec = vi.fn().mockResolvedValue(undefined);
    const warned = vi.spyOn(swallow, "warn").mockImplementation(() => {});
    try {
      const result = await recoverProjectIdRows({ queryFirst, queryExec } as unknown as SurrealStore);
      expect(result.tasks).toEqual({ found: notProjects.length + nothingFound.length + 1, fixed: 1 });
      expect(queryExec.mock.calls).toEqual([["UPDATE task:good SET project_id = $pid WHERE project_id IS NONE", { pid: "project:foo" }]]);
      // one line per row left as it was, naming the row and not the value
      expect(warned.mock.calls.map((c) => [c[0], (c[1] as Error).message])).toEqual(
        notProjects.map((_, i) => ["recovery:backfillTable", `task:n${i}: the value found for it is not a project id, no project written`]));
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

  // A memory, a gem concept, a reflection and a skill name the session that
  // wrote them, and get that session's project. Until 0.9.4 each of the four
  // statements asked the database for the session per row; on a large graph
  // such a statement did not finish. The sessions' projects are now read
  // once, newest row first, and looked up here.
  describe("a row's project by the session it names", () => {
    const flat = (sql: unknown) => String(sql).replace(/\s+/g, " ").trim();
    const SESSIONS = "SELECT id, kc_session_id, project_id, started_at FROM session WHERE project_id != NONE AND project_id != NULL ORDER BY started_at DESC";
    const GEMS = "SELECT id, provenance.session_id AS session_id FROM concept WHERE project_id IS NONE AND provenance.source_kind = 'gem' AND provenance.session_id IS NOT NONE";
    const by = (table: string) => `SELECT id, session_id FROM ${table} WHERE project_id IS NONE AND session_id IS NOT NONE`;
    // As the database returns them: the row started most recently first.
    const sessions = [
      { id: new RecordId("session", "s5"), kc_session_id: "", project_id: "project:no_id_at_all" },
      { id: new RecordId("session", "s4"), kc_session_id: "conv-a", project_id: "project:newest" },
      { id: new RecordId("session", "s3"), kc_session_id: "conv-a", project_id: "project:older" },
      { id: new RecordId("session", "s2"), kc_session_id: "conv-b", project_id: new RecordId("project", "held_as_record") },
      { id: "session:s1", kc_session_id: null, project_id: "project:no_conversation_id" },
      // a row whose conversation id is the text of another row's id: of the two, the one started later decides
      { id: new RecordId("session", "s0"), kc_session_id: "session:s1", project_id: "project:oldest" },
    ];
    const memories = [
      { id: "memory:a", session_id: "conv-a" },                      // by the conversation's id: its newest row
      { id: "memory:b", session_id: "session:s3" },                  // by a row's id: that row, whatever is newer
      { id: "memory:c", session_id: "conv-b" },                      // held as a record, written as text
      { id: "memory:d", session_id: "session:s1" },                  // a row's id, and an older row's conversation id
      { id: "memory:e", session_id: "conv-unknown" },                // names no session that has a project
      { id: "memory:f", session_id: new RecordId("session", "s4") }, // names its session by something that is not text
      { id: "memory:g", session_id: "" },                            // an empty id names no session
      { id: "memory:h", session_id: 5 },
      { id: "memory:i" },
    ];
    const store = () => {
      const queryFirst = vi.fn().mockImplementation(async (sql: string) => {
        const q = flat(sql);
        if (q === SESSIONS) return sessions;
        if (q === GEMS) return [{ id: "concept:g", session_id: "conv-a" }];
        if (q === by("memory")) return memories;
        if (q === by("reflection")) return [{ id: "reflection:r", session_id: "conv-b" }];
        if (q === by("skill")) return [{ id: "skill:k", session_id: "session:s3" }];
        return [];
      });
      const queryExec = vi.fn().mockResolvedValue(undefined);
      return { queryFirst, queryExec, st: { queryFirst, queryExec } as unknown as SurrealStore };
    };
    const write = (id: string, pid: string) => [`UPDATE ${id} SET project_id = $pid WHERE project_id IS NONE`, { pid }];

    it("is the project of the newest row that id names, as a conversation's id or as a session row's id", async () => {
      const { st, queryFirst, queryExec } = store();
      const warn = vi.spyOn(swallow, "warn").mockImplementation(() => {});
      try {
        const result = await recoverProjectIdRows(st);
        expect(queryExec.mock.calls).toEqual([
          write("concept:g", "project:newest"),
          write("memory:a", "project:newest"),
          write("memory:b", "project:older"),
          write("memory:c", "project:held_as_record"),
          write("memory:d", "project:no_conversation_id"),
          write("reflection:r", "project:held_as_record"),
          write("skill:k", "project:older"),
        ]);
        expect([result.gemConcepts, result.memories, result.reflections, result.skills]).toEqual([
          { found: 1, fixed: 1 }, { found: memories.length, fixed: 4 }, { found: 1, fixed: 1 }, { found: 1, fixed: 1 },
        ]);
        // a row whose session gives nothing is passed over without a word
        expect(warn).not.toHaveBeenCalled();
      } finally { warn.mockRestore(); }
      // one read of the sessions for the whole repair, and no statement that asks for a session per row
      const asked = queryFirst.mock.calls.map((c) => flat(c[0]));
      expect(asked.filter((q) => q === SESSIONS)).toEqual([SESSIONS]);
      expect(asked.filter((q) => [GEMS, by("memory"), by("reflection"), by("skill")].includes(q))).toEqual([GEMS, by("memory"), by("reflection"), by("skill")]);
      expect(asked.filter((q) => q.includes("$parent") || /FROM session WHERE \(?kc_session_id/.test(q))).toEqual([]);
    });

    // The statement this lookup replaces compared `<string>id`, for which the
    // database writes backticks around an id that needs escaping. The client
    // writes ⟨ ⟩. Session rows are created with generated ids, which need
    // neither, so this is pinned as the stated difference it is.
    it("a session row whose id needs escaping is known by the text the client makes of its id", async () => {
      const id = new RecordId("session", "a-b");
      expect(String(id)).toBe("session:⟨a-b⟩");
      const queryFirst = vi.fn().mockImplementation(async (sql: string) => {
        const q = flat(sql);
        if (q === SESSIONS) return [{ id, kc_session_id: "conv-x", project_id: "project:p" }];
        if (q === by("memory")) return [
          { id: "memory:esc1", session_id: String(id) },
          { id: "memory:esc2", session_id: "session:`a-b`" },
          { id: "memory:esc3", session_id: "session:a-b" },
          { id: "memory:esc4", session_id: "conv-x" },
        ];
        return [];
      });
      const queryExec = vi.fn().mockResolvedValue(undefined);
      const result = await backfillSessionScopedProjectIds({ queryFirst, queryExec } as unknown as SurrealStore);
      expect(queryExec.mock.calls).toEqual([write("memory:esc1", "project:p"), write("memory:esc4", "project:p")]);
      expect(result.memories).toEqual({ found: 4, fixed: 2 });
    });

    it("the part of the repair that goes by sessions alone makes the same read, once", async () => {
      const { st, queryFirst, queryExec } = store();
      const result = await backfillSessionScopedProjectIds(st);
      expect(queryFirst.mock.calls.map((c) => flat(c[0]))).toEqual([SESSIONS, GEMS, by("memory")]);
      expect(queryExec.mock.calls.map((c) => c[0])).toEqual(["concept:g", "memory:a", "memory:b", "memory:c", "memory:d"].map((id) => write(id, "")[0]));
      expect(result).toEqual({ gemConcepts: { found: 1, fixed: 1 }, memories: { found: memories.length, fixed: 4 } });
    });

    it("the sessions' projects are read after the step that gives session rows theirs", async () => {
      const log: string[] = [];
      const queryFirst = vi.fn().mockImplementation(async (sql: string) => {
        const q = flat(sql);
        if (q === SESSIONS) log.push("the sessions' projects are read");
        if (q.startsWith("SELECT id, ->session_task")) {
          log.push("session rows without a project are chosen");
          return [{ id: "session:s9", project_id: new RecordId("project", "p9") }];
        }
        return [];
      });
      const queryExec = vi.fn().mockImplementation(async (sql: string) => {
        if (flat(sql).startsWith("UPDATE session:s9 ")) log.push("a session row is given its project");
      });
      await recoverProjectIdRows({ queryFirst, queryExec } as unknown as SurrealStore);
      expect(log).toEqual(["session rows without a project are chosen", "a session row is given its project", "the sessions' projects are read"]);
    });
  });

  // The guess knows a project by its concepts. A concept holds its project
  // as text, or as a record when the repair wrote it before 0.9.4, and a
  // comparison matches one form only. Until 0.9.4 the record alone was asked
  // for; found by the verification of the commit that made the repair write
  // text, which left the guess knowing nothing the repair had just written.
  it("the nearest-project guess asks for a project's concepts in both the forms a project is held in", async () => {
    const pid = new RecordId("project", "p1");
    const queryFirst = vi.fn().mockImplementation(async (sql: string) => (sql.includes("SELECT id FROM project") ? [{ id: pid }] : []));
    const queryExec = vi.fn().mockResolvedValue(undefined);
    await recoverProjectIdRows({ queryFirst, queryExec } as unknown as SurrealStore);
    const asked = queryFirst.mock.calls.filter((c) => String(c[0]).includes("FROM concept") && String(c[0]).includes("embedding"));
    expect(asked.map((c) => [String(c[0]).replace(/\s+/g, " ").trim(), c[1]])).toEqual([[
      "SELECT embedding FROM concept WHERE (project_id = $pid OR project_id = $pidText) AND embedding IS NOT NONE AND array::len(embedding) > 0 LIMIT 100",
      { pid, pidText: "project:p1" },
    ]]);
    // the record as the database returned it, and its text: not the same value twice
    expect(asked[0][1].pid).toBeInstanceOf(RecordId);
    expect(typeof asked[0][1].pidText).toBe("string");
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

// scripts/live-fire.mjs is run against the daemon in use, after a release,
// and is described as non-destructive. It fired the project repair among
// its read-path calls; the tool's own description says to ask the user
// before that repair. Checked two ways: the script's text, and a run of a
// copy of it against a stand-in daemon. The script takes its socket path
// from nowhere, so it is never run as it stands: that would reach the
// daemon in use.
describe("scripts/live-fire.mjs and the project repair", () => {
  const text = readFileSync(fileURLToPath(new URL("../scripts/live-fire.mjs", import.meta.url)), "utf8");
  /** The source without its comments (no string of this script holds "//" or a block comment's opening). */
  const code = text.replace(/\/\*[\s\S]*?\*\//g, "").split(/\r?\n/).filter((line) => !line.trim().startsWith("//")).join("\n");

  it("fires backfill_project_id in one place, inside the block that asks for LAQRUMCODE_LIVE_FIRE_REPAIR=1", () => {
    const calls = [...code.matchAll(/backfill_project_id/g)].map((m) => m.index!);
    expect(calls).toHaveLength(1);
    const opening = 'if (process.env.LAQRUMCODE_LIVE_FIRE_REPAIR === "1") {';
    const start = code.indexOf(opening);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(code.indexOf(opening, start + 1)).toBe(-1);
    // the end of that block: the brace that closes the one the condition opens
    let depth = 0, end = -1;
    for (let i = start + opening.length - 1; i < code.length; i++) {
      if (code[i] === "{") depth++;
      else if (code[i] === "}" && --depth === 0) { end = i; break; }
    }
    expect(end).toBeGreaterThan(start);
    expect(calls[0]).toBeGreaterThan(start);
    expect(calls[0]).toBeLessThan(end);
    // and says so when it does not fire it
    expect(code.slice(end, end + 400)).toContain("not fired");
  });

  it("neither of the session-based filters is fired anywhere else, and the provenance repair still is", () => {
    expect(code).not.toContain("backfill_session_project");
    expect([...code.matchAll(/backfill_derived_from/g)]).toHaveLength(1);
  });

  // A run. What is run is a copy of the script in which the daemon's socket
  // path is replaced by a stand-in's. The copy is refused unless it holds
  // no other mention of that socket and connects to nothing but SOCK, so no
  // change to the script can make this test reach the daemon in use.
  const REAL_SOCK = "/home/zero/.laqrumcode-daemon.sock";
  type Call = { method: string; action?: unknown; filter?: unknown };
  async function runAgainstStandIn(repair: string | undefined): Promise<{ status: number; stdout: string; calls: Call[] }> {
    const dir = mkdtempSync(join(tmpdir(), "lf-"));
    const sock = join(dir, "d.sock");
    const sockets = new Set<Socket>();
    const calls: Call[] = [];
    // Answers every request with an empty result and records what was asked.
    const server = createServer((c) => {
      sockets.add(c);
      c.on("close", () => sockets.delete(c));
      c.on("error", () => { /* the script closes its end as soon as it has its answer */ });
      let buf = "";
      c.on("data", (d) => {
        buf += d;
        const nl = buf.indexOf("\n");
        if (nl < 0) return;
        const req = JSON.parse(buf.slice(0, nl));
        calls.push({ method: req.method, action: req.params?.args?.action, filter: req.params?.args?.filter });
        c.end(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: {} }) + "\n");
      });
    });
    try {
      expect(text.split(REAL_SOCK).length - 1).toBeGreaterThanOrEqual(1);
      const copy = text.split(REAL_SOCK).join(sock);
      expect(copy).not.toContain("laqrumcode-daemon");
      expect(copy).toContain(`const SOCK = ${JSON.stringify(sock)};`);
      expect([...copy.matchAll(/createConnection\(([^)]*)\)/g)].map((m) => m[1])).toEqual(["SOCK"]);
      const script = join(dir, "live-fire.mjs");
      writeFileSync(script, copy);
      await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(sock, () => resolve()); });
      const env: NodeJS.ProcessEnv = { ...process.env };
      delete env.LAQRUMCODE_LIVE_FIRE_REPAIR;
      if (repair !== undefined) env.LAQRUMCODE_LIVE_FIRE_REPAIR = repair;
      const run = await new Promise<{ status: number; stdout: string }>((resolve) => {
        execFile(process.execPath, [script], { env, timeout: 30_000 }, (err, stdout) =>
          resolve({ status: err ? (typeof err.code === "number" ? err.code : -1) : 0, stdout: String(stdout) }));
      });
      return { ...run, calls };
    } finally {
      for (const c of sockets) c.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const migrationsOf = (calls: Call[]) => calls.filter((c) => c.method === "tool.introspect" && c.action === "migrate").map((c) => c.filter);
  // A socket path is a named pipe on Windows, which the script's own check for its socket does not find.
  // Skipped too where the stand-in's socket path (mkdtemp's six characters
  // included) is too long for a Unix socket: TMPDIR is too long there.
  const itRun = it.skipIf(process.platform === "win32" || !unixSocketPathFits(join(tmpdir(), "lf-XXXXXX", "d.sock")));

  itRun("run against a stand-in daemon without being asked, the script does not request the project repair, says so, and makes its other calls to the last", async () => {
    for (const repair of [undefined, "", "0", "true"]) {
      const r = await runAgainstStandIn(repair);
      expect(migrationsOf(r.calls)).toEqual(["backfill_derived_from"]);
      expect(r.stdout).toContain("not fired");
      expect(r.calls[0]?.method).toBe("meta.handshake");
      expect(r.calls[r.calls.length - 1]?.method).toBe("hook.sessionEnd");
      expect(r.status).toBe(0);
    }
  }, 120_000);

  itRun("asked with LAQRUMCODE_LIVE_FIRE_REPAIR=1, it requests the project repair once, before the provenance repair as it used to", async () => {
    const r = await runAgainstStandIn("1");
    expect(migrationsOf(r.calls)).toEqual(["backfill_project_id", "backfill_derived_from"]);
    expect(r.stdout).not.toContain("not fired");
    expect(r.calls[r.calls.length - 1]?.method).toBe("hook.sessionEnd");
    expect(r.status).toBe(0);
  }, 60_000);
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
