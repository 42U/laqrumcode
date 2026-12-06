/**
 * Drain isolation (writepath design 6a) and the auto-drain runtime pieces that
 * need no database: the session registry and its binding semantics, the
 * daemon-side tool gate, the fetch/commit handlers for bound sessions (mock
 * store), the idle-exit hold, the kill plan, the env clamps, the log tail and
 * the banner gating. The database-backed flow (claim → child → revert/park)
 * is in drain-batch-db.test.ts.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("../src/engine/maintenance.js", () => ({ runBootstrapMaintenance: vi.fn() }));

import {
  registerDrainSession, bindDrainSession, unregisterDrainSession, takeDrainPayload,
  getDrainBinding, isRegisteredDrainSession, isRetiredDrainSession, drainSessionUsesModel,
  checkDrainToolAccess, UNREGISTERED_DRAIN_REFUSAL, _resetDrainRegistryForTest,
} from "../src/engine/drain-registry.js";
import { DRAIN_SCOPE_REFUSAL, MCP_TOOLS } from "../src/shared/tool-defs.js";
import { handleFetchPendingWork, handleCommitWorkResults, DRAIN_SESSION_DONE } from "../src/tools/pending-work.js";
import {
  __testing, autoDrainHandlesQueue, resolveDrainItemsPerRun, resolveDrainItemTimeoutMs, resolveDrainMaxDaily,
  drainKillPlan, DRAIN_PROMPT, DRAIN_ITEMS_PER_RUN_DEFAULT, DRAIN_ITEM_TIMEOUT_DEFAULT_MS, DRAIN_MAX_DAILY_DEFAULT,
} from "../src/daemon/auto-drain.js";
import { DaemonServer } from "../src/daemon/server.js";
import type { GlobalPluginState, SessionState } from "../src/engine/state.js";

const REPO = join(__dirname, "..");
const SILENT = { info: () => {}, warn: () => {}, error: () => {} };
const sess = (sessionId: string) => ({ sessionId }) as unknown as SessionState;
const parse = (r: { content: Array<{ text: string }> }) => {
  try { return JSON.parse(r.content[0].text); } catch { return r.content[0].text; }
};

beforeEach(() => _resetDrainRegistryForTest());

describe("drain registry", () => {
  // 2026-12 (review finding 11): the bound item is handed out idempotently —
  // the same item on every call, payload kept until unregister — so a fetch
  // whose response was lost can be answered again. Whether it may still be
  // served is decided against the row (pending-work serveBoundDrainItem), not
  // by "already served once". Before, the second take returned null and the
  // payload was dropped.
  it("binds a registered session to one item and always hands out that same item", () => {
    registerDrainSession("s1", "haiku");
    expect(isRegisteredDrainSession("s1")).toBe(true);
    bindDrainSession("s1", "pending_work:a", { work_id: "pending_work:a", data: 1 });
    expect(() => bindDrainSession("s1", "pending_work:b", {})).toThrow(/already bound/);
    expect(takeDrainPayload("s1")).toEqual({ workId: "pending_work:a", payload: { work_id: "pending_work:a", data: 1 } });
    expect(takeDrainPayload("s1")).toEqual({ workId: "pending_work:a", payload: { work_id: "pending_work:a", data: 1 } });
    expect(getDrainBinding("s1")?.served).toBe(true);
    expect(getDrainBinding("s1")?.charged).toBe(false); // only a real fetch charges
    unregisterDrainSession("s1");
    expect(getDrainBinding("s1")).toBeUndefined(); // payload released with the binding
  });

  it("an unregistered session is retired: it no longer counts as registered but stays recognisable", () => {
    registerDrainSession("s2", "opus");
    unregisterDrainSession("s2");
    expect(isRegisteredDrainSession("s2")).toBe(false);
    expect(isRetiredDrainSession("s2")).toBe(true);
    expect(() => bindDrainSession("s2", "pending_work:x", {})).toThrow(/not registered/);
  });

  it("records the launch model for the opus-only check (unregistered / other model = false)", () => {
    registerDrainSession("o", "opus");
    registerDrainSession("h", "haiku");
    expect(drainSessionUsesModel("o", "opus")).toBe(true);
    expect(drainSessionUsesModel("h", "opus")).toBe(false);
    expect(drainSessionUsesModel("nobody", "opus")).toBe(false);
    expect(drainSessionUsesModel(undefined, "opus")).toBe(false);
  });
});

describe("daemon-side tool gate (checkDrainToolAccess)", () => {
  it("a registered drain session may call only fetch_pending_work and commit_work_results", () => {
    registerDrainSession("d", "haiku");
    for (const t of MCP_TOOLS) {
      const allowed = t.name === "fetch_pending_work" || t.name === "commit_work_results";
      expect(checkDrainToolAccess(t.name, "d", false), t.name).toBe(allowed ? null : DRAIN_SCOPE_REFUSAL);
      // the relay's tag changes nothing for a registered session
      expect(checkDrainToolAccess(t.name, "d", true), t.name).toBe(allowed ? null : DRAIN_SCOPE_REFUSAL);
    }
  });

  it("a session tagged as a drain that the daemon did not register gets nothing (fail closed)", () => {
    for (const t of MCP_TOOLS) expect(checkDrainToolAccess(t.name, "stranger", true)).toBe(UNREGISTERED_DRAIN_REFUSAL);
  });

  it("a finished drain session is refused even when its relay sends no tag", () => {
    registerDrainSession("done", "haiku");
    unregisterDrainSession("done");
    expect(checkDrainToolAccess("fetch_pending_work", "done", false)).toBe(UNREGISTERED_DRAIN_REFUSAL);
  });

  it("an ordinary session is untouched", () => {
    for (const t of MCP_TOOLS) expect(checkDrainToolAccess(t.name, "normal", false)).toBeNull();
  });

  it("the daemon's tool dispatch runs the gate before creating any session state, with the relay's tag", () => {
    const src = readFileSync(join(REPO, "src", "daemon", "index.ts"), "utf8");
    const wrap = src.slice(src.indexOf("const wrapToolHandler = ("), src.indexOf("// All tool handlers wired through"));
    const gate = wrap.indexOf("checkDrainToolAccess(handlerName, sessionId, env?.drainSession === true)");
    expect(gate).toBeGreaterThan(0);
    expect(gate).toBeLessThan(wrap.indexOf("getOrCreateSession("));
    // ...and handlerName is the MCP tool name the gate compares against
    expect(src).toMatch(/wrapToolHandler\(handleFetchPendingWork, "fetch_pending_work"\)/);
    expect(src).toMatch(/wrapToolHandler\(handleCoreMemory, "core_memory"\)/);
  });

  it("the relay sends the drain tag, and the single-process server applies the same gate", () => {
    const relay = readFileSync(join(REPO, "src", "mcp-client", "index.ts"), "utf8");
    expect(relay).toMatch(/isDrainSession\(\) \? \{ sessionId: SESSION_ID, args, drainSession: true \}/);
    expect(relay.match(/toolEnvelope\(args\)/g)?.length).toBe(2); // first call and the retry
    const legacy = readFileSync(join(REPO, "src", "mcp-server.ts"), "utf8");
    expect(legacy).toMatch(/checkDrainToolAccess\(name, process\.env\.LAQRUMCODE_SESSION_ID, isDrainSession\(\)\)/);
  });
});

/** Mock store that records every query and answers the bound-serve UPDATE. */
function mockState(opts: { serveOwned?: boolean } = {}) {
  const calls: Array<{ sql: string; b?: Record<string, unknown> }> = [];
  const store = {
    isAvailable: () => true,
    queryFirst: vi.fn(async (sql: string, b?: Record<string, unknown>) => {
      calls.push({ sql, b });
      if (/SET attempts = \(attempts \?\? 0\) \+ 1, processing_started_at = time::now\(\)/.test(sql)) {
        return opts.serveOwned === false ? [] : [{ id: "pending_work:a" }];
      }
      return [];
    }),
    queryExec: vi.fn(async (sql: string, b?: Record<string, unknown>) => { calls.push({ sql, b }); }),
    queryMulti: vi.fn(async () => undefined),
  };
  return { state: { store, embeddings: { isAvailable: () => false } } as unknown as GlobalPluginState, calls, store };
}

