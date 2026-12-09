/**
 * Lifecycle pin race design, slice PIN S3 (Option E #3, section 4, Q0-Q7,
 * owner ruling E901; card ce5cc236-0b96-427e-98b5-49b4f46b4e15):
 *
 *   1. Per-lapse `staleSinceAt` in KnowledgeLifecycleExporter:
 *      - Zero-config invariance when RELAYHALL_KNOWLEDGE_LIFECYCLE_CONFIG is unset;
 *      - Exact `> 45_000 ms` (`LIFECYCLE_STALE_SNAPSHOT_THRESHOLD_MS`) threshold,
 *        distinct from PIN S2's `30_000 ms` write refusal threshold (`30_001 ms`
 *        refuses writes `503 LIFECYCLE_STATE_UNKNOWN` while `staleSinceAt` stays
 *        `null` through `45_000 ms` and latches at `45_001 ms`);
 *      - Latches once per lapse and stays frozen across repeated failed/stale
 *        ticks (even when `validatedAt` refreshes every 15 s or `configValid`
 *        later flips to `false`) and across hung-tick status polls, while
 *        `?dryRun=true` write-guard previews remain side-effect-free;
 *      - Clears `staleSinceAt` (`null`) upon `recordLifecyclePinRenewal` and
 *        latches a fresh `staleSinceAt` on a subsequent lapse.
 *   2. Single Owner Action Item via zero-migration read-adapter (`LIFECYCLE_STALE_KIND`):
 *      - Emits at most one open item per source lapse (`kind: 'decision'`,
 *        `reasons: ['lifecycle-stale']`, `key: decision:lifecycle-stale-<uuid>`
 *        matching `ACTION_KEY` and migration 169's CHECK constraint);
 *      - Visible only to root and administrator login sessions, excluded from
 *        non-administrator human sessions and from all bearer credentials
 *        (both `NotificationActionsService.list` and `listForOwner`);
 *      - Supports `markSeen` (`POST /notifications/actions/seen`) per lapse via
 *        frozen `since === staleSinceAt`, re-arming as unseen on a new lapse,
 *        and resolves automatically upon good renewal.
 *   3. Four-plane parity (`E537`) across REST, OpenAPI, and MCP.
 */

const seenRows = new Map<string, { principal_id: string; item_key: string; since: string }>();
const serviceCatalog = new Map<string, { id: string; slug: string; name: string }>();
const MIGRATION_169_ACTION_KEY = /^(decision|verify|stuck|skill):[0-9A-Za-z._-]{1,128}$/;

const mockPoolQuery = jest.fn(async (sql: string, params: any[] = []) => {
  const normalized = String(sql).replace(/\s+/g, ' ').trim();
  if (normalized.includes('FROM services WHERE id = ANY(')) {
    const wanted: string[] = Array.isArray(params[0]) ? params[0].map((v: unknown) => String(v).toLowerCase()) : [];
    return {
      rows: wanted
        .map((id) => serviceCatalog.get(id))
        .filter((row): row is { id: string; slug: string; name: string } => Boolean(row)),
    };
  }
  if (normalized.includes('INSERT INTO notification_action_seen')) {
    const principalId = String(params[0]);
    const keys: string[] = Array.isArray(params[1]) ? params[1] : [];
    const sinces: string[] = Array.isArray(params[2]) ? params[2] : [];
    for (let i = 0; i < keys.length; i += 1) {
      const itemKey = String(keys[i]);
      if (!MIGRATION_169_ACTION_KEY.test(itemKey)) {
        throw new Error(`migration 169 CHECK violation on item_key: ${itemKey}`);
      }
      seenRows.set(`${principalId}::${itemKey}`, {
        principal_id: principalId,
        item_key: itemKey,
        since: String(sinces[i]),
      });
    }
    return { rows: [], rowCount: keys.length };
  }
  if (normalized.startsWith('SELECT item_key, since FROM notification_action_seen')) {
    const principalId = String(params[0]);
    const keys = new Set<string>((params[1] ?? []).map(String));
    const rows: Array<{ item_key: string; since: string }> = [];
    for (const row of seenRows.values()) {
      if (row.principal_id === principalId && keys.has(row.item_key)) {
        rows.push({ item_key: row.item_key, since: row.since });
      }
    }
    return { rows };
  }
  if (normalized.startsWith('DELETE FROM notification_action_seen')) {
    const principalId = String(params[0]);
    const keep = new Set<string>((params[1] ?? []).map(String));
    for (const [k, row] of seenRows.entries()) {
      if (row.principal_id === principalId && !keep.has(row.item_key)) {
        seenRows.delete(k);
      }
    }
    return { rows: [], rowCount: 0 };
  }
  if (normalized.includes('my_subtree(id)') && normalized.endsWith('SELECT id::text AS id FROM my_subtree')) {
    return { rows: [{ id: String(params[0]) }] };
  }
  return { rows: [] };
});

