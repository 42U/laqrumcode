import type { MemoryConfig } from "./config.js";
import type { SurrealStore } from "./surreal.js";
import type { EmbeddingService } from "./embeddings.js";
import type { AdaptiveConfig } from "./orchestrator.js";
import { makeCooldownState } from "./observability.js";

/** How long after it was last heard from a session still counts as running
 *  for the cleanup that a session start runs (deferred-cleanup.ts): that
 *  long its current row is left alone. The stale-session reaper's span. */
export const SESSION_RUNNING_GRACE_MS = 2 * 60 * 60_000;

/** Wait for the promises `list` gives, in rounds, each for those under way
 *  that no round before it waited for: one added during the wait is waited
 *  for by the next round, and the wait ends when a round finds none, when
 *  timeoutMs has passed, or when `until` settles, whichever comes first. A
 *  promise that rejects counts as settled. It never goes round without
 *  waiting: were a settled promise still listed, waiting for every listed one
 *  again would never yield to the event loop, and no timer, its own bound
 *  included, would fire. */
export async function settleInRounds(
  list: () => Iterable<Promise<unknown>>,
  timeoutMs: number,
  until?: Promise<unknown>,
): Promise<void> {
  const waited = new Set<Promise<unknown>>();
  const next = () => [...list()].filter((p) => !waited.has(p));
  let round = next();
  if (round.length === 0) return;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = new Promise<void>((resolve) => {
    timer = setTimeout(() => { stopped = true; resolve(); }, Math.max(0, timeoutMs));
    timer.unref?.();
    const halt = () => { stopped = true; resolve(); };
    until?.then(halt, halt);
  });
  try {
    while (!stopped && round.length > 0) {
      for (const p of round) waited.add(p);
      await Promise.race([Promise.allSettled(round), stop]);
      round = next();
    }
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// --- Per-session mutable state ---

const DEFAULT_TOOL_LIMIT = 10;

/** Per-session mutable state: turn counters, daemon refs, 5-pillar IDs, and adaptive config. */
export class SessionState {
  readonly sessionId: string;
  readonly sessionKey: string;

  // Turn tracking
  lastUserTurnId = "";
  lastAssistantTurnId = "";
  lastUserText = "";
  lastAssistantText = "";
  /** Embedding of last user message from ingest — reused in buildContextualQueryVec to avoid re-embedding. */
  lastUserEmbedding: number[] | null = null;
  toolCallCount = 0;
  toolLimit = DEFAULT_TOOL_LIMIT;
  toolCallsSinceLastText = 0;
  softInterrupted = false;
  turnStartMs = Date.now();
  /** When a hook of this session last arrived (GlobalPluginState.getSession
   *  sets it, and the session-start hook). Unlike turnStartMs it moves during
   *  a turn, with every tool call's hooks. A tool call itself does not set
   *  it: that arrives under the id its client had when the client started,
   *  which a /clear or a resume in the same client leaves behind. */
  lastSeenMs = Date.now();
  userTurnCount = 0;

  /** Set when the session's end begins (handleSessionEnd). A session start or
   *  a prompt of the same id that comes while that end is still running
   *  belongs to the next run of the conversation (a resume): it gets a
   *  SessionState of its own (GlobalPluginState.getOrCreateSession with
   *  replaceEnding), and the end keeps the row, task, project and counts of
   *  the run it ends. Until 0.9.4 the next run took this state over: the end
   *  then queued its extraction under the new run's row, left its own row's
   *  claim open, and dropped the new run's state from memory. */
  ending = false;

  /** Made by a session start or a prompt that came while the previous run's
   *  end was still running (getOrCreateSession with replaceEnding). Its row
   *  is a new one, never the conversation's newest: that is the ending run's,
   *  which its end may not have claimed yet. */
  afterEnd = false;

  /** The session's end while it is running (handleSessionEnd), cleared when
   *  it settles. A second SessionEnd of the run meanwhile is the same end and
   *  gets this promise: until 0.9.4 it lost the claim to the first, removed
   *  the state from memory while the first was still waiting for the run's
   *  turns, and a Stop of the run that came after that was not stored. */
  endInFlight?: Promise<unknown>;

  /** The turn writes of this session that are still under way (ingestTurn
   *  registers each one, and holdTurnWrite one whose hook has not started it
   *  yet), with the role of the turn. UserPromptSubmit does not wait for its
   *  prompt's write, which can end after the hook has answered, and the answer
   *  of a turn can still be on its way once its Stop hook has timed out; until
   *  a turn is stored, no count of stored turns, nor userTurnCount, includes
   *  it. The session's end waits for these before it counts
   *  (settleTurnWrites). */
  private readonly turnWrites = new Map<Promise<unknown>, "user" | "assistant">();

  /** Register a turn write of this session; it is dropped once it settles,
   *  either way. The caller keeps its own rejection handling. */
  trackTurnWrite(role: "user" | "assistant", write: Promise<unknown>): void {
    this.turnWrites.set(write, role);
    const done = () => { this.turnWrites.delete(write); };
    write.then(done, done);
  }

  /** Count a turn write of this session as under way before it has started.
   *  The hook that will write the turn calls this as soon as it has the
   *  session, and calls the function it returns once the write is registered
   *  (ingestTurn, which registers it before it returns) or once it knows there
   *  is nothing to write. Meanwhile the hook may await other work (the
   *  session's project, its row, its working directory), and an end that came
   *  then would not see the turn at all. The mark is dropped at once when the
   *  function is called, so a turn is never counted as two; calling it again
   *  does nothing. */
  holdTurnWrite(role: "user" | "assistant"): () => void {
    let resolveHold!: () => void;
    const hold = new Promise<void>((resolve) => { resolveHold = resolve; });
    this.trackTurnWrite(role, hold);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.turnWrites.delete(hold);
      resolveHold();
    };
  }

  /** How many of this session's turn writes are still under way; with a role,
   *  those of that role only. */
  turnWritesUnderWay(role?: "user" | "assistant"): number {
    if (!role) return this.turnWrites.size;
    let n = 0;
    for (const r of this.turnWrites.values()) if (r === role) n++;
    return n;
  }

  /** Wait until none of this session's turn writes is under way, those that
   *  start meanwhile included (a held turn whose write then starts), or until
   *  timeoutMs has passed, or until `until` settles (a shutdown that has
   *  begun: GlobalPluginState.shutdownSignal), whichever comes first. A write
   *  that fails counts as settled. A write that has settled leaves the map
   *  (trackTurnWrite); the wait goes in rounds (settleInRounds). */
  async settleTurnWrites(timeoutMs: number, until?: Promise<unknown>): Promise<void> {
    await settleInRounds(() => this.turnWrites.keys(), timeoutMs, until);
  }

  /** Monotonic count of UserPromptSubmit events handled for this session.
   *  Unlike userTurnCount (bumped asynchronously after the turn row lands) this
   *  increments synchronously at the top of the hook, so context assembly can
   *  rely on it. Never reset. Drives the directive refresh cadence. */
  promptSeq = 0;
  /** promptSeq at which the FULL <active_directives>/<session_directives>
   *  blocks were last injected. -1 = never in this context window. */
  directivesInjectedAtSeq = -1;
  /** How many entries each tier carried at the last full injection — rendered
   *  into the per-turn reminder line so the model knows what it has in context. */
  directivesInjectedCounts = { tier0: 0, tier1: 0 };
  /** Which soul the last full directive delivery assumed: "legacy" (the
   *  pre-migration soul rows rendered in tier 0) or "v2" (<self_knowledge>).
   *  A change forces a re-delivery so the two never coexist as current. */
  soulRenderMode?: "legacy" | "v2";
  /** promptSeq at which <self_knowledge> was last injected. */
  soulInjectedAtSeq = -1;

  // Cumulative session token tracking (for mid-session cleanup trigger)
  cumulativeTokens = 0;
  lastCleanupTokens = 0;
  midSessionCleanupThreshold = 25_000;

  // Stats batching (accumulated in-memory, flushed every 5 responses)
  _pendingInputTokens = 0;
  _pendingOutputTokens = 0;
  _statsFlushCounter = 0;

  // Current adaptive config (set by orchestrator preflight each turn)
  currentConfig: AdaptiveConfig | null = null;

  // Turn-boundary telemetry — stashed at preflight, consumed at Stop to
  // drive postflight() which writes orchestrator_metrics. Without these
  // fields postflight had nothing to work with across hook boundaries, so
  // orchestrator_metrics stayed at 0 rows despite the writer being intact.
  _pendingPreflight: import("./orchestrator.js").PreflightResult | null = null;
  _pendingPreflightAt = 0;
  _pendingPreflightInput = "";
  _turnToolCalls = 0;
  _turnTokensInStart = 0;
  _turnTokensOutStart = 0;

  // Subagent tracking — map tool_use_id → subagent record id so SubagentStop
  // can find the row written by PreToolUse(Agent) and mark it complete.
  readonly _activeSubagents = new Map<string, string>();

  // Pending tool args for artifact tracking
  readonly pendingToolArgs = new Map<string, unknown>();

  // First-touch edit-gate state (0.7.47+). In-memory cache of file paths
  // and bash-command patterns the gate has cleared this session. Wiped on
  // idle timeout (default 30min, configurable via LAQRUMCODE_GATE_TIMEOUT_MS).
  // Internal — do not inspect from outside engine/hooks/edit-gates.ts.
  readonly _editGateChecked = new Set<string>();
  _editGateLastActivity = 0;

  // Paths the agent has touched via file-aware tools (Read/Edit/Write/
  // MultiEdit) anywhere in this session. Populated by pre-tool-use.ts at
  // the top of every handler call so the edit-gate's "investigated" check
  // resolves immediately when a Read precedes an Edit in the same response
  // — at that point neither the Read nor the Edit has been ingested into
  // the turn table yet (Stop is what writes assistant tool I/O), so the
  // cold-path turn.text query would otherwise miss them. 0.7.48 fix.
  readonly _observedFilePaths = new Set<string>();

  /** K48: hard cap on {@link _observedFilePaths}. The Set is fed by every
   *  Read/Edit/Write (pre-tool-use) AND by path-extraction over Grep/Glob/
   *  recall result text (post-tool-use) — a single multi-thousand-match Grep
   *  can balloon it, and on a long-lived session it only ever grows. The
   *  edit-gate ("has this path been investigated?") only needs RECENTLY
   *  observed paths, so we keep the most-recent {@link OBSERVED_PATHS_CAP}
   *  and evict oldest. JS Set preserves insertion order, so the first key is
   *  the oldest. */
  static readonly OBSERVED_PATHS_CAP = 2000;

  /** Insert a path into {@link _observedFilePaths}, evicting oldest entries
   *  (FIFO) once the cap is exceeded. Re-inserting an existing path does NOT
   *  refresh its recency (Set semantics) — acceptable here since the gate only
   *  cares about membership, and any path re-touched will be re-added on its
   *  next Read anyway. */
  observeFilePath(path: string): void {
    const set = this._observedFilePaths;
    set.add(path);
    while (set.size > SessionState.OBSERVED_PATHS_CAP) {
      const oldest = set.values().next().value;
      if (oldest === undefined) break;
      set.delete(oldest);
    }
  }

  // Post-push CI reminder: set by PostToolUse when a Bash call contains
  // "git push", consumed by Stop to inject a Tier-0 reminder telling the
  // agent to verify CI before declaring done. Structural gate — the agent
  // can't skip it because it fires automatically.
  _pushDetected = false;

  // Tool call optimization state (claw-code patterns)
  /** Query vector from this turn's context retrieval — used to detect redundant recall calls. */
  lastQueryVec: number[] | null = null;
  /** Summary of what graphTransformContext injected — shown in the redundant-recall notice. */
  lastRetrievalSummary = "";
  /** Tracks which static context sections the model has already seen in the conversation window.
   *  Persists across turns (NOT cleared in resetTurn) — cleared only when messages drop from window. */
  readonly injectedSections = new Set<string>();

  // 5-pillar IDs (populated at bootstrap)
  agentId = "";
  projectId = "";
  taskId = "";
  surrealSessionId = "";
  /** Set once the database has definitely said this session has no recorded
   *  project (project-identity.recoverSessionProject), so a project-less
   *  session is not looked up again on every tool call. */
  projectRecoveryMissed = false;

  /** 0.7.31: turn number on which the Reflexion grounding-nudge most recently
   *  fired. Used to apply a 1-turn cooldown so we don't nag the model when
   *  it ignores high-salience items twice in a row. -1 sentinel = never. */
  lastReflexionFireTurn = -1;

  // Cross-concern state (set by hook handlers, consumed by context assembly)
  /** Structured summary stashed after compaction for next assemble() injection. */
  _compactionSummary?: string;
  /** Promise resolving to wakeup briefing text (synthesized at session start). */
  _wakeupPromise?: Promise<string | null>;
  /** The wakeup went out in the SessionStart briefing. It is delivered on ONE
   *  channel only: the first prompt includes it only when SessionStart could
   *  not (the synthesis outran SessionStart's wait). */
  _wakeupDelivered?: boolean;
  /** The (sanitised) wakeup text placed in the context now being split into
   *  hook parts. It counts as delivered only once the splitter confirms its
   *  lines were kept (settleWakeupDelivery); until then this is set. */
  _wakeupInContext?: string;
  /** A delivery attempt was dropped (tail overflow, or a hook that ran past
   *  its client budget): prompts after the first may carry the wakeup until
   *  one delivery is confirmed. */
  _wakeupRetry?: boolean;
  /** Graduation celebration payload for context injection. */
  _graduationCelebration?: {
    qualityScore: number;
    volumeScore: number;
    soulSummary: string;
  };
  /** Whether workspace has files from the default context engine that can be migrated. */
  _hasMigratableFiles?: boolean;
  /** This session's own working directory, as reported by Claude Code in the
   *  hook payload. The daemon is shared by every session on the host, so its
   *  own cwd says nothing about which project a given session is in. */
  cwd?: string;
  /** Cached previous-session turns (stable within a session). */
  _cachedPrevTurns?: { role: string; text: string; tool_name?: string; timestamp: string }[];
  /** Prefetch promise for previous-session turns — fires at session start, awaited in ensureRecentTurns. */
  _prevTurnsPrefetch?: Promise<{ role: string; text: string; tool_name?: string; timestamp: string }[]>;

  constructor(sessionId: string, sessionKey: string) {
    this.sessionId = sessionId;
    this.sessionKey = sessionKey;
  }

  /** Reset per-turn counters at the start of each prompt. */
  resetTurn(): void {
    this.toolCallCount = 0;
    this.toolLimit = DEFAULT_TOOL_LIMIT;
    this.toolCallsSinceLastText = 0;
    this.softInterrupted = false;
    this.turnStartMs = Date.now();
    this.lastRetrievalSummary = "";
    // NOTE: lastQueryVec, injectedSections, promptSeq and the directive
    // bookkeeping are NOT cleared here — they persist across turns within the
    // session (PostCompact clears injectedSections when the window is rebuilt).
  }
}

// --- Global plugin state (shared across all sessions) ---

/**
 * Callback signature for session-removal hooks.
 *
 * Fired synchronously from {@link GlobalPluginState.removeSession} and from
 * {@link GlobalPluginState.reapStaleSessions} right after the session is
 * deleted from the in-memory map. Receives both the Claude Code-issued
 * `sessionId` (which is reused across SessionEnd→SessionStart for resumes
 * of the same conversation, so any string-keyed module-scoped map keyed by
 * it MUST clear on this callback) and the Surreal record id
 * `surrealSessionId` (which is unique per session row in the DB and may be
 * the empty string if the session was removed before bootstrap completed).
 *
 * Callbacks must not throw — errors are caught and logged but cannot block
 * the removal. Callbacks must be cheap and synchronous; the registry runs
 * inline on the hot SessionEnd path.
 */
export type SessionRemovedCallback = (
  sessionId: string,
  surrealSessionId: string,
) => void;

/** Singleton shared state: config, SurrealDB store, embedding service, and session map. */
export class GlobalPluginState {
  readonly config: MemoryConfig;
  readonly store: SurrealStore;
  /** Optional dedicated connection for heavy maintenance jobs, isolating them
   *  from the hook-serving `store` socket (a maintenance deadline/zombie-reconnect
   *  cannot reject in-flight hook queries). Set by the daemon after boot; callers
   *  fall back to `store` when it is absent or not yet available. */
  maintenanceStore?: SurrealStore;
  readonly embeddings: EmbeddingService;
  workspaceDir?: string;
  schemaApplied = false;
  private sessions = new Map<string, SessionState>();

  /** States the next run of their conversation replaced while their end was
   *  still running (getOrCreateSession, replaceEnding), by session key, until
   *  that end settles (endSettled). A Stop of the ending run that comes after
   *  the replacement belongs here, not to the next run (sessionForAnswer). */
  private readonly endingSessions = new Map<string, SessionState>();

  private shutdownBegun = false;
  private resolveShutdown!: () => void;
  /** Settles when a shutdown begins (beginShutdown). A session's end stops
   *  waiting for its turn writes then, so that it claims, queues and closes
   *  its row while the daemon still waits for it: until 0.9.4 an end could
   *  wait ten seconds for a write while the shutdown waited three. */
  readonly shutdownSignal: Promise<void> = new Promise<void>((resolve) => { this.resolveShutdown = resolve; });

  /** K1 backstop: hard cap on the in-memory sessions Map. The periodic reaper
   *  ({@link reapStaleSessions}, armed from daemon/index.ts) handles the normal
   *  case, but a deterministic leak (a code path that creates sessions faster
   *  than SessionEnd removes them, or SessionEnd never firing) would otherwise
   *  grow this Map without bound on a long-lived per-host daemon → OOM. When a
   *  new session would exceed the cap we evict the OLDEST entry (Map preserves
   *  insertion order) and fire onSessionRemoved so dependent module-scoped maps
   *  GC too. Co-located Claude Code installs run a handful of sessions; 512 is
   *  far above any legitimate steady state. Override via LAQRUMCODE_MAX_SESSIONS. */
  private readonly maxSessions =
    Number(process.env.LAQRUMCODE_MAX_SESSIONS) > 0
      ? Number(process.env.LAQRUMCODE_MAX_SESSIONS)
      : 512;

  // Anomaly cooldown state (in-memory, resets on MCP restart). Per-flag
  // last-fired timestamps prevent spamming the model with the same alert
  // every turn while the underlying condition persists.
  readonly observabilityCooldown = makeCooldownState();

  // Last day (YYYY-MM-DD) the daily rollup pass ran. Stop hook checks this
  // against the current day; if different, fires rollup for the prior day.
  // Turn-driven rather than timer-driven — no setInterval drift in long
  // processes, no firing on idle MCPs.
  lastRollupDay = "";

  /**
   * Registry of cleanup callbacks invoked by {@link removeSession} and
   * {@link reapStaleSessions}. Modules that own session-keyed state living
   * OUTSIDE the {@link SessionState} instance (e.g. module-scoped
   * `Map<sessionId, ...>` such as `tier0WritesPerSession` in
   * `engine/tools/core-memory.ts`) MUST register a callback via
   * {@link onSessionRemoved} so their map entry is cleared when the
   * session ends. Otherwise the entry leaks across SessionEnd→SessionStart
   * for the same `sessionId` (Claude Code reuses ids on resume) and
   * bleeds counters/state into a session that thinks it's fresh.
   *
   * State that lives directly on the {@link SessionState} instance
   * (`pendingToolArgs`, `_activeSubagents`, `_pendingPreflight`,
   * `_pendingInputTokens`, `_pushDetected`, etc.) does NOT need a
   * callback — deleting the map entry drops the only strong reference, so
   * GC reclaims those maps with the instance.
   */
  private readonly sessionRemovedCallbacks = new Set<SessionRemovedCallback>();

  /**
   * R3: registry of detached "fire-and-forget" background promises that the
   * graceful-shutdown path must drain before disposing shared resources.
   *
   * The Stop hook kicks off {@link import("./retrieval-quality.js").evaluateRetrieval}
   * fire-and-forget so the user-visible turn boundary isn't blocked on the
   * cross-encoder. But that work writes the LAST turn's ACAN rows
   * (retrieval_outcome + turn_score). The server's in-flight drain only counts
   * RPCs still executing in dispatchLine — the Stop RPC has already returned by
   * the time the eval runs, so the drain skipped it, and gracefulCleanup raced
   * straight into disposeReranker()/shutdownManagedSurreal({force}), tearing the
   * reranker and DB out from under the in-flight eval and losing those rows.
   *
   * Register the promise here; gracefulCleanup awaits {@link awaitPendingTasks}
   * (bounded) BEFORE disposing the reranker / force-closing Surreal. Entries
   * self-remove on settle so the Set never grows unbounded on a long-lived
   * daemon (the same per-host leak class this round of hardening targets).
   */
  private readonly pendingTasks = new Set<Promise<unknown>>();

  constructor(
    config: MemoryConfig,
    store: SurrealStore,
    embeddings: EmbeddingService,
  ) {
    this.config = config;
    this.store = store;
    this.embeddings = embeddings;
  }

  /** Get or create a SessionState for the given session key. With
   *  replaceEnding (a session start, a prompt), a state whose end is still
   *  running (SessionState.ending) is let go as removeSession would, and the
   *  caller gets a new one: the next run of the conversation. The end keeps
   *  its own reference to the old one. */
  getOrCreateSession(sessionKey: string, sessionId: string, opts: { replaceEnding?: boolean } = {}): SessionState {
    let session = this.sessions.get(sessionKey);
    let afterEnd = false;
    if (session?.ending && opts.replaceEnding) {
      this.sessions.delete(sessionKey);
      // Its end, while it runs, still holds it: a late Stop of that run is
      // stored on it (sessionForAnswer).
      if (session.endInFlight) this.endingSessions.set(sessionKey, session);
      this.fireSessionRemovedCallbacks(session.sessionId, session.surrealSessionId);
      session = undefined;
      afterEnd = true;
    }
    if (!session) {
      // K1 backstop: evict the COLDEST session(s) before inserting a new one if
      // we're at the cap. Fires onSessionRemoved for each eviction so
      // module-scoped session-keyed maps clear too (same contract as
      // removeSession / reapStaleSessions). Guards against an unbounded Map on
      // a long-lived daemon when normal removal lags or stalls.
      //
      // R7: eviction targets the least-recently-ACCESSED entry, not the
      // oldest-by-creation. We maintain LRU recency by deleting+re-setting on
      // every access (the existing-session branch below and getSession), so
      // sessions.keys().next() yields the genuinely coldest entry — the same
      // delete+re-insert trick embeddings.ts uses for its L1 cache. Without
      // this the cap dropped the longest-LIVED active session first (FIFO),
      // silently resetting a live mid-conversation session.
      //
      // A state whose end is running can be evicted too. A prompt of the
      // next run with no session start then makes a state that is not marked
      // afterEnd, and is put on the conversation's newest open row: the
      // ending run's if its end has not claimed it yet. With a row, the end's
      // first database call is that claim, and a row a session's own end has
      // claimed is never given to a new run (SurrealStore.ensureSessionRow);
      // the cap would have to be reached during that one call.
      while (this.sessions.size >= this.maxSessions) {
        const coldestKey = this.sessions.keys().next().value;
        if (coldestKey === undefined) break;
        const evicted = this.sessions.get(coldestKey);
        this.sessions.delete(coldestKey);
        if (evicted) {
          this.fireSessionRemovedCallbacks(evicted.sessionId, evicted.surrealSessionId);
        }
      }
      session = new SessionState(sessionId, sessionKey);
      session.afterEnd = afterEnd;
      session.midSessionCleanupThreshold = this.config.thresholds.midSessionCleanupThreshold;
      this.sessions.set(sessionKey, session);
    } else {
      // R7: refresh LRU recency — move this key to the most-recent position so
      // the cap eviction above never drops an actively-used session.
      this.sessions.delete(sessionKey);
      this.sessions.set(sessionKey, session);
    }
    return session;
  }

  /** The end of the run this state belongs to has settled (handleSessionEnd):
   *  the state no longer has an end in flight, and is no longer where a late
   *  Stop of that run goes. Only the end named by `end` clears it. */
  endSettled(sessionKey: string, session: SessionState, end: Promise<unknown>): void {
    if (session.endInFlight !== end) return;
    session.endInFlight = undefined;
    if (this.endingSessions.get(sessionKey) === session) this.endingSessions.delete(sessionKey);
  }

  /** The state a Stop of this id belongs to. A Stop answers a prompt of its
   *  own run; when the state in memory is a next run that has had no prompt
   *  yet (none counted, none under way) while the previous run's end is still
   *  running, the Stop is that run's: its answer is stored on that run's row
   *  and counted by its end, and the next run's token counts and staged
   *  metrics are left alone. Until 0.9.4 such a Stop was taken for the next
   *  run's. */
  sessionForAnswer(sessionKey: string): SessionState | undefined {
    const ending = this.endingSessions.get(sessionKey);
    const session = this.getSession(sessionKey);
    if (ending && (!session || (session.promptSeq === 0 && session.turnWritesUnderWay("user") === 0))) return ending;
    return session;
  }

  /** Whether an end of this conversation is still running: the end of the
   *  state in memory, or of one the next run replaced (endingSessions). */
  endInFlightFor(sessionKey: string): boolean {
    return this.endingSessions.has(sessionKey) || this.sessions.get(sessionKey)?.endInFlight !== undefined;
  }

  /** Current number of live in-memory sessions. Exposed for the periodic
   *  reaper's logging and for tests asserting the K1 size cap. */
  get sessionCount(): number {
    return this.sessions.size;
  }

  /** Get an existing session by key. */
  getSession(sessionKey: string): SessionState | undefined {
    const session = this.sessions.get(sessionKey);
    if (session !== undefined) {
      // R7: refresh LRU recency on every read so the K1 size-cap eviction in
      // getOrCreateSession drops the genuinely coldest session, not the oldest
      // by insertion order. Every hook (Stop/PostToolUse/…) routes through here,
      // so an actively-used session keeps getting bumped to the most-recent slot
      // and survives the cap. Delete+re-set is the same O(1) LRU bump pattern in
      // embeddings.ts's L1 cache.
      this.sessions.delete(sessionKey);
      this.sessions.set(sessionKey, session);
      session.lastSeenMs = Date.now();
    }
    return session;
  }

  /**
   * The current session row of each session that is running, as far as this
   * process can tell: a hook of it arrived within SESSION_RUNNING_GRACE_MS.
   * The cleanup that a session start runs leaves these rows alone.
   *
   * Empty after a daemon restart, and a session is not known here again
   * before its next prompt; the store's own test (getOrphanedSessions) covers
   * that time. In the in-process server only this process's session can be
   * listed. A session left open and silent for longer is not listed: its row
   * is cleaned up, and its next prompt opens the row again.
   */
  runningSessionRowIds(now = Date.now()): string[] {
    const rows: string[] = [];
    for (const session of this.sessions.values()) {
      if (session.surrealSessionId && now - session.lastSeenMs <= SESSION_RUNNING_GRACE_MS) {
        rows.push(session.surrealSessionId);
      }
    }
    return rows;
  }

  /**
   * Register a callback to run when a session is removed (via SessionEnd
   * or stale-session reaping). Use this from modules that own
   * session-keyed state living outside the {@link SessionState} instance,
   * so the entry is cleared on session-end and doesn't bleed into the
   * next session with the same id.
   *
   * Returns a disposer that unregisters the callback. Callers that
   * register once at module load typically discard the disposer; tests
   * should call it to avoid cross-test contamination.
   *
   * Example (from `engine/tools/core-memory.ts` — NOT yet wired):
   * ```ts
   * state.onSessionRemoved((sessionId) => {
   *   tier0WritesPerSession.delete(sessionId);
   * });
   * ```
   */
  onSessionRemoved(callback: SessionRemovedCallback): () => void {
    this.sessionRemovedCallbacks.add(callback);
    return () => {
      this.sessionRemovedCallbacks.delete(callback);
    };
  }

  /**
   * Remove a session from the map and fire every registered
   * {@link onSessionRemoved} callback so module-scoped session-keyed state
   * gets cleared too. In-memory state hanging off the SessionState
   * instance (subagent map, pendingToolArgs, _pendingPreflight, etc.)
   * is freed when the map entry drops its last strong reference; module-
   * scoped maps keyed by sessionId string must be cleared via callback.
   *
   * Callback errors are caught and never block removal — a single buggy
   * callback shouldn't strand other modules in a half-cleaned state.
   */
  removeSession(sessionKey: string, only?: SessionState): void {
    const session = this.sessions.get(sessionKey);
    // With `only`, the entry goes only while it is still that state: a
    // session's end passes its own, which the next run of the conversation
    // may have replaced meanwhile (getOrCreateSession, replaceEnding).
    if (only && session !== only) return;
    this.sessions.delete(sessionKey);
    if (!session) return;
    this.fireSessionRemovedCallbacks(session.sessionId, session.surrealSessionId);
  }

  /**
   * Reap sessions that have been idle for longer than maxAgeMs.
   *
   * Idle is counted from the session's last hook (lastSeenMs), since 0.9.4.
   * Until then it was counted from the start of its turn, so a session in one
   * turn of more than maxAgeMs was dropped between two tool calls unless one
   * of the guards below held it. A session that is not in this map is not
   * named to the cleanup of a session start (runningSessionRowIds), and has
   * no state for its Stop or its end to work with: its row was taken while
   * it ran. The default is the span runningSessionRowIds goes by, so a
   * session that is listed there is never dropped here.
   *
   * R13: the bare turnStartMs-age test could drop a session that is still
   * LIVE — a long agentic turn (turnStartMs is only reset at turn start, so a
   * single multi-hour turn looks "stale") or a session whose client socket is
   * still attached. Reaping such a session orphans its subagent rows and
   * unconsumed pending tool args, and resets mid-conversation state. We add two
   * guards, both fail-safe (skip-on-doubt — never reap when liveness is
   * uncertain):
   *
   *   1. {@link isLive} — daemon threads in a predicate backed by the set of
   *      session ids whose client socket is currently attached (server.clients).
   *      A session with a live socket is never idle, regardless of turn age.
   *
   *   2. in-progress turn — a non-empty {@link SessionState._activeSubagents} or
   *      {@link SessionState.pendingToolArgs} means a turn is mid-flight (a
   *      subagent hasn't reported SubagentStop, or a PreToolUse stashed args a
   *      PostToolUse hasn't consumed). Reaping here would strand those rows.
   *
   * isLive is matched against {@link SessionState.sessionId} (the Claude Code
   * session id the attached client reports), NOT the map key — the two differ
   * for daemon tool calls that key by sessionId-as-sessionKey but the contract
   * is the sessionId identity either way.
   */
  reapStaleSessions(
    maxAgeMs = SESSION_RUNNING_GRACE_MS,
    isLive?: (sessionId: string) => boolean,
  ): number {
    const now = Date.now();
    let reaped = 0;
    for (const [key, session] of this.sessions) {
      if (now - Math.max(session.turnStartMs, session.lastSeenMs) <= maxAgeMs) continue;
      // Guard 1: client socket still attached → not idle, never reap.
      if (isLive && isLive(session.sessionId)) continue;
      // Guard 2: a turn is in progress (unfinished subagent / unconsumed tool
      // args) → reaping would orphan those rows. Skip until the turn settles.
      if (session._activeSubagents.size > 0 || session.pendingToolArgs.size > 0) continue;
      this.sessions.delete(key);
      this.fireSessionRemovedCallbacks(session.sessionId, session.surrealSessionId);
      reaped++;
    }
    return reaped;
  }

  /**
   * Invoke every registered session-removed callback. Errors are swallowed
   * after a console.error so a bad callback can't strand the cleanup or
   * abort an end-of-session flush. Intentionally synchronous — the hot
   * SessionEnd path can't afford an extra microtask per callback.
   */
  private fireSessionRemovedCallbacks(sessionId: string, surrealSessionId: string): void {
    for (const callback of this.sessionRemovedCallbacks) {
      try {
        callback(sessionId, surrealSessionId);
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error("[state] onSessionRemoved callback threw:", err);
      }
    }
  }

  /**
   * R3: register a detached background promise that {@link awaitPendingTasks}
   * (called from the daemon's graceful shutdown) should drain before shared
   * resources are torn down. The promise is removed from the set when it
   * settles — register-and-forget; callers keep their own `.catch`. Swallows
   * the rejection here too so a rejected detached task can't surface as an
   * unhandledRejection just because we held a second reference to it.
   */
  registerPendingTask(p: Promise<unknown>): void {
    this.pendingTasks.add(p);
    const done = () => { this.pendingTasks.delete(p); };
    p.then(done, done);
  }

  /** Number of detached background tasks not yet settled. Exposed for tests. */
  get pendingTaskCount(): number {
    return this.pendingTasks.size;
  }

  /**
   * R3: wait for the registered detached tasks, bounded by timeoutMs so a
   * wedged task can't hang shutdown past the daemon's 8s watchdog. A rejected
   * task counts as settled. Tasks registered during the wait (a hook in
   * flight that starts a turn write, an end that registers itself) are waited
   * for too, in rounds (settleInRounds); until 0.9.4 only those registered
   * when the wait began were.
   */
  async awaitPendingTasks(timeoutMs = 3_000): Promise<void> {
    await settleInRounds(() => this.pendingTasks, timeoutMs);
  }

  /** A shutdown has begun: the sessions' ends stop waiting for their turn
   *  writes (shutdownSignal). Called first by the daemon's graceful exit and
   *  by drainAndShutdown. */
  beginShutdown(): void {
    if (this.shutdownBegun) return;
    this.shutdownBegun = true;
    this.resolveShutdown();
  }

  get isShuttingDown(): boolean {
    return this.shutdownBegun;
  }

  /**
   * The single-process server's shutdown (mcp-server.ts): begin the shutdown,
   * wait for the registered tasks (the hooks in flight, the turn writes and
   * session ends under way, Stop's retrieval evaluation), maxWaitMs at most,
   * then close the shared resources (shutdown). Until 0.9.4 this server
   * waited for none of it. The daemon's graceful exit runs the same steps
   * within its watchdog's deadline (daemon/graceful-exit.ts).
   */
  async drainAndShutdown(maxWaitMs = 3_000): Promise<void> {
    this.beginShutdown();
    await this.awaitPendingTasks(maxWaitMs);
    await this.shutdown();
  }

  /** Shut down all shared resources: the two stores first, together (each
   *  bounded by STORE_CLOSE_TIMEOUT_MS), then the embedding model. Until
   *  0.9.4 the model went first, and freeing it waits for an embedding still
   *  being computed (a turn's, cut off by the shutdown), which could take the
   *  stores' time before the watchdog. */
  async shutdown(): Promise<void> {
    this.beginShutdown();
    this.sessions.clear();
    this.endingSessions.clear();
    await Promise.allSettled([
      this.maintenanceStore ? this.maintenanceStore.dispose() : Promise.resolve(),
      this.store.dispose(),
    ]);
    await this.embeddings.dispose();
  }
}
