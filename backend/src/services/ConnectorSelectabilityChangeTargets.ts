/**
 * ConnectorSelectabilityChangeTargets — SD-C1 / SD-C2 (§3(c), E1298, E1282, E1283):
 *   1. `task.connector_selection`    — proposal to name an `on_approval` Connector on a Task/Project/Phase role
 *   2. `service.selectability_share` — owner's request for administrator approval to mark a Connector `shared`
 */
import type { PoolClient } from 'pg';
import { pool } from '../db/connection';
import { defineChangeTarget } from '../utils/changeTargets';
import type { AuthorizationActor } from './AuthorizationService';
import { ApprovalError } from './ApprovalService';
import {
  canReadConnectorService,
  connectorSelectabilityService,
  currentRoleServiceId,
  resolveConnectorService,
  resolvePrincipalRoot,
  type NamingRole,
  type NamingTargetType,
} from './ConnectorSelectabilityService';
import { serviceRegistry } from './ServiceRegistry';
import { taskRoleProfileService, type DefaultScopeProfileRole, type NormalizedRoleProfile, type TaskProfileRole } from './TaskRoleProfileService';
import { taskContentConsentService, type ConsentRole } from './TaskContentConsentService';
import { assertVerifierProfileMatchesTask, VerifierProfileConnectorMismatchError } from './VerifierProfileConnector';
import { ProfileValidationError } from '../utils/executionProfile';

export const TASK_CONNECTOR_SELECTION_TARGET = 'task.connector_selection' as const;
export const SERVICE_SELECTABILITY_SHARE_TARGET = 'service.selectability_share' as const;

export const TASK_CONNECTOR_SELECTION_FIELDS = [
  'targetType', 'targetId', 'role', 'serviceId', 'profileTarget', 'profile', 'reason',
] as const;

export const SERVICE_SELECTABILITY_SHARE_FIELDS = ['reason'] as const;

const VALID_NAMING_ROLES: readonly NamingRole[] = ['implementer', 'shepherd', 'verifier'];
const VALID_TARGET_TYPES: readonly NamingTargetType[] = ['task', 'project', 'phase'];

function lower(value: string): string {
  return value.toLowerCase();
}

function refuse(
  status: number,
  code: string,
  message: string,
  subject: 'requester' | 'grantee' | 'decider' | 'editor' | 'target',
  clause: string,
  rule: string,
): ApprovalError {
  return new ApprovalError(status, code, message, { kind: 'change', clause: `section ${clause}`, subject, rule });
}

function extractServiceIdFromRow(row: { target_id?: unknown; change_spec?: unknown }): string | null {
  let spec: Record<string, any> | null = null;
  if (typeof row.change_spec === 'string') {
    try { spec = JSON.parse(row.change_spec); } catch { spec = null; }
  } else if (row.change_spec && typeof row.change_spec === 'object') {
    spec = row.change_spec as Record<string, any>;
  }
  const fromSpec = spec?.requested?.serviceId ?? spec?.before?.serviceId;
  if (typeof fromSpec === 'string' && fromSpec.trim()) return fromSpec.trim().toLowerCase();
  return typeof row.target_id === 'string' && row.target_id.trim() ? row.target_id.trim().toLowerCase() : null;
}

export async function taskConnectorSelectionDeciderAccount(
  q: { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> },
  row: { id: string; target_id?: unknown; change_spec?: unknown },
): Promise<string | null> {
  let serviceId = extractServiceIdFromRow(row);
  if (!serviceId) {
    const stored = await q.query('SELECT target_id, change_spec FROM approvals WHERE id = $1', [row.id]);
    if (stored.rows[0]) {
      serviceId = extractServiceIdFromRow(stored.rows[0]);
    }
  }
  if (!serviceId) return null;
  const svc = await resolveConnectorService(q, { serviceId });
  if (!svc || svc.ownerRootKind !== 'human' || !svc.ownerRootId) return null;
  return svc.ownerRootId;
}



