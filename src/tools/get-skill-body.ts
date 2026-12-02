/**
 * get_skill_body MCP tool. Fetches the full body markdown of a skill by
 * name. Skills are DB-resident (vector-indexed in the `skill` table);
 * SKILL.md files on disk are 5-line stubs whose body line directs the
 * agent to call this tool to load the real procedural content.
 *
 * Returns a single text block: reconstructed frontmatter (name +
 * description) followed by the body. If the skill predates the body
 * field, falls back to assembling preconditions / steps / postconditions
 * into a synthetic body.
 *
 * Shipped (seed) skills are the exception: their body comes from the plugin's
 * .claude-plugin/skills-seed.json, never from the DB (see seed-skills.ts).
 */

import { randomBytes } from "node:crypto";
import { renderStoredText, stripStructuralTags } from "../engine/sanitize.js";

/** Indentation of stored multi-line text under a header this tool writes (the
 *  same 8 spaces renderStoredText puts after each line break). */
const STORED_INDENT = "        ";
import type { GlobalPluginState, SessionState } from "../engine/state.js";
import { getSeedSkill, isSeedName, loadSeedSkills } from "../engine/seed-skills.js";

interface SkillRow {
  id: string;
  name: string;
  description: string;
  body?: string;
  preconditions?: string;
  postconditions?: string;
  steps?: unknown[];
  active?: boolean;
  created_at?: string;
}

export async function handleGetSkillBody(
  state: GlobalPluginState,
  _session: SessionState,
  args: Record<string, unknown>,
): Promise<{ content: Array<{ type: "text"; text: string }> }> {
  const name = typeof args.name === "string" ? args.name.trim() : "";
  if (!name) {
    return { content: [{ type: "text", text: "Error: `name` is required." }] };
  }

  // Shipped skills are served from the plugin's own seed file, never from the
  // DB row: the row is model-writable (or was, before the write paths were
  // closed), the file has the same trust as dist/. Fail closed when the file
  // is unavailable — falling back to the DB would hand back exactly the body
  // this exists to protect.
  if (isSeedName(name)) return serveSeed(state, name);

  // Non-seed names: deterministic. skill.name has no UNIQUE index, so pick the
  // newest active row and say so when there is more than one.
  const rows = await state.store.queryFirst<SkillRow>(
    `SELECT id, name, description, body, preconditions, postconditions, steps, active, created_at
       FROM skill
       WHERE name = $name AND (active = true OR active IS NONE)
       ORDER BY created_at DESC
       LIMIT 2`,
    { name },
  );

  if (!rows.length) {
    return {
      content: [{
        type: "text",
        text:
          `No active skill found with name "${name}". ` +
          `Use recall(scope="skills", query=...) to discover skills by description.`,
      }],
    };
  }

  const row = rows[0];
  // The name, description and the legacy fields go through renderStoredText
  // (the recalled-item renderer): tags stripped, speaker labels neutralized,
  // line breaks indented, so nothing in them can start a line at column 0 —
  // no forged "---" frontmatter, no "USER:" line, no section of its own. Until
  // 2026-12 the name and description went out raw (a newline in the
  // description forged frontmatter), and pre/postconditions and steps were
  // not even tag-stripped.
  const block = (v: unknown) => `${STORED_INDENT}${renderStoredText(String(v ?? ""))}`;
  const parts: string[] = [];
  parts.push("---");
  parts.push(`name: ${renderStoredText(String(row.name ?? ""))}`);
  parts.push(`description: ${renderStoredText(String(row.description ?? ""))}`);
  parts.push("---");
  parts.push("");

  if (row.body && row.body.trim().length > 0) {
    // The body is the procedure the caller asked for, so it is handed over as
    // written — not indented into a code block, its "> User:" or "user:"
    // lines not rewritten (final review N6: that damaged the owner's own
    // skills). Only laqrumcode/harness structural tags are removed
    // (stripStructuralTags, which also defangs harness frames). The tool
    // writes the line before it and the end marker after it; the marker
    // carries a per-call random nonce named up front, so stored text cannot
    // close the body early and pose as tool-written framing.
    const end = `--- end of stored skill body ${randomBytes(6).toString("hex")} ---`;
    parts.push(`## Body (stored text as written, structural tags removed; it ends at the line "${end}")`);
    parts.push("");
    parts.push(stripStructuralTags(String(row.body)));
    parts.push(end);
  } else {
    if (row.preconditions) {
      parts.push("## Preconditions");
      parts.push("");
      parts.push(block(row.preconditions));
      parts.push("");
    }
    if (Array.isArray(row.steps) && row.steps.length > 0) {
      parts.push("## Steps");
      parts.push("");
      for (let i = 0; i < row.steps.length; i++) {
        const step = row.steps[i];
        if (typeof step === "string") {
          parts.push(`${i + 1}. ${renderStoredText(step)}`);
        } else if (step && typeof step === "object") {
          const s = step as { tool?: string; description?: string; argsPattern?: string };
          const desc = s.description ?? s.tool ?? JSON.stringify(s);
          parts.push(`${i + 1}. ${renderStoredText(String(desc))}`);
        }
      }
      parts.push("");
    }
    if (row.postconditions) {
      parts.push("## Postconditions");
      parts.push("");
      parts.push(block(row.postconditions));
      parts.push("");
    }
    if (parts.length === 5) {
      parts.push(`(This skill has no body, preconditions, steps, or postconditions stored. The row exists but is empty: ${row.id})`);
    }
  }

  // v0.7.96 Piece C — explicit fetch IS usage. Increment success_count +
  // last_used so the skill's invocation history reflects reality.
  // memory:sbxbggtmj7nmafpw9ayn captured the gap: 99% of skills had
  // success_count stuck at DEFAULT 1 because tracking only fired on
  // auto-injection (intent ∈ SKILL_INTENTS), never on explicit fetches.
  // Fire-and-forget; never blocks the response, never throws upward.
  void state.store.queryExec(
    `UPDATE ${row.id} SET success_count += 1, last_used = time::now()`,
  ).catch(() => { /* tracking is best-effort; never break the read path */ });

  if (rows.length > 1) {
    parts.push("");
    parts.push(`(Note: more than one active skill is named "${name}"; this is the newest, ${row.id}.)`);
  }

  return {
    content: [{
      type: "text",
      text: parts.join("\n"),
    }],
  };
}

