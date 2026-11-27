/**
 * KnowledgeNoteEraseChangeTargets.ts — the `knowledge.note_erase` change
 * target (note erase design v1.4, ratified by owner ruling E794 with the
 * answers of E785 and E786: 1B, 2B, 3B, 4B, and an order lifetime of 7 days).
 *
 * WHAT IT IS. A request that ONE note in ONE native knowledge source be
 * physically erased. The note's owner Account decides it. The decision signs
 * an erasure ORDER with the knowledge assertion keyset; a person carries the
 * order to the source's host and runs it there, and the receipt (or a refusal
 * code) comes back to the request. The core itself erases nothing and never
 * dials the source for it: the apply's only write is the order and its audit.
 *
 * THE REQUEST names the source (the Service id) as targetId and the note by
 * the sha256 of its ref, or by a sealed handle the core unseals only to
 * compute that sha and then discards. A raw ref is refused. It stores
 * `requested = {erase: true, refSha256}` and never the handle.
 *
 * WHO FILES (E786 Q3 = B), two arms, the owner arm tried first:
 *   - the owner arm: the note's owner Account, or its own Connector or Agent
 *     (the chain-root Account is the owner), reading the source;
 *   - the administrator arm: a principal holding `services:admin` AND admin
 *     reach on THIS source (`authorizedIds(…, 'admin')`), never an Agent.
 * The owner is proven from the core's own write audit: a committed (or
 * `commit_unverified`) write of this ref sha on this source, every such row
 * naming ONE Account. Absent, not-yours and not-administered answer the same
 * 404.
 *
 * WHO DECIDES (E785 Q1 = B): tier `account`. The `deciderAccount` hook below
 * re-proves the owner from the write audit at decide time; nobody else
 * decides (not root, not an administrator, not the owner's Connectors or
 * Agents), on the owner's own STORED login session, with step-up and
 * `knowledge-contents:write`. The owner deciding its own (or its own
 * Connector's or Agent's) request is the design: `noteEraseOwnerLift` lifts
 * case (a) for the owner Account alone.
 */
import crypto from 'crypto';
import { pool } from '../db/connection';
import { auditService, type AuditActor } from './AuditService';
import { ApprovalError } from './ApprovalService';
import { authorizationRepository } from './AuthorizationRepository';
import type { AuthorizationActor } from './AuthorizationService';
import { defineChangeTarget } from '../utils/changeTargets';
import { scopesSatisfy } from '../utils/scopeMap';
import { KnowledgeHandleError, unsealKnowledgeHandle } from './KnowledgeHandleSealer';
import {
  ERASURE_ORDER_LIFETIME_SECONDS, KnowledgeAssertionError, signKnowledgeErasureOrder,
} from './KnowledgeAssertionSigner';
import type { KnowledgeErasureApplyContext } from './KnowledgeErasureApplyContext';
import {
  DOCUMENT_PROPOSAL_CREATE_MARKER, DOCUMENT_PROPOSAL_RELEASE_MARKER, DOCUMENT_PROPOSAL_RETIRE_MARKER,
} from './KnowledgeWriteAuditService';

export const NOTE_ERASE_TARGET = 'knowledge.note_erase' as const;
export const NOTE_ERASE_FIELDS = ['refSha256', 'handle'] as const;

/** The audit actions of the target (design section 4.3): ids, the ref sha and counts only. */
export const NOTE_ERASE_AUDIT = {
  request: 'knowledge.note.erasure.request',
  order: 'knowledge.note.erasure.order',
  receipt: 'knowledge.note.erasure.receipt',
} as const;

/** The step-up the receipt-back act consumes, bound to the approval id. */
export const NOTE_ERASE_RECEIPT_STEP_UP_ACTION = 'knowledge.note.erasure.receipt';

/** Design section 4.4 line 3 (E786 Q4 = B): the core's OWN constant, never the envelope's word. */
export const GOVERNOR_PROPOSAL_TITLES_RESIDUAL = 'governor_proposal_titles';
export const NOTE_ERASE_ADDITIONAL_RESIDUALS: readonly string[] = [GOVERNOR_PROPOSAL_TITLES_RESIDUAL];

/** The residual lines the request page shows before and after the run (design section 4.4), in order. */
export const NOTE_ERASE_RESIDUAL_LINES: readonly { key: string; text: string }[] = [
  { key: 'receipt_residuals', text: "The source's erasure receipt residuals: write-ahead log, database backups, freed blocks, planner statistics and a standby window, until the backup deadline." },
  { key: 'host_snapshots', text: "Machine-level snapshots and whole-machine backups of the source's host, until they expire." },
  { key: GOVERNOR_PROPOSAL_TITLES_RESIDUAL, text: "Every title this note had is still held in the source's write-proposal records. They are not erased." },
];

/**
 * The closed list of refusal codes a person may record on the request (design
 * sections 1.6 and 4.3): the executor's order verification codes, its run
 * refusals and its two run-level request checks, each EXACTLY as the executor
 * prints it in `{"ok": false, "refused": <code>}`. No free text. Recording one
 * changes no authority: it marks the order refused with that code.
 */
export const NOTE_ERASE_ORDER_VERIFICATION_CODES: readonly string[] = [
  'order unsigned', 'order type', 'order key unknown', 'order signature', 'order issuer', 'order audience',
  'order claims', 'order source mismatch', 'order not yet valid', 'order expired',
];
export const NOTE_ERASE_RUN_REFUSAL_CODES: readonly string[] = [
  'erasure needs a tombstoned head: retire the live note first', 'unknown reference', 'order ref_sha256 does not match ref',
  'order ref_sha256 does not match existing request', 'order request_id mismatch',
];
export const NOTE_ERASE_REFUSAL_CODES: readonly string[] = [...NOTE_ERASE_ORDER_VERIFICATION_CODES, ...NOTE_ERASE_RUN_REFUSAL_CODES];

/**
 * DD-7 (document door section 10): the erasure machinery serves two record
 * kinds, a note (`knowledge.note_erase`) and a document
 * (`knowledge.document_erase`, KnowledgeDocumentEraseChangeTargets.ts). The
 * signed order is the same token for both (its claims carry no kind); what
 * differs per kind is the owner proof's write-audit filter, the residual
 * lines, the receipt's required residual words, the closed refusal-code list
 * and the audit action names. Each kind registers its spec here; the receipt
 * route and the views read the spec of the approval's own stored target type.
 */
export type ErasureRecordKind = 'note' | 'document';
export interface ErasureKindSpec {
  target: string;
  kind: ErasureRecordKind;
  residualLines: readonly { key: string; text: string }[];
  additionalResiduals: readonly string[];
  refusalCodes: readonly string[];
  audit: { request: string; order: string; receipt: string };
}

const ERASURE_KIND_SPECS = new Map<string, ErasureKindSpec>();

export function registerErasureKindSpec(spec: ErasureKindSpec): void {
  ERASURE_KIND_SPECS.set(spec.target, spec);
}

/** The spec of an erasure target type, or null for any other target. */
export function erasureKindSpecFor(targetType: string | null | undefined): ErasureKindSpec | null {
  return typeof targetType === 'string' ? ERASURE_KIND_SPECS.get(targetType) ?? null : null;
}

