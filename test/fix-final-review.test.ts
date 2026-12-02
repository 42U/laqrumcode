/**
 * Final independent review (2026-12), the parts that need no database:
 *
 *   N2  every JSON-from-model-output site is index-based (no quadratic
 *       brace/bracket-span regex): timed at 100 KB and 1 MB of adversarial
 *       input; the tolerant parse itself (model-json.ts).
 *   N4  the write guard parses a `results` string with the SAME function the
 *       commit path uses, so a secret-shaped identifier is refused however
 *       the model wrapped its JSON.
 *   N5  the soul validators settle normalise → redact → normalise, so the
 *       stored text is exactly the validated, measured text.
 *
 * The database-backed parts (refund bound N1, results cap N2, reject reset
 * N8, the guarded commit N4 end to end, the stored soul entry N5) are in
 * fix-revb-pipeline-db.test.ts and soul-v2-db.test.ts. Fake secrets are
 * assembled at runtime; special characters are built with String.fromCharCode.
 */
import { describe, it, expect } from "vitest";
import { extractModelJson, extractModelJsonObject, MODEL_RESULTS_MAX_CHARS } from "../src/engine/model-json.js";
import { parseExtractionResult, __test__ as pw } from "../src/tools/pending-work.js";
import { parseCheckResponse } from "../src/engine/cognitive-check.js";
import { frontmatterMetadataJson } from "../src/engine/workspace-migrate.js";
import { redactToolArgs, redactForWrite, WriteGuardRefusal } from "../src/engine/write-guard.js";
import { REDACTION_PLACEHOLDER } from "../src/engine/redact.js";
import {
  parseJsonObject, validateSoulEntry, validateSoulDocument, normalizeSoulEntryText, normalizeSoulDocument,
  renderedSoulContent, soulFits, settleSoulText, SOUL_ENTRY_MAX, SOUL_CAP, __test__ as soul,
} from "../src/engine/soul-v2.js";

const time = (f: () => unknown): number => {
  const t = performance.now();
  f();
  return performance.now() - t;
};
const ch = (...codes: number[]) => String.fromCharCode(...codes);
/** Full-width form of printable ASCII (what NFKC folds back). */
const fullWidth = (s: string) => [...s].map((c) => {
  const k = c.charCodeAt(0);
  return k >= 0x21 && k <= 0x7e ? ch(k + 0xfee0) : c;
}).join("");
const fakeToken = () => ["Ab1", "cdEf9q", "Zx7Wv"].join("");

// ── N2: no quadratic span regex on model output ─────────────────────────────

describe("N2: JSON extraction from model output is linear at every site", () => {
  const adversarial = (n: number): Record<string, string> => ({
    "a run of '{'": "{".repeat(n),
    "a run of '['": "[".repeat(n),
    "alternating '{['": "{[".repeat(n / 2),
    "a fence then '{'": "```json\n" + "{".repeat(n),
    "'{' runs with a closer at the end": "{".repeat(n) + "}",
    "commas and spaces in braces": "{" + ", ".repeat(n / 2) + "}",
    "many metadata: lines": "metadata:\n{".repeat(Math.floor(n / 11)),
    "metadata: then whitespace": "metadata:" + " \n".repeat(n / 2),
  });
  const sites: Record<string, (s: string) => unknown> = {
    extractModelJson: (s) => extractModelJson(s),
    "parseExtractionResult (pending-work)": (s) => parseExtractionResult(s),
    "parseSkillResult (pending-work)": (s) => pw.parseSkillResult(s),
    "parseCausalGraduationResult (pending-work)": (s) => pw.parseCausalGraduationResult(s),
    "validateGraduationResult (pending-work)": (s) => pw.validateGraduationResult(s),
    "parseCheckResponse (cognitive-check)": (s) => parseCheckResponse(s),
    "parseJsonObject (soul-v2)": (s) => parseJsonObject(s),
    "frontmatterMetadataJson (workspace-migrate)": (s) => frontmatterMetadataJson(s),
  };
  for (const n of [100_000, 1_000_000]) {
    it(`every site under 250 ms on each ${n / 1000} KB adversarial input`, () => {
      const slow: string[] = [];
      for (const [site, f] of Object.entries(sites)) {
        for (const [shape, input] of Object.entries(adversarial(n))) {
          const ms = time(() => f(input));
          if (ms > 250) slow.push(`${site} on ${shape}: ${Math.round(ms)} ms`);
        }
      }
      expect(slow).toEqual([]);
    }, 60_000);
  }

  it("the write guard's parse of a results string is linear too (up to the cap; above it the string is opaque text)", () => {
    for (const input of ["{".repeat(100_000), "[".repeat(MODEL_RESULTS_MAX_CHARS), "```\n" + "{[".repeat(MODEL_RESULTS_MAX_CHARS / 2 - 4)]) {
      expect(input.length).toBeLessThanOrEqual(MODEL_RESULTS_MAX_CHARS);
      expect(time(() => redactToolArgs("commit_work_results", { work_id: "pending_work:x", results: input }))).toBeLessThan(250);
    }
  });
});

