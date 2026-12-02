/**
 * LAQ-SEC-018 — environment for the detached, long-lived daemon.
 *
 * The daemon is started by whichever Claude Code session happens to need it
 * first, then serves every session and project on the host for hours or days.
 * It used to be spawned with `env: process.env`, so it kept that one session's
 * whole environment for its lifetime: the session's messaging token and
 * socket, its session id, API keys and tokens exported in that shell, a
 * debugger's NODE_OPTIONS preload, git/VS Code askpass helpers. None of that
 * is the daemon's to hold, and all of it was readable from /proc/<pid>/environ
 * by anything running as the user long after the session ended.
 *
 * This is a DENY filter by NAME, not an allow-list, on purpose: the embedding
 * runtime (node-llama-cpp) depends on machine-specific variables nobody can
 * enumerate from here (CUDA_*, NVIDIA_*, VK_*, LD_LIBRARY_PATH, ROCm/Metal
 * settings, proxy and CA variables for the first-run downloads), and silently
 * dropping one of those turns a working GPU install into a CPU one. It is
 * therefore best-effort hygiene, not a boundary: a secret under a name that
 * does not look like one is still inherited, and whoever starts the daemon
 * already runs as the user. What is removed:
 *
 *   - session-scoped state: CLAUDE_CODE_*, CLAUDECODE, CLAUDE_PID,
 *     CLAUDE_EFFORT, CLAUDE_PROJECT_DIR, VSCODE_*, LAQRUMCODE_SESSION_ID and
 *     the one-launch LAQRUMCODE_ALLOW_LEGACY_TCP_DAEMON switch (neither is read
 *     by the daemon). CLAUDE_PLUGIN_ROOT / _DATA and CLAUDE_CONFIG_DIR stay;
 *   - names that look like credentials: …TOKEN, …SECRET, …PASSWORD, …PASS,
 *     …API_KEY, …ACCESS_KEY, …PRIVATE_KEY, …_KEY, …_PWD, …_PAT, …_DSN,
 *     …CREDENTIAL(S), …AUTH… (so SSH_AUTH_SOCK too), …ASKPASS, …COOKIE,
 *     …WEBHOOK…, DATABASE_URL-style connection strings, KUBECONFIG;
 *   - NODE_OPTIONS (preloads code into every node process),
 *     NODE_TLS_REJECT_UNAUTHORIZED and BASH_ENV. An operator who needs node
 *     flags on the daemon sets LAQRUMCODE_DAEMON_NODE_OPTIONS, which is passed
 *     on as NODE_OPTIONS.
 *
 * Kept regardless of shape: the daemon's own configuration (every other
 * LAQRUMCODE_* variable and every SURREAL_* one, including the database
 * credential when the operator supplies it through the environment), and
 * the registry tokens NPM_TOKEN / NODE_AUTH_TOKEN / YARN_NPM_AUTH_TOKEN and
 * npm_config_* — the first-run `npm install` must still be able to
 * authenticate to a private registry mirror.
 *
 * Deliberately NOT removed: loader variables such as LD_PRELOAD,
 * DYLD_INSERT_LIBRARIES and NODE_PATH. GPU and allocator shims legitimately
 * arrive that way, and they are no boundary — whoever sets them already runs
 * code as the user.
 *
 * hooks/scripts/hook-proxy.cjs is a standalone CommonJS script that must run
 * without dist/, so it carries its own copy of this filter;
 * test/fix-laq-sec-2026-12.test.ts asserts the two agree.
 */

const SESSION_SCOPED_RE = /^(?:CLAUDE_CODE_.*|CLAUDECODE|CLAUDE_PID|CLAUDE_EFFORT|CLAUDE_PROJECT_DIR|VSCODE_.*|LAQRUMCODE_SESSION_ID|LAQRUMCODE_DRAIN_SESSION|LAQRUMCODE_ALLOW_LEGACY_TCP_DAEMON|NODE_OPTIONS|NODE_TLS_REJECT_UNAUTHORIZED|BASH_ENV)$/i;

const CREDENTIAL_SHAPED_RE =
  /(?:(?:^|_)(?:TOKEN|SECRET|SECRETS|PASSWORD|PASSWD|PASS|PASSPHRASE|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|CREDENTIAL|CREDENTIALS|AUTH|ASKPASS|COOKIE|SESSION_KEY)(?:_|$)|(?:PASSWORD|PASSWD|PASSPHRASE|SECRET|TOKEN|APIKEY|CREDENTIALS?)$|(?:^|_)(?:KEY|PAT|DSN|SK|JWT)$|_PWD$|WEBHOOK|^(?:DATABASE|DB|REDIS|MONGO(?:DB)?|POSTGRES(?:QL)?|MYSQL|AMQP|RABBITMQ)_(?:URL|URI)$|^KUBECONFIG$)/i;

const ALWAYS_KEPT_RE = /^(?:LAQRUMCODE_.*|SURREAL_.*|NPM_TOKEN|NODE_AUTH_TOKEN|YARN_NPM_AUTH_TOKEN|npm_config_.*)$/i;

/** True when `name` must not be handed to the daemon. */
export function isDaemonEnvDenied(name: string): boolean {
  if (SESSION_SCOPED_RE.test(name)) return true;
  if (ALWAYS_KEPT_RE.test(name)) return false;
  return CREDENTIAL_SHAPED_RE.test(name);
}

/** The environment the daemon is spawned with. Pure. */
export function daemonSpawnEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined || isDaemonEnvDenied(k)) continue;
    env[k] = v;
  }
  const nodeOptions = base.LAQRUMCODE_DAEMON_NODE_OPTIONS;
  if (typeof nodeOptions === "string" && nodeOptions.trim() !== "") env.NODE_OPTIONS = nodeOptions;
  return env;
}

/**
 * NODE_* variables the unattended extractor may inherit. Everything else in
 * that namespace changes what code a node process loads or which TLS peers it
 * trusts (NODE_OPTIONS, NODE_PATH, NODE_TLS_REJECT_UNAUTHORIZED, NODE_REPL_*,
 * NODE_DEBUG…), and the extractor reads untrusted transcripts with nobody
 * approving its calls. The relay sets its own NODE_PATH (shared/node-path.ts).
 */
export const DRAIN_NODE_ENV_ALLOW: ReadonlySet<string> = new Set([
  "NODE_EXTRA_CA_CERTS",
  "NODE_USE_SYSTEM_CA",
  "NODE_ENV",
]);

/**
 * LAQRUMCODE_* switches that must not follow the daemon into the extractor:
 * each one relaxes a control, redirects where the session's data goes, or
 * names a program to run.
 */
export const DRAIN_LAQRUMCODE_ENV_DENY: ReadonlySet<string> = new Set([
  "LAQRUMCODE_ALLOW_LEGACY_TCP_DAEMON",
  "LAQRUMCODE_ALLOW_CONFIG_EDIT",
  "LAQRUMCODE_CLAUDE_BIN",
  "LAQRUMCODE_DAEMON_NODE_OPTIONS",
]);
