// @vitest-environment jsdom
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { render, screen, cleanup, waitFor, act, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';

import { authenticatedFetch } from '../utils/auth';
import { PhasesPage } from './PhasesPage';

vi.mock('../hooks/usePrincipals', () => ({ useMyPrincipal: () => ({ scopes: ['blueprints:write'] }) }));

vi.mock('../utils/auth', () => ({ authenticatedFetch: vi.fn() }));
vi.mock('../hooks/useWebSocket', () => ({
  useWebSocket: () => ({ subscribe: () => () => undefined, connected: false }),
}));

const mockFetch = vi.mocked(authenticatedFetch);

function jsonResponse(body: unknown, ok = true, status = 200) {
  return { ok, status, json: async () => body } as Response;
}

const PHASES = [
  {
    id: 'ph-1', projectId: 'p1', name: 'Substrate', goal: 'Get the substrate into target shape',
    status: 'in-progress', position: 0, revision: 'rev-1',
    createdAt: '2026-08-01T00:00:00Z', updatedAt: '2026-08-01T00:00:00Z',
  },
  {
    id: 'ph-2', projectId: 'p1', name: 'Falsification gate', goal: null,
    status: 'todo', position: 0, revision: 'rev-2',
    createdAt: '2026-08-02T00:00:00Z', updatedAt: '2026-08-02T00:00:00Z',
  },
];

function routeFetch(overrides: Record<string, Response> = {}) {
  mockFetch.mockImplementation(async (url: string) => {
    const path = String(url);
    for (const [suffix, response] of Object.entries(overrides)) {
      if (path.endsWith(suffix)) return response;
    }
    if (path.includes('/projects/p1/phases')) return jsonResponse({ success: true, phases: PHASES });
    if (path.endsWith('/projects/p1')) return jsonResponse({ success: true, project: { id: 'p1', name: 'Fixture' } });
    throw new Error(`unexpected fetch: ${path}`);
  });
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/projects/p1/phases']}>
      <Routes>
        <Route path="/projects/:id/phases" element={<PhasesPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  mockFetch.mockReset();
  Object.assign(navigator, { clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } });
});
afterEach(cleanup);

