/**
 * LaqrumCode MCP Server — entry point.
 *
 * Long-lived stdio process that owns:
 * - SurrealDB connection
 * - BGE-M3 embedding model
 * - Session state
 * - MCP tools: recall, core_memory, introspect
 * - Internal Unix socket HTTP API for hook communication
 *
 * Spawned by Claude Code via .mcp.json (stdio transport).
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { DRAIN_SESSION_TOOL_NAMES, DRAIN_SCOPE_REFUSAL, isDrainSession, toolAllowedForSession } from "./shared/tool-defs.js";
import { checkDrainToolAccess } from "./engine/drain-registry.js";
import { runGuardedTool } from "./engine/write-guard.js";
import { CallToolRequestSchema, ListToolsRequestSchema, } from "@modelcontextprotocol/sdk/types.js";
import { parsePluginConfig } from "./engine/config.js";
import { bootstrap, resolvePluginDir, shutdownManagedSurreal, standDownSurrealSupervisor, assertSurrealTargetCredential } from "./engine/bootstrap.js";
import { SurrealStore, STORE_CLOSE_TIMEOUT_MS } from "./engine/surreal.js";
import { disableDrainLaunches, stopDrainScheduler, DRAIN_SHUTDOWN_KILL_GRACE_MS } from "./daemon/auto-drain.js";
import { runSingleProcessExit } from "./daemon/graceful-exit.js";
import { EmbeddingService } from "./engine/embeddings.js";
import { GlobalPluginState } from "./engine/state.js";
import { ensureSessionProject } from "./engine/project-identity.js";
import { startHttpApi, stopHttpApi, registerHookHandler } from "./http-api.js";
import { handleSessionStart, makeSessionStartPartHandler } from "./hook-handlers/session-start.js";
import { EXTRA_PARTS } from "./engine/hook-parts.js";
import { handleSessionEnd } from "./hook-handlers/session-end.js";
import { handleUserPromptSubmit, makeUserPromptPartHandler } from "./hook-handlers/user-prompt-submit.js";
import { handlePreToolUse } from "./hook-handlers/pre-tool-use.js";
import { handlePostToolUse } from "./hook-handlers/post-tool-use.js";
import { handleStop } from "./hook-handlers/stop.js";
import { handlePreCompact } from "./hook-handlers/pre-compact.js";
import { handlePostCompact } from "./hook-handlers/post-compact.js";
import { handleTaskCreated, handleSubagentStop } from "./hook-handlers/subagent.js";
import { handleRecall } from "./tools/recall.js";
import { handleCoreMemory } from "./tools/core-memory.js";
import { handleIntrospect } from "./tools/introspect.js";
import { handleFetchPendingWork, handleCommitWorkResults, handleCreateKnowledgeGems } from "./tools/pending-work.js";
import { handleMemoryHealth } from "./tools/memory-health.js";
import { handleLinkHierarchy } from "./tools/link-hierarchy.js";
import { handleSupersede } from "./tools/supersede.js";
import { handleRestoreSuperseded } from "./tools/restore-superseded.js";
import { handleRecordRetrievalFeedback } from "./tools/record-retrieval-feedback.js";
import { handleRecordFinding } from "./tools/record-finding.js";
import { handleClusterScan } from "./tools/cluster-scan.js";
import { handleWhatIsMissing } from "./tools/what-is-missing.js";
import { handleCreateSkill } from "./tools/create-skill.js";
import { handleGetSkillBody } from "./tools/get-skill-body.js";
import { handleUpdateSkill } from "./tools/update-skill.js";
import { log } from "./engine/log.js";
import { errorMessage } from "./engine/errors.js";
import { nodeFloorWarning } from "./shared/node-floor.js";
import { resolveHomeDir, resolveHookSocketPath } from "./shared/ipc-types.js";
import { runBootstrapMaintenance } from "./engine/maintenance.js";
// ── Global state ──────────────────────────────────────────────────────────────
let globalState = null;
let bootstrapPhase = "starting";
let bootstrapStartedAt = Date.now();
let bootstrapError = null;
function setBootstrapPhase(p, err) {
    bootstrapPhase = p;
    if (p === "failed" && err)
        bootstrapError = err;
}
// ── MCP Tool definitions ──────────────────────────────────────────────────────
const TOOLS = [
    {
        name: "recall",
        description: "Search the persistent memory graph for past knowledge, concepts, artifacts, skills, and conversation history.",
        inputSchema: {
            type: "object",
            properties: {
                query: { type: "string", description: "Natural language search query" },
                scope: {
                    type: "string",
                    enum: ["all", "memories", "concepts", "turns", "artifacts", "skills"],
                    description: "Narrow search to a specific knowledge type (default: all)",
                },
                limit: {
                    type: "number",
                    description: "Max results to return (1-15, default: 5)",
                    minimum: 1,
                    maximum: 15,
                },
            },
            required: ["query"],
        },
    },
    {
        name: "core_memory",
        description: "Manage always-loaded memory directives. Tier 0 entries appear every turn (identity, rules). Tier 1 entries are session-pinned.",
        inputSchema: {
            type: "object",
            properties: {
                action: {
                    type: "string",
                    enum: ["list", "add", "update", "deactivate"],
                    description: "Operation to perform",
                },
                tier: { type: "number", enum: [0, 1], description: "Memory tier (0=always, 1=session)" },
                category: {
                    type: "string",
                    enum: ["identity", "rules", "tools", "operations", "general"],
                    description: "Category for the directive",
                },
                text: { type: "string", description: "Content of the directive (for add/update)" },
                priority: { type: "number", description: "Priority 0-100 (higher = loaded first)" },
                id: { type: "string", description: "Record ID (for update/deactivate)" },
            },
            required: ["action"],
        },
    },
    {
        name: "introspect",
        description: "Inspect the memory database: health status, table counts, record verification, and predefined reports.",
        inputSchema: {
            type: "object",
            properties: {
                action: {
                    type: "string",
                    enum: ["status", "count", "verify", "query", "migrate", "trends", "stats"],
                    description: "Diagnostic action to perform",
                },
                table: { type: "string", description: "Table name (for count/verify)" },
                filter: {
                    type: "string",
                    enum: ["active", "inactive", "recent_24h", "with_embedding", "unresolved"],
                    description: "Filter preset (for count)",
                },
                record_id: { type: "string", description: "Record ID (for verify)" },
            },
            required: ["action"],
        },
    },
    {
        name: "fetch_pending_work",
        description: "Claim the next pending background work item for processing. Returns instructions and data for extraction, reflection, skill, or soul work. One item per subagent: fetch your item, commit it once, then stop. A large item is delivered in N segments: the result then says \"segment 1 of N\"; call this tool again with {\"segment\": 2} .. {\"segment\": N} to get the rest of that SAME item, and commit only after reading all N.",
        inputSchema: {
            type: "object",
            properties: {
                segment: {
                    type: "integer",
                    minimum: 1,
                    description: "Only when a previous result said the item is delivered in N segments: the segment (2..N) of that same item to return. Omit it to fetch your item.",
                },
            },
        },
    },
    {
        name: "commit_work_results",
        description: "Submit processed results for a pending work item. Persists extracted knowledge, reflections, skills, or soul documents to the memory database.",
        inputSchema: {
            type: "object",
            properties: {
                work_id: { type: "string", description: "The work item ID from fetch_pending_work" },
                results: { type: "object", description: "The extraction results — JSON object or plain text depending on work type" },
            },
            required: ["work_id", "results"],
        },
    },
    {
        name: "create_knowledge_gems",
        description: "Direct-write structured knowledge from an external source (PDF, article, doc) into the memory graph. Each gem becomes a concept; a source artifact is created and linked to every gem via 'derived_from'; cross-link edges between gems are created from the 'links' array. Use for foreground extraction tasks where there is no session transcript for the daemon to chew on. Limits (an over-limit call writes nothing): 50 gems per call, 500 per session, gem content 2000 chars, gem name 120 chars, 200 links, source 500 chars.",
        inputSchema: {
            type: "object",
            properties: {
                source: { type: "string", description: "Source identifier (e.g. file path, URL, doc title)" },
                source_type: { type: "string", description: "Source type (e.g. 'pdf', 'article', 'book')", default: "document" },
                source_description: { type: "string", description: "One-line description of the source" },
                gems: {
                    type: "array",
                    description: "Array of knowledge gems. Each gem is one concept.",
                    items: {
                        type: "object",
                        properties: {
                            name: { type: "string", description: "Short identifier used for cross-link resolution" },
                            content: { type: "string", description: "The actual insight text — this is what gets embedded and stored" },
                            importance: { type: "number", description: "Reserved for future use (concepts do not currently store importance)" },
                        },
                        required: ["name", "content"],
                    },
                },
                links: {
                    type: "array",
                    description: "Cross-link edges between gems. Each link references gems by name.",
                    items: {
                        type: "object",
                        properties: {
                            from: { type: "string", description: "Source gem name" },
                            to: { type: "string", description: "Target gem name" },
                            edge: { type: "string", description: "Relation name: 'broader', 'narrower', or 'related_to'" },
                        },
                        required: ["from", "to", "edge"],
                    },
                },
            },
            required: ["source", "gems"],
        },
    },
    {
        name: "memory_health",
        description: "Substrate self-audit. Returns structured JSON with status (green/yellow/red), connection state, record counts, embedding-gap percentage, pending-work backlog, and diagnostic warnings. Use this to check whether the memory system is healthy before heavy writes or when debugging stale retrievals.",
        inputSchema: {
            type: "object",
            properties: {},
        },
    },
    {
        name: "link_hierarchy",
        description: "Explicitly assert a parent→child concept relationship. Writes broader/narrower edges between the two concepts (creating them via commitKnowledge if they don't exist). Use when you KNOW 'X is a kind of Y' and want to seal the hierarchy rather than hoping embedding-similarity detection finds it.",
        inputSchema: {
            type: "object",
            properties: {
                parent: { type: "string", description: "The broader concept (e.g. 'authentication')" },
                child: { type: "string", description: "The narrower concept (e.g. 'JWT validation')" },
                source: { type: "string", description: "Optional provenance tag" },
            },
            required: ["parent", "child"],
        },
    },
    {
        name: "record_finding",
        description: "Structured save for findings you want to remember permanently. Routes through commitKnowledge so the memory auto-seals about_concept edges. Use when you have a decision, correction, preference, or fact worth preserving across sessions.",
        inputSchema: {
            type: "object",
            properties: {
                finding_type: {
                    type: "string",
                    enum: ["decision", "correction", "preference", "fact"],
                    description: "decision = choice-with-rationale; correction = user corrected a belief; preference = user workflow signal; fact = technical knowledge",
                },
                text: { type: "string", description: "The finding itself — specific, standalone, useful when recalled in isolation" },
                why: { type: "string", description: "Optional rationale — appended to text as 'Rationale: ...'" },
                importance: { type: "number", description: "1-10. Defaults to type-appropriate: correction=9, decision=7, preference=7, fact=6" },
            },
            required: ["finding_type", "text"],
        },
    },
    {
        name: "cluster_scan",
        description: "Recall with grouped output. Returns results organized into clusters by shared concept neighbors instead of a flat score-sorted list. Use for 'what do I know about X?' queries where structure matters more than rank.",
        inputSchema: {
            type: "object",
            properties: {
                query: { type: "string", description: "Natural language query" },
                limit: { type: "number", description: "Max results to cluster (5-15, default 10)", minimum: 5, maximum: 15 },
            },
            required: ["query"],
        },
    },
    {
        name: "what_is_missing",
        description: "Proactive gap detection. Given the current context, seeds concepts via similarity, then surfaces graph-neighbor concepts (broader/narrower/related_to) NOT in the similarity top-N. Answers 'what might I be forgetting?' — the prospective counterpart to recall's reactive shape.",
        inputSchema: {
            type: "object",
            properties: {
                context: { type: "string", description: "Description of the current focus or topic (min 10 chars)" },
                seed_limit: { type: "number", description: "Top-N concept seeds to traverse from (3-10, default 6)", minimum: 3, maximum: 10 },
                gap_limit: { type: "number", description: "Max gaps to return (5-20, default 10)", minimum: 5, maximum: 20 },
            },
            required: ["context"],
        },
    },
    {
        name: "supersede",
        description: "Mark a stale belief as superseded by a new understanding. Writes a correction memory, creates supersedes edges to the stale item(s) and hides them from recall (a concept's stability is also lowered). Use when you KNOW a prior belief is wrong. Preferred: pass old_id, the record id(s) of the stale memory/concept (recall and the injected context print each item's id). With old_text instead, only rows that text is (near-)verbatim from are superseded — a paraphrase supersedes nothing and returns near_misses with ids to retry by. The result lists every superseded row with a preview: check it, and undo a wrong one with restore_superseded. Rows of another project are never superseded; at most 3 per call; old_text/new_text up to 2000 chars; 20 calls per session.",
        inputSchema: {
            type: "object",
            properties: {
                old_id: { description: "Record id of the stale item, e.g. 'memory:abc' or 'concept:xyz', or an array of up to 3 (a comma-separated string also works). Preferred over old_text.", anyOf: [{ type: "string" }, { type: "array", items: { type: "string" }, maxItems: 3 }] },
                old_text: { type: "string", description: "The stale belief, copied (near-)verbatim from how it is stored. Used to find the target only when old_id is not given." },
                new_text: { type: "string", description: "The corrected understanding" },
                importance: { type: "number", description: "Importance of the correction memory (1-10, default 9)" },
            },
            required: ["new_text"],
        },
    },
    {
        name: "restore_superseded",
        description: "Undo a supersede: bring back a memory or concept that a correction demoted by mistake. Takes the record id(s) of the superseded item(s) (at most 3). Only rows superseded by a correction are restored (not archived/forgotten ones), never another project's rows; a memory becomes active again and a concept gets its previous stability back. The correction memory itself stays. Use right after a supersede whose response shows a row you did not mean. 20 calls per session.",
        inputSchema: {
            type: "object",
            properties: {
                id: { description: "Record id of the superseded item, e.g. 'memory:abc' or 'concept:xyz', or an array of up to 3 (a comma-separated string also works).", anyOf: [{ type: "string" }, { type: "array", items: { type: "string" }, maxItems: 3 }] },
            },
            required: ["id"],
        },
    },
    {
        name: "record_retrieval_feedback",
        description: "Record explicit feedback on a retrieved memory or concept that was injected into context — the highest-signal training data for retrieval. Use when the user reacts to an injected item ('that's wrong/outdated/not helpful', 'that was useful') or when you judge an injected memory was unhelpful or misleading. Signals: 'helpful'/'irrelevant' relabel the ACAN training sample; 'outdated' relabels + decays the item so it loses retrieval priority (follow with supersede for a fix); 'pin' boosts it so it surfaces when relevant. Pass the full record id of the injected item.",
        inputSchema: {
            type: "object",
            properties: {
                memory_id: { type: "string", description: "Full record id of the injected memory or concept, e.g. 'memory:abc' or 'concept:xyz' (recall and the injected context print it with each item)." },
                signal: { type: "string", enum: ["helpful", "irrelevant", "outdated", "pin"], description: "helpful = relevant/useful; irrelevant = wrong/not useful; outdated = stale (also decays it; pair with supersede); pin = boost so it surfaces when relevant." },
                reason: { type: "string", description: "Optional short reason, stored as llm_reason on the training sample." },
            },
            required: ["memory_id", "signal"],
        },
    },
    {
        name: "create_skill",
        description: "Create a new skill row in the laqrumcode DB. Skills are DB-resident vector-indexed procedural knowledge invokable via slash command. The full body is stored in the `skill` table and recallable via recall(scope=\"skills\"). Use this instead of authoring a SKILL.md file on disk.",
        inputSchema: {
            type: "object",
            properties: {
                name: { type: "string", description: "Kebab-case skill name: lowercase letters, digits, hyphens; 2-64 chars (matches the slash command, e.g. 'my-release-checklist'). Names of skills shipped with laqrumcode are reserved." },
                description: { type: "string", description: "One-line summary used for slash-command suggestion and embedding target. Be specific about when to invoke." },
                body: { type: "string", description: "Full markdown body of the skill (procedural instructions, steps, examples). Min 20 chars." },
                preconditions: { type: "string", description: "Optional structured preconditions text." },
                postconditions: { type: "string", description: "Optional structured postconditions text." },
                steps: { type: "array", description: "Optional structured step list (strings or {tool, description, argsPattern} objects)." },
            },
            required: ["name", "description", "body"],
        },
    },
    {
        name: "get_skill_body",
        description: "Fetch the full body markdown of a skill by name. Called from a 5-line SKILL.md stub to load real instructions, or from any agent that needs procedural detail of a known skill. Returns frontmatter (name + description) followed by the body. Skills shipped with laqrumcode are served from the plugin's own files.",
        inputSchema: {
            type: "object",
            properties: {
                name: { type: "string", description: "Skill name (kebab-case, matches the SKILL.md frontmatter `name` field)" },
            },
            required: ["name"],
        },
    },
    {
        name: "update_skill",
        description: "Revise an EXISTING skill in the laqrumcode DB (counterpart to create_skill, which rejects name collisions). Patches the provided fields on the skill matched by `name` and RE-EMBEDS so recall(scope=\"skills\") reflects the new content — a raw SurrealQL UPDATE would leave the old embedding stale. `name` identifies the skill and is not changed; provide at least one mutable field. Skills shipped with laqrumcode cannot be edited (create your own under another name).",
        inputSchema: {
            type: "object",
            properties: {
                name: { type: "string", description: "Kebab-case name of the EXISTING skill to update (the slash-command name)." },
                body: { type: "string", description: "New full markdown body (min 20 chars). Replaces the existing body." },
                description: { type: "string", description: "New one-line summary (embedding + slash-command suggestion target)." },
                preconditions: { type: "string", description: "New structured preconditions text." },
                postconditions: { type: "string", description: "New structured postconditions text." },
                steps: { type: "array", description: "New structured step list (strings or {tool, description, argsPattern} objects)." },
            },
            required: ["name"],
        },
    },
];
// ── Tool handlers ─────────────────────────────────────────────────────────────
/** Get or create a session for tool calls. Uses LAQRUMCODE_SESSION_ID env var or a default. */
function getSession() {
    const sessionId = process.env.LAQRUMCODE_SESSION_ID ?? "mcp-default";
    return globalState.getOrCreateSession(sessionId, sessionId);
}
async function handleToolCall(name, args) {
    if (!globalState || bootstrapPhase !== "ready") {
        const elapsed = Math.round((Date.now() - bootstrapStartedAt) / 1000);
        let msg;
        if (bootstrapPhase === "failed" && bootstrapError) {
            msg = `LaqrumCode bootstrap failed: ${bootstrapError.message}. Check stderr for details, or set LAQRUMCODE_SKIP_BOOTSTRAP=1 and provide your own SurrealDB via SURREAL_URL.`;
        }
        else if (bootstrapPhase === "starting" || bootstrapPhase === "npm-install") {
            msg = `laqrumcode is provisioning first-run dependencies (npm install, ~${elapsed}s elapsed). First-run setup typically takes 2-5 minutes total. Try again in 30s.`;
        }
        else if (bootstrapPhase === "downloading-surreal") {
            msg = `laqrumcode is downloading SurrealDB binary (~80MB, ~${elapsed}s elapsed). Try again in 30s.`;
        }
        else if (bootstrapPhase === "downloading-model") {
            msg = `laqrumcode is downloading the BGE-M3 embedding model (~420MB, ~${elapsed}s elapsed). Try again in 60s.`;
        }
        else if (bootstrapPhase === "starting-surreal" || bootstrapPhase === "connecting-store") {
            msg = `laqrumcode is starting its managed SurrealDB child (~${elapsed}s elapsed). Try again in 10s.`;
        }
        else if (bootstrapPhase === "loading-embeddings") {
            msg = `laqrumcode is loading the embedding model (cold start, ~${elapsed}s elapsed). Try again in 30s.`;
        }
        else {
            msg = `laqrumcode is still initializing (phase=${bootstrapPhase}, ${elapsed}s elapsed). Try again in 30s.`;
        }
        return { content: [{ type: "text", text: msg }] };
    }
    // Same fail-closed rule as the daemon: this single-process server never
    // launches auto-drain extractors, so a drain-tagged session here is one it
    // did not register and gets nothing.
    const drainRefusal = checkDrainToolAccess(name, process.env.LAQRUMCODE_SESSION_ID, isDrainSession());
    if (drainRefusal)
        return { content: [{ type: "text", text: drainRefusal }] };
    const session = getSession();
    // Lazy project resolution (engine/project-identity.ts): scope this call's
    // writes when the session has no project yet, from its cwd or, failing
    // that, from its own session row where one exists (rows are written by the
    // hook handlers; the "mcp-default" fallback id never has one). Never throws.
    if (!session.projectId)
        await ensureSessionProject(globalState.store, session);
    // Outer try/catch wraps the entire dispatch so handler exceptions surface
    // as tool-result content (which the model can interpret + recover from)
    // instead of bubbling up as raw JSON-RPC errors that confuse the client.
    // Pre-existing bug: any thrown error from a tool handler would otherwise
    // be relayed as a transport-level failure with no usable diagnostic.
    const gs = globalState;
    try {
        // Write tools get their arguments redacted before the handler (and so
        // before any embedding) sees them — engine/write-guard.ts.
        return await runGuardedTool(name, args, async (a) => {
            switch (name) {
                case "recall":
                    return await handleRecall(gs, session, a);
                case "core_memory":
                    return await handleCoreMemory(gs, session, a);
                case "introspect":
                    return await handleIntrospect(gs, session, a);
                case "fetch_pending_work":
                    return await handleFetchPendingWork(gs, session, a);
                case "commit_work_results":
                    return await handleCommitWorkResults(gs, session, a);
                case "create_knowledge_gems":
                    return await handleCreateKnowledgeGems(gs, session, a);
                case "memory_health":
                    return await handleMemoryHealth(gs, session, a);
                case "link_hierarchy":
                    return await handleLinkHierarchy(gs, session, a);
                case "supersede":
                    return await handleSupersede(gs, session, a);
                case "restore_superseded":
                    return await handleRestoreSuperseded(gs, session, a);
                case "record_retrieval_feedback":
                    return await handleRecordRetrievalFeedback(gs, session, a);
                case "record_finding":
                    return await handleRecordFinding(gs, session, a);
                case "cluster_scan":
                    return await handleClusterScan(gs, session, a);
                case "what_is_missing":
                    return await handleWhatIsMissing(gs, session, a);
                case "create_skill":
                    return await handleCreateSkill(gs, session, a);
                case "get_skill_body":
                    return await handleGetSkillBody(gs, session, a);
                case "update_skill":
                    return await handleUpdateSkill(gs, session, a);
                default:
                    return { content: [{ type: "text", text: `Unknown tool: ${name}` }] };
            }
        });
    }
    catch (err) {
        log.error("toolCall failed", { name, err });
        return {
            content: [{
                    type: "text",
                    text: `Tool ${name} failed: ${err instanceof Error ? err.message : String(err)}`,
                }],
        };
    }
}
// ── Lifecycle ─────────────────────────────────────────────────────────────────
async function initialize() {
    log.info("Initializing LaqrumCode MCP server...");
    bootstrapStartedAt = Date.now();
    setBootstrapPhase("starting");
    // Parse config from env vars
    const config = parsePluginConfig();
    // First-run bootstrap: provision npm deps, SurrealDB binary + child process,
    // and embedding model. Idempotent — fast path when artifacts already exist.
    // LAQRUMCODE_SKIP_BOOTSTRAP=1 disables; SURREAL_URL override skips the child.
    if (process.env.LAQRUMCODE_SKIP_BOOTSTRAP !== "1") {
        // npm-install is by far the longest first-run step (1-3 min vs <10s for
        // the binary downloads). Tagging the phase as "npm-install" gives the
        // user-facing error message the right hint when they probe mid-bootstrap.
        // Refined per-step phasing requires plumbing a progress callback through
        // bootstrap(); deferred until users complain.
        setBootstrapPhase("npm-install");
        try {
            const result = await bootstrap({
                pluginDir: resolvePluginDir(),
                cacheDir: config.paths.cacheDir,
                dataDir: config.paths.dataDir,
                modelPath: config.embedding.modelPath,
                surrealBinPathOverride: config.paths.surrealBinPath,
                surrealUrlOverride: process.env.SURREAL_URL,
                surrealUser: config.surreal.user,
                surrealPass: config.surreal.pass,
                surrealCredsExplicit: config.surreal.credsExplicit,
            });
            if (result.surrealServer.managed || result.surrealServer.url) {
                // Point the store at whatever bootstrap chose (managed child OR a
                // discovered/override external target).
                config.surreal.url = result.surrealServer.url;
                // Phase 2/3: bootstrap resolves the credential for the chosen target —
                // the GENERATED per-user cred for a managed child, or the external
                // chain's winning credential (managed cred file > legacy root:root
                // default; explicit config verbatim). Adopt it so this relay connects
                // with the matching secret. Pre-Phase-3 this branch was managed-only,
                // which left external targets on the raw configured creds and broke
                // them the moment the instance's root credential was rotated.
                if (result.surrealServer.user) {
                    config.surreal.user = result.surrealServer.user;
                }
                if (result.surrealServer.pass) {
                    config.surreal.pass = result.surrealServer.pass;
                }
            }
            log.info(`[bootstrap] complete in ${result.totalDurationMs}ms ` +
                `(npm=${result.npmInstall.ran ? "ran" : "skip"}, ` +
                `surreal=${result.surrealBinary.provisioned ? "downloaded" : "cached"}, ` +
                `llama=${result.nodeLlamaCpp.mainPath ? (result.nodeLlamaCpp.provisioned ? "downloaded" : "cached") : "via-npm"}, ` +
                `model=${result.embeddingModel.provisioned ? "downloaded" : "cached"})`);
        }
        catch (err) {
            log.error("[bootstrap] failed — falling back to degraded mode:", err);
            setBootstrapPhase("failed", err instanceof Error ? err : new Error(String(err)));
        }
    }
    else {
        log.info("[bootstrap] skipped (LAQRUMCODE_SKIP_BOOTSTRAP=1)");
    }
    // LAQ-SEC-018: enforced here as well — a failed or skipped bootstrap falls
    // through to this point, and must not send the default credential to a
    // database on another host. Throws (startup fails with the reason).
    assertSurrealTargetCredential(config.surreal.url, config.surreal.credsExplicit === true, config.surreal.pass);
    // Create services
    const store = new SurrealStore(config.surreal);
    const embeddings = new EmbeddingService(config.embedding);
    // Build global state
    globalState = new GlobalPluginState(config, store, embeddings);
    globalState.workspaceDir = process.env.LAQRUMCODE_PROJECT_DIR ?? process.cwd();
    // Connect to SurrealDB
    setBootstrapPhase("connecting-store");
    try {
        await store.initialize();
        log.info("SurrealDB connected");
    }
    catch (err) {
        log.error("SurrealDB connection failed — running in degraded mode:", err);
    }
    // Initialize embedding model
    setBootstrapPhase("loading-embeddings");
    try {
        await embeddings.initialize();
        log.info("Embedding model loaded");
    }
    catch (err) {
        log.error("Embedding model failed — running without vector search:", err);
    }
    setBootstrapPhase("ready");
    // No extractor is launched from this server: each would be refused (see
    // disableDrainLaunches). Before the hooks are taken.
    disableDrainLaunches();
    // Register hook handlers
    registerHookHandler("session-start", handleSessionStart);
    registerHookHandler("session-end", handleSessionEnd);
    registerHookHandler("user-prompt-submit", handleUserPromptSubmit);
    // Multi-part delivery (engine/hook-parts.ts) — same as the daemon.
    for (let i = 1; i <= EXTRA_PARTS["user-prompt-submit"]; i++)
        registerHookHandler(`user-prompt-submit-part-${i}`, makeUserPromptPartHandler(i));
    for (let i = 1; i <= EXTRA_PARTS["session-start"]; i++)
        registerHookHandler(`session-start-part-${i}`, makeSessionStartPartHandler(i));
    registerHookHandler("pre-tool-use", handlePreToolUse);
    registerHookHandler("post-tool-use", handlePostToolUse);
    registerHookHandler("stop", handleStop);
    registerHookHandler("pre-compact", handlePreCompact);
    registerHookHandler("post-compact", handlePostCompact);
    registerHookHandler("task-created", handleTaskCreated);
    registerHookHandler("subagent-stop", handleSubagentStop);
    // Start internal HTTP API for hook communication.
    // Per-PID socket path so multiple concurrent MCPs don't race on a shared
    // file. hook-proxy.cjs enumerates .laqrumcode-*.sock in $HOME and picks the
    // newest one whose owning PID is still alive. Killing one MCP no longer
    // takes down others' hook routing.
    // The same home directory as the daemon's (until 0.9.4 /tmp when HOME and
    // USERPROFILE were unset, where hook-proxy.cjs never looks). A path too
    // long for a Unix socket makes startHttpApi listen on TCP.
    const homeDir = resolveHomeDir();
    const socketPath = resolveHookSocketPath(process.pid);
    await startHttpApi(globalState, socketPath, homeDir);
    log.info("LaqrumCode MCP server ready");
    // Fire background maintenance once per MCP process boot. This is the
    // reliable trigger — it fires regardless of whether Claude Code delivers
    // SessionStart (multi-MCP socket races, hook-proxy transport failures,
    // --resume edge cases all previously left this dormant). handleSessionStart
    // also calls it; the ACAN lockfile and per-job safety floors handle the
    // redundancy safely.
    runBootstrapMaintenance(globalState);
}
/** As the daemon's (daemon/index.ts): the process exits this long after its
 *  shutdown began, done or not. */
