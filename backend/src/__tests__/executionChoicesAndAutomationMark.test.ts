import fs from 'fs';
import path from 'path';
import {
  EXECUTION_CHOICES_ENFORCE_STEP_UP_ACTION,
  EXECUTION_CHOICES_SETTINGS_STEP_UP_TARGET,
  executionChoicesSettingsService,
} from '../services/ExecutionChoicesSettingsService';
import { serviceRegistry, ServiceRegistryError } from '../services/ServiceRegistry';
import { stepUpService, StepUpError } from '../services/StepUpService';
import { executionDriftService } from '../services/ExecutionDriftService';

const ADMIN_PID = '00000000-0000-4000-8000-000000000001';
const OWNER_PID = '11111111-1111-4111-8111-111111111111';
const NON_PERSON_ACCT = '22222222-2222-4222-8222-222222222222';
const SERVICE_ID = '33333333-3333-4333-8333-333333333333';
const CONNECTOR_PID = '44444444-4444-4444-8444-444444444444';

describe('X3 — ExecutionChoicesSettingsService (Q10a / §9 / §18 row 13)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('reads executionChoicesEnforced = false by default', async () => {
    const q = {
      query: async () => ({
        rows: [{ execution_choices_enforced: false, updated_by_principal_id: null, updated_at: null }],
      }),
    };
    expect(await executionChoicesSettingsService.getSettings(q)).toEqual({
      executionChoicesEnforced: false,
      updatedByPrincipalId: null,
      updatedAt: null,
    });
    expect(await executionChoicesSettingsService.isEnforced(q)).toBe(false);
  });

  test('setEnforcementSwitch requires valid single-use step-up and writes execution_choices.enforce audit row', async () => {
    const queries: Array<{ sql: string; params?: unknown[] }> = [];
    let current = false;
    const mockClient: any = {
      query: async (sql: string, params?: unknown[]) => {
        queries.push({ sql, params });
        if (sql.includes('SELECT execution_choices_enforced')) {
          return { rows: [{ execution_choices_enforced: current, updated_by_principal_id: null, updated_at: null }] };
        }
        if (sql.includes('UPDATE execution_choices_settings')) {
          current = Boolean(params?.[0]);
          return {
            rows: [{
              execution_choices_enforced: current,
              updated_by_principal_id: ADMIN_PID,
              updated_at: '2026-12-04T20:00:00.000Z',
            }],
          };
        }
        if (sql.includes('INSERT INTO audit_events')) {
          return { rows: [] };
        }
        return { rows: [] };
      },
    };

    // Missing step-up refuses before any DB write
    await expect(executionChoicesSettingsService.setEnforcementSwitch(mockClient, {
      enforced: true,
      actorPrincipalId: ADMIN_PID,
      auditActor: { principalId: ADMIN_PID, handle: 'admin', authMethod: 'session' },
    })).rejects.toMatchObject({ code: 'STEP_UP_REQUIRED', status: 403 });
    expect(queries.some((q) => q.sql.includes('UPDATE execution_choices_settings'))).toBe(false);

    const consumeSpy = jest.spyOn(stepUpService, 'consume').mockResolvedValue({
      tokenId: 'tok-1',
      method: 'password',
      actedAt: '2026-12-04T20:00:00.000Z',
    } as any);

    const onRes = await executionChoicesSettingsService.setEnforcementSwitch(mockClient, {
      enforced: true,
      actorPrincipalId: ADMIN_PID,
      stepUpToken: 'valid-token',
      auditActor: { principalId: ADMIN_PID, handle: 'admin', authMethod: 'session' },
    });
    expect(onRes.executionChoicesEnforced).toBe(true);
    expect(consumeSpy).toHaveBeenCalledWith(mockClient, {
      token: 'valid-token',
      principalId: ADMIN_PID,
      action: EXECUTION_CHOICES_ENFORCE_STEP_UP_ACTION,
      targetId: EXECUTION_CHOICES_SETTINGS_STEP_UP_TARGET,
    });
    expect(queries.some((q) => q.sql.includes('INSERT INTO audit_events'))).toBe(true);
  });
});

