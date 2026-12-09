// @vitest-environment jsdom
//
// RH-UI.12 (A2) — bulk archive-completed of the filtered scope + unarchive to
// the prior state (design 986be411 §4, E3/E5; resolves 7092b73d). Pins, on
// the production TasksPage:
//   - the id set comes from the server-side IDs-only scope read with the
//     current filters — never the loaded column window;
//   - the accessible confirm dialog (focus lands inside, count in the title,
//     Escape cancels) replaces the native confirm();
//   - client batching above the server cap, per-Task failures surfaced
//     honestly;
//   - unarchive goes through POST /tasks/:id/unarchive and announces the
//     server-derived target.

import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { authenticatedFetch } from '../utils/auth';
import { TasksPage } from './TasksPage';

// A CPU-heavy file (machinery 9b761f09): whole-page renders, the map plane's layout or an
// axe walk, with no clock in them. On a loaded runner every test here slows by the same
// factor and outgrows vitest's 5 s default without being stuck. The budget is per file
// and bounded: a real hang still fails at 30 s (src/testTimeBudgetCensus.test.ts).
vi.setConfig({ testTimeout: 30_000 });

const toastSuccess = vi.fn();
const toastWarning = vi.fn();

vi.mock('../utils/auth', () => ({ authenticatedFetch: vi.fn() }));
vi.mock('../hooks/useWebSocket', () => ({
  useWebSocket: () => ({ subscribe: vi.fn(() => vi.fn()) }),
}));
vi.mock('../hooks/useToast', () => ({
  useToast: () => ({ toasts: [], success: toastSuccess, warning: toastWarning }),
}));
vi.mock('../hooks/usePrincipals', () => ({
  usePrincipals: () => ({ byId: new Map(), principals: [] }),
  useMyPrincipal: () => ({ me: null }),
}));
vi.mock('../components/tasks/TaskColumn', () => ({
  TaskColumn: ({ status, onRestoreArchived }: { status: string; onRestoreArchived?: (id: string) => void }) => (
    <section data-status={status}>
      {status === 'archived' && onRestoreArchived && (
        <button onClick={() => onRestoreArchived('11111111-1111-4111-8111-111111111111')}>Unarchive</button>
      )}
    </section>
  ),
}));
vi.mock('../components/Toast', () => ({ TOAST_UNTIL_CLOSED: Number.POSITIVE_INFINITY, ToastContainer: () => null }));

const ALL_STATUSES = ['ideas', 'todo', 'in-progress', 'review', 'stuck', 'completed', 'archived'];
const createBoardColumns = () => Object.fromEntries(
  ALL_STATUSES.map(status => [status, { items: [] as unknown[], total: 0, offset: 0, limit: 6, hasMore: false }]),
);
let boardColumns = createBoardColumns();
let scopeIds: string[] = [];
const bulkCalls: Array<{ taskIds: string[] }> = [];
// Card 2bc7b303 (E960 item 3): the retry key each bulk call carried, in call order.
const bulkKeys: Array<string | undefined> = [];
let bulkResponder: (body: { taskIds: string[] }) => { status: number; payload: unknown } = body => ({
  status: 200,
  payload: {
    success: true,
    results: body.taskIds.map(id => ({ id, archived: true, code: 'ARCHIVED' })),
    archivedCount: body.taskIds.length,
    failedCount: 0,
  },
});
let unarchiveResponder: () => { status: number; payload: unknown } = () => ({
  status: 200,
  payload: { success: true, task: { id: 'x' }, restoredTo: 'in-progress', derivedFrom: 'history' },
});

const flushRequests = async () => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
};

// Card 861605b5 (owner E1434): the outcome is a toast with follow-up actions,
// never a standing results panel. The toast hook is mocked, so a test reaches
// an action through the arguments the page handed it.
const DETAILS = [expect.objectContaining({ label: 'Details' })];
const SUCCESS_ACTIONS = [expect.objectContaining({ label: 'Show archived' }), expect.objectContaining({ label: 'View in Timeline' })];
const toastAction = (mock: typeof toastWarning, label: string, call = 0) => {
  const actions = mock.mock.calls[call]?.[2] as Array<{ label: string; onClick: () => void }> | undefined;
  const action = actions?.find(entry => entry.label === label);
  expect(action, `toast action ${label}`).toBeDefined();
  return action!;
};
const openDetails = async (call = 0) => {
  await act(async () => { toastAction(toastWarning, 'Details', call).onClick(); });
  return screen.getByRole('dialog');
};