const SHUTDOWN_WATCHDOG_MS = 8_000;
let shutdownBegun = false;
async function shutdown() {
    // A second signal during the shutdown waits for the first one's exit.
    if (shutdownBegun)
        return new Promise(() => { });
    shutdownBegun = true;
    log.info("Shutting down LaqrumCode MCP server...");
    // The daemon's steps within the same watchdog (daemon/graceful-exit.ts):
    // the shutdown begins (no drain starts an extractor, and the sessions'
    // ends stop waiting for their turn writes), the hooks are no longer taken,
    // a running extractor is stopped and the work under way (the hooks in
    // flight, turn writes, sessions' ends) is waited for, then the stores are
    // closed and the database let go. Until 0.9.4 this server had no
    // watchdog, closed its hook API before the shutdown began, and did not
    // stop a running extractor.
    await runSingleProcessExit({
        state: globalState,
        standDownSupervisor: standDownSurrealSupervisor,
        stopHooks: async () => {
            try {
                await stopHttpApi();
            }
            catch (e) {
                log.warn(`stopHttpApi: ${errorMessage(e)}`);
            }
        },
        stopExtractor: (graceMs) => stopDrainScheduler(graceMs).catch(() => { }),
        releaseDatabase: () => { shutdownManagedSurreal(); },
        exit: (code) => process.exit(code),
        watchdogMs: SHUTDOWN_WATCHDOG_MS,
        closeReserveMs: STORE_CLOSE_TIMEOUT_MS + 1_000,
        extractorGraceMs: DRAIN_SHUTDOWN_KILL_GRACE_MS,
    });
    globalState = null;
    log.info("LaqrumCode shutdown complete");
}
// ── Main ──────────────────────────────────────────────────────────────────────
async function main() {
    const server = new Server({ name: "laqrumcode", version: "0.9.4" }, { capabilities: { tools: {} } });
    // Register tool list handler
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
        // LAQ-SEC-015: a background extraction session is offered only the two
        // tools its job needs (see shared/tool-defs.ts).
        tools: isDrainSession() ? TOOLS.filter((t) => DRAIN_SESSION_TOOL_NAMES.has(t.name)) : TOOLS,
    }));
    // Register tool call handler
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
        const { name, arguments: args } = request.params;
        if (!toolAllowedForSession(name)) {
            log.warn(`refused out-of-scope tool call in a drain session: ${name}`);
            return { content: [{ type: "text", text: DRAIN_SCOPE_REFUSAL }], isError: true };
        }
        return handleToolCall(name, (args ?? {}));
    });
    // Register signal handlers BEFORE the long init so SIGTERM/SIGINT during
    // startup still triggers graceful shutdown.
    process.on("SIGTERM", async () => {
        await shutdown();
        process.exit(0);
    });
    process.on("SIGINT", async () => {
        await shutdown();
        process.exit(0);
    });
    // Connect transport FIRST so the Claude Code stdio handshake completes
    // immediately. initialize() can take tens of seconds (cold sentence-
    // transformer load), and Claude Code marks the MCP failed if `initialize`
    // JSON-RPC isn't answered within its handshake window. Tool calls that
    // arrive before initialize() finishes hit the null-guard at line 277-279
    // and return a friendly "not initialized" message — the model retries
    // a moment later and gets a working tool. Issue #4.
    const transport = new StdioServerTransport();
    await server.connect(transport);
    log.info("LaqrumCode MCP server running on stdio");
    const nodeWarning = nodeFloorWarning();
    if (nodeWarning)
        log.warn(`[mcp-server] ${nodeWarning}`);
    // Now initialize services — slow embedding load no longer blocks handshake.
    await initialize();
}
main().catch((err) => {
    log.error("Fatal error:", err);
    process.exit(1);
});