describe("N2/N4: extractModelJson — whole text, code fence, first-to-last span", () => {
  it("finds the value however it is wrapped", () => {
    const obj = { concepts: [{ name: "a" }], skills: [] };
    const arr = [{ name: "s", steps: ["x"] }];
    for (const [text, want] of [
      [JSON.stringify(obj), obj],
      ["```json\n" + JSON.stringify(obj) + "\n```", obj],
      ["```\n" + JSON.stringify(arr) + "\n```\nAnything after the fence {even braces}.", arr],
      ["Here is the result: " + JSON.stringify(obj) + " Hope this helps.", obj],
      ["Result: " + JSON.stringify(arr) + " done", arr],
      ["I found [2 notes]: " + JSON.stringify(obj), obj], // the earlier "[" span fails, the object span parses
      ["  " + JSON.stringify(arr) + "\n", arr],
    ] as const) {
      const r = extractModelJson(text);
      expect(r.ok, text.slice(0, 40)).toBe(true);
      expect((r as { value: unknown }).value).toEqual(want);
    }
  });
  it("a bare scalar is returned only when there is no structure; nothing parseable is not ok", () => {
    expect(extractModelJson("null")).toEqual({ ok: true, value: null });
    expect(extractModelJson("42")).toEqual({ ok: true, value: 42 });
    expect(extractModelJson("no json here").ok).toBe(false);
    expect(extractModelJson("{\"a\": 1,}").ok).toBe(false);
    expect(extractModelJson("{".repeat(1000)).ok).toBe(false);
    expect(extractModelJsonObject("[1, 2]")).toBeNull();
    expect(extractModelJsonObject({ a: 1 })).toEqual({ a: 1 });
    expect(extractModelJsonObject(["x"])).toBeNull();
  });
  it("parseCheckResponse now reads nested objects (the lazy regex cut them at the first '}') and still forgives a trailing comma", () => {
    const r = parseCheckResponse("```json\n" + JSON.stringify({
      directives: [{ type: "noise", target: "t", instruction: "i", priority: "high" }],
      grades: [], sessionContinuity: "repeat", preferences: [],
    }) + "\n```");
    expect(r?.directives).toHaveLength(1);
    expect(parseCheckResponse('{"directives":[],"grades":[],"sessionContinuity":"repeat","preferences":[],}')?.sessionContinuity).toBe("repeat");
  });
  it("frontmatterMetadataJson matches what the lazy regex matched", () => {
    const re = /metadata:\s*\n\s*(\{[\s\S]*?\})/;
    for (const fm of [
      'name: x\nmetadata:\n  {"a": 1}\nother: y',
      "metadata: {inline}\nmetadata:\n{\"b\": 2}",
      "metadata:\n\n   {no close",
      "nothing here",
      "metadata:   \t\n\t{\"c\": {\"d\": 1}}",
    ]) {
      expect(frontmatterMetadataJson(fm), fm).toBe(fm.match(re)?.[1] ?? null);
    }
  });
});

// ── N4: the guard and the commit path parse alike ───────────────────────────