/** Whether a target type is one of the registered erasure targets (note or document). */
export function isErasureTarget(targetType: string | null | undefined): boolean {
  return erasureKindSpecFor(targetType) !== null;
}

export const NOTE_ERASE_SPEC: ErasureKindSpec = Object.freeze({
  target: NOTE_ERASE_TARGET,
  kind: 'note' as const,
  residualLines: NOTE_ERASE_RESIDUAL_LINES,
  additionalResiduals: NOTE_ERASE_ADDITIONAL_RESIDUALS,
  refusalCodes: NOTE_ERASE_REFUSAL_CODES,
  audit: NOTE_ERASE_AUDIT,
});
registerErasureKindSpec(NOTE_ERASE_SPEC);

/**
 * DD-7: the write-audit marker a document act's INTENT row carries in
 * `ref_sha256` (KnowledgeWriteAuditService). A commit whose intent row holds
 * one of them committed a document; any other commit committed a note.
 */
export const DOCUMENT_INTENT_MARKERS: readonly string[] = [
  DOCUMENT_PROPOSAL_CREATE_MARKER, DOCUMENT_PROPOSAL_RETIRE_MARKER, DOCUMENT_PROPOSAL_RELEASE_MARKER,
];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256 = /^[0-9a-f]{64}$/;
const lower = (value: string): string => value.toLowerCase();

type Queryable = { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> };
type Subject = 'requester' | 'grantee' | 'decider' | 'editor' | 'target';

function refuse(status: number, code: string, message: string, subject: Subject, section: string, rule: string,
  detail: Record<string, unknown> = {}): ApprovalError {
  return new ApprovalError(status, code, message,
    { rule, subject, clause: `note erase design section ${section}`, kind: 'change', ...detail });
}

const parseJson = <T>(value: unknown, fallback: T): T => {
  if (value === null || value === undefined) return fallback;
  if (typeof value === 'string') { try { return JSON.parse(value) as T; } catch { return fallback; } }
  return value as T;
};

/** The one 404 every unreadable, unadministered, unowned or absent note answers with, byte for byte. */
function absentNote(): ApprovalError {
  return refuse(404, 'TARGET_NOT_FOUND', 'the knowledge note resolves to no note you may ask to erase', 'target', '1.4',
    'the note is a note of this source whose owner you are, or a note of a source you administer');
}

// ───────────────────────────── the owner proof ─────────────────────────────

export interface NoteEraseOwner {
  ownerAccountId: string;
  compartment: string | null;
  firstCommitAt: string;
}

/**
 * THE OWNER, from the core's own write audit (design section 1.4 step 3(b)):
 * the outcome rows of committed (or `commit_unverified`) commits of this ref
 * sha on this source. Every such row names ONE Account; none, a row naming no
 * Account, or two Accounts (a broken invariant: notes are edited by their
 * owner only) is no owner. Re-read every time: the filing check, the decider
 * hook and the lift hook all call this one function.
 */
export async function noteEraseOwnerAccount(q: Queryable, sourceId: unknown, refSha256: unknown,
  kind: ErasureRecordKind = 'note'): Promise<NoteEraseOwner | null> {
  if (typeof sourceId !== 'string' || !UUID.test(sourceId) || typeof refSha256 !== 'string' || !SHA256.test(refSha256)) return null;
  // DD-7: a commit is a DOCUMENT commit iff its intent row (same audit_ref)
  // carries a document marker. A note erase proves a note's owner from note
  // commits only and a document erase from document commits only, so neither
  // target reaches the other kind's records (nor the other kind's decider scope).
  const documentCommit = `EXISTS (
          SELECT 1 FROM knowledge_write_audit i
           WHERE i.audit_ref = o.audit_ref AND i.phase = 'intent' AND i.ref_sha256 = ANY($3::text[]))`;
  const rows = (await q.query(
    `SELECT o.account_principal_id::text AS account, o.compartment, o.occurred_at
       FROM knowledge_write_audit o
      WHERE o.source_id = $1 AND o.ref_sha256 = $2 AND o.op = 'commit' AND o.phase = 'outcome'
        AND o.outcome IN ('committed', 'commit_unverified')
        AND ${kind === 'document' ? documentCommit : `NOT ${documentCommit}`}
      ORDER BY o.occurred_at, o.id`,
    [lower(sourceId), refSha256, [...DOCUMENT_INTENT_MARKERS]])).rows;
  if (rows.length === 0) return null;
  const accounts = new Set(rows.map((row) => (row.account ? lower(String(row.account)) : '')));
  if (accounts.size !== 1 || accounts.has('')) return null;
  const first = rows[0];
  return {
    ownerAccountId: lower(String(first.account)),
    compartment: first.compartment ? String(first.compartment) : null,
    firstCommitAt: new Date(first.occurred_at).toISOString(),
  };
}

// ───────────────────────────── the source ─────────────────────────────

export interface SourceRow {
  id: string;
  retired_at: string | null;
  knowledge_query_endpoint: string | null;
  descriptor: { knowledgeSource?: { erasure?: { protocol_version?: number; kinds?: string[] } } } | null;
}

export async function sourceRow(q: Queryable, sourceId: string): Promise<SourceRow | null> {
  const row = (await q.query(
    `SELECT s.id::text AS id, s.retired_at, s.knowledge_query_endpoint, v.descriptor
       FROM services s
       LEFT JOIN service_descriptor_versions v ON v.service_id = s.id AND v.version = s.current_descriptor_version
      WHERE s.id = $1`,
    [sourceId])).rows[0] as SourceRow | undefined;
  if (!row || row.retired_at || !row.knowledge_query_endpoint) return null;
  return row;
}

/** Design section 6: the source's CURRENT descriptor declares native note erasure. */
export function declaresNoteErasure(descriptor: SourceRow['descriptor']): boolean {
  const erasure = descriptor?.knowledgeSource?.erasure;
  return Boolean(erasure && erasure.protocol_version === 1 && Array.isArray(erasure.kinds) && erasure.kinds.includes('note'));
}

/** Whether the filer is an Agent: an Agent never files on the administrator arm (E597(1): `*:admin` never reaches Agents). */
export async function filerIsAgent(q: Queryable, principalId: string): Promise<boolean> {
  if (!UUID.test(principalId)) return false;
  return (await q.query(`SELECT 1 FROM principals WHERE id = $1 AND kind = 'agent'`, [principalId])).rows.length > 0;
}

/**
 * THE ADMINISTRATOR ARM'S REACH (design section 2.1): the family admin scope
 * `services:admin` on the presenting authority, and admin reach on THIS
 * source — the object check `authorizedIds(…, 'admin')`, the call shape of the
 * decide path's object-action check. An administrator login session with no
 * delegation chain reaches every source; a Connector reaches it only through
 * an admin Grant on it.
 */
export async function administratorReachesSource(filer: AuthorizationActor, sourceId: string): Promise<boolean> {
  if (!scopesSatisfy(filer.scopes, 'services:admin' as never)) return false;
  return (await authorizationRepository.authorizedIds(filer, 'service', [sourceId], 'admin')).has(sourceId);
}

