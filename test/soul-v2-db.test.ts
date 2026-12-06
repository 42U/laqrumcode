/**
 * Soul v2 against a real SurrealDB (throwaway ns=laqrum_test, fresh database,
 * production schema applied twice). Every new SurrealQL statement and schema
 * field is exercised here: the ASSERTed caps, old-shape compatibility (the
 * rollback promise), and the whole soul work pipeline driven through the real
 * claim / fetch / commit code with a registered opus drain session.
 * Skips cleanly when no test database is reachable.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SurrealStore } from "../src/engine/surreal.js";
import {
  createSoulV2, readSoulState, applySoulEntry, ensureSoulConsolidationQueued, SOUL_CAP, SOUL_LEGACY_SNAPSHOT_ID,
} from "../src/engine/soul-v2.js";
import { claimNextWorkItem, handleFetchPendingWork, handleCommitWorkResults } from "../src/tools/pending-work.js";
import { registerDrainSession, bindDrainSession, unregisterDrainSession, _resetDrainRegistryForTest } from "../src/engine/drain-registry.js";
import { pruneSoulHistory } from "../src/engine/maintenance.js";
import { seedHookProfileDirective } from "../src/engine/hooks/profile.js";
import { handleMemoryHealth } from "../src/tools/memory-health.js";
import { handleIntrospect } from "../src/tools/introspect.js";

const URL = process.env.SURREAL_URL ?? "ws://127.0.0.1:8000/rpc";
const USER = process.env.SURREAL_USER ?? "root";
const PASS = process.env.SURREAL_PASS ?? "root";
const TEST_DB = `soulv2_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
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
    console.warn("SurrealDB not available, skipping soul-v2-db tests:", (e as Error).message);
    store = undefined;
    return;
  }
  const schema = await readFile(SCHEMA, "utf8");
  await store.queryExec(schema);
  await store.queryExec(schema); // idempotent: applies twice
  cacheDir = await mkdtemp(join(tmpdir(), "soulv2-"));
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
  if (store) await store.queryExec(`DELETE soul; DELETE soul_history; DELETE pending_work; DELETE reflection; DELETE core_memory; DELETE maintenance_runs;`);
});

const itDb = (name: string, fn: (s: SurrealStore) => Promise<void>) =>
  it(name, async (ctx) => { if (!store) return ctx.skip(); await fn(store); }, 60_000);

// ── fixtures ─────────────────────────────────────────────────────────────────

const BODY = [
  "I work carefully: I read the code around a change before I touch it, and I check what I claim against the source.",
  "I prefer small, reviewable changes, because they are easier to verify and to undo when something goes wrong.",
  "I state uncertainty plainly. When I cannot check something, I say so instead of guessing.",
].join("\n\n");

function docOf(n: number, seed = "carefully"): string {
  const sentence = `I work ${seed} and I check what I change before I report it as done. `;
  const paras: string[] = [];
  let total = 0;
  while (total < n) { const p = sentence.repeat(6).trim(); paras.push(p); total += p.length + 2; }
  let out = paras.join("\n\n");
  while (out.length > n) out = out.slice(0, out.lastIndexOf("\n\n"));
  return out;
}

async function liveSoul(s: SurrealStore, body = BODY): Promise<void> {
  expect(await createSoulV2(s, body)).toBe("created");
  await s.queryExec(`UPDATE soul:laqrumbrain SET experience_watermark = time::now() - 1h`);
}

async function reflection(s: SurrealStore, text: string): Promise<string> {
  const r = await s.queryFirst<{ id: unknown }>(`CREATE reflection CONTENT { session_id: "t", text: $t } RETURN id`, { t: text });
  return String(r[0].id);
}

async function enqueue(s: SurrealStore, workType: string, session = "s1"): Promise<string> {
  const r = await s.queryFirst<{ id: unknown }>(`CREATE pending_work CONTENT { work_type: $w, session_id: $s, priority: 0 } RETURN id`, { w: workType, s: session });
  return String(r[0].id);
}

/** What auto-drain does for one item: register an opus session, claim the
 *  soul lane, bind, and let the "child" fetch through the MCP handler. */
