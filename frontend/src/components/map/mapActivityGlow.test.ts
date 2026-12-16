import { describe, expect, test } from 'vitest';
import type { TaskAgentWrite } from '../../hooks/useTaskAgentWrites';
import type { TaskLinkedSession, TaskSessionActivity } from '../../hooks/useTaskSessionActivity';
import {
  API_READ_GLOW_MS,
  API_WRITE_GLOW_MS,
  COMPLETED_TOUCH_GLOW_MS,
  LIVE_WORK_GLOW_MS,
  classifyMapActivityGlow,
} from './mapActivityGlow';

const NOW = Date.parse('2026-12-09T12:00:00.000Z');
const ago = (ms: number) => new Date(NOW - ms).toISOString();

function makeSession(overrides: Partial<TaskLinkedSession> = {}): TaskLinkedSession {
  return {
    sessionRef: 'rhp_session_1',
    connectorId: 'conn-1',
    sourceProduct: 'claude-code',
    state: 'active',
    by: { kind: 'connector', label: 'Relay Connector' },
    agentRole: 'implementer',
    linkSource: 'mcp_write',
    startedAt: ago(10 * 60_000),
    lastSeenAt: ago(10_000),
    lastWriteAt: ago(10_000),
    lastTaskActivityAt: ago(10_000),
    isFocusedTask: true,
    durationMs: 600_000,
    models: [],
    efforts: [],
    allTokens: 1000,
    allTokensUnknownConvention: 0,
    cost: [],
    ...overrides,
  };
}

function makeActivity(sessions: TaskLinkedSession[]): TaskSessionActivity {
  return {
    taskId: 'task-1',
    activeCount: sessions.filter((s) => s.state === 'active').length,
    idleCount: sessions.filter((s) => s.state === 'idle').length,
    staleCount: sessions.filter((s) => s.state === 'stale').length,
    finishedCount: sessions.filter((s) => s.state === 'finished').length,
    state: sessions[0]?.state ?? 'none',
    needsAttention: false,
    sessions,
    totals: {
      wallClockMs: 0,
      sessionRunMs: 0,
      allTokens: null,
      allTokensUnknownConvention: null,
      models: [],
      efforts: [],
      cost: [],
    },
    truncated: false,
  };
}

