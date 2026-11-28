/**
 * KnowledgeRepositoryRebuildChangeTarget.ts - the `knowledge.repository_rebuild`
 * target of the universal change request (CodeMap design v2, sections 4.3 and
 * 5.5, slice RM-1b; owner ruling E961(b), Q2 option A; migration 202).
 *
 * Rebuild now is a person's act on a login session with the step-up
 * `knowledge.repository.rebuild` (POST /knowledge-repositories/:id/rebuild).
 * A Connector or Agent never performs it (E700): it FILES this request, about
 * ONE repository record named by targetId, with the change `{}` and no
 * grantee. The filer reads the record through the record family's own
 * concealment.
 *
 * It is decided on /approvals with the decision's step-up by root, an
 * administrator login session, or an owner of the record (its owner or
 * registrant, or a live owner of a Group it is attached to: the change's
 * object names them as its owners). The requester's own Account never
 * decides its own request (no case (a) lift). The decision runs the direct
 * act's own core (`rebuildProblem`, then `writeRebuild`) in the decide
 * transaction: one queued rebuild per repository and the daily ceiling are
 * re-checked at apply.
 */
import { pool } from '../db/connection';
import { ApprovalError } from './ApprovalService';
import { defineChangeTarget } from '../utils/changeTargets';
import type { AuditActor } from './AuditService';
import {
  KnowledgeRepositoryError, knowledgeRepositoryService, type RepositoryRow,
} from './KnowledgeRepositoryService';
import { readableForFiler } from './KnowledgeRepositoryChangeTargets';

export const REPOSITORY_REBUILD_TARGET = 'knowledge.repository_rebuild' as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const lower = (value: string): string => value.toLowerCase();

type Subject = 'requester' | 'grantee' | 'decider' | 'editor' | 'target';

function refuse(status: number, code: string, message: string, subject: Subject, rule: string): ApprovalError {
  return new ApprovalError(status, code, message, { kind: 'change', clause: 'CodeMap design v2 section 4.3', subject, rule });
}

function asRefusal(e: unknown, subject: Subject): unknown {
  if (e instanceof KnowledgeRepositoryError) return refuse(e.status, e.code, e.message, subject, 'the rebuild act admits the change');
  return e;
}

const extractStepUp = (input: any): { tokenId: string; method: string } => ({
  tokenId: String(input?.stepUp?.tokenId ?? input?.evidence?.tokenId ?? ''),
  method: String(input?.stepUp?.method ?? input?.evidence?.method ?? 'password'),
});

/** The owners the change's one object names: the owner, the registrant and every attached Group (whose live owners decide). */
async function ownerIdsOf(q: { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> }, record: RepositoryRow): Promise<string[]> {
  const groups = (await q.query(
    `SELECT target_id FROM knowledge_repository_attachments WHERE repository_id = $1 AND target_type = 'group' ORDER BY target_id`,
    [record.id])).rows.map((row: any) => lower(String(row.target_id)));
  return [...new Set([lower(String(record.owner_principal_id ?? record.registrant)), lower(String(record.registrant)), ...groups])];
}

async function resolveRebuild({ input, change, ctx }: { input: any; change: Record<string, unknown>; ctx: any }) {
  const extra = Object.keys(change).sort();
  if (extra.length > 0) {
    throw refuse(422, 'INVALID_ACCESS_REQUEST', `a ${REPOSITORY_REBUILD_TARGET} change carries nothing (got ${extra.join(', ')})`, 'requester',
      `the ${REPOSITORY_REBUILD_TARGET} spec is {}`);
  }
  if (typeof input.targetId !== 'string' || !UUID.test(input.targetId)) {
    throw refuse(422, 'INVALID_ACCESS_REQUEST', 'a knowledge-repository change names its record id as targetId', 'requester',
      'the target is one repository record');
  }
  const record = await readableForFiler(pool, ctx.filer, ctx.accountId, input.targetId);
  if (record.state === 'unregistered') {
    throw refuse(409, 'REPOSITORY_UNREGISTERED', 'This knowledge repository is unregistered', 'target', 'an unregistered record is terminal');
  }
  if (!record.enabled || record.state === 'disabled') {
    throw refuse(409, 'REPOSITORY_DISABLED', 'This knowledge repository is disabled: enable it first', 'target', 'only an enabled record is rebuilt');
  }
  return {
    targetType: REPOSITORY_REBUILD_TARGET, targetId: record.id, targetObjects: null, grantee: null,
    before: { state: record.state, enabled: record.enabled, url: record.url, serviceId: record.service_id },
    requested: { rebuild: true },
    objects: [{ objectId: `${lower(record.id)}:rebuild`, ownerIds: await ownerIdsOf(pool, record) }],
    scope: { projectIds: [], reportIds: [], groupIds: [] }, lifetime: null,
    subject: `${REPOSITORY_REBUILD_TARGET} of ${record.display_name}`,
    facts: { repositoryId: record.id, serviceId: record.service_id, displayName: record.display_name, url: record.url },
  };
}

async function staleRebuild(client: any, row: any, spec: Record<string, any>): Promise<string | null> {
  const record = (await client.query('SELECT * FROM knowledge_repositories WHERE id = $1 FOR UPDATE', [String(row.target_id)])).rows[0] as RepositoryRow | undefined;
  if (!record) return 'the repository record no longer exists';
  if (record.state === 'unregistered') return 'the repository was unregistered';
  if (!record.enabled || record.state === 'disabled') return 'the repository was disabled';
  if ((spec.before?.url ?? record.url) !== record.url) return 'its url changed';
  return null;
}

async function applyRebuild(client: any, row: any, _approved: Record<string, any>, input: any, actor: AuditActor) {
  try {
    const record = (await client.query('SELECT * FROM knowledge_repositories WHERE id = $1 FOR UPDATE', [String(row.target_id)])).rows[0] as RepositoryRow | undefined;
    if (!record) throw new KnowledgeRepositoryError(404, 'REPOSITORY_NOT_FOUND', 'No such knowledge repository');
    const problem = await knowledgeRepositoryService.rebuildProblem(client, record);
    if (problem) throw problem;
    const rebuild = await knowledgeRepositoryService.writeRebuild(client, record, {
      actor, approvalId: String(row.id), evidence: { stepUp: extractStepUp(input) },
    });
    return { after: { syncState: rebuild.syncState }, effect: { repositoryId: record.id, serviceId: record.service_id, rebuild }, revertAt: null };
  } catch (e) {
    throw asRefusal(e, 'decider');
  }
}

defineChangeTarget({
  type: REPOSITORY_REBUILD_TARGET, family: 'repository', actIds: ['RP7'], filerTier: 'user',
  decider: {
    tier: 'owner', admitsOwnerTier: true, requiredScopes: ['knowledge-repositories:write'],
    rule: "Root, an administrator signed in to the dashboard, the repository's owner or registrant, or a live owner of a Group it is attached to, with step-up.",
  },
  storedSession: true, objectType: 'repository', fields: [], narrowableFields: [],
  selfDecision: { mode: 'account_owner_or_admin', caseC: 'none' }, built: true,
  summary: "Rebuild a knowledge repository's code map now",
  resolve: resolveRebuild, stale: staleRebuild, apply: applyRebuild,
});
