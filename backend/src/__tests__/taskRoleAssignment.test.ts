import fs from 'fs';
import path from 'path';
import { TaskManagerDB } from '../services/TaskManagerDB';
import { accessVehicleService } from '../services/AccessVehicleService';

jest.mock('../services/AuditService', () => ({ auditService: { record: jest.fn() } }));

const taskId = '11111111-1111-4111-8111-111111111111';
const principalId = '22222222-2222-4222-8222-222222222222';

describe('server-owned Task role assignment', () => {
  afterEach(() => jest.restoreAllMocks());

  it('updates a dedicated role column only after the migration columns exist', async () => {
    const materialize = jest.spyOn(accessVehicleService, 'materializeRole').mockResolvedValue([]);
    jest.spyOn(accessVehicleService, 'detachRole').mockResolvedValue(undefined);
    const query = jest.fn(async (sql: string, _params: unknown[]) => {
      if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql)) return { rows: [] };
      // RH-P3.C1: the role write now emits task.updated in its transaction.
      if (sql.includes('pg_advisory_xact_lock') || sql.startsWith('INSERT INTO feed_events')) return { rows: [] };
      if (sql.includes('FROM pg_attribute')) return { rows: [{ present: true }] };
      // Owner ruling E462 S4b: the lock also reads `verification_none`, which a Verifier clears.
      if (sql.includes('SELECT shepherd_principal_id, verifier_principal_id, verification_none'))
        return { rows: [{ shepherd_principal_id: null, verifier_principal_id: null, verification_none: false, account_owner_principal_id: null, owner_principal_id: null, project_id: null }] };
      if (sql.startsWith('UPDATE tasks SET')) return { rows: [{ id: taskId, project_id: null,
        owner_principal_id: null, shepherd_principal_id: null, verifier_principal_id: principalId }] };
      if (/SELECT id, kind, bound_task_id, legacy_identity FROM principals/.test(sql)) {
        return { rows: [{ id: 'p', kind: 'human', bound_task_id: null, legacy_identity: false }] };
      }
      // E1190 S3 (W3): no stored Verifier role profile, so the change matches.
      if (sql.includes("FROM task_role_profiles WHERE task_id = $1 AND role = 'verifier'")) return { rows: [] };
      if (sql.includes('FROM tasks t') && sql.includes('LEFT JOIN task_role_profiles trp_impl')) return { rows: [] };
      if (sql.includes('FROM services') || sql.includes('task_role_namings') || sql.includes('FROM approvals') || sql.includes('FROM task_role_profiles')) return { rows: [] };
      throw new Error(`unexpected query: ${sql}`);
    });
    const manager = new TaskManagerDB({
      query,
      connect: async () => ({ query, release: jest.fn() }),
    } as any);
    const assigner = { principalId, handle: 'fixture', role: 'admin', scopes: ['root'], authenticated: true,
      delegation: null } as any;
    await expect(manager.assignTaskRoles(taskId, { verifierPrincipalId: principalId },
      { principalId, handle: 'fixture', authMethod: 'system' }, undefined, assigner)).resolves.toBe('updated');
    expect(materialize).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      taskId, principalId, role: 'verifier', assigner,
    }));
    const update = query.mock.calls.find(([sql]) => String(sql).startsWith('UPDATE tasks SET'));
    expect(update?.[0]).toContain('verifier_principal_id');
    expect(update?.[0]).toContain('owner_principal_id <>');
    // Card 41e24358: a Verifier written through the roles surface records its
    // source as 'assigned' (migration 155), in the same UPDATE.
    expect(update?.[0]).toContain('verifier_source');
    expect(update?.[1]).toEqual([taskId, principalId, 'assigned']);
  });

  it('returns the stable self-review outcome when the guarded update refuses', async () => {
    const query = jest.fn(async (sql: string) => {
      if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql)) return { rows: [] };
      if (sql.includes('FROM pg_attribute')) return { rows: [{ present: true }] };
      if (sql.includes('SELECT shepherd_principal_id, verifier_principal_id, verification_none'))
        return { rows: [{ shepherd_principal_id: null, verifier_principal_id: null, verification_none: false, account_owner_principal_id: null, owner_principal_id: null, project_id: null }] };
      if (sql.startsWith('UPDATE tasks SET')) return { rows: [] };
      if (sql.startsWith('SELECT id, owner_principal_id')) {
        return { rows: [{ id: taskId, owner_principal_id: principalId }] };
      }
      if (/SELECT id, kind, bound_task_id, legacy_identity FROM principals/.test(sql)) {
        return { rows: [{ id: 'p', kind: 'human', bound_task_id: null, legacy_identity: false }] };
      }
      // E1190 S3 (W3): no stored Verifier role profile, so the change matches.
      if (sql.includes("FROM task_role_profiles WHERE task_id = $1 AND role = 'verifier'")) return { rows: [] };
      if (sql.includes('FROM tasks t') && sql.includes('LEFT JOIN task_role_profiles trp_impl')) return { rows: [] };
      if (sql.includes('FROM services') || sql.includes('task_role_namings') || sql.includes('FROM approvals') || sql.includes('FROM task_role_profiles')) return { rows: [] };
      throw new Error(`unexpected query: ${sql}`);
    });
    const manager = new TaskManagerDB({
      query,
      connect: async () => ({ query, release: jest.fn() }),
    } as any);
    await expect(manager.assignTaskRoles(taskId, { verifierPrincipalId: principalId })).resolves.toBe('self_review');
  });

  it('keeps role ids out of generic Task POST/PATCH', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'routes', 'tasks.ts'), 'utf8');
    expect(source).toContain('SERVER_WRITTEN_TASK_ROLE_FIELDS');
    expect(source).toContain("router.patch('/:id/roles'");
    // Card 41e24358 (Q2 (b), check F6): POST admits verifierPrincipalId alone,
    // through the create-only exception; PATCH keeps the plain refusal.
    expect(source.match(/rejectCallerWrittenTaskRoles\(req, res(, \{ create: true \})?\)/g)).toHaveLength(2);
    expect(source.match(/rejectCallerWrittenTaskRoles\(req, res, \{ create: true \}\)/g)).toHaveLength(1);
    expect(source).toContain("const CREATE_ONLY_TASK_ROLE_FIELDS: ReadonlySet<string> = new Set(['verifierPrincipalId', 'verificationNone', 'shepherdPrincipalId', 'accountOwnerPrincipalId', 'intendedAssigneePrincipalId', 'maxRunRetries']);");
    expect(source).toContain('CLAIMANT_VERIFIER_CONFLICT');
    expect(source).toContain('SERVICE_INVOKE_REQUIRED');
  });

  it('SD-L1: assignTaskRoles sets shepherd_source = explicit on assign and clears both without re-inheriting on null', async () => {
    const materialize = jest.spyOn(accessVehicleService, 'materializeRole').mockResolvedValue([]);
    const detach = jest.spyOn(accessVehicleService, 'detachRole').mockResolvedValue(undefined);
    const { auditService } = require('../services/AuditService');
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    let currentShepherd: string | null = null;
    const query = jest.fn(async (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params });
      if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql)) return { rows: [] };
      if (sql.includes('pg_advisory_xact_lock') || sql.startsWith('INSERT INTO feed_events')) return { rows: [] };
      if (sql.includes('FROM pg_attribute')) return { rows: [{ present: true }] };
      if (sql.includes('SELECT shepherd_principal_id, verifier_principal_id, verification_none')) {
        return { rows: [{ shepherd_principal_id: currentShepherd, verifier_principal_id: null, verification_none: false, account_owner_principal_id: null, owner_principal_id: null, project_id: null }] };
      }
      if (sql.startsWith('UPDATE tasks SET')) {
        return {
          rows: [{
            id: taskId,
            project_id: null,
            owner_principal_id: null,
            shepherd_principal_id: params[1] ?? null,
            verifier_principal_id: null,
            status: 'todo',
          }],
        };
      }
      if (/SELECT id, kind, bound_task_id, legacy_identity FROM principals/.test(sql)) {
        return { rows: [{ id: principalId, kind: 'human', bound_task_id: null, legacy_identity: false }] };
      }
      if (sql.includes('FROM tasks t') && sql.includes('LEFT JOIN task_role_profiles trp_impl')) return { rows: [] };
      if (sql.includes('FROM services') || sql.includes('task_role_namings') || sql.includes('FROM approvals') || sql.includes('FROM task_role_profiles')) return { rows: [] };
      throw new Error(`unexpected query: ${sql}`);
    });
    const manager = new TaskManagerDB({
      query,
      connect: async () => ({ query, release: jest.fn() }),
    } as any);
    const assigner = {
      principalId, handle: 'fixture', role: 'admin', scopes: ['root'], authenticated: true, delegation: null,
    } as any;

    await expect(manager.assignTaskRoles(
      taskId,
      { shepherdPrincipalId: principalId },
      { principalId, handle: 'fixture', authMethod: 'system' },
      undefined,
      assigner,
    )).resolves.toBe('updated');

    const assignUpdate = queries.find((c) => c.sql.startsWith('UPDATE tasks SET'));
    expect(assignUpdate?.sql).toContain('shepherd_principal_id = $2');
    expect(assignUpdate?.sql).toContain('shepherd_source = $3');
    expect(assignUpdate?.params).toEqual([taskId, principalId, 'explicit']);
    expect(materialize).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      taskId, principalId, role: 'shepherd', assigner,
    }));
    expect(auditService.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'task.lifecycle_override.roles',
      metadata: expect.objectContaining({ shepherdPrincipalId: principalId, shepherdSource: 'explicit' }),
    }), expect.anything());

    queries.length = 0;
    currentShepherd = principalId;
    await expect(manager.assignTaskRoles(
      taskId,
      { shepherdPrincipalId: null },
      { principalId, handle: 'fixture', authMethod: 'system' },
      undefined,
      assigner,
    )).resolves.toBe('updated');

    const clearUpdate = queries.find((c) => c.sql.startsWith('UPDATE tasks SET'));
    expect(clearUpdate?.sql).toContain('shepherd_principal_id = $2');
    expect(clearUpdate?.sql).toContain('shepherd_source = $3');
    expect(clearUpdate?.params).toEqual([taskId, null, null]);
    expect(detach).toHaveBeenCalledWith(expect.anything(), taskId, 'shepherd', expect.anything(), expect.any(String), principalId, undefined);
    expect(auditService.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'task.lifecycle_override.roles',
      metadata: expect.objectContaining({ shepherdPrincipalId: null, shepherdSource: null }),
    }), expect.anything());
  });

  it('SD-L1: OpenAPI, MCP schema/handler, and REST route admit shepherdPrincipalId: null', async () => {
    const specSource = fs.readFileSync(path.join(__dirname, '..', 'openapi', 'spec.ts'), 'utf8');
    expect(specSource).toContain("shepherdPrincipalId: { type: 'string', format: 'uuid', nullable: true }");

    const { MCP_TOOLS } = require('../mcp/registry');
    const inProcess = require('../mcp/inProcess');
    const dispatchSpy = jest.spyOn(inProcess, 'dispatchInProcess').mockResolvedValue({
      status: 200,
      body: { success: true, task: { id: taskId, shepherdPrincipalId: null, shepherdSource: null } },
      headers: {},
    });
    const rolesTool = MCP_TOOLS.find((t: any) => t.name === 'relayhall_task_roles_set');
    expect(rolesTool?.inputSchema?.properties?.shepherdPrincipalId).toEqual({ type: ['string', 'null'], format: 'uuid' });

    const result = await rolesTool.handler(
      { task: taskId, shepherdPrincipalId: null },
      { authorization: 'Bearer rh_dev_keyid01.secretsecretsecretsecret', toolName: 'relayhall_task_roles_set' },
    );
    expect(result.isError).toBeUndefined();
    expect(dispatchSpy).toHaveBeenCalledWith(expect.objectContaining({
      method: 'PATCH',
      path: `/tasks/${taskId}/roles`,
      body: { shepherdPrincipalId: null },
    }));
  });
});
