/**
 * Segmented fetch_pending_work delivery against a real SurrealDB (throwaway
 * ns=laqrum_test, a fresh database per run, removed afterwards). The two
 * production payloads that could not be read inline (CLI 2.1.333: 48,000
 * chars inline, 60,000 saved to a file) are rebuilt at their real sizes and
 * driven through the real claim / fetch / commit code:
 *   - a coalesced_extraction with 60,000 chars of tier-0 rules and a full
 *     transcript budget, through a bound drain session and in-session;
 *   - a soul_consolidate migration with a 74,000-char legacy text, through a
 *     registered opus drain session.
 * Every segment stays within the budget, the slices reassemble the payload
 * exactly, the attempt is charged once, and nothing else is claimed.
 * Skips cleanly when no test database is reachable.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SurrealStore } from "../src/engine/surreal.js";
import { createSoulV2, SOUL_LEGACY_SNAPSHOT_ID } from "../src/engine/soul-v2.js";
import {
  claimNextWorkItem, handleFetchPendingWork, handleCommitWorkResults, DRAIN_SESSION_DONE, EXTRACTION_RULES_CHAR_BUDGET,
} from "../src/tools/pending-work.js";
import { FETCH_SEGMENT_MAX_CHARS, _resetSessionSegmentsForTest } from "../src/tools/fetch-segments.js";
import { registerDrainSession, bindDrainSession, _resetDrainRegistryForTest } from "../src/engine/drain-registry.js";

const URL = process.env.SURREAL_URL ?? "ws://127.0.0.1:8000/rpc";
const USER = process.env.SURREAL_USER ?? "root";
const PASS = process.env.SURREAL_PASS ?? "root";
const TEST_DB = `fetchseg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
const HERE = dirname(fileURLToPath(import.meta.url));
const SCHEMA = resolve(HERE, "..", "src", "engine", "schema.surql");

let store: SurrealStore | undefined;
let state: any;
// The cache directory beforeAll makes under the OS temp directory, removed by afterAll.
let cacheDir: string | undefined;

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
    console.warn("SurrealDB not available, skipping fetch-segments-db tests:", (e as Error).message);
    store = undefined;
    return;
  }
  await store.queryExec(await readFile(SCHEMA, "utf8"));
  cacheDir = await mkdtemp(join(tmpdir(), "fetchseg-"));
  state = { store, embeddings: { isAvailable: () => false, embed: async () => [] }, config: { paths: { cacheDir } } };
}, 60_000);

afterAll(async () => {
  if (!store) return;
  try { await store.queryExec(`REMOVE DATABASE ${TEST_DB}`); } catch { /* ok */ }
  try { await store.dispose(); } catch { /* ok */ }
  if (cacheDir) await rm(cacheDir, { recursive: true, force: true });
}, 15_000);

beforeEach(async () => {
  _resetDrainRegistryForTest();
  _resetSessionSegmentsForTest();
  if (store) await store.queryExec(`DELETE pending_work; DELETE turn; DELETE core_memory; DELETE soul; DELETE soul_history; DELETE maintenance_runs;`);
});

const itDb = (name: string, fn: (s: SurrealStore) => Promise<void>) =>
  it(name, async (ctx) => { if (!store) return ctx.skip(); await fn(store); }, 60_000);

type Res = { content: Array<{ type: "text"; text: string }> };
const sess = (sessionId: string) => ({ sessionId }) as any;
const total = (r: Res) => r.content.reduce((n, b) => n + b.text.length, 0);
const segN = (r: Res) => Number(/segment 1 of (\d+)\./.exec(r.content[0].text)?.[1] ?? NaN);

/** Fetch every segment the way an extractor does; asserts the budget. */
async function readAll(sessionId: string): Promise<{ n: number; text: string }> {
  const first = await handleFetchPendingWork(state, sess(sessionId), {});
  expect(first.content).toHaveLength(2);
  const n = segN(first);
  expect(n).toBeGreaterThan(1);
  expect(total(first)).toBeLessThanOrEqual(FETCH_SEGMENT_MAX_CHARS);
  let text = first.content[1].text;
  for (let k = 2; k <= n; k++) {
    const r = await handleFetchPendingWork(state, sess(sessionId), { segment: k });
    expect(r.content[0].text).toContain(`segment ${k} of ${n}.`);
    expect(total(r)).toBeLessThanOrEqual(FETCH_SEGMENT_MAX_CHARS);
    text += r.content[1].text;
  }
  return { n, text };
}

/** A coalesced_extraction item at the realistic size: 60,000 chars of tier-0
 *  rules plus 50 long turns (the transcript budget is filled). */
async function seedLargeExtraction(s: SurrealStore, session: string): Promise<string> {
  for (let i = 0, used = 0; used + 1_020 < EXTRACTION_RULES_CHAR_BUDGET; i++, used += 1_011 + 8) {
    await s.queryExec(`CREATE core_memory CONTENT { text: $t, category: "rules", priority: 50, tier: 0, active: true }`,
      { t: `rule ${String(i).padStart(4, "0")} ` + "always verify before claiming done. ".repeat(28).slice(0, 1_000) });
  }
  for (let i = 0; i < 50; i++) {
    await s.queryExec(`CREATE turn CONTENT { session_id: $sid, role: $r, text: $t, embedding: NONE }`,
      { sid: session, r: i % 2 ? "assistant" : "user", t: `turn ${i}: ` + "the daemon spawn race and the lock steal, again. ".repeat(40) });
  }
  const rows = await s.queryFirst<{ id: unknown }>(`CREATE pending_work CONTENT $c RETURN id`,
    { c: { work_type: "coalesced_extraction", session_id: session, priority: 5, payload: { turn_count: 50 } } });
  return String(rows[0].id);
}

