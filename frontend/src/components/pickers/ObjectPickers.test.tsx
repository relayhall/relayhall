// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

/**
 * Card b9402baa (owner ruling E1237): raw-UUID inputs become pickers by
 * friendly name. These tests pin the two properties the ruling binds:
 *   1. the person finds the object by name (or a Task by id, title or part of
 *      its description) and the field still submits the id;
 *   2. concealment: the pickers read only lists the server narrows BEFORE any
 *      limit, and never show a count, "more" flag or cursor. The Task search
 *      must use GET /tasks/board (authorization inside the SQL, then LIMIT),
 *      never GET /tasks?q=&limit= (LIMIT first, narrowing after).
 */

const calls: Array<{ url: string; method: string; body: unknown }> = [];
let respond: (url: string) => unknown;

vi.mock('../../utils/auth', () => ({
  authenticatedFetch: vi.fn(async (input: string, init?: { method?: string; body?: string }) => {
    const url = String(input);
    calls.push({ url, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(init.body) : null });
    const body = respond(url);
    if (body === undefined) return new Response(JSON.stringify({ success: false }), { status: 404 });
    return new Response(JSON.stringify(body), { status: 200 });
  }),
}));

vi.mock('../../hooks/usePrincipals', () => ({
  useMyPrincipal: () => ({ me: { id: 'p-admin', role: 'admin', handle: 'admin' }, loading: false }),
  usePrincipals: () => ({ principals: [] }),
}));

import { ProjectPicker, TaskSearchPicker } from './ObjectPickers';
import { taskRowsFromBoard, taskSearchUrl, TASK_SEARCH_STATUSES } from './objectPickerData';
import { RequestBulkChangeDrawer } from '../approvals/RequestBulkChangeDrawer';

const ALPHA = 'aaaaaaaa-1111-4111-8111-111111111111';
const BETA = 'bbbbbbbb-2222-4222-8222-222222222222';
const TASK_A = 'cccccccc-3333-4333-8333-333333333333';
const TASK_B = 'dddddddd-4444-4444-8444-444444444444';
const HIDDEN = 'eeeeeeee-5555-4555-8555-555555555555';

const PROJECTS = { success: true, projects: [{ id: BETA, name: 'Beta Ops' }, { id: ALPHA, name: 'Alpha Launch' }] };

function board(items: Array<{ id: string; title: string; status: string }>, extra: Record<string, unknown> = {}) {
  const columns: Record<string, unknown> = {};
  for (const item of items) {
    const column = (columns[item.status] ??= { items: [], total: 0, offset: 0, limit: 8, hasMore: false, ...extra }) as { items: unknown[]; total: number };
    column.items.push(item);
    column.total += 1;
  }
  return { success: true, columns };
}

beforeEach(() => {
  calls.length = 0;
  respond = (url) => (url.endsWith('/projects') ? PROJECTS : url.includes('/tasks/board?') ? board([]) : { success: true });
});
afterEach(() => cleanup());

async function chooseOption(trigger: HTMLElement, name: string) {
  fireEvent.click(trigger);
  fireEvent.click(await screen.findByRole('option', { name }));
}

