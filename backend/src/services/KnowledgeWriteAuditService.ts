/**
 * KnowledgeWriteAuditService.ts — RB-11 Governor v0 (card `b796067e`), the
 * core's half of the write audit (ratified design C.15, declared change D-8).
 *
 * ── FAIL CLOSED, DELIBERATELY THE OPPOSITE OF THE READ AUDIT ──
 *
 * `KnowledgeAuditService` swallows a failed read-audit insert, and says why:
 * refusing a READ because its row could not be written would turn a full disk
 * into an estate-wide read outage (census finding F10). The design states that
 * a write path must NOT inherit that trade: "fail closed: no row → no dial".
 * So this module THROWS. The executor writes an `intent` row before it dials
 * and refuses the act when that insert fails; it writes an `outcome` row after
 * the source answers and fails the act when that insert fails.
 *
 * ── WHAT A ROW HOLDS ──
 *
 * Ids, enums, digests and the opaque compartment id — the columns migration
 * 147 makes the ONLY representable ones. No title, tag, content or raw ref
 * ever reaches this function: the ref is hashed by the caller of `refSha256`
 * below, inside the core, exactly as the read get row hashes it (§7.7).
 */
import crypto from 'crypto';
import { pool } from '../db/connection';
import type { AuthRequest } from '../middleware/auth';
import type { KnowledgeWriteOp } from './KnowledgeArmEvaluator';

export class KnowledgeWriteAuditError extends Error {
  constructor(public readonly cause: unknown) {
    super('the knowledge write audit row could not be written');
    this.name = 'KnowledgeWriteAuditError';
  }
}

export interface KnowledgeWriteAuditRow {
  auditRef: string;
  phase: 'intent' | 'outcome';
  op: KnowledgeWriteOp;
  /** `dialing` on an intent row; the core-authored outcome token otherwise. */
  outcome: string;
  accountPrincipalId?: string | null;
  sourceId?: string | null;
  proposalId?: string | null;
  assertionJti?: string | null;
  taskId?: string | null;
  projectId?: string | null;
  contentSha256?: string | null;
  compartment?: string | null;
  refSha256?: string | null;
}

/** sha256 over the DECODED raw ref, computed by the core and never by the source. */
export function refSha256(rawRef: string): string {
  return crypto.createHash('sha256').update(rawRef, 'utf8').digest('hex');
}

/**
 * Write ONE audit row, or throw `KnowledgeWriteAuditError`. Never swallows.
 *
 * The acting principal and the credential come from the AUTHENTICATED request,
 * never from the act's own input, so a row cannot be made to name someone else.
 */
