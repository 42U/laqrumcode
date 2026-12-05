/**
 * Multi-part hook delivery (src/engine/hook-parts.ts).
 *
 * Claude Code replaces any single hook command's added context over 10,000
 * characters with a ~2 KB preview and a file path (measured on 2.1.333:
 * 9,900 passes, 10,100 is replaced; the cap is per command, 13 x 9,500 in one
 * turn all arrive; outputs land in completion order). laqrumcode's injection
 * is far larger than that — ~68k of directives on a mature install — so before
 * this the model saw two kilobytes of legend and none of the rules.
 */
import { describe, it, expect, afterEach, beforeEach } from "vitest";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  EXTRA_PARTS, HOOK_OUTPUT_LIMIT, _resetHookPartsForTest, awaitTurnPart, buildHookParts,
  claimPrimaryTurn, resolvePartChars, splitContext, turnKeyOf,
} from "../src/engine/hook-parts.js";
import { makeUserPromptPartHandler, wrapContextPart } from "../src/hook-handlers/user-prompt-submit.js";
import { makeHookOutput, registerHookHandler, startHttpApi, stopHttpApi } from "../src/http-api.js";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const posix = process.platform !== "win32";

/** A context shaped like a real full-injection turn on a mature install. */
function realisticContext(): { text: string; entries: string[] } {
  const sentence = (i: number, j: number) => `Rule ${i} clause ${j}: when the "condition" holds, do the thing; never the other thing (see note ${j}).`;
  const entry = (i: number, chars: number) => {
    let s = `DIRECTIVE-${i}-BEGIN `;
    for (let j = 0; s.length < chars; j++) s += sentence(i, j) + " ";
    return s.trimEnd() + ` DIRECTIVE-${i}-END`;
  };
  // sizes modelled on the live install: many 1–3k rules, a few 5k, soul entries of 12k and 25k
  const sizes = [1500, 2200, 900, 3100, 1800, 5200, 2600, 1200, 12000, 25000, 800, 2900, 4100, 1700];
  const entries = sizes.map((c, i) => entry(i + 1, c));
  const lines = [
    "=== RETRIEVAL RATIONALE ===",
    "Retrieved 13 graph nodes + 0 neighbors. Mode: graph.",
    "",
    "<active_directives>",
    "  [rules]",
    ...entries.slice(0, 8).map((e) => `  - ${e}`),
    "  [soul]",
    ...entries.slice(8, 10).map((e) => `  - ${e}`),
    "  [operations]",
    ...entries.slice(10).map((e) => `  - ${e}`),
    "</active_directives>",
    "",
    "<session_directives>",
    "  [tools]",
    "  - MEMORY TOOLS: recall = search graph.",
    "</session_directives>",
    "",
    "<recalled_memory>",
    ...Array.from({ length: 40 }, (_, i) => `  - [#${i + 1}] [memory] RECALL-${i + 1} ${"lorem ipsum dolor sit amet ".repeat(8)}`),
    "</recalled_memory>",
  ];
  return { text: lines.join("\n"), entries };
}

const encodedLen = (wrapped: string) => JSON.stringify(makeHookOutput("UserPromptSubmit", wrapped)).length;
const build = (text: string, maxParts = 1 + EXTRA_PARTS["user-prompt-submit"]) =>
  buildHookParts(text, { maxParts, wrap: wrapContextPart, encode: (w) => makeHookOutput("UserPromptSubmit", w) });

