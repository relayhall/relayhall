import { isLoginSessionKind, isStoredLoginSessionKind } from '../utils/administratorSession';
import { stripTrailingSlashes } from '../utils/pathNormalization';
// KnowledgeWriteExecutor.ts — RB-11 Governor v0 (card `b796067e`), THE CORE
// DOOR for note writes (ratified design C.12, ruling E97; declared change D-8).
//
// ── WHAT THIS IS (answer E1) ──
//
// A door RELAY. The three verbs — propose, preview, commit — are relayed to
// the registered source's own write surface (its governor, C.2), and
// the source's answers come back unchanged. The core writes NO core object and
// STORES NO NOTE CONTENT: not the title, not a tag, not the body, not the
// rendered bytes the source returns. What the core keeps is the fail-closed
// audit row of C.15 — ids, enums and digests — and, for a keyed commit, the
// retry receipt, which is a sealed handle and a digest.
//
// ── THE ORDER IS THE CONTRACT (the get executor's shape) ──
//
//   caller input (C.16 bounds, sealed handles unsealed)   → 400, nothing else
//   task context (C.3), core-attested                     → uniform refusal
//   source + WRITE arm set (C.12)                         → uniform refusal
//   sign the write assertion (C.3; one jti per act)
//   INTENT audit row (C.15)  — FAIL CLOSED: no row → no dial
//   dial `${knowledge_write_endpoint}/${op}` under the §4.2 policy
//   field-complete validation of the source's answer
//   OUTCOME audit row — FAIL CLOSED
//   answer (commit: the ref is SEALED into a handle, never returned raw)
//
// The assertion is signed BEFORE the intent row is written so that the row
// carries the `jti` the source will record — the join key of C.15 exists before
// anything leaves the deployment. A signed assertion whose intent row then
// fails is discarded in-process; it never reaches the wire.
//
// ── REFUSALS ──
//
// About the caller's OWN input — sizes, shapes, handles — refusals are NAMED
// (`content_invalid`, the handle tokens, `revision_of_invalid`,
// `task_context_mismatch`): they disclose nothing about the estate. Every
// estate-dependent core-side outcome — the source does not exist, is not
// visible, is not selector-covered, the task is unreadable, the proposal is
// someone else's — is the ONE token `refused` (C.11: "the arms failing on the
// core side give one uniform `refused` without a reason"); the real reason is
// in the audit row only. `source_not_write_capable` is named only for a source
// every visibility arm already admits. The source's own refusals (C.11's
// closed code set) pass through with their status unchanged.
import crypto from 'crypto';
import { pool } from '../db/connection';
import type { AuthRequest } from '../middleware/auth';
import { actorFromRequest } from '../middleware/sharedAuthorization';
import { authorizationRepository } from './AuthorizationRepository';
import { dialKnowledgeSource, dialKnowledgeSourceStream } from './KnowledgeDialClient';
import { dialTrustFor, type EndpointTrustRow } from './KnowledgeEndpointTrust';
import {
  evaluateKnowledgeArms,
  evaluateKnowledgeWriteArms,
  hasLiveProjectKnowledgeWriteTier,
  hasLiveGroupKnowledgeWriteTier,
  hasLivePublicKnowledgeWriteTier,
  KNOWLEDGE_DOCUMENT_WRITE_SCOPE,
  type KnowledgeTaskContext,
  type KnowledgeWriteArmEvaluation,
  type KnowledgeWriteKind,
  type KnowledgeWriteOp,
  type KnowledgeWriteSourceArmRow,
} from './KnowledgeArmEvaluator';
import { admitKnowledgeItem, knowledgeProjectNarrowing, narrowingAdmitsUnplacedRead } from './KnowledgeProjectNarrowing';
import { signKnowledgeWriteAssertion } from './KnowledgeAssertionSigner';
import { sealKnowledgeHandle, unsealKnowledgeHandle, KnowledgeHandleError } from './KnowledgeHandleSealer';
import { knowledgeNoteIdField, knowledgeNoteIdReader } from './KnowledgeNoteId';
import { normalizeKnowledgeFilter, OPAQUE_COMPARTMENT_PATTERN } from './KnowledgeV2';
import { resolveChannelCredential, channelAuthDialOptions } from './KnowledgeChannelAuth';
import { newKnowledgeAuditRef } from './KnowledgeAuditService';
import {
  recordKnowledgeWriteAudit,
  readKnowledgeProposalBinding,
  recordKnowledgeProposalTarget,
  refSha256,
  DOCUMENT_PROPOSAL_CREATE_MARKER,
  documentProposalMarkerFor,
  KnowledgeWriteAuditError,
  type KnowledgeProposalBinding,
  type KnowledgeResolvedTargetKind,
  type KnowledgeWriteAuditRow,
  type KnowledgeDocumentProposalAction,
} from './KnowledgeWriteAuditService';
import {
  DESCRIPTOR_DOCUMENT_MEDIA_TYPES,
  DESCRIPTOR_DOCUMENT_MAX_BYTES,
  DESCRIPTOR_MEDIA_MEDIA_TYPES,
  DESCRIPTOR_MEDIA_MAX_BYTES,
  type DescriptorDocumentMediaType,
  type DescriptorMediaMediaType,
} from '../utils/serviceDescriptor';
import { scopesSatisfy, type Scope } from '../utils/scopeMap';
import { stepUpService, StepUpError } from './StepUpService';
import { logCaughtFailure } from '../utils/secretSafeLog';

// ───────────────────────────── C.16 limits ──────────────────────────────

export const KNOWLEDGE_WRITE_PROTOCOL_VERSION = 1;
/** Note body, UTF-8 bytes (C.2, C.16; amended to 256 KiB by E499 (2)). */
export const KNOWLEDGE_NOTE_MAX_CONTENT_BYTES = 256 * 1024;
/** Title, in characters (code points). */
export const KNOWLEDGE_NOTE_MAX_TITLE_CHARS = 200;
export const KNOWLEDGE_NOTE_MAX_TAGS = 16;
export const KNOWLEDGE_NOTE_MAX_BASIS = 25;
export const KNOWLEDGE_NOTE_MAX_LINKS = 200;
export const KNOWLEDGE_NOTE_MAX_ANCHOR_CHARS = 200;
export const KNOWLEDGE_NOTE_MAX_NONCE_CHARS = 128;
/** The whole outbound request: the source's own body cap and its gateway's (C.16, E499 (2)). */
export const KNOWLEDGE_WRITE_MAX_REQUEST_BYTES = 512 * 1024;
/**
 * The pre-D-2 door (RB-11 C.16), still spoken to a source whose descriptor does
 * not declare `write.door_revision: 2`: a 32 KiB body inside a 64 KiB request,
 * the bounds that source and its gateway were built to (B4: no deploy order
 * may send it more).
 */
export const KNOWLEDGE_NOTE_MAX_CONTENT_BYTES_PRE_D2 = 32 * 1024;
export const KNOWLEDGE_WRITE_MAX_REQUEST_BYTES_PRE_D2 = 64 * 1024;
/**
 * Room left in that cap for the assertion, which is signed after the bound is
 * checked: an EdDSA compact JWS with these claims is well under 1 KiB.
 */
export const KNOWLEDGE_WRITE_ASSERTION_RESERVE_BYTES = 2 * 1024;
/** The source's answer: the rendered note (≤ 256 KiB body plus frontmatter) as base64, plus the audience. */
export const KNOWLEDGE_WRITE_MAX_RESPONSE_BYTES = 1024 * 1024;
/** Decoded rendered bytes a proposal may carry: the 512 KiB request cap bounds what can be rendered. */
export const KNOWLEDGE_WRITE_MAX_RENDERED_BYTES = 512 * 1024;
/** The commit leg writes and reads back through the source's store; the v2 get's deadline. */
export const KNOWLEDGE_WRITE_TIMEOUT_MS = 8000;

const NOTE_TYPE_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
const TAG_PATTERN = /^[a-z0-9-]{1,32}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const NONCE_PATTERN = /^[\x21-\x7e]{1,128}$/;
const LINK_TOKEN_PATTERN = /^rb:link\/[0-9a-f]{32}$/;
const GOVERNED_LINK_PATTERN = /\[([^\[\]\r\n]*)\]\(((?:rh-handle:|relayhall:|sha256:|rb:link\/)[^()\s]*)\)/g;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

// ─────────────────────── C.11, the source's closed code set ───────────────────────

/**
 * The refusal codes a source may answer with, and the HTTP status C.11 binds
 * each to. A refusal passes through ONLY when both the code and its status are
 * the table's; anything else is `source_protocol_error`. `internal_error` is
 * C.7's (a rendered preview whose stamps do not match).
 */
export const KNOWLEDGE_WRITE_SOURCE_REFUSALS: Readonly<Record<string, number>> = Object.freeze({
  assertion_invalid: 403,
  unavailable: 503,
  target_not_writable: 403,
  no_private_scope: 403,
  audience_exceeds_basis: 403,
  basis_unreadable: 403,
  link_not_readable: 403,
  link_revision_required: 400,
  link_revision_invalid: 400,
  not_own_note: 403,
  content_invalid: 400,
  content_secret_suspect: 403,
  audience_changed: 409,
  preview_mismatch: 409,
  revision_conflict: 409,
  unsupported_on_target: 409,
  proposal_expired: 410,
  egress_blocked: 403,
  reserved_name: 403,
  daily_cap: 429,
  commit_unverified: 502,
  internal_error: 500,
  // DD-2 / DD-5 (§3.3): closed document refusal code set
  media_type_unsupported: 415,
  media_mismatch: 415,
  length_mismatch: 422,
  digest_mismatch: 422,
  too_large: 413,
  active_content: 422,
  encrypted: 422,
  structure_limit: 422,
  inspection_failed: 422,
  staging_full: 429,
  daily_bytes: 429,
  store_full: 507,
  target_mismatch: 400,
  not_released_by_owner: 403,
  task_context_shared_target_forbidden: 403,
});

/** Core-authored refusal tokens, with their HTTP status. Source text is NEVER forwarded. */
export const KNOWLEDGE_WRITE_CORE_REFUSALS = Object.freeze({
  content_invalid: 400,
  revision_of_invalid: 400,
  link_not_readable: 403,
  link_revision_required: 400,
  link_revision_invalid: 400,
  source_required: 400,
  task_context_mismatch: 422,
  handle_malformed: 400,
  handle_tampered: 400,
  handle_key_retired: 400,
  handle_key_unknown: 400,
  handle_version_unsupported: 400,
  refused: 403,
  source_not_write_capable: 403,
  source_protocol_error: 502,
  source_unavailable: 503,
  source_timed_out: 504,
  unavailable: 503,
  media_type_unsupported: 415,
  too_large: 413,
  length_mismatch: 422,
  digest_mismatch: 422,
  target_mismatch: 400,
  not_released_by_owner: 403,
} as const);
export type KnowledgeWriteCoreRefusal = keyof typeof KNOWLEDGE_WRITE_CORE_REFUSALS;

const HANDLE_REFUSALS: ReadonlySet<string> = new Set([
  'handle_malformed', 'handle_tampered', 'handle_key_retired', 'handle_key_unknown', 'handle_version_unsupported',
]);

/** Step-up action bound to owner document review-release (§7.5). */
export const KNOWLEDGE_DOCUMENT_REVIEW_RELEASE_STEP_UP_ACTION = 'knowledge.document.review-release';
/** Maximum X-RH-Document-Meta decoded byte length (§3.1: ≤ 4 KiB). */
export const KNOWLEDGE_DOCUMENT_META_MAX_BYTES = 4096;
/** Maximum original_filename UTF-8 byte length (§3.1: ≤ 255 bytes). */
export const KNOWLEDGE_DOCUMENT_FILENAME_MAX_BYTES = 255;

// ─────────────────────────────── outcomes ───────────────────────────────

export type KnowledgeWriteOutcome =
  | { ok: true; status: 200; body: Record<string, unknown> }
  | {
    ok: false;
    status: number;
    code: string;
    message: string;
    field?: string;
    auditRef?: string;
    /** True when the code is the source's own (C.11), passed through. */
    fromSource?: boolean;
    /** commit_unverified only: the flagged revision, sealed. */
    handle?: string;
    errorId?: string;
    /** Set when the caller lacks the kind-specific write scope (note vs document). */
    missingScope?: Scope;
  };

const fail = (code: KnowledgeWriteCoreRefusal, message: string, extra: Partial<KnowledgeWriteOutcome & { ok: false }> = {}): KnowledgeWriteOutcome =>
  ({ ok: false, status: KNOWLEDGE_WRITE_CORE_REFUSALS[code], code, message, ...extra });

/** The uniform refusal of C.11. The message names no cause, deliberately. */
const UNIFORM_MESSAGE = 'The knowledge write was refused.';

// ──────────────────────────── caller input ─────────────────────────────

/** A sealed address unsealed in the core: the source and compartment it names, and the ref. */
interface UnsealedAddress { sourceId: string; compartment: string; ref: string; categories?: string[] }

export type GovernedLink =
  | { kind: 'note'; handle: string; handleSha256: string; address: UnsealedAddress; anchorText: string }
  | { kind: 'report'; reportId: string; contentHash: string; anchorText: string }
  | { kind: 'task'; taskId: string; streamEntryId: string; anchorText: string }
  | { kind: 'attachment'; sha256: string; anchorText: string };

interface NoteProposeRequest {
  op: 'propose';
  kind?: 'note';
  source: string | null;
  title: string;
  content: string;
  noteType: string;
  tags: string[];
  /**
   * KF-CUT-T: `shared` and `project` are NAMED targets. The core only relays the
   * name; the source resolves it to the compartment the opaque form would name
   * and decides it with the same checks (no authority is decided here).
   */
  target:
    | { kind: 'default' } | { kind: 'personal' } | { kind: 'compartment'; id: string }
    | { kind: 'shared' } | { kind: 'public' }
    | { kind: 'project'; id: string } | { kind: 'group'; id: string }
    | null;
  taskId: string | null;
  basis: UnsealedAddress[];
  revisionOf: UnsealedAddress | null;
  expectedRevision: string;
  retire: boolean;
  nonce: string | null;
  links: GovernedLink[];
}
interface DocumentActionProposeRequest {
  op: 'propose';
  kind: 'document';
  action: 'retire' | 'review-release';
  ref: UnsealedAddress;
  rawRefHandle: string;
  source: string | null;
  taskId: string | null;
  nonce: string | null;
  stepUpToken?: string;
}
type ProposeRequest = NoteProposeRequest | DocumentActionProposeRequest;
interface PreviewRequest { op: 'preview'; source: string | null; proposalId: string; kind?: KnowledgeWriteKind; stepUpToken?: string }
interface CommitRequest { op: 'commit'; source: string | null; proposalId: string; previewDigest: string; expectedRevision: string; kind?: KnowledgeWriteKind; stepUpToken?: string }
type WriteRequest = ProposeRequest | PreviewRequest | CommitRequest;

