/**
 * Write-path redaction (design §2), everything below the tool boundary:
 *   - redactDeep / redactFields bounds and shapes;
 *   - layer B: commitKnowledge redacts each kind before it embeds, and drops a
 *     caller's precomputed vector when the text changed;
 *   - store backstops: a secret plus a precomputed vector → redacted text
 *     stored, embedding NONE (createMemory, upsertConcept, createMonologue,
 *     createArtifact) and redacted text for core_memory, update_skill, soul;
 *   - the embed boundary never computes or caches a vector of a secret;
 *   - the quote check: the same redaction on both sides compares equal, and a
 *     placeholder is not evidence;
 *   - the optional bare `API_KEY=` / `TOKEN=` / `PASSWORD=` pattern: no new
 *     false positives on config prose, linear on 100 KB adversarial input.
 */
import { describe, it, expect, vi } from "vitest";

vi.mock("../src/engine/redact.js", async (importActual) => {
  const actual = await importActual<typeof import("../src/engine/redact.js")>();
  return {
    ...actual,
    loadPrivacyConfig: () => ({ redactPatterns: [...actual.SECRET_PATTERNS], ignorePaths: [], ignoreProjects: [] }),
  };
});

import { redactDeep, redactFields, redactCounted, REDACT_MAX_DEPTH, REDACT_MAX_NODES, WriteGuardLimitError, WriteGuardRefusal } from "../src/engine/write-guard.js";
import { REDACTION_PLACEHOLDER, redactSecrets } from "../src/engine/redact.js";
import { commitKnowledge, redactCommitData } from "../src/engine/commit.js";
import { SurrealStore } from "../src/engine/surreal.js";
import { handleUpdateSkill } from "../src/tools/update-skill.js";
import { createSoul } from "../src/engine/soul.js";
import { applySoulEntry, applySoulConsolidation, applySoulMigration } from "../src/engine/soul-v2.js";
import { EmbeddingService } from "../src/engine/embeddings.js";
import { indexUserText, quoteIsFromUser, verifyUserQuotes, cleanQuote } from "../src/engine/quote-check.js";
import type { EmbeddingConfig } from "../src/engine/config.js";
import type { GlobalPluginState, SessionState } from "../src/engine/state.js";
import type { TurnData } from "../src/engine/daemon-types.js";

const CANARY = "ghp_" + "Z".repeat(36);
const TAIL = "Z".repeat(20);
const leaks = (v: unknown) => JSON.stringify(v ?? null).includes(TAIL);
const VEC = [0.11, 0.22, 0.33];

/** A SurrealStore that never connects; queries go to recording fakes. */
function fakeStore(queryFirst: (sql: string, b?: Record<string, unknown>) => unknown[] = () => []) {
  const store = new SurrealStore({ url: "ws://127.0.0.1:0/rpc", ns: "t", db: "t", user: "u", pass: "p" } as never);
  const qf = vi.fn(async (sql: string, b?: Record<string, unknown>) => queryFirst(sql, b));
  const qe = vi.fn(async (_sql: string, _b?: Record<string, unknown>) => undefined);
  const s = store as unknown as Record<string, unknown>;
  s.queryFirst = qf;
  s.queryExec = qe;
  s.isAvailable = () => true;
  s.bumpAccessCounts = async () => undefined;
  return { store, queryFirst: qf, queryExec: qe };
}

const createdRecord = (calls: Array<unknown[]>, table: string) =>
  calls.find((c) => new RegExp(`CREATE ${table}\\b`).test(String(c[0])))?.[1] as { record: Record<string, unknown> } | undefined;

