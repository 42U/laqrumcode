/**
 * soul_generate zombie / race handling — kept from the PR #22 follow-up
 * hardening, rewritten for soul v2.
 *
 * Rewritten (2026-12, soul v2): the delta-guard merge, the per-section caps,
 * reviseSoulGuarded and the tier-0 re-seed are gone — an evolve now produces
 * ONE validated entry and a full rewrite happens only in soul_consolidate
 * (engine/soul-v2.ts; behaviour covered in test/soul-v2.test.ts and
 * test/soul-v2-db.test.ts). What stays here is the generate side:
 *   #1 stale soul_generate zombies self-complete once a soul exists (fetch
 *      gate + actionable-count gate),
 *   #5 double-graduation race: "exists" is not authorship, so no graduation
 *      event is recorded by the loser.
 * Soul work is only claimable through the opus soul lane now, so the fetch
 * goes through claimNextWorkItem with a registered opus drain session.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import * as pendingWork from "../src/tools/pending-work.js";
import { registerDrainSession, _resetDrainRegistryForTest } from "../src/engine/drain-registry.js";

beforeEach(() => _resetDrainRegistryForTest());

const VALID_SOUL =
  "I verify before I act. I prefer small, reviewable changes over large rewrites, because they are easier " +
  "to check and to undo. I state uncertainty plainly instead of guessing.";

describe("soul_generate: the race loser records no graduation (#5)", () => {
  it("commit resolves 'soul already exists' gracefully with NO author side effects", async () => {
    const item = { id: "pending_work:gen2", work_type: "soul_generate", session_id: "s-gen2", soul_input_chars: 200 };
    const store = {
      isAvailable: () => true,
      queryFirst: vi.fn(async (sql: string) => {
        if (sql.includes(`UPDATE ${item.id}`) && sql.includes("RETURN BEFORE")) return [item];
        if (sql.includes('status = "committing"') && sql.includes("committing_token")) return [{ id: item.id }];
        if (sql.includes("FROM soul:laqrumbrain")) return [{ id: "soul:laqrumbrain" }]; // a soul EXISTS
        return [];
      }),
      queryExec: vi.fn(async () => {}),
      queryMulti: vi.fn(async () => ({ changed: 1, archived: 0 })),
      createCoreMemory: vi.fn(),
    };
    const state = { store, embeddings: { isAvailable: () => false, embed: vi.fn() } } as any;

    const res = await pendingWork.handleCommitWorkResults(state, {} as any, {
      work_id: item.id,
      results: { soul: VALID_SOUL },
    });

    const body = JSON.parse(res.content[0].text);
    expect(body.success).toBe(true);
    expect(body.reason).toBe("soul already exists");
    const gradCall = store.queryExec.mock.calls.find(
      (c: any[]) => typeof c[0] === "string" && c[0].includes("graduation_event"),
    );
    expect(gradCall).toBeUndefined();
    expect(store.queryExec.mock.calls.some((c: any[]) => String(c[0]).includes("CREATE soul:laqrumbrain"))).toBe(false);
    expect(store.createCoreMemory).not.toHaveBeenCalled();
  });
});

describe("soul_generate zombie self-completion (#1)", () => {
  it("the soul lane self-completes a generate item when a soul already exists", async () => {
    const item = { id: "pending_work:pwz", work_type: "soul_generate", session_id: "s-z", priority: 0 };
    let candidateCalls = 0;
    const terminalCalls: Array<Record<string, unknown>> = [];
    const store = {
      isAvailable: () => true,
      queryFirst: vi.fn(async (sql: string) => {
        if (sql.includes("won_chain_ids FROM pending_work")) return []; // stale recovery
        if (sql.includes("SELECT id FROM pending_work")) {
          // First pass: the zombie candidate; second pass (skip-ahead loop): drained.
          return candidateCalls++ === 0 ? [{ id: "pending_work:pwz" }] : [];
        }
        if (sql.includes("UPDATE pending_work:pwz") && sql.includes('status = "processing"')) return [item];
        if (sql.includes("FROM soul:laqrumbrain")) return [{ id: "soul:laqrumbrain" }]; // soul EXISTS
        return [];
      }),
      queryExec: vi.fn(async (sql: string, params?: Record<string, unknown>) => {
        if (sql.includes("pending_work:pwz") && params?.st) terminalCalls.push(params);
      }),
      queryMulti: vi.fn(async () => ({ changed: 1, archived: 0 })),
    };
    const state = { store, embeddings: { isAvailable: () => false, embed: vi.fn() } } as any;
    registerDrainSession("opus-1", "opus");

    const claim = await pendingWork.claimNextWorkItem(state, { drainSession: "opus-1", lane: "soul" });

    // The zombie was terminalized "completed" without any synthesis payload,
    // and the skip-ahead loop drained to the done message.
    expect(claim.workId).toBeNull();
    expect((claim.payload as { empty?: boolean }).empty).toBe(true);
    expect(terminalCalls.some(p => p.st === "completed" && p.wt === "soul_generate")).toBe(true);
    // The claim asked for soul types only.
    const sel = store.queryFirst.mock.calls.find((c: any[]) => String(c[0]).includes("SELECT id FROM pending_work"))!;
    expect(String(sel[0])).toContain("work_type IN $soulTypes");
  });
});

describe("countActionablePendingWork soul gates (#1)", () => {
  it("counts 0 for pending generate rows once a soul exists", async () => {
    const store = {
      isAvailable: () => true,
      queryFirst: vi.fn(async (sql: string) => {
        if (sql.includes("GROUP BY work_type")) return [{ work_type: "soul_generate", n: 3 }];
        if (sql.includes("FROM soul:laqrumbrain")) return [{ id: "soul:laqrumbrain" }]; // soul exists
        return [];
      }),
    };
    expect(await pendingWork.countActionablePendingWork(store as any, { includeSoul: true })).toBe(0);
  });

  it("never counts soul work for the in-session banners (it cannot be served there)", async () => {
    const store = {
      isAvailable: () => true,
      queryFirst: vi.fn(async (sql: string) => {
        if (sql.includes("GROUP BY work_type")) return [{ work_type: "soul_generate", n: 1 }, { work_type: "soul_consolidate", n: 1 }];
        if (sql.includes("FROM soul:laqrumbrain")) return []; // no soul: a generate WOULD be actionable for the lane
        if (sql.includes("count() AS count FROM")) return [{ count: 10_000 }];
        return [];
      }),
    };
    expect(await pendingWork.countActionablePendingWork(store as any)).toBe(0);
  });
});
