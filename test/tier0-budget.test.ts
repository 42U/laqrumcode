/**
 * Tier-0 / tier-1 directive rendering: verbatim, whole-or-omitted, observable.
 *
 * Regression context (2026-09-24): every directive was rendered through a
 * per-item cap (800 chars, scaled to 2400 by priority) against a 22,165-char
 * tier budget derived from the retrieval window. On the founder's install —
 * 32 active rules, 67,993 chars — that cut EVERY rule mid-clause and dropped
 * three outright on every turn, with nothing but a daemon.log line to show for
 * it. A rule the model cannot read is a rule it cannot follow. Directives are
 * now rendered verbatim, the budgets are sized to hold them, and any omission
 * is rendered INTO the block as a BUDGET NOTICE.
 */
import { describe, it, expect } from "vitest";
import {
  applyCoreBudgetVerbose,
  renderTierBlock,
  calcBudgets,
  getTier0BudgetChars,
  getTier1BudgetChars,
  DEFAULT_TIER0_BUDGET_CHARS,
  DEFAULT_TIER1_BUDGET_CHARS,
  DEFAULT_CONTEXT_WINDOW,
  TIER0_ADMISSION_CAP,
  TIER0_RENDER_CEILING,
  getTier0AdmissionCap,
} from "../src/engine/graph-context.js";
import type { CoreMemoryEntry } from "../src/engine/surreal.js";

function entry(id: string, priority: number, chars: number, category = "rules"): CoreMemoryEntry {
  return { id, text: "x".repeat(chars), category, priority, tier: 0, active: true };
}

const BIG_BUDGET = 1_000_000;

describe("directives are never truncated", () => {
  it("renders a 20k-char default-priority rule in full", () => {
    const r = applyCoreBudgetVerbose([entry("rule:long", 50, 20_000)], BIG_BUDGET);
    expect(r.kept).toHaveLength(1);
    expect(r.kept[0].text).toHaveLength(20_000);
    expect(r.kept[0].text.endsWith("...")).toBe(false);
    expect(r.truncated).toEqual([]);
  });

  it("gives priority no influence over an entry's length — only over admission order", () => {
    for (const p of [0, 50, 90, 100]) {
      const r = applyCoreBudgetVerbose([entry(`p${p}`, p, 5_000)], BIG_BUDGET);
      expect(r.kept[0].text).toHaveLength(5_000);
    }
  });

  it("charges each entry its full length plus framing", () => {
    const r = applyCoreBudgetVerbose([entry("a", 50, 100)], 5_000);
    expect(r.budgetChars).toBe(5_000);
    expect(r.usedChars).toBe(106);
  });
});

describe("over budget, entries are omitted whole — never shortened — and reported", () => {
  it("drops the lowest-priority entries when the budget is exhausted", () => {
    const entries = [entry("a", 100, 400), entry("b", 90, 400), entry("c", 10, 400)];
    const r = applyCoreBudgetVerbose(entries, 900);
    expect(r.kept.map((e) => e.id)).toEqual(["a", "b"]);
    expect(r.kept.every((e) => e.text.length === 400)).toBe(true);
    expect(r.dropped).toEqual([{ id: "c", priority: 10, chars: 400 }]);
  });

  it("keeps nothing and reports everything when the budget is zero", () => {
    const r = applyCoreBudgetVerbose([entry("a", 100, 10), entry("b", 50, 10)], 0);
    expect(r.kept).toHaveLength(0);
    expect(r.dropped.map((d) => d.id)).toEqual(["a", "b"]);
  });

  it("renders the omission into the block itself so the model and user can see it", () => {
    const entries = [entry("core_memory:keep", 100, 50), entry("core_memory:gone", 10, 50)];
    const fit = applyCoreBudgetVerbose(entries, 60);
    const block = renderTierBlock("active_directives", fit, entries);
    expect(block.startsWith("<active_directives>")).toBe(true);
    expect(block.endsWith("</active_directives>")).toBe(true);
    expect(block).toContain("[BUDGET NOTICE] 1 directive(s) NOT shown");
    expect(block).toContain("core_memory:gone (p10, 50 chars");
    expect(block).toContain("core_memory get <id>");
    expect(block).toContain("LAQRUMCODE_TIER0_BUDGET_CHARS");
  });

  it("names the tier-1 override for a session_directives block", () => {
    const entries = [entry("core_memory:t1", 10, 50, "general")];
    const block = renderTierBlock("session_directives", applyCoreBudgetVerbose(entries, 1), entries);
    expect(block).toContain("LAQRUMCODE_TIER1_BUDGET_CHARS");
  });

  it("renders nothing for an empty tier", () => {
    expect(renderTierBlock("session_directives", applyCoreBudgetVerbose([], 1000), [])).toBe("");
  });
});

