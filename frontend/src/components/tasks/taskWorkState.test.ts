import { describe, expect, test } from 'vitest';
import type { TaskActivity } from '../../hooks/useTaskActivity';
import type { TaskAgentWrite } from '../../hooks/useTaskAgentWrites';
import type { TaskLinkedSession, TaskSessionActivity } from '../../hooks/useTaskSessionActivity';
import { taskWorkState, taskWorkSummary } from './taskWorkState';

// E1418 (card 08e36f18, design 49dae6fb section 2; Verifier condition C1).
const NOW = Date.parse('2026-12-05T15:00:00.000Z');
const ASSIGNEE = '00000000-0000-4000-8000-0000000000d1';
const STATUSES = ['ideas', 'todo', 'in-progress', 'review', 'stuck', 'completed', 'archived'] as const;

type TaskInput = Parameters<typeof taskWorkState>[0];
const task = (status: string, extra: Partial<TaskInput> = {}): TaskInput => ({
  status: status as TaskInput['status'], assigneePrincipalId: null, ownerPrincipalId: null, autoStart: false,
  possiblyStalledAt: null, possiblyStalledReason: null, ...extra,
});
const beat = (state: TaskActivity['state'], minutes = 1): TaskActivity => ({ state, receivedAt: new Date(NOW - minutes * 60_000).toISOString() });
// performance.now() 10 s in, a write 3 minutes old at read time
const activeWrite = (label = 'Example dispatcher connector'): TaskAgentWrite => ({
  state: 'active', at: new Date(NOW - 180_000).toISOString(), by: { kind: 'connector', label }, ageAtRead: 180_000, readAt: 0,
} as TaskAgentWrite);
const session = (extra: Partial<TaskLinkedSession>): TaskLinkedSession => ({
  sessionRef: 's-1', connectorId: null, sourceProduct: 'claude-code', state: 'active', by: { kind: 'connector', label: 'Example worker' },
  agentRole: null, linkSource: 'mcp_write', startedAt: new Date(NOW - 600_000).toISOString(), lastSeenAt: new Date(NOW - 30_000).toISOString(),
  lastWriteAt: null, durationMs: 570_000, models: [], efforts: [], allTokens: null, allTokensUnknownConvention: null, cost: [], ...extra,
});
const sessions = (list: TaskLinkedSession[], needsAttention = false): TaskSessionActivity => ({
  taskId: 't', activeCount: list.filter(s => s.state === 'active').length, idleCount: 0, staleCount: 0, finishedCount: 0,
  state: list.length ? 'active' : 'none', needsAttention, sessions: list, truncated: false,
  totals: { wallClockMs: 0, sessionRunMs: 0, allTokens: null, allTokensUnknownConvention: null, models: [], efforts: [], cost: [] },
});
const ctx = { now: NOW, writeNow: 0, assigneeName: 'Example worker', verifierName: 'Example verifier' };

