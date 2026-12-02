/**
 * Shared types for the memory daemon system.
 */

import { Type, type TSchema } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { USER_QUOTE_MIN, USER_QUOTE_MAX } from "./quote-check.js";

export interface TurnData {
  role: string;
  text: string;
  turnId?: string;
  tool_name?: string;
  tool_result?: string;
  file_paths?: string[];
}

/** Previously extracted item names for dedup across daemon runs. */
export interface PriorExtractions {
  conceptNames: string[];
  artifactPaths: string[];
  skillNames: string[];
}

// ── TypeBox schemas for extraction output validation ──────────────────────
//
// The extraction result is written by a model that reads untrusted transcript
// text, so every field is bounded (count and length) and validated per entry:
// one malformed entry costs that entry, never the whole result, and nothing
// that fails validation reaches the writer. Limits sit above what the prompt
// asks for, so they only bite on runaway or injected output.

/** Monologue categories the extraction prompt offers. Anything else is model
 *  drift or injected text and is dropped (writer and store both check). */
export const MONOLOGUE_CATEGORIES: ReadonlySet<string> = new Set([
  "doubt", "tradeoff", "alternative", "insight", "realization",
]);

/** Per-text-field ceiling for extractor prose (the writer slices further). */
const TEXT_MAX = 1000;

const CausalSchema = Type.Object({
  triggerText: Type.String({ maxLength: TEXT_MAX }),
  outcomeText: Type.String({ maxLength: TEXT_MAX }),
  chainType: Type.String({ maxLength: 40 }),
  success: Type.Boolean(),
  confidence: Type.Number({ minimum: 0, maximum: 1 }),
  description: Type.Optional(Type.String({ maxLength: TEXT_MAX })),
});

const MonologueSchema = Type.Object({
  category: Type.String({ maxLength: 40 }),
  content: Type.String({ maxLength: 300 }),
});

const ConceptSchema = Type.Object({
  name: Type.String({ maxLength: 200 }),
  content: Type.String({ maxLength: TEXT_MAX }),
  category: Type.Optional(Type.String({ maxLength: 40 })),
  importance: Type.Optional(Type.Number({ minimum: 1, maximum: 10 })),
  searchTerms: Type.Optional(Type.Array(Type.String({ maxLength: 200 }), { maxItems: 10 })),
});

// Corrections and preferences must name the role=user turn they came from and
// quote it exactly (user_turn, user_quote). Shape only here; the quote is
// checked against the stored user turns at commit (quote-check.ts) and an
// entry that cannot be verified is dropped.
const UserTurnSchema = Type.Integer({ minimum: 0, maximum: 10_000 });
const UserQuoteSchema = Type.String({ minLength: USER_QUOTE_MIN, maxLength: USER_QUOTE_MAX });

const CorrectionSchema = Type.Object({
  original: Type.String({ maxLength: TEXT_MAX }),
  correction: Type.String({ maxLength: TEXT_MAX }),
  context: Type.Optional(Type.String({ maxLength: TEXT_MAX })),
  user_turn: UserTurnSchema,
  user_quote: UserQuoteSchema,
});

const PreferenceSchema = Type.Object({
  preference: Type.String({ maxLength: TEXT_MAX }),
  evidence: Type.Optional(Type.String({ maxLength: TEXT_MAX })),
  user_turn: UserTurnSchema,
  user_quote: UserQuoteSchema,
});

const ArtifactSchema = Type.Object({
  path: Type.String({ maxLength: 1024 }),
  action: Type.Optional(Type.String({ maxLength: 40 })),
  summary: Type.Optional(Type.String({ maxLength: TEXT_MAX })),
});

const DecisionSchema = Type.Object({
  decision: Type.String({ maxLength: TEXT_MAX }),
  rationale: Type.Optional(Type.String({ maxLength: TEXT_MAX })),
  alternatives_considered: Type.Optional(Type.String({ maxLength: TEXT_MAX })),
});

const SkillSchema = Type.Object({
  name: Type.String({ maxLength: 200 }),
  steps: Type.Array(Type.String({ maxLength: TEXT_MAX }), { maxItems: 30 }),
  trigger_context: Type.Optional(Type.String({ maxLength: TEXT_MAX })),
});

/** Array fields: element schema + how many entries the writer may receive.
 *  Entries past the cap are dropped (and counted), not the whole array. */
const ARRAY_FIELDS = {
  causal: { schema: CausalSchema, maxItems: 5 },
  monologue: { schema: MonologueSchema, maxItems: 5 },
  concepts: { schema: ConceptSchema, maxItems: 11 },
  corrections: { schema: CorrectionSchema, maxItems: 5 },
  preferences: { schema: PreferenceSchema, maxItems: 5 },
  artifacts: { schema: ArtifactSchema, maxItems: 10 },
  decisions: { schema: DecisionSchema, maxItems: 6 },
  skills: { schema: SkillSchema, maxItems: 3 },
} as const;

/** Free-text scalars are TRUNCATED to their cap rather than dropped: a long
 *  handoff or reflection is still useful, an unbounded one is not. */
export const HANDOFF_NOTE_MAX = 600;
export const REFLECTION_MAX = 600;
const TRUNCATED_STRING_FIELDS: Record<string, number> = {
  handoff_note: HANDOFF_NOTE_MAX,
  reflection: REFLECTION_MAX,
};

