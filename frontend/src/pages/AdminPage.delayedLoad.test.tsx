// @vitest-environment jsdom
/**
 * A MEMBER'S DIRECT LINK INTO THE ADMINISTRATION SHELL, WITH A SLOW BOARD
 * (card 5f1e5cdb, slice ADM-S1; the beta.169 rehearsal's finding F1).
 *
 * WHAT HAPPENED. On the first member run of the rehearsal, the direct links
 * `/admin/directory` and `/admin/groups` showed "This page isn't available",
 * with no h1 and no section menu, about 1.7 s after navigation. Twelve later
 * loads showed the page alone. The first reading on record was a check that
 * read the page while the audience was still loading; THIS FILE SHOWS THAT
 * READING IS WRONG (the loading state is "Loading…", not the refusal). Review
 * l29 R1 (B1) found the cause: F1 WAS A PRODUCT BUG. A failed identity read
 * (429, 502/503, a network error) left the shell's audience empty and the
 * guard refusing for good. The failing orderings and the fix are pinned in
 * `AdminPage.identityFailure.test.tsx`.
 *
 * WHAT THIS PINS, over the production shell (`AdminShell`, the generated
 * guarded children, the in-shell catch-all, mounted as `App.tsx` mounts them),
 * the real `useMyPrincipal` and the real plugin-admin probe, with only the
 * network faked: `GET /principals/me` and `GET /plugin-admin` each answer
 * after a delay (fake timers).
 *
 *  (a) DURING THE WAIT the member sees exactly what design 5.3 prescribes: the
 *      unknown-path page in its LOADING state ("Loading…", the same markup as
 *      `RouteUnavailablePage` with `pluginsLoading`), no h1, no menu, no page.
 *      It is NOT the "This page isn't available" text: that text is the
 *      refusal, drawn only after the audience has resolved.
 *  (b) AFTER BOTH ANSWER the member sees the page alone: its own heading, no
 *      Administration header and no section menu (Q-A option C).
 *
 * Both answers must be in before anything decides: with the two delays
 * staggered, the half-answered window is still the loading state.
 *
 * CONTROL. `control.frozen` makes the shell keep the audience of its first
 * render, i.e. never re-render after the load; the same (b) check must then
 * report the page missing. Run against the real source instead (the shell
 * reading `useRef(useAdminAudience()).current`), the (b) tests go red; the
 * lane result records that run.
 *
 * The page elements are stubs with the entry's own label: the guard, the
 * frame and the shell are the production ones; the Groups and Directory pages'
 * own data loads are not under test here (`AdminMovedPages.test.tsx`).
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { AdminOverview, AdminShell } from './AdminPage';
import { AdminUnavailable, adminChildRoutes } from '../config/adminRoutes';
import { RouteUnavailablePage } from './RouteUnavailablePage';

vi.mock('../contexts/PluginContext', () => ({
  usePlugins: () => ({ loading: false, pluginRoutes: [], plugins: [], pluginSidebarItems: [] }),
}));

vi.mock('../contexts/RelayHallConfigContext', () => ({
  useRelayHallConfig: () => ({ config: { features: { auditLog: true } } }),
}));

/** The control: the shell keeps the audience of its first render. */
const control = { frozen: false };
vi.mock('../hooks/useAdminAudience', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../hooks/useAdminAudience')>();
  const { useRef } = await import('react');
  return {
    ...actual,
    useAdminAudience: () => {
      const live = actual.useAdminAudience();
      const first = useRef(live);
      return control.frozen ? first.current : live;
    },
  };
});

const delays = { identity: 1500, probe: 1500 };
const requests: string[] = [];

vi.mock('../utils/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/auth')>()),
  authenticatedFetch: (url: string) => fakeBoard(url),
}));

/** The member of the rehearsal: role user, `principals:read`, no catalogue surface. */
const MEMBER_ME = {
  principal: { id: 'p-member', handle: 'member', kind: 'human', role: 'user' },
  scopes: ['principals:read', 'tasks:read'],
  delegableScopes: [],
  settingsSurfaces: ['settings.identities', 'settings.access-grants', 'settings.services', 'settings.appearance']
    .map((key) => ({ key, visible: false })),
  // E1191 (R-10): the board answers the plugin-admin question here, so the
  // shell does not ask `GET /plugin-admin`. An older board without the field
  // is probed after the identity read (the staggered test below).
  pluginAdministrator: false,
};
/** The same member on a board older than E1191: no `pluginAdministrator`. */
const { pluginAdministrator: _omitted, ...OLDER_BOARD_MEMBER_ME } = MEMBER_ME;
const board = { older: false };

function respond(status: number, body: unknown): Response {
  return { status, ok: status >= 200 && status < 300, json: async () => body } as unknown as Response;
}

function later<T>(ms: number, value: T): Promise<T> {
  return new Promise((resolve) => { setTimeout(() => resolve(value), ms); });
}

function fakeBoard(url: string): Promise<Response> {
  requests.push(url);
  if (url.endsWith('/principals/me')) return later(delays.identity, respond(200, board.older ? OLDER_BOARD_MEMBER_ME : MEMBER_ME));
  // The board refuses a member plugin administration.
  if (url.endsWith('/plugin-admin')) return later(delays.probe, respond(403, { code: 'FORBIDDEN', error: 'Forbidden' }));
  return Promise.reject(new Error(`unexpected request: ${url}`));
}