class KnowledgeWriteInputRefusal extends Error {
  constructor(public readonly code: KnowledgeWriteCoreRefusal, message: string, public readonly field?: string) {
    super(message);
  }
}

function invalid(field: string, message: string): never {
  throw new KnowledgeWriteInputRefusal('content_invalid', message, field);
}

const PROPOSE_KEYS = [
  'kind', 'title', 'content', 'source', 'noteType', 'tags', 'target', 'taskId', 'basis',
  'revisionOf', 'expectedRevision', 'retire', 'nonce', 'links',
];
const DOCUMENT_PROPOSE_KEYS = [
  'kind', 'action', 'ref', 'source', 'taskId', 'nonce', 'stepUpToken',
];
const PREVIEW_KEYS = ['proposalId', 'source', 'kind', 'stepUpToken'];
const COMMIT_KEYS = ['proposalId', 'previewDigest', 'expectedRevision', 'source', 'kind', 'stepUpToken'];
const DOCUMENT_META_KEYS = [
  'media_type', 'target', 'attached_to', 'original_filename', 'source', 'taskId', 'nonce',
];

function optionalUuid(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !OPAQUE_COMPARTMENT_PATTERN.test(value)) invalid(field, `'${field}' must be a lowercase canonical UUID`);
  return value as string;
}

function requiredUuid(value: unknown, field: string): string {
  const parsed = optionalUuid(value, field);
  if (parsed === null) invalid(field, `'${field}' is required`);
  return parsed as string;
}

function unsealAddress(handle: unknown, field: string): UnsealedAddress {
  try {
    const payload = unsealKnowledgeHandle(handle);
    return { sourceId: payload.s, compartment: payload.c, ref: payload.r, ...(payload.f?.categories ? { categories: payload.f.categories } : {}) };
  } catch (e) {
    // Only the HANDLE-shaped failures describe the caller's input. A missing
    // or broken keyset is an operator problem and rethrows to the generic 500,
    // exactly as in the get executor.
    if (e instanceof KnowledgeHandleError && HANDLE_REFUSALS.has(e.code)) {
      throw new KnowledgeWriteInputRefusal(e.code as KnowledgeWriteCoreRefusal, `'${field}' is not a usable sealed address (${e.code})`, field);
    }
    throw e;
  }
}

function checkKeys(body: Record<string, unknown>, allowed: readonly string[]): void {
  const unknown = Object.keys(body).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) {
    // Named by the FIRST unknown key only, bounded: the refusal goes back to
    // the caller who sent it and quotes nothing else.
    const first = unknown.sort()[0].slice(0, 64);
    invalid(first, `unknown field: ${first}`);
  }
}

/**
 * Parse and bound the caller's input (C.2, C.16). Throws `KnowledgeWriteInputRefusal`; the
 * act has not begun, so nothing is audited and nothing is dialed.
 */
function optionalKind(value: unknown): KnowledgeWriteKind | undefined {
  if (value === undefined) return undefined;
  if (value !== 'note' && value !== 'document') invalid('kind', "'kind' must be \"note\" or \"document\"");
  return value;
}

function optionalStepUpToken(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || value.length < 1 || value.length > 512 || CONTROL_CHARACTERS.test(value)) {
    invalid('stepUpToken', "'stepUpToken' must be a non-empty token string");
  }
  return value;
}

export function parseKnowledgeWriteRequest(op: KnowledgeWriteOp, raw: unknown): WriteRequest {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) invalid('body', 'the request body must be a JSON object');
  const body = raw as Record<string, unknown>;

  if (op === 'preview') {
    checkKeys(body, PREVIEW_KEYS);
    const kind = optionalKind(body.kind);
    const stepUpToken = optionalStepUpToken(body.stepUpToken);
    return {
      op,
      source: optionalUuid(body.source, 'source'),
      proposalId: requiredUuid(body.proposalId, 'proposalId'),
      ...(kind !== undefined ? { kind } : {}),
      ...(stepUpToken !== undefined ? { stepUpToken } : {}),
    };
  }
  if (op === 'commit') {
    checkKeys(body, COMMIT_KEYS);
    const kind = optionalKind(body.kind);
    const stepUpToken = optionalStepUpToken(body.stepUpToken);
    const previewDigest = body.previewDigest;
    if (typeof previewDigest !== 'string' || !SHA256_PATTERN.test(previewDigest)) invalid('previewDigest', "'previewDigest' must be the 64-hex preview digest the preview returned");
    const expectedRevision = kind === 'document' && body.expectedRevision === undefined ? 'absent' : body.expectedRevision;
    if (typeof expectedRevision !== 'string' || (expectedRevision !== 'absent' && !SHA256_PATTERN.test(expectedRevision))) {
      invalid('expectedRevision', "'expectedRevision' must be \"absent\" or a 64-hex sha256");
    }
    return {
      op,
      source: optionalUuid(body.source, 'source'),
      proposalId: requiredUuid(body.proposalId, 'proposalId'),
      previewDigest: previewDigest as string,
      expectedRevision: expectedRevision as string,
      ...(kind !== undefined ? { kind } : {}),
      ...(stepUpToken !== undefined ? { stepUpToken } : {}),
    };
  }

  const kind = optionalKind(body.kind);
  if (kind === 'document') {
    checkKeys(body, DOCUMENT_PROPOSE_KEYS);
    if (body.action !== 'retire' && body.action !== 'review-release') {
      invalid('action', "'action' must be \"retire\" or \"review-release\" for kind \"document\" on POST /knowledge-writes/propose");
    }
    if (typeof body.ref !== 'string' || body.ref.length < 1) {
      invalid('ref', "'ref' must be a sealed document handle");
    }
    const ref = unsealAddress(body.ref, 'ref');
    let nonce: string | null = null;
    if (body.nonce !== undefined && body.nonce !== null) {
      if (typeof body.nonce !== 'string' || !NONCE_PATTERN.test(body.nonce)) {
        invalid('nonce', `'nonce' must be 1..${KNOWLEDGE_NOTE_MAX_NONCE_CHARS} printable ASCII characters (0x21..0x7e)`);
      }
      nonce = body.nonce as string;
    }
    const stepUpToken = optionalStepUpToken(body.stepUpToken);
    return {
      op: 'propose',
      kind: 'document',
      action: body.action,
      ref,
      rawRefHandle: body.ref,
      source: optionalUuid(body.source, 'source'),
      taskId: optionalUuid(body.taskId, 'taskId'),
      nonce,
      ...(stepUpToken !== undefined ? { stepUpToken } : {}),
    };
  }

  checkKeys(body, PROPOSE_KEYS);
  const title = body.title;
  if (typeof title !== 'string' || [...title].length < 1 || [...title].length > KNOWLEDGE_NOTE_MAX_TITLE_CHARS
    || CONTROL_CHARACTERS.test(title) || LONE_SURROGATE.test(title)) {
    invalid('title', `'title' must be 1..${KNOWLEDGE_NOTE_MAX_TITLE_CHARS} characters on one line`);
  }
  const content = body.content;
  if (typeof content !== 'string' || LONE_SURROGATE.test(content)) invalid('content', "'content' must be a UTF-8 string");
  if (Buffer.byteLength(content as string, 'utf8') > KNOWLEDGE_NOTE_MAX_CONTENT_BYTES) {
    invalid('content', `'content' must be at most ${KNOWLEDGE_NOTE_MAX_CONTENT_BYTES} bytes of UTF-8`);
  }
  // C.2: content must not begin with a `---` frontmatter block. The source
  // renders the whole frontmatter (C.10); a body that opens one would smuggle
  // stamps past it.
  if ((content as string).replace(/^﻿/, '').startsWith('---')) {
    invalid('content', "'content' must not begin with a '---' frontmatter block; the source renders the frontmatter");
  }
  const noteType = body.noteType === undefined ? 'note' : body.noteType;
  if (typeof noteType !== 'string' || !NOTE_TYPE_PATTERN.test(noteType)) invalid('noteType', `'noteType' must match ${NOTE_TYPE_PATTERN}`);
  const tags = body.tags === undefined ? [] : body.tags;
  if (!Array.isArray(tags) || tags.length > KNOWLEDGE_NOTE_MAX_TAGS
    || !tags.every((tag) => typeof tag === 'string' && TAG_PATTERN.test(tag))) {
    invalid('tags', `'tags' must be at most ${KNOWLEDGE_NOTE_MAX_TAGS} values matching ${TAG_PATTERN}`);
  }

  let target: NoteProposeRequest['target'] = null;
  if (body.target !== undefined) {
    const targetObject = typeof body.target === 'object' && body.target !== null && !Array.isArray(body.target)
      && Object.keys(body.target).length === 1 ? body.target as Record<string, unknown> : null;
    if (body.target === 'default' || body.target === 'personal' || body.target === 'shared' || body.target === 'public') {
      target = { kind: body.target };
    } else if (targetObject !== null && typeof targetObject.compartmentId === 'string'
      && OPAQUE_COMPARTMENT_PATTERN.test(targetObject.compartmentId)) {
      target = { kind: 'compartment', id: targetObject.compartmentId };
    } else if (targetObject !== null && typeof targetObject.projectId === 'string'
      && OPAQUE_COMPARTMENT_PATTERN.test(targetObject.projectId)) {
      // KF-CUT-T: a RelayHall project id (lowercase canonical UUID); the source
      // resolves it to that project's compartment.
      target = { kind: 'project', id: targetObject.projectId };
    } else if (targetObject !== null && typeof targetObject.groupId === 'string'
      && OPAQUE_COMPARTMENT_PATTERN.test(targetObject.groupId)) {
      target = { kind: 'group', id: targetObject.groupId };
    } else {
      invalid('target', "'target' must be \"default\", \"personal\", \"shared\", \"public\", {projectId: <project UUID>}, {groupId: <group UUID>} or {compartmentId: <opaque id>}");
    }
  }

  const basisRaw = body.basis === undefined ? [] : body.basis;
  if (!Array.isArray(basisRaw) || basisRaw.length > KNOWLEDGE_NOTE_MAX_BASIS) {
    invalid('basis', `'basis' must be an array of at most ${KNOWLEDGE_NOTE_MAX_BASIS} sealed handles`);
  }
  const basis = (basisRaw as unknown[]).map((handle, i) => unsealAddress(handle, `basis[${i}]`));

  const revisionOf = body.revisionOf === undefined || body.revisionOf === null ? null : unsealAddress(body.revisionOf, 'revisionOf');
  const expectedRaw = body.expectedRevision;
  let expectedRevision = 'absent';
  if (expectedRaw !== undefined) {
    if (typeof expectedRaw !== 'string' || (expectedRaw !== 'absent' && !SHA256_PATTERN.test(expectedRaw))) {
      invalid('expectedRevision', "'expectedRevision' must be \"absent\" or a 64-hex sha256");
    }
    expectedRevision = expectedRaw as string;
  }
  // A create names no revision; an update (C.10) names the sha256 it read.
  if (revisionOf === null && expectedRevision !== 'absent') {
    invalid('expectedRevision', "'expectedRevision' names a revision only together with 'revisionOf'");
  }
  if (revisionOf !== null && expectedRevision === 'absent') {
    invalid('expectedRevision', "an update ('revisionOf') must name the 64-hex sha256 it read as 'expectedRevision'");
  }
  // N14: with revisionOf, the target is absent or equal to the stored
  // compartment — an update never moves a note between compartments. A NAMED
  // target (KF-CUT-T: shared, project) is relayed as named and the source
  // refuses it unless it resolves to the revision's own compartment.
  if (revisionOf !== null && target !== null && !['shared', 'public', 'project', 'group'].includes(target.kind)
    && !(target.kind === 'compartment' && target.id === revisionOf.compartment)) {
    throw new KnowledgeWriteInputRefusal('revision_of_invalid', "with 'revisionOf', 'target' must be absent or the revision's own compartment", 'target');
  }

  const rawRetire = body.retire === undefined ? false : body.retire;
  if (typeof rawRetire !== 'boolean') invalid('retire', "'retire' must be a boolean");
  const retire = rawRetire as boolean;
  if (retire && revisionOf === null) {
    invalid('retire', "'retire' requires 'revisionOf' and 'expectedRevision'");
  }

  let nonce: string | null = null;
  if (body.nonce !== undefined && body.nonce !== null) {
    if (typeof body.nonce !== 'string' || !NONCE_PATTERN.test(body.nonce)) {
      invalid('nonce', `'nonce' must be 1..${KNOWLEDGE_NOTE_MAX_NONCE_CHARS} printable ASCII characters (0x21..0x7e)`);
    }
    nonce = body.nonce as string;
  }

  let declaredByHandle: Map<string, UnsealedAddress> | null = null;
  if (body.links !== undefined) {
    if (!Array.isArray(body.links) || body.links.length > KNOWLEDGE_NOTE_MAX_LINKS) {
      invalid('links', `'links' must be an array of at most ${KNOWLEDGE_NOTE_MAX_LINKS} sealed handles`);
    }
    const rawLinks = body.links as unknown[];
    declaredByHandle = new Map<string, UnsealedAddress>();
    for (let i = 0; i < rawLinks.length; i += 1) {
      const handle = rawLinks[i];
      const unsealed = unsealAddress(handle, `links[${i}]`);
      declaredByHandle.set(String(handle), unsealed);
    }
  }

  const contentText = content as string;
  if (contentText.includes('rb:link/')) {
    invalid('content', "'content' must not contain source-minted 'rb:link/' tokens");
  }
  const links: GovernedLink[] = [];
  const seenHandles = new Set<string>();
  GOVERNED_LINK_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null = GOVERNED_LINK_PATTERN.exec(contentText);
  while (match !== null) {
    const anchor = match[1];
    const spec = match[2];
    const anchorChars = [...anchor].length;
    if (anchorChars < 1 || anchorChars > KNOWLEDGE_NOTE_MAX_ANCHOR_CHARS
      || CONTROL_CHARACTERS.test(anchor) || LONE_SURROGATE.test(anchor)) {
      invalid('content', `link anchor text must be 1..${KNOWLEDGE_NOTE_MAX_ANCHOR_CHARS} characters on one line`);
    }
    if (spec.startsWith('rh-handle:')) {
      const handle = spec.slice('rh-handle:'.length);
      if (!handle) invalid('content', "'rh-handle:' link must name a sealed handle");
      const address = declaredByHandle?.get(handle) ?? unsealAddress(handle, 'content');
      if (declaredByHandle !== null && !declaredByHandle.has(handle)) {
        invalid('links', "every 'rh-handle:' link in 'content' must be listed in 'links'");
      }
      seenHandles.add(handle);
      links.push({
        kind: 'note',
        handle,
        handleSha256: crypto.createHash('sha256').update(handle, 'utf8').digest('hex'),
        address,
        anchorText: anchor,
      });
    } else if (spec.startsWith('relayhall:report/')) {
      const rest = spec.slice('relayhall:report/'.length);
      const at = rest.indexOf('@');
      const reportId = at === -1 ? rest : rest.slice(0, at);
      if (!OPAQUE_COMPARTMENT_PATTERN.test(reportId)) {
        invalid('content', "'relayhall:report/' link must name a canonical Report UUID");
      }
      if (at === -1 || at === rest.length - 1) {
        throw new KnowledgeWriteInputRefusal('link_revision_required', "a report link must pin its revision as 'relayhall:report/<id>@<content_hash>'", 'content');
      }
      const rev = rest.slice(at + 1);
      if (!SHA256_PATTERN.test(rev)) {
        throw new KnowledgeWriteInputRefusal('link_revision_invalid', "a report link revision must be a 64-hex sha256", 'content');
      }
      links.push({ kind: 'report', reportId, contentHash: rev, anchorText: anchor });
    } else if (spec.startsWith('relayhall:task/')) {
      const rest = spec.slice('relayhall:task/'.length);
      const at = rest.indexOf('@');
      const taskId = at === -1 ? rest : rest.slice(0, at);
      if (!OPAQUE_COMPARTMENT_PATTERN.test(taskId)) {
        invalid('content', "'relayhall:task/' link must name a canonical Task UUID");
      }
      const rev = at === -1 ? '' : rest.slice(at + 1);
      if (at === -1 || !rev || rev === 'stream:') {
        throw new KnowledgeWriteInputRefusal('link_revision_required', "a task link must pin a stream entry as 'relayhall:task/<id>@stream:<entry-id>'", 'content');
      }
      if (!rev.startsWith('stream:') || !OPAQUE_COMPARTMENT_PATTERN.test(rev.slice('stream:'.length))) {
        throw new KnowledgeWriteInputRefusal('link_revision_invalid', "a task link revision must be 'stream:<entry-uuid>'", 'content');
      }
      links.push({ kind: 'task', taskId, streamEntryId: rev.slice('stream:'.length), anchorText: anchor });
    } else if (spec.startsWith('sha256:')) {
      const digest = spec.slice('sha256:'.length);
      if (!SHA256_PATTERN.test(digest)) {
        invalid('content', "'sha256:' link must be a 64-hex sha256 digest");
      }
      links.push({ kind: 'attachment', sha256: digest, anchorText: anchor });
    } else {
      invalid('content', 'unsupported governed link target');
    }
    match = GOVERNED_LINK_PATTERN.exec(contentText);
  }
  if (links.length > KNOWLEDGE_NOTE_MAX_LINKS) {
    invalid('content', `'content' may contain at most ${KNOWLEDGE_NOTE_MAX_LINKS} governed links`);
  }
  const stripped = contentText.replace(GOVERNED_LINK_PATTERN, '');
  if (stripped.includes('rh-handle:')) {
    invalid('content', "a note handle must appear only inside a Markdown link '[anchor](rh-handle:<handle>)'");
  }
  if (declaredByHandle !== null && [...declaredByHandle.keys()].some((h) => !seenHandles.has(h))) {
    invalid('links', "every handle in 'links' must appear as 'rh-handle:<handle>' in 'content'");
  }

  return {
    op: 'propose',
    source: optionalUuid(body.source, 'source'),
    title: title as string,
    content: content as string,
    noteType: noteType as string,
    tags: [...(tags as string[])],
    target,
    taskId: optionalUuid(body.taskId, 'taskId'),
    basis,
    revisionOf,
    expectedRevision,
    retire,
    nonce,
    links,
  };
}

