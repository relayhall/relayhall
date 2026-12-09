/**
 * "Sources I can use" (owner ruling E622, K-C8 option A): the reasons a source
 * of the caller's own set is usable (services/KnowledgeSourceUse.ts), without
 * a database. The stored-row behaviour is knowledgeSourcesUsableLive.test.ts's.
 *
 *   - the BASIS CENSUS: every basis the selector limb's own predicate can emit
 *     for a Service, for every kind of caller, is either named as a reason or
 *     declared as not one, so a new arm cannot silently go unexplained;
 *   - a reason is reported only when its arm admitted the source;
 *   - nothing is read about an id outside the given set;
 *   - a compartment row names only a Project the caller's own authority reads,
 *     and is not read at all when the chain does not resolve to an Account.
 */
jest.mock('../db/connection', () => ({ pool: { query: jest.fn(), connect: jest.fn() } }));

import { authorizationRepository } from '../services/AuthorizationRepository';
import type { AuthorizationActor, DelegationActorLink } from '../services/AuthorizationService';
import {
  knowledgeSourceUseService, USABLE_BASIS_IGNORED, USABLE_BASIS_OF, USABLE_BASIS_ORDER,
} from '../services/KnowledgeSourceUse';

const ACCOUNT = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const CONNECTOR = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';
const AGENT = 'cccccccc-3333-4333-8333-cccccccccccc';
const TASK = 'dddddddd-4444-4444-8444-dddddddddddd';
const SOURCE_A = '11111111-0000-4000-8000-0000000000a1';
const SOURCE_B = '22222222-0000-4000-8000-0000000000b2';
const PROJECT_READ = '0a0a0a0a-0000-4000-8000-00000000000a';
const PROJECT_HIDDEN = '0b0b0b0b-0000-4000-8000-00000000000b';

const link = (over: Partial<DelegationActorLink>): DelegationActorLink => ({
  principalId: ACCOUNT, kind: 'human', role: 'user', parentPrincipalId: null, boundTaskId: null, boundTaskRole: null,
  legacyIdentity: false, ownExpression: { scopes: 'parent', objects: 'parent' }, ...over,
});
const account = (role: string, scopes: string[] = ['knowledge-contents:read', 'services:read']): AuthorizationActor => ({
  principalId: ACCOUNT, handle: `u-${role}`, role, scopes, authenticated: true, delegation: null,
});
const connectorUnder = (role: string): AuthorizationActor => ({
  principalId: CONNECTOR, handle: 'connector', role: null, scopes: ['knowledge-contents:read', 'services:read'], authenticated: true,
  delegation: { links: [link({ principalId: CONNECTOR, kind: 'service', role: null, parentPrincipalId: ACCOUNT }), link({ role })] },
});
const agentUnder = (role: string): AuthorizationActor => ({
  principalId: AGENT, handle: 'agent', role: null, scopes: ['knowledge-contents:read'], authenticated: true,
  delegation: { links: [
    link({ principalId: AGENT, kind: 'agent', role: null, parentPrincipalId: CONNECTOR, boundTaskId: TASK }),
    link({ principalId: CONNECTOR, kind: 'service', role: null, parentPrincipalId: ACCOUNT }),
    link({ role }),
  ] },
});

const CALLERS: Array<[string, AuthorizationActor]> = [
  ['an ordinary Account', account('user')],
  ['an operator Account', account('operator')],
  ['an admin Account', account('admin')],
  ['a root caller', account('admin', ['root'])],
  ['a Connector of an ordinary Account', connectorUnder('user')],
  ['a Connector of an administrator Account', connectorUnder('admin')],
  ['an Agent of an ordinary Account', agentUnder('user')],
  ['an Agent of an administrator Account', agentUnder('operator')],
];

/** A stand-in that answers every basis column TRUE for every id, recording each statement. */
function everyArmHolds(seen: Array<{ text: string; params: unknown[] }>) {
  return {
    query: async (text: string, params: unknown[] = []) => {
      seen.push({ text, params });
      const columns = [...text.matchAll(/AS (basis_\d+)/g)].map((match) => match[1]);
      const ids = (params[0] as string[]) ?? [];
      return { rows: ids.map((id) => Object.fromEntries([['id', id], ...columns.map((column) => [column, true])])) };
    },
  };
}

afterEach(() => { jest.restoreAllMocks(); });

describe('the basis census', () => {
  it.each(CALLERS)('every basis the selector limb can emit for %s is a named reason or declared as none', async (_label, actor) => {
    const bases = await authorizationRepository.selectorCoverageBases(actor, 'service', [SOURCE_A], 'read', everyArmHolds([]));
    const emitted = bases.get(SOURCE_A) ?? [];
    expect(emitted.length).toBeGreaterThan(0);
    const unexplained = emitted.filter((basis) => !(basis in USABLE_BASIS_OF) && !USABLE_BASIS_IGNORED.includes(basis));
    expect(unexplained).toEqual([]);
  });

  it('names exactly the reasons of the view, in its order', () => {
    expect(USABLE_BASIS_ORDER).toEqual(['root', 'administrator', 'grant', 'selector', 'project', 'compartment']);
    expect([...new Set(Object.values(USABLE_BASIS_OF))].sort()).toEqual(['administrator', 'grant', 'root', 'selector']);
  });

  it('asks the selector limb itself: the administrator arm stays suppressed and the visibility arm is absent', async () => {
    const seen: Array<{ text: string; params: unknown[] }> = [];
    const bases = await authorizationRepository.selectorCoverageBases(account('admin'), 'service', [SOURCE_A], 'read', everyArmHolds(seen));
    expect(bases.get(SOURCE_A)).not.toContain('administrator');
    expect(bases.get(SOURCE_A)).not.toContain('visibility');
    expect(seen[0].text).not.toContain("'shared'");
  });
});

