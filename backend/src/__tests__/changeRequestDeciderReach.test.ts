/**
 * RF-1 (design section 8.3: an approval never does what its decider could not
 * do directly; Check Note N6: a target's declared selfDecision mode is read at
 * runtime). The decide pipeline's own guards, each exercised alone with a
 * scripted query client, so each one's removal turns its test red:
 *   - the decider-reach check runs for EVERY target in the table, a target
 *     with no runtime apply (the repository targets) included, before any
 *     apply branch touches the database;
 *   - the decider arm bounds every standing by the declared mode;
 *   - a `never_self_decided_by_requester` target is never lifted by a hook;
 *   - an `account` target is decided by its one Account only, root included;
 *   - the repository register arm admits root or an administrator only.
 */

import {
  assertRegisteredDeciderReach,
  changeRequestService,
} from '../services/ChangeRequestService';
import { applyRepositoryTarget, repositoryDeciderArm, repositorySelfDecisionLifted } from '../services/KnowledgeRepositoryChangeTargets';
import { knowledgeRepositoryService } from '../services/KnowledgeRepositoryService';
import { applyConnectorRegisterTarget } from '../services/IdentityAndConnectorChangeTargets';
import { serviceRegistry } from '../services/ServiceRegistry';
import { authorityEditExecutor } from '../services/AuthorityEditExecutor';
import {
  defineChangeTarget,
  getChangeTargetDefinition,
  selfDecisionModeAdmits,
  selfDecisionModeAllowsLiftHook,
  unregisterChangeTarget,
  type ChangeTargetDefinition,
} from '../utils/changeTargetTable';

const DECIDER = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const APPROVAL = '33333333-3333-4333-8333-333333333333';

/** A query client that records every statement and answers from a script (or refuses to be reached). */
function scripted(answer: (sql: string) => { rows: any[] } | null = () => null) {
  const seen: string[] = [];
  return {
    seen,
    async query(sql: string) {
      seen.push(sql);
      const out = answer(sql);
      if (!out) throw new Error(`unexpected query: ${sql.slice(0, 80)}`);
      return out;
    },
  };
}

const PROBES: string[] = [];
function probe(input: Partial<Parameters<typeof defineChangeTarget>[0]> & { type: string }): ChangeTargetDefinition {
  PROBES.push(input.type);
  return defineChangeTarget({
    actIds: [], filerTier: 'user', decider: { tier: 'administrator' }, storedSession: false, objectType: null,
    // W95 (E988): every target declares whether it deletes or erases; these probes do not.
    fields: [], selfDecision: { mode: 'admin_step_up_only' }, built: true, destructive: 'never', ...input,
  } as any);
}
afterAll(() => { for (const type of PROBES) unregisterChangeTarget(type); });

