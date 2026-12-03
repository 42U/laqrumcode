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
 * The first block needs no database: it reads the statements that are sent.
 * The second runs against a real SurrealDB (skipped when none is reachable).
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { readFile } from "node:fs/promises";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { SurrealStore, LIVE_NODE_WHERE } from "../src/engine/surreal.js";
import { queryCausalContext } from "../src/engine/causal.js";
import { handleWhatIsMissing } from "../src/tools/what-is-missing.js";
import type { GlobalPluginState, SessionState } from "../src/engine/state.js";

const URL = process.env.SURREAL_URL ?? "ws://127.0.0.1:8000/rpc";
const USER = process.env.SURREAL_USER ?? "root";
const PASS = process.env.SURREAL_PASS ?? "root";
const TEST_NS = "laqrum_test";
const TEST_DB = `live_rows_test_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
const SCHEMA = join(resolve(dirname(fileURLToPath(import.meta.url)), ".."), "src", "engine", "schema.surql");

const MEMORY_LIVE = "(status = 'active' OR status IS NONE)";
const SKILL_LIVE = "(active = NONE OR active = true)";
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
  it("the keyword search asks every table for live rows only, between the match and the ordering", async () => {
    const { store, sent } = offline();
    await store.fulltextSearch("alpha beta", { concept: 3, turn: 3, memory: 3, artifact: 3, skill: 3 });
    expect(sent.sql).toHaveLength(5);
    const match = "WHERE (text @1@ $t0 OR text @2@ $t1)";
    expect(from(sent, "memory")).toContain(`${match} AND ${MEMORY_LIVE} ORDER BY score DESC LIMIT 3`);
    expect(from(sent, "skill")).toContain(`WHERE (description @1@ $t0 OR description @2@ $t1) AND ${SKILL_LIVE} AND forked_from_seed IS NONE ORDER BY score DESC LIMIT 3`);
    expect(from(sent, "concept")).toContain("AND superseded_at IS NONE ORDER BY score DESC LIMIT 3");
    expect(from(sent, "turn")).toContain("AND pruned_at IS NONE ORDER BY score DESC LIMIT 3");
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

  it("the predicate of an edge walk leaves out every kind of row that is no longer current, and no row for a field it does not have", () => {
    expect(LIVE_NODE_WHERE).toBe(
      "WHERE superseded_at IS NONE AND pruned_at IS NONE AND archived_at IS NONE AND (active = true OR active IS NONE) AND (status IS NONE OR status = 'active')",
    );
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

  it("what_is_missing reads a neighbour only if it is not superseded", async () => {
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
    expect(sql[2]).toBe("SELECT id, content FROM concept:n1 WHERE superseded_at IS NONE");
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

function itDb(name: string, fn: () => Promise<void>) {
  it(name, async (ctx) => { if (!store) return ctx.skip(); await fn(); }, 30_000);
}
/** A word no other row holds: letters only, so the analyzer keeps it whole. */
const word = (): string => "zq" + Array.from({ length: 12 }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");
async function make(table: string, data: Record<string, unknown>): Promise<string> {
  const rows = await store!.queryFirst<{ id: unknown }>(`CREATE ${table} CONTENT $data RETURN id`, { data });
  return String(rows[0].id);
}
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

  itDb("the causal walk returns the live neighbour, not a superseded or archived one in either direction, and nothing reached only through one", async () => {
    const mem = (text: string, extra: Record<string, unknown> = {}) => make("memory", { text, category: "fact", embedding: VEC, ...extra });
    const seed = await mem("the seed");
    const live = await mem("a live cause");
    const superseded = await mem("a superseded support", { status: "superseded" });
    const archived = await mem("an archived contradiction", { status: "archived", archived_at: new Date() });
    const beyond = await mem("live, but only behind the superseded one");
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
    expect(ids(hits)).toEqual([live]);
    expect(ids(hits)).not.toContain(beyond);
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

  itDb("what_is_missing lists the live neighbour of a seed as a gap and not the superseded one", async () => {
    const w = word();
    const seed = await make("concept", { content: `${w} the seed concept`, embedding: VEC });
    const live = await make("concept", { content: `${w} a neighbour that is current` });
    const dead = await make("concept", { content: `${w} a neighbour that was superseded`, superseded_at: new Date() });
    await store!.queryExec(`RELATE ${seed}->related_to->${live}`);
    await store!.queryExec(`RELATE ${seed}->broader->${dead}`);
    const state = { store: store!, embeddings: { isAvailable: () => true, embed: async () => VEC } };
    const res = await handleWhatIsMissing(state as unknown as GlobalPluginState, {} as SessionState, { context: `what is known about ${w}` });
    const out = JSON.parse(res.content[0].text) as { seeds: Array<{ id: string }>; gaps: Array<{ id: string }> };
    expect(out.seeds.map((s) => s.id)).toContain(seed);
    expect(out.gaps.map((g) => g.id)).toEqual([live]);
  });
});
