/**
 * KnowledgeResultValidator.ts — RH-KW1 candidate C (card `0b4b779b`).
 *
 * §7.2's CORE-SIDE VALIDATION OF EVERY FIELD, applied to whatever a source
 * chose to answer with.
 *
 * ── THE RULE, VERBATIM ──
 *
 * §7.2: "Core-side validation of EVERY field (a result failing any check is
 * dropped; a source with any dropped result named in
 * `coverage.invalidResults`): `ref`/`parentRef` ≤512 printable-ASCII, no
 * backticks/angle brackets, else reject; `title` fenced (§7.6); `snippet`
 * ≤500 then fenced; `contentKind` MUST be one of the request's `kinds` else
 * reject; `compartment` REQUIRED and equality-matched to the declared list
 * (§6.1) else reject; `score` clamped to a core float in [0,1]; `updatedAt`
 * core-parsed ISO or dropped; per-source result count hard-capped at `limit`
 * (excess dropped, source named in `coverage.truncatedResults`);
 * whole-response byte budget enforced; every surviving `ref` SEALED into a
 * content handle (§8.1)."
 *
 * ── DROP versus CLAMP versus TRUNCATE, and why the difference matters ──
 *
 * Three different dispositions appear in that paragraph and conflating them
 * would be a defect in either direction:
 *
 *   • DROP (`ref`, `parentRef`, `contentKind`, `compartment`, and a
 *     structurally wrong result) — the field carries meaning core cannot
 *     repair. A dropped result names its source in `invalidResults`.
 *   • CLAMP / NORMALIZE (`score`, `updatedAt`, `snippet` length) — core owns
 *     the value's form; a source's `score` of 9 or its "yesterday" timestamp
 *     is not a reason to hide a result the caller can use. These do NOT set
 *     `invalidResults`, because nothing was dropped.
 *   • TRUNCATE (result count over `limit`) — the RESULTS were dropped for
 *     volume, not for validity, and §7.3's modifiers keep the two apart:
 *     `truncatedResults`, never `invalidResults` (review R1-5, R2-4).
 *
 * ── THE MIXED-RESPONSE RULE (R1-5, R2-4) ──
 *
 * "one valid + one hostile ⇒ the valid returned, the hostile dropped,
 * `answered` + `invalidResults` exactly". A source that sends one bad result
 * does not lose its good ones, and an all-dropped response is still
 * `answered` — with an empty group and `invalidResults` naming it.
 *
 * ── WHAT THIS FILE DELIBERATELY DOES NOT DO ──
 *
 * It does not FENCE. §7.6's growing-fence mechanisms are applied where text
 * is rendered into model-facing or page-facing positions, and applying them
 * here would store fenced bytes in the response shape, where a second render
 * would fence them again. It validates and normalizes; the rendering surfaces
 * quote (candidate D's item-4 drills prove that half, through those
 * surfaces).
 */
import { OPAQUE_COMPARTMENT_PATTERN } from './KnowledgeV2';
import { readCompartmentPlacement, type KnowledgeCompartmentPlacement } from './KnowledgeProjectNarrowing';
import { KNOWLEDGE_CONTENT_KINDS, type KnowledgeContentKind } from '../utils/serviceDescriptor';

/** §7.2: `ref`/`parentRef` ≤512 printable-ASCII, no backticks/angle brackets. */
export const KNOWLEDGE_REF_MAX_LENGTH = 512;
/** §7.2: `snippet` ≤500 then fenced. */
export const KNOWLEDGE_SNIPPET_MAX_LENGTH = 500;
/** Core's own bound on a title. Normalized, never a drop reason. */
export const KNOWLEDGE_TITLE_MAX_LENGTH = 500;
/** §7.2's whole-response byte budget, per source. */
export const KNOWLEDGE_RESPONSE_MAX_BYTES = 256 * 1024;

