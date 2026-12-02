/**
 * Segmented delivery of large fetch_pending_work results (2026-12-01).
 *
 * Claude Code shows an MCP tool result inline only up to a size limit
 * (measured with CLI 2.1.333: 48,000 chars inline, 60,000 saved to a file),
 * and the background extractor has no file tools, so an item over it could
 * not be read at all. Each fetch result is now at most the segment budget;
 * a larger item arrives in N segments whose slices concatenate to the exact
 * serialized payload.
 *
 * Mock store only; the database-backed flow is in fetch-segments-db.test.ts.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("../src/engine/maintenance.js", () => ({ runBootstrapMaintenance: vi.fn() }));

import {
  FETCH_SEGMENT_MAX_CHARS, FETCH_SEGMENT_MIN_CHARS, FETCH_SEGMENT_CEILING_CHARS,
  resolveFetchSegmentMaxChars, parseSegmentArg, sliceText, planFetchPayload, renderSegment, segmentHeader,
  rememberSessionSegments, sessionSegmentPlan, sessionSegmentCount, forgetSessionSegments, planSegments,
  SESSION_SEGMENT_TTL_MS, SESSION_SEGMENT_CAP, _resetSessionSegmentsForTest,
} from "../src/tools/fetch-segments.js";
import {
  registerDrainSession, bindDrainSession, unregisterDrainSession, getDrainBinding, _resetDrainRegistryForTest,
} from "../src/engine/drain-registry.js";
import {
  handleFetchPendingWork, handleCommitWorkResults, DRAIN_SESSION_DONE, EXTRACTION_RULES_CHAR_BUDGET,
} from "../src/tools/pending-work.js";
import type { GlobalPluginState, SessionState } from "../src/engine/state.js";
import { log } from "../src/engine/log.js";

type Res = { content: Array<{ type: "text"; text: string }> };
const sess = (sessionId: string) => ({ sessionId }) as unknown as SessionState;
const total = (r: Res) => r.content.reduce((n, b) => n + b.text.length, 0);
const headerOf = (r: Res) => r.content[0].text;
const sliceOf = (r: Res) => r.content[1].text;
const segInfo = (r: Res) => {
  const m = /segment (\d+) of (\d+)\./.exec(headerOf(r));
  return m ? { k: Number(m[1]), n: Number(m[2]) } : null;
};

beforeEach(() => {
  _resetDrainRegistryForTest();
  _resetSessionSegmentsForTest();
  delete process.env.LAQRUMCODE_FETCH_SEGMENT_CHARS;
});

// -- random payloads ---------------------------------------------------------

let seed = 12345;
const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
const ALPHABET = [
  "a", "b", "Z", " ", "\n", "\t", "\"", "\\", "{", "}", ",", ":",
  "\u00e9", "\u4e2d", "\u0416", "\ud83d\ude00", "\ud83e\udd16", "\u2028", "\u0000",
];
function randomText(len: number, newlines = true): string {
  let s = "";
  while (s.length < len) {
    const c = ALPHABET[Math.floor(rnd() * ALPHABET.length)];
    if (!newlines && c === "\n") continue;
    s += c;
  }
  return s;
}
function randomPayload(size: number): Record<string, unknown> {
  const turns: unknown[] = [];
  let used = 0;
  while (used < size) {
    const kind = rnd();
    // occasionally one enormous single-line string (no newline anywhere)
    const len = kind < 0.1 ? Math.floor(rnd() * 90_000) : Math.floor(rnd() * 2_000);
    const t = { i: turns.length, role: rnd() < 0.5 ? "user" : "assistant", text: randomText(len, rnd() < 0.5) };
    turns.push(t);
    used += len;
  }
  return { work_id: "pending_work:r" + Math.floor(rnd() * 1e9), work_type: "coalesced_extraction", instructions: "do it", data: { turns } };
}
const loneSurrogateAtEdge = (s: string) => {
  if (s.length === 0) return false;
  const first = s.charCodeAt(0);
  const last = s.charCodeAt(s.length - 1);
  return (first >= 0xdc00 && first <= 0xdfff) || (last >= 0xd800 && last <= 0xdbff);
};

describe("the concatenation / size property", () => {
  it("random payloads: concat(slices 1..N) === the serialized payload, JSON-parses back to it, and every segment fits the budget", () => {
    let segmentedSeen = 0;
    for (let i = 0; i < 120; i++) {
      const payload = randomPayload(Math.floor(rnd() * 250_000));
      const budget = i % 3 === 0 ? FETCH_SEGMENT_MAX_CHARS : FETCH_SEGMENT_MIN_CHARS + Math.floor(rnd() * (FETCH_SEGMENT_CEILING_CHARS - FETCH_SEGMENT_MIN_CHARS));
      const planned = planFetchPayload(payload, budget);
      if ("whole" in planned) {
        // under the budget: exactly the pre-segmentation result
        expect(planned.whole).toEqual({ content: [{ type: "text", text: JSON.stringify(payload) }] });
        expect(total(planned.whole)).toBeLessThanOrEqual(budget);
        continue;
      }
      segmentedSeen++;
      const { plan } = planned;
      const n = plan.slices.length;
      expect(n).toBeGreaterThan(1);
      let concat = "";
      for (let k = 1; k <= n; k++) {
        const r = renderSegment(plan, k)!;
        expect(r.content).toHaveLength(2);
        expect(total(r), `segment ${k}/${n} at budget ${budget}`).toBeLessThanOrEqual(budget);
        expect(segInfo(r)).toEqual({ k, n });
        expect(loneSurrogateAtEdge(sliceOf(r))).toBe(false);
        concat += sliceOf(r);
      }
      expect(concat).toBe(JSON.stringify(payload, null, 1));
      expect(concat).toBe(plan.full);
      expect(JSON.parse(concat)).toEqual(payload);
      expect(renderSegment(plan, 0)).toBeNull();
      expect(renderSegment(plan, n + 1)).toBeNull();
    }
    expect(segmentedSeen).toBeGreaterThan(30);
  });

  it("sliceText: exact concatenation, size bound, newline cuts when possible, surrogate pairs never split", () => {
    for (let i = 0; i < 300; i++) {
      const text = randomText(Math.floor(rnd() * 20_000), rnd() < 0.5);
      const max = 2 + Math.floor(rnd() * 3_000);
      const slices = sliceText(text, max);
      expect(slices.join("")).toBe(text);
      for (const [j, s] of slices.entries()) {
        expect(s.length).toBeLessThanOrEqual(max);
        expect(s.length).toBeGreaterThan(0);
        expect(loneSurrogateAtEdge(s)).toBe(false);
        // a non-final slice ends right after a newline unless the window had
        // none in its second half (then it is cut mid-line at the size bound)
        if (j < slices.length - 1 && !s.endsWith("\n")) {
          expect(s.lastIndexOf("\n") + 1).toBeLessThan(Math.ceil(max / 2));
          // mid-line: full size, or one short to keep a surrogate pair whole
          expect(s.length).toBeGreaterThanOrEqual(max - 1);
        }
      }
    }
    // a single 100k line with no newline is cut mid-line and still reassembles
    const line = "\ud83d\ude00x".repeat(33_334);
    const slices = sliceText(line, 30_001);
    expect(slices.join("")).toBe(line);
    expect(slices.every((s) => !loneSurrogateAtEdge(s))).toBe(true);
  });

  it("the budget: 36,000 by default, LAQRUMCODE_FETCH_SEGMENT_CHARS clamped to [8,000, 44,000]", () => {
    expect(FETCH_SEGMENT_MAX_CHARS).toBe(36_000);
    expect(resolveFetchSegmentMaxChars({})).toBe(36_000);
    expect(resolveFetchSegmentMaxChars({ LAQRUMCODE_FETCH_SEGMENT_CHARS: "20000" })).toBe(20_000);
    expect(resolveFetchSegmentMaxChars({ LAQRUMCODE_FETCH_SEGMENT_CHARS: "100" })).toBe(8_000);
    expect(resolveFetchSegmentMaxChars({ LAQRUMCODE_FETCH_SEGMENT_CHARS: "999999" })).toBe(44_000);
    expect(resolveFetchSegmentMaxChars({ LAQRUMCODE_FETCH_SEGMENT_CHARS: "junk" })).toBe(36_000);
    expect(resolveFetchSegmentMaxChars({ LAQRUMCODE_FETCH_SEGMENT_CHARS: "" })).toBe(36_000);
  });

  it("the header names the item, the segment, how to get the next one and not to act on a partial payload", () => {
    const h = segmentHeader("pending_work:abc", "soul_consolidate", 1, 3);
    expect(h).toContain("LaqrumCode work item pending_work:abc (soul_consolidate): segment 1 of 3.");
    expect(h).toContain("delivered in 3 segments");
    expect(h).toContain("concatenation of the slices of segments 1..3 in order");
    expect(h).toContain('call fetch_pending_work again with {"segment": 2} to get segment 2 of 3');
    expect(h).toContain("Do not commit until all 3 segments have been read. Do not act on a partial payload.");
    const last = segmentHeader("pending_work:abc", "soul_consolidate", 3, 3);
    expect(last).toContain("This is the last segment");
    expect(last).not.toContain('{"segment": 4}');
  });

  it("parseSegmentArg: absent is fine; positive integers (or digit strings) are accepted; anything else is an error", () => {
    expect(parseSegmentArg(undefined)).toEqual({ ok: true, segment: undefined });
    expect(parseSegmentArg(null)).toEqual({ ok: true, segment: undefined });
    expect(parseSegmentArg(2)).toEqual({ ok: true, segment: 2 });
    expect(parseSegmentArg("3")).toEqual({ ok: true, segment: 3 });
    for (const bad of [0, -1, 1.5, NaN, Infinity, "two", "", "1e3", {}, [], true, 10_001]) {
      expect(parseSegmentArg(bad).ok, String(bad)).toBe(false);
    }
  });
});

// -- a bound drain session ---------------------------------------------------

/** Mock store: the bound-serve charge matches while `owned`, the repeat-fetch
 *  ownership SELECT likewise. Records every query. */