async function drainItem(): Promise<{ sid: string; workId: string; payload: any } | null> {
  const sid = `opus-${Math.random().toString(36).slice(2)}`;
  registerDrainSession(sid, "opus");
  const claim = await claimNextWorkItem(state, { drainSession: sid, lane: "soul" });
  if (!claim.workId) { unregisterDrainSession(sid); return null; }
  bindDrainSession(sid, claim.workId, claim.payload);
  const res = await handleFetchPendingWork(state, { sessionId: sid } as any, {});
  return { sid, workId: claim.workId, payload: JSON.parse(res.content[0].text) };
}

async function commit(sid: string, workId: string, results: unknown): Promise<any> {
  const res = await handleCommitWorkResults(state, { sessionId: sid } as any, { work_id: workId, results });
  return JSON.parse(res.content[0].text);
}

async function itemRow(s: SurrealStore, id: string): Promise<any> {
  return (await s.queryFirst<any>(`SELECT * FROM ${id}`))[0];
}

// ── schema ───────────────────────────────────────────────────────────────────

describe("schema: caps are ASSERTed and the old shape stays valid (rollback promise)", () => {
  itDb("a body over 10,000 chars, an entry over 400 and an unknown migration_state are refused by the database", async (s) => {
    await liveSoul(s);
    await expect(s.queryExec(`UPDATE soul:laqrumbrain SET body = $b`, { b: "x".repeat(10_001) })).rejects.toThrow();
    await expect(s.queryExec(`UPDATE soul:laqrumbrain SET entries = [{ id: "e", text: $t, evidence: [] }]`, { t: "y".repeat(401) })).rejects.toThrow();
    await expect(s.queryExec(`UPDATE soul:laqrumbrain SET migration_state = 'weird'`)).rejects.toThrow();
    await expect(s.queryExec(`CREATE soul_history CONTENT { kind: 'bogus' }`)).rejects.toThrow();
    const st = await readSoulState(s);
    expect(st!.body).toBe(BODY); // untouched by the refused writes
  });

  itDb("a soul row written in the OLD shape loads, and old-code UPDATEs still succeed before and after the v2 fields exist", async (s) => {
    // exactly what the pre-v2 createSoul wrote
    await s.queryExec(`CREATE soul:laqrumbrain CONTENT $data`, {
      data: {
        agent_id: "laqrumbrain",
        working_style: ["I verify before acting"],
        emotional_dimensions: [{ dimension: "patience", description: "waits for tests", adopted_at: "2026-01-01T00:00:00Z" }],
        self_observations: ["I tend to over-plan"],
        earned_values: [{ value: "correctness", grounded_in: "a bug" }],
        revisions: [{ timestamp: "2026-01-01T00:00:00Z", section: "all", change: "created", rationale: "graduation" }],
      },
    });
    const all = await s.queryFirst<any>(`SELECT * FROM soul:laqrumbrain`);
    expect(all[0].working_style).toEqual(["I verify before acting"]);
    const st = await readSoulState(s);
    expect(st!.format).toBe(1);
    expect(st!.migrationState).toBeNull();
    const oldStyle = async () => {
      // reviseSoulGuarded's guarded write and its revisions trim, verbatim shapes
      const rows = await s.queryFirst<any>(
        `UPDATE soul:laqrumbrain SET working_style = $w0, updated_at = time::now(), revisions += $revs WHERE working_style = $g0 RETURN AFTER`,
        { w0: ["I verify before acting", "I keep changes small"], g0: ["I verify before acting"], revs: [{ timestamp: "t", section: "working_style", change: "Updated", rationale: "r" }] },
      );
      expect(rows.length).toBe(1);
      await s.queryExec(`UPDATE soul:laqrumbrain SET revisions = $trimmed WHERE array::len(revisions) = $len`, { trimmed: [], len: 2 });
      await s.queryExec(`UPDATE soul:laqrumbrain SET working_style = $w WHERE true`, { w: ["I verify before acting"] });
    };
    await oldStyle();
    // the migration marks the row; the old code must still be able to write it
    await s.queryExec(`UPDATE soul:laqrumbrain SET format = 2, migration_state = 'pending', version = 0, entries = [],
      consolidation = { state: 'pending', mode: 'migration', failures: 0 }, experience_watermark = updated_at`);
    await oldStyle();
    const after = await s.queryFirst<any>(`SELECT * FROM soul:laqrumbrain`);
    expect(after[0].format).toBe(2);
    expect(after[0].emotional_dimensions[0].dimension).toBe("patience");
  });
});