export async function taskConnectorSelectionOwnerLift(
  q: { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> },
  targetId: string | null,
  approved: Record<string, any>,
  deciderId: string,
): Promise<boolean> {
  const serviceId = typeof approved?.serviceId === 'string' && approved.serviceId.trim()
    ? approved.serviceId.trim().toLowerCase()
    : (typeof targetId === 'string' && targetId.trim() ? targetId.trim().toLowerCase() : null);
  if (!serviceId) return false;
  const svc = await resolveConnectorService(q, { serviceId });
  if (!svc || svc.ownerRootKind !== 'human' || !svc.ownerRootId) return false;
  return svc.ownerRootId === lower(deciderId);
}

export function registerConnectorSelectabilityChangeTargets(): void {
  defineChangeTarget({
    type: TASK_CONNECTOR_SELECTION_TARGET,
    family: 'task',
    actIds: [],
    filerTier: 'user',
    decider: {
      tier: 'account',
      rule: "The Connector's owning human Account on its own stored login session (or an administrator login session when the Connector's owner is not a person), with step-up.",
    },
    storedSession: true,
    objectType: 'service',
    fields: [...TASK_CONNECTOR_SELECTION_FIELDS],
    narrowableFields: [],
    selfDecision: {
      mode: 'account_owner_or_admin',
      caseC: 'none',
      liftCaseA: taskConnectorSelectionOwnerLift,
    },
    slice: 'SD-C2',
    built: true,
    summary: 'Approve naming an on-approval Connector for a Task, Project, or Phase role',
    deciderAccount: taskConnectorSelectionDeciderAccount,
    resolve: async ({ input, change, ctx }) => {
      const targetTypeRaw = String(change.targetType ?? '');
      const targetIdRaw = String(change.targetId ?? '');
      const roleRaw = String(change.role ?? '');
      const serviceIdRaw = String(change.serviceId ?? input.targetId ?? '');
      if (!VALID_TARGET_TYPES.includes(targetTypeRaw as NamingTargetType)) {
        throw refuse(422, 'INVALID_ACCESS_REQUEST', 'targetType must be task, project, or phase', 'requester', '3(c)', 'valid naming target');
      }
      if (!VALID_NAMING_ROLES.includes(roleRaw as NamingRole)) {
        throw refuse(422, 'INVALID_ACCESS_REQUEST', 'role must be implementer, shepherd, or verifier', 'requester', '3(c)', 'valid naming role');
      }
      const targetType = targetTypeRaw as NamingTargetType;
      const role = roleRaw as NamingRole;
      if (targetType !== 'task' && role === 'implementer') {
        throw refuse(422, 'INVALID_ACCESS_REQUEST', 'Project and Phase defaults do not hold an implementer Connector', 'requester', '3(c)', 'valid default role');
      }
      const svc = await resolveConnectorService(pool, { serviceId: serviceIdRaw });
      const requesterActor: AuthorizationActor = ctx.filer ?? ctx.authorization ?? {
        principalId: String(ctx.actor?.principalId ?? ctx.accountId ?? ''),
        handle: String(ctx.actor?.handle ?? ''),
        role: ctx.role ?? 'user',
        scopes: null,
        authenticated: true,
      };
      if (!svc || !(await canReadConnectorService(pool, requesterActor, svc.id))) {
        throw refuse(404, 'TARGET_NOT_FOUND', 'service resolves to no readable Connector', 'target', '3(c)', 'conceal unreadable Connector');
      }
      if (svc.status === 'retired') {
        throw refuse(409, 'SERVICE_RETIRED', 'cannot propose a retired Connector', 'target', '3(c)', 'live Connector only');
      }
      const tbl = targetType === 'task' ? 'tasks' : targetType === 'project' ? 'projects' : 'phases';
      const obj = await pool.query(`SELECT id FROM ${tbl} WHERE id = $1::uuid`, [targetIdRaw]);
      if (obj.rows.length === 0) {
        throw refuse(404, 'TARGET_NOT_FOUND', `${targetType} target not found`, 'target', '3(c)', 'target must exist');
      }
      const profileTarget = Boolean(change.profileTarget);
      const profileSpec = change.profile && typeof change.profile === 'object' && !Array.isArray(change.profile)
        ? (change.profile as Record<string, unknown>)
        : null;
      const beforeSid = await currentRoleServiceId(pool, targetType, lower(targetIdRaw), role, profileTarget);
      return {
        targetType: TASK_CONNECTOR_SELECTION_TARGET,
        targetId: svc.id,
        targetObjects: null,
        grantee: null,
        before: { targetType, targetId: lower(targetIdRaw), role, serviceId: beforeSid },
        requested: {
          targetType,
          targetId: lower(targetIdRaw),
          role,
          serviceId: svc.id,
          ...(profileTarget ? { profileTarget: true } : {}),
          ...(profileSpec ? { profile: profileSpec } : {}),
          ...(targetType === 'task' ? { consentDigests: null } : {}),
          ...(typeof change.reason === 'string' && change.reason.trim() ? { reason: change.reason.trim() } : {}),
        },
        objects: [{ objectId: `service:${svc.id}`, ownerIds: svc.ownerRootId ? [lower(svc.ownerRootId)] : [] }],
        scope: {
          projectIds: targetType === 'project' ? [lower(targetIdRaw)] : [],
          reportIds: [],
          groupIds: [],
        },
        lifetime: null,
        subject: `${targetType} ${targetIdRaw} ${role} -> ${svc.name}`,
      };
    },
    stale: async (client: PoolClient, row: any, spec: Record<string, any>) => {
      const req = spec?.requested ?? {};
      const before = spec?.before ?? {};
      const targetType = String(req.targetType ?? '') as NamingTargetType;
      const targetId = String(req.targetId ?? '');
      const role = String(req.role ?? '') as NamingRole;
      const liveSid = await currentRoleServiceId(client, targetType, targetId, role, Boolean(req.profileTarget));
      const expectedBefore = before.serviceId ? lower(String(before.serviceId)) : null;
      if ((liveSid ?? null) !== expectedBefore) {
        return `target ${targetType} ${targetId} role ${role} changed since proposal (was ${expectedBefore ?? 'none'}, now ${liveSid ?? 'none'})`;
      }
      const svc = await resolveConnectorService(client, { serviceId: String(req.serviceId ?? row.target_id ?? '') });
      if (!svc || svc.status === 'retired') {
        return 'proposed Connector no longer exists or is retired';
      }
      return null;
    },
    apply: async (client: PoolClient, row: any, approved: Record<string, any>, input: any, actor: any) => {
      const targetType = String(approved.targetType) as NamingTargetType;
      const targetId = lower(String(approved.targetId));
      const role = String(approved.role) as NamingRole;
      const serviceId = lower(String(approved.serviceId));
      const svc = await resolveConnectorService(client, { serviceId });
      if (!svc || svc.status === 'retired') {
        throw refuse(409, 'SERVICE_RETIRED', 'Connector is retired', 'target', '3(c)', 'live Connector required');
      }
      const profileTarget = Boolean(approved.profileTarget);
      const profileSpec = (approved.profile && typeof approved.profile === 'object')
        ? (approved.profile as Record<string, any>)
        : null;
      if (profileTarget) {
        const desc = await client.query(
          `SELECT COALESCE(current_descriptor_version, 1) AS v FROM services WHERE id = $1::uuid`,
          [svc.id],
        );
        const fallbackVersion = Number(desc.rows[0]?.v ?? 1);
        const requesterId = String(row.requester_principal_id);
        if (targetType === 'task') {
          if (role === 'implementer') {
            const version = typeof profileSpec?.descriptorVersion === 'number' ? profileSpec.descriptorVersion : fallbackVersion;
            const { taskManagerDB } = require('./TaskManagerDB') as typeof import('./TaskManagerDB');
            const txActor = { principalId: requesterId, handle: actor?.handle ?? 'approval', authMethod: 'session' as const };
            const fakeTx = { client, actor: txActor, source: 'ordinary', afterCommit: () => undefined } as any;
            await taskManagerDB.updateTask(
              targetId,
              {
                executionProfile: {
                  serviceId: svc.id,
                  descriptorVersion: version,
                  ...(profileSpec?.unitRef !== undefined && profileSpec.unitRef !== null && profileSpec.unitRef !== '' ? { unitRef: String(profileSpec.unitRef) } : {}),
                  ...(profileSpec?.unitInputs !== undefined && profileSpec.unitInputs !== null ? { unitInputs: profileSpec.unitInputs } : {}),
                  options: (profileSpec?.options && typeof profileSpec.options === 'object' ? profileSpec.options : {}) as any,
                  ...(profileSpec?.parameters !== undefined ? { parameters: profileSpec.parameters } : {}),
                },
                executionServiceId: svc.id,
                executionDescriptorVersion: version,
              } as any,
              {
                ...txActor,
                authorization: input.authorization ?? {
                  principalId: requesterId,
                  handle: txActor.handle,
                  role: 'user',
                  scopes: null,
                  authenticated: true,
                },
              } as any,
              undefined,
              fakeTx,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              { approvalId: String(row.id), namedByPrincipalId: requesterId },
            );
          } else {
            const curRow = (await client.query(
              `SELECT model, effort, personality_id, unit_ref, unit_inputs, options, parameters FROM task_role_profiles WHERE task_id = $1::uuid AND role = $2`,
              [targetId, role],
            )).rows[0];
            const normProfile: NormalizedRoleProfile = {
              role: role as TaskProfileRole,
              serviceId: svc.id,
              descriptorVersion: typeof profileSpec?.descriptorVersion === 'number' ? profileSpec.descriptorVersion : fallbackVersion,
              unitRef: profileSpec?.unitRef !== undefined ? (profileSpec.unitRef ? String(profileSpec.unitRef) : null) : (curRow?.unit_ref ? String(curRow.unit_ref) : null),
              unitInputs: profileSpec?.unitInputs !== undefined
                ? ((profileSpec.unitInputs && typeof profileSpec.unitInputs === 'object' ? profileSpec.unitInputs : {}) as Record<string, string | number | boolean>)
                : ((curRow?.unit_inputs && typeof curRow.unit_inputs === 'object' ? curRow.unit_inputs : {}) as Record<string, string | number | boolean>),
              options: profileSpec?.options && typeof profileSpec.options === 'object' ? profileSpec.options : {},
              parameters: profileSpec?.parameters !== undefined ? profileSpec.parameters : null,
              model: profileSpec?.model !== undefined ? (profileSpec.model ? String(profileSpec.model) : null) : (curRow?.model ? String(curRow.model) : null),
              effort: profileSpec?.effort !== undefined ? (profileSpec.effort ? String(profileSpec.effort) as any : null) : (curRow?.effort ? String(curRow.effort) as any : null),
              personalityId: profileSpec?.personalityId !== undefined ? (profileSpec.personalityId ? String(profileSpec.personalityId) : null) : (curRow?.personality_id ? String(curRow.personality_id) : null),
            };
            try {
              if (role === 'verifier') {
                await assertVerifierProfileMatchesTask(client, targetId, svc.id);
              }
              await taskRoleProfileService.upsertTaskRoleProfile(client, targetId, normProfile, requesterId, {
                basis: 'approved',
                approvalId: String(row.id),
                namedByPrincipalId: requesterId,
              });
              if (role === 'shepherd') {
                await taskRoleProfileService.assertShepherdProfileConnectorMatch(client, targetId);
              }
            } catch (err) {
              if (err instanceof VerifierProfileConnectorMismatchError || err instanceof ProfileValidationError) {
                throw refuse(err.status, err.code, err.message, 'target', '3(c)', 'profile must match Task role');
              }
              throw err;
            }
          }
        } else {
          const curRow = (await client.query(
            `SELECT model, effort, personality_id, unit_ref, unit_inputs FROM scope_default_role_profiles WHERE scope_type = $1 AND scope_id = $2::uuid AND role = $3`,
            [targetType, targetId, role],
          )).rows[0];
          const normProfile: NormalizedRoleProfile = {
            role: role as DefaultScopeProfileRole,
            serviceId: svc.id,
            descriptorVersion: typeof profileSpec?.descriptorVersion === 'number' ? profileSpec.descriptorVersion : fallbackVersion,
            unitRef: profileSpec?.unitRef !== undefined ? (profileSpec.unitRef ? String(profileSpec.unitRef) : null) : (curRow?.unit_ref ? String(curRow.unit_ref) : null),
            unitInputs: profileSpec?.unitInputs !== undefined
              ? ((profileSpec.unitInputs && typeof profileSpec.unitInputs === 'object' ? profileSpec.unitInputs : {}) as Record<string, string | number | boolean>)
              : ((curRow?.unit_inputs && typeof curRow.unit_inputs === 'object' ? curRow.unit_inputs : {}) as Record<string, string | number | boolean>),
            options: profileSpec?.options && typeof profileSpec.options === 'object' ? profileSpec.options : {},
            parameters: profileSpec?.parameters !== undefined ? profileSpec.parameters : null,
            model: profileSpec?.model !== undefined ? (profileSpec.model ? String(profileSpec.model) : null) : (curRow?.model ? String(curRow.model) : null),
            effort: profileSpec?.effort !== undefined ? (profileSpec.effort ? String(profileSpec.effort) as any : null) : (curRow?.effort ? String(curRow.effort) as any : null),
            personalityId: profileSpec?.personalityId !== undefined ? (profileSpec.personalityId ? String(profileSpec.personalityId) : null) : (curRow?.personality_id ? String(curRow.personality_id) : null),
          };
          try {
            await taskRoleProfileService.setScopeDefaultRoleProfile(
              client,
              targetType,
              targetId,
              role as DefaultScopeProfileRole,
              normProfile,
              requesterId,
              { basis: 'approved', approvalId: String(row.id), namedByPrincipalId: requesterId },
            );
          } catch (err) {
            if (err instanceof VerifierProfileConnectorMismatchError || err instanceof ProfileValidationError) {
              throw refuse(err.status, err.code, err.message, 'target', '3(c)', 'verifier profile must match default verifier');
            }
            throw err;
          }
          if (targetType === 'project') {
            await client.query(`UPDATE projects SET revision = gen_random_uuid(), updated_at = NOW() WHERE id = $1::uuid`, [targetId]);
          } else {
            await client.query(`UPDATE phases SET revision = gen_random_uuid(), updated_at = NOW() WHERE id = $1::uuid`, [targetId]);
          }
        }
      } else if (targetType === 'task') {
        if (role === 'implementer') {
          const desc = await client.query(
            `SELECT COALESCE(current_descriptor_version, 1) AS v FROM services WHERE id = $1::uuid`,
            [svc.id],
          );
          const version = Number(desc.rows[0]?.v ?? 1);
          const { taskManagerDB } = require('./TaskManagerDB') as typeof import('./TaskManagerDB');
          const requesterId = String(row.requester_principal_id);
          const txActor = { principalId: requesterId, handle: actor?.handle ?? 'approval', authMethod: 'session' as const };
          const fakeTx = { client, actor: txActor, source: 'ordinary', afterCommit: () => undefined } as any;
          await taskManagerDB.updateTask(
            targetId,
            {
              executionProfile: { serviceId: svc.id, descriptorVersion: version, options: {} },
              executionServiceId: svc.id,
              executionDescriptorVersion: version,
            } as any,
            {
              ...txActor,
              authorization: input.authorization ?? {
                principalId: requesterId,
                handle: txActor.handle,
                role: 'user',
                scopes: null,
                authenticated: true,
              },
            } as any,
            undefined,
            fakeTx,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            { approvalId: String(row.id), namedByPrincipalId: requesterId },
          );
        } else {
          if (!svc.principalId) {
            throw refuse(422, 'INVALID_TASK_ROLE', 'Connector has no principal identity', 'target', '3(c)', 'Connector principal required');
          }
          const { taskManagerDB } = require('./TaskManagerDB') as typeof import('./TaskManagerDB');
          const assignActor = { principalId: String(actor?.principalId ?? row.requester_principal_id), handle: actor?.handle ?? 'approval' };
          const fakeTx = { client, actor: assignActor, source: 'ordinary', afterCommit: () => undefined } as any;
          const assignAuth = input.authorization ?? {
            principalId: assignActor.principalId,
            handle: assignActor.handle,
            role: 'admin',
            scopes: null,
            authenticated: true,
          };
          const outcome = await taskManagerDB.assignTaskRoles(
            targetId,
            role === 'shepherd' ? { shepherdPrincipalId: svc.principalId } : { verifierPrincipalId: svc.principalId },
            actor,
            fakeTx,
            assignAuth,
            undefined,
            { approvalId: String(row.id) },
            undefined,
            undefined,
            undefined,
            { approvalId: String(row.id), namedByPrincipalId: String(row.requester_principal_id) },
          );
          if (outcome !== 'updated') {
            throw refuse(409, 'TASK_ROLE_ASSIGNMENT_UNAVAILABLE', `could not apply approved Connector (${outcome})`, 'target', '3(c)', 'role assignment must succeed');
          }
        }
      } else {
        if (!svc.principalId) {
          throw refuse(422, 'INVALID_DEFAULT_ROLE', 'Connector has no principal identity', 'target', '3(c)', 'Connector principal required');
        }
        if (targetType === 'project') {
          if (role === 'shepherd') {
            await client.query(`UPDATE projects SET default_shepherd_principal_id = $2::uuid, revision = gen_random_uuid(), updated_at = NOW() WHERE id = $1::uuid`, [targetId, svc.principalId]);
          } else {
            await client.query(`UPDATE projects SET default_verifier_principal_id = $2::uuid, revision = gen_random_uuid(), updated_at = NOW() WHERE id = $1::uuid`, [targetId, svc.principalId]);
          }
        } else {
          if (role === 'shepherd') {
            await client.query(`UPDATE phases SET default_shepherd_principal_id = $2::uuid, revision = gen_random_uuid(), updated_at = NOW() WHERE id = $1::uuid`, [targetId, svc.principalId]);
          } else {
            await client.query(`UPDATE phases SET default_verifier_principal_id = $2::uuid, revision = gen_random_uuid(), updated_at = NOW() WHERE id = $1::uuid`, [targetId, svc.principalId]);
          }
        }
      }

      const specObj = typeof row.change_spec === 'string'
        ? (() => { try { return JSON.parse(row.change_spec); } catch { return null; } })()
        : (row.change_spec && typeof row.change_spec === 'object' ? row.change_spec : null);
      const beforeSid = typeof specObj?.before?.serviceId === 'string' && specObj.before.serviceId.trim()
        ? lower(specObj.before.serviceId.trim())
        : null;
      await connectorSelectabilityService.writeNaming(client, {
        targetType,
        targetId,
        role,
        serviceId: svc.id,
        namedByPrincipalId: String(row.requester_principal_id),
        basis: 'approved',
        approvalId: String(row.id),
      });
      // Shepherd Amendment 3 §2 & §6.3 (E1403): changing unit/inputs on the SAME Connector never counts as Task-text agreement.
      if (targetType === 'task' && (!beforeSid || beforeSid !== svc.id)) {
        await taskContentConsentService.recordFullConsentWithin(client, {
          taskId: targetId,
          role: role as ConsentRole,
          serviceId: svc.id,
          consentedByPrincipalId: input.deciderPrincipalId ?? String(actor?.principalId ?? row.decider_principal_id ?? row.requester_principal_id),
        });
      }
      await connectorSelectabilityService.supersedePendingProposals(client, {
        targetType,
        targetId,
        role,
        actor,
        exceptApprovalId: String(row.id),
      });

      return {
        after: { targetType, targetId, role, serviceId: svc.id, basis: 'approved' },
        effect: { targetType, targetId, role, serviceId: svc.id, approvalId: String(row.id) },
        revertAt: null,
      };
    },
  });

  defineChangeTarget({
    type: SERVICE_SELECTABILITY_SHARE_TARGET,
    family: 'service',
    actIds: [],
    filerTier: 'owner',
    decider: {
      tier: 'administrator',
      requiredScopes: ['services:write'],
      rule: 'Root or an administrator signed in to the dashboard with services:write, with step-up: marking a Connector shared requires administrator approval (Q9 B, E1283).',
    },
    storedSession: true,
    objectType: 'service',
    fields: [...SERVICE_SELECTABILITY_SHARE_FIELDS],
    narrowableFields: [],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'none',
    },
    slice: 'SD-C2',
    built: true,
    summary: 'Approve setting a Connector selectability mode to shared',
    resolve: async ({ input, change, ctx }) => {
      const serviceIdRaw = String(input.targetId ?? '');
      const svc = await resolveConnectorService(pool, { serviceId: serviceIdRaw });
      if (!svc) {
        throw refuse(404, 'TARGET_NOT_FOUND', 'service resolves to no Connector', 'target', '3(c)', 'Connector required');
      }
      if (svc.status === 'retired') {
        throw refuse(409, 'SERVICE_RETIRED', 'cannot share a retired Connector', 'target', '3(c)', 'live Connector required');
      }
      if (svc.ownerRootKind === 'human' && svc.ownerRootId) {
        const callerId = String(ctx.accountId ?? ctx.filer?.principalId ?? ctx.actor?.principalId ?? '');
        const callerRoot = callerId ? await resolvePrincipalRoot(pool, callerId) : null;
        if (!callerRoot || callerRoot.rootKind !== 'human' || lower(callerRoot.rootId) !== lower(svc.ownerRootId)) {
          throw refuse(403, 'SERVICE_SHARE_OWNER_ONLY', 'only the Connector owner may request sharing', 'requester', '3(c)', 'owner requests share');
        }
      }
      return {
        targetType: SERVICE_SELECTABILITY_SHARE_TARGET,
        targetId: svc.id,
        targetObjects: null,
        grantee: null,
        before: { selectability: svc.selectability },
        requested: {
          ...(typeof change.reason === 'string' && change.reason.trim() ? { reason: change.reason.trim() } : {}),
          selectability: 'shared',
        },
        objects: [{ objectId: `service:${svc.id}`, ownerIds: svc.ownerRootId ? [lower(svc.ownerRootId)] : [] }],
        scope: { projectIds: [], reportIds: [], groupIds: [] },
        lifetime: null,
        subject: `Share Connector ${svc.name} (${svc.slug})`,
      };
    },
    apply: async (client: PoolClient, row: any, _approved: Record<string, any>, input: any, actor: any) => {
      const svcId = String(row.target_id);
      const current = await serviceRegistry.getByIdOrSlug(svcId, client);
      const updated = await serviceRegistry.setSelectability(
        svcId,
        'shared',
        current.revision,
        input.deciderPrincipalId ? String(input.deciderPrincipalId) : (actor?.principalId ?? null),
        {
          transaction: client,
          auditActor: actor,
          auditMetadata: { viaApprovalId: String(row.id) },
        },
      );
      return {
        after: { selectability: updated.selectability },
        effect: { serviceId: updated.id, selectability: updated.selectability },
        revertAt: null,
      };
    },
  });
}

registerConnectorSelectabilityChangeTargets();