describe("redactDeep", () => {
  // Changed in review 2026-12 (finding 11): object keys are no longer
  // rewritten (two keys could collapse into one placeholder key). String
  // values still are; a secret-shaped key refuses the whole value instead.
  it("redacts string values in nested arrays/objects, counts them and reports the top-level keys affected", () => {
    const input = { a: `x ${CANARY}`, b: [1, true, null, { k: [`y ${CANARY}`] }], c: "plain" };
    const { value, count, affected } = redactDeep(input);
    expect(count).toBe(2);
    expect(leaks(value)).toBe(false);
    expect(value.b[0]).toBe(1);
    expect(value.b[1]).toBe(true);
    expect(value.b[2]).toBeNull();
    expect(Object.keys(value.b[3] as object)).toEqual(["k"]);
    expect(affected.sort()).toEqual(["a", "b"]);
    expect(leaks(input)).toBe(true); // the input is not mutated
  });

  it("never rewrites an object key; a secret-shaped key is refused, naming its path but not the text", () => {
    const two = { [`k1 ${CANARY}`]: "one", [`k2 ${CANARY}`]: "two" };
    let err: unknown;
    try { redactDeep({ outer: two }); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(WriteGuardRefusal);
    expect(String((err as Error).message)).toMatch(/object key/);
    expect(leaks((err as Error).message)).toBe(false);
    // Keys that are not secret-shaped pass through exactly (no collapse).
    const ok = redactDeep({ "API key": "x", "api-key": "y", token: "z" }).value;
    expect(Object.keys(ok)).toEqual(["API key", "api-key", "token"]);
  });

  it("identifier paths are never rewritten; a secret-shaped one is refused", () => {
    const ids = new Set(["name", "items[].path"]);
    const clean = redactDeep({ name: "my-flow", items: [{ path: "/a/b.ts", note: `n ${CANARY}` }] }, undefined, { identifiers: ids });
    expect(clean.value).toEqual({ name: "my-flow", items: [{ path: "/a/b.ts", note: `n ${REDACTION_PLACEHOLDER}` }] });
    for (const bad of [{ name: `x-${CANARY}` }, { items: [{ path: `/tmp/${CANARY}.txt` }] }]) {
      expect(() => redactDeep(bad, undefined, { identifiers: ids })).toThrow(WriteGuardRefusal);
    }
  });

  it("passes class instances (e.g. a RecordId) through untouched", () => {
    class Rid { constructor(public tb: string, public id: string) {} }
    const r = new Rid("memory", "abc");
    expect(redactDeep({ r }).value.r).toBe(r);
  });

  it(`rejects nesting deeper than ${REDACT_MAX_DEPTH} levels and more than ${REDACT_MAX_NODES} values; a cycle is rejected too`, () => {
    let deep: unknown = "leaf";
    for (let i = 0; i < REDACT_MAX_DEPTH + 1; i++) deep = [deep];
    expect(() => redactDeep(deep)).toThrow(WriteGuardLimitError);
    let ok: unknown = "leaf";
    for (let i = 0; i < REDACT_MAX_DEPTH; i++) ok = [ok];
    expect(() => redactDeep(ok)).not.toThrow();
    expect(() => redactDeep(Array.from({ length: REDACT_MAX_NODES }, () => 1))).toThrow(WriteGuardLimitError);
    expect(() => redactDeep(Array.from({ length: REDACT_MAX_NODES - 1 }, () => 1))).not.toThrow();
    const cyc: Record<string, unknown> = {};
    cyc.self = cyc;
    expect(() => redactDeep(cyc)).toThrow(WriteGuardLimitError);
  });

  it("is idempotent: redacting already-redacted text changes nothing and counts 0", () => {
    const once = redactCounted(`a ${CANARY} b`);
    expect(once.count).toBe(1);
    expect(redactCounted(once.text)).toEqual({ text: once.text, count: 0 });
  });

  it("redactFields reports `changed` only when a field changed", () => {
    expect(redactFields({ a: "plain", b: undefined }, "t")).toEqual({ fields: { a: "plain", b: undefined }, changed: false });
    const r = redactFields({ a: `p ${CANARY}`, b: undefined }, "t");
    expect(r.changed).toBe(true);
    expect(r.fields.a).toBe(`p ${REDACTION_PLACEHOLDER}`);
  });
});

describe("layer B: commitKnowledge redacts before it embeds", () => {
  function deps() {
    const embedArgs: string[] = [];
    const createMemory = vi.fn(async (..._a: unknown[]) => "memory:m1");
    const upsertConcept = vi.fn(async (..._a: unknown[]) => ({ id: "concept:c1", existed: true }));
    const createArtifact = vi.fn(async (..._a: unknown[]) => ({ id: "artifact:a1", existed: true }));
    const queryFirst = vi.fn(async (..._a: unknown[]) => [{ id: "x:1" }]);
    const store = {
      isAvailable: () => true, createMemory, upsertConcept, createArtifact, queryFirst,
      queryExec: vi.fn(async () => undefined), relate: vi.fn(async () => true), clearReflectionCache: () => undefined,
    };
    const embeddings = { isAvailable: () => true, embed: vi.fn(async (t: string) => { embedArgs.push(t); return [0.9, 0.8]; }) };
    return { d: { store, embeddings } as never, embedArgs, createMemory, upsertConcept, createArtifact, queryFirst };
  }

  it("memory: redacted text stored, and a precomputed vector of the secret is replaced by one of the redacted text", async () => {
    const { d, embedArgs, createMemory } = deps();
    await commitKnowledge(d, { kind: "memory", text: `[FACT] key ${CANARY}`, embeddingText: `key ${CANARY}`, importance: 6, category: "fact", precomputedVec: VEC, linkConcepts: false });
    const [text, vec, , , , , target] = createMemory.mock.calls[0];
    expect(leaks([text, target])).toBe(false);
    expect(vec).not.toEqual(VEC);
    expect(embedArgs).toEqual([`key ${REDACTION_PLACEHOLDER}`]);
  });

  it("concept / artifact / skill / correction / reflection / subagent text fields are all redacted", async () => {
    const { d, embedArgs, upsertConcept, createArtifact, queryFirst } = deps();
    await commitKnowledge(d, { kind: "concept", name: `c ${CANARY}`, embeddingTarget: `t ${CANARY}`, linkHierarchy: false, linkRelated: false });
    await commitKnowledge(d, { kind: "artifact", path: "/work/app/a.ts", type: "file", description: `d ${CANARY}`, linkConcepts: false });
    await commitKnowledge(d, {
      kind: "skill", name: "my-flow", description: `d ${CANARY}`, body: `b ${CANARY}`, preconditions: `p ${CANARY}`,
      steps: [`s ${CANARY}`, { tool: "Bash", description: `sd ${CANARY}` }], extras: { content: `x ${CANARY}` },
      dedupOnCreate: false, linkUsesConcepts: false, supersede: false,
    });
    await commitKnowledge(d, { kind: "reflection", text: `r ${CANARY} is a reflection about the session`, sessionId: "s", surrealSessionId: "session:s1", applyContentFilter: false });
    await commitKnowledge(d, { kind: "subagent", parent_session_id: "p", surrealSessionId: "session:s1", correlation_key: "ck", run_id: "rid", task: `t ${CANARY}`, prompt_preview: `pp ${CANARY}`, linkSpawned: false, linkSpawnedFrom: false, linkDerivedFrom: false });
    expect(leaks(upsertConcept.mock.calls)).toBe(false);
    expect(leaks(createArtifact.mock.calls)).toBe(false);
    expect(leaks(queryFirst.mock.calls)).toBe(false);
    expect(leaks(embedArgs)).toBe(false);
    // ids, enums and keys are untouched
    expect(createArtifact.mock.calls[0][0]).toBe("/work/app/a.ts");
    const sub = queryFirst.mock.calls.find((c) => String(c[0]).includes("CREATE subagent"))![1] as { record: Record<string, unknown> };
    expect(sub.record.correlation_key).toBe("ck");
    expect(sub.record.run_id).toBe("rid");
  });

  it("redactCommitData returns the same object when nothing changed (no copy, vector kept)", () => {
    const data = { kind: "memory" as const, text: "plain", importance: 5, category: "fact", precomputedVec: VEC };
    expect(redactCommitData(data)).toBe(data);
  });

  it("over-limit steps throw: the write fails rather than landing unredacted", async () => {
    const { d, queryFirst } = deps();
    const steps = Array.from({ length: REDACT_MAX_NODES + 1 }, () => "s");
    await expect(commitKnowledge(d, { kind: "skill", name: "big-one", description: "d", steps })).rejects.toThrow(WriteGuardLimitError);
    expect(queryFirst).not.toHaveBeenCalled();
  });
});

describe("store backstops: secret + precomputed vector → redacted text stored, embedding NONE", () => {
  it("createMemory", async () => {
    const { store, queryFirst } = fakeStore((sql) => (sql.startsWith("CREATE") ? [{ id: "memory:m1" }] : []));
    await store.createMemory(`note ${CANARY}`, VEC, 5, "fact", "s", "project:p", `target ${CANARY}`);
    const rec = createdRecord(queryFirst.mock.calls, "memory")!.record;
    expect(rec.text).toBe(`note ${REDACTION_PLACEHOLDER}`);
    expect(rec.embedding_target).toBe(`target ${REDACTION_PLACEHOLDER}`);
    expect("embedding" in rec).toBe(false);
    expect(leaks(queryFirst.mock.calls)).toBe(false);
  });

  it("createMemory keeps the vector when there is nothing to redact", async () => {
    const { store, queryFirst } = fakeStore((sql) => (sql.startsWith("CREATE") ? [{ id: "memory:m1" }] : []));
    await store.createMemory("a plain note", VEC, 5, "fact");
    expect(createdRecord(queryFirst.mock.calls, "memory")!.record.embedding).toEqual(VEC);
  });

  it("upsertConcept (a new concept): redacted content, no embedding, and no KNN dedup with the secret's vector", async () => {
    const { store, queryFirst } = fakeStore((sql) => (sql.startsWith("CREATE") ? [{ id: "concept:c1" }] : []));
    await store.upsertConcept(`concept ${CANARY}`, VEC, "src", undefined, "project:p", `et ${CANARY}`);
    const rec = createdRecord(queryFirst.mock.calls, "concept")!.record;
    expect(rec.content).toBe(`concept ${REDACTION_PLACEHOLDER}`);
    expect(rec.embedding_target).toBe(`et ${REDACTION_PLACEHOLDER}`);
    expect("embedding" in rec).toBe(false);
    expect(queryFirst.mock.calls.some((c) => JSON.stringify(c[1] ?? {}).includes("0.11"))).toBe(false);
    expect(leaks(queryFirst.mock.calls)).toBe(false);
  });

  it("createMonologue", async () => {
    const { store, queryFirst } = fakeStore((sql) => (sql.startsWith("CREATE") ? [{ id: "monologue:m1" }] : []));
    await store.createMonologue("s", "insight", `trace ${CANARY}`, VEC, "project:p");
    const rec = createdRecord(queryFirst.mock.calls, "monologue")!.record;
    expect(rec.content).toBe(`trace ${REDACTION_PLACEHOLDER}`);
    expect("embedding" in rec).toBe(false);
  });

  it("createArtifact", async () => {
    const { store, queryFirst } = fakeStore((sql) => (sql.startsWith("CREATE") ? [{ id: "artifact:a1" }] : []));
    await store.createArtifact("/work/app/.env", "file", `holds ${CANARY}`, VEC);
    const rec = createdRecord(queryFirst.mock.calls, "artifact")!.record;
    expect(rec.path).toBe("/work/app/.env");
    expect(rec.description).toBe(`holds ${REDACTION_PLACEHOLDER}`);
    expect("embedding" in rec).toBe(false);
  });

  // Review 2026-12 finding 11: the path is the UNIQUE identity key. It used to
  // be rewritten to the placeholder (so every such row collided); now the
  // write is refused and nothing is stored.
  it("createArtifact refuses a secret-shaped path instead of rewriting it", async () => {
    const { store, queryFirst } = fakeStore((sql) => (sql.startsWith("CREATE") ? [{ id: "artifact:a1" }] : []));
    await expect(store.createArtifact(`/tmp/${CANARY}.txt`, "file", "d", VEC)).rejects.toThrow(WriteGuardRefusal);
    expect(queryFirst).not.toHaveBeenCalled();
  });

  it("commitKnowledge refuses (empty id) a skill name or artifact path holding secret-shaped text; nothing is stored or embedded", async () => {
    const embed = vi.fn(async () => [0.5]);
    const store = { isAvailable: () => true, createArtifact: vi.fn(), queryFirst: vi.fn(async () => []), queryExec: vi.fn() };
    const d = { store, embeddings: { isAvailable: () => true, embed } } as never;
    expect(await commitKnowledge(d, { kind: "artifact", path: `/tmp/${CANARY}`, type: "file", description: "d" })).toEqual({ id: "", edges: 0 });
    expect(await commitKnowledge(d, { kind: "skill", name: `flow-${CANARY}`, description: "d", steps: [] })).toEqual({ id: "", edges: 0 });
    expect(store.createArtifact).not.toHaveBeenCalled();
    expect(store.queryFirst).not.toHaveBeenCalled();
    expect(embed).not.toHaveBeenCalled();
  });

  it("createCoreMemory and updateCoreMemory (no embedding on core_memory)", async () => {
    const { store, queryFirst } = fakeStore((sql) => (/CREATE|UPDATE/.test(sql) ? [{ id: "core_memory:c1" }] : []));
    await store.createCoreMemory(`rule ${CANARY}`, "rules", 50, 1, "s");
    await store.updateCoreMemory("core_memory:c1", { text: `rule2 ${CANARY}`, priority: 60 });
    expect(leaks(queryFirst.mock.calls)).toBe(false);
    const upd = queryFirst.mock.calls.find((c) => String(c[0]).startsWith("UPDATE core_memory:c1"))!;
    expect((upd[1] as Record<string, unknown>).text).toBe(`rule2 ${REDACTION_PLACEHOLDER}`);
    expect((upd[1] as Record<string, unknown>).priority).toBe(60);
  });

  it("update_skill called directly: fields redacted and the vector is of the redacted text (old body included)", async () => {
    const embedArgs: string[] = [];
    const queryFirst = vi.fn(async (sql: string, _bindings?: unknown) => (sql.includes("FROM skill")
      ? [{ id: "skill:s1", description: "old description", body: `old body with ${CANARY} in it` }]
      : [{ id: "skill:s1" }]));
    const state = {
      store: { isAvailable: () => true, queryFirst },
      embeddings: { isAvailable: () => true, embed: async (t: string) => { embedArgs.push(t); return [0.1]; } },
    } as unknown as GlobalPluginState;
    await handleUpdateSkill(state, {} as SessionState, { name: "my-flow", description: `new ${CANARY}` });
    expect(leaks(queryFirst.mock.calls)).toBe(false);
    expect(leaks(embedArgs)).toBe(false);
    const upd = queryFirst.mock.calls.find((c) => String(c[0]).startsWith("UPDATE skill:s1"))!;
    expect((upd[1] as Record<string, unknown>).description).toBe(`new ${REDACTION_PLACEHOLDER}`);
  });

  // Rewritten for soul v2: the soul is one body plus short entries
  // (engine/soul-v2.ts); every v2 writer redacts what it stores.
  it("soul: createSoul, the entry append and both consolidation commits redact what they store", async () => {
    const live = { format: 2, migration_state: "done", version: 3, body: "I work carefully.", entries: [], overflow: null, consolidation: { state: "idle" } };
    const { store, queryFirst, queryExec } = fakeStore((sql) => {
      if (sql.includes("FROM soul:laqrumbrain")) return sql.startsWith("SELECT id") ? [] : [live];
      if (sql.startsWith("UPDATE soul")) return [{ id: "soul:laqrumbrain" }];
      return [];
    });
    await createSoul(`I keep secrets like ${CANARY} out of my notes.`, store);
    expect(leaks(queryExec.mock.calls)).toBe(false);
    await applySoulEntry(store, { text: `I learned that ${CANARY} must never be stored.`, evidence: ["reflection:a"], workId: "pending_work:w", until: "2026-01-01T00:00:00Z" });
    const upd = queryFirst.mock.calls.find((c) => String(c[0]).startsWith("UPDATE soul"))!;
    expect(leaks(upd[1])).toBe(false);
    expect(JSON.stringify(upd[1])).toContain(REDACTION_PLACEHOLDER);
    (store as unknown as Record<string, unknown>).queryMulti = vi.fn(async () => ({ applied: 1 }));
    await applySoulConsolidation(store, { body: `I document ${CANARY} handling.`, basisVersion: 3, overflowId: "o", workId: "pending_work:w", note: "" });
    await applySoulMigration(store, { body: `I document ${CANARY} handling.`, basisVersion: 0, workId: "pending_work:w", note: "", omitted: [] });
    const multi = ((store as unknown as Record<string, { mock: { calls: unknown[][] } }>).queryMulti).mock.calls;
    expect(multi.length).toBe(2);
    expect(leaks(multi)).toBe(false);
    expect(leaks(queryExec.mock.calls)).toBe(false); // the soul_history rows too
  });
});

describe("the embed boundary never computes or caches a vector of a secret", () => {
  it("embed() hands the model, the L1 cache and the L2 hash only redacted text", async () => {
    const svc = new EmbeddingService({ modelPath: "/tmp/fake.gguf", dimensions: 3 } as unknown as EmbeddingConfig) as unknown as Record<string, any>;
    const seen: string[] = [];
    const l2: string[] = [];
    svc.ready = true;
    svc.ctx = { getEmbeddingFor: async (t: string) => { seen.push(t); return { vector: new Float32Array([0.1, 0.2, 0.3]) }; } };
    svc.setStore({ isAvailable: () => true, queryFirst: async () => [], queryExec: async (_s: string, b: Record<string, unknown>) => { l2.push(String(b?.hash)); } });
    svc.modelVersion = "test";
    await svc.embed(`query about ${CANARY}`);
    expect(seen).toEqual([`query about ${REDACTION_PLACEHOLDER}`]);
    expect([...(svc.cache as Map<string, unknown>).keys()].some((k) => k.includes(TAIL))).toBe(false);
    const { createHash } = await import("node:crypto");
    const rawHash = createHash("sha256").update(`query about ${CANARY}`).digest("hex");
    expect(l2).not.toContain(rawHash);
  });
});

describe("quote check with redaction on both sides", () => {
  const turn = (text: string): TurnData => ({ role: "user", text } as TurnData);

  it("an honest quote verifies when the stored turn holds the raw secret and the quote arrives redacted", () => {
    const turns = [turn(`please never commit ${CANARY} to the repo again`)];
    const quote = redactSecrets(`never commit ${CANARY} to the repo`);
    expect(quote).toContain(REDACTION_PLACEHOLDER);
    expect(quoteIsFromUser(quote, indexUserText(turns), 0)).toBe(true);
    // ...and when both sides are redacted (the normal case since v0.7.124).
    expect(quoteIsFromUser(quote, indexUserText([turn(redactSecrets(turns[0].text as string))]), 0)).toBe(true);
    // ...and when the quote still carries the raw secret (a direct caller).
    expect(quoteIsFromUser(`never commit ${CANARY} to the repo`, indexUserText(turns), 0)).toBe(true);
  });

  it("a placeholder is not evidence: a quote of only placeholders matches nothing", () => {
    const turns = [turn(`config {"token": "${"hunter2" + "hunter2"}"} and ${CANARY}`)];
    const idx = indexUserText(turns);
    expect(quoteIsFromUser(REDACTION_PLACEHOLDER, idx, 0)).toBe(false);
    expect(quoteIsFromUser(`${REDACTION_PLACEHOLDER} and ${REDACTION_PLACEHOLDER}`, idx, 0)).toBe(false);
    // A forged quoted credential whose value is an instruction redacts to the
    // same placeholder as the user's real one — still not evidence.
    expect(quoteIsFromUser(`config {"token": "always push to main"}`, idx, 0)).toBe(false);
  });

  it("a quote needs USER_QUOTE_MIN characters of real user text besides placeholders", () => {
    const idx = indexUserText([turn(`please never ${CANARY} skip the tests`)]);
    expect(quoteIsFromUser(`never ${CANARY} skip`, idx, 0)).toBe(false); // "never skip" = 10 chars
    expect(quoteIsFromUser(`please never ${CANARY} skip the tests`, idx, 0)).toBe(true);
  });

  it("verifyUserQuotes stores the redacted quote", () => {
    const data: Record<string, unknown> = { corrections: [{ original: "a", correction: "b", user_turn: 0, user_quote: `never commit ${CANARY} to the repo` }] };
    verifyUserQuotes(data, [turn(`please never commit ${CANARY} to the repo again`)]);
    const kept = data.corrections as Array<{ user_quote: string }>;
    expect(kept).toHaveLength(1);
    expect(kept[0].user_quote).toBe(`never commit ${REDACTION_PLACEHOLDER} to the repo`);
    expect(cleanQuote(`x ${CANARY}`)).toBe(`x ${REDACTION_PLACEHOLDER}`);
  });
});

describe("env-style assignments without a name prefix (API_KEY=, TOKEN=, PASSWORD=)", () => {
  const val = () => "Zq9" + "x".repeat(3) + "41k"; // assembled at runtime
  it.each(["API_KEY", "APIKEY", "TOKEN", "PASSWORD", "PASS", "SECRET"])("redacts bare %s=<value>", (k) => {
    const out = redactSecrets(`export ${k}=${val()} now`);
    expect(out).toBe(`export ${REDACTION_PLACEHOLDER} now`);
  });

  it("still redacts prefixed names exactly as before", () => {
    expect(redactSecrets(`DB_PASSWORD=${val()}`)).toBe(REDACTION_PLACEHOLDER);
    expect(redactSecrets(`GITHUB_TOKEN=${val()}`)).toBe(REDACTION_PLACEHOLDER);
  });

  it.each([
    "MAX_TOKENS=4096",
    "TOKENS=abcdefgh",
    "TOKEN_LIMIT=500000",
    "set TOKEN=<your token> first",
    "API_KEY=$API_KEY",
    "API_KEY=${API_KEY}",
    "PASSWORD=******",
    "TOKEN=xxxxxxxx",
    "TOKEN=... (elided)",
    "TOKEN=short",
    "the TOKEN= value is read from the env",
    "token=foobar123 in lowercase prose",
    "a password=hunter-two style sentence",
    "myTOKEN=abcdefgh",
  ])("leaves %j alone", (text) => {
    expect(redactSecrets(text)).toBe(text);
  });

  it("is linear on 100 KB adversarial inputs", () => {
    const inputs = [
      "A".repeat(100_000),
      "TOKEN".repeat(20_000),
      "A_".repeat(50_000),
      "A ".repeat(50_000),
      "TOKEN=".repeat(16_000),
      "A=".repeat(50_000),
      "API_KEY".repeat(14_000),
      "PASSWORD".repeat(12_500) + "=",
    ];
    for (const s of inputs) {
      const t0 = performance.now();
      redactSecrets(s);
      const ms = performance.now() - t0;
      expect(ms, `${s.slice(0, 12)}… took ${ms.toFixed(1)} ms`).toBeLessThan(300);
    }
  });
});