/**
 * A result that survived every check, with core-owned values in every field.
 *
 * `ref` and `parentRef` are still RAW here: they are sealed into handles by
 * the fan-out executor, which owns the sealing keys, and §7.6's "never
 * emitted raw" is a property of what leaves core, not of this intermediate.
 */
/**
 * Search ratings (knowledge views S9, selector amendment v1.4): what a source
 * says about one hit, beside its `score`, which keeps its meaning.
 *
 *   • `explain.retrievers` — which retrievers matched ("Words" = lexical,
 *     "Meaning" = semantic); `legs` the hit's rank in each leg the source fused;
 *   • `sourceScore` / `sourceScoreMax` / `scoreKind` — the source's own score
 *     and the best possible in the mode that ran, together or not at all. The
 *     planes draw the bar as their ratio; a source with one ranking sends none.
 *   • `authorityClass` — canonical, wrap-up, human-authored or agent-derived;
 *   • `superseded` — a newer version exists; `by` is that version's raw ref
 *     and Compartment, which the source sends only when the caller may read it
 *     and the core seals like any other ref.
 *
 * Each is OPTIONAL and validated on its own: an unknown key is dropped, a
 * malformed or over-size value drops that field (the score triple drops as a
 * unit, a malformed `by` drops to the word only), and none of it is ever a
 * reason to drop the RESULT.
 */
export const KNOWLEDGE_RETRIEVERS = ['lexical', 'semantic'] as const;
export type KnowledgeRetriever = typeof KNOWLEDGE_RETRIEVERS[number];
export const KNOWLEDGE_SCORE_KINDS = ['kf-weighted-rrf', 'rank-agreement'] as const;
export const KNOWLEDGE_AUTHORITY_CLASSES = ['canonical', 'wrap-up', 'human-authored', 'agent-derived'] as const;
export type KnowledgeAuthorityClass = typeof KNOWLEDGE_AUTHORITY_CLASSES[number];
/** The schema's bounds: a leg rank 1..1000, a best possible score in (0, 1000]. */
export const KNOWLEDGE_LEG_RANK_MAX = 1000;
export const KNOWLEDGE_SOURCE_SCORE_MAX = 1000;
export const KNOWLEDGE_MATCH_STRENGTHS = ['strong', 'weak'] as const;
export type KnowledgeMatchStrength = typeof KNOWLEDGE_MATCH_STRENGTHS[number];
export const KNOWLEDGE_MATCH_RULES_MAX_ITEMS = 16;
export const KNOWLEDGE_MATCH_RULE_MAX_LENGTH = 128;
export const KNOWLEDGE_READING_LIST_MAX_ITEMS = 16;
export const KNOWLEDGE_READING_ITEM_MAX_LENGTH = 64;
export const KNOWLEDGE_READING_HINT_MAX_LENGTH = 256;
export const KNOWLEDGE_READING_RERANKER_MAX_LENGTH = 64;
export interface KnowledgeExplain {
  retrievers: KnowledgeRetriever[];
  legs?: Partial<Record<KnowledgeRetriever, number>>;
  sourceScore?: number;
  sourceScoreMax?: number;
  scoreKind?: typeof KNOWLEDGE_SCORE_KINDS[number];
}
export interface ValidatedSuperseded {
  by?: { ref: string; compartment: string; compartmentLabel?: string; placement?: KnowledgeCompartmentPlacement };
}
export interface KnowledgeMatch {
  meaning?: number;
  words: number;
  strength?: KnowledgeMatchStrength;
  wordScoreRaw?: number;
  rules?: string[];
}
export interface KnowledgeReading {
  kinds: string[];
  rules: string[];
  hint?: string;
  reranker?: string;
}

function plainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** S9 `explain`: known keys only; malformed retrievers drop the field, a malformed part drops that part. */
export function validateExplain(value: unknown): KnowledgeExplain | undefined {
  if (!plainObject(value)) return undefined;
  const named = value.retrievers;
  if (!Array.isArray(named) || named.length > KNOWLEDGE_RETRIEVERS.length || new Set(named).size !== named.length
    || !named.every((name) => (KNOWLEDGE_RETRIEVERS as readonly unknown[]).includes(name))) return undefined;
  const explain: KnowledgeExplain = { retrievers: [...named as KnowledgeRetriever[]].sort() };
  if (plainObject(value.legs)) {
    const legs: Partial<Record<KnowledgeRetriever, number>> = {};
    const entries = Object.entries(value.legs);
    if (entries.every(([leg, rank]) => (KNOWLEDGE_RETRIEVERS as readonly string[]).includes(leg)
      && Number.isInteger(rank) && (rank as number) >= 1 && (rank as number) <= KNOWLEDGE_LEG_RANK_MAX)) {
      for (const leg of KNOWLEDGE_RETRIEVERS) if (value.legs[leg] !== undefined) legs[leg] = value.legs[leg] as number;
      if (Object.keys(legs).length) explain.legs = legs;
    }
  }
  const { sourceScore, sourceScoreMax, scoreKind } = value;
  if (typeof sourceScore === 'number' && Number.isFinite(sourceScore) && sourceScore >= 0
    && typeof sourceScoreMax === 'number' && Number.isFinite(sourceScoreMax) && sourceScoreMax > 0
    && sourceScoreMax <= KNOWLEDGE_SOURCE_SCORE_MAX
    && (KNOWLEDGE_SCORE_KINDS as readonly unknown[]).includes(scoreKind)) {
    explain.sourceScore = sourceScore;
    explain.sourceScoreMax = sourceScoreMax;
    explain.scoreKind = scoreKind as KnowledgeExplain['scoreKind'];
  }
  return explain;
}

/** S9 `superseded`: the word survives a malformed `by`; a non-object is no marker at all. */
export function validateSuperseded(value: unknown): ValidatedSuperseded | undefined {
  if (!plainObject(value)) return undefined;
  const by = value.by as { ref?: unknown; compartment?: { id?: unknown; label?: unknown } | null } | undefined;
  if (!plainObject(by) || !validRef(by.ref) || !plainObject(by.compartment)
    || typeof by.compartment.id !== 'string' || !OPAQUE_COMPARTMENT_PATTERN.test(by.compartment.id)
    || (by.compartment.label !== undefined && (typeof by.compartment.label !== 'string' || Array.from(by.compartment.label).length > 128))) {
    return {};
  }
  // S0a (029705b4): the optional placement keys; a malformed one drops `by` like any malformed `by`.
  const placement = readCompartmentPlacement(by.compartment);
  if (placement === null) return {};
  return { by: { ref: by.ref, compartment: by.compartment.id, ...(typeof by.compartment.label === 'string' ? { compartmentLabel: by.compartment.label } : {}), ...(placement ? { placement } : {}) } };
}

function validBoundedString(value: unknown, maxCodePoints: number): value is string {
  if (typeof value !== 'string' || value.length === 0) return false;
  const cp = Array.from(value).length;
  return cp >= 1 && cp <= maxCodePoints;
}

function validBoundedStringArray(value: unknown, maxItems: number, maxCodePoints: number): value is string[] {
  return Array.isArray(value)
    && value.length <= maxItems
    && value.every((item) => validBoundedString(item, maxCodePoints));
}

/** SR-S1/S3 `match`: known keys only; `words` (0..1) is required; malformed optional subfields drop on their own. */
export function validateMatch(value: unknown): KnowledgeMatch | undefined {
  if (!plainObject(value)) return undefined;
  if (typeof value.words !== 'number' || !Number.isFinite(value.words) || value.words < 0 || value.words > 1) {
    return undefined;
  }
  const match: KnowledgeMatch = { words: value.words };
  if (typeof value.meaning === 'number' && Number.isFinite(value.meaning) && value.meaning >= 0 && value.meaning <= 1) {
    match.meaning = value.meaning;
  }
  if ((KNOWLEDGE_MATCH_STRENGTHS as readonly unknown[]).includes(value.strength)) {
    match.strength = value.strength as KnowledgeMatchStrength;
  }
  if (typeof value.wordScoreRaw === 'number' && Number.isFinite(value.wordScoreRaw)) {
    match.wordScoreRaw = value.wordScoreRaw;
  }
  if (validBoundedStringArray(value.rules, KNOWLEDGE_MATCH_RULES_MAX_ITEMS, KNOWLEDGE_MATCH_RULE_MAX_LENGTH)) {
    match.rules = [...value.rules];
  }
  return match;
}

