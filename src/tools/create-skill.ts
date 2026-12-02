/**
 * create_skill MCP tool. Writes a skill row into the laqrumcode DB as the
 * canonical location for procedural knowledge. Replaces the historical
 * SKILL.md-on-disk authoring path: bodies live in the vector-indexed
 * `skill` table where they are semantically recallable, smaller, and
 * not subject to file-system fragmentation.
 *
 * The skill table is SCHEMALESS, so `body` is stored via commitSkill's
 * `extras` escape hatch alongside the declared `name`, `description`,
 * `steps`, `preconditions`, `postconditions`, `embedding` fields.
 *
 * Embedding target is `${name}: ${description}\n\n${body}` so the full
 * procedural content participates in vector search, not just the title.
 *
 * Dedup: the tool rejects writes with a name that already exists. Use
 * supersede or update directly for changes to an existing skill.
 */

import type { GlobalPluginState, SessionState } from "../engine/state.js";
import { commitKnowledge } from "../engine/commit.js";
import { isSeedName, isSeedForkName, seedForkRefusal } from "../engine/seed-skills.js";

/** Skill names are slash-command identifiers. Shared with the causal_graduate
 *  commit (pending-work.ts validateGraduationResult), so a synthesized skill is
 *  named by the same rule as a hand-made one. */
export const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]{1,63}$/;

type StructuredStep = { tool?: string; description?: string; argsPattern?: string };
type StepArg = string | StructuredStep;

export async function handleCreateSkill(
  state: GlobalPluginState,
  session: SessionState,
  args: Record<string, unknown>,
): Promise<{ content: Array<{ type: "text"; text: string }> }> {
  const name = typeof args.name === "string" ? args.name.trim() : "";
  const description = typeof args.description === "string" ? args.description.trim() : "";
  const body = typeof args.body === "string" ? args.body : "";
  const preconditions = typeof args.preconditions === "string" ? args.preconditions.trim() : undefined;
  const postconditions = typeof args.postconditions === "string" ? args.postconditions.trim() : undefined;
  const stepsArg = args.steps;

  if (!name) return errText("Error: `name` is required (kebab-case, matches the slash command).");
  if (!description) return errText("Error: `description` is required. Used for slash-command suggestion and embedding.");
  if (!body || body.trim().length < 20) {
    return errText("Error: `body` is required and must be at least 20 characters of markdown body.");
  }

  // Names are slash-command identifiers: plain kebab-case only, so no Unicode
  // or separator variant can look like a shipped skill's name.
  if (!SKILL_NAME_RE.test(name)) {
    return errText("Error: `name` must be kebab-case: lowercase letters, digits and hyphens, 2-64 characters, starting with a letter or digit.");
  }
  if (isSeedName(name)) {
    return errText(
      `Error: "${name}" is the name of a skill shipped with laqrumcode and cannot be created or replaced. ` +
      `Use another name (for example "my-${name}").`,
    );
  }
  if (isSeedForkName(name)) return errText(`Error: ${seedForkRefusal(name)}`);

  const steps: StepArg[] = Array.isArray(stepsArg) ? (stepsArg as StepArg[]) : [];

  const existing = await state.store.queryFirst<{ id: string }>(
    `SELECT id FROM skill WHERE name = $name LIMIT 1`,
    { name },
  );
  if (existing.length > 0) {
    return errText(
      `Error: a skill named "${name}" already exists (${existing[0].id}). ` +
      `Use a different name, or update the existing row directly via raw SurrealQL ` +
      `if this is a content revision.`,
    );
  }

  const { id, edges } = await commitKnowledge(
    { store: state.store, embeddings: state.embeddings },
    {
      kind: "skill",
      name,
      description,
      steps,
      preconditions,
      postconditions,
      body,
      // v0.7.97 W3-3: tag with `create_skill_tool` so manual MCP-tool
      // authors are distinguishable from causal_graduate auto-gen at
      // query time. Pre-fix, rows landed with source=NONE and showed up
      // as orphans in source-distribution audits (this is the bug that
      // caused me to wrongly archive 6 legitimate skills earlier this
      // turn — including laqrumcode-heal-skill-corruption itself).
      source: "create_skill_tool",
      embeddingText: `${name}: ${description}\n\n${body}`,
      sessionId: session.sessionId,
      // Record the authoring project (finding F2). Skills are still retrieved
      // across projects; this only stops the row from being project-less.
      projectId: session.projectId || undefined,
    },
  );

  return {
    content: [{
      type: "text",
      text: JSON.stringify({
        ok: Boolean(id),
        skill_id: id,
        name,
        edges_created: edges,
        body_length: body.length,
      }, null, 2),
    }],
  };
}

function errText(text: string): { content: Array<{ type: "text"; text: string }> } {
  return { content: [{ type: "text", text }] };
}
