/**
 * SD-B1 (Shepherd delta §3(b), E1298): Shepherd-only credentials act on a Task
 * only when named as stored Shepherd (or a shepherd-bound Agent of it).
 *
 * Proves:
 *  - S1: in-memory accountOwner basis admits only `read` on a Task.
 *  - S2: sqlCondition omits account-owner / group-owner / object-role / grants /
 *        profile / role-grant / claimant / verifier arms for non-read Task acts
 *        on both `!chain` and `chain`.
 *  - S3: sharedAuthorization & displayActDecision skip `write` and evaluate only
 *        `shepherd` on Shepherd-shaped Task acts (even with a write grant);
 *        `acknowledgeShepherd` does not bypass.
 *  - S4: administrator role admits only `read` on a Task under Shepherd-only.
 *  - S5: accountOwnedAdmin / objectRoleAdmin overrides refuse Shepherd-only.
 *  - /guide joins Shepherd route shapes while ExplicitTaskActionCaps keeps
 *    blocking shepherd-bound Agents on /guide.
 */
import {
  AUTHORIZATION_ACTIONS,
  authorizationService,
  isShepherdOnlyCredential,
  type AuthorizationActor,
  type AuthorizationResource,
} from '../services/AuthorizationService';
import { authorizationRepository } from '../services/AuthorizationRepository';
import { displayActDecision, sharedAuthorizationMiddleware } from '../middleware/sharedAuthorization';
import { shepherdRunActAllowed } from '../services/ExplicitTaskActionCaps';
import { isShepherdRouteAct } from '../utils/taskRoleActShapes';
import { toolRegistryService } from '../services/ToolRegistryService';
import { connectorHoldService } from '../services/ConnectorHoldService';
import { pool } from '../db/connection';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const CONNECTOR = '22222222-2222-4222-8222-222222222222';
const AGENT = '33333333-3333-4333-8333-333333333333';
const OTHER = '44444444-4444-4444-8444-444444444444';
const TASK_ID = '55555555-5555-4555-8555-555555555555';
const OTHER_TASK_ID = '66666666-6666-4666-8666-666666666666';

const taskShape = authorizationRepository.sqlResource('task').resource;

function chainConnector(scopes: string[], role = 'user'): AuthorizationActor {
  return {
    principalId: CONNECTOR,
    handle: 'shep-conn',
    role: 'user',
    scopes,
    authenticated: true,
    delegation: {
      links: [
        {
          principalId: CONNECTOR,
          kind: 'service',
          role: 'user',
          parentPrincipalId: ACCOUNT,
          boundTaskId: null,
          legacyIdentity: false,
          ownExpression: { scopes: 'parent', objects: 'parent' },
        },
        {
          principalId: ACCOUNT,
          kind: 'human',
          role,
          parentPrincipalId: null,
          boundTaskId: null,
          legacyIdentity: false,
          ownExpression: null,
        },
      ],
    },
  };
}

function shepherdAgentActor(boundTaskId: string, scopes = ['tasks:read', 'tasks:shepherd']): AuthorizationActor {
  return {
    principalId: AGENT,
    handle: 'shep-agent',
    role: 'user',
    scopes,
    authenticated: true,
    delegation: {
      links: [
        {
          principalId: AGENT,
          kind: 'agent',
          role: 'user',
          parentPrincipalId: CONNECTOR,
          boundTaskId,
          boundTaskRole: 'shepherd',
          legacyIdentity: false,
          ownExpression: { scopes: 'parent', objects: 'parent' },
        },
        {
          principalId: CONNECTOR,
          kind: 'service',
          role: 'user',
          parentPrincipalId: ACCOUNT,
          boundTaskId: null,
          legacyIdentity: false,
          ownExpression: { scopes: 'parent', objects: 'parent' },
        },
        {
          principalId: ACCOUNT,
          kind: 'human',
          role: 'admin',
          parentPrincipalId: null,
          boundTaskId: null,
          legacyIdentity: false,
          ownExpression: null,
        },
      ],
    },
  };
}

describe('SD-B1: isShepherdOnlyCredential and /guide shape', () => {
  it('detects tasks:shepherd without tasks:write or root', () => {
    expect(isShepherdOnlyCredential({ scopes: ['tasks:shepherd'] })).toBe(true);
    expect(isShepherdOnlyCredential({ scopes: ['tasks:read', 'tasks:shepherd'] })).toBe(true);
    expect(isShepherdOnlyCredential({ scopes: ['tasks:shepherd', 'tasks:write'] })).toBe(false);
    expect(isShepherdOnlyCredential({ scopes: ['tasks:shepherd', 'root'] })).toBe(false);
    expect(isShepherdOnlyCredential({ scopes: ['root'] })).toBe(false);
    expect(isShepherdOnlyCredential({ scopes: ['tasks:read', 'tasks:write'] })).toBe(false);
  });

  it('admits POST /tasks/:id/guide for a Connector Shepherd shape while blocking shepherd-bound Agents', () => {
    const conn = chainConnector(['tasks:read', 'tasks:shepherd']);
    expect(isShepherdRouteAct(`/tasks/${TASK_ID}/guide`, { method: 'POST', body: { content: 'Guidance' } })).toBe(true);
    expect(authorizationService.authorizeRoute(conn, 'tasks:write', `/tasks/${TASK_ID}/guide`, {
      method: 'POST', body: { content: 'Guidance' },
    }).allowed).toBe(true);

    const agent = shepherdAgentActor(TASK_ID);
    expect(shepherdRunActAllowed(agent.delegation!.links[0], {
      method: 'POST', path: `/tasks/${TASK_ID}/guide`, body: { content: 'Guidance' },
    })).toBe(false);
  });
});