jest.mock('../db/connection', () => ({
  pool: {
    query: (...args: any[]) => mockPoolQuery(args[0], args[1]),
    connect: jest.fn(),
  },
}));

jest.mock('../services/ApprovalService', () => {
  const actual = jest.requireActual('../services/ApprovalService');
  return {
    ...actual,
    approvalService: {
      list: jest.fn(async () => []),
      describeAccessRequests: jest.fn(async (rows: unknown[]) => rows),
      deciderLive: jest.fn(async () => true),
    },
  };
});

jest.mock('../services/ConnectorHoldService', () => {
  const actual = jest.requireActual('../services/ConnectorHoldService');
  return {
    ...actual,
    connectorHoldService: {
      hubReadings: jest.fn(async () => []),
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
    // Card bb88d00b: the hub's skill and verification arms admit in SQL; nothing is admitted here.
    admittedConjunct: jest.fn(() => 'FALSE'),
  },
}));

const boardMock = jest.fn();
jest.mock('../mcp/rest', () => {
  const actual = jest.requireActual('../mcp/rest');
  return {
    ...actual,
    board: (...args: any[]) => boardMock(...args),
  };
});

jest.mock('../services/KnowledgeChannelAuth', () => ({
  KNOWLEDGE_CHANNEL_CREDENTIALS_ENV: 'RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS',
  resolveChannelCredential: jest.fn(() => 'resolved-token'),
}));

import {
  LIFECYCLE_PIN_STATUS_MAX_AGE_MS,
  LIFECYCLE_STALE_SNAPSHOT_THRESHOLD_MS,
  evaluateLifecycleWriteGuard,
  lifecycleExporterPinStatus,
  lifecyclePinStatusFor,
  listStaleLifecyclePinStatuses,
  readLifecyclePinStatusView,
  recordLifecyclePinRefusal,
  recordLifecyclePinRenewal,
  recordLifecyclePinValidation,
  resetLifecyclePinStatusForTests,
  type LifecycleExportConfig,
} from '../services/KnowledgeLifecycleExporter';
import {
  ApprovalHubService,
  CONNECTOR_HOLD_KIND,
  HUB_KINDS,
  LIFECYCLE_STALE_KIND,
  lifecycleStaleHubId,
  type HubLifecycleStaleItem,
  type HubViewer,
} from '../services/ApprovalHubService';
import {
  ACTION_KEY,
  NotificationActionsService,
  type ActionsViewer,
} from '../services/NotificationActionsService';
import { readSourceStatus } from '../services/KnowledgeSourceStatus';
import { registrationState } from '../services/KnowledgeSourceRegistration';
import { MCP_TOOLS, toolByName } from '../mcp/registry';
import { buildOpenApiSpec } from '../openapi/spec';
import { pool } from '../db/connection';
import type { AuthorizationListScope } from '../services/AuthorizationRepository';

const SOURCE_A = '22222222-3333-4444-8555-666666666666';
const SOURCE_B = '77777777-8888-4999-8aaa-bbbbbbbbbbbb';
const ADMIN_ID = '11111111-1111-4111-8111-111111111111';
const ROOT_ID = '00000000-0000-4000-8000-000000000001';
const EDITOR_ID = '33333333-3333-4333-8333-333333333333';
const CONNECTOR_ID = '44444444-4444-4444-8444-444444444444';

const DIGEST_1 = `sha256:${'a'.repeat(64)}`;
const DIGEST_2 = `sha256:${'b'.repeat(64)}`;

function makeConfig(sourceId: string = SOURCE_A, states: string[] = [DIGEST_1]): LifecycleExportConfig {
  return {
    enabled: true,
    sourceId,
    sourceConfigVersion: 'cfg-s3-v1',
    acceptedServiceStates: states,
    issuer: 'https://board.example.test',
    actorRef: 'exporter',
    accountIds: [],
    projectIds: [],
    projectGrants: [],
    personalConsents: [],
    keyRef: 'file:/etc/relayhall/lifecycle.key',
    kid: 'kid-s3-1',
    outputPath: '/var/lib/relayhall/lifecycle.jwt',
    generationPath: '/var/lib/relayhall/generation.json',
  };
}

const emptyTaskScope: AuthorizationListScope<'task'> = {
  type: 'task',
  from: 'tasks t',
  id: 't.id',
  render: () => ({ sql: 'FALSE', params: [] }),
};