// ───────────────────────────── the source row ─────────────────────────────

interface WriteSourceRow extends KnowledgeWriteSourceArmRow, EndpointTrustRow {
  knowledge_allowed_networks: string[] | null;
  knowledge_core_credential_ref: string | null;
  current_descriptor_version: number | null;
}

const SOURCE_COLUMNS = `s.id, s.slug, s.status, s.retired_at,
            s.knowledge_query_endpoint, s.knowledge_write_endpoint,
            s.knowledge_claims_mode, s.knowledge_subject_mode,
            s.knowledge_relevant_groups, s.knowledge_allowed_networks,
            s.knowledge_core_credential_ref, s.current_descriptor_version,
            s.knowledge_endpoint_trust, s.knowledge_endpoint_certificate_pem,
            s.knowledge_endpoint_certificate_sha256,
            v.descriptor`;

async function readSourceRow(sourceId: string): Promise<WriteSourceRow | null> {
  const result = await pool.query(
    `SELECT ${SOURCE_COLUMNS}
       FROM services s
       LEFT JOIN service_descriptor_versions v
         ON v.service_id = s.id AND v.version = s.current_descriptor_version
      WHERE s.id = $1`,
    [sourceId],
  );
  return (result.rows[0] as WriteSourceRow | undefined) ?? null;
}

async function readWriteConfiguredRows(): Promise<WriteSourceRow[]> {
  const result = await pool.query(
    `SELECT ${SOURCE_COLUMNS}
       FROM services s
       LEFT JOIN service_descriptor_versions v
         ON v.service_id = s.id AND v.version = s.current_descriptor_version
      WHERE s.knowledge_write_endpoint IS NOT NULL
      ORDER BY s.id`,
  );
  return result.rows as WriteSourceRow[];
}

// ───────────────────────────── task context (C.3) ─────────────────────────────

type TaskContextResult =
  | { ok: true; context: KnowledgeTaskContext | null }
  | { ok: false; refusal: KnowledgeWriteOutcome; reason: string };

/**
 * C.3, verbatim in effect: "if the acting principal is an Agent with a live
 * `boundTaskId`, `tsk` = that task and a caller-supplied `taskId` must be
 * absent or equal; otherwise a caller-supplied `taskId` must pass the caller's
 * own task read authorization. `prj` = `tasks.project_id` read server-side; a
 * task without a project yields no `tsk`/`prj` and therefore no task context."
 *
 * The bound task was live-checked by the authentication middleware (terminal
 * status or an expired lease is a 401 before this point).
 */
async function resolveTaskContext(req: AuthRequest, requestedTaskId: string | null): Promise<TaskContextResult> {
  const acting = req.delegationLinks?.[0];
  const boundTaskId = req.principal?.kind === 'agent' && acting?.kind === 'agent' && acting.principalId === req.principal.id
    ? (acting.boundTaskId ?? null) : null;
  let taskId: string | null = null;
  if (boundTaskId) {
    if (requestedTaskId !== null && requestedTaskId !== boundTaskId) {
      return {
        ok: false, reason: 'task_context_mismatch',
        refusal: fail('task_context_mismatch', "an Agent writes in its bound Task's context: 'taskId' must be absent or equal to it", { field: 'taskId' }),
      };
    }
    taskId = boundTaskId;
  } else if (requestedTaskId !== null) {
    const actor = req.authorizationActor ?? actorFromRequest(req);
    const decision = await authorizationRepository.authorizePoint(actor, 'task', requestedTaskId, 'read');
    // An unknown task and an unreadable one are the SAME refusal: no existence oracle.
    if (!decision.allowed) return { ok: false, reason: 'task_unreadable', refusal: fail('refused', UNIFORM_MESSAGE) };
    // ATT-B1 (§4 "Attaching from a Task", §15 row 36): for a login session the core vouches
    // for Task context only when the person may BOTH read and write that Task.
    if (isLoginSessionKind(req.authMethod) && req.authMethod !== 'cli_session') {
      if (!scopesSatisfy(actor.scopes ?? null, 'tasks:write')) {
        return { ok: false, reason: 'task_not_writable', refusal: fail('refused', UNIFORM_MESSAGE) };
      }
      const writeDecision = await authorizationRepository.authorizePoint(actor, 'task', requestedTaskId, 'write');
      if (!writeDecision.allowed) {
        return { ok: false, reason: 'task_not_writable', refusal: fail('refused', UNIFORM_MESSAGE) };
      }
    }
    taskId = requestedTaskId;
  }
  if (taskId === null) return { ok: true, context: null };
  const row = await pool.query('SELECT project_id FROM tasks WHERE id = $1', [taskId]);
  const projectId = row.rows[0]?.project_id ?? null;
  return { ok: true, context: projectId === null ? null : { taskId, projectId: String(projectId) } };
}

// ───────────────────────────── answer validation ─────────────────────────────

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isInstant = (value: unknown): boolean => typeof value === 'string' && value.length <= 64 && !Number.isNaN(Date.parse(value));

function canonicalBase64(value: unknown, maxBytes: number): Buffer | null {
  if (typeof value !== 'string' || value.length > Math.ceil(maxBytes / 3) * 4) return null;
  const bytes = Buffer.from(value, 'base64');
  return bytes.toString('base64') === value && bytes.length <= maxBytes ? bytes : null;
}

function validCompartment(value: unknown, kinds: readonly string[] | null): boolean {
  if (!isPlainObject(value) || typeof value.id !== 'string' || !OPAQUE_COMPARTMENT_PATTERN.test(value.id)) return false;
  if (value.label !== undefined && (typeof value.label !== 'string' || value.label.length > 128)) return false;
  if (kinds !== null && !kinds.includes(value.kind as string)) return false;
  return true;
}

/** C.2's proposal shape (propose and preview), field-complete, with the digest recomputed by the core. */
function validProposalAnswer(answer: Record<string, unknown>, expected: { proposalId?: string; expectedRevision?: string }): boolean {
  if (answer.protocol_version !== KNOWLEDGE_WRITE_PROTOCOL_VERSION || answer.status !== 'proposed') return false;
  if (typeof answer.proposal_id !== 'string' || !OPAQUE_COMPARTMENT_PATTERN.test(answer.proposal_id)) return false;
  if (expected.proposalId !== undefined && answer.proposal_id !== expected.proposalId) return false;
  if (typeof answer.preview_digest !== 'string' || !SHA256_PATTERN.test(answer.preview_digest)) return false;
  if (!isInstant(answer.expires_at)) return false;
  const bytes = canonicalBase64(answer.content_base64, KNOWLEDGE_WRITE_MAX_RENDERED_BYTES);
  if (!bytes || answer.byte_length !== bytes.length) return false;
  // The core computes the digest itself: a source cannot make the core agree
  // with a hash it did not earn (the get executor's rule).
  if (typeof answer.content_sha256 !== 'string' || !SHA256_PATTERN.test(answer.content_sha256)
    || crypto.createHash('sha256').update(bytes).digest('hex') !== answer.content_sha256) return false;
  // `base` is the source's shared compartment: the source alone decides
  // writability; the core relays the act and checks the answer's shape.
  if (!isPlainObject(answer.target) || !validCompartment(answer.target.compartment, ['personal', 'project', 'base', 'group'])) return false;
  if (!isPlainObject(answer.audience)) return false;
  if (typeof answer.expected_revision !== 'string'
    || (answer.expected_revision !== 'absent' && !SHA256_PATTERN.test(answer.expected_revision))) return false;
  if (expected.expectedRevision !== undefined && answer.expected_revision !== expected.expectedRevision) return false;
  if (answer.snapshot !== undefined && (!isPlainObject(answer.snapshot)
    || (answer.snapshot.generation !== undefined && !(Number.isSafeInteger(answer.snapshot.generation) && Number(answer.snapshot.generation) >= 0)))) return false;
  if (answer.retire !== undefined && typeof answer.retire !== 'boolean') return false;
  if (answer.links !== undefined) {
    if (!Array.isArray(answer.links) || answer.links.length > KNOWLEDGE_NOTE_MAX_LINKS) return false;
    for (const item of answer.links) {
      if (!isPlainObject(item)) return false;
      if (typeof item.token !== 'string' || !LINK_TOKEN_PATTERN.test(item.token)) return false;
      if (!['note', 'report', 'task', 'attachment'].includes(String(item.kind))) return false;
      if (item.status !== 'resolved') return false;
      if (item.cited_revision !== null
        && item.cited_revision !== undefined
        && typeof item.cited_revision !== 'string'
        && !(Number.isSafeInteger(item.cited_revision) && Number(item.cited_revision) >= 0)) return false;
      if (item.anchor_text !== undefined && (typeof item.anchor_text !== 'string' || [...item.anchor_text].length > KNOWLEDGE_NOTE_MAX_ANCHOR_CHARS)) return false;
      if (item.compartment !== undefined && !validCompartment(item.compartment, null)) return false;
    }
  }
  return true;
}

/** C.2's commit shape. The ref is validated as an opaque string and NEVER echoed. */
function validCommitAnswer(answer: Record<string, unknown>): boolean {
  return answer.protocol_version === KNOWLEDGE_WRITE_PROTOCOL_VERSION
    && answer.status === 'committed'
    && typeof answer.ref === 'string' && answer.ref.length >= 1 && answer.ref.length <= 2048
    && validCompartment(answer.compartment, null)
    && typeof answer.sha256 === 'string' && SHA256_PATTERN.test(answer.sha256)
    && isInstant(answer.committed_at);
}

/** DD-5 (§3.1, §7.5) document proposal/preview shape. Raw `ref` is stripped before returning. */
function validDocumentProposalAnswer(
  answer: Record<string, unknown>,
  expected: { proposalId?: string; sha256?: string; byteLength?: number; allowSourceRef?: boolean },
): boolean {
  if (answer.protocol_version !== KNOWLEDGE_WRITE_PROTOCOL_VERSION || answer.status !== 'proposed') return false;
  if (typeof answer.proposal_id !== 'string' || !OPAQUE_COMPARTMENT_PATTERN.test(answer.proposal_id)) return false;
  if (expected.proposalId !== undefined && answer.proposal_id !== expected.proposalId) return false;
  if (typeof answer.preview_digest !== 'string' || !SHA256_PATTERN.test(answer.preview_digest)) return false;
  if (!isInstant(answer.expires_at)) return false;
  if (!isPlainObject(answer.target) || !validCompartment(answer.target.compartment, ['personal', 'project', 'base', 'group'])) return false;
  if (!isPlainObject(answer.audience)) return false;
  const allowRef = expected.allowSourceRef === true || answer.action === 'retire' || answer.action === 'review-release';
  if (answer.ref !== undefined && (!allowRef || typeof answer.ref !== 'string' || answer.ref.length < 1 || answer.ref.length > 2048)) return false;
  const reportedSha = answer.sha256 ?? answer.content_sha256;
  if (reportedSha !== undefined && (typeof reportedSha !== 'string' || !SHA256_PATTERN.test(reportedSha))) return false;
  if (expected.sha256 !== undefined && reportedSha !== undefined && reportedSha !== expected.sha256) return false;
  if (answer.byte_length !== undefined) {
    if (!Number.isSafeInteger(answer.byte_length) || Number(answer.byte_length) < 1) return false;
    if (expected.byteLength !== undefined && answer.byte_length !== expected.byteLength) return false;
  }
  return true;
}

