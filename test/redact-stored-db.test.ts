/**
 * DB-gated: the one-time redactStoredSecrets_v1 job and the store backstops,
 * run against a real SurrealDB with the real schema (ns=laqrum_test, a fresh
 * database per run, removed afterwards). Skips cleanly when no test database
 * is reachable.
 *
 * Seeds rows holding a secret canary in every table the job covers, runs the
 * job with a tiny batch size (so the id cursor pages several times), and
 * checks: redacted text, embedding NONE, untouched clean rows, the marker row
 * with counts only, the embedding_cache entries of the old text purged, a
 * second run is a no-op, an interrupted run resumes from its saved cursor, and
 * the existing backfills re-embed the rows from the redacted text.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { readFile } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

vi.mock("../src/engine/redact.js", async (importActual) => {
  const actual = await importActual<typeof import("../src/engine/redact.js")>();
  return {
    ...actual,
    loadPrivacyConfig: () => ({ redactPatterns: [...actual.SECRET_PATTERNS], ignorePaths: [], ignoreProjects: [] }),
  };
});

import { SurrealStore } from "../src/engine/surreal.js";
import { redactStoredSecretsV1, redactStoredSecretsDone, REDACT_STORED_JOB, REDACT_STORED_TABLES, REDACT_STORED_STATE_ID, MAX_ROW_ATTEMPTS } from "../src/engine/redact-stored.js";
import { handleMemoryHealth } from "../src/tools/memory-health.js";
import type { SessionState } from "../src/engine/state.js";
import { runEmbeddingBackfills } from "../src/engine/maintenance.js";
import { REDACTION_PLACEHOLDER, SECRET_PATTERNS, redactSecrets } from "../src/engine/redact.js";
import type { GlobalPluginState } from "../src/engine/state.js";

const URL = process.env.SURREAL_URL ?? "ws://127.0.0.1:8000/rpc";
const USER = process.env.SURREAL_USER ?? "root";
const PASS = process.env.SURREAL_PASS ?? "root";
const STAMP = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
const DB_MAIN = `redact_${STAMP}`;
const DB_RESUME = `redact_resume_${STAMP}`;
const DB_PARTIAL = `redact_partial_${STAMP}`;
const HERE = dirname(fileURLToPath(import.meta.url));
const SCHEMA = resolve(HERE, "..", "src", "engine", "schema.surql");

const CANARY = "ghp_" + "Y".repeat(36);
const TAIL = "Y".repeat(20);
const VEC = Array.from({ length: 1024 }, (_, i) => ((i % 7) + 1) / 100);
const sha = (t: string) => createHash("sha256").update(t).digest("hex");

const stores: Record<string, SurrealStore | undefined> = {};

async function open(db: string): Promise<SurrealStore | undefined> {
  const store = new SurrealStore({
    url: URL,
    get httpUrl() { return URL.replace("ws://", "http://").replace("wss://", "https://").replace("/rpc", ""); },
    user: USER, pass: PASS, ns: "laqrum_test", db,
  });
  try {
    await Promise.race([
      store.initialize(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("SurrealDB connect timeout after 10s")), 10_000)),
    ]);
  } catch (e) {
    // eslint-disable-next-line no-console
    console.warn("SurrealDB not available, skipping redact-stored-db tests:", (e as Error).message);
    return undefined;
  }
  await store.queryExec(await readFile(SCHEMA, "utf8"));
  return store;
}

beforeAll(async () => {
  stores.main = await open(DB_MAIN);
  if (stores.main) stores.resume = await open(DB_RESUME);
  if (stores.main) stores.partial = await open(DB_PARTIAL);
}, 60_000);

afterAll(async () => {
  for (const [key, db] of [["main", DB_MAIN], ["resume", DB_RESUME], ["partial", DB_PARTIAL]] as const) {
    const s = stores[key];
    if (!s) continue;
    try { await s.queryExec(`REMOVE DATABASE ${db}`); } catch { /* ok */ }
    try { await s.dispose(); } catch { /* ok */ }
  }
}, 20_000);

const itDb = (name: string, fn: (s: SurrealStore) => Promise<void>, key: "main" | "resume" | "partial" = "main") =>
  it(name, async (ctx) => { const s = stores[key]; if (!s) return ctx.skip(); await fn(s); }, 60_000);

/** Seed one secret row and one clean row in every covered table (raw CREATE,
 *  bypassing the backstops — this is the pre-guard data the job is for). */
