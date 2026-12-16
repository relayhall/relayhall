// @vitest-environment jsdom
/**
 * Card a5ff4546 (owner ruling E766): the Relations panel's Dependencies.
 * The controls follow the server's caller-scoped `dependencyAccess` and every
 * act is the same REST request the CLI and the MCP tools send, so the door
 * decides; its refusals are shown in plain words.
 */
import '@testing-library/jest-dom/vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, test, vi } from 'vitest';
import { authenticatedFetch } from '../../utils/auth';
import type { Task } from '../../types/task';
import { TaskDependenciesField, TaskDependentsList, dependencyRefusalMessage, type DependencyAccess } from './TaskDependenciesField';

// Search debounces input by 250 ms before React Query fetches; give findBy*/waitFor
// 5 s instead of Testing Library's 1 s default so CI runner load does not cut it short (2087453).
configure({ asyncUtilTimeout: 5_000 });

vi.mock('../../utils/auth', () => ({ authenticatedFetch: vi.fn() }));
afterEach(() => { cleanup(); vi.mocked(authenticatedFetch).mockReset(); });

const SELF = 'a5ff4546-3f51-411b-be1d-ad3ad8721d63';
const DEP = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const both = (add: boolean, remove: boolean): DependencyAccess => ({
  add: { allowed: add, reason: add ? null : 'TASK_WRITE_REQUIRED' },
  remove: { allowed: remove, reason: remove ? null : 'TASK_ADMIN_REQUIRED' },
});

function mount(
  access: DependencyAccess | undefined,
  dependencies: Array<{ id: string; title: string; status?: string }> = [{ id: DEP, title: 'Ship the door', status: 'stuck' }],
  options: { blocked?: boolean; blockingTasks?: Task['blockingTasks']; loading?: boolean; failed?: boolean } = {},
) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const invalidate = vi.spyOn(client, 'invalidateQueries');
  const view = render(<QueryClientProvider client={client}><MemoryRouter>
    <TaskDependenciesField
      taskId={SELF}
      access={access}
      dependencies={dependencies}
      blocked={options.blocked}
      blockingTasks={options.blockingTasks}
      loading={options.loading ?? false}
      failed={options.failed ?? false}
    />
  </MemoryRouter></QueryClientProvider>);
  return { ...view, invalidate };
}

function answer(routes: (url: string, init?: RequestInit) => Response | undefined) {
  vi.mocked(authenticatedFetch).mockImplementation(async (input, init) => routes(String(input), init)
    ?? new Response(JSON.stringify({ success: false, error: 'unexpected' }), { status: 500 }));
}

// E1237: the picker reads the board's admitted-before-limit search, one column per status.
const search = (tasks: Array<{ id: string; title: string }>) => (url: string) =>
  url.startsWith('/api/tasks/board?')
    ? new Response(JSON.stringify({ success: true, columns: { todo: { items: tasks.map((task) => ({ ...task, status: 'todo' })), total: tasks.length } } }))
    : undefined;

async function openPickerAndSearch(term = 'door') {
  fireEvent.click(screen.getByRole('button', { name: 'Add Dependency' }));
  fireEvent.change(screen.getByLabelText('Find a Task to depend on'), { target: { value: term } });
  return screen.findByRole('list', { name: 'Matching Tasks' });
}

test('each Dependency is a link to its own Task page', () => {
  mount(both(false, false));
  expect(screen.getByRole('link', { name: 'Ship the door' })).toHaveAttribute('href', `/tasks/${DEP}`);
});

test.each([
  ['absent hint', undefined],
  ['refused add and remove', both(false, false)],
])('no add or remove control without the server saying so (%s)', (_label, access) => {
  mount(access);
  expect(screen.queryByRole('button')).not.toBeInTheDocument();
  expect(authenticatedFetch).not.toHaveBeenCalled();
});

test('a writer who may add but not remove sees only the add control', () => {
  mount(both(true, false));
  expect(screen.getByRole('button', { name: 'Add Dependency' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /Remove dependency/ })).not.toBeInTheDocument();
});