/** The owner arm's read reach: the family read scope and read on the source. */
export async function ownerReadsSource(filer: AuthorizationActor, sourceId: string): Promise<boolean> {
  if (!scopesSatisfy(filer.scopes, 'knowledge-contents:read' as never)) return false;
  return (await authorizationRepository.authorizedIds(filer, 'service', [sourceId], 'read')).has(sourceId);
}

// ───────────────────────────── one open request per note ─────────────────────────────

/**
 * Design section 1.4 step 3(c) and section 5: no other open request, and no
 * approved request whose order is unexpired and unrun (no receipt recorded),
 * for the same (source, ref sha). Once an order's `exp` has passed unrun, a new
 * request may be filed.
 */
export async function openNoteEraseRequest(q: Queryable, sourceId: string, refSha256: string): Promise<string | null> {
  const row = (await q.query(
    `SELECT id::text AS id FROM approvals
      WHERE kind = 'change' AND target_type = $1 AND target_id = $2
        AND change_spec->'requested'->>'refSha256' = $3
        AND (status = 'pending'
          OR (status = 'approved'
              AND NOT (COALESCE(applied_effect, '{}'::jsonb) ? 'receipt')
              AND COALESCE((applied_effect->'order'->>'exp')::bigint, 0) > EXTRACT(EPOCH FROM NOW())::bigint))
      ORDER BY requested_at LIMIT 1`,
    [NOTE_ERASE_TARGET, sourceId, refSha256])).rows[0];
  return row ? String(row.id) : null;
}

function noteErasePending(): ApprovalError {
  return refuse(409, 'NOTE_ERASE_PENDING',
    'an erasure request for this note is already open, or approved with an unexpired order that has not run',
    'requester', '1.4', 'one open request per note: pending, or approved with an unexpired, unrun order');
}

/**
 * One open request per note, INSIDE the filing transaction: a transaction-scoped
 * advisory lock on (source, ref sha), then the open-request check again. Two
 * concurrent filings on one note (by two different filers, whom the per-Account
 * pending key does not catch) are serialised here: the second sees the first.
 */
export async function lockNoteEraseFiling(client: Queryable, sourceId: unknown, refSha256: unknown): Promise<void> {
  const source = typeof sourceId === 'string' ? lower(sourceId) : '';
  const sha = typeof refSha256 === 'string' ? refSha256 : '';
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`${NOTE_ERASE_TARGET}:${source}:${sha}`]);
  if (await openNoteEraseRequest(client, source, sha)) throw noteErasePending();
}

// ───────────────────────────── FILE ─────────────────────────────

/** DD-7: an original document ref (`doc/<32 hex>`); its derived `.text` head is never an erasure target. */
const DOCUMENT_REF = /^doc\/[0-9a-f]{32}$/;
const DERIVED_DOCUMENT_REF = /^doc\/[0-9a-f]{32}\.text$/;

/**
 * The filing's change: exactly one of {refSha256} or {handle}; a raw ref is
 * refused. Returns the sha. Shared by the note and the document target
 * (DD-7): `target` and `noun` only word the refusals, and a document handle
 * must name an ORIGINAL document (`doc/<32 hex>`), never its derived text.
 */
export function refShaOfErasureChange(change: Record<string, unknown>, sourceId: string,
  target: string = NOTE_ERASE_TARGET, noun: ErasureRecordKind = 'note'): string {
  const NOUN = noun.toUpperCase();
  if (Object.prototype.hasOwnProperty.call(change, 'ref')) {
    throw refuse(422, 'RAW_REF_REFUSED', `a ${target} change never carries a raw ref: name the ${noun} by refSha256 or by its sealed handle`,
      'requester', '1.2', `the request names the ${noun} by ref sha256 or a sealed handle`, { field: 'ref' });
  }
  const unknown = Object.keys(change).filter((key) => !(NOTE_ERASE_FIELDS as readonly string[]).includes(key)).sort();
  if (unknown.length > 0) {
    throw refuse(422, 'INVALID_ACCESS_REQUEST', `a ${target} change carries refSha256 or handle only (got ${unknown.join(', ')})`,
      'requester', '1.2', `the ${target} spec is {refSha256} or {handle}`, { fields: unknown });
  }
  const hasSha = change.refSha256 !== undefined;
  const hasHandle = change.handle !== undefined;
  if (hasSha === hasHandle) {
    throw refuse(422, 'INVALID_ACCESS_REQUEST', `a ${target} change names exactly one of refSha256 or handle`,
      'requester', '1.2', `the ${target} spec is {refSha256} or {handle}`);
  }
  if (hasSha) {
    if (typeof change.refSha256 !== 'string' || !SHA256.test(change.refSha256)) {
      throw refuse(422, 'INVALID_ACCESS_REQUEST', `refSha256 is the sha256 of the ${noun} ref, 64 lower-case hex`, 'requester', '1.2',
        'refSha256 is 64 lower-case hex', { field: 'refSha256' });
    }
    return change.refSha256;
  }
  let payload;
  try {
    payload = unsealKnowledgeHandle(change.handle);
  } catch (e) {
    if (e instanceof KnowledgeHandleError) {
      throw refuse(422, 'INVALID_ACCESS_REQUEST', `the ${noun} handle does not unseal (${e.code})`, 'requester', '1.2',
        `a sealed ${noun} handle names the ${noun}`, { field: 'handle', handleCode: e.code });
    }
    throw e;
  }
  if (payload.v !== 2 || lower(String(payload.s)) !== sourceId) {
    throw refuse(422, `${NOUN}_HANDLE_SOURCE_MISMATCH`, `the ${noun} handle addresses another source than targetId`, 'requester', '1.2',
      "a handle is accepted only for the request's own source", { field: 'handle' });
  }
  // Review N3 (7caff884): the signed order carries no kind claim, so the kind is
  // decided HERE and in the owner proof. A note erase never names a document
  // (original or derived text), a document erase never names anything but an
  // original document; a refSha256 is held to its kind by the owner proof,
  // which reads only that kind's commits.
  if (noun === 'note' && (DOCUMENT_REF.test(String(payload.r)) || DERIVED_DOCUMENT_REF.test(String(payload.r)))) {
    throw refuse(422, 'NOTE_HANDLE_IS_DOCUMENT', 'the handle names a document: a document is erased through a knowledge.document_erase request',
      'requester', '1.2', 'a knowledge.note_erase request names a note', { field: 'handle' });
  }
  if (noun === 'document') {
    const raw = String(payload.r);
    if (DERIVED_DOCUMENT_REF.test(raw)) {
      throw refuse(422, 'DOCUMENT_HANDLE_DERIVED', "the handle names a document's derived text: erasure targets the original document, whose erasure erases its derived text too",
        'requester', '10', 'the request names an original document', { field: 'handle' });
    }
    if (!DOCUMENT_REF.test(raw)) {
      throw refuse(422, 'DOCUMENT_HANDLE_NOT_DOCUMENT', 'the handle names no document of this source', 'requester', '10',
        'the request names an original document', { field: 'handle' });
    }
  }
  // The handle carries the raw ref: it is used here to compute the sha and DISCARDED.
  return crypto.createHash('sha256').update(String(payload.r), 'utf8').digest('hex');
}

