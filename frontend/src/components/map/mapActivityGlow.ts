import type { TaskAgentWrite } from '../../hooks/useTaskAgentWrites';
import type { TaskLinkedSession, TaskSessionActivity } from '../../hooks/useTaskSessionActivity';

/** Tier-1 working session glow drops after 5 minutes of task-local silence (9-min stale nudge stays intact). */
export const LIVE_WORK_GLOW_MS = 5 * 60_000;
/** Tier-2 API/MCP write glow persists for 2.5 minutes after the write or focus handoff. */
export const API_WRITE_GLOW_MS = 150_000;
/** Tier-2 API/MCP read glow persists for 60 seconds after a pure mcp_read touch. */
export const API_READ_GLOW_MS = 60_000;
/** Brief "just completed by agent" Tier-2 fade on completed tasks. */
export const COMPLETED_TOUCH_GLOW_MS = 60_000;

export type MapActivityGlowTier = 'working' | 'api-write' | 'api-read' | 'none';

export interface MapActivityGlow {
  tier: MapActivityGlowTier;
  expiresAtMs: number | null;
  label: string | null;
}

export interface ClassifyMapActivityGlowInput {
  status: string;
  mapSession?: TaskSessionActivity | null;
  mapWrite?: TaskAgentWrite | null;
  nodeAgent?: string | null;
  updatedAt?: string | null;
  nowMs?: number;
}

const ACTIVE_STATUSES = new Set(['ideas', 'todo', 'in-progress', 'review', 'stuck']);
const NONE: MapActivityGlow = Object.freeze({ tier: 'none', expiresAtMs: null, label: null });

function parseIsoMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function isFresh(tsMs: number | null, windowMs: number, nowMs: number): tsMs is number {
  return tsMs !== null && nowMs < tsMs + windowMs;
}

function maxFinite(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.max(a, b);
}

function sessionLabel(session: TaskLinkedSession): string | null {
  if (session.sourceProduct === 'mcp') {
    return session.by?.label ?? 'mcp';
  }
  return session.sourceProduct || session.by?.label || null;
}

/**
 * Pure classifier separating live focused agent work (Tier 1 emerald) from
 * brief API/MCP write/read touches (Tier 2 sky/cyan) and enforcing short glow timeouts.
 */