describe("N4: a secret-shaped identifier is refused however the model wrapped its JSON", () => {
  const pass = ["Secr3t", "Pw9"].join("");
  const artifactResult = { artifacts: [{ path: `https://deploy:${pass}@git.example.org/repo.git`, action: "read", summary: "repo" }], concepts: [] };
  const skillName = ["sk-ant-", "api03-", "deploy-helper-for-prod-x"].join("");
  const skillArray = [{ name: skillName, description: "d", steps: ["x"] }];
  const wraps = (v: unknown): Record<string, unknown> => ({
    object: v,
    "JSON string": JSON.stringify(v),
    "fenced string": "```json\n" + JSON.stringify(v, null, 2) + "\n```",
    "prose string": "Here is my result:\n" + JSON.stringify(v) + "\nDone.",
  });
  for (const [what, value, path] of [
    ["an artifact path", artifactResult, "results.artifacts[].path"],
    ["a skill name in a top-level array", skillArray, "results[].name"],
    ["a skill name under {skills: [...]}", { skills: skillArray }, "results.skills[].name"],
  ] as const) {
    for (const [form, results] of Object.entries(wraps(value))) {
      it(`${what}, as ${form}: refused, naming ${path}`, () => {
        let err: unknown;
        try { redactToolArgs("commit_work_results", { work_id: "pending_work:x", results }); } catch (e) { err = e; }
        expect(err).toBeInstanceOf(WriteGuardRefusal);
        expect((err as Error).message).toContain(`"${path}"`);
      });
    }
  }

  it("the guard hands on exactly what the commit path would parse (one shared function)", () => {
    const token = fakeToken();
    const inputs = [
      JSON.stringify({ concepts: [{ name: "c", content: `the key is TOKEN=${token}abc` }] }),
      "```json\n" + JSON.stringify({ concepts: [{ name: "c", content: "plain" }] }) + "\n```",
      "Sure! " + JSON.stringify([{ name: "a-skill", description: "d", steps: ["one"] }]) + " Hope it helps.",
      "Notes [draft]: " + JSON.stringify({ reflection: "I learned something durable today." }),
    ];
    for (const input of inputs) {
      const guarded = redactToolArgs("commit_work_results", { work_id: "pending_work:x", results: input }).args.results;
      const parsed = extractModelJson(input);
      expect(parsed.ok).toBe(true);
      // the same value, with only secret-shaped leaves redacted
      expect(JSON.stringify(guarded).replace(/\[redacted-secret-pattern\]/g, "")).toBe(
        JSON.stringify(parsed.ok ? parsed.value : null).replace(/TOKEN=\w+/g, ""),
      );
      // and the extraction parser reads the guarded value as the raw one
      if (!Array.isArray(guarded)) expect(parseExtractionResult(guarded).ok).toBe(parseExtractionResult(input).ok);
    }
  });

  it("a string with no JSON structure is redacted as one text (the commit path acts on nothing in it); one over the cap is never parsed", () => {
    const token = fakeToken();
    const opaque = `no json at all, but TOKEN=${token}abc is here`;
    const r = redactToolArgs("commit_work_results", { work_id: "pending_work:x", results: opaque });
    expect(typeof r.args.results).toBe("string");
    expect(r.args.results).toContain(REDACTION_PLACEHOLDER);
    expect(parseExtractionResult(r.args.results).ok).toBe(false);
    expect(pw.validateGraduationResult(r.args.results)).toEqual({ skills: [], errors: [] });
    const huge = JSON.stringify({ concepts: [], pad: "x".repeat(MODEL_RESULTS_MAX_CHARS) });
    expect(typeof redactToolArgs("commit_work_results", { work_id: "pending_work:x", results: huge }).args.results).toBe("string");
  });
});

// ── N5: stored soul text is the validated text ──────────────────────────────