describe('X3 — ServiceRegistry automation mark & live principal lookup (§2, §2.1, §10 row 24)', () => {
  test('isPrincipalAutomationMarked respects person vs non-person owners and never marks human or agent principals', async () => {
    const qFor = (row: Record<string, unknown> | null) => ({
      query: async () => ({ rows: row ? [row] : [] }),
    });

    expect(await serviceRegistry.isPrincipalAutomationMarked(null)).toBe(false);
    expect(await serviceRegistry.isPrincipalAutomationMarked('not-a-uuid')).toBe(false);
    expect(await serviceRegistry.isPrincipalAutomationMarked(OWNER_PID, qFor({
      principal_kind: 'human', legacy_identity: false, service_kind: null, automation_marked: false, owner_kind: 'human',
    }))).toBe(false);
    expect(await serviceRegistry.isPrincipalAutomationMarked(CONNECTOR_PID, qFor({
      principal_kind: 'agent', legacy_identity: false, service_kind: null, automation_marked: false, owner_kind: 'service',
    }))).toBe(false);
    expect(await serviceRegistry.isPrincipalAutomationMarked(CONNECTOR_PID, qFor({
      principal_kind: 'service', legacy_identity: false, service_kind: 'connector', automation_marked: false, owner_kind: 'human',
    }))).toBe(false);
    expect(await serviceRegistry.isPrincipalAutomationMarked(CONNECTOR_PID, qFor({
      principal_kind: 'service', legacy_identity: false, service_kind: 'connector', automation_marked: true, owner_kind: 'human',
    }))).toBe(true);
    expect(await serviceRegistry.isPrincipalAutomationMarked(CONNECTOR_PID, qFor({
      principal_kind: 'service', legacy_identity: false, service_kind: 'connector', automation_marked: false, owner_kind: 'service',
    }))).toBe(true);
  });

  test('MCP registry exposes read-only relayhall_service_execution_choices_settings_get and zero automation-mark or switch write tools', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { MCP_TOOLS } = require('../mcp/registry');
    const names = (MCP_TOOLS as Array<{ name: string }>).map((t) => t.name);
    const readTool = (MCP_TOOLS as Array<any>).find((t) => t.name === 'relayhall_service_execution_choices_settings_get');
    expect(readTool).toBeDefined();
    expect(readTool.plane).toBe('introspection');
    expect(readTool.readOnly).toBe(true);
    expect(readTool.scope).toBe('services:read');
    expect(names.some((n) => n.includes('automation_mark') || n.includes('execution_choices_enforce') || n.includes('execution_choices_settings_set'))).toBe(false);
  });

  test('migration 226 is additive, starts automation_marked=FALSE, and initializes execution_choices_enforced=FALSE', () => {
    const sql = fs.readFileSync(
      path.join(process.cwd(), 'src/migrations/226_execution_choices_and_automation_mark.sql'),
      'utf8',
    );
    expect(sql).toMatch(/ADD COLUMN IF NOT EXISTS automation_marked BOOLEAN NOT NULL DEFAULT FALSE/i);
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS execution_choices_settings/i);
    expect(sql).toMatch(/execution_choices_enforced BOOLEAN NOT NULL DEFAULT FALSE/i);
    expect(sql).toMatch(/VALUES\s*\(\s*TRUE\s*,\s*FALSE\s*\)/i);
  });

  test('StepUpError & ServiceRegistryError types stay exported cleanly', () => {
    expect(new ServiceRegistryError(422, 'AUTOMATION_MARK_NON_PERSON_IMMUTABLE', 'immutable').code).toBe('AUTOMATION_MARK_NON_PERSON_IMMUTABLE');
    expect(StepUpError).toBeDefined();
    expect(NON_PERSON_ACCT).toHaveLength(36);
    expect(SERVICE_ID).toHaveLength(36);
  });
});

