/**
 * Card 754c6f9f (E1190 S5; E1212 item 4): the pure decision behind
 * ROLE_PROFILE_OTHER_ROLE. The live proof over REST, MCP and the CLI is
 * taskRoleProfileCrossRoleLive.test.ts; this suite pins every role pair and
 * every profile-writing key without a database.
 */
import { crossRoleProfileEdit, crossRoleProfileCreate } from '../utils/roleProfileEditGuard';

const TASK = '6f1c0a52-5a7e-4b8e-9d1e-0b6a7c2d9e11';
const OTHER = '0d8b5c3a-1f2e-4d6c-8a9b-7e5f4c3b2a10';
const agent = (role: string, boundTaskId = TASK) => ({ kind: 'agent', boundTaskId, boundTaskRole: role } as any);

describe('crossRoleProfileEdit', () => {
  test('callers that are not role-bound Agents are never decided here', () => {
    const body = { roleProfiles: { verifier: { effort: 'low' }, shepherd: { effort: 'low' } }, executionProfile: { serviceId: 'x' } };
    expect(crossRoleProfileEdit(undefined, TASK, body)).toBeNull();
    expect(crossRoleProfileEdit(null, TASK, body)).toBeNull();
    expect(crossRoleProfileEdit({ kind: 'human', boundTaskId: null, boundTaskRole: null } as any, TASK, body)).toBeNull();
    expect(crossRoleProfileEdit({ kind: 'service', boundTaskId: null, boundTaskRole: null } as any, TASK, body)).toBeNull();
  });

  test('a body with no profile key is never refused', () => {
    for (const role of ['implementer', 'verifier', 'shepherd']) {
      expect(crossRoleProfileEdit(agent(role), TASK, { title: 'x', notes: 'y', autoStart: true })).toBeNull();
      expect(crossRoleProfileEdit(agent(role), TASK, null)).toBeNull();
      expect(crossRoleProfileEdit(agent(role), TASK, [])).toBeNull();
    }
  });

  describe('implementer Agent', () => {
    test.each([
      [{ roleProfiles: { implementer: { serviceId: 's', model: 'm', effort: 'high', unitRef: 'build' } } }],
      [{ executionProfile: { serviceId: 's', options: {} }, executionWarrantId: null, roleGrantExpiresAt: '2030-01-01T00:00:00Z' }],
      [{ model: 'm', thinking: 'high', effort: 'high', personalityId: null }],
    ])('its own implementer profile is admitted: %j', (body) => {
      expect(crossRoleProfileEdit(agent('implementer'), TASK, body)).toBeNull();
    });
    test.each([
      ['verifier', { roleProfiles: { verifier: { model: 'm', effort: 'low' } } }],
      ['shepherd', { roleProfiles: { shepherd: { effort: 'max' } } }],
      ['verifier', { roleProfiles: { implementer: { effort: 'high' }, verifier: { effort: 'low' } } }],
    ])('the %s profile is refused', (role, body) => {
      expect(crossRoleProfileEdit(agent('implementer'), TASK, body))
        .toEqual({ field: `roleProfiles.${role}`, profileRole: role, agentRole: 'implementer' });
    });
  });

  describe('verifier Agent', () => {
    test('its own verifier profile is admitted', () => {
      expect(crossRoleProfileEdit(agent('verifier'), TASK, { roleProfiles: { verifier: { effort: 'max' } } })).toBeNull();
    });
    test.each(['executionProfile', 'executionWarrantId', 'roleGrantExpiresAt', 'model', 'thinking', 'effort', 'personalityId'])(
      'the implementer field %s is refused', (field) => {
        expect(crossRoleProfileEdit(agent('verifier'), TASK, { [field]: 'x' }))
          .toEqual({ field, profileRole: 'implementer', agentRole: 'verifier' });
      });
    test.each(['implementer', 'shepherd'])('roleProfiles.%s is refused', (role) => {
      expect(crossRoleProfileEdit(agent('verifier'), TASK, { roleProfiles: { [role]: { effort: 'low' } } }))
        .toEqual({ field: `roleProfiles.${role}`, profileRole: role, agentRole: 'verifier' });
    });
  });

  describe('shepherd Agent (E1212: the implementer model and effort only)', () => {
    test.each([
      [{ model: 'm' }], [{ thinking: 'xhigh' }], [{ effort: 'max' }], [{ model: 'm', thinking: 'high', autoStart: true }],
      [{ roleProfiles: { implementer: { effort: 'max' } } }],
      [{ roleProfiles: { implementer: { model: 'm', effort: 'high' } } }],
    ])('admitted: %j', (body) => {
      expect(crossRoleProfileEdit(agent('shepherd'), TASK, body)).toBeNull();
    });
    test.each([
      ['executionProfile', 'implementer', { executionProfile: { serviceId: 's', options: {} } }],
      ['executionWarrantId', 'implementer', { executionWarrantId: null }],
      ['roleGrantExpiresAt', 'implementer', { roleGrantExpiresAt: '2030-01-01T00:00:00Z' }],
      ['personalityId', 'implementer', { personalityId: null }],
      ['roleProfiles.implementer', 'implementer', { roleProfiles: { implementer: { serviceId: 's' } } }],
      ['roleProfiles.implementer', 'implementer', { roleProfiles: { implementer: { effort: 'max', unitRef: 'build' } } }],
      ['roleProfiles.implementer', 'implementer', { roleProfiles: { implementer: {} } }],
      ['roleProfiles.shepherd', 'shepherd', { roleProfiles: { shepherd: { effort: 'max' } } }],
      ['roleProfiles.verifier', 'verifier', { roleProfiles: { verifier: { model: 'm' } } }],
    ])('refused: %s', (field, profileRole, body) => {
      expect(crossRoleProfileEdit(agent('shepherd'), TASK, body)).toEqual({ field, profileRole, agentRole: 'shepherd' });
    });
  });

  test('an Agent bound to another Task holds no role here: every profile key is refused', () => {
    for (const role of ['implementer', 'verifier', 'shepherd']) {
      expect(crossRoleProfileEdit(agent(role, OTHER), TASK, { roleProfiles: { [role]: { effort: 'low' } } }))
        .toEqual({ field: `roleProfiles.${role}`, profileRole: role, agentRole: null });
      expect(crossRoleProfileEdit(agent(role, OTHER), TASK, { model: 'm' }))
        .toEqual({ field: 'model', profileRole: 'implementer', agentRole: null });
    }
  });

  test('V-57 C1: an Agent without a bound role holds no role: every profile key is refused', () => {
    for (const boundTaskId of [TASK, null]) {
      const roleless = { kind: 'agent', boundTaskId, boundTaskRole: null } as any;
      for (const role of ['implementer', 'verifier', 'shepherd']) {
        expect(crossRoleProfileEdit(roleless, TASK, { roleProfiles: { [role]: { effort: 'low' } } }))
          .toEqual({ field: `roleProfiles.${role}`, profileRole: role, agentRole: null });
      }
      for (const field of ['executionProfile', 'model', 'thinking', 'effort', 'personalityId']) {
        expect(crossRoleProfileEdit(roleless, TASK, { [field]: 'x' }))
          .toEqual({ field, profileRole: 'implementer', agentRole: null });
      }
      expect(crossRoleProfileEdit(roleless, TASK, { title: 'x' })).toBeNull();
    }
  });

  test('the bound Task id matches regardless of letter case', () => {
    expect(crossRoleProfileEdit(agent('implementer', TASK.toUpperCase()), TASK, { roleProfiles: { implementer: { effort: 'low' } } })).toBeNull();
    expect(crossRoleProfileEdit(agent('implementer'), TASK.toUpperCase(), { roleProfiles: { verifier: { effort: 'low' } } }))
      .toEqual({ field: 'roleProfiles.verifier', profileRole: 'verifier', agentRole: 'implementer' });
  });

  test('an unknown bound role fails closed', () => {
    expect(crossRoleProfileEdit(agent('reviewer'), TASK, { roleProfiles: { implementer: { effort: 'low' } } }))
      .toEqual({ field: 'roleProfiles.implementer', profileRole: 'implementer', agentRole: 'reviewer' });
  });

  test('a null role is "unchanged" and malformed maps are left to the writer', () => {
    expect(crossRoleProfileEdit(agent('implementer'), TASK, { roleProfiles: { verifier: null } })).toBeNull();
    expect(crossRoleProfileEdit(agent('implementer'), TASK, { roleProfiles: { owner: { model: 'x' } } })).toBeNull();
    expect(crossRoleProfileEdit(agent('implementer'), TASK, { roleProfiles: 'verifier' })).toBeNull();
  });
});