function noteRefShaOf(change: Record<string, unknown>, sourceId: string): string {
  return refShaOfErasureChange(change, sourceId, NOTE_ERASE_TARGET, 'note');
}

export async function resolveNoteEraseFiling(args: {
  input: any;
  change: Record<string, unknown>;
  ctx: { accountId: string; tier: 'root' | 'administrator' | 'user'; filer: AuthorizationActor; actor: AuditActor };
}): Promise<any> {
  const { input, change, ctx } = args;
  const rawTargetId = typeof input.targetId === 'string' ? input.targetId.trim() : '';
  if (!UUID.test(rawTargetId)) {
    throw refuse(422, 'INVALID_ACCESS_REQUEST', 'a knowledge.note_erase change names its knowledge source (the Service id) as targetId',
      'requester', '1.2', 'targetId is the knowledge source');
  }
  const sourceId = lower(rawTargetId);
  const refSha256 = noteRefShaOf(change, sourceId);
  const accountId = lower(String(ctx.accountId));
  const requesterId = lower(String(input.requesterPrincipalId ?? ''));

  // (a) a registered, live knowledge Service the filer reaches, and (b) the owner, from the write audit.
  const source = await sourceRow(pool, sourceId);
  if (!source) throw absentNote();
  const owner = await noteEraseOwnerAccount(pool, sourceId, refSha256);
  if (!owner) throw absentNote();
  // The owner arm first: the owner Account (or its own Connector or Agent) that reads the source.
  const ownerArm = owner.ownerAccountId === accountId && await ownerReadsSource(ctx.filer, sourceId);
  let administratorArm = false;
  if (!ownerArm) {
    // The administrator arm: never an Agent; services:admin and admin reach on THIS source.
    administratorArm = !(await filerIsAgent(pool, requesterId)) && await administratorReachesSource(ctx.filer, sourceId);
  }
  if (!ownerArm && !administratorArm) throw absentNote();
  if (!declaresNoteErasure(source.descriptor)) {
    throw refuse(422, 'unsupported_on_target', 'this knowledge source declares no native note erasure (descriptor knowledgeSource.erasure)',
      'target', '6', "the source's descriptor declares native note erasure");
  }
  // (c) one open request per note.
  const open = await openNoteEraseRequest(pool, sourceId, refSha256);
  if (open) throw noteErasePending();
  const filedBy = administratorArm ? 'administrator'
    : requesterId === accountId ? 'owner'
      : (await filerIsAgent(pool, requesterId)) ? 'owner_agent' : 'owner_connector';
  return {
    targetType: NOTE_ERASE_TARGET,
    targetId: sourceId,
    targetObjects: null,
    grantee: null,
    before: {
      sourceId, refSha256, ownerAccountId: owner.ownerAccountId, compartment: owner.compartment,
      firstCommitAt: owner.firstCommitAt, filingArm: administratorArm ? 'administrator' : 'owner',
    },
    requested: { erase: true, refSha256 },
    facts: { filedBy, residuals: NOTE_ERASE_RESIDUAL_LINES.map((line) => line.key), orderLifetimeSeconds: ERASURE_ORDER_LIFETIME_SECONDS },
    // The pending key: the owner is the Decision item's waiting Account (design section 2.4).
    objects: [{ objectId: `${sourceId}:${refSha256}`, ownerIds: [owner.ownerAccountId] }],
    scope: { projectIds: [], reportIds: [], groupIds: [] },
    lifetime: null,
    subject: `knowledge.note_erase of note ${refSha256.slice(0, 12)} on source ${sourceId}`,
  };
}

/** The filing's own audit row (design section 4.3), in the filing transaction: ids, the ref sha and the arm. */
export async function auditNoteEraseRequest(client: Queryable, input: {
  approvalId: string; targetId: string | null; before: Record<string, unknown>; facts: Record<string, unknown> | undefined; actor: AuditActor;
}): Promise<void> {
  await auditService.record({
    action: NOTE_ERASE_AUDIT.request, actor: input.actor, resourceType: 'knowledge_source', resourceId: input.targetId,
    metadata: {
      approvalId: input.approvalId, sourceId: input.targetId, refSha256: input.before.refSha256 ?? null,
      filingArm: input.before.filingArm ?? null, filedBy: input.facts?.filedBy ?? null,
    },
  }, client as any);
}

// ───────────────────────────── DECIDE ─────────────────────────────

/** The approval's source and ref sha, read from the row (never from the caller). */
async function approvalNote(q: Queryable, approvalId: string): Promise<{ sourceId: string | null; refSha256: string | null; spec: Record<string, any> }> {
  const row = (await q.query('SELECT target_id, change_spec FROM approvals WHERE id = $1', [approvalId])).rows[0];
  const spec = parseJson<Record<string, any>>(row?.change_spec, {});
  const refSha256 = spec.approved?.refSha256 ?? spec.requested?.refSha256 ?? null;
  return { sourceId: row?.target_id ? lower(String(row.target_id)) : null, refSha256: typeof refSha256 === 'string' ? refSha256 : null, spec };
}

/**
 * THE ONE DECIDER GUARD (design section 2.2): tier `account`'s hook. The one
 * Account the write audit names for (targetId, the approved ref sha), re-read
 * at decide time, never trusted from `change_spec.before`.
 */
export async function noteEraseDeciderAccount(q: Queryable, row: { id: string }): Promise<string | null> {
  const note = await approvalNote(q, String(row.id));
  const owner = await noteEraseOwnerAccount(q, note.sourceId, note.refSha256);
  return owner ? owner.ownerAccountId : null;
}

/**
 * THE LIFT (design section 3): case (a) — the requester's chain-root is the
 * decider — is lifted ONLY when the decider is the owner Account the write
 * audit names. Nothing else is lifted.
 */
export async function noteEraseOwnerLift(q: Queryable, targetId: string | null, approved: Record<string, any>, deciderId: string): Promise<boolean> {
  const owner = await noteEraseOwnerAccount(q, targetId, approved?.refSha256);
  return Boolean(owner) && owner!.ownerAccountId === lower(String(deciderId));
}

/** The stale re-check at decide (design section 1.4): the source is live and still declares erasure; the owner is unchanged. */
export async function noteEraseStaleReason(client: Queryable, row: any, spec: Record<string, any>): Promise<string | null> {
  const sourceId = row.target_id ? lower(String(row.target_id)) : '';
  const source = UUID.test(sourceId) ? await sourceRow(client, sourceId) : null;
  if (!source) return 'the knowledge source no longer exists or is retired';
  if (!declaresNoteErasure(source.descriptor)) return 'the knowledge source no longer declares native note erasure';
  const owner = await noteEraseOwnerAccount(client, sourceId, spec.requested?.refSha256);
  if (!owner || owner.ownerAccountId !== lower(String(spec.before?.ownerAccountId ?? ''))) return "the note's owner can no longer be proven unchanged";
  return null;
}

