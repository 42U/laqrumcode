/**
 * Ingestion-time secret redaction + privacy config (GH #16).
 *
 * Distinct from the DISPLAY-time redaction in tools/introspect.ts (which masks
 * what the introspect tool shows an operator): this module strips secrets from
 * text BEFORE it is embedded and stored, so the graph never persists them in the
 * first place — and because downstream extractions (concepts/memories) derive
 * from already-redacted turn text, the redaction propagates without re-running.
 *
 * `SECRET_PATTERNS` is the single source of truth, shared with introspect.ts.
 *
 * Privacy is configured via ~/.laqrumcode/privacy.json (sibling of surreal-cred.json):
 *   {
 *     "redact_patterns": ["(?i)internal-token-[a-z0-9]{16}"],   // extra regexes (strings)
 *     "ignore_projects": ["client-x-confidential"],             // never store these projects' turns
 *     "ignore_paths":    [".env", "credentials.json", "*.pem"]  // artifact paths to skip
 *   }
 * The file is optional; absent/malformed → built-in secret patterns only.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { readFileSync, existsSync } from "node:fs";
import { log } from "./log.js";
import { errorMessage } from "./errors.js";

export const REDACTION_PLACEHOLDER = "[redacted-secret-pattern]";

/**
 * Value guard shared by the key=value style patterns below (env assignments,
 * YAML keys, CLI flags, quoted JSON keys, URL passwords, headers). It sits
 * right where the value starts (after an optional opening quote) and refuses
 * values that are obviously a reference or a placeholder rather than a
 * literal — `$VAR`, `${…}`, `$(…)`, `<…>`, `{{ … }}`, `[MASKED]`, `***`,
 * `xxx…`, `YOUR_…`, `process.env…` / `os.environ…`, `./` or `~/` paths,
 * secret-manager resource names, anything containing
 * `...` or `EXAMPLE`, a JSON-schema type name ("string") or a description
 * that starts with "required"/"optional". Rewriting those changed what a
 * stored note or a recall query meant without protecting anything (review
 * 2026-12, finding 5). Documentation words that could be a real password
 * ("changeme", "hunter2") are NOT skipped: a real-looking literal stays
 * redacted.
 *
 * Every repetition in here is bounded ({0,200}), so the guard costs O(1) per
 * candidate position and cannot make a pattern super-linear.
 *
 * `cls` is the pattern's own value class, so the "contains ... / EXAMPLE"
 * scan never looks past the value. JS has no inline case modifier, so a
 * case-insensitive pattern omits the EXAMPLE check (under /i it would also
 * skip a password that merely contains "example").
 */
function valueGuard(cls: string, caseInsensitive = false): string {
  return String.raw`(?!` + [
    String.raw`\$[A-Za-z_{(]`,
    String.raw`<`,
    String.raw`\{\{`,
    String.raw`\[[A-Za-z_ -]{1,40}\]`,
    String.raw`\*{3}`,
    String.raw`[xX]{3}`,
    String.raw`[Yy][Oo][Uu][Rr][_-]`,
    String.raw`(?:process\.env|import\.meta\.env|os\.environ|os\.getenv|System\.getenv|ENV\[)`,
    String.raw`[Pp][Ll][Aa][Cc][Ee][Hh][Oo][Ll][Dd][Ee][Rr]`,
    // A relative or home path names a key file (PRIVATE_KEY=./certs/key.pem).
    String.raw`(?:\.{1,2}|~)\/`,
    // Secret-manager references (GCP resource names, AWS ARNs) name a secret;
    // they are not one.
    String.raw`(?:projects\/[^\s/]{1,100}\/secrets\/|arn:aws:secretsmanager:)`,
    String.raw`${cls}{0,200}?(?:\.\.\.|\u2026${caseInsensitive ? "" : "|EXAMPLE"})`,
    String.raw`(?:string|number|integer|boolean|object|array|undefined|unknown|false|enabled|disabled|required|optional)(?![A-Za-z0-9_])`,
  ].join("|") + ")";
}

/** The literal value of a key=value secret: stops at whitespace, quotes,
 *  brackets, commas and semicolons, so `f('API_KEY=abc')` or `{"k": "v"}`
 *  never loses the surrounding code. */
const VALUE = String.raw`[^\s'"\x60()\[\]{}<>,;]`;
const VALUE_GUARD = valueGuard(VALUE);
const VALUE_GUARD_I = valueGuard(VALUE, true);

/** Flag-style names (USE_TOKEN, HAS_API_KEY, MAX_TOKEN, …) hold a setting,
 *  not a credential; *PUBLIC_* names (NEXT_PUBLIC_API_KEY) are shipped to
 *  the browser by design, so their value is public. */
