/**
 * supersede-match — which rows a text-addressed correction supersedes.
 * Pure-function battery; the DB-backed behaviour is in
 * knowledge-write-guards.test.ts.
 */
import { describe, it, expect } from "vitest";
import {
  distinctiveTokens, lexicalOverlap, selectSupersedeTargets, supersedeSearchTerms,
  SUPERSEDE_MAX_TARGETS, type SupersedeCandidate,
} from "../src/engine/supersede-match.js";

const cand = (id: string, content: string, score: number, extra: Partial<SupersedeCandidate> = {}): SupersedeCandidate =>
  ({ id, kind: id.startsWith("memory:") ? "memory" : "concept", score, content, scope: "same", ...extra });
const ids = (xs: Array<{ id: string }>) => xs.map((x) => x.id);

const OLD = `laqrumcode tar advisory (npm audit: tar <=8.0.1 via node-llama-cpp → cmake-js@8.0.0 → tar ^7.5.6), investigated 2026-12-02: raising Node to >=22 does NOT fix it alone — tar 8 is a rewrite whose extract() returns a Promise, not a stream, and cmake-js lib/downloader.js does gunzip.pipe(tar.extract(opts)), so an npm override makes cmake-js fail with "dest.on is not a function".`;
const TARGET = `[FACT] ${OLD} Also: the vulnerable code is not reachable from laqrumcode because llama-loader.ts calls getLlama with build never, and every install uses --ignore-scripts; package.json engines is already false since node-llama-cpp needs Node 20.`;
const UNRELATED_CORRECTION = "laqrum-c5 serving (Qwen3.6-based 27B, llama-server on the inference container, port 8095): repetition suppression MUST stay DISABLED — repeat-penalty=1.0, dry-multiplier=0, presence-penalty=0, frequency-penalty=0. Founder tested repetition penalties ON and the model starts messing up simple tasks.";
const UNRELATED_CONCEPT = "laqrum C5/T7.1 LoRA hyperparameters (train_t71_qwen36_sft.py:489-504): r=16, alpha=32, dropout 0.05, target modules q_proj k_proj v_proj o_proj, cosine schedule, lr 1e-4.";

describe("distinctiveTokens", () => {
  it("keeps identifiers whole and drops function words", () => {
    const t = distinctiveTokens("The cmake-js downloader in node_modules/tar (v8.0.5) is NOT used by the daemon.");
    expect([...t].sort()).toEqual(["cmake-js", "daemon", "downloader", "node_modules/tar", "v8.0.5"]);
  });
  it("is case-insensitive, punctuation-insensitive and unicode-aware", () => {
    expect(distinctiveTokens("Hello, WORLD! héllo…")).toEqual(new Set(["hello", "world", "héllo"]));
    expect(distinctiveTokens("").size).toBe(0);
    expect(distinctiveTokens("a an the of").size).toBe(0);
  });
});

describe("distinctiveTokens — cost", () => {
  it("is linear on a token with a long interior run of joiners", () => {
    const evil = `x${"-".repeat(200_000)}x ${"a.".repeat(50_000)}`;
    const t0 = performance.now();
    const toks = distinctiveTokens(evil);
    expect(performance.now() - t0).toBeLessThan(1500); // was ~24 s when the trim was a regex
    expect(toks.size).toBe(2);
  });
  it("trims joiners at both ends and keeps inner ones", () => {
    expect([...distinctiveTokens("--cmake-js-- ./node_modules/tar/ ...")]).toEqual(["cmake-js", "node_modules/tar"]);
  });
});

describe("lexicalOverlap", () => {
  it("measures both directions", () => {
    const o = lexicalOverlap(new Set(["a1", "b2", "c3", "d4"]), new Set(["a1", "b2", "x", "y", "z", "w", "v", "u"]));
    expect(o.containment).toBe(0.5);
    expect(o.coverage).toBe(0.25);
    expect(lexicalOverlap(new Set(), new Set(["x"]))).toEqual({ containment: 0, coverage: 0 });
  });
});