/**
 * THE APPLY, in the decide transaction (design section 1.4 step 6): sign the
 * order and record it. No dial, no read of the note, no delete. The returned
 * effect carries the order's ids and NOT the token: the shared decide path
 * writes the token into `applied_effect.order.signedOrder` only after its
 * ledger is built, so no event or audit row ever carries it. With the keyset
 * unset the decide is refused and nothing is written: there is never an
 * unsigned order.
 */
export async function applyNoteEraseTarget(
  client: Queryable, row: any, approved: Record<string, any>, input: any, actor: AuditActor,
  kindSpec: ErasureKindSpec = NOTE_ERASE_SPEC,
): Promise<{ after: Record<string, unknown>; effect: Record<string, unknown>; revertAt: string | null; signedOrder: string }> {
  const approvalId = lower(String(row.id));
  const sourceId = lower(String(row.target_id ?? ''));
  const refSha256 = String(approved.refSha256 ?? '');
  const issuer = input?.deciderRequest?.assertionIssuer;
  if (typeof issuer !== 'string' || issuer.length === 0) {
    throw refuse(503, 'KNOWLEDGE_ASSERTION_ISSUER_MISSING', 'the deciding session carries no assertion issuer, so no order can be signed; nothing was written',
      'decider', '1.6', 'the order carries the deployment issuer');
  }
  let signed;
  try {
    signed = await signKnowledgeErasureOrder({
      applyContext: input?.erasureApplyContext as KnowledgeErasureApplyContext, issuer, sourceId, refSha256,
    });
  } catch (e) {
    if (e instanceof KnowledgeAssertionError) {
      const keyset = e.code === 'KNOWLEDGE_ASSERTION_KEYSET_MISSING' || e.code === 'KNOWLEDGE_ASSERTION_KEYSET_INVALID';
      const kid = e.code === 'ERASURE_ORDER_KID_INVALID';
      throw refuse(keyset || kid ? 503 : 500, e.code, kid
        ? 'the active knowledge assertion key id is not 1-64 characters of letters, digits, dot, underscore or hyphen, so no erasure order can be signed; nothing was written'
        : keyset
          ? 'the knowledge assertion keyset is not configured, so no erasure order can be signed; nothing was written'
          : `the erasure order could not be signed (${e.code}); nothing was written`, 'decider', '1.6', 'there is never an unsigned order');
    }
    throw e;
  }
  const spec = parseJson<Record<string, any>>(row.change_spec, {});
  const order = {
    requestId: approvalId, sourceId, refSha256, kid: signed.kid, jti: signed.jti, iat: signed.claims.iat, exp: signed.claims.exp,
  };
  await auditService.record({
    action: kindSpec.audit.order, actor, resourceType: 'knowledge_source', resourceId: sourceId,
    metadata: {
      approvalId, sourceId, refSha256, kid: signed.kid, jti: signed.jti, exp: signed.claims.exp,
      filedBy: spec.facts?.filedBy ?? null,
      stepUp: input?.evidence ? { tokenId: input.evidence.tokenId, method: input.evidence.method } : null,
    },
  }, client as any);
  return { after: { erased: false, ordered: true }, effect: { order }, revertAt: null, signedOrder: signed.token };
}

// ───────────────────────────── what a reader sees ─────────────────────────────

/** The fields of `before` an administrator filer's own status read withholds (design section 2.1). */
export const NOTE_ERASE_ADMIN_WITHHELD = ['ownerAccountId', 'compartment', 'firstCommitAt'] as const;

/** `before` as the requester reads it: on the administrator arm, without the owner, compartment and first commit. */
export function noteEraseBeforeForRequester(targetType: string, before: Record<string, any> | null | undefined): Record<string, any> {
  const value = before ?? {};
  if (!isErasureTarget(targetType) || value.filingArm !== 'administrator') return value;
  const out: Record<string, any> = { ...value };
  for (const field of NOTE_ERASE_ADMIN_WITHHELD) delete out[field];
  return out;
}

/**
 * The order's state, read at read time (design section 5; no column):
 * `pending` before a decision, `erased` once a receipt is recorded, `lapsed`
 * once `exp` has passed unrun, `refused` when the last recorded code is a
 * refusal and the order is still valid, else `ordered`. DD-7: a document
 * receipt whose run's own post-erasure check failed reads
 * `erased_verification_failed`, never plain `erased`.
 */
export const ERASED_VERIFICATION_FAILED = 'erased_verification_failed' as const;
export function noteEraseOrderState(effect: Record<string, any> | null | undefined, nowSeconds = Math.floor(Date.now() / 1000)): string {
  const order = effect?.order;
  if (!order) return 'pending';
  if (effect?.receipt) {
    const verification = effect.receipt.documentVerification;
    // Fail closed: a stored check that is not 'verified' is never shown as plain erased.
    return verification === undefined || verification === null || verification.status === 'verified' ? 'erased' : ERASED_VERIFICATION_FAILED;
  }
  if (typeof order.exp === 'number' && order.exp <= nowSeconds) return 'lapsed';
  if (Array.isArray(effect?.orderRefusals) && effect.orderRefusals.length > 0) return 'refused';
  return 'ordered';
}

/**
 * Who handles a note erasure order (design sections 4.3 and 6): the note's
 * owner Account (re-proved from the write audit), root or an administrator
 * session. The ONE rule for recording the receipt and for the request page's
 * order and receipt controls.
 */
export async function noteEraseOrderHolder(q: Queryable, viewer: { principalId: string; isRoot: boolean; administratorOk: boolean },
  sourceId: unknown, refSha256: unknown, kind: ErasureRecordKind = 'note'): Promise<boolean> {
  if (viewer.isRoot || viewer.administratorOk) return true;
  const owner = await noteEraseOwnerAccount(q, typeof sourceId === 'string' ? sourceId : null, refSha256, kind);
  return Boolean(owner && owner.ownerAccountId === lower(String(viewer.principalId)));
}

/**
 * What the request page shows of the target besides the field diff: the
 * residuals, the order's state (with the last recorded refusal code and the
 * order's expiry), the kept receipt fields after the run (never the
 * retained-shared flag; for a document, the run's post-erasure check), the
 * closed list of recordable refusal codes, and —
 * on a session read — whether this viewer handles the order.
 */
export function noteEraseView(effect: Record<string, any> | null | undefined, viewer?: { mayHandleOrder: boolean },
  spec: ErasureKindSpec = NOTE_ERASE_SPEC): Record<string, unknown> {
  const refusals = Array.isArray(effect?.orderRefusals) ? effect!.orderRefusals as Array<{ code?: unknown }> : [];
  const last = refusals.length > 0 ? refusals[refusals.length - 1] : null;
  const exp = effect?.order?.exp;
  const receipt = effect?.receipt && typeof effect.receipt === 'object' ? effect.receipt as Record<string, unknown> : null;
  return {
    orderState: noteEraseOrderState(effect),
    refusalCode: last && typeof last.code === 'string' ? last.code : null,
    orderExpiresAt: typeof exp === 'number' ? new Date(exp * 1000).toISOString() : null,
    receipt: receipt ? {
      receiptId: receipt.receiptId ?? null, closedAt: receipt.closedAt ?? null,
      backupDeadline: receipt.backupDeadline ?? null, walArchiveDeadline: receipt.walArchiveDeadline ?? null,
      // DD-7: a document run's post-erasure check, to every reader of the state.
      ...(receipt.documentVerification ? { documentVerification: receipt.documentVerification } : {}),
    } : null,
    residuals: spec.residualLines.map((line) => ({ ...line })),
    refusalCodes: [...spec.refusalCodes],
    orderLifetimeSeconds: ERASURE_ORDER_LIFETIME_SECONDS,
    ...(viewer ? { mayHandleOrder: viewer.mayHandleOrder } : {}),
  };
}

