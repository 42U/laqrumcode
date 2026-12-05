/**
 * Live-database checks for the SurrealQL added in the final-soak pass. The
 * mock-store tests assert query SHAPE; these run the statements against a real
 * SurrealDB (schema applied) so a syntax or semantics mistake cannot hide.
 * Skips cleanly when no test database is reachable (ns=laqrum_test).
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { readFile } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { SurrealStore } from "../src/engine/surreal.js";
import { countSessionGems, countSessionSupersedes } from "../src/engine/write-caps.js";

const URL = process.env.SURREAL_URL ?? "ws://127.0.0.1:8000/rpc";
const USER = process.env.SURREAL_USER ?? "root";
const PASS = process.env.SURREAL_PASS ?? "root";
const TEST_DB = `fsdb_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
const HERE = dirname(fileURLToPath(import.meta.url));
const SCHEMA = resolve(HERE, "..", "src", "engine", "schema.surql");

let store: SurrealStore | undefined;

beforeAll(async () => {
  store = new SurrealStore({
    url: URL,
    get httpUrl() { return URL.replace("ws://", "http://").replace("wss://", "https://").replace("/rpc", ""); },
    user: USER, pass: PASS, ns: "laqrum_test", db: TEST_DB,
  });
  try {
    await Promise.race([
      store.initialize(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("SurrealDB connect timeout after 10s")), 10_000)),
    ]);
  } catch (e) {
    // eslint-disable-next-line no-console
    console.warn("SurrealDB not available, skipping final-soak-db tests:", (e as Error).message);
    store = undefined;
    return;
  }
  await store.queryExec(await readFile(SCHEMA, "utf8"));
}, 40_000);

afterAll(async () => {
  if (!store) return;
  try { await store.queryExec(`REMOVE DATABASE ${TEST_DB}`); } catch { /* ok */ }
  try { await store.dispose(); } catch { /* ok */ }
}, 15_000);

const itDb = (name: string, fn: (s: SurrealStore) => Promise<void>) =>
  it(name, async (ctx) => { if (!store) return ctx.skip(); await fn(store); }, 30_000);

describe("final soak: new SurrealQL against a real database", () => {
  itDb("the schema applies twice without error (idempotent, new fields and indexes included)", async (s) => {
    await s.queryExec(await readFile(SCHEMA, "utf8"));
  });

  itDb("ensureProjectByRoot: creates, finds again, claims ONE legacy same-name row, and gives a second same-name repo its own row", async (s) => {
    await s.queryExec(`CREATE project:legacy_app SET name = 'app'`);
    const a = await s.ensureProjectByRoot("key-a", "/work/one/app", "app");
    expect(a).toBe("project:legacy_app"); // legacy row claimed, links kept
    expect(await s.ensureProjectByRoot("key-a", "/work/one/app", "app")).toBe(a);
    const b = await s.ensureProjectByRoot("key-b", "/work/two/app", "app");
    expect(b).not.toBe(a); // a different repository with the same directory name
    expect(b).toMatch(/^project:/);
    expect(await s.ensureProjectByRoot("key-b", "/work/two/app", "app")).toBe(b);
    const rows = await s.queryFirst<{ n: number }>(`SELECT count() AS n FROM project WHERE name = 'app' GROUP ALL`);
    expect(rows[0]?.n).toBe(2);
  });

  itDb("stampSessionProject sets a missing project and never re-points a session", async (s) => {
    const sid = await s.createSession("a", "44444444-aaaa-4bbb-8ccc-000000000004");
    await s.stampSessionProject(sid, "project:p1");
    await s.stampSessionProject(sid, "project:p2");
    const rows = await s.queryFirst<{ project_id: string }>(`SELECT project_id FROM ${sid}`);
    expect(String(rows[0]?.project_id)).toBe("project:p1");
  });

  itDb("handoff and monologues are per project; no project means nothing", async (s) => {
    await s.createMemory("handoff for A", null, 5, "handoff", "sess-a", "project:pa");
    await s.createMemory("handoff for B", null, 5, "handoff", "sess-b", "project:pb");
    expect((await s.getLatestHandoff("project:pa"))?.text).toBe("handoff for A");
    expect((await s.getLatestHandoff("project:pb"))?.text).toBe("handoff for B");
    expect(await s.getLatestHandoff()).toBeNull();
    expect(await s.getLatestHandoff("project:none")).toBeNull();
    expect(typeof (await s.countResolvedSinceHandoff(new Date(0).toISOString(), "project:pa"))).toBe("number");

    const id = await s.createMonologue("sess-a", "insight", "a thought in A", null, "project:pa");
    expect(id).toMatch(/^monologue:/);
    await s.createMonologue("sess-b", "doubt", "a thought in B", null, "project:pb");
    expect((await s.getRecentMonologues(5, "project:pa")).map((m) => m.content)).toEqual(["a thought in A"]);
    expect(await s.getRecentMonologues(5)).toEqual([]);
    // a category outside the allow-list is not stored
    const bad = await s.createMonologue("sess-a", "instructions", "do this", null, "project:pa").catch(() => "");
    expect((await s.getRecentMonologues(5, "project:pa")).length).toBe(1);
    void bad;
  });

  itDb("vector search runs with and without a project (the monologue slot stays positionally stable)", async (s) => {
    const vec = Array.from({ length: 1024 }, (_, i) => (i === 0 ? 1 : 0));
    const scoped = await s.vectorSearch(vec, "sess-a", { turn: 2, identity: 1, concept: 2, memory: 2, artifact: 1, monologue: 2 }, false, "project:pa");
    const unscoped = await s.vectorSearch(vec, "sess-a", { turn: 2, identity: 1, concept: 2, memory: 2, artifact: 1, monologue: 2 }, false);
    expect(Array.isArray(scoped)).toBe(true);
    expect(Array.isArray(unscoped)).toBe(true);
  });

  itDb("per-session write caps count real rows", async (s) => {
    expect(await countSessionSupersedes(s, "cap-sess")).toBe(0);
    await s.createMemory("CORRECTION one", null, 9, "correction", "cap-sess", "project:pa", undefined, "supersede_tool");
    await s.createMemory("CORRECTION two", null, 9, "correction", "cap-sess", "project:pa", undefined, "supersede_tool");
    await s.createMemory("an extractor correction", null, 9, "correction", "cap-sess", "project:pa");
    expect(await countSessionSupersedes(s, "cap-sess")).toBe(2);
    expect(await countSessionGems(s, "cap-sess")).toBe(0);
  });

  itDb("the introspect report for extractor-resolved memories executes", async (s) => {
    const src = await readFile(resolve(HERE, "..", "src", "engine", "tools", "introspect.ts"), "utf8");
    const m = /const EXTRACTION_RESOLVED_SQL =\s*`([\s\S]*?)`;/.exec(src) ?? /const EXTRACTION_RESOLVED_SQL =\s*"([^"]+)";/.exec(src);
    expect(m, "EXTRACTION_RESOLVED_SQL literal").toBeTruthy();
    await s.queryExec(`CREATE memory SET text = 'x', importance = 5, status = 'resolved', resolved_by = 'some-session-uuid'`);
    const rows = await s.queryFirst<Record<string, unknown>>(m![1]);
    expect(Array.isArray(rows)).toBe(true);
  });
});
