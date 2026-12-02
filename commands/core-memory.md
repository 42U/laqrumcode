---
description: Manage always-loaded memory directives
argument-hint: "[list|get|add|update|deactivate] [args]"
allowed-tools: ["mcp__plugin_laqrumcode_laqrumcode__core_memory", "AskUserQuestion"]
---

Manage LaqrumCode core memory directives — persistent entries injected verbatim into every conversation.

Parse $ARGUMENTS for the action:
- `list` (default) — show all core memory entries with tier, category, priority and size (text is previewed, not full)
- `get [id]` — print ONE entry's full text (use this to read a rule the list only previews)
- `add [text]` — add a new directive. If text is missing, ask the user for: text, category (identity/rules/tools/operations/general), tier (0=always, 1=session), and priority (0-100)
- `update [id] [text]` — update an existing directive by ID
- `deactivate [id]` — deactivate a directive by ID

For `add` without full arguments, use AskUserQuestion to gather the required information. Tier 0 entries are injected in full into the `<active_directives>` block — warn the user to use them sparingly and to keep each one self-contained. Tier 0 rules are admitted up to 60,000 characters in total (always delivered in full, first); tier 1 up to 20,000 per session. A write that would not fit is refused with the entries to shorten or deactivate — nothing is ever dropped silently. The categories `soul` and `persona` are reserved: the agent's self-knowledge is not a directive and lives in its own non-binding `<self_knowledge>` block.