// ───────────────────────────── RECEIPT BACK ─────────────────────────────

/**
 * The canonical form the source's executor hashes its receipt with: Python's
 * `json.dumps(receipt, sort_keys=True, separators=(',', ':'))`, byte for byte.
 * It escapes every character outside the printable ASCII range as `\uXXXX`
 * (lower-case hex, a surrogate pair above U+FFFF), sorts keys by code point,
 * and prints integers in decimal. A receipt holds integers only; a fractional
 * or unsafe number cannot be reproduced exactly and is refused.
 */
export function pythonCanonicalJson(value: unknown): string {
  if (value === null) return 'null';
  if (value === true) return 'true';
  if (value === false) return 'false';
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new Error('the receipt holds a number that is not a safe integer');
    return String(value === 0 ? 0 : value);
  }
  if (typeof value === 'string') return pythonString(value);
  if (Array.isArray(value)) return `[${value.map((item) => pythonCanonicalJson(item)).join(',')}]`;
  if (typeof value === 'object') {
    const keys = Object.keys(value as Record<string, unknown>).sort(compareCodePoints);
    return `{${keys.map((key) => `${pythonString(key)}:${pythonCanonicalJson((value as Record<string, unknown>)[key])}`).join(',')}}`;
  }
  throw new Error('the receipt holds a value JSON cannot carry');
}

function pythonString(text: string): string {
  let out = '"';
  for (const ch of text) {
    const cp = ch.codePointAt(0) as number;
    if (ch === '"') out += '\\"';
    else if (ch === '\\') out += '\\\\';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (ch === '\b') out += '\\b';
    else if (ch === '\f') out += '\\f';
    else if (cp < 0x20 || cp > 0x7e) {
      if (cp > 0xffff) {
        const v = cp - 0x10000;
        out += `\\u${(0xd800 + (v >> 10)).toString(16).padStart(4, '0')}\\u${(0xdc00 + (v & 0x3ff)).toString(16).padStart(4, '0')}`;
      } else {
        out += `\\u${cp.toString(16).padStart(4, '0')}`;
      }
    } else out += ch;
  }
  return `${out}"`;
}

function compareCodePoints(a: string, b: string): number {
  const x = Array.from(a);
  const y = Array.from(b);
  for (let i = 0; i < Math.min(x.length, y.length); i += 1) {
    const d = (x[i].codePointAt(0) as number) - (y[i].codePointAt(0) as number);
    if (d !== 0) return d;
  }
  return x.length - y.length;
}

/** The source's name-based receipt id: uuid5(NAMESPACE_URL, "relaybrain:erasure-receipt:<deployment>:<request>:<sha>"). */
export function receiptIdOf(deployment: string, requestId: string, receiptSha256: string): string {
  const namespace = Buffer.from('6ba7b8119dad11d180b400c04fd430c8', 'hex');
  const hash = crypto.createHash('sha1').update(namespace).update(`relaybrain:erasure-receipt:${deployment}:${requestId}:${receiptSha256}`, 'utf8').digest();
  const bytes = Buffer.from(hash.subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export class NoteEraseReceiptError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string, public readonly field: string | null = null) {
    super(message);
    this.name = 'NoteEraseReceiptError';
  }
}

const receiptRefusal = (code: string, message: string, field: string | null = null): NoteEraseReceiptError =>
  new NoteEraseReceiptError(422, code, message, field);

/**
 * DD-7: the post-erasure check of a DOCUMENT order (RelayBrain 66c91455,
 * `src/relaybrain/foundation/postgres/erasure.py`). It runs after the erasure
 * closed, so it is never a refusal: a document order's envelope is `ok: true`
 * and carries `document_verification = {status, basis, failures}`; when the
 * status is `failed` the executor exits 4. Each list below is the executor's
 * closed set, copied from the line cited, and nothing else is accepted.
 */
/** erasure.py:824 — `'failed' if failures else 'verified'`. */
export const DOCUMENT_VERIFICATION_STATUSES: readonly string[] = ['verified', 'failed'];
/** erasure.py:727 ('none': a closed request replayed), :732 ('before-resume' or 'before-erasure'), :781 ('before-erasure'). */
export const DOCUMENT_VERIFICATION_BASES: readonly string[] = ['before-erasure', 'before-resume', 'none'];
/** erasure.py:123-124 PRESERVED_DOCUMENT_COMMITMENTS, each compared with the baseline at :821-823 (`<column> changed`). */
export const DOCUMENT_VERIFICATION_PRESERVED_COLUMNS: readonly string[] = [
  'byte_length', 'released_sha256', 'derived_ref', 'derived_sha256', 'digestion_state', 'quarantine_sha256', 'quarantine_length',
];
/** erasure.py:802 — the only failure of a missing row. */
export const DOCUMENT_VERIFICATION_ROW_MISSING = 'document row missing';
/** erasure.py:819 — a basis other than 'none' without a baseline. */
export const DOCUMENT_VERIFICATION_BASELINE_UNAVAILABLE = 'baseline unavailable';
/** The closed failure list: erasure.py:802, 807, 810, 813, 816 (absolute), :819 and :823 (against the baseline). */
export const DOCUMENT_VERIFICATION_FAILURES: readonly string[] = [
  DOCUMENT_VERIFICATION_ROW_MISSING,
  'document row not marked erased',
  'document metadata not cleared',
  'byte_length commitment lost',
  'quarantine commitments not preserved',
  DOCUMENT_VERIFICATION_BASELINE_UNAVAILABLE,
  ...DOCUMENT_VERIFICATION_PRESERVED_COLUMNS.map((column) => `${column} changed`),
];
const BASELINE_FAILURES: ReadonlySet<string> = new Set([
  DOCUMENT_VERIFICATION_BASELINE_UNAVAILABLE, ...DOCUMENT_VERIFICATION_PRESERVED_COLUMNS.map((column) => `${column} changed`),
]);

export interface DocumentVerification { status: 'verified' | 'failed'; basis: string; failures: string[] }

/**
 * Read a document envelope's `document_verification` against the closed
 * lists and the executor's own invariants (erasure.py:798-824): `failed`
 * exactly when a failure is listed, each failure once; the row-missing failure
 * stands alone; basis 'none' compares nothing with a baseline; a missing
 * baseline is not also a changed column. A missing block is refused by name
 * (RECEIPT_DOCUMENT_VERIFICATION_MISSING); any other shape is
 * RECEIPT_DOCUMENT_VERIFICATION_SHAPE.
 */