beforeEach(() => {
  vi.useFakeTimers();
  control.frozen = false;
  board.older = false;
  delays.identity = 1500;
  delays.probe = 1500;
  requests.length = 0;
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/admin" element={<AdminShell />}>
          <Route index element={<AdminOverview />} />
          {adminChildRoutes((entry) => <h1 data-testid="admin-page">{`${entry.label} page`}</h1>)}
          <Route path="*" element={<AdminUnavailable />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

/** Let resolved promises and the state updates they cause land. */
async function settle(): Promise<void> {
  await act(async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); });
}

async function advanceTo(ms: number, from: { at: number }): Promise<void> {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms - from.at); });
  from.at = ms;
  await settle();
}

/** What the member sees, in the words of the rehearsal's check. */
function seen() {
  return {
    loading: screen.queryByRole('status') !== null && screen.queryByText('Loading…') !== null,
    unavailable: screen.queryByText(/This page isn.t available/) !== null,
    h1: screen.queryAllByRole('heading', { level: 1 }).map((heading) => heading.textContent),
    page: screen.queryByTestId('admin-page')?.textContent ?? null,
    menu: screen.queryByRole('navigation', { name: 'Administration sections' }) !== null,
  };
}

const LOADING = { loading: true, unavailable: false, h1: [], page: null, menu: false };

/** Design 5.3: the unknown-path page's loading state, exactly. */
function loadingMarkup(): string {
  const view = render(<MemoryRouter><RouteUnavailablePage pluginsLoading /></MemoryRouter>);
  const html = view.container.innerHTML;
  view.unmount();
  return html;
}

const LINKS: ReadonlyArray<[string, string]> = [['/admin/directory', 'Directory'], ['/admin/groups', 'Groups']];

describe('F1: a member on a direct link while identity and the plugin-admin probe are slow (1500 ms each)', () => {
  test.each(LINKS)('%s: (a) the loading state of the unknown-path page during the wait, (b) the page alone after it', async (path, label) => {
    const expectedLoading = loadingMarkup();
    const view = renderAt(path);
    const clock = { at: 0 };
    await settle();

    // (a) During the wait, sampled at 0, 300, 1000 and 1499 ms.
    for (const at of [0, 300, 1000, 1499]) {
      if (at > clock.at) await advanceTo(at, clock);
      expect(seen(), `${path} at ${at} ms`).toEqual(LOADING);
      expect(view.container.innerHTML, `${path} at ${at} ms`).toBe(expectedLoading);
    }

    // (b) Both answer at 1500 ms: the page alone, no Administration header, no menu.
    await advanceTo(1500, clock);
    expect(seen(), `${path} after both answered`).toEqual({
      loading: false, unavailable: false, h1: [`${label} page`], page: `${label} page`, menu: false,
    });
    expect(screen.queryByRole('heading', { name: 'Administration' })).not.toBeInTheDocument();

    // And it stays: no late refusal.
    await advanceTo(10_000, clock);
    expect(seen().page, `${path} at 10 s`).toBe(`${label} page`);
    expect(seen().unavailable).toBe(false);

    // The shell asked the board once for its identity, and (E1191) never for
    // the plugin-admin probe: /principals/me already answered it.
    expect(requests.filter((url) => url.endsWith('/principals/me'))).toHaveLength(1);
    expect(requests.filter((url) => url.endsWith('/plugin-admin'))).toHaveLength(0);
  });

  test.each([
    // E1191: the current board answers both questions on /principals/me.
    ['a current board, identity at 2500 ms', false, 2500, 0, 2500],
    // An older board: the probe is asked once identity answered (1500 ms, and
    // the render that notices it, which under these fake timers lands at the
    // next sample) and answers 700 ms after it was asked.
    ['an older board, identity at 1500 ms then the probe', true, 1500, 700, 3500],
  ])('with the answers staggered (%s), the half-answered window is still the loading state', async (_order, older, identity, probe, doneAt) => {
    board.older = older;
    delays.identity = identity;
    delays.probe = probe;
    renderAt('/admin/groups');
    const clock = { at: 0 };
    await settle();
    await advanceTo(2000, clock);
    expect(seen(), 'one of the two has answered').toEqual(LOADING);
    await advanceTo(doneAt, clock);
    expect(seen()).toEqual({ loading: false, unavailable: false, h1: ['Groups page'], page: 'Groups page', menu: false });
  });
});

describe('control: a shell that never re-renders after the load', () => {
  test('the (b) check reports the page missing', async () => {
    control.frozen = true;
    renderAt('/admin/groups');
    const clock = { at: 0 };
    await settle();
    await advanceTo(1499, clock);
    expect(seen()).toEqual(LOADING);
    await advanceTo(10_000, clock);
    // Both answers are in, and the member is still on the loading state: the
    // (b) expectation above would fail on exactly this output.
    expect(requests).toHaveLength(1);
    expect(seen()).toEqual(LOADING);
    expect(seen().page).toBeNull();
  });
});