test('the picker searches the board for readable Tasks and sends the same request REST, CLI and MCP send', async () => {
  answer((url, init) => {
    if (url === `/api/tasks/${SELF}/dependencies` && init?.method === 'POST') return new Response(JSON.stringify({ success: true, dependsOn: [] }), { status: 201 });
    return search([{ id: SELF, title: 'This Task' }, { id: DEP, title: 'Ship the door' }, { id: OTHER, title: 'Open the door' }])(url);
  });
  const { invalidate } = mount(both(true, false));
  const results = await openPickerAndSearch();
  const searchUrl = new URL(String(vi.mocked(authenticatedFetch).mock.calls[0][0]), 'http://x');
  expect(searchUrl.pathname).toBe('/api/tasks/board');
  expect(Object.fromEntries(searchUrl.searchParams)).toEqual({
    q: 'door', statuses: 'todo,in-progress,review,stuck,ideas,completed', perColumn: '8',
  });
  // Neither the Task itself nor a listed Dependency is offered.
  expect(within(results).getAllByRole('listitem')).toHaveLength(1);
  fireEvent.click(within(results).getByRole('button', { name: 'Add dependency on Open the door' }));
  expect(await screen.findByRole('status')).toHaveTextContent('This Task now depends on Open the door.');
  expect(authenticatedFetch).toHaveBeenCalledWith(`/api/tasks/${SELF}/dependencies`,
    expect.objectContaining({ method: 'POST', body: JSON.stringify({ dependsOn: OTHER }) }));
  expect(invalidate).toHaveBeenCalledWith({ queryKey: ['task-detail-dependencies', SELF] });
  expect(invalidate).toHaveBeenCalledWith({ queryKey: ['task-detail'] });
});

test.each([
  [400, { code: 'CIRCULAR_DEPENDENCY', error: `Circular dependency detected: ${SELF} -> ${OTHER}` }, 'That would make a cycle: the chosen Task already depends on this Task, directly or through other Tasks.'],
  [400, { code: 'SELF_DEPENDENCY', error: 'Task cannot depend on itself' }, 'A Task cannot depend on itself.'],
  [400, { code: 'DEPENDENCY_EXISTS', error: 'Dependency already exists' }, 'This Task already depends on the chosen Task.'],
  [404, { code: 'RESOURCE_NOT_FOUND', error: 'Resource not found' }, 'The Task was not found.'],
  [403, { code: 'FORBIDDEN', error: 'This identity is not authorized for the requested resource' }, 'You are not allowed to change this Task’s Dependencies.'],
  [423, { code: 'USAGE_HOLD', error: 'Paused by a usage hold' }, 'Paused by a usage hold'],
])('a %s refusal from the door is shown plainly and nothing is refreshed', async (status, body, shown) => {
  answer((url, init) => init?.method === 'POST'
    ? new Response(JSON.stringify({ success: false, ...body }), { status })
    : search([{ id: OTHER, title: 'Open the door' }])(url));
  const { invalidate } = mount(both(true, false), []);
  const results = await openPickerAndSearch();
  fireEvent.click(within(results).getByRole('button', { name: 'Add dependency on Open the door' }));
  expect(await screen.findByRole('alert')).toHaveTextContent(shown);
  expect(invalidate).not.toHaveBeenCalled();
});

test('an empty search says so, and a short term does not search', async () => {
  answer(search([]));
  mount(both(true, false), []);
  fireEvent.click(screen.getByRole('button', { name: 'Add Dependency' }));
  fireEvent.change(screen.getByLabelText('Find a Task to depend on'), { target: { value: 'd' } });
  expect(screen.getByText('Type at least two characters of a title or id.')).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText('Find a Task to depend on'), { target: { value: 'dx' } });
  expect(await screen.findByText('No matching Tasks you can read.')).toBeInTheDocument();
  expect(authenticatedFetch).toHaveBeenCalledTimes(1);
});