export function verifyDocumentVerification(block: unknown): DocumentVerification {
  const field = 'document_verification';
  if (block === undefined || block === null) {
    throw receiptRefusal('RECEIPT_DOCUMENT_VERIFICATION_MISSING', "a document order's envelope carries the run's document_verification", field);
  }
  const bad = (message: string): NoteEraseReceiptError => receiptRefusal('RECEIPT_DOCUMENT_VERIFICATION_SHAPE', message, field);
  if (typeof block !== 'object' || Array.isArray(block)) throw bad('document_verification is {status, basis, failures}');
  const b = block as Record<string, unknown>;
  if (Object.keys(b).sort().join(',') !== 'basis,failures,status') throw bad('document_verification is {status, basis, failures} and nothing else');
  if (typeof b.status !== 'string' || !DOCUMENT_VERIFICATION_STATUSES.includes(b.status)) throw bad('status is verified or failed');
  if (typeof b.basis !== 'string' || !DOCUMENT_VERIFICATION_BASES.includes(b.basis)) throw bad('basis is before-erasure, before-resume or none');
  if (!Array.isArray(b.failures) || b.failures.some((f) => typeof f !== 'string' || !DOCUMENT_VERIFICATION_FAILURES.includes(f))) {
    throw bad('each failure is one code of the closed list; free text is refused');
  }
  const failures = b.failures as string[];
  if (new Set(failures).size !== failures.length) throw bad('a failure is listed once');
  if ((b.status === 'failed') !== (failures.length > 0)) throw bad('status is failed exactly when a failure is listed');
  if (failures.includes(DOCUMENT_VERIFICATION_ROW_MISSING) && failures.length !== 1) throw bad('document row missing is the only failure of a missing row');
  const againstBaseline = failures.filter((failure) => BASELINE_FAILURES.has(failure));
  if (b.basis === 'none' && againstBaseline.length > 0) throw bad('basis none compares nothing with a baseline');
  if (failures.includes(DOCUMENT_VERIFICATION_BASELINE_UNAVAILABLE) && againstBaseline.length !== 1) {
    throw bad('a missing baseline is not also a changed column');
  }
  return { status: b.status as DocumentVerification['status'], basis: b.basis, failures: [...failures] };
}

/**
 * VERIFY a receipt envelope against the stored order (design section 4.3) and
 * answer ONLY what the core keeps: the receipt id and sha, the close time, the
 * backup and WAL-archive deadlines, whether any bytes were retained as shared,
 * and the core's own residual constant. Everything else — the raw ref, the
 * digest list — is dropped here.
 *
 * DD-7: a DOCUMENT order's envelope (`kind` 'document') must also carry the
 * run's post-erasure `document_verification` (verifyDocumentVerification),
 * kept as `documentVerification`; a note order's envelope carrying one is
 * refused.
 */
export function verifyNoteEraseReceipt(envelope: unknown, order: { requestId: string; sourceId: string; refSha256: string; kid: string; jti: string },
  requiredResiduals: readonly string[] = NOTE_ERASE_ADDITIONAL_RESIDUALS, kind: ErasureRecordKind = 'note'): Record<string, unknown> {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) throw receiptRefusal('RECEIPT_SHAPE', 'the envelope is a JSON object', 'envelope');
  const e = envelope as Record<string, any>;
  if (e.request_id !== order.requestId) throw receiptRefusal('RECEIPT_REQUEST_MISMATCH', 'the envelope names another request', 'request_id');
  if (typeof e.source !== 'string' || lower(e.source) !== order.sourceId) throw receiptRefusal('RECEIPT_SOURCE_MISMATCH', "the envelope names another source than the order's", 'source');
  if (e.ref_sha256 !== order.refSha256) throw receiptRefusal('RECEIPT_REF_MISMATCH', "the envelope names another note than the order's", 'ref_sha256');
  if (e.order_jti !== order.jti) throw receiptRefusal('RECEIPT_ORDER_JTI_MISMATCH', "the envelope's order nonce is not this order's", 'order_jti');
  if (e.order_kid !== order.kid) throw receiptRefusal('RECEIPT_ORDER_KID_MISMATCH', "the envelope's order key id is not this order's", 'order_kid');
  const receipt = e.receipt;
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) throw receiptRefusal('RECEIPT_SHAPE', 'the envelope carries its receipt object', 'receipt');
  if (typeof receipt.ref !== 'string' || crypto.createHash('sha256').update(receipt.ref, 'utf8').digest('hex') !== order.refSha256) {
    throw receiptRefusal('RECEIPT_REF_MISMATCH', "the receipt's ref is not the order's note", 'receipt.ref');
  }
  let canonical: string;
  try {
    canonical = pythonCanonicalJson(receipt);
  } catch {
    throw receiptRefusal('RECEIPT_SHAPE', 'the receipt holds a value its digest cannot be checked against', 'receipt');
  }
  const sha = crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
  if (e.receipt_sha256 !== sha) throw receiptRefusal('RECEIPT_SHA256_MISMATCH', 'receipt_sha256 is not the sha256 of the canonical receipt', 'receipt_sha256');
  if (typeof e.receipt_id !== 'string' || e.receipt_id !== receiptIdOf(String(receipt.deployment ?? ''), order.requestId, sha)) {
    throw receiptRefusal('RECEIPT_ID_MISMATCH', "receipt_id is not the source's name-based id for this receipt", 'receipt_id');
  }
  const missingResidual = requiredResiduals.find((word) => !Array.isArray(e.additional_residuals) || !e.additional_residuals.includes(word));
  if (missingResidual !== undefined) {
    throw receiptRefusal('RECEIPT_RESIDUAL_MISSING', `the envelope's additional_residuals lacks ${missingResidual}`, 'additional_residuals');
  }
  let documentVerification: DocumentVerification | null = null;
  if (kind === 'document') {
    documentVerification = verifyDocumentVerification(e.document_verification);
  } else if (e.document_verification !== undefined) {
    throw receiptRefusal('RECEIPT_SHAPE', "a note order's envelope carries no document_verification", 'document_verification');
  }
  const retained = receipt.retained_shared && typeof receipt.retained_shared === 'object' ? Object.values(receipt.retained_shared) : [];
  return {
    receiptId: e.receipt_id,
    receiptSha256: sha,
    closedAt: typeof receipt.closed_at === 'string' ? receipt.closed_at : null,
    backupDeadline: typeof receipt.backups?.deadline === 'string' ? receipt.backups.deadline : null,
    walArchiveDeadline: typeof receipt.wal?.archive_deadline === 'string' ? receipt.wal.archive_deadline : null,
    retainedShared: retained.some((count) => typeof count === 'number' && count > 0),
    additionalResiduals: [...requiredResiduals],
    ...(documentVerification ? { documentVerification } : {}),
  };
}