describe('assertRegisteredDeciderReach (section 8.3 at apply)', () => {
  it('a root-tier target refuses an administrator', async () => {
    const def = getChangeTargetDefinition('webhook.change')!;
    expect(def.decider.tier).toBe('root');
    await expect(assertRegisteredDeciderReach(scripted() as any, def, { id: APPROVAL },
      { deciderStanding: 'administrator', deciderPrincipalId: DECIDER, deciderScopes: [] }))
      .rejects.toMatchObject({ code: 'APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR' });
    await expect(assertRegisteredDeciderReach(scripted() as any, def, { id: APPROVAL },
      { deciderStanding: 'root', deciderPrincipalId: DECIDER, deciderScopes: ['root'] })).resolves.toBeUndefined();
  });

  it('an administrator-tier target refuses an owner standing, and a required scope the session lacks', async () => {
    const def = getChangeTargetDefinition('knowledge.repository_register')!;
    await expect(assertRegisteredDeciderReach(scripted() as any, def, { id: APPROVAL },
      { deciderStanding: 'owner', deciderPrincipalId: DECIDER, deciderScopes: ['knowledge-repositories:write'] }))
      .rejects.toMatchObject({ code: 'APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR' });
    await expect(assertRegisteredDeciderReach(scripted() as any, def, { id: APPROVAL },
      { deciderStanding: 'administrator', deciderPrincipalId: DECIDER, deciderScopes: ['knowledge-repositories:read'] }))
      .rejects.toMatchObject({ code: 'DECIDER_CEILING_EXCEEDED' });
  });

  it('the declared mode is read: an owner-tier target whose mode admits administrators only refuses an owner', async () => {
    const def = probe({ type: 'phase.rf1_reach_mode_probe', decider: { tier: 'owner', admitsOwnerTier: true }, selfDecision: { mode: 'admin_step_up_only' } });
    expect(selfDecisionModeAdmits(def.type, 'owner')).toBe(false);
    await expect(assertRegisteredDeciderReach(scripted() as any, def, { id: APPROVAL },
      { deciderStanding: 'owner', deciderPrincipalId: DECIDER, deciderScopes: [] }))
      .rejects.toMatchObject({ code: 'APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR' });
  });

  it('an account-tier target admits only the Account its hook names, never root', async () => {
    const def = getChangeTargetDefinition('identity.main_appointment')!;
    expect(def.decider.tier).toBe('account');
    const owner = scripted((sql) => (/FROM approvals/.test(sql) ? { rows: [{ target_id: OTHER, change_spec: {} }] }
      : /parent_principal_id::text AS account/.test(sql) ? { rows: [{ account: DECIDER }] } : null));
    await expect(assertRegisteredDeciderReach(owner as any, def, { id: APPROVAL },
      { deciderStanding: 'owner', deciderPrincipalId: DECIDER, deciderScopes: [] })).resolves.toBeUndefined();
    await expect(assertRegisteredDeciderReach(owner as any, def, { id: APPROVAL },
      { deciderStanding: 'root', deciderPrincipalId: DECIDER, deciderScopes: ['root'] }))
      .rejects.toMatchObject({ code: 'APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR' });
    await expect(assertRegisteredDeciderReach(owner as any, def, { id: APPROVAL },
      { deciderStanding: 'owner', deciderPrincipalId: OTHER, deciderScopes: [] }))
      .rejects.toMatchObject({ code: 'APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR' });
  });
});

describe('the decide apply runs the reach check for a target with no runtime apply', () => {
  it('a repository register decided by an owner standing is refused before any statement runs', async () => {
    expect(getChangeTargetDefinition('knowledge.repository_register')?.apply).toBeUndefined();
    const client = scripted();
    const row = { id: APPROVAL, requester_principal_id: OTHER, target_id: null, change_spec: { requested: {} } };
    await expect((changeRequestService as any).apply(client, row, 'knowledge.repository_register', null, {}, {
      deciderPrincipalId: DECIDER, deciderStanding: 'owner', deciderScopes: ['knowledge-repositories:write'],
      stepUp: { tokenId: 't', method: 'password' }, evidence: { tokenId: 't', method: 'password', approvalId: APPROVAL, deciderPrincipalId: DECIDER },
    }, { handle: 'unit', authMethod: 'session' })).rejects.toMatchObject({ code: 'APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR' });
    expect(client.seen).toEqual([]);
  });
});

describe('changeDeciderArm reads the declared self-decision mode', () => {
  it('an owner the owner arm admits is refused when the target declares admin_step_up_only', async () => {
    const def = probe({ type: 'phase.rf1_arm_mode_probe', decider: { tier: 'owner', admitsOwnerTier: true }, selfDecision: { mode: 'admin_step_up_only' } });
    const q = scripted((sql) => (/approval_change_objects/.test(sql) ? { rows: [{ ordinal: 0, person: true, group_owner: false, group_manager: false }] } : null));
    const arm = await changeRequestService.changeDeciderArm(q as any,
      { principalId: DECIDER, isRoot: false, administratorOk: false, authMethod: 'session' }, { id: APPROVAL, target_type: def.type });
    expect(arm.standing).toBeNull();
    expect(arm.refusal?.code).toBe('APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR');
    // the same owner IS admitted once the declared mode admits owners
    probe({ type: def.type, decider: { tier: 'owner', admitsOwnerTier: true }, selfDecision: { mode: 'account_owner_or_admin' } });
    const admitted = await changeRequestService.changeDeciderArm(q as any,
      { principalId: DECIDER, isRoot: false, administratorOk: false, authMethod: 'session' }, { id: APPROVAL, target_type: def.type });
    expect(admitted.standing).toBe('owner');
  });

  it('an account-tier target: the arm admits its Account as owner and refuses root', async () => {
    const q = scripted((sql) => (/FROM approvals/.test(sql) ? { rows: [{ target_id: OTHER, change_spec: {} }] }
      : /parent_principal_id::text AS account/.test(sql) ? { rows: [{ account: DECIDER }] } : null));
    const viewer = { principalId: DECIDER, isRoot: false, administratorOk: false, authMethod: 'session' };
    expect((await changeRequestService.changeDeciderArm(q as any, viewer, { id: APPROVAL, target_type: 'identity.main_appointment' })).standing).toBe('owner');
    const root = await changeRequestService.changeDeciderArm(q as any, { principalId: OTHER, isRoot: true, administratorOk: true, authMethod: 'session' },
      { id: APPROVAL, target_type: 'identity.main_appointment' });
    expect([root.standing, root.refusal?.code]).toEqual([null, 'APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR']);
  });
});