describe("hook-parts: splitting a large context under the per-command limit", () => {
  it("every delivered part — as it goes on the wire — is under the 10,000-character limit", () => {
    const { text } = realisticContext();
    expect(text.length).toBeGreaterThan(70_000);
    const parts = build(text);
    expect(parts.length).toBeGreaterThan(7);
    for (const p of parts) {
      expect(p.length).toBeLessThan(HOOK_OUTPUT_LIMIT);
      expect(encodedLen(p)).toBeLessThan(HOOK_OUTPUT_LIMIT);
    }
  });

  it("nothing is lost: every directive and every recalled item is present, whole, across the parts", () => {
    const { text, entries } = realisticContext();
    const parts = build(text);
    const all = parts.join("\n");
    for (let i = 1; i <= entries.length; i++) {
      expect(all, `directive ${i} begin`).toContain(`DIRECTIVE-${i}-BEGIN`);
      expect(all, `directive ${i} end`).toContain(`DIRECTIVE-${i}-END`);
    }
    for (let i = 1; i <= 40; i++) expect(all).toContain(`RECALL-${i} `);
    // every clause of the 25k entry survives, in order, with nothing dropped at the segment cuts
    const clauses = [...entries[9].matchAll(/Rule 10 clause (\d+):/g)].map((m) => Number(m[1]));
    const seen = [...all.matchAll(/Rule 10 clause (\d+):/g)].map((m) => Number(m[1]));
    expect(seen).toEqual(clauses);
    // total payload is the original plus only labels/wrappers — not duplicated content
    expect(all.length).toBeLessThan(text.length * 1.25);
  });

  it("each part is self-contained: labelled k of n, section tags balanced, long entries marked as segments", () => {
    const { text } = realisticContext();
    const parts = build(text);
    const n = parts.length;
    parts.forEach((p, i) => {
      expect(p, `part ${i + 1} label`).toContain(`part ${i + 1} of ${n}`);
      expect(p.startsWith("<system-reminder>") && p.endsWith("</system-reminder>")).toBe(true);
      for (const tag of ["active_directives", "session_directives", "recalled_memory"]) {
        const opens = (p.match(new RegExp(`<${tag}[ >]`, "g")) ?? []).length;
        const closes = (p.match(new RegExp(`</${tag}>`, "g")) ?? []).length;
        expect(opens, `part ${i + 1} <${tag}> balance`).toBe(closes);
      }
    });
    // a directive block that continues into a later part says so
    expect(parts.slice(1).some((p) => p.includes('<active_directives continued="true">'))).toBe(true);
    // the 25k single-line entry was cut at sentence boundaries and each piece is numbered
    const segs = [...parts.join("\n").matchAll(/\[segment (\d+) of (\d+) of one long entry\]/g)];
    expect(segs.length).toBeGreaterThanOrEqual(4);
    // the legend appears once, in part 1 only
    expect(parts.filter((p) => p.includes("Salience tags help you prioritize")).length).toBe(1);
    expect(parts[0]).toContain("Salience tags help you prioritize");
  });

  it("a small context is delivered as exactly one unlabelled part (no behaviour change for ordinary turns)", () => {
    const small = "<recalled_memory>\n  - [#1] hello\n</recalled_memory>";
    const parts = build(small);
    expect(parts.length).toBe(1);
    expect(parts[0]).not.toMatch(/part 1 of/);
    expect(parts[0]).toContain(small);
    expect(build("")).toEqual([]);
    expect(build("   \n ")).toEqual([]);
  });

  it("text heavy in characters that JSON escapes still fits (the budget is enforced on the encoded size)", () => {
    const nasty = Array.from({ length: 3000 }, (_, i) => `"q${i}"\t\\path\\x`).join("\n");
    const parts = build(nasty);
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) expect(encodedLen(p)).toBeLessThan(HOOK_OUTPUT_LIMIT);
    const all = parts.join("\n");
    for (const i of [0, 1499, 2999]) expect(all).toContain(`"q${i}"`);
  });

  it("when the context exceeds the registered commands, the tail is dropped with an explicit notice — never silently", () => {
    const { text } = realisticContext();
    let overflow: [number, number] | null = null;
    const parts = buildHookParts(text, {
      maxParts: 3, wrap: wrapContextPart, encode: (w) => makeHookOutput("UserPromptSubmit", w),
      onOverflow: (n, c) => { overflow = [n, c]; },
    });
    expect(parts.length).toBe(3);
    expect(parts[2]).toMatch(/further context part\(s\) \(\d+ chars\) could NOT be delivered/);
    expect(overflow).not.toBeNull();
    expect(overflow![0]).toBeGreaterThan(0);
    for (const p of parts) expect(encodedLen(p)).toBeLessThan(HOOK_OUTPUT_LIMIT);
  });

  it("splitContext never produces an empty continued section or a part over budget", () => {
    // a section that ends exactly at a boundary
    const body = ["<recalled_memory>", ...Array.from({ length: 30 }, (_, i) => `item ${i} ${"y".repeat(280)}`), "</recalled_memory>", "tail line"].join("\n");
    for (const budget of [1200, 2000, 3050, 9000]) {
      const parts = splitContext(body, budget);
      for (const p of parts) {
        expect(p.length).toBeLessThanOrEqual(budget);
        expect(p).not.toMatch(/<recalled_memory continued="true">\n<\/recalled_memory>/);
      }
      expect(parts.join("\n")).toContain("tail line");
    }
  });

  it("the part budget is env-tunable within safe bounds", () => {
    expect(resolvePartChars({} as NodeJS.ProcessEnv)).toBe(8600);
    expect(resolvePartChars({ LAQRUMCODE_HOOK_PART_CHARS: "5000" } as NodeJS.ProcessEnv)).toBe(5000);
    expect(resolvePartChars({ LAQRUMCODE_HOOK_PART_CHARS: "50000" } as NodeJS.ProcessEnv)).toBe(9200); // can never be set above the limit
    expect(resolvePartChars({ LAQRUMCODE_HOOK_PART_CHARS: "10" } as NodeJS.ProcessEnv)).toBe(2000);
    expect(resolvePartChars({ LAQRUMCODE_HOOK_PART_CHARS: "junk" } as NodeJS.ProcessEnv)).toBe(8600);
  });
});

