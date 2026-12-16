/**
 * Cards dac2ca71 / 5854f0d6 (telemetry design v3 section 4, E961): the pure parts of the
 * session-to-Task linkage, without a database — the attribution gate's two arms, the
 * composition of a Task's sessions (state, counts, disclosure, totals) and exact money sums.
 * The same behaviour is measured end to end in taskSessionLinkageLive.test.ts.
 */
import { readFileSync } from 'fs';
import path from 'path';
import {
  TaskAttributionAuthorityService,
  attributionCandidates,
} from '../services/TaskAttributionAuthorityService';
import {
  addDecimalStrings,
  composeTaskSessions,
  SESSION_TASK_LINK_UPSERT_SQL,
  type SessionTaskLinkRow,
} from '../services/SessionTaskLinkService';
import type { AuthorizationActor } from '../services/AuthorizationService';
import type { TelemetryLinkedSessionSummary } from '../services/TelemetryProjectionService';

const T1 = '11111111-1111-4111-8111-111111111111';
const T2 = '22222222-2222-4222-8222-222222222222';
const CONNECTOR = '33333333-3333-4333-8333-333333333333';
const AGENT = '44444444-4444-4444-8444-444444444444';
const ACCOUNT = '55555555-5555-4555-8555-555555555555';
const actor = (principalId: string): AuthorizationActor => ({
  principalId, handle: 'x', role: null, scopes: ['telemetry:write'], authenticated: true, delegation: null,
});