function extractResolvedTarget(answer: Record<string, unknown>): {
  kind: KnowledgeResolvedTargetKind;
  stableId: string | null;
} | null {
  if (!isPlainObject(answer.resolved_target)) return null;
  const kind = answer.resolved_target.kind;
  const stableId = answer.resolved_target.stable_id ?? null;
  if (kind === 'group' || kind === 'project') {
    if (typeof stableId !== 'string' || !OPAQUE_COMPARTMENT_PATTERN.test(stableId)) return null;
    return { kind, stableId };
  }
  if (kind === 'personal' || kind === 'base' || kind === 'public') {
    if (stableId !== null) return null;
    return { kind, stableId: null };
  }
  return null;
}

/**
 * S0a (card 029705b4): the Project-coverage ALLOW-LIST at the write door. A
 * propose admitted to the source only through Project coverage lands only in a
 * matched Project's compartment (the governor's resolved target) and, in a Task
 * context, only in that Task's Project. Service-level writers are unaffected.
 */
async function projectWriteTargetAdmitted(
  req: AuthRequest,
  sourceId: string,
  evaluation: KnowledgeWriteArmEvaluation | null,
  act: ActContext,
  resolved: { kind: KnowledgeResolvedTargetKind; stableId: string | null },
): Promise<boolean> {
  if (evaluation?.coverageBasis !== 'project') return true;
  if (resolved.kind !== 'project' || resolved.stableId === null) return false;
  if (act.context !== null && act.context.projectId.toLowerCase() !== resolved.stableId.toLowerCase()) return false;
  return admitKnowledgeItem(
    knowledgeProjectNarrowing(req, sourceId, 'project'),
    { kind: 'project', project: resolved.stableId.toLowerCase() },
  );
}

function matchesRequestedTarget(
  request: ProposeRequest,
  act: ActContext,
  resolved: { kind: KnowledgeResolvedTargetKind; stableId: string | null },
): boolean {
  if (request.kind === 'document') return true;
  if (request.revisionOf !== null) {
    if (request.target === null || request.target.kind === 'compartment') return true;
  }
  const target = request.target ?? { kind: 'default' as const };
  if (target.kind === 'compartment') return true;
  if (target.kind === 'group') return resolved.kind === 'group' && resolved.stableId === target.id;
  if (target.kind === 'project') return resolved.kind === 'project' && resolved.stableId === target.id;
  if (target.kind === 'public') return resolved.kind === 'public' && resolved.stableId === null;
  if (target.kind === 'shared') return (resolved.kind === 'base' || resolved.kind === 'public') && resolved.stableId === null;
  if (target.kind === 'personal') return resolved.kind === 'personal' && resolved.stableId === null;
  if (act.context !== null) {
    return resolved.kind === 'project' && resolved.stableId === act.context.projectId;
  }
  return resolved.kind === 'personal' && resolved.stableId === null;
}

function matchesRequestedDocumentTarget(
  parsed: ParsedDocumentProposeHeaders,
  act: ActContext,
  resolved: { kind: KnowledgeResolvedTargetKind; stableId: string | null },
): boolean {
  if (parsed.attachedTo !== null) return true;
  const target = parsed.target ?? { kind: 'default' as const };
  if (target.kind === 'compartment') return true;
  if (target.kind === 'group') return resolved.kind === 'group' && resolved.stableId === target.id;
  if (target.kind === 'project') return resolved.kind === 'project' && resolved.stableId === target.id;
  if (target.kind === 'public') return resolved.kind === 'public' && resolved.stableId === null;
  if (target.kind === 'shared') return (resolved.kind === 'base' || resolved.kind === 'public') && resolved.stableId === null;
  if (target.kind === 'personal') return resolved.kind === 'personal' && resolved.stableId === null;
  if (act.context !== null) {
    return resolved.kind === 'project' && resolved.stableId === act.context.projectId;
  }
  return resolved.kind === 'personal' && resolved.stableId === null;
}

async function enforceLiveTargetWriteTier(
  act: ActContext,
  sourceId: string,
  resolved: { kind: KnowledgeResolvedTargetKind; stableId: string | null },
  extraAudit: Partial<KnowledgeWriteAuditRow> = {},
  options: { skipCompartmentGrantForReviewRelease?: boolean; deferTaskContextBaseRefusalToSource?: boolean } = {},
): Promise<KnowledgeWriteOutcome | null> {
  if (
    !options.deferTaskContextBaseRefusalToSource
    && act.context !== null
    && (resolved.kind === 'public' || resolved.kind === 'base')
  ) {
    return auditedRefusal(act, 'task_context_shared_target_forbidden', fail('refused', UNIFORM_MESSAGE), extraAudit);
  }
  if (options.skipCompartmentGrantForReviewRelease) {
    return null;
  }
  if (resolved.kind === 'group') {
    if (!resolved.stableId) {
      return auditedRefusal(act, 'source_protocol_error', fail('source_protocol_error', 'The knowledge source answered outside the write contract.'), extraAudit);
    }
    const allowed = await hasLiveGroupKnowledgeWriteTier(pool, act.accountPrincipalId, resolved.stableId, sourceId);
    if (!allowed) {
      return auditedRefusal(act, 'group_write_not_admitted', fail('refused', UNIFORM_MESSAGE), extraAudit);
    }
    return null;
  }
  if (resolved.kind === 'project') {
    if (!resolved.stableId) {
      return auditedRefusal(act, 'source_protocol_error', fail('source_protocol_error', 'The knowledge source answered outside the write contract.'), extraAudit);
    }
    const allowed = await hasLiveProjectKnowledgeWriteTier(pool, act.accountPrincipalId, resolved.stableId, sourceId);
    if (!allowed) {
      return auditedRefusal(act, 'project_write_not_admitted', fail('refused', UNIFORM_MESSAGE), extraAudit);
    }
    return null;
  }
  if (resolved.kind === 'public' || resolved.kind === 'base') {
    const allowed = await hasLivePublicKnowledgeWriteTier(pool, act.accountPrincipalId, sourceId);
    if (!allowed) {
      return auditedRefusal(act, 'public_write_not_admitted', fail('refused', UNIFORM_MESSAGE), extraAudit);
    }
    return null;
  }
  return null;
}

function sanitizeDocumentProposalAnswer(answer: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...answer };
  delete copy.ref;
  delete copy.attached_to;
  if (isPlainObject(copy.preview)) {
    const previewCopy: Record<string, unknown> = { ...copy.preview };
    delete previewCopy.ref;
    delete previewCopy.attached_to;
    copy.preview = previewCopy;
  }
  return copy;
}

/** DD-5 (§3.1) document commit shape. The raw `ref` (and optional `derived_ref`) is sealed and never echoed. */
function validDocumentCommitAnswer(answer: Record<string, unknown>): boolean {
  if (answer.protocol_version !== KNOWLEDGE_WRITE_PROTOCOL_VERSION || answer.status !== 'committed') return false;
  if (typeof answer.ref !== 'string' || answer.ref.length < 1 || answer.ref.length > 2048) return false;
  if (!validCompartment(answer.compartment, null)) return false;
  if (typeof answer.sha256 !== 'string' || !SHA256_PATTERN.test(answer.sha256)) return false;
  if (answer.committed_at !== undefined && !isInstant(answer.committed_at)) return false;
  if (answer.derived_ref !== undefined && answer.derived_ref !== null
    && (typeof answer.derived_ref !== 'string' || answer.derived_ref.length < 1 || answer.derived_ref.length > 2048)) {
    return false;
  }
  return true;
}

// ───────────────────────────── the act ─────────────────────────────

export interface KnowledgeWriteOptions {
  /** The deployment identity that issues assertions (§5.2 `iss`). */
  issuer: string;
  /** The caller's groups, minimised against the source's relevant groups. */
  callerGroupIds?: readonly string[];
}

interface ActContext {
  req: AuthRequest;
  op: KnowledgeWriteOp;
  auditRef: string;
  sourceId: string | null;
  proposalId: string | null;
  context: KnowledgeTaskContext | null;
  accountPrincipalId: string | null;
}

/** One OUTCOME row. Throws on failure (fail closed); the caller maps it. */
function outcomeRow(act: ActContext, outcome: string, extra: Partial<KnowledgeWriteAuditRow> = {}): Promise<void> {
  return recordKnowledgeWriteAudit(act.req, {
    auditRef: act.auditRef,
    phase: 'outcome',
    op: act.op,
    outcome,
    accountPrincipalId: act.accountPrincipalId,
    sourceId: act.sourceId,
    proposalId: act.proposalId,
    taskId: act.context?.taskId ?? null,
    projectId: act.context?.projectId ?? null,
    ...extra,
  });
}

/** A refusal that is audited first. If the row cannot be written, the act fails closed. */
async function auditedRefusal(act: ActContext, outcome: string, refusal: KnowledgeWriteOutcome, extra: Partial<KnowledgeWriteAuditRow> = {}): Promise<KnowledgeWriteOutcome> {
  await outcomeRow(act, outcome, extra);
  return refusal.ok ? refusal : { ...refusal, auditRef: act.auditRef };
}

function appendKnowledgeWritePath(base: string, suffix: string): string {
  const url = new URL(base);
  url.pathname = `${stripTrailingSlashes(url.pathname)}/${suffix}`;
  return url.toString();
}

/** The verb URL: the owner-plane BASE URL with `/<op>` appended to its path. */
export function knowledgeWriteVerbUrl(base: string, op: KnowledgeWriteOp): string {
  return appendKnowledgeWritePath(base, op);
}

/** The streaming document propose URL (`PUT ${knowledge_write_endpoint}/document/propose`, DD-5 §3.1). */
export function knowledgeDocumentProposeUrl(base: string): string {
  return appendKnowledgeWritePath(base, 'document/propose');
}

export function knowledgeMediaProposeUrl(base: string): string {
  return appendKnowledgeWritePath(base, 'media/propose');
}

/** Seal a committed ref into a v2 handle against the source's CURRENT descriptor version. */
function sealCommitted(row: WriteSourceRow, compartment: string, ref: string): string {
  return sealKnowledgeHandle({
    s: row.id,
    dv: Number(row.current_descriptor_version),
    c: compartment,
    r: ref,
    // A write source is a v2 dynamic-opaque source (the write predicate), so
    // the handle is a v2 address; the filter does not narrow by kind or
    // category — the get re-checks the category against the declaration.
    f: normalizeKnowledgeFilter(['code', 'data', 'docs']),
  });
}

function checkKindScope(req: AuthRequest, kind: KnowledgeWriteKind): KnowledgeWriteOutcome | null {
  const requiredScope: Scope = kind === 'document' ? KNOWLEDGE_DOCUMENT_WRITE_SCOPE : 'knowledge-contents:write';
  const actor = req.authorizationActor ?? actorFromRequest(req);
  if (!scopesSatisfy(actor.scopes, requiredScope)) {
    return {
      ok: false,
      status: 403,
      code: 'FORBIDDEN',
      message: 'This identity is not authorized for the requested operation',
      missingScope: requiredScope,
    };
  }
  return null;
}

/**
 * DD-5 §7.5: Verify deployment owner role in a login session (`via === 'session'`)
 * with fresh step-up for `knowledge.document.review-release`.
 *
 * Deployment owner naming (§7.5, §18): in RelayHall Core, the deployment owner is
 * a parentless human Account holding role `admin` or `orchestrator` and the `root`
 * scope in a stored login session (`via === 'session'`).
 *
 * Step-up target binding (§7.5):
 * - On `propose`, the step-up token must target the specific document being released
 *   (`request.rawRefHandle` or `request.ref.ref`, never the source id and never empty).
 *   When `propose` receives `proposal_id` from the source, the consumed `step_up_tokens`
 *   row's `target_id` is bound to that `proposal_id`.
 * - On `preview` and `commit`, the step-up must be bound to `act.proposalId`
 *   (either the `step_up_tokens` row bound to `act.proposalId` at `propose` within
 *   Core's 5-minute step-up window, or a fresh `stepUpToken` minted for
 *   `targetId = act.proposalId`).
 */
async function verifyOwnerReviewRelease(
  req: AuthRequest,
  evaluation: KnowledgeWriteArmEvaluation,
  op: KnowledgeWriteOp,
  stepUpToken: string | undefined,
  proposalId: string | null,
  targetCandidates: readonly string[],
): Promise<string | boolean> {
  if (!isStoredLoginSessionKind(req.authMethod) || evaluation.via !== 'session') return false;
  if (req.principal?.kind !== 'human' || (req.principal?.parentPrincipalId ?? null) !== null) return false;
  const role = String(req.principal?.role ?? '').toLowerCase();
  if (role !== 'admin' && role !== 'orchestrator') return false;
  if (!(req.scopes ?? []).includes('root')) return false;

  const principalId = req.principal.id;
  const headerToken = typeof req.headers?.['x-step-up-token'] === 'string' ? req.headers['x-step-up-token'] : undefined;
  const token = stepUpToken ?? headerToken;

  if (token) {
    const tried = new Set<string>();
    for (const candidate of targetCandidates) {
      if (!candidate || tried.has(candidate)) continue;
      tried.add(candidate);
      try {
        const consumed = await stepUpService.consume(pool, {
          token,
          principalId,
          action: KNOWLEDGE_DOCUMENT_REVIEW_RELEASE_STEP_UP_ACTION,
          targetId: candidate,
        });
        if (consumed) return consumed.tokenId;
      } catch (err) {
        if (err instanceof StepUpError) continue;
        throw err;
      }
    }
    return false;
  }

  if (op === 'propose' || !proposalId) return false;

  // On preview and commit of a bound review-release proposal, accept the
  // step-up token consumed on THIS proposal (`target_id = proposalId`) while
  // still within Core's 5-minute step-up window.
  const recent = await pool.query(
    `SELECT id FROM step_up_tokens
      WHERE principal_id = $1
        AND action = $2
        AND target_id = $3
        AND consumed_at IS NOT NULL
        AND expires_at > NOW()
      LIMIT 1`,
    [principalId, KNOWLEDGE_DOCUMENT_REVIEW_RELEASE_STEP_UP_ACTION, proposalId],
  );
  return recent.rows.length > 0;
}