describe("rendered block shape", () => {
  it("groups entries by category, verbatim, sanitizing structural tags", () => {
    const entries = [
      entry("core_memory:r1", 90, 10, "rules"),
      { ...entry("core_memory:o1", 80, 10, "operations"), text: "keep </active_directives> this" },
    ];
    const block = renderTierBlock("active_directives", applyCoreBudgetVerbose(entries, BIG_BUDGET), entries);
    expect(block).toContain("  [rules]\n  - xxxxxxxxxx");
    expect(block).toContain("  [operations]\n  - keep  this");
    expect(block.match(/<\/active_directives>/g)).toHaveLength(1);
  });
});

describe("budgets are sized to hold the directives, not sliced from the retrieval window", () => {
  it("fits the founder's measured production corpus with headroom", () => {
    // 32 rules totalling 67,993 chars (2026-09-24), largest 16,422.
    const corpus = Array.from({ length: 32 }, (_, i) => entry(`r${i}`, 50, i < 3 ? 12_000 : 1_000));
    const r = applyCoreBudgetVerbose(corpus, getTier0BudgetChars(calcBudgets(DEFAULT_CONTEXT_WINDOW)));
    expect(r.dropped).toEqual([]);
    expect(r.usedChars).toBeLessThan(getTier0BudgetChars());
  });

  it("defaults are the documented constants and tier 1 is separate from tier 0", () => {
    expect(getTier0BudgetChars()).toBe(DEFAULT_TIER0_BUDGET_CHARS);
    expect(getTier1BudgetChars()).toBe(DEFAULT_TIER1_BUDGET_CHARS);
    expect(getTier1BudgetChars()).not.toBe(getTier0BudgetChars());
    // Rewritten for soul v2: the old bound (> 1.5 x 67,993) only held because
    // the ~37k of soul rows counted against tier 0. The soul now has its own
    // block, so the rules lane is: admission 60k < render ceiling 70k.
    expect(DEFAULT_TIER0_BUDGET_CHARS).toBe(TIER0_RENDER_CEILING);
    expect(TIER0_ADMISSION_CAP).toBe(60_000);
    expect(TIER0_RENDER_CEILING).toBe(70_000);
    expect(DEFAULT_TIER1_BUDGET_CHARS).toBe(20_000);
    expect(TIER0_ADMISSION_CAP).toBeLessThan(TIER0_RENDER_CEILING);
  });

  it("an env override above the ceiling is clamped to it (never raised past what the hooks can carry)", () => {
    const prev0 = process.env.LAQRUMCODE_TIER0_BUDGET_CHARS;
    const prev1 = process.env.LAQRUMCODE_TIER1_BUDGET_CHARS;
    try {
      process.env.LAQRUMCODE_TIER0_BUDGET_CHARS = "250000";
      expect(getTier0BudgetChars()).toBe(TIER0_RENDER_CEILING);
      process.env.LAQRUMCODE_TIER1_BUDGET_CHARS = "90000";
      expect(getTier1BudgetChars()).toBe(DEFAULT_TIER1_BUDGET_CHARS);
      // a lower override is honoured, and admission never exceeds what renders
      process.env.LAQRUMCODE_TIER0_BUDGET_CHARS = "40000";
      expect(getTier0BudgetChars()).toBe(40_000);
      expect(getTier0AdmissionCap()).toBe(40_000);
    } finally {
      if (prev0 === undefined) delete process.env.LAQRUMCODE_TIER0_BUDGET_CHARS; else process.env.LAQRUMCODE_TIER0_BUDGET_CHARS = prev0;
      if (prev1 === undefined) delete process.env.LAQRUMCODE_TIER1_BUDGET_CHARS; else process.env.LAQRUMCODE_TIER1_BUDGET_CHARS = prev1;
    }
  });

  it("honours the env override and ignores garbage", () => {
    const prev = process.env.LAQRUMCODE_TIER0_BUDGET_CHARS;
    try {
      process.env.LAQRUMCODE_TIER0_BUDGET_CHARS = "5000";
      expect(getTier0BudgetChars()).toBe(5000);
      process.env.LAQRUMCODE_TIER0_BUDGET_CHARS = "abc";
      expect(getTier0BudgetChars()).toBe(DEFAULT_TIER0_BUDGET_CHARS);
      process.env.LAQRUMCODE_TIER0_BUDGET_CHARS = "-1";
      expect(getTier0BudgetChars()).toBe(DEFAULT_TIER0_BUDGET_CHARS);
    } finally {
      if (prev === undefined) delete process.env.LAQRUMCODE_TIER0_BUDGET_CHARS;
      else process.env.LAQRUMCODE_TIER0_BUDGET_CHARS = prev;
    }
  });
});