test('removal sends DELETE on the edge; a concealed or absent edge is shown plainly', async () => {
  let removed = 0;
  answer((url, init) => {
    if (init?.method !== 'DELETE') return undefined;
    removed += 1;
    expect(url).toBe(`/api/tasks/${SELF}/dependencies/${DEP}`);
    return removed === 1
      ? new Response(JSON.stringify({ success: true, taskId: SELF, removed: DEP }))
      : new Response(JSON.stringify({ success: false, code: 'DEPENDENCY_NOT_FOUND', error: 'Dependency not found' }), { status: 404 });
  });
  const { invalidate } = mount(both(false, true));
  expect(screen.queryByRole('button', { name: 'Add Dependency' })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Remove dependency on Ship the door' }));
  expect(await screen.findByRole('status')).toHaveTextContent('This Task no longer depends on Ship the door.');
  await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: ['task-detail-dependencies', SELF] }));
  fireEvent.click(screen.getByRole('button', { name: 'Remove dependency on Ship the door' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('That Dependency was already removed.');
});

test('Dependents are links too, and read-only', () => {
  render(<MemoryRouter><TaskDependentsList dependents={[{ id: OTHER, title: 'Waits on this', status: 'todo' }]} /></MemoryRouter>);
  expect(screen.getByRole('link', { name: 'Waits on this' })).toHaveAttribute('href', `/tasks/${OTHER}`);
  expect(screen.queryByRole('button')).not.toBeInTheDocument();
});

test('an unknown refusal keeps the server message; an empty body falls back by status', () => {
  expect(dependencyRefusalMessage(409, { code: 'TASK_READ_BUSY', error: 'Busy, retry' })).toBe('Busy, retry');
  expect(dependencyRefusalMessage(404, {})).toBe('The Task was not found.');
  expect(dependencyRefusalMessage(500, {})).toBe('The Dependency change was not saved.');
});

test('E939: long 140+ char existing and candidate Dependency titles wrap in their label cell while Remove and Add buttons never collapse vertically', async () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const buttonCss = readFileSync(join(here, '..', 'Button.css'), 'utf-8').replace(/^@import[^;]+;\s*/m, '');
  const taskDetailCss = readFileSync(join(here, '..', '..', 'pages', 'TaskDetailPage.css'), 'utf-8');

  expect(taskDetailCss).toMatch(/\.task-detail-links-editor-list li \{[^}]*align-items:\s*flex-start;[^}]*min-inline-size:\s*0;[^}]*padding-block:\s*var\(--space-1\);/s);
  expect(taskDetailCss).toMatch(/\.task-detail-links-editor-list li > :first-child \{[^}]*flex:\s*1 1 0%;[^}]*min-inline-size:\s*0;[^}]*overflow-wrap:\s*anywhere;/s);

  const longExistingTitle =
    'Stabilise cross-compartment knowledge-fabric snapshot indexing and verify zero-overlap migration posture across every production relay lane before release cutover';
  const longCandidateTitle =
    'Audit multi-tenant warrant expiration propagation across inherited project-phase boundaries and confirm live guardian re-reads never serve cached snapshots';
  expect(longExistingTitle.length).toBeGreaterThanOrEqual(140);
  expect(longCandidateTitle.length).toBeGreaterThanOrEqual(140);

  answer(search([{ id: OTHER, title: longCandidateTitle }]));

  const style = document.createElement('style');
  style.textContent = `${buttonCss}\n${taskDetailCss}`;
  document.head.appendChild(style);

  try {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container } = render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <aside className="task-detail-left-rail">
            <dl>
              <div className="task-detail-field">
                <dt>Dependencies</dt>
                <dd>
                  <TaskDependenciesField
                    taskId={SELF}
                    access={both(true, true)}
                    dependencies={[{ id: DEP, title: longExistingTitle, status: 'in-progress' }]}
                    loading={false}
                    failed={false}
                  />
                </dd>
              </div>
            </dl>
          </aside>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    const results = await openPickerAndSearch('Audit');
    const existingList = container.querySelector<HTMLUListElement>('ul.task-detail-relation-list.task-detail-links-editor-list')!;
    expect(existingList).toBeTruthy();
    expect(getComputedStyle(existingList).display).toBe('grid');
    expect(getComputedStyle(results).display).toBe('grid');

    const removeButton = screen.getByRole('button', { name: `Remove dependency on ${longExistingTitle}` });
    const addButton = within(results).getByRole('button', { name: `Add dependency on ${longCandidateTitle}` });
    const doneButton = screen.getByRole('button', { name: 'Done adding Dependencies' });

    expect(removeButton).toHaveTextContent('Remove');
    expect(addButton).toHaveTextContent('Add');

    for (const list of [existingList, results]) {
      const item = list.querySelector<HTMLLIElement>('li')!;
      const labelSpan = item.firstElementChild as HTMLElement;
      expect(labelSpan.tagName).toBe('SPAN');
      const itemStyle = getComputedStyle(item);
      expect(itemStyle.display).toBe('flex');
      expect(itemStyle.alignItems).toBe('flex-start');
      expect(itemStyle.minInlineSize).toMatch(/^0(px)?$/);

      const labelStyle = getComputedStyle(labelSpan);
      expect(labelStyle.overflowWrap).toBe('anywhere');
      expect(labelStyle.minInlineSize).toMatch(/^0(px)?$/);
      expect(labelStyle.flex).toBe('1 1 0%');
    }

    for (const button of [removeButton, addButton, doneButton]) {
      const btnStyle = getComputedStyle(button);
      expect(btnStyle.whiteSpace).toBe('nowrap');
      expect(btnStyle.overflowWrap).toBe('normal');
      expect(btnStyle.wordBreak).toBe('normal');
      expect(btnStyle.flex).toBe('0 0 auto');
    }
  } finally {
    style.remove();
  }
});

