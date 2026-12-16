/**
 * Capability-descriptor validation (RH-P2.1; strategy §2.1 as amended by
 * E-17, task-element design e20a12d6 §6 + §13 R5).
 *
 * A descriptor is an OPAQUE TYPED OPTION LIST: the board validates shape and
 * renders pickers; it never interprets the values — each connector owns its
 * vocabulary. E-17 amends the ratified flat-options cut to allow exactly ONE
 * level of typed parameters per option (a list, still never a tree).
 *
 * The four E-17 obligations, enforced structurally here:
 *  1. Parameters never carry credentials — a secretReference declares
 *     connector-resolved reference NAMES (allowedReferences) and can never
 *     carry a default or inline value; secret bytes never reach the board.
 *  2. Filling arguments IS choosing what executes — the profile-set paths
 *     (RH-P2.2) consult assignment authority / services:invoke; nothing in
 *     this module weakens that.
 *  3. Parameter values are untrusted text under the C2 structural
 *     convention; they reach executors as typed quoted-JSON, declared
 *     best-effort at the estate-side connector boundary (R5).
 *  4. Version pinning covers parameter schemas — parameters live inside the
 *     versioned descriptor blob, so a pin covers them by construction.
 */

import { TOOL_AREAS, isToolArea, type ToolArea } from './toolAreas';
import { TELEMETRY_REASONING_EFFORTS, type TelemetryReasoningEffort } from '../types/TelemetryEnvelope';
export type { ToolArea, TelemetryReasoningEffort };
export { TOOL_AREAS, isToolArea, TELEMETRY_REASONING_EFFORTS };

export const DESCRIPTOR_MAX_BYTES = 262144; // 256 KiB serialized
export const DESCRIPTOR_MAX_OPTIONS = 64;
export const DESCRIPTOR_MAX_VALUES = 256;
export const DESCRIPTOR_MAX_PARAMETERS = 32;
export const DESCRIPTOR_MAX_TOOLS = 128;
export const DESCRIPTOR_MAX_UNITS = 128;
export const DESCRIPTOR_MAX_UNIT_TITLE_LENGTH = 200;
export const DESCRIPTOR_MAX_UNIT_DESCRIPTION_LENGTH = 2048;
export const DESCRIPTOR_MAX_UNIT_SUMMARY_LENGTH = 140;
const DESCRIPTOR_MAX_UNIT_VERSION_LENGTH = 64;
export const DESCRIPTOR_MAX_UNIT_TAGS = 16;
export const DESCRIPTOR_MAX_UNIT_TAG_LENGTH = 32;
export const UNIT_REF_PATTERN = /^[a-z0-9][a-z0-9._:-]{0,127}$/;
export const DESCRIPTOR_MAX_REFERENCES = 64;
export const DESCRIPTOR_MAX_HELP_LENGTH = 1024;
export const DESCRIPTOR_MAX_LABEL_LENGTH = 128;
/** KNOWLEDGE-DESIGN `94747de9` §4.3: `classes` is 1..16, `compartments` 1..64. */
export const DESCRIPTOR_MAX_KNOWLEDGE_CLASSES = 16;
export const DESCRIPTOR_MAX_KNOWLEDGE_COMPARTMENTS = 64;
export const DESCRIPTOR_MAX_AVAILABILITY_CONDITIONS = 32;
export const DESCRIPTOR_MAX_CONDITION_VALUES = 256;
/** Bounded step budget for §3.4 valid-combination walk on publish. */
export const DESCRIPTOR_VALID_COMBO_MAX_STEPS = 4096;

/** Execution Options v3.8 §3.2: published convention setting names. */
export const CONVENTION_MODEL_KEY = 'model' as const;
export const CONVENTION_EFFORT_KEY = 'effort' as const;
export const CONVENTION_KEYS = [CONVENTION_MODEL_KEY, CONVENTION_EFFORT_KEY] as const;
/** Execution Options v3.8 §3.4 / v2.2 §4.3 item 5: ring-carryable model grammar (1..80 chars). */
export const DESCRIPTOR_MODEL_NAME_RE = /^[A-Za-z0-9._:+\-/]{1,80}$/;
export const SEVEN_EFFORT_LEVELS = TELEMETRY_REASONING_EFFORTS;

const KEY_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

export const OPTION_TYPES = [
  'enum',
  'boolean',
  'number',
  'string',
  'secretReference',
  'resourceSelector',
] as const;
export type OptionType = (typeof OPTION_TYPES)[number];

/**
 * §4.3: what a declared knowledge class CONTAINS. Core uses this for the
 * §5.5 class arm only — `mixed` matches every requested kind — and never as
 * a permission input. Declared-and-displayed, like every other descriptor
 * value: the board renders it and never interprets it further.
 */
export const KNOWLEDGE_CONTENT_KINDS = ['code', 'docs', 'data', 'mixed'] as const;
export type KnowledgeContentKind = (typeof KNOWLEDGE_CONTENT_KINDS)[number];

export interface DescriptorAvailabilityCondition {
  setting: string;
  in: Array<string | boolean>;
}

export interface DescriptorEnumValue {
  value: string;
  label?: string;
  availableWhen?: DescriptorAvailabilityCondition[];
}

export interface DescriptorParameter {
  key: string;
  type: OptionType;
  label?: string;
  help?: string;
  required?: boolean;
  default?: string | number | boolean;
  values?: DescriptorEnumValue[];
  allowedReferences?: string[];
  availableWhen?: DescriptorAvailabilityCondition[];
}

export interface DescriptorPublishWarning {
  code:
    | 'DESCRIPTOR_COMBINATION_WALK_BOUNDED'
    | 'DESCRIPTOR_CHOICE_NEVER_AVAILABLE'
    | 'DESCRIPTOR_SETTING_NEVER_AVAILABLE';
  message: string;
  field: string;
  block?: string;
}

export interface DescriptorValidationResult {
  descriptor: ServiceDescriptor;
  warnings: DescriptorPublishWarning[];
}

export interface DescriptorOption extends DescriptorParameter {
  /** E-17: one level of typed parameters per option — never nested further. */
  parameters?: DescriptorParameter[];
}

export interface DescriptorTool {
  name: string;
  description?: string;
}

export const UNIT_KINDS = ['template', 'workflow', 'flow', 'graph', 'agent'] as const;
export type UnitKind = (typeof UNIT_KINDS)[number];

export const UNIT_ROLES = ['implementer', 'shepherd', 'verifier'] as const;
export type UnitRole = (typeof UNIT_ROLES)[number];

export const UNIT_SCHEMA_ORIGINS = ['declared', 'discovered'] as const;
export type UnitSchemaOrigin = (typeof UNIT_SCHEMA_ORIGINS)[number];

export interface DescriptorUnit {
  unitRef: string;
  kind: UnitKind;
  title: string;
  summary?: string;
  area?: ToolArea;
  description?: string;
  version?: string;
  tags?: string[];
  roles?: UnitRole[];
  inputs?: DescriptorParameter[];
  schemaOrigin?: UnitSchemaOrigin;
}

/**
 * The telemetry declaration (owner decision D3; design 7d5c0cdc §5.2, ratified
 * as TS-3).
 *
 * Descriptors are stored as IMMUTABLE VERSIONED JSONB in
 * `service_descriptor_versions` (migration 076), so declaring a tier means
 * publishing a NEW descriptor version — never editing one in place.
 *
 * Both fields are enforced at ingest, and both are deny-by-default: a
 * Connector with no `telemetry` block cannot write envelopes at all, and a
 * declared block with no `products` reports no products rather than all of
 * them. An allowlist that defaults to "everything" is not an allowlist.
 */
export interface DescriptorTelemetry {
  /** What this connector SENDS (ratified strategy §2.6.5). */
  tier: 'none' | 'presence' | 'full';
  /**
   * The adapter/product list this credential may report under (§5.2). One
   * Connector credential per installed outpost; a multi-tool outpost names
   * every product it reports here, and an envelope naming anything else is
   * rejected at ingest.
   */
  products?: string[];
}

/** §4.3: one declared class of content this source serves. */
export interface DescriptorKnowledgeClass {
  key: string;
  label?: string;
  content: KnowledgeContentKind;
}

/**
 * §4.3 — the declared-and-displayed knowledge block.
 *
 * `compartments` is REQUIRED NON-EMPTY (review R1-3). §4.3 states the reason
 * exactly: "a uniform/unpartitioned corpus declares ONE canonical
 * compartment (e.g. 'corpus'), so §7.2's required-equality check can never
 * make a contract-valid source unusable". An optional list would let a
 * source register with no compartment and then fail every result at the
 * equality check with nothing the operator could read as the cause.
 *
 * These are DECLARED NAMES, never membership (G-7). Core validates result
 * labels against them (§7.2) and displays provenance; permission truth
 * stays satellite-side (§6.1).
 */
export interface DescriptorKnowledgeSource {
  classes: DescriptorKnowledgeClass[];
  compartments: string[];
  protocol_version?: 2;
  compartment_mode?: 'dynamic-opaque';
  categories?: string[];
  /**
   * Card 40e0e542 (owner ruling E127 (5), selector amendment v1.2): the
   * declared `categories` that are this source's ARCHIVE. A search covers
   * current knowledge by default, so the core subtracts these from the
   * categories it asks this source to search unless the caller opts in with
   * `includeArchive`. A non-empty subset of `categories` without duplicates
   * (all of them is legal: such a source is searched only on opt-in); v2 only.
   * Declaring it narrows the default search and never grants anything.
   */
  archiveCategories?: string[];
  /**
   * RB-11 Governor v0 (card `b796067e`, D-8/D-9): the source DECLARES that it
   * accepts note writes through the door. Declaring it is one half of the
   * write-capability predicate (`KnowledgeSourcePolicy.isKnowledgeWriteCapable`);
   * the owner-plane `knowledgeWriteEndpoint` is the other, so — exactly as for
   * reads — neither half alone makes a source writable. Strict and minimal:
   * protocol 1, kinds `['note']` (v0 writes notes only; attachments are
   * DEFERRED), and only on a v2 dynamic-opaque block, because a write targets
   * an opaque compartment id the source resolves.
   */
  write?: DescriptorKnowledgeWrite;
  /**
   * Notes design v1.2 §6 (slice D-3): the source DECLARES that it answers the
   * note neighbourhood read. Strict and minimal, like `write`: exactly
   * {protocol_version: 1, neighbourhood: true}, v2 dynamic-opaque blocks only.
   * The core relays `GET /knowledge-contents/neighbourhood` to a source only
   * while its CURRENT descriptor declares it; the F14 Notes tab reads it too.
   */
  notes?: DescriptorKnowledgeNotes;
  /**
   * Note erase design v1.4 section 6: the source DECLARES that it erases a
   * note natively (its host runs a signed erasure order). Strict and minimal,
   * like `write`: exactly {protocol_version: 1, kinds: ['note']} or, with
   * DD-7 (document door section 10), {protocol_version: 1, kinds: ['note',
   * 'document']}; v2 dynamic-opaque blocks only. A knowledge.note_erase
   * request is fileable only while the source's CURRENT descriptor declares
   * 'note', a knowledge.document_erase request only while it declares
   * 'document'. The core accepts 'document' before any source announces it.
   */
  erasure?: DescriptorKnowledgeErasure;
}

/** Note erase design v1.4 section 6: the declared native erasure of a knowledge source. */
export interface DescriptorKnowledgeErasure {
  protocol_version: 1;
  kinds: ['note'] | ['note', 'document'];
}

/** Notes design v1.2 §6: the declared note reads of a knowledge source. */
export interface DescriptorKnowledgeNotes {
  protocol_version: 1;
  /** Notes design v1.2 section 6: the note neighbourhood read. */
  neighbourhood?: true;
  /** Knowledge views design v5 section 2.3 (slice V1): the outgoing links read. */
  links?: true;
  /** Knowledge views design v5 section 2.3 (slice V1): the note list read. */
  list?: true;
  /** Backlinks and graph design v1 section 3.4 (slice G3): the backlinks read. */
  backlinks?: true;
  /** Backlinks and graph design v1 section 3.4 (slice G3): the edges read among notes the caller already holds. */
  edges?: true;
  /** Task 72ed3810: source supports server-side connectivity filtering (unlinked/linked) on POST /knowledge/notes/list. */
  connectivityFilter?: true;
}

/** DD-5 (§8.2, §12.1): the closed allowlist of document media types a knowledge source may declare. */
export const DESCRIPTOR_DOCUMENT_MEDIA_TYPES = [
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'text/markdown',
  'text/plain',
] as const;

export type DescriptorDocumentMediaType = (typeof DESCRIPTOR_DOCUMENT_MEDIA_TYPES)[number];