describe("fetch_pending_work for a bound drain session", () => {
  // 2026-12 (review finding 11): a repeat fetch no longer answers "done" by
  // itself; it re-checks the row (read-only, no second charge) and answers
  // "done" only when the row is no longer this session's claim — which the
  // mock store (SELECT → []) says here.
  it("returns ONLY the bound item, counts the attempt once with a drain_session guard, and is 'done' once the row is no longer its claim", async () => {
    registerDrainSession("s", "haiku");
    bindDrainSession("s", "pending_work:a", { work_id: "pending_work:a", work_type: "coalesced_extraction", data: { x: 1 } });
    const { state, calls } = mockState();
    const first = parse(await handleFetchPendingWork(state, sess("s"), {}));
    expect(first.work_id).toBe("pending_work:a");
    // no claim of any other row happened: the only query is the guarded attempt count
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toMatch(/^UPDATE pending_work:a SET attempts = \(attempts \?\? 0\) \+ 1/);
    expect(calls[0].sql).toMatch(/WHERE status = "processing" AND drain_session = \$ds/);
    expect(calls[0].b).toEqual({ ds: "s" });
    const second = parse(await handleFetchPendingWork(state, sess("s"), {}));
    expect(second).toEqual(DRAIN_SESSION_DONE);
    // the second call only READ the row (guarded by the session) — no claim,
    // no second attempt
    expect(calls).toHaveLength(2);
    expect(calls[1].sql).toMatch(/^SELECT id FROM pending_work:a WHERE status = "processing" AND drain_session = \$ds/);
    expect(calls.filter((c) => /SET attempts/.test(c.sql))).toHaveLength(1);
  });

  it("a repeat fetch while the row is still its claim re-serves the SAME payload without charging again (lost-response retry)", async () => {
    registerDrainSession("s", "haiku");
    const payload = { work_id: "pending_work:a", work_type: "coalesced_extraction", data: { x: 1 } };
    bindDrainSession("s", "pending_work:a", payload);
    const { state, calls, store } = mockState();
    store.queryFirst.mockImplementation(async (sql: string, b?: Record<string, unknown>) => {
      calls.push({ sql, b });
      return [{ id: "pending_work:a" }]; // the charge matched, and the row is still processing under "s"
    });
    const first = parse(await handleFetchPendingWork(state, sess("s"), {}));
    const again = parse(await handleFetchPendingWork(state, sess("s"), {}));
    expect(first).toEqual(payload);
    expect(again).toEqual(payload);
    expect(calls.filter((c) => /SET attempts/.test(c.sql))).toHaveLength(1);
    expect(getDrainBinding("s")?.charged).toBe(true);
  });

  it("two concurrent fetches share ONE attempt charge", async () => {
    registerDrainSession("s", "haiku");
    bindDrainSession("s", "pending_work:a", { work_id: "pending_work:a" });
    const { state, calls, store } = mockState();
    store.queryFirst.mockImplementation(async (sql: string, b?: Record<string, unknown>) => {
      calls.push({ sql, b });
      await new Promise((r) => setTimeout(r, 20));
      return [{ id: "pending_work:a" }];
    });
    const [x, y] = await Promise.all([
      handleFetchPendingWork(state, sess("s"), {}), handleFetchPendingWork(state, sess("s"), {}),
    ]);
    expect(parse(x).work_id).toBe("pending_work:a");
    expect(parse(y).work_id).toBe("pending_work:a"); // the same item, never another
    expect(calls.filter((c) => /SET attempts/.test(c.sql))).toHaveLength(1);
  });

  it("serves nothing when the row is no longer held by the session", async () => {
    registerDrainSession("s", "haiku");
    bindDrainSession("s", "pending_work:a", { work_id: "pending_work:a" });
    const { state } = mockState({ serveOwned: false });
    expect(parse(await handleFetchPendingWork(state, sess("s"), {}))).toEqual(DRAIN_SESSION_DONE);
  });

  it("a finished drain session gets the refusal, not a claim", async () => {
    registerDrainSession("old", "haiku");
    unregisterDrainSession("old");
    const { state, calls } = mockState();
    expect(parse(await handleFetchPendingWork(state, sess("old"), {}))).toBe(UNREGISTERED_DRAIN_REFUSAL);
    expect(calls).toHaveLength(0);
  });
});

