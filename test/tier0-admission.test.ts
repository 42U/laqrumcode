/**
 * Tier-0 admission: does the budget check blame the right entry, and is it
 * reachable from every path that changes tier-0 cost?
 *
 * Regression context: admission compared the drop set of `existing +
 * candidate` against nothing at all. Tier 0 can already be over budget when a
 * write arrives — cognitive-bootstrap.ts, hooks/profile.ts and soul.ts all
 * create tier-0 rows without passing through this tool — and in that state
 * every add was refused with a `would_evict` naming entries that had already
 * stopped loading. One pre-existing overflow closed tier 0 to writes forever,
 * with a reason that was not true. Separately, only `add` was checked, so the
 * same budget was bypassable by adding a short entry and updating it long.
 *
 * 2026-09-24: entries are rendered verbatim (no per-item cap) against a budget
 * sized to hold them, so an entry's cost is its full length and priority only
 * orders admission. The fixtures below overflow the NEW budget deliberately.
 */
import { describe, it, expect } from "vitest";
import {
  createCoreMemoryToolDef,
  checkTier0Admission,
} from "../src/engine/tools/core-memory.js";
import {
  applyCoreBudgetVerbose,
  calcBudgets,
  getTier0BudgetChars,
  getTier1BudgetChars,
  getTier0AdmissionCap,
  DEFAULT_CONTEXT_WINDOW,
} from "../src/engine/graph-context.js";
import { GlobalPluginState, SessionState } from "../src/engine/state.js";
import type { CoreMemoryEntry } from "../src/engine/surreal.js";

// Soul v2 (R4): writes are admitted against TIER0_ADMISSION_CAP (60k), below
// the 70k render ceiling; the fixtures fill and overflow the admission cap.
const TIER0_BUDGET = getTier0AdmissionCap();
void getTier0BudgetChars(calcBudgets(DEFAULT_CONTEXT_WINDOW));
const BIG = 4_000; // per-entry size that makes 40 entries overflow the budget
const FILL = 700;
const FRAMING = 6;

function entry(id: string, priority: number, chars: number, tier = 0): CoreMemoryEntry {
  return { id, text: "x".repeat(chars), category: "rules", priority, tier, active: true };
}

/** A tier-0 set big enough that the renderer is already dropping entries. */
function overflowingSet(): CoreMemoryEntry[] {
  const rows: CoreMemoryEntry[] = [];
  for (let i = 0; i < 40; i++) rows.push(entry(`core_memory:pre${i}`, 60, BIG));
  return rows;
}

/** Fill tier 0 with `chars`-sized entries until nothing else of that size fits. */
function fillTo(priority: number, chars: number, seed: CoreMemoryEntry[] = []): CoreMemoryEntry[] {
  const rows = [...seed];
  let used = seed.reduce((s, e) => s + e.text.length + FRAMING, 0);
  while (used + chars + FRAMING <= TIER0_BUDGET) {
    rows.push(entry(`core_memory:f${rows.length}`, priority, chars));
    used += chars + FRAMING;
  }
  return rows;
}

function makeTool(rows: CoreMemoryEntry[], onUpdate?: (f: Record<string, unknown>) => void) {
  const session = new SessionState("s", "s");
  const store = {
    isAvailable: () => true,
    getAllCoreMemory: async (tier?: number) =>
      tier == null ? rows : rows.filter((r) => r.tier === tier),
    createCoreMemory: async () => "core_memory:new",
    updateCoreMemory: async (_id: string, fields: Record<string, unknown>) => {
      onUpdate?.(fields);
      return true;
    },
    deleteCoreMemory: async () => {},
  };
  const state = {
    store,
    embeddings: { isAvailable: () => false },
    config: {},
    onSessionRemoved: () => {},
  } as unknown as GlobalPluginState;
  (state as unknown as { getSession: () => SessionState }).getSession = () => session;
  return createCoreMemoryToolDef(state, session);
}

const textOf = (r: { content: { text: string }[] }) => r.content[0].text;