describe('SD-B1 parity: authorizeResource vs sqlCondition under Shepherd-only ceiling (S1, S2, S4)', () => {
  afterEach(() => jest.restoreAllMocks());

  const grantsForAllActions = [
    { granteeId: ACCOUNT, resourceType: 'task' as const, resourceId: TASK_ID, verb: 'admin' as const },
    { granteeId: CONNECTOR, resourceType: 'task' as const, resourceId: TASK_ID, verb: 'admin' as const },
  ];

  it('S1/S2/S4: accountOwner, admin role, and write/admin grants admit ONLY read when not stored Shepherd (!chain and chain)', () => {
    const actors: Array<[string, AuthorizationActor]> = [
      ['account-direct admin tasks:shepherd', { principalId: ACCOUNT, handle: 'acc', role: 'admin', scopes: ['tasks:read', 'tasks:shepherd'], authenticated: true }],
      ['chain user accountOwner tasks:shepherd', chainConnector(['tasks:read', 'tasks:shepherd'], 'user')],
      ['chain admin accountOwner tasks:shepherd', chainConnector(['tasks:read', 'tasks:shepherd'], 'admin')],
    ];

    const nonShepherdResource: AuthorizationResource = {
      type: 'task',
      id: TASK_ID,
      ownerPrincipalId: ACCOUNT,
      claimantPrincipalId: ACCOUNT,
      accountOwnerPrincipalId: ACCOUNT,
      shepherdPrincipalId: OTHER,
      verifierPrincipalId: ACCOUNT,
      verifierGuarded: false,
      visibility: 'private',
    };

    for (const [label, actor] of actors) {
      const hasChain = Boolean(actor.delegation?.links && actor.delegation.links.length > 1);
      for (const action of AUTHORIZATION_ACTIONS) {
        const mem = authorizationService.authorizeResource(actor, action, nonShepherdResource, grantsForAllActions);
        const sql = authorizationService.sqlCondition(actor, action, taskShape, 1, { includeSources: true });
        if (action === 'read') {
          if (!hasChain) {
            expect({ label, action, mem: mem.allowed }).toEqual({ label, action, mem: true });
          }
          expect(sql.sql).not.toBe('FALSE');
        } else {
          expect({ label, action, mem: mem.allowed, basis: mem.basis }).toEqual({ label, action, mem: false, basis: undefined });
          const basisList = (sql.sources ?? []).map((s) => s.basis);
          expect({ label, action, basisList }).toEqual({
            label,
            action,
            basisList: basisList.filter((b) => b === 'shepherd' || b === 'shepherd-agent' || b === 'delegation-chain'),
          });
          expect(sql.sql).not.toBe('TRUE');
          expect(basisList).not.toContain('administrator');
          expect(basisList).not.toContain('account-administrator');
          expect(basisList).not.toContain('owner');
          expect(basisList).not.toContain('account-owner');
          expect(basisList).not.toContain('grant');
          expect(basisList).not.toContain('claimant');
          expect(basisList).not.toContain('verifier');
        }
      }
    }
  });

  it('admits shepherd and release (and read) ONLY when stored Shepherd, and shepherd-agent ONLY on bound Task', () => {
    const connShep = chainConnector(['tasks:read', 'tasks:shepherd'], 'user');
    const asShepherd: AuthorizationResource = {
      type: 'task',
      id: TASK_ID,
      accountOwnerPrincipalId: OTHER,
      shepherdPrincipalId: CONNECTOR,
      shepherdAgentPrincipalIds: [AGENT],
      visibility: 'private',
    };

    for (const action of AUTHORIZATION_ACTIONS) {
      const mem = authorizationService.authorizeResource(connShep, action, asShepherd, grantsForAllActions);
      const sql = authorizationService.sqlCondition(connShep, action, taskShape, 1, { includeSources: true });
      const expected = action === 'read' || action === 'shepherd' || action === 'release';
      expect({ action, allowed: mem.allowed }).toEqual({ action, allowed: expected });
      if (expected) {
        expect(sql.sources?.map((s) => s.basis)).toContain('shepherd');
      } else {
        expect(sql.sql).not.toContain('shepherd_principal_id');
      }
    }

    const agent = shepherdAgentActor(TASK_ID);
    const otherAgent = shepherdAgentActor(OTHER_TASK_ID);
    expect(authorizationService.authorizeResource(agent, 'shepherd', asShepherd).allowed).toBe(true);
    expect(authorizationService.authorizeResource(agent, 'release', asShepherd).allowed).toBe(false);
    expect(authorizationService.authorizeResource(otherAgent, 'shepherd', asShepherd).allowed).toBe(false);
    expect(authorizationService.sqlCondition(agent, 'shepherd', taskShape, 1).sql).toContain('shepherd_principal_id');
  });
});