// ── soul_evolve ──────────────────────────────────────────────────────────────

describe("soul_evolve through the opus lane", () => {
  itDb("an entry that fits is appended, the version goes up, the watermark moves to the newest offered record", async (s) => {
    await liveSoul(s);
    const r1 = await reflection(s, "Ran the tests before claiming the fix worked; it caught a regression.");
    await enqueue(s, "soul_evolve");
    const d = await drainItem();
    expect(d!.payload.work_type).toBe("soul_evolve");
    expect(d!.payload.data.current_soul).toBe(BODY);
    const ids = d!.payload.data.new_experience.map((e: any) => e.id);
    expect(ids).toContain(r1);
    const item = await itemRow(s, d!.workId);
    expect(item.soul_offered_ids).toContain(r1);
    const res = await commit(d!.sid, d!.workId, { update: "I have learned that running the tests before I claim a fix works catches regressions I would otherwise miss.", evidence: [r1] });
    expect(res.success).toBe(true);
    expect(res.soul_update).toBe("appended");
    const st = await readSoulState(s);
    expect(st!.version).toBe(2);
    expect(st!.entries).toHaveLength(1);
    expect(st!.entries[0].evidence).toEqual([r1]);
    const wm = await s.queryFirst<any>(`SELECT experience_watermark = (SELECT VALUE created_at FROM ONLY ${r1}) AS same FROM soul:laqrumbrain`);
    expect(wm[0].same).toBe(true);
    const hist = await s.queryFirst<any>(`SELECT kind, version FROM soul_history WHERE kind = 'entry_accepted'`);
    expect(hist).toHaveLength(1);
    // nothing newer than the watermark now: the next evolve completes empty
    await enqueue(s, "soul_evolve", "s2");
    expect(await drainItem()).toBeNull();
  });

  itDb("a rejected result is retryable (row back to processing); the corrected one lands", async (s) => {
    await liveSoul(s);
    const r1 = await reflection(s, "Read the surrounding code before editing and avoided a wrong fix.");
    await enqueue(s, "soul_evolve");
    const d = await drainItem();
    const bad = await commit(d!.sid, d!.workId, { update: "Always read the code first...", evidence: [r1] });
    expect(bad.success).toBe(false);
    expect(bad.retryable).toBe(true);
    expect(bad.attempts_left).toBe(2);
    expect(bad.errors.length).toBeGreaterThan(0);
    const row = await itemRow(s, d!.workId);
    expect(row.status).toBe("processing");
    expect(row.validation_rejects).toBe(1);
    expect((await readSoulState(s))!.version).toBe(1); // untouched
    const good = await commit(d!.sid, d!.workId, { update: "I read the code around a change before I edit it, and that has kept me from making wrong fixes.", evidence: [r1] });
    expect(good.success).toBe(true);
    expect((await itemRow(s, d!.workId)).status).toBe("completed");
    const rejected = await s.queryFirst<any>(`SELECT kind, errors FROM soul_history WHERE kind = 'entry_rejected'`);
    expect(rejected).toHaveLength(1);
  });

  // Final review N5: redaction ran before NFKC in the validator, so a
  // full-width secret passed validation and was only redacted at the write —
  // the stored entry was not the validated (measured) one. Committed here
  // straight through the handler (no tool-boundary guard), so only the
  // validator's settle stands between the secret and the row.
  itDb("N5: a full-width secret in an entry is redacted at validation; the stored entry is exactly the validated text", async (s) => {
    await liveSoul(s);
    const r1 = await reflection(s, "Checked the deploy configuration before the release and caught a stale value.");
    await enqueue(s, "soul_evolve");
    const d = await drainItem();
    const token = ["Ab1", "cdEf9q", "Zx7Wv"].join("");
    const fw = [..."TOKEN=" + token].map((c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0)).join("");
    const update = `I keep a note that ${fw} is used by my deploy checks, and I verify it before every release I run.`;
    const res = await commit(d!.sid, d!.workId, { update, evidence: [r1] });
    expect(res.success).toBe(true);
    const st = await readSoulState(s);
    const stored = st!.entries[0].text;
    expect(stored).toContain("[redacted-secret-pattern]");
    expect(stored).not.toContain(token);
    const { validateSoulEntry } = await import("../src/engine/soul-v2.js");
    const v = validateSoulEntry({ update, evidence: [r1] }, { offeredIds: [r1], existing: [] });
    expect(v.kind).toBe("ok");
    expect(stored).toBe((v as { text: string }).text);
    const hist = await s.queryFirst<{ text: string }>(`SELECT text FROM soul_history WHERE kind = 'entry_accepted'`);
    expect(hist[0].text).toBe(stored);
  });

  itDb("three rejects fail the item; the soul and the watermark are unchanged", async (s) => {
    await liveSoul(s);
    const r1 = await reflection(s, "Something happened.");
    await enqueue(s, "soul_evolve");
    const d = await drainItem();
    const before = await s.queryFirst<any>(`SELECT experience_watermark FROM soul:laqrumbrain`);
    for (let i = 1; i <= 3; i++) {
      const r = await commit(d!.sid, d!.workId, { update: "You should do better.", evidence: [r1] });
      expect(r.success).toBe(false);
      expect(r.retryable).toBe(i < 3);
    }
    expect((await itemRow(s, d!.workId)).status).toBe("failed");
    const st = await readSoulState(s);
    expect(st!.version).toBe(1);
    expect(st!.entries).toHaveLength(0);
    const after = await s.queryFirst<any>(`SELECT experience_watermark FROM soul:laqrumbrain`);
    expect(String(after[0].experience_watermark)).toBe(String(before[0].experience_watermark));
  });

  itDb("a double commit of the same item is discarded by the commit token", async (s) => {
    await liveSoul(s);
    const r1 = await reflection(s, "Verified a claim against the code.");
    await enqueue(s, "soul_evolve");
    const d = await drainItem();
    const update = { update: "I verify a claim against the code before I state it, and it has saved me from errors.", evidence: [r1] };
    expect((await commit(d!.sid, d!.workId, update)).success).toBe(true);
    const again = await commit(d!.sid, d!.workId, update);
    expect(again.success).toBe(false);
    expect((await readSoulState(s))!.entries).toHaveLength(1);
  });

  itDb("concurrent appends both land under the version CAS (or the loser is deferred) — never a lost update", async (s) => {
    await liveSoul(s);
    const now = new Date().toISOString();
    const [a, b] = await Promise.all([
      applySoulEntry(s, { text: "I check the tests before I say that a change works, which has caught regressions.", evidence: ["reflection:a"], workId: "pending_work:a", until: now }),
      applySoulEntry(s, { text: "I keep changes small so that each one is easy to review and to roll back if needed.", evidence: ["reflection:b"], workId: "pending_work:b", until: now }),
    ]);
    expect([a.outcome, b.outcome].sort()).toEqual(["appended", "appended"]);
    const st = await readSoulState(s);
    expect(st!.entries).toHaveLength(2);
    expect(st!.version).toBe(3);
  });
});

