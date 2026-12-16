/**
 * Decision Wake Kind v1.1 (E1049, E1058, E1085) unit tests without a live database:
 *   - FeedEventService blocks `object_type = 'approval'` for every bearer/non-session caller
 *     (even a root-scoped bearer satisfying blanket) while admitting human login sessions;
 *   - NotificationEndpointService fails closed on any `approval` notice;
 *   - WebhookService exposes zero `approval.*` events;
 *   - ConnectorWakeService sends `{ kind: "decision", id }` strictly on `?wake=3`,
 *     enforces requester-subtree exclusion and DB deduplication, and writes receipts
 *     exclusively to `audit_events` (`resourceType: 'approval'`, zero `task_stream_entries`).
 */
import { WebSocket } from 'ws';
import { FeedEventService } from '../services/FeedEventService';
import { NotificationEndpointService } from '../services/NotificationEndpointService';
import { OBSERVABLE_EVENTS, WEBHOOK_EVENTS } from '../services/WebhookService';
import { ConnectorWakeService, DEFAULT_WAKE_CONFIG } from '../services/ConnectorWakeService';
import { parseWakeClientFrame, parseWakeProtocol } from '../utils/connectorWakeProtocol';
import { NotificationActionsService } from '../services/NotificationActionsService';
import { approvalHubService, CONNECTOR_HOLD_KIND, LIFECYCLE_STALE_KIND } from '../services/ApprovalHubService';
import { connectorDriftQueueService } from '../services/ConnectorDriftQueueService';

const ACCOUNT_ID = '00000000-0000-4000-8000-000000000001';
const SERVICE_ID = '00000000-0000-4000-8000-0000000000aa';
const CONNECTOR_ID = '00000000-0000-4000-8000-0000000000bb';
const APPROVAL_ID = '00000000-0000-4000-8000-0000000000dd';
const APPROVAL_REQ_SUBTREE = '00000000-0000-4000-8000-0000000000de';
const TASK_ID = '00000000-0000-4000-8000-0000000000cc';

class FakeSocket {
  readyState: number = WebSocket.OPEN;
  bufferedAmount = 0;
  frames: any[] = [];
  send(data: string, cb?: () => void): void { this.frames.push(JSON.parse(data)); cb?.(); }
}

