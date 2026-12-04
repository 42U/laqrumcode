/**
 * Retrieval serves only rows that are still current.
 *
 * A memory stops being current when it is superseded, resolved or archived
 * (archiving is what "forget" does), a concept when it is superseded, a skill
 * when it is not active. The vector search and the graph walk left such rows
 * out. Four other read paths did not:
 *
 *   - the keyword (BM25) search returned memories whatever their status, and
 *     skills that were not active;
 *   - the causal walk returned whatever a causal edge led to;
 *   - what_is_missing listed a superseded concept as a gap;
 *   - the latest handoff note was read whatever its status.
 *
 * The review of that fix found more of the same kind, covered here as well:
 *
 *   - a context kept in memory between prompts (the prefetch cache) was used
 *     again without asking whether its rows were still current;
 *   - memory consolidation could start from a memory that was no longer
 *     current and archive a current duplicate in its favour, and could archive
 *     the newer of two similar handoff notes;
 *   - cluster_scan counted superseded concepts as neighbours two results share;
 *   - soul_generate was handed reflections that were no longer active.
 *
 * And the review of that follow-up:
 *
 *   - the made-up ids a context carries for the turns of an earlier session
 *     are not asked about;
 *   - a handoff note written again in the words of an older one was not
 *     written (the older row was handed back), so it did not become the
 *     latest note.
 *
 * The first two blocks need no database: they read the statements that are
 * sent, and run the context assembly on a stand-in store. The third runs
 * against a real SurrealDB (skipped when none is reachable).
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { readFile } from "node:fs/promises";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { SurrealStore, LIVE_NODE_WHERE, LIVE_ROW_CONDITION, type VectorSearchResult } from "../src/engine/surreal.js";
import { queryCausalContext } from "../src/engine/causal.js";
import { graphTransformContext } from "../src/engine/graph-context.js";
import { clearPrefetchCache, getPrefetchStats } from "../src/engine/prefetch.js";
import { handleWhatIsMissing } from "../src/tools/what-is-missing.js";
import { handleClusterScan, fetchNeighborConcepts } from "../src/tools/cluster-scan.js";
import { readSoulGenerateInputs } from "../src/tools/pending-work.js";
import { SessionState, type GlobalPluginState } from "../src/engine/state.js";
import type { EmbeddingService } from "../src/engine/embeddings.js";

const URL = process.env.SURREAL_URL ?? "ws://127.0.0.1:8000/rpc";
const USER = process.env.SURREAL_USER ?? "root";
const PASS = process.env.SURREAL_PASS ?? "root";
const TEST_NS = "laqrum_test";
const TEST_DB = `live_rows_test_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
const SCHEMA = join(resolve(dirname(fileURLToPath(import.meta.url)), ".."), "src", "engine", "schema.surql");

const MEMORY_LIVE = "(status = 'active' OR status IS NONE)";
const SKILL_LIVE = "(active = NONE OR active = true)";
const REFLECTION_LIVE = "(active = true OR active IS NONE)";
const VEC = Array.from({ length: 1024 }, (_, i) => (i === 0 ? 1 : 0));

type Sent = { sql: string[] };
/** A store that is not connected and records what queryFirst is asked. */
function offline(): { store: SurrealStore; sent: Sent } {
  const store = new SurrealStore({ url: "ws://127.0.0.1:0/rpc", ns: "t", db: "t", user: "u", pass: "p" } as never, { skipSupervisorRegister: true });
  const sent: Sent = { sql: [] };
  (store as unknown as { queryFirst: (sql: string) => Promise<unknown[]> }).queryFirst = async (sql: string) => { sent.sql.push(sql); return []; };
  return { store, sent };
}
const from = (sent: Sent, table: string): string => {
  const hits = sent.sql.filter((s) => s.includes(` FROM ${table} WHERE `));
  expect(hits, `one statement for ${table}`).toHaveLength(1);
  return hits[0];
};