describe("hook-parts: rendezvous between the primary command and the part commands", () => {
  beforeEach(() => _resetHookPartsForTest());
  const key = turnKeyOf({ prompt: "hello" });

  it("a part that arrives BEFORE the primary waits for it and gets its own slice", async () => {
    const p2 = awaitTurnPart("s", "user-prompt-submit", key, 1, 2_000);
    const p3 = awaitTurnPart("s", "user-prompt-submit", key, 2, 2_000);
    const p9 = awaitTurnPart("s", "user-prompt-submit", key, 8, 2_000);
    await new Promise((r) => setTimeout(r, 30));
    claimPrimaryTurn("s", "user-prompt-submit", key).deliver(["one", "two", "three"]);
    expect(await p2).toBe("two");
    expect(await p3).toBe("three");
    expect(await p9).toBeNull(); // no such part this turn
  });

  it("a part that arrives AFTER the primary delivered gets its slice immediately", async () => {
    claimPrimaryTurn("s", "user-prompt-submit", key).deliver(["one", "two"]);
    expect(await awaitTurnPart("s", "user-prompt-submit", key, 1, 2_000)).toBe("two");
  });

  it("the same prompt on two consecutive turns never serves the previous turn's parts", async () => {
    claimPrimaryTurn("s", "user-prompt-submit", key).deliver(["A1", "A2"]);
    expect(await awaitTurnPart("s", "user-prompt-submit", key, 1, 2_000)).toBe("A2");
    // turn 2, same text: its part command arrives first this time
    const second = awaitTurnPart("s", "user-prompt-submit", key, 1, 2_000);
    claimPrimaryTurn("s", "user-prompt-submit", key).deliver(["B1", "B2"]);
    expect(await second).toBe("B2");
  });

  it("sessions and events do not see each other's parts", async () => {
    claimPrimaryTurn("s1", "user-prompt-submit", key).deliver(["x1", "x2"]);
    const other = awaitTurnPart("s2", "user-prompt-submit", key, 1, 150);
    const otherEvent = awaitTurnPart("s1", "session-start", key, 1, 150);
    expect(await other).toBeNull();
    expect(await otherEvent).toBeNull();
  });

  it("a primary that never delivers does not hang the part commands", async () => {
    const t0 = Date.now();
    expect(await awaitTurnPart("s", "user-prompt-submit", key, 1, 200)).toBeNull();
    expect(Date.now() - t0).toBeLessThan(1_500);
  });

  it("parts are released in index order", async () => {
    const order: number[] = [];
    const waits = [3, 1, 2].map((i) => awaitTurnPart("s", "user-prompt-submit", key, i, 2_000).then(() => order.push(i)));
    claimPrimaryTurn("s", "user-prompt-submit", key).deliver(["p0", "p1", "p2", "p3"]);
    await Promise.all(waits);
    expect(order).toEqual([1, 2, 3]);
  });

  it("the turn key depends on the prompt, and every command of a turn computes the same one", () => {
    expect(turnKeyOf({ prompt: "a", session_id: "x", cwd: "/1" })).toBe(turnKeyOf({ prompt: "a", session_id: "y", cwd: "/2" }));
    expect(turnKeyOf({ prompt: "a" })).not.toBe(turnKeyOf({ prompt: "b" }));
  });
});

