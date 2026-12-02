/**
 * Shared helpers for compact-store.mjs / compact-cutover.mjs (LAQ-SEC-021).
 *
 * These scripts stage a full export of the memory graph and build a fresh
 * database from it. Everything they write is the user's whole memory in
 * another form, so:
 *
 *   - the staging directory is 0700 and the export files 0600;
 *   - the fresh store directory is handed to the database container's own
 *     uid and closed to everyone else (it used to be chmod 777, and that
 *     directory is what later becomes the live store);
 *   - the database credential reaches the scratch container on the docker
 *     client's standard input, never through argv, where any local user can
 *     read it from the process list;
 *   - every external command is an argument array, never a shell string, so a
 *     path with a space or a quote cannot change what runs.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, openSync, writeSync, closeSync, unlinkSync, constants as C } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Default staging directory: inside the user's own 0700 laqrumcode home. */
export const DEFAULT_STAGE = join(homedir(), ".laqrumcode", "compact");

/** uid:gid the SurrealDB image runs as (distroless "nonroot"). Override with
 *  LAQRUMCODE_COMPACT_STORE_UID for an image that runs as someone else. */
export function storeOwner(env = process.env) {
  const raw = env.LAQRUMCODE_COMPACT_STORE_UID ?? "65532";
  if (!/^\d{1,10}$/.test(raw)) throw new Error(`LAQRUMCODE_COMPACT_STORE_UID must be a numeric uid, got: ${raw}`);
  return raw;
}

/** Run a program with an argument array (no shell). Returns trimmed stdout. */
export function run(file, args) {
  return execFileSync(file, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** Create (or tighten) a private directory. */
export function privateDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
}

/** Free bytes on the filesystem holding `dir`. */
export function freeBytes(dir) {
  const out = run("df", ["-B1", "--output=avail", dir]);
  return Number(out.split("\n").pop().trim());
}

/** Argument array for the wipe-and-own step of a fresh store directory. */
export function resetStoreArgs(dataDir, uid = storeOwner()) {
  return [
    "docker", "run", "--rm", "-v", `${dataDir}:/wipe`, "alpine", "sh", "-c",
    `find /wipe -mindepth 1 -delete; chown ${uid}:${uid} /wipe && chmod 700 /wipe`,
  ];
}

/**
 * Empty `dataDir` and give it to the database container's uid, mode 0700.
 * Done through docker because the image is non-root and the only passwordless
 * root on a typical install is docker.
 */
export function resetStoreDir(dataDir) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  run("sudo", resetStoreArgs(dataDir));
}

/** Argument array that starts the scratch database. The credential is read
 *  by the docker client from its standard input (`--env-file /dev/stdin`). */
export function scratchStartArgs({ name, port, dataDir, image, storePath }) {
  return [
    "docker", "run", "-d", "--name", name, "--env-file", "/dev/stdin",
    "-p", `127.0.0.1:${port}:8000`, "-v", `${dataDir}:/mydata`,
    image, "start", storePath,
  ];
}

/**
 * Run docker with `content` as its standard input, backed by a real (already
 * unlinked) 0600 file rather than a pipe: the docker client RE-OPENS
 * /dev/stdin, which fails on the socketpair node uses for piped stdio.
 */
function runWithFileStdin(dir, args, content) {
  const p = join(dir, `laqrumcode-scratch-env-${process.pid}-${randomBytes(6).toString("hex")}`);
  const fd = openSync(p, C.O_CREAT | C.O_EXCL | C.O_RDWR | (C.O_NOFOLLOW ?? 0), 0o600);
  try {
    unlinkSync(p); // no name on disk before a single byte of the credential is written
    writeSync(fd, content);
    return spawnSync("sudo", args, { encoding: "utf8", stdio: [fd, "pipe", "pipe"] });
  } finally {
    closeSync(fd);
  }
}

/**
 * Start the scratch database. The credential is handed to the docker client
 * on its standard input — never on a command line (any local user can read
 * the process list), and on disk only as an unlinked 0600 file.
 *
 * A snap-packaged docker is confined to non-hidden paths under $HOME, so if
 * the staging directory is refused the same thing is retried from $HOME
 * itself. If neither works this throws; it does not fall back to argv.
 */
export function startScratch({ name, port, dataDir, image, storePath, user, pass, stageDir }) {
  for (const [k, v] of [["user", user], ["pass", pass]]) {
    if (typeof v !== "string" || v === "" || /[\r\n]/.test(v)) throw new Error(`database ${k} is empty or contains a line break`);
  }
  const args = scratchStartArgs({ name, port, dataDir, image, storePath });
  const content = `SURREAL_USER=${user}\nSURREAL_PASS=${pass}\n`;
  let last = "";
  for (const dir of [...new Set([stageDir, homedir()])]) {
    const r = runWithFileStdin(dir, args, content);
    if (r.status === 0) return;
    last = `${r.stderr ?? ""}`.trim() || `exit ${r.status}`;
    // Only an env-file read failure is worth retrying from another directory.
    if (!/--env-file/.test(last)) break;
  }
  throw new Error(`could not start scratch database ${name}: ${last}`);
}

/** Size of a store directory the invoking user cannot read (owned by the
 *  container uid) — measured from a read-only container. */
export function storeSize(dataDir) {
  try { return run("sudo", ["docker", "run", "--rm", "-v", `${dataDir}:/s:ro`, "alpine", "du", "-sh", "/s"]).split(/\s+/)[0] || "(unavailable)"; }
  catch { return "(unavailable)"; }
}

export function removeContainer(name, { force = true } = {}) {
  run("sudo", force ? ["docker", "rm", "-f", name] : ["docker", "rm", name]);
}
export function stopContainer(name) { run("sudo", ["docker", "stop", name]); }