describe('the attribution gate (M-LINK-1)', () => {
  it('a bound Agent keeps only its own bound Task and never asks the repository', async () => {
    const repository = { selectorCoveredIds: jest.fn() };
    const gate = new TaskAttributionAuthorityService(repository as never);
    const binding = { accountId: ACCOUNT, connectorId: CONNECTOR, agentId: AGENT, policyTier: 0 as const, boundTaskId: T1 };
    expect([...await gate.authorizedTaskIds(binding, actor(AGENT), [T2, T1])]).toEqual([T1]);
    expect([...await gate.authorizedTaskIds(binding, actor(AGENT), [T2])]).toEqual([]);
    expect([...await gate.authorizedTaskIds({ ...binding, boundTaskId: null }, actor(AGENT), [T1])]).toEqual([]);
    expect([...await gate.authorizedTaskIds({ ...binding, boundTaskId: undefined }, actor(AGENT), [T1])]).toEqual([]);
    expect(repository.selectorCoveredIds).not.toHaveBeenCalled();
  });

  it('a Connector asks the SELECTOR question with read, and keeps only what it covers', async () => {
    const repository = { selectorCoveredIds: jest.fn(async () => new Set([T2])) };
    const gate = new TaskAttributionAuthorityService(repository as never);
    const binding = { accountId: ACCOUNT, connectorId: CONNECTOR, agentId: null, policyTier: 0 as const };
    expect([...await gate.authorizedTaskIds(binding, actor(CONNECTOR), [T1, T2])]).toEqual([T2]);
    expect(repository.selectorCoveredIds).toHaveBeenCalledWith(actor(CONNECTOR), 'task', [T1, T2], 'read');
  });

  it('a Connector resolver built for ANOTHER principal decides nothing', async () => {
    const repository = { selectorCoveredIds: jest.fn(async () => new Set([T1])) };
    const gate = new TaskAttributionAuthorityService(repository as never);
    const binding = { accountId: ACCOUNT, connectorId: CONNECTOR, agentId: null, policyTier: 0 as const };
    expect([...await gate.authorizedTaskIds(binding, actor(AGENT), [T1])]).toEqual([]);
    expect([...await gate.authorizedTaskIds(binding, { ...actor(CONNECTOR), authenticated: false }, [T1])]).toEqual([]);
    expect(repository.selectorCoveredIds).not.toHaveBeenCalled();
  });

  it('candidates are canonical, distinct and bounded at 16', () => {
    const many = Array.from({ length: 20 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
    expect(attributionCandidates([T1, T1, T1.toUpperCase(), 'x', 7, ...many])).toHaveLength(16);
    expect(attributionCandidates([T1, T1, T1.toUpperCase()])).toEqual([T1]);
  });

  it('the gate runs inside the store BEFORE the policy, and the store has no default resolver', () => {
    const store = readFileSync(path.join(__dirname, '..', 'services', 'TelemetryEnvelopeStore.ts'), 'utf8');
    const gateAt = store.indexOf('const gated = await this.gateTaskIds(');
    const policyAt = store.indexOf('policy = applyTelemetryPolicy(binding.policyTier, envelope, policyOptions);');
    expect(gateAt).toBeGreaterThan(0);
    expect(policyAt).toBeGreaterThan(gateAt);
    expect(store).toContain('resolver && candidates.length > 0 ? await resolver(binding, candidates) : new Set<string>()');
  });
});

describe('the upsert only upgrades (BL-6)', () => {
  it('keys on the write-time Account, keeps the earliest first link and ranks mcp_write > envelope_correlation > mcp_read', () => {
    expect(SESSION_TASK_LINK_UPSERT_SQL).toContain('ON CONFLICT ON CONSTRAINT session_task_links_unique DO UPDATE');
    expect(SESSION_TASK_LINK_UPSERT_SQL).toContain('first_linked_at = LEAST(session_task_links.first_linked_at, EXCLUDED.first_linked_at)');
    expect(SESSION_TASK_LINK_UPSERT_SQL).toContain("WHEN 'mcp_write' THEN 3 WHEN 'envelope_correlation' THEN 2 ELSE 1");
    const migration = readFileSync(path.join(__dirname, '..', 'migrations', '201_task_session_telemetry.sql'), 'utf8');
    expect(migration).toContain('CONSTRAINT session_task_links_unique UNIQUE (task_id, account_id, connector_id, source_product, session_ref)');
    expect(migration).not.toMatch(/^\s*COMMIT\s*;/im);
  });
});

describe('composing a Task\'s sessions (M-LINK-3)', () => {
  const now = new Date('2026-11-21T12:00:00.000Z');
  const minutes = (n: number) => new Date(now.getTime() - n * 60_000).toISOString();
  const link = (ref: string, lastEvent: string, agent: string | null = null): SessionTaskLinkRow => ({
    taskId: T1, accountId: ACCOUNT, connectorId: CONNECTOR, agentId: agent, sourceProduct: 'antigravity',
    sessionRef: ref, linkSource: 'envelope_correlation', firstLinkedAt: minutes(60), lastLinkedAt: lastEvent,
    lastWriteAt: null, lastEventAt: lastEvent,
  });
  const summary = (ref: string, lastSeen: string, phase: string | null, tokens: number, amount: string): TelemetryLinkedSessionSummary => ({
    key: { connectorId: CONNECTOR, sourceProduct: 'antigravity', sessionRef: ref },
    startedAt: minutes(60), lastSeenAt: lastSeen, lastPhase: phase, eventCount: 3, durationMs: 0,
    allTokens: tokens, allTokensUnknownConvention: 0, models: ['gemini-4-argon-high'], efforts: ['high'],
    cost: [{ currency: 'USD', basis: 'estimated', amount, events: 1 }],
  });
  const R1 = `rhp_${'a'.repeat(27)}`;
  const R2 = `rhp_${'b'.repeat(27)}`;
  const R3 = `rhp_${'c'.repeat(27)}`;
  const summaries = new Map([
    [`${CONNECTOR}|antigravity|${R1}`, summary(R1, minutes(1), 'running', 100, '0.10')],
    [`${CONNECTOR}|antigravity|${R2}`, summary(R2, minutes(30), 'running', 50, '0.000000000001')],
    [`${CONNECTOR}|antigravity|${R3}`, summary(R3, minutes(40), 'completed', 25, '1')],
  ]);
  const links = [link(R1, minutes(1)), link(R2, minutes(30), AGENT), link(R3, minutes(40))];
  const names = new Map([[CONNECTOR, 'Turbo Antigravity']]);

  it('with services:read: counts, state, labels, models and EXACT money totals', () => {
    const row = composeTaskSessions({ taskId: T1, links, summaries, names, detail: true, now });
    expect([row.activeCount, row.staleCount, row.finishedCount, row.state, row.needsAttention]).toEqual([1, 1, 1, 'active', false]);
    expect(row.sessions.map((s) => s.by)).toEqual([
      { kind: 'connector', label: 'Turbo Antigravity' },
      { kind: 'agent', label: 'Turbo Antigravity run agent' },
      { kind: 'connector', label: 'Turbo Antigravity' },
    ]);
    expect(row.totals.allTokens).toBe(175);
    expect(row.totals.cost).toEqual([{ currency: 'USD', basis: 'estimated', amount: '1.100000000001', events: 3 }]);
    expect(row.totals.models).toEqual(['gemini-4-argon-high']);
    expect(row.totals.efforts).toEqual(['high']);
  });

  it('without services:read: the same counts, and no ids, labels, models or spend', () => {
    const row = composeTaskSessions({ taskId: T1, links, summaries, names, detail: false, now });
    expect([row.activeCount, row.staleCount, row.finishedCount]).toEqual([1, 1, 1]);
    for (const s of row.sessions) {
      expect(s).toMatchObject({ sessionRef: null, connectorId: null, by: { kind: 'hidden', label: null }, models: [], efforts: [], allTokens: null, cost: [] });
    }
    expect(row.totals).toMatchObject({ allTokens: null, allTokensUnknownConvention: null, models: [], efforts: [], cost: [] });
    expect(JSON.stringify(row)).not.toContain(CONNECTOR);
    expect(JSON.stringify(row)).not.toContain(R1);
  });

  it('no active session but a stale one needs attention; no session is none', () => {
    const stale = composeTaskSessions({ taskId: T1, links: [links[1]], summaries, names, detail: false, now });
    expect([stale.state, stale.needsAttention]).toEqual(['stale', true]);
    const none = composeTaskSessions({ taskId: T1, links: [], summaries, names, detail: true, now });
    expect([none.state, none.needsAttention, none.totals.wallClockMs]).toEqual(['none', false, 0]);
  });

  it('lastTaskActivityAt keeps task-local lastEventAt while isFocusedTask drops >3s after handoff across all link sources including envelope_correlation', () => {
    const tTaskEvent = minutes(10);
    const tWithin3s = new Date(Date.parse(tTaskEvent) + 3_000).toISOString();
    const tOver3s = new Date(Date.parse(tTaskEvent) + 3_001).toISOString();

    const mcpFocused: SessionTaskLinkRow = {
      ...link(R1, tTaskEvent),
      linkSource: 'mcp_write',
      lastWriteAt: tTaskEvent,
      globalLastEventAt: tWithin3s,
    };
    const mcpHandedOff: SessionTaskLinkRow = {
      ...link(R2, tTaskEvent),
      linkSource: 'mcp_write',
      lastWriteAt: tTaskEvent,
      globalLastEventAt: tOver3s,
    };
    const correlatedFocused: SessionTaskLinkRow = {
      ...link(R3, tTaskEvent),
      linkSource: 'envelope_correlation',
      globalLastEventAt: tWithin3s,
    };
    const correlatedMovedElsewhere: SessionTaskLinkRow = {
      ...link(R3, tTaskEvent),
      sessionRef: `rhp_${'d'.repeat(27)}`,
      linkSource: 'envelope_correlation',
      globalLastEventAt: now.toISOString(),
    };

    const row = composeTaskSessions({
      taskId: T1,
      links: [mcpFocused, mcpHandedOff, correlatedFocused, correlatedMovedElsewhere],
      summaries,
      names,
      detail: false,
      now,
    });

    expect(row.sessions.map((s) => ({
      linkSource: s.linkSource,
      lastTaskActivityAt: s.lastTaskActivityAt,
      lastSeenAt: s.lastSeenAt,
      isFocusedTask: s.isFocusedTask,
    }))).toEqual([
      { linkSource: 'mcp_write', lastTaskActivityAt: tTaskEvent, lastSeenAt: minutes(1), isFocusedTask: true },
      { linkSource: 'mcp_write', lastTaskActivityAt: tTaskEvent, lastSeenAt: tTaskEvent, isFocusedTask: false },
      { linkSource: 'envelope_correlation', lastTaskActivityAt: tTaskEvent, lastSeenAt: tTaskEvent, isFocusedTask: true },
      { linkSource: 'envelope_correlation', lastTaskActivityAt: tTaskEvent, lastSeenAt: tTaskEvent, isFocusedTask: false },
    ]);
  });

  it('decimal sums are exact, never floating point', () => {
    expect(addDecimalStrings('0.1', '0.2')).toBe('0.3');
    expect(addDecimalStrings('12345678901234567890.5', '0.5')).toBe('12345678901234567891');
    expect(addDecimalStrings('0', '0')).toBe('0');
  });
});