async function row(s: SurrealStore, id: string): Promise<any> {
  return (await s.queryFirst<any>(`SELECT * FROM ${id}`))[0];
}

describe("segmented delivery of a realistic coalesced_extraction", () => {
  itDb("bound drain session: all segments within the budget, exact reassembly, one attempt, nothing else claimed; after the commit nothing more is served", async (s) => {
    const id = await seedLargeExtraction(s, "big-src");
    const other = await seedLargeExtraction(s, "other-src");
    registerDrainSession("child-1", "haiku");
    const claim = await claimNextWorkItem(state, { drainSession: "child-1" });
    expect([id, other]).toContain(claim.workId);
    const mine = claim.workId!;
    const theirs = mine === id ? other : id;
    bindDrainSession("child-1", mine, claim.payload);
    expect(JSON.stringify(claim.payload).length).toBeGreaterThan(90_000);

    const { n, text } = await readAll("child-1");
    expect(n).toBeGreaterThanOrEqual(3);
    expect(text).toBe(JSON.stringify(claim.payload, null, 1));
    expect(JSON.parse(text)).toEqual(JSON.parse(JSON.stringify(claim.payload)));

    const r = await row(s, mine);
    expect(r.status).toBe("processing");
    expect(r.drain_session).toBe("child-1");
    expect(r.attempts).toBe(1); // charged once for all the segments
    expect((await row(s, theirs)).status).toBe("pending");

    const out = JSON.parse((await handleCommitWorkResults(state, sess("child-1"), {
      work_id: mine, results: { handoff_note: "Worked on the daemon spawn race; the lock steal now checks liveness." },
    })).content[0].text);
    expect(out.success).toBe(true);
    expect((await row(s, mine)).status).toBe("completed");
    for (const k of [1, 2, n]) {
      expect(JSON.parse((await handleFetchPendingWork(state, sess("child-1"), { segment: k })).content[0].text)).toEqual(DRAIN_SESSION_DONE);
    }
    expect((await row(s, mine)).attempts).toBe(1);
  });

  itDb("in-session: segments 2..N of the item just fetched, without claiming a second item; dropped on commit", async (s) => {
    const a = await seedLargeExtraction(s, "a-src");
    const b = await seedLargeExtraction(s, "b-src");
    const { text } = await readAll("human");
    const payload = JSON.parse(text);
    const mine = String(payload.work_id);
    expect([a, b]).toContain(mine);
    const theirs = mine === a ? b : a;
    expect((await row(s, mine)).status).toBe("processing");
    expect((await row(s, mine)).attempts).toBe(1);
    expect((await row(s, theirs)).status).toBe("pending"); // the segments claimed nothing
    const out = JSON.parse((await handleCommitWorkResults(state, sess("human"), {
      work_id: mine, results: { handoff_note: "Worked on the daemon spawn race; the lock steal now checks liveness." },
    })).content[0].text);
    expect(out.success).toBe(true);
    const after = await handleFetchPendingWork(state, sess("human"), { segment: 2 });
    expect(JSON.parse(after.content[0].text).error).toMatch(/no segmented work item to continue/);
    expect((await row(s, theirs)).status).toBe("pending");
  });
});

describe("segmented delivery of a soul migration with a 74,000-char legacy text", () => {
  itDb("an opus drain session reads it in segments within the budget and gets the legacy text back exactly", async (s) => {
    expect(await createSoulV2(s, "I work carefully and check what I change.")).toBe("created");
    await s.queryExec(`UPDATE soul:laqrumbrain SET migration_state = 'pending', version = 0, entries = [],
      consolidation = { state: 'pending', mode: 'migration', failures: 0 }`);
    const legacy = Array.from({ length: 1_000 }, (_, i) => `- Working style ${i}: I verify before I claim something is done, every time.`)
      .join("\n").slice(0, 74_000);
    expect(legacy.length).toBe(74_000);
    await s.queryExec(`CREATE ${SOUL_LEGACY_SNAPSHOT_ID} CONTENT { kind: 'legacy_original', pinned: true, legacy_render: $r, legacy_core_memory_ids: [], legacy_core_memory_shas: [] }`, { r: legacy });
    const item = String((await s.queryFirst<{ id: unknown }>(`CREATE pending_work CONTENT { work_type: "soul_consolidate", session_id: "soul", priority: 0 } RETURN id`))[0].id);

    registerDrainSession("opus-1", "opus");
    const claim = await claimNextWorkItem(state, { drainSession: "opus-1", lane: "soul" });
    expect(claim.workId).toBe(item);
    bindDrainSession("opus-1", item, claim.payload);
    const { n, text } = await readAll("opus-1");
    expect(n).toBe(3);
    const payload = JSON.parse(text);
    expect(payload.work_type).toBe("soul_consolidate");
    expect(payload.data.legacy_soul).toBe(legacy);
    expect(text).toBe(JSON.stringify(claim.payload, null, 1));
    expect((await row(s, item)).attempts).toBe(1);
  });
});