describe("checkTier0Admission — pre-existing overflow is not blamed on the candidate", () => {
  it("does not refuse when every dropped entry was already being dropped", () => {
    const existing = overflowingSet();
    const baseline = applyCoreBudgetVerbose([...existing], TIER0_BUDGET);
    expect(baseline.dropped.length).toBeGreaterThan(0); // precondition: already broken

    // A tiny p99 candidate sorts above the p60 incumbents and fits in the slack
    // between the last admitted entry and the budget, so it displaces nobody.
    const v = checkTier0Admission(existing, entry("(pending admission)", 99, 20));
    expect(v.ok).toBe(true);
    expect(v.evicted).toEqual([]);
    // …but the pre-existing damage is still reported rather than hidden.
    expect(v.preExistingDropped.length).toBe(baseline.dropped.length);
  });

  it("still refuses when the candidate genuinely displaces a loading entry", () => {
    const existing = fillTo(60, FILL); // exactly full
    expect(applyCoreBudgetVerbose([...existing], TIER0_BUDGET).dropped).toEqual([]);

    const v = checkTier0Admission(existing, entry("(pending admission)", 99, FILL));
    expect(v.ok).toBe(false);
    expect(v.reason).toBe("would_evict");
    expect(v.evicted.length).toBeGreaterThan(0);
    expect(v.preExistingDropped).toEqual([]);
  });

  it("reports budget_full when the tier is full and the candidate sorts last", () => {
    const rows = fillTo(90, FILL);
    const v = checkTier0Admission(rows, entry("(pending admission)", 10, FILL));
    expect(v.ok).toBe(false);
    expect(v.reason).toBe("budget_full");
    expect(v.preExistingDropped).toEqual([]);
  });

  it("on update, does not double-count the row being replaced", () => {
    const existing = [entry("core_memory:a", 90, 2_000), entry("core_memory:b", 60, FILL)];
    // Rewriting :a to the SAME size must be admissible — the old cost is gone.
    const v = checkTier0Admission(existing, entry("core_memory:a", 90, 2_000), "core_memory:a");
    expect(v.ok).toBe(true);
  });
});

describe("core_memory add — refusal wording matches what actually happened", () => {
  it("admits a small high-priority entry into an already-overflowing tier 0, and says so", async () => {
    const tool = makeTool(overflowingSet());
    const res = await tool.execute("t", { action: "add", tier: 0, text: "short rule", priority: 99 });
    expect((res!.details as { id?: string }).id).toBe("core_memory:new");
  });

  it("names only newly-evicted entries, and flags pre-existing overflow separately", async () => {
    // 40 uniform BIG entries against a budget that fits fewer: the tail is
    // already dropped. A p100 add of the same size consumes one admission
    // slot, so exactly ONE eviction is new.
    const tool = makeTool(overflowingSet());
    const res = await tool.execute("t", {
      action: "add", tier: 0, text: "y".repeat(BIG), priority: 100,
    });
    const d = res!.details as { error: boolean; reason: string; evicted: unknown[] };
    expect(d.reason).toBe("would_evict");
    expect(d.evicted).toHaveLength(1);
    expect(textOf(res as never)).toContain("already over budget before this write");
  });
});