/** A refusal back: `{request_id, refused}`, `refused` one code of the closed list; no free text. */
export function verifyNoteEraseRefusal(refusal: unknown, order: { requestId: string },
  refusalCodes: readonly string[] = NOTE_ERASE_REFUSAL_CODES): { code: string } {
  if (!refusal || typeof refusal !== 'object' || Array.isArray(refusal)) throw receiptRefusal('RECEIPT_SHAPE', 'the refusal is {request_id, refused}', 'refusal');
  const r = refusal as Record<string, unknown>;
  const extra = Object.keys(r).filter((key) => key !== 'request_id' && key !== 'refused');
  if (extra.length > 0) throw receiptRefusal('RECEIPT_SHAPE', 'the refusal is {request_id, refused} and nothing else', 'refusal');
  if (r.request_id !== order.requestId) throw receiptRefusal('RECEIPT_REQUEST_MISMATCH', 'the refusal names another request', 'request_id');
  if (typeof r.refused !== 'string' || !refusalCodes.includes(r.refused)) {
    throw receiptRefusal('RECEIPT_REFUSAL_CODE', 'refused is one code of the closed list; free text is refused', 'refused');
  }
  return { code: r.refused };
}

/**
 * RECORD the receipt (or a refusal) on an approved request (design section
 * 4.3): the owner Account, root or an administrator, on a login session, with
 * a step-up bound to the approval. It runs in ONE transaction under the row
 * lock; the envelope is verified and only the kept fields are written.
 * Recording the receipt is part of carrying out the order: it has no request
 * target of its own and is never fileable.
 */
export async function recordNoteEraseReceipt(input: {
  approvalId: string;
  viewer: { principalId: string; isRoot: boolean; administratorOk: boolean };
  stepUpToken: unknown;
  envelope?: unknown;
  refusal?: unknown;
  actor: AuditActor;
  consumeStepUp: (client: Queryable, token: string, principalId: string, approvalId: string) => Promise<{ tokenId: string; method: string }>;
}): Promise<Record<string, unknown>> {
  if (!UUID.test(input.approvalId)) throw new NoteEraseReceiptError(404, 'APPROVAL_NOT_FOUND', 'No such approval');
  const hasEnvelope = input.envelope !== undefined;
  const hasRefusal = input.refusal !== undefined;
  if (hasEnvelope === hasRefusal) {
    throw receiptRefusal('RECEIPT_SHAPE', 'the body carries exactly one of envelope or refusal', null);
  }
  const approvalId = lower(input.approvalId);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const row = (await client.query(
      `SELECT id, kind, status, target_type, target_id, change_spec, applied_effect FROM approvals WHERE id = $1 FOR UPDATE`,
      [approvalId])).rows[0];
    const spec = parseJson<Record<string, any>>(row?.change_spec, {});
    // DD-7: the approval's OWN stored target type names the kind (note or document).
    const kindSpec = row ? erasureKindSpecFor(String(row.target_type ?? '')) : null;
    const reader = Boolean(row) && kindSpec !== null
      && await noteEraseOrderHolder(client, input.viewer, row.target_id ? String(row.target_id) : null, spec.requested?.refSha256, kindSpec.kind);
    if (!row || row.kind !== 'change' || kindSpec === null || !reader) {
      throw new NoteEraseReceiptError(404, 'APPROVAL_NOT_FOUND', 'No such approval');
    }
    const effect = parseJson<Record<string, any>>(row.applied_effect, {});
    const order = effect.order;
    if (row.status !== 'approved' || !order) {
      throw new NoteEraseReceiptError(409, 'NOTE_ERASE_NOT_ORDERED', 'this request has no approved order to record a receipt for');
    }
    if (effect.receipt) throw new NoteEraseReceiptError(409, 'NOTE_ERASE_RECEIPT_RECORDED', 'a receipt is already recorded on this request');
    const evidence = await input.consumeStepUp(client, typeof input.stepUpToken === 'string' ? input.stepUpToken : '', input.viewer.principalId, approvalId);
    const orderIds = {
      requestId: approvalId, sourceId: lower(String(order.sourceId)), refSha256: String(order.refSha256),
      kid: String(order.kid), jti: String(order.jti),
    };
    let recorded: Record<string, unknown>;
    let metadata: Record<string, unknown>;
    if (hasEnvelope) {
      const kept = verifyNoteEraseReceipt(input.envelope, orderIds, kindSpec.additionalResiduals, kindSpec.kind);
      recorded = { receipt: { ...kept, recordedAt: new Date().toISOString() } };
      metadata = {
        outcome: 'receipt', receiptId: kept.receiptId, receiptSha256: kept.receiptSha256, retainedShared: kept.retainedShared,
        ...(kept.documentVerification ? { documentVerification: kept.documentVerification } : {}),
      };
    } else {
      const { code } = verifyNoteEraseRefusal(input.refusal, orderIds, kindSpec.refusalCodes);
      const refusals = Array.isArray(effect.orderRefusals) ? effect.orderRefusals.slice(-19) : [];
      recorded = { orderRefusals: [...refusals, { code, recordedAt: new Date().toISOString() }] };
      metadata = { outcome: 'refusal', code };
    }
    await client.query(
      `UPDATE approvals SET applied_effect = COALESCE(applied_effect, '{}'::jsonb) || $2::jsonb, updated_at = NOW() WHERE id = $1`,
      [approvalId, JSON.stringify(recorded)]);
    await auditService.record({
      action: kindSpec.audit.receipt, actor: input.actor, resourceType: 'knowledge_source', resourceId: orderIds.sourceId,
      metadata: {
        approvalId, sourceId: orderIds.sourceId, refSha256: orderIds.refSha256, kid: orderIds.kid, jti: orderIds.jti,
        ...metadata, stepUp: { tokenId: evidence.tokenId, method: evidence.method },
      },
    }, client as any);
    await client.query('COMMIT');
    const after = { ...effect, ...recorded };
    delete (after as any).order?.signedOrder;
    // DD-7 (document door section 10): whether a document's bytes stay referenced by
    // another record is root's and an administrator's only; the owner recording the
    // receipt reads it back without that flag.
    const shown = kindSpec.kind === 'document' && !input.viewer.isRoot && !input.viewer.administratorOk && recorded.receipt
      ? { ...recorded, receipt: Object.fromEntries(Object.entries(recorded.receipt as Record<string, unknown>).filter(([key]) => key !== 'retainedShared')) }
      : recorded;
    return { approvalId, orderState: noteEraseOrderState(after), ...shown };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}

// ───────────────────────────── registration ─────────────────────────────

export function registerNoteEraseChangeTarget(): void {
  defineChangeTarget({
    type: NOTE_ERASE_TARGET,
    family: 'knowledge',
    actIds: [],
    filerTier: 'user',
    decider: {
      tier: 'account',
      requiredScopes: ['knowledge-contents:write'],
    },
    storedSession: true,
    objectType: 'service',
    fields: [...NOTE_ERASE_FIELDS],
    narrowableFields: [],
    selfDecision: {
      mode: 'account_owner_or_admin',
      caseC: 'none',
      liftCaseA: noteEraseOwnerLift,
    },
    built: true,
    summary: 'Erase one note of one native knowledge source (approving signs an erasure order)',
    resolve: resolveNoteEraseFiling,
    stale: noteEraseStaleReason,
    apply: applyNoteEraseTarget,
    deciderAccount: noteEraseDeciderAccount,
  });
}

registerNoteEraseChangeTarget();