export const DESCRIPTOR_DOCUMENT_MIN_BYTES = 1_048_576;
export const DESCRIPTOR_DOCUMENT_MAX_BYTES = 16_777_216;
/** ATT-B8 (design §9 "Sizes", E1258): audio/video-only large media up to 256 MiB. */
export const DESCRIPTOR_MEDIA_MEDIA_TYPES = [
  'audio/mpeg',
  'audio/mp3',
  'audio/mp4',
  'audio/x-m4a',
  'audio/ogg',
  'audio/opus',
  'audio/wav',
  'audio/x-wav',
  'audio/wave',
  'audio/webm',
  'audio/flac',
  'audio/x-flac',
  'video/mp4',
  'video/webm',
  'video/quicktime',
] as const;
export type DescriptorMediaMediaType = (typeof DESCRIPTOR_MEDIA_MEDIA_TYPES)[number];
export const DESCRIPTOR_MEDIA_MIN_BYTES = 1_048_576;
export const DESCRIPTOR_MEDIA_MAX_BYTES = 268_435_456;
export interface DescriptorKnowledgeWriteMedia {
  maxBytes: number;
  mediaTypes: DescriptorMediaMediaType[];
}
export const DESCRIPTOR_DOCUMENT_LAYOUTS = ['docling', 'text'] as const;
export type DescriptorDocumentLayout = (typeof DESCRIPTOR_DOCUMENT_LAYOUTS)[number];
export const DESCRIPTOR_DIGESTION_EMBEDDINGS = ['off', 'text', 'multimodal'] as const;
export type DescriptorDigestionEmbeddingsMode = (typeof DESCRIPTOR_DIGESTION_EMBEDDINGS)[number];
export const DESCRIPTOR_DIGESTION_TRANSCRIPTION_MODES = ['off', 'local', 'external'] as const;
export type DescriptorDigestionTranscriptionMode = (typeof DESCRIPTOR_DIGESTION_TRANSCRIPTION_MODES)[number];

export interface DescriptorKnowledgeWriteDocument {
  maxBytes: number;
  mediaTypes: DescriptorDocumentMediaType[];
  digestion: {
    ocr: boolean;
    ocrProvider?: string;
    ocrLanguages?: string[];
    captions: boolean;
    visionProvider?: string;
    visionModel?: string;
    layout: DescriptorDocumentLayout;
    embeddings?: DescriptorDigestionEmbeddingsMode;
    embeddingsExternal?: boolean;
    embeddingsProvider?: string;
    transcription?: DescriptorDigestionTranscriptionMode;
    transcriptionExternal?: boolean;
    transcriptionProvider?: string;
    transcriptionModel?: string;
    transcriptionMaxMinutesPerFile?: number;
    transcriptionMaxMinutesPerDay?: number;
  };
}

/**
 * The read flags a notes block may declare, in their normalised order. The
 * backlinks and graph design v1 section 3.4 (slice G3) adds `backlinks` and
 * `edges`: the core ships them first, and a source may declare them only after.
 */
export const DESCRIPTOR_NOTES_FLAGS = ['neighbourhood', 'links', 'list', 'backlinks', 'edges'] as const;

/** RB-11 Governor v0 + DD-5 (§12.1): the declared write surface of a knowledge source. */
export interface DescriptorKnowledgeWrite {
  protocol_version: 1;
  kinds: ['note'] | ['note', 'document'];
  document?: DescriptorKnowledgeWriteDocument;
  media?: DescriptorKnowledgeWriteMedia;
  /**
   * NM D-2 (notes design v1.2 §4.1, E499 (2)): the source declares the D-2
   * write door — a 256 KiB note body, the `via` claim, `retire`, `nonce` and
   * governed `links`. Absent: the source gets the pre-D-2 door (32 KiB body,
   * none of those fields, no `via`), so a core deployed before its source never
   * sends what that source or its gateway cannot take. Exactly 2 when present.
   */
  door_revision?: 2;
}

export interface ServiceDescriptor {
  /** Declare only after the installed pull worker supports this protocol. */
  nativeReview?: { protocolVersion: 1; sourceProduct: string };
  nativeExecution?: { protocolVersion: 1; sourceProduct: string };
  /** Execution Options v3.8 §3.5: optional UI hint when a Connector ignores personality. */
  personality?: 'ignored';
  options: DescriptorOption[];
  /** Declared exposed Tools (D-3): registry data; the Tool surface lands later in Phase 2. */
  tools?: DescriptorTool[];
  /** F9 Tool Registry v1.5 (§2.2): runnable Connector units (template, workflow, flow, graph, agent). */
  units?: DescriptorUnit[];
  /** Schema seat only — the discovery fetch machinery is RH-P2.2. */
  discovery?: { optionsEndpoint: string };
  /** Schema seat only — probe machinery lands with the consuming phase. */
  health?: { endpoint: string };
  /** D3: the telemetry tier and product allowlist, enforced at envelope ingest. */
  telemetry?: DescriptorTelemetry;
  /**
   * KNOWLEDGE-DESIGN `94747de9` §4.3. Agent-plane (`services:write`): a
   * re-declaration narrows or widens which QUERIES route to this source
   * (visible in coverage), never WHERE anything is sent — §4.2's
   * owner-plane endpoint owns that — and never whether identity is
   * disclosed. Declaring the block is one HALF of the knowledge-capability
   * predicate; the owner-plane endpoint is the other, and neither half
   * alone makes a Service knowledge-capable.
   */
  knowledgeSource?: DescriptorKnowledgeSource;
}

/** E-11 rich errors: every failure names the field, what was wrong, and the accepted form. */
export class DescriptorError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly field: string,
  ) {
    super(message);
    this.name = 'DescriptorError';
  }
}

const fail = (code: string, message: string, field: string): never => {
  throw new DescriptorError(code, message, field);
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function rejectUnknownKeys(
  obj: Record<string, unknown>,
  allowed: string[],
  field: string,
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      fail(
        'DESCRIPTOR_UNKNOWN_FIELD',
        `Unknown field '${key}' — accepted fields are: ${allowed.join(', ')}`,
        `${field}.${key}`,
      );
    }
  }
}

function validateKey(value: unknown, field: string): string {
  if (typeof value !== 'string' || !KEY_PATTERN.test(value)) {
    fail(
      'DESCRIPTOR_INVALID_KEY',
      `'key' must match ${KEY_PATTERN} (letters, digits, '_' or '-', starting with a letter, max 64 chars)`,
      field,
    );
  }
  return value as string;
}

function validateHttpUrl(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048) {
    fail('DESCRIPTOR_INVALID_URL', 'Expected a non-empty http(s) URL of at most 2048 characters', field);
  }
  let parsed: URL;
  try {
    parsed = new URL(value as string);
  } catch {
    return fail('DESCRIPTOR_INVALID_URL', 'Expected a valid absolute http(s) URL', field) as never;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    fail('DESCRIPTOR_INVALID_URL', `URL scheme must be http or https, got '${parsed.protocol}'`, field);
  }
  return value as string;
}

function validateAvailableWhen(raw: unknown, field: string): DescriptorAvailabilityCondition[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    fail('DESCRIPTOR_INVALID_DEPENDENCY', "'availableWhen' must be a non-empty array of conditions {setting, in}", field);
  }
  const arr = raw as unknown[];
  if (arr.length > DESCRIPTOR_MAX_AVAILABILITY_CONDITIONS) {
    fail(
      'DESCRIPTOR_TOO_LARGE',
      `'availableWhen' exceeds the ${DESCRIPTOR_MAX_AVAILABILITY_CONDITIONS}-condition bound`,
      field,
    );
  }
  return arr.map((entry, i) => {
    const entryField = `${field}[${i}]`;
    if (!isPlainObject(entry)) {
      fail('DESCRIPTOR_INVALID_DEPENDENCY', "each availableWhen condition must be an object {setting, in}", entryField);
    }
    const obj = entry as Record<string, unknown>;
    rejectUnknownKeys(obj, ['setting', 'in'], entryField);
    if (typeof obj.setting !== 'string' || !KEY_PATTERN.test(obj.setting)) {
      fail('DESCRIPTOR_INVALID_DEPENDENCY', `'setting' must match ${KEY_PATTERN}`, `${entryField}.setting`);
    }
    if (!Array.isArray(obj.in) || obj.in.length === 0) {
      fail('DESCRIPTOR_INVALID_DEPENDENCY', "'in' must be a non-empty array of matching enum or boolean values", `${entryField}.in`);
    }
    const inArr = obj.in as unknown[];
    if (inArr.length > DESCRIPTOR_MAX_CONDITION_VALUES) {
      fail(
        'DESCRIPTOR_TOO_LARGE',
        `'in' exceeds the ${DESCRIPTOR_MAX_CONDITION_VALUES}-value bound`,
        `${entryField}.in`,
      );
    }
    const values = inArr.map((val, vi) => {
      if (typeof val !== 'boolean' && (typeof val !== 'string' || val.length === 0 || val.length > 256)) {
        fail(
          'DESCRIPTOR_INVALID_DEPENDENCY',
          "each value in 'in' must be a boolean or a non-empty string of at most 256 characters",
          `${entryField}.in[${vi}]`,
        );
      }
      return val as string | boolean;
    });
    return { setting: obj.setting as string, in: values };
  });
}

function validateEnumValues(raw: unknown, field: string): DescriptorEnumValue[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    fail('DESCRIPTOR_INVALID_VALUES', "'values' must be a non-empty array for type 'enum'", field);
  }
  const arr = raw as unknown[];
  if (arr.length > DESCRIPTOR_MAX_VALUES) {
    fail(
      'DESCRIPTOR_TOO_LARGE',
      `'values' exceeds the ${DESCRIPTOR_MAX_VALUES}-entry bound`,
      field,
    );
  }
  const seen = new Set<string>();
  return arr.map((entry, i) => {
    const entryField = `${field}[${i}]`;
    if (!isPlainObject(entry)) {
      fail('DESCRIPTOR_INVALID_VALUES', "each enum value must be an object {value, label?, availableWhen?}", entryField);
    }
    const obj = entry as Record<string, unknown>;
    rejectUnknownKeys(obj, ['value', 'label', 'availableWhen'], entryField);
    if (typeof obj.value !== 'string' || obj.value.length === 0 || obj.value.length > 256) {
      fail('DESCRIPTOR_INVALID_VALUES', "'value' must be a non-empty string of at most 256 characters", `${entryField}.value`);
    }
    if (obj.label !== undefined && (typeof obj.label !== 'string' || obj.label.length > DESCRIPTOR_MAX_LABEL_LENGTH)) {
      fail('DESCRIPTOR_INVALID_LABEL', `'label' must be a string of at most ${DESCRIPTOR_MAX_LABEL_LENGTH} characters`, `${entryField}.label`);
    }
    const availableWhen = obj.availableWhen !== undefined
      ? validateAvailableWhen(obj.availableWhen, `${entryField}.availableWhen`)
      : undefined;
    const v = obj.value as string;
    if (seen.has(v)) {
      fail('DESCRIPTOR_DUPLICATE_VALUE', `duplicate enum value '${v}'`, `${entryField}.value`);
    }
    seen.add(v);
    return {
      value: v,
      ...(obj.label !== undefined ? { label: obj.label as string } : {}),
      ...(availableWhen !== undefined ? { availableWhen } : {}),
    };
  });
}

