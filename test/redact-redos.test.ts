/**
 * Super-linear (ReDoS) guard for every redaction pattern (review 2026-12,
 * finding 2).
 *
 * Redaction runs synchronously in the shared daemon on whole tool arguments,
 * every embed() input and whole user turns. The old JWT pattern was quadratic:
 * 200 KB of "eyJ-" took 18 s and blocked every session's hooks. These tests
 * time every built-in pattern on the reviewer's adversarial inputs (plus one
 * per pattern family added since) at 100 KB and 200 KB, and the whole tool
 * boundary end to end. A quadratic pattern takes seconds here; a linear one
 * takes milliseconds, so the bounds below leave a wide margin for slow CI.
 */
import { describe, it, expect, vi } from "vitest";

vi.mock("../src/engine/redact.js", async (importActual) => {
  const actual = await importActual<typeof import("../src/engine/redact.js")>();
  return {
    ...actual,
    // Built-ins only (no ~/.laqrumcode/privacy.json), and a spy on the pattern
    // runner so the size cap can be shown to act before any pattern runs.
    redactSecrets: vi.fn(actual.redactSecrets),
    loadPrivacyConfig: () => ({ redactPatterns: [...actual.SECRET_PATTERNS], ignorePaths: [], ignoreProjects: [] }),
  };
});

import { SECRET_PATTERNS, redactSecrets } from "../src/engine/redact.js";
import { runGuardedTool, MAX_GUARDED_ARGS_CHARS, type GuardedToolResult } from "../src/engine/write-guard.js";

/** Repeated units (the reviewer's rev-c/redos.mjs set, then additions). */
const UNITS: Record<string, string> = {
  "eyJ- repeated": "eyJ-",
  "eyJ+20a+. repeated": "eyJ" + "a".repeat(21) + ".-",
  "eyJ a.(no 3rd)": "eyJaaaaaaaaaaaaaaaaaaaaaaaa.aaaaaaaaaaa-",
  "PEM BEGIN no END": "-----BEGIN RSA PRIVATE KEY-----\n",
  "PEM BEGIN short": "-----BEGIN PRIVATE KEY-----",
  "UPPER words": "ABCDEFGHIJ ",
  "UPPER one word": "A",
  "UPPER_ with dash": "A".repeat(100) + "-",
  "PASSWORD= no val": "PASSWORD= ",
  "url a://b:": "a://b:cccc",
  "url scheme dots": "a.a.a.a.a.a.a.a.",
  "--token lower": "--token aaaaaaaaaa",
  "--token = chain": "--token=",
  "--pass multi lower": "--pass-aaaa",
  "Authorization Basic": "Authorization: Basic ",
  "json quoted unterminated": "\"token\": \"aaaaaaa",
  "sk-proj- repeated": "sk-proj-",
  "sk- alnum 39": "sk-" + "a".repeat(39) + " ",
  "sk-ant repeated": "sk-ant-",
  "AKIA repeated": "AKIA",
  "SG. repeated": "SG.aaaaaaaaaaaaaaaa-",
  "glpat dashes": "glpat-",
  "xoxb": "xoxb-",
  "hooks.slack": "https://hooks.slack.com/services/",
  "ya29": "ya29.",
  "ghu_": "ghu_",
  "mixed": "eyJ--token=PASSWORD=sk-ant-a://b:c@-----BEGIN PRIVATE KEY-----",
  // Families added or changed in 2026-12.
  "TOKEN= chain": "TOKEN=",
  "TOKEN = spaced": "TOKEN = ",
  "A_ underscores": "A_",
  "API_KEY_ chain": "API_KEY_",
  "yaml key, no value": "password: \n",
  "yaml two-word value": "password: " + "a".repeat(50) + " b\n",
  "yaml prefix chain": "a_b_c_d_e_f_",
  "x-api-key chain": "x-api-key: ",
  "url long user": "a://" + "b".repeat(30) + ":",
  "url pass, no @": "a://b:" + "c".repeat(30) + " ",
  "--token= quote": "--token=\"",
  "AccountKey": "AccountKey=",
  "SK + 31 hex": "SK" + "a".repeat(31) + " ",
  "guard scan": "TOKEN=" + "a".repeat(190) + " ",
  "aws key spaced": "aws_secret_access_key = ",
  "json key spaced": "\"token\"   :   ",
  "Bearer": "Authorization: Bearer ",
  "eyJ dot runs": "eyJ" + "a".repeat(20) + "." + "b".repeat(10) + ".",
  "PEM END only": "-----END RSA PRIVATE KEY-----",
  "PEM header words": "-----BEGIN " + "A ".repeat(30),
  "url colon chain": "http://a:b:c:d:e:f:",
  "PUBLIC_ name chain": "NEXT_PUBLIC_",
};

