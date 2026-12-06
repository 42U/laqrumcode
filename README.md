<div align="center">

# LaqrumCode

![LaqrumCode](laqrumcodeLogoV4.png)

[![VoidOrigin](https://img.shields.io/badge/VOIDORIGIN-voidorigin.com-0a0a0a?style=for-the-badge&logo=data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCIgZmlsbD0ibm9uZSI+PGNpcmNsZSBjeD0iMTIiIGN5PSIxMiIgcj0iMTAiIHN0cm9rZT0iI2ZmNmIzNSIgc3Ryb2tlLXdpZHRoPSIyIi8+PGNpcmNsZSBjeD0iMTIiIGN5PSIxMiIgcj0iNCIgZmlsbD0iI2ZmNmIzNSIvPjwvc3ZnPg==&logoColor=ff6b35&labelColor=0a0a0a)](https://voidorigin.com)

[![Version](https://img.shields.io/badge/v0.9.3-stable-22c55e?style=for-the-badge)](https://github.com/42U/laqrumcode)
[![GitHub Stars](https://img.shields.io/github/stars/42U/laqrumcode?style=for-the-badge&logo=github&color=gold)](https://github.com/42U/laqrumcode)
[![License: MIT](https://img.shields.io/github/license/42U/laqrumcode?style=for-the-badge&logo=opensourceinitiative&color=blue)](https://opensource.org/licenses/MIT)
[![Node.js](https://img.shields.io/badge/Node.js-22.12+-339933?style=for-the-badge&logo=node.js&logoColor=white)](https://nodejs.org)
[![SurrealDB](https://img.shields.io/badge/SurrealDB-3.1-ff00a0?style=for-the-badge&logo=surrealdb&logoColor=white)](https://surrealdb.com)
[![Tests](https://img.shields.io/badge/Tests-2685_passing-brightgreen?style=for-the-badge&logo=vitest&logoColor=white)](https://vitest.dev)

**Graph-backed permanent memory for [Claude Code](https://claude.ai/claude-code).**

[Quick start](#quick-start) | [Architecture](#architecture) | [Configuration](#configuration) | [Troubleshooting](#troubleshooting) | [Development](#development)

</div>

---

## What it does

LaqrumCode gives Claude Code a persistent, queryable memory that grows with every session. It extracts concepts, causal chains, corrections, preferences, decisions, and skills from conversations automatically — then retrieves them with a multi-stage pipeline (BGE-M3 vectors → learned ACAN scoring → cross-encoder reranking, 98.2% R@5) backed by a SurrealDB graph running locally. After enough sessions, the agent earns an emergent identity (soul graduation) grounded in its actual working history.

| Capability | Stock Claude Code | With LaqrumCode |
|---|---|---|
| **Memory** | File-based, per-project, manual | Graph DB, cross-session, automatic |
| **Context window** | Sliding, lost on `/clear` or session end | Retrieval-augmented from prior turns and concepts |
| **Knowledge extraction** | None | Concepts, causal chains, monologues, corrections, preferences, artifacts, decisions, skills, reflections |
| **Procedural memory** | None | Skills mined from successful workflows, surfaced when preconditions match |
| **Retrieval quality** | None (no memory to retrieve) | Vector search → ACAN reranker → cross-encoder rerank → graph expansion (98.2% R@5 on LongMemEval) |
| **Identity** | Stateless on every turn | Earned soul after a graduation gate (volume + quality thresholds) |

## Quick start

Install the plugin, set up the system prompt, and open a session. The daemon provisions SurrealDB, the embedding model, and everything else on first run.

### Prerequisites

| Tool | When required |
|---|---|
| **git** | Always (Claude Code uses it to clone the marketplace repo) |
| **Node.js >= 22.12 + npm** | Always, for the plugin as installed from the marketplace: its MCP client, hooks and daemon are started with your own `node`. Only the standalone SEA binaries bundle their own Node. |

Quick installs (check `node --version` afterwards; some distro packages are older than 22.12):

- **macOS**: `brew install node git`
- **Windows (PowerShell, elevated)**: `winget install OpenJS.NodeJS.LTS Git.Git` then **restart your terminal AND Claude Code** so the new PATH is picked up.
- **Linux**: distro package manager (`apt install nodejs npm git`) or [nvm](https://github.com/nvm-sh/nvm).

### 1. Install the plugin

**CLI:**

```
/plugin marketplace add 42U/laqrumcode
/plugin install laqrumcode@laqrumcode-marketplace
```

<details>
<summary><strong>VS Code / Cursor / JetBrains</strong></summary>

The plugin system is shared across CLI and IDE extensions. Open a Claude Code session in your IDE, then:

1. Type `/plugins` and press Enter (shows **Manage Plugins**)
2. Go to the **Marketplaces** tab
3. Type `42u/laqrumcode` in the input field and click **Add**

   ![Add the laqrumcode marketplace](docs/vscode-marketplace-add.png)

4. Switch to the **Plugins** tab
5. Toggle **laqrumcode@laqrumcode-marketplace** on

   ![Enable the laqrumcode plugin](docs/vscode-plugin-enable.png)

</details>

### 2. Set up prompts (before launching Claude Code)

LaqrumCode ships two template files that teach Claude how to use the memory graph. **Set both up before your first session.**

```bash
# Find the plugin cache (installed by step 1)
LAQRUMCODE_DIR=$(ls -d ~/.claude/plugins/cache/laqrumcode-marketplace/laqrumcode/* 2>/dev/null | head -1)

# Copy the system prompt (appended every session via CLI flag)
cp "$LAQRUMCODE_DIR/templates/laqrumcode.txt" ~/.laqrumcode-prompt.txt

# Copy the global CLAUDE.md (loaded automatically by Claude Code in every project)
cp "$LAQRUMCODE_DIR/templates/CLAUDE.md" ~/.claude/CLAUDE.md
```

Then add a shell alias so every session uses the system prompt automatically:

**bash:**
```bash
echo 'alias claude="claude --append-system-prompt-file ~/.laqrumcode-prompt.txt"' >> ~/.bashrc
source ~/.bashrc
```

**zsh:**
```bash
echo 'alias claude="claude --append-system-prompt-file ~/.laqrumcode-prompt.txt"' >> ~/.zshrc
source ~/.zshrc
```

> **VS Code / IDE users**: The `--append-system-prompt-file` flag is CLI-only. IDE sessions still get the global `~/.claude/CLAUDE.md` automatically, which covers the core rules. For full prompt coverage, paste the contents of `laqrumcode.txt` into your IDE's system prompt settings.

> **Existing `~/.claude/CLAUDE.md`**: If you already have a global CLAUDE.md, append the laqrumcode template rather than overwriting: `cat "$LAQRUMCODE_DIR/templates/CLAUDE.md" >> ~/.claude/CLAUDE.md`

### 3. First session

```bash
claude
```

On first run the daemon provisions everything it needs (one-time, ~2-3 minutes):

- Downloads the SurrealDB binary for your platform
- Downloads the BGE-M3 GGUF embedding model (~420MB)
- Spawns a managed SurrealDB process at `~/.laqrumcode/data/`

Subsequent sessions start in seconds.

### 4. Migrate existing memory files (one-time)

If you have existing `.md` memory files from Claude Code's built-in memory system (`~/.claude/projects/*/memory/*.md`), migrate them into the graph on your first session:

1. Wait for the laqrumcode healthcheck to be green (the daemon will report status at session start)
2. Ask Claude to ingest the old files:
   > "Ingest all my old memory .md files from `~/.claude/projects/*/memory/` into knowledge gems, then archive the originals."
3. Claude will use `create_knowledge_gems` to import each file, then move the originals to an archive directory
4. A single `MEMORY.md` will be left behind pointing to the graph:

```markdown
# MEMORY POINTS AT LAQRUMCODE

This file-based memory system is deprecated. Memory lives in the laqrumcode
graph database at ~/.laqrumcode/data/ (SurrealDB).

Use laqrumcode MCP tools for memory operations:
- `recall` — search the graph
- `record_finding` — save a decision / preference / correction / fact
- `core_memory` — manage always-loaded directives
- `introspect` — DB health and diagnostics

Do not write new .md files in this directory.
```

After migration, all future memory operations go through the graph — no more scattered `.md` files.

### Updating

```
/plugin marketplace update laqrumcode-marketplace
/plugin update laqrumcode@laqrumcode-marketplace
```

No auto-update. Once you update, the next session picks up the new code automatically. No manual restart needed.

### Bring-your-own-SurrealDB (advanced)

If you already run SurrealDB, set `SURREAL_URL` and the bootstrap skips the managed child:

```bash
export SURREAL_URL="ws://localhost:8000/rpc"
export SURREAL_USER=my_editor_user
export SURREAL_PASS=my_strong_password
```

LaqrumCode also auto-detects an existing SurrealDB on `8000`, `8042`, or the managed port at startup.

**Credentials.** When `SURREAL_USER`/`SURREAL_PASS` are set, they are used verbatim. When they are NOT set, external targets are tried with the managed per-user credential (`~/.laqrumcode/surreal-cred.json`) first, then the legacy `root:root` default as a last resort — so a hardened instance keeps working without configuration. To harden an instance that still accepts `root:root`:

```bash
node scripts/provision-scoped-users.mjs   # defines a non-root EDITOR user matching surreal-cred.json
node scripts/rotate-root-cred.mjs         # rotates root to a strong secret → ~/.laqrumcode/surreal-admin-cred.json (0600)
```

The daemon then authenticates as the scoped EDITOR user (full data + schema DDL, no user management); the rotated OWNER credential is for administration only. The maintenance scripts (`backup-*`, `restore-*`, `migrate-*`, …) resolve credentials the same way: env first, then `surreal-cred.json`, then the legacy default.

### Platform support

The plugin runs on your own Node (22.12 or later) on every platform. Standalone SEA binaries, which bundle Node, are also published on the GitHub release for some platforms.

| Platform | Plugin (needs Node 22.12+) | Standalone SEA binary on the release |
|---|---|---|
| linux-x64 | yes | yes |
| linux-arm64 | yes | yes |
| macOS-arm64 | yes | yes |
| macOS-x64 | yes | no |
| win32-x64 | yes | yes |
| Other | yes | no |

If you hit issues, please file at https://github.com/42U/laqrumcode/issues.

## Architecture

LaqrumCode runs as **two cooperating processes**:

```
                    +--------------------------------------------+
                    |  laqrumcode-daemon (long-lived, 1 per host)  |
                    |  +--------------------------------------+  |
                    |  | SurrealStore (graph DB connection)   |  |
                    |  | EmbeddingService (BGE-M3 in RAM)     |  |
                    |  | ACAN weights + retrain loop          |  |
                    |  | Tool + hook handlers                 |  |
                    |  | Auto-drain scheduler                 |  |
                    |  +--------------------------------------+  |
                    |                       ^                    |
                    |           Unix socket | JSON-RPC 2.0       |
                    |     ~/.laqrumcode-daemon.sock                |
                    +--------------------+-+--------------------+
                                         |
              +--------------------------+-------------------------+
              |                          |                          |
   +----------+----------+    +----------+----------+    +----------+----------+
   |  laqrumcode-mcp #1    |    |  laqrumcode-mcp #2    |    |  headless drainer   |
   |  (Claude Code A)    |    |  (Claude Code B)    |    |  (auto-drain spawn) |
   +---------------------+    +---------------------+    +---------------------+
```

- **laqrumcode-daemon**: Long-lived background process owning the SurrealDB connection, BGE-M3 embedding model, BGE-reranker-v2-m3 cross-encoder, ACAN weights, all tool/hook handlers, and the auto-drain scheduler. Survives plugin updates, MCP restarts, and Claude Code crashes.
- **laqrumcode-mcp**: Thin per-session client. Forwards MCP RPC to the daemon over local IPC. Plugin updates only restart this; the daemon keeps running.

**ACAN** (Attentive Cross-Attention Network) is a learned scoring model that replaces the fixed WMR (Weighted Memory Relevance) heuristic once enough retrieval-outcome data accumulates. It trains on query-memory pairs labeled by actual utilization — whether the retrieved item was referenced, cited, or acted on. Training runs in a worker thread; weights are hot-reloaded across concurrent sessions via a shared JSON file. Before ACAN activates, WMR provides a solid baseline using seven weighted signals: cosine similarity (largest weight), recency, importance, access count, neighbor bonus, proven utility, and reflection boost.

**BGE-reranker-v2-m3** is a cross-encoder that rescores the top candidates pairwise against the query after the initial vector + ACAN pass. The two-stage retrieve-then-rerank pipeline is modeled on the design validated at 98.2% R@5 on LongMemEval in the upstream laqrumclaw project; the eval harness for this number ships separately and is not bundled in this repo.

Multiple Claude Code sessions share one daemon: one BGE-M3 in RAM instead of N copies, one SurrealDB connection pool.

### Lifecycle

- **Spawn**: The first mcp-client to find a missing daemon socket forks one (detached, PID-file-locked so concurrent sessions don't race).
- **Idle reap**: When no client has been attached for its idle timeout (60 s by default, 300 s on the constrained tier; `LAQRUMCODE_DAEMON_IDLE_TIMEOUT_MS`), the daemon exits to free RAM. Hook calls do not keep it running. The next client, or the next hook that finds no daemon, starts a fresh one.
- **Supersede on update**: When a newer version connects, the old daemon shuts down after all current sessions close. No active work is interrupted.
- **Auto-drain**: When `pending_work` exceeds threshold, the daemon shells out to `claude --agent laqrumcode:memory-extractor-lite` (default; set `LAQRUMCODE_AUTO_DRAIN_MODEL=opus` for the heavier `memory-extractor` variant) as a headless subprocess — **one fresh process per work item**, so one stored transcript can never steer the extraction of another.
  - **Large items arrive in segments.** The extractor has no file tools, and Claude Code shows an MCP tool result inline only up to a limit (measured on CLI 2.1.333: 48,000 characters inline, 60,000 saved to a file — which the extractor cannot open). So a `fetch_pending_work` result is at most 36,000 characters (`LAQRUMCODE_FETCH_SEGMENT_CHARS`, 8,000–44,000). A larger item says "segment 1 of N"; the extractor calls `fetch_pending_work` with `{"segment": 2}` … `{"segment": N}` to get the rest of the same item (nothing new is claimed or charged), concatenates the slices, and only then commits.

## Security & privacy

LaqrumCode stores byte-faithful session history, so it is built local-first with an explicit multi-user-host threat model. Full-repo security/privacy audits (2026-08-16, 2026-11-30) drive the current posture:

- **No network exposure.** Every listener binds `127.0.0.1` (or a 0600 unix socket); loopback surfaces additionally reject non-loopback `Host` headers (DNS-rebinding defense). UI/daemon/DB ports are UID-offset to avoid cross-user collisions, and discovery refuses to attach to another OS user's graph.
- **Authentication.** 192-bit random tokens, constant-time comparison, 0600 token files. On every loopback **TCP** surface (daemon IPC on Windows / `LAQRUMCODE_DAEMON_TRANSPORT=tcp` / a socket path too long for a Unix socket, the hook API's TCP fallback, the web-UI launcher) authentication is **mutual and proof-based**: each side proves it holds the token with an HMAC over fresh nonces, so the token — and, for hooks and tools, the payload — is never sent to a process that merely happens to be listening on the port, and no answer is accepted from one. The web UI signs in via a **single-use 60-second mint nonce** (`node scripts/open-ui.mjs`); the browser session is not a cookie (cookies are shared across every port on `127.0.0.1`) but a short-lived id kept in the page's origin-scoped `sessionStorage`. Unix sockets are created inside a private directory and renamed into place, so they are not connectable by another user even while being created (where the private directory cannot be used, as for a path that leaves no room for its name, the socket falls back to bind-then-chmod; a path too long for a Unix socket at all is never bound, and that surface uses TCP).
- **Background extraction is least-privilege.** The auto-drain subprocess reads stored transcripts (untrusted text) with no human approving its tool calls, so it is launched with an allowlisted surface of exactly two tools — `fetch_pending_work` and `commit_work_results` — with no built-in tools, no other MCP servers and no skills (as measured on Claude Code 2.1.333), and the relay itself refuses any other laqrumcode tool. Each process handles exactly one work item: the daemon binds the process's session to that item, serves it only that item (charged once; an item too large for one tool result is served in segments of that same item, see below), refuses a commit for any other item, and refuses every tool to a session claiming to be an extractor that the daemon did not launch. What it extracts still becomes memory — concepts, skills, reflections, and through soul graduation the soul entries that load with your directives — so a transcript can still influence future context through the extraction itself. Stored text has structural tags stripped and Claude Code frame tags defanged before it re-enters context.
- **Database credentials.** The daemon runs as a scoped non-root EDITOR user (no user management). `scripts/provision-scoped-users.mjs` + `scripts/rotate-root-cred.mjs` harden an instance off the legacy `root:root` default; the credential chain (env → managed cred file → legacy last resort) keeps every script and the daemon working before and after.
- **Files at rest.** Credentials, tokens, sockets, handoff files, `daemon.log`/`auto-drain.log`/`auto-drain.stderr.log`, and backup dumps are all owner-only (0600/0700). Backups default into a 0700 directory.
- **Redaction before storage.** Secret-shaped text is replaced with `[redacted-secret-pattern]` before it is embedded or stored, on every write path:
  - **What is matched:** provider keys and tokens (Anthropic, OpenAI, AWS access keys and `aws_secret_access_key`, GitHub, GitLab, Slack incl. webhook URLs, Stripe, Google, SendGrid, npm, Hugging Face, Azure `AccountKey=`, Twilio `SK…`), JWTs, PEM private-key blocks, and credential shapes: Basic/Bearer `Authorization` headers, `x-api-key:`-style headers, env assignments such as `API_KEY=…`, `TOKEN = …`, `DB_PASSWORD=…` (upper-case names, value of 6+ characters), YAML/properties lines such as `password: …`, `user:pass@` URLs, `--password`/`--token` CLI flags, and JSON `"pass"`/`"password"`/`"token"`/`"secret"`/`"api_key"` values. Values that are references or placeholders are left alone (`$VAR`, `${…}`, `$(…)`, `<…>`, `{{ … }}`, `[MASKED]`, `***`, `xxx…`, `YOUR_…`, `process.env…`, `os.environ…`, anything with `...` or `EXAMPLE`, JSON-schema type names), as are flag-style and public names (`USE_TOKEN=`, `HAS_API_KEY=`, `MAX_TOKEN=`, `NEXT_PUBLIC_API_KEY=`); a real-looking literal is redacted even if it is a documentation word (`changeme123`, `hunter2`). Add your own patterns, ignored projects and ignored paths in `~/.laqrumcode/privacy.json`.
  - **Measured accuracy** (test fixtures with asserted thresholds, `test/redaction-corpus.test.ts`): on 190 realistic non-secret strings (code, config, docs, ids, URLs, placeholders) 19 are changed (10.0%; 25.3% before the 2026-12 review), mostly literal credentials such as `admin:admin@` or `SURREAL_PASS=hunter2` that are redacted on purpose; 34 of 36 fake secrets are caught (29 before). Every pattern is linear-time (tested on adversarial input up to 200 KB), and a tool call's arguments are capped at 1 MB.
  - **Where:** conversation turns at ingestion; the arguments of every MCP tool that writes (`record_finding`, `create_knowledge_gems`, `core_memory`, `supersede`, `link_hierarchy`, `record_retrieval_feedback`, `create_skill`, `update_skill`, and the extractor's `commit_work_results`), redacted whole before the tool runs; every internal write (`commitKnowledge`, the store's create/update methods, skills, the soul document, workspace migration); and every embedding computation, so no vector — including a cached one — is computed from a matched secret. A tool result ends with `redactions: N in "<argument>"` when something was replaced, and a `recall`/`cluster_scan`/`what_is_missing` result says when its query's embedding was computed from redacted text. There is no per-call way to switch this off.
  - **Identifiers are never rewritten.** Only string values are redacted — never object keys, and never the identifier arguments of a write tool (record/work/memory ids, enum values, skill names, artifact paths, gem names; the list is `WRITE_TOOL_IDENTIFIER_FIELDS` in `src/shared/tool-defs.ts`). A secret-shaped identifier or key makes the whole call fail with a message naming the argument, so nothing is silently renamed; internal writes refuse a secret-shaped skill name or artifact path the same way. An extractor's `commit_work_results` result given as a string is parsed by the same function the commit uses (bare JSON, a code fence, or JSON inside prose), so its skill names and artifact paths are checked however the JSON was wrapped; a string with no JSON in it is redacted as plain text, and nothing in it is committed.
  - **Already stored data:** an opt-in one-time maintenance job (`redactStoredSecrets_v1`, enabled by starting the daemon with `LAQRUMCODE_REDACT_STORED=1`; preview first with the read-only `node scripts/preview-stored-redaction.mjs`) rewrites matching rows stored before this existed (memories, concepts, directives, skills, monologue, reflections, artifacts, turns, the soul) and clears their vectors for re-embedding; it records counts only. A row it cannot rewrite (after 3 attempts) or whose identifier holds a secret is left as is and listed by table and id, and the job completes as `partial` (a `memory_health` warning). `scripts/scrub-stored-secrets.mjs` (stdin-fed, receipt-printing) removes specific known literals that no pattern matches.
  - **Deliberately not redacted** (these shapes are skipped so that notes, code and config about secrets keep their meaning; the cost is that a real secret written in one of them is stored): a value that starts with `$` and a letter, `{` or `(` (`$VAR`, `${…}`, `$(…)` — so a literal password that happens to start with `$` and a letter, in `DB_PASSWORD=$…` or `postgres://u:$…@`, is missed); a value containing `...` (or `…`) or, in the case-sensitive patterns, `EXAMPLE`; a value starting with `xxx`, `***`, `<`, `{{`, `[WORD]`, `YOUR_`/`your-`, `placeholder`, `./`, `../` or `~/`, `process.env`/`os.environ`-style lookups, or a secret-manager name; a value that starts with one of the words `string`, `number`, `integer`, `boolean`, `object`, `array`, `undefined`, `unknown`, `false`, `enabled`, `disabled`, `required`, `optional` followed by a non-word character (so `false-…` or `required-…` is skipped); assignments whose name starts with `HAS_`, `IS_`, `USE_`, `ENABLE_`, `DISABLE_`, `SKIP_`, `ALLOW_`, `REQUIRE_`, `FORWARD_`, `KEEP_`, `SHOW_`, `HIDE_`, `NO_`, `MAX_`, `MIN_` or `NUM_`, or contains `PUBLIC_` (setting flags and browser-public keys); lower-case env names (`db_password=…`); a JWT glued to a preceding letter, digit, `_` or `-` (the price of a linear-time JWT pattern). Provider-prefixed keys (`sk-ant-…`, `ghp_…`, `AKIA…` and the rest above) are caught wherever they appear. The realistic misses are `PUBLIC_`-named keys that are not actually public and `$`-leading literal passwords.
  - **What is not covered:** redaction is pattern-based. A free-form password or passphrase with no recognisable shape (for example `hunter2` typed in prose, or an all-lower-case value after `--password`) is not caught, and look-alike or full-width Unicode can evade a pattern (soul text is the exception: it is NFKC-normalised before it is redacted). Some benign text is redacted too (for example `PASSWORD=changeme` in documentation). Do not paste secrets into a session you want remembered; list such projects in `ignore_projects`.
- **Supply chain.** SurrealDB binaries and models are sha256-pinned per platform and verified in-stream; `npm audit --omit=dev` currently reports open advisories in the production tree (13 as of 2026-12-01, most through the embedding runtime); see the changelog's Unreleased notes.

## Auto-drain & costs

Memory extraction (causal chains, concepts, skills, etc.) needs an LLM. The daemon **shells out to your already-authenticated `claude` CLI** to process the queue. This runs under your existing Claude Code authentication and **counts toward your normal usage**. Each `claude` launch processes **exactly one** queued item; a sweep (batch) launches up to `LAQRUMCODE_AUTO_DRAIN_ITEMS_PER_RUN` of them one after another and stops at the first one that fails fast.

**Cadence** (default tier; constrained-resource tier is 15 min between sweeps — see `src/engine/resource-tier.ts:43,53,63`):
- On daemon startup
- Every 5 minutes while the daemon is alive (15 min on constrained tier)
- Once after each session ends (debounced)

**Cost gating**:
- `LAQRUMCODE_AUTO_DRAIN_THRESHOLD` (default 5): below this queue size, the scheduler is a no-op
- `LAQRUMCODE_AUTO_DRAIN_MAX_DAILY` (default 200): extractor launches per UTC day. One launch = one work item, so this is **items per day** (it used to count multi-item spawns, with a default of 50). `0` = unlimited
- `LAQRUMCODE_AUTO_DRAIN_ITEMS_PER_RUN` (default 10, 1–100): items per sweep
- `LAQRUMCODE_AUTO_DRAIN_ITEM_TIMEOUT_MS` (default 600000 = 10 min, 1–30 min): hard runtime cap per launch; at the cap the whole process tree is terminated (SIGTERM, SIGKILL 30 s later; `taskkill /T /F` on Windows) and the run counts as a failure for the backoff
- Failure backoff: three consecutive failures pause draining for 30 min, doubling up to 6 h. A failure is a run that ends without a commit and is fast, hits the runtime cap, is the second non-commit in a row, or exits non-zero / reports an API or network error on the CLI's stderr (whatever its runtime). The extractor's stdout (`auto-drain.log`) and stderr (`auto-drain.stderr.log`) are separate files, and only the exit code and stderr count as evidence: text the model prints can never earn a refund or change the backoff
- Refunds: when a run fails that way, the attempt its item was charged is given back — but at most twice per item (`refunds` on the row), and not when the previous launch already failed on the same item. So a short outage parks nothing, while an item that itself makes the CLI fail (a payload the API rejects every time) is parked after at most 5 failed launches instead of blocking the queue. A long outage does park the item at the head of the queue: in a simulated week of quota errors over a 20-item queue, 8 items were parked (about one a day once the backoff is at 6 h); requeue them with `unpark-work.mjs`
- Retry bound: an item handed to an extractor 3 times without a commit (crash, refusal, timeout) is **parked** — kept, never retried on its own, and reported by `memory_health` and `introspect status`. Within one attempt an extractor may correct a malformed result twice (the third reject fails the item); every new attempt starts with that budget again. List, requeue (attempts, refunds and rejects reset) or dismiss parked items with `node scripts/unpark-work.mjs` (operator-only; dry run unless `--commit`)
- PID-file lock prevents overlapping sweeps
- `LAQRUMCODE_AUTO_DRAIN=0` disables the scheduler entirely

When auto-drain is disabled (or no `claude` binary is found), the session hooks instead ask the conversation's own model to process the queue — one `memory-extractor` subagent per item. While auto-drain is running they say nothing about pending work.

To disable: `export LAQRUMCODE_AUTO_DRAIN=0` in your shell config.

## Commands & tools

LaqrumCode exposes **slash commands** (you type) and **MCP tools** (the assistant calls them).

| Slash command | What it does |
|---|---|
| `/recall [query]` | Search past knowledge across concepts, memories, turns, artifacts, and skills |
| `/core-memory [action]` | List, get (full text), add, update, or deactivate always-loaded directives |
| `/introspect [action]` | Database diagnostics: `status`, `count`, `verify`, `query`, `migrate` |
| `/laqrumcode-status` | One-shot health dashboard (counts, embedding coverage, graduation progress) |

The assistant also has access to MCP tools it calls autonomously: `recall`, `core_memory`, `introspect`, `memory_health`, `record_finding`, `supersede`, `restore_superseded`, `record_retrieval_feedback`, `link_hierarchy`, `what_is_missing`, `cluster_scan`, `create_knowledge_gems`, `fetch_pending_work`, `commit_work_results`, `create_skill`, `update_skill`, and `get_skill_body`.

`supersede` demotes a stale memory or concept, named by record id (`recall` and the injected context print ids); `restore_superseded` undoes it. To review what versions before 0.9.2 demoted, run `node scripts/audit-supersedes.mjs` (read-only; see the script header for the guarded bulk restore).

## Configuration

All env vars are optional with sensible defaults.

### SurrealDB connection

| Variable | Default | Description |
|----------|---------|-------------|
| `SURREAL_URL` | `ws://localhost:8000/rpc` | SurrealDB WebSocket URL. Bootstrap auto-detects `8000`, `8042`, then the managed port. |
| `SURREAL_USER` | (chain) | SurrealDB username. Unset → managed cred file (`~/.laqrumcode/surreal-cred.json`) first, legacy `root` last |
| `SURREAL_PASS` | (chain) | SurrealDB password. Unset → managed cred file first, legacy `root` last |
| `SURREAL_NS` | `laqrum` | SurrealDB namespace |
| `SURREAL_DB` | `memory` | SurrealDB database |
| `SURREAL_BIN_PATH` | (auto) | Path to surreal binary; bypasses bootstrap download |

### Cache & data paths

| Variable | Default | Description |
|----------|---------|-------------|
| `LAQRUMCODE_CACHE_DIR` | `~/.laqrumcode/cache` | Where binaries, models, and lock files live |
| `LAQRUMCODE_DATA_DIR` | `~/.laqrumcode/data` | SurrealDB data directory |
| `EMBED_MODEL_PATH` | (auto) | Override path to the BGE-M3 GGUF file |
| `LAQRUMCODE_SURREAL_PORT` | `18765` | Managed SurrealDB child's port |

### Bootstrap & daemon lifecycle

| Variable | Default | Description |
|----------|---------|-------------|
| `LAQRUMCODE_SKIP_BOOTSTRAP` | `0` | Set `1` to skip first-run provisioning entirely |
| `LAQRUMCODE_DAEMON_IDLE_TIMEOUT_MS` | `60000` (`300000` on the constrained tier) | Daemon exits once it has had no client for this long. Set `0` to disable. |
| `LAQRUMCODE_DAEMON_TRANSPORT` | `unix` | Set `tcp` for loopback TCP. TCP is used without it on Windows, and where the daemon's socket path is too long for a Unix socket (more than 107 bytes on Linux, 103 elsewhere, as in a deeply nested home directory) |
| `LAQRUMCODE_ALLOW_LEGACY_TCP_DAEMON` | `0` | TCP transport only. Set `1` for ONE launch to let the MCP client and the hook proxy use a still-running daemon ≤ 0.9.0 that cannot prove its identity. Leave off otherwise: it disables daemon authentication for both. |
| `LAQRUMCODE_DAEMON_AUTH_DEADLINE_MS` | `10000` | TCP transport only. A connection that has not authenticated within this window is closed. `0` disables. |
| `LAQRUMCODE_NODE_LLAMA_CPP_PATH` | (auto) | Override path to node-llama-cpp install |

### GPU selection (multi-GPU, optional)

By default node-llama-cpp uses **all** available CUDA GPUs. On a multi-GPU box you can pin **only** the laqrumcode daemon to specific GPU(s) — without forcing other CUDA apps onto them (e.g. keep a big GPU free). Strictly opt-in: a **no-op by default**, so single-GPU and CPU-only setups are unaffected.

| Variable | Default | Description |
|----------|---------|-------------|
| `LAQRUMCODE_CUDA_VISIBLE_DEVICES` | (unset) | Pins the daemon's CUDA context to the given device(s). Prefer a GPU **UUID** (`GPU-xxxx…`, from `nvidia-smi -L`) over a numeric index — indices depend on `CUDA_DEVICE_ORDER`. |

Equivalent without env: write the value (one line) to `~/.laqrumcode/cuda-visible-devices` — handy to (re)pin a *running* daemon without relaunching the client. An already-set `CUDA_VISIBLE_DEVICES` is left untouched (operator wins). The daemon also sets `CUDA_DEVICE_ORDER=PCI_BUS_ID` so device indices match `nvidia-smi`. Restart the daemon to apply (`kill` it; the next call respawns it).

### Auto-drain

| Variable | Default | Description |
|----------|---------|-------------|
| `LAQRUMCODE_AUTO_DRAIN` | `1` | Set `0` to disable the auto-drain scheduler |
| `LAQRUMCODE_AUTO_DRAIN_THRESHOLD` | `5` | Min queue size before scheduler spawns an extractor |
| `LAQRUMCODE_AUTO_DRAIN_INTERVAL_MS` | `300000` | Periodic check cadence (5 min) |
| `LAQRUMCODE_AUTO_DRAIN_MAX_DAILY` | `200` | Extractor launches per UTC day — one launch processes one item, so this is items per day (`0` = unlimited) |
| `LAQRUMCODE_AUTO_DRAIN_ITEMS_PER_RUN` | `10` | Items (launches) per sweep, clamped to 1–100 |
| `LAQRUMCODE_AUTO_DRAIN_ITEM_TIMEOUT_MS` | `600000` | Runtime cap per launch, clamped to 60000–1800000 |
| `LAQRUMCODE_FETCH_SEGMENT_CHARS` | `36000` | Most characters one `fetch_pending_work` result may carry; a larger item is delivered in segments. Clamped to 8000–44000 (the measured inline limit is 48,000) |
| `LAQRUMCODE_CLAUDE_BIN` | (auto) | Explicit path to the `claude` binary |

### Directives (Tier 0 / Tier 1)

| Variable | Default | Description |
|----------|---------|-------------|
| `LAQRUMCODE_TIER0_BUDGET_CHARS` | `70000` | Render budget for Tier-0 directives (`<active_directives>`). Entries are rendered **verbatim, never truncated**. New rules are admitted only up to 60,000 chars (a `core_memory` write past that is refused, naming what to shorten), so every admitted rule is delivered; the 10,000-char margin absorbs rows seeded around admission. If the tier still does not fit, the lowest-priority entries are omitted whole and a `[BUDGET NOTICE]` naming them is rendered into the block. Can be lowered, not raised: values above 70,000 are clamped (the hook capacity is sized for it). |
| `LAQRUMCODE_TIER1_BUDGET_CHARS` | `20000` | Same for Tier-1 session directives (`<session_directives>`), which are now admitted against it at write time too. Clamped to 20,000. |
| `LAQRUMCODE_SOUL_REFRESH_TURNS` | `0` | Re-inject the `<self_knowledge>` block every N prompts. `0` = only on the first prompt and after compaction (the soul is non-binding, so one copy per context window is enough). |
| `LAQRUMCODE_DIRECTIVES_REFRESH_TURNS` | `10` | Re-inject the full directive blocks every N prompts. They are always injected in full on the first prompt, after compaction, and after any `core_memory` change; other prompts carry a one-line `ACTIVE DIRECTIVES:` reminder. `1` = every prompt, `0` = only when needed. |

### Retrieval tuning

| Variable | Default | Description |
|----------|---------|-------------|
| `LAQRUMCODE_RERANK_TOP_N` | `30` | Candidates handed to the cross-encoder per turn. Lower it on slow CPU tiers. |
| `LAQRUMCODE_RERANK_DEADLINE_MARGIN_MS` | `6000` | The rerank stage stops between chunks when the next chunk would not finish this far before the transform deadline, keeping what it scored instead of timing the whole turn out. |

### Logging

| Variable | Default | Description |
|----------|---------|-------------|
| `LAQRUMCODE_LOG_LEVEL` | `warn` | One of `error`, `warn`, `info`, `debug` |

## How it works

### Every turn

Before each prompt, LaqrumCode runs a multi-stage retrieval pipeline to surface the most relevant prior knowledge:

1. **Vector search** — BGE-M3 embeds the prompt and retrieves candidates by cosine similarity from concepts, memories, turns, artifacts, and skills
2. **WMR/ACAN scoring** — a 7-signal Weighted Memory Relevance score (cosine similarity, recency, importance, access frequency, neighbor bonus, proven utility, reflection boost) is computed per candidate. When enough retrieval-outcome data has accumulated (5000+ labeled pairs), the learned ACAN (Attentive Cross-Attention Network) weights replace the fixed WMR weights automatically
3. **Cross-encoder rerank** — the top candidates are rescored pairwise against the query using a BGE-reranker-v2-m3 cross-encoder (~606 MB GGUF, loaded lazily on first retrieval). The two-stage retrieve-then-rerank design is modeled on the upstream laqrumclaw project, which measured 98.2% R@5 on LongMemEval; the eval harness is not bundled in this repo. Falls back to WMR/ACAN-only when the model isn't available
4. **Graph expansion** — each top-scored node's graph neighbors (broader/narrower/related_to edges, causal chains, skill links) are pulled in
5. **Dedup + budget trim** — duplicates are collapsed and the final set is trimmed to fit the context budget
6. **Format + inject** — results are assembled into `<recalled_memory>` blocks and injected into the conversation. Ahead of that envelope every turn carries the graph pillar ids and the directives: the full `<active_directives>` (Tier 0) and `<session_directives>` (Tier 1) blocks, rendered verbatim, on the first prompt, after compaction, after any `core_memory` change and every 10 prompts; a one-line `ACTIVE DIRECTIVES:` reminder on the other prompts. Directives are never truncated — an over-budget tier omits whole entries and says so inside the block. After the directives comes the agent's own `<self_knowledge>` block (the soul, see below), once per context window, clearly marked as information rather than instruction. The wakeup briefing (last handoff, previous session, identity) arrives once, in the SessionStart briefing; the first prompt carries it only if SessionStart could not deliver it (it counts as delivered only when its part was actually sent in time), and if the first prompt had to drop it too, the next one carries it. After compaction, the PostCompact hook sends recall only; the directives and `<self_knowledge>` go out in full on the next prompt.

Tool calls and their outcomes are tracked. After the assistant responds, the turn is ingested and trailing work is queued.

### Projects
Memories, handoffs and past turns are scoped to a project, identified by the git repository root of the session's working directory (`git rev-parse --show-toplevel`; outside a repository, the directory itself). A session started in a subdirectory of a repository belongs to the repository's project. Two consequences to know:
- **A git repository in `$HOME`** (for example a dotfiles repo) makes every directory under your home that is not its own repository part of that one project, so their memories are shared. If you keep your dotfiles in git this way, consider a bare repository (`git --git-dir=~/.dotfiles --work-tree=~`) so ordinary directories are not inside it.
- **Project rows from before repo-root identity** are claimed by name the first time a repository with the same root name is used (each claim is logged in `daemon.log` as `[project] claimed legacy project …`). Rows that no repository has claimed — for example one named after a subdirectory — are listed by `introspect` with `action: "query", filter: "unclaimed_legacy_projects"`.

### Between sessions
When a session ends, LaqrumCode queues extraction work (concepts, causal chains, skills, etc.). The auto-drain scheduler processes these in the background. A cleanup pass on the next session start handles orphaned sessions (e.g. terminals closed without a clean shutdown).

### Soul graduation
After roughly 15 sessions with sufficient quality signals (reflections, completed causal chains, a healthy concept graph, and accumulated skills), the agent earns a **soul**: one integrated, first-person self-knowledge document (at most 10,000 characters) about how it works, what it has learned works and what it values, grounded in its own records. It is rendered once per context window in its own `<self_knowledge>` block, after the directives and never competing with them for space, and it is explicitly non-binding.

The 10,000-character cap is on the soul's content exactly as rendered (stored text is normalised to its rendered form and redacted, repeated until neither changes anything, before it is validated — so what is validated, measured, stored and rendered is one string); the non-binding frame around it is separate and fixed, so the injected block is at most 10,000 characters of content plus that frame (under 1,000 characters).

The soul grows one complete idea at a time: each update is a single self-observation of at most 400 characters, validated (never truncated — an invalid one is rejected and rewritten). The validators are heuristics on the shape of the text (first person, no orders, no tool talk, no markup) — a first-person sentence describing a bad habit can pass them. The actual defence is the frame: `<self_knowledge>` is rendered as information with no authority, after the owner's directives, and tells the model to disregard anything in it that reads like an instruction. When the next update no longer fits, the model rewrites the current document plus that update into one integrated document (target 6,000–7,500 characters) instead of dropping or cutting anything. Soul work runs only in an opus extractor launched by auto-drain; every failure leaves the previous soul in place, and `memory_health` reports a pending migration, a stalled consolidation, or soul work waiting while auto-drain is off. Every update and version is kept in `soul_history` (pinned rows forever, otherwise the newest 300).

**Upgrading from the list-based soul** (working style / self-observations / earned values as tier-0 rows): nothing changes on its own — the old soul keeps rendering, frozen, until you migrate it:

```bash
node scripts/migrate-soul-v2.mjs            # dry run: counts and sizes only
node scripts/migrate-soul-v2.mjs --commit   # checksum-verified snapshot, then one opus consolidation
node scripts/migrate-soul-v2.mjs --status   # progress; --retry --commit restarts a stalled consolidation
node scripts/rollback-soul-v2.mjs --commit  # undo (legacy rows restored; nothing is ever deleted)
```

The legacy rows stay live until the consolidated body is committed; they are archived in that same transaction, so a session never sees both or neither. If a legacy soul row changed after the snapshot, that commit is refused (nothing archived, the legacy soul stays live) and `--status` / `memory_health` tell you to run `node scripts/migrate-soul-v2.mjs --commit --resnapshot`. Migrating again after a rollback restarts from the legacy text; the v2 body and observations are first pinned in `soul_history` (kind `pre_remigration`).

## Troubleshooting

### "Failed to reconnect to plugin:laqrumcode"

The mcp-client failed to start. Common causes:

- **Node not on PATH** (Windows post-winget install): restart your terminal AND Claude Code
- **Daemon binary corrupted**: `rm -rf ~/.laqrumcode/cache && claude` will re-bootstrap
- **Port conflict**: another process is on 18765. Set `LAQRUMCODE_SURREAL_PORT` to a free port.

Check the daemon log: `tail -100 ~/.laqrumcode/cache/daemon.log`

### Daemon won't recycle to new version

Other sessions or background extractors may still be attached. The daemon waits for ALL clients to disconnect before honoring the supersede flag.

To force-recycle: `kill -TERM $(cat ~/.laqrumcode/cache/daemon.pid)`. The next session will spawn a fresh daemon.

### Auto-drain isn't running

Verify auto-drain is not disabled: `echo $LAQRUMCODE_AUTO_DRAIN` (if it prints "0", that's why).

Check if a lock is held: `cat ~/.laqrumcode/cache/auto-drain.pid`

Check if the claude binary is findable: `which claude`

If the binary isn't on PATH, set `LAQRUMCODE_CLAUDE_BIN=/path/to/claude` and restart Claude Code.

### Pending_work queue keeps growing

Each session end queues a few work items. If the queue is growing faster than draining:

- Check daemon log: `grep auto-drain ~/.laqrumcode/cache/daemon.log`
- Lower the threshold: `LAQRUMCODE_AUTO_DRAIN_THRESHOLD=1`
- Check the daily cap: `introspect` with `action: "stats"` shows today's extractor launches against `LAQRUMCODE_AUTO_DRAIN_MAX_DAILY`
- Check for parked items (`memory_health`); `node scripts/unpark-work.mjs` lists them
- Manually process an item by spawning a `laqrumcode:memory-extractor` subagent (one subagent per item)

### Files & paths to know

| Path | Purpose |
|------|---------|
| `~/.laqrumcode/cache/daemon.pid` | PID of the running daemon |
| `~/.laqrumcode/cache/daemon.log` | Daemon stdout/stderr |
| `~/.laqrumcode/cache/daemon.spawn.lock` | Held during daemon spawn |
| `~/.laqrumcode/cache/auto-drain.pid` | Held while an auto-drain sweep is running |
| `~/.laqrumcode/cache/surreal.pid` | Managed SurrealDB child's PID |
| `~/.laqrumcode-daemon.sock` | Daemon's IPC listening socket |
| `~/.laqrumcode/data/` | SurrealDB data files |
| `~/.laqrumcode/cache/models/` | Downloaded GGUF embedding model |

## Skill suite

LaqrumCode ships skills that auto-activate on matching user prompts. Each lives in `skills/<name>/SKILL.md`.

**Foundation:**
- `laqrumcode-health`: Pre-flight check before graph writes
- `ground-on-memory`: Enforce grounding discipline (scan context, cite items, note gaps)

**Intelligence:**
- `recall-explain`: Cluster recall output, flag contradictions, produce evidence summaries
- `capture-insight`: Foreground knowledge capture without waiting for the batch daemon

**Write-time quality:**
- `supersede-stale`: Realtime supersession of outdated concepts
- `extract-knowledge`: Source-agnostic extraction (PDF, code, URL, doc, transcript) with cross-source linking

**Compound value:**
- `synthesize-sources`: Multi-source meta-concept generation with cross-link edges
- `knowledge-gap-scan`: Topic coverage analysis before research
- `audit-drift`: Periodic sweep for stale knowledge

**Source-specific extraction:**
- `extract-pdf-gems`: PDF-specific knowledge gem extraction (predecessor to source-agnostic `extract-knowledge`)

**Identity & introspection:**
- `laqrumbrain`: Identity-grounded interaction patterns (search memory, recall, soul management)

**Backup & release:**
- `laqrumcode-backup-native`: Lossless SurrealDB-to-SurrealDB snapshot
- `laqrumcode-backup-jsonl`: JSONL export for ingestion into non-SurrealDB systems (Postgres + pgvector, Neo4j, etc.)
- `laqrumcode-backup-semantic`: Knowledge-core-only transfer to peer agents (concepts/memories/skills, no transcript volume)
- `laqrumcode-release`: End-to-end version-bump workflow across all 6 release surfaces

Full workflow docs: [`docs/WORKFLOWS.md`](docs/WORKFLOWS.md).

## Development

```bash
npm run build
npm run dev
npm run typecheck
npm test
```

The `dist/` directory ships in releases (intentionally not gitignored). Contributors should `npm run build` before testing.

A `pre-push` hook gates pushes on the full vitest suite. The hook is **per-clone** (git's `.git/hooks/` is not tracked in the repo) — install it with `cp scripts/pre-push-hook.sh .git/hooks/pre-push && chmod +x .git/hooks/pre-push` after cloning. The suite includes a **schema-edge integrity guard** that checks every `store.relate()` call against the IN/OUT types declared in `schema.surql`, plus **D1-D4 structural lints** (v0.7.94) that prevent regression of the append-only / backfill-coverage / cosine-identity-guard / no-DELETE-on-content-tables invariants.

---

<div align="center">

MIT License | Built by [42U](https://github.com/42U) | [VoidOrigin](https://voidorigin.com)

</div>
