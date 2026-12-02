/**
 * Shipped ("seed") skills — the trust anchor is the plugin install directory.
 *
 * The SKILL.md files under skills/ for these names are 5-line stubs that tell
 * the model to call get_skill_body. Their real bodies ship in
 * .claude-plugin/skills-seed.json. Until the 2026-12 fix the bodies were
 * served from the `skill` table, and every model-reachable write path could
 * change or hide them: update_skill (unordered name lookup), create_skill
 * (blocked only while a same-named row existed), commitSkill's same-name
 * supersede, and the weekly consolidation pass. A poisoned extraction could
 * therefore rewrite the release or backup procedure the model follows.
 *
 * Now a seed name is served from the shipped file only (same trust as dist/),
 * and every write path refuses a seed name. The DB rows remain for recall and
 * are reconciled to the file at boot (maintenance.seedSkillsFromJson).
 *
 * Fail closed: when the file is missing or invalid, the stub names under
 * skills/ are still recognised as seed names (so writes stay refused) and
 * get_skill_body reports the body unavailable instead of reading the DB.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { swallow } from "./errors.js";

export interface SeedSkill {
  name: string;
  description: string;
  body: string;
  steps: unknown[];
  preconditions: string | null;
  postconditions: string | null;
  /** sha256 over the canonical content (see seedContentHash). */
  sha256: string;
}

export interface SeedSkillSet {
  /** True when skills-seed.json was read and held at least one valid skill. */
  ok: boolean;
  /** normSkillName(name) → seed (empty when !ok). */
  byNorm: Map<string, SeedSkill>;
  /** Normalised names of every shipped skill: the seed file's names plus the
   *  stub SKILL.md names under skills/ (which still mark a name as shipped
   *  when the seed file is unavailable). */
  names: Set<string>;
  /** Why the seed file could not be used, when !ok. */
  error?: string;
}

/**
 * Canonical skill name for comparisons: NFKC, zero-width and soft-hyphen
 * characters removed, lowercased, trimmed, whitespace / underscores / Unicode
 * dashes collapsed to a single "-". "Laqrumcode_Release", "laqrumcode release"
 * and "ＬＡＱＲＵＭＣＯＤＥ－release" all name the same skill.
 */
export function normSkillName(n: unknown): string {
  return String(n ?? "")
    .normalize("NFKC")
    .replace(/[\u00ad\u180e\u200b-\u200d\u2060\ufeff]/g, "")
    .toLowerCase()
    .trim()
    .replace(/[\s_\u2010-\u2015\u2212]+/g, "-")
    .replace(/-{2,}/g, "-");
}

/** sha256 over the content a seed row must match to count as unmodified:
 *  description, body, steps, preconditions, postconditions (absent = "" / []).
 *  Wider than the design's body+description+steps so a changed pre/post
 *  condition is also an upgrade (or, on a non-seed row, a difference). */
export function seedContentHash(row: {
  description?: unknown; body?: unknown; steps?: unknown;
  preconditions?: unknown; postconditions?: unknown;
}): string {
  const canon = JSON.stringify([
    String(row.description ?? ""),
    String(row.body ?? ""),
    Array.isArray(row.steps) ? row.steps : [],
    row.preconditions == null ? "" : String(row.preconditions),
    row.postconditions == null ? "" : String(row.postconditions),
  ]);
  return createHash("sha256").update(canon, "utf8").digest("hex");
}

/** Plugin root, resolved the way maintenance.ts always has: this module is at
 *  <plugin>/dist/engine/ (or src/engine/ under the tests), so two directories
 *  up. Under a SEA binary import.meta.url is unusable; the binary lives at
 *  <plugin>/bin/, one directory up. */
function pluginRoot(): string {
  try {
    return resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  } catch {
    return resolve(dirname(process.execPath), "..");
  }
}

let rootOverride: string | undefined;
let cached: SeedSkillSet | undefined;

/** Tests only: read seeds from another plugin root (a fixture directory), or
 *  restore the real one with `undefined`. Clears the cache either way. */
