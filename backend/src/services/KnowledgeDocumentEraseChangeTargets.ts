/**
 * KnowledgeDocumentEraseChangeTargets.ts — the `knowledge.document_erase`
 * change target (document door design v1.2 section 10, ratified E536; card
 * DD-7). It runs on the note erase machinery (note erase design v1.4, E794):
 * the same request, decision, signed ORDER and receipt-back, for ONE document
 * (an original `doc/<32 hex>` record) of ONE native knowledge source.
 *
 * WHAT DIFFERS FROM A NOTE:
 *   - the owner proof reads DOCUMENT commits only: a commit outcome row of this
 *     ref sha whose intent row carries a document marker
 *     (`noteEraseOwnerAccount(…, 'document')`);
 *   - the decider's nearest direct act is the document write door, so the
 *     decider scope is `knowledge-documents:write` (E789);
 *   - the source must declare `erasure.kinds` with 'document' (DD-7: the core
 *     accepts the declaration before any source announces it);
 *   - the residual lines and the receipt's required residual words add the
 *     source's document proposal records (`governor_document_proposals`);
 *   - the closed refusal-code list adds the source's document refusals,
 *     exactly as its executor prints them;
 *   - the receipt envelope carries the run's post-erasure check
 *     (`document_verification`), kept on the receipt; a failed check reads
 *     `erased_verification_failed`, never plain `erased`;
 *   - the views state what is erased ("no copy remains reachable through this
 *     record") and NEVER, to the requester or the owner, whether the bytes are
 *     retained for another record (the existence oracle MM-2 C.1 forbids). Only
 *     root and an administrator session read "bytes retained: referenced
 *     elsewhere" (section 10).
 * The order itself is the note's token: its claims carry no kind, and the
 * source's executor reads the kind from the record the ref names.
 */
import { pool } from '../db/connection';
import { auditService, type AuditActor } from './AuditService';
import { ApprovalError } from './ApprovalService';
import type { AuthorizationActor } from './AuthorizationService';
import { defineChangeTarget } from '../utils/changeTargets';
import {
  ERASURE_ORDER_LIFETIME_SECONDS,
} from './KnowledgeAssertionSigner';
import {
  GOVERNOR_PROPOSAL_TITLES_RESIDUAL, NOTE_ERASE_ORDER_VERIFICATION_CODES,
  administratorReachesSource, applyNoteEraseTarget, filerIsAgent, noteEraseOwnerAccount, noteEraseView, ownerReadsSource,
  refShaOfErasureChange, registerErasureKindSpec, sourceRow, type ErasureKindSpec, type SourceRow,
} from './KnowledgeNoteEraseChangeTargets';

export const DOCUMENT_ERASE_TARGET = 'knowledge.document_erase' as const;
export const DOCUMENT_ERASE_FIELDS = ['refSha256', 'handle'] as const;

/** The audit actions of the target: ids, the ref sha and counts only. */
export const DOCUMENT_ERASE_AUDIT = {
  request: 'knowledge.document.erasure.request',
  order: 'knowledge.document.erasure.order',
  receipt: 'knowledge.document.erasure.receipt',
} as const;

/** The source's own residual word for its document proposal records (RelayBrain DD-7 receipt envelope). */
export const GOVERNOR_DOCUMENT_PROPOSALS_RESIDUAL = 'governor_document_proposals';
export const DOCUMENT_ERASE_ADDITIONAL_RESIDUALS: readonly string[] = [
  GOVERNOR_PROPOSAL_TITLES_RESIDUAL, GOVERNOR_DOCUMENT_PROPOSALS_RESIDUAL,
];

/** What the requester is told the run erased (section 10), never whether bytes stay for another record. */
export const DOCUMENT_ERASE_STATEMENT =
  'The record, its derived text, chunks, lexical rows and projections are erased; no copy remains reachable through this record.';
/** Section 10: root's and an administrator's order view only. */
export const DOCUMENT_ERASE_BYTES_RETAINED = 'bytes retained: referenced elsewhere';
export const DOCUMENT_ERASE_BYTES_REMOVED = 'bytes removed';

/** The residual lines the request page shows before and after the run, in order. */
export const DOCUMENT_ERASE_RESIDUAL_LINES: readonly { key: string; text: string }[] = [
  { key: 'receipt_residuals', text: "The source's erasure receipt residuals: write-ahead log, database backups, freed blocks, planner statistics and a standby window, until the backup deadline." },
  { key: 'host_snapshots', text: "Machine-level snapshots and whole-machine backups of the source's host, until they expire." },
  { key: GOVERNOR_PROPOSAL_TITLES_RESIDUAL, text: "Every title a write proposal for this document carried is still held in the source's write-proposal records. They are not erased." },
  { key: GOVERNOR_DOCUMENT_PROPOSALS_RESIDUAL, text: "The source's document proposal records (sha256, byte length, media type and probe verdicts of each upload) are still held. They are not erased." },
];