async function executeKnowledgeWriteInner(
  req: AuthRequest, op: KnowledgeWriteOp, request: WriteRequest, options: KnowledgeWriteOptions, act: ActContext,
): Promise<KnowledgeWriteOutcome> {
  // ── 1. THE PROPOSAL BINDING (preview, commit; C.8 step 1) ──
  let requestedTaskId: string | null = null;
  let effectiveKind: KnowledgeWriteKind = request.op === 'propose'
    ? (request.kind === 'document' ? 'document' : 'note')
    : (request.kind ?? 'note');
  let documentAction: KnowledgeDocumentProposalAction | undefined =
    request.op === 'propose' && request.kind === 'document' ? request.action : undefined;
  let binding: KnowledgeProposalBinding | null = null;

  if (request.op === 'propose') {
    const scopeRefusal = checkKindScope(req, effectiveKind);
    if (scopeRefusal) return scopeRefusal;
    requestedTaskId = request.taskId;
  } else {
    if (request.kind !== undefined) {
      const preScopeRefusal = checkKindScope(req, request.kind);
      if (preScopeRefusal) return preScopeRefusal;
    }
    act.proposalId = request.proposalId;
    binding = await readKnowledgeProposalBinding(request.proposalId);
    if (binding) {
      effectiveKind = (request.kind ?? binding.kind ?? 'note') as KnowledgeWriteKind;
      documentAction = binding.documentAction;
    }
    const scopeRefusal = checkKindScope(req, effectiveKind);
    if (scopeRefusal) return scopeRefusal;
    act.sourceId = binding?.sourceId ?? request.source;
    if (!binding || binding.actingPrincipalId === null || binding.actingPrincipalId !== req.principal?.id
      || binding.sourceId === null || (request.source !== null && request.source !== binding.sourceId)
      || (request.kind !== undefined && request.kind !== binding.kind)) {
      return auditedRefusal(act, 'refused_proposal_binding', fail('refused', UNIFORM_MESSAGE));
    }
    requestedTaskId = binding.taskId;
  }

  // ── 2. TASK CONTEXT (C.3) — re-attested on every verb ──
  const task = await resolveTaskContext(req, requestedTaskId);
  if (!task.ok) {
    act.sourceId = act.sourceId ?? request.source;
    return auditedRefusal(act, task.reason, task.refusal);
  }
  act.context = task.context;
  // A preview or commit re-attests the PROPOSING context: the bound task of an
  // Agent must still be the proposal's task.
  if (request.op !== 'propose' && requestedTaskId !== null && task.context !== null && task.context.taskId !== requestedTaskId) {
    return auditedRefusal(act, 'refused_task_context', fail('refused', UNIFORM_MESSAGE));
  }

  // ── 3. THE SOURCE AND THE WRITE ARM SET (C.12) ──
  const allowProjectCoverage = request.op === 'propose'
    ? (
      // A document act under Project coverage needs a Task context; the resolved target
      // must then be a matched Project's compartment (S0a, `projectWriteTargetAdmitted`).
      request.kind === 'document'
        ? act.context !== null
        : (
          request.target?.kind === 'project'
          || (
            (request.target === null || request.target.kind === 'default')
            && request.revisionOf === null
            && act.context !== null
          )
        )
    )
    : binding?.resolvedKind === 'project';
  let row: WriteSourceRow | null = null;
  let evaluation: KnowledgeWriteArmEvaluation | null = null;
  const sourceId = request.op === 'propose' ? request.source : act.sourceId;
  if (sourceId !== null) {
    act.sourceId = sourceId;
    row = await readSourceRow(sourceId);
    if (!row) return auditedRefusal(act, 'refused_unknown_source', fail('refused', UNIFORM_MESSAGE));
    const armed = await evaluateKnowledgeWriteArms(req, row, op, act.context, effectiveKind, { allowProjectCoverage });
    if (armed === 'arms') return auditedRefusal(act, 'refused_arms', fail('refused', UNIFORM_MESSAGE));
    if (armed === 'not_write_capable') {
      return auditedRefusal(act, 'source_not_write_capable',
        fail('source_not_write_capable', 'This knowledge source accepts no writes through the door: it has no owner-plane write endpoint or no declared write block.'));
    }
    evaluation = armed;
  } else {
    // C.12: "omitted = the one write-capable source the caller's arms admit,
    // else `source_required`". ONE code for zero and for several, so the
    // answer does not count the estate (N12).
    const admitted: Array<{ row: WriteSourceRow; evaluation: KnowledgeWriteArmEvaluation }> = [];
    for (const candidate of await readWriteConfiguredRows()) {
      const armed = await evaluateKnowledgeWriteArms(req, candidate, op, act.context, effectiveKind, { allowProjectCoverage });
      if (typeof armed === 'object') admitted.push({ row: candidate, evaluation: armed });
    }
    if (admitted.length !== 1) {
      return auditedRefusal(act, 'source_required',
        fail('source_required', "Name the knowledge source to write to with 'source': the door could not choose exactly one write-capable source for you.", { field: 'source' }));
    }
    row = admitted[0].row;
    evaluation = admitted[0].evaluation;
    act.sourceId = row.id;
  }
  act.accountPrincipalId = evaluation.accountPrincipalId;

  // Document retire / review-release validation & owner step-up (§3.1, §7.5)
  const isReviewRelease =
    (request.op === 'propose' && request.kind === 'document' && request.action === 'review-release')
    || (request.op !== 'propose' && effectiveKind === 'document' && documentAction === 'review-release');

  if (request.op === 'propose' && request.kind === 'document') {
    if (request.ref.sourceId !== row.id) {
      return auditedRefusal(act, 'refused_cross_source_ref', fail('refused', UNIFORM_MESSAGE));
    }
  }

  let consumedReviewReleaseTokenId: string | null = null;
  if (isReviewRelease) {
    const stepUpCandidates: readonly string[] = request.op === 'propose' && request.kind === 'document'
      ? [request.rawRefHandle, request.ref.ref]
      : (act.proposalId ? [act.proposalId] : []);
    const ownerRelease = await verifyOwnerReviewRelease(
      req,
      evaluation,
      op,
      (request as { stepUpToken?: string }).stepUpToken,
      act.proposalId,
      stepUpCandidates,
    );
    if (!ownerRelease) {
      return auditedRefusal(
        act,
        'not_released_by_owner',
        fail('not_released_by_owner', 'Document review-release requires the deployment owner account in a login session with fresh step-up.'),
        ...(documentAction ? [{ refSha256: documentProposalMarkerFor(documentAction) }] : []),
      );
    }
    consumedReviewReleaseTokenId = typeof ownerRelease === 'string' ? ownerRelease : null;
  }

  // Point 1 (preview/commit) & Point 2 (propose explicit target) live tier enforcement (GQ5 / R2-B1)
  if (request.op !== 'propose') {
    const tierRefusal = await enforceLiveTargetWriteTier(
      act,
      row.id,
      {
        kind: binding!.resolvedKind,
        stableId: binding!.resolvedStableId,
      },
      ...(documentAction ? [{ refSha256: documentProposalMarkerFor(documentAction) }] : []),
      { skipCompartmentGrantForReviewRelease: isReviewRelease },
    );
    if (tierRefusal) return tierRefusal;
  } else if (request.kind !== 'document') {
    let preflightTarget: { kind: KnowledgeResolvedTargetKind; stableId: string | null } | null = null;
    if (request.target?.kind === 'group') {
      preflightTarget = { kind: 'group', stableId: request.target.id };
    } else if (request.target?.kind === 'project') {
      preflightTarget = { kind: 'project', stableId: request.target.id };
    } else if (request.target?.kind === 'public') {
      preflightTarget = { kind: 'public', stableId: null };
    } else if (request.target?.kind === 'shared') {
      preflightTarget = { kind: 'base', stableId: null };
    } else if (
      request.revisionOf === null
      && (request.target === null || request.target.kind === 'default')
      && act.context !== null
    ) {
      preflightTarget = { kind: 'project', stableId: act.context.projectId };
    }
    if (preflightTarget) {
      const preflightRefusal = await enforceLiveTargetWriteTier(
        act,
        row.id,
        preflightTarget,
        {},
        { deferTaskContextBaseRefusalToSource: true },
      );
      if (preflightRefusal) return preflightRefusal;
    }
  }

  // A same-source rule for the update target (C.12: "only refs of the same
  // source are passed on as refs"; a revision lives in the source it is a
  // revision of).
  if (request.op === 'propose' && request.kind !== 'document' && request.revisionOf !== null && request.revisionOf.sourceId !== row.id) {
    return auditedRefusal(act, 'revision_of_invalid',
      fail('revision_of_invalid', "'revisionOf' must be a revision of the source being written to", { field: 'revisionOf' }));
  }

  // ── 3a. THE DOOR THE SOURCE DECLARES (NM D-2, E499 (2)) ──
  // A source without the D-2 door is spoken to as before D-2: its body bound,
  // and none of the D-2 fields (they would be refused there, or exceed its
  // gateway), refused here by name before anything is signed or dialed.
  const d2Door = evaluation.d2Door;
  // A document act carries none of the D-2 note fields (DD-5 §3.3): the check is the note door's.
  if (request.op === 'propose' && request.kind !== 'document' && !d2Door) {
    const d2Field = request.retire ? 'retire' : request.nonce !== null ? 'nonce'
      : request.links.some((link) => link.kind === 'note') ? 'links' : null;
    if (d2Field !== null) {
      return auditedRefusal(act, 'content_invalid',
        fail('content_invalid', `This knowledge source does not accept '${d2Field}': its descriptor declares no D-2 write door.`, { field: d2Field }));
    }
    if (Buffer.byteLength(request.content, 'utf8') > KNOWLEDGE_NOTE_MAX_CONTENT_BYTES_PRE_D2) {
      return auditedRefusal(act, 'content_invalid',
        fail('content_invalid', `'content' exceeds ${KNOWLEDGE_NOTE_MAX_CONTENT_BYTES_PRE_D2} bytes, this knowledge source's note body limit (no D-2 write door declared)`, { field: 'content' }));
    }
  }
  const maxRequestBytes = d2Door ? KNOWLEDGE_WRITE_MAX_REQUEST_BYTES : KNOWLEDGE_WRITE_MAX_REQUEST_BYTES_PRE_D2;

  // ── 3b. GOVERNED LINKS (§3.1, §3.2, §3.5) ──
  const wireLinks: Array<{ handle_sha256: string; ref: string; compartment: string }> = [];
  if (request.op === 'propose' && request.kind !== 'document' && request.links.length > 0) {
    const actor = req.authorizationActor ?? actorFromRequest(req);
    const seenHandleShas = new Set<string>();
    for (const link of request.links) {
      if (link.kind === 'note') {
        if (link.address.sourceId !== row.id) {
          return auditedRefusal(act, 'link_not_readable',
            fail('link_not_readable', 'A linked target does not exist or is not readable.', { field: 'content' }));
        }
        if (!seenHandleShas.has(link.handleSha256)) {
          seenHandleShas.add(link.handleSha256);
          wireLinks.push({
            handle_sha256: link.handleSha256,
            ref: link.address.ref,
            compartment: link.address.compartment,
          });
        }
      } else if (link.kind === 'report') {
        // Readable as the board itself would read it to this caller: the scope ceiling, then the object authority.
        const decision = scopesSatisfy(actor.scopes ?? null, 'reports:read')
          ? await authorizationRepository.authorizePoint(actor, 'report', link.reportId, 'read')
          : { allowed: false };
        if (!decision.allowed) {
          return auditedRefusal(act, 'link_not_readable',
            fail('link_not_readable', 'A linked target does not exist or is not readable.', { field: 'content' }));
        }
        const reportRow = await pool.query(
          'SELECT content_hash, deleted_at, status FROM reports WHERE id = $1',
          [link.reportId],
        );
        const report = reportRow.rows[0];
        if (!report || report.deleted_at !== null || report.status === 'deleted') {
          return auditedRefusal(act, 'link_not_readable',
            fail('link_not_readable', 'A linked target does not exist or is not readable.', { field: 'content' }));
        }
        // Notes design §3: a Report whose content_hash is null cannot be cited until it is backfilled.
        if (report.content_hash === null || String(report.content_hash) !== link.contentHash) {
          return auditedRefusal(act, 'link_revision_invalid',
            fail('link_revision_invalid', 'A linked report revision does not match the report.', { field: 'content' }));
        }
      } else if (link.kind === 'task') {
        const decision = scopesSatisfy(actor.scopes ?? null, 'tasks:read')
          ? await authorizationRepository.authorizePoint(actor, 'task', link.taskId, 'read')
          : { allowed: false };
        if (!decision.allowed) {
          return auditedRefusal(act, 'link_not_readable',
            fail('link_not_readable', 'A linked target does not exist or is not readable.', { field: 'content' }));
        }
        const taskRow = await pool.query('SELECT archived_at FROM tasks WHERE id = $1', [link.taskId]);
        if (!taskRow.rows[0] || taskRow.rows[0].archived_at !== null) {
          return auditedRefusal(act, 'link_not_readable',
            fail('link_not_readable', 'A linked target does not exist or is not readable.', { field: 'content' }));
        }
        const streamRow = await pool.query(
          'SELECT id FROM task_stream_entries WHERE id = $1 AND task_id = $2 AND redacted_at IS NULL',
          [link.streamEntryId, link.taskId],
        );
        if (!streamRow.rows[0]) {
          return auditedRefusal(act, 'link_revision_invalid',
            fail('link_revision_invalid', 'A linked task stream entry does not exist on that task.', { field: 'content' }));
        }
      }
    }
  }

  // ── 4. THE OUTBOUND BODY, BOUNDED BEFORE ANYTHING IS SIGNED ──
  const payload: Record<string, unknown> = { protocol_version: KNOWLEDGE_WRITE_PROTOCOL_VERSION };
  if (request.op === 'propose' && request.kind === 'document') {
    payload.kind = 'document';
    payload.action = request.action;
    payload.ref = request.ref.ref;
    payload.compartment = request.ref.compartment;
    if (request.nonce !== null) payload.nonce = request.nonce;
  } else if (request.op === 'propose') {
    payload.title = request.title;
    payload.content = request.content;
    payload.note_type = request.noteType;
    payload.tags = request.tags;
    // A named target goes as named, with or without revisionOf: the source
    // resolves it and compares it with the stored compartment (N14 after
    // resolution). Otherwise an update targets the revision's own compartment.
    const namedTarget = request.target !== null
      && (request.target.kind === 'shared'
        || request.target.kind === 'public'
        || request.target.kind === 'project'
        || request.target.kind === 'group');
    payload.target = request.revisionOf !== null && !namedTarget
      ? { kind: 'compartment', id: request.revisionOf.compartment }
      : (request.target ?? { kind: 'default' });
    // Basis items are UNSEALED here and the source is told only what C.2
    // allows: a ref of ITS OWN, or for any other source (the board included)
    // just which source and compartment — never another source's ref.
    payload.basis = request.basis.map((item) => (item.sourceId === row!.id
      ? { ref: item.ref, compartment: item.compartment }
      : { source: item.sourceId, compartment: item.compartment }));
    if (request.revisionOf !== null) payload.revision_of = { ref: request.revisionOf.ref, compartment: request.revisionOf.compartment };
    payload.expected_revision = request.expectedRevision;
    if (request.retire) payload.retire = true;
    if (request.nonce !== null) payload.nonce = request.nonce;
    if (wireLinks.length > 0) payload.links = wireLinks;
  } else if (request.op === 'preview') {
    payload.proposal_id = request.proposalId;
    if (effectiveKind === 'document') payload.kind = 'document';
  } else {
    payload.proposal_id = request.proposalId;
    payload.preview_digest = request.previewDigest;
    payload.expected_revision = request.expectedRevision;
    if (effectiveKind === 'document') payload.kind = 'document';
  }
  if (Buffer.byteLength(JSON.stringify(payload), 'utf8') + KNOWLEDGE_WRITE_ASSERTION_RESERVE_BYTES > maxRequestBytes) {
    return auditedRefusal(act, 'content_invalid',
      fail('content_invalid', `the serialized write request exceeds ${maxRequestBytes} bytes (C.16)`, { field: 'content' }));
  }

  // The channel credential is resolved before the intent row: a source the
  // core cannot authenticate itself to is never dialed (§4.2).
  const credential = resolveChannelCredential(row.knowledge_core_credential_ref);
  if (!credential || !row.knowledge_write_endpoint) {
    return auditedRefusal(act, 'source_unavailable', fail('source_unavailable', 'The knowledge source could not be reached.'));
  }
  const channel = channelAuthDialOptions(credential);

  // ── 5. SIGN (C.3) — the write signer, one fresh jti for this act ──
  const signed = await signKnowledgeWriteAssertion({
    armEvaluation: evaluation,
    issuer: options.issuer,
    callerGroupIds: options.callerGroupIds ?? [],
    ...(effectiveKind === 'document' ? { knd: 'document' as const } : {}),
    ...(isReviewRelease ? { rel: true } : {}),
  });

  const markerExtra: Partial<KnowledgeWriteAuditRow> = effectiveKind === 'document'
    ? { refSha256: documentProposalMarkerFor(documentAction ?? 'create') }
    : {};

  // ── 6. THE INTENT ROW — FAIL CLOSED: no row, no dial (C.15) ──
  try {
    await recordKnowledgeWriteAudit(req, {
      auditRef: act.auditRef, phase: 'intent', op, outcome: 'dialing',
      accountPrincipalId: act.accountPrincipalId, sourceId: row.id, proposalId: act.proposalId,
      assertionJti: signed.jti, taskId: act.context?.taskId ?? null, projectId: act.context?.projectId ?? null,
      ...markerExtra,
    });
  } catch (e) {
    const errorId = logCaughtFailure('record knowledge write intent', e instanceof KnowledgeWriteAuditError ? e.cause : e);
    return fail('unavailable', 'The knowledge write could not be recorded, so it was not sent. Nothing was written.', { errorId });
  }

  // ── 7. DIAL ──
  const dialed = await dialKnowledgeSource({
    url: knowledgeWriteVerbUrl(row.knowledge_write_endpoint, op),
    method: 'POST',
    body: JSON.stringify({ ...payload, assertion: signed.token }),
    headers: { 'content-type': 'application/json', ...(channel.headers ?? {}) },
    allowedNetworks: row.knowledge_allowed_networks ?? [],
    ...(channel.clientCertificate ? { clientCertificate: channel.clientCertificate } : {}),
    maxResponseBytes: KNOWLEDGE_WRITE_MAX_RESPONSE_BYTES,
    timeoutMs: KNOWLEDGE_WRITE_TIMEOUT_MS,
    readBodyOn429: true,
    // D1-d (E500): the row's trust, the default store or exactly its pinned certificate.
    trust: dialTrustFor(row),
  });

  const jtiExtra = { assertionJti: signed.jti, ...markerExtra };
  if (!dialed.ok) {
    if (dialed.failure === 'rate-limited') {
      return auditedRefusal(act, 'daily_cap', {
        ok: false, status: KNOWLEDGE_WRITE_SOURCE_REFUSALS.daily_cap, code: 'daily_cap',
        message: `The knowledge source refused the ${op}: daily_cap.`, fromSource: true,
      }, jtiExtra);
    }
    const code = dialed.failure === 'timedOut' ? 'source_timed_out' : 'source_unavailable';
    return auditedRefusal(act, code, fail(code, 'The knowledge source could not be reached.'), jtiExtra);
  }

  // A 429 with an empty body (legacy note fixture) maps to `daily_cap` as before.
  if (dialed.status === 429 && dialed.body.trim() === '') {
    return auditedRefusal(act, 'daily_cap', {
      ok: false, status: KNOWLEDGE_WRITE_SOURCE_REFUSALS.daily_cap, code: 'daily_cap',
      message: `The knowledge source refused the ${op}: daily_cap.`, fromSource: true,
    }, jtiExtra);
  }

  // ── 8. FIELD-COMPLETE VALIDATION ──
  let answer: Record<string, unknown> | null = null;
  try {
    const parsed = JSON.parse(dialed.body) as unknown;
    answer = isPlainObject(parsed) ? parsed : null;
  } catch {
    answer = null;
  }
  const protocolError = (): Promise<KnowledgeWriteOutcome> => auditedRefusal(act, 'source_protocol_error',
    fail('source_protocol_error', 'The knowledge source answered outside the write contract.'), jtiExtra);
  if (!answer) return protocolError();

  if (dialed.status < 200 || dialed.status >= 300) {
    // C.11: the source's refusal passes through iff it is the one shape, a
    // code from the closed set, and that code's own status.
    const code = answer.status === 'refused' && answer.protocol_version === KNOWLEDGE_WRITE_PROTOCOL_VERSION
      && typeof answer.code === 'string' ? answer.code : null;
    if (code === null || KNOWLEDGE_WRITE_SOURCE_REFUSALS[code] === undefined || KNOWLEDGE_WRITE_SOURCE_REFUSALS[code] !== dialed.status) {
      return protocolError();
    }
    // C.8 step 6: `commit_unverified` is answered "with the ref, never a
    // silent success". The core seals it, so the caller can read the flagged
    // revision back without the raw ref ever leaving the core.
    let handle: string | undefined;
    let flagged: Partial<KnowledgeWriteAuditRow> = {};
    if (code === 'commit_unverified' && typeof answer.ref === 'string' && answer.ref.length >= 1 && answer.ref.length <= 2048
      && validCompartment(answer.compartment, null)) {
      const compartment = (answer.compartment as { id: string }).id;
      handle = sealCommitted(row, compartment, answer.ref);
      flagged = { compartment, refSha256: refSha256(answer.ref) };
    }
    return auditedRefusal(act, code, {
      ok: false,
      status: dialed.status,
      code,
      message: `The knowledge source refused the ${op}: ${code}.`,
      fromSource: true,
      ...(handle ? { handle } : {}),
    }, { ...jtiExtra, ...flagged });
  }

  if (op === 'commit') {
    if (effectiveKind === 'document') {
      if (!validDocumentCommitAnswer(answer)) return protocolError();
      const compartment = answer.compartment as { id: string; label?: string };
      const handle = sealCommitted(row, compartment.id, answer.ref as string);
      const derivedHandle = typeof answer.derived_ref === 'string'
        ? sealCommitted(row, compartment.id, answer.derived_ref)
        : undefined;
      // Stable note id design v2 (slice N1): an id beside each released handle, for the acting principal only.
      const reader = knowledgeNoteIdReader(act.req);
      await outcomeRow(act, 'committed', {
        ...jtiExtra,
        contentSha256: answer.sha256 as string,
        compartment: compartment.id,
        refSha256: refSha256(answer.ref as string),
      });
      const resultBody: Record<string, unknown> = {
        protocol_version: answer.protocol_version,
        status: answer.status,
        handle,
        ...knowledgeNoteIdField('noteId', reader, row.id, answer.ref as string),
        compartment: answer.compartment,
        sha256: answer.sha256,
        ...(answer.committed_at !== undefined ? { committed_at: answer.committed_at } : {}),
        ...(answer.byte_length !== undefined ? { byte_length: answer.byte_length } : {}),
        ...(answer.media_type !== undefined ? { media_type: answer.media_type } : {}),
        ...(answer.digestion !== undefined ? { digestion: answer.digestion } : {}),
        ...(answer.digestion_state !== undefined ? { digestion_state: answer.digestion_state } : {}),
        ...(answer.digestion_status !== undefined ? { digestion_status: answer.digestion_status } : {}),
        ...(answer.action !== undefined ? { action: answer.action } : {}),
        ...(derivedHandle !== undefined ? { derivedHandle, ...knowledgeNoteIdField('derivedNoteId', reader, row.id, answer.derived_ref as string) } : {}),
      };
      return {
        ok: true,
        status: 200,
        body: {
          source: row.id,
          auditRef: act.auditRef,
          result: resultBody,
        },
      };
    }

    if (!validCommitAnswer(answer)) return protocolError();
    const compartment = answer.compartment as { id: string; label?: string };
    const handle = sealCommitted(row, compartment.id, answer.ref as string);
    await outcomeRow(act, 'committed', {
      ...jtiExtra, contentSha256: answer.sha256 as string, compartment: compartment.id, refSha256: refSha256(answer.ref as string),
    });
    return {
      ok: true,
      status: 200,
      body: {
        source: row.id,
        auditRef: act.auditRef,
        // The source's commit answer with ONE substitution, C.8 step 9: the raw
        // ref is SEALED into a handle. Every other field is the source's own.
        result: {
          protocol_version: answer.protocol_version,
          status: answer.status,
          handle,
          // Stable note id design v2 (slice N1): beside the handle, for the acting principal only.
          ...knowledgeNoteIdField('noteId', knowledgeNoteIdReader(act.req), row.id, answer.ref as string),
          compartment: answer.compartment,
          sha256: answer.sha256,
          committed_at: answer.committed_at,
        },
      },
    };
  }

  if (effectiveKind === 'document') {
    const expectedDoc = request.op === 'propose' ? {} : { proposalId: (request as PreviewRequest).proposalId };
    if (!validDocumentProposalAnswer(answer, expectedDoc)) return protocolError();
    const resolvedDoc = extractResolvedTarget(answer);
    if (!resolvedDoc) return protocolError();
    if (request.op === 'propose') {
      if (!matchesRequestedTarget(request, act, resolvedDoc)) return protocolError();
      if (!(await projectWriteTargetAdmitted(req, row.id, evaluation, act, resolvedDoc))) {
        return auditedRefusal(act, 'refused_arms', fail('refused', UNIFORM_MESSAGE), jtiExtra);
      }
      const postDialDocRefusal = await enforceLiveTargetWriteTier(
        act,
        row.id,
        resolvedDoc,
        {
          ...jtiExtra,
          refSha256: documentProposalMarkerFor(documentAction ?? 'create'),
        },
        { skipCompartmentGrantForReviewRelease: isReviewRelease },
      );
      if (postDialDocRefusal) return postDialDocRefusal;
      await recordKnowledgeProposalTarget({
        proposalId: answer.proposal_id as string,
        sourceId: row.id,
        actingPrincipalId: req.principal!.id,
        resolvedKind: resolvedDoc.kind,
        resolvedStableId: resolvedDoc.stableId,
      });
    } else if (resolvedDoc.kind !== binding!.resolvedKind || resolvedDoc.stableId !== binding!.resolvedStableId) {
      return protocolError();
    }
    act.proposalId = answer.proposal_id as string;
    if (consumedReviewReleaseTokenId && request.op === 'propose') {
      await pool.query(
        'UPDATE step_up_tokens SET target_id = $1 WHERE id = $2 AND principal_id = $3',
        [act.proposalId, consumedReviewReleaseTokenId, req.principal!.id],
      );
    }
    const sha = (answer.sha256 ?? answer.content_sha256) as string | undefined;
    await outcomeRow(act, 'proposed', {
      ...jtiExtra,
      proposalId: answer.proposal_id as string,
      ...(sha ? { contentSha256: sha } : {}),
      compartment: ((answer.target as Record<string, unknown>).compartment as { id: string }).id,
      refSha256: documentProposalMarkerFor(documentAction ?? 'create'),
    });
    return { ok: true, status: 200, body: { source: row.id, auditRef: act.auditRef, result: sanitizeDocumentProposalAnswer(answer) } };
  }

  const expected = request.op === 'propose' && request.kind !== 'document'
    ? { expectedRevision: request.expectedRevision }
    : { proposalId: (request as PreviewRequest).proposalId };
  if (!validProposalAnswer(answer, expected)) return protocolError();
  const resolved = extractResolvedTarget(answer);
  if (!resolved) return protocolError();
  if (request.op === 'propose') {
    if (!matchesRequestedTarget(request, act, resolved)) return protocolError();
    if (!(await projectWriteTargetAdmitted(req, row.id, evaluation, act, resolved))) {
      return auditedRefusal(act, 'refused_arms', fail('refused', UNIFORM_MESSAGE), jtiExtra);
    }
    const postDialRefusal = await enforceLiveTargetWriteTier(act, row.id, resolved, jtiExtra);
    if (postDialRefusal) return postDialRefusal;
    await recordKnowledgeProposalTarget({
      proposalId: answer.proposal_id as string,
      sourceId: row.id,
      actingPrincipalId: req.principal!.id,
      resolvedKind: resolved.kind,
      resolvedStableId: resolved.stableId,
    });
  } else if (resolved.kind !== binding!.resolvedKind || resolved.stableId !== binding!.resolvedStableId) {
    return protocolError();
  }
  act.proposalId = answer.proposal_id as string;
  await outcomeRow(act, 'proposed', {
    ...jtiExtra,
    proposalId: answer.proposal_id as string,
    contentSha256: answer.content_sha256 as string,
    compartment: ((answer.target as Record<string, unknown>).compartment as { id: string }).id,
  });
  // The source's answer, UNCHANGED: the exact bytes it will write and the
  // audience it resolved. Relayed, never stored.
  return { ok: true, status: 200, body: { source: row.id, auditRef: act.auditRef, result: answer } };
}