describe('taskWorkState: one case per row of the design table', () => {
  test('1 hidden: Completed and Archived have no chip', () => {
    for (const status of ['completed', 'archived']) {
      expect(taskWorkState(task(status, { assigneePrincipalId: ASSIGNEE }), beat('active'), null, activeWrite(), ctx).kind).toBe('hidden');
    }
  });
  test('2 Working: In Progress with the Assignee heartbeat, or an implementer session writing', () => {
    const byBeat = taskWorkState(task('in-progress', { assigneePrincipalId: ASSIGNEE }), beat('active'), null, activeWrite('Example worker'), ctx);
    expect(byBeat).toMatchObject({ kind: 'working', label: 'Working', tone: 'active', editedLine: null, showAgentWriteLine: true });
    expect(byBeat.lines).toEqual(['Worker Example worker · heartbeat 1 min ago']);
    const bySession = taskWorkState(task('in-progress', { assigneePrincipalId: ASSIGNEE }), null, sessions([session({ agentRole: 'implementer' })]), null, ctx);
    expect(bySession).toMatchObject({ kind: 'working', showSessionLine: true });
    // the Assignee's own Connector session with no role
    const byConnector = taskWorkState(task('in-progress', { assigneePrincipalId: ASSIGNEE }), null, sessions([session({ connectorId: ASSIGNEE.toUpperCase() })]), null, ctx);
    expect(byConnector.kind).toBe('working');
  });
  test('3 Reviewing: Review with an active Verifier session', () => {
    expect(taskWorkState(task('review', { assigneePrincipalId: ASSIGNEE }), null, sessions([session({ agentRole: 'verifier' })]), null, ctx))
      .toMatchObject({ kind: 'reviewing', label: 'Reviewing', tone: 'active' });
  });
  test('4 Stalled: lease expired, a stale heartbeat, or a session needing attention', () => {
    expect(taskWorkState(task('in-progress', { assigneePrincipalId: ASSIGNEE, possiblyStalledAt: new Date(NOW).toISOString(), possiblyStalledReason: 'lease_expired' }), null, null, null, ctx))
      .toMatchObject({ kind: 'stalled', label: 'Stalled', tone: 'attention', lines: ['Lease expired', 'Worker Example worker'] });
    expect(taskWorkState(task('in-progress', { assigneePrincipalId: ASSIGNEE }), beat('stale', 15), null, null, ctx).lines[0]).toBe('No heartbeat for 15 min');
    expect(taskWorkState(task('in-progress', { assigneePrincipalId: ASSIGNEE }), null, sessions([], true), null, ctx).kind).toBe('stalled');
  });
  test('5 Unassigned: In Progress with no Assignee', () => {
    expect(taskWorkState(task('in-progress'), null, null, null, ctx)).toMatchObject({ kind: 'unassigned', label: 'Unassigned', tone: 'attention', lines: ['In Progress with no Worker'] });
  });
  test('6 Idle: claimed, quiet', () => {
    expect(taskWorkState(task('in-progress', { assigneePrincipalId: ASSIGNEE }), beat('idle', 20), null, null, ctx))
      .toMatchObject({ kind: 'idle', label: 'Idle', tone: 'idle', lines: ['Claimed by Example worker · last heartbeat 20 min ago'] });
    expect(taskWorkState(task('in-progress', { assigneePrincipalId: ASSIGNEE }), null, null, null, ctx).lines).toEqual(['Claimed by Example worker · no heartbeat yet']);
  });
  test('7 In review: Review with no active Verifier session', () => {
    expect(taskWorkState(task('review', { assigneePrincipalId: ASSIGNEE }), null, null, null, ctx))
      .toMatchObject({ kind: 'in-review', label: 'In review', tone: 'idle', lines: ['Waiting for Verifier Example verifier'] });
  });
  test('8 Armed: To Do, armed, nobody assigned', () => {
    expect(taskWorkState(task('todo', { autoStart: true }), null, null, null, ctx)).toMatchObject({ kind: 'armed', label: 'Armed', lines: ['Waiting for a worker to claim it'] });
  });
  test('9 Not claimed: To Do or Stuck (and Ideas) with nobody assigned', () => {
    for (const status of ['todo', 'stuck', 'ideas']) {
      expect(taskWorkState(task(status), null, null, null, ctx)).toMatchObject({ kind: 'not-claimed', label: 'Not claimed', tone: 'idle', lines: ['Nobody has claimed this Task'] });
    }
  });
});