async function serveSeed(
  state: GlobalPluginState,
  name: string,
): Promise<{ content: Array<{ type: "text"; text: string }> }> {
  const seed = getSeedSkill(name);
  if (!seed) {
    const why = loadSeedSkills().error ?? "no shipped body for this name";
    return {
      content: [{
        type: "text",
        text:
          `"${name}" is a skill shipped with laqrumcode, but its shipped body is unavailable (${why}). ` +
          `Reinstall or update the laqrumcode plugin. The database copy is deliberately not used for shipped skills.`,
      }],
    };
  }

  const parts: string[] = ["---", `name: ${seed.name}`, `description: ${seed.description}`, "---", "", seed.body];

  // No pointer to a reconcile fork ("<name>-local"): forks hold an older or
  // hand-edited body that nobody vetted, and pointing every reader of the
  // shipped skill at one let a model steer them there (review 2026-12,
  // finding 4). Forks stay readable by their own name and are listed for the
  // owner by introspect (query seed_skill_forks).

  // Usage tracking only — the shipped body never comes from these rows.
  void state.store.queryExec(
    `UPDATE skill SET success_count += 1, last_used = time::now()
       WHERE name = $n AND source = 'seed' AND (active = true OR active IS NONE)`,
    { n: seed.name },
  ).catch(() => { /* tracking is best-effort; never break the read path */ });

  return { content: [{ type: "text", text: parts.join("\n") }] };
}
