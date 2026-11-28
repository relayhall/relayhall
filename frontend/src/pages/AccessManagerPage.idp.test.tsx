// @vitest-environment jsdom
/**
 * AccessManagerPage — the Identity-provider surface (RH-P5.SSO.W2, owner D5).
 * Since card 94e78d19 (slice ADM-S3) the editor is on the Directory page, with
 * the root mount it had in the Access manager, so these render that page.
 *
 * What these pin:
 *  - the section is ROOT-ONLY, matching the backend: the whole
 *    /identity-providers family sits behind the root sentinel in the scope map
 *    and mints no scope family of its own (A23.6). A surface that rendered for
 *    a non-root Account would promise an authority the routes refuse;
 *  - the two ratified declarations are VISIBLE, and the absent
 *    subject-immutable guarantee is loud rather than merely unmarked — an
 *    operator reading this table is deciding what the deployment trusts;
 *  - discovery health is reported honestly: a cache that has never been warmed
 *    is not the same claim as a provider that is down, and the surface must not
 *    conflate them.
 */
import '@testing-library/jest-dom/vitest';
import { readFileSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, test, vi } from 'vitest';

const useMyPrincipal = vi.fn();
const usePrincipals = vi.fn();
vi.mock('../hooks/usePrincipals', () => ({
  useMyPrincipal: () => useMyPrincipal(),
  usePrincipals: () => usePrincipals(),
}));

const fetchCalls: Array<{ url: string; options?: RequestInit }> = [];
const routes = new Map<string, unknown>();
vi.mock('../utils/auth', () => ({
  authenticatedFetch: vi.fn(async (url: string, options?: RequestInit) => {
    fetchCalls.push({ url, options });
    for (const [prefix, body] of routes) {
      // A body carrying `__status` is a refusal, as the root-ceilinged route
      // answers a session that is not root.
      const refused = (body as { __status?: number } | null)?.__status;
      if (url.includes(prefix)) return { ok: !refused, status: refused ?? 200, json: async () => body };
    }
    return { ok: true, status: 200, json: async () => ({ success: true }) };
  }),
  auth: { getToken: () => 't', clearToken: () => {} },
}));

import { DirectoryPage } from './DirectoryPage';

const IMMUTABLE = {
  id: '11111111-0000-4000-8000-000000000001',
  name: 'Estate SSO',
  issuer: 'https://idp.example.test/application/o/relayhall',
  status: 'active',
  provisioningMode: 'invited',
  clientAuthMethod: 'client_secret_basic',
  hasClientSecret: true,
  subjectImmutable: true,
};

const RISKY = {
  ...IMMUTABLE,
  id: '22222222-0000-4000-8000-000000000002',
  name: 'Lab SSO',
  subjectImmutable: false,
  allowPrivateIssuerAddress: true,
};

function seed(providers: unknown[]) {
  routes.clear();
  fetchCalls.length = 0;
  // Ordered longest-prefix-first is not needed here: only one identity route
  // is seeded per test, and the detail route is added where a test needs it.
  routes.set('/identity-providers', { identityProviders: providers });
  usePrincipals.mockReturnValue({ principals: [] });
}

function asRoot() {
  useMyPrincipal.mockReturnValue({
    me: { id: 'p-root', handle: 'owner', kind: 'human', role: 'orchestrator' },
    scopes: ['root'],
    loading: false,
  });
}

function asNonRoot() {
  useMyPrincipal.mockReturnValue({
    me: { id: 'p-user', handle: 'casey', kind: 'human', role: 'user' },
    scopes: ['tasks:read'],
    loading: false,
  });
}

const renderPage = () => render(
  <MemoryRouter><DirectoryPage /></MemoryRouter>,
);

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('the Identity-provider surface is root-only, like the routes', () => {
  test('root sees it', async () => {
    asRoot();
    seed([IMMUTABLE]);
    renderPage();
    expect(await screen.findByRole('heading', { name: /Identity providers/i })).toBeInTheDocument();
    expect(await screen.findByText('Estate SSO')).toBeInTheDocument();
  });

  test('a non-root Account does not, and the page still renders', async () => {
    asNonRoot();
    seed([IMMUTABLE]);
    // The route's own root ceiling refuses a non-root session (A23.6).
    routes.set('/identity-providers', { __status: 403, error: 'Forbidden' });
    renderPage();
    // The control: the Directory page renders for this session, so the
    // absence below is the editor's root gate and not a page that failed to
    // mount.
    expect(await screen.findByRole('heading', { level: 1, name: 'Directory' })).toBeInTheDocument();
    await waitFor(() => expect(fetchCalls.some((call) => call.url.includes('/directory-group-references'))).toBe(true));
    expect(screen.queryByRole('heading', { name: /Identity providers/i })).not.toBeInTheDocument();
    // Only the Directory page's own list read, which the route refused: the
    // editor never mounted, so it asked nothing of its own.
    expect(fetchCalls.filter((call) => call.url.includes('/identity-providers')).map((call) => call.url.replace(/^.*\/identity-providers/, '/identity-providers')))
      .toEqual(['/identity-providers']);
  });
});