describe("selectSupersedeTargets — the 2026-12-02 incident", () => {
  // Scores are the live ones: the real target and an unrelated concept tied.
  const rows = [
    cand("concept:lora", UNRELATED_CONCEPT, 0.786, { scope: "legacy" }),
    cand("memory:target", TARGET, 0.786),
    cand("memory:c5", UNRELATED_CORRECTION, 0.771, { scope: "legacy" }),
  ];
  it("supersedes the row the text came from and neither unrelated row", () => {
    const r = selectSupersedeTargets(OLD, rows);
    expect(ids(r.chosen)).toEqual(["memory:target"]);
    expect(r.skipped).toEqual([]);
    expect(r.oldTextTooShort).toBe(false);
  });
  it("with the target absent, high cosine alone supersedes nothing", () => {
    const r = selectSupersedeTargets(OLD, rows.filter((c) => c.id !== "memory:target").map((c) => ({ ...c, score: 0.95 })));
    expect(r.chosen).toEqual([]);
    expect(r.nearMisses).toEqual([]);
  });
});

describe("selectSupersedeTargets — rules", () => {
  const BELIEF = "The export job writes parquet files partitioned by trading day into the cold bucket and compacts them weekly on sunday night.";

  it("an exact match (trim, case) is the only target, even when other rows also qualify", () => {
    const r = selectSupersedeTargets(`  ${BELIEF.toUpperCase()} `, [
      cand("concept:dup", `${BELIEF} Owner: data platform.`, 0.97),
      cand("concept:exact", BELIEF, 0.6),
    ]);
    expect(ids(r.chosen)).toEqual(["concept:exact"]);
  });

  it("a near-verbatim excerpt matches its row at a low cosine; the same words at no similarity do not", () => {
    const excerpt = "export job writes parquet files partitioned by trading day into the cold bucket and compacts them weekly";
    expect(ids(selectSupersedeTargets(excerpt, [cand("memory:m", BELIEF, 0.55)]).chosen)).toEqual(["memory:m"]);
    const low = selectSupersedeTargets(excerpt, [cand("memory:m", BELIEF, 0.31)]);
    expect(low.chosen).toEqual([]);
    expect(low.skipped[0].reason).toMatch(/shares the words but not the meaning/);
  });

  it("containment is a hard requirement: 79% of the words is a near miss, not a target", () => {
    // 14 distinctive tokens in old_text; the row has 11 of them (78.6%).
    const old = "alpha1 bravo2 charlie3 delta4 echo5 foxtrot6 golf7 hotel8 india9 juliet10 kilo11 lima12 mike13 november14";
    const row = "alpha1 bravo2 charlie3 delta4 echo5 foxtrot6 golf7 hotel8 india9 juliet10 kilo11 zulu oscar papa";
    const r = selectSupersedeTargets(old, [cand("concept:c", row, 0.93)]);
    expect(r.chosen).toEqual([]);
    expect(r.nearMisses.map((n) => [n.id, n.containment])).toEqual([["concept:c", 0.79]]);
    const row12 = row.replace("zulu", "lima12");
    expect(ids(selectSupersedeTargets(old, [cand("concept:c", row12, 0.93)]).chosen)).toEqual(["concept:c"]);
  });

  it("long-body guard: a long document that only mentions the text is reported, not demoted", () => {
    const slug = "retention window for raw ticks is ninety days on the hot tier";
    const filler = Array.from({ length: 60 }, (_, i) => `section${i} covers topic${i} detail${i}`).join(". ");
    const doc = `Storage handbook. ${filler}. Note that the retention window for raw ticks is ninety days on the hot tier. End.`;
    const r = selectSupersedeTargets(slug, [cand("concept:doc", doc, 0.74), cand("concept:belief", "Retention window for raw ticks: ninety days on the hot tier.", 0.74)]);
    expect(ids(r.chosen)).toEqual(["concept:belief"]);
    expect(r.skipped).toHaveLength(1);
    expect(r.skipped[0]).toMatchObject({ id: "concept:doc" });
    expect(r.skipped[0].reason).toMatch(/^long-body partial match/);
    // …unless the embeddings agree at the strict bar.
    expect(ids(selectSupersedeTargets(slug, [cand("concept:doc", doc, 0.86)]).chosen)).toEqual(["concept:doc"]);
  });

  it("a short old_text must cover the row, not merely appear in it", () => {
    const short = "daemon default port 18765";
    const r = selectSupersedeTargets(short, [
      cand("concept:same", "daemon uses port 18765 by default", 0.75),
      cand("concept:broader", "the daemon default port 18765 was replaced by a uid offset scheme in release seven", 0.75),
    ]);
    expect(ids(r.chosen)).toEqual(["concept:same"]);
    expect(r.skipped[0]).toMatchObject({ id: "concept:broader" });
    expect(r.skipped[0].reason).toMatch(/too generic/);
  });

  it("one or two words never match by text", () => {
    const r = selectSupersedeTargets("tar advisory", [cand("concept:x", "tar advisory", 0.99, { scope: "other" }), cand("concept:y", "the tar advisory", 0.99)]);
    expect(r.chosen).toEqual([]);
    expect(r.oldTextTooShort).toBe(true);
    // …but an exact match still does.
    expect(ids(selectSupersedeTargets("tar advisory", [cand("concept:z", "Tar Advisory", 0.4)]).chosen)).toEqual(["concept:z"]);
  });

  it("another project's row is never a target, and is reported only when it would have been one", () => {
    const r = selectSupersedeTargets(BELIEF, [
      cand("concept:theirs", BELIEF, 0.99, { scope: "other" }),
      cand("concept:theirs_unrelated", UNRELATED_CONCEPT, 0.95, { scope: "other" }),
      cand("concept:legacy", `${BELIEF} (legacy copy)`, 0.9, { scope: "legacy" }),
    ]);
    expect(ids(r.chosen)).toEqual(["concept:legacy"]);
    // Reported so the caller knows a match exists elsewhere, but neither its id nor its score.
    expect(r.skipped).toEqual([{ id: "(a row of another project)", kind: "concept", score: 0, reason: "other_project" }]);
  });

  it("a correction memory that quotes the text is not a target", () => {
    const r = selectSupersedeTargets(BELIEF, [cand("memory:corr", `CORRECTION: nightly now (replaces: ${BELIEF})`, 0.9, { isCorrection: true })]);
    expect(r.chosen).toEqual([]);
    expect(r.skipped[0].reason).toMatch(/^a correction that quotes this text/);
  });

  it(`caps at ${SUPERSEDE_MAX_TARGETS}, best word overlap first, then similarity; duplicates from two search arms count once`, () => {
    const full = (n: number) => `${BELIEF} copy${n}`;
    const partial = BELIEF.replace("sunday night", "weekends"); // loses two of old_text's words
    const rows = [cand("concept:p", partial, 0.99), cand("concept:a", full(1), 0.7), cand("concept:b", full(2), 0.9), cand("concept:c", full(3), 0.8), cand("concept:b", full(2), 0.9)];
    const r = selectSupersedeTargets(BELIEF, rows);
    expect(ids(r.chosen)).toEqual(["concept:b", "concept:c", "concept:a"]);
    expect(r.skipped).toEqual([{ id: "concept:p", kind: "concept", score: 0.99, reason: `target_cap: at most ${SUPERSEDE_MAX_TARGETS} targets per correction` }]);
  });

  it("no candidates, empty text: nothing chosen, nothing thrown", () => {
    expect(selectSupersedeTargets("", []).chosen).toEqual([]);
    expect(selectSupersedeTargets(BELIEF, []).nearMisses).toEqual([]);
  });

  it("blank, punctuation-only or all-stopword old_text matches nothing — not even equally blank rows", () => {
    for (const blank of ["", "   ", "\n\t"]) {
      const r = selectSupersedeTargets(blank, [cand("concept:e1", "", 1), cand("concept:e2", "  ", 1)]);
      expect(r.chosen, JSON.stringify(blank)).toEqual([]);
      expect(r.oldTextTooShort).toBe(true);
    }
    expect(selectSupersedeTargets("the of and", [cand("concept:s", "of the and it", 0.99)]).chosen).toEqual([]);
  });

  it("a missing or non-finite similarity counts as none: it cannot pass the floor or the long-body bar", () => {
    const B = "The export job writes parquet files partitioned by trading day into the cold bucket and compacts them weekly on sunday night.";
    for (const bad of [NaN, Infinity, -Infinity, undefined as unknown as number]) {
      const r = selectSupersedeTargets(B, [cand("concept:n", `${B} extra`, bad)]);
      expect(r.chosen, String(bad)).toEqual([]);
      expect(r.skipped[0].reason).toMatch(/shares the words but not the meaning/);
    }
  });

  it("a tool correction whose WHOLE content is old_text is an exact match (rule 1), unlike one that quotes it", () => {
    const full = "CORRECTION: nightly now (replaces: weekly compaction)";
    expect(ids(selectSupersedeTargets(full, [cand("memory:corr", full, 0.9, { isCorrection: true })]).chosen)).toEqual(["memory:corr"]);
  });
});