describe('the reasons', () => {
  const caller = { actor: account('user'), accountId: ACCOUNT, groupIds: ['eeeeeeee-5555-4555-8555-eeeeeeeeeeee'] };

  it('reports a reason only when its arm admitted the source, in the view\'s order', async () => {
    jest.spyOn(authorizationRepository, 'selectorCoverageBases').mockResolvedValue(new Map([
      [SOURCE_A, ['profile', 'grant', 'delegation-chain', 'role-grant']],
      [SOURCE_B, []],
    ]));
    const queryable = { query: jest.fn(async () => ({ rows: [] })) };
    const answer = await knowledgeSourceUseService.usableBecause(caller, [SOURCE_A, SOURCE_B], queryable);
    expect(answer.get(SOURCE_A)).toEqual([{ basis: 'grant' }, { basis: 'selector' }]);
    expect(answer.get(SOURCE_B)).toEqual([]);
  });

  it('reads nothing about an id outside the given set', async () => {
    const spy = jest.spyOn(authorizationRepository, 'selectorCoverageBases').mockResolvedValue(new Map());
    const queryable = { query: jest.fn(async () => ({ rows: [] })) };
    await knowledgeSourceUseService.usableBecause(caller, [SOURCE_A], queryable);
    expect(spy.mock.calls[0][2]).toEqual([SOURCE_A]);
    expect((queryable.query.mock.calls[0] as unknown[])[1]).toEqual([[SOURCE_A], ACCOUNT, caller.groupIds]);
    expect((queryable.query.mock.calls[1] as unknown[])[1]).toEqual([[SOURCE_A]]);
    const none = await knowledgeSourceUseService.usableBecause(caller, [], queryable);
    expect(none.size).toBe(0);
    expect(queryable.query).toHaveBeenCalledTimes(2);
  });

  it('names a compartment row only on a Project the caller reads, and keeps the Group mark', async () => {
    jest.spyOn(authorizationRepository, 'selectorCoverageBases').mockResolvedValue(new Map([[SOURCE_A, ['grant']]]));
    const readable = jest.spyOn(authorizationRepository, 'authorizedIds').mockResolvedValue(new Set([PROJECT_READ]));
    const queryable = { query: jest.fn(async () => ({ rows: [
      { source_id: SOURCE_A, project_id: PROJECT_READ, project_name: 'Launch plan', operation: 'read', expires_at: new Date('2026-12-01T00:00:00.000Z'), subject_type: 'group' },
      { source_id: SOURCE_A, project_id: PROJECT_HIDDEN, project_name: 'Hidden plan', operation: 'read', expires_at: null, subject_type: 'user' },
    ] })) };
    const answer = await knowledgeSourceUseService.usableBecause(caller, [SOURCE_A], queryable);
    expect(readable).toHaveBeenCalledWith(caller.actor, 'project', [PROJECT_READ, PROJECT_HIDDEN], 'read', queryable);
    expect(answer.get(SOURCE_A)).toEqual([
      { basis: 'grant' },
      { basis: 'compartment', projectId: PROJECT_READ, projectName: 'Launch plan', operation: 'read', expiresAt: '2026-12-01T00:00:00.000Z', via: 'group' },
    ]);
    expect(JSON.stringify(answer.get(SOURCE_A))).not.toContain('Hidden plan');
  });

  it('reads no compartment row when the chain does not resolve to an Account', async () => {
    jest.spyOn(authorizationRepository, 'selectorCoverageBases').mockResolvedValue(new Map([[SOURCE_A, ['profile']]]));
    const queryable = { query: jest.fn(async () => ({ rows: [] })) };
    const answer = await knowledgeSourceUseService.usableBecause({ ...caller, accountId: null }, [SOURCE_A], queryable);
    expect(answer.get(SOURCE_A)).toEqual([{ basis: 'selector' }]);
    expect(queryable.query).not.toHaveBeenCalled();
  });

  it('names Project-derived reasons in order before compartment rows when project coverage holds', async () => {
    const kpa = await import('../services/KnowledgeProjectAccess');
    jest.spyOn(authorizationRepository, 'selectorCoverageBases').mockResolvedValue(new Map([[SOURCE_A, ['grant']]]));
    jest.spyOn(kpa, 'projectCoveredSourcesWithProjects').mockResolvedValue(
      new Map([[SOURCE_A, [{ id: PROJECT_READ, name: 'Launch plan', status: 'active' }]]]),
    );
    const queryable = { query: jest.fn(async () => ({ rows: [] })) };
    const answer = await knowledgeSourceUseService.usableBecause(caller, [SOURCE_A], queryable);
    expect(answer.get(SOURCE_A)).toEqual([
      { basis: 'grant' },
      { basis: 'project', projectId: PROJECT_READ, projectName: 'Launch plan' },
    ]);
  });
});