async function seed(s: SurrealStore): Promise<Record<string, { secret: string; clean: string }>> {
  const ids: Record<string, { secret: string; clean: string }> = {};
  const create = async (table: string, secret: Record<string, unknown>, clean: Record<string, unknown>) => {
    const a = await s.queryFirst<{ id: unknown }>(`CREATE ${table} CONTENT $d RETURN id`, { d: secret });
    const b = await s.queryFirst<{ id: unknown }>(`CREATE ${table} CONTENT $d RETURN id`, { d: clean });
    ids[table] = { secret: String(a[0].id), clean: String(b[0].id) };
  };
  await create("memory",
    { text: `[FACT] deploy key ${CANARY}`, embedding_target: `deploy key ${CANARY}`, importance: 6, category: "fact", embedding: VEC },
    { text: "[FACT] a clean memory", importance: 6, category: "fact", embedding: VEC });
  await create("concept", { content: `concept about ${CANARY}`, embedding: VEC }, { content: "a clean concept", embedding: VEC });
  await create("core_memory", { text: `rule ${CANARY}`, category: "rules", priority: 50, tier: 1, active: true }, { text: "a clean rule", category: "rules", priority: 50, tier: 1, active: true });
  await create("skill",
    { name: "leaky-flow", description: `uses ${CANARY}`, body: `run with ${CANARY} set`, steps: [`export ${CANARY}`, { tool: "Bash", description: `pass ${CANARY}` }], active: true, embedding: VEC },
    { name: "clean-flow", description: "a clean skill", body: "a clean body", steps: ["one"], active: true, embedding: VEC });
  await create("monologue", { session_id: "s", category: "insight", content: `trace ${CANARY}`, embedding: VEC }, { session_id: "s", category: "insight", content: "a clean trace", embedding: VEC });
  await create("reflection", { session_id: "s", text: `reflection ${CANARY}`, category: "efficiency", severity: "minor", importance: 7, embedding: VEC },
    { session_id: "s", text: "a clean reflection", category: "efficiency", severity: "minor", importance: 7, embedding: VEC });
  await create("artifact", { path: "/work/app/.env", type: "file", description: `holds ${CANARY}`, embedding: VEC }, { path: "/work/app/a.ts", type: "file", description: "clean", embedding: VEC });
  await create("turn", { session_id: "s", role: "user", text: `my token is ${CANARY}`, embedding: VEC }, { session_id: "s", role: "user", text: "a clean turn", embedding: VEC });
  await create("turn_archive", { session_id: "s", role: "user", text: `archived ${CANARY}`, embedding: VEC }, { session_id: "s", role: "user", text: "a clean archived turn", embedding: VEC });
  await s.queryExec(`CREATE soul:laqrumbrain CONTENT $d`, {
    d: {
      agent_id: "laqrumbrain", working_style: [`ws ${CANARY}`, "plain style"],
      emotional_dimensions: [{ dimension: "d", description: `e ${CANARY}`, adopted_at: "t" }],
      self_observations: ["plain"], earned_values: [{ value: "v", grounded_in: `g ${CANARY}` }],
      revisions: [{ timestamp: "t", section: "all", change: "c", rationale: `r ${CANARY}` }],
    },
  });
  // Bulk clean memories so the cursor pages through several batches.
  for (let i = 0; i < 9; i++) await s.queryExec(`CREATE memory CONTENT $d`, { d: { text: `filler memory ${i}`, importance: 3, category: "fact", embedding: VEC } });
  return ids;
}

async function dump(s: SurrealStore, table: string): Promise<string> {
  return JSON.stringify(await s.queryFirst(`SELECT * OMIT embedding FROM ${table}`));
}

