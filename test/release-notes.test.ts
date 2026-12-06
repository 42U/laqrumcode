/**
 * The release job's notes (scripts/release-notes.mjs and the release job of
 * .github/workflows/build-release.yml).
 *
 * The release of 0.9.4 failed in its last step: the job handed the CHANGELOG
 * notes (167,605 bytes) to the release action as its `body` input, an input
 * reaches the action's process as an environment variable, and Linux starts no
 * process with a single variable over 128 KiB ("Argument list too long").
 * The notes now go to the action as a file, and are kept below the 125,000
 * characters GitHub takes for a release body.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { readFileSync, mkdtempSync, rmSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const script = join(root, "scripts", "release-notes.mjs");
const changelogPath = join(root, "CHANGELOG.md");
const changelog = readFileSync(changelogPath, "utf8");
const wf = readFileSync(join(root, ".github", "workflows", "build-release.yml"), "utf8").replace(/\r\n/g, "\n");
const URL_ = "https://github.com/o/r/blob/v0.9.4/CHANGELOG.md";
const RULE = "\n\n---\n\n";

let rn: any;
let tmp: string;
beforeAll(async () => {
  rn = await import("../scripts/release-notes.mjs" as string);
  tmp = mkdtempSync(join(tmpdir(), "laq-release-notes-"));
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

/** The body a cut leaves before its closing note. */
const keptOf = (body: string) => body.slice(0, body.lastIndexOf(RULE));