describe("core_memory update — routed through the same budget check", () => {
  it("lets a priority raise through — cost is the text length, so a raise cannot evict", async () => {
    const rows = fillTo(60, FILL, [entry("core_memory:a", 50, 5_000)]);
    expect(applyCoreBudgetVerbose([...rows], TIER0_BUDGET).dropped).toEqual([]);

    const written: Record<string, unknown>[] = [];
    const tool = makeTool(rows, (f) => written.push(f));
    const res = await tool.execute("t", { action: "update", id: "core_memory:a", priority: 100 });
    expect((res!.details as { id?: string }).id).toBe("core_memory:a");
    expect(written).toHaveLength(1);

    const after = rows.map((r) => (String(r.id) === "core_memory:a" ? { ...r, priority: 100 } : r));
    expect(applyCoreBudgetVerbose(after, TIER0_BUDGET).dropped).toEqual([]);
  });

  it("still refuses an update that moves a row INTO tier 0 when there is no room", async () => {
    const rows = fillTo(90, FILL);
    rows.push(entry("core_memory:t1row", 10, FILL, 1)); // currently tier 1

    const written: Record<string, unknown>[] = [];
    const tool = makeTool(rows, (f) => written.push(f));
    const res = await tool.execute("t", { action: "update", id: "core_memory:t1row", tier: 0 });
    expect((res!.details as { reason?: string }).reason).toBe("budget_full");
    expect(written).toHaveLength(0);
  });

  it("admits an oversized rewrite and the renderer keeps it WHOLE", async () => {
    // The store keeps the full text and the injection renders all of it —
    // there is no per-item cap any more. An update that would push OTHER
    // entries out is what the budget check guards against, not size itself.
    const written: Record<string, unknown>[] = [];
    const tool = makeTool([entry("core_memory:a", 100, 200)], (f) => written.push(f));
    const res = await tool.execute("t", {
      action: "update", id: "core_memory:a", text: "z".repeat(50_000),
    });
    expect((res!.details as { id?: string }).id).toBe("core_memory:a");
    expect((written[0].text as string).length).toBe(50_000);
    const rendered = applyCoreBudgetVerbose([entry("core_memory:a", 100, 50_000)], TIER0_BUDGET);
    expect(rendered.kept[0].text.length).toBe(50_000);
    expect(rendered.truncated).toEqual([]);
  });

  it("refuses a rewrite that would grow past the budget and push the tail out", async () => {
    const rows = fillTo(60, FILL, [entry("core_memory:a", 100, 200)]);
    const written: Record<string, unknown>[] = [];
    const tool = makeTool(rows, (f) => written.push(f));
    const res = await tool.execute("t", {
      action: "update", id: "core_memory:a", text: "z".repeat(200 + 2 * (FILL + FRAMING)),
    });
    expect((res!.details as { reason?: string }).reason).toBe("would_evict");
    expect(written).toHaveLength(0);
  });

  it("allows a rewrite that stays inside the budget", async () => {
    const written: Record<string, unknown>[] = [];
    const tool = makeTool([entry("core_memory:a", 100, 200)], (f) => written.push(f));
    const res = await tool.execute("t", {
      action: "update", id: "core_memory:a", text: "z".repeat(1_500),
    });
    expect((res!.details as { id?: string }).id).toBe("core_memory:a");
    expect((written[0].text as string).length).toBe(1_500);
  });

  it("does not block an update that moves a row OUT of tier 0", async () => {
    const written: Record<string, unknown>[] = [];
    const tool = makeTool([entry("core_memory:a", 100, 200)], (f) => written.push(f));
    // Rewritten for soul v2: tier 1 now has its own write-time admission
    // (20k), so the moved text must fit tier 1 — the tier-0 cap is not what
    // decides. (It used to move a 50k text, which tier 1 now refuses.)
    const res = await tool.execute("t", {
      action: "update", id: "core_memory:a", text: "z".repeat(15_000), tier: 1,
    });
    expect((res!.details as { id?: string }).id).toBe("core_memory:a");
  });

  it("tier-1 add is admitted against the tier-1 budget (new in soul v2: it had no write-time check)", async () => {
    const tool = makeTool([entry("core_memory:t1", 50, 15_000, 1)]);
    const refused = await tool.execute("t", { action: "add", text: "y".repeat(6_000), tier: 1 });
    expect((refused!.details as { reason?: string }).reason).toBe("budget_full");
    const ok = await tool.execute("t", { action: "add", text: "y".repeat(4_000), tier: 1 });
    expect((ok!.details as { id?: string }).id).toBe("core_memory:new");
  });

  it("the 'persona' category is reserved like 'soul'", async () => {
    const tool = makeTool([]);
    const r = await tool.execute("t", { action: "add", text: "be nice", category: "persona", tier: 0 });
    expect((r!.details as { reason?: string }).reason).toBe("reserved_category");
  });

  it("refuses to move a text into tier 1 that tier 1 could not render (tier-1 admission)", async () => {
    const tool = makeTool([entry("core_memory:a", 100, 200)]);
    const res = await tool.execute("t", {
      action: "update", id: "core_memory:a", text: "z".repeat(50_000), tier: 1,
    });
    expect((res!.details as { reason?: string }).reason).toBe("budget_full");
    expect(res!.content[0].text).toMatch(/^Tier 1 budget full/);
  });

  it("charges text growth, not priority", () => {
    const rows = [entry("core_memory:a", 50, 5_000), entry("core_memory:b", 40, FILL)];
    const base = applyCoreBudgetVerbose([...rows], TIER0_BUDGET).usedChars;
    const raised = checkTier0Admission(rows, { ...rows[0], priority: 100 }, "core_memory:a");
    expect(raised.usedChars).toBe(base);
    const grown = checkTier0Admission(rows, { ...rows[0], text: "x".repeat(6_000) }, "core_memory:a");
    expect(grown.usedChars).toBe(base + 1_000);
  });
});

describe("tier 1 renders verbatim under its own budget", () => {
  it("gives a session directive its full text, same as tier 0", () => {
    const t1 = applyCoreBudgetVerbose([entry("core_memory:t1", 100, 5_000, 1)], getTier1BudgetChars(calcBudgets(DEFAULT_CONTEXT_WINDOW)));
    const t0 = applyCoreBudgetVerbose([entry("core_memory:t0", 100, 5_000)], TIER0_BUDGET);
    expect(t1.kept[0].text.length).toBe(5_000);
    expect(t0.kept[0].text.length).toBe(5_000);
  });

  it("still holds each tier to its own separate budget", () => {
    expect(getTier1BudgetChars(calcBudgets(DEFAULT_CONTEXT_WINDOW))).not.toBe(TIER0_BUDGET);
  });
});