/**
 * Run one write verb through the door. Every return is an outcome; an
 * unexpected failure (a missing keyset, a database outage outside the audit
 * seam) throws and becomes the route's generic 500 with an error id.
 */
export async function executeKnowledgeWrite(
  req: AuthRequest, op: KnowledgeWriteOp, body: unknown, options: KnowledgeWriteOptions,
): Promise<KnowledgeWriteOutcome> {
  // Check scope before parsing when the kind is known from the verb or body,
  // so an unauthorized caller receives 403 FORBIDDEN rather than 400.
  const rawObj = typeof body === 'object' && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
  if (op === 'propose') {
    const preKind: KnowledgeWriteKind = rawObj?.kind === 'document' ? 'document' : 'note';
    const preScope = checkKindScope(req, preKind);
    if (preScope) return preScope;
  } else if (rawObj?.kind === 'document' || rawObj?.kind === 'note') {
    const preScope = checkKindScope(req, rawObj.kind);
    if (preScope) return preScope;
  }

  let request: WriteRequest;
  try {
    request = parseKnowledgeWriteRequest(op, body);
  } catch (e) {
    if (e instanceof KnowledgeWriteInputRefusal) {
      return { ok: false, status: KNOWLEDGE_WRITE_CORE_REFUSALS[e.code], code: e.code, message: e.message, ...(e.field ? { field: e.field } : {}) };
    }
    throw e;
  }
  const act: ActContext = {
    req, op, auditRef: newKnowledgeAuditRef(), sourceId: null, proposalId: null, context: null, accountPrincipalId: null,
  };
  try {
    return await executeKnowledgeWriteInner(req, op, request, options, act);
  } catch (e) {
    if (e instanceof KnowledgeWriteAuditError) {
      // FAIL CLOSED (C.15). An outcome row that cannot be written fails the
      // act: the caller is told the truth — the source may have acted — and a
      // retry of a commit reaches the source, which answers a committed
      // proposal with its stored commit (C.8 step 8).
      const errorId = logCaughtFailure('record knowledge write outcome', e.cause);
      return fail('unavailable', 'The knowledge write could not be recorded. The source may have acted; retry the same act to read its answer.', { errorId });
    }
    throw e;
  }
}