export async function recordKnowledgeWriteAudit(req: AuthRequest, row: KnowledgeWriteAuditRow): Promise<void> {
  const credentialId = typeof req.credentialId === 'string' ? req.credentialId : null;
  try {
    await pool.query(
      `INSERT INTO knowledge_write_audit
         (audit_ref, phase, op, outcome, acting_principal_id, credential_id, account_principal_id,
          source_id, proposal_id, assertion_jti, task_id, project_id, content_sha256, compartment, ref_sha256)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
      [
        row.auditRef, row.phase, row.op, row.outcome,
        req.principal?.id ?? null, credentialId, row.accountPrincipalId ?? null,
        row.sourceId ?? null, row.proposalId ?? null, row.assertionJti ?? null,
        row.taskId ?? null, row.projectId ?? null,
        row.contentSha256 ?? null, row.compartment ?? null, row.refSha256 ?? null,
      ],
    );
  } catch (e) {
    throw new KnowledgeWriteAuditError(e);
  }
}

export type KnowledgeDocumentProposalAction = 'create' | 'retire' | 'review-release';

/**
 * Deterministic 64-hex markers stored in `knowledge_write_audit.ref_sha256` on
 * `propose` (`outcome = 'proposed'`) rows for `kind: 'document'` proposals
 * (note proposals always write `NULL` in `ref_sha256`). This binds `preview`
 * and `commit` to the proposal's exact kind and document action without adding
 * a schema migration (DD-5 §3.3, §7.5, §12.2).
 */
export const DOCUMENT_PROPOSAL_CREATE_MARKER = refSha256('rh:proposal-kind:document:create');
export const DOCUMENT_PROPOSAL_RETIRE_MARKER = refSha256('rh:proposal-kind:document:retire');
export const DOCUMENT_PROPOSAL_RELEASE_MARKER = refSha256('rh:proposal-kind:document:review-release');

export function documentProposalMarkerFor(action: KnowledgeDocumentProposalAction): string {
  if (action === 'create') return DOCUMENT_PROPOSAL_CREATE_MARKER;
  if (action === 'retire') return DOCUMENT_PROPOSAL_RETIRE_MARKER;
  return DOCUMENT_PROPOSAL_RELEASE_MARKER;
}

function parseProposalKindMarker(
  marker: unknown,
): { kind: 'note'; documentAction?: undefined } | { kind: 'document'; documentAction: KnowledgeDocumentProposalAction } | null {
  if (marker === null || marker === undefined) return { kind: 'note' };
  if (marker === DOCUMENT_PROPOSAL_CREATE_MARKER) return { kind: 'document', documentAction: 'create' };
  if (marker === DOCUMENT_PROPOSAL_RETIRE_MARKER) return { kind: 'document', documentAction: 'retire' };
  if (marker === DOCUMENT_PROPOSAL_RELEASE_MARKER) return { kind: 'document', documentAction: 'review-release' };
  return null;
}

export type KnowledgeResolvedTargetKind = 'personal' | 'project' | 'group' | 'base' | 'public';

/** The proposing row that binds a preview or commit to its proposer (C.8 step 1, DD-5 §3.3, GQ5 / R2-B1). */
export interface KnowledgeProposalBinding {
  actingPrincipalId: string | null;
  sourceId: string | null;
  taskId: string | null;
  kind?: 'note' | 'document';
  documentAction?: KnowledgeDocumentProposalAction;
  resolvedKind: KnowledgeResolvedTargetKind;
  resolvedStableId: string | null;
}

export async function recordKnowledgeProposalTarget(input: {
  proposalId: string;
  sourceId: string;
  actingPrincipalId: string;
  resolvedKind: KnowledgeResolvedTargetKind;
  resolvedStableId: string | null;
}): Promise<void> {
  try {
    await pool.query(
      `INSERT INTO knowledge_write_proposal_targets
         (proposal_id, source_id, acting_principal_id, resolved_kind, resolved_stable_id)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5::uuid)
       ON CONFLICT (proposal_id) DO UPDATE
         SET resolved_kind = EXCLUDED.resolved_kind,
             resolved_stable_id = EXCLUDED.resolved_stable_id`,
      [
        input.proposalId,
        input.sourceId,
        input.actingPrincipalId,
        input.resolvedKind,
        input.resolvedStableId,
      ],
    );
  } catch (e) {
    throw new KnowledgeWriteAuditError(e);
  }
}

/**
 * Read the `proposed` outcome row of a proposal. The binding is the core's own
 * record — never the caller's claim — so a second principal of the same
 * Account cannot preview or commit a proposal it did not make.
 *
 * Proposal ids are minted by the SOURCE. A source that answered two different
 * proposals with one id would make "the newest row" an arbitrary choice, so
 * the binding exists only when every `proposed` row of the id agrees on who
 * proposed, where, in which task, and of which kind; anything else binds nothing.
 */
export async function readKnowledgeProposalBinding(proposalId: string): Promise<KnowledgeProposalBinding | null> {
  const result = await pool.query(
    `SELECT DISTINCT a.acting_principal_id, a.source_id, a.task_id, a.ref_sha256,
            t.resolved_kind, t.resolved_stable_id
       FROM knowledge_write_audit a
       JOIN knowledge_write_proposal_targets t
         ON t.proposal_id = a.proposal_id
        AND t.source_id = a.source_id
        AND t.acting_principal_id = a.acting_principal_id
      WHERE a.proposal_id = $1
        AND a.op = 'propose'
        AND a.phase = 'outcome'
        AND a.outcome = 'proposed'`,
    [proposalId],
  );
  if (result.rows.length !== 1) return null;
  const binding = result.rows[0];
  const kindInfo = parseProposalKindMarker(binding.ref_sha256);
  if (!kindInfo) return null;
  return {
    actingPrincipalId: binding.acting_principal_id === null ? null : String(binding.acting_principal_id),
    sourceId: binding.source_id === null ? null : String(binding.source_id),
    taskId: binding.task_id === null ? null : String(binding.task_id),
    kind: kindInfo.kind,
    ...(kindInfo.documentAction ? { documentAction: kindInfo.documentAction } : {}),
    resolvedKind: binding.resolved_kind as KnowledgeResolvedTargetKind,
    resolvedStableId: binding.resolved_stable_id === null ? null : String(binding.resolved_stable_id),
  };
}
