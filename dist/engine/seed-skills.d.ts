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
export declare function normSkillName(n: unknown): string;
/** sha256 over the content a seed row must match to count as unmodified:
 *  description, body, steps, preconditions, postconditions (absent = "" / []).
 *  Wider than the design's body+description+steps so a changed pre/post
 *  condition is also an upgrade (or, on a non-seed row, a difference). */
export declare function seedContentHash(row: {
    description?: unknown;
    body?: unknown;
    steps?: unknown;
    preconditions?: unknown;
    postconditions?: unknown;
}): string;
/** Tests only: read seeds from another plugin root (a fixture directory), or
 *  restore the real one with `undefined`. Clears the cache either way. */
export declare function __setSeedRootForTests(root: string | undefined): void;
/** Read the shipped seeds once per process (the file only changes with the
 *  install, and so does the running dist/). */
export declare function loadSeedSkills(): SeedSkillSet;
/** True when `name` (any spelling normSkillName folds) is a shipped skill. */
export declare function isSeedName(name: unknown): boolean;
/** The shipped seed for `name`, or undefined (also when the file is
 *  unavailable — callers must then fail closed for seed names). */
export declare function getSeedSkill(name: unknown): SeedSkill | undefined;
/**
 * True when `name` (any spelling normSkillName folds) has the shape of a
 * reconcile fork of a shipped skill: "<shipped>-local" or "<shipped>-local-N"
 * (maintenance.seedSkillsFromJson). Forks are preserved copies of an older
 * or hand-edited body; no write path may create or edit one, so a model
 * cannot plant text where a reader of the shipped skill might look (review
 * 2026-12, finding 4). The rows themselves are kept untouched.
 */
export declare function isSeedForkName(name: unknown): boolean;
/** The refusal text shared by create_skill, update_skill and the extractor. */
export declare function seedForkRefusal(name: string): string;