describe('the Task search reads the admitted-before-limit board route', () => {
  test('the request is GET /tasks/board with q, every non-archived status and a per-status page', () => {
    const url = new URL(taskSearchUrl('flux'), 'http://board');
    expect(url.pathname).toBe('/api/tasks/board');
    expect(url.searchParams.get('q')).toBe('flux');
    expect(url.searchParams.get('statuses')).toBe(TASK_SEARCH_STATUSES.join(','));
    expect(url.searchParams.get('statuses')).not.toContain('archived');
    expect(url.searchParams.get('perColumn')).toBe('8');
    expect(url.searchParams.has('limit')).toBe(false);
  });

  test('rows keep only id, title, status and project, de-duplicated across columns', () => {
    const rows = taskRowsFromBoard({
      columns: {
        todo: { items: [{ id: TASK_A, title: 'Fix the flux', status: 'todo', description: 'secret body', assigneeHandle: 'x' }], total: 1 },
        review: { items: [{ id: TASK_A.toUpperCase(), title: 'dup', status: 'review' }, { id: TASK_B, title: 'Ship it', status: 'review' }], total: 2 },
      },
    }, ['todo', 'review']);
    expect(rows).toEqual([
      { id: TASK_A, title: 'Fix the flux', status: 'todo', project: null },
      { id: TASK_B, title: 'Ship it', status: 'review', project: null },
    ]);
  });

  test('finds a Task by part of its title and submits its id; never calls the limit-first list route', async () => {
    respond = (url) => (url.includes('/tasks/board?') ? board([{ id: TASK_A, title: 'Fix the flux capacitor', status: 'todo' }]) : { success: true });
    const onChange = vi.fn();
    function Harness() {
      const [value, setValue] = useState('');
      return <><label htmlFor="t">Task</label><TaskSearchPicker id="t" value={value} onChange={(next) => { setValue(next); onChange(next); }} /></>;
    }
    render(<Harness />);
    await userEvent.type(screen.getByLabelText('Task'), 'capac');
    await userEvent.click(await screen.findByRole('button', { name: 'Choose Fix the flux capacitor' }));
    expect(onChange).toHaveBeenLastCalledWith(TASK_A);
    expect(screen.getByLabelText('Task')).toHaveValue(`Fix the flux capacitor (${TASK_A.slice(0, 8)})`);
    expect(calls.some((call) => call.url.includes('/tasks/board?') && call.url.includes('q=capac'))).toBe(true);
    // Mutation guard: a picker re-pointed at GET /tasks?q=&limit= turns this red.
    expect(calls.some((call) => /\/tasks\?/.test(call.url))).toBe(false);
  });

  test('shows no count, "more" flag or cursor, even when the server says there is more', async () => {
    respond = (url) => (url.includes('/tasks/board?')
      ? board([{ id: TASK_A, title: 'Visible one', status: 'todo' }], { total: 977, hasMore: true, nextCursor: 'CURSOR-X' })
      : { success: true });
    render(<><label htmlFor="t">Task</label><TaskSearchPicker id="t" value="" onChange={() => {}} /></>);
    await userEvent.type(screen.getByLabelText('Task'), 'Visible');
    const list = await screen.findByRole('list', { name: 'Matching Tasks' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(1);
    expect(document.body.textContent).not.toMatch(/977|more|CURSOR/i);
  });

  test('a value the viewer cannot read stays an id: the concealed point read never yields a name', async () => {
    respond = (url) => (url.endsWith(`/tasks/${HIDDEN}`) ? undefined : { success: true });
    render(<TaskSearchPicker value={HIDDEN} onChange={() => {}} />);
    await waitFor(() => expect(calls.some((call) => call.url.endsWith(`/tasks/${HIDDEN}`))).toBe(true));
    expect((document.querySelector('.object-picker-selected input') as HTMLInputElement).value).toBe(`Task ${HIDDEN}`);
  });
});

describe('the Project picker', () => {
  test('lists readable Projects by name and submits the id', async () => {
    const onChange = vi.fn();
    render(<><label htmlFor="p">Project</label><ProjectPicker id="p" value="" onChange={onChange} /></>);
    // Lazy: nothing is read until the person reaches for the field.
    expect(calls.some((call) => call.url.endsWith('/projects'))).toBe(false);
    const trigger = screen.getByLabelText('Project');
    fireEvent.click(trigger);
    await screen.findByRole('option', { name: 'Alpha Launch' });
    const options = screen.getAllByRole('option');
    expect(options.map((option) => option.textContent)).toEqual(['Alpha Launch', 'Beta Ops']);
    fireEvent.click(screen.getByRole('option', { name: 'Alpha Launch' }));
    expect(onChange).toHaveBeenCalledWith(ALPHA);
  });

  test('a preset id outside the readable list shows only its short id', async () => {
    render(<><label htmlFor="p">Project</label><ProjectPicker id="p" value={HIDDEN} onChange={() => {}} /></>);
    await waitFor(() => expect(calls.some((call) => call.url.endsWith('/projects'))).toBe(true));
    expect(screen.getByLabelText('Project')).toHaveTextContent(`Project ${HIDDEN.slice(0, 8)}`);
  });

  test('Advanced keeps a raw-id entry for an operator', async () => {
    const onChange = vi.fn();
    render(<ProjectPicker value="" onChange={onChange} />);
    fireEvent.change(screen.getByLabelText('Project id'), { target: { value: BETA } });
    expect(onChange).toHaveBeenCalledWith(BETA);
  });
});

describe('required means a chosen id (review V-67 C1)', () => {
  function RequiredForm({ kind, onSubmit }: { kind: 'task' | 'project'; onSubmit: (id: string) => void }) {
    const [value, setValue] = useState('');
    return (
      <form aria-label="Required form" onSubmit={(event) => { event.preventDefault(); onSubmit(value); }}>
        <label htmlFor="f">{kind === 'task' ? 'Task' : 'Project'}</label>
        {kind === 'task'
          ? <TaskSearchPicker id="f" required value={value} onChange={(next) => setValue(next)} />
          : <ProjectPicker id="f" required value={value} onChange={setValue} />}
        <button type="submit">Save</button>
      </form>
    );
  }

  test('a required Task search does not submit with nothing chosen, even with text typed; the error is announced', async () => {
    respond = (url) => (url.includes('/tasks/board?') ? board([{ id: TASK_A, title: 'Fix the flux', status: 'todo' }]) : { success: true });
    const onSubmit = vi.fn();
    render(<RequiredForm kind="task" onSubmit={onSubmit} />);
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSubmit).not.toHaveBeenCalled();
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Choose a Task from the search results.');
    expect(screen.getByLabelText('Task')).toHaveAttribute('aria-describedby', alert.id);
    expect(screen.getByLabelText('Task')).toHaveAttribute('aria-invalid', 'true');
    await userEvent.type(screen.getByLabelText('Task'), 'flux');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSubmit).not.toHaveBeenCalled();
    await userEvent.click(await screen.findByRole('button', { name: 'Choose Fix the flux' }));
    expect(screen.queryByRole('alert')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSubmit).toHaveBeenCalledWith(TASK_A);
  });

  test('a required Project picker does not submit with nothing chosen nor with a partial Advanced id', async () => {
    const onSubmit = vi.fn();
    render(<RequiredForm kind="project" onSubmit={onSubmit} />);
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(await screen.findByRole('alert')).toHaveTextContent('Choose a Project.');
    expect(document.activeElement).toBe(screen.getByLabelText('Project'));
    expect(screen.getByLabelText('Project')).toHaveAttribute('aria-describedby', screen.getByRole('alert').id);
    fireEvent.change(screen.getByLabelText('Project id'), { target: { value: 'aaaaaaaa' } });
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('Enter a full Project id, or choose a Project by name.');
    await chooseOption(screen.getByLabelText('Project'), 'Alpha Launch');
    expect(screen.queryByRole('alert')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSubmit).toHaveBeenCalledWith(ALPHA);
  });
});