describe("redactStoredSecrets_v1 against a real database", () => {
  let ids: Record<string, { secret: string; clean: string }> = {};

  itDb("real SurrealDB record ids are never touched by the built-in patterns", async (s) => {
    const rows = await s.queryFirst<{ id: unknown }>(`CREATE memory CONTENT { text: "id probe", importance: 1, category: "fact" } RETURN id`);
    const id = String(rows[0].id);
    expect(id).toMatch(/^memory:[0-9a-z]{20}$/);
    expect(redactSecrets(id, SECRET_PATTERNS)).toBe(id);
  });

  itDb("the by-id batch read skips a row deleted after the id scan instead of failing", async (s) => {
    const a = (await s.queryFirst<{ id: unknown }>(`CREATE reflection CONTENT { session_id: "s", text: "kept" } RETURN id`))[0].id;
    const b = (await s.queryFirst<{ id: unknown }>(`CREATE reflection CONTENT { session_id: "s", text: "gone" } RETURN id`))[0].id;
    await s.queryExec(`DELETE ${String(b)}`);
    const rows = await s.queryFirst<{ id: unknown; text: string }>(`SELECT id, text FROM array::flatten([$ids])`, { ids: [a, b] });
    expect(rows.map((r) => r.text)).toEqual(["kept"]);
  });

  itDb("seeded secrets are redacted in every table, embeddings set NONE, clean rows untouched", async (s) => {
    ids = await seed(s);
    // Cache entries for the texts that were embedded, plus an unrelated one.
    const cached = [`deploy key ${CANARY}`, `concept about ${CANARY}`, `my token is ${CANARY}`, `/work/app/.env holds ${CANARY}`, "unrelated text"];
    for (const t of cached) {
      await s.queryExec(`CREATE embedding_cache CONTENT $d`, { d: { text_hash: sha(t), embedding: [0.1], model_version: "m" } });
    }

    const res = await redactStoredSecretsV1(s, { yieldMs: 0, batchSize: 3 });
    expect(res.ran).toBe(true);
    expect(res.failed).toBe(0);
    // One secret row per table + the soul.
    expect(res.redacted).toBe(REDACT_STORED_TABLES.length);
    for (const spec of REDACT_STORED_TABLES) expect(res.counts[spec.table]?.redacted, spec.table).toBe(1);
    expect(res.counts.memory.scanned).toBe(2 + 9 + 1); // +1: the id-probe row

    for (const spec of REDACT_STORED_TABLES) {
      expect((await dump(s, spec.table)).includes(TAIL), `${spec.table} still holds the canary`).toBe(false);
    }
    const mem = (await s.queryFirst<Record<string, unknown>>(`SELECT text, embedding_target, embedding FROM ${ids.memory.secret}`))[0];
    expect(mem.text).toBe(`[FACT] deploy key ${REDACTION_PLACEHOLDER}`);
    expect(mem.embedding_target).toBe(`deploy key ${REDACTION_PLACEHOLDER}`);
    expect(mem.embedding).toBeUndefined();
    for (const table of ["memory", "concept", "skill", "monologue", "reflection", "artifact", "turn", "turn_archive"]) {
      const sec = await s.queryFirst<{ n: boolean }>(`SELECT (embedding IS NONE) AS n FROM ${ids[table].secret}`);
      const cln = await s.queryFirst<{ n: boolean }>(`SELECT (embedding IS NONE) AS n FROM ${ids[table].clean}`);
      expect(sec[0].n, `${table}: secret row keeps no vector`).toBe(true);
      expect(cln[0].n, `${table}: clean row keeps its vector`).toBe(false);
    }
    const skill = (await s.queryFirst<Record<string, unknown>>(`SELECT name, steps FROM ${ids.skill.secret}`))[0];
    expect(skill.name).toBe("leaky-flow"); // the key is not rewritten
    expect(skill.steps).toEqual([`export ${REDACTION_PLACEHOLDER}`, { tool: "Bash", description: `pass ${REDACTION_PLACEHOLDER}` }]);
    const soul = (await s.queryFirst<Record<string, unknown>>(`SELECT working_style FROM soul:laqrumbrain`))[0];
    expect(soul.working_style).toEqual([`ws ${REDACTION_PLACEHOLDER}`, "plain style"]);
    // ids unchanged; no row deleted.
    for (const table of Object.keys(ids)) {
      expect((await s.queryFirst(`SELECT id FROM ${ids[table].secret}`)).length).toBe(1);
      expect((await s.queryFirst(`SELECT id FROM ${ids[table].clean}`)).length).toBe(1);
    }

    // The cache entries of the old texts are gone; the unrelated one stays.
    const left = await s.queryFirst<{ text_hash: string }>(`SELECT text_hash FROM embedding_cache`);
    expect(left.map((r) => r.text_hash)).toEqual([sha("unrelated text")]);
    expect(res.cachePurged).toBe(4);

    // Marker: counts only, never the text or the ids.
    const marker = await s.queryFirst<Record<string, unknown>>(`SELECT * FROM maintenance_runs WHERE job = $j`, { j: REDACT_STORED_JOB });
    expect(marker).toHaveLength(1);
    expect(marker[0].status).toBe("ok");
    expect(marker[0].rows_affected).toBe(REDACT_STORED_TABLES.length);
    const runs = JSON.stringify(await s.queryFirst(`SELECT * FROM maintenance_runs`));
    expect(runs.includes(TAIL)).toBe(false);
    for (const t of Object.values(ids)) expect(runs.includes(t.secret.split(":")[1])).toBe(false);
  });

  itDb("a second run is a no-op (marker-gated)", async (s) => {
    const before = await s.queryFirst<{ n: number }>(`SELECT count() AS n FROM maintenance_runs GROUP ALL`);
    // A new secret row now would be left alone: the job ran once.
    await s.queryExec(`CREATE memory CONTENT $d`, { d: { text: `later ${CANARY}`, importance: 1, category: "fact" } });
    const res = await redactStoredSecretsV1(s, { yieldMs: 0, batchSize: 3 });
    expect(res.ran).toBe(false);
    const after = await s.queryFirst<{ n: number }>(`SELECT count() AS n FROM maintenance_runs GROUP ALL`);
    expect(after[0].n).toBe(before[0].n);
    // Clean up the deliberate leftover through the store backstop path.
    await s.queryExec(`UPDATE memory SET text = $t WHERE string::contains(text, $tail)`, { t: "later", tail: TAIL });
  });

  itDb("the existing backfills re-embed the rewritten rows, from the redacted text", async (s) => {
    const embedded: string[] = [];
    const state = {
      store: s,
      embeddings: { isAvailable: () => true, embed: async (t: string) => { embedded.push(t); return VEC; } },
    } as unknown as GlobalPluginState;
    await runEmbeddingBackfills(state);
    expect(embedded.some((t) => t.includes(TAIL))).toBe(false);
    for (const table of ["memory", "concept", "skill", "monologue", "reflection", "artifact", "turn", "turn_archive"]) {
      const r = await s.queryFirst<{ n: boolean }>(`SELECT (embedding IS NONE) AS n FROM ${ids[table].secret}`);
      expect(r[0].n, `${table}: backfill did not re-embed the rewritten row`).toBe(false);
    }
    expect(embedded).toContain(`deploy key ${REDACTION_PLACEHOLDER}`); // memory: embedding_target
    expect(embedded).toContain(`leaky-flow: uses ${REDACTION_PLACEHOLDER}\n\nrun with ${REDACTION_PLACEHOLDER} set`); // skill
  });

  itDb("store backstop on a real row: secret + precomputed vector → redacted text, embedding NONE", async (s) => {
    const mid = await s.createMemory(`note ${CANARY}`, VEC, 5, "fact", "s", "project:p");
    const m = (await s.queryFirst<Record<string, unknown>>(`SELECT text, (embedding IS NONE) AS none FROM ${mid}`))[0];
    expect(m).toEqual({ text: `note ${REDACTION_PLACEHOLDER}`, none: true });
    const { id: cid } = await s.upsertConcept(`concept ${CANARY} backstop`, VEC);
    const c = (await s.queryFirst<Record<string, unknown>>(`SELECT content, (embedding IS NONE) AS none FROM ${cid}`))[0];
    expect(c).toEqual({ content: `concept ${REDACTION_PLACEHOLDER} backstop`, none: true });
    const mono = await s.createMonologue("s", "insight", `t ${CANARY}`, VEC, "project:p");
    expect((await s.queryFirst<Record<string, unknown>>(`SELECT content, (embedding IS NONE) AS none FROM ${mono}`))[0]).toEqual({ content: `t ${REDACTION_PLACEHOLDER}`, none: true });
    const { id: aid } = await s.createArtifact("/work/b.ts", "file", `d ${CANARY}`, VEC);
    expect((await s.queryFirst<Record<string, unknown>>(`SELECT description, (embedding IS NONE) AS none FROM ${aid}`))[0]).toEqual({ description: `d ${REDACTION_PLACEHOLDER}`, none: true });
    const core = await s.createCoreMemory(`r ${CANARY}`, "rules", 10, 1);
    await s.updateCoreMemory(core, { text: `r2 ${CANARY}` });
    expect((await s.queryFirst<Record<string, unknown>>(`SELECT text FROM ${core}`))[0].text).toBe(`r2 ${REDACTION_PLACEHOLDER}`);
  });
});

