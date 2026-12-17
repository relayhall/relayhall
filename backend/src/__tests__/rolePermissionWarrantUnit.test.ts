import {
  resolveRolePermissionEntry,
  type RolePermissionWarrantSummary,
} from '../services/RolePermissionService';
import { validateRoleProfileInput } from '../services/TaskRoleProfileService';
import fs from 'fs';
import path from 'path';
import { reconcileOnConnectorChange, redactClearedPreviousValues } from '../utils/executionOptionsPolicy';
import { isShepherdRolesPatch } from '../utils/taskRoleActShapes';

const IMPL_PID = '33333333-3333-4333-8333-333333333333';
const W_1 = '77777777-7777-4777-8777-777777777771';

function makeNamed(status: string): RolePermissionWarrantSummary & { holderPrincipalId: string } {
  return {
    id: W_1,
    name: 'Named Warrant',
    status,
    expiresAt: '2030-01-01T00:00:00.000Z',
    holderPrincipalId: IMPL_PID,
  };
}

describe('RB3 (§8.3, §8.2, §18 rows 16-17): role Warrant resolution, defaults, reset & act shapes', () => {
  test('§18 row 17: named Warrant renders mode=warrant for visible callers even when revoked/suspended/expired and strips identity for concealed callers', async () => {
    for (const status of ['active', 'revoked', 'suspended', 'expired']) {
      const visible = await resolveRolePermissionEntry({
        role: 'shepherd',
        connectorPrincipalId: IMPL_PID,
        connectorActive: true,
        candidates: [],
        canSeeHolder: async () => true,
        namedWarrant: makeNamed(status),
      });
      expect(visible).toEqual({
        mode: 'warrant',
        warrant: {
          id: W_1,
          name: 'Named Warrant',
          status,
          expiresAt: '2030-01-01T00:00:00.000Z',
        },
      });

      const hidden = await resolveRolePermissionEntry({
        role: 'shepherd',
        connectorPrincipalId: IMPL_PID,
        connectorActive: true,
        candidates: [],
        canSeeHolder: async () => false,
        namedWarrant: makeNamed(status),
      });
      expect(hidden).toEqual({ mode: 'warrant' });
      expect(Object.keys(hidden)).toEqual(['mode']);
    }
  });

  test('Subtask 2087778: scope defaults and roleProfiles accept valid warrantId UUID or null and refuse malformed UUIDs', async () => {
    const client = { query: jest.fn(async () => ({ rows: [] })) } as any;
    const actor = { principalId: 'u1', handle: 'alice', role: 'user', scopes: ['tasks:write'], authenticated: true } as any;

    const defaultValid = await validateRoleProfileInput(
      client,
      'shepherd',
      { warrantId: W_1.toUpperCase() },
      actor,
      'defaultRoleProfiles.shepherd',
    );
    expect(defaultValid.warrantId).toBe(W_1);
    expect(defaultValid.presentFields?.has('warrantId')).toBe(true);

    const defaultCleared = await validateRoleProfileInput(
      client,
      'implementer',
      { warrantId: null },
      actor,
      'defaultRoleProfiles.implementer',
    );
    expect(defaultCleared.warrantId).toBeNull();
    expect(defaultCleared.presentFields?.has('warrantId')).toBe(true);

    await expect(
      validateRoleProfileInput(client, 'shepherd', { warrantId: 'not-a-uuid' }, actor, 'defaultRoleProfiles.shepherd'),
    ).rejects.toMatchObject({ status: 422, code: 'INVALID_WARRANT_ID' });

    await expect(
      validateRoleProfileInput(client, 'shepherd', { warrantId: 'not-a-uuid' }, actor, 'roleProfiles.shepherd'),
    ).rejects.toMatchObject({ status: 422, code: 'INVALID_WARRANT_ID' });

    const valid = await validateRoleProfileInput(
      client,
      'shepherd',
      { warrantId: W_1.toUpperCase() },
      actor,
      'roleProfiles.shepherd',
    );
    expect(valid.warrantId).toBe(W_1);
    expect(valid.presentFields?.has('warrantId')).toBe(true);

    const cleared = await validateRoleProfileInput(
      client,
      'verifier',
      { warrantId: null },
      actor,
      'roleProfiles.verifier',
    );
    expect(cleared.warrantId).toBeNull();
    expect(cleared.presentFields?.has('warrantId')).toBe(true);
  });

  test('§8.2 / §18 row 16: reconcileOnConnectorChange emits WHO_CHANGED_PERMISSION_AUTO when warrantResetToAuto is true', () => {
    const rec = reconcileOnConnectorChange({
      role: 'shepherd',
      newDescriptor: { schemaVersion: 1, options: [], units: [] } as any,
      oldState: {
        model: null,
        effort: null,
        personalityId: null,
        unitRef: null,
        options: {},
        parameters: null,
        warrantId: W_1,
      },
      warrantResetToAuto: true,
    });
    // Oracle repaired by name (card ad038133 round 2, B3): the cleared item no
    // longer carries the previous Warrant id; it names the role and the reason only.
    expect(rec.cleared).toEqual([
      {
        role: 'shepherd',
        field: 'executionWarrantId',
        reason: 'WHO_CHANGED_PERMISSION_AUTO',
      },
    ]);
    expect(rec.cleared[0]).not.toHaveProperty('previousValue');
    expect(JSON.stringify(rec)).not.toContain(W_1);
    expect(rec.warnings).toEqual([
      expect.objectContaining({
        code: 'CONNECTOR_SETTING_CLEARED',
        role: 'shepherd',
        field: 'executionWarrantId',
      }),
    ]);
  });

  test('ad038133 round 2 B3: the one sanitizer drops previousValue for executionWarrantId and unitInputs only', () => {
    const out = redactClearedPreviousValues([
      { role: 'implementer', field: 'executionWarrantId', previousValue: W_1, reason: 'WHO_CHANGED_PERMISSION_AUTO' },
      { role: 'implementer', field: 'unitInputs', key: 'branch', previousValue: 'secret-ish', reason: 'X' } as any,
      { role: 'implementer', field: 'model', previousValue: 'gpt-5', reason: 'MODEL_NOT_OFFERED_BY_NEW_CONNECTOR' },
    ]);
    expect(out[0]).toEqual({ role: 'implementer', field: 'executionWarrantId', reason: 'WHO_CHANGED_PERMISSION_AUTO' });
    expect(out[1]).not.toHaveProperty('previousValue');
    expect(out[2]).toHaveProperty('previousValue', 'gpt-5');
    expect(JSON.stringify(out)).not.toContain(W_1);
  });

  test('ad038133 round 2 B3 census: no producer in backend/src writes a previousValue on an executionWarrantId cleared item', () => {
    const root = path.resolve(__dirname, '..');
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          if (ent.name === '__tests__' || ent.name === 'migrations') continue;
          walk(p);
        } else if (ent.name.endsWith('.ts')) {
          const src = fs.readFileSync(p, 'utf8');
          const re = /field:\s*'executionWarrantId',\s*\n\s*previousValue\s*:/g;
          if (re.test(src)) offenders.push(path.relative(root, p));
        }
      }
    };
    walk(root);
    expect(offenders).toEqual([]);
  });

  test('§8.3: isShepherdRolesPatch admits verifierWarrantId but refuses shepherdWarrantId', () => {
    expect(isShepherdRolesPatch({ verifierWarrantId: W_1 })).toBe(true);
    expect(isShepherdRolesPatch({ verifierPrincipalId: IMPL_PID, verifierWarrantId: W_1 })).toBe(true);
    expect(isShepherdRolesPatch({ verifierWarrantId: null })).toBe(true);
    expect(isShepherdRolesPatch({ shepherdWarrantId: W_1 })).toBe(false);
    expect(isShepherdRolesPatch({ verifierPrincipalId: null, verifierWarrantId: W_1 })).toBe(false);
  });
});
