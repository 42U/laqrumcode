/**
 * Write-redaction invariant (design §2) — modelled on
 * lint-auto-seal-invariant.test.ts.
 *
 * Every raw SurrealQL write of free text into a content table must sit in a
 * file that runs it through the write guard (engine/write-guard.ts). A new
 * raw `CREATE memory …` / `UPDATE … SET text = …` in any other file fails
 * this test — that is how a new write path that bypasses redaction is caught.
 *
 * Detected (comments stripped first):
 *   - CREATE / INSERT INTO / UPSERT into memory, concept, core_memory, skill,
 *     monologue, reflection, artifact, soul, identity_chunk;
 *   - UPDATE … SET … <text field> = … (text, content, body, description,
 *     embedding_target, full_content, preconditions, postconditions, steps,
 *     the soul sections);
 *   - SET-clause builders: `.push("<text field> = …")`.
 * Not detected: a SET list assembled from a variable field name
 * (`${field} = $v`) — updateCoreMemory and the redact-stored.ts job, which
 * writes only redacted values.
 *
 * To approve a new file: add it to APPROVED_GUARDED with a one-line reason
 * (and import + call a write-guard redaction function in it), or — only for
 * content that never comes from a model, a user or a transcript — to
 * APPROVED_TRUSTED_CONTENT with the reason.
 */
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const REPO_ROOT = resolve(__dirname, "..");
const SRC_DIR = resolve(REPO_ROOT, "src");

/** Files with raw content writes; each must import AND use a redaction
 *  function from write-guard.ts. */
const APPROVED_GUARDED = new Map<string, string>([
  ["src/engine/surreal.ts", "store backstops: createMemory, upsertConcept, createMonologue, createArtifact, createCoreMemory, updateCoreMemory"],
  ["src/engine/commit.ts", "commitKnowledge redacts every kind before dispatch (reflection / skill CREATE)"],
  ["src/engine/soul-v2.ts", "createSoulV2 / applySoulEntry / applySoulConsolidation / applySoulMigration redact every soul text (soul.ts no longer writes)"],
  ["src/engine/identity.ts", "saveUserIdentity redacts user chunks; the bootstrap chunks are constants"],
  ["src/engine/workspace-migrate.ts", "file content is redacted once before any row or vector is derived"],
  ["src/tools/update-skill.ts", "arguments redacted again in the handler; embed target redacted"],
]);

/** Files whose raw writes carry only content shipped with the plugin. */
const APPROVED_TRUSTED_CONTENT = new Map<string, string>([
  ["src/engine/cognitive-bootstrap.ts", "IDENTITY_CHUNKS are compile-time constants"],
  ["src/engine/maintenance.ts", "seed-skill reconcile writes .claude-plugin/skills-seed.json, shipped with the plugin (same trust as dist/)"],
]);

const CONTENT_TABLES = "memory|concept|core_memory|skill|monologue|reflection|artifact|soul|identity_chunk";
const TEXT_FIELDS = "text|content|body|description|embedding_target|full_content|preconditions|postconditions|steps|working_style|self_observations|emotional_dimensions|earned_values";

const RAW_CREATE_RE = new RegExp(`\\b(?:CREATE|INSERT\\s+INTO|UPSERT)\\s+(?:type::(?:thing|record)\\(\\s*["'\`]?)?(?:${CONTENT_TABLES})\\b`);
const RAW_UPDATE_RE = new RegExp(`\\bUPDATE\\b[^;\`]{0,400}?\\bSET\\b[^;\`]{0,600}?\\b(?:${TEXT_FIELDS})\\s*=(?!=)`);
const SET_PUSH_RE = new RegExp(`\\.push\\(\\s*["'\`](?:${TEXT_FIELDS})\\s*=`);
const GUARD_IMPORT_RE = /import\s*\{([^}]*)\}\s*from\s*["'](?:\.\.?\/)+(?:engine\/)?write-guard\.js["']/;
const GUARD_FUNCS = ["redactForWrite", "redactFields", "redactDeep", "redactCounted", "redactCommitData"];

/** Strip block and line comments (a `//` after `:` or inside a quote is kept,
 *  so URLs survive). */
function stripComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:"'`\\])\/\/[^\r\n]*/gm, "$1");
}