describe("commit_work_results for a bound drain session", () => {
  it("refuses any work id other than the bound one, without touching the database", async () => {
    registerDrainSession("s", "haiku");
    bindDrainSession("s", "pending_work:a", { work_id: "pending_work:a" });
    takeDrainPayload("s");
    const { state, calls } = mockState();
    const out = parse(await handleCommitWorkResults(state, sess("s"), { work_id: "pending_work:other", results: {} }));
    expect(out.success).toBe(false);
    expect(out.refused).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("refuses a commit before the item was fetched", async () => {
    registerDrainSession("s", "haiku");
    bindDrainSession("s", "pending_work:a", { work_id: "pending_work:a" });
    const { state, calls } = mockState();
    const out = parse(await handleCommitWorkResults(state, sess("s"), { work_id: "pending_work:a", results: {} }));
    expect(out.refused).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("the bound id goes through the commit CAS, gated on the row still being this session's claim", async () => {
    registerDrainSession("s", "haiku");
    bindDrainSession("s", "pending_work:a", { work_id: "pending_work:a" });
    takeDrainPayload("s");
    const { state, calls } = mockState();
    const out = parse(await handleCommitWorkResults(state, sess("s"), { work_id: "pending_work:a", results: {} }));
    expect(out.skipped).toBe(true); // mock CAS matched nothing
    expect(calls[0].sql).toMatch(/WHERE \(status = "processing" AND drain_session = \$ds\) OR \(status = "committing" AND committing_token = \$tok\)/);
    expect(calls[0].b?.ds).toBe("s");
  });

  // 2026-12 (review finding 7): an ordinary session may commit only a row no
  // drain session holds; before, its CAS accepted any "processing" row.
  it("an ordinary session's CAS only matches a row no drain session holds", async () => {
    const { state, calls } = mockState();
    await handleCommitWorkResults(state, sess("normal"), { work_id: "pending_work:a", results: {} });
    expect(calls[0].sql).toMatch(/WHERE \(status = "processing" AND drain_session IS NONE\) OR \(status = "committing" AND committing_token = \$tok\)/);
    expect(calls[0].b?.ds).toBeUndefined();
  });

  it("a finished drain session cannot commit", async () => {
    registerDrainSession("old", "haiku");
    unregisterDrainSession("old");
    const { state, calls } = mockState();
    expect(parse(await handleCommitWorkResults(state, sess("old"), { work_id: "pending_work:a", results: {} }))).toBe(UNREGISTERED_DRAIN_REFUSAL);
    expect(calls).toHaveLength(0);
  });
});

describe("idle exit is held while a batch waits on a child", () => {
  let server: DaemonServer | null = null;
  afterEach(async () => { if (server) { try { await server.close(); } catch { /* ok */ } server = null; } });

  it("the idle reaper does not fire while a hold is in place, and re-arms on release", async () => {
    const reaped = vi.fn();
    server = new DaemonServer({ socketPath: null, tcpPort: 0, log: SILENT, idleTimeoutMs: 60, onIdleReap: reaped });
    await server.listen(); // zero clients: the idle timer is armed now
    const release = server.holdActivity("auto-drain batch");
    expect(server.activeHolds()).toEqual(["auto-drain batch"]);
    await new Promise((r) => setTimeout(r, 200));
    expect(reaped).not.toHaveBeenCalled();
    release();
    release(); // idempotent
    expect(server.activeHolds()).toEqual([]);
    await new Promise((r) => setTimeout(r, 200));
    expect(reaped).toHaveBeenCalledTimes(1);
  });

  it("the graceful supersede exit waits for the hold too", async () => {
    const ready = vi.fn();
    server = new DaemonServer({ socketPath: null, tcpPort: 0, log: SILENT, onSupersedeReady: ready });
    await server.listen();
    const release = server.holdActivity("auto-drain batch");
    server.markPendingSupersede();
    expect(ready).not.toHaveBeenCalled();
    release();
    expect(ready).toHaveBeenCalledTimes(1);
  });

  it("the scheduler takes the hold through its options and the daemon wires it to the server", () => {
    const src = readFileSync(join(REPO, "src", "daemon", "index.ts"), "utf8");
    expect(src).toMatch(/holdActivity: \(reason\) => daemonServer\?\.holdActivity\(reason\) \?\? \(\(\) => \{\}\)/);
    // a SessionEnd-triggered batch runs with the armed scheduler's options
    // (hold included), not the bare ones the hook passes
    const drainSrc = readFileSync(join(REPO, "src", "daemon", "auto-drain.ts"), "utf8");
    expect(drainSrc).toMatch(/runDrainBatch\(state, schedulerOpts \?\? opts, reason\)/);
  });
});

describe("runtime cap: process-tree kill plan", () => {
  it("POSIX signals the child's process group (negative pid), SIGTERM then SIGKILL", () => {
    expect(drainKillPlan("linux", 4242, "SIGTERM")).toEqual({ kind: "group", target: -4242, signal: "SIGTERM" });
    expect(drainKillPlan("darwin", 4242, "SIGKILL")).toEqual({ kind: "group", target: -4242, signal: "SIGKILL" });
  });
  it("Windows ends the whole tree with taskkill /T /F", () => {
    expect(drainKillPlan("win32", 4242, "SIGTERM")).toEqual({ kind: "taskkill", command: "taskkill", args: ["/PID", "4242", "/T", "/F"] });
  });
});

describe("batch sizing, runtime cap and daily cap configuration", () => {
  it("items per run: default 10, clamped to 1..100, garbage → default", () => {
    expect(resolveDrainItemsPerRun({})).toBe(DRAIN_ITEMS_PER_RUN_DEFAULT);
    expect(DRAIN_ITEMS_PER_RUN_DEFAULT).toBe(10);
    expect(resolveDrainItemsPerRun({ LAQRUMCODE_AUTO_DRAIN_ITEMS_PER_RUN: "3" })).toBe(3);
    expect(resolveDrainItemsPerRun({ LAQRUMCODE_AUTO_DRAIN_ITEMS_PER_RUN: "0" })).toBe(1);
    expect(resolveDrainItemsPerRun({ LAQRUMCODE_AUTO_DRAIN_ITEMS_PER_RUN: "100000" })).toBe(100);
    expect(resolveDrainItemsPerRun({ LAQRUMCODE_AUTO_DRAIN_ITEMS_PER_RUN: "lots" })).toBe(DRAIN_ITEMS_PER_RUN_DEFAULT);
  });
  it("per-item runtime cap: default 10 min, clamped to 1..30 min", () => {
    expect(resolveDrainItemTimeoutMs({})).toBe(DRAIN_ITEM_TIMEOUT_DEFAULT_MS);
    expect(DRAIN_ITEM_TIMEOUT_DEFAULT_MS).toBe(600_000);
    expect(resolveDrainItemTimeoutMs({ LAQRUMCODE_AUTO_DRAIN_ITEM_TIMEOUT_MS: "1" })).toBe(60_000);
    expect(resolveDrainItemTimeoutMs({ LAQRUMCODE_AUTO_DRAIN_ITEM_TIMEOUT_MS: "999999999" })).toBe(1_800_000);
    expect(resolveDrainItemTimeoutMs({ LAQRUMCODE_AUTO_DRAIN_ITEM_TIMEOUT_MS: "120000" })).toBe(120_000);
  });
  it("daily cap counts extractor launches (items): same key, default raised to 200, 0 = unlimited", () => {
    expect(resolveDrainMaxDaily({})).toBe(DRAIN_MAX_DAILY_DEFAULT);
    expect(DRAIN_MAX_DAILY_DEFAULT).toBe(200);
    expect(resolveDrainMaxDaily({ LAQRUMCODE_AUTO_DRAIN_MAX_DAILY: "0" })).toBe(0);
    expect(resolveDrainMaxDaily({ LAQRUMCODE_AUTO_DRAIN_MAX_DAILY: "50" })).toBe(50);
    expect(resolveDrainMaxDaily({ LAQRUMCODE_AUTO_DRAIN_MAX_DAILY: "-3" })).toBe(DRAIN_MAX_DAILY_DEFAULT);
  });
});

describe("single-item drain prompt and agents", () => {
  it("the prompt asks for one item (all its segments) and one commit, and no loop", () => {
    expect(DRAIN_PROMPT).toMatch(/exactly ONE/);
    expect(DRAIN_PROMPT).toMatch(/fetch_pending_work to get your item/);
    // 2026-12-01: a large item arrives in N segments; the prompt says how to
    // get the rest of the SAME item and not to commit on a partial payload.
    expect(DRAIN_PROMPT).toMatch(/If the result says the item is delivered in N segments, call fetch_pending_work again with \{"segment": 2\}, then 3, up to N/);
    expect(DRAIN_PROMPT).toMatch(/the full payload is the slices of segments 1\.\.N concatenated in order/);
    expect(DRAIN_PROMPT).toMatch(/Do not commit before you have read all N segments/);
    expect(DRAIN_PROMPT).not.toMatch(/exactly once/);
    // Soul v2: a soul result that fails validation answers retryable:true and
    // the same model corrects it and commits the SAME work id again (at most
    // 3 attempts); otherwise there is exactly one commit. Still one item.
    expect(DRAIN_PROMPT).toMatch(/commit_work_results with that item's work_id/);
    expect(DRAIN_PROMPT).toMatch(/If that answers retryable:true, correct your output as its errors say and commit the same work_id again/);
    expect(DRAIN_PROMPT).toMatch(/otherwise do not commit again/);
    expect(DRAIN_PROMPT).toMatch(/do not fetch another item/);
    expect(DRAIN_PROMPT).not.toMatch(/Repeat until|Loop:/);
    // the payload is fetched through the tool, never carried in argv
    const args = __testing.buildDrainArgs({ pluginDir: "/p", agentName: "a", model: "haiku", mcpConfigPath: "/m" });
    expect(args[args.length - 1]).toBe(DRAIN_PROMPT);
    expect(DRAIN_PROMPT.length).toBeLessThan(2000);
  });
  it("both extractor agents process one item and no longer loop", () => {
    for (const f of ["memory-extractor.md", "memory-extractor-lite.md"]) {
      const md = readFileSync(join(REPO, "agents", f), "utf8");
      expect(md, f).toMatch(/Process exactly one item: fetch it \(every segment of it\), commit once, stop\./);
      expect(md, f).toMatch(/call `fetch_pending_work` with `\{ "segment": 2 \}`, then 3, up to N/);
      expect(md, f).toMatch(/Do not commit, and do not act on the item, before you have read all N segments/);
      expect(md, f).not.toMatch(/fetch once|Call `fetch_pending_work` once/);
      expect(md, f).not.toMatch(/Go back to step 1/);
    }
  });
});

describe("failed-run log tail (soak finding 7)", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "drain-tail-")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("returns only this child's output, at most the last N bytes, redacted, one line", () => {
    const p = join(dir, "auto-drain.log");
    writeFileSync(p, "=== earlier child ===\nold output that must not appear\n=== header ===\n");
    const offset = readFileSync(p).length;
    appendFileSync(p, "error: unknown option '--tools'\n<system-reminder>x</system-reminder>\ntoken sk-ant-api03-" + "a".repeat(90) + "\n");
    const tail = __testing.readDrainLogTail(p, offset, 500);
    expect(tail).toMatch(/unknown option '--tools'/);
    expect(tail).not.toMatch(/old output/);
    expect(tail).not.toMatch(/sk-ant-api03-aaaa/);
    expect(tail).not.toMatch(/<system-reminder>/);
    expect(tail).not.toMatch(/[\r\n]/);
    appendFileSync(p, "y".repeat(2000));
    expect(__testing.readDrainLogTail(p, offset, 500).length).toBeLessThanOrEqual(500);
    expect(__testing.readDrainLogTail(p, readFileSync(p).length, 500)).toBe(""); // nothing new
    expect(__testing.readDrainLogTail(join(dir, "missing.log"), 0, 500)).toBe("");
  });

  it("is appended to the error row after the 300-char message", async () => {
    const execs: Array<Record<string, unknown>> = [];
    const state = { store: { isAvailable: () => true, queryExec: async (_s: string, b: { data: Record<string, unknown> }) => { execs.push(b.data); } } } as unknown as GlobalPluginState;
    await __testing.recordDrainRun(state, "error", { error: "m".repeat(400), logTail: "the cli said no" });
    expect(execs[0].error).toBe("m".repeat(300) + " | log tail: the cli said no");
  });
});

describe("pending-work banners only when auto-drain is off or unavailable", () => {
  const saved = { bin: process.env.LAQRUMCODE_CLAUDE_BIN, auto: process.env.LAQRUMCODE_AUTO_DRAIN };
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "drain-banner-"));
    const bin = join(dir, "claude");
    writeFileSync(bin, "");
    process.env.LAQRUMCODE_CLAUDE_BIN = bin;
    delete process.env.LAQRUMCODE_AUTO_DRAIN;
    __testing.resetClaudeBinCache();
  });
  afterEach(() => {
    __testing.setSchedulerStartedForTest(false);
    __testing.resetClaudeBinCache();
    if (saved.bin === undefined) delete process.env.LAQRUMCODE_CLAUDE_BIN; else process.env.LAQRUMCODE_CLAUDE_BIN = saved.bin;
    if (saved.auto === undefined) delete process.env.LAQRUMCODE_AUTO_DRAIN; else process.env.LAQRUMCODE_AUTO_DRAIN = saved.auto;
    rmSync(dir, { recursive: true, force: true });
  });

  it("autoDrainHandlesQueue: armed scheduler + claude binary → true; disabled or not armed → false", () => {
    expect(autoDrainHandlesQueue()).toBe(false); // scheduler not armed in this process
    __testing.setSchedulerStartedForTest(true);
    expect(autoDrainHandlesQueue()).toBe(true);
    process.env.LAQRUMCODE_AUTO_DRAIN = "0";
    expect(autoDrainHandlesQueue()).toBe(false);
  });

  it("SessionStart emits the one-item-per-subagent note only when auto-drain does not handle the queue", async () => {
    const { handleSessionStart } = await import("../src/hook-handlers/session-start.js");
    const store = new Proxy({
      isAvailable: () => true,
      queryFirst: async (sql: string) => (/GROUP BY work_type/.test(sql) ? [{ work_type: "coalesced_extraction", n: 2 }] : []),
      queryExec: async () => undefined,
    } as Record<string, unknown>, {
      get: (t, k) => (k in t ? t[k as string] : async () => { throw new Error(`mock store: ${String(k)} not implemented`); }),
    });
    const sessions = new Map<string, Record<string, unknown>>();
    const state = {
      store,
      embeddings: { isAvailable: () => false },
      workspaceDir: dir,
      config: { paths: { cacheDir: dir } },
      getOrCreateSession: (id: string) => {
        if (!sessions.has(id)) sessions.set(id, { sessionId: id, beginStart: () => () => {} });
        return sessions.get(id);
      },
    } as unknown as GlobalPluginState;
    const textOf = (r: unknown) => JSON.stringify(r);

    // auto-drain not armed (or no binary): the note, worded for one item per subagent
    const off = textOf(await handleSessionStart(state, { session_id: "ban-1", cwd: dir }));
    expect(off).toMatch(/PENDING WORK/);
    expect(off).toMatch(/Process ONE item per subagent/);
    expect(off).toMatch(/call fetch_pending_work to get it \(if the result says it is delivered in N segments, call it again with segment 2 through N and read them all\), then commit_work_results once/);
    expect(off).not.toMatch(/fetch_pending_work once/);
    expect(off).not.toMatch(/loop fetch_pending_work/);

    // auto-drain armed with a binary: nothing about pending work
    __testing.setSchedulerStartedForTest(true);
    const on = textOf(await handleSessionStart(state, { session_id: "ban-2", cwd: dir }));
    expect(on).not.toMatch(/PENDING WORK/);
  }, 30_000);

  it("UserPromptSubmit gates its note the same way and words it for one item per subagent", async () => {
    const { pendingWorkPromptNote } = await import("../src/hook-handlers/user-prompt-submit.js");
    const note = pendingWorkPromptNote(3);
    expect(note).toMatch(/ONE ITEM PER SUBAGENT/);
    expect(note).toMatch(/call fetch_pending_work to get it \(if the result says it is delivered in N segments, call it again with segment 2 through N and read them all\), analyze the data/);
    expect(note).not.toMatch(/fetch_pending_work once/);
    expect(note).not.toMatch(/Repeat until/);
    const src = readFileSync(join(REPO, "src", "hook-handlers", "user-prompt-submit.ts"), "utf8");
    expect(src).toMatch(/const pendingPromise = \(session\.userTurnCount <= 1 && state\.store\.isAvailable\(\) && !autoDrainHandlesQueue\(\)\)/);
  });
});
