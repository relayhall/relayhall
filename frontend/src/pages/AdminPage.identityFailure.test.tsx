// @vitest-environment jsdom
/**
 * A FAILED IDENTITY READ IN THE ADMINISTRATION SHELL (beta.169 rehearsal F1;
 * review l29 R1 B1, a product bug in beta.169).
 *
 * THE BUG. When `GET /principals/me` failed with anything but 401 (the
 * API-wide limiter's 429, a 502/503 while the backend restarts, a network
 * error), `useMyPrincipal` set `failed` and left no scopes. The shell never
 * read the flag and never asked again, so every guard refused: a member, and
 * root too, saw "This page isn't available" on a page they may use, until a
 * manual reload.
 *
 * THE FIX, pinned here over the production shell, the generated guarded
 * children, the real `useMyPrincipal` and the real plugin-admin probe (only
 * `authenticatedFetch` is faked; fake timers):
 *  - the shell shows ADM-S3's failure state, "Administration could not be
 *    loaded" with Retry, never the refusal, and still mounts no page or menu on
 *    any `/admin` path (fail closed);
 *  - it asks again by itself, at most twice per mount, after 1 s and then 3 s,
 *    never sooner than `Retry-After`, and not at all when `Retry-After` is over
 *    60 s; so one 429 needs no click, and a refusing board is asked at most
 *    three times before a person decides;
 *  - Retry asks again, and a success then shows the page.
 *
 * CONTROL. `control.ignoreFailed` makes the shell receive `failed: false`
 * (the flag ignored, as in beta.169): the refusal page comes back.
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { AdminOverview, AdminShell } from './AdminPage';
import { AdminUnavailable, adminChildRoutes } from '../config/adminRoutes';
import {
  ADMIN_IDENTITY_AUTO_RETRIES, ADMIN_IDENTITY_RETRY_MAX_WAIT_MS, adminIdentityRetryDelayMs,
} from '../hooks/useAdminAudience';
import { retryAfterMsOf } from '../hooks/usePrincipals';

vi.mock('../contexts/PluginContext', () => ({
  usePlugins: () => ({ loading: false, pluginRoutes: [], plugins: [], pluginSidebarItems: [] }),
}));
vi.mock('../contexts/RelayHallConfigContext', () => ({
  useRelayHallConfig: () => ({ config: { features: { auditLog: true } } }),
}));

/** The control: the shell is told the read did not fail. */
const control = { ignoreFailed: false };
vi.mock('../hooks/useAdminAudience', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../hooks/useAdminAudience')>();
  return {
    ...actual,
    useAdminAudience: () => {
      const live = actual.useAdminAudience();
      return control.ignoreFailed ? { ...live, failed: false } : live;
    },
  };
});

type Answer = { status: number; body?: unknown; retryAfter?: string } | 'network-error';
const plan: { me: Answer[]; probe: Answer[] } = { me: [], probe: [] };
const requests: { url: string; at: number }[] = [];
let clock = 0;

vi.mock('../utils/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/auth')>()),
  authenticatedFetch: (url: string) => fakeBoard(url),
}));

const MEMBER_ME = {
  principal: { id: 'p-member', handle: 'member', kind: 'human', role: 'user' },
  scopes: ['principals:read', 'tasks:read'],
  delegableScopes: [],
  settingsSurfaces: [{ key: 'settings.access-manager', visible: true }, { key: 'settings.identities', visible: false }],
  // E1191 (R-10): the board answers the plugin-admin question here; the shell
  // asks `GET /plugin-admin` only on a board without the field.
  pluginAdministrator: false,
};
const ROOT_ME = { ...MEMBER_ME, principal: { ...MEMBER_ME.principal, id: 'p-root', role: 'admin' }, scopes: ['root'], pluginAdministrator: true };
const { pluginAdministrator: _omitted, ...OLDER_BOARD_MEMBER_ME } = MEMBER_ME;
const OK_MEMBER: Answer = { status: 200, body: MEMBER_ME };

const ANSWER_MS = 300;

function later(a: Answer): Promise<Response> {
  return new Promise((resolve, reject) => {
    setTimeout(() => {
      if (a === 'network-error') { reject(new TypeError('Failed to fetch')); return; }
      const headers = { get: (name: string) => (name.toLowerCase() === 'retry-after' ? a.retryAfter ?? null : null) };
      resolve({ status: a.status, ok: a.status >= 200 && a.status < 300, headers, json: async () => a.body } as unknown as Response);
    }, ANSWER_MS);
  });
}

function fakeBoard(url: string): Promise<Response> {
  requests.push({ url, at: clock });
  if (url.endsWith('/principals/me')) return later(plan.me.shift() ?? OK_MEMBER);
  if (url.endsWith('/plugin-admin')) return later(plan.probe.shift() ?? { status: 403, body: {} });
  return Promise.reject(new Error(`unexpected request: ${url}`));
}