/** Raw content writes found in one source text, as line-anchored snippets. */
export function findRawContentWrites(src: string): string[] {
  const code = stripComments(src);
  const hits: string[] = [];
  const lineOf = (idx: number) => code.slice(0, idx).split(/\r?\n/).length;
  for (const re of [RAW_CREATE_RE, RAW_UPDATE_RE, SET_PUSH_RE]) {
    const g = new RegExp(re.source, "g");
    for (const m of code.matchAll(g)) hits.push(`line ~${lineOf(m.index ?? 0)}: ${m[0].replace(/\s+/g, " ").slice(0, 100)}`);
  }
  return hits;
}

/** Does this source import a write-guard redaction function and call it? */
export function usesWriteGuard(src: string): boolean {
  const m = src.match(GUARD_IMPORT_RE);
  if (!m) return false;
  const names = m[1].split(",").map((x) => x.trim().split(/\s+as\s+/).pop()!.trim());
  return names.some((n) => GUARD_FUNCS.includes(n) && new RegExp(`\\b${n}\\(`).test(src));
}

function walkTs(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "dist" || entry.startsWith(".")) continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) walkTs(full, out);
    else if (st.isFile() && (entry.endsWith(".ts") || entry.endsWith(".mts"))) out.push(full);
  }
  return out;
}

describe("write-redaction invariant", () => {
  it("no raw content-table write outside the approved, guarded files", () => {
    const files = walkTs(SRC_DIR);
    expect(files.length).toBeGreaterThan(0);
    const violations: string[] = [];
    for (const file of files) {
      const rel = relative(REPO_ROOT, file).replace(/\\/g, "/");
      if (APPROVED_GUARDED.has(rel) || APPROVED_TRUSTED_CONTENT.has(rel)) continue;
      for (const h of findRawContentWrites(readFileSync(file, "utf8"))) violations.push(`  ${rel} ${h}`);
    }
    expect(violations, [
      `Raw content write(s) outside the write-guard whitelist:`,
      ...violations,
      ``,
      `Route the write through commitKnowledge or a SurrealStore method (both redact),`,
      `or redact with write-guard.ts in that file and add it to APPROVED_GUARDED with a reason.`,
    ].join("\n")).toEqual([]);
  });

  it("every APPROVED_GUARDED file imports and calls a write-guard redaction function", () => {
    const missing: string[] = [];
    for (const rel of APPROVED_GUARDED.keys()) {
      const src = readFileSync(resolve(REPO_ROOT, rel), "utf8");
      if (!usesWriteGuard(src)) missing.push(rel);
    }
    expect(missing, `these approved files no longer redact: ${missing.join(", ")}`).toEqual([]);
  });

  it("every approved file still contains a raw content write (stale entries are removed)", () => {
    const stale: string[] = [];
    for (const rel of [...APPROVED_GUARDED.keys(), ...APPROVED_TRUSTED_CONTENT.keys()]) {
      if (findRawContentWrites(readFileSync(resolve(REPO_ROOT, rel), "utf8")).length === 0) stale.push(rel);
    }
    expect(stale).toEqual([]);
  });

  it("the detector flags a new raw write path (self-test)", () => {
    const samples = [
      "await store.queryExec(`CREATE memory CONTENT $data`, { data });",
      "await store.queryFirst(\"CREATE concept:⟨abc⟩ CONTENT $r\", { r });",
      "await db.query(`UPSERT skill:x SET body = $b`, { b });",
      "await store.queryExec(`\n  UPDATE ${id}\n    SET status = 'x',\n        text = $t\n  WHERE true`, { t });",
      "clauses.push(\"description = $description\");",
      "await store.queryExec(`INSERT INTO reflection $rows`, { rows });",
    ];
    for (const s of samples) expect(findRawContentWrites(s).length, s).toBeGreaterThan(0);
    const benign = [
      "// CREATE memory CONTENT $x  (a comment)",
      "/* UPDATE memory SET text = $t */",
      "await store.queryExec(`UPDATE pending_work:x SET status = 'done'`);",
      "await store.queryFirst(`SELECT id FROM task WHERE description = $desc`, { desc });",
      "await store.queryExec(`CREATE maintenance_runs CONTENT $data`, { data });",
    ];
    for (const s of benign) expect(findRawContentWrites(s), s).toEqual([]);
    expect(usesWriteGuard("import { redactForWrite } from \"./write-guard.js\";\nconst t = redactForWrite(x);")).toBe(true);
    expect(usesWriteGuard("import { redactForWrite } from \"./write-guard.js\";")).toBe(false); // imported, never called
  });
});
