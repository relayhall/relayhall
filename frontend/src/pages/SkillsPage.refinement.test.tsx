// @vitest-environment jsdom
import { MemoryRouter, useLocation } from 'react-router-dom';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, test, vi } from 'vitest';
import { authenticatedFetch } from '../utils/auth';
import { SkillsPage } from './SkillsPage';
vi.mock('../utils/auth', () => ({ authenticatedFetch: vi.fn() }));
const skill = (name: string) => ({ id: name, name, description: name, category: 'workflow', tags: [], is_global: true, version: null });
const response = (name: string) => new Response(JSON.stringify({ success: true, skills: [skill(name)] }), { status: 200 });
// The list's session read (New Skill's write guard) is answered apart, so the
// list requests below are exactly the registry reads in the order they were sent.
const listOnly = (list: (input: RequestInfo | URL) => Promise<Response>) => vi.mocked(authenticatedFetch).mockImplementation(
  async (input) => (String(input).endsWith('/principals/me') ? new Response('{}', { status: 404 }) : list(input)));
let location = '';
function LocationProbe() { const current = useLocation(); location = current.pathname; return null; }
afterEach(() => { cleanup(); vi.resetAllMocks(); });

test('retains useful rows during filtering and only the latest response settles the view', async () => {
  const pending: Array<(response: Response) => void> = [];
  let first = true;
  listOnly(() => { if (first) { first = false; return Promise.resolve(response('Initial skill')); } return new Promise(resolve => pending.push(resolve)); });
  const user = userEvent.setup(); render(<MemoryRouter initialEntries={['/skills']}><SkillsPage /><LocationProbe /></MemoryRouter>);
  expect(await screen.findByRole('button', { name: /Initial skill/ })).toBeInTheDocument();
  await user.type(screen.getByPlaceholderText('Search skills...'), 'ab');
  expect(pending).toHaveLength(2);
  expect(screen.getByRole('button', { name: /Initial skill/ })).toBeInTheDocument();
  expect(screen.getByRole('status')).toHaveTextContent('Updating skills');
  await act(async () => pending[1](response('Latest skill')));
  expect(await screen.findByRole('button', { name: /Latest skill/ })).toBeInTheDocument();
  await act(async () => pending[0](response('Obsolete skill')));
  expect(screen.queryByRole('button', { name: /Obsolete skill/ })).not.toBeInTheDocument();
  expect(screen.queryByRole('status')).not.toBeInTheDocument();
  // Keyboard activation opens the Skill's own page (design SK-S2), not a pop-up.
  const card = screen.getByRole('button', { name: /Latest skill/ }); card.focus(); await user.keyboard('{Enter}');
  expect(location).toBe('/skills/Latest%20skill');
});

// Triage row 8a: the server filters by category and tag, so choices derived from
// its answer shrank to the picked one. They come from the unfiltered list now.
test('picking a category or tag keeps every other category and tag on offer', async () => {
  const all = [
    { ...skill('Deploy helper'), category: 'automation', tags: ['ops'] },
    { ...skill('Review helper'), category: 'review', tags: ['quality'] },
  ];
  const requests: string[] = [];
  listOnly(async input => {
    const url = new URL(String(input), 'http://x'); requests.push(url.search);
    const category = url.searchParams.get('category'); const tag = url.searchParams.get('tag');
    const skills = all.filter(item => (!category || item.category === category) && (!tag || item.tags.includes(tag)));
    return new Response(JSON.stringify({ success: true, skills }), { status: 200 });
  });
  const user = userEvent.setup(); render(<MemoryRouter><SkillsPage /></MemoryRouter>);
  expect(await screen.findByRole('button', { name: /Review helper/ })).toBeInTheDocument();
  const select = screen.getByRole('combobox', { name: 'Filter by category' });
  await user.selectOptions(select, 'automation');
  await waitFor(() => expect(screen.queryByRole('button', { name: /Review helper/ })).not.toBeInTheDocument());
  expect(requests.at(-1)).toBe('?category=automation');
  const options = () => Array.from((select as HTMLSelectElement).options).map(option => option.value);
  expect(options()).toEqual(['', 'automation', 'review']);
  await user.click(screen.getByRole('button', { name: 'Filters' }));
  await user.click(screen.getByRole('button', { name: 'ops' }));
  await waitFor(() => expect(requests.at(-1)).toBe('?category=automation&tag=ops'));
  expect(screen.getByRole('button', { name: 'quality' })).toBeInTheDocument();
  expect(options()).toEqual(['', 'automation', 'review']);
});

test('a failed request settles with retry feedback instead of an empty success state', async () => {
  let first = true;
  listOnly(async () => {
    if (first) { first = false; return new Response(JSON.stringify({ success: false, error: 'Registry unavailable' }), { status: 503 }); }
    return response('Recovered skill');
  });
  const user = userEvent.setup(); render(<MemoryRouter><SkillsPage /></MemoryRouter>);
  expect(await screen.findByRole('alert')).toHaveTextContent('Registry unavailable');
  expect(screen.queryByText('No skills found')).not.toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Retry' }));
  await waitFor(() => expect(screen.getByRole('button', { name: /Recovered skill/ })).toBeInTheDocument());
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});
