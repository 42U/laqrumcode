/**
 * Hook strictness profiles.
 *
 * Three profiles control which gates fire:
 *   - minimal:  no gates, laqrumcode pre-0.7.47 behavior.
 *   - standard: edit-gate on first Edit/Write/MultiEdit + config-protection
 *               on linter/formatter configs. Default.
 *   - strict:   standard + bash-gate on destructive shell commands.
 *
 * Profile is read once from LAQRUMCODE_HOOK_PROFILE at module load. Per-hook
 * disable is read from LAQRUMCODE_DISABLED_HOOKS (comma-separated ids).
 * Both are env-only — daemon restart required to change them, same as every
 * other env-driven setting.
 */

export type HookProfile = "minimal" | "standard" | "strict";

const VALID_PROFILES: ReadonlySet<HookProfile> = new Set(["minimal", "standard", "strict"]);

let cachedProfile: HookProfile | null = null;
let cachedDisabled: ReadonlySet<string> | null = null;

function readProfile(): HookProfile {
  const raw = (process.env.LAQRUMCODE_HOOK_PROFILE ?? "").trim().toLowerCase();
  if (raw && VALID_PROFILES.has(raw as HookProfile)) return raw as HookProfile;
  return "standard";
}

function readDisabled(): ReadonlySet<string> {
  const raw = (process.env.LAQRUMCODE_DISABLED_HOOKS ?? "").trim();
  if (!raw) return new Set();
  return new Set(raw.split(",").map((s) => s.trim()).filter(Boolean));
}

export function getActiveProfile(): HookProfile {
  if (cachedProfile === null) cachedProfile = readProfile();
  return cachedProfile;
}

function getDisabledHooks(): ReadonlySet<string> {
  if (cachedDisabled === null) cachedDisabled = readDisabled();
  return cachedDisabled;
}

/**
 * Returns true if a named hook should run under the active profile.
 *
 * @param hookId        stable id for the hook (e.g. "edit-gate", "config-protection")
 * @param requiredFor   profiles that activate this hook. The hook runs if the
 *                      active profile is in this list AND the hook id is not
 *                      explicitly disabled.
 */
export function shouldHookRun(hookId: string, requiredFor: HookProfile[]): boolean {
  if (getDisabledHooks().has(hookId)) return false;
  return requiredFor.includes(getActiveProfile());
}

/**
 * Test-only: clear cached env reads so a new env can take effect.
 * @internal
 */
export function _resetProfileCacheForTests(): void {
  cachedProfile = null;
  cachedDisabled = null;
}

/**
 * Seed/refresh the Tier-0 core_memory directive that surfaces the active
 * hook profile to the agent every turn. Called from SessionStart after
 * seedCognitiveBootstrap. Idempotent: an active row with the same text is left
 * as it is; otherwise any prior profile directive (matched by its stable tag)
 * is archived and the current one inserted, so a profile change picks up on
 * the next session.
 */
export async function seedHookProfileDirective(
  store: {
    isAvailable(): boolean;
    queryExec(sql: string, b?: Record<string, unknown>): Promise<unknown>;
    createCoreMemory(text: string, category: string, priority: number, tier: number): Promise<unknown>;
    /** Optional for minimal callers; without it the row is always replaced. */
    queryFirst?<T>(sql: string, b?: Record<string, unknown>): Promise<T[]>;
  },
  registeredGates?: readonly { id: string; profiles: readonly string[] }[],
): Promise<void> {
  if (!store.isAvailable()) return;

  const profile = getActiveProfile();
  const disabled = Array.from(getDisabledHooks()).sort();

  let gateStatus: string;
  if (registeredGates && registeredGates.length > 0) {
    gateStatus = registeredGates.map(g => {
      const active = shouldHookRun(g.id, g.profiles as HookProfile[]);
      return `${g.id}=${active ? "ON" : "off"}`;
    }).join(", ");
  } else {
    gateStatus =
      `edit-gate=${shouldHookRun("edit-gate", ["standard", "strict"]) ? "ON" : "off"}, ` +
      `bash-gate=${shouldHookRun("bash-gate", ["strict"]) ? "ON" : "off"}, ` +
      `config-protection=${shouldHookRun("config-protection", ["standard", "strict"]) ? "ON" : "off"}`;
  }

  const directive =
    `ACTIVE HOOK PROFILE: ${profile}. ` +
    `Gates: ${gateStatus}` +
    (disabled.length ? ` (disabled: ${disabled.join(",")})` : "") +
    `. ` +
    `Under standard/strict, the FIRST Edit/Write/MultiEdit to a file in this session ` +
    `is BLOCKED until the path appears in turn text — recall it, Read it, or wait for ` +
    `the user to name it. Edits to lint/format configs (.eslintrc, biome.json, ` +
    `prettier.*, ruff.toml, etc.) are blocked unless LAQRUMCODE_ALLOW_CONFIG_EDIT=1. ` +
    `In strict, destructive Bash patterns (rm -rf, git reset --hard, git push --force, ` +
    `DROP TABLE, DELETE FROM without WHERE, TRUNCATE) require user authorization or ` +
    `prior session mention. Override profile with LAQRUMCODE_HOOK_PROFILE=minimal|standard|strict; ` +
    `daemon restart required.`;

  // Stable marker so we can dedupe across daemon restarts.
  const tagged = `${directive}\n[kc_hook_profile_v1]`;

  // Unchanged profile → nothing to write. This ran on EVERY SessionStart and
  // used to archive + recreate the row each time, so tier 0 accumulated one
  // archived copy per session forever (R6). Now the row is replaced only when
  // its text actually changes (profile or gate set changed); a duplicate
  // active copy left by an older daemon is archived, keeping exactly one.
  let active: { id: unknown; text?: string }[] | null = null;
  try {
    if (!store.queryFirst) throw new Error("no read access");
    active = await store.queryFirst<{ id: unknown; text?: string }>(
      `SELECT id, text FROM core_memory
         WHERE text CONTAINS '[kc_hook_profile_v1]' AND (active = true OR active IS NONE)`,
    );
  } catch {
    active = null; // unknown: fall through to the replace path below
  }
  const keep = active?.find((r) => r.text === tagged);
  if (keep) {
    const extra = active!.filter((r) => r !== keep).map((r) => String(r.id)).filter((id) => /^core_memory:[A-Za-z0-9_]+$/.test(id));
    if (extra.length > 0) {
      await store.queryExec(
        `UPDATE core_memory SET active = false, archived_at = time::now(), archive_reason = 'hook_profile_duplicate'
           WHERE id IN [${extra.join(", ")}] AND (active = true OR active IS NONE)`,
      ).catch(() => { /* best-effort dedup */ });
    }
    return;
  }
  try {
    // v0.7.93 append-only: was DELETE — now soft-archives prior hook-profile
    // directives. New one inserts fresh; readers filter on active.
    await store.queryExec(
      `UPDATE core_memory SET
         active = false,
         archived_at = time::now(),
         archive_reason = 'hook_profile_replaced'
       WHERE text CONTAINS '[kc_hook_profile_v1]'
         AND (active = true OR active IS NONE)`,
    );
  } catch {
    // best-effort dedup — fall through to create even if archive fails.
  }
  await store.createCoreMemory(tagged, "operations", 88, 0);
}