describe('taskWorkState: her case and the edges the design names', () => {
  test('her card: To Do, unassigned, an active MCP write by the Connector that filed it => "Not claimed" with one grey line, never "Active"', () => {
    const state = taskWorkState(task('todo'), beat('active'), sessions([session({})]), activeWrite('PC Connector'), ctx);
    expect(state.label).toBe('Not claimed');
    expect(state.tone).toBe('idle');
    expect(state.editedLine).toBe('Edited over MCP 3 min ago · PC Connector');
    expect(state.showAgentWriteLine).toBe(false);
    expect(taskWorkSummary(state)).toBe('Not claimed · Nobody has claimed this Task · Edited over MCP 3 min ago · PC Connector');
  });
  test('a hidden writer reads "an agent"', () => {
    const write = { ...activeWrite(), by: { kind: 'hidden', label: null } } as TaskAgentWrite;
    expect(taskWorkState(task('todo'), null, null, write, ctx).editedLine).toBe('Edited over MCP 3 min ago · an agent');
  });
  test('In Progress, an active write by someone who is not the Assignee, idle heartbeat => Idle with the grey line', () => {
    const state = taskWorkState(task('in-progress', { assigneePrincipalId: ASSIGNEE }), beat('idle'), null, activeWrite('Example shepherd'), ctx);
    expect(state).toMatchObject({ kind: 'idle', tone: 'idle', editedLine: 'Edited over MCP 3 min ago · Example shepherd' });
  });
  test('Review with an active IMPLEMENTER session is not "Reviewing"', () => {
    expect(taskWorkState(task('review', { assigneePrincipalId: ASSIGNEE }), null, sessions([session({ agentRole: 'implementer' })]), null, ctx).kind).toBe('in-review');
  });
  test('the heartbeat applies to In Progress only (the board card gate)', () => {
    expect(taskWorkState(task('review', { assigneePrincipalId: ASSIGNEE }), beat('active'), null, null, ctx).kind).toBe('in-review');
    expect(taskWorkState(task('stuck', { assigneePrincipalId: ASSIGNEE }), beat('stale'), null, null, ctx).kind).toBe('claimed');
  });
  test('a stale write shows nothing on a Task nobody works', () => {
    const write = { ...activeWrite(), state: 'stale' } as TaskAgentWrite;
    expect(taskWorkState(task('todo'), null, null, write, ctx).editedLine).toBeNull();
  });
});

describe('taskWorkState: every status x Assignee x write (C1)', () => {
  for (const status of STATUSES) {
    for (const assigned of [false, true]) {
      for (const writing of [false, true]) {
        test(`${status}, ${assigned ? 'with' : 'without'} an Assignee, ${writing ? 'with' : 'without'} an active write`, () => {
          const input = task(status, assigned ? { assigneePrincipalId: ASSIGNEE } : {});
          const state = taskWorkState(input, null, null, writing ? activeWrite() : null, ctx);
          if (status === 'completed' || status === 'archived') {
            expect(state.kind).toBe('hidden');
            return;
          }
          // a chip always says something, and never the retired word
          expect(state.label.length).toBeGreaterThan(0);
          expect(state.label).not.toBe('Active');
          // C1: a Task with an Assignee is never "Not claimed"; one without is never "Claimed"
          if (assigned) expect(state.label).not.toBe('Not claimed');
          else expect(['Claimed', 'Idle']).not.toContain(state.label);
          if (['todo', 'stuck', 'ideas'].includes(status)) expect(state.label).toBe(assigned ? 'Claimed' : 'Not claimed');
          // a write alone never turns the chip green, and never changes its word
          expect(state.tone).not.toBe('active');
          const without = taskWorkState(input, null, null, null, ctx);
          expect(state.label).toBe(without.label);
          expect(state.tone).toBe(without.tone);
          if (writing) expect(state.editedLine).toMatch(/^Edited over MCP 3 min ago · /);
          else expect(state.editedLine).toBeNull();
          // the popover always has a line to show
          expect(state.lines.length).toBeGreaterThan(0);
        });
      }
    }
  }
});