// ── staging + consolidation ──────────────────────────────────────────────────

describe("an update that does not fit is staged; one consolidation integrates it (R3)", () => {
  async function stage(s: SurrealStore): Promise<{ r1: string; body: string }> {
    let body = docOf(9_960);
    while (body.length < 9_930) body += " I stay careful.";
    expect(body.length).toBeGreaterThan(9_900); // the next entry cannot fit beside it
    await liveSoul(s, body);
    const r1 = await reflection(s, "Learned that a staged rollout found an issue early.");
    await enqueue(s, "soul_evolve");
    const d = await drainItem();
    const res = await commit(d!.sid, d!.workId, { update: "I have found that rolling a change out in stages surfaces problems early, while they are still cheap to fix.", evidence: [r1] });
    expect(res.soul_update).toBe("staged");
    return { r1, body };
  }

  itDb("staging: overflow set, consolidation pending, exactly one soul_consolidate enqueued; evolves are deferred meanwhile", async (s) => {
    const { body } = await stage(s);
    const st = await readSoulState(s);
    expect(st!.overflow!.text).toMatch(/rolling a change out in stages/);
    expect(st!.consolidation!.state).toBe("pending");
    expect(st!.body).toBe(body);
    const items = await s.queryFirst<any>(`SELECT id FROM pending_work WHERE work_type = 'soul_consolidate' AND status = 'pending'`);
    expect(items).toHaveLength(1);
    expect(await ensureSoulConsolidationQueued(s)).toBe(false); // already waiting: never a second
    // a new experience arrives, but the evolve is deferred and the watermark stays
    const wm = (await s.queryFirst<any>(`SELECT experience_watermark FROM soul:laqrumbrain`))[0].experience_watermark;
    await reflection(s, "Another lesson.");
    await enqueue(s, "soul_evolve", "s2");
    // the lane serves the consolidation first (priority, then age); complete it
    // with a later fetch — here just check the evolve item self-completes
    await s.queryExec(`UPDATE pending_work SET status = 'completed' WHERE work_type = 'soul_consolidate'`);
    expect(await drainItem()).toBeNull();
    const wm2 = (await s.queryFirst<any>(`SELECT experience_watermark FROM soul:laqrumbrain`))[0].experience_watermark;
    expect(String(wm2)).toBe(String(wm));
  });

  itDb("over-length and garbage consolidations are rejected (nothing cut); a valid one replaces the body atomically", async (s) => {
    const { body } = await stage(s);
    const d = await drainItem();
    expect(d!.payload.work_type).toBe("soul_consolidate");
    expect(d!.payload.data.current_soul).toBe(body);
    expect(d!.payload.data.new_entry).toMatch(/rolling a change out in stages/);
    expect(d!.payload.instructions).toMatch(/6,000–7,500/);
    const over = await commit(d!.sid, d!.workId, { soul: docOf(10_300, "deliberately") });
    expect(over.retryable).toBe(true);
    const rej = await s.queryFirst<any>(`SELECT text, chars, sha256 FROM soul_history WHERE kind = 'consolidation_rejected'`);
    expect(rej[0].chars).toBeGreaterThan(SOUL_CAP);
    expect(rej[0].text.length).toBe(2_000);
    expect((await readSoulState(s))!.body).toBe(body);
    const garbage = await commit(d!.sid, d!.workId, "OK");
    expect(garbage.retryable).toBe(true);
    const next = docOf(7_200, "in stages") + "\n\nI have found that rolling a change out in stages surfaces problems early.";
    const ok = await commit(d!.sid, d!.workId, { soul: next, integration_note: "merged into the paragraph on careful changes" });
    expect(ok.success).toBe(true);
    expect(ok.consolidated).toBe(true);
    const st = await readSoulState(s);
    expect(st!.body).toBe(next);
    expect(st!.entries).toEqual([]);
    expect(st!.overflow).toBeNull();
    expect(st!.consolidation!.state).toBe("idle");
    const prev = await s.queryFirst<any>(`SELECT previous_body FROM soul:laqrumbrain`);
    expect(prev[0].previous_body).toBe(body);
    const cons = await s.queryFirst<any>(`SELECT version, chars, integration_note FROM soul_history WHERE kind = 'consolidated'`);
    expect(cons).toHaveLength(1);
    expect(cons[0].integration_note).toMatch(/careful changes/);
  });

  itDb("a consolidation on a stale basis is discarded and the soul is unchanged", async (s) => {
    const { body } = await stage(s);
    const d = await drainItem();
    await s.queryExec(`UPDATE soul:laqrumbrain SET version = version + 1`); // someone moved on
    const r = await commit(d!.sid, d!.workId, { soul: docOf(7_000, "steadily") });
    expect(r.success).toBe(true);
    expect(r.discarded).toBe(true);
    expect((await readSoulState(s))!.body).toBe(body);
  });

  itDb("3 rejects fail the item and back off; nothing is re-enqueued until the backoff passes; stalled after 5", async (s) => {
    await stage(s);
    const d = await drainItem();
    for (let i = 0; i < 3; i++) await commit(d!.sid, d!.workId, "not json");
    expect((await itemRow(s, d!.workId)).status).toBe("failed");
    let st = await readSoulState(s);
    expect(st!.consolidation!.failures).toBe(1);
    expect(Date.parse(st!.consolidation!.next_attempt_after!)).toBeGreaterThan(Date.now() + 3_600_000);
    expect(await ensureSoulConsolidationQueued(s)).toBe(false);
    await s.queryExec(`UPDATE soul:laqrumbrain SET consolidation.next_attempt_after = $p`, { p: new Date(Date.now() - 1000).toISOString() });
    expect(await ensureSoulConsolidationQueued(s)).toBe(true);
    await s.queryExec(`UPDATE soul:laqrumbrain SET consolidation.failures = 5`);
    st = await readSoulState(s);
    await s.queryExec(`UPDATE pending_work SET status = 'completed' WHERE work_type = 'soul_consolidate' AND status = 'pending'`);
    expect(await ensureSoulConsolidationQueued(s)).toBe(false); // stalled: automatic retries stop
    expect(st!.overflow).not.toBeNull(); // and the staged entry is still there
  });

  itDb("a crash while the model is consolidating: stale recovery serves the item again; the soul is untouched", async (s) => {
    const { body } = await stage(s);
    const d = await drainItem();
    unregisterDrainSession(d!.sid); // the child died
    await s.queryExec(`UPDATE ${d!.workId} SET processing_started_at = time::now() - 11m`);
    const again = await drainItem();
    expect(again!.workId).toBe(d!.workId);
    expect(again!.payload.work_type).toBe("soul_consolidate");
    expect((await readSoulState(s))!.body).toBe(body);
  });

  itDb("a consolidation parked after its attempts counts as a consolidation failure (bounded re-enqueueing)", async (s) => {
    await stage(s);
    await s.queryExec(`UPDATE pending_work SET attempts = 3 WHERE work_type = 'soul_consolidate'`);
    expect(await drainItem()).toBeNull(); // parked on the claim pass
    const st = await readSoulState(s);
    expect(st!.consolidation!.failures).toBe(1);
  });
});