export function classifyMapActivityGlow(input: ClassifyMapActivityGlowInput): MapActivityGlow {
  const nowMs = input.nowMs ?? Date.now();
  const { status } = input;

  if (status === 'archived') {
    return NONE;
  }

  const sessions = input.mapSession?.sessions ?? [];
  const mapWrite = input.mapWrite ?? null;

  if (status === 'completed') {
    let bestTouchMs: number | null = null;
    let bestLabel: string | null = null;

    for (const session of sessions) {
      const writeMs = parseIsoMs(session.lastWriteAt);
      const nonReadEventMs = session.linkSource !== 'mcp_read'
        ? parseIsoMs(session.lastTaskActivityAt ?? session.lastSeenAt)
        : null;
      const touchMs = maxFinite(writeMs, nonReadEventMs);
      if (isFresh(touchMs, COMPLETED_TOUCH_GLOW_MS, nowMs) && (bestTouchMs === null || touchMs > bestTouchMs)) {
        bestTouchMs = touchMs;
        bestLabel = sessionLabel(session);
      }
    }

    const mapWriteMs = mapWrite && mapWrite.state !== 'none' ? parseIsoMs(mapWrite.at) : null;
    if (isFresh(mapWriteMs, COMPLETED_TOUCH_GLOW_MS, nowMs) && (bestTouchMs === null || mapWriteMs > bestTouchMs)) {
      bestTouchMs = mapWriteMs;
      bestLabel = mapWrite?.by?.label ?? 'Agent write';
    }

    if (bestTouchMs !== null) {
      return {
        tier: 'api-write',
        expiresAtMs: bestTouchMs + COMPLETED_TOUCH_GLOW_MS,
        label: bestLabel,
      };
    }
    return NONE;
  }

  if (!ACTIVE_STATUSES.has(status)) {
    return NONE;
  }

  // Tier 1 ('working'): active harness session (not bare mcp unless an agentRole is bound)
  // still focused on this task with fresh task-local recency, coherent with taskWorkState.
  let bestWorkMs: number | null = null;
  const workingLabels: string[] = [];
  for (const session of sessions) {
    if (session.state !== 'active') continue;
    if (session.linkSource === 'mcp_read') continue;
    if (session.sourceProduct === 'mcp' && session.agentRole === null) continue;
    if (session.isFocusedTask === false) continue;
    if (status === 'review' && session.agentRole !== 'verifier') continue;
    if ((status === 'todo' || status === 'ideas' || status === 'stuck')
      && session.linkSource === 'envelope_correlation'
      && session.lastWriteAt === null) {
      continue;
    }

    const recencyMs = parseIsoMs(session.lastTaskActivityAt ?? session.lastSeenAt);
    if (!isFresh(recencyMs, LIVE_WORK_GLOW_MS, nowMs)) continue;

    if (bestWorkMs === null || recencyMs > bestWorkMs) {
      bestWorkMs = recencyMs;
    }
    const label = sessionLabel(session);
    if (label && !workingLabels.includes(label)) {
      workingLabels.push(label);
    }
  }
  if (bestWorkMs !== null) {
    return {
      tier: 'working',
      expiresAtMs: bestWorkMs + LIVE_WORK_GLOW_MS,
      label: workingLabels.length > 0 ? workingLabels.join(', ') : null,
    };
  }

  // Legacy nodeAgent fallback when no session row exists and updatedAt is within 5 minutes.
  if (sessions.length === 0 && (!mapWrite || mapWrite.state === 'none') && input.nodeAgent?.trim()) {
    const activityMs = parseIsoMs(input.updatedAt);
    if (isFresh(activityMs, LIVE_WORK_GLOW_MS, nowMs)) {
      return {
        tier: 'working',
        expiresAtMs: activityMs + LIVE_WORK_GLOW_MS,
        label: input.nodeAgent.trim(),
      };
    }
  }

  // Tier 2 Write ('api-write'): non-read session within 2.5 min (bare mcp or handed-off session),
  // or active mapWrite within 2.5 min.
  let bestWriteMs: number | null = null;
  let bestWriteLabel: string | null = null;
  for (const session of sessions) {
    if (session.linkSource === 'mcp_read') continue;
    if (session.linkSource === 'envelope_correlation' && session.lastWriteAt === null) continue;
    const writeMs = parseIsoMs(session.lastWriteAt ?? session.lastTaskActivityAt ?? session.lastSeenAt);
    if (isFresh(writeMs, API_WRITE_GLOW_MS, nowMs) && (bestWriteMs === null || writeMs > bestWriteMs)) {
      bestWriteMs = writeMs;
      bestWriteLabel = sessionLabel(session);
    }
  }
  const mapWriteMs = mapWrite?.state === 'active' ? parseIsoMs(mapWrite.at) : null;
  if (isFresh(mapWriteMs, API_WRITE_GLOW_MS, nowMs) && (bestWriteMs === null || mapWriteMs > bestWriteMs)) {
    bestWriteMs = mapWriteMs;
    bestWriteLabel = mapWrite?.by?.label ?? 'Agent write';
  }
  if (bestWriteMs !== null) {
    return {
      tier: 'api-write',
      expiresAtMs: bestWriteMs + API_WRITE_GLOW_MS,
      label: bestWriteLabel,
    };
  }

  // Tier 2 Read ('api-read'): pure mcp_read session within 60 seconds.
  let bestReadMs: number | null = null;
  let bestReadLabel: string | null = null;
  for (const session of sessions) {
    if (session.linkSource !== 'mcp_read') continue;
    const readMs = parseIsoMs(session.lastTaskActivityAt ?? session.lastSeenAt);
    if (isFresh(readMs, API_READ_GLOW_MS, nowMs) && (bestReadMs === null || readMs > bestReadMs)) {
      bestReadMs = readMs;
      bestReadLabel = sessionLabel(session);
    }
  }
  if (bestReadMs !== null) {
    return {
      tier: 'api-read',
      expiresAtMs: bestReadMs + API_READ_GLOW_MS,
      label: bestReadLabel,
    };
  }

  return NONE;
}
