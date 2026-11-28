/**
 * Machinery row 2086764: NotificationActionsService sort precision across
 * SQL and JS (`list`, `listForOwner` own-scope, `listForOwner` owning-account).
 *
 * Verifies with a mocked pool that:
 *   1. Verify and Stuck items within the same millisecond are ordered by
 *      database microsecond (`since_us`) and then code-point `id`, never
 *      swapped by millisecond `Date.parse` truncation.
 *   2. A caller with no owning Account (`scope: 'own'`) returns the exact same
 *      order as `list()` even when same-millisecond items have inverted UUIDs.
 *   3. Merging caller + owning-account items in `listForOwner()` preserves the
 *      microsecond-then-id order across both lists, keeps Stuck `NULL` `since`
 *      last, and breaks same-millisecond Decision/Skill ties by key code point.
 */

const verifyRowsByPrincipal = new Map<string, any[]>();
const stuckRowsByPrincipal = new Map<string, any[]>();
const mockPoolQuery = jest.fn(async (sql: string, params: any[] = []) => {
  const normalized = String(sql).replace(/\s+/g, ' ').trim();
  if (normalized.includes('my_subtree(id)') && normalized.endsWith('SELECT id::text AS id FROM my_subtree')) {
    return { rows: [{ id: String(params[0]) }] };
  }
  if (normalized.includes('AS as_verifier') && normalized.includes('FROM open')) {
    return { rows: verifyRowsByPrincipal.get(String(params[0])) ?? [] };
  }
  if (normalized.includes('AS stuck_at') && normalized.includes('FROM tasks st')) {
    return { rows: stuckRowsByPrincipal.get(String(params[0])) ?? [] };
  }
  if (normalized.startsWith('SELECT item_key, since FROM notification_action_seen')) {
    return { rows: [] };
  }
  return { rows: [] };
});

jest.mock('../db/connection', () => ({
  pool: {
    query: (...args: any[]) => mockPoolQuery(args[0], args[1]),
    connect: jest.fn(),
  },
}));

const mockHubList = jest.fn(async (_hub: any, _query: any) => [] as any[]);
jest.mock('../services/ApprovalHubService', () => {
  const actual = jest.requireActual('../services/ApprovalHubService');
  return {
    ...actual,
    approvalHubService: {
      list: (hub: any, query: any) => mockHubList(hub, query),
    },
  };
});

jest.mock('../services/VerifierUsability', () => {
  const actual = jest.requireActual('../services/VerifierUsability');
  return {
    ...actual,
    usableVerifierPrincipalIds: jest.fn(async () => []),
  };
});

jest.mock('../services/AuthorizationRepository', () => ({
  authorizationRepository: {
    authorizedIds: jest.fn(async () => new Set<string>()),
  },
}));

import {
  NotificationActionsService,
  type ActionsViewer,
} from '../services/NotificationActionsService';
import type { AuthorizationListScope } from '../services/AuthorizationRepository';

const CALLER_ID = '11111111-1111-4111-8111-111111111111';
const ACCOUNT_ID = '22222222-2222-4222-8222-222222222222';

const emptyTaskScope: AuthorizationListScope<'task'> = {
  type: 'task',
  from: 'tasks t',
  id: 't.id',
  render: () => ({ sql: 'TRUE', params: [] }),
};

function makeViewer(principalId: string, isSession: boolean): ActionsViewer {
  return {
    principalId,
    isSession,
    taskScope: emptyTaskScope,
    projectScope: null,
    hub: {
      principalId,
      isRoot: false,
      administratorOk: false,
      principalKind: isSession ? 'human' : 'service',
      scopes: ['tasks:read'],
      actor: { principalId, isRoot: false, scopes: ['tasks:read'] } as any,
      authMethod: isSession ? 'session' : 'principal_api_key',
      sessionId: isSession ? 'sess-1' : null,
      handle: isSession ? 'owner' : 'connector',
    },
    skillScope: null,
    skillViewer: null,
  };
}

