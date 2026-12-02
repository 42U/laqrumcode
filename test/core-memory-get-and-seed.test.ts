/**
 * (a) core_memory `get` — the only tool path that returns a directive's FULL
 *     text. Until 2026-09-24 `list` previewed 120 chars and the injection cut
 *     at 800, so a rule's specifics were unreachable from inside a turn.
 * (b) seedSkillsFromJson is active-aware: a seed skill whose only row was
 *     wrongly deactivated (the 2026-05-17 supersede bug took out
 *     ground-on-memory, extract-pdf-gems, recall-explain) is re-created
 *     instead of being treated as present.
 */
import { describe, it, expect, vi } from "vitest";
import { createCoreMemoryToolDef } from "../src/engine/tools/core-memory.js";
import { seedSkillsFromJson } from "../src/engine/maintenance.js";
import { GlobalPluginState, SessionState } from "../src/engine/state.js";
import type { CoreMemoryEntry } from "../src/engine/surreal.js";

function makeTool(rows: CoreMemoryEntry[]) {
  const session = new SessionState("s", "s");
  const store = {
    isAvailable: () => true,
    getAllCoreMemory: async (tier?: number) => (tier == null ? rows : rows.filter((r) => r.tier === tier)),
    createCoreMemory: async () => "core_memory:new",
    updateCoreMemory: async () => true,
    deleteCoreMemory: async () => {},
  };
  const state = { store, embeddings: { isAvailable: () => false }, config: {}, onSessionRemoved: () => {} } as unknown as GlobalPluginState;
  return createCoreMemoryToolDef(state, session);
}

const LONG = "QA RULE: " + "detail ".repeat(400); // ~2.8k chars, far past the old 120/800 cuts

describe("core_memory get", () => {
  it("returns the full text of one entry", async () => {
    const tool = makeTool([{ id: "core_memory:qa", text: LONG, category: "rules", priority: 82, tier: 0, active: true }]);
    const res = await tool.execute("t", { action: "get", id: "core_memory:qa" });
    const text = res!.content[0].text;
    expect(text).toContain(LONG);
    expect(text).toContain(`(${LONG.length} chars)`);
    expect((res!.details as { chars: number }).chars).toBe(LONG.length);
  });

  it("requires an id and reports not_found", async () => {
    const tool = makeTool([]);
    expect((await tool.execute("t", { action: "get" }))!.content[0].text).toContain("'id' is required");
    const miss = await tool.execute("t", { action: "get", id: "core_memory:nope" });
    expect((miss!.details as { reason: string }).reason).toBe("not_found");
  });

  it("list previews with sizes and points at get", async () => {
    const tool = makeTool([{ id: "core_memory:qa", text: LONG, category: "rules", priority: 82, tier: 0, active: true }]);
    const text = (await tool.execute("t", { action: "list" }))!.content[0].text;
    expect(text).toContain(`(${LONG.length} chars)`);
    expect(text).toContain("action=get");
    expect(text).not.toContain(LONG);
  });
});

describe("seedSkillsFromJson is active-aware", () => {
  // Rewritten for the 2026-12 reconcile (design §1): the old version pinned
  // the insert-only per-name SELECT. The property it guarded is unchanged —
  // an INACTIVE row never satisfies a seed — and is asserted here on the
  // reconcile's single row scan. (Full reconcile cases: seed-skills-db.test.ts.)
  it("re-creates a seed skill whose only row is inactive, and leaves that row alone", async () => {
    const created: string[] = [];
    const touched: string[] = [];
    const queryFirst = vi.fn(async (sql: string) => {
      if (/^SELECT id, name, source, active FROM skill$/.test(sql.trim())) {
        return [{ id: "skill:old_gom", name: "ground-on-memory", source: "seed", active: false }];
      }
      return [];
    });
    const queryExec = vi.fn(async (sql: string, b?: Record<string, unknown>) => {
      if (sql.startsWith("CREATE skill")) created.push(String((b?.data as { name: string }).name));
      if (sql.includes("skill:old_gom")) touched.push(sql);
    });
    const state = { store: { isAvailable: () => true, queryFirst, queryExec } } as unknown as GlobalPluginState;
    await seedSkillsFromJson(state);
    expect(created).toContain("ground-on-memory");
    expect(touched).toEqual([]);
  });
});
