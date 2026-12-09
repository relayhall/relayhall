// @vitest-environment jsdom
/**
 * The Sidebar draws the sections the SERVER's lens answer offers (RH-LENSES-d,
 * card 4e159741; design 96f0bd3d s8.4), and, since card 94e78d19 (slice
 * ADM-S4; design "One Administration area" v3, sections 3.1 and 5.1 rules 3, 4
 * and 6), ONE Administration link offered by the Administration area's own
 * rule.
 *
 *  - My team appears exactly when `GET /principals/me/lenses` names the
 *    manager lens with readable rows, and it is ABSENT otherwise. Failing
 *    closed: no answer, a refused answer or an unreadable one draws the member
 *    sections and no My team.
 *  - The Administration GROUP is gone. One link, immediately above Settings,
 *    is offered from the board's answers — `GET /principals/me` and the
 *    `GET /plugin-admin` probe — at the administrator floor with at least one
 *    page to show (Q-A option C), and NOT from the admin lens: an operator,
 *    whose lens is a member's, is offered it; a member whose lens answer
 *    claimed admin is not; a `principals:read` member below the floor is not.
 */
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const useMyPrincipal = vi.fn();
const lensAnswer = vi.fn();
const pluginAdminAnswer = vi.fn();
vi.mock('../hooks/usePrincipals', () => ({ useMyPrincipal: () => useMyPrincipal() }));
vi.mock('../contexts/PluginContext', () => ({
  usePlugins: () => ({ plugins: [], pluginSidebarItems: [], loading: false }),
}));
vi.mock('../utils/auth', () => ({
  auth: { getToken: () => 't', clearToken: () => {}, isAuthenticated: () => true },
  authenticatedFetch: vi.fn(async (url: string) => {
    if (String(url).endsWith('/principals/me/lenses')) return lensAnswer();
    if (String(url).endsWith('/plugin-admin')) return pluginAdminAnswer();
    return { ok: true, status: 200, json: async () => ({}) };
  }),
}));
vi.mock('../utils/browserSession', () => ({ useBrowserSession: () => undefined }));

import { Sidebar } from './Sidebar';
import { authenticatedFetch } from '../utils/auth';

const answer = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const ROOT_SESSION = { me: { id: 'p0', role: 'admin', handle: 'root-person' }, scopes: ['root'], loading: false };
const OPERATOR_SESSION = { me: { id: 'p-op', role: 'operator', handle: 'olga' }, scopes: ['principals:read', 'principals:admin', 'tasks:read'], loading: false };
const READER_SESSION = { me: { id: 'p-ed', role: 'editor', handle: 'eli' }, scopes: ['principals:read', 'tasks:read'], loading: false };
const PLAIN_SESSION = { me: { id: 'p-u', role: 'user', handle: 'pat' }, scopes: ['tasks:read'], loading: false };
const MANAGED = { id: 'g-1', name: 'Platform', memberCount: 4, featured: true, role: 'owner' };