describe('the ratified declarations are visible', () => {
  test('an immutable-subject provider says so', async () => {
    asRoot();
    seed([IMMUTABLE]);
    renderPage();
    expect(await screen.findByText('subjects immutable')).toBeInTheDocument();
  });

  test('a provider without the guarantee is loud, not merely unmarked', async () => {
    asRoot();
    seed([RISKY]);
    renderPage();
    expect(await screen.findByText(/subjects NOT declared immutable/i)).toBeInTheDocument();
    expect(await screen.findByText(/private issuer address permitted/i)).toBeInTheDocument();
  });

  test('a provider that has not been granted the private-address exception carries no such badge', async () => {
    // The negative control for the badge above: it tracks the field, and is
    // not simply always rendered.
    asRoot();
    seed([IMMUTABLE]);
    renderPage();
    await screen.findByText('Estate SSO');
    expect(screen.queryByText(/private issuer address permitted/i)).not.toBeInTheDocument();
  });
});

describe('discovery health is reported honestly', () => {
  test('says it has not been checked rather than implying a state', async () => {
    asRoot();
    seed([IMMUTABLE]);
    renderPage();
    expect(await screen.findByText(/not checked this session/i)).toBeInTheDocument();
  });

  test('a warmed cache reports when, and a cold one says cold rather than down', async () => {
    asRoot();
    seed([IMMUTABLE]);
    // The detail route answers with metadata warmed and JWKS still cold: the
    // two are separate facts and the surface must not merge them.
    routes.set(`/identity-providers/${IMMUTABLE.id}`, {
      identityProvider: IMMUTABLE,
      health: { metadataFetchedAt: Date.UTC(2026, 7, 30, 12, 0, 0), jwksFetchedAt: null },
    });
    renderPage();
    await screen.findByText('Estate SSO');
    await userEvent.click(screen.getByRole('button', { name: /Check connection/i }));

    await waitFor(() => {
      expect(screen.getByText(/jwks never — cache cold/i)).toBeInTheDocument();
    });
    expect(screen.getByText(/^metadata /i)).toBeInTheDocument();
    expect(fetchCalls.some((call) => call.url.includes('/test-connection'))).toBe(true);
  });
});

describe('the W4 directory-provisioning facts are visible (A24 binding, SSO-R8 heartbeat)', () => {
  test('an Identity provider with a SCIM client and a heartbeat interval says both', async () => {
    asRoot();
    seed([{ ...IMMUTABLE, provisioningMode: 'directory', scimClientPrincipalId: 'p-scim-account', scimHeartbeatIntervalHours: 6 }]);
    renderPage();
    expect(await screen.findByText('SCIM client bound')).toBeInTheDocument();
    expect(screen.getByText(/directory push expected every 6 h/i)).toBeInTheDocument();
    expect(screen.getByText(/active · directory/i)).toBeInTheDocument();
  });

  test('CONTROL: without them neither badge is rendered, and the row still is', async () => {
    asRoot();
    seed([IMMUTABLE]);
    renderPage();
    await screen.findByText('Estate SSO');
    expect(screen.queryByText('SCIM client bound')).not.toBeInTheDocument();
    expect(screen.queryByText(/directory push expected/i)).not.toBeInTheDocument();
  });
});

