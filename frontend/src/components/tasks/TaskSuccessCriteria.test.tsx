// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { TaskSuccessCriteria } from './TaskSuccessCriteria';
import type { Task } from '../../types/task';
import { authenticatedFetch } from '../../utils/auth';
vi.mock('../../utils/auth', () => ({ authenticatedFetch: vi.fn() }));
afterEach(() => { cleanup(); vi.mocked(authenticatedFetch).mockReset(); });
const task = (allowed = false) => ({ id: 'criteria-task', successCriteria: ['Independent evidence'], successCriteriaAccess: { allowed } } as Task);
test('implementer sees criteria read-only with no edit control', () => {
  render(<TaskSuccessCriteria task={task()} onSaved={vi.fn()} />);
  expect(screen.getByText('Independent evidence')).toBeInTheDocument();
  expect(screen.queryByRole('button')).not.toBeInTheDocument();
});
test('lawful Verifier editor writes only the dedicated route and refreshes after success', async () => {
  const refresh = vi.fn().mockResolvedValue(undefined);
  vi.mocked(authenticatedFetch).mockResolvedValue(new Response(JSON.stringify({ success: true })));
  render(<TaskSuccessCriteria task={task(true)} onSaved={refresh} />);
  fireEvent.click(screen.getByRole('button', { name: 'Edit success criteria' }));
  fireEvent.change(screen.getByLabelText('Success criteria (one check per line)'), { target: { value: 'Check one\nCheck two' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save success criteria' }));
  await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
  expect(authenticatedFetch).toHaveBeenCalledWith('/api/tasks/criteria-task/success-criteria', expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ successCriteria: ['Check one', 'Check two'] }) }));
});
test('server rejection retains the draft and displays the refusal; revoked hint removes editor', async () => {
  vi.mocked(authenticatedFetch).mockResolvedValue(new Response(JSON.stringify({ error: 'Verifier appointment changed' }), { status: 403 }));
  const refresh = vi.fn();
  const { rerender } = render(<TaskSuccessCriteria task={task(true)} onSaved={refresh} />);
  fireEvent.click(screen.getByRole('button', { name: 'Edit success criteria' }));
  fireEvent.click(screen.getByRole('button', { name: 'Save success criteria' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Verifier appointment changed');
  expect(screen.getByLabelText('Success criteria (one check per line)')).toBeInTheDocument();
  expect(refresh).not.toHaveBeenCalled();
  rerender(<TaskSuccessCriteria task={task(false)} onSaved={refresh} />);
  expect(screen.queryByRole('button')).not.toBeInTheDocument();
});
// E1196.1: laid out like Notes and Description.
test('no criteria reads as a plain line; a read-only viewer gets the list and no frame', () => {
  render(<TaskSuccessCriteria task={{ id: 'empty-task', successCriteria: [], successCriteriaAccess: { allowed: false } } as unknown as Task} onSaved={vi.fn()} />);
  expect(screen.getByRole('heading', { level: 3, name: 'Success criteria' })).toBeInTheDocument();
  expect(screen.getByText('No success criteria are stored for the Verifier.')).toBeInTheDocument();
  cleanup();
  const { container } = render(<TaskSuccessCriteria task={{ id: 't', successCriteria: ['One', 'Two'], successCriteriaAccess: { allowed: false } } as unknown as Task} onSaved={vi.fn()} />);
  const list = container.querySelector('ul.task-detail-structured-list');
  expect(Array.from(list!.querySelectorAll('li')).map(item => item.textContent)).toEqual(['One', 'Two']);
  expect(container.querySelector('.editable-frame')).toBeNull();
});
test('edit mode: the label sits above a full-width textarea and Save and Cancel share one row', () => {
  const { container } = render(<TaskSuccessCriteria task={task(true)} onSaved={vi.fn()} />);
  expect(container.querySelector('.editable-frame')).not.toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Edit success criteria' }));
  const editor = container.querySelector('.task-detail-section-editor')!;
  const children = Array.from(editor.children).map(child => child.tagName);
  expect(children.slice(0, 3)).toEqual(['LABEL', 'TEXTAREA', 'DIV']);
  const row = editor.querySelector('.task-detail-editor-actions')!;
  expect(Array.from(row.querySelectorAll('button')).map(button => button.textContent)).toEqual(['Save success criteria', 'Cancel success criteria']);
  expect(screen.getByLabelText('Success criteria (one check per line)')).toHaveValue('Independent evidence');
  fireEvent.click(screen.getByRole('button', { name: 'Cancel success criteria' }));
  expect(screen.queryByLabelText('Success criteria (one check per line)')).toBeNull();
});

test('shows built-in default baseline criteria when custom criteria are absent and switches to Custom after save', async () => {
  const defaults = {
    usingDefaultCriteria: true,
    items: ['Compare deliverables against the Task Description.', 'Verify linked Report evidence.'],
  };
  const { rerender } = render(
    <TaskSuccessCriteria
      task={{ id: 't-default', successCriteria: [], successCriteriaAccess: { allowed: true } } as unknown as Task}
      defaultCriteria={defaults}
      onSaved={vi.fn()}
    />,
  );
  expect(screen.getByTestId('task-success-criteria-source')).toHaveTextContent('Built-in default baseline');
  expect(screen.getByText('Compare deliverables against the Task Description.')).toBeInTheDocument();

  // Verification none keeps explicit empty message rather than default criteria
  rerender(
    <TaskSuccessCriteria
      task={{ id: 't-default', verificationNone: true, successCriteria: [], successCriteriaAccess: { allowed: false } } as unknown as Task}
      defaultCriteria={defaults}
      onSaved={vi.fn()}
    />,
  );
  expect(screen.getByText('No success criteria are stored for the Verifier.')).toBeInTheDocument();

  // Custom criteria override defaults and clearly show Custom status
  rerender(
    <TaskSuccessCriteria
      task={{ id: 't-default', successCriteria: ['Custom gate passes'], successCriteriaAccess: { allowed: true } } as unknown as Task}
      defaultCriteria={defaults}
      onSaved={vi.fn()}
    />,
  );
  expect(screen.getByTestId('task-success-criteria-source')).toHaveTextContent('Custom success criteria.');
  expect(screen.getByText('Custom gate passes')).toBeInTheDocument();
});