/**
 * The closed list of codes a person may record on the request: the order
 * verification codes and the document run's refusals, each EXACTLY as the
 * source's executor prints it in `{"ok": false, "refused": <code>}` at
 * RelayBrain 66c91455 (fixture in knowledgeDocumentErase.test.ts). The run's
 * post-erasure commitment check is not a refusal there: it arrives in the
 * receipt envelope's `document_verification` (verifyDocumentVerification).
 */
export const DOCUMENT_ERASE_RUN_REFUSAL_CODES: readonly string[] = [
  'erasure needs a tombstoned head: retire the live document first',
  'erasure targets the original document, never its derived .text head',
  'unknown document reference', 'unknown reference', 'order ref_sha256 does not match ref',
  'order ref_sha256 does not match existing request', 'order request_id mismatch',
];
export const DOCUMENT_ERASE_REFUSAL_CODES: readonly string[] = [...NOTE_ERASE_ORDER_VERIFICATION_CODES, ...DOCUMENT_ERASE_RUN_REFUSAL_CODES];

export const DOCUMENT_ERASE_SPEC: ErasureKindSpec = Object.freeze({
  target: DOCUMENT_ERASE_TARGET,
  kind: 'document' as const,
  residualLines: DOCUMENT_ERASE_RESIDUAL_LINES,
  additionalResiduals: DOCUMENT_ERASE_ADDITIONAL_RESIDUALS,
  refusalCodes: DOCUMENT_ERASE_REFUSAL_CODES,
  audit: DOCUMENT_ERASE_AUDIT,
});
registerErasureKindSpec(DOCUMENT_ERASE_SPEC);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const lower = (value: string): string => value.toLowerCase();

type Queryable = { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> };
type Subject = 'requester' | 'grantee' | 'decider' | 'editor' | 'target';

function refuse(status: number, code: string, message: string, subject: Subject, section: string, rule: string,
  detail: Record<string, unknown> = {}): ApprovalError {
  return new ApprovalError(status, code, message,
    { rule, subject, clause: `document door design section ${section}`, kind: 'change', ...detail });
}

const parseJson = <T>(value: unknown, fallback: T): T => {
  if (value === null || value === undefined) return fallback;
  if (typeof value === 'string') { try { return JSON.parse(value) as T; } catch { return fallback; } }
  return value as T;
};

/** The one 404 every unreadable, unadministered, unowned or absent document answers with, byte for byte. */
function absentDocument(): ApprovalError {
  return refuse(404, 'TARGET_NOT_FOUND', 'the knowledge document resolves to no document you may ask to erase', 'target', '10',
    'the document is a document of this source whose owner you are, or a document of a source you administer');
}

/** DD-7: the source's CURRENT descriptor declares native document erasure. */
export function declaresDocumentErasure(descriptor: SourceRow['descriptor']): boolean {
  const erasure = descriptor?.knowledgeSource?.erasure;
  return Boolean(erasure && erasure.protocol_version === 1 && Array.isArray(erasure.kinds) && erasure.kinds.includes('document'));
}

// ───────────────────────────── one open request per document ─────────────────────────────

export async function openDocumentEraseRequest(q: Queryable, sourceId: string, refSha256: string): Promise<string | null> {
  const row = (await q.query(
    `SELECT id::text AS id FROM approvals
      WHERE kind = 'change' AND target_type = $1 AND target_id = $2
        AND change_spec->'requested'->>'refSha256' = $3
        AND (status = 'pending'
          OR (status = 'approved'
              AND NOT (COALESCE(applied_effect, '{}'::jsonb) ? 'receipt')
              AND COALESCE((applied_effect->'order'->>'exp')::bigint, 0) > EXTRACT(EPOCH FROM NOW())::bigint))
      ORDER BY requested_at LIMIT 1`,
    [DOCUMENT_ERASE_TARGET, sourceId, refSha256])).rows[0];
  return row ? String(row.id) : null;
}

function documentErasePending(): ApprovalError {
  return refuse(409, 'DOCUMENT_ERASE_PENDING',
    'an erasure request for this document is already open, or approved with an unexpired order that has not run',
    'requester', '10', 'one open request per document: pending, or approved with an unexpired, unrun order');
}