test('E1244: unblocked Task with no dependencies shows No Dependencies and omits hidden-blocker marker', () => {
  mount(both(false, false), [], { blocked: false, blockingTasks: [] });
  expect(screen.getByText('No Dependencies')).toBeInTheDocument();
  expect(screen.queryByText('Blocked by work you cannot see.')).not.toBeInTheDocument();
});

test('E1244: blocked Task with no visible dependencies shows plain marker instead of No Dependencies and discloses identical DOM for 1 vs N hidden blockers', () => {
  const oneHidden = mount(both(false, false), [], { blocked: true, blockingTasks: [] });
  const oneHtml = oneHidden.container.innerHTML;
  expect(screen.getByText('Blocked by work you cannot see.')).toBeInTheDocument();
  expect(screen.queryByText('No Dependencies')).not.toBeInTheDocument();
  cleanup();

  // Server compresses N hidden blockers to the same single bit (`blocked: true, blockingTasks: []`).
  const manyHidden = mount(both(false, false), [], { blocked: true, blockingTasks: [] });
  expect(manyHidden.container.innerHTML).toBe(oneHtml);
});

test('E1244: blocked Task with only completed visible dependencies still renders those links plus the hidden-blocker marker', () => {
  mount(both(false, false), [{ id: DEP, title: 'Finished public work', status: 'completed' }], { blocked: true, blockingTasks: [] });
  expect(screen.getByRole('link', { name: 'Finished public work' })).toHaveAttribute('href', `/tasks/${DEP}`);
  expect(screen.getByText('Blocked by work you cannot see.')).toBeInTheDocument();
});

test('E1244: blocked Task with a visible open blocker omits the hidden-blocker marker (single-bit concealment)', () => {
  mount(
    both(false, false),
    [{ id: DEP, title: 'Ship the door', status: 'stuck' }],
    { blocked: true, blockingTasks: [{ id: DEP, title: 'Ship the door' }] },
  );
  expect(screen.getByRole('link', { name: 'Ship the door' })).toHaveAttribute('href', `/tasks/${DEP}`);
  expect(screen.queryByText('Blocked by work you cannot see.')).not.toBeInTheDocument();
});

test('E1244: loading or failed dependency fetch never prematurely shows the hidden-blocker marker', () => {
  mount(both(false, false), [], { blocked: true, blockingTasks: [], loading: true });
  expect(screen.getByText('Loading…')).toBeInTheDocument();
  expect(screen.queryByText('Blocked by work you cannot see.')).not.toBeInTheDocument();
  cleanup();

  mount(both(false, false), [], { blocked: true, blockingTasks: [], failed: true });
  expect(screen.getByRole('alert')).toHaveTextContent('Dependencies could not be loaded.');
  expect(screen.queryByText('Blocked by work you cannot see.')).not.toBeInTheDocument();
});