describe("capped candidates", () => {
  const OLD = "the retry budget for the uploader is five attempts with a two second pause between them";
  it("a row read only in part is never chosen by text, even when the part matches exactly; it is reported", () => {
    const r = selectSupersedeTargets(OLD, [
      { id: "memory:huge", kind: "memory", score: 0.99, content: OLD, fullLength: 2_000_000, scope: "same" },
      { id: "memory:whole", kind: "memory", score: 0.9, content: `${OLD} today`, fullLength: OLD.length + 6, scope: "same" },
    ]);
    expect(r.chosen.map((c) => c.id)).toEqual(["memory:whole"]);
    expect(r.skipped.find((s) => s.id === "memory:huge")?.reason).toMatch(/^too long to identify by text \(2000000 characters\); pass old_id$/);
  });
  it("the cap is judged on the stored length alone: emoji make the two lengths differ in both directions", () => {
    // 15,000 code points of emoji are 30,000 UTF-16 units: under the cap, not capped.
    const short = `${OLD} ${"😀".repeat(15_000 - OLD.length - 1)}`;
    const under = selectSupersedeTargets(OLD, [{ id: "memory:emoji_under", kind: "memory", score: 0.95, content: short, fullLength: 15_000, scope: "same" }]);
    expect(under.skipped.find((s) => s.id === "memory:emoji_under")?.reason ?? "").not.toMatch(/too long to identify/);
    // 16,236 code points with 300 emoji: the read part is LONGER in UTF-16 than the stored length. Still capped.
    const part = `${OLD} ${"😀".repeat(300)}${"x ".repeat(7_800)}`;
    expect(part.length).toBeGreaterThan(16_236);
    const over = selectSupersedeTargets(OLD, [{ id: "memory:emoji_over", kind: "memory", score: 0.99, content: part, fullLength: 16_236, scope: "same" }]);
    expect(over.chosen).toEqual([]);
    expect(over.skipped.find((s) => s.id === "memory:emoji_over")?.reason).toMatch(/^too long to identify by text \(16236 characters\)/);
  });
  it("a row whose full length is the content length is not capped", () => {
    const r = selectSupersedeTargets(OLD, [{ id: "memory:same", kind: "memory", score: 0.9, content: OLD, fullLength: OLD.length, scope: "same" }]);
    expect(r.chosen.map((c) => c.id)).toEqual(["memory:same"]);
  });
});

