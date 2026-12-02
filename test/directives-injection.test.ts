/**
 * Directive delivery policy (2026-09-24).
 *
 * Before: the wrapper rendered tier 0 under a plain "CORE DIRECTIVES" heading
 * on every turn and pre-marked the tier injected, so the <active_directives>
 * block the prompt templates tell the model to scan was never emitted; tier 1
 * rendered once per session inside <recalled_memory>. Now both tiers render
 * as their tagged blocks, verbatim, ahead of the envelope — in full on the
 * first prompt, after compaction, after any core_memory change, and every N
 * prompts; on other prompts a one-line reminder points at the copy in context.
 * No DB — CI-safe.
 */
import { describe, it, expect } from "vitest";
import { SessionState } from "../src/engine/state.js";
import {
  directivesDue,
  buildDirectivesSection,
  resolveDirectivesRefreshTurns,
  DEFAULT_DIRECTIVES_REFRESH_TURNS,
} from "../src/engine/graph-context.js";
import type { CoreMemoryEntry } from "../src/engine/surreal.js";

function entry(id: string, priority: number, text: string, tier = 0, category = "rules"): CoreMemoryEntry {
  return { id, text, category, priority, tier, active: true };
}

function freshSession(): SessionState {
  const s = new SessionState("sess-1", "sess-1");
  s.agentId = "agent:a1"; s.projectId = "project:p1"; s.taskId = "task:t1";
  s.promptSeq = 1; // first UserPromptSubmit already bumped it
  return s;
}

const T0 = [entry("core_memory:r1", 100, "RULE ONE: do the thorough thing, every time, no exceptions."), entry("core_memory:r2", 90, "RULE TWO: verify before claiming done.")];
const T1 = [entry("core_memory:s1", 80, "SESSION: working on the auth refactor.", 1, "general")];

describe("directivesDue", () => {
  it("is due on the first prompt of a context window", () => {
    expect(directivesDue(freshSession(), 10)).toBe(true);
  });

  it("is not due on the next prompt after a full injection, and is due again after the refresh interval", () => {
    const s = freshSession();
    buildDirectivesSection(s, T0, T1, "full", 10);
    s.promptSeq = 2;
    expect(directivesDue(s, 10)).toBe(false);
    s.promptSeq = 10;
    expect(directivesDue(s, 10)).toBe(false);
    s.promptSeq = 11;
    expect(directivesDue(s, 10)).toBe(true);
  });

  it("refresh 1 = every prompt; refresh 0 = only when something invalidates the tier", () => {
    const s = freshSession();
    buildDirectivesSection(s, T0, T1, "full", 1);
    s.promptSeq = 2;
    expect(directivesDue(s, 1)).toBe(true);
    s.promptSeq = 500;
    expect(directivesDue(s, 0)).toBe(false);
    s.injectedSections.delete("tier0"); // what core_memory add/update/deactivate does
    expect(directivesDue(s, 0)).toBe(true);
  });

  it("is due after compaction clears injectedSections (PostCompact contract)", () => {
    const s = freshSession();
    buildDirectivesSection(s, T0, T1, "full", 10);
    s.promptSeq = 2;
    s.injectedSections.clear();
    expect(directivesDue(s, 10)).toBe(true);
  });
});

describe("buildDirectivesSection — full mode", () => {
  it("emits the tagged blocks the templates name, verbatim, plus the pillars", () => {
    const s = freshSession();
    const out = buildDirectivesSection(s, T0, T1, "full", 10)!;
    expect(out).toContain("GRAPH PILLARS: Agent: agent:a1 | Project: project:p1 | Task: task:t1");
    expect(out).toContain("<active_directives>");
    expect(out).toContain("</active_directives>");
    expect(out).toContain("<session_directives>");
    expect(out).toContain("</session_directives>");
    for (const e of [...T0, ...T1]) expect(out).toContain(e.text);
    expect(out).not.toContain("CORE DIRECTIVES");
    expect(out).not.toContain("...");
  });

  it("marks both tiers injected and stamps the prompt sequence and counts", () => {
    const s = freshSession();
    s.promptSeq = 7;
    buildDirectivesSection(s, T0, T1, "full", 10);
    expect(s.injectedSections.has("tier0")).toBe(true);
    expect(s.injectedSections.has("tier1")).toBe(true);
    expect(s.directivesInjectedAtSeq).toBe(7);
    expect(s.directivesInjectedCounts).toEqual({ tier0: 2, tier1: 1 });
  });

  it("omits an empty tier-1 block entirely", () => {
    const s = freshSession();
    const out = buildDirectivesSection(s, T0, [], "full", 10)!;
    expect(out).toContain("<active_directives>");
    expect(out).not.toContain("<session_directives>");
  });

  it("renders a BUDGET NOTICE instead of silently dropping when a tier is over budget", () => {
    const prev = process.env.LAQRUMCODE_TIER0_BUDGET_CHARS;
    try {
      process.env.LAQRUMCODE_TIER0_BUDGET_CHARS = String(T0[0].text.length + 6);
      const out = buildDirectivesSection(freshSession(), T0, [], "full", 10)!;
      expect(out).toContain(`  - ${T0[0].text}`);
      expect(out).not.toContain(`  - ${T0[1].text}`); // not rendered as a directive…
      expect(out).toContain("[BUDGET NOTICE] 1 directive(s) NOT shown");
      expect(out).toContain("core_memory:r2 (p90, 38 chars, \"RULE TWO: verify before claiming done.…\")"); // …but named in the notice
    } finally {
      if (prev === undefined) delete process.env.LAQRUMCODE_TIER0_BUDGET_CHARS;
      else process.env.LAQRUMCODE_TIER0_BUDGET_CHARS = prev;
    }
  });
});