// E802 item 1: the Declarations badges overlapped the Discovery column and the
// three actions crowded, because the table borrowed the shared five-column
// template (a 90px Declarations track) and answered the viewport, not its own
// width. These pin the layout contract on the RENDERED rows with the page's own
// stylesheet applied.
describe('the Identity providers table lays out without overlap (E802 item 1)', () => {
  const css = readFileSync(resolvePath(__dirname, 'AccessManagerPage.css'), 'utf8');
  const withStyles = async (run: () => Promise<void>) => {
    const style = document.createElement('style');
    style.textContent = css;
    document.head.appendChild(style);
    try { await run(); } finally { style.remove(); }
  };
  const ruleBody = (selector: string) => {
    const match = new RegExp(`(^|\\n)${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\{([^}]*)\\}`).exec(css);
    expect(match, selector).not.toBeNull();
    return match![2];
  };

  test('every row, the header included, wears the table own template, and the table is a size container', async () => {
    asRoot();
    seed([IMMUTABLE, RISKY]);
    renderPage();
    const table = await screen.findByRole('table', { name: 'Identity providers' });
    expect(table).toHaveClass('axm-table--idp');
    const rows = within(table).getAllByRole('row');
    expect(rows).toHaveLength(3);
    for (const row of rows) expect(row).toHaveClass('axm-trow--idp');
    expect(ruleBody('.axm-table--idp')).toContain('container-type: inline-size');
    // Declarations takes the widest track; every flexible track keeps a pixel content floor.
    const template = /grid-template-columns: ([^;]+);/.exec(ruleBody('.axm-trow--idp'))![1];
    const tracks = template.match(/minmax\([^)]*\)/g)!;
    expect(tracks).toHaveLength(5);
    const fr = tracks.map((track) => Number((/([\d.]+)fr\)$/.exec(track) ?? ['', '0'])[1]));
    expect(Math.max(...fr)).toBe(fr[2]);
    expect(tracks.slice(0, 4).every((track) => /^minmax\(\d+px, [\d.]+fr\)$/.test(track))).toBe(true);
    // The collapse answers the table's width, never only the viewport.
    expect(css).toMatch(/@container \(max-width: \d+px\) \{\s*\.axm-trow--idp \{ grid-template-columns: repeat\(2, minmax\(0, 1fr\)\); \}/);
    expect(css).toMatch(/@container \(max-width: \d+px\) \{\s*\.axm-trow--idp \{ grid-template-columns: minmax\(0, 1fr\); \}/);
  });

  // The five-column template applies above the first container breakpoint. A
  // track whose content needs more than the track holds spills over its
  // neighbour (the Status pill covered Declarations at 1536px and wider). The
  // template's floors, the row's gaps and its side padding are derived from the
  // stylesheet here, so moving the breakpoint down or raising a floor without
  // moving the other turns this red.
  test('the five-column template never applies below the sum of its own track floors', () => {
    const tokens = readFileSync(resolvePath(__dirname, '../styles/variables.css'), 'utf8');
    const token = (name: string) => {
      const match = new RegExp(`${name}:\\s*([\\d.]+)rem`).exec(tokens);
      expect(match, name).not.toBeNull();
      return Number(match![1]) * 16;
    };
    const base = ruleBody('.axm-trow');
    const gap = token(/gap: var\((--space-\d+)\)/.exec(base)![1]);
    const sidePadding = token(/padding: var\(--space-\d+\) var\((--space-\d+)\)/.exec(base)![1]);
    const template = /grid-template-columns: ([^;]+);/.exec(ruleBody('.axm-trow--idp'))![1];
    const tracks = template.match(/minmax\([^)]*\)/g)!;
    const floors = tracks.map((track) => {
      const floor = /minmax\((\d+)px,/.exec(track);
      expect(floor, `${track} needs a pixel content floor`).not.toBeNull();
      return Number(floor![1]);
    });
    expect(floors).toHaveLength(5);
    const needed = floors.reduce((sum, floor) => sum + floor, 0) + gap * (floors.length - 1) + sidePadding * 2;
    const two = /@container \(max-width: (\d+)px\) \{\s*\.axm-trow--idp \{ grid-template-columns: repeat\(2, minmax\(0, 1fr\)\); \}/.exec(css)!;
    const one = /@container \(max-width: (\d+)px\) \{\s*\.axm-trow--idp \{ grid-template-columns: minmax\(0, 1fr\); \}/.exec(css)!;
    // 5 columns apply only ABOVE the first breakpoint, so it must be at least `needed`.
    expect(Number(two[1])).toBeGreaterThanOrEqual(needed);
    expect(Number(one[1])).toBeLessThan(Number(two[1]));
  });

  test('the Status pill fits its track in every layout state instead of keeping its max-content width', async () => {
    await withStyles(async () => {
      asRoot();
      seed([{ ...IMMUTABLE, provisioningMode: 'directory' }]);
      renderPage();
      const table = await screen.findByRole('table', { name: 'Identity providers' });
      const pill = table.querySelector<HTMLElement>('.axm-trow--idp > .axm-status')!;
      expect(pill.textContent).toContain('directory');
      expect(getComputedStyle(pill).width).not.toBe('max-content');
      expect(getComputedStyle(pill).maxWidth).toBe('100%');
      expect(getComputedStyle(pill).overflowWrap).toBe('anywhere');
    });
  });

  test('the declarations wrap inside their cell and the actions stack as one group', async () => {
    await withStyles(async () => {
      asRoot();
      seed([{ ...RISKY, loginGroupWhitelistEnabled: true, allowClaimMatching: true, retainIdToken: true }]);
      renderPage();
      const badge = await screen.findByText(/subjects NOT declared immutable/i);
      const cell = badge.closest('[role="cell"]') as HTMLElement;
      expect(getComputedStyle(cell).display).toBe('flex');
      expect(getComputedStyle(cell).flexWrap).toBe('wrap');
      const badges = Array.from(cell.querySelectorAll<HTMLElement>('.axm-badge'));
      expect(badges.length).toBeGreaterThan(3);
      for (const each of badges) {
        expect(getComputedStyle(each).width).not.toBe('max-content');
        expect(getComputedStyle(each).maxWidth).toBe('100%');
      }
      const actions = screen.getByRole('button', { name: 'Check connection' }).closest('[role="cell"]') as HTMLElement;
      expect(within(actions).getAllByRole('button').map((button) => button.textContent)).toEqual(['Check connection', 'Allowed groups', 'Step-up']);
      expect(getComputedStyle(actions).display).toBe('flex');
      expect(getComputedStyle(actions).flexDirection).toBe('column');
      // Discovery's honest "not checked" text is its own cell, beside the badges.
      const discovery = screen.getByText('not checked this session').closest('[role="cell"]');
      expect(discovery).not.toBe(cell);
    });
  });
});