describe('never_self_decided_by_requester: no target hook lifts case (a)', () => {
  it('a hook that would lift case (a) is not consulted under that mode', async () => {
    const lift = jest.fn(async () => true);
    const def = probe({ type: 'phase.rf1_lift_probe', decider: { tier: 'owner', admitsOwnerTier: true },
      selfDecision: { mode: 'never_self_decided_by_requester', liftCaseA: lift } });
    expect(selfDecisionModeAllowsLiftHook(def.type)).toBe(false);
    const spy = jest.spyOn(authorityEditExecutor, 'chainRootAccount').mockImplementation(async () => DECIDER);
    try {
      const q = scripted((sql) => (/WITH RECURSIVE subtree/.test(sql) ? { rows: [{ named: [DECIDER], member: false, steward: false }] } : null));
      const cases = await changeRequestService.selfDecisionCases(q as any, { requester_principal_id: OTHER, target_id: null }, def.type, {}, {}, DECIDER);
      expect(cases).toContain('a');
      expect(lift).not.toHaveBeenCalled();
      // the same hook DOES lift case (a) under a mode that allows it
      probe({ type: def.type, decider: { tier: 'owner', admitsOwnerTier: true }, selfDecision: { mode: 'account_owner_or_admin', liftCaseA: lift } });
      const lifted = await changeRequestService.selfDecisionCases(q as any, { requester_principal_id: OTHER, target_id: null }, def.type, {}, {}, DECIDER);
      expect(lifted).not.toContain('a');
      expect(lift).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});

describe('the repository register arm and lift', () => {
  it('a non-administrator registering Account never decides its own register, and is never lifted', async () => {
    const q = scripted((sql) => (/FROM approvals WHERE id/.test(sql) ? { rows: [{ target_id: null, change_spec: {}, requester_principal_id: DECIDER }] }
      : /FROM principals WHERE id = \$1 AND kind = 'human'/.test(sql) ? { rows: [{ id: DECIDER }] }
        : { rows: [{ id: DECIDER, role: 'editor', administrator: false }] }));
    const arm = await repositoryDeciderArm(q as any, { principalId: DECIDER, isRoot: false, administratorOk: false },
      { id: APPROVAL, target_type: 'knowledge.repository_register' }, 'rule');
    expect(arm?.standing).toBeNull();
    expect(arm?.refusal?.code).toBe('APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR');
    expect(await repositorySelfDecisionLifted(q as any, 'knowledge.repository_register', null, {}, DECIDER)).toBe(false);
  });
});

describe('the repository apply runs as the deciding session (section 8.3), never a synthetic root actor', () => {
  const evidence = { tokenId: 't', method: 'password', approvalId: APPROVAL };
  const actor = { handle: 'unit', authMethod: 'session' as const };
  const client = () => scripted(() => ({ rows: [{ id: OTHER, requester_principal_id: OTHER }] }));

  it('a register applies with the decider\'s own authorization and scopes, measured against the registering Account', async () => {
    let captured: any = null;
    const spy = jest.spyOn(knowledgeRepositoryService, 'writeRegister').mockImplementation(async (_c: any, who: any) => {
      captured = who;
      return { row: { id: 'r', state: 'registered', registrant: OTHER, service_id: 's' } as any, view: {} };
    });
    try {
      const authorization = { authenticated: true, principalId: DECIDER, handle: 'decider', scopes: ['knowledge-repositories:write'] };
      await applyRepositoryTarget(client() as any, {
        targetType: 'knowledge.repository_register', targetId: null, approved: {}, deciderPrincipalId: DECIDER, actor, evidence,
        deciderScopes: ['knowledge-repositories:write'], deciderRequest: { authorization: authorization as any }, deciderStanding: 'administrator',
      });
      expect(captured.authorization).toBe(authorization);
      expect(captured.scopes).toEqual(['knowledge-repositories:write']);
      expect(captured.authorization.isRoot).toBeUndefined();
      expect(captured.accountId).toBe(OTHER);
      expect(captured.principalId).toBe(DECIDER);
    } finally {
      spy.mockRestore();
    }
  });

  it('without the deciding session\'s own authorization the apply refuses, writing nothing', async () => {
    const spy = jest.spyOn(knowledgeRepositoryService, 'writeRegister');
    try {
      await expect(applyRepositoryTarget(client() as any, {
        targetType: 'knowledge.repository_register', targetId: null, approved: {}, deciderPrincipalId: DECIDER, actor, evidence,
        deciderScopes: ['root'], deciderRequest: null, deciderStanding: 'root',
      })).rejects.toMatchObject({ code: 'APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR' });
      // another principal's authorization is not the decider's
      await expect(applyRepositoryTarget(client() as any, {
        targetType: 'knowledge.repository_register', targetId: null, approved: {}, deciderPrincipalId: DECIDER, actor, evidence,
        deciderScopes: ['root'], deciderRequest: { authorization: { authenticated: true, principalId: OTHER, handle: 'other', scopes: ['root'] } as any },
        deciderStanding: 'root',
      })).rejects.toMatchObject({ code: 'APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR' });
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});

describe('connector.register applies the direct door\'s own rules to its decider (section 8.3)', () => {
  const row = { id: APPROVAL, target_id: DECIDER, change_spec: { before: {} }, requester_principal_id: OTHER };
  const base = { slug: 'rf1-unit', name: 'RF1 unit', ownerAccountId: DECIDER };
  const evidence = { tokenId: 't', method: 'password', approvalId: APPROVAL, deciderPrincipalId: DECIDER };
  const actor = { handle: 'unit', authMethod: 'session' as const };
  // A NARROW administrator session: it lacks tasks:write. (The operator role holds every mintable
  // non-admin scope, so a live operator cannot reach this refusal; the rule is the route's
  // ISSUE_EXCEEDS_SESSION: a non-root session's first credential lies within its own scopes.)
  const narrowAdmin = { deciderPrincipalId: DECIDER, deciderStanding: 'administrator', deciderScopes: ['tasks:read', 'services:write'], evidence, stepUp: evidence };

  it('a non-root decider whose approved first key exceeds its own scopes is refused ISSUE_EXCEEDS_SESSION, before anything is written', async () => {
    const register = jest.spyOn(serviceRegistry, 'register');
    try {
      const client = scripted();
      await expect(applyConnectorRegisterTarget(client as any, row, {
        ...base, issueCredential: { scopes: ['tasks:read', 'tasks:write'] },
      }, narrowAdmin, actor)).rejects.toMatchObject({ code: 'ISSUE_EXCEEDS_SESSION' });
      expect(register).not.toHaveBeenCalled();
      expect(client.seen).toEqual([]);
    } finally {
      register.mockRestore();
    }
  });

  it('a key within the decider\'s scopes passes the ceiling (the register itself is reached)', async () => {
    const register = jest.spyOn(serviceRegistry, 'register').mockRejectedValue(Object.assign(new Error('reached register'), { status: 418, code: 'REACHED_REGISTER' }));
    try {
      await expect(applyConnectorRegisterTarget(scripted() as any, row, {
        ...base, issueCredential: { scopes: ['tasks:read'] },
      }, narrowAdmin, actor)).rejects.toMatchObject({ code: 'REACHED_REGISTER' });
      expect(register).toHaveBeenCalled();
    } finally {
      register.mockRestore();
    }
  });

  it('a non-root decider never registers under another Account (OWNER_OUT_OF_SUBTREE)', async () => {
    const register = jest.spyOn(serviceRegistry, 'register');
    try {
      await expect(applyConnectorRegisterTarget(scripted() as any, row, { ...base, ownerAccountId: OTHER }, narrowAdmin, actor))
        .rejects.toMatchObject({ code: 'OWNER_OUT_OF_SUBTREE' });
      expect(register).not.toHaveBeenCalled();
    } finally {
      register.mockRestore();
    }
  });
});
