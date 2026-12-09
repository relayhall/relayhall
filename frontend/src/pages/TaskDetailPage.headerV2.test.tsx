// @vitest-environment jsdom
import axe from 'axe-core';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';

import { AccessMapLinkProvider } from '../components/accessMap/OpenInAccessMapLink';
import { authenticatedFetch } from '../utils/auth';
import { TaskDetailPage } from './TaskDetailPage';

vi.setConfig({ testTimeout: 30_000 });
vi.mock('../utils/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/auth')>();
  return { ...actual, authenticatedFetch: vi.fn() };
});
const mockFetch = vi.mocked(authenticatedFetch);

const TASK_ID = '8ede2a98-de8f-4cfb-9e74-5891d545d6d9';

const BASE_TASK = {
  id: TASK_ID,
  title: 'Header v2 sticky responsive task title that is deliberately quite long',
  status: 'review',
  priority: 'high',
  autoStart: false,
  ownerPrincipalId: 'p-1',
  assigneePrincipalId: 'p-2',
  shepherdPrincipalId: null,
  verifierPrincipalId: 'p-3',
  createdAt: '2026-12-01T10:00:00.000Z',
  updatedAt: '2026-12-05T10:00:00.000Z',
  subtasks: [],
  tags: [],
  lifecycleAccess: {
    arm: { allowed: true },
    claim: { allowed: false, reason: 'TASK_NOT_ARMED' },
  },
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function wireDefaultMocks() {
  mockFetch.mockImplementation(async (input: string) => {
    const url = String(input);
    if (url.endsWith(`/tasks/${TASK_ID}`)) return jsonResponse({ success: true, task: BASE_TASK });
    if (url.includes('/tasks/activity')) {
      return jsonResponse({
        success: true,
        observedAt: '2026-12-05T10:00:00.000Z',
        staleAfterMs: 540000,
        activity: [{ taskId: TASK_ID, state: 'active', kind: 'heartbeat', receivedAt: '2026-12-05T09:59:00.000Z' }],
      });
    }
    if (url.includes('/tasks/agent-writes')) {
      return jsonResponse({
        success: true,
        observedAt: '2026-12-05T10:00:00.000Z',
        staleAfterMs: 540000,
        writes: [
          {
            taskId: TASK_ID,
            state: 'stale',
            at: '2026-12-05T07:00:00.000Z',
            by: { kind: 'connector', label: 'worker-box' },
          },
        ],
      });
    }
    if (url.includes('/tasks/session-activity')) {
      return jsonResponse({
        success: true,
        observedAt: '2026-12-05T10:00:00.000Z',
        staleAfterMs: 540000,
        activity: [
          {
            taskId: TASK_ID,
            state: 'active',
            activeCount: 1,
            staleCount: 0,
            idleCount: 0,
            finishedCount: 0,
            needsAttention: false,
            totals: {
              wallClockMs: 60000,
              sessionRunMs: 60000,
              allTokens: null,
              allTokensUnknownConvention: null,
              models: [],
              efforts: [],
              cost: [],
            },
            sessions: [{
              sessionRef: 'antigravity-sess-1',
              connectorId: null,
              linkSource: 'mcp_read',
              sourceProduct: 'antigravity',
              state: 'active',
              by: { kind: 'connector', label: 'Antigravity IDE' },
              startedAt: '2026-12-05T09:50:00.000Z',
              lastSeenAt: '2026-12-05T09:58:00.000Z',
              lastWriteAt: null,
              durationMs: 60000,
              models: [],
              efforts: [],
              allTokens: null,
              allTokensUnknownConvention: null,
              cost: [],
            }],
            truncated: false,
          },
        ],
      });
    }
    if (url.includes(`/tasks/${TASK_ID}/context`)) {
      return jsonResponse({ success: true, kind: 'task', operation: 'brief', text: 'Task context preview body' });
    }
    if (url.includes('/principals/me')) {
      return jsonResponse({ success: true, principal: { id: 'p-1', kind: 'human', role: 'owner' }, scopes: ['root', 'principals:read'] });
    }
    if (url.includes('/principals')) return jsonResponse({ success: true, principals: [] });
    if (url.includes('/projects')) return jsonResponse({ success: true, projects: [] });
    if (url.includes('/dependencies')) return jsonResponse({ success: true, dependsOn: [], blockedBy: [] });
    if (url.includes('/timeline')) return jsonResponse({ success: true, events: [] });
    if (url.includes('/reports')) return jsonResponse({ success: true, reports: [] });
    if (url.includes('/native-executions')) return jsonResponse({ success: true, result: { executions: [] } });
    if (url.includes('/native-reviews')) return jsonResponse({ success: true, result: [] });
    if (url.includes('/sessions')) {
      return jsonResponse({
        success: true,
        sessions: [],
        totals: { wallClockMs: 0, sessionRunMs: 0, allTokens: null, allTokensUnknownConvention: null, models: [], efforts: [], cost: [] },
        truncated: false, offset: 0, limit: 50, nextOffset: null,
      });
    }
    if (url.includes('/access-grant') || url.includes('/shares')) {
      return jsonResponse({ success: true, grants: [], shares: [] });
    }
    return jsonResponse({ success: true });
  });
}

// E1418 (card 08e36f18): jsdom lays nothing out, so every width is mocked. The ruler's copies
// ([data-fold-key][data-fold-form]) carry the widths; live controls measure 0; the row's clientWidth is
// the room available. The row then folds exactly as the planner says for those widths.
const RULER_WIDTHS: Record<string, [number, number]> = {
  context: [100, 40], accessMap: [100, 40], share: [100, 40], copyLink: [100, 40], markStuck: [100, 40],
  returnFeedback: [100, 40], rearm: [100, 40], arm: [100, 40], claim: [100, 40], notices: [100, 40], chip: [90, 30],
};
let available = 4000;

function mockLayout() {
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const el = this as HTMLElement;
    const key = el.dataset?.foldKey;
    const form = el.dataset?.foldForm;
    const width = key && form && RULER_WIDTHS[key] ? RULER_WIDTHS[key][form === 'icon' ? 1 : 0] : 0;
    return { x: 0, y: 0, top: 0, left: 0, bottom: 36, right: width, width, height: width ? 36 : 0, toJSON: () => ({}) } as DOMRect;
  });
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(function (this: Element) {
    return this.classList.contains('task-detail-page-header-controls') ? available : 0;
  });
}