const renderTasksPage = async (initialEntry = '/tasks') => {
  render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <Routes>
        <Route path="/tasks" element={<TasksPage />} />
        <Route path="/action-center" element={<p data-testid="action-center-landed">Action Center</p>} />
      </Routes>
    </MemoryRouter>,
  );
  await flushRequests();
};

beforeEach(() => {
  localStorage.clear();
  boardColumns = createBoardColumns();
  scopeIds = [];
  bulkCalls.length = 0;
  bulkKeys.length = 0;
  toastSuccess.mockReset();
  toastWarning.mockReset();
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
  vi.mocked(authenticatedFetch).mockImplementation(async (input, init) => {
    const url = String(input);
    if (url.includes('/tasks/filter-options')) {
      return new Response(JSON.stringify({ success: true, tags: [], projects: [] }));
    }
    if (url.includes('/tasks/board?')) {
      return new Response(JSON.stringify({ success: true, columns: boardColumns }));
    }
    if (url.endsWith('/phases')) {
      return new Response(JSON.stringify({ success: true, phases: [] }));
    }
    if (url.includes('/tasks/ids?')) {
      return new Response(JSON.stringify({ success: true, ids: scopeIds, total: scopeIds.length }));
    }
    if (url.endsWith('/tasks/bulk-archive')) {
      const body = JSON.parse(String(init?.body)) as { taskIds: string[] };
      bulkCalls.push(body);
      bulkKeys.push((init?.headers as Record<string, string> | undefined)?.['Idempotency-Key']);
      const { status, payload } = bulkResponder(body);
      return new Response(JSON.stringify(payload), { status });
    }
    if (url.includes('/unarchive')) {
      const { status, payload } = unarchiveResponder();
      return new Response(JSON.stringify(payload), { status });
    }
    throw new Error(`Unexpected request: ${url}`);
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const uuid = (index: number) => {
  const hex = index.toString(16).padStart(8, '0');
  return `${hex}-0000-4000-8000-000000000000`;
};

describe('bulk archive-completed of the filtered scope (E3)', () => {
  test('reads the server-side id scope with the current filters and confirms with the server total', async () => {
    scopeIds = [uuid(1), uuid(2), uuid(3)];
    boardColumns.completed.total = 3;
    await renderTasksPage('/tasks?q=probe&projects=RelayHall');

    fireEvent.click(screen.getByRole('button', { name: 'Archive completed' }));
    await flushRequests();

    const idsRequest = vi.mocked(authenticatedFetch).mock.calls
      .map(([input]) => String(input))
      .find(url => url.includes('/tasks/ids?'));
    expect(idsRequest).toBeDefined();
    const idsQuery = new URL(idsRequest!, 'https://relayhall.local').searchParams;
    expect(idsQuery.get('statuses')).toBe('completed');
    expect(idsQuery.get('q')).toBe('probe');
    expect(idsQuery.get('projects')).toBe('RelayHall');

    const dialog = screen.getByRole('dialog', { name: 'Archive 3 completed tasks?' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    // Focus lands inside the dialog (§9 focus trap).
    expect(dialog.contains(document.activeElement)).toBe(true);
    // The scope summary names the active filters.
    expect(dialog.textContent).toContain('RelayHall');

    fireEvent.click(screen.getByRole('button', { name: 'Archive 3' }));
    await flushRequests();
    expect(bulkCalls).toHaveLength(1);
    expect(bulkCalls[0].taskIds).toEqual(scopeIds);
    expect(toastSuccess).toHaveBeenCalledWith('Archived 3 completed tasks', 8000, SUCCESS_ACTIONS);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  test('batches above the server cap and surfaces per-Task failures honestly', async () => {
    scopeIds = Array.from({ length: 450 }, (_, index) => uuid(index + 1));
    boardColumns.completed.total = 450;
    bulkResponder = body => ({
      status: 200,
      payload: {
        success: true,
        results: body.taskIds.map((id, index) => index === 0 && bulkCalls.length === 1
          ? { id, archived: false, code: 'NOT_COMPLETED', error: 'Task is stuck, not completed' }
          : { id, archived: true, code: 'ARCHIVED' }),
        archivedCount: 0,
        failedCount: 0,
      },
    });
    await renderTasksPage();

    fireEvent.click(screen.getByRole('button', { name: 'Archive completed' }));
    await flushRequests();
    fireEvent.click(screen.getByRole('button', { name: 'Archive 450' }));
    await flushRequests();
    await flushRequests();

    // Client batch is 50 (under the server cap of 200) after the live-QA
    // proxy-abort finding — 450 ids make nine batches.
    expect(bulkCalls).toHaveLength(9);
    expect(bulkCalls.every(call => call.taskIds.length <= 50)).toBe(true);
    expect(bulkCalls.reduce((sum, call) => sum + call.taskIds.length, 0)).toBe(450);
    expect(toastSuccess).toHaveBeenCalledWith('Archived 449 completed tasks', 8000, SUCCESS_ACTIONS);
    expect(toastWarning).toHaveBeenCalledWith('1 task was not archived (Task is no longer completed: 1).', Infinity, DETAILS);
  });

  test('an empty scope warns instead of opening the dialog', async () => {
    scopeIds = [];
    await renderTasksPage();
    fireEvent.click(screen.getByRole('button', { name: 'Archive completed' }));
    await flushRequests();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(toastWarning).toHaveBeenCalledWith('No completed tasks to archive in the current view');
  });

  test('Escape cancels the dialog without archiving', async () => {
    scopeIds = [uuid(1)];
    await renderTasksPage();
    fireEvent.click(screen.getByRole('button', { name: 'Archive completed' }));
    await flushRequests();
    const dialog = screen.getByRole('dialog');
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await flushRequests();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(bulkCalls).toHaveLength(0);
  });
});

describe('unarchive to the prior state (E5, resolves 7092b73d)', () => {
  test('the archived-column action calls the unarchive endpoint and announces the derived target', async () => {
    await renderTasksPage('/tasks?archived=true');

    fireEvent.click(screen.getByRole('button', { name: 'Unarchive' }));
    await flushRequests();

    const unarchiveRequest = vi.mocked(authenticatedFetch).mock.calls
      .map(([input]) => String(input))
      .find(url => url.includes('/unarchive'));
    expect(unarchiveRequest).toContain('/tasks/11111111-1111-4111-8111-111111111111/unarchive');
    expect(toastSuccess).toHaveBeenCalledWith('Unarchived to In Progress');
  });

  test('a server refusal is surfaced, never swallowed', async () => {
    unarchiveResponder = () => ({ status: 409, payload: { success: false, error: 'Task is not archived: x' } });
    await renderTasksPage('/tasks?archived=true');
    fireEvent.click(screen.getByRole('button', { name: 'Unarchive' }));
    await flushRequests();
    expect(toastWarning).toHaveBeenCalledWith('Task is not archived: x');
    unarchiveResponder = () => ({
      status: 200,
      payload: { success: true, task: { id: 'x' }, restoredTo: 'in-progress', derivedFrom: 'history' },
    });
  });
});

test('owner sees refusal reference and no successful archive count', async () => {
 scopeIds=[uuid(1)];
 bulkResponder=body=>({status:200,payload:{success:true,results:body.taskIds.map(id=>({id,archived:false,code:'FORBIDDEN',error:'SECRET',errorId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'})),archivedCount:0,failedCount:1}});
 await renderTasksPage(); fireEvent.click(screen.getByRole('button',{name:'Archive completed'})); await flushRequests();fireEvent.click(screen.getByRole('button',{name:'Archive 1'}));await flushRequests();
 expect(toastSuccess).not.toHaveBeenCalled();expect(toastWarning).toHaveBeenCalledWith('1 task was not archived (Lifecycle authority does not permit archival: 1).',Infinity, DETAILS);
});

const diagnosticUuid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const diagnosticCases = [
  ['object', {toString: null}, ''],
  ['array', [diagnosticUuid], ''],
  ['missing', undefined, ''],
  ['invalid', 'SECRET', ''],
  ['valid', diagnosticUuid, ' (reference: '+diagnosticUuid+')'],
] as const;
test.each(diagnosticCases)('request failure with %s diagnostic keeps warning and refresh', async (_label, errorId, reference) => {
  scopeIds = [uuid(1)];
  bulkResponder = () => ({status: 500, payload: {success: false, code: 'BULK_ARCHIVE_FAILED', errorId, error: 'SECRET'}});
  await renderTasksPage();
  const boardReads = () => vi.mocked(authenticatedFetch).mock.calls.filter(([input]) => String(input).includes('/tasks/board?')).length;
  const before = boardReads();
  fireEvent.click(screen.getByRole('button', {name: 'Archive completed'})); await flushRequests();
  fireEvent.click(screen.getByRole('button', {name: 'Archive 1'})); await flushRequests(); await flushRequests();
  expect(toastSuccess).not.toHaveBeenCalled();
  expect(toastWarning).toHaveBeenCalledWith('1 task outcome is unconfirmed (Bulk archive failed: 1).', Infinity, DETAILS);
  // No standing results panel (E1434): nothing is open until Details is chosen.
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.queryByText(uuid(1))).toBeNull();
  expect(document.body.textContent).not.toContain('SECRET');
  expect(boardReads()).toBeGreaterThan(before);
  expect(document.querySelector('section[data-status="archived"]')).toBeNull();
  const dialog = await openDetails();
  if (reference) expect(screen.getByText(diagnosticUuid)).toBeInTheDocument();
  expect(dialog.textContent).not.toContain('SECRET');
});
test.each(diagnosticCases)('per-item failure with %s diagnostic keeps warning and refresh', async (_label, errorId, reference) => {
  scopeIds = [uuid(1)];
  bulkResponder = body => ({status: 200, payload: {success: true, results: body.taskIds.map(id => ({id, archived: false, code: 'FORBIDDEN', errorId, error: 'SECRET'})), archivedCount: 99, failedCount: 0}});
  await renderTasksPage();
  const boardReads = () => vi.mocked(authenticatedFetch).mock.calls.filter(([input]) => String(input).includes('/tasks/board?')).length;
  const before = boardReads();
  fireEvent.click(screen.getByRole('button', {name: 'Archive completed'})); await flushRequests();
  fireEvent.click(screen.getByRole('button', {name: 'Archive 1'})); await flushRequests(); await flushRequests();
  expect(toastSuccess).not.toHaveBeenCalled();
  expect(toastWarning).toHaveBeenCalledWith('1 task was not archived (Lifecycle authority does not permit archival: 1).', Infinity, DETAILS);
  // No standing results panel (E1434): nothing is open until Details is chosen.
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.queryByText(uuid(1))).toBeNull();
  expect(document.body.textContent).not.toContain('SECRET');
  expect(boardReads()).toBeGreaterThan(before);
  expect(document.querySelector('section[data-status="archived"]')).toBeNull();
  const dialog = await openDetails();
  if (reference) expect(screen.getByText(diagnosticUuid)).toBeInTheDocument();
  expect(dialog.textContent).not.toContain('SECRET');
});

test('eight denials retain every task and reference, concise toast and complete copy', async () => {
 scopeIds = Array.from({length: 8}, (_, i) => uuid(i + 1));
 const refs = scopeIds.map((_, i) => `aaaaaaaa-aaaa-4aaa-8aaa-${String(i).padStart(12, '0')}`);
 bulkResponder = body => ({status: 200, payload: {success: true, results: body.taskIds.map((id, i) => ({id, archived: false, code: 'NOT_COMPLETED', errorId: refs[i], error: 'SECRET'}))}});
 const writeText = vi.fn().mockResolvedValue(undefined);
 Object.defineProperty(navigator, 'clipboard', {configurable: true, value: {writeText}});
 await renderTasksPage();
 fireEvent.click(screen.getByRole('button', {name: 'Archive completed'})); await flushRequests();
 fireEvent.click(screen.getByRole('button', {name: 'Archive 8'})); await flushRequests();
 expect(toastWarning).toHaveBeenCalledWith('8 tasks were not archived (Task is no longer completed: 8).', Infinity, DETAILS);
 expect(toastSuccess).not.toHaveBeenCalled();
 await openDetails();
 // Every Task is named and linked (by a short id here: the board window held none of them).
 for (const id of scopeIds) expect(screen.getByRole('link', {name: `Task ${id.slice(0, 8)}`})).toHaveAttribute('href', `/tasks/${id}`);
 for (const ref of refs) expect(screen.getByText(ref)).toBeInTheDocument();
 expect(screen.getAllByText(/Task is no longer completed/)).toHaveLength(8);
 fireEvent.click(screen.getByRole('button', {name: 'Copy details'})); await flushRequests();
 expect(writeText.mock.calls[0][0].split('\n')).toHaveLength(8);
 for (const id of [...scopeIds, ...refs]) expect(writeText.mock.calls[0][0]).toContain(id);
 expect(screen.getByText('Details copied')).toBeInTheDocument();
 expect(document.body.textContent).not.toContain('SECRET');
});
test('copy denial is honest and leaves complete details available', async () => {
 scopeIds = [uuid(1)];
 bulkResponder = body => ({status: 200, payload: {success: true, results: body.taskIds.map(id => ({id, archived: false, code: 'FORBIDDEN'}))}});
 Object.defineProperty(navigator, 'clipboard', {configurable: true, value: {writeText: vi.fn().mockRejectedValue(new Error('SECRET'))}});
 await renderTasksPage(); fireEvent.click(screen.getByRole('button', {name: 'Archive completed'})); await flushRequests();
 fireEvent.click(screen.getByRole('button', {name: 'Archive 1'})); await flushRequests();
 await openDetails();
 fireEvent.click(screen.getByRole('button', {name: 'Copy details'})); await flushRequests();
 expect(screen.getByText('Could not copy the details. Select and copy them above.')).toBeInTheDocument();
 expect(screen.getByRole('link', {name: `Task ${uuid(1).slice(0, 8)}`})).toBeInTheDocument();
 expect(document.body.textContent).not.toContain('SECRET');
});
test.each([{results: []}, {results: [{id: uuid(1), archived: true}, {id: uuid(1), archived: true}]}])('missing or duplicate response outcome remains unconfirmed', async ({results}) => {
 scopeIds = [uuid(1)];
 bulkResponder = () => ({status: 200, payload: {success: true, results}});
 await renderTasksPage(); fireEvent.click(screen.getByRole('button', {name: 'Archive completed'})); await flushRequests();
 fireEvent.click(screen.getByRole('button', {name: 'Archive 1'})); await flushRequests();
 expect(toastSuccess).not.toHaveBeenCalled();
 await openDetails();
 expect(screen.getByText(/Outcome not confirmed/)).toBeInTheDocument();
});
test('top-level failure after possible partial writes never claims all tasks denied', async () => {
 scopeIds = [uuid(1), uuid(2)];
 bulkResponder = () => ({status: 500, payload: {success: false, code: 'BULK_ARCHIVE_FAILED'}});
 await renderTasksPage(); fireEvent.click(screen.getByRole('button', {name: 'Archive completed'})); await flushRequests();
 fireEvent.click(screen.getByRole('button', {name: 'Archive 2'})); await flushRequests();
 expect(toastWarning).toHaveBeenCalledWith('2 task outcomes are unconfirmed (Bulk archive failed: 2).', Infinity, DETAILS);
 await openDetails();
 expect(screen.getAllByText(/Outcome not confirmed/)).toHaveLength(2);
 expect(toastSuccess).not.toHaveBeenCalled();
});
test('duplicate returned diagnostics stay complete while outcome stays unconfirmed', async () => {
 scopeIds = [uuid(1)];
 const refs = ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'];
 bulkResponder = () => ({status: 200, payload: {success: true, results: refs.map(errorId => ({id: uuid(1), archived: false, code: 'FORBIDDEN', errorId}))}});
 const writeText = vi.fn().mockResolvedValue(undefined); Object.defineProperty(navigator, 'clipboard', {configurable: true, value: {writeText}});
 await renderTasksPage(); fireEvent.click(screen.getByRole('button', {name: 'Archive completed'})); await flushRequests();
 fireEvent.click(screen.getByRole('button', {name: 'Archive 1'})); await flushRequests();
 await openDetails();
 expect(screen.getByText(/Outcome not confirmed/)).toBeInTheDocument();
 for (const ref of refs) expect(screen.getByText(ref)).toBeInTheDocument();
 fireEvent.click(screen.getByRole('button', {name: 'Copy details'})); await flushRequests();
 for (const ref of refs) expect(writeText.mock.calls[0][0]).toContain(ref);
});

describe('keyed bulk archive retry and read-back (card 2bc7b303, E960 item 3)', () => {
  // bulkResponder is file state: start every case here from a clean archive.
  beforeEach(() => {
    bulkResponder = body => ({ status: 200, payload: { success: true, results: body.taskIds.map(id => ({ id, archived: true, code: 'ARCHIVED' })) } });
  });
  const openAndConfirm = async (count: number) => {
    await renderTasksPage();
    fireEvent.click(screen.getByRole('button', { name: 'Archive completed' }));
    await flushRequests();
    fireEvent.click(screen.getByRole('button', { name: `Archive ${count}` }));
    // A same-key retry adds a round trip to the batch, so settle a few more ticks.
    for (let tick = 0; tick < 4; tick += 1) await flushRequests();
  };

  test('every batch carries its own retry key', async () => {
    scopeIds = Array.from({ length: 60 }, (_, index) => uuid(index + 1));
    await openAndConfirm(60);
    expect(bulkCalls).toHaveLength(2);
    expect(bulkKeys.every(key => typeof key === 'string' && key.length >= 16 && key.length <= 128)).toBe(true);
    expect(new Set(bulkKeys).size).toBe(2);
  });

  test('a batch with a passing per-Task failure is sent once more with the SAME key', async () => {
    scopeIds = [uuid(1), uuid(2)];
    bulkResponder = body => ({
      status: 200,
      payload: {
        success: true,
        results: body.taskIds.map((id, index) => bulkCalls.length === 1 && index === 1
          ? { id, archived: false, code: 'ERROR', errorId: uuid(9) }
          : { id, archived: true, code: 'ARCHIVED', ...(bulkCalls.length === 2 && index === 0 ? { carried: true } : {}) }),
      },
    });
    await openAndConfirm(2);
    expect(bulkCalls).toHaveLength(2);
    expect(bulkCalls[1].taskIds).toEqual(bulkCalls[0].taskIds);
    expect(bulkKeys[1]).toBe(bulkKeys[0]);
    expect(toastSuccess).toHaveBeenCalledWith('Archived 2 completed tasks', 8000, SUCCESS_ACTIONS);
    expect(toastWarning).not.toHaveBeenCalled();
  });

  test('a lasting refusal is not retried', async () => {
    scopeIds = [uuid(1)];
    bulkResponder = body => ({ status: 200, payload: { success: true, results: body.taskIds.map(id => ({ id, archived: false, code: 'FORBIDDEN' })) } });
    await openAndConfirm(1);
    expect(bulkCalls).toHaveLength(1);
  });

  test('a call that did not answer is sent once more with the same key', async () => {
    scopeIds = [uuid(1)];
    const keys: Array<string | undefined> = [];
    const passThrough = vi.mocked(authenticatedFetch).getMockImplementation()!;
    vi.mocked(authenticatedFetch).mockImplementation(async (input, init) => {
      if (String(input).endsWith('/tasks/bulk-archive')) {
        keys.push((init?.headers as Record<string, string>)['Idempotency-Key']);
        if (keys.length === 1) throw new TypeError('network down');
      }
      return passThrough(input, init);
    });
    await openAndConfirm(1);
    expect(keys).toHaveLength(2);
    expect(keys[1]).toBe(keys[0]);
    expect(toastSuccess).toHaveBeenCalledWith('Archived 1 completed task', 8000, SUCCESS_ACTIONS);
  });

  test('the read-back drift is shown with the archive results', async () => {
    scopeIds = [uuid(1)];
    bulkResponder = body => ({
      status: 200,
      payload: {
        success: true,
        results: body.taskIds.map(id => ({ id, archived: true, code: 'ARCHIVED' })),
        readBack: { checked: 1, clean: false, drift: [{ id: uuid(1), field: 'status', expected: 'archived', actual: 'todo' }] },
      },
    });
    await openAndConfirm(1);
    expect(toastWarning).toHaveBeenCalledWith('The read-back found 1 difference between the answer and the board.', Infinity, DETAILS);
    await openDetails();
    const list = screen.getByRole('list', { name: 'Read-back differences' });
    expect(list.textContent).toBe(`${uuid(1)} status: expected archived, found todo`);
  });
});

test('completing bulk archive leaves showArchived false while manual toggle still reveals archived tasks', async () => {
  scopeIds = [uuid(1), uuid(2)];
  await renderTasksPage();
  expect(document.querySelector('section[data-status="archived"]')).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: 'Archive completed' }));
  await flushRequests();
  fireEvent.click(screen.getByRole('button', { name: 'Archive 2' }));
  await flushRequests();
  await flushRequests();

  expect(toastSuccess).toHaveBeenCalledWith('Archived 2 completed tasks', 8000, SUCCESS_ACTIONS);
  expect(document.querySelector('section[data-status="archived"]')).toBeNull();
  const toggleBtn = screen.getByRole('button', { name: 'Show archived' });
  expect(toggleBtn).toHaveAttribute('aria-pressed', 'false');

  fireEvent.click(toggleBtn);
  await flushRequests();
  expect(document.querySelector('section[data-status="archived"]')).not.toBeNull();
  expect(screen.getByRole('button', { name: 'Show archived' })).toHaveAttribute('aria-pressed', 'true');
});

describe('the outcome is a toast, never a standing results panel (card 861605b5, owner E1434)', () => {
  // bulkResponder is file state: start every case here from a clean archive.
  beforeEach(() => {
    bulkResponder = body => ({ status: 200, payload: { success: true, results: body.taskIds.map(id => ({ id, archived: true, code: 'ARCHIVED' })) } });
  });
  const titled = (index: number, title: string) => ({ id: uuid(index), title, status: 'completed', priority: 'normal', tags: [], subtasks: [] });

  test('a clean archive leaves no panel and no raw id on the page; the toast offers Show archived and View in Timeline', async () => {
    scopeIds = [uuid(1), uuid(2), uuid(3)];
    boardColumns.completed = { items: [titled(1, 'Retire the legacy webhook signer'), titled(2, 'Write the Connector hold runbook'), titled(3, 'Pin the MCP protocol revision')], total: 3, offset: 0, limit: 50, hasMore: false };
    await renderTasksPage();
    fireEvent.click(screen.getByRole('button', { name: 'Archive completed' }));
    await flushRequests();
    fireEvent.click(screen.getByRole('button', { name: 'Archive 3' }));
    await flushRequests();
    await flushRequests();

    expect(toastSuccess).toHaveBeenCalledWith('Archived 3 completed tasks', 8000, SUCCESS_ACTIONS);
    expect(toastWarning).not.toHaveBeenCalled();
    expect(screen.queryByRole('region', { name: 'Archive results' })).toBeNull();
    expect(document.querySelector('.archive-results, .archive-details')).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
    for (const index of [1, 2, 3]) expect(document.body.textContent).not.toContain(uuid(index));

    // "Show archived" is the page's own reveal, the same as the toolbar toggle.
    expect(document.querySelector('section[data-status="archived"]')).toBeNull();
    await act(async () => { toastAction(toastSuccess, 'Show archived').onClick(); });
    expect(document.querySelector('section[data-status="archived"]')).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Show archived' })).toHaveAttribute('aria-pressed', 'true');

    // The durable record: one "Task archived" Timeline entry per Task, by title.
    await act(async () => { toastAction(toastSuccess, 'View in Timeline').onClick(); });
    expect(screen.getByTestId('action-center-landed')).toBeInTheDocument();
  });

  test('a partial archive names the skipped Tasks by title, as links, behind Details', async () => {
    scopeIds = [uuid(1), uuid(2), uuid(3)];
    boardColumns.completed = { items: [titled(1, 'Retire the legacy webhook signer'), titled(2, 'Write the Connector hold runbook'), titled(3, 'Pin the MCP protocol revision')], total: 3, offset: 0, limit: 50, hasMore: false };
    bulkResponder = body => ({ status: 200, payload: { success: true, results: body.taskIds.map(id => id === uuid(3)
      ? { id, archived: false, code: 'LIFECYCLE_POLICY_DENIED' }
      : { id, archived: true, code: 'ARCHIVED' }) } });
    await renderTasksPage();
    fireEvent.click(screen.getByRole('button', { name: 'Archive completed' }));
    await flushRequests();
    fireEvent.click(screen.getByRole('button', { name: 'Archive 3' }));
    await flushRequests();
    await flushRequests();

    expect(toastSuccess).toHaveBeenCalledWith('Archived 2 completed tasks', 8000, SUCCESS_ACTIONS);
    expect(toastWarning).toHaveBeenCalledWith('1 task was not archived (Lifecycle policy denied archival: 1).', Infinity, DETAILS);
    expect(screen.queryByRole('dialog')).toBeNull();

    const dialog = await openDetails();
    expect(dialog).toHaveAccessibleName('1 of 3 tasks not archived');
    const list = screen.getByRole('list', { name: 'Tasks not archived' });
    expect(list.querySelectorAll('li')).toHaveLength(1);
    expect(screen.getByRole('link', { name: 'Pin the MCP protocol revision' })).toHaveAttribute('href', `/tasks/${uuid(3)}`);
    expect(list.textContent).toContain('Lifecycle policy denied archival');
    expect(list.textContent).not.toContain(uuid(3));

    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    await flushRequests();
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('bulk archive leftovers (card 861605b5, subtask 2087602)', () => {
  test('subtask 2087602: Archive details can be reopened after closing, and light-theme toast uses opaque elevated surface', async () => {
    scopeIds = [uuid(1), uuid(2)];
    bulkResponder = body => ({
      status: 200,
      payload: {
        success: true,
        results: body.taskIds.map((id, index) => index === 0
          ? { id, archived: false, code: 'NOT_COMPLETED', error: 'Task is stuck' }
          : { id, archived: true, code: 'ARCHIVED' }),
        archivedCount: 1,
        failedCount: 1,
      },
    });
    await renderTasksPage();
    expect(screen.queryByRole('button', { name: 'Archive details' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Archive completed' }));
    await flushRequests();
    fireEvent.click(screen.getByRole('button', { name: 'Archive 2' }));
    await flushRequests();

    const firstDialog = await openDetails();
    expect(firstDialog).toHaveTextContent('Task is no longer completed');
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    await flushRequests();
    expect(screen.queryByRole('dialog')).toBeNull();

    const reopenBtn = screen.getByRole('button', { name: 'Archive details' });
    fireEvent.click(reopenBtn);
    await flushRequests();
    const reopenedDialog = screen.getByRole('dialog');
    expect(reopenedDialog).toHaveTextContent('Task is no longer completed');

    const toastCss = (await import('fs')).readFileSync('src/components/Toast.css', 'utf8');
    expect(toastCss).toMatch(/\.toast\s*\{[^}]*background:\s*var\(--bg-elevated\)/s);
    expect(toastCss).not.toMatch(/\.toast\s*\{[^}]*background:\s*var\(--scrim\)/s);
  });
});
