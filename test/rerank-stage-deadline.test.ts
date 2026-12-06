/**
 * Cross-encoder stage deadline (2026-09-24).
 *
 * On the CPU tier a 30-doc rerank batch measured ~42s against the 45s
 * transform deadline; every such turn died in score-rerank and the model got
 * NO recalled memory (passthrough). The stage now stops between chunks when
 * the next chunk is unlikely to finish in time, keeps what it scored, and
 * drops the unscored tail. Uses the test-only ranking-context seam; no model.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  rerankResults,
  _setRankingCtxForTest,
  _resetRerankBreaker,
  BAND_LOAD_BEARING_MIN,
  type SalienceBand,
} from "../src/engine/graph-context.js";

function fakeCtx(chunkDelayMs: number, score = 0.9) {
  const calls: number[] = [];
  const ctx = {
    model: { tokenize: (t: string) => Array.from({ length: Math.max(1, Math.ceil(t.length / 4)) }, (_, i) => i) },
    rankAll: async (_q: unknown, docs: unknown[]) => {
      calls.push(docs.length);
      await new Promise((r) => setTimeout(r, chunkDelayMs));
      return docs.map(() => score);
    },
    dispose: async () => {},
  };
  return { ctx: ctx as never, calls };
}

function candidates(n: number): Array<{ id: string; text: string; finalScore: number; crossScore?: number; band?: SalienceBand }> {
  return Array.from({ length: n }, (_, i) => ({ id: `concept:c${i}`, text: `candidate number ${i} about testing`, finalScore: 1 - i / 100 }));
}

describe("rerankResults — stage deadline", () => {
  beforeEach(() => _resetRerankBreaker());
  afterEach(() => { _setRankingCtxForTest(null); _resetRerankBreaker(); });

  it("with no deadline, cross-encodes every chunk (default chunk size 6)", async () => {
    const { ctx, calls } = fakeCtx(5);
    _setRankingCtxForTest(ctx);
    const out = await rerankResults(candidates(12), "query");
    expect(calls).toEqual([6, 6]);
    expect(out).toHaveLength(12);
    expect(out.every((c) => c.band === "load-bearing" && (c.crossScore ?? 0) >= BAND_LOAD_BEARING_MIN)).toBe(true);
  });

  it("stops before a chunk that would not finish in time and keeps the scored head", async () => {
    const { ctx, calls } = fakeCtx(60);
    _setRankingCtxForTest(ctx);
    // First chunk (~60ms) fits; the second needs ~72ms but only ~20ms remain.
    const out = await rerankResults(candidates(12), "query", { deadlineAt: Date.now() + 80 });
    expect(calls).toEqual([6]);
    expect(out).toHaveLength(6);
    expect(out.map((c) => c.id)).toEqual(candidates(6).map((c) => c.id));
    expect(out.every((c) => c.band === "load-bearing")).toBe(true);
  });

  it("when the deadline has already passed, computes nothing and bands by distribution", async () => {
    const { ctx, calls } = fakeCtx(5);
    _setRankingCtxForTest(ctx);
    const out = await rerankResults(candidates(12), "query", { deadlineAt: Date.now() - 1 });
    expect(calls).toEqual([]);
    expect(out).toHaveLength(12);
    expect(out.every((c) => c.band !== undefined && c.crossScore === undefined)).toBe(true);
  });

  it("leaves small candidate sets alone", async () => {
    const { ctx, calls } = fakeCtx(5);
    _setRankingCtxForTest(ctx);
    const five = candidates(5);
    expect(await rerankResults(five, "query", { deadlineAt: Date.now() - 1 })).toBe(five);
    expect(calls).toEqual([]);
  });
});