describe("redactStoredSecrets_v1 resumes from its saved cursor", () => {
  itDb("an interrupted run continues at the saved table and cursor, and finishes", async (s) => {
    // Rows in memory: a secret one BEFORE the saved cursor (so it must NOT be
    // revisited) and one after it.
    const mk = async (key: string, text: string) => {
      await s.queryExec(`CREATE type::record('memory', $k) CONTENT $d`, { k: key, d: { text, importance: 1, category: "fact" } });
    };
    await mk("a000", `early ${CANARY}`);
    await mk("m000", "the cursor row");
    await mk("z000", `late ${CANARY}`);
    // A previous run stopped inside `memory` (table 0) after the cursor row.
    // (Review 2026-12 finding 8: the progress now lives in the pinned state
    // record, field `phase`, instead of a trimmable progress row.)
    const cursor = (await s.queryFirst<{ id: unknown }>(`SELECT id FROM memory:m000`))[0].id;
    await s.queryExec(
      `UPSERT ${REDACT_STORED_STATE_ID} SET job = $job, pinned = true, phase = 'running', table_index = 0, cursor = $cursor, counts = { memory: { scanned: 2, redacted: 0, skipped: 0, failed: 0 } }, cache_purged = 0, failures = [], skipped_failed = [], skipped_identifier = []`,
      { job: `${REDACT_STORED_JOB}:state`, cursor },
    );
    const res = await redactStoredSecretsV1(s, { yieldMs: 0, batchSize: 2 });
    expect(res.ran).toBe(true);
    expect(res.counts.memory).toEqual({ scanned: 3, redacted: 1, skipped: 0, failed: 0 });
    const rows = await s.queryFirst<{ id: unknown; text: string }>(`SELECT id, text FROM memory ORDER BY id`);
    expect(rows.map((r) => r.text)).toEqual([`early ${CANARY}`, "the cursor row", `late ${REDACTION_PLACEHOLDER}`]);
    const progress = await s.queryFirst<{ phase: string }>(`SELECT phase FROM ${REDACT_STORED_STATE_ID}`);
    expect(progress[0].phase).toBe("done");
    // Test hygiene: rewrite the deliberately skipped row (the DB is removed after).
    await s.queryExec(`UPDATE memory:a000 SET text = 'early'`);
  }, "resume");
});