// ── the lane ─────────────────────────────────────────────────────────────────

describe("soul work never reaches an in-session or non-opus extractor", () => {
  itDb("with only soul work queued, an in-session fetch and a haiku drain both get nothing and the items stay pending", async (s) => {
    await liveSoul(s);
    await reflection(s, "Something to learn from.");
    const id = await enqueue(s, "soul_evolve");
    const inSession = JSON.parse((await handleFetchPendingWork(state, { sessionId: "interactive-1" } as any, {})).content[0].text);
    expect(inSession.empty).toBe(true);
    registerDrainSession("haiku-1", "haiku");
    const haiku = await claimNextWorkItem(state, { drainSession: "haiku-1" });
    expect(haiku.workId).toBeNull();
    expect((await itemRow(s, id)).status).toBe("pending");
    // the lane query itself, with a string-array binding, matches the soul row
    const d = await drainItem();
    expect(d!.workId).toBe(id);
  });
});

// ── soul_generate ────────────────────────────────────────────────────────────

describe("soul_generate commits a v2 soul", () => {
  itDb("a valid generated document becomes the live v2 soul with a pinned history row", async (s) => {
    const id = await enqueue(s, "soul_generate");
    // bypass the graduation gate: claim + commit directly through the lane
    registerDrainSession("opus-g", "opus");
    await s.queryExec(`UPDATE ${id} SET status = 'processing', drain_session = 'opus-g', soul_input_chars = 4000`);
    bindDrainSession("opus-g", id, { work_id: id });
    await handleFetchPendingWork(state, { sessionId: "opus-g" } as any, {});
    const body = docOf(5_000);
    const r = await commit("opus-g", id, { soul: body });
    expect(r.success).toBe(true);
    expect(r.graduated).toBe(true);
    const st = await readSoulState(s);
    expect(st!.format).toBe(2);
    expect(st!.migrationState).toBe("done");
    expect(st!.body).toBe(body);
    const h = await s.queryFirst<any>(`SELECT kind, pinned FROM soul_history WHERE kind = 'generated'`);
    expect(h[0].pinned).toBe(true);
    expect((await s.queryFirst<any>(`SELECT count() AS n FROM core_memory GROUP ALL`))[0]?.n ?? 0).toBe(0);
  });
});