function drainState() {
  const calls: Array<{ sql: string; b?: Record<string, unknown> }> = [];
  let owned = true;
  const store = {
    isAvailable: () => true,
    queryFirst: vi.fn(async (sql: string, b?: Record<string, unknown>) => {
      calls.push({ sql, b });
      return owned ? [{ id: "pending_work:a" }] : [];
    }),
    queryExec: vi.fn(async (sql: string, b?: Record<string, unknown>) => { calls.push({ sql, b }); }),
  };
  return {
    state: { store, embeddings: { isAvailable: () => false } } as unknown as GlobalPluginState,
    calls,
    setOwned: (v: boolean) => { owned = v; },
  };
}

/** A payload of roughly `chars` serialized characters, with line structure. */
function bigPayload(chars: number, id = "pending_work:a"): Record<string, unknown> {
  const turns = [];
  for (let i = 0; turns.length * 1_520 < chars; i++) turns.push({ i, role: i % 2 ? "assistant" : "user", text: "w".repeat(1_480) + ` turn ${i}` });
  return { work_id: id, work_type: "coalesced_extraction", instructions: "extract", data: { turns }, output_format: "json" };
}

describe("fetch_pending_work for a bound drain session, segmented", () => {
  it("fetch -> segment 1 of N; segment 2..N -> the slices of THAT item; one charge; never another item; concat is exact", async () => {
    const payload = bigPayload(80_000);
    registerDrainSession("s", "haiku");
    bindDrainSession("s", "pending_work:a", payload);
    const { state, calls } = drainState();
    const info_ = vi.spyOn(log, "info");
    const first = await handleFetchPendingWork(state, sess("s"), {});
    const info = segInfo(first)!;
    expect(info.k).toBe(1);
    expect(info.n).toBe(3);
    // a segmented item is visible in the daemon log at fetch time
    const line = info_.mock.calls.map((c) => String(c[0])).find((m) => m.includes("fetch result segmented"));
    expect(line).toMatch(new RegExp(`^\\[pending_work\\] fetch result segmented: work_id=pending_work:a type=coalesced_extraction total_chars=${JSON.stringify(payload, null, 1).length} segments=3 budget=36000 \\(drain session s\\)$`));
    info_.mockRestore();
    expect(headerOf(first)).toContain("LaqrumCode work item pending_work:a (coalesced_extraction)");
    expect(total(first)).toBeLessThanOrEqual(FETCH_SEGMENT_MAX_CHARS);
    let concat = sliceOf(first);
    for (let k = 2; k <= info.n; k++) {
      const r = await handleFetchPendingWork(state, sess("s"), { segment: k });
      expect(segInfo(r)).toEqual({ k, n: info.n });
      expect(total(r)).toBeLessThanOrEqual(FETCH_SEGMENT_MAX_CHARS);
      concat += sliceOf(r);
    }
    expect(concat).toBe(JSON.stringify(payload, null, 1));
    expect(JSON.parse(concat)).toEqual(payload);
    // exactly one attempt charge; every query touched only the bound row
    expect(calls.filter((c) => /SET attempts/.test(c.sql))).toHaveLength(1);
    for (const c of calls) {
      expect(c.sql).toMatch(/pending_work:a\b/);
      expect(c.sql).not.toMatch(/FROM pending_work\s|status = "pending"/); // no claim of any row
      expect(c.b).toEqual({ ds: "s" });
    }
    expect(getDrainBinding("s")?.served).toBe(true);
    expect(getDrainBinding("s")?.charged).toBe(true);
    // a repeat of segment 1 (lost-response retry) is the same text, no new charge
    const again = await handleFetchPendingWork(state, sess("s"), { segment: 1 });
    expect(again).toEqual(first);
    expect(calls.filter((c) => /SET attempts/.test(c.sql))).toHaveLength(1);
  });

  it("out-of-range and non-integer segments are clear error results, not throws; a bad one touches nothing", async () => {
    registerDrainSession("s", "haiku");
    bindDrainSession("s", "pending_work:a", bigPayload(80_000));
    const { state, calls } = drainState();
    for (const bad of [0, 1.5, "x", -2]) {
      const r = await handleFetchPendingWork(state, sess("s"), { segment: bad });
      expect(JSON.parse(r.content[0].text).error).toMatch(/Invalid "segment" argument: it must be a positive integer/);
    }
    expect(calls).toHaveLength(0); // nothing charged or read for a malformed argument
    await handleFetchPendingWork(state, sess("s"), {});
    const r = await handleFetchPendingWork(state, sess("s"), { segment: 9 });
    expect(JSON.parse(r.content[0].text).error).toBe("Segment 9 does not exist: work item pending_work:a has 3 segments (1..3).");
  });

  it("after the commit (row no longer this session's claim) further segment fetches get nothing", async () => {
    registerDrainSession("s", "haiku");
    bindDrainSession("s", "pending_work:a", bigPayload(80_000));
    const { state, setOwned } = drainState();
    await handleFetchPendingWork(state, sess("s"), {});
    setOwned(false); // committed / reverted / re-claimed
    for (const k of [1, 2, 3]) {
      expect(JSON.parse((await handleFetchPendingWork(state, sess("s"), { segment: k })).content[0].text)).toEqual(DRAIN_SESSION_DONE);
    }
  });

  it("an item under the budget is returned exactly as before, and has no segment 2", async () => {
    const payload = { work_id: "pending_work:a", work_type: "coalesced_extraction", data: { x: 1 } };
    registerDrainSession("s", "haiku");
    bindDrainSession("s", "pending_work:a", payload);
    const { state } = drainState();
    const r = await handleFetchPendingWork(state, sess("s"), {});
    expect(r).toEqual({ content: [{ type: "text", text: JSON.stringify(payload) }] });
    const r2 = await handleFetchPendingWork(state, sess("s"), { segment: 2 });
    expect(JSON.parse(r2.content[0].text).error).toMatch(/^Segment 2 does not exist: work item pending_work:a was delivered whole/);
  });

  it("LAQRUMCODE_FETCH_SEGMENT_CHARS changes the budget every segment respects", async () => {
    process.env.LAQRUMCODE_FETCH_SEGMENT_CHARS = "10000";
    registerDrainSession("s", "haiku");
    bindDrainSession("s", "pending_work:a", bigPayload(40_000));
    const { state } = drainState();
    const first = await handleFetchPendingWork(state, sess("s"), {});
    const n = segInfo(first)!.n;
    expect(n).toBeGreaterThanOrEqual(5);
    for (let k = 1; k <= n; k++) expect(total(await handleFetchPendingWork(state, sess("s"), { segment: k }))).toBeLessThanOrEqual(10_000);
  });

  it("a finished drain session is refused whatever segment it asks for", async () => {
    registerDrainSession("old", "haiku");
    unregisterDrainSession("old");
    const { state, calls } = drainState();
    expect((await handleFetchPendingWork(state, sess("old"), { segment: 2 })).content[0].text).toMatch(/not registered/);
    expect(calls).toHaveLength(0);
  });
});