describe("what is asked of the database", () => {
  it("the keyword search asks each table that can mark a row as not current for live rows only, between the match and the ordering", async () => {
    const { store, sent } = offline();
    await store.fulltextSearch("alpha beta", { concept: 3, turn: 3, memory: 3, artifact: 3, skill: 3 });
    expect(sent.sql).toHaveLength(5);
    const match = "WHERE (text @1@ $t0 OR text @2@ $t1)";
    expect(from(sent, "memory")).toContain(`${match} AND ${MEMORY_LIVE} ORDER BY score DESC LIMIT 3`);
    expect(from(sent, "skill")).toContain(`WHERE (description @1@ $t0 OR description @2@ $t1) AND ${SKILL_LIVE} AND forked_from_seed IS NONE ORDER BY score DESC LIMIT 3`);
    expect(from(sent, "concept")).toContain("AND superseded_at IS NONE ORDER BY score DESC LIMIT 3");
    expect(from(sent, "turn")).toContain("AND pruned_at IS NONE ORDER BY score DESC LIMIT 3");
    // An artifact has no field that marks it as not current: nothing is added.
    expect(from(sent, "artifact")).toContain("WHERE (description @1@ $t0 OR description @2@ $t1)  ORDER BY score DESC LIMIT 3");
  });

  it("the keyword search keeps the live-row predicate when it is scoped to a project", async () => {
    const { store, sent } = offline();
    await store.fulltextSearch("alpha", { memory: 2, skill: 2 }, "project:p1");
    expect(sent.sql).toHaveLength(2);
    expect(from(sent, "memory")).toContain(
      `WHERE (text @1@ $t0) AND ${MEMORY_LIVE} AND (project_id IS NONE OR project_id = $pid OR scope = 'global') ORDER BY score DESC LIMIT 2`,
    );
    expect(from(sent, "skill")).toContain(`AND ${SKILL_LIVE} AND forked_from_seed IS NONE ORDER BY`);
  });

  it("the predicate of an edge walk, word for word", () => {
    expect(LIVE_NODE_WHERE).toBe(
      "WHERE superseded_at IS NONE AND pruned_at IS NONE AND archived_at IS NONE AND (active = true OR active IS NONE) AND (status IS NONE OR status = 'active')",
    );
  });

  it("the condition a row meets while it is current is, table by table, the one the retrieval arms read that table with", () => {
    expect([...LIVE_ROW_CONDITION]).toEqual([
      ["memory", MEMORY_LIVE],
      ["concept", "superseded_at IS NONE"],
      ["turn", "pruned_at IS NONE"],
      ["skill", SKILL_LIVE],
      ["reflection", REFLECTION_LIVE],
      ["identity_chunk", "(active = true OR active IS NONE)"],
    ]);
  });

  it("the causal walk puts that predicate on every statement: four edges, both directions, before the limit", async () => {
    const stmts: string[] = [];
    const store = {
      isAvailable: () => true,
      queryBatch: async (s: string[]) => { stmts.push(...s); return s.map(() => []); },
      queryFirst: async () => [],
    };
    await queryCausalContext(["memory:seed1"], [0.1, 0.2], 2, 0.4, store as unknown as SurrealStore);
    expect(stmts).toHaveLength(8);
    for (const edge of ["caused_by", "supports", "contradicts", "describes"]) {
      expect(stmts.filter((s) => s.endsWith(` FROM memory:seed1->${edge}->? ${LIVE_NODE_WHERE} LIMIT 3`)), `out ${edge}`).toHaveLength(1);
      expect(stmts.filter((s) => s.endsWith(` FROM memory:seed1<-${edge}<-? ${LIVE_NODE_WHERE} LIMIT 3`)), `in ${edge}`).toHaveLength(1);
    }
  });

  it("the causal walk puts it on the second hop too: what the first hop returned is walked from with the same predicate", async () => {
    const batches: string[][] = [];
    const store = {
      isAvailable: () => true,
      queryBatch: async (s: string[]) => {
        batches.push(s);
        // the first hop finds one neighbour, on its first statement
        return s.map((_, i) => (batches.length === 1 && i === 0 ? [{ id: "memory:n1", text: "a neighbour", table: "memory", score: 0.9 }] : []));
      },
      queryFirst: async () => [],
    };
    await queryCausalContext(["memory:seed1"], [0.1, 0.2], 2, 0.4, store as unknown as SurrealStore);
    expect(batches).toHaveLength(2);
    expect(batches[1]).toHaveLength(8);
    for (const s of batches[1]) {
      expect(s).toMatch(/ FROM memory:n1(->|<-)[a-z_]+(->|<-)\? /);
      expect(s.endsWith(` ${LIVE_NODE_WHERE} LIMIT 3`), s.slice(-60)).toBe(true);
    }
  });

  it("the graph walk puts it on the second hop too", async () => {
    const { store } = offline();
    const batches: string[][] = [];
    (store as unknown as { queryBatch: (s: string[]) => Promise<unknown[][]> }).queryBatch = async (s: string[]) => {
      batches.push(s);
      return s.map((_, i) => (batches.length === 1 && i === 0 ? [{ id: "concept:n1", content: "a neighbour", table: "concept", score: 0.9 }] : []));
    };
    await store.graphExpand(["concept:seed1"], [0.1, 0.2], 2);
    expect(batches).toHaveLength(2);
    expect(batches[1]).toHaveLength(2);
    for (const s of batches[1]) {
      expect(s).toMatch(/ FROM concept:n1(->|<-)\(/);
      expect(s).toMatch(new RegExp(`\\? ${LIVE_NODE_WHERE.replace(/[()]/g, "\\$&")} LIMIT \\d+$`));
    }
  });

  it("the graph walk uses the same predicate as the causal walk", async () => {
    const { store } = offline();
    const stmts: string[] = [];
    (store as unknown as { queryBatch: (s: string[]) => Promise<unknown[][]> }).queryBatch = async (s: string[]) => { stmts.push(...s); return s.map(() => []); };
    await store.graphExpand(["concept:seed1"], [0.1, 0.2], 1);
    expect(stmts).toHaveLength(2);
    for (const s of stmts) expect(s).toMatch(new RegExp(`\\? ${LIVE_NODE_WHERE.replace(/[()]/g, "\\$&")} LIMIT \\d+$`));
  });

  it("the latest handoff note is asked for among active notes only", async () => {
    const { store, sent } = offline();
    expect(await store.getLatestHandoff("project:p1")).toBeNull();
    expect(sent.sql).toEqual([
      `SELECT text, created_at FROM memory WHERE category = "handoff" AND project_id = $pid AND ${MEMORY_LIVE} ORDER BY created_at DESC LIMIT 1`,
    ]);
  });

  /** A store that is not connected: its reads answer with `newest`, and what it is asked is recorded. */
  function writing(newest: Record<string, unknown>[]) {
    const { store } = offline();
    const sent: { sql: string; binds?: Record<string, unknown> }[] = [];
    const flat = (sql: string) => sql.replace(/\s+/g, " ").trim();
    const s = store as unknown as {
      queryFirst: (sql: string, binds?: Record<string, unknown>) => Promise<unknown[]>;
      queryExec: (sql: string, binds?: Record<string, unknown>) => Promise<void>;
      bumpAccessCounts: (ids: string[]) => Promise<void>;
    };
    s.queryFirst = async (sql, binds) => { sent.push({ sql: flat(sql), binds }); return flat(sql).startsWith("CREATE memory ") ? [{ id: "memory:written" }] : newest; };
    s.queryExec = async (sql, binds) => { sent.push({ sql: flat(sql), binds }); };
    s.bumpAccessCounts = async () => {};
    return { store, sent };
  }
  const NEWEST_NOTE = `SELECT id, importance, text, created_at FROM memory WHERE category = "handoff" AND project_id = $pid AND ${MEMORY_LIVE} ORDER BY created_at DESC LIMIT 1`;
  const handoff = (store: SurrealStore, text: string, project?: string) => store.createMemory(text, null, 8, "handoff", "s1", project);

  it("a handoff note is compared with the one row the handoff read takes, and written as a new row unless that row says the same", async () => {
    for (const newest of [[], [{ id: "memory:m1", importance: 8, text: "Stopped at step B" }], [{ id: "memory:m1", importance: 8 }], [{ id: "memory:m1", importance: 8, text: 7 }]]) {
      const { store, sent } = writing(newest);
      expect(await handoff(store, "Stopped at step A", "project:p1"), JSON.stringify(newest)).toBe("memory:written");
      // One read, the handoff read's own row, and the write. No search for the same words among older notes or unscoped ones.
      expect(sent.map((x) => x.sql)).toEqual([NEWEST_NOTE, "CREATE memory CONTENT $record RETURN id"]);
      expect(sent[0].binds).toEqual({ pid: "project:p1" });
    }
  });

  it("a handoff note in the words of the row the handoff read takes, whatever their case, is that row again", async () => {
    const { store, sent } = writing([{ id: "memory:m1", importance: 8, text: "stopped at STEP a" }]);
    expect(await handoff(store, "Stopped at step A", "project:p1")).toBe("memory:m1");
    expect(sent.map((x) => x.sql)).toEqual([NEWEST_NOTE, "UPDATE memory:m1 SET importance = $imp WHERE importance IS NONE OR importance < $imp"]);
  });

  it("only a project's handoff note is compared that way: any other memory, and a note without a project, by its words as before", async () => {
    const byWords = (scope: string) => `SELECT id, importance FROM memory WHERE string::lowercase(text) = string::lowercase($text) AND category = $cat AND ${MEMORY_LIVE} AND ${scope} LIMIT 1`;
    const ofProject = byWords("<string>project_id = $pid"), unscoped = byWords("(project_id IS NONE OR project_id IS NULL OR project_id = '')");
    const fact = writing([]);
    await fact.store.createMemory("the quay crane is out of service", null, 5, "fact", "s1", "project:p1");
    expect(fact.sent.map((x) => x.sql)).toEqual([ofProject, unscoped, "CREATE memory CONTENT $record RETURN id"]);
    const note = writing([]);
    await handoff(note.store, "Stopped at step A");
    expect(note.sent.map((x) => x.sql)).toEqual([unscoped, "CREATE memory CONTENT $record RETURN id"]);
  });

  it("what_is_missing takes its seeds among concepts that are not superseded, and reads a neighbour only if it is not", async () => {
    const sql: string[] = [];
    const state = {
      embeddings: { isAvailable: () => true, embed: async () => [0.1, 0.2] },
      store: {
        isAvailable: () => true,
        queryFirst: async (q: string) => {
          sql.push(q.trim());
          if (/FROM concept\s+WHERE embedding/.test(q)) return [{ id: "concept:seed1", content: "the seed concept", score: 0.9 }];
          if (/AS neighbors FROM concept:seed1$/.test(q.trim())) return [{ neighbors: ["concept:n1"] }];
          return [];
        },
      },
    };
    await handleWhatIsMissing(state as unknown as GlobalPluginState, {} as SessionState, { context: "a context that is long enough" });
    expect(sql).toHaveLength(3);
    expect(sql[0]).toMatch(/FROM concept\s+WHERE embedding != NONE AND array::len\(embedding\) > 0 AND superseded_at IS NONE\s+ORDER BY score DESC/);
    expect(sql[2]).toBe("SELECT id, content FROM concept:n1 WHERE superseded_at IS NONE");
  });

  it("the check of rows kept in memory asks each table with its own condition, and only about plain record ids", async () => {
    const { store } = offline();
    const batches: string[][] = [];
    (store as unknown as { queryBatch: (s: string[]) => Promise<unknown[][]> }).queryBatch = async (s: string[]) => {
      batches.push(s);
      return [[{ id: "memory:a" }], [{ id: "concept:c" }], [], [{ id: "artifact:x" }]];
    };
    const gone = await store.notLiveAmong([
      "memory:a", "memory:b", "concept:c", "skill:s", "artifact:x", "memory:a",
      "guaranteed:2026-01-01T00:00:00.000Z", "not an id",
    ]);
    expect(batches).toEqual([[
      `SELECT <string>id AS id FROM memory:a, memory:b WHERE ${MEMORY_LIVE}`,
      "SELECT <string>id AS id FROM concept:c WHERE superseded_at IS NONE",
      `SELECT <string>id AS id FROM skill:s WHERE ${SKILL_LIVE}`,
      "SELECT <string>id AS id FROM artifact:x",
    ]]);
    expect(gone).toEqual(["memory:b", "skill:s"]);
    // With nothing it can look up, it asks nothing.
    batches.length = 0;
    expect(await store.notLiveAmong(["guaranteed:2026-01-01T00:00:00.000Z", ""])).toEqual([]);
    expect(batches).toEqual([]);
  });

  it("a table named like something every object has gets no condition from that", async () => {
    const { store } = offline();
    const batches: string[][] = [];
    (store as unknown as { queryBatch: (s: string[]) => Promise<unknown[][]> }).queryBatch = async (s: string[]) => { batches.push(s); return s.map(() => []); };
    await store.notLiveAmong(["constructor:a", "toString:b"]);
    expect(batches).toEqual([["SELECT <string>id AS id FROM constructor:a", "SELECT <string>id AS id FROM toString:b"]]);
  });

  it("cluster_scan takes as neighbours only concepts that are not superseded, on each of its six edges", async () => {
    const sql: string[] = [];
    const state = {
      embeddings: { isAvailable: () => true, embed: async () => [0.1, 0.2] },
      store: {
        isAvailable: () => true,
        vectorSearch: async () => [{ id: "memory:m1", text: "a result", table: "memory", score: 0.9 }],
        queryFirst: async (q: string) => { sql.push(q); return [{ neighbors: [] }]; },
      },
    };
    await handleClusterScan(state as unknown as GlobalPluginState, { sessionId: "s" } as SessionState, { query: "anything" });
    expect(sql).toHaveLength(1);
    for (const edge of ["mentions", "about_concept", "artifact_mentions", "broader", "narrower", "related_to"]) {
      expect(sql[0]).toContain(`->${edge}->(concept WHERE superseded_at IS NONE)`);
    }
    expect(sql[0]).not.toMatch(/->concept\b/);
    expect(sql[0].trim().endsWith("AS neighbors FROM memory:m1")).toBe(true);
  });

  it("soul_generate is given reflections that are still active only", async () => {
    const sql: string[] = [];
    await readSoulGenerateInputs({ queryFirst: async (q: string) => { sql.push(q); return []; } } as never);
    expect(sql).toHaveLength(3);
    expect(sql[0]).toBe(`SELECT text, category FROM reflection WHERE ${REFLECTION_LIVE} ORDER BY created_at DESC LIMIT 15`);
  });

  it("memory consolidation starts only from memories that are current, and leaves handoff notes out", async () => {
    const { store } = offline();
    const sent: Array<{ q: string; b?: Record<string, unknown> }> = [];
    const s = store as unknown as {
      queryFirst: (q: string, b?: Record<string, unknown>) => Promise<unknown[]>;
      queryExec: (q: string) => Promise<void>;
    };
    s.queryExec = async () => {};
    s.queryFirst = async (q, b) => {
      sent.push({ q: q.replace(/\s+/g, " ").trim(), b });
      if (q.includes("count() AS count FROM memory")) return [{ count: 100 }];
      if (/FROM memory\s+WHERE embedding IS NONE/.test(q)) return [
        { id: "memory:gone", text: "no longer current", importance: 9, category: "fact", access_count: 0, is_current: false },
        { id: "memory:note", text: "a handoff note", importance: 8, category: "handoff", access_count: 0, is_current: true },
        { id: "memory:here", text: "current", importance: 5, category: "fact", access_count: 0, is_current: true },
      ];
      return [];
    };
    const embedded: string[] = [];
    await store.consolidateMemories(async (text) => { embedded.push(text); return [1, 0]; });
    const pass1 = sent.filter((x) => x.q.includes("FROM memory WHERE embedding != NONE"));
    expect(pass1).toHaveLength(1);
    expect(pass1[0].q).toContain(
      `FROM memory WHERE embedding != NONE AND array::len(embedding) > 0 AND ${MEMORY_LIVE} AND category != 'handoff' ORDER BY created_at ASC LIMIT 50`,
    );
    const pass2 = sent.filter((x) => x.q.includes("FROM memory WHERE embedding IS NONE"));
    expect(pass2).toHaveLength(1);
    expect(pass2[0].q).toContain(`${MEMORY_LIVE} AS is_current FROM memory WHERE embedding IS NONE`);
    // Each of the three gets its embedding. Only the one that is current and
    // is not a handoff note is then compared with other memories.
    expect(embedded).toEqual(["no longer current", "a handoff note", "current"]);
    const compared = sent.filter((x) => x.q.includes("FROM memory WHERE embedding <|48,96|> $vec"));
    expect(compared.map((x) => x.b?.mid)).toEqual(["memory:here"]);
  });

  it("consolidation, in each of its four passes: a row archived in favour of a duplicate keeps no further duplicate, and a duplicate is archived only while its keeper is current", async () => {
    // Each pass starts from one row that has two near duplicates. `own` is
    // that row's rank (importance, or success count for a skill): the first
    // duplicate has 9, the second 1.
    const run = async (own: number) => {
      const { store } = offline();
      const exec: Array<{ q: string; kid?: unknown }> = [];
      const s = store as unknown as {
        queryFirst: (q: string, b?: Record<string, unknown>) => Promise<unknown[]>;
        queryExec: (q: string, b?: Record<string, unknown>) => Promise<void>;
      };
      s.queryExec = async (q, b) => { exec.push({ q: q.replace(/\s+/g, " ").trim(), kid: b?.kid }); };
      s.queryFirst = async (q, b) => {
        const flat = q.replace(/\s+/g, " ");
        const pair = (t: string, a: string, z: string, rank: string) => [{ id: `${t}:${a}`, [rank]: 9, access_count: 0, score: 1 }, { id: `${t}:${z}`, [rank]: 1, access_count: 0, score: 0.95 }];
        if (flat.includes("count() AS count FROM memory")) return [{ count: 100 }];
        if (flat.includes("FROM memory WHERE embedding != NONE")) return [{ id: "memory:own", text: "t", importance: own, category: "fact", access_count: 0, embedding: [1, 0] }];
        if (flat.includes("FROM memory WHERE embedding IS NONE")) return [{ id: "memory:bare", text: "t", importance: own, category: "fact", access_count: 0, is_current: true }];
        if (flat.includes("FROM memory WHERE embedding <|48,96|> $vec")) return b?.mid === "memory:own" ? pair("memory", "first", "second", "importance") : pair("memory", "third", "fourth", "importance");
        if (flat.includes("FROM reflection WHERE embedding != NONE")) return [{ id: "reflection:own", text: "t", importance: own, category: "efficiency", embedding: [1, 0] }];
        if (flat.includes("FROM reflection WHERE embedding <|48,96|> $vec")) return pair("reflection", "first", "second", "importance");
        if (flat.includes("FROM skill WHERE embedding != NONE")) return [{ id: "skill:own", name: "n", success_count: own, embedding: [1, 0] }];
        if (flat.includes("FROM skill WHERE embedding <|48,96|> $vec")) return pair("skill", "first", "second", "success_count");
        return [];
      };
      const merged = await store.consolidateMemories(async () => [1, 0]);
      const archiving = exec.filter((x) => x.q.includes("superseded_by = type::record($kid)"));
      const archived = archiving.map((x) => `${/UPDATE ((?:memory|reflection|skill):\w+) SET (?:status = 'archived'|active = false)/.exec(x.q)?.[1]} for ${String(x.kid)}`);
      return { merged, archived, archiving };
    };

    // The first duplicate outranks the pass's own row, which outranks the
    // second. The own row is archived, and that is the end of it: until
    // 0.9.4 the second duplicate was then archived in favour of the own row.
    const lost = await run(5);
    expect(lost.archived).toEqual([
      "memory:own for memory:first",
      "memory:bare for memory:third",
      "reflection:own for reflection:first",
      "skill:own for skill:first",
    ]);
    expect(lost.merged).toBe(4);

    // Control: a row that outranks both of its duplicates still has both archived in its favour.
    const won = await run(20);
    expect(won.archived).toEqual([
      "memory:first for memory:own", "memory:second for memory:own",
      "memory:third for memory:bare", "memory:fourth for memory:bare",
      "reflection:first for reflection:own", "reflection:second for reflection:own",
      "skill:first for skill:own", "skill:second for skill:own",
    ]);
    expect(won.merged).toBe(8);

    // Every archiving statement carries the condition that its keeper is
    // current at that moment, and a memory's keeper is touched only if it is.
    for (const x of [...lost.archiving, ...won.archiving]) {
      const keeper = String(x.kid);
      const live = keeper.startsWith("memory:") ? "status = 'active' OR status IS NONE" : "active = true OR active IS NONE";
      expect(x.q, x.q).toContain(`WHERE (${live}) AND count(SELECT id FROM ${keeper} WHERE ${live}) > 0;`);
      if (keeper.startsWith("memory:")) {
        expect(x.q).toContain(`UPDATE ${keeper} SET access_count += 1, importance = math::max([importance, $imp]) WHERE ${live}; UPDATE `);
      }
    }
  });
});

/** A stand-in store for the context assembly: three rows from the vector
 *  search, one skill and one reflection, nothing from any other arm.
 *  `notLive` answers the check. */
function assemblyStore(notLive: (ids: string[]) => Promise<string[]>) {
  const now = new Date().toISOString();
  const hot = (i: number): number[] => Array.from({ length: 6 }, (_, k) => (k === i ? 1 : 0));
  const rows = (): VectorSearchResult[] => [
    { id: "memory:m0", text: "a memory about the harbour crane schedule", table: "memory" },
    { id: "concept:c1", text: "a concept about tidal gauge calibration", table: "concept" },
    { id: "concept:c2", text: "another concept, on ballast water logs", table: "concept" },
  ].map((r, i) => ({ ...r, score: 0.95, timestamp: now, importance: 5, accessCount: 0, embedding: hot(i) }));
  const vectorSearch = vi.fn(async () => rows());
  const asked: string[][] = [];
  const store = {
    isAvailable: () => true,
    getAllCoreMemory: async () => [],
    vectorSearch,
    tagBoostedConcepts: async () => [],
    graphExpand: async () => [],
    queryBatch: async () => [],
    fetchAccessDeltas: async () => new Map(),
    getUtilityCacheEntries: async () => new Map(),
    getReflectionSessionIds: async () => new Set<string>(),
    getPreviousSessionTurns: async () => [],
    getDueMemories: async () => [],
    bumpAccessCounts: async () => {},
    queryFirst: async (q: string) => {
      if (/FROM skill\s/.test(q)) return [{ id: "skill:s1", name: "berth-allocation", description: "how a berth is allocated to a vessel", steps: [], successCount: 1, failureCount: 0, score: 0.9, embedding: hot(3) }];
      if (/FROM reflection\s/.test(q)) return [{ id: "reflection:r1", text: "check the tide table before the crane plan", category: "efficiency", severity: "minor", importance: 7, score: 0.9, embedding: hot(4) }];
      return [];
    },
    notLiveAmong: async (ids: string[]) => { asked.push(ids); return notLive(ids); },
  } as unknown as SurrealStore;
  return { store, vectorSearch, asked };
}
const standInEmbeddings = (vec: number[]): EmbeddingService =>
  ({ isAvailable: () => true, embed: async () => vec, embedBatch: async (xs: string[]) => xs.map(() => vec) }) as unknown as EmbeddingService;
function assemblySession(id: string): SessionState {
  const s = new SessionState(id, id);
  // An intent for which skills are fetched as well.
  s.currentConfig = { intent: "code-debug", skipRetrieval: false } as unknown as SessionState["currentConfig"];
  // One turn of an earlier session: the context takes it under a made-up id. Its timestamp is
  // written so that the made-up id reads like a record id, of a table that does not exist.
  s._cachedPrevTurns = [{ role: "user", text: "an earlier question about mooring lines", timestamp: "20260101T000000Z" }];
  return s;
}
const prompt = (text: string) =>
  [{ role: "user", content: [{ type: "text", text }] }] as unknown as Parameters<typeof graphTransformContext>[0]["messages"];

describe("a context kept in memory between prompts", () => {
  beforeEach(() => clearPrefetchCache());
  const ask = (st: SurrealStore, session: SessionState) =>
    graphTransformContext({ messages: prompt("what is planned at the docks"), session, store: st, embeddings: standInEmbeddings([1, 1, 1, 1, 1, 1]), contextWindow: 200_000 });

  it("is used again while every row in it is still current, and every row in it is asked about", async () => {
    const { store: st, vectorSearch, asked } = assemblyStore(async () => []);
    const session = assemblySession("kept-current");
    const first = await ask(st, session);
    expect(first.stats.mode).toBe("graph");
    expect(first.stats.prefetchHit).toBe(false);
    expect(asked).toHaveLength(0); // nothing was kept yet
    const second = await ask(st, session);
    expect(second.stats.prefetchHit).toBe(true);
    expect(vectorSearch).toHaveBeenCalledTimes(1);
    expect(asked).toHaveLength(1);
    // Every row, skill and reflection, and not the made-up id of the earlier turn, which is in the context all the same.
    expect([...asked[0]].sort()).toEqual(["concept:c1", "concept:c2", "memory:m0", "reflection:r1", "skill:s1"]);
    expect(JSON.stringify(first.messages)).toContain("mooring lines");
    for (const t of ["harbour crane schedule", "how a berth is allocated", "check the tide table"]) {
      expect(JSON.stringify(first.messages), t).toContain(t);
      expect(JSON.stringify(second.messages), t).toContain(t);
    }
  });

  it("is dropped, and the context built again, when one of its rows is no longer current", async () => {
    let gone: string[] = [];
    const { store: st, vectorSearch } = assemblyStore(async () => gone);
    const session = assemblySession("kept-stale");
    await ask(st, session);
    expect(getPrefetchStats().entries).toBe(1);
    gone = ["memory:m0"];
    const second = await ask(st, session);
    expect(second.stats.prefetchHit).toBe(false);
    expect(vectorSearch).toHaveBeenCalledTimes(2);
    // The entry that held the row is gone; the one just built is kept.
    expect(getPrefetchStats().entries).toBe(1);
  });

  it("is not used when the store cannot say, and is still there for a later prompt", async () => {
    let fail = false;
    const { store: st, vectorSearch } = assemblyStore(async () => { if (fail) throw new Error("no answer"); return []; });
    const session = assemblySession("kept-unknown");
    await ask(st, session);
    fail = true;
    const second = await ask(st, session);
    expect(second.stats.prefetchHit).toBe(false);
    expect(vectorSearch).toHaveBeenCalledTimes(2);
    expect(getPrefetchStats().entries).toBe(2);
    fail = false;
    expect((await ask(st, session)).stats.prefetchHit).toBe(true);
    expect(vectorSearch).toHaveBeenCalledTimes(2);
  });
});

let store: SurrealStore | undefined;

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
    console.warn("SurrealDB not available, skipping retrieval-live-rows database tests:", (e as Error).message);
    store = undefined;
    return;
  }
  await store.queryExec(await readFile(SCHEMA, "utf8"));
}, 30_000);