beforeEach(() => {
  pluginAdminAnswer.mockResolvedValue(answer(403, { error: 'Forbidden' }));
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

async function renderSettled() {
  render(<MemoryRouter><Sidebar connected /></MemoryRouter>);
  await waitFor(() => expect(vi.mocked(authenticatedFetch).mock.calls.some(([url]) => String(url).endsWith('/principals/me/lenses'))).toBe(true));
  await waitFor(() => expect(vi.mocked(authenticatedFetch).mock.calls.some(([url]) => String(url).endsWith('/plugin-admin'))).toBe(true));
  // Let the answers land.
  for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('the Administration link follows the board\'s answers, never the lens (slice ADM-S4)', () => {
  test('there is no Administration group: one link, immediately above Settings', async () => {
    useMyPrincipal.mockReturnValue(ROOT_SESSION);
    lensAnswer.mockResolvedValue(answer(200, { lenses: ['member', 'admin'], admin: true }));
    await renderSettled();
    const link = await screen.findByRole('link', { name: 'Administration' });
    expect(link).toHaveAttribute('href', '/admin');
    expect(screen.getAllByRole('link', { name: 'Administration' })).toHaveLength(1);
    expect(link.nextElementSibling).toBe(screen.getByRole('link', { name: 'Settings' }));
    expect(screen.queryByRole('button', { name: 'Administration' })).not.toBeInTheDocument();
    for (const gone of ['Directory', 'Groups', 'People', 'Access', 'Advanced']) {
      expect(screen.queryByRole('link', { name: gone }), gone).not.toBeInTheDocument();
    }
    expect(screen.getByRole('navigation', { name: 'Main navigation' }).contains(link)).toBe(false);
  });

  test('root with a member lens answer is offered the Administration link: the board\'s answers decide, not the lens', async () => {
    useMyPrincipal.mockReturnValue(ROOT_SESSION);
    lensAnswer.mockResolvedValue(answer(200, { lenses: ['member'], admin: false }));
    await renderSettled();
    expect(await screen.findByRole('link', { name: 'Administration' })).toHaveAttribute('href', '/admin');
  });

  test('an operator, whose lens answer is a member\'s, is offered the Administration link', async () => {
    useMyPrincipal.mockReturnValue(OPERATOR_SESSION);
    lensAnswer.mockResolvedValue(answer(200, { lenses: ['member'], admin: false }));
    await renderSettled();
    expect(await screen.findByRole('link', { name: 'Administration' })).toHaveAttribute('href', '/admin');
  });

  test('the admin lens alone offers no Administration link to a session below the floor', async () => {
    useMyPrincipal.mockReturnValue(PLAIN_SESSION);
    lensAnswer.mockResolvedValue(answer(200, { lenses: ['member', 'admin'], admin: true }));
    await renderSettled();
    expect(screen.getByRole('link', { name: 'Tasks' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Administration' })).not.toBeInTheDocument();
  });

  test('a principals:read member below the floor is offered no Administration link (Q-A C)', async () => {
    useMyPrincipal.mockReturnValue(READER_SESSION);
    lensAnswer.mockResolvedValue(answer(200, { lenses: ['member'], admin: false }));
    await renderSettled();
    expect(screen.getByRole('link', { name: 'Tasks' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Administration' })).not.toBeInTheDocument();
  });
});

describe('the manager lens offers My team, from the server\'s answer', () => {
  test('the server says manager with readable rows: My team is drawn', async () => {
    useMyPrincipal.mockReturnValue(PLAIN_SESSION);
    lensAnswer.mockResolvedValue(answer(200, { lenses: ['member', 'manager'], admin: false, manager: { stewardedGroups: [MANAGED] } }));
    await renderSettled();
    expect(await screen.findByRole('link', { name: 'My team' })).toHaveAttribute('href', '/team');
    expect(screen.getByRole('link', { name: 'Tasks' })).toBeInTheDocument();
  });

  test('an answer without the manager lens draws no My team', async () => {
    useMyPrincipal.mockReturnValue(ROOT_SESSION);
    lensAnswer.mockResolvedValue(answer(200, { lenses: ['member', 'admin'], admin: true }));
    await renderSettled();
    expect(screen.getByRole('link', { name: 'Tasks' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'My team' })).not.toBeInTheDocument();
  });

  for (const [label, outcome] of [
    ['a refused read', () => Promise.resolve(answer(403, { error: 'Forbidden' }))],
    ['a board without the route', () => Promise.resolve(answer(404, { error: 'Not Found' }))],
    ['a network failure', () => Promise.reject(new Error('offline'))],
    ['an unreadable body', () => Promise.resolve({ ok: true, status: 200, json: async () => { throw new Error('not json'); } })],
    ['a body that claims manager without the lens', () => Promise.resolve(answer(200, { lenses: ['member'], admin: false, manager: { stewardedGroups: [MANAGED] } }))],
  ] as const) {
    test(`${label} draws the member sections and no My team`, async () => {
      useMyPrincipal.mockReturnValue(PLAIN_SESSION);
      lensAnswer.mockImplementation(outcome);
      await renderSettled();
      expect(screen.getByRole('link', { name: 'Tasks' })).toBeInTheDocument();
      expect(screen.queryByRole('link', { name: 'My team' })).not.toBeInTheDocument();
    });
  }
});

describe('AM2-4: Access map sidebar entry follows principals:read', () => {
  test('renders /access-map link for READER_SESSION (principals:read) and ROOT_SESSION, omits for PLAIN_SESSION', async () => {
    lensAnswer.mockResolvedValue(answer(200, { lenses: ['member'], admin: false }));

    useMyPrincipal.mockReturnValue(READER_SESSION);
    await renderSettled();
    expect(screen.getByRole('link', { name: 'Access map' })).toHaveAttribute('href', '/access-map');
    expect(document.querySelector('.nav-group--flat')?.contains(screen.getByRole('link', { name: 'Access map' }))).toBe(false);

    cleanup();
    useMyPrincipal.mockReturnValue(ROOT_SESSION);
    await renderSettled();
    expect(screen.getByRole('link', { name: 'Access map' })).toHaveAttribute('href', '/access-map');
    expect(document.querySelector('.nav-group--flat')?.contains(screen.getByRole('link', { name: 'Access map' }))).toBe(false);

    cleanup();
    useMyPrincipal.mockReturnValue(PLAIN_SESSION);
    await renderSettled();
    expect(screen.queryByRole('link', { name: 'Access map' })).not.toBeInTheDocument();
  });
});
