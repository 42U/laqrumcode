/**
 * Redaction quality on fixed corpora (review 2026-12, finding 5).
 *
 * The write guard redacts tool arguments, embed() inputs and stored text, so
 * a false positive silently changes what a note, a skill or a recall query
 * says. These thresholds are the measured state after the 2026-12 fixes; a
 * pattern change that redacts more of the non-secret corpus, or catches fewer
 * of the fake secrets, fails here.
 *
 *   before (pre-review set): 48/190 non-secret strings changed (25.3%), 29/36 fake secrets caught
 *   after:                   19/190 (10.0%),                              34/36
 */
import { describe, it, expect } from "vitest";
import { redactSecrets, SECRET_PATTERNS, REDACTION_PLACEHOLDER } from "../src/engine/redact.js";
import { NON_SECRET_CORPUS, FAKE_SECRET_CORPUS } from "./fixtures/redaction-corpus.js";

const MAX_NON_SECRET_CHANGED = 19;
const MIN_FAKE_SECRETS_CAUGHT = 34;
/** The accepted misses: an all-lowercase CLI password (prose such as
 *  "--password prompts" looks the same) and a password in free prose. */
const ACCEPTED_MISSES = ["cli --pass lower", "free-form"];

const changed = (s: string) => redactSecrets(s, SECRET_PATTERNS) !== s;

describe("non-secret corpus", () => {
  it(`has the reviewer's 190 strings and at most ${MAX_NON_SECRET_CHANGED} of them are changed`, () => {
    expect(NON_SECRET_CORPUS.length).toBe(190);
    const hits = NON_SECRET_CORPUS.filter(changed);
    expect(hits.length, `changed:\n${hits.map((h) => JSON.stringify(h)).join("\n")}`).toBeLessThanOrEqual(MAX_NON_SECRET_CHANGED);
  });

  // The reviewer's worst cases: each silently changed meaning before.
  it.each([
    "API_KEY=process.env.OPENAI_API_KEY",
    "expect(redact('API_KEY=abc')).toBe('API_KEY=abc')",
    "surreal start --user root --pass \"$SURREAL_PASS\" rocksdb:/data",
    "{\"token\": \"string\"}",
    "{\"password\": \"<redacted>\"}",
    "{\"api_key\": \"YOUR_API_KEY\"}",
    "\"password\": \"required, min 12 chars\"",
    "BYPASS=enabled_for_tests",
    "COMPASS=northwest",
    "CI_JOB_TOKEN=[MASKED]",
    "HAS_API_KEY=false_bool",
    "USE_TOKEN=refresh_and_retry",
    "aws_secret_access_key = <from-iam-console>",
    "https://user:${PASSWORD}@registry.example.com",
    "mongodb+srv://<user>:<password>@cluster0.mongodb.net/",
    "anthropic keys look like sk-ant-api03-...",
    "OPENAI_API_KEY=sk-... (placeholder in README)",
    "--token=${TOKEN}",
    "PRIVATE_KEY=./certs/server-key.pem",
    "SECRET_KEY=~/keys/app.key",
    "NEXT_PUBLIC_API_KEY=public-demo-key",
    "--secret=projects/my-proj/secrets/x",
  ])("leaves %j unchanged", (s) => {
    expect(redactSecrets(s, SECRET_PATTERNS)).toBe(s);
  });

  it("redacts the key-file style names that hold the key itself", () => {
    const v = "Zq9" + "x".repeat(4) + "41k";
    for (const k of ["SECRET_KEY", "DJANGO_SECRET_KEY", "PRIVATE_KEY", "ACCESS_KEY", "DB_PASSPHRASE"]) {
      expect(redactSecrets(`${k}=${v}`, SECRET_PATTERNS), k).toBe(REDACTION_PLACEHOLDER);
    }
  });

  it("keeps the surrounding code when a real-looking literal IS redacted (bounded value)", () => {
    const v = "Zq9" + "x".repeat(4) + "41k";
    expect(redactSecrets(`f('API_KEY=${v}', other)`, SECRET_PATTERNS)).toBe(`f('${REDACTION_PLACEHOLDER}', other)`);
    expect(redactSecrets(`{"k": "TOKEN=${v}"}`, SECRET_PATTERNS)).toBe(`{"k": "${REDACTION_PLACEHOLDER}"}`);
  });
});

describe("fake-secret corpus", () => {
  it(`catches at least ${MIN_FAKE_SECRETS_CAUGHT} of 36; the only misses are the accepted ones`, () => {
    expect(FAKE_SECRET_CORPUS.length).toBe(36);
    const missed = FAKE_SECRET_CORPUS.filter(([, v]) => !changed(v)).map(([k]) => k);
    expect(missed).toEqual(ACCEPTED_MISSES);
    expect(FAKE_SECRET_CORPUS.length - missed.length).toBeGreaterThanOrEqual(MIN_FAKE_SECRETS_CAUGHT);
  });

  it("the secret value itself is gone from every caught case", () => {
    for (const [k, v] of FAKE_SECRET_CORPUS) {
      if (ACCEPTED_MISSES.includes(k)) continue;
      const out = redactSecrets(v, SECRET_PATTERNS);
      // Every fake value is built from "Fk9…"/"Q…"/"a1…" filler: none of it may survive.
      expect(out, k).not.toMatch(/(?:Fk9){3}|Q{6}|(?:a1){6}/);
    }
  });
});