/** SR-S2/S5 `reading`: known keys only; `kinds` and `rules` are required bounded string arrays; malformed optional subfields drop on their own. */
export function validateReading(value: unknown): KnowledgeReading | undefined {
  if (!plainObject(value)) return undefined;
  if (!validBoundedStringArray(value.kinds, KNOWLEDGE_READING_LIST_MAX_ITEMS, KNOWLEDGE_READING_ITEM_MAX_LENGTH)
    || !validBoundedStringArray(value.rules, KNOWLEDGE_READING_LIST_MAX_ITEMS, KNOWLEDGE_READING_ITEM_MAX_LENGTH)) {
    return undefined;
  }
  const reading: KnowledgeReading = { kinds: [...value.kinds], rules: [...value.rules] };
  if (validBoundedString(value.hint, KNOWLEDGE_READING_HINT_MAX_LENGTH)) {
    reading.hint = value.hint;
  }
  if (validBoundedString(value.reranker, KNOWLEDGE_READING_RERANKER_MAX_LENGTH)) {
    reading.reranker = value.reranker;
  }
  return reading;
}

export interface ValidatedKnowledgeResult {
  ref: string;
  title: string;
  snippet: string;
  contentKind: KnowledgeContentKind;
  compartment: string;
  compartmentLabel?: string;
  category?: string;
  score: number;
  updatedAt?: string;
  parentRef?: string;
  originalRef?: string;
  /** S9 (v2 only): see `validateExplain` / `validateSuperseded`. */
  explain?: KnowledgeExplain;
  authorityClass?: KnowledgeAuthorityClass;
  superseded?: ValidatedSuperseded;
  /** SR-S1/S3 (v2 only): see `validateMatch`. */
  match?: KnowledgeMatch;
  /**
   * S0a (card 029705b4, v2 only): the source's `compartment.kind` /
   * `compartment.project`, for the Project-coverage allow-list. Internal:
   * `emit` never forwards it.
   */
  placement?: KnowledgeCompartmentPlacement;
}

export interface ValidationInput {
  /** Whatever the source sent, unexamined. */
  raw: unknown;
  /** The request's `kinds` — `contentKind` must be one of these. */
  requestedKinds: readonly KnowledgeContentKind[];
  /** The source's DECLARED compartments (§6.1), equality-matched. */
  declaredCompartments: readonly string[];
  /** `limitPerSource`. */
  limit: number;
  protocolVersion?: 2;
  categories?: readonly string[];
  declaredCategories?: readonly string[];
}

export interface ValidationOutcome {
  results: ValidatedKnowledgeResult[];
  /** SR-S2/S5 (v2 only): see `validateReading`. */
  reading?: KnowledgeReading;
  /** At least one result was DROPPED for validity ⇒ `invalidResults`. */
  invalid: boolean;
  /** Results were dropped for VOLUME ⇒ `truncatedResults`. */
  truncated: boolean;
}