describe('SD-B1 middleware & display parity (S3, S5)', () => {
  afterEach(() => jest.restoreAllMocks());

  it('S3: Shepherd-shaped acts skip write and evaluate ONLY shepherd (never write grant/owner fallback), and acknowledgeShepherd never widens', async () => {
    jest.spyOn(toolRegistryService, 'isAreaAllowedForActor').mockResolvedValue(true);
    jest.spyOn(connectorHoldService, 'holdsInForceForConnector').mockResolvedValue([]);
    const seenActions: string[] = [];
    jest.spyOn(authorizationRepository, 'authorizePoint').mockImplementation(async (_actor, _type, _id, action) => {
      seenActions.push(action);
      return action === 'write'
        ? { allowed: true, concealed: false, exists: true, resourceId: TASK_ID }
        : { allowed: false, concealed: false, exists: true, resourceId: TASK_ID };
    });

    const caller = chainConnector(['tasks:read', 'tasks:shepherd'], 'user');
    const makeReq = (body: Record<string, unknown>): any => ({
      method: 'PATCH',
      baseUrl: '',
      path: `/tasks/${TASK_ID}`,
      body,
      headers: {},
      principal: { id: CONNECTOR, handle: 'shep-conn', role: 'user' },
      scopes: caller.scopes,
      authenticated: true,
      authMethod: 'principal_api_key',
      delegationLinks: caller.delegation!.links,
      userId: 'shep-conn',
    });
    const makeRes = (): any => ({
      statusCode: 200,
      payload: null as any,
      locals: {},
      status(code: number) { this.statusCode = code; return this; },
      json(body: any) { this.payload = body; return this; },
    });

    const res1 = makeRes();
    const next1 = jest.fn();
    await sharedAuthorizationMiddleware(makeReq({ effort: 'high' }), res1, next1);
    expect(seenActions).toEqual(['shepherd']);
    expect(next1).not.toHaveBeenCalled();
    expect(res1.statusCode).toBe(403);
    expect(res1.payload?.code).toBe('FORBIDDEN');

    const resAck = makeRes();
    const nextAck = jest.fn();
    await sharedAuthorizationMiddleware(makeReq({ effort: 'high', acknowledgeShepherd: true }), resAck, nextAck);
    expect(nextAck).not.toHaveBeenCalled();
    expect(resAck.statusCode).toBe(403);

    seenActions.length = 0;
    const hint = await displayActDecision(makeReq({ effort: 'high' }), 'PATCH', `/tasks/${TASK_ID}`, { effort: 'high' });
    expect(seenActions).toEqual(['shepherd']);
    expect(hint.allowed).toBe(false);
  });

  it('S5: accountOwnedAdminArm and objectRoleAccessToggleAdminArm refuse Shepherd-only even for admin-class paths', async () => {
    jest.spyOn(toolRegistryService, 'isAreaAllowedForActor').mockResolvedValue(true);
    jest.spyOn(connectorHoldService, 'holdsInForceForConnector').mockResolvedValue([]);
    const querySpy = jest.spyOn(pool, 'connect').mockImplementation((() => Promise.reject(new Error('must not reach DB for S5 Shepherd-only'))) as any);
    const authorizePointSpy = jest.spyOn(authorizationRepository, 'authorizePoint').mockResolvedValue({
      allowed: false, concealed: false, exists: true, resourceId: TASK_ID,
    });
    const caller = chainConnector(['tasks:read', 'tasks:shepherd'], 'admin');
    const req: any = {
      method: 'PATCH',
      baseUrl: '',
      path: `/tasks/${TASK_ID}/access`,
      body: { restricted: true },
      headers: {},
      principal: { id: ACCOUNT, handle: 'admin-shep', role: 'admin' },
      scopes: caller.scopes,
      authenticated: true,
      authMethod: 'session',
      delegationLinks: caller.delegation!.links,
      userId: 'admin-shep',
    };
    const res: any = {
      statusCode: 200,
      payload: null as any,
      locals: {},
      status(code: number) { this.statusCode = code; return this; },
      json(body: any) { this.payload = body; return this; },
    };
    const next = jest.fn();

    await sharedAuthorizationMiddleware(req, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(403);
    expect(querySpy).not.toHaveBeenCalled();
    expect(authorizePointSpy).not.toHaveBeenCalled();
  });
});