function renderTaskAtWidth(width: number) {
  available = width;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <AccessMapLinkProvider allowed={true}>
        <MemoryRouter initialEntries={[`/tasks/${TASK_ID}`]}>
          <Routes>
            <Route path="/tasks/:taskId" element={<TaskDetailPage />} />
          </Routes>
        </MemoryRouter>
      </AccessMapLinkProvider>
    </QueryClientProvider>,
  );
}

function controls() {
  return document.querySelector('.task-detail-page-header-controls') as HTMLElement;
}

function remeasure(width: number) {
  available = width;
  act(() => { window.dispatchEvent(new Event('resize')); });
}

beforeEach(() => {
  mockFetch.mockReset();
  wireDefaultMocks();
  mockLayout();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('TaskDetailPage Header v2 (card 650220f6) with the E1418 fold and chip (card 08e36f18)', () => {
  test('the chip says the work state, hides its details by default and reveals them on hover and click/Escape', async () => {
    const { container } = renderTaskAtWidth(4000);
    await screen.findByRole('heading', { level: 1, name: BASE_TASK.title });

    // Review with no Verifier session writing: "In review" (E1418 section 2, row 7), not a write or a reference
    const trigger = await screen.findByRole('button', { name: /^In review/ });
    expect(trigger).toHaveClass('task-header-activity-trigger');
    expect(trigger).toHaveAttribute('data-work-state', 'in-review');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(document.getElementById('task-header-activity-popover')).toBeNull();

    // Hover opens the popover
    fireEvent.mouseEnter(trigger.closest('.task-header-activity')!);
    const popover = await waitFor(() => {
      const el = document.getElementById('task-header-activity-popover');
      expect(el).not.toBeNull();
      return el!;
    });
    expect(popover).toHaveTextContent(/Waiting for Verifier/);
    // a stale write by someone else is no line, and never "Agent wrote"
    expect(popover).not.toHaveTextContent('Agent wrote');

    // Click pins the popover and Escape closes it and returns focus to the trigger
    const user = userEvent.setup();
    await user.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    await user.keyboard('{Escape}');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).toHaveFocus();
    expect(document.getElementById('task-header-activity-popover')).toBeNull();

    const results = await axe.run(container.querySelector('.task-detail-page-header')!, {
      rules: { 'color-contrast': { enabled: false } },
    });
    expect(results.violations).toEqual([]);
  });

  // Replaces the Header v2 tier test (data-header-tier wide/compact/overflow from fixed widths): the row now
  // folds from measured widths, one step at a time in her order; the assertions read data-header-fold.
  test('folds one step at a time in her order from measured widths: View context, then Open in Access map, then the rest', async () => {
    // Everything fits: level 0, every word shown
    renderTaskAtWidth(4000);
    await screen.findByRole('heading', { level: 1, name: BASE_TASK.title });
    await waitFor(() => expect(controls()).toHaveAttribute('data-header-fold', '0'));
    for (const name of ['View context', 'Open in Access map', 'Share', 'Copy link', 'Return with feedback', 'Mark Stuck', 'Arm', 'Claim Task']) {
      expect(screen.getByRole(name === 'Open in Access map' ? 'link' : 'button', { name })).not.toHaveClass('task-header-btn--icon-only');
    }

    // 990 px of controls in 950: one step, View context loses its word (her first example)
    remeasure(950);
    await waitFor(() => expect(controls()).toHaveAttribute('data-header-fold', '1'));
    expect(controls()).toHaveAttribute('data-header-fold-last', 'context:icon');
    expect(screen.getByRole('button', { name: 'View context' })).toHaveClass('task-header-btn--icon-only');
    expect(screen.getByRole('link', { name: 'Open in Access map' })).not.toHaveClass('task-header-btn--icon-only');

    // 900: two steps, Open in Access map follows (her second example)
    remeasure(900);
    await waitFor(() => expect(controls()).toHaveAttribute('data-header-fold', '2'));
    expect(screen.getByRole('link', { name: 'Open in Access map' })).toHaveClass('task-header-btn--icon-only');
    expect(screen.getByRole('button', { name: 'Share' })).not.toHaveClass('task-header-btn--icon-only');

    // E1463 step 1: all 4 right utilities icon-only, notices keeps label
    remeasure(780);
    await waitFor(() => expect(controls()).toHaveAttribute('data-header-fold', '4'));
    expect(controls()).toHaveAttribute('data-header-fold-last', 'copyLink:icon');
    expect(screen.getByRole('button', { name: '1 notice' })).not.toHaveClass('task-header-btn--icon-only');
    expect(screen.getByRole('button', { name: 'Claim Task' })).not.toHaveClass('task-header-btn--icon-only');

    // E1463 step 2: notices collapses to icon-only while Claim Task, Mark Stuck, Return, Arm keep labels
    remeasure(720);
    await waitFor(() => expect(controls()).toHaveAttribute('data-header-fold', '5'));
    expect(controls()).toHaveAttribute('data-header-fold-last', 'notices:icon');
    expect(screen.getByRole('button', { name: '1 notice' })).toHaveClass('task-header-btn--icon-only');
    for (const name of ['Claim Task', 'Mark Stuck', 'Return with feedback', 'Arm']) {
      expect(screen.getByRole('button', { name })).not.toHaveClass('task-header-btn--icon-only');
    }

    // E1463 step 3: Claim Task collapses to icon-only while Arm, Return with feedback, Mark Stuck keep labels
    remeasure(660);
    await waitFor(() => expect(controls()).toHaveAttribute('data-header-fold', '6'));
    expect(controls()).toHaveAttribute('data-header-fold-last', 'claim:icon');
    expect(screen.getByRole('button', { name: 'Claim Task' })).toHaveClass('task-header-btn--icon-only');
    for (const name of ['Arm', 'Return with feedback', 'Mark Stuck']) {
      expect(screen.getByRole('button', { name })).not.toHaveClass('task-header-btn--icon-only');
    }

    // more room unfolds again (no oscillation, no stuck state)
    remeasure(4000);
    await waitFor(() => expect(controls()).toHaveAttribute('data-header-fold', '0'));
  });

  test('at the last level the never-fold controls stay as icons, the rest live in the More menu, and the menu works', async () => {
    const user = userEvent.setup();
    const { container } = renderTaskAtWidth(100);
    await screen.findByRole('heading', { level: 1, name: BASE_TASK.title });
    await waitFor(() => expect(controls()).toHaveAttribute('data-header-fold-last', 'returnFeedback:menu'));
    // the row never wraps: when even the last level does not fit it scrolls inside itself
    expect(controls()).toHaveClass('task-detail-page-header-controls--scroll');
    // never folded into the menu: Status, Priority, the chip, Notices, Arm, Claim Task, the menu button
    expect(screen.getByRole('combobox', { name: 'Status' }).closest('label')).toHaveClass('task-detail-labeled-control--bare');
    expect(screen.getByRole('combobox', { name: 'Priority' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^In review/ })).toHaveClass('task-header-activity-trigger--dot');
    const notices = screen.getByRole('button', { name: '1 notice' });
    expect(notices).toHaveClass('task-header-btn--icon-only');
    expect(screen.getByRole('button', { name: 'Arm' })).toHaveClass('task-header-btn--icon-only');
    expect(screen.getByRole('button', { name: 'Claim Task' })).toHaveClass('task-header-btn--icon-only');
    expect(screen.getByRole('button', { name: 'Arm' })).toHaveAttribute('data-label-tip');
    for (const name of ['View context', 'Share', 'Copy link', 'Return with feedback', 'Mark Stuck']) {
      expect(screen.queryByRole('button', { name })).toBeNull();
    }
    expect(screen.queryByRole('link', { name: 'Open in Access map' })).toBeNull();

    // the menu holds them in the fold order, then the standing items
    const moreBtn = screen.getByRole('button', { name: 'More Task actions' });
    await user.click(moreBtn);
    const items = screen.getAllByRole('menuitem').map(item => item.textContent);
    expect(items).toEqual(['View context', 'Open in Access map', 'Share', 'Copy link', 'Mark Stuck', 'Return with feedback', 'Archive', 'Delete']);
    expect(screen.getByRole('menuitem', { name: 'Open in Access map' })).toHaveAttribute('href', `/access-map?node=${encodeURIComponent(`task:${TASK_ID}`)}`);
    await user.keyboard('{Escape}');
    expect(moreBtn).toHaveFocus();

    // View context from the menu opens the context panel
    await user.click(moreBtn);
    await user.click(screen.getByRole('menuitem', { name: 'View context' }));
    await waitFor(() => {
      expect(document.querySelector('.element-context-panel')).not.toHaveAttribute('hidden');
    });

    // Return with feedback from the menu opens its form
    await user.click(moreBtn);
    await user.click(screen.getByRole('menuitem', { name: 'Return with feedback' }));
    expect(await screen.findByTestId('task-verifier-return-form')).toBeInTheDocument();

    const results = await axe.run(container.querySelector('.task-detail-page-header')!, {
      rules: { 'color-contrast': { enabled: false } },
    });
    expect(results.violations).toEqual([]);
  });

  test('option A (V-172): on a phone Arm and Claim Task fold into the menu as the last steps, with their names and reasons', async () => {
    const matchMedia = vi.fn((query: string) => ({ matches: query.includes('767'), media: query, addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(), onchange: null, dispatchEvent: vi.fn() }));
    vi.stubGlobal('matchMedia', matchMedia);
    try {
      const user = userEvent.setup();
      renderTaskAtWidth(100);
      await screen.findByRole('heading', { level: 1, name: BASE_TASK.title });
      await waitFor(() => expect(controls()).toHaveAttribute('data-header-fold-last', 'claim:menu'));
      expect(screen.queryByRole('button', { name: 'Arm' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Claim Task' })).toBeNull();
      await user.click(screen.getByRole('button', { name: 'More Task actions' }));
      const items = screen.getAllByRole('menuitem').map(item => item.textContent);
      expect(items).toEqual(['View context', 'Open in Access map', 'Share', 'Copy link', 'Mark Stuck', 'Return with feedback', 'Arm', 'Claim Task', 'Archive', 'Delete']);
      // a refused Claim stays a disabled item that names its reason
      const claim = screen.getByRole('menuitem', { name: 'Claim Task' });
      expect(claim).toBeDisabled();
      expect(claim).toHaveAttribute('aria-describedby', 'task-claim-authority');
      expect(screen.getByRole('menuitem', { name: 'Arm' })).toBeEnabled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test('Copy Task ID is a menu item exactly when the heading button is not displayed (no width constant)', async () => {
    const user = userEvent.setup();
    renderTaskAtWidth(700);
    await screen.findByRole('heading', { level: 1, name: BASE_TASK.title });
    const moreBtn = screen.getByRole('button', { name: 'More Task actions' });
    await user.click(moreBtn);
    expect(screen.queryByRole('menuitem', { name: /Copy Task ID/ })).toBeNull();
    await user.keyboard('{Escape}');

    // the stylesheet hides the heading button (as it does at 767 px and below)
    const heading = document.querySelector('.task-detail-page-header button.task-detail-id') as HTMLElement;
    heading.style.display = 'none';
    remeasure(700);
    await user.click(moreBtn);
    expect(await screen.findByRole('menuitem', { name: `Copy Task ID (${TASK_ID.slice(0, 8)})` })).toBeInTheDocument();
    await user.keyboard('{Escape}');

    heading.style.display = '';
    remeasure(700);
    await user.click(moreBtn);
    expect(screen.queryByRole('menuitem', { name: /Copy Task ID/ })).toBeNull();
  });

  test('the hidden ruler carries no id, no test id and nothing focusable, and the page has no duplicate id (C3)', async () => {
    renderTaskAtWidth(950);
    await screen.findByRole('heading', { level: 1, name: BASE_TASK.title });
    const ruler = controls().querySelector('.task-header-fold-ruler') as HTMLElement;
    expect(ruler).not.toBeNull();
    expect(ruler).toHaveAttribute('aria-hidden', 'true');
    expect(ruler).toHaveAttribute('inert');
    expect(ruler.id).toBe('');
    expect(ruler.querySelectorAll('[id]')).toHaveLength(0);
    expect(ruler.querySelectorAll('[data-testid]')).toHaveLength(0);
    expect(ruler.querySelectorAll('[aria-describedby], [aria-controls], [aria-labelledby], label[for]')).toHaveLength(0);
    expect(ruler.querySelectorAll('a[href], button:not([disabled]), select, input, textarea, [tabindex]:not([tabindex="-1"]), [contenteditable]')).toHaveLength(0);
    // its words are generated by CSS, so no text of the page is doubled
    expect(ruler.textContent).toBe('');
    // every present control has a full and an icon copy
    for (const key of ['context', 'accessMap', 'share', 'copyLink', 'markStuck', 'returnFeedback', 'arm', 'claim', 'notices', 'chip']) {
      expect(ruler.querySelectorAll(`[data-fold-key="${key}"]`)).toHaveLength(2);
    }
    // the ruler is not in the accessibility tree: one Arm, one Claim Task
    expect(screen.getAllByRole('button', { name: 'Arm' })).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: 'Claim Task' })).toHaveLength(1);
    // no duplicate id anywhere in the document, with the chip popover and the menu open
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: /^In review/ }));
    await user.click(screen.getByRole('button', { name: 'More Task actions' }));
    const ids = Array.from(document.querySelectorAll('[id]')).map(el => el.id);
    expect(ids.filter((id, index) => ids.indexOf(id) !== index)).toEqual([]);
  });

  test('the captions sit under the row, not in it, with the ids the controls point at', async () => {
    renderTaskAtWidth(4000);
    await screen.findByRole('heading', { level: 1, name: BASE_TASK.title });
    const reason = document.getElementById('task-claim-authority')!;
    expect(reason).toHaveTextContent('Arm this Task before claiming it.');
    expect(reason.closest('.task-detail-page-header-controls')).toBeNull();
    expect(reason.parentElement).toHaveClass('task-detail-header-captions');
    expect(reason.parentElement!.previousElementSibling).toBe(controls());
    expect(screen.getByRole('button', { name: 'Claim Task' })).toHaveAttribute('aria-describedby', 'task-claim-authority');
  });
});