describe("release notes", () => {
  it("the notes of 0.9.4 are cut at the end of a line below GitHub's limit, and link to the full notes", () => {
    const lines: string[] = rn.sectionOf(changelog, "0.9.4");
    const full = lines.join("\n");
    // The case that failed: over the variable limit, and over GitHub's.
    expect(Buffer.byteLength(full, "utf8")).toBeGreaterThan(131072);
    expect(full.length).toBeGreaterThan(125000);

    const body: string = rn.releaseBody(lines, "0.9.4", URL_);
    expect(rn.MAX_CHARS).toBeLessThan(125000);
    expect(body.length).toBeLessThanOrEqual(rn.MAX_CHARS);
    const kept = keptOf(body);
    expect(full.startsWith(kept + "\n")).toBe(true); // whole lines, from the start
    expect(kept.length).toBeGreaterThan(100000);
    const note = body.slice(kept.length + RULE.length);
    // The next line of the notes would not have fitted beside the note.
    const next = full.slice(kept.length + 1).split(/\r?\n/)[0]!;
    expect(next.length).toBeGreaterThan(0);
    expect(kept.length + 1 + next.length).toBeGreaterThan(rn.MAX_CHARS - note.length - RULE.length - 4);
    expect(note).toContain(`[CHANGELOG.md](${URL_})`);
    expect(note).toContain(`in full they run to ${String(full.length).replace(/\B(?=(\d{3})+(?!\d))/g, ",")} characters`);
    expect(note).toContain("under 0.9.4");
  });

  it("notes that fit are passed whole", () => {
    const lines: string[] = rn.sectionOf(changelog, "0.9.3");
    const body: string = rn.releaseBody(lines, "0.9.3", URL_);
    expect(body).toBe(lines.join("\n"));
    expect(body.startsWith("The release build of 0.9.2 failed")).toBe(true);
    expect(body).not.toContain("cut short");
  });

  it("a section is the version's own: its exact heading, up to the next version, blank ends trimmed", () => {
    const c = [
      "# Changelog", "",
      "## [1.2.10] - 2026-01-03", "", "ten", "",
      "## [1.2.1] - 2026-01-02", "", "- one", "  - nested", "",
      "## [1.2.0]", "", "",
      "## [1.1.0]", "", "last", "",
    ].join("\r\n");
    expect(rn.sectionOf(c, "1.2.1")).toEqual(["- one", "  - nested"]);
    expect(rn.sectionOf(c, "1.2.10")).toEqual(["ten"]);
    expect(rn.sectionOf(c, "1.1.0")).toEqual(["last"]);
    expect(rn.sectionOf(c, "1.2")).toBeNull();
    expect(rn.sectionOf(c, "1x2x1")).toBeNull();
    expect(rn.sectionOf(c, "1.2.0")).toBeNull(); // empty
    expect(rn.sectionOf(c, "9.9.9")).toBeNull();
  });

  it("a cut does not end on a heading, and closes a code block it leaves open", () => {
    const v = "1.0.0";
    const noteLen = (lines: string[]) => rn.releaseBody(lines, v, URL_, 1).length;

    // Cut right after a heading: the heading goes too.
    const a = ["a".repeat(100), "### Next", "b".repeat(1000)];
    const maxA = noteLen(a) + RULE.length + 4 + 100 + 1 + "### Next".length + 10;
    const bodyA: string = rn.releaseBody(a, v, URL_, maxA);
    expect(bodyA.length).toBeLessThanOrEqual(maxA);
    expect(keptOf(bodyA)).toBe("a".repeat(100));

    // Cut inside a code block: it is closed.
    const b = ["intro", "```sh", ...Array.from({ length: 100 }, () => "x".repeat(99)), "```", "after"];
    const maxB = noteLen(b) + RULE.length + 4 + 3000;
    const bodyB: string = rn.releaseBody(b, v, URL_, maxB);
    expect(bodyB.length).toBeLessThanOrEqual(maxB);
    const keptB = keptOf(bodyB).split(/\r?\n/);
    expect(keptB.slice(0, 2)).toEqual(["intro", "```sh"]);
    expect(keptB.length).toBe(32); // intro, the fence, the 29 lines that fit, the closing fence
    expect(keptB[keptB.length - 1]).toBe("```");
    expect(keptB.filter((l) => l.startsWith("```")).length % 2).toBe(0);
  });

  it("the script writes the notes and reports found=true, or reports found=false and writes nothing", () => {
    const out = join(tmp, "notes.md");
    const r = spawnSync(process.execPath, [script, "0.9.4", changelogPath, out, URL_], { encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("found=true\n");
    expect(r.stderr).toMatch(/characters written to .*\(cut from \d+\)/);
    expect(readFileSync(out, "utf8")).toBe(rn.releaseBody(rn.sectionOf(changelog, "0.9.4"), "0.9.4", URL_) + "\n");

    const none = join(tmp, "none.md");
    const n = spawnSync(process.execPath, [script, "0.0.0-none", changelogPath, none, URL_], { encoding: "utf8" });
    expect(n.status).toBe(0);
    expect(n.stdout).toBe("found=false\n");
    expect(existsSync(none)).toBe(false);

    const u = spawnSync(process.execPath, [script, "0.9.4"], { encoding: "utf8" });
    expect(u.status).toBe(2);
    expect(u.stdout).toBe("");
  });

  it("the release job hands the notes to the release action as a file, not as an input", () => {
    const active = wf.split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).join("\n");
    const step = (name: string) => {
      const i = active.indexOf(`- name: ${name}\n`);
      expect(i, name).toBeGreaterThan(-1);
      const j = active.indexOf("\n      - ", i + 1);
      return active.slice(i, j < 0 ? undefined : j);
    };
    const extract = step("Extract CHANGELOG notes");
    expect(extract).toMatch(/id: changelog/);
    expect(extract).toContain('node scripts/release-notes.mjs "${GITHUB_REF_NAME#v}" CHANGELOG.md release-notes.md');
    expect(extract).toMatch(/>> "\$GITHUB_OUTPUT"/);

    const create = step("Create release");
    expect(create).toMatch(/uses: softprops\/action-gh-release@[0-9a-f]{40}/);
    expect(create).toMatch(/^\s+body_path: \$\{\{ steps\.changelog\.outputs\.found == 'true' && 'release-notes\.md' \|\| '' \}\}$/m);
    expect(create).toMatch(/^\s+generate_release_notes: \$\{\{ steps\.changelog\.outputs\.found != 'true' \}\}$/m);
    expect(create).not.toMatch(/^\s+body:/m);
    expect(create).toMatch(/^\s+files: release-bin\/\*$/m); // the notes file is not an asset

    // Nothing else carries the notes through an output or an environment variable.
    expect(active).not.toContain("steps.changelog.outputs.body");
    expect(active).not.toContain("CHANGELOG_EOF");
  });
});
