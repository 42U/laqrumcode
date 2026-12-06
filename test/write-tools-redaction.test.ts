/**
 * Write-path redaction at the MCP tool boundary (design §2, layer A).
 *
 *  1. Every tool in MCP_TOOLS is classified in exactly one of WRITE_TOOLS /
 *     READ_TOOLS. THIS is the test that fails when a tool is added without
 *     being classified.
 *  2. Every write tool, called through the guarded dispatcher
 *     (runGuardedTool + the real handler) with a secret canary in every string
 *     field, against a recording store and embedder: the canary reaches no
 *     store method argument, no query parameter and no embed() argument —
 *     while the redacted text demonstrably does reach the store.
 *  3. Identifiers in tool arguments (record ids, work ids, UUIDs, sha256 keys,
 *     paths, enums) pass through unchanged.
 *  4. Both production dispatchers route through runGuardedTool.
 */
import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

// Keep the privacy config out of the real home directory.
vi.mock("../src/engine/redact.js", async (importActual) => {
  const actual = await importActual<typeof import("../src/engine/redact.js")>();
  return {
    ...actual,
    loadPrivacyConfig: () => ({ redactPatterns: [...actual.SECRET_PATTERNS], ignorePaths: [], ignoreProjects: [] }),
  };
});

import { MCP_TOOLS, WRITE_TOOLS, READ_TOOLS, WRITE_TOOL_IDENTIFIER_FIELDS, READ_TOOL_IDENTIFIER_FIELDS, READ_TOOL_QUERY_FIELDS, type McpToolName } from "../src/shared/tool-defs.js";
import { runGuardedTool, redactToolArgs, identifierFields, REDACT_MAX_DEPTH, REDACT_MAX_NODES, type GuardedToolResult } from "../src/engine/write-guard.js";
import { REDACTION_PLACEHOLDER } from "../src/engine/redact.js";
import { handleRecordFinding } from "../src/tools/record-finding.js";
import { handleCoreMemory } from "../src/tools/core-memory.js";
import { handleCommitWorkResults, handleCreateKnowledgeGems } from "../src/tools/pending-work.js";
import { handleLinkHierarchy } from "../src/tools/link-hierarchy.js";
import { handleSupersede } from "../src/tools/supersede.js";
import { handleRecordRetrievalFeedback } from "../src/tools/record-retrieval-feedback.js";
import { handleCreateSkill } from "../src/tools/create-skill.js";
import { handleUpdateSkill } from "../src/tools/update-skill.js";
import type { GlobalPluginState, SessionState } from "../src/engine/state.js";

const REPO = resolve(__dirname, "..");

// Canaries are assembled at runtime so no secret-shaped literal sits in the
// repository. Two provider shapes, so a single pattern regression cannot hide.
const CANARY = "ghp_" + "Q".repeat(36);
const CANARY2 = "sk_live_" + "W".repeat(24);
const CANARY_TAILS = ["Q".repeat(20), "W".repeat(20)];
const has = (s: string) => CANARY_TAILS.some((t) => s.includes(t));
const c = (label: string) => `${label} uses ${CANARY} and ${CANARY2} here`;

const MEM_ID = "memory:" + "k3x9m2p7q1w8e5r4t6y0"; // 20-char SurrealDB id shape
const WORK_ID = "pending_work:" + "a1b2c3d4e5f6g7h8i9j0";
const CORE_ID = "core_memory:" + "z9y8x7w6v5u4t3s2r1q0";
const SKILL_ID = "skill:" + "m1n2b3v4c5x6z7l8k9j0";

type Call = { method: string; args: unknown[] };

function serialise(v: unknown): string {
  try {
    return JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? String(x) : x)) ?? String(v);
  } catch {
    return String(v);
  }
}

/** A store that records every method call (name + arguments) and answers
 *  with plausible defaults, so each handler runs its write path for real. */