export function __setSeedRootForTests(root: string | undefined): void {
  rootOverride = root;
  cached = undefined;
}

/** Stub SKILL.md files: the ones whose body defers to get_skill_body. */
function readStubNames(root: string): string[] {
  const dir = join(root, "skills");
  const out: string[] = [];
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const file = join(dir, entry.name, "SKILL.md");
      try {
        const text = readFileSync(file, "utf8");
        if (text.length < 4096 && /get_skill_body/.test(text)) out.push(entry.name);
      } catch { /* not a skill dir */ }
    }
  } catch (e) {
    swallow("seed-skills:stubs", e);
  }
  return out;
}

/** Read the shipped seeds once per process (the file only changes with the
 *  install, and so does the running dist/). */
export function loadSeedSkills(): SeedSkillSet {
  if (cached) return cached;
  const root = rootOverride ?? pluginRoot();
  const names = new Set(readStubNames(root).map(normSkillName));
  const byNorm = new Map<string, SeedSkill>();
  let error: string | undefined;
  const seedPath = join(root, ".claude-plugin", "skills-seed.json");
  try {
    if (!existsSync(seedPath)) throw new Error(`seed file not found: ${seedPath}`);
    const raw = JSON.parse(readFileSync(seedPath, "utf8")) as { skills?: unknown };
    if (!Array.isArray(raw?.skills)) throw new Error("seed file has no skills array");
    for (const s of raw.skills as Array<Record<string, unknown>>) {
      if (!s || typeof s.name !== "string" || typeof s.description !== "string" || typeof s.body !== "string") continue;
      if (!s.name.trim() || !s.description.trim() || !s.body.trim()) continue;
      const seed: SeedSkill = {
        name: s.name,
        description: s.description,
        body: s.body,
        steps: Array.isArray(s.steps) ? s.steps : [],
        preconditions: typeof s.preconditions === "string" ? s.preconditions : null,
        postconditions: typeof s.postconditions === "string" ? s.postconditions : null,
        sha256: "",
      };
      seed.sha256 = seedContentHash(seed);
      const key = normSkillName(seed.name);
      if (byNorm.has(key)) continue; // first entry wins; the file is not expected to repeat a name
      byNorm.set(key, seed);
      names.add(key);
    }
    if (byNorm.size === 0) throw new Error("seed file holds no valid skills");
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
    byNorm.clear();
    swallow.warn("seed-skills:load", e);
  }
  cached = { ok: byNorm.size > 0, byNorm, names, ...(error ? { error } : {}) };
  return cached;
}

/** True when `name` (any spelling normSkillName folds) is a shipped skill. */
export function isSeedName(name: unknown): boolean {
  const n = normSkillName(name);
  return n.length > 0 && loadSeedSkills().names.has(n);
}

/** The shipped seed for `name`, or undefined (also when the file is
 *  unavailable — callers must then fail closed for seed names). */
export function getSeedSkill(name: unknown): SeedSkill | undefined {
  return loadSeedSkills().byNorm.get(normSkillName(name));
}

/**
 * True when `name` (any spelling normSkillName folds) has the shape of a
 * reconcile fork of a shipped skill: "<shipped>-local" or "<shipped>-local-N"
 * (maintenance.seedSkillsFromJson). Forks are preserved copies of an older
 * or hand-edited body; no write path may create or edit one, so a model
 * cannot plant text where a reader of the shipped skill might look (review
 * 2026-12, finding 4). The rows themselves are kept untouched.
 */
export function isSeedForkName(name: unknown): boolean {
  const m = /^(.+)-local(?:-\d+)?$/.exec(normSkillName(name));
  return !!m && loadSeedSkills().names.has(m[1]);
}

/** The refusal text shared by create_skill, update_skill and the extractor. */
export function seedForkRefusal(name: string): string {
  return `"${name}" is a preserved copy (fork) of a skill shipped with laqrumcode, kept unchanged for the owner to review; ` +
    `forks cannot be created or edited. Create a new skill with a different name (not "<shipped name>-local…") instead.`;
}