afterAll(async () => {
  if (!store) return;
  try { await store.queryExec(`REMOVE DATABASE ${TEST_DB}`); } catch { /* ok */ }
  try { await store.dispose(); } catch { /* ok */ }
}, 15_000);

function itDb(name: string, fn: () => Promise<void>, timeoutMs = 30_000) {
  it(name, async (ctx) => { if (!store) return ctx.skip(); await fn(); }, timeoutMs);
}
/** A database of its own, for a test that must not see the rows of the others. */
async function withOwnDatabase(fn: (st: SurrealStore) => Promise<void>): Promise<void> {
  const db = `${TEST_DB}_${word()}`;
  const st = new SurrealStore({
    url: URL,
    get httpUrl() { return URL.replace("ws://", "http://").replace("wss://", "https://").replace("/rpc", ""); },
    user: USER, pass: PASS, ns: TEST_NS, db,
  });
  try {
    await st.initialize();
    await st.queryExec(await readFile(SCHEMA, "utf8"));
    await fn(st);
  } finally {
    try { await st.queryExec(`REMOVE DATABASE ${db}`); } catch { /* ok */ }
    try { await st.dispose(); } catch { /* ok */ }
  }
}
/** A 1024-wide vector with a single 1: two of them are the same or at right angles. */
const unit = (k: number): number[] => Array.from({ length: 1024 }, (_, i) => (i === k ? 1 : 0));
/** A vector of length 1 whose cosine with unit(k) is `cos`; the rest of it lies along unit(j). */
const mix = (k: number, j: number, cos: number): number[] =>
  Array.from({ length: 1024 }, (_, i) => (i === k ? cos : i === j ? Math.sqrt(1 - cos * cos) : 0));