const PRINTABLE_ASCII = /^[\x20-\x7E]+$/;
const FORBIDDEN_IN_REF = /[`<>]/;

/** §7.2's ref rule, the one place it is written (the note reads of knowledge views slice S2 ask it too). */
export function validRef(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= KNOWLEDGE_REF_MAX_LENGTH
    && PRINTABLE_ASCII.test(value)
    && !FORBIDDEN_IN_REF.test(value);
}

/** §7.2: "`score` clamped to a core float in [0,1]". */
function clampScore(value: unknown): number {
  const numeric = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(numeric)) return 0;
  if (numeric < 0) return 0;
  if (numeric > 1) return 1;
  return numeric;
}

/** §7.2: "`updatedAt` core-parsed ISO or dropped" — the FIELD, not the result. */
function parseUpdatedAt(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString();
}

/**
 * Validate ONE source's answer.
 *
 * The `truncated` flag the source itself may send is NOT trusted as the
 * modifier: §7.3's `truncatedResults` states what CORE dropped, and a source
 * claiming truncation it did not perform would otherwise write core's honesty
 * record for it. A source's own flag is ignored here; core's count decides.
 */
export function validateSourceResults(input: ValidationInput): ValidationOutcome {
  const raw = input.raw as { results?: unknown } | null | undefined;
  const rawResults = Array.isArray(raw?.results) ? (raw as { results: unknown[] }).results : null;
  if (rawResults === null) {
    // A response with no `results` array is not a valid envelope at all. The
    // caller decides what that means for the outcome bucket; here it is
    // simply zero results with nothing dropped for validity.
    return { results: [], invalid: false, truncated: false };
  }

  const reading = input.protocolVersion === 2
    ? validateReading((raw as { reading?: unknown }).reading)
    : undefined;
  const kinds = new Set(input.requestedKinds);
  const declared = new Set(input.declaredCompartments);
  const results: ValidatedKnowledgeResult[] = [];
  let invalidCount = 0;
  let bytes = reading ? Buffer.byteLength(JSON.stringify(reading), 'utf8') : 0;
  // Set only when a row was dropped for VOLUME — the cap or the byte budget —
  // with rows still remaining. That is the entire condition for
  // `truncatedResults`, and keeping it as one flag written at two places is
  // why an all-invalid response can never set it.
  let stoppedForVolume = false;

  // The per-source cap is applied to the results core ACCEPTS, so a source
  // cannot spend the cap on rejects and hide its valid rows behind them.
  for (const entry of rawResults) {
    if (results.length >= input.limit) { stoppedForVolume = true; break; }
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      invalidCount += 1;
      continue;
    }
    const row = entry as Record<string, unknown>;

    if (!validRef(row.ref)) { invalidCount += 1; continue; }
    if (row.parentRef !== undefined && row.parentRef !== null && !validRef(row.parentRef)) {
      invalidCount += 1; continue;
    }
    if (row.original !== undefined && row.original !== null) {
      const originalAllowed = input.protocolVersion === 2 && validRef(row.original) && (
        row.category === 'relaybrain:document-text'
        || (row.category === 'kf:attachment' && row.contentKind === 'docs' && /^kf:attachment\/(?:att|drv)_[a-z2-7]{26}$/.test(row.original as string))
      );
      if (!originalAllowed) {
        invalidCount += 1; continue;
      }
    }
    if (typeof row.title !== 'string') { invalidCount += 1; continue; }
    if (row.snippet !== undefined && row.snippet !== null && typeof row.snippet !== 'string') {
      invalidCount += 1; continue;
    }
    // §7.2: "`contentKind` MUST be one of the request's `kinds` else reject".
    // Two conjuncts, not one: it must be a kind AT ALL (a source cannot mint
    // vocabulary), and it must be one the request asked for.
    if (typeof row.contentKind !== 'string'
      || !(KNOWLEDGE_CONTENT_KINDS as readonly string[]).includes(row.contentKind)
      || !kinds.has(row.contentKind as KnowledgeContentKind)) {
      invalidCount += 1; continue;
    }
    // §7.2: "`compartment` REQUIRED and equality-matched to the declared list".
    // Equality, never prefix and never case-folded: the declared list is the
    // vocabulary, and a near-match is a different compartment.
    const opaque = row.compartment as { id?: unknown; label?: unknown } | null;
    if (input.protocolVersion === 2 ? (!opaque || typeof opaque.id !== 'string' || !OPAQUE_COMPARTMENT_PATTERN.test(opaque.id)
      || (opaque.label !== undefined && (typeof opaque.label !== 'string' || Array.from(opaque.label).length > 128))
      || typeof row.category !== 'string' || !(input.declaredCategories ?? []).includes(row.category)
      || (input.categories !== undefined && !input.categories.includes(row.category))
      || Array.from(row.title).length > 512 || typeof row.snippet !== 'string' || Array.from(row.snippet).length > 500
      || typeof row.score !== 'number' || !Number.isFinite(row.score)
      || readCompartmentPlacement(opaque) === null)
      : (typeof row.compartment !== 'string' || !declared.has(row.compartment))) {
      invalidCount += 1; continue;
    }

    // JSON Schema maxLength and Python strings count Unicode code points.
    // V2 has already passed those bounds; preserve its complete fenced text.
    // Keep the legacy v1 truncation contract unchanged.
    const title = input.protocolVersion === 2 || row.title.length <= KNOWLEDGE_TITLE_MAX_LENGTH
      ? row.title
      : row.title.slice(0, KNOWLEDGE_TITLE_MAX_LENGTH);
    const snippetRaw = typeof row.snippet === 'string' ? row.snippet : '';
    const snippet = input.protocolVersion === 2 || snippetRaw.length <= KNOWLEDGE_SNIPPET_MAX_LENGTH
      ? snippetRaw
      : snippetRaw.slice(0, KNOWLEDGE_SNIPPET_MAX_LENGTH);
    const updatedAt = parseUpdatedAt(row.updatedAt);
    const explain = input.protocolVersion === 2 ? validateExplain(row.explain) : undefined;
    const authorityClass = input.protocolVersion === 2 && (KNOWLEDGE_AUTHORITY_CLASSES as readonly unknown[]).includes(row.authorityClass)
      ? row.authorityClass as KnowledgeAuthorityClass : undefined;
    const superseded = input.protocolVersion === 2 ? validateSuperseded(row.superseded) : undefined;
    const match = input.protocolVersion === 2 ? validateMatch(row.match) : undefined;

    const validated: ValidatedKnowledgeResult = {
      ref: row.ref,
      title,
      snippet,
      contentKind: row.contentKind as KnowledgeContentKind,
      compartment: input.protocolVersion === 2 ? opaque!.id as string : row.compartment as string,
      ...(input.protocolVersion === 2 ? { category: row.category as string, ...(typeof opaque!.label === 'string' ? { compartmentLabel: opaque!.label } : {}) } : {}),
      score: clampScore(row.score),
      ...(updatedAt ? { updatedAt } : {}),
      ...(typeof row.parentRef === 'string' ? { parentRef: row.parentRef } : {}),
      ...(typeof row.original === 'string' ? { originalRef: row.original } : {}),
      ...(explain ? { explain } : {}),
      ...(authorityClass ? { authorityClass } : {}),
      ...(superseded ? { superseded } : {}),
      ...(match ? { match } : {}),
    };

    // The whole-response byte budget. Exceeding it drops the REST of the
    // results for volume, which is a truncation, not an invalidity.
    bytes += Buffer.byteLength(JSON.stringify(validated), 'utf8');
    if (bytes > KNOWLEDGE_RESPONSE_MAX_BYTES) { stoppedForVolume = true; break; }

    // S0a: the placement rides beside the result, outside the byte budget, because it is never emitted.
    const placement = input.protocolVersion === 2 ? readCompartmentPlacement(opaque) : undefined;
    results.push(placement ? { ...validated, placement } : validated);
  }

  // §7.3, review R1-5/R2-4: "all-dropped ⇒ answered + invalidResults with an
  // empty group; `truncatedResults` ONLY if an independent over-limit drop
  // also occurred". `stoppedForVolume` is that independent drop, and nothing
  // else sets it — so a response whose extra rows were all INVALID reports
  // `invalidResults` alone, and a response that hit the cap with valid rows
  // still waiting reports `truncatedResults`.
  return { results, ...(reading ? { reading } : {}), invalid: invalidCount > 0, truncated: stoppedForVolume };
}
