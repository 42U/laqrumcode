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
export declare const MIN_NODE_VERSION = "22.12.0";
/** A one-line warning when `current` is older than the floor, else null. */
export declare function nodeFloorWarning(current?: string): string | null;