function validateParameter(
  raw: unknown,
  field: string,
  allowNestedParameters: boolean,
): DescriptorOption {
  if (!isPlainObject(raw)) {
    fail('DESCRIPTOR_INVALID_OPTION', 'each entry must be an object', field);
  }
  const obj = raw as Record<string, unknown>;
  if (!allowNestedParameters && 'parameters' in obj) {
    // E-17: one level deep — a parameter can never carry parameters of its
    // own. Checked before the generic unknown-field rejection so the
    // specific rule is the one a connector author reads.
    fail(
      'DESCRIPTOR_NESTED_PARAMETERS',
      "parameters may not be nested — E-17 allows one level of typed parameters per option, never a tree",
      `${field}.parameters`,
    );
  }
  const allowed = [
    'key', 'type', 'label', 'help', 'required', 'default', 'values', 'allowedReferences', 'availableWhen',
    ...(allowNestedParameters ? ['parameters'] : []),
  ];
  rejectUnknownKeys(obj, allowed, field);

  const key = validateKey(obj.key, `${field}.key`);
  if (typeof obj.type !== 'string' || !(OPTION_TYPES as readonly string[]).includes(obj.type)) {
    fail(
      'DESCRIPTOR_INVALID_TYPE',
      `'type' must be one of: ${OPTION_TYPES.join(', ')}`,
      `${field}.type`,
    );
  }
  const type = obj.type as OptionType;

  if (obj.label !== undefined && (typeof obj.label !== 'string' || obj.label.length > DESCRIPTOR_MAX_LABEL_LENGTH)) {
    fail('DESCRIPTOR_INVALID_LABEL', `'label' must be a string of at most ${DESCRIPTOR_MAX_LABEL_LENGTH} characters`, `${field}.label`);
  }
  if (obj.help !== undefined && (typeof obj.help !== 'string' || obj.help.length > DESCRIPTOR_MAX_HELP_LENGTH)) {
    fail('DESCRIPTOR_INVALID_HELP', `'help' must be a string of at most ${DESCRIPTOR_MAX_HELP_LENGTH} characters`, `${field}.help`);
  }
  if (obj.required !== undefined && typeof obj.required !== 'boolean') {
    fail('DESCRIPTOR_INVALID_REQUIRED', "'required' must be a boolean", `${field}.required`);
  }

  const out: DescriptorOption = { key, type };
  if (obj.label !== undefined) out.label = obj.label as string;
  if (obj.help !== undefined) out.help = obj.help as string;
  if (obj.required !== undefined) out.required = obj.required as boolean;
  if (obj.availableWhen !== undefined) {
    out.availableWhen = validateAvailableWhen(obj.availableWhen, `${field}.availableWhen`);
  }

  if (type === 'enum') {
    out.values = validateEnumValues(obj.values, `${field}.values`);
  } else if (obj.values !== undefined) {
    fail('DESCRIPTOR_INVALID_VALUES', `'values' is only accepted on type 'enum', not '${type}'`, `${field}.values`);
  }

  if (type === 'secretReference') {
    // R5: secret-typed entries carry connector-resolved reference NAMES,
    // never free-form caller input and never secret bytes on the board.
    if (obj.default !== undefined) {
      fail(
        'DESCRIPTOR_SECRET_VALUE',
        "a secretReference can never carry a 'default' — the board stores reference names, never secret material (RH-DESIGN.5 R5)",
        `${field}.default`,
      );
    }
    if (!Array.isArray(obj.allowedReferences) || obj.allowedReferences.length === 0) {
      fail(
        'DESCRIPTOR_MISSING_REFERENCES',
        "type 'secretReference' requires a non-empty 'allowedReferences' array of connector-resolved reference names",
        `${field}.allowedReferences`,
      );
    }
    const refs = obj.allowedReferences as unknown[];
    if (refs.length > DESCRIPTOR_MAX_REFERENCES) {
      fail('DESCRIPTOR_TOO_LARGE', `'allowedReferences' exceeds the ${DESCRIPTOR_MAX_REFERENCES}-entry bound`, `${field}.allowedReferences`);
    }
    const seen = new Set<string>();
    out.allowedReferences = refs.map((ref, i) => {
      if (typeof ref !== 'string' || !KEY_PATTERN.test(ref)) {
        fail(
          'DESCRIPTOR_INVALID_REFERENCE',
          `each reference name must match ${KEY_PATTERN} — a NAME the connector resolves on its own side, never a secret value`,
          `${field}.allowedReferences[${i}]`,
        );
      }
      if (seen.has(ref as string)) {
        fail('DESCRIPTOR_DUPLICATE_REFERENCE', `duplicate reference name '${ref}'`, `${field}.allowedReferences[${i}]`);
      }
      seen.add(ref as string);
      return ref as string;
    });
  } else if (obj.allowedReferences !== undefined) {
    fail(
      'DESCRIPTOR_INVALID_REFERENCE',
      `'allowedReferences' is only accepted on type 'secretReference', not '${type}'`,
      `${field}.allowedReferences`,
    );
  }

  if (obj.default !== undefined && type !== 'secretReference') {
    const d = obj.default;
    const typeOk =
      (type === 'boolean' && typeof d === 'boolean') ||
      (type === 'number' && typeof d === 'number' && Number.isFinite(d)) ||
      ((type === 'string' || type === 'resourceSelector') && typeof d === 'string' && (d as string).length <= 4096) ||
      (type === 'enum' && typeof d === 'string');
    if (!typeOk) {
      fail(
        'DESCRIPTOR_INVALID_DEFAULT',
        `'default' must match the declared type '${type}'`,
        `${field}.default`,
      );
    }
    if (type === 'enum' && !(out.values ?? []).some((v) => v.value === d)) {
      fail(
        'DESCRIPTOR_INVALID_DEFAULT',
        `'default' must be one of the declared enum values`,
        `${field}.default`,
      );
    }
    out.default = d as string | number | boolean;
  }

  return out;
}

function validateParameterList(
  raw: unknown,
  field: string,
): DescriptorParameter[] {
  if (!Array.isArray(raw)) {
    fail('DESCRIPTOR_INVALID_PARAMETERS', "'parameters' must be an array of typed parameter objects", field);
  }
  const arr = raw as unknown[];
  if (arr.length > DESCRIPTOR_MAX_PARAMETERS) {
    fail('DESCRIPTOR_TOO_LARGE', `'parameters' exceeds the ${DESCRIPTOR_MAX_PARAMETERS}-entry bound`, field);
  }
  const seen = new Set<string>();
  return arr.map((entry, i) => {
    const param = validateParameter(entry, `${field}[${i}]`, false);
    if (seen.has(param.key)) {
      fail('DESCRIPTOR_DUPLICATE_KEY', `duplicate parameter key '${param.key}'`, `${field}[${i}].key`);
    }
    seen.add(param.key);
    return param;
  });
}

/**
 * Validate an incoming descriptor (RH-P2.1 + Execution Options v3.8 §3.4/§3.5).
 * Throws DescriptorError naming the exact field on the first failure; returns the
 * normalized descriptor plus any non-fatal publish warnings (e.g. bounded walk
 * or never-available choice).
 */