describe('a chosen Task stays labelled (review V-67 C2)', () => {
  test('the label names a box showing the chosen Task and the button is "Change task"', async () => {
    respond = (url) => (url.includes('/tasks/board?') ? board([{ id: TASK_A, title: 'Fix the flux', status: 'todo' }]) : { success: true });
    function Harness() {
      const [value, setValue] = useState('');
      return <><label htmlFor="t">Related task</label><TaskSearchPicker id="t" value={value} onChange={setValue} /></>;
    }
    render(<Harness />);
    await userEvent.type(screen.getByLabelText('Related task'), 'flux');
    await userEvent.click(await screen.findByRole('button', { name: 'Choose Fix the flux' }));
    expect(screen.getByRole('textbox', { name: 'Related task' })).toHaveValue(`Fix the flux (${TASK_A.slice(0, 8)})`);
    await userEvent.click(screen.getByRole('button', { name: 'Change task' }));
    expect(screen.getByRole('searchbox', { name: 'Related task' })).toBeInTheDocument();
  });
});

describe('the Bulk change form has no raw-UUID field left', () => {
  const PREVIEW = {
    success: true, eligible: true, targetType: 'task.access', bulkMode: 'predicate', matchedCount: 1, actionableCount: 1,
    skippedCounts: { alreadyAtTarget: 0, ineligible: 0 }, exceedsLimit: false, limit: 5000, crossProject: false,
    projectIds: [ALPHA], deciders: {}, beforeHistogram: {}, verifierFlags: {}, sampleItems: [], bulkSelector: null, previewHash: 'c'.repeat(64),
  };

  test('the selector Project is chosen by name and sent as its id', async () => {
    respond = (url) => (url.endsWith('/projects') ? PROJECTS : url.includes('/preview-bulk') ? PREVIEW : { success: true });
    render(<MemoryRouter><RequestBulkChangeDrawer defaultTargetType="task.access" onClose={() => {}} /></MemoryRouter>);
    expect(screen.queryByText(/UUID/)).toBeNull();
    await chooseOption(screen.getByLabelText('Project'), 'Alpha Launch');
    await userEvent.click(screen.getByRole('button', { name: 'Preview bulk change' }));
    await screen.findByRole('region', { name: 'Bulk change preview' });
    const preview = calls.find((call) => call.url.includes('/preview-bulk'));
    expect((preview!.body as { selector: { projectId: string } }).selector.projectId).toBe(ALPHA);
  });

  test('chosen Tasks are found by search and sent as targetIds', async () => {
    respond = (url) => (url.endsWith('/projects') ? PROJECTS
      : url.includes('/tasks/board?') ? board([{ id: TASK_A, title: 'Fix the flux', status: 'todo' }, { id: TASK_B, title: 'Fix the docs', status: 'review' }])
        : url.includes('/preview-bulk') ? PREVIEW : { success: true });
    render(<MemoryRouter><RequestBulkChangeDrawer defaultTargetType="task.access" onClose={() => {}} /></MemoryRouter>);
    fireEvent.change(screen.getByLabelText('Targeting mode'), { target: { value: 'explicit' } });
    await userEvent.type(screen.getByLabelText('Tasks'), 'Fix');
    await userEvent.click(await screen.findByRole('button', { name: 'Add Fix the docs' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Add Fix the flux' }));
    expect(within(screen.getByRole('list', { name: 'Chosen Tasks' })).getAllByRole('listitem')).toHaveLength(2);
    expect(screen.queryByText(/UUID/)).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Preview bulk change' }));
    await screen.findByRole('region', { name: 'Bulk change preview' });
    const preview = calls.find((call) => call.url.includes('/preview-bulk'));
    expect((preview!.body as { targetIds: string[] }).targetIds).toEqual([TASK_B, TASK_A]);
  });
});