describe('classifyMapActivityGlow', () => {
  test('exports expected timeout constants', () => {
    expect(LIVE_WORK_GLOW_MS).toBe(300_000);
    expect(API_WRITE_GLOW_MS).toBe(150_000);
    expect(API_READ_GLOW_MS).toBe(60_000);
    expect(COMPLETED_TOUCH_GLOW_MS).toBe(60_000);
  });

  test('archived is always none regardless of active session or write', () => {
    const res = classifyMapActivityGlow({
      status: 'archived',
      mapSession: makeActivity([makeSession()]),
      mapWrite: { state: 'active', at: ago(1_000), by: { kind: 'connector', label: 'Bot' } },
      nodeAgent: 'claude-code',
      updatedAt: ago(1_000),
      nowMs: NOW,
    });
    expect(res).toEqual({ tier: 'none', expiresAtMs: null, label: null });
  });

  test('completed never yields working; yields 60s api-write on fresh write and expires cleanly', () => {
    const sessionWrite = makeSession({ lastWriteAt: ago(25_000), lastTaskActivityAt: ago(25_000) });
    expect(classifyMapActivityGlow({
      status: 'completed',
      mapSession: makeActivity([sessionWrite]),
      nowMs: NOW,
    })).toEqual({
      tier: 'api-write',
      expiresAtMs: NOW - 25_000 + COMPLETED_TOUCH_GLOW_MS,
      label: 'claude-code',
    });

    const mw: TaskAgentWrite = { state: 'active', at: ago(45_000), by: { kind: 'connector', label: 'Writer' } };
    expect(classifyMapActivityGlow({
      status: 'completed',
      mapWrite: mw,
      nowMs: NOW,
    })).toEqual({
      tier: 'api-write',
      expiresAtMs: NOW - 45_000 + COMPLETED_TOUCH_GLOW_MS,
      label: 'Writer',
    });

    expect(classifyMapActivityGlow({
      status: 'completed',
      mapSession: makeActivity([makeSession({ lastWriteAt: ago(60_000), lastTaskActivityAt: ago(60_000) })]),
      nodeAgent: 'claude-code',
      updatedAt: ago(1_000),
      nowMs: NOW,
    })).toEqual({ tier: 'none', expiresAtMs: null, label: null });
  });

  test('active harness session works across ideas, todo, in-progress, and stuck; review requires active verifier for working', () => {
    for (const status of ['ideas', 'todo', 'in-progress', 'stuck']) {
      const res = classifyMapActivityGlow({
        status,
        mapSession: makeActivity([makeSession({ lastTaskActivityAt: ago(30_000) })]),
        nowMs: NOW,
      });
      expect(res, status).toEqual({
        tier: 'working',
        expiresAtMs: NOW - 30_000 + LIVE_WORK_GLOW_MS,
        label: 'claude-code',
      });
    }

    expect(classifyMapActivityGlow({
      status: 'review',
      mapSession: makeActivity([makeSession({ agentRole: 'verifier', lastTaskActivityAt: ago(30_000) })]),
      nowMs: NOW,
    })).toEqual({
      tier: 'working',
      expiresAtMs: NOW - 30_000 + LIVE_WORK_GLOW_MS,
      label: 'claude-code',
    });

    // Implementer mcp_write on review falls back to Tier-2 api-write (never emerald working)
    expect(classifyMapActivityGlow({
      status: 'review',
      mapSession: makeActivity([makeSession({ agentRole: 'implementer', lastTaskActivityAt: ago(30_000), lastWriteAt: ago(30_000) })]),
      nowMs: NOW,
    })).toEqual({
      tier: 'api-write',
      expiresAtMs: NOW - 30_000 + API_WRITE_GLOW_MS,
      label: 'claude-code',
    });
  });

  test('task-local silence past 5 min drops Tier-1 working even if session-wide lastSeenAt is recent', () => {
    const res = classifyMapActivityGlow({
      status: 'in-progress',
      mapSession: makeActivity([makeSession({
        lastSeenAt: ago(5_000),
        lastTaskActivityAt: ago(LIVE_WORK_GLOW_MS),
        lastWriteAt: ago(LIVE_WORK_GLOW_MS),
      })]),
      nowMs: NOW,
    });
    expect(res).toEqual({ tier: 'none', expiresAtMs: null, label: null });
  });

  test('envelope_correlation uses task-local lastTaskActivityAt (never session-global lastSeenAt fallback) and stays none on review/todo/ideas/stuck', () => {
    const freshInProgress = classifyMapActivityGlow({
      status: 'in-progress',
      mapSession: makeActivity([makeSession({
        linkSource: 'envelope_correlation',
        sourceProduct: 'codex',
        lastSeenAt: ago(20_000),
        lastTaskActivityAt: ago(20_000),
        lastWriteAt: null,
        isFocusedTask: true,
      })]),
      nowMs: NOW,
    });
    expect(freshInProgress).toEqual({
      tier: 'working',
      expiresAtMs: NOW - 20_000 + LIVE_WORK_GLOW_MS,
      label: 'codex',
    });

    // Stale task-local activity (>5m) does NOT revive Tier-1 working or api-write via fresh global lastSeenAt
    expect(classifyMapActivityGlow({
      status: 'in-progress',
      mapSession: makeActivity([makeSession({
        linkSource: 'envelope_correlation',
        sourceProduct: 'codex',
        lastSeenAt: ago(20_000),
        lastTaskActivityAt: ago(6 * 60_000),
        lastWriteAt: null,
        isFocusedTask: true,
      })]),
      nowMs: NOW,
    })).toEqual({ tier: 'none', expiresAtMs: null, label: null });

    // Passive envelope_correlation on review, todo, ideas, stuck never glows working or api-write
    for (const status of ['review', 'todo', 'ideas', 'stuck']) {
      expect(classifyMapActivityGlow({
        status,
        mapSession: makeActivity([makeSession({
          linkSource: 'envelope_correlation',
          sourceProduct: 'antigravity',
          agentRole: null,
          lastSeenAt: ago(15_000),
          lastTaskActivityAt: ago(15_000),
          lastWriteAt: null,
          isFocusedTask: true,
        })]),
        nowMs: NOW,
      }), status).toEqual({ tier: 'none', expiresAtMs: null, label: null });
    }
  });

  test('bare mcp connector (agentRole null) and handed-off session fall into Tier-2 api-write for 150s', () => {
    const bareMcp = classifyMapActivityGlow({
      status: 'todo',
      mapSession: makeActivity([makeSession({
        sourceProduct: 'mcp',
        agentRole: null,
        lastWriteAt: ago(40_000),
        lastTaskActivityAt: ago(40_000),
      })]),
      nowMs: NOW,
    });
    expect(bareMcp).toEqual({
      tier: 'api-write',
      expiresAtMs: NOW - 40_000 + API_WRITE_GLOW_MS,
      label: 'Relay Connector',
    });

    // Focused session that moved to another task (isFocusedTask: false) drops from working to api-write
    const handedOff = classifyMapActivityGlow({
      status: 'review',
      mapSession: makeActivity([makeSession({
        isFocusedTask: false,
        lastWriteAt: ago(100_000),
        lastTaskActivityAt: ago(100_000),
      })]),
      nowMs: NOW,
    });
    expect(handedOff).toEqual({
      tier: 'api-write',
      expiresAtMs: NOW - 100_000 + API_WRITE_GLOW_MS,
      label: 'claude-code',
    });

    // Handed-off session past 150s expires to none
    expect(classifyMapActivityGlow({
      status: 'review',
      mapSession: makeActivity([makeSession({
        isFocusedTask: false,
        lastWriteAt: ago(API_WRITE_GLOW_MS),
        lastTaskActivityAt: ago(API_WRITE_GLOW_MS),
      })]),
      nowMs: NOW,
    })).toEqual({ tier: 'none', expiresAtMs: null, label: null });
  });

  test('mcp connector WITH bound agentRole counts as Tier-1 working', () => {
    const res = classifyMapActivityGlow({
      status: 'in-progress',
      mapSession: makeActivity([makeSession({
        sourceProduct: 'mcp',
        agentRole: 'shepherd',
        lastTaskActivityAt: ago(15_000),
      })]),
      nowMs: NOW,
    });
    expect(res.tier).toBe('working');
  });

  test('active mapWrite without session yields Tier-2 api-write for 150s', () => {
    const res = classifyMapActivityGlow({
      status: 'review',
      mapWrite: { state: 'active', at: ago(20_000), by: { kind: 'connector', label: 'API Bot' } },
      nowMs: NOW,
    });
    expect(res).toEqual({
      tier: 'api-write',
      expiresAtMs: NOW - 20_000 + API_WRITE_GLOW_MS,
      label: 'API Bot',
    });
  });

  test('pure mcp_read yields Tier-2 api-read for 60s then expires', () => {
    const fresh = classifyMapActivityGlow({
      status: 'ideas',
      mapSession: makeActivity([makeSession({
        linkSource: 'mcp_read',
        sourceProduct: 'antigravity',
        lastWriteAt: null,
        lastTaskActivityAt: ago(30_000),
      })]),
      nowMs: NOW,
    });
    expect(fresh).toEqual({
      tier: 'api-read',
      expiresAtMs: NOW - 30_000 + API_READ_GLOW_MS,
      label: 'antigravity',
    });

    const expired = classifyMapActivityGlow({
      status: 'ideas',
      mapSession: makeActivity([makeSession({
        linkSource: 'mcp_read',
        sourceProduct: 'antigravity',
        lastWriteAt: null,
        lastTaskActivityAt: ago(API_READ_GLOW_MS),
      })]),
      nowMs: NOW,
    });
    expect(expired).toEqual({ tier: 'none', expiresAtMs: null, label: null });
  });

  test('legacy nodeAgent fallback activates Tier-1 working when no session exists and updatedAt < 5m', () => {
    const fresh = classifyMapActivityGlow({
      status: 'in-progress',
      nodeAgent: 'claude-fable-5',
      updatedAt: ago(2 * 60_000),
      nowMs: NOW,
    });
    expect(fresh).toEqual({
      tier: 'working',
      expiresAtMs: NOW - 2 * 60_000 + LIVE_WORK_GLOW_MS,
      label: 'claude-fable-5',
    });

    const stale = classifyMapActivityGlow({
      status: 'in-progress',
      nodeAgent: 'claude-fable-5',
      updatedAt: ago(LIVE_WORK_GLOW_MS),
      nowMs: NOW,
    });
    expect(stale).toEqual({ tier: 'none', expiresAtMs: null, label: null });
  });
});