describe('taskWorkState: telemetry coherence (89ce8441)', () => {
  test('(a) in-progress + possiblyStalledAt (activity_stale) + active envelope_correlation => Working with Telemetry active and No direct Task write recently', () => {
    const older = session({
      sessionRef: 's-older',
      linkSource: 'envelope_correlation',
      by: { kind: 'connector', label: 'Older worker' },
      lastSeenAt: new Date(NOW - 5 * 60_000).toISOString(),
    });
    const newer = session({
      sessionRef: 's-newer',
      linkSource: 'envelope_correlation',
      by: { kind: 'connector', label: 'Codex Runner' },
      lastSeenAt: new Date(NOW - 2 * 60_000).toISOString(),
    });
    const state = taskWorkState(
      task('in-progress', {
        assigneePrincipalId: ASSIGNEE,
        possiblyStalledAt: new Date(NOW - 20 * 60_000).toISOString(),
        possiblyStalledReason: 'activity_stale',
      }),
      null,
      sessions([older, newer]),
      null,
      ctx,
    );
    expect(state).toMatchObject({
      kind: 'working',
      label: 'Working',
      tone: 'active',
      lines: ['Telemetry active · Codex Runner · 2 min ago', 'No direct Task write recently'],
    });
  });

  test('(b) lease_expired + active envelope_correlation => Stalled showing both Lease expired and Telemetry active', () => {
    const reported = session({
      linkSource: 'envelope_correlation',
      by: { kind: 'hidden', label: null },
      lastSeenAt: new Date(NOW - 90_000).toISOString(),
    });
    const state = taskWorkState(
      task('in-progress', {
        assigneePrincipalId: ASSIGNEE,
        possiblyStalledAt: new Date(NOW - 10 * 60_000).toISOString(),
        possiblyStalledReason: 'lease_expired',
      }),
      null,
      sessions([reported]),
      null,
      ctx,
    );
    expect(state).toMatchObject({
      kind: 'stalled',
      label: 'Stalled',
      tone: 'attention',
      lines: ['Lease expired', 'Telemetry active · an agent · 1 min ago', 'Worker Example worker'],
    });
  });

  test('(c) activity_stale + active mcp_read only => Stalled with read-only note (never green)', () => {
    const readOnly = session({
      linkSource: 'mcp_read',
      by: { kind: 'connector', label: 'Reader IDE' },
      lastSeenAt: new Date(NOW - 30_000).toISOString(),
    });
    const state = taskWorkState(
      task('in-progress', {
        assigneePrincipalId: ASSIGNEE,
        possiblyStalledAt: new Date(NOW - 20 * 60_000).toISOString(),
        possiblyStalledReason: 'activity_stale',
      }),
      null,
      sessions([readOnly]),
      null,
      ctx,
    );
    expect(state).toMatchObject({
      kind: 'stalled',
      label: 'Stalled',
      tone: 'attention',
      lines: ['No recent Task writes (read-only session linked)', 'Worker Example worker'],
    });
  });

  test('(d) isFocusedTask: false stays Stalled even with envelope_correlation', () => {
    const unfocused = session({
      linkSource: 'envelope_correlation',
      isFocusedTask: false,
      lastSeenAt: new Date(NOW - 30_000).toISOString(),
    });
    const state = taskWorkState(
      task('in-progress', {
        assigneePrincipalId: ASSIGNEE,
        possiblyStalledAt: new Date(NOW - 20 * 60_000).toISOString(),
        possiblyStalledReason: 'activity_stale',
      }),
      null,
      sessions([unfocused]),
      null,
      ctx,
    );
    expect(state).toMatchObject({
      kind: 'stalled',
      label: 'Stalled',
      tone: 'attention',
      lines: ['No recent activity', 'Worker Example worker'],
    });
  });

  test('(e) todo, review, and stuck never turn active/Working from envelope_correlation (E1418 C1)', () => {
    const reported = session({ linkSource: 'envelope_correlation' });
    for (const status of ['todo', 'review', 'stuck'] as const) {
      const state = taskWorkState(task(status, { assigneePrincipalId: ASSIGNEE }), null, sessions([reported]), null, ctx);
      expect(state.tone).not.toBe('active');
      expect(state.kind).not.toBe('working');
    }
  });
});