describe("N5: soul validators settle normalise -> redact -> normalise; stored == validated", () => {
  const token = fakeToken();
  const secretShapes = [
    fullWidth(`TOKEN=${token}`),
    `TOKEN=${token}`,
    fullWidth("PASSWORD") + "=" + token,
    ["sk-ant-", "api03-", "z".repeat(40)].join(""),
    fullWidth(["sk-ant-", "api03-"].join("")) + "z".repeat(40),
    `API_KEY${ch(0xff1d)}${token}xyz`, // full-width "=" only
  ];
  const lookalikes = [ch(0x0410), ch(0x0435), ch(0x0455), ch(0xff35, 0xff33, 0xff25, 0xff32), ch(0x2028), ch(0x00a0), ch(0x200b), ch(0xfb01)];
  const words = ["I ", "keep ", "my ", "notes ", "and ", "check ", "the ", "release ", "before ", "I ", "run ", "it", ", ", "carefully "];

  function sentence(rng: () => number): string {
    let s = "I keep ";
    const n = 8 + Math.floor(rng() * 20);
    for (let i = 0; i < n; i++) {
      const r = rng();
      if (r < 0.12) s += secretShapes[Math.floor(rng() * secretShapes.length)] + " ";
      else if (r < 0.2) s += lookalikes[Math.floor(rng() * lookalikes.length)];
      else s += words[Math.floor(rng() * words.length)];
    }
    return s.trim().replace(/[,\s]+$/, "") + ".";
  }
  let seed = 7;
  const rng = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };

  it("property: every accepted entry is a fixpoint of normalise and redact, within its cap, and stored unchanged", () => {
    let accepted = 0;
    let withSecret = 0;
    for (let k = 0; k < 3000; k++) {
      const raw = sentence(rng);
      const v = validateSoulEntry({ update: raw, evidence: ["e1"] }, { offeredIds: ["e1"], existing: [] });
      if (v.kind !== "ok") continue;
      accepted++;
      if (v.text.includes(REDACTION_PLACEHOLDER)) withSecret++;
      expect(redactForWrite(v.text)).toBe(v.text);
      expect(normalizeSoulEntryText(v.text)).toBe(v.text);
      expect(soul.storedEntryText(v.text)).toBe(v.text);
      expect(v.text.length).toBeLessThanOrEqual(SOUL_ENTRY_MAX);
      expect(soulFits("", [{ text: v.text }])).toBe(true);
    }
    expect(accepted).toBeGreaterThan(200);
    expect(withSecret).toBeGreaterThan(20);
  });

  it("the reviewer's full-width TOKEN entry: validated text carries the placeholder, and the write path is a no-op", () => {
    const upd = `I keep a note that ${fullWidth(`TOKEN=${token}`)} is used by my deploy checks, and I verify it before every release I run.`;
    const v = validateSoulEntry({ update: upd, evidence: ["e1"] }, { offeredIds: ["e1"], existing: [] });
    expect(v.kind).toBe("ok");
    const text = (v as { text: string }).text;
    expect(text).toContain(REDACTION_PLACEHOLDER);
    expect(text).not.toContain(token);
    expect(soul.storedEntryText(text)).toBe(text);
  });

  it("an entry that only fits BEFORE redaction grows is measured after it: rejected, not stored over the cap", () => {
    // NFKC + the placeholder make the text longer; the 400-char limit is
    // checked on the settled string.
    const tail = ` and I note ${fullWidth(`TOKEN=${token}`)} in my checks.`;
    let head = "I check my work";
    while (head.length + " carefully".length + tail.length <= SOUL_ENTRY_MAX) head += " carefully";
    const short = SOUL_ENTRY_MAX - head.length - tail.length;
    if (short >= 2) head += " " + "x".repeat(short - 1);
    const upd = head + tail;
    expect(upd.length).toBe(SOUL_ENTRY_MAX);
    expect(redactForWrite(upd)).toBe(upd); // redacting first (the old order) finds nothing
    const v = validateSoulEntry({ update: upd, evidence: ["e1"] }, { offeredIds: ["e1"], existing: [] });
    expect(v.kind).toBe("reject");
    expect((v as { errors: string[] }).errors.join(" ")).toMatch(/limit is 400/);
  });

  it("property: every accepted document is a fixpoint, within the cap, and stored unchanged", () => {
    let accepted = 0;
    for (let k = 0; k < 300; k++) {
      const paras: string[] = [];
      for (let p = 0; p < 4; p++) paras.push(Array.from({ length: 3 }, () => sentence(rng)).join(" "));
      const v = validateSoulDocument({ soul: paras.join("\n\n") }, { minChars: 10, currentBody: null });
      if (v.kind !== "ok") continue;
      accepted++;
      expect(redactForWrite(v.text)).toBe(v.text);
      expect(normalizeSoulDocument(v.text)).toBe(v.text);
      expect(soul.storedDocument(v.text)).toBe(v.text);
      expect(renderedSoulContent(v.text, [])).toBe(v.text);
      expect(v.text.length).toBeLessThanOrEqual(SOUL_CAP);
    }
    expect(accepted).toBeGreaterThan(20);
  });

  it("settleSoulText reaches a fixpoint; integration notes and omitted items settle too", () => {
    const s = settleSoulText(fullWidth(`TOKEN=${token}`) + " and more.", normalizeSoulEntryText);
    expect(s.settled).toBe(true);
    expect(s.text).toBe(normalizeSoulEntryText(redactForWrite(s.text)));
    const body = Array.from({ length: 4 }, () => "I work carefully and I check what I change before I report it as done.").join("\n\n");
    const v = validateSoulDocument(
      { soul: body, integration_note: `merged; ${fullWidth(`TOKEN=${token}`)}`, omitted: [fullWidth(`TOKEN=${token}`)] },
      { minChars: 10, currentBody: null, allowOmitted: true },
    );
    expect(v.kind).toBe("ok");
    const ok = v as { note: string; omitted: string[] };
    expect(ok.note).not.toContain(token);
    expect(ok.omitted.join(" ")).not.toContain(token);
  });
});
