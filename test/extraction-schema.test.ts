import { describe, it, expect } from "vitest";
import { validateExtraction, ExtractionResultSchema } from "../src/engine/daemon-types.js";
import { Value } from "@sinclair/typebox/value";

describe("ExtractionResultSchema", () => {
  it("validates a full valid extraction result", () => {
    const input = {
      causal: [{ triggerText: "file not found", outcomeText: "added fallback", chainType: "fix", success: true, confidence: 0.9, description: "quick fix" }],
      monologue: [{ category: "insight", content: "caching helps here" }],
      concepts: [{ name: "API rate limiting", content: "Rate limits are 100/min", category: "technical", importance: 7, searchTerms: ["rate limit configuration", "API throttling"] }],
      // 2026-12: corrections and preferences must name the user turn and quote it.
      corrections: [{ original: "wrong path", correction: "right path", context: "file lookup", user_turn: 2, user_quote: "no, the right path is /etc" }],
      preferences: [{ preference: "user prefers terse output", evidence: "said 'stop summarizing'", user_turn: 4, user_quote: "stop summarizing everything" }],
      artifacts: [{ path: "/src/index.ts", action: "modified", summary: "added export" }],
      decisions: [{ decision: "use Redis", rationale: "faster", alternatives_considered: "Memcached" }],
      skills: [{ name: "deploy", steps: ["build", "push", "tag"], trigger_context: "release time" }],
    };
    const { data, errors } = validateExtraction(input);
    expect(errors).toEqual([]);
    expect(data).toEqual(input);
  });

  // Finding F1: `resolved` used to be part of the schema (and this file's
  // full-result fixture). It is no longer accepted: the key is dropped and
  // reported, so it can never reach the writer.
  it("drops the retired `resolved` key and reports it", () => {
    const { data, errors, unknownKeys } = validateExtraction({ concepts: [], resolved: ["memory:abc123"] });
    expect(data).not.toHaveProperty("resolved");
    expect(unknownKeys).toEqual(["resolved"]);
    expect(errors.join(" ")).toContain("resolved");
  });

  it("accepts empty arrays for all fields", () => {
    const input = {
      causal: [], monologue: [], concepts: [],
      corrections: [], preferences: [], artifacts: [], decisions: [], skills: [],
    };
    const { errors } = validateExtraction(input);
    expect(errors).toEqual([]);
  });

  it("accepts missing optional fields (backward compat)", () => {
    const input = {
      concepts: [{ name: "test", content: "some content" }],
    };
    const { errors } = validateExtraction(input);
    expect(errors).toEqual([]);
  });

  it("accepts concepts without searchTerms (backward compat)", () => {
    const input = {
      concepts: [{ name: "old concept", content: "from before searchTerms existed", category: "technical", importance: 5 }],
    };
    const { errors } = validateExtraction(input);
    expect(errors).toEqual([]);
  });

  it("coerces string importance to number via Value.Convert", () => {
    const raw = { concepts: [{ name: "test", content: "content", importance: "7" }] };
    const converted = Value.Convert(ExtractionResultSchema, raw);
    const concept = (converted as any).concepts[0];
    expect(concept.importance).toBe(7);
  });

  it("coerces string boolean to boolean via Value.Convert", () => {
    const raw = { causal: [{ triggerText: "x", outcomeText: "y", chainType: "fix", success: "true", confidence: 0.5 }] };
    const converted = Value.Convert(ExtractionResultSchema, raw);
    const causal = (converted as any).causal[0];
    expect(causal.success).toBe(true);
  });

  it("reports errors for invalid items but does not throw", () => {
    const input = {
      concepts: [{ name: 123, content: null }],
    };
    const { errors } = validateExtraction(input);
    expect(errors.length).toBeGreaterThan(0);
  });

  it("handles non-object input gracefully", () => {
    const { data, errors } = validateExtraction("not an object");
    expect(errors).toEqual(["Input is not an object"]);
    expect(data).toEqual({});
  });

  it("handles null input gracefully", () => {
    const { data, errors } = validateExtraction(null);
    expect(errors).toEqual(["Input is not an object"]);
    expect(data).toEqual({});
  });

  it("accepts handoff_note and reflection fields (coalesced)", () => {
    const input = {
      concepts: [],
      handoff_note: "Worked on auth refactor. JWT validation still needs tests.",
      reflection: "Good progress on the core logic. Should have written tests first.",
    };
    const { errors } = validateExtraction(input);
    expect(errors).toEqual([]);
  });

  it("accepts rules_compliance as a 0-1 number", () => {
    const input = {
      concepts: [],
      rules_compliance: 0.85,
    };
    const { errors } = validateExtraction(input);
    expect(errors).toEqual([]);
  });

  it("coerces string rules_compliance to number", () => {
    const raw = { concepts: [], rules_compliance: "0.9" };
    const converted = Value.Convert(ExtractionResultSchema, raw);
    expect((converted as any).rules_compliance).toBe(0.9);
  });

  // 2026-12 role-forging fix: the quote fields are required and bounded.
  it("drops a correction or preference without user_turn / user_quote, or with a quote out of bounds", () => {
    const ok = { original: "a", correction: "b", user_turn: 0, user_quote: "the user's own words" };
    const { data, dropped } = validateExtraction({
      corrections: [
        ok,
        { original: "a", correction: "b" },                                   // no quote fields
        { original: "a", correction: "b", user_turn: 0, user_quote: "short" }, // < 12 chars
        { ...ok, user_quote: "q".repeat(301) },                               // > 300 chars
        { ...ok, user_turn: -1 },                                              // not an index
      ],
      preferences: [{ preference: "terse", user_quote: "please be terse in replies" }], // no user_turn
    });
    expect(data.corrections).toEqual([ok]);
    expect(data.preferences).toEqual([]);
    expect(dropped).toBe(5);
  });

  it("converts a numeric-string user_turn (loose model output) to an integer", () => {
    const { data } = validateExtraction({ corrections: [{ original: "a", correction: "b", user_turn: "3", user_quote: "the user's own words" }] });
    expect((data.corrections as Array<{ user_turn: unknown }>)[0].user_turn).toBe(3);
  });
});
