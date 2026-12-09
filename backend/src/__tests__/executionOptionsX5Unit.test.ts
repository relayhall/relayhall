/**
 * Execution Options v3.8 Slice X5 — unit & static contract tests (§7, §18 rows 14-15, 20).
 */
import fs from 'fs';
import path from 'path';
import {
  BUILT_TARGET_TYPES,
  CHANGE_TARGET_TYPES,
  OWNER_TIER_TARGETS,
  STORED_SESSION_TARGETS,
  TASK_EXECUTION_SETTINGS_TARGET,
} from '../utils/changeTargets';
import { getChangeTargetDefinition } from '../utils/changeTargetTable';
import { CHANGE_TARGET_CLASS } from '../utils/stepUpGrace';
import { UNRENDERED_CHANGE_TARGET_TYPES } from '../utils/cliHandoffActs';
import { HUMAN_ACT_CATALOGUE } from '../utils/humanActs';
import '../services/TaskExecutionChangeTargets';
import {
  TASK_EXECUTION_SETTINGS_FIELDS,
  taskExecutionSettingsStaleReason,
} from '../services/TaskExecutionChangeTargets';

const MIGRATIONS = path.join(__dirname, '..', 'migrations');

function vocabularyOf(file: string): string[] {
  const text = fs.readFileSync(file, 'utf8');
  const start = text.indexOf('ADD CONSTRAINT approvals_target_type_check');
  return [...text.slice(start, text.indexOf('));', start)).matchAll(/'([a-z_.]+)'/g)].map((m) => m[1]);
}

