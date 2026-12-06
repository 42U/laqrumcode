/**
 * Stale pending-flag self-heal (2026-09-24). `related_to` sat flagged for a
 * DEFINE INDEX that had timed out on a busy boot while the index already
 * existed on the server: every boot warned about a dirty table that was clean
 * and the runbook pointed at a dedup with nothing to dedup. Flagged tables are
 * now re-verified against INFO FOR TABLE and un-flagged when the index exists.
 */
import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureEdgeIndexes, indexExists, pendingFlagPath, GUARDED_EDGE_TABLES } from "../src/engine/edge-indexes.js";
import type { SurrealStore } from "../src/engine/surreal.js";

function fakeStore(indexed: Set<string>, defineThrowsFor: Set<string> = new Set()) {
  const defined: string[] = [];
  const store = {
    isAvailable: () => true,
    queryExec: async (sql: string) => {
      const m = /DEFINE INDEX IF NOT EXISTS (\w+)_inout_unique ON (\w+)/.exec(sql);
      if (m) {
        if (defineThrowsFor.has(m[2])) throw new Error("DEFINE timed out (simulated)");
        indexed.add(m[2]);
        defined.push(m[2]);
      }
    },
    queryMulti: async (sql: string) => {
      const m = /INFO FOR TABLE (\w+)/.exec(sql);
      if (!m) return undefined;
      return { indexes: indexed.has(m[1]) ? { [`${m[1]}_inout_unique`]: `DEFINE INDEX ${m[1]}_inout_unique ON ${m[1]} FIELDS in, out UNIQUE` } : {} };
    },
  } as unknown as SurrealStore;
  return { store, defined };
}

describe("indexExists", () => {
  it("reads INFO FOR TABLE and keys on the index name", async () => {
    const { store } = fakeStore(new Set(["related_to"]));
    expect(await indexExists(store, "related_to")).toBe(true);
    expect(await indexExists(store, "broader")).toBe(false);
  });
});

describe("ensureEdgeIndexes — flagged tables", () => {
  // The flag directories the tests make under the OS temp directory, removed after each.
  const dirs: string[] = [];
  const flagDir = () => { const d = mkdtempSync(join(tmpdir(), "laq-edge-")); dirs.push(d); return d; };
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

  it("clears a stale flag when the index turns out to exist, and removes the flag file", async () => {
    const dir = flagDir();
    writeFileSync(pendingFlagPath(dir), JSON.stringify({ related_to: "2026-09-22 | DEFINE INDEX related_to timed out after 15000ms" }));
    const { store } = fakeStore(new Set(["related_to"]));
    const r = await ensureEdgeIndexes(store, dir);
    expect(r.defined).toContain("related_to");
    expect(r.skipped).toEqual([]);
    expect(r.defined).toHaveLength(GUARDED_EDGE_TABLES.length);
    expect(existsSync(pendingFlagPath(dir))).toBe(false);
  });

  it("keeps a table flagged only when the index is verified missing", async () => {
    const dir = flagDir();
    writeFileSync(pendingFlagPath(dir), JSON.stringify({ related_to: "old | duplicates", owns: "old | timed out" }));
    // owns exists (stale flag); related_to genuinely has no index and its DEFINE fails.
    const { store } = fakeStore(new Set(["owns"]), new Set(["related_to"]));
    const r = await ensureEdgeIndexes(store, dir);
    expect(r.defined).toContain("owns");
    expect(r.skipped).toEqual(["related_to"]);
    const flag = JSON.parse(readFileSync(pendingFlagPath(dir), "utf8"));
    expect(Object.keys(flag)).toEqual(["related_to"]);
  });
});