describe("hook-parts: wiring", () => {
  it("hooks.json registers exactly the part commands the daemon serves, with the base event's timeout", () => {
    const hooks = JSON.parse(readFileSync(join(REPO, "hooks", "hooks.json"), "utf8")).hooks;
    for (const [event, base] of [["UserPromptSubmit", "user-prompt-submit"], ["SessionStart", "session-start"]] as const) {
      const cmds: Array<{ command: string; timeout: number }> = hooks[event][0].hooks;
      expect(cmds[0].command.endsWith(`hook-proxy.cjs ${base}`)).toBe(true);
      const partNames = cmds.slice(1).map((c) => c.command.split(" ").pop());
      expect(partNames).toEqual(Array.from({ length: EXTRA_PARTS[base] }, (_, i) => `${base}-part-${i + 1}`));
      for (const c of cmds) expect(c.timeout).toBe(cmds[0].timeout);
    }
    // capacity covers the directive budgets the engine allows (tier 0 120k + tier 1 30k)
    expect((1 + EXTRA_PARTS["user-prompt-submit"]) * resolvePartChars({} as NodeJS.ProcessEnv)).toBeGreaterThan(130_000);
  });

  it("the daemon and the legacy server both register every part handler", () => {
    for (const f of ["src/daemon/index.ts", "src/mcp-server.ts"]) {
      const src = readFileSync(join(REPO, f), "utf8");
      expect(src, f).toMatch(/user-prompt-submit-part-\$\{i\}/);
      expect(src, f).toMatch(/session-start-part-\$\{i\}/);
    }
  });
});