function recordingState() {
  const calls: Call[] = [];
  const embedArgs: string[] = [];
  const quoteTurn = `please never commit ${CANARY} to the repo again, ok?`;
  const queryFirst = async (sql: string, _b?: Record<string, unknown>) => {
    if (sql.includes("UPDATE pending_work:") && sql.includes('status = "committing"')) {
      return [{ id: WORK_ID, work_type: "coalesced_extraction", session_id: "sess-a", project_id: "project:a" }];
    }
    if (sql.includes("committing_token") && sql.startsWith("SELECT")) return [{ id: WORK_ID }];
    if (/FROM skill\s+WHERE name = \$name AND \(active/.test(sql)) {
      return [{ id: SKILL_ID, description: "an older description", body: "an older body that is long enough" }];
    }
    if (/\bRETURN (id|AFTER|BEFORE)\b/.test(sql)) return [{ id: "x:aaaaaaaaaaaaaaaaaaaa" }];
    return [];
  };
  const answers: Record<string, (...a: any[]) => unknown> = {
    queryFirst,
    queryExec: async () => undefined,
    queryBatch: async (stmts: string[]) => stmts.map(() => [{ id: MEM_ID }]),
    queryMulti: async () => ({}),
    createMemory: async () => "memory:bbbbbbbbbbbbbbbbbbbb",
    createCoreMemory: async () => CORE_ID,
    updateCoreMemory: async () => true,
    deleteCoreMemory: async () => undefined,
    getAllCoreMemory: async () => [{ id: CORE_ID, text: "an older directive", category: "rules", priority: 50, tier: 1, active: true }],
    createMonologue: async () => "monologue:cccccccccccccccccccc",
    upsertConcept: async () => ({ id: "concept:dddddddddddddddddddd", existed: false }),
    createArtifact: async () => ({ id: "artifact:eeeeeeeeeeeeeeeeeeee", existed: false }),
    relate: async () => true,
    vectorSearch: async () => [],
    getSessionTurnsRich: async () => [{ role: "user", text: quoteTurn, tool_name: null }],
  };
  const SYNC: Record<string, unknown> = { isAvailable: () => true, clearReflectionCache: () => undefined };
  const store = new Proxy({}, {
    get(_t, prop: string) {
      if (prop in SYNC) return SYNC[prop];
      if (prop === "then") return undefined;
      return (...args: unknown[]) => {
        calls.push({ method: prop, args });
        const fn = answers[prop];
        return Promise.resolve(fn ? fn(...args) : undefined);
      };
    },
  });
  const embeddings = {
    isAvailable: () => true,
    embed: async (t: string) => { embedArgs.push(t); return Array.from({ length: 8 }, (_, i) => i / 8); },
    embedBatch: async (ts: string[]) => ts.map((t) => { embedArgs.push(t); return [0.5]; }),
  };
  const state = {
    store,
    embeddings,
    config: { thresholds: {} },
    onSessionRemoved: () => undefined,
    getSession: () => undefined,
  } as unknown as GlobalPluginState;
  const session = {
    sessionId: "sess-a", sessionKey: "sess-a", projectId: "project:a", surrealSessionId: "session:ffffffffffffffffffff",
    cwd: "/work/app", userTurnCount: 3,
  } as unknown as SessionState;
  return { state, session, calls, embedArgs };
}

/** Mirrors the production dispatchers: the guarded call inside the same
 *  try/catch that turns a thrown handler error into result text. */
async function dispatch(name: string, args: Record<string, unknown>, invoke: (a: Record<string, unknown>) => Promise<{ content: Array<{ type: "text"; text: string }> }>) {
  try {
    return { threw: false, res: await runGuardedTool(name, args, invoke) };
  } catch (err) {
    return { threw: true, res: { content: [{ type: "text" as const, text: `Tool ${name} failed: ${err instanceof Error ? err.message : String(err)}` }] } };
  }
}

type Handler = (s: GlobalPluginState, ss: SessionState, a: Record<string, unknown>) => Promise<{ content: Array<{ type: "text"; text: string }> }>;

/** For each write tool: its real handler, args that carry the canary in every
 *  string field (`all`), and args whose ids/enums/names stay valid so the
 *  handler reaches its writes (`valid`). `proof` names the store method whose
 *  arguments must carry the placeholder — evidence the text flowed through. */
const FIXTURES: Record<string, { handler: Handler; all: Record<string, unknown>; valid: Record<string, unknown>; proof: string }> = {
  record_finding: {
    handler: handleRecordFinding,
    all: { finding_type: c("type"), text: c("finding"), why: c("why"), importance: 7 },
    valid: { finding_type: "decision", text: c("we decided"), why: c("because") },
    proof: "createMemory",
  },
  core_memory: {
    handler: handleCoreMemory,
    all: { action: c("action"), tier: 1, category: c("cat"), text: c("directive"), priority: 50, id: c("id") },
    valid: { action: "add", tier: 1, category: "rules", text: c("always remember the key"), priority: 50 },
    proof: "createCoreMemory",
  },
  commit_work_results: {
    handler: handleCommitWorkResults,
    all: { work_id: c("work"), results: c("results") },
    valid: {
      work_id: WORK_ID,
      // As a JSON string: the guard parses it and redacts leaf by leaf.
      results: JSON.stringify({
        concepts: [{ name: c("concept name"), content: c("concept content"), searchTerms: [c("term")] }],
        corrections: [{
          original: c("old"), correction: c("new"), context: c("ctx"),
          user_turn: 0, user_quote: `please never commit ${CANARY} to the repo again`,
        }],
        preferences: [{ preference: c("pref"), evidence: c("ev"), user_turn: 0, user_quote: `never commit ${CANARY} to the repo` }],
        decisions: [{ decision: c("decision"), rationale: c("why"), alternatives_considered: c("alt") }],
        monologue: [{ category: "insight", content: c("mono") }],
        artifacts: [{ path: "/work/app/src/a.ts", action: "modified", summary: c("summary") }],
        skills: [{ name: "deploy-flow", steps: [c("step one"), c("step two")], trigger_context: c("trigger") }],
        handoff_note: c("handoff note with enough text"),
        reflection: c("a reflection about the session that is long enough to keep"),
      }),
    },
    proof: "createMemory",
  },
  create_knowledge_gems: {
    handler: handleCreateKnowledgeGems,
    all: {
      source: c("src"), source_type: c("type"), source_description: c("desc"),
      gems: [{ name: c("gem"), content: c("content") }], links: [{ from: c("a"), to: c("b"), edge: c("e") }],
    },
    valid: {
      source: "docs/guide.md", source_type: "document", source_description: c("desc"),
      gems: [{ name: "gem one", content: c("gem content") }, { name: "gem two", content: c("other content") }],
      links: [{ from: "gem one", to: "gem two", edge: "related_to" }],
    },
    proof: "upsertConcept",
  },
  link_hierarchy: {
    handler: handleLinkHierarchy,
    all: { parent: c("parent"), child: c("child"), source: c("src") },
    valid: { parent: c("parent concept"), child: c("child concept"), source: "manual" },
    proof: "upsertConcept",
  },
  supersede: {
    handler: handleSupersede,
    all: { old_id: c("oid"), old_text: c("old"), new_text: c("new"), importance: 9 },
    valid: { old_text: c("the old belief"), new_text: c("the new understanding") },
    proof: "createMemory",
  },
  record_retrieval_feedback: {
    handler: handleRecordRetrievalFeedback,
    all: { memory_id: c("mid"), signal: c("sig"), reason: c("reason") },
    valid: { memory_id: MEM_ID, signal: "irrelevant", reason: c("it leaked") },
    proof: "queryBatch",
  },
  create_skill: {
    handler: handleCreateSkill,
    all: { name: c("n"), description: c("d"), body: c("body") + " ".repeat(30), preconditions: c("pre"), postconditions: c("post"), steps: [c("s"), { tool: c("t"), description: c("d"), argsPattern: c("p") }] },
    valid: { name: "my-local-flow", description: c("describe"), body: c("a body that is long enough"), preconditions: c("pre"), postconditions: c("post"), steps: [c("s1"), { tool: "Bash", description: c("d"), argsPattern: c("p") }] },
    proof: "queryFirst",
  },
  update_skill: {
    handler: handleUpdateSkill,
    all: { name: c("n"), body: c("body") + " ".repeat(30), description: c("d"), preconditions: c("pre"), postconditions: c("post"), steps: [c("s")] },
    valid: { name: "my-local-flow", body: c("a body that is long enough"), description: c("d"), preconditions: c("pre"), postconditions: c("post"), steps: [c("s")] },
    proof: "queryFirst",
  },
};

describe("tool classification", () => {
  it("every MCP tool is in exactly one of WRITE_TOOLS / READ_TOOLS (fails when a tool is added unclassified)", () => {
    const problems: string[] = [];
    for (const t of MCP_TOOLS) {
      const w = WRITE_TOOLS.has(t.name);
      const r = READ_TOOLS.has(t.name);
      if (w && r) problems.push(`${t.name} is in BOTH WRITE_TOOLS and READ_TOOLS`);
      if (!w && !r) problems.push(`${t.name} is in NEITHER set — add it to WRITE_TOOLS (its arguments can be stored) or READ_TOOLS (nothing it receives is stored) in src/shared/tool-defs.ts`);
    }
    const names = new Set<string>(MCP_TOOLS.map((t) => t.name));
    for (const n of [...WRITE_TOOLS, ...READ_TOOLS]) if (!names.has(n)) problems.push(`${n} is classified but is not an MCP tool`);
    expect(problems, problems.join("\n")).toEqual([]);
  });

  // 2026-12-01: fetch_pending_work gained `segment` (segmented delivery of
  // large items). It is an identifier: declared, and kept even if the tool is
  // ever reclassified as a write tool.
  it("read-tool identifier fields are declared for read tools only, name real arguments, and include fetch_pending_work.segment", () => {
    expect(READ_TOOL_IDENTIFIER_FIELDS.fetch_pending_work).toEqual(["segment"]);
    for (const [tool, fields] of Object.entries(READ_TOOL_IDENTIFIER_FIELDS)) {
      expect(READ_TOOLS.has(tool as McpToolName), tool).toBe(true);
      const props = Object.keys((MCP_TOOLS.find((t) => t.name === tool)!.inputSchema as { properties?: object }).properties ?? {});
      for (const f of fields) expect(props, `${tool}.${f}`).toContain(f);
      for (const f of fields) expect(identifierFields(tool).has(f)).toBe(true);
    }
  });

  it("every write tool has a canary fixture below (a new write tool must add one)", () => {
    expect([...WRITE_TOOLS].sort()).toEqual(Object.keys(FIXTURES).sort());
  });
});

describe("canary through the guarded dispatcher, per write tool", () => {
  for (const name of Object.keys(FIXTURES) as McpToolName[]) {
    const fx = FIXTURES[name];
    for (const variant of ["all", "valid"] as const) {
      it(`${name} (${variant} fields carry the canary): no store argument and no embed() argument contains it`, async () => {
        const { state, session, calls, embedArgs } = recordingState();
        const { threw, res } = await dispatch(name, fx[variant], (a) => fx.handler(state, session, a));
        // A valid call must not throw; the all-canary call may — the error
        // text is checked.
        if (variant === "valid") expect(threw).toBe(false);
        // Review 2026-12 (findings 5/11): identifiers are never rewritten, so
        // when the canary sits in an identifier argument the call is REFUSED
        // (it used to be renamed to the placeholder) and nothing runs.
        const refusedForIdentifier = variant === "all" && (WRITE_TOOL_IDENTIFIER_FIELDS[name] ?? []).length > 0;
        if (refusedForIdentifier) {
          expect((res as GuardedToolResult).isError).toBe(true);
          expect(res.content[0].text).toMatch(/^Refused: ".+" (is an identifier|are identifiers)/);
          expect(calls).toEqual([]);
        }

        const leaked = calls.filter((k) => has(serialise(k.args)));
        expect(leaked.map((k) => `${k.method}: ${serialise(k.args).slice(0, 200)}`)).toEqual([]);
        expect(embedArgs.filter(has)).toEqual([]);
        // Nor does the tool echo it back.
        expect(res.content.map((b) => b.text).filter(has)).toEqual([]);
        // The operator sees that something was redacted, and where.
        if (!threw && !refusedForIdentifier) expect(res.content[res.content.length - 1].text).toMatch(/^redactions: \d+ in "/);

        if (variant === "valid") {
          // The handler really reached its write, with the redacted text.
          const proof = calls.filter((k) => k.method === fx.proof && serialise(k.args).includes(REDACTION_PLACEHOLDER));
          expect(proof.length, `${name}: expected a ${fx.proof} call carrying the placeholder`).toBeGreaterThan(0);
        }
      });
    }
  }

  it("commit_work_results: an honest quote of a user turn that held the raw secret still verifies", async () => {
    // The stored turn has the raw canary (ingested before redaction existed);
    // the quote reaches the check redacted. Both sides are redacted the same
    // way, so the correction is kept and written.
    const { state, session, calls } = recordingState();
    const res = await runGuardedTool("commit_work_results", FIXTURES.commit_work_results.valid, (a) => handleCommitWorkResults(state, session, a));
    const out = JSON.parse(res.content[0].text);
    expect(out.success).toBe(true);
    expect(out.dropped_unverified ?? 0).toBe(0);
    const corrections = calls.filter((k) => k.method === "createMemory" && String(k.args[3]) === "correction");
    expect(corrections.length).toBe(1);
    expect(has(serialise(corrections[0].args))).toBe(false);
  });
});

describe("identifiers in tool arguments survive redaction", () => {
  const ids = {
    memory_id: MEM_ID,
    work_id: WORK_ID,
    id: CORE_ID,
    concept: "concept:c" + "0123456789abcdef0123456789abcde",
    session: "3f2b8c1e-9a4d-4e7f-b6c2-1d0e5a9f8b7c",
    sha256: "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
    path: "/home/someone/work/app/src/engine/write-guard.ts",
    winPath: "C:\\Users\\someone\\app\\src\\index.ts",
    url: "https://example.com/docs/guide?page=2",
    enumA: "irrelevant",
    enumB: "coalesced_extraction",
    skill: "my-release-checklist",
  };

  it("an argument object of ids, hashes, paths and enums is returned unchanged", () => {
    const { args, count } = redactToolArgs("record_retrieval_feedback", { ...ids, nested: [{ ...ids }] });
    expect(count).toBe(0);
    expect(args).toEqual({ ...ids, nested: [{ ...ids }] });
  });

  it("no built-in pattern matches any id shape this system generates (randomised sweep)", () => {
    const alnum = "abcdefghijklmnopqrstuvwxyz0123456789";
    const hex = "0123456789abcdef";
    const pick = (alpha: string, n: number) => Array.from({ length: n }, () => alpha[Math.floor(Math.random() * alpha.length)]).join("");
    const values: string[] = [];
    for (let i = 0; i < 3000; i++) {
      values.push(`memory:${pick(alnum, 20)}`); // SurrealDB rand id
      values.push(`pending_work:${pick(alnum, 20)}`);
      values.push(`concept:c${pick(hex, 31)}`); // content-hash concept id
      values.push(`${pick(hex, 8)}-${pick(hex, 4)}-4${pick(hex, 3)}-${pick("89ab", 1)}${pick(hex, 3)}-${pick(hex, 12)}`); // UUID v4
      values.push(pick(hex, 64)); // sha256 hex (embedding_cache.text_hash, auth tokens)
    }
    const { args, count } = redactToolArgs("record_finding", { values });
    expect(count).toBe(0);
    expect(args.values).toEqual(values);
  });

  it("the ids reach the store exactly as given (record_retrieval_feedback, core_memory update, commit_work_results)", async () => {
    let r = recordingState();
    await runGuardedTool("record_retrieval_feedback", { memory_id: MEM_ID, signal: "pin", reason: c("r") }, (a) => handleRecordRetrievalFeedback(r.state, r.session, a));
    expect(r.calls.some((k) => k.method === "queryBatch" && serialise(k.args).includes(`"id":"${MEM_ID.split(":")[1]}"`))).toBe(true);

    r = recordingState();
    await runGuardedTool("core_memory", { action: "update", id: CORE_ID, text: c("new text") }, (a) => handleCoreMemory(r.state, r.session, a));
    expect(r.calls.find((k) => k.method === "updateCoreMemory")?.args[0]).toBe(CORE_ID);

    r = recordingState();
    await runGuardedTool("commit_work_results", { work_id: WORK_ID, results: { handoff_note: c("handoff note text") } }, (a) => handleCommitWorkResults(r.state, r.session, a));
    expect(r.calls.some((k) => k.method === "queryFirst" && String(k.args[0]).includes(`UPDATE ${WORK_ID} SET status = "committing"`))).toBe(true);
  });
});

describe("runGuardedTool behaviour", () => {
  it("read tools get their arguments untouched and no note when the query holds nothing secret-shaped", async () => {
    let seen: Record<string, unknown> | undefined;
    const ok = { content: [{ type: "text" as const, text: "ok" }] };
    const res = await runGuardedTool("recall", { query: "how do we rotate the db password" }, async (a) => { seen = a; return ok; });
    expect(seen?.query).toBe("how do we rotate the db password");
    expect(res).toBe(ok);
  });

  // Changed in review 2026-12 (finding 5): the query still reaches the tool
  // untouched (embed() redacts it, so no secret is embedded or cached), but
  // the result now says the semantic search ran on an altered query.
  it.each(Object.entries(READ_TOOL_QUERY_FIELDS))("%s: a secret-shaped %j is passed through, and the result says the search used it redacted", async (tool, fields) => {
    let seen: Record<string, unknown> | undefined;
    const args = Object.fromEntries(fields.map((f) => [f, c("q")]));
    const res = await runGuardedTool(tool, args, async (a) => { seen = a; return { content: [{ type: "text" as const, text: "results" }] }; });
    expect(seen).toEqual(args);
    expect(res.content).toHaveLength(2);
    expect(res.content[1].text).toMatch(new RegExp(`^note: "${fields[0]}" contained secret-shaped text; the semantic search used it with that text replaced by`));
    expect(has(res.content[1].text)).toBe(false);
  });

  it("fetch_pending_work: `segment` reaches the handler unchanged, and a two-block (segmented) result passes through untouched", async () => {
    let seen: Record<string, unknown> | undefined;
    const segmented = { content: [
      { type: "text" as const, text: "LaqrumCode work item pending_work:a (coalesced_extraction): segment 2 of 3.\n..." },
      { type: "text" as const, text: `{\n "data": "a slice that even holds ${CANARY} as transcript text"\n` },
    ] };
    for (const segment of [2, "2"]) {
      const res = await runGuardedTool("fetch_pending_work", { segment }, async (a) => { seen = a; return segmented; });
      expect(seen).toEqual({ segment });
      expect(res).toBe(segmented); // same object: no note appended, no block rewritten or merged
    }
    // even redacted as if it were a write tool, `segment` is never rewritten:
    // a clean value is kept, a secret-shaped one refuses the call naming it
    expect(redactToolArgs("fetch_pending_work", { segment: "3" }).args).toEqual({ segment: "3" });
    expect(() => redactToolArgs("fetch_pending_work", { segment: `x-${CANARY}` })).toThrow(/"segment" is an identifier/);
  });

  it("an unclassified tool name is treated as a write tool (fail safe)", async () => {
    let seen: Record<string, unknown> | undefined;
    await runGuardedTool("some_future_tool", { text: c("t") }, async (a) => { seen = a; return { content: [] }; });
    expect(has(String(seen?.text))).toBe(false);
  });

  it("no note when nothing was redacted; the result is returned as is", async () => {
    const r = { content: [{ type: "text" as const, text: "{\"ok\":true}" }] };
    expect(await runGuardedTool("record_finding", { text: "plain text" }, async () => r)).toBe(r);
  });

  it("over-limit input is refused and the handler never runs (never stored unredacted)", async () => {
    let deep: unknown = c("leaf");
    for (let i = 0; i < REDACT_MAX_DEPTH + 2; i++) deep = { d: deep };
    const wide = Array.from({ length: REDACT_MAX_NODES + 1 }, () => "x");
    for (const args of [{ results: deep }, { results: wide }]) {
      const handler = vi.fn(async () => ({ content: [{ type: "text" as const, text: "stored" }] }));
      const res = await runGuardedTool("commit_work_results", { work_id: WORK_ID, ...args }, handler);
      expect(handler).not.toHaveBeenCalled();
      expect((res as GuardedToolResult).isError).toBe(true);
      expect(res.content[0].text).toMatch(/^Refused: /);
    }
  });

  it("commit_work_results: a JSON string is parsed before redaction, so a quoted credential cannot break its syntax", () => {
    const results = JSON.stringify({ handoff_note: 'config was {"token": "' + "abcdefgh12345" + '"} for the test' });
    const { args, count } = redactToolArgs("commit_work_results", { work_id: WORK_ID, results });
    expect(count).toBe(1);
    expect(typeof args.results).toBe("object");
    expect((args.results as { handoff_note: string }).handoff_note).toBe(`config was {${REDACTION_PLACEHOLDER}} for the test`);
  });

  it("commit_work_results: a non-JSON string is redacted as text", () => {
    const { args, count } = redactToolArgs("commit_work_results", { work_id: WORK_ID, results: c("plain") });
    expect(count).toBe(2);
    expect(has(String(args.results))).toBe(false);
  });

  it("there is no argument that turns redaction off", async () => {
    let seen: Record<string, unknown> | undefined;
    const sneaky = { text: c("t"), redact: false, no_redact: true, skip_redaction: true, allow: [CANARY] };
    await runGuardedTool("record_finding", sneaky, async (a) => { seen = a; return { content: [] }; });
    expect(has(serialise(seen))).toBe(false);
  });
});

describe("both production dispatchers route through runGuardedTool", () => {
  it("daemon wrapToolHandler invokes handlers only via runGuardedTool", () => {
    const src = readFileSync(resolve(REPO, "src/daemon/index.ts"), "utf8");
    const body = src.slice(src.indexOf("const wrapToolHandler"), src.indexOf("server.register(\"tool.introspect\""));
    expect(body).toMatch(/runGuardedTool\(handlerName, args, \(a\) => handler\(state, session, a\)\)/);
    // The handler is called nowhere else with the raw args.
    expect(body).not.toMatch(/handler\(globalState, session, args\)/);
  });

  it("legacy mcp-server handleToolCall dispatches every tool inside runGuardedTool, with the redacted args", () => {
    const src = readFileSync(resolve(REPO, "src/mcp-server.ts"), "utf8");
    const body = src.slice(src.indexOf("async function handleToolCall"), src.indexOf("// ── Lifecycle"));
    expect(body).toMatch(/runGuardedTool\(name, args, async \(a\) => \{/);
    const calls = [...body.matchAll(/return await (handle\w+)\(([^)]*)\)/g)];
    expect(calls.length).toBe(MCP_TOOLS.length);
    for (const m of calls) expect(m[2], `${m[1]} must receive the guarded args`).toBe("gs, session, a");
  });
});

describe("identifier arguments are never rewritten (WRITE_TOOL_IDENTIFIER_FIELDS)", () => {
  it("has exactly one entry per write tool", () => {
    expect(Object.keys(WRITE_TOOL_IDENTIFIER_FIELDS).sort()).toEqual([...WRITE_TOOLS].sort());
  });

  /** Set `path` ("a.b", "a[]") in a copy of `base` to `value`. */
  function setPath(base: Record<string, unknown>, path: string, value: string): Record<string, unknown> {
    const out = JSON.parse(JSON.stringify(base)) as Record<string, unknown>;
    const parts = path.split(".");
    let cur: unknown = out;
    parts.forEach((raw, i) => {
      const isArr = raw.endsWith("[]");
      const key = isArr ? raw.slice(0, -2) : raw;
      const last = i === parts.length - 1;
      const holder = cur as Record<string, unknown>;
      if (isArr) {
        if (key === "") throw new Error("root arrays are set by the caller");
        if (!Array.isArray(holder[key])) holder[key] = [{}];
        const arr = holder[key] as unknown[];
        if (last) { arr[0] = value; return; }
        if (typeof arr[0] !== "object" || arr[0] === null) arr[0] = {};
        cur = arr[0];
      } else {
        if (last) { holder[key] = value; return; }
        if (typeof holder[key] !== "object" || holder[key] === null) holder[key] = {};
        cur = holder[key];
      }
    });
    return out;
  }
  const argsWith = (tool: string, path: string, value: string): Record<string, unknown> => {
    if (path.startsWith("results[]")) {
      // A causal-graduation result given as a bare array of skills.
      return { work_id: WORK_ID, results: [setPath({}, path.slice("results[].".length), value)] };
    }
    return setPath({ ...(tool === "commit_work_results" ? { work_id: WORK_ID } : {}) }, path, value);
  };

  for (const [tool, fields] of Object.entries(WRITE_TOOL_IDENTIFIER_FIELDS)) {
    for (const field of fields) {
      it(`${tool}.${field}: a clean value reaches the handler byte for byte; a secret-shaped one is refused naming "${field}"`, async () => {
        const clean = "id-value_" + "0123456789";
        let seen: unknown;
        const handler = vi.fn(async (a: Record<string, unknown>) => { seen = a; return { content: [{ type: "text" as const, text: "ok" }] }; });
        await runGuardedTool(tool, argsWith(tool, field, clean), handler);
        expect(handler).toHaveBeenCalledTimes(1);
        expect(serialise(seen)).toContain(`"${clean}"`);

        handler.mockClear();
        const res = await runGuardedTool(tool, argsWith(tool, field, `x-${CANARY}`), handler);
        expect(handler).not.toHaveBeenCalled();
        expect((res as GuardedToolResult).isError).toBe(true);
        expect(res.content[0].text).toContain(`"${field}"`);
        expect(res.content[0].text).toMatch(/never rewritten/);
        expect(has(res.content[0].text)).toBe(false);
      });
    }
  }

  it("create_skill: a secret-shaped name is refused with a clear message (not renamed, not a misleading kebab-case error)", async () => {
    const { state, session, calls } = recordingState();
    const name = "sk-ant-" + "helper" + "Q".repeat(20);
    const res = await runGuardedTool("create_skill", { name, description: "d", body: "a body that is long enough" }, (a) => handleCreateSkill(state, session, a));
    expect((res as GuardedToolResult).isError).toBe(true);
    expect(res.content[0].text).toMatch(/^Refused: "name" is an identifier that holds secret-shaped text/);
    expect(res.content[0].text).not.toMatch(/kebab-case/);
    expect(calls).toEqual([]);
  });

  it("object keys are never rewritten and keys that redact alike do not collapse", async () => {
    let seen: Record<string, unknown> | undefined;
    const results = { handoff_note: "plain", extra: { "API key": "a", "api-key": "b" } };
    await runGuardedTool("commit_work_results", { work_id: WORK_ID, results }, async (a) => { seen = a; return { content: [] }; });
    expect(seen?.results).toEqual(results);
    // A secret-shaped key refuses the call instead.
    const res = await runGuardedTool("commit_work_results", { work_id: WORK_ID, results: { [CANARY]: "v" } }, async () => ({ content: [] }));
    expect((res as GuardedToolResult).isError).toBe(true);
    expect(res.content[0].text).toMatch(/object key/);
    expect(has(res.content[0].text)).toBe(false);
  });

  it("the redaction note names the affected top-level argument(s) only", async () => {
    const res = await runGuardedTool("record_finding", { finding_type: "fact", text: c("t"), why: "no secret here" }, async () => ({ content: [{ type: "text" as const, text: "ok" }] }));
    expect(res.content[1].text).toMatch(/^redactions: 2 in "text" \(/);
    const both = await runGuardedTool("record_finding", { finding_type: "fact", text: c("t"), why: c("w") }, async () => ({ content: [{ type: "text" as const, text: "ok" }] }));
    expect(both.content[1].text).toMatch(/^redactions: 4 in "text", "why" \(/);
  });
});