const RulesComplianceSchema = Type.Number({ minimum: 0, maximum: 1 });

/** The accepted result shape (documentation + tests). `resolved` is gone on
 *  purpose: the extractor was never offered memory ids, so any id it returned
 *  could only have come from injected text — and it hid that memory from
 *  recall in every project (finding F1). */
export const ExtractionResultSchema = Type.Object({
  causal: Type.Optional(Type.Array(CausalSchema, { maxItems: ARRAY_FIELDS.causal.maxItems })),
  monologue: Type.Optional(Type.Array(MonologueSchema, { maxItems: ARRAY_FIELDS.monologue.maxItems })),
  concepts: Type.Optional(Type.Array(ConceptSchema, { maxItems: ARRAY_FIELDS.concepts.maxItems })),
  corrections: Type.Optional(Type.Array(CorrectionSchema, { maxItems: ARRAY_FIELDS.corrections.maxItems })),
  preferences: Type.Optional(Type.Array(PreferenceSchema, { maxItems: ARRAY_FIELDS.preferences.maxItems })),
  artifacts: Type.Optional(Type.Array(ArtifactSchema, { maxItems: ARRAY_FIELDS.artifacts.maxItems })),
  decisions: Type.Optional(Type.Array(DecisionSchema, { maxItems: ARRAY_FIELDS.decisions.maxItems })),
  skills: Type.Optional(Type.Array(SkillSchema, { maxItems: ARRAY_FIELDS.skills.maxItems })),
  handoff_note: Type.Optional(Type.String({ maxLength: HANDOFF_NOTE_MAX })),
  reflection: Type.Optional(Type.String({ maxLength: REFLECTION_MAX })),
  rules_compliance: Type.Optional(RulesComplianceSchema),
});

export interface ValidationResult {
  /** Only the entries and scalars that passed validation; unknown keys removed. */
  data: Record<string, unknown>;
  /** Human-readable reasons, for the log. */
  errors: string[];
  /** Entries/scalars discarded as invalid or over a count cap. */
  dropped: number;
  /** Top-level keys that are not part of the schema (dropped). */
  unknownKeys: string[];
  /** True when the input was not an object at all (nothing is usable). */
  notObject: boolean;
}

/** Validate one array entry: convert loose types ("7" → 7), check against the
 *  bounded schema, and strip properties the schema does not declare. Returns
 *  undefined when the entry is invalid. */
function checkEntry(schema: TSchema, raw: unknown): unknown | undefined {
  const converted = Value.Convert(schema, Value.Clone(raw));
  if (!Value.Check(schema, converted)) return undefined;
  return Value.Clean(schema, converted);
}

/**
 * Fail-closed, per-field validation of an extraction result. Each known array
 * keeps only the entries that pass their schema (up to the count cap); valid
 * scalars are kept; handoff_note / reflection are truncated to their caps;
 * unknown keys are dropped. Never throws — callers decide what a non-object
 * means (`notObject`).
 */
export function validateExtraction(raw: unknown): ValidationResult {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { data: {}, errors: ["Input is not an object"], dropped: 0, unknownKeys: [], notObject: true };
  }
  const input = raw as Record<string, unknown>;
  const data: Record<string, unknown> = {};
  const errors: string[] = [];
  const unknownKeys: string[] = [];
  let dropped = 0;

  for (const [key, value] of Object.entries(input)) {
    if (key in ARRAY_FIELDS) {
      const { schema, maxItems } = ARRAY_FIELDS[key as keyof typeof ARRAY_FIELDS];
      if (value == null) continue;
      if (!Array.isArray(value)) {
        dropped++;
        errors.push(`/${key}: expected an array`);
        continue;
      }
      const kept: unknown[] = [];
      value.forEach((entry, i) => {
        const ok = checkEntry(schema, entry);
        if (ok === undefined) {
          dropped++;
          const first = Value.Errors(schema, Value.Convert(schema, Value.Clone(entry))).First();
          errors.push(`/${key}/${i}${first?.path ?? ""}: ${first?.message ?? "invalid entry"}`);
          return;
        }
        if (kept.length >= maxItems) {
          dropped++;
          errors.push(`/${key}/${i}: over the ${maxItems}-entry cap`);
          return;
        }
        kept.push(ok);
      });
      data[key] = kept;
      continue;
    }
    if (key in TRUNCATED_STRING_FIELDS) {
      if (value == null) continue;
      if (typeof value !== "string") {
        dropped++;
        errors.push(`/${key}: expected a string`);
        continue;
      }
      const cap = TRUNCATED_STRING_FIELDS[key];
      data[key] = value.length > cap ? value.slice(0, cap) : value;
      continue;
    }
    if (key === "rules_compliance") {
      if (value == null) continue;
      const converted = Value.Convert(RulesComplianceSchema, value);
      if (Value.Check(RulesComplianceSchema, converted)) data[key] = converted;
      else { dropped++; errors.push(`/${key}: expected a number between 0 and 1`); }
      continue;
    }
    unknownKeys.push(key);
  }
  if (unknownKeys.length > 0) errors.push(`unknown key(s) dropped: ${unknownKeys.slice(0, 10).join(", ")}`);
  return { data, errors, dropped, unknownKeys, notObject: false };
}
