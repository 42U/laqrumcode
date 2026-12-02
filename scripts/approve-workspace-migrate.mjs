#!/usr/bin/env node
/**
 * Approve ONE workspace migration (LAQ-SEC-017).
 *
 *   node scripts/approve-workspace-migrate.mjs <directory>
 *
 * `introspect action=migrate` ingests a directory's OpenClaw-style markdown
 * (MEMORY.md, TOOLS.md, IDENTITY.md, USER.md, SKILLS.md, memory/, skills/,
 * sessions/) into laqrumcode's memory and MOVES the originals into
 * <directory>/.laqrumbrain-archive/. Because the model can call that tool, it
 * only previews — until you run this, which records a single-use approval for
 * exactly this directory, valid for ten minutes. Then ask Claude to run the
 * migration.
 *
 * Operator-only on purpose: this is not an MCP tool.
 */
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { statSync } from "node:fs";
import { writeMigrateApproval, MIGRATE_APPROVAL_TTL_MS } from "../dist/engine/migrate-approval.js";

const arg = process.argv[2];
const flag = process.argv.indexOf("--cache-dir");
const cacheDirArg = flag > 0 ? process.argv[flag + 1] : undefined;
if (!arg || arg.startsWith("-") || (flag > 0 && !cacheDirArg)) {
  console.error("usage: node scripts/approve-workspace-migrate.mjs <directory> [--cache-dir <laqrumcode cache dir>]");
  process.exit(2);
}
const dir = resolve(arg);
try {
  if (!statSync(dir).isDirectory()) throw new Error("not a directory");
} catch (e) {
  console.error(`Cannot approve ${dir}: ${e?.message ?? e}`);
  process.exit(1);
}
// The approval must land in the cache directory of the RUNNING daemon; the
// preview prints it as --cache-dir so a daemon started with a different
// LAQRUMCODE_CACHE_DIR than this terminal still finds it.
const cacheDir = cacheDirArg ? resolve(cacheDirArg) : (process.env.LAQRUMCODE_CACHE_DIR || join(homedir(), ".laqrumcode", "cache"));
const rec = writeMigrateApproval(cacheDir, dir);
console.log(`Approved one workspace migration of: ${rec.dir}`);
console.log(`Valid for ${Math.round(MIGRATE_APPROVAL_TTL_MS / 60_000)} minutes, single use. Now ask Claude to run the workspace migration.`);
console.log("It will read that directory's OpenClaw files into memory and move them to .laqrumbrain-archive/ inside it.");