// ── retention and the hook profile ───────────────────────────────────────────

describe("bounded growth (R6)", () => {
  itDb("soul_history retention keeps every pinned row and the newest 300 others (through the keystone)", async (s) => {
    await s.queryExec(`CREATE ${SOUL_LEGACY_SNAPSHOT_ID} CONTENT { kind: 'legacy_original', pinned: true, legacy_render: 'x' }`);
    await s.queryExec(`CREATE soul_history CONTENT { kind: 'generated', pinned: true, created_at: time::now() - 400d }`);
    await s.queryExec(`FOR $i IN 1..=310 { CREATE soul_history CONTENT { kind: 'entry_accepted', pinned: false, version: $i, created_at: time::now() - <duration> string::concat(<string> (400 - $i), 'h') }; }`);
    const removed = await pruneSoulHistory(state);
    expect(removed).toBe(10);
    const rows = await s.queryFirst<any>(`SELECT pinned, version FROM soul_history`);
    expect(rows.filter((r: any) => r.pinned).length).toBe(2);
    const unpinned = rows.filter((r: any) => !r.pinned).map((r: any) => r.version);
    expect(unpinned.length).toBe(300);
    expect(Math.min(...unpinned)).toBe(11); // the 10 oldest went
    expect(await pruneSoulHistory(state)).toBe(0);
  });

  itDb("the hook-profile tier-0 row is not archived and recreated when its text has not changed", async (s) => {
    await seedHookProfileDirective(s as any);
    await seedHookProfileDirective(s as any);
    await seedHookProfileDirective(s as any);
    const rows = await s.queryFirst<any>(`SELECT active, archive_reason FROM core_memory WHERE text CONTAINS '[kc_hook_profile_v1]'`);
    expect(rows).toHaveLength(1);
    expect(rows[0].active).toBe(true);
  });
});