describe("hook-parts: end to end through the real hook proxy and hook API", () => {
  const PROXY = join(REPO, "hooks", "scripts", "hook-proxy.cjs");
  const dirs: string[] = [];
  const prevHome = process.env.HOME;
  const prevUi = process.env.LAQRUMCODE_UI;
  afterEach(async () => {
    await stopHttpApi();
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevUi === undefined) delete process.env.LAQRUMCODE_UI; else process.env.LAQRUMCODE_UI = prevUi;
    for (const d of dirs.splice(0)) { try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } }
  });

  function runProxy(home: string, event: string, payload: object) {
    return new Promise<string>((resolve) => {
      const empty = mkdtempSync(join(tmpdir(), "hp-noplug-")); dirs.push(empty);
      const child = spawn(process.execPath, [PROXY, event], { env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_PLUGIN_ROOT: empty, LAQRUMCODE_DRAIN_SESSION: "" } });
      let out = "";
      child.stdout.on("data", (d) => { out += d; });
      child.on("close", () => resolve(out));
      child.stdin.end(JSON.stringify(payload));
    });
  }

  it("all commands of one turn, fired in parallel, together deliver the whole context — each under the limit", async (testCtx) => {
    if (!posix) return testCtx.skip();
    _resetHookPartsForTest();
    const home = mkdtempSync(join(tmpdir(), "hp-")); dirs.push(home);
    process.env.HOME = home;
    process.env.LAQRUMCODE_UI = "0";
    mkdirSync(join(home, ".laqrumcode", "cache"), { recursive: true });
    const { text, entries } = realisticContext();
    const extras = EXTRA_PARTS["user-prompt-submit"];
    // primary: the production wrapper logic, with a fixed context and a delay so the part commands arrive first
    registerHookHandler("user-prompt-submit", async (_s, payload) => {
      const turn = claimPrimaryTurn(String(payload.session_id), "user-prompt-submit", turnKeyOf(payload));
      await new Promise((r) => setTimeout(r, 300));
      const parts = buildHookParts(text, { maxParts: 1 + extras, wrap: wrapContextPart, encode: (w) => makeHookOutput("UserPromptSubmit", w) });
      turn.deliver(parts);
      return makeHookOutput("UserPromptSubmit", parts[0]);
    });
    for (let i = 1; i <= extras; i++) registerHookHandler(`user-prompt-submit-part-${i}`, makeUserPromptPartHandler(i));
    await startHttpApi({ store: { isAvailable: () => false }, registerPendingTask: () => {} } as any, join(home, `.laqrumcode-${process.pid}.sock`), home);

    const payload = { session_id: "sess-1", prompt: "what do you know about X?" };
    const events = ["user-prompt-submit", ...Array.from({ length: extras }, (_, i) => `user-prompt-submit-part-${i + 1}`)];
    const outs = await Promise.all(events.map((e) => runProxy(home, e, payload)));

    const contexts: string[] = [];
    for (const raw of outs) {
      const parsed = JSON.parse(raw);
      const ctx: string | undefined = parsed.hookSpecificOutput?.additionalContext;
      if (ctx === undefined) { expect(raw).toBe("{}"); continue; } // an unused part command emits nothing
      expect(parsed.hookSpecificOutput.hookEventName).toBe("UserPromptSubmit");
      expect(ctx.length).toBeLessThan(HOOK_OUTPUT_LIMIT);
      expect(raw.length).toBeLessThan(HOOK_OUTPUT_LIMIT);
      contexts.push(ctx);
    }
    const n = contexts.length;
    expect(n).toBeGreaterThan(7);
    expect(n).toBeLessThanOrEqual(1 + extras);
    // each part k of n arrived exactly once
    const labels = contexts.map((c) => Number(/part (\d+) of \d+/.exec(c)![1])).sort((a, b) => a - b);
    expect(labels).toEqual(Array.from({ length: n }, (_, i) => i + 1));
    const all = contexts.join("\n");
    for (let i = 1; i <= entries.length; i++) {
      expect(all).toContain(`DIRECTIVE-${i}-BEGIN`);
      expect(all).toContain(`DIRECTIVE-${i}-END`);
    }
    for (let i = 1; i <= 40; i++) expect(all).toContain(`RECALL-${i} `);
  }, 60_000);

  it("with the daemon down, only the primary command warns; part commands stay silent and do not spawn anything", async () => {
    const home = mkdtempSync(join(tmpdir(), "hp-down-")); dirs.push(home);
    const primary = await runProxy(home, "user-prompt-submit", { prompt: "x" });
    const part = await runProxy(home, "user-prompt-submit-part-3", { prompt: "x" });
    expect(primary).toMatch(/daemon is unreachable/);
    expect(part).toBe("{}");
  }, 30_000);
});
