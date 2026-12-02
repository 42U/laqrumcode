/**
 * coalesced_extraction payload sizing — the 2026-09-24 negative-slice bug.
 *
 * The transcript budget was `30000 - directivePreamble.length`. Once tier-0
 * grew past 30k chars (68k on the founder's install) the end index went
 * negative, and `String.slice(0, negative)` BLANKS every transcript shorter
 * than the overshoot and keeps only the OLDEST head of longer ones. The
 * blank-transcript guard ran before the slice, so it never fired. Every
 * extraction since the crossing shipped an empty or head-only transcript
 * (memory:7o5uuue0tttmapk17mnq). No DB — CI-safe.
 *
 * 2026-12 (role-forging fix): the payload is no longer a flat transcript with
 * a rules preamble in front. Turns are structured ({i, role, text, …}) and
 * fitted by fitTurns; the rules are a separate list (buildActiveRules). These
 * tests were rewritten from fitTranscript / buildRulesPreamble to assert the
 * same two properties on the new shape: the two budgets are independent, and
 * an over-budget conversation keeps its head (task framing) and its tail.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import {
  buildActiveRules,
  fitTurns,
  toExtractionTurns,
  EXTRACTION_TRANSCRIPT_CHAR_BUDGET,
  EXTRACTION_RULES_CHAR_BUDGET,
  type ExtractionTurn,
} from "../src/tools/pending-work.js";
import type { CoreMemoryEntry } from "../src/engine/surreal.js";

function rule(id: string, priority: number, chars: number, category = "rules"): CoreMemoryEntry {
  return { id, text: `${id} ` + "r".repeat(Math.max(0, chars - id.length - 1)), category, priority, tier: 0, active: true };
}

const rulesSize = (lines: string[]) => lines.reduce((a, l) => a + l.length + 1, 0);

function turns(n: number, chars: number): ExtractionTurn[] {
  return Array.from({ length: n }, (_, i) => ({ i, role: i % 2 === 0 ? "user" as const : "assistant" as const, text: `T${i}-` + "x".repeat(chars) }));
}

describe("fitTurns — the turns have their own budget", () => {
  it("passes turns under budget through untouched", () => {
    const t = turns(10, 100);
    const out = fitTurns(t);
    expect(out.turns).toBe(t);
    expect(out.elided).toBe(0);
  });

  it("keeps the HEAD turn and the TAIL of an over-budget conversation, dropping the oldest turns after the head", () => {
    const t = turns(60, 1_400); // ~85k chars of JSON
    const out = fitTurns(t);
    expect(JSON.stringify(out.turns).length).toBeLessThanOrEqual(EXTRACTION_TRANSCRIPT_CHAR_BUDGET);
    expect(out.turns[0].i).toBe(0); // task framing kept
    expect(out.turns[out.turns.length - 1].i).toBe(59); // the ending kept
    // Contiguous tail after the head: only the oldest turns after the head were dropped.
    const tail = out.turns.slice(1).map((x) => x.i);
    expect(tail).toEqual(Array.from({ length: tail.length }, (_, k) => 60 - tail.length + k));
    expect(out.elided).toBe(60 - out.turns.length);
    expect(out.elided).toBeGreaterThan(0);
  });

  it("drops a head that is itself a large share of the budget instead of starving the tail", () => {
    const big: ExtractionTurn = { i: 0, role: "user", text: "H".repeat(20_000) };
    const out = fitTurns([big, ...turns(30, 1_400).map((x) => ({ ...x, i: x.i + 1 }))]);
    expect(out.turns[0].i).not.toBe(0);
    expect(JSON.stringify(out.turns).length).toBeLessThanOrEqual(EXTRACTION_TRANSCRIPT_CHAR_BUDGET);
  });

  it("never returns an empty list for a non-empty conversation, whatever the rules size", () => {
    // The OLD failure: 68k chars of rules consumed the transcript budget.
    const rules = buildActiveRules([rule("core_memory:huge", 100, 68_000)]);
    expect(rulesSize(rules)).toBeLessThanOrEqual(EXTRACTION_RULES_CHAR_BUDGET);
    const t = toExtractionTurns(Array.from({ length: 40 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", text: "a real conversation turn ".repeat(20) })));
    const out = fitTurns(t);
    expect(out.turns.length).toBe(40); // ~22k chars: fits whole, independent of the rules
  });
});

describe("buildActiveRules — the rules the extractor judges compliance against", () => {
  it("excludes identity (soul) rows — they are not rules", () => {
    const p = buildActiveRules([
      rule("core_memory:rule", 95, 200, "rules"),
      rule("core_memory:soul", 90, 16_000, "soul"),
      rule("core_memory:ops", 90, 200, "operations"),
    ]).join("\n");
    expect(p).toContain("[rules] core_memory:rule");
    expect(p).toContain("[operations] core_memory:ops");
    expect(p).not.toContain("core_memory:soul");
    expect(p.length).toBeLessThan(1_000);
  });

  it("returns an empty list when there are no rules", () => {
    expect(buildActiveRules([])).toEqual([]);
    expect(buildActiveRules([rule("core_memory:soul", 90, 100, "soul")])).toEqual([]);
  });

  it("never truncates a rule mid-clause; over-cap rules are omitted whole and the omission is stated", () => {
    // Budget is 60k since soul v2 (= the tier-0 admission cap, so every
    // admitted rule is judged); the fixture is scaled to cross it.
    const rules = [
      rule("core_memory:a", 100, 25_000),
      rule("core_memory:b", 90, 25_000),
      rule("core_memory:c", 80, 15_000), // pushes past 60k
      rule("core_memory:d", 70, 100),    // still fits after c is skipped
    ];
    const lines = buildActiveRules(rules);
    const p = lines.join("\n");
    expect(rulesSize(lines.filter((l) => !l.startsWith("[notice]")))).toBeLessThanOrEqual(EXTRACTION_RULES_CHAR_BUDGET);
    expect(p).toContain("[rules] core_memory:a ");
    expect(p).toContain("[rules] core_memory:b ");
    expect(p).not.toContain("[rules] core_memory:c ");
    expect(p).toContain("[rules] core_memory:d ");
    expect(p).toContain("[notice] 1 lower-priority rule(s) omitted for size");
    expect(p).toContain("core_memory:c (p80, 15000 chars");
    expect(p).toContain("do not penalize for rules you cannot see");
    for (const r of [rules[0], rules[1], rules[3]]) expect(p).toContain(r.text);
  });

  it("orders by priority so a low-priority rule is the one omitted", () => {
    const p = buildActiveRules([rule("core_memory:low", 10, 30_000), rule("core_memory:high", 100, 30_000)]).join("\n");
    expect(p).toContain("[rules] core_memory:high ");
    expect(p).not.toContain("[rules] core_memory:low ");
  });
});

describe("source guard — the old shapes must not come back", () => {
  it("pending-work.ts delivers turns and rules as separate fields, with no flat transcript", () => {
    const src = readFileSync("src/tools/pending-work.ts", "utf8");
    expect(src).not.toContain("30000 - directivePreamble.length");
    expect(src).toContain("fitTurns(toExtractionTurns(turns))");
    expect(src).toContain("active_rules: buildActiveRules(tier0)");
    expect(src).not.toMatch(/data:\s*\{\s*transcript:/);
  });
});