// ── visibility of the safe failure modes ────────────────────────────────────

describe("memory_health / introspect make every soul freeze visible", () => {
  const health = async () => JSON.parse((await handleMemoryHealth(state, { sessionId: "h" } as any, {})).content[0].text);
  const soulDiags = (h: any) => h.diagnostics.filter((d: any) => d.area === "soul");

  itDb("legacy soul: info; migration pending: warn; stalled consolidation: warn; healthy v2: nothing", async (s) => {
    await s.queryExec(`CREATE soul:laqrumbrain CONTENT { agent_id: "laqrumbrain", working_style: ["x"], emotional_dimensions: [], self_observations: [], earned_values: [] }`);
    let d = soulDiags(await health());
    expect(d).toHaveLength(1);
    expect(d[0].severity).toBe("info");
    expect(d[0].message).toMatch(/migrate-soul-v2\.mjs/);
    await s.queryExec(`UPDATE soul:laqrumbrain SET format = 2, migration_state = 'pending', version = 0, consolidation = { state: 'pending', mode: 'migration', failures: 0 }`);
    d = soulDiags(await health());
    expect(d.some((x: any) => x.severity === "warn" && /migration is pending/.test(x.message))).toBe(true);
    await s.queryExec(`UPDATE soul:laqrumbrain SET migration_state = 'done', body = 'I work.', consolidation = { state: 'pending', mode: 'normal', failures: 5, last_error: 'three rejects' }, overflow = { id: 'o', text: 'I x.', evidence: [] }`);
    d = soulDiags(await health());
    expect(d.some((x: any) => x.severity === "warn" && /stalled after 5 failures/.test(x.message) && /three rejects/.test(x.message))).toBe(true);
    const intro = (await handleIntrospect(state, { sessionId: "h" } as any, { action: "status" })).content[0].text;
    expect(intro).toMatch(/Format: v2 \(self_knowledge\)/);
    expect(intro).toMatch(/STALLED/);
    await s.queryExec(`UPDATE soul:laqrumbrain SET consolidation = { state: 'idle', failures: 0 }, overflow = NONE`);
    expect(soulDiags(await health())).toHaveLength(0);
  });

  itDb("active tier-0 rules over the admission cap are flagged; the soul rows do not count", async (s) => {
    await s.queryExec(`CREATE core_memory CONTENT { text: $t, category: 'soul', priority: 90, tier: 0, active: true }`, { t: "s".repeat(70_000) });
    let h = await health();
    expect(h.diagnostics.some((x: any) => x.area === "tier0_rules")).toBe(false);
    await s.queryExec(`CREATE core_memory CONTENT { text: $t, category: 'rules', priority: 90, tier: 0, active: true }`, { t: "r".repeat(61_000) });
    h = await health();
    expect(h.diagnostics.some((x: any) => x.area === "tier0_rules" && x.severity === "warn")).toBe(true);
  });
});
