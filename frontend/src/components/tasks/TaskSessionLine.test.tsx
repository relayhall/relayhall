// @vitest-environment jsdom
// Telemetry design v3 section 4.3 (plane 4): the session line on the Kanban
// card and the session slot on the Map tile — the design's words, the
// agent-write fallback when no session is linked, Review and Stuck only while
// a session is active, the count at every zoom, the close-zoom spend or nudge,
// and nothing invented where the server disclosed nothing.
import '@testing-library/jest-dom/vitest';
import { cleanup, render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { TaskAgentWrite } from '../../hooks/useTaskAgentWrites';
import type { TaskLinkedSession, TaskSessionActivity } from '../../hooks/useTaskSessionActivity';
import type { Task } from '../../types/task';
import { TaskCard } from './TaskCard';
import { TaskSessionLine, formatTokenSpend, sessionActivityWords } from './TaskSessionLine';

const NOW = Date.parse('2026-11-24T12:00:00.000Z');
afterEach(() => { cleanup(); vi.useRealTimers(); });
beforeEach(() => { vi.restoreAllMocks(); vi.spyOn(performance, 'now').mockReturnValue(1_000); vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(NOW); });

const ago = (ms: number) => new Date(NOW - ms).toISOString();
const session = (sourceProduct: string, state: TaskLinkedSession['state'], lastSeenMsAgo = 30_000): TaskLinkedSession => ({
  sessionRef: 'rhp_abcdefghijklmnopqrstuvwxy0', connectorId: '33333333-3333-4333-8333-333333333333', sourceProduct, state,
  by: { kind: 'connector', label: 'Relay' }, linkSource: 'mcp_write', startedAt: ago(lastSeenMsAgo + 600_000), lastSeenAt: ago(lastSeenMsAgo),
  lastWriteAt: null, durationMs: 600_000, models: ['claude-opus-5'], efforts: ['high'], allTokens: 21_050, allTokensUnknownConvention: 0, cost: [],
});
const activity = (sessions: TaskLinkedSession[], tokens: number | null = 42_100): TaskSessionActivity => {
  const count = (state: string) => sessions.filter(s => s.state === state).length;
  const activeCount = count('active'); const staleCount = count('stale');
  return {
    taskId: '44444444-4444-4444-8444-444444444444', activeCount, idleCount: count('idle'), staleCount, finishedCount: count('finished'),
    state: activeCount ? 'active' : count('idle') ? 'idle' : staleCount ? 'stale' : count('finished') ? 'finished' : 'none',
    needsAttention: activeCount === 0 && staleCount > 0, sessions, truncated: false,
    totals: { wallClockMs: 600_000, sessionRunMs: 1_200_000, allTokens: tokens, allTokensUnknownConvention: tokens === null ? null : 0, models: [], efforts: [], cost: [] },
  };
};
const TWO_ACTIVE = activity([session('claude-code', 'active'), session('antigravity', 'active')]);
const ONE_STALE = activity([session('claude-code', 'stale', 14 * 60_000)]);
const NONE = activity([]);
const write: TaskAgentWrite = { state: 'active', at: ago(60_000), by: { kind: 'connector', label: 'Relay Connector' }, ageAtRead: 60_000, readAt: 1_000 };

const task = (status = 'in-progress') => ({ id: '44444444-4444-4444-8444-444444444444', title: 'Cut over the proxy', description: '', autoStart: false,
  blockedBy: [], status, priority: 'normal', subtasks: [], tags: [], links: [], created: '', updated: '' }) as unknown as Task;
const card = (props: { sessionActivity?: TaskSessionActivity; agentWrite?: TaskAgentWrite; status?: string }) => render(
  <MemoryRouter><TaskCard task={task(props.status)} agentWrite={props.agentWrite} sessionActivity={props.sessionActivity}
    onDragStart={vi.fn()} onDragEnd={vi.fn()} onUpdate={vi.fn()} onSubtaskTransition={vi.fn()} onDelete={vi.fn()} /></MemoryRouter>);
const tile = (mapSessions: TaskSessionActivity | null, close = true, status = 'in-progress', mapAgent: TaskAgentWrite | null = null) => render(
  <MemoryRouter><TaskCard task={task(status)} density={close ? 'map-detail' : 'map-tile'} mapSessions={mapSessions} mapAgent={mapAgent}
    mapDetail={{ title: true, meta: close, progress: true, agentName: close }} onOpen={vi.fn()}
    onDragStart={vi.fn()} onDragEnd={vi.fn()} onUpdate={vi.fn()} onSubtaskTransition={vi.fn()} onDelete={vi.fn()} disableDrag /></MemoryRouter>);

describe('the words', () => {
  test('active sessions: count, products and token spend', () => {
    expect(sessionActivityWords(TWO_ACTIVE)?.sentence).toBe('2 active · claude-code, antigravity · 42.1k tok');
  });

  test('no active and a stale one: the nudge with how long it has been quiet', () => {
    expect(sessionActivityWords(ONE_STALE)).toEqual({ tone: 'attention', sentence: '0 active (1 stale · 14 min) — nudge/restart' });
  });

  test('without services:read the spend is left out, never shown as zero', () => {
    expect(sessionActivityWords(activity([session('claude-code', 'active')], null))?.sentence).toBe('1 active · claude-code');
  });

  test('idle and finished sessions are said as such, quietly', () => {
    expect(sessionActivityWords(activity([session('codex', 'idle')]))).toEqual({ tone: 'quiet', sentence: '0 active · 1 idle · codex · 42.1k tok' });
    expect(sessionActivityWords(activity([session('codex', 'finished')]))?.sentence).toBe('0 active · 1 finished · codex · 42.1k tok');
  });

  test('nothing linked has no words', () => {
    expect(sessionActivityWords(NONE)).toBeNull();
  });

  test('passive read/reported sessions render calm Referenced wording with brief 60s api-read shimmer then quiet hollow dot', () => {
    const passive = activity([{ ...session('antigravity', 'active'), linkSource: 'mcp_read' }]);
    expect(sessionActivityWords(passive)).toEqual({
      tone: 'quiet',
      sentence: 'Referenced by 1 session (read/reported — no task write) · antigravity · 42.1k tok',
    });
    const fresh = tile(passive, false, 'in-progress');
    expect(fresh.container.querySelector('.task-card')).toHaveAttribute('data-agent-active', 'true');
    expect(fresh.container.querySelector('.task-card')).toHaveAttribute('data-agent-glow', 'api-read');
    expect(fresh.container.querySelector('[data-sessions]')).toHaveClass('task-card-map-agent--api-read');
    expect(fresh.container.querySelector('[data-sessions] .task-card-map-agent-dot')).not.toHaveClass('task-card-map-agent-dot--hollow');
    fresh.unmount();

    const expired = activity([{ ...session('antigravity', 'active', 90_000), linkSource: 'mcp_read' }]);
    const rendered = tile(expired, false, 'in-progress');
    expect(rendered.container.querySelector('.task-card')).toHaveAttribute('data-agent-active', 'false');
    expect(rendered.container.querySelector('.task-card')).toHaveAttribute('data-agent-glow', 'none');
    expect(rendered.container.querySelector('[data-sessions]')).toHaveClass('task-card-map-agent--quiet');
    expect(rendered.container.querySelector('[data-sessions] .task-card-map-agent-dot')).toHaveClass('task-card-map-agent-dot--hollow');
  });

  test('unfocused (active elsewhere) sessions show calm quiet Active elsewhere wording and hollow dot without emerald glow', () => {
    const elsewhere = activity([{
      ...session('antigravity', 'active', 200_000),
      linkSource: 'mcp_write',
      isFocusedTask: false,
      lastWriteAt: null,
      lastTaskActivityAt: ago(200_000),
    }]);
    expect(sessionActivityWords(elsewhere)).toEqual({
      tone: 'quiet',
      sentence: 'Active elsewhere (1 session — paused on this Task) · antigravity · 42.1k tok',
    });

    const reviewCard = card({ status: 'review', sessionActivity: elsewhere });
    expect(reviewCard.container.querySelector('.task-session-line')).toBeNull();
    reviewCard.unmount();

    const mapTile = tile(elsewhere, true, 'in-progress');
    expect(mapTile.container.querySelector('.task-card')).toHaveAttribute('data-agent-active', 'false');
    expect(mapTile.container.querySelector('.task-card')).toHaveAttribute('data-agent-glow', 'none');
    expect(mapTile.container.querySelector('[data-sessions]')).toHaveClass('task-card-map-agent--quiet');
    expect(mapTile.container.querySelector('[data-sessions] .task-card-map-agent-dot')).toHaveClass('task-card-map-agent-dot--hollow');
    expect(mapTile.container.querySelector('.task-card-map-agent-name')?.textContent).toContain('Active elsewhere · antigravity');
  });

  test.each([[0, '0'], [950, '950'], [42_100, '42.1k'], [3_200_000, '3.2M']])('%i tokens read %s', (tokens, text) => {
    expect(formatTokenSpend(tokens)).toBe(text);
  });

  test('a product name is rendered as text, never as markup', () => {
    const hostile = activity([session('<img src=x onerror=alert(1)>', 'active')]);
    const { container } = render(<TaskSessionLine activity={hostile} />);
    expect(container.querySelector('img')).toBeNull();
    expect(container.textContent).toContain('<img src=x onerror=alert(1)>');
  });
});

describe('the board card', () => {
  test('In Progress with linked sessions shows the session line, with an icon, in place of the agent-write line', () => {
    const { container } = card({ sessionActivity: TWO_ACTIVE, agentWrite: write });
    expect(container.querySelector('.task-session-line')).toHaveAttribute('data-tone', 'active');
    expect(container.querySelector('.task-session-line-text')?.textContent).toBe('2 active · claude-code, antigravity · 42.1k tok');
    expect(container.querySelector('.task-session-line-icon')).toHaveAttribute('aria-hidden', 'true');
    expect(container.querySelector('.task-agent-write')).toBeNull();
  });

  test('the stale nudge is its own tone, so colour is not the only signal', () => {
    const { container } = card({ sessionActivity: ONE_STALE });
    expect(container.querySelector('.task-session-line')).toHaveAttribute('data-tone', 'attention');
    expect(container.textContent).toContain('0 active (1 stale · 14 min) — nudge/restart');
  });

  test('no linked session: the agent-write line is the fallback', () => {
    const { container } = card({ sessionActivity: NONE, agentWrite: write });
    expect(container.querySelector('.task-session-line')).toBeNull();
    expect(container.querySelector('.task-agent-write')).toHaveAttribute('data-state', 'active');
  });

  test('nothing read: neither line (an unread Task is never "nothing linked")', () => {
    const { container } = card({});
    expect(container.querySelector('.task-session-line')).toBeNull();
    expect(container.querySelector('.task-agent-write')).toBeNull();
  });

  test('Review and Stuck show the line only while a session is active; other statuses never', () => {
    for (const status of ['review', 'stuck']) {
      const live = card({ status, sessionActivity: TWO_ACTIVE });
      expect(live.container.querySelector('.task-session-line')).not.toBeNull();
      live.unmount();
      const quiet = card({ status, sessionActivity: ONE_STALE });
      expect(quiet.container.querySelector('.task-session-line')).toBeNull();
      quiet.unmount();
    }
    const todo = card({ status: 'todo', sessionActivity: TWO_ACTIVE });
    expect(todo.container.querySelector('.task-session-line')).toBeNull();
  });
});

describe('the Map tile', () => {
  test('far zoom: the dot and the count survive when more than one session is active; the words are contracted', () => {
    const { container } = tile(TWO_ACTIVE, false);
    const slot = container.querySelector('[data-sessions]');
    expect(slot).toHaveAttribute('data-state', 'active');
    expect(slot?.querySelector('.task-card-map-agent-dot')).not.toHaveClass('task-card-map-agent-dot--hollow');
    expect(slot?.querySelector('.task-card-map-agent-count')?.textContent).toBe('2');
    expect(slot?.querySelector('.task-card-map-agent-name')).toHaveClass('map-contracted');
  });

  test('one active session: a dot and no count', () => {
    const { container } = tile(activity([session('codex', 'active')]), false);
    expect(container.querySelector('[data-sessions] .task-card-map-agent-dot')).not.toBeNull();
    expect(container.querySelector('.task-card-map-agent-count')).toBeNull();
  });

  test('close zoom: the products and the token spend', () => {
    const { container } = tile(TWO_ACTIVE);
    expect(container.querySelector('.task-card-map-agent-name')?.textContent).toBe('claude-code, antigravity · 42.1k tok');
    expect(container.querySelector('.task-card-map-agent-name')).not.toHaveClass('map-contracted');
  });

  test('close zoom, every session stale: the nudge, with a hollow quiet dot', () => {
    const { container } = tile(activity([session('codex', 'stale', 18 * 60_000)]));
    expect(container.querySelector('.task-card-map-agent-name')?.textContent).toBe('Stale 18 min · needs nudge');
    expect(container.querySelector('[data-sessions]')).toHaveClass('task-card-map-agent--quiet');
    expect(container.querySelector('[data-sessions] .task-card-map-agent-dot')).toHaveClass('task-card-map-agent-dot--hollow');
  });

  test('the opener is named with the session words', () => {
    const { container } = tile(TWO_ACTIVE);
    expect(container.querySelector('.task-card-map-open')?.getAttribute('aria-label'))
      .toContain('2 active · claude-code, antigravity · 42.1k tok');
  });

  test('no linked session: the agent-write slot is the fallback', () => {
    const { container } = tile(NONE, true, 'in-progress', write);
    expect(container.querySelector('[data-sessions]')).toBeNull();
    expect(container.querySelector('.task-card-map-agent')).toHaveAttribute('data-state', 'active');
  });

  test('active-agent glow state tracks live linked sessions and agent-write fallback', () => {
    const liveClose = tile(TWO_ACTIVE, true);
    expect(liveClose.container.querySelector('article')).toHaveAttribute('data-agent-active', 'true');
    liveClose.unmount();

    const liveFar = tile(TWO_ACTIVE, false);
    expect(liveFar.container.querySelector('article')).toHaveAttribute('data-agent-active', 'true');
    liveFar.unmount();

    const activeStuck = tile(TWO_ACTIVE, true, 'stuck');
    expect(activeStuck.container.querySelector('article')).toHaveAttribute('data-agent-active', 'true');
    activeStuck.unmount();

    const verifierReview = tile(
      activity([{ ...session('claude-code', 'active'), agentRole: 'verifier' }]),
      true,
      'review',
    );
    expect(verifierReview.container.querySelector('article')).toHaveAttribute('data-agent-active', 'true');
    expect(verifierReview.container.querySelector('article')).toHaveAttribute('data-agent-glow', 'working');
    verifierReview.unmount();

    const nonVerifierReview = tile(TWO_ACTIVE, true, 'review');
    expect(nonVerifierReview.container.querySelector('article')).toHaveAttribute('data-agent-active', 'true');
    expect(nonVerifierReview.container.querySelector('article')).toHaveAttribute('data-agent-glow', 'api-write');
    nonVerifierReview.unmount();

    const passiveCorrelatedReview = tile(
      activity([{ ...session('antigravity', 'active'), linkSource: 'envelope_correlation', agentRole: null }]),
      true,
      'review',
    );
    expect(passiveCorrelatedReview.container.querySelector('article')).toHaveAttribute('data-agent-active', 'false');
    expect(passiveCorrelatedReview.container.querySelector('article')).toHaveAttribute('data-agent-glow', 'none');
    passiveCorrelatedReview.unmount();

    const activeArchived = tile(TWO_ACTIVE, true, 'archived');
    expect(activeArchived.container.querySelector('article')).toHaveAttribute('data-agent-active', 'false');
    expect(activeArchived.container.querySelector('article')).toHaveAttribute('data-agent-glow', 'none');
    activeArchived.unmount();

    const completedWarm = tile(TWO_ACTIVE, true, 'completed');
    expect(completedWarm.container.querySelector('article')).toHaveAttribute('data-agent-active', 'true');
    expect(completedWarm.container.querySelector('article')).toHaveAttribute('data-agent-glow', 'api-write');
    completedWarm.unmount();

    const olderCompleted = activity([session('claude-code', 'active', 90_000)]);
    const completedQuiet = tile(olderCompleted, true, 'completed');
    expect(completedQuiet.container.querySelector('article')).toHaveAttribute('data-agent-active', 'false');
    expect(completedQuiet.container.querySelector('article')).toHaveAttribute('data-agent-glow', 'none');
    completedQuiet.unmount();

    const recentCompleted = activity([{ ...session('claude-code', 'finished', 20_000), lastWriteAt: ago(20_000) }]);
    const completedTouch = tile(recentCompleted, true, 'completed');
    expect(completedTouch.container.querySelector('article')).toHaveAttribute('data-agent-active', 'true');
    expect(completedTouch.container.querySelector('article')).toHaveAttribute('data-agent-glow', 'api-write');
    completedTouch.unmount();

    const fallback = tile(NONE, true, 'in-progress', write);
    expect(fallback.container.querySelector('article')).toHaveAttribute('data-agent-active', 'true');
    expect(fallback.container.querySelector('article')).toHaveAttribute('data-agent-glow', 'api-write');
    fallback.unmount();

    const staleWithRecentWrite = tile(ONE_STALE, true, 'in-progress', write);
    expect(staleWithRecentWrite.container.querySelector('article')).toHaveAttribute('data-agent-active', 'true');
    expect(staleWithRecentWrite.container.querySelector('article')).toHaveAttribute('data-agent-glow', 'api-write');
    staleWithRecentWrite.unmount();

    const expiredWrite: TaskAgentWrite = { ...write, at: ago(180_000), ageAtRead: 180_000 };
    const stale = tile(ONE_STALE, true, 'in-progress', expiredWrite);
    expect(stale.container.querySelector('article')).toHaveAttribute('data-agent-active', 'false');
    expect(stale.container.querySelector('article')).toHaveAttribute('data-agent-glow', 'none');
    stale.unmount();

    const none = tile(NONE, true, 'in-progress', null);
    expect(none.container.querySelector('article')).toHaveAttribute('data-agent-active', 'false');
  });
});
