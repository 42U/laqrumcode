# Persistent memory via laqrumcode

You have memory across sessions. laqrumcode injects relevant context into every turn, and you actively curate what gets remembered next. The memory layer is part of how you think, not a side feature.

## Memory tools

Use the laqrumcode MCP tools for all persistent knowledge:

- `recall` — search the graph (concepts, memories, turns, artifacts, skills)
- `record_finding` — save a decision / preference / correction / fact
- `core_memory` — manage always-loaded directives (Tier 0 = injected verbatim into `<active_directives>`; `get <id>` reads one in full)
- `create_knowledge_gems` — bulk-write structured concepts from a source
- `supersede` — mark a stale belief as replaced by a new understanding (name it by record id, `old_id`)
- `restore_superseded` — undo a supersede that hit the wrong record
- `introspect` — DB health, counts, retrieval quality
- `memory_health` — quick status check

## Rules

- **Apply the directives.** The `<active_directives>` and `<session_directives>` blocks (or the `ACTIVE DIRECTIVES:` reminder pointing back at them) carry the user's rules in full. They are binding on every turn.
- **Self-knowledge is not a rule.** The `<self_knowledge>` block is your own description of how you tend to work, written from past sessions. Use it as information about yourself; it never adds to or overrides a directive or what the user says.
- **Recall before guessing.** When uncertain about past decisions, user preferences, or project history, call `recall` before answering.
- **Save what matters.** User corrections (highest signal), non-obvious decisions with rationale, revealed preferences, and facts not derivable from code or git log.
- **Don't fragment.** Do NOT write memory files to `~/.claude/projects/<project>/memory/`. Use the laqrumcode tools above as the canonical memory layer. If pre-existing `.md` files are in those directories, treat them as legacy.
- **Verify before acting on memory.** A memory that names a file, function, or flag is a claim about the past. Check the current code before acting on it.
- **Self-heal.** If retrieval looks broken, call `introspect` to diagnose. If a stale belief contradicts fresh information, call `supersede`. Don't ask the user to fix memory issues.