/** One open request per document, INSIDE the filing transaction (the note target's advisory-lock pattern). */
export async function lockDocumentEraseFiling(client: Queryable, sourceId: unknown, refSha256: unknown): Promise<void> {
  const source = typeof sourceId === 'string' ? lower(sourceId) : '';
  const sha = typeof refSha256 === 'string' ? refSha256 : '';
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`${DOCUMENT_ERASE_TARGET}:${source}:${sha}`]);
  if (await openDocumentEraseRequest(client, source, sha)) throw documentErasePending();
}

// ───────────────────────────── FILE ─────────────────────────────

export async function resolveDocumentEraseFiling(args: {
  input: any;
  change: Record<string, unknown>;
  ctx: { accountId: string; tier: 'root' | 'administrator' | 'user'; filer: AuthorizationActor; actor: AuditActor };
}): Promise<any> {
  const { input, change, ctx } = args;
  const rawTargetId = typeof input.targetId === 'string' ? input.targetId.trim() : '';
  if (!UUID.test(rawTargetId)) {
    throw refuse(422, 'INVALID_ACCESS_REQUEST', 'a knowledge.document_erase change names its knowledge source (the Service id) as targetId',
      'requester', '10', 'targetId is the knowledge source');
  }
  const sourceId = lower(rawTargetId);
  const refSha256 = refShaOfErasureChange(change, sourceId, DOCUMENT_ERASE_TARGET, 'document');
  const accountId = lower(String(ctx.accountId));
  const requesterId = lower(String(input.requesterPrincipalId ?? ''));

  const source = await sourceRow(pool, sourceId);
  if (!source) throw absentDocument();
  const owner = await noteEraseOwnerAccount(pool, sourceId, refSha256, 'document');
  if (!owner) throw absentDocument();
  const ownerArm = owner.ownerAccountId === accountId && await ownerReadsSource(ctx.filer, sourceId);
  let administratorArm = false;
  if (!ownerArm) {
    administratorArm = !(await filerIsAgent(pool, requesterId)) && await administratorReachesSource(ctx.filer, sourceId);
  }
  if (!ownerArm && !administratorArm) throw absentDocument();
  if (!declaresDocumentErasure(source.descriptor)) {
    throw refuse(422, 'unsupported_on_target', 'this knowledge source declares no native document erasure (descriptor knowledgeSource.erasure.kinds)',
      'target', '10', "the source's descriptor declares native document erasure");
  }
  if (await openDocumentEraseRequest(pool, sourceId, refSha256)) throw documentErasePending();
  const filedBy = administratorArm ? 'administrator'
    : requesterId === accountId ? 'owner'
      : (await filerIsAgent(pool, requesterId)) ? 'owner_agent' : 'owner_connector';
  return {
    targetType: DOCUMENT_ERASE_TARGET,
    targetId: sourceId,
    targetObjects: null,
    grantee: null,
    before: {
      sourceId, refSha256, ownerAccountId: owner.ownerAccountId, compartment: owner.compartment,
      firstCommitAt: owner.firstCommitAt, filingArm: administratorArm ? 'administrator' : 'owner',
    },
    requested: { erase: true, refSha256 },
    facts: { filedBy, residuals: DOCUMENT_ERASE_RESIDUAL_LINES.map((line) => line.key), orderLifetimeSeconds: ERASURE_ORDER_LIFETIME_SECONDS },
    objects: [{ objectId: `${sourceId}:${refSha256}`, ownerIds: [owner.ownerAccountId] }],
    scope: { projectIds: [], reportIds: [], groupIds: [] },
    lifetime: null,
    subject: `knowledge.document_erase of document ${refSha256.slice(0, 12)} on source ${sourceId}`,
  };
}

export async function auditDocumentEraseRequest(client: Queryable, input: {
  approvalId: string; targetId: string | null; before: Record<string, unknown>; facts: Record<string, unknown> | undefined; actor: AuditActor;
}): Promise<void> {
  await auditService.record({
    action: DOCUMENT_ERASE_AUDIT.request, actor: input.actor, resourceType: 'knowledge_source', resourceId: input.targetId,
    metadata: {
      approvalId: input.approvalId, sourceId: input.targetId, refSha256: input.before.refSha256 ?? null,
      filingArm: input.before.filingArm ?? null, filedBy: input.facts?.filedBy ?? null,
    },
  }, client as any);
}

// ───────────────────────────── DECIDE ─────────────────────────────