// -- an ordinary (in-session) fetch ------------------------------------------

/** Mock store driving claimNextWorkItem by SQL shape (fetch-skip-ahead.test's
 *  pattern): one coalesced_extraction item whose turns and tier-0 rules make
 *  a payload of the realistic production size. */
function inSessionState(opts: { items?: string[]; rulesChars?: number } = {}) {
  const pending = (opts.items ?? ["pending_work:big"]).map((id, i) => ({ id, work_type: "coalesced_extraction", session_id: `src${i}`, payload: { turn_count: 50 } }));
  const claims: string[] = [];
  const store = {
    isAvailable: () => true,
    queryFirst: vi.fn(async (sql: string) => {
      if (sql.startsWith("UPDATE pending_work:") && sql.includes('status = "processing", processing_started_at')) {
        const id = sql.split(" ")[1];
        const idx = pending.findIndex((i) => i.id === id);
        if (idx === -1) return [];
        claims.push(id);
        return [pending.splice(idx, 1)[0]];
      }
      if (sql.includes('status = "processing"')) return [];
      if (sql.includes('status = "pending"') && sql.includes("ORDER BY priority")) return pending.slice(0, 3).map((i) => ({ id: i.id }));
      if (sql.startsWith("UPDATE pending_work:") && sql.includes('status = "committing"')) return [];
      return [];
    }),
    queryExec: vi.fn(async () => undefined),
    getSessionTurnsRich: vi.fn(async () => Array.from({ length: 50 }, (_, i) => ({
      role: i % 2 ? "assistant" : "user",
      text: `turn ${i}: ` + "the daemon spawn race and the lock steal, again. ".repeat(40),
      tool_name: null,
    }))),
    getAllCoreMemory: vi.fn(async () => {
      const want = opts.rulesChars ?? EXTRACTION_RULES_CHAR_BUDGET;
      const rows = [];
      for (let i = 0, used = 0; used + 1_020 < want; i++, used += 1_011 + 8) {
        rows.push({ id: `core_memory:r${i}`, text: `rule ${String(i).padStart(4, "0")} ` + "always verify before claiming done. ".repeat(28).slice(0, 1_000), category: "rules", priority: 50, tier: 0, active: true });
      }
      return rows;
    }),
  };
  return { state: { store, embeddings: { isAvailable: () => false } } as unknown as GlobalPluginState, claims, store };
}

