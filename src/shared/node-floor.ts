/**
 * The oldest Node this package supports. Must equal `engines.node` in
 * package.json (test/fix-tar-node22.test.ts asserts it).
 *
 * The plugin's MCP client and hooks are launched with the user's own `node`,
 * and `engines` is only advisory to npm, so nothing else tells a user on an
 * older Node that they are unsupported. The client and the daemon log this
 * warning once at startup, and `memory_health` reports it as a diagnostic
 * (the log lines only reach daemon.log and the MCP stderr log). It is a
 * warning, not a refusal: an older Node may
 * well still work, and refusing to start would take memory away over a
 * version number.
 */
export const MIN_NODE_VERSION = "22.12.0";

function parse(v: string): [number, number, number] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(v.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** A one-line warning when `current` is older than the floor, else null. */
export function nodeFloorWarning(current: string = process.versions.node): string | null {
  // Called on every startup path: it must never be the reason one fails.
  const cur = typeof current === "string" ? parse(current) : null;
  const min = parse(MIN_NODE_VERSION);
  if (cur === null || min === null) return null;
  for (let i = 0; i < 3; i++) {
    if (cur[i] > min[i]) return null;
    if (cur[i] < min[i]) {
      return `laqrumcode supports Node ${MIN_NODE_VERSION} or later; this is Node ${cur.join(".")}. It may still work, but it is untested and unsupported — please upgrade Node.`;
    }
  }
  return null;
}