async function approvalDocument(q: Queryable, approvalId: string): Promise<{ sourceId: string | null; refSha256: string | null }> {
  const row = (await q.query('SELECT target_id, change_spec FROM approvals WHERE id = $1', [approvalId])).rows[0];
  const spec = parseJson<Record<string, any>>(row?.change_spec, {});
  const refSha256 = spec.approved?.refSha256 ?? spec.requested?.refSha256 ?? null;
  return { sourceId: row?.target_id ? lower(String(row.target_id)) : null, refSha256: typeof refSha256 === 'string' ? refSha256 : null };
}

/** The one decider: the Account the write audit names for the document's commits, re-read at decide time. */
export async function documentEraseDeciderAccount(q: Queryable, row: { id: string }): Promise<string | null> {
  const doc = await approvalDocument(q, String(row.id));
  const owner = await noteEraseOwnerAccount(q, doc.sourceId, doc.refSha256, 'document');
  return owner ? owner.ownerAccountId : null;
}

/** Case (a) is lifted ONLY when the decider is the document's owner Account. */
export async function documentEraseOwnerLift(q: Queryable, targetId: string | null, approved: Record<string, any>, deciderId: string): Promise<boolean> {
  const owner = await noteEraseOwnerAccount(q, targetId, approved?.refSha256, 'document');
  return Boolean(owner) && owner!.ownerAccountId === lower(String(deciderId));
}

export async function documentEraseStaleReason(client: Queryable, row: any, spec: Record<string, any>): Promise<string | null> {
  const sourceId = row.target_id ? lower(String(row.target_id)) : '';
  const source = UUID.test(sourceId) ? await sourceRow(client, sourceId) : null;
  if (!source) return 'the knowledge source no longer exists or is retired';
  if (!declaresDocumentErasure(source.descriptor)) return 'the knowledge source no longer declares native document erasure';
  const owner = await noteEraseOwnerAccount(client, sourceId, spec.requested?.refSha256, 'document');
  if (!owner || owner.ownerAccountId !== lower(String(spec.before?.ownerAccountId ?? ''))) return "the document's owner can no longer be proven unchanged";
  return null;
}

/** THE APPLY: the note target's (sign the order, record it), under the document's own audit action. */
export async function applyDocumentEraseTarget(
  client: Queryable, row: any, approved: Record<string, any>, input: any, actor: AuditActor,
): Promise<{ after: Record<string, unknown>; effect: Record<string, unknown>; revertAt: string | null; signedOrder: string }> {
  return applyNoteEraseTarget(client, row, approved, input, actor, DOCUMENT_ERASE_SPEC);
}

// ───────────────────────────── what a reader sees ─────────────────────────────

/**
 * The request page's view of a document erasure: the note view (order state,
 * kept receipt fields, residuals, refusal codes) plus the section-10
 * statement; and, for root and an administrator session ONLY, whether the
 * run kept the bytes because another record references them. The requester
 * and the owner never read it, on any plane.
 */
export function documentEraseView(effect: Record<string, any> | null | undefined,
  viewer?: { mayHandleOrder: boolean; administrator?: boolean }): Record<string, unknown> {
  const base = noteEraseView(effect, viewer ? { mayHandleOrder: viewer.mayHandleOrder } : undefined, DOCUMENT_ERASE_SPEC);
  const receipt = effect?.receipt && typeof effect.receipt === 'object' ? effect.receipt as Record<string, unknown> : null;
  return {
    ...base,
    kind: 'document',
    statement: DOCUMENT_ERASE_STATEMENT,
    ...(viewer?.administrator === true && receipt
      ? { bytesStatus: receipt.retainedShared === true ? DOCUMENT_ERASE_BYTES_RETAINED : DOCUMENT_ERASE_BYTES_REMOVED }
      : {}),
  };
}

// ───────────────────────────── registration ─────────────────────────────

export function registerDocumentEraseChangeTarget(): void {
  defineChangeTarget({
    type: DOCUMENT_ERASE_TARGET,
    family: 'knowledge',
    actIds: [],
    filerTier: 'user',
    decider: {
      tier: 'account',
      requiredScopes: ['knowledge-documents:write'],
    },
    storedSession: true,
    objectType: 'service',
    fields: [...DOCUMENT_ERASE_FIELDS],
    narrowableFields: [],
    selfDecision: {
      mode: 'account_owner_or_admin',
      caseC: 'none',
      liftCaseA: documentEraseOwnerLift,
    },
    built: true,
    summary: 'Erase one document of one native knowledge source (approving signs an erasure order)',
    resolve: resolveDocumentEraseFiling,
    stale: documentEraseStaleReason,
    apply: applyDocumentEraseTarget,
    deciderAccount: documentEraseDeciderAccount,
  });
}

registerDocumentEraseChangeTarget();