describe("supersedeSearchTerms", () => {
  it("splits identifiers the way the full-text analyzer indexes them (camelCase, letter/digit), before lowercasing", () => {
    const t = supersedeSearchTerms("commitCorrection calls selectSupersedeTargets on qwen36 via HTTPServer and node_modules");
    expect(t).toEqual(expect.arrayContaining(["commit", "correction", "select", "supersede", "targets", "qwen", "httpserver", "node", "modules", "calls"]));
    // An acronym run is NOT split: the index holds "httpserver", not "server".
    expect(t).not.toContain("server");
    expect(t).not.toContain("selectsupersedetargets");
    expect(t).not.toContain("qwen36");
  });

  it("keeps two-character pieces for short technical text, after the longer words", () => {
    expect(supersedeSearchTerms("db ui io k8s s3 v8.0.5 qwen36")).toEqual(["qwen", "36", "db", "io", "ui"]);
    const t = supersedeSearchTerms("the database db layer", 2);
    expect(t).toEqual(["database", "layer"]);
  });

  it("returns plain word parts, longest first, bounded", () => {
    const t = supersedeSearchTerms("cmake-js lib/downloader.js does gunzip.pipe(tar.extract(opts)) on node_modules", 5);
    expect(t).toHaveLength(5);
    expect(t[0]).toBe("downloader");
    for (const w of t) expect(w).toMatch(/^[\p{L}\p{N}]+$/u);
    expect(supersedeSearchTerms("a of the")).toEqual([]);
  });
});