describe('PhasesPage', () => {
  test('a delayed former Phase read cannot repopulate rows after a later denial', async () => {
    routeFetch(); renderPage();
    await screen.findByText('Substrate');
    let resolveOld!: (value: Response) => void;
    let phaseCalls = 0;
    mockFetch.mockImplementation(async url => {
      if (String(url).includes('/projects/p1/phases')) {
        phaseCalls++;
        if (phaseCalls === 1) return new Promise<Response>(resolve => { resolveOld = resolve; });
        return jsonResponse({ success: false, code: 'RESOURCE_NOT_FOUND' }, false, 404);
      }
      return jsonResponse({ success: true, project: { id: 'p1', name: 'Fixture' } });
    });
    act(() => window.dispatchEvent(new Event('focus')));
    act(() => window.dispatchEvent(new Event('focus')));
    await waitFor(() => expect(phaseCalls).toBe(2));
    await waitFor(() => expect(screen.queryByText('Substrate')).not.toBeInTheDocument());
    await act(async () => { resolveOld(jsonResponse({ success: true, phases: PHASES })); });
    expect(screen.queryByText('Substrate')).not.toBeInTheDocument();
  });

  test('lists a project\'s phases with their goals', async () => {
    routeFetch();
    renderPage();
    expect(await screen.findByText('Substrate')).toBeInTheDocument();
    expect(screen.getByText('Get the substrate into target shape')).toBeInTheDocument();
    // Two phases share position 0: overlapping phases are legal, and the page
    // must render both rather than treating position as a unique key.
    expect(screen.getByText('Falsification gate')).toBeInTheDocument();
    for (const trigger of screen.getAllByRole('button', { name: 'View context' })) {
      expect(trigger.closest('.phases-row-actions')).not.toBeNull();
    }
  });

  test('empty state explains the backlog rather than reading as an error', async () => {
    routeFetch({ '/phases': jsonResponse({ success: true, phases: [] }) });
    renderPage();
    expect(await screen.findByText('This project has no phases yet')).toBeInTheDocument();
  });

  test('the archived toggle asks the server for archived rows', async () => {
    routeFetch();
    renderPage();
    await screen.findByText('Substrate');
    await userEvent.click(screen.getByLabelText(/Show archived/i));
    await waitFor(() => {
      expect(mockFetch.mock.calls.some(([url]) => String(url).includes('includeArchived=true'))).toBe(true);
    });
  });

  test('create sends the phase under the URL project', async () => {
    routeFetch();
    renderPage();
    await screen.findByText('Substrate');
    await userEvent.click(screen.getByRole('button', { name: /New phase/i }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Enforcement' } });
    fireEvent.change(screen.getByLabelText('Phase goal'), { target: { value: 'One predicate, no bypasses' } });
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => {
      const post = mockFetch.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === 'POST');
      expect(post).toBeTruthy();
      const body = JSON.parse(String((post![1] as RequestInit).body));
      expect(body).toMatchObject({ projectId: 'p1', name: 'Enforcement', goal: 'One predicate, no bypasses' });
    });
  });

  test('an emptied goal is sent as null, not as an empty string', async () => {
    routeFetch();
    renderPage();
    await screen.findByText('Substrate');
    await userEvent.click(screen.getAllByRole('button', { name: /Edit/i })[0]);
    await userEvent.clear(screen.getByLabelText('Phase goal'));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => {
      const patch = mockFetch.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === 'PATCH');
      expect(patch).toBeTruthy();
      const body = JSON.parse(String((patch![1] as RequestInit).body));
      expect(body.goal).toBeNull();
      // The revision is the If-Match guard and must ride the update.
      expect(body.revision).toBe('rev-1');
    });
  });

  test('the archive verb carries the phase revision', async () => {
    routeFetch();
    renderPage();
    await screen.findByText('Substrate');
    await userEvent.click(screen.getAllByRole('button', { name: /Archive/i })[0]);
    await waitFor(() => {
      const call = mockFetch.mock.calls.find(([url]) => String(url).endsWith('/phases/ph-1/archive'));
      expect(call).toBeTruthy();
      expect(JSON.parse(String((call![1] as RequestInit).body)).revision).toBe('rev-1');
    });
  });

  test('delete is confirmation-gated and calls DELETE (review da10a59a F2)', async () => {
    routeFetch({ '/phases/ph-1': jsonResponse({ success: true, phase: PHASES[0] }) });
    renderPage();
    await screen.findByText('Substrate');
    await userEvent.click(screen.getAllByRole('button', { name: /Delete/i })[0]);
    // Nothing is sent on the first click: the confirmation is the gate.
    expect(mockFetch.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === 'DELETE')).toBe(false);
    expect(screen.getByText('Delete permanently?')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: /Yes, delete/i }));
    await waitFor(() => {
      const call = mockFetch.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === 'DELETE');
      expect(call).toBeTruthy();
      expect(String(call![0])).toContain('/phases/ph-1');
    });
  });

  test('a 409 PHASE_IN_USE is surfaced and the phase stays in the list', async () => {
    routeFetch({
      '/phases/ph-1': jsonResponse(
        { success: false, code: 'PHASE_IN_USE', message: 'Phase still holds 2 task(s); move or unphase them first, or archive the Phase instead' },
        false, 409,
      ),
    });
    renderPage();
    await screen.findByText('Substrate');
    await userEvent.click(screen.getAllByRole('button', { name: /Delete/i })[0]);
    await userEvent.click(screen.getByRole('button', { name: /Yes, delete/i }));

    expect(await screen.findByText(/still holds 2 task/i)).toBeInTheDocument();
    // The row must survive a refusal: the page may never imply a deletion
    // that did not happen.
    expect(screen.getByText('Substrate')).toBeInTheDocument();
  });

  test('a delete refused for want of phases:admin points at archive instead', async () => {
    routeFetch({
      '/phases/ph-1': jsonResponse({ success: false, error: 'Forbidden' }, false, 403),
    });
    renderPage();
    await screen.findByText('Substrate');
    await userEvent.click(screen.getAllByRole('button', { name: /Delete/i })[0]);
    await userEvent.click(screen.getByRole('button', { name: /Yes, delete/i }));
    expect(await screen.findByText(/requires phases:admin/i)).toBeInTheDocument();
    expect(screen.getByText('Substrate')).toBeInTheDocument();
  });

  test('a brief refused for want of tasks:read says so instead of failing silently', async () => {
    routeFetch({
      '/phases/ph-1/brief': jsonResponse({ success: false, code: 'BRIEF_TASKS_READ_REQUIRED' }, false, 403),
    });
    renderPage();
    await screen.findByText('Substrate');
    await userEvent.click(screen.getAllByRole('button', { name: /Copy brief/i })[0]);
    expect(await screen.findByText(/also requires tasks:read/i)).toBeInTheDocument();
    expect(navigator.clipboard.writeText).not.toHaveBeenCalled();
  });
});