describe('crossRoleProfileCreate (da785162)', () => {
  test('callers that are not role-bound Agents are never decided here', () => {
    const body = { project: OTHER, roleProfiles: { verifier: { effort: 'low' }, shepherd: { effort: 'low' } }, executionProfile: { serviceId: 'x' } };
    expect(crossRoleProfileCreate(undefined, body)).toBeNull();
    expect(crossRoleProfileCreate(null, body)).toBeNull();
    expect(crossRoleProfileCreate({ kind: 'human', boundTaskId: null, boundTaskRole: null } as any, body)).toBeNull();
    expect(crossRoleProfileCreate({ kind: 'service', boundTaskId: null, boundTaskRole: null } as any, body)).toBeNull();
  });

  test('a body with no profile key is never refused on create', () => {
    for (const role of ['implementer', 'verifier', 'shepherd']) {
      expect(crossRoleProfileCreate(agent(role), { title: 'child', project: OTHER, notes: 'y', autoStart: true })).toBeNull();
      expect(crossRoleProfileCreate(agent(role), null)).toBeNull();
      expect(crossRoleProfileCreate(agent(role), [])).toBeNull();
    }
  });

  describe('implementer Agent creating a new Task', () => {
    test.each([
      [{ roleProfiles: { implementer: { serviceId: 's', model: 'm', effort: 'high', unitRef: 'build' } } }],
      [{ executionProfile: { serviceId: 's', options: {} }, executionWarrantId: null, roleGrantExpiresAt: '2030-01-01T00:00:00Z' }],
      [{ model: 'm', thinking: 'high', effort: 'high', personalityId: null }],
    ])('its own implementer profile is admitted on create: %j', (body) => {
      expect(crossRoleProfileCreate(agent('implementer'), { title: 'child', project: OTHER, ...body })).toBeNull();
    });

    test.each([
      ['verifier', { roleProfiles: { verifier: { model: 'm', effort: 'low' } } }],
      ['shepherd', { roleProfiles: { shepherd: { model: 'm', effort: 'high' } } }],
      ['verifier', { roleProfiles: { implementer: { effort: 'high' }, verifier: { effort: 'low' } } }],
    ])('roleProfiles.%s is refused on create', (role, body) => {
      expect(crossRoleProfileCreate(agent('implementer'), { title: 'child', project: OTHER, ...body }))
        .toEqual({ field: `roleProfiles.${role}`, profileRole: role, agentRole: 'implementer' });
    });
  });

  describe('verifier Agent creating a new Task', () => {
    test('its own verifier profile is admitted here', () => {
      expect(crossRoleProfileCreate(agent('verifier'), { title: 'child', roleProfiles: { verifier: { effort: 'max' } } })).toBeNull();
    });
    test.each(['executionProfile', 'executionWarrantId', 'roleGrantExpiresAt', 'model', 'thinking', 'effort', 'personalityId'])('%s is refused on create', (field) => {
      expect(crossRoleProfileCreate(agent('verifier'), { title: 'child', [field]: 'x' }))
        .toEqual({ field, profileRole: 'implementer', agentRole: 'verifier' });
    });
    test.each(['implementer', 'shepherd'])('roleProfiles.%s is refused on create', (role) => {
      expect(crossRoleProfileCreate(agent('verifier'), { title: 'child', roleProfiles: { [role]: { effort: 'low' } } }))
        .toEqual({ field: `roleProfiles.${role}`, profileRole: role, agentRole: 'verifier' });
    });
  });

  describe('shepherd Agent creating a new Task', () => {
    test.each([
      [{ model: 'm' }], [{ thinking: 'xhigh' }], [{ effort: 'max' }],
      [{ roleProfiles: { implementer: { effort: 'max' } } }],
      [{ roleProfiles: { implementer: { model: 'm', effort: 'high' } } }],
    ])('admitted on create: %j', (body) => {
      expect(crossRoleProfileCreate(agent('shepherd'), { title: 'child', ...body })).toBeNull();
    });
    test.each([
      ['executionProfile', 'implementer', { executionProfile: { serviceId: 's', options: {} } }],
      ['executionWarrantId', 'implementer', { executionWarrantId: null }],
      ['roleGrantExpiresAt', 'implementer', { roleGrantExpiresAt: '2030-01-01T00:00:00Z' }],
      ['personalityId', 'implementer', { personalityId: null }],
      ['roleProfiles.implementer', 'implementer', { roleProfiles: { implementer: { serviceId: 's' } } }],
      ['roleProfiles.implementer', 'implementer', { roleProfiles: { implementer: { effort: 'max', unitRef: 'build' } } }],
      ['roleProfiles.implementer', 'implementer', { roleProfiles: { implementer: {} } }],
      ['roleProfiles.shepherd', 'shepherd', { roleProfiles: { shepherd: { effort: 'max' } } }],
      ['roleProfiles.verifier', 'verifier', { roleProfiles: { verifier: { model: 'm' } } }],
    ])('refused on create: %s', (field, profileRole, body) => {
      expect(crossRoleProfileCreate(agent('shepherd'), { title: 'child', ...body }))
        .toEqual({ field, profileRole, agentRole: 'shepherd' });
    });
  });

  test('V-57 C1: an Agent without a bound role refuses every profile key on create', () => {
    for (const boundTaskId of [TASK, null]) {
      const roleless = { kind: 'agent', boundTaskId, boundTaskRole: null } as any;
      for (const role of ['implementer', 'verifier', 'shepherd']) {
        expect(crossRoleProfileCreate(roleless, { title: 'child', roleProfiles: { [role]: { effort: 'low' } } }))
          .toEqual({ field: `roleProfiles.${role}`, profileRole: role, agentRole: null });
      }
      for (const field of ['executionProfile', 'model', 'thinking', 'effort', 'personalityId']) {
        expect(crossRoleProfileCreate(roleless, { title: 'child', [field]: 'x' }))
          .toEqual({ field, profileRole: 'implementer', agentRole: null });
      }
      expect(crossRoleProfileCreate(roleless, { title: 'child', project: OTHER })).toBeNull();
    }
  });

  test('an unknown bound role fails closed on create', () => {
    expect(crossRoleProfileCreate(agent('reviewer'), { title: 'child', roleProfiles: { implementer: { effort: 'low' } } }))
      .toEqual({ field: 'roleProfiles.implementer', profileRole: 'implementer', agentRole: 'reviewer' });
  });

  test('a null role is unchanged and malformed maps are left to the writer on create', () => {
    expect(crossRoleProfileCreate(agent('implementer'), { roleProfiles: { verifier: null } })).toBeNull();
    expect(crossRoleProfileCreate(agent('implementer'), { roleProfiles: { owner: { model: 'x' } } })).toBeNull();
    expect(crossRoleProfileCreate(agent('implementer'), { roleProfiles: 'verifier' })).toBeNull();
  });
});
