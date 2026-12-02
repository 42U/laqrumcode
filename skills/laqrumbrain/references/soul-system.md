# Soul Graduation System

## Gates (8 total: 7 volume + 1 quality — ALL must be met)

| # | Threshold | Description |
|---|-----------|-------------|
| 1 | 15+ sessions | Completed sessions |
| 2 | 10+ reflections | Metacognitive lessons stored (active only) |
| 3 | 5+ causal chains | Cause-effect patterns traced |
| 4 | 30+ concepts | Semantic knowledge nodes |
| 5 | 30+ skills | Learned procedures |
| 6 | 5+ monologues | Thinking traces captured |
| 7 | 3+ days elapsed | Time since first session |
| 8 | quality >= 0.85 | Composite quality gate (below) |

## Quality Gate (composite >= 0.85)

| Signal | Weight | Description |
|--------|--------|-------------|
| Retrieval utilization | 30% | Are retrieved items actually used? |
| Skill success rate | 25% | Do learned procedures work? |
| Reflection severity (inverted) | 25% | Fewer critical reflections = better |
| Tool failure rate (inverted) | 20% | Fewer failures = better |

Under 10 quality data points the composite is penalized proportionally, so a
low-activity agent with clean stats cannot graduate prematurely.

## Maturity Stages (gates met out of 8)

- **nascent** (0-4/8) — Too early, build experience
- **developing** (5/8) — Some signal, diagnose weak areas
- **emerging** (6/8) — Volume there, quality is blocker
- **maturing** (7/8) — Almost ready
- **ready** (8/8) — GRADUATED

## Soul Document (v2)

After graduation, the soul is a singleton record (`soul:laqrumbrain`) holding
ONE integrated, first-person self-knowledge document:
- `body` — how the agent works, what it has learned works, what it values;
  at most **10,000 characters** (ASSERTed in the schema), target 6,000–7,500
- `entries[]` — recent observations not yet integrated, each ONE complete idea
  of at most **400 characters** (never truncated: an over-long or incomplete
  update is rejected and the model rewrites it)
- `overflow` — at most ONE staged entry waiting for a consolidation
- `version` (CAS token for every write), `previous_body` (one-step rollback),
  `consolidation` (`idle`/`pending`, failures, backoff), `experience_watermark`
- `format` (2) and `migration_state` (`pending`/`done`/`rolled_back`/
  `snapshot_stale` — a migration commit refused, see below)

The legacy lists (`working_style`, `self_observations`, `earned_values`,
`emotional_dimensions`, `revisions`) are frozen: never read or written by the
v2 code, kept exactly as they were so a rollback finds them.

**Rendering.** The soul is rendered ONCE per context window (first prompt,
after compaction; `LAQRUMCODE_SOUL_REFRESH_TURNS` adds a periodic refresh,
default off) in its own `<self_knowledge>` block, after `<active_directives>`
and `<session_directives>`. The block says it is information, not instruction:
it never adds to or overrides a directive or the user. It is NOT a tier-0 row
(soul/persona rows in tier 0 or tier 1 are not rendered beside it) and never
competes with the owner's rules for space.

**Size: content ≤ 10,000 + a fixed frame.** The cap is on the soul's CONTENT
(body + recent observations) exactly as rendered: stored text is normalised to
its rendered form (structural tags stripped, speaker labels neutralised, every
Unicode line terminator folded to a newline) before it is measured, so what is
stored, measured and rendered is one string. The non-binding frame around it —
the fixed header, the closing tag and two spaces of indentation per line (at
most 80 body lines + 1 header + 25 observations) — is separate and bounded by
`SELF_KNOWLEDGE_OVERHEAD_MAX` (under 1,000 characters), so the whole block is
at most 10,000 + that frame.

**History.** Every accepted or rejected update and every body version goes to
`soul_history` (never embedded or searched). Pinned rows (the migration
snapshot, the generated soul, the migration consolidation, a refused
migration, the v2 state pinned before a re-migration) are kept forever; of the
rest the newest 300 are kept. `version` only ever increases, so history
versions never collide.

## Post-Graduation Evolution

Soul work runs ONLY in an opus extractor launched by auto-drain (one fresh
process per item, registered by the daemon) — never in-session, never on the
lite (haiku) extractor. With auto-drain off the soul simply stops changing
(a safe freeze; `memory_health` says so).

1. `soul_evolve` (enqueued at session end) offers the current soul plus new
   reflections / causal chains / monologues (ids included, ≤600 chars each).
   The model returns `{"update": null}` or ONE self-observation with the ids
   of its evidence. It is validated (40–400 chars, ends as a complete
   sentence, "I" as a subject near the start of a sentence, no imperatives
   without a first-person main clause / "you" / tool names / URLs / markup,
   evidence among the offered ids, not a near-duplicate). Results over twice
   their cap are rejected before any pattern runs.
2. If it fits beside the body under the cap, it is appended. If not, it is
   staged as the single overflow and a `soul_consolidate` is enqueued.
3. `soul_consolidate` hands the model the current document plus that one
   entry; it rewrites them into ONE integrated document (refine, merge or
   supersede — never append, never drop the oldest, never truncate). The
   result is validated (≤10,000 rendered chars, at most 80 non-blank lines,
   not a collapse, at most one sentence of orders without a first-person
   main clause, no tool talk, differs from the current body) and committed atomically
   (`previous_body` kept). A rejected result can be corrected and recommitted
   (3 attempts); after that the consolidation backs off (2^n hours, max 48h)
   and after 5 failures it is reported "stalled" — the previous soul stays.

## Migrating a legacy soul

`node scripts/migrate-soul-v2.mjs` (dry run), then `--commit`: snapshot +
checksum (`soul_history:legacy_original`), mark, enqueue the migration
consolidation (target 7,000–8,500 chars, with an `omitted` list). The legacy
tier-0 rows keep rendering until the consolidated body commits; they are
archived (`soul_moved_to_self_knowledge_v2`) in that same transaction.
The snapshot records a sha256 of every legacy row's text: if any of those rows
changed (or vanished) after the snapshot, the commit is REFUSED — nothing is
archived, the legacy soul stays live, `migration_state` becomes
`snapshot_stale`, and `--status` / `memory_health` say to run
`--commit --resnapshot`. A soul/persona row created after the snapshot does not
block the commit; it stays active (hidden by the v2 soul) and is reported.
`node scripts/rollback-soul-v2.mjs --commit` undoes it. Migrating again after a
rollback restarts from the legacy text: the current v2 body and observations
are first pinned in `soul_history` (kind `pre_remigration`), and `version`
keeps increasing.

**The validators are heuristics.** They check the SHAPE of model output
(first person, no orders, no tool talk, no markup); a first-person sentence
that describes a bad habit ("I always push without review") can pass them.
The actual defence is the frame: `<self_knowledge>` is rendered as
information with no authority, after the owner's directives, and says to
disregard anything in it that reads like an instruction.