function makeHubViewer(overrides: Partial<HubViewer> = {}): HubViewer {
  return {
    principalId: ADMIN_ID,
    isRoot: false,
    administratorOk: true,
    principalKind: 'human',
    scopes: ['root'],
    actor: { principalId: ADMIN_ID, isRoot: false, scopes: ['root'] } as any,
    authMethod: 'session',
    sessionId: 'sess-admin-1',
    handle: 'admin-owner',
    ...overrides,
  };
}

function makeActionsViewer(hubOverrides: Partial<HubViewer> = {}, isSession = true): ActionsViewer {
  const hub = makeHubViewer(hubOverrides);
  return {
    principalId: hub.principalId,
    isSession,
    taskScope: emptyTaskScope,
    projectScope: null,
    hub,
    skillScope: null,
    skillViewer: null,
  };
}

describe('PIN S3 — per-lapse staleSinceAt & owner action item (ce5cc236)', () => {
  const originalEnv = process.env.RELAYHALL_KNOWLEDGE_LIFECYCLE_CONFIG;
  const hubService = new ApprovalHubService();
  const actionsService = new NotificationActionsService(pool as any);

  beforeEach(() => {
    jest.useRealTimers();
    delete process.env.RELAYHALL_KNOWLEDGE_LIFECYCLE_CONFIG;
    resetLifecyclePinStatusForTests();
    seenRows.clear();
    serviceCatalog.clear();
    serviceCatalog.set(SOURCE_A, { id: SOURCE_A, slug: 'team-vault', name: 'Team Vault' });
    serviceCatalog.set(SOURCE_B, { id: SOURCE_B, slug: 'ops-notes', name: 'Ops Notes' });
    mockPoolQuery.mockClear();
    boardMock.mockReset();
  });

  afterAll(() => {
    jest.useRealTimers();
    if (originalEnv === undefined) {
      delete process.env.RELAYHALL_KNOWLEDGE_LIFECYCLE_CONFIG;
    } else {
      process.env.RELAYHALL_KNOWLEDGE_LIFECYCLE_CONFIG = originalEnv;
    }
    resetLifecyclePinStatusForTests();
  });

  it('preserves zero-config invariance when RELAYHALL_KNOWLEDGE_LIFECYCLE_CONFIG is unset', async () => {
    expect(LIFECYCLE_PIN_STATUS_MAX_AGE_MS).toBe(30_000);
    expect(LIFECYCLE_STALE_SNAPSHOT_THRESHOLD_MS).toBe(45_000);
    expect(HUB_KINDS).toContain(CONNECTOR_HOLD_KIND);
    expect(HUB_KINDS).toContain(LIFECYCLE_STALE_KIND);

    const t0 = new Date('2026-11-15T04:00:00.000Z');
    const tLate = new Date(t0.getTime() + 120_000);

    // Even if pin state helper is called while env var is unset, staleSinceAt stays null and list is empty
    recordLifecyclePinValidation(makeConfig(SOURCE_A), t0);
    expect(readLifecyclePinStatusView(SOURCE_A, tLate).staleSinceAt).toBeNull();
    expect(listStaleLifecyclePinStatuses(tLate)).toEqual([]);
    expect(lifecycleExporterPinStatus()).toEqual({
      configured: false,
      lastValidatedSourceId: SOURCE_A,
      configValid: true,
      validatedAt: t0.toISOString(),
      lastGoodRenewalAt: null,
      lastRefusalAt: null,
      lastRefusalReason: null,
    });

    const hubItems = await hubService.list(makeHubViewer(), { status: 'pending' });
    expect(hubItems).toEqual([]);
    const actions = await actionsService.list(makeActionsViewer());
    expect(actions.items).toEqual([]);
    expect(actions.counts.total).toBe(0);
    expect(actions.counts.unseen).toBe(0);
  });

  it('enforces exact > 45_000 ms staleness boundary distinct from PIN S2 30_000 ms write refusal guard and keeps dryRun side-effect-free', () => {
    const cfg = makeConfig(SOURCE_A, [DIGEST_1]);
    process.env.RELAYHALL_KNOWLEDGE_LIFECYCLE_CONFIG = JSON.stringify(cfg);

    const t0 = new Date('2026-11-15T04:00:00.000Z');
    recordLifecyclePinValidation(cfg, t0);
    recordLifecyclePinRenewal(SOURCE_A, { currentServiceState: DIGEST_1, at: t0 });

    // At +30_000 ms: PIN S2 write guard is still fresh AND staleSinceAt is null
    const t30 = new Date(t0.getTime() + 30_000);
    expect(
      evaluateLifecycleWriteGuard({
        serviceId: SOURCE_A,
        isKnowledgeSource: true,
        resultingStateDigest: DIGEST_1,
        now: t30,
      }).ok,
    ).toBe(true);
    expect(readLifecyclePinStatusView(SOURCE_A, t30).staleSinceAt).toBeNull();

    // At +30_001 ms: PIN S2 write guard fails closed with 503 LIFECYCLE_STATE_UNKNOWN, while staleSinceAt is STILL null!
    const t30plus = new Date(t0.getTime() + 30_001);
    const guardAt30Plus = evaluateLifecycleWriteGuard({
      serviceId: SOURCE_A,
      isKnowledgeSource: true,
      resultingStateDigest: DIGEST_1,
      now: t30plus,
    });
    expect(guardAt30Plus).toMatchObject({
      ok: false,
      status: 503,
      code: 'LIFECYCLE_STATE_UNKNOWN',
    });
    expect(readLifecyclePinStatusView(SOURCE_A, t30plus).staleSinceAt).toBeNull();
    expect(listStaleLifecyclePinStatuses(t30plus)).toEqual([]);

    // At exact +45_000 ms boundary: NOT > 45_000 ms, so staleSinceAt stays null!
    const t45Exact = new Date(t0.getTime() + 45_000);
    expect(readLifecyclePinStatusView(SOURCE_A, t45Exact).staleSinceAt).toBeNull();
    expect(listStaleLifecyclePinStatuses(t45Exact)).toEqual([]);

    // ?dryRun=true write guard evaluation past 45 s (even with fresh 20 s validatedAt) must NOT mutate/latch staleSinceAt
    recordLifecyclePinValidation(cfg, new Date(t0.getTime() + 30_000));
    const tDryRun = new Date(t0.getTime() + 50_000);
    const dryGuard = evaluateLifecycleWriteGuard({
      serviceId: SOURCE_A,
      isKnowledgeSource: true,
      resultingStateDigest: DIGEST_2,
      dryRun: true,
      now: tDryRun,
    });
    expect(dryGuard).toMatchObject({ ok: true, guarded: true, lifecycleStateAccepted: false });
    expect(readLifecyclePinStatusView(SOURCE_A, t45Exact).staleSinceAt).toBeNull();

    // At +45_001 ms: latches staleSinceAt once and freezes it across later polls!
    const t45Plus1 = new Date(t0.getTime() + 45_001);
    const viewAtLatch = readLifecyclePinStatusView(SOURCE_A, t45Plus1);
    expect(viewAtLatch.staleSinceAt).toBe('2026-11-15T04:00:45.001Z');

    const t90 = new Date(t0.getTime() + 90_000);
    expect(readLifecyclePinStatusView(SOURCE_A, t90).staleSinceAt).toBe('2026-11-15T04:00:45.001Z');
    expect(lifecyclePinStatusFor(SOURCE_A, t90)?.staleSinceAt).toBe('2026-11-15T04:00:45.001Z');
  });

  it('freezes staleSinceAt across repeated failed ticks (including refreshed validatedAt and mid-flight config_invalid), clears on renewal, and latches fresh on a new lapse', () => {
    const cfg = makeConfig(SOURCE_A, [DIGEST_1]);
    process.env.RELAYHALL_KNOWLEDGE_LIFECYCLE_CONFIG = JSON.stringify(cfg);

    // Case A: exporter starts at t0 and fails every 15 s tick BEFORE any good renewal (`lastGoodRenewalAt === null`)
    const t0 = new Date('2026-11-15T04:10:00.000Z');
    recordLifecyclePinValidation(cfg, t0);
    recordLifecyclePinRefusal('service_state_not_accepted', {
      sourceId: SOURCE_A,
      currentServiceState: DIGEST_2,
      at: t0,
    });
    expect(readLifecyclePinStatusView(SOURCE_A, t0).staleSinceAt).toBeNull();

    // +15 s, +30 s, +45 s ticks validate config (refreshing validatedAt!) and refuse renewal -> still <= 45_000 ms
    for (const sec of [15, 30, 45]) {
      const tick = new Date(t0.getTime() + sec * 1000);
      recordLifecyclePinValidation(cfg, tick);
      recordLifecyclePinRefusal('service_state_not_accepted', {
        sourceId: SOURCE_A,
        currentServiceState: DIGEST_2,
        at: tick,
      });
      expect(readLifecyclePinStatusView(SOURCE_A, tick).staleSinceAt).toBeNull();
    }

    // +60 s tick (> 45 s since initial monitoring baseline t0 even though validatedAt just refreshed!) latches staleSinceAt
    const tick60 = new Date(t0.getTime() + 60_000);
    recordLifecyclePinValidation(cfg, tick60);
    expect(readLifecyclePinStatusView(SOURCE_A, tick60).staleSinceAt).toBe(tick60.toISOString());

    // +75 s refusal and +90 s mid-flight config_invalid (`configValid: false`) keep staleSinceAt frozen at tick60!
    const tick75 = new Date(t0.getTime() + 75_000);
    recordLifecyclePinValidation(cfg, tick75);
    recordLifecyclePinRefusal('advisory_lock_busy', { sourceId: SOURCE_A, at: tick75 });

    const tick90 = new Date(t0.getTime() + 90_000);
    recordLifecyclePinRefusal('config_invalid', { sourceId: SOURCE_A, configValid: false, at: tick90 });

    const staleMidFlight = listStaleLifecyclePinStatuses(tick90);
    expect(staleMidFlight).toHaveLength(1);
    expect(staleMidFlight[0]).toMatchObject({
      sourceId: SOURCE_A,
      configValid: false,
      lastRefusalReason: 'config_invalid',
      lastRefusalAt: tick90.toISOString(),
      staleSinceAt: tick60.toISOString(),
    });

    // Good renewal at +105 s clears staleSinceAt + refusal diagnostics
    const tick105 = new Date(t0.getTime() + 105_000);
    recordLifecyclePinValidation(makeConfig(SOURCE_A, [DIGEST_1, DIGEST_2]), tick105);
    recordLifecyclePinRenewal(SOURCE_A, { currentServiceState: DIGEST_2, at: tick105 });

    expect(readLifecyclePinStatusView(SOURCE_A, tick105)).toMatchObject({
      configured: true,
      currentServiceState: DIGEST_2,
      lastGoodRenewalAt: tick105.toISOString(),
      lastRefusalReason: null,
      lastRefusalAt: null,
      staleSinceAt: null,
    });
    expect(listStaleLifecyclePinStatuses(tick105)).toEqual([]);

    // Second lapse > 45 s after tick105 latches a brand-new staleSinceAt
    const secondLapseAt = new Date(tick105.getTime() + 46_000);
    recordLifecyclePinRefusal('signing_key_invalid', { sourceId: SOURCE_A, at: secondLapseAt });
    expect(readLifecyclePinStatusView(SOURCE_A, secondLapseAt).staleSinceAt).toBe(secondLapseAt.toISOString());
    expect(secondLapseAt.toISOString()).not.toBe(tick60.toISOString());
  });

  it('surfaces at most one ACTION_KEY-compliant owner action item per source lapse, supports markSeen per lapse, and auto-resolves on renewal', async () => {
    jest.useFakeTimers({
      doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    const cfgA = makeConfig(SOURCE_A, [DIGEST_1]);
    const cfgB = makeConfig(SOURCE_B, [DIGEST_2]);
    process.env.RELAYHALL_KNOWLEDGE_LIFECYCLE_CONFIG = JSON.stringify(cfgA);

    const t0 = new Date('2026-11-15T04:20:00.000Z');
    jest.setSystemTime(t0);
    recordLifecyclePinValidation(cfgA, t0);
    recordLifecyclePinRenewal(SOURCE_A, { currentServiceState: DIGEST_1, at: t0 });
    recordLifecyclePinValidation(cfgB, t0);
    recordLifecyclePinRenewal(SOURCE_B, { currentServiceState: DIGEST_2, at: t0 });

    // Source A lapses at +50 s, and fails 3 more ticks; Source B renews cleanly at +30 s and stays fresh
    const lapseA1 = new Date(t0.getTime() + 50_000);
    recordLifecyclePinRefusal('service_state_not_accepted', {
      sourceId: SOURCE_A,
      currentServiceState: DIGEST_2,
      at: lapseA1,
    });
    recordLifecyclePinRefusal('service_state_not_accepted', {
      sourceId: SOURCE_A,
      currentServiceState: DIGEST_2,
      at: new Date(t0.getTime() + 65_000),
    });
    recordLifecyclePinRefusal('advisory_lock_busy', {
      sourceId: SOURCE_A,
      at: new Date(t0.getTime() + 80_000),
    });
    recordLifecyclePinRenewal(SOURCE_B, {
      currentServiceState: DIGEST_2,
      at: new Date(t0.getTime() + 40_000),
    });
    jest.setSystemTime(new Date(t0.getTime() + 80_000));

    // Hub surfaces exactly ONE item for SOURCE_A (and zero for fresh SOURCE_B, which is 40 s old <= 45 s)
    const hubItems = await hubService.list(makeHubViewer(), { status: 'pending' });
    expect(hubItems).toHaveLength(1);
    const hubItem = hubItems[0] as HubLifecycleStaleItem;
    expect(hubItem.id).toBe(lifecycleStaleHubId(SOURCE_A));
    expect(hubItem.kind).toBe(LIFECYCLE_STALE_KIND);
    expect(hubItem.requestedAt).toBe(lapseA1.toISOString());
    expect(hubItem.requesterHandle).toBe('Team Vault');
    expect(hubItem.decidable).toBe(true);
    expect(hubItem.decideVia).toEqual({ services: '/settings/services' });
    expect(hubItem.lifecycleStale).toEqual({
      sourceId: SOURCE_A,
      sourceSlug: 'team-vault',
      sourceName: 'Team Vault',
      pinMode: 'state-digest',
      staleSinceAt: lapseA1.toISOString(),
      lastGoodRenewalAt: t0.toISOString(),
      lastRefusalReason: 'advisory_lock_busy',
      lastRefusalAt: new Date(t0.getTime() + 80_000).toISOString(),
      currentServiceState: DIGEST_2,
      acceptedServiceStates: [DIGEST_1],
      acceptedStateCount: 1,
    });

    // Hub filter behavior: ?kind=lifecycle-stale includes it; ?status=decided and ?group=private exclude it; ?group=board includes it
    expect(await hubService.list(makeHubViewer(), { status: 'pending', kind: LIFECYCLE_STALE_KIND })).toHaveLength(1);
    expect(await hubService.list(makeHubViewer(), { status: 'decided', kind: LIFECYCLE_STALE_KIND })).toEqual([]);
    expect(await hubService.list(makeHubViewer(), { status: 'pending', group: 'private' })).toEqual([]);
    expect(await hubService.list(makeHubViewer(), { status: 'pending', group: 'board' })).toHaveLength(1);

    // NotificationActionsService compiles it as a single ACTION_KEY-valid `decision` item
    const adminViewer = makeActionsViewer();
    const list1 = await actionsService.list(adminViewer);
    expect(list1.items).toHaveLength(1);
    const actionItem = list1.items[0];
    expect(actionItem.key).toBe(`decision:lifecycle-stale-${SOURCE_A}`);
    expect(ACTION_KEY.test(actionItem.key)).toBe(true);
    expect(MIGRATION_169_ACTION_KEY.test(actionItem.key)).toBe(true);
    expect(actionItem.kind).toBe('decision');
    expect(actionItem.seen).toBe(false);
    expect(actionItem.reasons).toEqual([LIFECYCLE_STALE_KIND]);
    expect(actionItem.since).toBe(lapseA1.toISOString());
    expect(actionItem.href).toBe('/settings/services');
    expect(actionItem.object).toEqual({
      type: 'approval',
      id: `lifecycle-stale-${SOURCE_A}`,
      title: 'Team Vault',
    });
    expect(list1.counts.decision).toBe(1);
    expect(list1.counts.unseen).toBe(1);

    // Mark seen persists across additional failed ticks within the SAME lapse because `since` stays frozen
    const marked = await actionsService.markSeen(adminViewer, { keys: [actionItem.key] });
    expect(marked.marked).toBe(1);
    expect(marked.counts.unseen).toBe(0);
    expect(marked.items[0].seen).toBe(true);

    const tick95 = new Date(t0.getTime() + 95_000);
    jest.setSystemTime(tick95);
    recordLifecyclePinRenewal(SOURCE_B, { currentServiceState: DIGEST_2, at: tick95 });
    recordLifecyclePinRefusal('service_state_not_accepted', {
      sourceId: SOURCE_A,
      at: tick95,
    });
    const stillSeenInLapse1 = await actionsService.list(adminViewer);
    expect(stillSeenInLapse1.items).toHaveLength(1);
    expect(stillSeenInLapse1.items[0].seen).toBe(true);
    expect(stillSeenInLapse1.counts.unseen).toBe(0);

    // Good renewal clears staleSinceAt and resolves the action item automatically
    const renewAt = new Date(t0.getTime() + 100_000);
    jest.setSystemTime(renewAt);
    recordLifecyclePinRenewal(SOURCE_A, { currentServiceState: DIGEST_1, at: renewAt });
    expect(await hubService.list(makeHubViewer(), { status: 'pending' })).toEqual([]);
    const clearedList = await actionsService.list(adminViewer);
    expect(clearedList.items).toEqual([]);
    expect(clearedList.counts.total).toBe(0);

    // New lapse > 45 s after renewAt gets a new staleSinceAt and re-arms as UNSEEN!
    const lapseA2 = new Date(renewAt.getTime() + 46_000);
    jest.setSystemTime(lapseA2);
    recordLifecyclePinRenewal(SOURCE_B, { currentServiceState: DIGEST_2, at: new Date(renewAt.getTime() + 30_000) });
    recordLifecyclePinRefusal('signing_key_invalid', { sourceId: SOURCE_A, at: lapseA2 });
    const rearmed = await actionsService.list(adminViewer);
    expect(rearmed.items).toHaveLength(1);
    expect(rearmed.items[0].since).toBe(lapseA2.toISOString());
    expect(rearmed.items[0].seen).toBe(false);
    expect(rearmed.counts.unseen).toBe(1);
  });

  it('enforces owner/admin login-session visibility and excludes non-admin sessions and all bearer credentials (including listForOwner)', async () => {
    const cfg = makeConfig(SOURCE_A, [DIGEST_1]);
    process.env.RELAYHALL_KNOWLEDGE_LIFECYCLE_CONFIG = JSON.stringify(cfg);

    const t0 = new Date('2026-11-15T04:30:00.000Z');
    recordLifecyclePinValidation(cfg, t0);
    recordLifecyclePinRefusal('service_state_not_accepted', {
      sourceId: SOURCE_A,
      at: new Date(t0.getTime() + 50_000),
    });

    // 1. Root login session and administrator login session (`session`, break-glass `dashboard_jwt`, and `cli_session`) see the item
    expect(
      await hubService.list(
        makeHubViewer({ principalId: ROOT_ID, isRoot: true, administratorOk: false, authMethod: 'session' }),
        { status: 'pending' },
      ),
    ).toHaveLength(1);
    expect(
      await hubService.list(
        makeHubViewer({ principalId: ADMIN_ID, isRoot: false, administratorOk: true, authMethod: 'dashboard_jwt' }),
        { status: 'pending' },
      ),
    ).toHaveLength(1);
    expect(
      await hubService.list(
        makeHubViewer({ principalId: ADMIN_ID, isRoot: false, administratorOk: true, authMethod: 'cli_session' }),
        { status: 'pending' },
      ),
    ).toHaveLength(1);

    // 2. Non-administrator human login session does NOT see the item
    const editorViewer = makeActionsViewer(
      { principalId: EDITOR_ID, isRoot: false, administratorOk: false, authMethod: 'session' },
      true,
    );
    expect(await hubService.list(editorViewer.hub, { status: 'pending' })).toEqual([]);
    expect((await actionsService.list(editorViewer)).items).toEqual([]);

    // 3. Bearer and machine credentials (even with administratorOk: true or isRoot: true) NEVER see the item on hub, list, or listForOwner
    for (const authMethod of ['principal_api_key', 'legacy_api_key', 'reports_read_key', 'local_admin', null]) {
      expect(
        await hubService.list(
          makeHubViewer({ principalId: CONNECTOR_ID, isRoot: true, administratorOk: true, authMethod }),
          { status: 'pending' },
        ),
      ).toEqual([]);
    }

    const connectorCaller = makeActionsViewer(
      {
        principalId: CONNECTOR_ID,
        principalKind: 'service',
        isRoot: false,
        administratorOk: false,
        authMethod: 'principal_api_key',
      },
      false,
    );
    const owningAdminAccount = makeActionsViewer(
      {
        principalId: ADMIN_ID,
        principalKind: 'human',
        isRoot: false,
        administratorOk: true,
        authMethod: 'session',
      },
      true,
    );
    // Sanity check: the owning admin account's own login-session list DOES hold the lifecycle-stale item
    expect((await actionsService.list(owningAdminAccount)).items).toHaveLength(1);

    // Yet listForOwner strips `lifecycle-stale` completely for the bearer caller (matching CONNECTOR_HOLD_KIND)
    const ownerQueue = await actionsService.listForOwner(
      connectorCaller,
      owningAdminAccount,
      new Date(t0.getTime() + 60_000),
    );
    expect(ownerQueue.scope).toBe('owning-account');
    expect(ownerQueue.items).toEqual([]);
    expect(ownerQueue.counts.decision).toBe(0);
    expect(ownerQueue.counts.total).toBe(0);
  });

  it('exposes staleSinceAt consistently across REST status, registration state, OpenAPI, and MCP tools (E537)', async () => {
    const cfg = makeConfig(SOURCE_A, [DIGEST_1, DIGEST_2]);
    process.env.RELAYHALL_KNOWLEDGE_LIFECYCLE_CONFIG = JSON.stringify(cfg);

    const t0 = new Date('2026-11-15T04:40:00.000Z');
    const staleAt = new Date('2026-11-15T04:40:50.000Z');
    recordLifecyclePinValidation(cfg, t0);
    recordLifecyclePinRenewal(SOURCE_A, { currentServiceState: DIGEST_1, at: t0 });
    recordLifecyclePinRefusal('service_state_not_accepted', {
      sourceId: SOURCE_A,
      currentServiceState: DIGEST_2,
      at: staleAt,
    });

    // 1. REST readSourceStatus (estate + own)
    const estate = await readSourceStatus(SOURCE_A, { kind: 'estate' }, staleAt);
    const own = await readSourceStatus(SOURCE_A, { kind: 'principal', principalId: EDITOR_ID }, staleAt);
    expect(estate.lifecyclePin.staleSinceAt).toBe(staleAt.toISOString());
    expect(own.lifecyclePin).toEqual(estate.lifecyclePin);

    // 2. RegistrationState.lifecycleExport
    const reg = registrationState(
      {
        id: SOURCE_A,
        slug: 'team-vault',
        name: 'Team Vault',
        status: 'published',
        currentDescriptorVersion: 1,
        knowledgeQueryEndpoint: 'https://vault.example.test/search',
        knowledgeGetEndpoint: null,
        knowledgeWriteEndpoint: null,
        knowledgeAllowedNetworks: [],
        knowledgeCoreCredentialRef: 'knowledge-source/team-vault',
        knowledgeEndpointTrust: 'default',
      } as any,
      {
        service_id: SOURCE_A,
        certificate_sha256: 'e'.repeat(64),
        fingerprint_confirmation: 'checked',
        confirmed_by_principal_id: ADMIN_ID,
        confirmed_at: t0.toISOString(),
        pinned_certificate_pem: null,
      } as any,
    );
    expect(reg.lifecycleExport.staleSinceAt).toBe(staleAt.toISOString());

    // 3. OpenAPI spec documents staleSinceAt on /knowledge-source-status/{id}
    const statusRouteDoc = JSON.stringify((buildOpenApiSpec() as any).paths['/knowledge-source-status/{id}']);
    expect(statusRouteDoc).toContain('staleSinceAt');

    // 4. MCP status + registration tools (concise + detailed)
    const statusTool = toolByName('relayhall_knowledge_source_status_get')!;
    expect(statusTool.description).toContain('staleSinceAt');
    expect(MCP_TOOLS.some((t) => t.name === 'relayhall_knowledge_source_status_get')).toBe(true);

    boardMock.mockResolvedValueOnce({ success: true, ...estate });
    const conciseStatus = await statusTool.handler(
      { source: SOURCE_A, response_format: 'concise' },
      { authorization: 'Bearer rh_test', toolName: 'relayhall_knowledge_source_status_get' },
    );
    expect(conciseStatus).toContain(`staleSince=${staleAt.toISOString()}`);

    boardMock.mockResolvedValueOnce({ success: true, ...estate });
    const detailedStatus = JSON.parse(
      await statusTool.handler(
        { source: SOURCE_A, response_format: 'detailed' },
        { authorization: 'Bearer rh_test', toolName: 'relayhall_knowledge_source_status_get' },
      ),
    );
    expect(detailedStatus.lifecyclePin.staleSinceAt).toBe(staleAt.toISOString());

    const regTool = toolByName('relayhall_knowledge_source_registration_get')!;
    boardMock.mockResolvedValueOnce({ success: true, registration: reg });
    const conciseReg = await regTool.handler(
      { source: SOURCE_A, response_format: 'concise' },
      { authorization: 'Bearer rh_test', toolName: 'relayhall_knowledge_source_registration_get' },
    );
    expect(conciseReg).toContain(`staleSince=${staleAt.toISOString()}`);

    // 5. After good renewal, staleSinceAt renders as `none` on MCP concise output and `null` in JSON
    const renewAt = new Date('2026-11-15T04:41:05.000Z');
    recordLifecyclePinRenewal(SOURCE_A, { currentServiceState: DIGEST_2, at: renewAt });
    const renewedEstate = await readSourceStatus(SOURCE_A, { kind: 'estate' }, renewAt);
    expect(renewedEstate.lifecyclePin.staleSinceAt).toBeNull();

    boardMock.mockResolvedValueOnce({ success: true, ...renewedEstate });
    const renewedConcise = await statusTool.handler(
      { source: SOURCE_A, response_format: 'concise' },
      { authorization: 'Bearer rh_test', toolName: 'relayhall_knowledge_source_status_get' },
    );
    expect(renewedConcise).toContain('staleSince=none');
  });
});