export function validateDescriptorWithWarnings(
  input: unknown,
  validationOptions: { maxWalkSteps?: number } = {},
): DescriptorValidationResult {
  if (!isPlainObject(input)) {
    fail('DESCRIPTOR_INVALID', 'A descriptor must be a JSON object with an options array', 'descriptor');
  }
  const obj = input as Record<string, unknown>;
  rejectUnknownKeys(
    obj,
    ['options', 'tools', 'units', 'discovery', 'health', 'telemetry', 'knowledgeSource', 'nativeReview', 'nativeExecution', 'personality'],
    'descriptor',
  );

  const serialized = JSON.stringify(obj);
  if (Buffer.byteLength(serialized, 'utf8') > DESCRIPTOR_MAX_BYTES) {
    fail(
      'DESCRIPTOR_TOO_LARGE',
      `Descriptor exceeds the ${DESCRIPTOR_MAX_BYTES}-byte bound`,
      'descriptor',
    );
  }

  if (!Array.isArray(obj.options)) {
    fail('DESCRIPTOR_INVALID_OPTIONS', "'options' must be an array (empty is allowed for a service that declares no execution options)", 'descriptor.options');
  }
  const optionsRaw = obj.options as unknown[];
  if (optionsRaw.length > DESCRIPTOR_MAX_OPTIONS) {
    fail('DESCRIPTOR_TOO_LARGE', `'options' exceeds the ${DESCRIPTOR_MAX_OPTIONS}-entry bound`, 'descriptor.options');
  }
  const seenOptions = new Set<string>();
  const options = optionsRaw.map((entry, i) => {
    const option = validateParameter(entry, `descriptor.options[${i}]`, true);
    if (seenOptions.has(option.key)) {
      fail('DESCRIPTOR_DUPLICATE_KEY', `duplicate option key '${option.key}'`, `descriptor.options[${i}].key`);
    }
    seenOptions.add(option.key);
    const rawEntry = entry as Record<string, unknown>;
    if (rawEntry.parameters !== undefined) {
      option.parameters = validateParameterList(rawEntry.parameters, `descriptor.options[${i}].parameters`);
    }
    return option;
  });

  const descriptor: ServiceDescriptor = { options };

  if (obj.telemetry !== undefined) {
    // D3 validation. A malformed telemetry block is a REFUSED descriptor, not a
    // silently-ignored one: a connector that believes it declared Tier 0 and
    // did not would fail closed at ingest with no idea why.
    if (!isPlainObject(obj.telemetry)) {
      fail('DESCRIPTOR_INVALID_TELEMETRY', "'telemetry' must be an object {tier, products?}", 'descriptor.telemetry');
    }
    const telemetry = obj.telemetry as Record<string, unknown>;
    rejectUnknownKeys(telemetry, ['tier', 'products'], 'descriptor.telemetry');
    if (telemetry.tier !== 'none' && telemetry.tier !== 'presence' && telemetry.tier !== 'full') {
      fail('DESCRIPTOR_INVALID_TELEMETRY', "'tier' must be one of: none, presence, full", 'descriptor.telemetry.tier');
    }
    const declared: DescriptorTelemetry = { tier: telemetry.tier as DescriptorTelemetry['tier'] };
    if (telemetry.products !== undefined) {
      if (!Array.isArray(telemetry.products) || telemetry.products.length > DESCRIPTOR_MAX_TOOLS) {
        fail('DESCRIPTOR_INVALID_TELEMETRY', `'products' must be an array of at most ${DESCRIPTOR_MAX_TOOLS} product keys`, 'descriptor.telemetry.products');
      }
      const seenProducts = new Set<string>();
      declared.products = (telemetry.products as unknown[]).map((entry, i) => {
        if (typeof entry !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(entry)) {
          fail('DESCRIPTOR_INVALID_TELEMETRY', 'each product must be a bounded product key', `descriptor.telemetry.products[${i}]`);
        }
        const product = entry as string;
        if (seenProducts.has(product)) {
          fail('DESCRIPTOR_DUPLICATE_KEY', `duplicate product '${product}'`, `descriptor.telemetry.products[${i}]`);
        }
        seenProducts.add(product);
        return product;
      });
    }
    descriptor.telemetry = declared;
  }

  if (obj.tools !== undefined) {
    if (!Array.isArray(obj.tools)) {
      fail('DESCRIPTOR_INVALID_TOOLS', "'tools' must be an array of {name, description?} declarations", 'descriptor.tools');
    }
    const toolsRaw = obj.tools as unknown[];
    if (toolsRaw.length > DESCRIPTOR_MAX_TOOLS) {
      fail('DESCRIPTOR_TOO_LARGE', `'tools' exceeds the ${DESCRIPTOR_MAX_TOOLS}-entry bound`, 'descriptor.tools');
    }
    const seenTools = new Set<string>();
    descriptor.tools = toolsRaw.map((entry, i) => {
      const entryField = `descriptor.tools[${i}]`;
      if (!isPlainObject(entry)) {
        fail('DESCRIPTOR_INVALID_TOOLS', 'each declared Tool must be an object {name, description?}', entryField);
      }
      const tool = entry as Record<string, unknown>;
      rejectUnknownKeys(tool, ['name', 'description'], entryField);
      if (typeof tool.name !== 'string' || !KEY_PATTERN.test(tool.name)) {
        fail('DESCRIPTOR_INVALID_TOOLS', `'name' must match ${KEY_PATTERN}`, `${entryField}.name`);
      }
      if (tool.description !== undefined && (typeof tool.description !== 'string' || tool.description.length > DESCRIPTOR_MAX_HELP_LENGTH)) {
        fail('DESCRIPTOR_INVALID_TOOLS', `'description' must be a string of at most ${DESCRIPTOR_MAX_HELP_LENGTH} characters`, `${entryField}.description`);
      }
      const name = tool.name as string;
      if (seenTools.has(name)) {
        fail('DESCRIPTOR_DUPLICATE_KEY', `duplicate Tool name '${name}'`, `${entryField}.name`);
      }
      seenTools.add(name);
      return {
        name,
        ...(tool.description !== undefined ? { description: tool.description as string } : {}),
      };
    });
  }

  if (obj.units !== undefined) {
    if (!Array.isArray(obj.units)) {
      fail('DESCRIPTOR_INVALID_UNITS', "'units' must be an array of runnable unit declarations", 'descriptor.units');
    }
    const unitsRaw = obj.units as unknown[];
    if (unitsRaw.length > DESCRIPTOR_MAX_UNITS) {
      fail('DESCRIPTOR_TOO_LARGE', `'units' exceeds the ${DESCRIPTOR_MAX_UNITS}-entry bound`, 'descriptor.units');
    }
    const seenUnits = new Set<string>();
    descriptor.units = unitsRaw.map((entry, i) => {
      const entryField = `descriptor.units[${i}]`;
      if (!isPlainObject(entry)) {
        fail('DESCRIPTOR_INVALID_UNITS', 'each unit must be a plain object', entryField);
      }
      const unit = entry as Record<string, unknown>;
      rejectUnknownKeys(
        unit,
        ['unitRef', 'kind', 'title', 'summary', 'area', 'description', 'version', 'tags', 'roles', 'inputs', 'schemaOrigin'],
        entryField,
      );
      if (typeof unit.unitRef !== 'string' || !UNIT_REF_PATTERN.test(unit.unitRef)) {
        fail('DESCRIPTOR_INVALID_UNITS', `'unitRef' must match ${UNIT_REF_PATTERN}`, `${entryField}.unitRef`);
      }
      const unitRef = unit.unitRef as string;
      if (seenUnits.has(unitRef)) {
        fail('DESCRIPTOR_INVALID_UNITS', `duplicate unitRef '${unitRef}'`, `${entryField}.unitRef`);
      }
      seenUnits.add(unitRef);
      if (typeof unit.kind !== 'string' || !(UNIT_KINDS as readonly string[]).includes(unit.kind)) {
        fail('DESCRIPTOR_INVALID_UNITS', `'kind' must be one of: ${UNIT_KINDS.join(', ')}`, `${entryField}.kind`);
      }
      if (typeof unit.title !== 'string') {
        fail('DESCRIPTOR_INVALID_UNITS', "'title' must be a non-empty string", `${entryField}.title`);
      }
      const title = (unit.title as string).trim();
      if (title.length === 0 || title.length > DESCRIPTOR_MAX_UNIT_TITLE_LENGTH) {
        fail('DESCRIPTOR_INVALID_UNITS', `'title' must be 1..${DESCRIPTOR_MAX_UNIT_TITLE_LENGTH} characters`, `${entryField}.title`);
      }
      let summary: string | undefined;
      if (unit.summary !== undefined) {
        if (typeof unit.summary !== 'string' || unit.summary.trim().length === 0 || unit.summary.length > DESCRIPTOR_MAX_UNIT_SUMMARY_LENGTH) {
          fail('DESCRIPTOR_INVALID_UNITS', `'summary' must be 1..${DESCRIPTOR_MAX_UNIT_SUMMARY_LENGTH} characters`, `${entryField}.summary`);
        }
        summary = (unit.summary as string).trim();
      }
      let area: ToolArea | undefined;
      if (unit.area !== undefined) {
        if (!isToolArea(unit.area)) {
          fail('DESCRIPTOR_INVALID_UNITS', `'area' must be one of: ${TOOL_AREAS.join(', ')}`, `${entryField}.area`);
        }
        area = unit.area as ToolArea;
      }
      let description: string | undefined;
      if (unit.description !== undefined) {
        if (typeof unit.description !== 'string' || unit.description.length > DESCRIPTOR_MAX_UNIT_DESCRIPTION_LENGTH) {
          fail('DESCRIPTOR_INVALID_UNITS', `'description' must be at most ${DESCRIPTOR_MAX_UNIT_DESCRIPTION_LENGTH} characters`, `${entryField}.description`);
        }
        description = unit.description as string;
      }
      let version: string | undefined;
      if (unit.version !== undefined) {
        if (typeof unit.version !== 'string' || unit.version.trim().length === 0 || unit.version.length > DESCRIPTOR_MAX_UNIT_VERSION_LENGTH) {
          fail('DESCRIPTOR_INVALID_UNITS', `'version' must be 1..${DESCRIPTOR_MAX_UNIT_VERSION_LENGTH} characters`, `${entryField}.version`);
        }
        version = unit.version as string;
      }
      let tags: string[] | undefined;
      if (unit.tags !== undefined) {
        if (!Array.isArray(unit.tags) || unit.tags.length > DESCRIPTOR_MAX_UNIT_TAGS) {
          fail('DESCRIPTOR_INVALID_UNITS', `'tags' must be an array of at most ${DESCRIPTOR_MAX_UNIT_TAGS} strings`, `${entryField}.tags`);
        }
        tags = (unit.tags as unknown[]).map((tag, ti) => {
          if (typeof tag !== 'string' || tag.trim().length === 0 || tag.length > DESCRIPTOR_MAX_UNIT_TAG_LENGTH) {
            fail('DESCRIPTOR_INVALID_UNITS', `each tag must be 1..${DESCRIPTOR_MAX_UNIT_TAG_LENGTH} characters`, `${entryField}.tags[${ti}]`);
          }
          return tag as string;
        });
      }
      let roles: UnitRole[] = ['implementer'];
      if (unit.roles !== undefined) {
        if (!Array.isArray(unit.roles) || unit.roles.length === 0) {
          fail('DESCRIPTOR_INVALID_UNITS', `'roles' must be a non-empty subset of: ${UNIT_ROLES.join(', ')}`, `${entryField}.roles`);
        }
        const seenRoles = new Set<string>();
        roles = (unit.roles as unknown[]).map((r, ri) => {
          if (typeof r !== 'string' || !(UNIT_ROLES as readonly string[]).includes(r)) {
            fail('DESCRIPTOR_INVALID_UNITS', `'roles[${ri}]' must be one of: ${UNIT_ROLES.join(', ')}`, `${entryField}.roles[${ri}]`);
          }
          const role = r as string;
          if (seenRoles.has(role)) {
            fail('DESCRIPTOR_DUPLICATE_KEY', `duplicate role '${role}'`, `${entryField}.roles[${ri}]`);
          }
          seenRoles.add(role);
          return role as UnitRole;
        });
      }
      let inputs: DescriptorParameter[] | undefined;
      if (unit.inputs !== undefined) {
        if (!Array.isArray(unit.inputs)) {
          fail('DESCRIPTOR_INVALID_UNITS', "'inputs' must be an array of flat typed parameters", `${entryField}.inputs`);
        }
        const rawInputs = unit.inputs as unknown[];
        if (rawInputs.length > DESCRIPTOR_MAX_PARAMETERS) {
          fail('DESCRIPTOR_TOO_LARGE', `'inputs' exceeds the ${DESCRIPTOR_MAX_PARAMETERS}-entry bound`, `${entryField}.inputs`);
        }
        const seenInputs = new Set<string>();
        inputs = rawInputs.map((paramRaw, pi) => {
          const param = validateParameter(paramRaw, `${entryField}.inputs[${pi}]`, false);
          if (seenInputs.has(param.key)) {
            fail('DESCRIPTOR_DUPLICATE_KEY', `duplicate input key '${param.key}'`, `${entryField}.inputs[${pi}].key`);
          }
          seenInputs.add(param.key);
          return param;
        });
      }
      let schemaOrigin: UnitSchemaOrigin = 'declared';
      if (unit.schemaOrigin !== undefined) {
        if (typeof unit.schemaOrigin !== 'string' || !(UNIT_SCHEMA_ORIGINS as readonly string[]).includes(unit.schemaOrigin)) {
          fail('DESCRIPTOR_INVALID_UNITS', `'schemaOrigin' must be one of: ${UNIT_SCHEMA_ORIGINS.join(', ')}`, `${entryField}.schemaOrigin`);
        }
        schemaOrigin = unit.schemaOrigin as UnitSchemaOrigin;
      }
      return {
        unitRef,
        kind: unit.kind as UnitKind,
        title,
        ...(summary !== undefined ? { summary } : {}),
        ...(area !== undefined ? { area } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(version !== undefined ? { version } : {}),
        ...(tags !== undefined ? { tags } : {}),
        roles,
        ...(inputs !== undefined ? { inputs } : {}),
        schemaOrigin,
      };
    });
  }

  if (obj.nativeReview !== undefined) {
    if (!isPlainObject(obj.nativeReview)) fail('DESCRIPTOR_INVALID_NATIVE_REVIEW', 'Expected native review capability', 'descriptor.nativeReview');
    const native = obj.nativeReview as Record<string, unknown>;
    rejectUnknownKeys(native, ['protocolVersion', 'sourceProduct'], 'descriptor.nativeReview');
    if (native.protocolVersion !== 1 || typeof native.sourceProduct !== 'string'
      || !descriptor.telemetry?.products?.includes(native.sourceProduct) || descriptor.telemetry.tier === 'none') {
      fail('DESCRIPTOR_INVALID_NATIVE_REVIEW', 'Protocol 1 and a declared telemetry product are required', 'descriptor.nativeReview');
    }
    descriptor.nativeReview = { protocolVersion: 1, sourceProduct: native.sourceProduct as string };
  }
  if (obj.nativeExecution !== undefined) {
    if (!isPlainObject(obj.nativeExecution)) fail('DESCRIPTOR_INVALID_NATIVE_EXECUTION', 'Expected native execution capability', 'descriptor.nativeExecution');
    const native = obj.nativeExecution as Record<string, unknown>;
    rejectUnknownKeys(native, ['protocolVersion', 'sourceProduct'], 'descriptor.nativeExecution');
    if (native.protocolVersion !== 1 || typeof native.sourceProduct !== 'string'
      || !descriptor.telemetry?.products?.includes(native.sourceProduct) || descriptor.telemetry.tier === 'none') {
      fail('DESCRIPTOR_INVALID_NATIVE_EXECUTION', 'Protocol 1 and a declared telemetry product are required', 'descriptor.nativeExecution');
    }
    descriptor.nativeExecution = { protocolVersion: 1, sourceProduct: native.sourceProduct as string };
  }
  if (obj.discovery !== undefined) {
    if (!isPlainObject(obj.discovery)) {
      fail('DESCRIPTOR_INVALID_DISCOVERY', "'discovery' must be an object {optionsEndpoint}", 'descriptor.discovery');
    }
    const discovery = obj.discovery as Record<string, unknown>;
    rejectUnknownKeys(discovery, ['optionsEndpoint'], 'descriptor.discovery');
    descriptor.discovery = {
      optionsEndpoint: validateHttpUrl(discovery.optionsEndpoint, 'descriptor.discovery.optionsEndpoint'),
    };
  }

  if (obj.knowledgeSource !== undefined) {
    // §4.3. A malformed block is a REFUSED descriptor, not a silently
    // ignored one, on the telemetry-block precedent above: a source that
    // believes it declared two compartments and did not would have every
    // result dropped at §7.2's equality check with no readable cause.
    if (!isPlainObject(obj.knowledgeSource)) {
      fail('DESCRIPTOR_INVALID_KNOWLEDGE_SOURCE', "'knowledgeSource' must be an object {classes, compartments}", 'descriptor.knowledgeSource');
    }
    const block = obj.knowledgeSource as Record<string, unknown>;
    rejectUnknownKeys(block, ['classes', 'compartments', 'protocol_version', 'compartment_mode', 'categories', 'archiveCategories', 'write', 'notes', 'erasure'], 'descriptor.knowledgeSource');

    if (!Array.isArray(block.classes) || block.classes.length < 1 || block.classes.length > DESCRIPTOR_MAX_KNOWLEDGE_CLASSES) {
      fail(
        'DESCRIPTOR_INVALID_KNOWLEDGE_SOURCE',
        `'classes' must be an array of 1..${DESCRIPTOR_MAX_KNOWLEDGE_CLASSES} declared content classes`,
        'descriptor.knowledgeSource.classes',
      );
    }
    const seenClasses = new Set<string>();
    const classes = (block.classes as unknown[]).map((entry, i) => {
      const entryField = `descriptor.knowledgeSource.classes[${i}]`;
      if (!isPlainObject(entry)) {
        fail('DESCRIPTOR_INVALID_KNOWLEDGE_SOURCE', 'each declared class must be an object {key, label?, content}', entryField);
      }
      const raw = entry as Record<string, unknown>;
      rejectUnknownKeys(raw, ['key', 'label', 'content'], entryField);
      if (typeof raw.key !== 'string' || !KEY_PATTERN.test(raw.key)) {
        fail('DESCRIPTOR_INVALID_KNOWLEDGE_SOURCE', `'key' must match ${KEY_PATTERN}`, `${entryField}.key`);
      }
      if (raw.label !== undefined && (typeof raw.label !== 'string' || raw.label.length > DESCRIPTOR_MAX_LABEL_LENGTH)) {
        fail('DESCRIPTOR_INVALID_KNOWLEDGE_SOURCE', `'label' must be a string of at most ${DESCRIPTOR_MAX_LABEL_LENGTH} characters`, `${entryField}.label`);
      }
      if (!(KNOWLEDGE_CONTENT_KINDS as readonly string[]).includes(raw.content as string)) {
        fail('DESCRIPTOR_INVALID_KNOWLEDGE_SOURCE', `'content' must be one of: ${KNOWLEDGE_CONTENT_KINDS.join(', ')}`, `${entryField}.content`);
      }
      const key = raw.key as string;
      if (seenClasses.has(key)) {
        fail('DESCRIPTOR_DUPLICATE_KEY', `duplicate class key '${key}'`, `${entryField}.key`);
      }
      seenClasses.add(key);
      return {
        key,
        ...(raw.label !== undefined ? { label: raw.label as string } : {}),
        content: raw.content as KnowledgeContentKind,
      };
    });

    const v2 = block.protocol_version === 2;
    if (block.protocol_version !== undefined && !v2) fail('DESCRIPTOR_INVALID_KNOWLEDGE_SOURCE', 'Unsupported knowledge protocol', 'descriptor.knowledgeSource.protocol_version');
    if (v2) {
      if (block.compartment_mode !== 'dynamic-opaque' || (block.compartments !== undefined && (!Array.isArray(block.compartments) || block.compartments.length !== 0))
        || !Array.isArray(block.categories) || !block.categories.length || block.categories.length > 64
        || !block.categories.every(c => typeof c === 'string' && c.length <= 128 && /^[a-z][a-z0-9-]*:[a-z][a-z0-9._-]*$/.test(c))
        || new Set(block.categories).size !== block.categories.length) fail('DESCRIPTOR_INVALID_KNOWLEDGE_SOURCE', 'Invalid dynamic Compartment descriptor', 'descriptor.knowledgeSource');
      descriptor.knowledgeSource = { classes, compartments: [], protocol_version: 2, compartment_mode: 'dynamic-opaque', categories: block.categories as string[] };
      // Card 40e0e542: the archive is a SUBSET of the declared vocabulary. A
      // category outside it would be subtracted from nothing while the real
      // archive stayed in the default search, so it refuses the descriptor.
      if (block.archiveCategories !== undefined) {
        const declaredCategories = block.categories as string[];
        const archive = block.archiveCategories;
        if (!Array.isArray(archive) || archive.length < 1 || archive.length > 64 || new Set(archive).size !== archive.length
          || !archive.every((category) => typeof category === 'string' && declaredCategories.includes(category))) {
          fail('DESCRIPTOR_INVALID_KNOWLEDGE_SOURCE', "'archiveCategories' must be a non-empty subset of the declared 'categories', without duplicates", 'descriptor.knowledgeSource.archiveCategories');
        }
        descriptor.knowledgeSource.archiveCategories = [...(archive as string[])];
      }
      // RB-11 Governor v0 (+ NM D-2 door_revision, DD-5 document block): the
      // optional write block, refused unless it is EXACTLY {protocol_version: 1,
      // kinds: ['note'] | ['note', 'document'], door_revision?: 2, document?}
      // with `document` present iff 'document' is declared. A malformed block is a
      // refused descriptor, never a silently ignored one (the telemetry-block
      // precedent above): a source that believes it declared writes and did
      // not would have every write refused with nothing the owner could read.
      if (block.write !== undefined) {
        if (!isPlainObject(block.write)) {
          fail('DESCRIPTOR_INVALID_KNOWLEDGE_SOURCE', "'write' must be an object {protocol_version: 1, kinds: ['note'] | ['note', 'document'], document?}", 'descriptor.knowledgeSource.write');
        }
        const write = block.write as Record<string, unknown>;
        rejectUnknownKeys(write, ['protocol_version', 'kinds', 'door_revision', 'document', 'media'], 'descriptor.knowledgeSource.write');
        const kindsArr = Array.isArray(write.kinds) ? write.kinds : null;
        const isNoteOnly = kindsArr !== null && kindsArr.length === 1 && kindsArr[0] === 'note';
        const isNoteAndDoc = kindsArr !== null && kindsArr.length === 2 && kindsArr[0] === 'note' && kindsArr[1] === 'document';
        if (write.protocol_version !== 1 || (!isNoteOnly && !isNoteAndDoc)) {
          fail('DESCRIPTOR_INVALID_KNOWLEDGE_SOURCE', "'write' must have protocol_version: 1 and kinds: ['note'] or ['note', 'document']", 'descriptor.knowledgeSource.write');
        }
        if (write.door_revision !== undefined && write.door_revision !== 2) {
          fail('DESCRIPTOR_INVALID_KNOWLEDGE_SOURCE', "'write.door_revision' is absent or exactly 2 (the NM D-2 write door)", 'descriptor.knowledgeSource.write.door_revision');
        }
        const doorRevision = write.door_revision === 2 ? { door_revision: 2 as const } : {};
        if (isNoteOnly) {
          if (write.document !== undefined) {
            fail('DESCRIPTOR_INVALID_KNOWLEDGE_SOURCE', "'write.document' requires 'document' in 'write.kinds'", 'descriptor.knowledgeSource.write.document');
          }
          if (write.media !== undefined) {
            fail('DESCRIPTOR_INVALID_KNOWLEDGE_SOURCE', "'write.media' requires 'document' in 'write.kinds'", 'descriptor.knowledgeSource.write.media');
          }
          descriptor.knowledgeSource.write = { protocol_version: 1, kinds: ['note'], ...doorRevision };
        } else {
          if (!isPlainObject(write.document)) {
            fail('DESCRIPTOR_INVALID_KNOWLEDGE_SOURCE', "'write.document' is required when 'write.kinds' includes 'document'", 'descriptor.knowledgeSource.write.document');
          }
          const doc = write.document as Record<string, unknown>;
          rejectUnknownKeys(doc, ['maxBytes', 'mediaTypes', 'digestion'], 'descriptor.knowledgeSource.write.document');
          if (typeof doc.maxBytes !== 'number' || !Number.isInteger(doc.maxBytes) || doc.maxBytes < DESCRIPTOR_DOCUMENT_MIN_BYTES || doc.maxBytes > DESCRIPTOR_DOCUMENT_MAX_BYTES) {
            fail('DESCRIPTOR_INVALID_KNOWLEDGE_SOURCE', `'maxBytes' must be an integer in ${DESCRIPTOR_DOCUMENT_MIN_BYTES}..${DESCRIPTOR_DOCUMENT_MAX_BYTES}`, 'descriptor.knowledgeSource.write.document.maxBytes');
          }
          if (!Array.isArray(doc.mediaTypes) || doc.mediaTypes.length < 1 || doc.mediaTypes.length > DESCRIPTOR_DOCUMENT_MEDIA_TYPES.length) {
            fail('DESCRIPTOR_INVALID_KNOWLEDGE_SOURCE', "'mediaTypes' must be a non-empty subset of the allowed document media types", 'descriptor.knowledgeSource.write.document.mediaTypes');
          }
          const seenMediaTypes = new Set<string>();
          const mediaTypes: DescriptorDocumentMediaType[] = (doc.mediaTypes as unknown[]).map((entry, idx) => {
            const mtField = `descriptor.knowledgeSource.write.document.mediaTypes[${idx}]`;
            if (typeof entry !== 'string' || !(DESCRIPTOR_DOCUMENT_MEDIA_TYPES as readonly string[]).includes(entry)) {
              fail('DESCRIPTOR_INVALID_KNOWLEDGE_SOURCE', `unsupported document mediaType '${String(entry)}'`, mtField);
            }
            if (seenMediaTypes.has(entry as string)) {
              fail('DESCRIPTOR_DUPLICATE_KEY', `duplicate document mediaType '${entry as string}'`, mtField);
            }
            seenMediaTypes.add(entry as string);
            return entry as DescriptorDocumentMediaType;
          });
          if (!isPlainObject(doc.digestion)) {
            fail('DESCRIPTOR_INVALID_KNOWLEDGE_SOURCE', "'digestion' must be an object {ocr: boolean, captions: boolean, layout: 'docling' | 'text', ...}", 'descriptor.knowledgeSource.write.document.digestion');
          }
          const digestion = doc.digestion as Record<string, unknown>;
          rejectUnknownKeys(
            digestion,
            [
              'ocr', 'ocrProvider', 'ocrLanguages', 'captions', 'visionProvider', 'visionModel', 'layout',
              'embeddings', 'embeddingsExternal', 'embeddingsProvider',
              'transcription', 'transcriptionExternal', 'transcriptionProvider', 'transcriptionModel',
              'transcriptionMaxMinutesPerFile', 'transcriptionMaxMinutesPerDay',
            ],
            'descriptor.knowledgeSource.write.document.digestion',
          );
          if (typeof digestion.ocr !== 'boolean') {
            fail('DESCRIPTOR_INVALID_KNOWLEDGE_SOURCE', "'digestion.ocr' must be a boolean", 'descriptor.knowledgeSource.write.document.digestion.ocr');
          }
          if (typeof digestion.captions !== 'boolean') {
            fail('DESCRIPTOR_INVALID_KNOWLEDGE_SOURCE', "'digestion.captions' must be a boolean", 'descriptor.knowledgeSource.write.document.digestion.captions');
          }
          if (digestion.layout !== 'docling' && digestion.layout !== 'text') {
            fail('DESCRIPTOR_INVALID_KNOWLEDGE_SOURCE', "'digestion.layout' must be 'docling' or 'text'", 'descriptor.knowledgeSource.write.document.digestion.layout');
          }
          const normalizedDigestion: DescriptorKnowledgeWriteDocument['digestion'] = {
            ocr: digestion.ocr as boolean,
            captions: digestion.captions as boolean,
            layout: digestion.layout as DescriptorDocumentLayout,
          };
          if (digestion.ocrLanguages !== undefined) {
            if (
              !Array.isArray(digestion.ocrLanguages)
              || digestion.ocrLanguages.length < 1
              || digestion.ocrLanguages.length > 16
              || digestion.ocrLanguages.some((l) => typeof l !== 'string' || !/^[a-z]{2,8}(?:_[a-z]{2,8})?$/.test(l))
            ) {
              fail('DESCRIPTOR_INVALID_KNOWLEDGE_SOURCE', "'digestion.ocrLanguages' must be 1..16 ISO language tags", 'descriptor.knowledgeSource.write.document.digestion.ocrLanguages');
            }
            normalizedDigestion.ocrLanguages = [...(digestion.ocrLanguages as string[])];
          }
          const safeProviderLabel = (value: unknown, field: string): string => {
            if (typeof value !== 'string' || value.trim().length === 0 || value.length > 128) {
              fail('DESCRIPTOR_INVALID_KNOWLEDGE_SOURCE', `'${field}' must be a non-empty label of at most 128 characters`, field);
            }
            const trimmed = (value as string).trim();
            if (/^https?:\/\//i.test(trimmed) || /^secret-ref:/i.test(trimmed) || /^rh_/.test(trimmed)) {
              fail('DESCRIPTOR_INVALID_KNOWLEDGE_SOURCE', `'${field}' may name only a provider label, never a URL, token or secret reference`, field);
            }
            return trimmed;
          };
          if (digestion.ocrProvider !== undefined) {
            if (normalizedDigestion.ocr !== true) {
              fail('DESCRIPTOR_INVALID_KNOWLEDGE_SOURCE', "'digestion.ocrProvider' requires 'digestion.ocr: true'", 'descriptor.knowledgeSource.write.document.digestion.ocrProvider');
            }
            normalizedDigestion.ocrProvider = safeProviderLabel(
              digestion.ocrProvider,
              'descriptor.knowledgeSource.write.document.digestion.ocrProvider',
            );
          }
          if (digestion.visionProvider !== undefined) {
            if (normalizedDigestion.captions !== true) {
              fail('DESCRIPTOR_INVALID_KNOWLEDGE_SOURCE', "'digestion.visionProvider' requires 'digestion.captions: true'", 'descriptor.knowledgeSource.write.document.digestion.visionProvider');
            }
            normalizedDigestion.visionProvider = safeProviderLabel(
              digestion.visionProvider,
              'descriptor.knowledgeSource.write.document.digestion.visionProvider',
            );
          }
          if (digestion.visionModel !== undefined) {
            if (normalizedDigestion.captions !== true) {
              fail('DESCRIPTOR_INVALID_KNOWLEDGE_SOURCE', "'digestion.visionModel' requires 'digestion.captions: true'", 'descriptor.knowledgeSource.write.document.digestion.visionModel');
            }
            normalizedDigestion.visionModel = safeProviderLabel(
              digestion.visionModel,
              'descriptor.knowledgeSource.write.document.digestion.visionModel',
            );
          }
          if (digestion.embeddings !== undefined) {
            if (typeof digestion.embeddings !== 'string' || !(DESCRIPTOR_DIGESTION_EMBEDDINGS as readonly string[]).includes(digestion.embeddings)) {
              fail('DESCRIPTOR_INVALID_KNOWLEDGE_SOURCE', "'digestion.embeddings' must be 'off', 'text', or 'multimodal'", 'descriptor.knowledgeSource.write.document.digestion.embeddings');
            }
            normalizedDigestion.embeddings = digestion.embeddings as DescriptorDigestionEmbeddingsMode;
          }
          if (digestion.embeddingsExternal !== undefined) {
            const embExt = digestion.embeddingsExternal;
            if (typeof embExt !== 'boolean') {
              fail('DESCRIPTOR_INVALID_KNOWLEDGE_SOURCE', "'digestion.embeddingsExternal' must be a boolean", 'descriptor.knowledgeSource.write.document.digestion.embeddingsExternal');
            }
            if (embExt === true && (normalizedDigestion.embeddings === 'off' || digestion.embeddingsProvider === undefined)) {
              fail('DESCRIPTOR_INVALID_KNOWLEDGE_SOURCE', "'digestion.embeddingsExternal: true' requires active embeddings and 'digestion.embeddingsProvider'", 'descriptor.knowledgeSource.write.document.digestion.embeddingsProvider');
            }
            normalizedDigestion.embeddingsExternal = embExt as boolean;
          }
          if (digestion.embeddingsProvider !== undefined) {
            normalizedDigestion.embeddingsProvider = safeProviderLabel(
              digestion.embeddingsProvider,
              'descriptor.knowledgeSource.write.document.digestion.embeddingsProvider',
            );
          }
          if (digestion.transcription !== undefined) {
            if (typeof digestion.transcription !== 'string' || !(DESCRIPTOR_DIGESTION_TRANSCRIPTION_MODES as readonly string[]).includes(digestion.transcription)) {
              fail('DESCRIPTOR_INVALID_KNOWLEDGE_SOURCE', "'digestion.transcription' must be 'off', 'local', or 'external'", 'descriptor.knowledgeSource.write.document.digestion.transcription');
            }
            normalizedDigestion.transcription = digestion.transcription as DescriptorDigestionTranscriptionMode;
          }
          if (digestion.transcriptionExternal !== undefined) {
            const trExt = digestion.transcriptionExternal;
            if (typeof trExt !== 'boolean') {
              fail('DESCRIPTOR_INVALID_KNOWLEDGE_SOURCE', "'digestion.transcriptionExternal' must be a boolean", 'descriptor.knowledgeSource.write.document.digestion.transcriptionExternal');
            }
            if (trExt === true && (normalizedDigestion.transcription !== 'external' || digestion.transcriptionProvider === undefined)) {
              fail('DESCRIPTOR_INVALID_KNOWLEDGE_SOURCE', "'digestion.transcriptionExternal: true' requires transcription 'external' and 'digestion.transcriptionProvider'", 'descriptor.knowledgeSource.write.document.digestion.transcriptionProvider');
            }
            normalizedDigestion.transcriptionExternal = trExt as boolean;
          }
          if (digestion.transcriptionProvider !== undefined) {
            normalizedDigestion.transcriptionProvider = safeProviderLabel(
              digestion.transcriptionProvider,
              'descriptor.knowledgeSource.write.document.digestion.transcriptionProvider',
            );
          }
          if (digestion.transcriptionModel !== undefined) {
            normalizedDigestion.transcriptionModel = safeProviderLabel(
              digestion.transcriptionModel,
              'descriptor.knowledgeSource.write.document.digestion.transcriptionModel',
            );
          }
          if (digestion.transcriptionMaxMinutesPerFile !== undefined) {
            const maxFile = digestion.transcriptionMaxMinutesPerFile;
            if (typeof maxFile !== 'number' || !Number.isInteger(maxFile) || maxFile < 1 || maxFile > 1440) {
              fail('DESCRIPTOR_INVALID_KNOWLEDGE_SOURCE', "'digestion.transcriptionMaxMinutesPerFile' must be an integer in 1..1440", 'descriptor.knowledgeSource.write.document.digestion.transcriptionMaxMinutesPerFile');
            }
            normalizedDigestion.transcriptionMaxMinutesPerFile = maxFile as number;
          }
          if (digestion.transcriptionMaxMinutesPerDay !== undefined) {
            const maxDay = digestion.transcriptionMaxMinutesPerDay;
            if (typeof maxDay !== 'number' || !Number.isInteger(maxDay) || maxDay < 1 || maxDay > 10080) {
              fail('DESCRIPTOR_INVALID_KNOWLEDGE_SOURCE', "'digestion.transcriptionMaxMinutesPerDay' must be an integer in 1..10080", 'descriptor.knowledgeSource.write.document.digestion.transcriptionMaxMinutesPerDay');
            }
            normalizedDigestion.transcriptionMaxMinutesPerDay = maxDay as number;
          }
          descriptor.knowledgeSource.write = {
            protocol_version: 1,
            kinds: ['note', 'document'],
            ...doorRevision,
            document: {
              maxBytes: doc.maxBytes as number,
              mediaTypes,
              digestion: normalizedDigestion,
            },
          };
          if (write.media !== undefined) {
            if (!isPlainObject(write.media)) {
              fail('DESCRIPTOR_INVALID_KNOWLEDGE_SOURCE', "'write.media' must be an object {maxBytes, mediaTypes}", 'descriptor.knowledgeSource.write.media');
            }
            const med = write.media as Record<string, unknown>;
            rejectUnknownKeys(med, ['maxBytes', 'mediaTypes'], 'descriptor.knowledgeSource.write.media');
            if (typeof med.maxBytes !== 'number' || !Number.isInteger(med.maxBytes) || med.maxBytes < DESCRIPTOR_MEDIA_MIN_BYTES || med.maxBytes > DESCRIPTOR_MEDIA_MAX_BYTES) {
              fail('DESCRIPTOR_INVALID_KNOWLEDGE_SOURCE', `'maxBytes' must be an integer in ${DESCRIPTOR_MEDIA_MIN_BYTES}..${DESCRIPTOR_MEDIA_MAX_BYTES}`, 'descriptor.knowledgeSource.write.media.maxBytes');
            }
            if (!Array.isArray(med.mediaTypes) || med.mediaTypes.length < 1 || med.mediaTypes.length > DESCRIPTOR_MEDIA_MEDIA_TYPES.length) {
              fail('DESCRIPTOR_INVALID_KNOWLEDGE_SOURCE', "'mediaTypes' must be a non-empty subset of the allowed audio/video media types", 'descriptor.knowledgeSource.write.media.mediaTypes');
            }
            const seenMed = new Set<string>();
            const medTypes: DescriptorMediaMediaType[] = (med.mediaTypes as unknown[]).map((entry, idx) => {
              const mtField = `descriptor.knowledgeSource.write.media.mediaTypes[${idx}]`;
              if (typeof entry !== 'string' || !(DESCRIPTOR_MEDIA_MEDIA_TYPES as readonly string[]).includes(entry)) {
                fail('DESCRIPTOR_INVALID_KNOWLEDGE_SOURCE', `unsupported large media mediaType '${String(entry)}'`, mtField);
              }
              if (seenMed.has(entry as string)) {
                fail('DESCRIPTOR_DUPLICATE_KEY', `duplicate large media mediaType '${entry}'`, mtField);
              }
              seenMed.add(entry as string);
              return entry as DescriptorMediaMediaType;
            });
            descriptor.knowledgeSource.write.media = {
              maxBytes: med.maxBytes as number,
              mediaTypes: medTypes,
            };
          }
        }
      }
      // Notes design v1.2 §6 (D-3) and knowledge views design v5 §2.3 (V1):
      // the optional notes block, {protocol_version: 1} plus at least one read
      // flag (neighbourhood, links, list; backlinks and edges since the
      // backlinks and graph design v1 section 3.4), each exactly `true` when
      // present. Each flag is optional: the core shows a panel only when its
      // flag is set.
      if (block.notes !== undefined) {
        if (!isPlainObject(block.notes)) {
          fail('DESCRIPTOR_INVALID_KNOWLEDGE_SOURCE', "'notes' must be an object {protocol_version: 1, neighbourhood?: true, links?: true, list?: true, backlinks?: true, edges?: true}", 'descriptor.knowledgeSource.notes');
        }
        const notes = block.notes as Record<string, unknown>;
        rejectUnknownKeys(notes, ['protocol_version', ...DESCRIPTOR_NOTES_FLAGS, 'connectivityFilter'], 'descriptor.knowledgeSource.notes');
        const declared = DESCRIPTOR_NOTES_FLAGS.filter((flag) => notes[flag] !== undefined);
        if (notes.protocol_version !== 1 || declared.length === 0 || declared.some((flag) => notes[flag] !== true)) {
          fail('DESCRIPTOR_INVALID_KNOWLEDGE_SOURCE', "'notes' must be {protocol_version: 1} with at least one of neighbourhood, links, list, backlinks, edges set to true", 'descriptor.knowledgeSource.notes');
        }
        if (notes.connectivityFilter !== undefined && (notes.connectivityFilter !== true || notes.list !== true)) {
          fail('DESCRIPTOR_INVALID_KNOWLEDGE_SOURCE', "'notes.connectivityFilter' must be true and requires 'notes.list'", 'descriptor.knowledgeSource.notes.connectivityFilter');
        }
        const normalised: DescriptorKnowledgeNotes = { protocol_version: 1 };
        for (const flag of declared) normalised[flag] = true;
        if (notes.connectivityFilter === true) normalised.connectivityFilter = true;
        descriptor.knowledgeSource.notes = normalised;
      }
      // Note erase design v1.4 section 6: the optional erasure block, refused
      // unless it is EXACTLY {protocol_version: 1, kinds: ['note']} or (DD-7,
      // document door section 10) {protocol_version: 1, kinds: ['note',
      // 'document']}, as `write` is. Declaring it is what makes a note (and a
      // document) of this source fileable as a knowledge.note_erase (and
      // knowledge.document_erase) request; it grants nothing and erases nothing.
      if (block.erasure !== undefined) {
        if (!isPlainObject(block.erasure)) {
          fail('DESCRIPTOR_INVALID_KNOWLEDGE_SOURCE', "'erasure' must be an object {protocol_version: 1, kinds: ['note'] | ['note', 'document']}", 'descriptor.knowledgeSource.erasure');
        }
        const erasure = block.erasure as Record<string, unknown>;
        rejectUnknownKeys(erasure, ['protocol_version', 'kinds'], 'descriptor.knowledgeSource.erasure');
        const erasureKinds = Array.isArray(erasure.kinds) ? erasure.kinds : null;
        const erasesNotes = erasureKinds !== null && erasureKinds.length === 1 && erasureKinds[0] === 'note';
        const erasesDocuments = erasureKinds !== null && erasureKinds.length === 2 && erasureKinds[0] === 'note' && erasureKinds[1] === 'document';
        if (erasure.protocol_version !== 1 || (!erasesNotes && !erasesDocuments)) {
          fail('DESCRIPTOR_INVALID_KNOWLEDGE_SOURCE', "'erasure' must be exactly {protocol_version: 1, kinds: ['note']} (native note erasure) or {protocol_version: 1, kinds: ['note', 'document']} (native note and document erasure)", 'descriptor.knowledgeSource.erasure');
        }
        descriptor.knowledgeSource.erasure = erasesDocuments
          ? { protocol_version: 1, kinds: ['note', 'document'] }
          : { protocol_version: 1, kinds: ['note'] };
      }
    } else {
    if (block.compartment_mode !== undefined || block.categories !== undefined || block.archiveCategories !== undefined) fail('DESCRIPTOR_INVALID_KNOWLEDGE_SOURCE', 'V2 fields require protocol_version 2', 'descriptor.knowledgeSource');
    if (block.write !== undefined) fail('DESCRIPTOR_INVALID_KNOWLEDGE_SOURCE', "'write' requires a protocol_version 2 dynamic-opaque block (RB-11 Governor v0)", 'descriptor.knowledgeSource.write');
    if (block.notes !== undefined) fail('DESCRIPTOR_INVALID_KNOWLEDGE_SOURCE', "'notes' requires a protocol_version 2 dynamic-opaque block (notes design v1.2 §6)", 'descriptor.knowledgeSource.notes');
    if (block.erasure !== undefined) fail('DESCRIPTOR_INVALID_KNOWLEDGE_SOURCE', "'erasure' requires a protocol_version 2 dynamic-opaque block (note erase design v1.4 section 6)", 'descriptor.knowledgeSource.erasure');
    // REQUIRED NON-EMPTY (review R1-3) — see DescriptorKnowledgeSource.
    if (!Array.isArray(block.compartments) || block.compartments.length < 1 || block.compartments.length > DESCRIPTOR_MAX_KNOWLEDGE_COMPARTMENTS) {
      fail(
        'DESCRIPTOR_INVALID_KNOWLEDGE_SOURCE',
        `'compartments' must be a NON-EMPTY array of 1..${DESCRIPTOR_MAX_KNOWLEDGE_COMPARTMENTS} declared compartment names — a uniform corpus declares one canonical compartment`,
        'descriptor.knowledgeSource.compartments',
      );
    }
    const seenCompartments = new Set<string>();
    const compartments = (block.compartments as unknown[]).map((entry, i) => {
      const entryField = `descriptor.knowledgeSource.compartments[${i}]`;
      if (typeof entry !== 'string' || !KEY_PATTERN.test(entry)) {
        fail('DESCRIPTOR_INVALID_KNOWLEDGE_SOURCE', `each compartment must match ${KEY_PATTERN}`, entryField);
      }
      const compartment = entry as string;
      if (seenCompartments.has(compartment)) {
        fail('DESCRIPTOR_DUPLICATE_KEY', `duplicate compartment '${compartment}'`, entryField);
      }
      seenCompartments.add(compartment);
      return compartment;
    });

    descriptor.knowledgeSource = { classes, compartments };
    }
  }

  if (obj.health !== undefined) {
    if (!isPlainObject(obj.health)) {
      fail('DESCRIPTOR_INVALID_HEALTH', "'health' must be an object {endpoint}", 'descriptor.health');
    }
    const health = obj.health as Record<string, unknown>;
    rejectUnknownKeys(health, ['endpoint'], 'descriptor.health');
    descriptor.health = {
      endpoint: validateHttpUrl(health.endpoint, 'descriptor.health.endpoint'),
    };
  }

  if (obj.personality !== undefined) {
    if (obj.personality !== 'ignored') {
      fail(
        'DESCRIPTOR_INVALID_PERSONALITY',
        "'personality', when present, must be 'ignored'",
        'descriptor.personality',
      );
    }
    descriptor.personality = 'ignored';
  }

  // Execution Options v3.8 §3.4: publish shape checks (convention names +
  // well-formed acyclic dependencies + bounded valid-combination walk).
  validateConventionBlock(descriptor.options, 'descriptor.options');
  for (let u = 0; u < (descriptor.units?.length ?? 0); u++) {
    const unit = descriptor.units![u];
    if (unit.inputs) {
      validateConventionBlock(unit.inputs, `descriptor.units[${u}].inputs`);
    }
  }

  const maxWalkSteps = validationOptions.maxWalkSteps ?? DESCRIPTOR_VALID_COMBO_MAX_STEPS;
  const warnings: DescriptorPublishWarning[] = [];
  warnings.push(
    ...validateAndWalkBlock(descriptor.options, [], 'descriptor.options', 'connector options', maxWalkSteps),
  );
  for (let i = 0; i < descriptor.options.length; i++) {
    const opt = descriptor.options[i];
    if (opt.parameters && opt.parameters.some((p) => (p.availableWhen?.length ?? 0) > 0 || (p.values ?? []).some((v) => (v.availableWhen?.length ?? 0) > 0))) {
      warnings.push(
        ...validateAndWalkBlock(
          opt.parameters,
          descriptor.options,
          `descriptor.options[${i}].parameters`,
          `option '${opt.key}' parameters`,
          maxWalkSteps,
        ),
      );
    }
  }
  for (let u = 0; u < (descriptor.units?.length ?? 0); u++) {
    const unit = descriptor.units![u];
    if (unit.inputs) {
      warnings.push(
        ...validateAndWalkBlock(
          unit.inputs,
          descriptor.options,
          `descriptor.units[${u}].inputs`,
          `unit '${unit.unitRef}' inputs`,
          maxWalkSteps,
        ),
      );
    }
  }

  return { descriptor, warnings };
}

/**
 * Validate an incoming descriptor. Throws DescriptorError naming the exact
 * field on the first failure; returns the normalized descriptor on success.
 */
export function validateDescriptor(input: unknown): ServiceDescriptor {
  return validateDescriptorWithWarnings(input).descriptor;
}

// ── Execution Options v3.8 §3.2–§3.4 helpers ─────────────────────────────

const EFFORT_LEVEL_SET = new Set<string>(TELEMETRY_REASONING_EFFORTS);

function validateConventionBlock(settings: DescriptorParameter[], blockField: string): void {
  for (let i = 0; i < settings.length; i++) {
    const s = settings[i];
    const sField = `${blockField}[${i}]`;
    if (s.key !== CONVENTION_MODEL_KEY && s.key !== CONVENTION_EFFORT_KEY) continue;
    if (s.type !== 'enum') {
      fail(
        'DESCRIPTOR_INVALID_CONVENTION_SETTING',
        `'${s.key}' follows the board convention and must have type 'enum' with a list of choices`,
        `${sField}.type`,
      );
    }
    const vals = s.values ?? [];
    if (s.key === CONVENTION_EFFORT_KEY) {
      for (let vi = 0; vi < vals.length; vi++) {
        if (!EFFORT_LEVEL_SET.has(vals[vi].value)) {
          fail(
            'DESCRIPTOR_INVALID_EFFORT_LEVEL',
            `'effort' value '${vals[vi].value}' is not one of the board's seven effort levels (${TELEMETRY_REASONING_EFFORTS.join(', ')}); use another setting name for custom levels`,
            `${sField}.values[${vi}].value`,
          );
        }
      }
    } else if (s.key === CONVENTION_MODEL_KEY) {
      for (let vi = 0; vi < vals.length; vi++) {
        if (!DESCRIPTOR_MODEL_NAME_RE.test(vals[vi].value)) {
          fail(
            'DESCRIPTOR_INVALID_MODEL_VALUE',
            `'model' value '${vals[vi].value}' must be 1..80 characters of [A-Za-z0-9._:+-/] so a run can carry it`,
            `${sField}.values[${vi}].value`,
          );
        }
      }
    }
  }
}

interface ScopedSetting {
  id: string;
  key: string;
  field: string;
  param: DescriptorParameter;
  isOwn: boolean;
}

function buildScopedBlock(
  ownParams: DescriptorParameter[],
  parentParams: DescriptorParameter[],
  ownField: string,
): {
  own: ScopedSetting[];
  parent: ScopedSetting[];
  resolveTarget: (condSetting: string, fromOwn: boolean) => ScopedSetting | undefined;
} {
  const parent: ScopedSetting[] = parentParams.map((param, idx) => ({
    id: `parent:${param.key}`,
    key: param.key,
    field: `descriptor.options[${idx}]`,
    param,
    isOwn: false,
  }));
  const own: ScopedSetting[] = ownParams.map((param, idx) => ({
    id: `own:${param.key}`,
    key: param.key,
    field: `${ownField}[${idx}]`,
    param,
    isOwn: true,
  }));
  const parentByKey = new Map(parent.map((s) => [s.key, s]));
  const ownByKey = new Map(own.map((s) => [s.key, s]));
  return {
    own,
    parent,
    resolveTarget: (condSetting: string, fromOwn: boolean): ScopedSetting | undefined => {
      if (fromOwn) return ownByKey.get(condSetting) ?? parentByKey.get(condSetting);
      return parentByKey.get(condSetting);
    },
  };
}

function validateBlockConditionRefsAndOrder(
  ownParams: DescriptorParameter[],
  parentParams: DescriptorParameter[],
  blockField: string,
  blockLabel: string,
): {
  ordered: ScopedSetting[];
  resolveTarget: (condSetting: string, fromOwn: boolean) => ScopedSetting | undefined;
} {
  const { own, parent, resolveTarget } = buildScopedBlock(ownParams, parentParams, blockField);
  const allSettings = [...parent, ...own];

  const checkConditions = (
    conditions: DescriptorAvailabilityCondition[] | undefined,
    fromOwn: boolean,
    condBaseField: string,
    holder: ScopedSetting,
    edges: Map<string, Set<string>>,
    inDegree: Map<string, number>,
  ) => {
    if (!conditions) return;
    for (let ci = 0; ci < conditions.length; ci++) {
      const cond = conditions[ci];
      const cf = `${condBaseField}[${ci}]`;
      const target = resolveTarget(cond.setting, fromOwn);
      if (!target) {
        return fail(
          'DESCRIPTOR_UNKNOWN_DEPENDENCY_SETTING',
          `availableWhen references unknown setting '${cond.setting}' in ${blockLabel}`,
          `${cf}.setting`,
        );
      }
      if (target.param.type !== 'enum' && target.param.type !== 'boolean') {
        fail(
          'DESCRIPTOR_INVALID_DEPENDENCY_TYPE',
          `availableWhen setting '${cond.setting}' has type '${target.param.type}'; dependencies may name only enum or boolean settings`,
          `${cf}.setting`,
        );
      }
      if (target.param.type === 'boolean') {
        if (cond.in.some((v) => typeof v !== 'boolean')) {
          fail(
            'DESCRIPTOR_INVALID_DEPENDENCY_VALUE',
            `availableWhen on boolean setting '${cond.setting}' requires boolean values in 'in'`,
            `${cf}.in`,
          );
        }
      } else {
        const declared = new Set((target.param.values ?? []).map((v) => v.value));
        for (const v of cond.in) {
          if (typeof v !== 'string' || !declared.has(v)) {
            fail(
              'DESCRIPTOR_INVALID_DEPENDENCY_VALUE',
              `availableWhen references undeclared value '${String(v)}' for enum setting '${cond.setting}'`,
              `${cf}.in`,
            );
          }
        }
      }
      if (target.id === holder.id) {
        fail(
          'DESCRIPTOR_DEPENDENCY_CYCLE',
          `setting '${holder.key}' cannot depend on itself in ${blockLabel}`,
          `${cf}.setting`,
        );
      }
      const outs = edges.get(target.id)!;
      if (!outs.has(holder.id)) {
        outs.add(holder.id);
        inDegree.set(holder.id, (inDegree.get(holder.id) ?? 0) + 1);
      }
    }
  };

  const edges = new Map<string, Set<string>>(allSettings.map((s) => [s.id, new Set<string>()]));
  const inDegree = new Map<string, number>(allSettings.map((s) => [s.id, 0]));

  for (const s of allSettings) {
    checkConditions(s.param.availableWhen, s.isOwn, `${s.field}.availableWhen`, s, edges, inDegree);
    const vals = s.param.values ?? [];
    for (let vi = 0; vi < vals.length; vi++) {
      checkConditions(vals[vi].availableWhen, s.isOwn, `${s.field}.values[${vi}].availableWhen`, s, edges, inDegree);
    }
  }

  // Kahn topological sort (deterministic insertion order).
  const queue: ScopedSetting[] = allSettings.filter((s) => (inDegree.get(s.id) ?? 0) === 0);
  const ordered: ScopedSetting[] = [];
  const byId = new Map(allSettings.map((s) => [s.id, s]));
  while (queue.length > 0) {
    const cur = queue.shift()!;
    ordered.push(cur);
    for (const nextId of edges.get(cur.id) ?? []) {
      const nextDeg = (inDegree.get(nextId) ?? 0) - 1;
      inDegree.set(nextId, nextDeg);
      if (nextDeg === 0) queue.push(byId.get(nextId)!);
    }
  }
  if (ordered.length < allSettings.length) {
    fail(
      'DESCRIPTOR_DEPENDENCY_CYCLE',
      `availableWhen dependencies in ${blockLabel} form a cycle`,
      blockField,
    );
  }
  return { ordered, resolveTarget };
}

function conditionsMetInEnv(
  conditions: DescriptorAvailabilityCondition[] | undefined,
  fromOwn: boolean,
  resolveTarget: (condSetting: string, fromOwn: boolean) => ScopedSetting | undefined,
  env: Map<string, string | boolean | undefined>,
): boolean {
  if (!conditions || conditions.length === 0) return true;
  for (const cond of conditions) {
    const target = resolveTarget(cond.setting, fromOwn);
    if (!target) return false;
    const val = env.get(target.id);
    if (val === undefined) return false;
    if (!cond.in.includes(val)) return false;
  }
  return true;
}

function walkBlockValidCombinations(
  ordered: ScopedSetting[],
  resolveTarget: (condSetting: string, fromOwn: boolean) => ScopedSetting | undefined,
  blockField: string,
  maxSteps: number,
): { foundValid: boolean; boundedOut: boolean; warnings: DescriptorPublishWarning[] } {
  // Fast-path: no setting or choice in this block declares availableWhen.
  const hasAnyCondition = ordered.some(
    (s) => (s.param.availableWhen?.length ?? 0) > 0
      || (s.param.values ?? []).some((v) => (v.availableWhen?.length ?? 0) > 0),
  );
  if (!hasAnyCondition) {
    return { foundValid: true, boundedOut: false, warnings: [] };
  }

  // Controllers = settings whose value is read by any downstream condition.
  const controllerIds = new Set<string>();
  const activeIds = new Set<string>();
  for (const s of ordered) {
    const hasCond = (s.param.availableWhen?.length ?? 0) > 0
      || (s.param.values ?? []).some((v) => (v.availableWhen?.length ?? 0) > 0);
    if (hasCond) activeIds.add(s.id);
    for (const c of s.param.availableWhen ?? []) {
      const target = resolveTarget(c.setting, s.isOwn);
      if (target) {
        controllerIds.add(target.id);
        activeIds.add(target.id);
      }
    }
    for (const v of s.param.values ?? []) {
      for (const c of v.availableWhen ?? []) {
        const target = resolveTarget(c.setting, s.isOwn);
        if (target) {
          controllerIds.add(target.id);
          activeIds.add(target.id);
        }
      }
    }
  }

  const activeVars = ordered.filter((s) => activeIds.has(s.id));
  const env = new Map<string, string | boolean | undefined>();
  const settingReachable = new Set<string>();
  const choiceReachable = new Map<string, Set<string>>();
  for (const s of activeVars) {
    if (s.param.type === 'enum') choiceReachable.set(s.id, new Set());
  }

  let steps = 0;
  let foundValid = false;
  let boundedOut = false;

  const markLeafReachable = () => {
    for (const v of activeVars) {
      if (!conditionsMetInEnv(v.param.availableWhen, v.isOwn, resolveTarget, env)) continue;
      settingReachable.add(v.id);
      if (v.param.type === 'enum') {
        const set = choiceReachable.get(v.id)!;
        if (controllerIds.has(v.id)) {
          const chosen = env.get(v.id);
          if (typeof chosen === 'string') set.add(chosen);
        } else {
          for (const ch of v.param.values ?? []) {
            if (conditionsMetInEnv(ch.availableWhen, v.isOwn, resolveTarget, env)) {
              set.add(ch.value);
            }
          }
        }
      }
    }
  };

  const dfs = (idx: number): void => {
    if (boundedOut) return;
    steps += 1;
    if (steps > maxSteps) {
      boundedOut = true;
      return;
    }
    if (idx === activeVars.length) {
      foundValid = true;
      markLeafReachable();
      return;
    }

    const s = activeVars[idx];
    const available = conditionsMetInEnv(s.param.availableWhen, s.isOwn, resolveTarget, env);
    if (!available) {
      env.delete(s.id);
      dfs(idx + 1);
      return;
    }

    if (s.param.type === 'enum') {
      const availChoices = (s.param.values ?? []).filter((ch) =>
        conditionsMetInEnv(ch.availableWhen, s.isOwn, resolveTarget, env),
      );
      if (availChoices.length === 0) {
        if (s.param.required) return; // dead end: required available enum has 0 choices
        env.delete(s.id);
        dfs(idx + 1);
        return;
      }
      if (!controllerIds.has(s.id)) {
        // Non-controller enum: one branch suffices for satisfiability; markLeafReachable captures all available choices.
        env.set(s.id, availChoices[0].value);
        dfs(idx + 1);
        env.delete(s.id);
        return;
      }
      for (const ch of availChoices) {
        env.set(s.id, ch.value);
        dfs(idx + 1);
        if (boundedOut) break;
      }
      if (!s.param.required && !boundedOut) {
        env.delete(s.id);
        dfs(idx + 1);
      }
      env.delete(s.id);
      return;
    }

    if (s.param.type === 'boolean' && controllerIds.has(s.id)) {
      for (const b of [true, false]) {
        env.set(s.id, b);
        dfs(idx + 1);
        if (boundedOut) break;
      }
      if (!s.param.required && !boundedOut) {
        env.delete(s.id);
        dfs(idx + 1);
      }
      env.delete(s.id);
      return;
    }

    // Non-controller boolean/string/number/secretReference/resourceSelector: always satisfiable once available.
    env.delete(s.id);
    dfs(idx + 1);
  };

  dfs(0);

  const warnings: DescriptorPublishWarning[] = [];
  if (boundedOut && !foundValid) {
    warnings.push({
      code: 'DESCRIPTOR_COMBINATION_WALK_BOUNDED',
      message: 'not checked for a valid combination: too many',
      field: blockField,
      block: blockField,
    });
    return { foundValid: false, boundedOut: true, warnings };
  }

  if (foundValid && !boundedOut) {
    for (const s of activeVars) {
      if (!s.isOwn) continue; // parent (Connector options) warnings are emitted on descriptor.options directly
      if (!settingReachable.has(s.id)) {
        warnings.push({
          code: 'DESCRIPTOR_SETTING_NEVER_AVAILABLE',
          message: `setting '${s.key}' can never be available`,
          field: s.field,
          block: blockField,
        });
        continue;
      }
      if (s.param.type === 'enum') {
        const reachable = choiceReachable.get(s.id) ?? new Set<string>();
        const vals = s.param.values ?? [];
        for (let vi = 0; vi < vals.length; vi++) {
          if (!reachable.has(vals[vi].value)) {
            warnings.push({
              code: 'DESCRIPTOR_CHOICE_NEVER_AVAILABLE',
              message: `choice '${vals[vi].value}' of setting '${s.key}' can never be available`,
              field: `${s.field}.values[${vi}]`,
              block: blockField,
            });
          }
        }
      }
    }
  }

  return { foundValid, boundedOut, warnings };
}

function validateAndWalkBlock(
  ownParams: DescriptorParameter[],
  parentParams: DescriptorParameter[],
  blockField: string,
  blockLabel: string,
  maxWalkSteps: number,
): DescriptorPublishWarning[] {
  const { ordered, resolveTarget } = validateBlockConditionRefsAndOrder(
    ownParams,
    parentParams,
    blockField,
    blockLabel,
  );
  const walk = walkBlockValidCombinations(ordered, resolveTarget, blockField, maxWalkSteps);
  if (!walk.foundValid && !walk.boundedOut) {
    fail(
      'DESCRIPTOR_NO_VALID_COMBINATION',
      `${blockLabel} has no valid combination in which every required setting has an available value`,
      blockField,
    );
  }
  return walk.warnings;
}

/**
 * Non-throwing diagnostic for stored descriptor versions (e.g. Connector page
 * read-back, §3.4: "Stored versions are never checked again" for refusal, while
 * publish warnings like bounded-walk or never-available choices still surface).
 */
export function inspectDescriptorWarnings(
  descriptor: unknown,
  options: { maxWalkSteps?: number } = {},
): DescriptorPublishWarning[] {
  if (!isPlainObject(descriptor) || !Array.isArray(descriptor.options)) return [];
  const desc = descriptor as unknown as ServiceDescriptor;
  const maxWalkSteps = options.maxWalkSteps ?? DESCRIPTOR_VALID_COMBO_MAX_STEPS;
  const warnings: DescriptorPublishWarning[] = [];
  const runBlock = (
    own: DescriptorParameter[],
    parent: DescriptorParameter[],
    blockField: string,
    blockLabel: string,
  ) => {
    try {
      const { ordered, resolveTarget } = validateBlockConditionRefsAndOrder(own, parent, blockField, blockLabel);
      const walk = walkBlockValidCombinations(ordered, resolveTarget, blockField, maxWalkSteps);
      warnings.push(...walk.warnings);
    } catch {
      // Never refuse or throw on an already-stored descriptor version (§3.4).
    }
  };
  runBlock(desc.options, [], 'descriptor.options', 'connector options');
  for (let i = 0; i < desc.options.length; i++) {
    const opt = desc.options[i];
    if (Array.isArray(opt.parameters) && opt.parameters.some((p) => (p.availableWhen?.length ?? 0) > 0 || (p.values ?? []).some((v) => (v.availableWhen?.length ?? 0) > 0))) {
      runBlock(opt.parameters, desc.options, `descriptor.options[${i}].parameters`, `option '${opt.key}' parameters`);
    }
  }
  if (Array.isArray(desc.units)) {
    for (let u = 0; u < desc.units.length; u++) {
      const unit = desc.units[u];
      if (Array.isArray(unit.inputs)) {
        runBlock(unit.inputs, desc.options, `descriptor.units[${u}].inputs`, `unit '${unit.unitRef}' inputs`);
      }
    }
  }
  return warnings;
}

/**
 * Execution Options v3.8 §3.2 & §18 row 3: whether a Connector (or chosen unit)
 * follows the `model` / `effort` convention. A stored version whose `model` or
 * `effort` is not an `enum` list is read as NOT following the convention.
 */
export function descriptorFollowsConvention(
  descriptor: ServiceDescriptor | null | undefined,
  unitRef?: string | null,
): { model: boolean; effort: boolean } {
  if (!descriptor) return { model: false, effort: false };
  const unit = unitRef ? descriptor.units?.find((u) => u.unitRef === unitRef) : undefined;
  const hasEnum = (list: DescriptorParameter[] | undefined, key: string): boolean =>
    Boolean(list?.some((p) => p.key === key && p.type === 'enum' && (p.values?.length ?? 0) > 0));
  return {
    model: hasEnum(unit?.inputs, CONVENTION_MODEL_KEY) || hasEnum(descriptor.options, CONVENTION_MODEL_KEY),
    effort: hasEnum(unit?.inputs, CONVENTION_EFFORT_KEY) || hasEnum(descriptor.options, CONVENTION_EFFORT_KEY),
  };
}

export interface BlockAvailabilityEvaluation {
  availableSettings: Set<string>;
  availableChoices: Map<string, Set<string>>;
  unmetConditions: Map<string, DescriptorAvailabilityCondition[]>;
}

/**
 * Execution Options v3.8 §3.3: evaluate available settings and enum choices in
 * topological dependency order. Any unavailable controlling setting is treated as
 * unset so downstream conditions on it do not pass.
 */
export function evaluateBlockAvailability(
  ownParams: DescriptorParameter[],
  ownValues: Record<string, string | number | boolean | null | undefined>,
  parentParams: DescriptorParameter[] = [],
  parentValues: Record<string, string | number | boolean | null | undefined> = {},
): BlockAvailabilityEvaluation {
  const { own, parent, resolveTarget } = buildScopedBlock(ownParams, parentParams, 'block');
  let ordered: ScopedSetting[];
  try {
    ({ ordered } = validateBlockConditionRefsAndOrder(ownParams, parentParams, 'block', 'block'));
  } catch {
    ordered = [...parent, ...own];
  }

  const effectiveEnv = new Map<string, string | boolean | undefined>();
  const seed = (list: ScopedSetting[], vals: Record<string, string | number | boolean | null | undefined>) => {
    for (const s of list) {
      const v = vals[s.key];
      if (typeof v === 'string' && v !== '') effectiveEnv.set(s.id, v);
      else if (typeof v === 'boolean') effectiveEnv.set(s.id, v);
    }
  };
  seed(parent, parentValues);
  seed(own, ownValues);

  const availableSettings = new Set<string>();
  const availableChoices = new Map<string, Set<string>>();
  const unmetConditions = new Map<string, DescriptorAvailabilityCondition[]>();

  for (const s of ordered) {
    const unmet = (s.param.availableWhen ?? []).filter((cond) => {
      const target = resolveTarget(cond.setting, s.isOwn);
      if (!target) return true;
      const val = effectiveEnv.get(target.id);
      return val === undefined || !cond.in.includes(val);
    });
    if (unmet.length > 0) {
      effectiveEnv.delete(s.id);
      if (s.isOwn) unmetConditions.set(s.key, unmet);
      continue;
    }
    if (s.isOwn) availableSettings.add(s.key);
    if (s.param.type === 'enum') {
      const validChoices = new Set<string>();
      for (const ch of s.param.values ?? []) {
        if (conditionsMetInEnv(ch.availableWhen, s.isOwn, resolveTarget, effectiveEnv)) {
          validChoices.add(ch.value);
        }
      }
      if (s.isOwn) availableChoices.set(s.key, validChoices);
      const current = effectiveEnv.get(s.id);
      if (typeof current !== 'string' || !validChoices.has(current)) {
        effectiveEnv.delete(s.id);
      }
    }
  }

  return { availableSettings, availableChoices, unmetConditions };
}

export type BlockCascadeResult =
  | {
      ok: true;
      values: Record<string, string | number | boolean>;
      cleared: string[];
    }
  | {
      ok: false;
      code: 'SETTING_NOT_AVAILABLE' | 'REQUIRED_SETTING_MISSING';
      setting: string;
      choice?: string;
      unmetCondition?: DescriptorAvailabilityCondition;
      message: string;
    };

/**
 * Execution Options v3.8 §3.3: validate a write against post-write values and
 * cascade-clear any stored values that become unavailable in dependency order.
 *
 * - An explicit value sent in `writtenValues` for an unavailable setting or
 *   choice fails with 422 `SETTING_NOT_AVAILABLE` naming the setting and unmet condition.
 * - A stored value not sent in `writtenValues` that becomes unavailable (or whose
 *   enum choice becomes unavailable) is cleared and returned in `cleared[]`.
 * - Clearing cascades in dependency order; if an available required setting is
 *   left without a value, returns `REQUIRED_SETTING_MISSING`.
 */
export function validateAndCascadeBlockWrite(input: {
  params: DescriptorParameter[];
  storedValues: Record<string, string | number | boolean | null | undefined>;
  writtenValues: Record<string, string | number | boolean | null | undefined>;
  parentParams?: DescriptorParameter[];
  parentValues?: Record<string, string | number | boolean | null | undefined>;
  checkRequired?: 'all' | 'cleared-only' | 'none';
}): BlockCascadeResult {
  const {
    params,
    storedValues,
    writtenValues,
    parentParams = [],
    parentValues = {},
    checkRequired = 'all',
  } = input;

  const { own, parent, resolveTarget } = buildScopedBlock(params, parentParams, 'block');
  let ordered: ScopedSetting[];
  try {
    ({ ordered } = validateBlockConditionRefsAndOrder(params, parentParams, 'block', 'block'));
  } catch {
    ordered = [...parent, ...own];
  }

  const candidateOwn: Record<string, string | number | boolean> = {};
  const explicitlySentNonEmpty = new Set<string>();
  const explicitlyCleared = new Set<string>();

  for (const s of own) {
    const hasWritten = Object.prototype.hasOwnProperty.call(writtenValues, s.key)
      && writtenValues[s.key] !== undefined;
    if (hasWritten) {
      const w = writtenValues[s.key];
      if (w === null || w === '') {
        explicitlyCleared.add(s.key);
      } else {
        candidateOwn[s.key] = w as string | number | boolean;
        explicitlySentNonEmpty.add(s.key);
      }
    } else {
      const st = storedValues[s.key];
      if (st !== undefined && st !== null && st !== '') {
        candidateOwn[s.key] = st as string | number | boolean;
      }
    }
  }

  // Seed effective parent values (evaluated first so unavailable parent controllers don't match).
  const parentAvail = evaluateBlockAvailability(parentParams, parentValues);
  const effectiveEnv = new Map<string, string | boolean | undefined>();
  for (const p of parent) {
    if (!parentAvail.availableSettings.has(p.key)) continue;
    const v = parentValues[p.key];
    if (p.param.type === 'enum') {
      if (typeof v === 'string' && parentAvail.availableChoices.get(p.key)?.has(v)) {
        effectiveEnv.set(p.id, v);
      }
    } else if (p.param.type === 'boolean' && typeof v === 'boolean') {
      effectiveEnv.set(p.id, v);
    }
  }

  const cleared: string[] = [];
  const availableOwn = new Set<string>();

  for (const s of ordered) {
    if (!s.isOwn) continue;
    const unmet = (s.param.availableWhen ?? []).find((cond) => {
      const target = resolveTarget(cond.setting, true);
      if (!target) return true;
      const val = effectiveEnv.get(target.id);
      return val === undefined || !cond.in.includes(val);
    });

    if (unmet) {
      if (explicitlySentNonEmpty.has(s.key)) {
        return {
          ok: false,
          code: 'SETTING_NOT_AVAILABLE',
          setting: s.key,
          unmetCondition: unmet,
          message: `Setting '${s.key}' is not available because '${unmet.setting}' must be in [${unmet.in.map(String).join(', ')}]`,
        };
      }
      if (s.key in candidateOwn) {
        delete candidateOwn[s.key];
        cleared.push(s.key);
      }
      effectiveEnv.delete(s.id);
      continue;
    }

    availableOwn.add(s.key);
    if (s.param.type === 'enum' && s.key in candidateOwn) {
      const chosen = String(candidateOwn[s.key]);
      const choiceObj = (s.param.values ?? []).find((v) => v.value === chosen);
      const unmetChoice = (choiceObj?.availableWhen ?? []).find((cond) => {
        const target = resolveTarget(cond.setting, true);
        if (!target) return true;
        const val = effectiveEnv.get(target.id);
        return val === undefined || !cond.in.includes(val);
      });
      if (unmetChoice) {
        if (explicitlySentNonEmpty.has(s.key)) {
          return {
            ok: false,
            code: 'SETTING_NOT_AVAILABLE',
            setting: s.key,
            choice: chosen,
            unmetCondition: unmetChoice,
            message: `Choice '${chosen}' for setting '${s.key}' is not available because '${unmetChoice.setting}' must be in [${unmetChoice.in.map(String).join(', ')}]`,
          };
        }
        delete candidateOwn[s.key];
        cleared.push(s.key);
        effectiveEnv.delete(s.id);
        continue;
      }
    }

    const val = candidateOwn[s.key];
    if (s.param.type === 'boolean' && typeof val === 'boolean') {
      effectiveEnv.set(s.id, val);
    } else if (s.param.type === 'enum' && typeof val === 'string') {
      effectiveEnv.set(s.id, val);
    }
  }

  if (checkRequired !== 'none') {
    const clearedSet = new Set(cleared);
    for (const s of own) {
      if (!s.param.required || !availableOwn.has(s.key)) continue;
      if (s.key in candidateOwn) continue;
      if (checkRequired === 'cleared-only' && !clearedSet.has(s.key) && !explicitlyCleared.has(s.key)) {
        continue;
      }
      return {
        ok: false,
        code: 'REQUIRED_SETTING_MISSING',
        setting: s.key,
        message: `Required setting '${s.key}' is missing a value`,
      };
    }
  }

  return { ok: true, values: candidateOwn, cleared };
}