describe("buildDirectivesSection — reminder mode", () => {
  it("points at the in-context copy with counts, age and the refresh cadence", () => {
    const s = freshSession();
    buildDirectivesSection(s, T0, T1, "full", 10);
    s.promptSeq = 4;
    const out = buildDirectivesSection(s, null, null, "reminder", 10)!;
    expect(out).toContain("GRAPH PILLARS");
    expect(out).toContain("ACTIVE DIRECTIVES: the full <active_directives> block (2 tier-0 rules) and <session_directives> block (1) were injected verbatim 3 prompts ago");
    expect(out).toContain("remain binding this turn");
    expect(out).toContain("every 10 prompts");
    expect(out).not.toContain("</active_directives>");
  });

  it("does not mention session directives when there were none", () => {
    const s = freshSession();
    buildDirectivesSection(s, T0, [], "full", 0);
    s.promptSeq = 2;
    const out = buildDirectivesSection(s, null, null, "reminder", 0)!;
    expect(out).toContain("(2 tier-0 rules) was injected verbatim 1 prompt ago");
    expect(out).not.toContain("<session_directives>");
    expect(out).not.toContain("every 0 prompts");
  });
});

describe("resolveDirectivesRefreshTurns", () => {
  it("defaults, accepts 0/1/N, rejects garbage", () => {
    expect(resolveDirectivesRefreshTurns({})).toBe(DEFAULT_DIRECTIVES_REFRESH_TURNS);
    expect(resolveDirectivesRefreshTurns({ LAQRUMCODE_DIRECTIVES_REFRESH_TURNS: "0" })).toBe(0);
    expect(resolveDirectivesRefreshTurns({ LAQRUMCODE_DIRECTIVES_REFRESH_TURNS: "1" })).toBe(1);
    expect(resolveDirectivesRefreshTurns({ LAQRUMCODE_DIRECTIVES_REFRESH_TURNS: "25.9" })).toBe(25);
    expect(resolveDirectivesRefreshTurns({ LAQRUMCODE_DIRECTIVES_REFRESH_TURNS: "-3" })).toBe(DEFAULT_DIRECTIVES_REFRESH_TURNS);
    expect(resolveDirectivesRefreshTurns({ LAQRUMCODE_DIRECTIVES_REFRESH_TURNS: "x" })).toBe(DEFAULT_DIRECTIVES_REFRESH_TURNS);
  });
});

describe("source guards", () => {
  it("the main retrieval path diversifies with MMR, not only the cache-hit path", async () => {
    const fs = await import("node:fs/promises");
    const src = await fs.readFile("src/engine/graph-context.ts", "utf8");
    const calls = src.match(/mmrReorder\(reranked\)/g) ?? [];
    expect(calls.length).toBe(2);
  });

  it("the wrapper builds directives before the deadline race so a timed-out turn still gets its rules", async () => {
    const fs = await import("node:fs/promises");
    const src = await fs.readFile("src/engine/graph-context.ts", "utf8");
    // Soul v2: the full delivery also passes the live soul mode (legacy rows
    // vs <self_knowledge>); still built before the race.
    const directives = src.indexOf("buildDirectivesSection(session, t0, t1, \"full\", undefined, soulMode)");
    const race = src.indexOf("graphTransformInner(messages, session, store, embeddings, contextWindow, budgets, signal, stageTrace, rerankDeadlineAt)");
    expect(directives).toBeGreaterThan(0);
    expect(race).toBeGreaterThan(directives);
    expect(src).toContain("systemPromptSection,\n    };"); // attached on the passthrough return
  });
});