describe("redactStoredSecrets_v1: rows that cannot be rewritten never block completion (review 2026-12, finding 8)", () => {
  itDb("a row failing every run is retried, skipped after 3 attempts (table + id listed), and the job completes 'partial' — a warning, not an error", async (s) => {
    // A skill whose steps nest deeper than REDACT_MAX_DEPTH: redactDeep throws
    // on every attempt. Plus a normal secret row that must still be rewritten.
    let deep: unknown = `deep ${CANARY}`;
    for (let i = 0; i < 12; i++) deep = [deep];
    const bad = (await s.queryFirst<{ id: unknown }>(`CREATE skill CONTENT $d RETURN id`, { d: { name: "too-deep", description: "d", steps: [deep], active: true } }))[0].id;
    const good = (await s.queryFirst<{ id: unknown }>(`CREATE memory CONTENT $d RETURN id`, { d: { text: `ok ${CANARY}`, importance: 1, category: "fact" } }))[0].id;

    const phases: string[] = [];
    for (let run = 1; run <= MAX_ROW_ATTEMPTS; run++) {
      expect(await redactStoredSecretsDone(s)).toBe(false);
      const res = await redactStoredSecretsV1(s, { yieldMs: 0, batchSize: 50 });
      expect(res.ran).toBe(true);
      expect(res.failed).toBe(1);
      phases.push(res.phase!);
    }
    expect(phases).toEqual(["retry", "retry", "partial"]);
    expect(await redactStoredSecretsDone(s)).toBe(true);
    // A fourth run does nothing: complete means complete.
    expect((await redactStoredSecretsV1(s, { yieldMs: 0 })).ran).toBe(false);

    const state = (await s.queryFirst<Record<string, unknown>>(`SELECT * FROM ${REDACT_STORED_STATE_ID}`))[0];
    expect(state.phase).toBe("partial");
    expect(state.pinned).toBe(true);
    expect(state.skipped_failed).toEqual([{ table: "skill", id: String(bad) }]);
    expect(state.failures).toEqual([]);
    // The good row was rewritten on the first run; the bad one is untouched.
    expect((await s.queryFirst<{ text: string }>(`SELECT text FROM ${String(good)}`))[0].text).toBe(`ok ${REDACTION_PLACEHOLDER}`);
    expect(JSON.stringify((await s.queryFirst(`SELECT steps FROM ${String(bad)}`))[0])).toContain(TAIL);

    // Result rows: two 'partial' retries with an error text, then the
    // completion with the skipped list — table + id only, never the text.
    const results = await s.queryFirst<Record<string, unknown>>(`SELECT * FROM maintenance_runs WHERE job = $j ORDER BY ran_at ASC`, { j: REDACT_STORED_JOB });
    expect(results.map((r) => r.status)).toEqual(["partial", "partial", "partial"]);
    expect(results[2].skipped_failed).toEqual([{ table: "skill", id: String(bad) }]);
    expect(JSON.stringify(results).includes(TAIL)).toBe(false);

    // memory_health: a maintenance WARNING for the job, no maintenance error.
    const report = JSON.parse((await handleMemoryHealth(
      { store: s, embeddings: { isAvailable: () => true, embed: async () => [0.1] } } as unknown as GlobalPluginState,
      {} as SessionState, {},
    )).content[0].text) as { diagnostics: Array<{ severity: string; area: string; message: string }> };
    const maint = report.diagnostics.filter((d) => d.area === "maintenance" && d.message.includes(REDACT_STORED_JOB));
    expect(maint.length).toBe(1);
    expect(maint[0].severity).toBe("warn");
    expect(maint[0].message).toMatch(/status 'partial'/);
    expect(maint[0].message).toMatch(/review them by hand/);
    // Test hygiene (the database is removed afterwards anyway).
    await s.queryExec(`UPDATE ${String(bad)} SET steps = []`);
  }, "partial");

  itDb("an artifact whose PATH holds a secret: the path is left as is (an identifier) and listed; its other fields are rewritten", async (s) => {
    await s.queryExec(`UPSERT ${REDACT_STORED_STATE_ID} SET phase = 'running', table_index = 0, cursor = NONE, counts = {}, cache_purged = 0, failures = [], skipped_failed = [], skipped_identifier = []`);
    const path = `/tmp/leak-${CANARY}.txt`;
    const a = (await s.queryFirst<{ id: unknown }>(`CREATE artifact CONTENT $d RETURN id`, { d: { path, type: "file", description: `holds ${CANARY}` } }))[0].id;
    const res = await redactStoredSecretsV1(s, { yieldMs: 0 });
    expect(res.phase).toBe("partial");
    expect(res.skippedIdentifier).toEqual([{ table: "artifact", id: String(a) }]);
    const row = (await s.queryFirst<{ path: string; description: string }>(`SELECT path, description FROM ${String(a)}`))[0];
    expect(row.path).toBe(path);
    expect(row.description).toBe(`holds ${REDACTION_PLACEHOLDER}`);
  }, "partial");

  itDb("the pinned state record survives the 10K-row maintenance_runs trim, so the job stays done", async (s) => {
    // Push the table past the trim threshold (RETAIN 10K + 5K slack) with
    // rows NEWER than the state record, so the state record is in the trimmed range.
    await s.queryExec(`UPDATE ${REDACT_STORED_STATE_ID} SET ran_at = d'2020-01-01T00:00:00Z'`);
    await s.queryExec(`CREATE maintenance_runs:legacy_unpinned SET job = 'someOldJob', ran_at = d'2020-01-01T00:00:00Z'`);
    const rows = Array.from({ length: 15_100 }, (_, i) => ({ job: "filler", rows_affected: i }));
    for (let i = 0; i < rows.length; i += 2_500) await s.queryExec(`INSERT INTO maintenance_runs $r`, { r: rows.slice(i, i + 2_500) });
    const removed = await s.purgeOldMaintenanceRuns();
    expect(removed).toBeGreaterThan(5_000);
    expect(await s.queryFirst(`SELECT id FROM maintenance_runs:legacy_unpinned`)).toEqual([]); // unpinned history is trimmed
    expect((await s.queryFirst(`SELECT phase FROM ${REDACT_STORED_STATE_ID}`)).length).toBe(1);
    expect(await redactStoredSecretsDone(s)).toBe(true);
    expect((await redactStoredSecretsV1(s, { yieldMs: 0 })).ran).toBe(false);
  }, "partial");
});