/** One-shot shapes (a single long run). */
const SINGLES: Record<string, (n: number) => string> = {
  "url long userinfo": (n) => "x://" + "a".repeat(n / 2) + ":" + "b".repeat(n / 2),
  "--token spaces": (n) => "--token" + " ".repeat(n),
  "--pass= lower no ws": (n) => "--pass=" + "a".repeat(n),
  "Authorization ws": (n) => "Authorization:" + " ".repeat(n),
  "json \"pass\" ws": (n) => "\"pass\"" + " ".repeat(n),
  "aws key ws": (n) => "aws_secret_access_key" + " ".repeat(n),
  "sk-proj dashes": (n) => "sk-proj-" + "-".repeat(n),
  "sk- long": (n) => "sk-" + "a".repeat(n),
  "TOKEN= long lower": (n) => "TOKEN=" + "a".repeat(n),
  "yaml one huge line": (n) => "password: " + "a".repeat(n) + " x",
  "PEM one BEGIN, long body": (n) => "-----BEGIN PRIVATE KEY-----" + "a".repeat(n),
};

function inputs(n: number): Array<[string, string]> {
  return [
    ...Object.entries(UNITS).map(([k, u]) => [k, u.repeat(Math.ceil(n / u.length)).slice(0, n)] as [string, string]),
    ...Object.entries(SINGLES).map(([k, f]) => [k, f(n)] as [string, string]),
  ];
}

/** A linear pattern takes ~1-15 ms on 200 KB; the quadratic JWT rule took 18 s. */
const PER_PATTERN_MS = 150;
const ALL_PATTERNS_MS = 250;

describe("every built-in pattern is linear on adversarial input", () => {
  for (const n of [100_000, 200_000]) {
    it(`each pattern, each input, ${n / 1000} KB: under ${PER_PATTERN_MS} ms; all patterns together under ${ALL_PATTERNS_MS} ms`, () => {
      const slow: string[] = [];
      for (const [name, s] of inputs(n)) {
        expect(s.length).toBeGreaterThanOrEqual(n);
        let total = 0;
        for (const p of SECRET_PATTERNS) {
          p.lastIndex = 0;
          const t0 = performance.now();
          s.replace(p, "X");
          const ms = performance.now() - t0;
          total += ms;
          if (ms > PER_PATTERN_MS) slow.push(`${name}: ${ms.toFixed(0)} ms on /${p.source.slice(0, 60)}/`);
        }
        if (total > ALL_PATTERNS_MS) slow.push(`${name}: ${total.toFixed(0)} ms for all patterns`);
      }
      expect(slow).toEqual([]);
    }, 120_000);
  }
});

describe("the tool boundary end to end", () => {
  /** Max event-loop stall while `fn` runs: a 5 ms interval timer records the
   *  largest gap between its ticks (a blocked loop cannot tick). */
  async function maxStall(fn: () => Promise<unknown>): Promise<number> {
    let last = performance.now();
    let worst = 0;
    const iv = setInterval(() => { const now = performance.now(); worst = Math.max(worst, now - last); last = now; }, 5);
    try {
      const t0 = performance.now();
      await fn();
      // The guard's redaction is synchronous: its whole duration is a stall.
      worst = Math.max(worst, performance.now() - t0);
    } finally {
      clearInterval(iv);
    }
    return worst;
  }

  for (const n of [100_000, 200_000]) {
    it(`runGuardedTool(record_finding) on every ${n / 1000} KB adversarial input blocks the loop under 250 ms`, async () => {
      const slow: string[] = [];
      for (const [name, text] of inputs(n)) {
        const ms = await maxStall(() => runGuardedTool("record_finding", { finding_type: "fact", text }, async () => ({ content: [{ type: "text" as const, text: "ok" }] })));
        if (ms > 250) slow.push(`${name}: ${ms.toFixed(0)} ms`);
      }
      expect(slow).toEqual([]);
    }, 120_000);
  }

  it(`refuses arguments over ${MAX_GUARDED_ARGS_CHARS} characters before any pattern runs, naming the limit`, async () => {
    const spy = vi.mocked(redactSecrets);
    for (const [tool, args] of [
      ["record_finding", { finding_type: "fact", text: "eyJ-".repeat(MAX_GUARDED_ARGS_CHARS / 4 + 1) }],
      // Spread across many small strings and keys, and on a READ tool too.
      ["commit_work_results", { work_id: "pending_work:x", results: { notes: Array.from({ length: 2_000 }, () => "a".repeat(600)) } }],
      ["recall", { query: "q".repeat(MAX_GUARDED_ARGS_CHARS + 1) }],
    ] as const) {
      spy.mockClear();
      const handler = vi.fn(async () => ({ content: [{ type: "text" as const, text: "ran" }] }));
      const res = await runGuardedTool(tool, args as Record<string, unknown>, handler);
      expect(handler, tool).not.toHaveBeenCalled();
      expect(spy, tool).not.toHaveBeenCalled();
      expect((res as GuardedToolResult).isError).toBe(true);
      expect(res.content[0].text).toMatch(/^Refused: .*limit of 1 MB \(1,048,576 characters\)/);
    }
    // Just under the limit runs normally.
    const handler = vi.fn(async () => ({ content: [{ type: "text" as const, text: "ran" }] }));
    await runGuardedTool("record_finding", { text: "a".repeat(MAX_GUARDED_ARGS_CHARS - 100) }, handler);
    expect(handler).toHaveBeenCalledTimes(1);
  });
});