describe('E1543 Gap EC-1 — ExecutionChoicesSettingsService.preflightEnforcementSwitch', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('aggregates would-refuse audit rows without secrets and filters open tasks, defaults, and blueprints to NEVER_OFFERED or model/effort drift', async () => {
    const taskId = '55555555-5555-4555-8555-555555555555';
    const projId = '66666666-6666-4666-8666-666666666666';
    const bpId = '77777777-7777-4777-8777-777777777777';

    jest.spyOn(executionDriftService, 'driftedRolesForTasks').mockResolvedValue(new Map([
      [taskId, [
        {
          role: 'implementer',
          serviceId: SERVICE_ID,
          classes: ['CHOICE_WITHDRAWN', 'NEVER_OFFERED'],
          pinnedVersion: 1,
          currentVersion: 2,
          blocksAutoRun: true,
          items: [
            { class: 'CHOICE_WITHDRAWN', address: 'option=fast', legacyLabel: 'Fast mode', field: 'options.fast' } as any,
            { class: 'NEVER_OFFERED', address: 'option=legacy_flag', legacyLabel: 'Legacy flag', field: 'options.legacy_flag' } as any,
            { class: 'CHOICE_WITHDRAWN', address: 'model=gpt-old', legacyLabel: 'GPT Old', field: 'model', heldValue: 'gpt-old' } as any,
          ],
        },
        {
          role: 'verifier',
          serviceId: SERVICE_ID,
          classes: ['CHOICE_WITHDRAWN'],
          pinnedVersion: 1,
          currentVersion: 2,
          blocksAutoRun: false,
          items: [
            { class: 'CHOICE_WITHDRAWN', address: 'option=fast', legacyLabel: 'Fast mode', field: 'options.fast' } as any,
          ],
        },
      ]],
    ]));

    jest.spyOn(executionDriftService, 'driftedScopeDefaults').mockResolvedValue([
      {
        role: 'shepherd',
        serviceId: SERVICE_ID,
        classes: ['NEVER_OFFERED'],
        pinnedVersion: null,
        currentVersion: 2,
        blocksAutoRun: true,
        items: [
          { class: 'NEVER_OFFERED', address: 'effort=max', legacyLabel: 'Max effort', field: 'effort' } as any,
        ],
      },
    ]);

    jest.spyOn(executionDriftService, 'judgeBlueprintDocument').mockResolvedValue([
      {
        taskKey: 'implement',
        role: 'implementer',
        field: 'defaults.executionProfile.service',
        serviceId: SERVICE_ID,
        connectorName: 'My Connector',
        checkedAtSetup: false,
        classes: ['NEVER_OFFERED'],
        items: [
          { class: 'NEVER_OFFERED', address: 'model=claude-old', legacyLabel: 'Claude Old', field: 'defaults.model' },
        ],
        blocksAutoRun: true,
      },
    ]);

    const q = {
      query: async (sql: string) => {
        if (sql.includes('FROM execution_choices_settings')) {
          return { rows: [{ execution_choices_enforced: false, updated_by_principal_id: null, updated_at: null }] };
        }
        if (sql.includes('COUNT(*)::int AS c')) {
          return { rows: [{ c: 2 }] };
        }
        if (sql.includes('FROM audit_events')) {
          return {
            rows: [
              {
                id: 'aud-1',
                occurred_at: '2026-12-09T10:00:00.000Z',
                resource_type: 'task',
                resource_id: taskId,
                metadata: { reason: 'AGENT_UNIT_INPUT_REQUEST_REQUIRED', role: 'implementer', serviceId: SERVICE_ID },
              },
              {
                id: 'aud-2',
                occurred_at: '2026-12-09T09:00:00.000Z',
                resource_type: 'task',
                resource_id: taskId,
                metadata: {
                  role: 'shepherd',
                  serviceId: SERVICE_ID,
                  findings: [{ code: 'MODEL_UNOFFERED', field: 'model', value: 'TOP_SECRET_UNIT_VALUE' }],
                },
              },
            ],
          };
        }
        if (sql.includes('FROM tasks')) {
          return { rows: [{ id: taskId, title: 'Ship Feature', status: 'todo' }] };
        }
        if (sql.includes('FROM scope_default_role_profiles')) {
          return { rows: [{ scope_type: 'project', scope_id: projId, scope_name: 'Alpha Project', scope_status: 'active' }] };
        }
        if (sql.includes('FROM blueprints')) {
          return { rows: [{ id: bpId, key: 'bp-alpha', version: 1, document: { tasks: [] } }] };
        }
        if (sql.includes('FROM services WHERE id = ANY')) {
          return { rows: [{ id: SERVICE_ID, slug: 'my-conn', name: 'My Connector' }] };
        }
        return { rows: [] };
      },
    };

    const report = await executionChoicesSettingsService.preflightEnforcementSwitch(q);
    expect(report.executionChoicesEnforced).toBe(false);
    expect(report.windowDays).toBe(30);
    expect(report.counts).toEqual({
      wouldRefuseAuditCount: 2,
      wouldRefuseByReason: {
        AGENT_UNIT_INPUT_REQUEST_REQUIRED: 1,
        MODEL_UNOFFERED: 1,
      },
      affectedOpenTaskCount: 1,
      affectedDefaultCount: 1,
      affectedBlueprintCount: 1,
      totalAffectedHolders: 3,
    });
    expect(JSON.stringify(report)).not.toContain('TOP_SECRET_UNIT_VALUE');
    expect(report.recentWouldRefuseSamples[1]).toMatchObject({
      id: 'aud-2',
      reason: 'MODEL_UNOFFERED',
      role: 'shepherd',
      field: 'model',
    });
    expect(report.affectedOpenTasks).toHaveLength(1);
    expect(report.affectedOpenTasks[0].findings.map((f) => f.address)).toEqual([
      'option=legacy_flag',
      'model=gpt-old',
    ]);
    expect(report.affectedDefaults[0]).toMatchObject({
      targetType: 'project_default',
      targetId: projId,
      targetTitle: 'Alpha Project',
      role: 'shepherd',
    });
    expect(report.affectedBlueprints[0]).toMatchObject({
      targetType: 'blueprint',
      targetId: bpId,
      targetTitle: 'bp-alpha v1',
      taskKey: 'implement',
    });
  });
});