const FLAG_NAME = String.raw`(?!(?:HAS|IS|USE|ENABLE|DISABLE|SKIP|ALLOW|REQUIRE|FORWARD|KEEP|SHOW|HIDE|NO|MAX|MIN|NUM)_|[A-Z0-9_]{0,60}PUBLIC_)`;

// Provider-anchored secret patterns: Anthropic, AWS, GitHub PAT/server-to-server,
// OpenAI (legacy + project/service-account), Slack, Stripe live/test, Google API
// keys, GitLab PATs, npm tokens, Hugging Face, JWTs. Each is anchored to its
// provider's documented prefix. OpenAI `sk-` requires a word boundary + at least
// 40 trailing alphanumerics (no internal hyphens) so benign content like
// `sk-learn-documentation-page` does not match.
//
// LINEAR TIME. Every pattern here runs on whole tool arguments, every embed()
// input and whole user turns, in the shared daemon. A pattern whose candidate
// runs can overlap and then fail is quadratic (the old JWT rule took 18 s on
// 200 KB of "eyJ-", review 2026-12 finding 2). test/redact-redos.test.ts
// times every pattern on adversarial inputs; keep every new pattern anchored
// so a failed attempt cannot rescan text a later attempt will scan again.
export const SECRET_PATTERNS: RegExp[] = [
  // At least 20 characters after the prefix: "keys look like sk-ant-api03-..."
  // in prose is not a key (real keys are ~100 characters).
  /sk-ant-[A-Za-z0-9_-]{20,}/g,
  // The AWS documentation example key id (…EXAMPLE) is left alone.
  /AKIA(?![0-9A-Z]{0,16}EXAMPLE)[0-9A-Z]{16,}/g,
  /ghp_[A-Za-z0-9]{20,}/g,
  /gho_[A-Za-z0-9]{20,}/g,
  /ghs_[A-Za-z0-9]{20,}/g,
  /github_pat_[A-Za-z0-9_]{20,}/g,
  /sk_live_[A-Za-z0-9]{20,}/g,
  /sk_test_[A-Za-z0-9]{20,}/g,
  // OpenAI project / service-account scoped keys (newer prefixed format). Must
  // come BEFORE the plain `\bsk-…` rule so the longer prefix matches first.
  /\bsk-(proj|svcacct)-[A-Za-z0-9_-]{20,}\b/g,
  /\bsk-[A-Za-z0-9]{40,}\b/g,
  /xox[baprs]-[A-Za-z0-9-]{10,}/g,
  /AIza[0-9A-Za-z_-]{20,}/g,
  // GitLab PATs are exactly 20 chars after `glpat-`; lock to 20 + tail boundary
  // so longer hyphenated identifiers don't trip it.
  /glpat-[A-Za-z0-9_-]{20}\b/g,
  /npm_[A-Za-z0-9]{36}/g,
  /hf_[A-Za-z0-9]{30,}/g,
  // JWTs. A lookbehind, not \b: with \b every "eyJ" after a "-" was a new
  // start whose segment run overlapped the previous one (quadratic). The cost
  // is missing a JWT glued to a preceding letter, digit, "_" or "-".
  // The jwt.io sample token is a well-formed JWT and stays redacted.
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  // PEM private-key blocks (RSA/EC/OPENSSH/PGP/generic). Distinctive headers →
  // near-zero false positives; non-greedy span redacts the whole key body.
  // The body may not cross another BEGIN line, so many unterminated headers
  // are each scanned only up to the next one (it was quadratic).
  /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----(?:(?!-----BEGIN )[\s\S])*?-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----/g,
  // ── Database / service credential shapes (LAQ-SEC-005) ──
  // The provider-anchored set above missed the system's OWN secrets: a session
  // that cats surreal-cred.json or prints a container env stored the daemon's
  // DB password verbatim into turn rows. Each pattern below stays anchored to
  // a credential-bearing shape, not free text:
  // HTTP Basic auth header values (base64 of user:pass).
  /\bAuthorization:\s*Basic\s+[A-Za-z0-9+/=]{8,}/gi,
  // Env-style credential assignments (SURREAL_PASS=…, DB_PASSWORD=…, X_TOKEN=…,
  // and the bare API_KEY=… / TOKEN=… / PASSWORD=…), with or without spaces
  // around `=` and with an optional opening quote. A name prefix must end in
  // "_" so BYPASS= and COMPASS= are not "PASS="; flag-style names
  // (USE_TOKEN, HAS_API_KEY, MAX_TOKEN) are skipped; references and
  // placeholders are skipped by VALUE_GUARD. Still upper-case, so prose like
  // "token=foo" stays untouched.
  new RegExp(
    String.raw`(?<![A-Za-z0-9_])${FLAG_NAME}(?:[A-Z][A-Z0-9_]*_)?` +
    String.raw`(?:PASS(?:WORD|WD|PHRASE)?|TOKEN|SECRET|(?:API|SECRET|PRIVATE|ACCESS)_?KEY)` +
    String.raw`[ \t]*=[ \t]*["']?${VALUE_GUARD}${VALUE}{6,}`,
    "g",
  ),
  // YAML / properties style: a line whose key names a credential and whose
  // whole remaining value is one word (`password: s3cr3t`, `api_key: "…"`).
  // Line-anchored and single-word, so TypeScript (`password: string;`) and
  // prose ("Token: see below") are left alone.
  new RegExp(
    String.raw`^[ \t]*(?:- )?["']?${FLAG_NAME}` +
    String.raw`(?:[A-Za-z0-9]+[_.-])*(?:password|passwd|passphrase|secret|token|api[_-]?key|access[_-]?key|private[_-]?key)` +
    String.raw`["']?[ \t]*:[ \t]+["']?${VALUE_GUARD_I}${VALUE}{6,}["']?[ \t]*$`,
    "gim",
  ),
  // URL-embedded credentials: scheme://user:password@host
  // (scheme length bounded: an unbounded `[a-z0-9+.-]*` made this quadratic on
  // inputs like "a.a.a.…" — 12 s on a 160 KB prompt, in the shared daemon.)
  // A password that is a reference or placeholder (`$TOKEN`, `${PASSWORD}`,
  // `<password>`) is left alone; a literal one (even "user:password") is not.
  new RegExp(String.raw`\b[a-z][a-z0-9+.-]{0,31}:\/\/[^/\s:@]+:${valueGuard("[^@\\s/]", true)}[^@\s/]{4,}@`, "gi"),
  // Bearer tokens in an Authorization header.
  /\bAuthorization:\s*Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  // API-key headers (x-api-key: …, api-key: …, x-auth-token: …). Real keys
  // are long, so a value under 16 characters is prose ("x-api-key: header").
  new RegExp(String.raw`\b(?:x-)?(?:api-key|auth-token|access-token)[ \t]*:[ \t]*["']?${VALUE_GUARD_I}[A-Za-z0-9._~+/=-]{16,}`, "gi"),
  // CLI credential flags: --pass X / --password=X / --token X (the system's
  // own `surreal start --pass …` among them).
  // The value must contain a digit, capital or symbol, so prose such as
  // "use the --password flag" is left alone (an all-lowercase password is the
  // accepted miss). A quoted value is checked after its quote, so
  // `--pass "$SURREAL_PASS"` is a reference, not a secret.
  new RegExp(
    String.raw`--(?:pass(?:word)?|token|secret|api-?key)(?:=|[ \t]+)["']?${VALUE_GUARD}` +
    String.raw`(?=${VALUE}{0,200}?[0-9A-Z!@#%^&+=\/_])${VALUE}{6,}`,
    "g",
  ),
  // AWS secret keys in either spelling, with or without spaces around `=`.
  new RegExp(String.raw`\baws_secret_access_key[ \t]*[=:][ \t]*["']?${VALUE_GUARD_I}${VALUE}{16,}`, "gi"),
  // Azure storage / service-bus connection-string keys.
  /\b(?:Account|SharedAccess)Key=[A-Za-z0-9+/]{40,}={0,2}/g,
  // Twilio API key SIDs.
  /\bSK[0-9a-f]{32}\b/g,
  // More provider-anchored tokens.
  /\bgh[ur]_[A-Za-z0-9]{20,}/g,
  /\brk_(?:live|test)_[A-Za-z0-9]{20,}/g,
  /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g,
  /\bya29\.[A-Za-z0-9_-]{20,}/g,
  /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/]{20,}/g,
  // Quoted JSON credential values: "pass"/"password"/"token"/"secret": "…".
  // Schema and documentation values ({"token": "string"},
  // {"api_key": "YOUR_API_KEY"}, "required, min 12 chars") are skipped by
  // VALUE_GUARD.
  new RegExp(String.raw`"(?:pass|password|token|secret|api_key|apikey)"\s*:\s*"${valueGuard('[^"\\s]', true)}[^"]{6,}"`, "gi"),
];

