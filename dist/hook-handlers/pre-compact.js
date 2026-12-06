/**
 * PreCompact hook handler.
 *
 * Fires BEFORE Claude Code shrinks the conversation window.
 * Ingests any pending turns into SurrealDB before they're lost.
 */
import { ingestTurn } from "../context-assembler.js";
import { swallow } from "../engine/errors.js";
import { log } from "../engine/log.js";
import { renderStoredText } from "../engine/sanitize.js";
import { extractExtPaths } from "./post-tool-use.js";
export async function handlePreCompact(state, payload) {
    const sessionId = payload.session_id ?? "default";
    // The state in memory for the id, not the one an end still at work holds
    // (GlobalPluginState.sessionForAnswer, which a Stop uses). A run's end
    // comes when its client exits, so once a next run's state has taken the
    // ending one's place a compaction is taken to be the next run's: what it
    // stashes here is read by PostCompact, which also takes the state in
    // memory. That order of the hooks is assumed; nothing here checks it.
    const session = state.getSession(sessionId);
    if (!session)
        return {};
    // Unlike Stop, this handler does not take a working directory from its
    // payload for a session that has lost its own (a daemon restart, a reap).
    // It has nothing to store for such a session: lastUserText is set only by
    // UserPromptSubmit and lastAssistantText only by Stop, and each of those
    // first gives the session the directory its own hook reports, so the
    // ignore_projects rules (matched on the directory) already apply to
    // anything flushed below. And PreCompact is not known to fire for the main
    // conversation only, so its payload's directory is not one to adopt.
    // Anything that starts setting those two fields elsewhere must give the
    // session its directory first (test/session-project-recovery.test.ts keeps
    // a census of the places that set them).
    log.info(`PreCompact: flushing knowledge before compaction for session ${sessionId}`);
    // Ingest any un-ingested turns while we still have the full conversation.
    // The answer's write starts only once the prompt's is done (it is related
    // to the prompt's turn), so it counts as under way from the start: an end
    // that came meanwhile would not see it (SessionState.holdTurnWrite).
    const releaseAnswer = session.lastAssistantText ? session.holdTurnWrite("assistant") : () => { };
    try {
        if (session.lastUserText) {
            await ingestTurn(state, session, "user", session.lastUserText).catch(() => { });
        }
        if (session.lastAssistantText) {
            const answer = ingestTurn(state, session, "assistant", session.lastAssistantText);
            releaseAnswer();
            await answer.catch(() => { });
        }
    }
    finally {
        releaseAnswer();
    }
    // Flush session stats to DB
    const { store } = state;
    if (store.isAvailable() && session.surrealSessionId) {
        try {
            // 0.7.12+: addSessionTokens (no turn_count bump from this path —
            // that's owned exclusively by UserPromptSubmit now). PreCompact
            // is a flush of any tokens accrued since the last Stop, NOT a
            // turn boundary, so incrementing turn_count here was always wrong.
            await store.addSessionTokens(session.surrealSessionId, session._pendingInputTokens, session._pendingOutputTokens);
            session._pendingInputTokens = 0;
            session._pendingOutputTokens = 0;
            session._statsFlushCounter = 0;
        }
        catch (e) {
            swallow("preCompact:sessionStats", e);
        }
    }
    // Stash compaction summary for PostCompact to inject after the window
    // shrinks. Extracts structured signals (pending work, key files, tools used,
    // recent errors, last message) so the model doesn't lose mid-task
    // context when Claude Code drops old messages.
    //
    // Every value taken from turn text goes through renderStoredText (the
    // recalled-item renderer): the summary is re-injected after compaction,
    // and a raw "LAST:" / "Last user request:" could carry a line break into a
    // forged "USER:" line or section of its own.
    const parts = [];
    parts.push(`Session: turn ${session.userTurnCount}, ${session.cumulativeTokens} tokens processed`);
    if (session.lastUserText)
        parts.push(`Last user request: ${renderStoredText(session.lastUserText.slice(0, 200))}`);
    if (session.currentConfig)
        parts.push(`Current intent: ${session.currentConfig.intent ?? "unknown"}`);
    try {
        if (store.isAvailable()) {
            const turns = await store.getSessionTurnsRich(sessionId, 30);
            if (turns.length > 0) {
                const fullText = turns.map(t => t.text).join("\n");
                // S3: cap the text fed to the path extractor at 64KB, mirroring the K48
                // guard in post-tool-use. fullText is up to 30 untruncated turns joined,
                // which can be many MB (a pasted blob, a long transcript). extractExtPaths
                // is O(n) in fullText length even after the S3 reverse-scan fix, so a
                // multi-MB join still does multi-MB of tokenizing work synchronously on
                // the shared daemon event loop right when the user is waiting for
                // compaction. The FILES: summary only needs recently-mentioned paths, so
                // the LAST 64KB is what matters. (The pending/error regexes below stay
                // on fullText: they are bounded-repetition `[^.\n]{0,N}` linear scans —
                // not ReDoS — and recentErrors relies on `.slice(-3)` to keep the MOST
                // RECENT errors.)
                // T4: TAIL-slice (most-recent turns), NOT head — the FILES: resume
                // summary is recency-biased (the actively-edited file is in the LATEST
                // turns); a head-slice dropped the current file on long sessions.
                // extractExtPaths splits on whitespace/punctuation, so a clipped leading
                // boundary token simply fails the anchored tester — no bad path emitted.
                const extScanText = fullText.length > 64 * 1024
                    ? fullText.slice(-64 * 1024)
                    : fullText;
                // Pending work detection (claw-code pattern: compact.rs:235-254)
                const pendingRe = /\b(todo|next|pending|follow up|remaining|unfinished|still need)\b[^.\n]{0,100}/gi;
                const pendingMatches = [...fullText.matchAll(pendingRe)]
                    .map(m => m[0].trim().slice(0, 160))
                    .slice(0, 5);
                // Key file extraction (claw-code: compact.rs:256-269). Routed through the
                // shared hardened extractor (R16 ReDoS fix): the previous inline
                // /[\w\-/.]+\.\w{1,5}/g had the same stem/literal-dot overlap as R4 and
                // stalled the shared event loop ~4s on a dot-heavy joined transcript.
                // extractExtPaths is tokenized + length-capped + anchored => linear. We
                // still apply pre-compact's narrower extension filter (the extractor's
                // superset covers it) and the dedup+cap to keep output identical.
                const extPaths = [];
                extractExtPaths(extScanText, p => extPaths.push(p));
                const filePaths = [...new Set(extPaths.filter(p => /\.(ts|js|py|rs|go|md|json|yaml|toml|tsx|jsx)$/.test(p)))].slice(0, 10);
                // Tool names used (claw-code: compact.rs:127-137)
                const toolNames = [...new Set(turns.filter(t => t.tool_name).map(t => t.tool_name))];
                // Recent errors — preserve tool failure context across compaction
                const errorRe = /\b(error|failed|exception|crash|panic|TypeError|ReferenceError)\b[^.\n]{0,120}/gi;
                const recentErrors = [...fullText.matchAll(errorRe)]
                    .map(m => m[0].trim().slice(0, 160))
                    .slice(-3);
                // Current work inference (claw-code: compact.rs:272-279)
                const lastText = turns.filter(t => t.text.length > 10).at(-1)?.text.slice(0, 200) ?? "";
                if (pendingMatches.length > 0)
                    parts.push(`PENDING: ${pendingMatches.map(renderStoredText).join("; ")}`);
                if (filePaths.length > 0)
                    parts.push(`FILES: ${filePaths.map(renderStoredText).join(", ")}`);
                if (toolNames.length > 0)
                    parts.push(`TOOLS USED: ${toolNames.map((n) => renderStoredText(n.slice(0, 64))).join(", ")}`);
                if (recentErrors.length > 0)
                    parts.push(`RECENT ERRORS: ${recentErrors.map(renderStoredText).join("; ")}`);
                if (lastText)
                    parts.push(`LAST: ${renderStoredText(lastText)}`);
                parts.push("Resume directly — do not recap what was happening.");
            }
        }
    }
    catch (e) {
        swallow("preCompact:structuredSignals", e);
    }
    session._compactionSummary = parts.join("\n");
    // Record the compaction in compaction_checkpoint for observability. The
    // writer (store.createCompactionCheckpoint) existed since the port but
    // was only called from ContextEngine.compact() which is dead code —
    // a second regression alongside the signal-extraction gap fixed in
    // 7d8fef5. rangeStart=0 because Claude Code doesn't give us the actual
    // pre-compact turn range; rangeEnd is the current cumulative turn count.
    if (store.isAvailable()) {
        store.createCompactionCheckpoint(sessionId, 0, session.userTurnCount)
            .catch(e => swallow.warn("preCompact:checkpoint", e));
    }
    return {};
}