describe('NotificationActionsService — microsecond & id order parity (2086764)', () => {
  const service = new NotificationActionsService({ query: mockPoolQuery } as any);

  beforeEach(() => {
    verifyRowsByPrincipal.clear();
    stuckRowsByPrincipal.clear();
    mockPoolQuery.mockClear();
    mockHubList.mockReset();
    mockHubList.mockResolvedValue([]);
  });

  it('orders same-millisecond Verify and Stuck items by since_us then id across list() and own-scope listForOwner()', async () => {
    // Higher UUID has EARLIER microsecond inside the same millisecond (.678100 vs .678900).
    // Date.parse millisecond sort + key tie-break would put idA before idB; SQL puts idB before idA.
    const idA = '00000000-0000-4000-8000-000000000001';
    const idB = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
    const idC = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const idD = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

    const tLateUs = '2026-01-02T03:04:05.678Z';
    const usEarly = '1767323045678100';
    const usLate = '1767323045678900';
    const usTie = '1767323046000000';

    verifyRowsByPrincipal.set(CALLER_ID, [
      { id: idB, title: 'V early us', project_id: null, since: tLateUs, since_us: usEarly, reasons: ['verifier'] },
      { id: idA, title: 'V late us', project_id: null, since: tLateUs, since_us: usLate, reasons: ['verifier'] },
      { id: idC, title: 'V tie 1', project_id: null, since: '2026-01-02T03:04:06.000Z', since_us: usTie, reasons: ['verifier'] },
      { id: idD, title: 'V tie 2', project_id: null, since: '2026-01-02T03:04:06.000Z', since_us: usTie, reasons: ['verifier'] },
    ]);
    stuckRowsByPrincipal.set(CALLER_ID, [
      { id: idB, title: 'S early us', project_id: null, status: 'stuck', since: tLateUs, since_us: usEarly, reason: 'r1' },
      { id: idA, title: 'S late us', project_id: null, status: 'stuck', since: tLateUs, since_us: usLate, reason: 'r2' },
      { id: idC, title: 'S null since', project_id: null, status: 'stuck', since: null, since_us: null, reason: 'r3' },
    ]);

    const viewer = makeViewer(CALLER_ID, true);
    const plain = await service.list(viewer);
    const own = await service.listForOwner(viewer, null, new Date('2026-01-02T03:05:00.000Z'));

    expect(own.scope).toBe('own');
    expect(plain.items.map((i) => i.key)).toEqual([
      `verify:${idB}`,
      `verify:${idA}`,
      `verify:${idC}`,
      `verify:${idD}`,
      `stuck:${idB}`,
      `stuck:${idA}`,
      `stuck:${idC}`,
    ]);
    expect(own.items.map((i) => i.key)).toEqual(plain.items.map((i) => i.key));
  });

  it('preserves since_us then key order when merging caller and owning-account items and breaks hub same-ms ties by key', async () => {
    const idLower = '10000000-0000-4000-8000-000000000001';
    const idHigher = '90000000-0000-4000-8000-000000000009';
    const sameMs = '2026-01-02T03:04:05.678Z';

    // Caller owns lower UUID at later microsecond; account owns higher UUID at earlier microsecond.
    verifyRowsByPrincipal.set(CALLER_ID, [
      { id: idLower, title: 'Caller V', project_id: null, since: sameMs, since_us: '1767323045678900', reasons: ['verifier'] },
    ]);
    verifyRowsByPrincipal.set(ACCOUNT_ID, [
      { id: idHigher, title: 'Account V', project_id: null, since: sameMs, since_us: '1767323045678100', reasons: ['verifier'] },
    ]);

    mockHubList.mockImplementation(async (hub: any) => {
      if (hub.principalId !== ACCOUNT_ID) return [];
      return [
        { id: 'bbbb', kind: 'approval', status: 'pending', decidable: true, requestedAt: sameMs, refs: { task: { title: 'D2' } } },
        { id: 'aaaa', kind: 'approval', status: 'pending', decidable: true, requestedAt: sameMs, refs: { task: { title: 'D1' } } },
        { id: 'zzzz', kind: 'skill-publish', status: 'pending', requestedAt: sameMs, skill: { id: 's2', name: 'S2', version: 1 } },
        { id: 'mmmm', kind: 'skill-publish', status: 'pending', requestedAt: sameMs, skill: { id: 's1', name: 'S1', version: 1 } },
      ];
    });

    const caller = makeViewer(CALLER_ID, false);
    const account = makeViewer(ACCOUNT_ID, true);
    const queue = await service.listForOwner(caller, account, new Date('2026-01-02T03:05:00.000Z'));

    expect(queue.scope).toBe('owning-account');
    expect(queue.items.map((i) => i.key)).toEqual([
      'decision:aaaa',
      'decision:bbbb',
      `verify:${idHigher}`,
      `verify:${idLower}`,
      'skill:mmmm',
      'skill:zzzz',
    ]);
  });
});