describe("fetch_pending_work in an ordinary session, segmented", () => {
  it("a realistic coalesced_extraction (60,000 chars of rules + a full transcript budget) arrives in segments, each within the budget, without claiming a second item", async () => {
    const { state, claims } = inSessionState({ items: ["pending_work:big", "pending_work:next"] });
    const first = await handleFetchPendingWork(state, sess("me"), {});
    expect(claims).toEqual(["pending_work:big"]);
    const info = segInfo(first)!;
    expect(info.n).toBeGreaterThanOrEqual(3);
    let concat = sliceOf(first);
    for (let k = 2; k <= info.n; k++) {
      const r = await handleFetchPendingWork(state, sess("me"), { segment: k });
      expect(total(r)).toBeLessThanOrEqual(FETCH_SEGMENT_MAX_CHARS);
      concat += sliceOf(r);
    }
    const payload = JSON.parse(concat);
    expect(payload.work_id).toBe("pending_work:big");
    expect(payload.data.active_rules.join("\n").length).toBeGreaterThan(55_000);
    expect(JSON.stringify(payload.data.turns).length).toBeGreaterThan(25_000);
    expect(concat.length).toBeGreaterThan(90_000);
    expect(claims).toEqual(["pending_work:big"]); // segments claimed nothing
    // another session cannot continue this session's item
    const other = await handleFetchPendingWork(state, sess("someone-else"), { segment: 2 });
    expect(JSON.parse(other.content[0].text).error).toMatch(/^There is no segmented work item to continue for this session/);
    expect(claims).toEqual(["pending_work:big"]);
    // out of range
    const oor = await handleFetchPendingWork(state, sess("me"), { segment: info.n + 1 });
    expect(JSON.parse(oor.content[0].text).error).toMatch(/does not exist/);
  });

  it("segment >= 2 with nothing to continue is an error and claims nothing; segment 1 with nothing to continue fetches as usual", async () => {
    const { state, claims } = inSessionState();
    const r = await handleFetchPendingWork(state, sess("me"), { segment: 2 });
    expect(JSON.parse(r.content[0].text).error).toMatch(/no segmented work item to continue/);
    expect(claims).toEqual([]);
    const r1 = await handleFetchPendingWork(state, sess("me"), { segment: 1 });
    expect(segInfo(r1)!.k).toBe(1);
    expect(claims).toEqual(["pending_work:big"]);
  });

  it("a small item is returned exactly as before (one text block of compact JSON) and leaves nothing to continue", async () => {
    const { state } = inSessionState({ rulesChars: 0 });
    (state.store as any).getSessionTurnsRich = vi.fn(async () => [
      { role: "user", text: "please fix the flaky daemon spawn race we hit yesterday" },
      { role: "assistant", text: "done, the lock steal now verifies holder liveness first" },
    ]);
    const r = await handleFetchPendingWork(state, sess("me"), {});
    expect(r.content).toHaveLength(1);
    const payload = JSON.parse(r.content[0].text);
    expect(r.content[0].text).toBe(JSON.stringify(payload));
    expect(payload.work_id).toBe("pending_work:big");
    expect(sessionSegmentCount()).toBe(0);
  });

  it("the continuation store: dropped on commit, on session removal, after the TTL, and capped", async () => {
    const { state } = inSessionState();
    await handleFetchPendingWork(state, sess("me"), {});
    expect(sessionSegmentPlan("me")?.workId).toBe("pending_work:big");
    // a commit of a DIFFERENT work id leaves it; a commit of this one drops it
    await handleCommitWorkResults(state, sess("me"), { work_id: "pending_work:other", results: {} });
    expect(sessionSegmentPlan("me")).not.toBeNull();
    await handleCommitWorkResults(state, sess("me"), { work_id: "pending_work:big", results: {} });
    expect(sessionSegmentPlan("me")).toBeNull();
    const after = await handleFetchPendingWork(state, sess("me"), { segment: 2 });
    expect(JSON.parse(after.content[0].text).error).toMatch(/no segmented work item to continue/);

    // session removal (the GlobalPluginState hook)
    const removed: Array<(sid: string) => void> = [];
    const s2 = inSessionState();
    (s2.state as any).onSessionRemoved = (cb: (sid: string) => void) => { removed.push(cb); return () => {}; };
    await handleFetchPendingWork(s2.state, sess("gone"), {});
    expect(sessionSegmentPlan("gone")).not.toBeNull();
    expect(removed).toHaveLength(1);
    removed[0]("gone");
    expect(sessionSegmentPlan("gone")).toBeNull();
    await handleFetchPendingWork(inSessionState().state, sess("gone2"), {});
    expect(removed).toHaveLength(1); // other state; and the same state registers once

    // TTL and cap (pure store)
    _resetSessionSegmentsForTest();
    const plan = planSegments("pending_work:p", "coalesced_extraction", "x\n".repeat(30_000), 10_000);
    const t0 = 1_000_000;
    rememberSessionSegments("ttl", plan, t0);
    expect(sessionSegmentPlan("ttl", t0 + SESSION_SEGMENT_TTL_MS - 1)).toBe(plan);
    expect(sessionSegmentPlan("ttl", t0 + SESSION_SEGMENT_TTL_MS)).toBeNull();
    for (let i = 0; i < SESSION_SEGMENT_CAP + 10; i++) rememberSessionSegments(`s${i}`, plan, t0);
    expect(sessionSegmentCount()).toBe(SESSION_SEGMENT_CAP);
    expect(sessionSegmentPlan("s0", t0)).toBeNull(); // oldest evicted first
    expect(sessionSegmentPlan(`s${SESSION_SEGMENT_CAP + 9}`, t0)).toBe(plan);
    // expired entries are swept when another is stored
    rememberSessionSegments("late", plan, t0 + SESSION_SEGMENT_TTL_MS + 1);
    expect(sessionSegmentCount()).toBe(1);
    forgetSessionSegments("late", "pending_work:not-it");
    expect(sessionSegmentCount()).toBe(1);
    forgetSessionSegments("late");
    expect(sessionSegmentCount()).toBe(0);
  });
});

// -- the soul migration size -------------------------------------------------

describe("a soul migration payload with a 74,000-char legacy text", () => {
  it("is delivered with every segment within the budget, and reassembles exactly", async () => {
    const legacy = Array.from({ length: 1_000 }, (_, i) => `- Working style ${i}: I verify before I claim something is done, every time.`).join("\n").slice(0, 74_000);
    expect(legacy.length).toBe(74_000);
    const payload = { work_id: "pending_work:soul", work_type: "soul_consolidate", instructions: "rewrite", data: { legacy_soul: legacy }, output_format: "json" };
    registerDrainSession("o", "opus");
    bindDrainSession("o", "pending_work:a", payload);
    const { state } = drainState();
    const first = await handleFetchPendingWork(state, sess("o"), {});
    const n = segInfo(first)!.n;
    expect(n).toBe(3);
    let concat = "";
    for (let k = 1; k <= n; k++) {
      const r = k === 1 ? first : await handleFetchPendingWork(state, sess("o"), { segment: k });
      expect(total(r)).toBeLessThanOrEqual(FETCH_SEGMENT_MAX_CHARS);
      concat += sliceOf(r);
    }
    expect(JSON.parse(concat)).toEqual(payload);
  });
});