beforeEach(() => {
  vi.useFakeTimers();
  plan.me = []; plan.probe = []; requests.length = 0; clock = 0; control.ignoreFailed = false;
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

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

async function settle() {
  await act(async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); });
}
/**
 * Advance in short steps, letting React commit between them: the re-ask is
 * scheduled by an effect after the failure renders, as in the browser.
 */
async function advanceTo(ms: number) {
  while (clock < ms) {
    const step = Math.min(250, ms - clock);
    await act(async () => { await vi.advanceTimersByTimeAsync(step); });
    clock += step;
    await settle();
  }
}

const meAsks = () => requests.filter((r) => r.url.endsWith('/principals/me'));
const seen = () => ({
  failure: screen.queryByText(/Administration could not be loaded/) !== null,
  retry: screen.queryByRole('button', { name: 'Retry' }) !== null,
  refusal: screen.queryByText(/This page isn.t available/) !== null,
  page: screen.queryByTestId('admin-page')?.textContent ?? null,
  menu: screen.queryByRole('navigation', { name: 'Administration sections' }) !== null,
});
const FAILURE = { failure: true, retry: true, refusal: false, page: null, menu: false };

describe('one failed identity read, then the board answers: no click needed', () => {
  test.each<[string, Answer]>([
    ['429 RATE_LIMITED', { status: 429, body: { code: 'RATE_LIMITED' } }],
    ['503 from a restarting backend', { status: 503, body: {} }],
    ['a network error', 'network-error'],
  ])('member on /admin/directory, /principals/me first answers %s', async (_label, first) => {
    plan.me = [first];
    renderAt('/admin/directory');
    await settle();
    await advanceTo(ANSWER_MS);
    // The failure state, never the refusal; no page, no menu.
    expect(seen()).toEqual(FAILURE);
    // Asked again by itself after 1 s; the second answer is the page.
    await advanceTo(ANSWER_MS + 999);
    expect(meAsks()).toHaveLength(1);
    await advanceTo(ANSWER_MS + 1000);
    expect(meAsks()).toHaveLength(2);
    await advanceTo(ANSWER_MS + 1000 + ANSWER_MS);
    expect(seen()).toEqual({ failure: false, retry: false, refusal: false, page: 'Directory page', menu: false });
    // And nothing more is asked.
    await advanceTo(600_000);
    expect(meAsks()).toHaveLength(2);
  });

  test('root on /admin/groups, first answer 503, then 200: the page in the Administration frame', async () => {
    plan.me = [{ status: 503, body: {} }, { status: 200, body: ROOT_ME }];
    plan.probe = [{ status: 200, body: { plugins: [] } }];
    renderAt('/admin/groups');
    await settle();
    await advanceTo(ANSWER_MS);
    expect(seen()).toEqual(FAILURE);
    await advanceTo(60_300);
    expect(seen().page).toBe('Groups page');
    expect(seen().refusal).toBe(false);
    expect(seen().menu).toBe(true);
  });

  test('a 429 with Retry-After: 5 is asked again no sooner than 5 s', async () => {
    plan.me = [{ status: 429, body: { code: 'RATE_LIMITED' }, retryAfter: '5' }];
    renderAt('/admin/groups');
    await settle();
    await advanceTo(ANSWER_MS);
    expect(seen()).toEqual(FAILURE);
    await advanceTo(ANSWER_MS + 4_999);
    expect(meAsks()).toHaveLength(1);
    await advanceTo(ANSWER_MS + 5_000);
    expect(meAsks()).toHaveLength(2);
    expect(meAsks()[1].at - meAsks()[0].at).toBeGreaterThanOrEqual(5_000);
    await advanceTo(ANSWER_MS + 5_000 + ANSWER_MS);
    expect(seen().page).toBe('Groups page');
  });
});

