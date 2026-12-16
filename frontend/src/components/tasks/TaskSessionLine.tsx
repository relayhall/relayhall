import { AlertTriangle, Radio } from 'lucide-react';
import { activeWorkSessionCount, type TaskSessionActivity } from '../../hooks/useTaskSessionActivity';
import { formatElapsed } from '../../utils/dateFormat';
import './TaskSessionLine.css';

/**
 * A token figure in a few characters: 950, 42.1k, 3.2M. Exact figures are on
 * Task details and the Sessions page; a card only needs the order of size.
 */
export function formatTokenSpend(tokens: number): string {
  if (tokens < 1_000) return String(Math.round(tokens));
  if (tokens < 1_000_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return `${(tokens / 1_000_000).toFixed(1)}M`;
}

/**
 * The products of the sessions a line speaks for: the active ones when any is
 * active, otherwise every listed one. Distinct, in the server's order. Product
 * names are the ingest grammar's slugs, rendered as text only.
 */
export function sessionProducts(activity: TaskSessionActivity): string[] {
  const activeWrites = activity.sessions.filter(
    session => session.state === 'active' && session.linkSource === 'mcp_write' && session.isFocusedTask !== false,
  );
  const focusedLive = activity.sessions.filter(session => session.state === 'active' && session.isFocusedTask !== false);
  const live = activeWrites.length > 0
    ? activeWrites
    : focusedLive.length > 0
      ? focusedLive
      : activity.sessions.filter(session => session.state === 'active');
  const from = live.length > 0 ? live : activity.sessions;
  return [...new Set(from.map(session => session.sourceProduct))];
}

/** How long since the newest listed session was last seen, on the wall clock; null without sessions. */
export function sinceLastSeen(activity: TaskSessionActivity, now = Date.now()): number | null {
  const seen = activity.sessions.map(session => Date.parse(session.lastSeenAt)).filter(Number.isFinite);
  return seen.length === 0 ? null : Math.max(0, now - Math.max(...seen));
}

export type SessionLineTone = 'active' | 'attention' | 'quiet';

export interface SessionLineWords {
  tone: SessionLineTone;
  /** The whole line as one sentence: what a screen reader and a title say. */
  sentence: string;
}

/**
 * The line's words (design v3 section 4.3, plane 4): "2 active · claude-code,
 * antigravity · 42.1k tok" while sessions run; "0 active (1 stale · 14 min) —
 * nudge/restart" when every linked session went quiet without finishing. The
 * token part appears only when the server disclosed spend (services:read).
 * Null when nothing is linked: the card then shows its agent-write line.
 */
export function sessionActivityWords(activity: TaskSessionActivity, now = Date.now()): SessionLineWords | null {
  if (activity.sessions.length === 0 || activity.state === 'none') return null;
  const products = sessionProducts(activity).join(', ');
  const tokens = activity.totals.allTokens === null ? null : `${formatTokenSpend(activity.totals.allTokens)} tok`;
  const workActive = activeWorkSessionCount(activity);
  if (workActive > 0) {
    return { tone: 'active', sentence: [`${workActive} active`, products, tokens].filter(Boolean).join(' · ') };
  }
  if (activity.activeCount > 0) {
    const activeSessions = activity.sessions.filter(session => session.state === 'active');
    const focusedActive = activeSessions.filter(session => session.isFocusedTask !== false);
    if (activeSessions.length > 0 && focusedActive.length === 0) {
      const elsewhereText = `Active elsewhere (${activeSessions.length} session${activeSessions.length === 1 ? '' : 's'} — paused on this Task)`;
      return { tone: 'quiet', sentence: [elsewhereText, products, tokens].filter(Boolean).join(' · ') };
    }
    const refText = `Referenced by ${activity.activeCount} session${activity.activeCount === 1 ? '' : 's'} (read/reported — no task write)`;
    return { tone: 'quiet', sentence: [refText, products, tokens].filter(Boolean).join(' · ') };
  }
  if (activity.needsAttention) {
    const since = sinceLastSeen(activity, now);
    const quiet = since === null ? `${activity.staleCount} stale` : `${activity.staleCount} stale · ${formatElapsed(since)}`;
    return { tone: 'attention', sentence: `0 active (${quiet}) — nudge/restart` };
  }
  if (activity.idleCount > 0) {
    return { tone: 'quiet', sentence: [`0 active · ${activity.idleCount} idle`, products, tokens].filter(Boolean).join(' · ') };
  }
  return { tone: 'quiet', sentence: [`0 active · ${activity.finishedCount} finished`, products, tokens].filter(Boolean).join(' · ') };
}

/**
 * One line on a board card: an icon and the words. The icon and the words
 * both carry the state, so colour is never the only signal. Nothing at all
 * when the read linked no session to the Task.
 */
export function TaskSessionLine({ activity }: { activity?: TaskSessionActivity | null }) {
  if (!activity) return null;
  const words = sessionActivityWords(activity);
  if (!words) return null;
  return (
    <span className={`task-session-line task-session-line--${words.tone}`} data-tone={words.tone} title={words.sentence}>
      {words.tone === 'attention'
        ? <AlertTriangle size={16} aria-hidden="true" className="task-session-line-icon" />
        : <Radio size={16} aria-hidden="true" className="task-session-line-icon" />}
      <span className="task-session-line-text">{words.sentence}</span>
    </span>
  );
}