/** A word no other row holds: letters only, so the analyzer keeps it whole. */
const word = (): string => "zq" + Array.from({ length: 12 }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");
async function makeIn(st: SurrealStore, table: string, data: Record<string, unknown>): Promise<string> {
  const rows = await st.queryFirst<{ id: unknown }>(`CREATE ${table} CONTENT $data RETURN id`, { data });
  return String(rows[0].id);
}
const make = (table: string, data: Record<string, unknown>): Promise<string> => makeIn(store!, table, data);
const ids = (rows: Array<{ id: unknown }>): string[] => rows.map((r) => String(r.id)).sort();
const DEAD_MEMORIES: Array<[string, Record<string, unknown>]> = [
  ["superseded", { status: "superseded" }],
  ["resolved", { status: "resolved", resolved_at: new Date() }],
  ["archived", { status: "archived", archived_at: new Date(), archive_reason: "forget" }],
];

describe("what comes back from a database", () => {
  itDb("the keyword search returns the active memory and none that is superseded, resolved or archived", async () => {
    const w = word();
    const active = await make("memory", { text: `${w} note that is current`, category: "fact" });
    const dead: string[] = [];
    for (const [label, extra] of DEAD_MEMORIES) dead.push(await make("memory", { text: `${w} note that is ${label}`, category: "fact", ...extra }));
    // All four are in the table and hold the word.
    expect(await store!.queryFirst(`SELECT id FROM memory WHERE string::contains(text, $w)`, { w })).toHaveLength(4);
    const hits = await store!.fulltextSearch(w, { memory: 8 });
    expect(ids(hits)).toEqual([active]);
    for (const d of dead) expect(ids(hits)).not.toContain(d);
  });

  itDb("the keyword search returns the active skill and not the one that is not active", async () => {
    const w = word();
    const active = await make("skill", { name: `${w}-a`, description: `${w} procedure that is current`, body: "the steps of the current procedure" });
    await make("skill", { name: `${w}-b`, description: `${w} procedure that was retired`, body: "the steps of the retired procedure", active: false });
    expect(await store!.queryFirst(`SELECT id FROM skill WHERE string::contains(description, $w)`, { w })).toHaveLength(2);
    expect(ids(await store!.fulltextSearch(w, { skill: 8 }))).toEqual([active]);
  });

  itDb("the causal walk returns the live neighbour, not a superseded or archived one in either direction, and nothing reached only through one; at the second hop the same", async () => {
    const mem = (text: string, extra: Record<string, unknown> = {}) => make("memory", { text, category: "fact", embedding: VEC, ...extra });
    const seed = await mem("the seed");
    const live = await mem("a live cause");
    const superseded = await mem("a superseded support", { status: "superseded" });
    const archived = await mem("an archived contradiction", { status: "archived", archived_at: new Date() });
    const beyond = await mem("live, but only behind the superseded one");
    const second = await mem("live, at the second hop");
    const secondGone = await mem("superseded, at the second hop", { status: "superseded" });
    const secondIn = await mem("live, at the second hop, against the edge");
    const secondInGone = await mem("superseded, at the second hop, against the edge", { status: "superseded" });
    await store!.queryExec(`RELATE ${live}->supports->${second}`);
    await store!.queryExec(`RELATE ${live}->supports->${secondGone}`);
    await store!.queryExec(`RELATE ${secondIn}->contradicts->${live}`);
    await store!.queryExec(`RELATE ${secondInGone}->contradicts->${live}`);
    await store!.queryExec(`RELATE ${seed}->caused_by->${live}`);
    await store!.queryExec(`RELATE ${seed}->supports->${superseded}`);
    await store!.queryExec(`RELATE ${archived}->contradicts->${seed}`);
    await store!.queryExec(`RELATE ${superseded}->caused_by->${beyond}`);
    // The edges are there: read without the predicate, all three neighbours come back.
    const raw = await store!.queryFirst<{ id: unknown }>(
      `SELECT id FROM array::distinct(array::flatten([${seed}->caused_by->memory, ${seed}->supports->memory, ${seed}<-contradicts<-memory]))`,
    );
    expect(ids(raw)).toEqual([live, superseded, archived].sort());
    const hits = await queryCausalContext([seed], VEC, 2, 0.4, store!);
    expect(ids(hits)).toEqual([live, second, secondIn].sort());
    expect(ids(hits)).not.toContain(beyond);
    expect(ids(hits)).not.toContain(secondGone);
    expect(ids(hits)).not.toContain(secondInGone);
    // One hop only: the second-hop row is not reached.
    expect(ids(await queryCausalContext([seed], VEC, 1, 0.4, store!))).toEqual([live]);
  });

  itDb("the graph walk leaves a superseded concept out at the second hop as at the first", async () => {
    const w = word();
    const c = (text: string, extra: Record<string, unknown> = {}) => make("concept", { content: `${w} ${text}`, embedding: VEC, ...extra });
    const seed = await c("the seed");
    const first = await c("a neighbour that is current");
    const firstGone = await c("a neighbour that was superseded", { superseded_at: new Date() });
    const second = await c("current, at the second hop");
    const secondGone = await c("superseded, at the second hop", { superseded_at: new Date() });
    await store!.queryExec(`RELATE ${seed}->related_to->${first}`);
    await store!.queryExec(`RELATE ${seed}->related_to->${firstGone}`);
    await store!.queryExec(`RELATE ${first}->related_to->${second}`);
    await store!.queryExec(`RELATE ${first}->related_to->${secondGone}`);
    // Against the edge at the second hop: the concepts derived from the artifact the seed is derived from.
    const source = await make("artifact", { path: `/tmp/${w}`, type: "file", description: `${w} what the seed is derived from`, embedding: VEC });
    const sibling = await c("current, derived from the same artifact");
    const siblingGone = await c("superseded, derived from the same artifact", { superseded_at: new Date() });
    for (const from of [seed, sibling, siblingGone]) await store!.queryExec(`RELATE ${from}->derived_from->${source}`);
    expect(ids(await store!.graphExpand([seed], VEC, 1))).toEqual([first, source].sort());
    expect(ids(await store!.graphExpand([seed], VEC, 2))).toEqual([first, source, second, sibling].sort());
  });

  itDb("the latest handoff note is the newest one that is active: a newer note that was archived, superseded or resolved is passed over", async () => {
    const pid = `project:${word()}`;
    const note = (text: string, at: string, extra: Record<string, unknown> = {}) =>
      make("memory", { text, category: "handoff", project_id: pid, created_at: new Date(at), ...extra });
    expect(await store!.getLatestHandoff(pid)).toBeNull();
    await note("the first note", "2026-01-01T00:00:00Z");
    await note("the second note", "2026-02-01T00:00:00Z");
    expect((await store!.getLatestHandoff(pid))?.text).toBe("the second note");
    let month = 3;
    for (const [label, extra] of DEAD_MEMORIES) {
      await note(`a later note that is ${label}`, `2026-0${month++}-01T00:00:00Z`, extra);
      expect((await store!.getLatestHandoff(pid))?.text, label).toBe("the second note");
    }
    await note("the newest note", "2026-07-01T00:00:00Z");
    expect((await store!.getLatestHandoff(pid))?.text).toBe("the newest note");
  });

  itDb("a handoff note written again in the words of an older one is a new row and the latest note; in the words of the latest it is that row", async () => {
    const pid = `project:${word()}`;
    const write = (text: string) => store!.createMemory(text, null, 8, "handoff", `s_${word()}`, pid);
    const rows = async () => (await store!.queryFirst<{ n: number }>(`SELECT count() AS n FROM memory WHERE category = "handoff" AND project_id = $pid GROUP ALL`, { pid }))[0]?.n ?? 0;
    const latest = async () => (await store!.getLatestHandoff(pid))?.text;
    const A = `Stopped at step A ${word()}`, B = `Stopped at step B ${word()}`;
    // A note in the same words that belongs to no project, as versions before the project guard wrote them.
    const unscoped = await make("memory", { text: A, category: "handoff" });
    const a1 = await write(A);
    expect(a1).not.toBe(unscoped);
    expect(await latest()).toBe(A);
    // The same words while that note is the latest: the same row, whatever the case.
    expect(await write(A.toUpperCase())).toBe(a1);
    expect(await rows()).toBe(1);
    const b = await write(B);
    expect(await latest()).toBe(B);
    // The words of the older note again: a new row, and the latest note.
    const a2 = await write(A);
    expect([a1, b, unscoped]).not.toContain(a2);
    expect(await rows()).toBe(3);
    expect(await latest()).toBe(A);
    // That note forgotten: the handoff read is back at B, and the same words are a new row, not the archived one.
    await store!.queryExec(`UPDATE ${a2} SET status = 'archived', archived_at = time::now(), archive_reason = 'forget:test'`);
    expect(await latest()).toBe(B);
    const a3 = await write(A);
    expect([a1, a2, b, unscoped]).not.toContain(a3);
    expect(await rows()).toBe(4);
    expect(await latest()).toBe(A);
    // A note without a project (no caller writes one) is compared by its words, as before: the unscoped row again.
    expect(await store!.createMemory(A, null, 8, "handoff", "s9")).toBe(unscoped);
    // Another project's first note in the same words is its own row, and its latest note.
    const other = `project:${word()}`;
    const first = await store!.createMemory(A, null, 8, "handoff", "s9", other);
    expect([a1, a2, a3, b, unscoped]).not.toContain(first);
    expect((await store!.getLatestHandoff(other))?.text).toBe(A);
    expect(await rows()).toBe(4);
    // Any other memory is as before: the same words in the same project are one row, wherever it stands.
    const fact = `the quay crane is out of service ${word()}`;
    const f1 = await store!.createMemory(fact, null, 5, "fact", "s1", pid);
    await store!.createMemory(`something else ${word()}`, null, 5, "fact", "s1", pid);
    expect(await store!.createMemory(fact, null, 5, "fact", "s2", pid)).toBe(f1);
  });

  itDb("what_is_missing lists the live neighbour of a seed as a gap and not the superseded one", async () => {
    const w = word();
    const seed = await make("concept", { content: `${w} the seed concept`, embedding: VEC });
    const live = await make("concept", { content: `${w} a neighbour that is current` });
    const dead = await make("concept", { content: `${w} a neighbour that was superseded`, superseded_at: new Date() });
    const deadSeed = await make("concept", { content: `${w} as close as the seed, and superseded`, embedding: VEC, superseded_at: new Date() });
    await store!.queryExec(`RELATE ${seed}->related_to->${live}`);
    await store!.queryExec(`RELATE ${seed}->broader->${dead}`);
    const state = { store: store!, embeddings: { isAvailable: () => true, embed: async () => VEC } };
    const res = await handleWhatIsMissing(state as unknown as GlobalPluginState, {} as SessionState, { context: `what is known about ${w}` });
    const out = JSON.parse(res.content[0].text) as { seeds: Array<{ id: string }>; gaps: Array<{ id: string }> };
    expect(out.seeds.map((s) => s.id)).toContain(seed);
    expect(out.seeds.map((s) => s.id)).not.toContain(deadSeed);
    expect(out.gaps.map((g) => g.id)).toEqual([live]);
  });

  itDb("the check of rows kept in memory reports the rows that are no longer current, in every table that can mark one, and those that are not there", async () => {
    const w = word();
    const current: string[] = [];
    const gone: string[] = [];
    current.push(await make("memory", { text: `${w} current`, category: "fact" }));
    const noStatus = await make("memory", { text: `${w} without a status`, category: "fact" });
    await store!.queryExec(`UPDATE ${noStatus} SET status = NONE`);
    current.push(noStatus);
    for (const [label, extra] of DEAD_MEMORIES) gone.push(await make("memory", { text: `${w} ${label}`, category: "fact", ...extra }));
    current.push(await make("concept", { content: `${w} current` }));
    gone.push(await make("concept", { content: `${w} superseded`, superseded_at: new Date() }));
    current.push(await make("turn", { session_id: w, role: "user", text: `${w} current` }));
    gone.push(await make("turn", { session_id: w, role: "user", text: `${w} pruned`, pruned_at: new Date() }));
    current.push(await make("skill", { name: `${w}-a`, description: `${w} current`, body: "the steps of the current procedure" }));
    gone.push(await make("skill", { name: `${w}-b`, description: `${w} retired`, body: "the steps of the retired procedure", active: false }));
    current.push(await make("reflection", { session_id: w, text: `${w} current` }));
    gone.push(await make("reflection", { session_id: w, text: `${w} retired`, active: false }));
    current.push(await make("identity_chunk", { agent_id: w, source: "test", chunk_index: 0, text: `${w} current` }));
    gone.push(await make("identity_chunk", { agent_id: w, source: "test", chunk_index: 1, text: `${w} retired`, active: false }));
    // A table with nothing that marks a row: the row only has to be there.
    current.push(await make("artifact", { path: `/tmp/${w}`, type: "file", description: `${w} an artifact` }));
    gone.push("memory:neverexisted", "artifact:neverexisted");
    expect(await store!.queryFirst(`SELECT id FROM memory WHERE string::contains(text, $w)`, { w })).toHaveLength(5);
    const reported = await store!.notLiveAmong([...current, ...gone, "guaranteed:2026-01-01T00:00:00.000Z"]);
    expect([...reported].sort()).toEqual([...gone].sort());
    expect(await store!.notLiveAmong(current)).toEqual([]);
  });

  itDb("a memory superseded or forgotten between two prompts is not served from the context that was kept", async () => {
    await withOwnDatabase(async (st) => {
      clearPrefetchCache();
      const mem = (text: string) => makeIn(st, "memory", { text, category: "fact", importance: 7, embedding: VEC });
      await mem("quillfeather a note that stays");
      const superseded = await mem("quillfeather a note that will be superseded");
      const forgotten = await mem("quillfeather a note that will be forgotten");
      // No word of the skill is in any prompt below: it is in the context as a skill, found by its
      // embedding, and not also as a row of the keyword search.
      const skill = await makeIn(st, "skill", { name: "berth-allocation", description: "berth allocation steps, retired afterwards", body: "moor, then unload", steps: [], embedding: VEC });
      const reflection = await makeIn(st, "reflection", { session_id: "earlier", text: "a quillfeather lesson that will be retired", embedding: VEC });
      const session = assemblySession(`live-${word()}`);
      const ask = async (q: string) => {
        const r = await graphTransformContext({ messages: prompt(q), session, store: st, embeddings: standInEmbeddings(VEC), contextWindow: 200_000 });
        return { text: JSON.stringify(r.messages), kept: r.stats.prefetchHit };
      };
      let r = await ask("what do we know about quillfeather");
      expect(r.kept).toBe(false);
      for (const t of ["note that stays", "will be superseded", "will be forgotten", "mooring lines", "berth allocation steps", "lesson that will be retired"]) expect(r.text, t).toContain(t);
      // Nothing changed: the context that was kept is used, made-up id of the earlier turn and all.
      r = await ask("tell me about quillfeather again");
      expect(r.kept).toBe(true);
      for (const t of ["note that stays", "will be superseded", "will be forgotten"]) expect(r.text, t).toContain(t);
      await st.queryExec(`UPDATE ${superseded} SET status = 'superseded', resolved_at = time::now()`);
      r = await ask("and quillfeather once more");
      expect(r.kept).toBe(false);
      expect(r.text).not.toContain("will be superseded");
      for (const t of ["note that stays", "will be forgotten"]) expect(r.text, t).toContain(t);
      // The context built after the change is kept in its turn.
      r = await ask("quillfeather, a fourth time");
      expect(r.kept).toBe(true);
      expect(r.text).not.toContain("will be superseded");
      // Forgotten, as scripts/forget.mjs does it, from outside this process.
      await st.queryExec(`UPDATE ${forgotten} SET status = 'archived', archived_at = time::now(), archive_reason = 'forget:test'`);
      r = await ask("quillfeather, a fifth time");
      expect(r.kept).toBe(false);
      expect(r.text).not.toContain("will be forgotten");
      expect(r.text).not.toContain("will be superseded");
      expect(r.text).toContain("note that stays");
      // A skill and a reflection of the kept context, each retired in its turn.
      for (const t of ["berth allocation steps", "lesson that will be retired"]) expect(r.text, t).toContain(t);
      await st.queryExec(`UPDATE ${skill} SET active = false`);
      r = await ask("quillfeather, a sixth time");
      expect(r.kept).toBe(false);
      expect(r.text).not.toContain("berth allocation steps");
      expect(r.text).toContain("lesson that will be retired");
      await st.queryExec(`UPDATE ${reflection} SET active = false`);
      r = await ask("quillfeather, a seventh time");
      expect(r.kept).toBe(false);
      expect(r.text).not.toContain("lesson that will be retired");
      r = await ask("quillfeather, an eighth time");
      expect(r.kept).toBe(true);
      expect(r.text).toContain("note that stays");
      clearPrefetchCache();
    });
  }, 90_000);

  itDb("consolidation keeps a current memory whose duplicate was forgotten, and leaves two similar handoff notes as they are", async () => {
    await withOwnDatabase(async (st) => {
      const mem = (data: Record<string, unknown>) => makeIn(st, "memory", data);
      const row = async (id: string) =>
        (await st.queryFirst<{ status?: string; archive_reason?: string; superseded_by?: unknown; n?: number }>(
          `SELECT status, archive_reason, superseded_by, array::len(embedding ?? []) AS n FROM ${id}`,
        ))[0];
      // Control: of two current duplicates one is archived. Consolidation ran, and merges.
      const c1 = await mem({ text: "control one", category: "fact", importance: 9, embedding: unit(1), created_at: new Date("2020-01-01") });
      const c2 = await mem({ text: "control two", category: "fact", importance: 5, embedding: unit(1), created_at: new Date("2020-01-02") });
      // A forgotten memory that outranks its current duplicate, and is older: the pass starts from it.
      const forgotten = await mem({ text: "forgotten", category: "fact", importance: 9, embedding: unit(2), status: "archived", archived_at: new Date(), archive_reason: "forget:test", created_at: new Date("2020-02-01") });
      const current = await mem({ text: "its current duplicate", category: "fact", importance: 5, embedding: unit(2), created_at: new Date("2020-02-02") });
      // Two handoff notes of one project that say nearly the same.
      const pid = `project:${word()}`;
      const older = await mem({ text: "handoff, the older note", category: "handoff", importance: 8, embedding: unit(3), project_id: pid, created_at: new Date("2020-03-01") });
      const newer = await mem({ text: "handoff, the newer note", category: "handoff", importance: 8, embedding: unit(3), project_id: pid, created_at: new Date("2020-03-02") });
      // Second pass (rows without an embedding). Control: a current one archives its current duplicate.
      const p2 = await mem({ text: "second pass, current, no embedding", category: "preference", importance: 9 });
      const p2twin = await mem({ text: "second pass, its duplicate", category: "preference", importance: 5, embedding: unit(4) });
      // A forgotten one without an embedding that outranks a current duplicate.
      const p2forgotten = await mem({ text: "second pass, forgotten, no embedding", category: "decision", importance: 9, status: "archived", archived_at: new Date(), archive_reason: "forget:test" });
      const p2current = await mem({ text: "second pass, its current duplicate", category: "decision", importance: 5, embedding: unit(5) });
      // A handoff note without an embedding next to a similar one that has it.
      const p2note = await mem({ text: "second pass, a handoff note, no embedding", category: "handoff", importance: 9, project_id: pid, created_at: new Date("2020-03-03") });
      for (let i = 0; i < 4; i++) await mem({ text: `filler ${i}`, category: "general", embedding: unit(100 + i) });

      const merged = await st.consolidateMemories(async (text) =>
        text.startsWith("second pass, current") ? unit(4) : text.startsWith("second pass, forgotten") ? unit(5) : text.includes("handoff note") ? unit(3) : unit(900));

      // The two controls, and nothing else.
      expect(merged).toBe(2);
      expect((await row(c1)).status).toBe("active");
      expect(await row(c2)).toMatchObject({ status: "archived", archive_reason: "dedup_consolidate_pass1" });
      expect((await row(p2)).status).toBe("active");
      expect(await row(p2twin)).toMatchObject({ status: "archived", archive_reason: "dedup_consolidate_pass2" });
      // The current duplicate of a forgotten memory is still current, in both passes.
      expect((await row(current)).status).toBe("active");
      expect(await row(forgotten)).toMatchObject({ status: "archived", archive_reason: "forget:test" });
      expect((await row(p2current)).status).toBe("active");
      // The forgotten row got its embedding all the same.
      expect((await row(p2forgotten)).n).toBe(1024);
      // No handoff note was archived, and the newest one is the one shown.
      for (const id of [older, newer, p2note]) expect((await row(id)).status, id).toBe("active");
      expect((await row(p2note)).n).toBe(1024);
      expect((await st.getLatestHandoff(pid))?.text).toBe("second pass, a handoff note, no embedding");
    });
  }, 90_000);

  // Found by the validation of the whole change, and reproduced there for
  // memories: three near duplicates, the pass starting from the one in the
  // middle by rank. It was archived in favour of the better one, and the
  // lesser one was then archived in favour of it. The same loop is in all
  // four passes.
  itDb("consolidation archives nothing in favour of a row it has just archived, in any of its four passes", async () => {
    await withOwnDatabase(async (st) => {
      const state = async (id: string) => {
        const r = (await st.queryFirst<{ status?: string; active?: boolean; superseded_by?: unknown; archive_reason?: string }>(
          `SELECT status, active, superseded_by, archive_reason FROM ${id}`))[0];
        const current = id.startsWith("memory:") ? (r.status ?? "active") === "active" : r.active !== false;
        return current ? "current" : `archived for ${String(r.superseded_by)} (${r.archive_reason})`;
      };
      // `own` is the oldest of its three, so its pass starts from it. `better`
      // is the nearer and outranks it; `lesser` is ranked below it. The two
      // are not near enough to each other to be duplicates themselves.
      const trio = async (table: string, k: number, nearer: number, farther: number, row: (rank: number) => Record<string, unknown>) => {
        const own = await makeIn(st, table, { ...row(5), embedding: unit(k), created_at: new Date("2020-01-01") });
        const better = await makeIn(st, table, { ...row(9), embedding: mix(k, 500 + k, nearer), created_at: new Date("2020-01-02") });
        const lesser = await makeIn(st, table, { ...row(1), embedding: mix(k, 600 + k, farther), created_at: new Date("2020-01-03") });
        return { own, better, lesser };
      };
      const p1 = await trio("memory", 1, 0.95, 0.9, (rank) => ({ text: `first pass ${rank}`, category: "fact", importance: rank }));
      // The second pass starts from a memory that has no embedding yet.
      const p2own = await makeIn(st, "memory", { text: "second pass, no embedding yet", category: "preference", importance: 5 });
      const p2better = await makeIn(st, "memory", { text: "second pass 9", category: "preference", importance: 9, embedding: mix(2, 502, 0.95) });
      const p2lesser = await makeIn(st, "memory", { text: "second pass 1", category: "preference", importance: 1, embedding: mix(2, 602, 0.9) });
      const p3 = await trio("reflection", 3, 0.95, 0.9, (rank) => ({ session_id: "s", text: `reflection ${rank}`, importance: rank }));
      // Skills count as duplicates from 0.80.
      const p4 = await trio("skill", 4, 0.9, 0.85, (rank) => ({ name: `skill-${rank}`, description: `skill ${rank}`, body: "steps", success_count: rank }));
      for (let i = 0; i < 6; i++) await makeIn(st, "memory", { text: `filler ${i}`, category: "general", embedding: unit(100 + i) });

      const merged = await st.consolidateMemories(async (text) => (text.startsWith("second pass, no embedding") ? unit(2) : unit(900)));

      expect(merged).toBe(4);
      for (const [name, t, reason] of [
        ["memory, first pass", p1, "dedup_consolidate_pass1"],
        ["memory, second pass", { own: p2own, better: p2better, lesser: p2lesser }, "dedup_consolidate_pass2"],
        ["reflection", p3, "dedup_consolidate_pass3_reflection"],
        ["skill", p4, "dedup_consolidate_pass4_skill"],
      ] as const) {
        expect([await state(t.own), await state(t.better), await state(t.lesser)], name).toEqual([`archived for ${t.better} (${reason})`, "current", "current"]);
      }
    });
  }, 90_000);

  // A tool call is not held up by the weekly job: the row a pass read as
  // current can be superseded, forgotten or retired before the pass archives
  // its duplicate in its favour.
  itDb("consolidation archives no duplicate in favour of a row that stopped being current after the pass read it, in any of its four passes", async () => {
    await withOwnDatabase(async (st) => {
      const twin = async (table: string, k: number, row: (rank: number) => Record<string, unknown>) => ({
        keeper: await makeIn(st, table, { ...row(9), embedding: unit(k), created_at: new Date("2020-01-01") }),
        duplicate: await makeIn(st, table, { ...row(1), embedding: unit(k), created_at: new Date("2020-01-02") }),
      });
      const p1 = await twin("memory", 11, (rank) => ({ text: `first pass ${rank}`, category: "fact", importance: rank, access_count: 0 }));
      const p2 = {
        keeper: await makeIn(st, "memory", { text: "second pass, no embedding yet", category: "preference", importance: 9, access_count: 0 }),
        duplicate: await makeIn(st, "memory", { text: "second pass 1", category: "preference", importance: 1, embedding: unit(12) }),
      };
      const p3 = await twin("reflection", 13, (rank) => ({ session_id: "s", text: `reflection ${rank}`, importance: rank }));
      const p4 = await twin("skill", 14, (rank) => ({ name: `skill-${rank}`, description: `skill ${rank}`, body: "steps", success_count: rank }));
      for (let i = 0; i < 8; i++) await makeIn(st, "memory", { text: `filler ${i}`, category: "general", embedding: unit(100 + i) });

      // What a tool call does to each keeper, right after the pass has read that keeper's duplicates.
      const retire: Record<string, string> = {
        [p1.keeper]: `UPDATE ${p1.keeper} SET status = 'superseded'`,
        [p2.keeper]: `UPDATE ${p2.keeper} SET status = 'archived', archived_at = time::now(), archive_reason = 'forget:test'`,
        [p3.keeper]: `UPDATE ${p3.keeper} SET active = false`,
        [p4.keeper]: `UPDATE ${p4.keeper} SET active = false`,
      };
      const retired: string[] = [];
      const real = st.queryFirst.bind(st);
      (st as unknown as { queryFirst: unknown }).queryFirst = async (q: string, b?: Record<string, unknown>) => {
        const rows = await real(q, b);
        if (q.includes("<|48,96|>")) {
          const own = String(b?.mid ?? b?.rid ?? b?.sid);
          if (retire[own] && !retired.includes(own)) { retired.push(own); await st.queryExec(retire[own]); }
        }
        return rows;
      };
      await st.consolidateMemories(async (text) => (text.startsWith("second pass, no embedding") ? unit(12) : unit(900)));
      (st as unknown as { queryFirst: unknown }).queryFirst = real;

      // The control of this test: each keeper was read by its pass and then retired.
      expect(retired.sort()).toEqual([p1.keeper, p2.keeper, p3.keeper, p4.keeper].sort());
      for (const [name, t] of [["memory, first pass", p1], ["memory, second pass", p2], ["reflection", p3], ["skill", p4]] as const) {
        const d = (await st.queryFirst<{ status?: string; active?: boolean; superseded_by?: unknown }>(`SELECT status, active, superseded_by FROM ${t.duplicate}`))[0];
        expect({ current: t.duplicate.startsWith("memory:") ? (d.status ?? "active") === "active" : d.active !== false, superseded_by: d.superseded_by ?? null }, name)
          .toEqual({ current: true, superseded_by: null });
      }
      // A memory that is no longer current is not counted as used once more either.
      for (const id of [p1.keeper, p2.keeper]) {
        expect((await st.queryFirst<{ access_count?: number }>(`SELECT access_count FROM ${id}`))[0].access_count, id).toBe(0);
      }
    });
  }, 90_000);

  itDb("cluster_scan groups two results by the current concepts they share, and not by superseded ones", async () => {
    await withOwnDatabase(async (st) => {
      const mem = (text: string) => makeIn(st, "memory", { text, category: "fact", embedding: VEC });
      const concept = (content: string, extra: Record<string, unknown> = {}) => makeIn(st, "concept", { content, ...extra });
      const alpha = [await mem("alpha one"), await mem("alpha two")];
      const beta = [await mem("beta one"), await mem("beta two")];
      const live = [await concept("a current concept"), await concept("another current concept")];
      const gone = [await concept("a superseded concept", { superseded_at: new Date() }), await concept("another superseded concept", { superseded_at: new Date() })];
      for (const m of alpha) for (const c of live) await st.queryExec(`RELATE ${m}->about_concept->${c}`);
      for (const m of beta) for (const c of gone) await st.queryExec(`RELATE ${m}->about_concept->${c}`);
      const state = { store: st, embeddings: { isAvailable: () => true, embed: async () => VEC } };
      const res = await handleClusterScan(state as unknown as GlobalPluginState, { sessionId: "s" } as SessionState, { query: "anything" });
      const out = JSON.parse(res.content[0].text) as { clusters: Array<{ label: string; concept_anchors: string[]; members: Array<{ preview: string }> }> };
      const of = (text: string) => out.clusters.find((c) => c.members.some((m) => m.preview === text));
      expect(of("alpha one")).toBeDefined();
      expect(of("alpha one")).toBe(of("alpha two"));
      expect(of("alpha one")!.label).toBe("2 items sharing 2 concepts");
      expect([...of("alpha one")!.concept_anchors].sort()).toEqual([...live].sort());
      // The two that share only superseded concepts are not grouped.
      expect(of("beta one")!.label).toBe("2 ungrouped");
      expect(of("beta two")!.label).toBe("2 ungrouped");
      const anchors = out.clusters.flatMap((c) => c.concept_anchors);
      for (const g of gone) expect(anchors).not.toContain(g);
    });
  }, 90_000);

  itDb("cluster_scan's neighbours of a result leave a superseded concept out on each of the six edges it follows", async () => {
    const w = word();
    const concept = (label: string, extra: Record<string, unknown> = {}) => make("concept", { content: `${w} ${label}`, ...extra });
    // One result of the kind each edge starts from.
    const sources: Array<[edge: string, from: string]> = [
      ["mentions", await make("turn", { session_id: w, role: "user", text: `${w} a turn` })],
      ["about_concept", await make("memory", { text: `${w} a memory`, category: "fact" })],
      ["artifact_mentions", await make("artifact", { path: `/tmp/${w}-n`, type: "file", description: `${w} an artifact` })],
      ["broader", await concept("a concept with a broader one")],
      ["narrower", await concept("a concept with a narrower one")],
      ["related_to", await concept("a concept with a related one")],
    ];
    const expected: Record<string, string[]> = {};
    for (const [edge, from] of sources) {
      const live = await concept(`current, by ${edge}`);
      const gone = await concept(`superseded, by ${edge}`, { superseded_at: new Date() });
      await store!.queryExec(`RELATE ${from}->${edge}->${live}`);
      await store!.queryExec(`RELATE ${from}->${edge}->${gone}`);
      expect(await store!.queryFirst(`SELECT id FROM ${edge} WHERE in = ${from}`), edge).toHaveLength(2);
      expected[from] = [live];
    }
    // A result whose only neighbour is superseded has none.
    const lone = await make("memory", { text: `${w} a memory with a superseded concept only`, category: "fact" });
    await store!.queryExec(`RELATE ${lone}->about_concept->${await concept("superseded, the only one", { superseded_at: new Date() })}`);
    const got = await fetchNeighborConcepts({ store: store! } as unknown as GlobalPluginState, [...sources.map(([, from]) => from), lone]);
    expect(Object.fromEntries(got)).toEqual(expected);
  });

  itDb("soul_generate is not given a reflection that is no longer active", async () => {
    const w = word();
    await make("reflection", { session_id: w, text: `${w} a reflection that is current` });
    await make("reflection", { session_id: w, text: `${w} a reflection that was retired`, active: false });
    expect(await store!.queryFirst(`SELECT id FROM reflection WHERE string::contains(text, $w)`, { w })).toHaveLength(2);
    const [reflections] = await readSoulGenerateInputs(store!);
    expect(reflections.map((r) => r.text).filter((t) => t.includes(w))).toEqual([`${w} a reflection that is current`]);
  });
});
