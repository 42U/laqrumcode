#!/usr/bin/env node
// Writes the CHANGELOG notes of one version to a file, for the release job of
// .github/workflows/build-release.yml, and prints found=true or found=false
// for $GITHUB_OUTPUT.
//
//   node scripts/release-notes.mjs <version> <changelog> <out> <full-notes-url>
//
// The release action reads the notes from that file (its body_path input).
// Until 0.9.5 they were its body input, and an action's input reaches its
// process as an environment variable: Linux starts no process with a single
// variable over 128 KiB, so the release of 0.9.4, whose notes are 167,605
// bytes, failed with "Argument list too long" before the action ran.
//
// GitHub also takes at most 125,000 characters for a release body, and the
// action cuts a longer body at that length wherever it falls. Notes longer
// than MAX_CHARS are cut here at the end of a line instead, and end with a
// link to the full notes.
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// Below GitHub's 125,000. Counted in UTF-16 code units (a JavaScript string's
// length), which are never fewer than the characters GitHub counts.
export const MAX_CHARS = 120000;

/** The lines of a version's section, without its heading and without blank
 *  lines at either end; null when the CHANGELOG has no such section or it is
 *  empty. The section runs from `## [<version>]` to the next `## [`. */
export function sectionOf(changelog, version) {
  const lines = changelog.split(/\r?\n/);
  const head = `## [${version}]`;
  const start = lines.findIndex((l) => l.startsWith(head));
  if (start < 0) return null;
  let end = lines.findIndex((l, i) => i > start && l.startsWith("## ["));
  if (end < 0) end = lines.length;
  const body = lines.slice(start + 1, end);
  while (body.length && body[0].trim() === "") body.shift();
  while (body.length && body[body.length - 1].trim() === "") body.pop();
  return body.length ? body : null;
}

const grouped = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");

/** The release body for a section's lines: all of them when they fit in max,
 *  otherwise whole lines from the start and a closing note with the link. */
export function releaseBody(lines, version, url, max = MAX_CHARS) {
  const full = lines.join("\n");
  if (full.length <= max) return full;
  const note =
    `These notes are cut short: in full they run to ${grouped(full.length)} characters, ` +
    `and GitHub takes at most 125,000 for a release. All of them are in ` +
    `[CHANGELOG.md](${url}), under ${version}.`;
  // Room for the note, a "---" rule around it and a fence that may need closing.
  const room = max - note.length - "\n\n---\n\n".length - "\n```".length;
  const kept = [];
  let len = 0;
  for (const l of lines) {
    const add = (kept.length ? 1 : 0) + l.length;
    if (len + add > room) break;
    kept.push(l);
    len += add;
  }
  // Do not end on a blank line or on a heading whose content was cut.
  while (kept.length && (kept[kept.length - 1].trim() === "" || /^#{1,6}\s/.test(kept[kept.length - 1]))) kept.pop();
  let body = kept.join("\n");
  if (kept.filter((l) => /^\s*(```|~~~)/.test(l)).length % 2) body += "\n```";
  return body ? `${body}\n\n---\n\n${note}` : note;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const [version, changelog, out, url] = process.argv.slice(2);
  if (!version || !changelog || !out || !url) {
    console.error("usage: node scripts/release-notes.mjs <version> <changelog> <out> <full-notes-url>");
    process.exit(2);
  }
  const lines = sectionOf(readFileSync(changelog, "utf8"), version);
  if (!lines) {
    console.error(`release notes: no section for ${version} in ${changelog}`);
    console.log("found=false");
  } else {
    const full = lines.join("\n");
    const body = releaseBody(lines, version, url);
    writeFileSync(out, body + "\n");
    console.error(`release notes: ${body.length} characters written to ${out}` +
      (body !== full ? ` (cut from ${full.length})` : ""));
    console.log("found=true");
  }
}
