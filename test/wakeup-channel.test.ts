/**
 * The wakeup briefing is delivered on ONE channel per session (soul v2
 * change, design §4 "Duplication to flag"). It used to go out both in the
 * SessionStart briefing and again on the first UserPromptSubmit. SessionStart
 * is now the channel (its own hook capacity, before the first prompt); the
 * first prompt carries it only when SessionStart did not deliver it.
 *
 * 2026-12 review finding 5: "delivered" used to be set as soon as the text was
 * computed — before the part splitter could drop it as the overflow tail, and
 * even when the SessionStart hook ran past the proxy's budget — so a session
 * could end up with no wakeup at all. It now counts as delivered only once the
 * splitter confirms its lines were kept (settleWakeupDelivery), and a dropped
 * delivery is retried on the next prompt.
 */
import { describe, it, expect, vi } from "vitest";

vi.mock("../src/engine/graph-context.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/engine/graph-context.js")>()),
  graphTransformContext: vi.fn(async ({ messages }: { messages: unknown[] }) => ({
    messages,
    stats: { graphNodes: 0, neighborNodes: 0, mode: "test" },
    systemPromptSection: "<active_directives>\n  [rules]\n  - r\n</active_directives>",
  })),
}));
vi.mock("../src/engine/orchestrator.js", () => ({ preflight: vi.fn(async () => ({ config: {} })) }));

const { assembleContextString } = await import("../src/context-assembler.js");
const { SessionState } = await import("../src/engine/state.js");
const { buildHookParts, settleWakeupDelivery, keptInParts } = await import("../src/engine/hook-parts.js");

const state = { store: { isAvailable: () => true }, embeddings: { isAvailable: () => true } } as any;
const WAKE = "[DEPTH]\n~12 sessions | wake text marker";

/** Split like the UserPromptSubmit handler and settle the wakeup. */
function deliver(session: InstanceType<typeof SessionState>, body: string, maxParts: number, slow = false): string[] {
  let kept: number | null = null;
  const parts = buildHookParts(body, {
    maxParts, partChars: 2_000, wrap: (b) => b, encode: (w) => ({ w }),
    onKept: (n) => { kept = n; },
  });
  settleWakeupDelivery(session, body, kept, slow);
  return parts;
}

describe("wakeup: one channel per session", () => {
  it("the first prompt carries the wakeup when SessionStart did not deliver it; delivered once the split keeps it", async () => {
    const s = new SessionState("w1", "w1");
    s._wakeupPromise = Promise.resolve(WAKE);
    const out = await assembleContextString(state, s, "hello");
    expect(out).toContain("wake text marker");
    // Old behaviour: delivered was set right here. Now only after the split.
    expect(s._wakeupDelivered).toBeFalsy();
    expect(s._wakeupInContext).toContain("wake text marker");
    deliver(s, out!, 16);
    expect(s._wakeupDelivered).toBe(true);
    expect(s._wakeupInContext).toBeUndefined();
  });

  it("the first prompt does NOT repeat a wakeup SessionStart already delivered", async () => {
    const s = new SessionState("w2", "w2");
    s._wakeupPromise = Promise.resolve(WAKE);
    s._wakeupDelivered = true;
    const out = await assembleContextString(state, s, "hello");
    expect(out).not.toContain("wake text marker");
  });

  it("a wakeup dropped as the overflow tail is NOT marked delivered, and the next prompt carries it", async () => {
    const s = new SessionState("w3", "w3");
    s._wakeupPromise = Promise.resolve(WAKE);
    s.promptSeq = 1;
    const out = await assembleContextString(state, s, "hello");
    // An over-capacity first prompt: the wakeup is the last thing in the body.
    const big = `${"recall line\n".repeat(600)}${out}`;
    const parts = deliver(s, big, 2);
    expect(parts.join("\n")).not.toContain("wake text marker");
    expect(s._wakeupDelivered).toBeFalsy();
    expect(s._wakeupRetry).toBe(true);
    // second prompt (userTurnCount has moved on): it is offered again
    s.userTurnCount = 2;
    s.promptSeq = 2;
    const again = await assembleContextString(state, s, "next");
    expect(again).toContain("wake text marker");
    deliver(s, again!, 16);
    expect(s._wakeupDelivered).toBe(true);
    expect(s._wakeupRetry).toBe(false);
    // and never again after that
    s.promptSeq = 3;
    expect(await assembleContextString(state, s, "third")).not.toContain("wake text marker");
  });

  it("a hook that ran past its client budget does not count as a delivery", async () => {
    const s = new SessionState("w4", "w4");
    s._wakeupPromise = Promise.resolve(WAKE);
    const out = await assembleContextString(state, s, "hello");
    deliver(s, out!, 16, /* slow */ true);
    expect(s._wakeupDelivered).toBeFalsy();
    expect(s._wakeupRetry).toBe(true);
  });

  it("retries stop after the third prompt (a stale briefing is not delivered late)", async () => {
    const s = new SessionState("w5", "w5");
    s._wakeupPromise = Promise.resolve(WAKE);
    s._wakeupRetry = true;
    s.userTurnCount = 5;
    s.promptSeq = 4;
    expect(await assembleContextString(state, s, "late")).not.toContain("wake text marker");
  });

  it("keptInParts measures whole source lines: a line split into segments counts only with its last segment", () => {
    const body = ["a", "b".repeat(5_000), "WAKE END"].join("\n");
    expect(keptInParts(body, "WAKE END", 3)).toBe(true);
    expect(keptInParts(body, "WAKE END", 2)).toBe(false);
    expect(keptInParts(body, "not there", 3)).toBe(false);
  });

  it("SessionStart settles the wakeup after building its parts (not when it computes the text)", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync("src/hook-handlers/session-start.ts", "utf8");
    expect(src).not.toMatch(/session\._wakeupDelivered = true/);
    expect(src).toMatch(/settleWakeupDelivery\(session, briefing, keptLines, slow\)/);
    const ups = readFileSync("src/hook-handlers/user-prompt-submit.ts", "utf8");
    expect(ups).toMatch(/settleWakeupDelivery\(session, additionalContext, keptLines, slow\)/);
  });
});