// ───────────────────── DD-5 §3.1, §12.1, §12.2: Streaming Document Propose ─────────────────────

interface ParsedDocumentProposeHeaders {
  declaredLength: number;
  declaredSha256: string;
  mediaType: DescriptorDocumentMediaType | DescriptorMediaMediaType;
  target:
    | { kind: 'default' } | { kind: 'personal' } | { kind: 'shared' } | { kind: 'public' }
    | { kind: 'project'; id: string } | { kind: 'group'; id: string } | { kind: 'compartment'; id: string }
    | null;
  attachedTo: UnsealedAddress | null;
  originalFilename: string | null;
  source: string | null;
  taskId: string | null;
  nonce: string | null;
}

export type BinaryUploadClass = 'document' | 'media';

export function parseKnowledgeDocumentProposeHeaders(
  headers: Record<string, string | string[] | undefined>,
  uploadClass: BinaryUploadClass = 'document',
): ParsedDocumentProposeHeaders {
  const headerStr = (name: string): string | undefined => {
    const v = headers[name.toLowerCase()];
    return Array.isArray(v) ? v[0] : v;
  };

  const contentTypeRaw = headerStr('content-type');
  const contentType = typeof contentTypeRaw === 'string'
    ? contentTypeRaw.split(';')[0].trim().toLowerCase()
    : '';
  if (contentType !== 'application/octet-stream') {
    throw new KnowledgeWriteInputRefusal(
      'media_type_unsupported',
      "'Content-Type' must be application/octet-stream",
      'Content-Type',
    );
  }

  const contentLengthRaw = headerStr('content-length');
  if (typeof contentLengthRaw !== 'string' || !/^[0-9]+$/.test(contentLengthRaw.trim())) {
    invalid('Content-Length', "'Content-Length' is required and must be a positive integer byte length");
  }
  const declaredLength = Number(contentLengthRaw!.trim());
  if (!Number.isSafeInteger(declaredLength) || declaredLength < 1) {
    invalid('Content-Length', "'Content-Length' must be at least 1 byte");
  }
  const hardMaxBytes = uploadClass === 'media' ? DESCRIPTOR_MEDIA_MAX_BYTES : DESCRIPTOR_DOCUMENT_MAX_BYTES;
  if (declaredLength > hardMaxBytes) {
    throw new KnowledgeWriteInputRefusal(
      'too_large',
      `'Content-Length' exceeds the ${hardMaxBytes}-byte ${uploadClass === 'media' ? 'large media' : 'document'} ceiling`,
      'Content-Length',
    );
  }

  const shaRaw = headerStr('x-rh-document-sha256');
  if (typeof shaRaw !== 'string' || !SHA256_PATTERN.test(shaRaw)) {
    invalid('X-RH-Document-Sha256', "'X-RH-Document-Sha256' must be a 64-character lowercase hex SHA-256 digest");
  }
  const declaredSha256 = shaRaw as string;

  const metaHeader = headerStr('x-rh-document-meta');
  if (typeof metaHeader !== 'string' || metaHeader.length < 1 || metaHeader.length > 5464 || !/^[A-Za-z0-9_-]+$/.test(metaHeader)) {
    invalid('X-RH-Document-Meta', "'X-RH-Document-Meta' must be a base64url-encoded JSON object of at most 4096 bytes");
  }
  const metaBytes = Buffer.from(metaHeader, 'base64url');
  if (metaBytes.length < 1 || metaBytes.length > KNOWLEDGE_DOCUMENT_META_MAX_BYTES) {
    invalid('X-RH-Document-Meta', `'X-RH-Document-Meta' decoded length must be 1..${KNOWLEDGE_DOCUMENT_META_MAX_BYTES} bytes`);
  }
  let meta: Record<string, unknown>;
  try {
    const parsed = JSON.parse(metaBytes.toString('utf8')) as unknown;
    if (!isPlainObject(parsed)) throw new Error('not an object');
    meta = parsed;
  } catch {
    invalid('X-RH-Document-Meta', "'X-RH-Document-Meta' must decode to a valid JSON object");
  }

  checkKeys(meta!, DOCUMENT_META_KEYS);

  const mediaType = meta!.media_type;
  if (typeof mediaType !== 'string' || mediaType.length < 1) {
    invalid('media_type', "'media_type' is required in X-RH-Document-Meta");
  }
  const allowedMedia = uploadClass === 'media'
    ? (DESCRIPTOR_MEDIA_MEDIA_TYPES as readonly string[])
    : (DESCRIPTOR_DOCUMENT_MEDIA_TYPES as readonly string[]);
  if (!allowedMedia.includes(mediaType as string)) {
    throw new KnowledgeWriteInputRefusal(
      'media_type_unsupported',
      `'media_type' "${String(mediaType).slice(0, 64)}" is not supported`,
      'media_type',
    );
  }

  let originalFilename: string | null = null;
  if (meta!.original_filename !== undefined && meta!.original_filename !== null) {
    if (typeof meta!.original_filename !== 'string'
      || meta!.original_filename.length < 1
      || Buffer.byteLength(meta!.original_filename, 'utf8') > KNOWLEDGE_DOCUMENT_FILENAME_MAX_BYTES
      || CONTROL_CHARACTERS.test(meta!.original_filename)
      || LONE_SURROGATE.test(meta!.original_filename)
      || meta!.original_filename.includes('/')
      || meta!.original_filename.includes('\\')) {
      invalid('original_filename', `'original_filename' must be 1..${KNOWLEDGE_DOCUMENT_FILENAME_MAX_BYTES} UTF-8 bytes without path separators or control characters`);
    }
    originalFilename = meta!.original_filename;
  }

  const attachedTo = meta!.attached_to === undefined || meta!.attached_to === null
    ? null
    : unsealAddress(meta!.attached_to, 'attached_to');

  let target: ParsedDocumentProposeHeaders['target'] = null;
  if (meta!.target !== undefined && meta!.target !== null) {
    const rawTarget = meta!.target;
    if (rawTarget === 'default' || rawTarget === 'personal' || rawTarget === 'shared' || rawTarget === 'public') {
      target = { kind: rawTarget };
    } else if (isPlainObject(rawTarget) && Object.keys(rawTarget).length === 1
      && typeof rawTarget.projectId === 'string' && OPAQUE_COMPARTMENT_PATTERN.test(rawTarget.projectId)) {
      target = { kind: 'project', id: rawTarget.projectId };
    } else if (isPlainObject(rawTarget) && Object.keys(rawTarget).length === 1
      && typeof rawTarget.groupId === 'string' && OPAQUE_COMPARTMENT_PATTERN.test(rawTarget.groupId)) {
      target = { kind: 'group', id: rawTarget.groupId };
    } else if (isPlainObject(rawTarget) && Object.keys(rawTarget).length === 1
      && typeof rawTarget.compartmentId === 'string' && OPAQUE_COMPARTMENT_PATTERN.test(rawTarget.compartmentId)) {
      target = { kind: 'compartment', id: rawTarget.compartmentId };
    } else if (isPlainObject(rawTarget) && (rawTarget.kind === 'default' || rawTarget.kind === 'personal' || rawTarget.kind === 'shared' || rawTarget.kind === 'public') && Object.keys(rawTarget).length === 1) {
      target = { kind: rawTarget.kind };
    } else if (isPlainObject(rawTarget) && (rawTarget.kind === 'project' || rawTarget.kind === 'group' || rawTarget.kind === 'compartment') && Object.keys(rawTarget).length === 2
      && typeof rawTarget.id === 'string' && OPAQUE_COMPARTMENT_PATTERN.test(rawTarget.id)) {
      target = { kind: rawTarget.kind, id: rawTarget.id };
    } else {
      invalid('target', "'target' must be \"default\", \"personal\", \"shared\", \"public\", {projectId: <project UUID>}, {groupId: <group UUID>} or {compartmentId: <opaque id>}");
    }
  }

  if (attachedTo !== null && target !== null && !(target.kind === 'compartment' && target.id === attachedTo.compartment)) {
    throw new KnowledgeWriteInputRefusal(
      'target_mismatch',
      "with 'attached_to', 'target' must be absent or match the parent note's compartment",
      'target',
    );
  }

  let nonce: string | null = null;
  if (meta!.nonce !== undefined && meta!.nonce !== null) {
    if (typeof meta!.nonce !== 'string' || !NONCE_PATTERN.test(meta!.nonce)) {
      invalid('nonce', `'nonce' must be 1..${KNOWLEDGE_NOTE_MAX_NONCE_CHARS} printable ASCII characters (0x21..0x7e)`);
    }
    nonce = meta!.nonce;
  }

  return {
    declaredLength,
    declaredSha256,
    mediaType: mediaType as DescriptorDocumentMediaType | DescriptorMediaMediaType,
    target,
    attachedTo,
    originalFilename,
    source: optionalUuid(meta!.source, 'source'),
    taskId: optionalUuid(meta!.taskId, 'taskId'),
    nonce,
  };
}

function drainFailedRequestStream(req: AuthRequest): void {
  if (typeof (req as { resume?: () => void }).resume === 'function') {
    req.on?.('error', () => undefined);
    (req as { resume: () => void }).resume();
  }
}

