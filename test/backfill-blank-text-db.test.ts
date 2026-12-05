/**
 * Embedding backfills skip blank text (review 2026-12, finding 9), against a
 * real SurrealDB (ns=laqrum_test, fresh database, removed afterwards; skips
 * cleanly when unreachable).
 *
 * embed() rejects blank input (a zero-norm vector), and the selectors used to
 * match `text != ""` — so a whitespace-only row was selected, failed, and was
 * selected again on every tick, forever, keeping the backlog count above
 * zero. The selectors now require text that is non-empty after trimming
 * (maintenance.nonBlank), and must not error on NONE / NULL / non-string.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { readFile } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { SurrealStore } from "../src/engine/surreal.js";
import { runEmbeddingBackfills, nonBlank } from "../src/engine/maintenance.js";
import type { GlobalPluginState } from "../src/engine/state.js";

const URL = process.env.SURREAL_URL ?? "ws://127.0.0.1:8000/rpc";
const USER = process.env.SURREAL_USER ?? "root";
const PASS = process.env.SURREAL_PASS ?? "root";
const TEST_DB = `blankbf_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
const SCHEMA = resolve(dirname(fileURLToPath(import.meta.url)), "..", "src", "engine", "schema.surql");
const VEC = Array.from({ length: 1024 }, (_, i) => ((i % 5) + 1) / 100);
const BLANKS = ["   ", "\n\t ", " \r\n "];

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
    console.warn("SurrealDB not available, skipping backfill-blank-text tests:", (e as Error).message);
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

describe("embedding backfills and blank text", () => {
  it("nonBlank() selects only text that is non-empty after trimming and never errors on NONE / NULL / numbers", async (ctx) => {
    if (!store) return ctx.skip();
    const rows = await store.queryFirst<{ x: number }>(
      `SELECT x FROM [{x:1, t:'  '}, {x:2, t:''}, {x:3, t:'a'}, {x:4, t:' \\n\\t '}, {x:5}, {x:6, t: NULL}, {x:7, t:' b '}] WHERE ${nonBlank("t")} ORDER BY x`,
    );
    expect(rows.map((r) => r.x)).toEqual([3, 7]);
  });

  it("whitespace-only rows are never selected, never passed to embed(), and not counted as backlog; real rows are embedded", async (ctx) => {
    if (!store) return ctx.skip();
    const s = store;
    const real: Record<string, string> = {};
    const mk = async (table: string, field: string, extra: Record<string, unknown>) => {
      for (const b of BLANKS) await s.queryExec(`CREATE ${table} CONTENT $d`, { d: { ...extra, [field]: b } });
      const r = await s.queryFirst<{ id: unknown }>(`CREATE ${table} CONTENT $d RETURN id`, { d: { ...extra, [field]: `real ${table} text` } });
      real[table] = String(r[0].id);
    };
    await mk("turn", "text", { session_id: "s", role: "user" });
    await mk("memory", "text", { importance: 3, category: "fact" });
    await mk("concept", "content", {});
    await mk("reflection", "text", { session_id: "s", category: "efficiency", severity: "minor", importance: 5 });
    await mk("monologue", "content", { session_id: "s", category: "insight" });
    await mk("turn_archive", "text", { session_id: "s", role: "user" });

    const embedded: string[] = [];
    const attempts: string[] = [];
    const state = {
      store: s,
      embeddings: {
        isAvailable: () => true,
        embed: async (t: string) => {
          attempts.push(t);
          if (!t.trim()) throw new Error("blank input reached embed()");
          embedded.push(t);
          return VEC;
        },
      },
    } as unknown as GlobalPluginState;

    // Two full passes: blank rows must not be retried by the second.
    await runEmbeddingBackfills(state);
    const afterFirst = embedded.length;
    await runEmbeddingBackfills(state);
    expect(embedded.length).toBe(afterFirst);
    expect(attempts.filter((t) => !t.trim())).toEqual([]);
    for (const [table, id] of Object.entries(real)) {
      const r = await s.queryFirst<{ none: boolean }>(`SELECT (embedding IS NONE) AS none FROM ${id}`);
      expect(r[0].none, `${table}: the real row was not embedded`).toBe(false);
    }
    // The backlog the adaptive sizer sees for each table is zero (blank rows excluded).
    for (const [table, field] of [["turn", "text"], ["memory", "text"], ["concept", "content"], ["reflection", "text"], ["monologue", "content"], ["turn_archive", "text"]]) {
      const n = await s.queryFirst<{ n: number }>(
        `SELECT count() AS n FROM ${table} WHERE (embedding IS NONE OR array::len(embedding) = 0) AND ${nonBlank(field)} GROUP ALL`,
      );
      expect(n[0]?.n ?? 0, table).toBe(0);
    }
  }, 60_000);
});