describe('a board that keeps refusing: the re-ask is bounded, then Retry decides', () => {
  test('three refusals: exactly two automatic re-asks, then the failure state stays until Retry, and success shows the page', async () => {
    plan.me = [{ status: 503, body: {} }, { status: 429, body: {} }, 'network-error', OK_MEMBER];
    renderAt('/admin/directory');
    await settle();
    await advanceTo(600_000);
    // Initial read + ADMIN_IDENTITY_AUTO_RETRIES re-asks, no more in ten minutes.
    expect(meAsks()).toHaveLength(1 + ADMIN_IDENTITY_AUTO_RETRIES);
    expect(ADMIN_IDENTITY_AUTO_RETRIES).toBe(2);
    expect(seen()).toEqual(FAILURE);
    // Success after Retry.
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await settle();
    expect(meAsks()).toHaveLength(4);
    await advanceTo(600_000 + ANSWER_MS);
    expect(seen()).toEqual({ failure: false, retry: false, refusal: false, page: 'Directory page', menu: false });
  });

  test('a Retry-After longer than 60 s is not waited out automatically: one read, the failure state and Retry', async () => {
    plan.me = [{ status: 429, body: { code: 'RATE_LIMITED' }, retryAfter: '61' }];
    renderAt('/admin/directory');
    await settle();
    await advanceTo(600_000);
    expect(meAsks()).toHaveLength(1);
    expect(seen()).toEqual(FAILURE);
  });

  test('every /admin path renders the same failure: closed, no page and no menu', async () => {
    const html = new Set<string>();
    for (const path of ['/admin', '/admin/directory', '/admin/groups', '/admin/identities', '/admin/nowhere']) {
      plan.me = [{ status: 503, body: {} }, { status: 503, body: {} }, { status: 503, body: {} }];
      clock = 0;
      const view = renderAt(path);
      await settle();
      await advanceTo(600_000);
      expect(seen(), path).toEqual(FAILURE);
      expect(screen.getByRole('heading', { level: 1, name: 'Administration' }), path).toBeInTheDocument();
      expect(view.container.querySelector('.route-unavailable'), path).toBeNull();
      html.add(view.container.innerHTML);
      cleanup();
    }
    expect(html.size).toBe(1);
  });

  test('negative control: on an older board, identity 200 and an erroring probe show the page (the probe is not the cause)', async () => {
    plan.me = [{ status: 200, body: OLDER_BOARD_MEMBER_ME }];
    plan.probe = ['network-error'];
    renderAt('/admin/directory');
    await settle();
    // E1191: the probe is asked once the identity answered (and the render
    // that notices it), and answers after it.
    await advanceTo(4 * ANSWER_MS);
    expect(requests.filter((r) => r.url.endsWith('/plugin-admin'))).toHaveLength(1);
    expect(seen().page).toBe('Directory page');
    expect(seen().refusal).toBe(false);
  });

  test('E1191: a board that answers pluginAdministrator is never probed, through failures and re-asks', async () => {
    plan.me = [{ status: 503, body: {} }, OK_MEMBER];
    renderAt('/admin/directory');
    await settle();
    await advanceTo(600_000);
    expect(seen().page).toBe('Directory page');
    expect(requests.filter((r) => r.url.endsWith('/plugin-admin'))).toHaveLength(0);
  });
});

describe('the bound, as numbers', () => {
  test('adminIdentityRetryDelayMs: two re-asks, back-off 1 s then 3 s, Retry-After respected up to 60 s', () => {
    expect(adminIdentityRetryDelayMs(0, null)).toBe(1_000);
    expect(adminIdentityRetryDelayMs(1, null)).toBe(3_000);
    expect(adminIdentityRetryDelayMs(2, null)).toBeNull();
    expect(adminIdentityRetryDelayMs(-1, null)).toBeNull();
    expect(adminIdentityRetryDelayMs(0, 0)).toBe(1_000);
    expect(adminIdentityRetryDelayMs(0, 5_000)).toBe(5_000);
    expect(adminIdentityRetryDelayMs(1, 2_000)).toBe(3_000);
    expect(adminIdentityRetryDelayMs(0, ADMIN_IDENTITY_RETRY_MAX_WAIT_MS)).toBe(60_000);
    expect(adminIdentityRetryDelayMs(0, ADMIN_IDENTITY_RETRY_MAX_WAIT_MS + 1)).toBeNull();
  });

  test('retryAfterMsOf reads delay-seconds and an HTTP date, and nothing else', () => {
    const res = (value: string | null) => ({ headers: { get: (name: string) => (name === 'Retry-After' ? value : null) } });
    expect(retryAfterMsOf(res('5'))).toBe(5_000);
    expect(retryAfterMsOf(res(' 0 '))).toBe(0);
    expect(retryAfterMsOf(res(new Date(Date.now() + 10_000).toUTCString()))).toBeGreaterThan(8_000);
    expect(retryAfterMsOf(res(new Date(Date.now() - 10_000).toUTCString()))).toBe(0);
    expect(retryAfterMsOf(res('soon'))).toBeNull();
    expect(retryAfterMsOf(res('-3'))).toBeNull();
    expect(retryAfterMsOf(res(null))).toBeNull();
    expect(retryAfterMsOf({})).toBeNull();
    expect(retryAfterMsOf(undefined)).toBeNull();
  });
});

describe('control: the shell ignores the failed flag (beta.169)', () => {
  test('the refusal page comes back on a permitted direct link', async () => {
    control.ignoreFailed = true;
    plan.me = [{ status: 503, body: {} }, { status: 503, body: {} }, { status: 503, body: {} }];
    renderAt('/admin/directory');
    await settle();
    await advanceTo(600_000);
    expect(seen()).toEqual({ failure: false, retry: false, refusal: true, page: null, menu: false });
  });
});