async function executeKnowledgeDocumentProposeStreamInner(
  req: AuthRequest,
  parsed: ParsedDocumentProposeHeaders,
  options: KnowledgeWriteOptions,
  act: ActContext,
  uploadClass: BinaryUploadClass = 'document',
): Promise<KnowledgeWriteOutcome> {
  // ── 1. TASK CONTEXT (C.3) ──
  const task = await resolveTaskContext(req, parsed.taskId);
  if (!task.ok) {
    act.sourceId = parsed.source;
    drainFailedRequestStream(req);
    return auditedRefusal(act, task.reason, task.refusal, {
      contentSha256: parsed.declaredSha256,
      refSha256: DOCUMENT_PROPOSAL_CREATE_MARKER,
    });
  }
  act.context = task.context;

  if (
    act.context !== null
    && parsed.attachedTo === null
    && parsed.target !== null
    && parsed.target.kind !== 'default'
    && parsed.target.kind !== 'shared'
    && parsed.target.kind !== 'public'
    && !(parsed.target.kind === 'project' && parsed.target.id === act.context.projectId)
  ) {
    act.sourceId = parsed.source;
    drainFailedRequestStream(req);
    return auditedRefusal(
      act,
      'target_mismatch',
      fail('target_mismatch', "with 'taskId', 'target' must be absent, 'default', or the Task's Project", { field: 'target' }),
      { contentSha256: parsed.declaredSha256, refSha256: DOCUMENT_PROPOSAL_CREATE_MARKER },
    );
  }

  // ── 2. SOURCE + DOCUMENT WRITE ARM SET (C.12, DD-5 §12.1) ──
  const allowProjectCoverage = parsed.target?.kind === 'project'
    || (
      (parsed.target === null || parsed.target.kind === 'default')
      && act.context !== null
      && parsed.attachedTo === null
    );
  let row: WriteSourceRow | null = null;
  let evaluation: KnowledgeWriteArmEvaluation | null = null;
  if (parsed.source !== null) {
    act.sourceId = parsed.source;
    row = await readSourceRow(parsed.source);
    if (!row) {
      drainFailedRequestStream(req);
      return auditedRefusal(act, 'refused_unknown_source', fail('refused', UNIFORM_MESSAGE), {
        contentSha256: parsed.declaredSha256,
        refSha256: DOCUMENT_PROPOSAL_CREATE_MARKER,
      });
    }
    const armed = await evaluateKnowledgeWriteArms(req, row, 'propose', act.context, 'document', { allowProjectCoverage });
    if (armed === 'arms') {
      drainFailedRequestStream(req);
      return auditedRefusal(act, 'refused_arms', fail('refused', UNIFORM_MESSAGE), {
        contentSha256: parsed.declaredSha256,
        refSha256: DOCUMENT_PROPOSAL_CREATE_MARKER,
      });
    }
    if (armed === 'not_write_capable') {
      drainFailedRequestStream(req);
      return auditedRefusal(
        act,
        'source_not_write_capable',
        fail('source_not_write_capable', 'This knowledge source accepts no document writes through the door: it has no owner-plane write endpoint or no declared document write block.'),
        { contentSha256: parsed.declaredSha256, refSha256: DOCUMENT_PROPOSAL_CREATE_MARKER },
      );
    }
    evaluation = armed;
  } else {
    const admitted: Array<{ row: WriteSourceRow; evaluation: KnowledgeWriteArmEvaluation }> = [];
    for (const candidate of await readWriteConfiguredRows()) {
      const armed = await evaluateKnowledgeWriteArms(req, candidate, 'propose', act.context, 'document', { allowProjectCoverage });
      if (typeof armed === 'object') admitted.push({ row: candidate, evaluation: armed });
    }
    if (admitted.length !== 1) {
      drainFailedRequestStream(req);
      return auditedRefusal(
        act,
        'source_required',
        fail('source_required', "Name the knowledge source to write to with 'source': the door could not choose exactly one document-write-capable source for you.", { field: 'source' }),
        { contentSha256: parsed.declaredSha256, refSha256: DOCUMENT_PROPOSAL_CREATE_MARKER },
      );
    }
    row = admitted[0].row;
    evaluation = admitted[0].evaluation;
    act.sourceId = row.id;
  }
  act.accountPrincipalId = evaluation.accountPrincipalId;

  // ── 3. DESCRIPTOR `document` / `media` BLOCK BOUNDS BEFORE DIALLING (DD-5 §12.1, ATT-B8 §9) ──
  const writeBlock = row.descriptor?.knowledgeSource?.write;
  const targetBlock = uploadClass === 'media' ? writeBlock?.media : writeBlock?.document;
  if (!targetBlock) {
    drainFailedRequestStream(req);
    return auditedRefusal(
      act,
      'source_not_write_capable',
      fail('source_not_write_capable', uploadClass === 'media' ? 'This knowledge source declares no large media write block.' : 'This knowledge source declares no document write block.'),
      { contentSha256: parsed.declaredSha256, refSha256: DOCUMENT_PROPOSAL_CREATE_MARKER },
    );
  }
  if (parsed.declaredLength > targetBlock.maxBytes) {
    drainFailedRequestStream(req);
    return auditedRefusal(
      act,
      'too_large',
      fail('too_large', `${uploadClass === 'media' ? 'media' : 'document'} byte length (${parsed.declaredLength}) exceeds the source descriptor maxBytes (${targetBlock.maxBytes})`, { field: 'Content-Length' }),
      { contentSha256: parsed.declaredSha256, refSha256: DOCUMENT_PROPOSAL_CREATE_MARKER },
    );
  }
  if (!(targetBlock.mediaTypes as readonly string[]).includes(parsed.mediaType)) {
    drainFailedRequestStream(req);
    return auditedRefusal(
      act,
      'media_type_unsupported',
      fail('media_type_unsupported', `media_type '${parsed.mediaType}' is not listed in the source descriptor's ${uploadClass === 'media' ? 'media' : 'document'}.mediaTypes`, { field: 'media_type' }),
      { contentSha256: parsed.declaredSha256, refSha256: DOCUMENT_PROPOSAL_CREATE_MARKER },
    );
  }

  // ── 4. `attached_to` SAME-SOURCE & READ CHECK (DD-5 §3.1) ──
  if (parsed.attachedTo !== null) {
    if (parsed.attachedTo.sourceId !== row.id) {
      drainFailedRequestStream(req);
      return auditedRefusal(
        act,
        'link_not_readable',
        fail('link_not_readable', 'A linked target does not exist or is not readable.', { field: 'attached_to' }),
        { contentSha256: parsed.declaredSha256, refSha256: DOCUMENT_PROPOSAL_CREATE_MARKER },
      );
    }
    const readArms = await evaluateKnowledgeArms(req, row);
    // S0a (card 029705b4): a sealed handle carries no placement, so a Project-only caller
    // cannot be shown to read the linked target from a matched Project: refused.
    if (!readArms || !narrowingAdmitsUnplacedRead(knowledgeProjectNarrowing(req, row.id, readArms))) {
      drainFailedRequestStream(req);
      return auditedRefusal(
        act,
        'link_not_readable',
        fail('link_not_readable', 'A linked target does not exist or is not readable.', { field: 'attached_to' }),
        { contentSha256: parsed.declaredSha256, refSha256: DOCUMENT_PROPOSAL_CREATE_MARKER },
      );
    }
  } else {
    let preflightTarget: { kind: KnowledgeResolvedTargetKind; stableId: string | null } | null = null;
    if (parsed.target?.kind === 'group') {
      preflightTarget = { kind: 'group', stableId: parsed.target.id };
    } else if (parsed.target?.kind === 'project') {
      preflightTarget = { kind: 'project', stableId: parsed.target.id };
    } else if (parsed.target?.kind === 'public') {
      preflightTarget = { kind: 'public', stableId: null };
    } else if (parsed.target?.kind === 'shared') {
      preflightTarget = { kind: 'base', stableId: null };
    } else if ((parsed.target === null || parsed.target.kind === 'default') && act.context !== null) {
      preflightTarget = { kind: 'project', stableId: act.context.projectId };
    }
    if (preflightTarget) {
      const preflightRefusal = await enforceLiveTargetWriteTier(act, row.id, preflightTarget, {
        contentSha256: parsed.declaredSha256,
        refSha256: DOCUMENT_PROPOSAL_CREATE_MARKER,
      });
      if (preflightRefusal) {
        drainFailedRequestStream(req);
        return preflightRefusal;
      }
    }
  }

  const credential = resolveChannelCredential(row.knowledge_core_credential_ref);
  if (!credential || !row.knowledge_write_endpoint) {
    drainFailedRequestStream(req);
    return auditedRefusal(
      act,
      'source_unavailable',
      fail('source_unavailable', 'The knowledge source could not be reached.'),
      { contentSha256: parsed.declaredSha256, refSha256: DOCUMENT_PROPOSAL_CREATE_MARKER },
    );
  }
  const channel = channelAuthDialOptions(credential);

  // ── 5. SIGN WRITE ASSERTION (`knd: 'document'`, `dsh`, `dln`) ──
  const signed = await signKnowledgeWriteAssertion({
    armEvaluation: evaluation,
    issuer: options.issuer,
    callerGroupIds: options.callerGroupIds ?? [],
    knd: 'document',
    dsh: parsed.declaredSha256,
    dln: parsed.declaredLength,
  });

  // ── 6. FAIL-CLOSED INTENT AUDIT ROW (no content bytes ever stored) ──
  try {
    await recordKnowledgeWriteAudit(req, {
      auditRef: act.auditRef,
      phase: 'intent',
      op: 'propose',
      outcome: 'dialing',
      accountPrincipalId: act.accountPrincipalId,
      sourceId: row.id,
      proposalId: null,
      assertionJti: signed.jti,
      contentSha256: parsed.declaredSha256,
      refSha256: DOCUMENT_PROPOSAL_CREATE_MARKER,
      taskId: act.context?.taskId ?? null,
      projectId: act.context?.projectId ?? null,
    });
  } catch (e) {
    drainFailedRequestStream(req);
    const errorId = logCaughtFailure('record knowledge document write intent', e instanceof KnowledgeWriteAuditError ? e.cause : e);
    return fail('unavailable', 'The knowledge write could not be recorded, so it was not sent. Nothing was written.', { errorId });
  }

  const resolvedTarget = parsed.attachedTo !== null
    ? { kind: 'compartment' as const, id: parsed.attachedTo.compartment }
    : (parsed.target ?? { kind: 'default' as const });

  const outboundMeta: Record<string, unknown> = {
    media_type: parsed.mediaType,
    target: resolvedTarget,
    ...(parsed.attachedTo !== null ? { attached_to: { ref: parsed.attachedTo.ref, compartment: parsed.attachedTo.compartment } } : {}),
    ...(parsed.originalFilename !== null ? { original_filename: parsed.originalFilename } : {}),
  };
  const outboundMetaHeader = Buffer.from(JSON.stringify(outboundMeta), 'utf8').toString('base64url');

  // ── 7. STREAM DIAL TO RELAYBRAIN (`PUT /knowledge/write/document/propose`) ──
  const dialed = await dialKnowledgeSourceStream({
    url: uploadClass === 'media'
      ? knowledgeMediaProposeUrl(row.knowledge_write_endpoint)
      : knowledgeDocumentProposeUrl(row.knowledge_write_endpoint),
    method: 'PUT',
    ...(uploadClass === 'media' ? { timeoutMs: 900_000 } : {}),
    stream: req,
    declaredLength: parsed.declaredLength,
    expectedSha256: parsed.declaredSha256,
    headers: {
      'content-type': 'application/octet-stream',
      'content-length': String(parsed.declaredLength),
      'x-rh-write-assertion': signed.token,
      'x-rh-document-sha256': parsed.declaredSha256,
      'x-rh-document-meta': outboundMetaHeader,
      ...(channel.headers ?? {}),
    },
    allowedNetworks: row.knowledge_allowed_networks ?? [],
    ...(channel.clientCertificate ? { clientCertificate: channel.clientCertificate } : {}),
    maxResponseBytes: KNOWLEDGE_WRITE_MAX_RESPONSE_BYTES,
    readBodyOn429: true,
    trust: dialTrustFor(row),
  });

  const jtiExtra: Partial<KnowledgeWriteAuditRow> = {
    assertionJti: signed.jti,
    contentSha256: parsed.declaredSha256,
    refSha256: DOCUMENT_PROPOSAL_CREATE_MARKER,
  };

  if (!dialed.ok) {
    if (dialed.failure === 'input') {
      if (dialed.reason === 'digest_mismatch') {
        return auditedRefusal(
          act,
          'digest_mismatch',
          fail('digest_mismatch', 'The streamed document bytes did not match X-RH-Document-Sha256.', { field: 'X-RH-Document-Sha256' }),
          jtiExtra,
        );
      }
      return auditedRefusal(
        act,
        'length_mismatch',
        fail('length_mismatch', 'The streamed document byte count did not match Content-Length.', { field: 'Content-Length' }),
        jtiExtra,
      );
    }
    if (dialed.failure === 'rate-limited') {
      return auditedRefusal(act, 'daily_cap', {
        ok: false, status: KNOWLEDGE_WRITE_SOURCE_REFUSALS.daily_cap, code: 'daily_cap',
        message: 'The knowledge source refused the propose: daily_cap.', fromSource: true,
      }, jtiExtra);
    }
    const code = dialed.failure === 'timedOut' ? 'source_timed_out' : 'source_unavailable';
    return auditedRefusal(act, code, fail(code, 'The knowledge source could not be reached.'), jtiExtra);
  }

  if (dialed.status === 429 && dialed.body.trim() === '') {
    return auditedRefusal(act, 'daily_cap', {
      ok: false, status: KNOWLEDGE_WRITE_SOURCE_REFUSALS.daily_cap, code: 'daily_cap',
      message: 'The knowledge source refused the propose: daily_cap.', fromSource: true,
    }, jtiExtra);
  }

  let answer: Record<string, unknown> | null = null;
  try {
    const parsedBody = JSON.parse(dialed.body) as unknown;
    answer = isPlainObject(parsedBody) ? parsedBody : null;
  } catch {
    answer = null;
  }
  const protocolError = (): Promise<KnowledgeWriteOutcome> => auditedRefusal(
    act,
    'source_protocol_error',
    fail('source_protocol_error', 'The knowledge source answered outside the write contract.'),
    jtiExtra,
  );
  if (!answer) return protocolError();

  if (dialed.status < 200 || dialed.status >= 300) {
    const code = answer.status === 'refused' && answer.protocol_version === KNOWLEDGE_WRITE_PROTOCOL_VERSION
      && typeof answer.code === 'string' ? answer.code : null;
    if (code === null || KNOWLEDGE_WRITE_SOURCE_REFUSALS[code] === undefined || KNOWLEDGE_WRITE_SOURCE_REFUSALS[code] !== dialed.status) {
      return protocolError();
    }
    return auditedRefusal(act, code, {
      ok: false,
      status: dialed.status,
      code,
      message: `The knowledge source refused the propose: ${code}.`,
      fromSource: true,
    }, jtiExtra);
  }

  if (!validDocumentProposalAnswer(answer, { sha256: parsed.declaredSha256, byteLength: parsed.declaredLength })) {
    return protocolError();
  }
  const resolvedStream = extractResolvedTarget(answer);
  if (!resolvedStream || !matchesRequestedDocumentTarget(parsed, act, resolvedStream)) {
    return protocolError();
  }
  if (!(await projectWriteTargetAdmitted(req, row.id, evaluation, act, resolvedStream))) {
    return auditedRefusal(act, 'refused_arms', fail('refused', UNIFORM_MESSAGE), {
      ...jtiExtra,
      contentSha256: parsed.declaredSha256,
      refSha256: DOCUMENT_PROPOSAL_CREATE_MARKER,
    });
  }
  const postDialStreamRefusal = await enforceLiveTargetWriteTier(act, row.id, resolvedStream, {
    ...jtiExtra,
    contentSha256: parsed.declaredSha256,
    refSha256: DOCUMENT_PROPOSAL_CREATE_MARKER,
  });
  if (postDialStreamRefusal) return postDialStreamRefusal;
  act.proposalId = answer.proposal_id as string;
  await recordKnowledgeProposalTarget({
    proposalId: answer.proposal_id as string,
    sourceId: row.id,
    actingPrincipalId: req.principal!.id,
    resolvedKind: resolvedStream.kind,
    resolvedStableId: resolvedStream.stableId,
  });
  await outcomeRow(act, 'proposed', {
    ...jtiExtra,
    proposalId: answer.proposal_id as string,
    compartment: ((answer.target as Record<string, unknown>).compartment as { id: string }).id,
  });
  return { ok: true, status: 200, body: { source: row.id, auditRef: act.auditRef, result: sanitizeDocumentProposalAnswer(answer) } };
}

/**
 * Stream a document proposal through the door (`PUT /knowledge-writes/documents/propose`).
 * Stores zero document bytes on disk or in PostgreSQL.
 */
async function executeKnowledgeBinaryProposeStream(
  req: AuthRequest,
  options: KnowledgeWriteOptions,
  uploadClass: BinaryUploadClass,
): Promise<KnowledgeWriteOutcome> {
  const scopeRefusal = checkKindScope(req, 'document');
  if (scopeRefusal) {
    drainFailedRequestStream(req);
    return scopeRefusal;
  }

  let parsed: ParsedDocumentProposeHeaders;
  try {
    parsed = parseKnowledgeDocumentProposeHeaders(req.headers, uploadClass);
  } catch (e) {
    drainFailedRequestStream(req);
    if (e instanceof KnowledgeWriteInputRefusal) {
      return {
        ok: false,
        status: KNOWLEDGE_WRITE_CORE_REFUSALS[e.code],
        code: e.code,
        message: e.message,
        ...(e.field ? { field: e.field } : {}),
      };
    }
    throw e;
  }

  const act: ActContext = {
    req,
    op: 'propose',
    auditRef: newKnowledgeAuditRef(),
    sourceId: null,
    proposalId: null,
    context: null,
    accountPrincipalId: null,
  };
  try {
    return await executeKnowledgeDocumentProposeStreamInner(req, parsed, options, act, uploadClass);
  } catch (e) {
    if (e instanceof KnowledgeWriteAuditError) {
      const errorId = logCaughtFailure('record knowledge document write outcome', e.cause);
      return fail('unavailable', 'The knowledge write could not be recorded. The source may have acted; retry the same act to read its answer.', { errorId });
    }
    throw e;
  }
}

export async function executeKnowledgeDocumentProposeStream(
  req: AuthRequest,
  options: KnowledgeWriteOptions,
): Promise<KnowledgeWriteOutcome> {
  return executeKnowledgeBinaryProposeStream(req, options, 'document');
}

export async function executeKnowledgeMediaProposeStream(
  req: AuthRequest,
  options: KnowledgeWriteOptions,
): Promise<KnowledgeWriteOutcome> {
  return executeKnowledgeBinaryProposeStream(req, options, 'media');
}
