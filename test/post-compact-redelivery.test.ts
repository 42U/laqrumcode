/**
 * After compaction the directives and <self_knowledge> must reach the model in
 * full. PostCompact has a single hook command, whose output Claude Code
 * replaces with a preview past 10,000 chars, so:
 *   - (2026-12 review finding 11) PostCompact assembles WITHOUT the system
 *     section: it used to send the full directives and soul block too, so the
 *     model first saw a cut <active_directives> head;
 *   - the handler un-marks what the transform marked delivered, and the next
 *     UserPromptSubmit (16 part commands) re-delivers rules and soul in full —
 *     checked end to end below with the real assembler and transform.
 */
import { describe, it, expect, vi } from "vitest";

vi.mock("../src/engine/orchestrator.js", () => ({ preflight: vi.fn(async () => ({ config: {} })) }));

const { handlePostCompact } = await import("../src/hook-handlers/post-compact.js");
const { assembleContextString } = await import("../src/context-assembler.js");
const { SessionState } = await import("../src/engine/state.js");

const RULE = "Rule one: verify before claiming done.";
const SOUL_BODY = "I am the consolidated soul and I check my work.";

/** A store with one tier-0 rule and a live v2 soul; every other read is empty. */
function mockStore() {
  return {
    isAvailable: () => true,
    getAllCoreMemory: vi.fn(async (tier?: number) => (tier === 0
      ? [{ id: "core_memory:r1", text: RULE, category: "rules", priority: 95, tier: 0, active: true }]
      : [])),
    queryFirst: vi.fn(async (sql: string) => (sql.includes("FROM soul:laqrumbrain")
      ? [{ format: 2, migration_state: "done", version: 3, body: SOUL_BODY, entries: [] }]
      : [])),
    queryMulti: vi.fn(async () => undefined),
    queryExec: vi.fn(async () => undefined),
  } as any;
}
const embeddings = { isAvailable: () => true, embed: vi.fn(async () => { throw new Error("no model in this test"); }) } as any;

describe("PostCompact leaves the full re-delivery to the next prompt", () => {
  it("the PostCompact output carries no directives or soul block, and the delivered flags are cleared", async () => {
    const s = new SessionState("pc", "pc");
    s.lastUserText = "continue";
    s.injectedSections.add("tier0");
    s.injectedSections.add("soul");
    const state = { getSession: () => s, store: mockStore(), embeddings } as any;
    const out = JSON.stringify(await handlePostCompact(state, { session_id: "pc" }));
    expect(out).not.toContain("<active_directives>");
    expect(out).not.toContain(RULE);
    expect(out).not.toContain("<self_knowledge>");
    expect(out).not.toContain(SOUL_BODY);
    expect(s.injectedSections.has("tier0")).toBe(false);
    expect(s.injectedSections.has("tier1")).toBe(false);
    expect(s.injectedSections.has("soul")).toBe(false);
  });

  it("the next prompt then delivers the rules and the soul in full (the guarantee PostCompact relies on)", async () => {
    const s = new SessionState("pc2", "pc2");
    const store = mockStore();
    const state = { getSession: () => s, store, embeddings } as any;
    // a session that already had everything delivered once
    s.promptSeq = 1;
    const first = await assembleContextString(state, s, "hello");
    expect(first).toContain(RULE);
    expect(first).toContain(SOUL_BODY);
    s.promptSeq = 2;
    const second = await assembleContextString(state, s, "and then");
    expect(second ?? "").not.toContain(RULE); // only the one-line reminder now
    expect(second ?? "").not.toContain(SOUL_BODY);
    // compaction
    s.lastUserText = "and then";
    await handlePostCompact(state, { session_id: "pc2" });
    // next prompt: full rules and the soul block again
    s.promptSeq = 3;
    const after = await assembleContextString(state, s, "continue");
    expect(after).toContain("<active_directives>");
    expect(after).toContain(RULE);
    expect(after).toContain("<self_knowledge>");
    expect(after).toContain(SOUL_BODY);
  });

  it("the wakeup is never placed in PostCompact output (it belongs to the first prompts)", async () => {
    const s = new SessionState("pc3", "pc3");
    s.lastUserText = "continue";
    s._wakeupPromise = Promise.resolve("[DEPTH]\nwake marker");
    const state = { getSession: () => s, store: mockStore(), embeddings } as any;
    const out = JSON.stringify(await handlePostCompact(state, { session_id: "pc3" }));
    expect(out).not.toContain("wake marker");
    expect(s._wakeupInContext).toBeUndefined();
  });
});