export interface PrivacyConfig {
  /** Built-in SECRET_PATTERNS plus any compiled user `redact_patterns`. */
  redactPatterns: RegExp[];
  /** Artifact path fragments to skip (matched as substrings). */
  ignorePaths: string[];
  /** Project ids/names whose turns must never be stored. */
  ignoreProjects: string[];
}

let cached: PrivacyConfig | null = null;

export function privacyConfigPath(): string {
  return join(homedir(), ".laqrumcode", "privacy.json");
}

/** Pure parse of a privacy.json object into a PrivacyConfig (built-ins + user
 *  rules). Never throws: non-objects yield defaults; an invalid individual
 *  pattern is logged and skipped. Extracted from loadPrivacyConfig so it is
 *  unit-testable without filesystem IO. */
export function parsePrivacyConfig(raw: unknown): PrivacyConfig {
  const cfg: PrivacyConfig = { redactPatterns: [...SECRET_PATTERNS], ignorePaths: [], ignoreProjects: [] };
  if (!raw || typeof raw !== "object") return cfg;
  const r = raw as Record<string, unknown>;
  if (Array.isArray(r.redact_patterns)) {
    for (const p of r.redact_patterns) {
      if (typeof p !== "string" || p.length === 0) continue;
      // JS regex has no inline (?i) flag; honor a leading "(?i)" by stripping it
      // and compiling case-insensitive (matches the #16 config example).
      const ci = p.startsWith("(?i)");
      const body = ci ? p.slice(4) : p;
      try {
        cfg.redactPatterns.push(new RegExp(body, ci ? "gi" : "g"));
      } catch (e) {
        log.warn(`[privacy] ignoring invalid redact_pattern ${JSON.stringify(p)}: ${errorMessage(e)}`);
      }
    }
  }
  if (Array.isArray(r.ignore_paths)) {
    cfg.ignorePaths = r.ignore_paths.filter((x): x is string => typeof x === "string");
  }
  if (Array.isArray(r.ignore_projects)) {
    cfg.ignoreProjects = r.ignore_projects.filter((x): x is string => typeof x === "string");
  }
  return cfg;
}