describe('Execution Options v3.8 X5 — task.execution_settings registration & migration 228 contract', () => {
  it('registers task.execution_settings across table, BUILT, OWNER_TIER, STORED_SESSION, H-class, and human acts', () => {
    expect(TASK_EXECUTION_SETTINGS_TARGET).toBe('task.execution_settings');
    expect(CHANGE_TARGET_TYPES).toContain('task.execution_settings');
    // F7-QUOTA S2 (card 5908f92c): principal.quota (migration 232) is the one named exemption from the raw 87.
    // Runner identity S1 (card 7ad3f3f0): connector.invoker_disclosure (migration 234) is the second named exemption.
    expect(CHANGE_TARGET_TYPES.filter((type) => type !== 'principal.quota' && type !== 'connector.invoker_disclosure')).toHaveLength(87);
    expect(CHANGE_TARGET_TYPES).toHaveLength(89);
    expect(BUILT_TARGET_TYPES).toContain('task.execution_settings');
    expect(OWNER_TIER_TARGETS).toContain('task.execution_settings');
    expect(STORED_SESSION_TARGETS).toContain('task.execution_settings');
    expect(CHANGE_TARGET_CLASS['task.execution_settings']).toBe('H');
    expect(UNRENDERED_CHANGE_TARGET_TYPES).toContain('task.execution_settings');

    const def = getChangeTargetDefinition('task.execution_settings');
    expect(def).toBeDefined();
    expect(def!.built).toBe(true);
    expect(def!.storedSession).toBe(true);
    expect(def!.destructive).toBe('never');
    expect(def!.decider.tier).toBe('owner');
    expect(def!.decider.admitsOwnerTier).toBe(true);
    expect(def!.selfDecision.mode).toBe('account_owner_or_admin');
    expect([...def!.fields]).toEqual([...TASK_EXECUTION_SETTINGS_FIELDS]);
    expect(HUMAN_ACT_CATALOGUE.some((r) => r.actId === 'T16' && r.targetType === 'task.execution_settings')).toBe(true);
  });

  it('migration 228 widens 219 by task.execution_settings (87 total), is replay-safe, and reserves 226/227/228', () => {
    const file219 = path.join(MIGRATIONS, '219_connector_selectability.sql');
    const file228 = path.join(MIGRATIONS, '228_execution_setting_change_requests.sql');
    const sql228 = fs.readFileSync(file228, 'utf8');
    expect(sql228).toContain('DROP CONSTRAINT IF EXISTS approvals_target_type_check');
    expect(sql228).toContain('ADD CONSTRAINT approvals_target_type_check');
    expect(sql228.replace(/--[^\n]*/g, '')).not.toMatch(/^\s*(COMMIT|BEGIN|ROLLBACK|START\s+TRANSACTION|END)\s*;/im);

    expect(vocabularyOf(file228)).toEqual([...vocabularyOf(file219), 'task.execution_settings']);
    // F7-QUOTA S2 (card 5908f92c): migration 232 appends principal.quota after 228; the one named exemption.
    // Runner identity S1 (card 7ad3f3f0): migration 234 appends connector.invoker_disclosure after 232; the second named exemption.
    expect(vocabularyOf(file228)).toEqual([...CHANGE_TARGET_TYPES].filter((type) => type !== 'principal.quota' && type !== 'connector.invoker_disclosure'));
    expect(vocabularyOf(path.join(MIGRATIONS, '232_principal_quota_overrides.sql'))).toEqual([...vocabularyOf(file228), 'principal.quota']);
    expect(vocabularyOf(path.join(MIGRATIONS, '234_invoker_provenance_and_disclosure.sql'))).toEqual([...vocabularyOf(path.join(MIGRATIONS, '232_principal_quota_overrides.sql')), 'connector.invoker_disclosure']);

    const reserved = fs.readFileSync(path.join(MIGRATIONS, 'RESERVED'), 'utf8');
    expect(reserved).toMatch(/^226\s+/m);
    expect(reserved).toMatch(/^227\s+/m);
    expect(reserved).toMatch(/^228\s+/m);
  });

  it('taskExecutionSettingsStaleReason detects terminal Task, Connector re-pin, and changed role settings', async () => {
    const baseBefore = {
      role: 'implementer',
      taskStatus: 'todo',
      projectId: '11111111-1111-4111-8111-111111111111',
      ownerIds: ['22222222-2222-4222-8222-222222222222'],
      serviceId: '33333333-3333-4333-8333-333333333333',
      descriptorVersion: 1,
      connectorCurrentDescriptorVersion: 1,
      unitRef: 'run',
      unitInputs: {},
      options: { mode: 'fast' },
      parameters: null,
      model: 'gpt-5',
      effort: 'medium',
      personalityId: null,
      executionWarrantId: null,
    };

    const mockClient = (overrides: Record<string, unknown>, currentVer = 1) => ({
      query: async (sql: string) => {
        if (sql.includes('FOR UPDATE')) return { rows: [{ id: '44444444-4444-4444-8444-444444444444' }] };
        if (sql.includes('FROM tasks t')) {
          return {
            rows: [{
              id: '44444444-4444-4444-8444-444444444444',
              status: overrides.taskStatus ?? 'todo',
              project_id: baseBefore.projectId,
              account_owner_principal_id: baseBefore.ownerIds[0],
              project_owner_principal_id: null,
              task_model: overrides.model !== undefined ? overrides.model : baseBefore.model,
              task_effort: overrides.effort !== undefined ? overrides.effort : baseBefore.effort,
              task_personality_id: null,
              execution_service_id: baseBefore.serviceId,
              execution_descriptor_version: overrides.descriptorVersion ?? 1,
              execution_profile: { unitRef: 'run', options: baseBefore.options },
              execution_warrant_id: null,
              shepherd_service_id: null,
              shepherd_current_version: null,
              verifier_service_id: null,
              verifier_current_version: null,
            }],
          };
        }
        if (sql.includes('FROM task_role_profiles')) return { rows: [] };
        if (sql.includes('SELECT current_descriptor_version FROM services')) {
          return { rows: [{ current_descriptor_version: currentVer }] };
        }
        return { rows: [] };
      },
    }) as any;

    expect(await taskExecutionSettingsStaleReason(mockClient({}, 1), { target_id: '44444444-4444-4444-8444-444444444444' }, { before: baseBefore })).toBeNull();
    expect(await taskExecutionSettingsStaleReason(mockClient({ taskStatus: 'completed' }, 1), { target_id: '44444444-4444-4444-8444-444444444444' }, { before: baseBefore })).toContain('completed');
    expect(await taskExecutionSettingsStaleReason(mockClient({ taskStatus: 'archived' }, 1), { target_id: '44444444-4444-4444-8444-444444444444' }, { before: baseBefore })).toContain('archived');
    expect(await taskExecutionSettingsStaleReason(mockClient({}, 2), { target_id: '44444444-4444-4444-8444-444444444444' }, { before: baseBefore })).toContain('re-pinned');
    expect(await taskExecutionSettingsStaleReason(mockClient({ effort: 'high' }, 1), { target_id: '44444444-4444-4444-8444-444444444444' }, { before: baseBefore })).toContain('settings changed');
  });

  it('V-186b: TaskExecutionChangeTargets refusal texts have no stale pre-X4 or pre-RB3 wording', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'services', 'TaskExecutionChangeTargets.ts'), 'utf8');
    expect(src).not.toMatch(/awaits X4|yet \(X4\)|until RB3/);
    expect(src).toContain('UNIT_INPUTS_IMPLEMENTER_ONLY');
    expect(src).toContain("unitInputs on task.execution_settings applies only to role 'implementer'");
    expect(src).toContain("executionWarrantId applies only to role 'implementer'");
  });
});