// Card c3853d59 (owner ruling E832): reorder by drag and by keyboard.
describe('PhasesPage reorder', () => {
  const THREE = [
    { ...PHASES[0], position: 0 },
    { ...PHASES[1], position: 1 },
    { id: 'ph-3', projectId: 'p1', name: 'Release', goal: null, status: 'todo', position: 2, revision: 'rev-3',
      createdAt: '2026-08-03T00:00:00Z', updatedAt: '2026-08-03T00:00:00Z' },
  ];
  type Call = { url: string; init?: RequestInit };

  function reorderFetch(canReorder: boolean, answer: (order: string[]) => Response | Promise<Response>) {
    const calls: Call[] = [];
    mockFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      const path = String(url);
      calls.push({ url: path, init });
      if (path.endsWith('/projects/p1/phases/reorder')) {
        return answer(JSON.parse(String(init?.body)).order);
      }
      if (path.includes('/projects/p1/phases')) return jsonResponse({ success: true, phases: THREE, viewer: { canReorder } });
      if (path.endsWith('/projects/p1')) return jsonResponse({ success: true, project: { id: 'p1', name: 'Fixture' } });
      throw new Error(`unexpected fetch: ${path}`);
    });
    return calls;
  }

  const ok = (order: string[]) => jsonResponse({
    success: true, projectId: 'p1', order, moved: order,
    phases: order.map((phaseId, index) => ({ ...THREE.find(phase => phase.id === phaseId)!, position: index })),
  });
  const rowNames = () => Array.from(document.querySelectorAll('li[data-phase-id]'))
    .map(row => row.getAttribute('data-phase-id'));

  test('no reorder control is rendered when the server hint says no', async () => {
    reorderFetch(false, ok);
    renderPage();
    await screen.findByText('Release');
    expect(screen.queryByRole('button', { name: /Move .* up/ })).toBeNull();
    expect(screen.queryByTestId('phases-drag-ph-1')).toBeNull();
  });

  test('the hint is absent on an older answer and nothing is offered', async () => {
    routeFetch();
    renderPage();
    await screen.findByText('Substrate');
    expect(screen.queryByRole('button', { name: /Move .* down/ })).toBeNull();
  });

  test('Move down sends the whole order with a retry key, updates at once and announces the new position', async () => {
    const calls = reorderFetch(true, ok);
    renderPage();
    await screen.findByText('Release');
    expect(screen.getByRole('button', { name: 'Move Substrate up' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Move Release down' })).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Move Substrate down' }));
    expect(rowNames()).toEqual(['ph-2', 'ph-1', 'ph-3']);
    expect(screen.getByTestId('phases-reorder-status')).toHaveTextContent('Moved Substrate to position 2 of 3.');
    const post = calls.find(call => call.url.endsWith('/phases/reorder'))!;
    expect(post.init?.method).toBe('POST');
    expect(JSON.parse(String(post.init?.body))).toEqual({ order: ['ph-2', 'ph-1', 'ph-3'] });
    const key = (post.init?.headers as Record<string, string>)['Idempotency-Key'];
    expect(key.length).toBeGreaterThanOrEqual(16);
    expect(key.length).toBeLessThanOrEqual(128);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Move Substrate down' })).not.toBeDisabled());
  });

  test('a refusal rolls the optimistic order back, says why and announces the restore', async () => {
    reorderFetch(true, () => jsonResponse({ success: false, code: 'PHASE_REORDER_FORBIDDEN', message: 'no' }, false, 403));
    renderPage();
    await screen.findByText('Release');
    await userEvent.click(screen.getByRole('button', { name: 'Move Release up' }));
    expect(await screen.findByText('You may not reorder the phases of this project.')).toBeInTheDocument();
    await waitFor(() => expect(rowNames()).toEqual(['ph-1', 'ph-2', 'ph-3']));
    expect(screen.getByTestId('phases-reorder-status')).toHaveTextContent('Could not move Release. The previous order is restored.');
  });

  test('a mismatch refusal rolls back and reloads the list', async () => {
    const calls = reorderFetch(true, () => jsonResponse({ success: false, code: 'PHASE_ORDER_MISMATCH', message: 'set' }, false, 409));
    renderPage();
    await screen.findByText('Release');
    const listReads = () => calls.filter(call => call.url.includes('/projects/p1/phases') && !call.url.endsWith('/reorder')).length;
    const before = listReads();
    await userEvent.click(screen.getByRole('button', { name: 'Move Substrate down' }));
    expect(await screen.findByText(/changed since this page loaded/)).toBeInTheDocument();
    await waitFor(() => expect(listReads()).toBeGreaterThan(before));
    expect(rowNames()).toEqual(['ph-1', 'ph-2', 'ph-3']);
  });

  test('dragging a row by its handle onto another row sends that order', async () => {
    const calls = reorderFetch(true, ok);
    renderPage();
    await screen.findByText('Release');
    const handle = screen.getByTestId('phases-drag-ph-3');
    const target = document.querySelector('li[data-phase-id="ph-1"]')!;
    const dataTransfer = { setData: vi.fn(), effectAllowed: '', dropEffect: '' };
    fireEvent.dragStart(handle, { dataTransfer });
    fireEvent.dragOver(target, { dataTransfer });
    expect(target.className).toContain('phases-row-drop-target');
    fireEvent.drop(target, { dataTransfer });
    await waitFor(() => expect(calls.some(call => call.url.endsWith('/phases/reorder'))).toBe(true));
    const post = calls.find(call => call.url.endsWith('/phases/reorder'))!;
    expect(JSON.parse(String(post.init?.body))).toEqual({ order: ['ph-3', 'ph-1', 'ph-2'] });
    expect(rowNames()).toEqual(['ph-3', 'ph-1', 'ph-2']);
    expect(screen.getByTestId('phases-reorder-status')).toHaveTextContent('Moved Release to position 1 of 3.');
  });

  // Review B1: the move buttons are disabled while the request runs, so focus
  // must land on the moved Phase's control AFTER it settles, or a keyboard
  // user is dropped to the top of the page after every step.
  const button = (name: string) => screen.getByRole('button', { name });
  // Browsers run the focus fixup rule when the focused control becomes
  // disabled: focus drops to <body> (what the review measured in Chrome).
  // jsdom keeps focus on a disabled button (and its blur() refuses a disabled
  // element), so this block emulates the rule through jsdom's own removal
  // fixup: focus a throwaway control and remove it, leaving focus on body.
  // Without it a test could not tell a restored focus from one never lost.
  let focusFixup: MutationObserver | null = null;
  beforeEach(() => {
    focusFixup = new MutationObserver(() => {
      const active = document.activeElement as HTMLButtonElement | null;
      if (!active || active === document.body || !active.disabled) return;
      const sink = document.createElement('button');
      document.body.appendChild(sink);
      sink.focus();
      sink.remove();
    });
    focusFixup.observe(document.body, { attributes: true, attributeFilter: ['disabled'], subtree: true });
  });
  afterEach(() => { focusFixup?.disconnect(); focusFixup = null; });

  test('after Move down by keyboard, focus is back on the same control and a second Enter moves again', async () => {
    let release: () => void = () => undefined;
    let held: Promise<void> = new Promise<void>(resolve => { release = resolve; });
    const calls = reorderFetch(true, async order => { await held; return ok(order); });
    renderPage();
    await screen.findByText('Release');
    button('Move Substrate down').focus();
    await userEvent.keyboard('{Enter}');
    // In flight: every move button is disabled and focus has fallen to body.
    await waitFor(() => expect(button('Move Substrate down')).toBeDisabled());
    await waitFor(() => expect(document.activeElement).toBe(document.body));
    held = Promise.resolve();
    await act(async () => { release(); });
    await waitFor(() => expect(document.activeElement).toBe(button('Move Substrate down')));
    expect(button('Move Substrate down')).not.toBeDisabled();
    expect(rowNames()).toEqual(['ph-2', 'ph-1', 'ph-3']);
    // The second Enter acts on the focused control: Substrate reaches the
    // last position, where Move down is disabled, so Move up takes focus.
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(rowNames()).toEqual(['ph-2', 'ph-3', 'ph-1']));
    await waitFor(() => expect(document.activeElement).toBe(button('Move Substrate up')));
    expect(button('Move Substrate down')).toBeDisabled();
    expect(calls.filter(call => call.url.endsWith('/phases/reorder'))).toHaveLength(2);
  });

  test('a move to the first position puts focus on the other direction\'s button', async () => {
    reorderFetch(true, ok);
    renderPage();
    await screen.findByText('Release');
    button('Move Falsification gate up').focus();
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(rowNames()).toEqual(['ph-2', 'ph-1', 'ph-3']));
    await waitFor(() => expect(document.activeElement).toBe(button('Move Falsification gate down')));
    expect(button('Move Falsification gate up')).toBeDisabled();
  });

  test('a held Connector (423) rolls the order back without a reload and focus returns to the control pressed', async () => {
    // The answer is held back so the in-flight state is observable: the
    // buttons are disabled and (as in a browser) focus has left them.
    let release: () => void = () => undefined;
    const held = new Promise<void>(resolve => { release = resolve; });
    const calls = reorderFetch(true, async () => {
      await held;
      return jsonResponse({ success: false, code: 'USAGE_HOLD', message: 'This connector is on hold.' }, false, 423);
    });
    renderPage();
    await screen.findByText('Release');
    const listReads = () => calls.filter(call => call.url.includes('/projects/p1/phases') && !call.url.endsWith('/reorder')).length;
    const before = listReads();
    button('Move Release up').focus();
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(button('Move Release down')).toBeDisabled());
    await waitFor(() => expect(document.activeElement).toBe(document.body));
    await act(async () => { release(); });
    expect(await screen.findByText('This connector is on hold.')).toBeInTheDocument();
    await waitFor(() => expect(rowNames()).toEqual(['ph-1', 'ph-2', 'ph-3']));
    expect(listReads()).toBe(before);
    expect(screen.getByTestId('phases-reorder-status')).toHaveTextContent('Could not move Release. The previous order is restored.');
    await waitFor(() => expect(document.activeElement).toBe(button('Move Release up')));
    expect(button('Move Release up')).not.toBeDisabled();
  });

  test('a refusal that reloads the list restores focus after the reload, on the Phase link when the controls are withdrawn', async () => {
    let refused = false;
    mockFetch.mockImplementation(async (url: string) => {
      const path = String(url);
      if (path.endsWith('/projects/p1/phases/reorder')) {
        refused = true;
        return jsonResponse({ success: false, code: 'PHASE_REORDER_FORBIDDEN', message: 'no' }, false, 403);
      }
      if (path.includes('/projects/p1/phases')) return jsonResponse({ success: true, phases: THREE, viewer: { canReorder: !refused } });
      if (path.endsWith('/projects/p1')) return jsonResponse({ success: true, project: { id: 'p1', name: 'Fixture' } });
      throw new Error(`unexpected fetch: ${path}`);
    });
    renderPage();
    await screen.findByText('Release');
    button('Move Substrate down').focus();
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Move Substrate down' })).toBeNull());
    expect(rowNames()).toEqual(['ph-1', 'ph-2', 'ph-3']);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('link', { name: 'Substrate' })));
  });

  test('a mismatch refusal reloads and focus lands on the moved Phase\'s control after the reload', async () => {
    reorderFetch(true, () => jsonResponse({ success: false, code: 'PHASE_ORDER_MISMATCH', message: 'set' }, false, 409));
    renderPage();
    await screen.findByText('Release');
    button('Move Substrate down').focus();
    await userEvent.keyboard('{Enter}');
    expect(await screen.findByText(/changed since this page loaded/)).toBeInTheDocument();
    await waitFor(() => expect(document.activeElement).toBe(button('Move Substrate down')));
    expect(rowNames()).toEqual(['ph-1', 'ph-2', 'ph-3']);
  });

  test('while "Show archived" is on the reorder controls are withdrawn', async () => {
    reorderFetch(true, ok);
    renderPage();
    await screen.findByText('Release');
    expect(screen.getByRole('button', { name: 'Move Substrate down' })).toBeInTheDocument();
    await userEvent.click(screen.getByLabelText('Show archived'));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Move Substrate down' })).toBeNull());
  });
});