/** Load + cache ~/.laqrumcode/privacy.json. NEVER throws: a missing or malformed
 *  file yields safe built-in defaults (secret patterns only). */
export function loadPrivacyConfig(force = false): PrivacyConfig {
  if (cached && !force) return cached;
  let cfg: PrivacyConfig = { redactPatterns: [...SECRET_PATTERNS], ignorePaths: [], ignoreProjects: [] };
  const path = privacyConfigPath();
  if (existsSync(path)) {
    try {
      cfg = parsePrivacyConfig(JSON.parse(readFileSync(path, "utf-8")));
    } catch (e) {
      log.warn(`[privacy] failed to parse ${path} (${errorMessage(e)}) — using built-in secret patterns only`);
    }
  }
  cached = cfg;
  return cfg;
}

/** Strip secret-looking substrings. Pure (does not mutate input). Safe to call
 *  with the shared global regexes: `.replace` resets lastIndex, but we reset
 *  defensively in case a pattern is ever used with `.test` elsewhere. */
export function redactSecrets(text: string, patterns: RegExp[] = SECRET_PATTERNS): string {
  if (!text) return text;
  let out = text;
  for (const pat of patterns) {
    pat.lastIndex = 0;
    out = out.replace(pat, REDACTION_PLACEHOLDER);
  }
  return out;
}

/** Does any string leaf change under redaction? Cheap pre-check for callers
 *  that want to log when a redaction actually fired. */
export function containsSecret(text: string, patterns: RegExp[] = SECRET_PATTERNS): boolean {
  return !!text && redactSecrets(text, patterns) !== text;
}

/** Should this project's content be skipped entirely (never stored)?
 *
 *  An `ignore_projects` entry matches the project's NAME (the session's
 *  directory name), its full working directory, or its record id — exactly, or
 *  as a whole path segment. The previous check compared entries only against
 *  the record id (`project:<random>`), which never contains the name, so a
 *  documented entry like "client-x-confidential" matched nothing and the
 *  project was stored anyway; and it used substring matching, so a short entry
 *  could match every id. */
export function isIgnoredProject(
  project: string | undefined | { id?: string; name?: string; cwd?: string },
  cfg: PrivacyConfig,
): boolean {
  if (!project || cfg.ignoreProjects.length === 0) return false;
  const p = typeof project === "string" ? { id: project } : project;
  const segments = (p.cwd ?? "").split(/[\\/]+/).filter(Boolean);
  const name = p.name ?? segments[segments.length - 1];
  return cfg.ignoreProjects.some((entry) => {
    if (!entry) return false;
    if (/[\\/]/.test(entry)) {
      // A path entry covers that directory and everything under it.
      const norm = (x: string) => x.replace(/[\\/]+/g, "/").replace(/\/+$/, "");
      const e = norm(entry);
      const c = norm(p.cwd ?? "");
      return e.length > 0 && (c === e || c.startsWith(e + "/"));
    }
    return entry === p.id || entry === name || segments.includes(entry);
  });
}

/** Does an artifact path match an ignore_paths fragment? */
export function isIgnoredPath(path: string | undefined, cfg: PrivacyConfig): boolean {
  if (!path) return false;
  return cfg.ignorePaths.some((frag) => frag.length > 0 && path.includes(frag.replace(/^\*+/, "")));
}

/** Test-only: clear the module cache so a freshly-written privacy.json is read. */
export function _resetPrivacyCache(): void {
  cached = null;
}
