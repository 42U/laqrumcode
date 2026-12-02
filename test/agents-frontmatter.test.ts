/**
 * Agent frontmatter must be plain, strictly parseable YAML.
 *
 * Until the 2026-12 audit all three agent files carried a multi-line
 * `description:` with bare <example> blocks, which is not valid YAML. Claude
 * Code then ignored the whole frontmatter — `tools:` and `model:` included —
 * so the "memory-extractor" that processes untrusted transcripts ran with
 * every tool the user has (Bash, Write, every connected MCP server) on the
 * session's default model, both as a subagent and under auto-drain.
 */
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const AGENTS = join(dirname(fileURLToPath(import.meta.url)), "..", "agents");

/** Strict reader for the subset we allow: comments, and `key: value` lines
 *  whose value is a plain or double-quoted scalar on ONE line. Anything else
 *  (continuation lines, block scalars, tags, flow collections) fails. */
function parseFrontmatter(md: string): Record<string, string> {
  const m = /^---\n([\s\S]*?)\n---\n/.exec(md);
  if (!m) throw new Error("no frontmatter block");
  const out: Record<string, string> = {};
  for (const line of m[1].split(/\r?\n/)) {
    if (line.trim() === "" || line.startsWith("#")) continue;
    const kv = /^([a-z_]+): (.+)$/.exec(line);
    if (!kv) throw new Error(`not a single-line 'key: value' pair: ${JSON.stringify(line.slice(0, 80))}`);
    let v = kv[2];
    if (v.startsWith('"')) v = JSON.parse(v);
    else if (/^[\[{&*!|>'%@`]/.test(v) || /: |\s#/.test(v)) throw new Error(`value of '${kv[1]}' needs quoting: ${v.slice(0, 60)}`);
    if (kv[1] in out) throw new Error(`duplicate key ${kv[1]}`);
    out[kv[1]] = v;
  }
  return out;
}

describe("agent frontmatter", () => {
  const files = readdirSync(AGENTS).filter((f) => f.endsWith(".md"));

  it("every agent file parses strictly and declares name, description, model and tools", () => {
    expect(files.length).toBeGreaterThanOrEqual(3);
    for (const f of files) {
      const fm = parseFrontmatter(readFileSync(join(AGENTS, f), "utf8"));
      expect(fm.name, f).toBe(f.replace(/\.md$/, ""));
      expect(fm.description.length, f).toBeGreaterThan(20);
      expect(["haiku", "sonnet", "opus"], f).toContain(fm.model);
      expect(fm.tools, f).toMatch(/^[A-Za-z0-9_]+(, [A-Za-z0-9_]+)*$/);
    }
  });

  it("the strict reader rejects the shape that broke them", () => {
    const broken = "---\nname: x\ndescription: Does things.\n\n<example>\nContext: something\n</example>\n\nmodel: haiku\ntools: [\"a\"]\n---\nbody\n";
    expect(() => parseFrontmatter(broken)).toThrow();
  });

  it("the extractors hold exactly the two extraction tools, and no agent that reads stored text can write directives", () => {
    const tools = (f: string) => parseFrontmatter(readFileSync(join(AGENTS, f), "utf8")).tools.split(", ").sort();
    const two = ["mcp__plugin_laqrumcode_laqrumcode__commit_work_results", "mcp__plugin_laqrumcode_laqrumcode__fetch_pending_work"];
    expect(tools("memory-extractor.md")).toEqual(two);
    expect(tools("memory-extractor-lite.md")).toEqual(two);
    for (const f of files) expect(tools(f).some((t) => /core_memory|update_skill|create_skill|supersede/.test(t)), f).toBe(false);
  });
});