describe('E1058 / E1085 zero bearer & webhook approval events', () => {
  test('WebhookService carries zero approval events', () => {
    expect(WEBHOOK_EVENTS.some((e) => e.startsWith('approval'))).toBe(false);
    expect([...OBSERVABLE_EVENTS].some((e) => e.startsWith('approval'))).toBe(false);
  });

  test('NotificationEndpointService refuses every approval webhook fail-closed', async () => {
    const query = jest.fn();
    const fetchSpy = jest.spyOn(global, 'fetch');
    try {
      const svc = new NotificationEndpointService({ query } as any);
      expect(await svc.dispatchException({
        name: 'approval.requested', objectType: 'approval', objectId: APPROVAL_ID, occurredAt: new Date().toISOString(),
      })).toBe(0);
      expect(await svc.dispatchToPrincipal(ACCOUNT_ID, {
        name: 'approval.decided', objectType: 'approval', objectId: APPROVAL_ID, occurredAt: new Date().toISOString(),
      })).toBe(0);
      expect(query).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test('FeedEventService blocks approval rows for root-scoped bearers and cli_session, admits root human login session', async () => {
    const rows = [
      {
        cursor: '1', name: 'approval.requested', object_type: 'approval', object_id: APPROVAL_ID,
        occurred_at: '2026-11-27T00:00:00.000Z', actor_principal_id: CONNECTOR_ID, actor_handle: 'conn',
        project_id: null, owner_principal_id: null, globally_visible: false, payload: {},
      },
      {
        cursor: '2', name: 'task.created', object_type: 'task', object_id: TASK_ID,
        occurred_at: '2026-11-27T00:00:01.000Z', actor_principal_id: ACCOUNT_ID, actor_handle: 'owner',
        project_id: null, owner_principal_id: ACCOUNT_ID, globally_visible: false, payload: {},
      },
    ];
    const pool = { query: jest.fn(async () => ({ rows })) } as any;
    const feed = new FeedEventService(pool);

    for (const authMethod of ['principal_api_key', 'legacy_api_key', 'cli_session', 'gateway_obo', undefined]) {
      const res = await feed.listSince({
        principalId: CONNECTOR_ID, handle: 'root-bearer', role: 'admin', scopes: ['root'], authenticated: true, authMethod,
      }, 0, 200, { basis: 'scanned' }); // the row-by-row rule (card bb88d00b: the SQL form is proved live)
      expect(res.events.map((e) => e.objectType)).toEqual(['task']);
      expect(res.nextCursor).toBe('2');
    }

    for (const authMethod of ['session', 'dashboard_jwt']) {
      const res = await feed.listSince({
        principalId: ACCOUNT_ID, handle: 'paulina', role: 'admin', scopes: ['root'], authenticated: true, authMethod,
      }, 0, 200, { basis: 'scanned' }); // the row-by-row rule (card bb88d00b: the SQL form is proved live)
      expect(res.events.map((e) => e.objectType)).toEqual(['approval', 'task']);
    }
  });
});

describe('ConnectorWakeService protocol 3 decision wake unit contract', () => {
  test('protocol 3 parsing accepts wake=3 and closed decision wake.ack frames', () => {
    expect(parseWakeProtocol('3')).toBe(3);
    const ack = JSON.stringify({ type: 'wake.ack', kind: 'decision', id: APPROVAL_ID });
    expect(parseWakeClientFrame(ack, 1)).toBeNull();
    expect(parseWakeClientFrame(ack, 2)).toBeNull();
    expect(parseWakeClientFrame(ack, 3)).toEqual({
      type: 'wake.ack',
      decisionAck: { kind: 'decision', id: APPROVAL_ID, telemetry: null },
    });
    expect(parseWakeClientFrame(JSON.stringify({ type: 'wake.ack', kind: 'decision', id: APPROVAL_ID, extra: 1 }), 3)).toBeNull();
  });

  test('sends strictly {kind, id} on ?wake=3 only, excludes requester subtree, and writes receipt to audit_events only', async () => {
    const now = { value: 2_000_000 };
    const state = {
      audits: [] as any[],
      streams: [] as any[],
      deliveries: new Map<string, any>(),
      stillPending: true,
    };
    const client = {
      query: jest.fn(async (sql: string, params: any[]) => {
        if (/INSERT INTO task_stream_entries/.test(sql)) state.streams.push(params);
        if (/UPDATE decision_wake_deliveries/.test(sql)) {
          const row = state.deliveries.get(params[0]);
          if (row) row.status = params[1];
        }
        return { rows: [] };
      }),
      release: jest.fn(),
    };
    const pool: any = {
      query: jest.fn(async (sql: string, params: any[]) => {
        if (/FROM services/.test(sql) && /decision_wake_enabled = TRUE/.test(sql)) {
          return { rows: [{ account_id: ACCOUNT_ID, account_handle: 'paulina', account_role: 'admin' }] };
        }
        if (/FROM services/.test(sql)) return { rows: [{ id: SERVICE_ID }] };
        if (/FROM feed_events/.test(sql)) return { rows: [{ cursor: '10' }] };
        if (/FROM approvals a/.test(sql) && /ANY\(\$2::uuid\[\]\)/.test(sql)) {
          return {
            rows: [
              { approval_id: APPROVAL_ID, in_connector_subtree: false },
              { approval_id: APPROVAL_REQ_SUBTREE, in_connector_subtree: true },
            ].filter((r) => (params[1] as string[]).includes(r.approval_id)),
          };
        }
        if (/FROM approvals a/.test(sql)) {
          return { rows: state.stillPending ? [{ in_connector_subtree: false }] : [] };
        }
        if (/INSERT INTO decision_wake_deliveries/.test(sql)) {
          const key = `${params[0]}|${params[2]}`;
          if ([...state.deliveries.values()].some((d) => d.key === key)) return { rows: [] };
          state.deliveries.set(params[4], { key, status: 'pending', wakeId: params[4] });
          return { rows: [{ wake_id: params[4] }] };
        }
        if (/UPDATE decision_wake_deliveries/.test(sql)) {
          const row = state.deliveries.get(params[0]);
          if (row) { row.attempts = params[1]; row.sends = params[2]; }
          return { rows: [] };
        }
        throw new Error(`unexpected SQL: ${sql}`);
      }),
      connect: jest.fn(async () => client),
    };
    const actor = {
      principalId: CONNECTOR_ID, handle: 'workstation', role: 'user',
      scopes: ['tasks:read'], authenticated: true, authMethod: 'principal_api_key',
      delegation: {
        links: [
          { principalId: CONNECTOR_ID, kind: 'service', role: 'user', parentPrincipalId: ACCOUNT_ID, boundTaskId: null, legacyIdentity: false, ownExpression: null },
          { principalId: ACCOUNT_ID, kind: 'human', role: 'admin', parentPrincipalId: null, boundTaskId: null, legacyIdentity: false, ownExpression: null },
        ],
      },
    };
    const service = new ConnectorWakeService(pool, { ...DEFAULT_WAKE_CONFIG, intervalMs: 50 }, {
      clock: () => now.value,
      feed: { listSince: async () => ({ events: [], nextCursor: '10' }) },
      subscribers: { actorForConnector: async () => ({ ok: true, principalId: CONNECTOR_ID, credentialId: 'cred-1', actor }) as any },
      audit: { record: jest.fn(async (w: any) => { state.audits.push(w); return {} as any; }) },
      actions: {
        openTaskItems: async () => ({ verify: new Map(), stuck: new Map() }),
        listForOwner: async () => ({
          scope: 'owning-account',
          items: [
            {
              key: `decision:${APPROVAL_ID}`, kind: 'decision', seen: false, reasons: [], since: '2026-11-27T00:00:00.000Z',
              object: { type: 'approval', id: APPROVAL_ID, title: null }, project: null,
              href: `/notifications?tab=approvals&approval=${APPROVAL_ID}`, detail: {},
              readable: false, waitingOn: 'account', waitedSeconds: 1,
            },
            {
              key: `decision:${APPROVAL_REQ_SUBTREE}`, kind: 'decision', seen: false, reasons: [], since: '2026-11-27T00:00:00.000Z',
              object: { type: 'approval', id: APPROVAL_REQ_SUBTREE, title: null }, project: null,
              href: `/notifications?tab=approvals&approval=${APPROVAL_REQ_SUBTREE}`, detail: {},
              readable: false, waitingOn: 'account', waitedSeconds: 1,
            },
          ],
          counts: { decision: 2, verify: 0, stuck: 0, skill: 0, adjust: 0, credential_expiry: 0, connector_stale: 0, total: 2, unseen: 2 },
          capped: { decision: false, verify: false, stuck: false, skill: false, adjust: false, credential_expiry: false, connector_stale: false },
          asOf: '2026-11-27T00:00:01.000Z',
        }),
      },
      taskScope: (() => ({ id: 't.id', from: 'tasks t', render: () => ({ sql: 'TRUE', params: [] }) })) as any,
    });

    const ws2 = new FakeSocket();
    const ws3 = new FakeSocket();
    expect(await service.attach(ws2 as any, CONNECTOR_ID, 2)).toEqual({ enabled: true, serviceId: SERVICE_ID });
    expect(await service.attach(ws3 as any, CONNECTOR_ID, 3)).toEqual({ enabled: true, serviceId: SERVICE_ID });

    await service.runPass();
    expect(ws2.frames).toEqual([]);
    expect(ws3.frames).toEqual([{ kind: 'decision', id: APPROVAL_ID }]);
    expect(Object.keys(ws3.frames[0]).sort()).toEqual(['id', 'kind']);

    now.value += 25;
    const acked = await service.acknowledgeDecision(
      { principalId: CONNECTOR_ID, handle: 'workstation', credentialId: 'cred-1', delegationLinks: actor.delegation.links as any, actor: actor as any },
      { kind: 'decision', id: APPROVAL_ID, telemetry: null },
      { socket: ws3 as any },
    );
    expect(acked).toBe(true);
    expect(state.streams).toEqual([]);
    expect(state.audits).toHaveLength(1);
    expect(state.audits[0]).toMatchObject({
      action: 'connector.wake.acknowledged',
      resourceType: 'approval',
      resourceId: APPROVAL_ID,
      outcome: 'success',
      metadata: {
        wakeKind: 'decision',
        approvalId: APPROVAL_ID,
        serviceId: SERVICE_ID,
        connectorPrincipalId: CONNECTOR_ID,
        decidingAccountPrincipalId: ACCOUNT_ID,
        outcome: 'acknowledged',
        fallback: null,
      },
    });
  });

  it('prefers uncapped openOwnerDecisionIds over capped listForOwner when both exist (a72cdc30)', async () => {
    const olderIds = Array.from({ length: 200 }, (_, i) => `10000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`);
    const newestId = '10000000-0000-4000-8000-000000000201';
    const now = { value: 2_000_000 };
    const pool = {
      query: jest.fn(async (sql: string) => {
        if (/FROM services/.test(sql) && /decision_wake_enabled = TRUE/.test(sql)) {
          return { rows: [{ account_id: ACCOUNT_ID, account_handle: 'paulina', account_role: 'admin' }] };
        }
        if (/FROM services/.test(sql)) return { rows: [{ id: SERVICE_ID }] };
        if (/FROM feed_events/.test(sql)) return { rows: [{ cursor: '10' }] };
        if (/FROM approvals a/.test(sql) && /ANY\(\$2::uuid\[\]\)/.test(sql)) {
          return { rows: [{ approval_id: newestId, in_connector_subtree: false, already_recorded: false }] };
        }
        if (/FROM approvals a/.test(sql)) {
          return { rows: [{ in_connector_subtree: false }] };
        }
        if (/INSERT INTO decision_wake_deliveries/.test(sql)) {
          return { rows: [{ wake_id: 'wake-201' }] };
        }
        return { rows: [] };
      }),
    } as any;
    const actor = {
      principalId: CONNECTOR_ID, handle: 'workstation', role: 'user',
      scopes: ['tasks:read'], authenticated: true, authMethod: 'principal_api_key',
      delegation: {
        links: [
          { principalId: CONNECTOR_ID, kind: 'service', role: 'user', parentPrincipalId: ACCOUNT_ID, boundTaskId: null, legacyIdentity: false, ownExpression: null },
          { principalId: ACCOUNT_ID, kind: 'human', role: 'admin', parentPrincipalId: null, boundTaskId: null, legacyIdentity: false, ownExpression: null },
        ],
      },
    };
    const openOwnerDecisionIds = jest.fn(async () => [newestId, ...olderIds]);
    const listForOwner = jest.fn(async () => ({
      scope: 'owning-account' as const,
      items: olderIds.map((id) => ({
        key: `decision:${id}`, kind: 'decision' as const, seen: false, reasons: [], since: '2026-11-27T00:00:00.000Z',
        object: { type: 'approval' as const, id, title: null }, project: null,
        href: `/notifications?tab=approvals&approval=${id}`, detail: {},
        readable: false, waitingOn: 'account' as const, waitedSeconds: 1,
      })),
      counts: { decision: 200, verify: 0, stuck: 0, skill: 0, adjust: 0, credential_expiry: 0, connector_stale: 0, total: 200, unseen: 200 },
      capped: { decision: true, verify: false, stuck: false, skill: false, adjust: false, credential_expiry: false, connector_stale: false },
      asOf: '2026-11-27T00:00:01.000Z',
    }));
    const service = new ConnectorWakeService(pool, { ...DEFAULT_WAKE_CONFIG, intervalMs: 50 }, {
      clock: () => now.value,
      feed: { listSince: async () => ({ events: [], nextCursor: '10' }) },
      subscribers: { actorForConnector: async () => ({ ok: true, principalId: CONNECTOR_ID, credentialId: 'cred-1', actor }) as any },
      audit: { record: jest.fn(async () => ({} as any)) },
      actions: {
        openTaskItems: async () => ({ verify: new Map(), stuck: new Map() }),
        listForOwner,
        openOwnerDecisionIds,
      },
      taskScope: (() => ({ id: 't.id', from: 'tasks t', render: () => ({ sql: 'TRUE', params: [] }) })) as any,
    });
    const ws3 = new FakeSocket();
    await service.attach(ws3 as any, CONNECTOR_ID, 3);
    await service.runPass();
    expect(openOwnerDecisionIds).toHaveBeenCalled();
    expect(ws3.frames).toEqual([{ kind: 'decision', id: newestId }]);
  });

  it('preempts un-acked silent decision wakes for newer decisions and drains backlog after one backoff (973d4fa9)', async () => {
    const id1 = '20000000-0000-4000-8000-000000000001';
    const id2 = '20000000-0000-4000-8000-000000000002';
    const id3 = '20000000-0000-4000-8000-000000000003';
    const id0 = '20000000-0000-4000-8000-000000000000';
    const now = { value: 2_000_000 };
    const state = {
      audits: [] as any[],
      deliveries: new Map<string, any>(),
      rows: new Map<string, { approval_id: string; requested_at_iso: string }>([
        [id1, { approval_id: id1, requested_at_iso: '2026-12-02T10:00:01.000000Z' }],
        [id2, { approval_id: id2, requested_at_iso: '2026-12-02T10:00:02.000000Z' }],
        [id0, { approval_id: id0, requested_at_iso: '2026-12-02T10:00:00.000000Z' }],
      ]),
    };
    const client = {
      query: jest.fn(async (sql: string, params: any[]) => {
        if (/UPDATE decision_wake_deliveries/.test(sql)) {
          const row = state.deliveries.get(params[0]);
          if (row) row.status = params[1];
        }
        return { rows: [] };
      }),
      release: jest.fn(),
    };
    const pool = {
      query: jest.fn(async (sql: string, params: any[]) => {
        if (/FROM services/.test(sql) && /decision_wake_enabled = TRUE/.test(sql)) {
          return { rows: [{ account_id: ACCOUNT_ID, account_handle: 'paulina', account_role: 'admin' }] };
        }
        if (/FROM services/.test(sql)) return { rows: [{ id: SERVICE_ID }] };
        if (/FROM feed_events/.test(sql)) return { rows: [{ cursor: '10' }] };
        if (/FROM approvals a/.test(sql) && /ANY\(\$2::uuid\[\]\)/.test(sql)) {
          return {
            rows: (params[1] as string[])
              .map((id) => state.rows.get(id))
              .filter((r): r is { approval_id: string; requested_at_iso: string } => Boolean(r))
              .sort((a, b) => (a.requested_at_iso > b.requested_at_iso ? -1 : 1))
              .map((r) => ({ ...r, in_connector_subtree: false, already_recorded: false })),
          };
        }
        if (/FROM approvals a/.test(sql)) {
          return { rows: state.rows.has(params[1]) ? [{ in_connector_subtree: false }] : [] };
        }
        if (/INSERT INTO decision_wake_deliveries/.test(sql)) {
          state.deliveries.set(params[4], { approvalId: params[0], status: 'pending' });
          return { rows: [{ wake_id: params[4] }] };
        }
        if (/UPDATE decision_wake_deliveries/.test(sql)) return { rows: [] };
        throw new Error(`unexpected SQL: ${sql}`);
      }),
      connect: jest.fn(async () => client),
    } as any;
    const actor = {
      principalId: CONNECTOR_ID, handle: 'workstation', role: 'user',
      scopes: ['tasks:read'], authenticated: true, authMethod: 'principal_api_key',
      delegation: {
        links: [
          { principalId: CONNECTOR_ID, kind: 'service', role: 'user', parentPrincipalId: ACCOUNT_ID, boundTaskId: null, legacyIdentity: false, ownExpression: null },
          { principalId: ACCOUNT_ID, kind: 'human', role: 'admin', parentPrincipalId: null, boundTaskId: null, legacyIdentity: false, ownExpression: null },
        ],
      },
    };
    const queue = [id2, id1, id0];
    const service = new ConnectorWakeService(pool, {
      ...DEFAULT_WAKE_CONFIG,
      intervalMs: 50,
      maxPendingPerEndpoint: 2,
      backoffBaseMs: 5000,
      backoffMaxMs: 5000,
    }, {
      clock: () => now.value,
      feed: { listSince: async () => ({ events: [], nextCursor: '10' }) },
      subscribers: { actorForConnector: async () => ({ ok: true, principalId: CONNECTOR_ID, credentialId: 'cred-1', actor }) as any },
      audit: { record: jest.fn(async (w: any) => { state.audits.push(w); return {} as any; }) },
      actions: {
        openTaskItems: async () => ({ verify: new Map(), stuck: new Map() }),
        openOwnerDecisionIds: async () => [...queue],
      },
      taskScope: (() => ({ id: 't.id', from: 'tasks t', render: () => ({ sql: 'TRUE', params: [] }) })) as any,
    });
    const ws3 = new FakeSocket();
    await service.attach(ws3 as any, CONNECTOR_ID, 3);

    // Pass 1: newest 2 (id2, id1) fill both slots on silent Connector; older id0 waits.
    await service.runPass();
    expect(ws3.frames).toEqual([
      { kind: 'decision', id: id2 },
      { kind: 'decision', id: id1 },
    ]);
    expect(service.pendingDecisionWakes()).toHaveLength(2);

    // New decision id3 arrives 50ms later (well before 5000ms retry backoff): immediately preempts oldest (id1).
    now.value += 50;
    queue.unshift(id3);
    state.rows.set(id3, { approval_id: id3, requested_at_iso: '2026-12-02T10:00:03.000000Z' });
    await service.runPass();
    expect(ws3.frames).toEqual([
      { kind: 'decision', id: id2 },
      { kind: 'decision', id: id1 },
      { kind: 'decision', id: id3 },
    ]);
    expect(service.pendingDecisionWakes().map((w) => w.approvalId)).toEqual([id2, id3]);
    expect(state.audits.map((a) => [a.action, a.resourceId])).toEqual([['connector.wake.unanswered', id1]]);

    // After 1 backoff window (5000ms) with no ack, older backlog id0 preempts silent id2 without waiting 4 attempts.
    now.value += 5000;
    await service.runPass();
    expect(ws3.frames.map((f) => f.id)).toContain(id0);
    expect(service.pendingDecisionWakes().length).toBeLessThanOrEqual(2);
  });
});

describe('2087642: NotificationActionsService.listForOwner excludes holds/lifecycle-stale before capping', () => {
  test('older connector holds and lifecycle-stale items do not trip capped.decision or evict newest approvals for bearers', async () => {
    const emptyScope = () => ({ id: 't.id', from: 'tasks t', render: () => ({ sql: 'FALSE', params: [] }) }) as any;
    const fakePool = {
      query: jest.fn(async (sql: string) => {
        if (/WITH RECURSIVE subtree/.test(sql)) return { rows: [{ id: ACCOUNT_ID }] };
        return { rows: [] };
      }),
    } as any;
    const svc = new NotificationActionsService(fakePool);
    const makeApproval = (idx: number, iso: string) => ({
      id: `00000000-0000-4000-8000-${String(idx).padStart(12, '0')}`,
      kind: 'change',
      status: 'pending',
      decidable: true,
      requestedAt: iso,
      requesterHandle: 'req',
      refs: { task: null, phase: null, project: null },
    });
    const makeOwnerOnly = (kind: string, idx: number, iso: string) => ({
      id: `hold-${idx}`,
      kind,
      status: 'pending',
      decidable: true,
      requestedAt: iso,
      requesterHandle: 'svc',
      refs: { task: null, phase: null, project: null },
      ...(kind === LIFECYCLE_STALE_KIND ? {
        lifecycleStale: {
          sourceId: 'src-1',
          sourceSlug: 'src-1',
          sourceName: 'Source 1',
          staleSinceAt: iso,
          lastGoodRenewalAt: null,
          lastRefusalReason: null,
        },
      } : {}),
    });

    const olderOwnerOnly = [
      ...Array.from({ length: 10 }, (_, i) => makeOwnerOnly(CONNECTOR_HOLD_KIND, i + 1, `2026-12-01T00:00:${String(i).padStart(2, '0')}.000Z`)),
      ...Array.from({ length: 2 }, (_, i) => makeOwnerOnly(LIFECYCLE_STALE_KIND, i + 1, `2026-12-01T00:01:${String(i).padStart(2, '0')}.000Z`)),
    ];
    let currentApprovals = Array.from({ length: 200 }, (_, i) =>
      makeApproval(i + 1, `2026-12-02T00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`));

    const hubSpy = jest.spyOn(approvalHubService, 'list').mockImplementation(async (viewer) => {
      if (viewer.principalId === ACCOUNT_ID) return [...olderOwnerOnly, ...currentApprovals] as any;
      return [];
    });
    const driftSpy = jest.spyOn(connectorDriftQueueService, 'adjustSummaries').mockResolvedValue([]);
    const caller: any = {
      principalId: CONNECTOR_ID,
      isSession: false,
      taskScope: emptyScope(),
      projectScope: null,
      hub: { principalId: CONNECTOR_ID, isRoot: false, administratorOk: false, principalKind: 'service', scopes: ['tasks:read'], actor: { principalId: CONNECTOR_ID, scopes: ['tasks:read'] }, authMethod: 'principal_api_key' },
    };
    const account: any = {
      principalId: ACCOUNT_ID,
      isSession: true,
      taskScope: emptyScope(),
      projectScope: emptyScope(),
      hub: { principalId: ACCOUNT_ID, isRoot: false, administratorOk: true, principalKind: 'human', scopes: ['tasks:read'], actor: { principalId: ACCOUNT_ID, scopes: ['tasks:read'] }, authMethod: 'session' },
    };
    try {
      const res200 = await svc.listForOwner(caller, account);
      expect(res200.capped.decision).toBe(false);
      expect(res200.counts.decision).toBe(200);
      expect(res200.items.some((it) => it.object.id === currentApprovals[199].id)).toBe(true);
      expect(res200.items.some((it) => it.reasons.includes(CONNECTOR_HOLD_KIND) || it.reasons.includes(LIFECYCLE_STALE_KIND))).toBe(false);

      // Login session list keeps owner-only items and counts them toward its own cap.
      const ownSession = await svc.list(account);
      expect(ownSession.capped.decision).toBe(true);

      // 201st real approval trips capped.decision for the bearer and evicts newest (oldest-first 200).
      const extra201 = makeApproval(201, '2026-12-02T00:05:00.000Z');
      currentApprovals = [...currentApprovals, extra201];
      const res201 = await svc.listForOwner(caller, account);
      expect(res201.capped.decision).toBe(true);
      expect(res201.counts.decision).toBe(200);
      expect(res201.items.some((it) => it.object.id === extra201.id)).toBe(false);
    } finally {
      hubSpy.mockRestore();
      driftSpy.mockRestore();
    }
  });
});
