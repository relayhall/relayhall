// @vitest-environment jsdom
/**
 * AccessManagerPage — the SS-12 Group directory binding surface (RH-P5.SSO.W3).
 *
 * Added after review R3 finding B1 against candidate `be42278`: the wave built
 * the backend binding contract and the login-gate editor but no GUI control
 * that could set or clear a Group's `(identityProviderId, externalGroupRef)`
 * pair, so the SS-12 surface the run packet required was unreachable.
 *
 * What these pin:
 *  - the section is ROOT-ONLY, matching `/groups` mutation in the scope map;
 *  - **Bind sends BOTH columns and Unbind sends BOTH as null** — the binding is
 *    one value, the schema forbids a half-set pair, and a surface that could
 *    send one alone would produce a refusal the operator did not ask for;
 *  - the external reference reaches the route **byte for byte**: it is an
 *    opaque value (a directory identifier, a `/path` or a bare name are all
 *    legitimate), and a surface that trimmed or case-folded it would bind the
 *    wrong Group or none at all — shape class 3 is the reason;
 *  - a bound Group shows what it is bound TO, so an operator can audit the
 *    mapping without reading the database.
 */
import '@testing-library/jest-dom/vitest';
import { readFileSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, test, vi } from 'vitest';

// A CPU-heavy file (machinery 9b761f09): whole-page renders, the map plane's layout or an
// axe walk, with no clock in them. On a loaded runner every test here slows by the same
// factor and outgrows vitest's 5 s default without being stuck. The budget is per file
// and bounded: a real hang still fails at 30 s (src/testTimeBudgetCensus.test.ts).
vi.setConfig({ testTimeout: 30_000 });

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
    // The URL's ENDING decides, then length. Neither insertion order nor
    // longest-match is right on its own: the allowed-groups URL is
    // `/identity-providers/{id}/login-groups`, which CONTAINS the longer string
    // '/identity-providers', so a longest-match rule serves the Identity provider
    // list to
    // the login-groups read and the editor silently believes it has loaded.
    // Both wrong matchers made these tests fail for reasons that had nothing to
    // do with the product, which is its own small lesson about test doubles.
    const entries = [...routes.entries()];
    const match = entries.filter(([prefix]) => url.endsWith(prefix))
      .sort((a, b) => b[0].length - a[0].length)[0]
      ?? entries.filter(([prefix]) => url.includes(prefix))
        .sort((a, b) => b[0].length - a[0].length)[0];
    if (match) {
      const body = match[1];
      // A route may be seeded with a PROMISE to model a pending or failing
      // read — the states R3 B2's repair has to distinguish from "empty".
      if (body instanceof Promise) return body as never;
      return { ok: true, status: 200, json: async () => body };
    }
    return { ok: true, status: 200, json: async () => ({ success: true }) };
  }),
  auth: { getToken: () => 't', clearToken: () => {} },
}));

import { DirectoryPage } from './DirectoryPage';

const PROVIDER = {
  id: '11111111-0000-4000-8000-000000000001',
  name: 'Estate authentik',
  issuer: 'https://idp.example.test/application/o/relayhall',
  status: 'active',
  provisioningMode: 'invited',
  clientAuthMethod: 'client_secret_basic',
  hasClientSecret: true,
  subjectImmutable: true,
};

const UNBOUND = {
  id: '33333333-0000-4000-8000-000000000003',
  name: 'Engineering',
  identityProviderId: null,
  externalGroupRef: null,
};

const BOUND = {
  id: '44444444-0000-4000-8000-000000000004',
  name: 'Owners',
  identityProviderId: PROVIDER.id,
  // A `/path`-shaped value on purpose: the surface must show it unchanged.
  externalGroupRef: '/engineering/platform',
};

function seed(groups: unknown[]) {
  routes.clear();
  fetchCalls.length = 0;
  // Longest prefix first: '/identity-providers' must not be served the groups body.
  routes.set('/identity-providers', { identityProviders: [PROVIDER] });
  routes.set('/groups', { groups });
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

const renderPage = () => render(<MemoryRouter><DirectoryPage /></MemoryRouter>);

const patchBodies = () => fetchCalls
  .filter((call) => call.options?.method === 'PATCH' && call.url.includes('/groups/'))
  .map((call) => JSON.parse(String(call.options?.body)));

afterEach(() => { cleanup(); vi.clearAllMocks(); });

/**
 * Review R3 finding B2: the login-gate editor rendered an UNREAD allowed-Group
 * list as an EMPTY one — printing "every federated sign-in is refused" while
 * the board had simply not answered, with the mutation controls live beside the
 * claim. Unknown is not empty. These two pin that the editor asserts nothing,
 * and offers nothing to click, until it knows.
 */
describe('SSO-R4 · the login-gate editor never renders UNKNOWN as an empty list', () => {
  const ENABLED = { ...PROVIDER, loginGroupWhitelistEnabled: true };

  test('while the allowed-group read is PENDING it shows loading, not a lockout', async () => {
    asRoot();
    routes.clear();
    fetchCalls.length = 0;
    usePrincipals.mockReturnValue({ principals: [] });
    routes.set('/identity-providers', { identityProviders: [ENABLED] });
    // The login-groups read never settles during this test.
    routes.set('/login-groups', new Promise(() => {}));
    routes.set('/groups', { groups: [] });

    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Allowed groups' }));

    expect(await screen.findByText(/Loading the allowed groups/i)).toBeInTheDocument();
    // The factual lockout claim must NOT be on screen, and nothing is actionable.
    expect(screen.queryByText(/every federated sign-in is refused/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Allow a group')).not.toBeInTheDocument();
  });

  test('when the read FAILS it says the list is unknown and offers no controls', async () => {
    asRoot();
    routes.clear();
    fetchCalls.length = 0;
    usePrincipals.mockReturnValue({ principals: [] });
    routes.set('/identity-providers', { identityProviders: [ENABLED] });
    // Marked handled at creation: the component awaits it later, and an
    // unattended rejection in the gap is reported by the runner as a suite
    // error even though every assertion passes.
    const failing = Promise.reject(new Error('read failed'));
    failing.catch(() => undefined);
    routes.set('/login-groups', failing);
    routes.set('/groups', { groups: [] });

    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Allowed groups' }));

    expect(await screen.findByText(/could not be read, so this list is unknown/i)).toBeInTheDocument();
    expect(screen.queryByText(/every federated sign-in is refused/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
  });
});

// E802 + E939: the two entity selects of the Identity providers area wear the
// control-kit SearchableSelect skin and filter options interactively.
describe('the Identity provider area wears the control-kit select (E802)', () => {
  test('the bind select and the Allow-a-group select carry the kit class and filter choices', async () => {
    const OTHER_GROUP = {
      id: '55555555-0000-4000-8000-000000000005',
      name: 'Platform reviewers',
      identityProviderId: null,
      externalGroupRef: null,
    };
    asRoot();
    routes.clear();
    fetchCalls.length = 0;
    usePrincipals.mockReturnValue({ principals: [] });
    routes.set('/identity-providers', { identityProviders: [{ ...PROVIDER, loginGroupWhitelistEnabled: true }] });
    routes.set('/login-groups', { loginGroups: [] });
    routes.set('/groups', { groups: [UNBOUND, OTHER_GROUP] });
    renderPage();
    const binds = await screen.findAllByLabelText('Identity provider', { selector: 'button' });
    expect(binds[0]).toHaveClass('form-searchable-select-trigger');
    await userEvent.click(await screen.findByRole('button', { name: 'Allowed groups' }));
    const allow = await screen.findByLabelText('Allow a group');
    expect(allow.tagName).toBe('BUTTON');
    expect(allow).toHaveClass('form-searchable-select-trigger', 'form-searchable-select-trigger--standard');
    await userEvent.click(allow);
    await userEvent.type(screen.getByRole('searchbox', { name: 'Search Allow a group' }), 'plat');
    const allowListbox = screen.getByRole('listbox', { name: 'Allow a group' });
    expect(within(allowListbox).getAllByRole('option').map((opt) => opt.textContent)).toEqual(['Platform reviewers']);
    await userEvent.click(within(allowListbox).getByRole('option', { name: 'Platform reviewers' }));
    await waitFor(() =>
      expect(fetchCalls.some((call) => call.options?.method === 'POST' && call.url.endsWith('/login-groups'))).toBe(true),
    );
  });
});

describe('SS-12 · the Group directory binding surface', () => {
  test('renders for a root Account', async () => {
    asRoot();
    seed([UNBOUND, BOUND]);
    renderPage();
    expect(await screen.findByText('Group directory bindings')).toBeInTheDocument();
  });

  test('is ABSENT for a non-root Account, as /groups mutation is', async () => {
    asNonRoot();
    seed([UNBOUND, BOUND]);
    renderPage();
    await waitFor(() => expect(screen.queryByText('Group directory bindings')).not.toBeInTheDocument());
  });

  test('a bound Group shows the Identity provider and the reference UNCHANGED', async () => {
    asRoot();
    seed([BOUND]);
    renderPage();
    // Scoped to THIS table: the Identity provider's name also appears in the
    // Identity providers section above, and an unscoped query would pass on it.
    const table = await screen.findByRole('table', { name: 'Group directory bindings' });
    expect(within(table).getByText('Estate authentik')).toBeInTheDocument();
    // Byte-for-byte: not trimmed, not case-folded, not split on the slash.
    expect(within(table).getByText('/engineering/platform')).toBeInTheDocument();
  });

  test('Bind sends BOTH columns, with the reference byte-for-byte', async () => {
    asRoot();
    seed([UNBOUND]);
    renderPage();
    const field = await screen.findByLabelText('External group reference');
    // Mixed case and a trailing-looking shape that a "helpful" surface would
    // normalise. It must arrive exactly as typed.
    await userEvent.type(field, 'Platform-Engineers');
    await userEvent.click(screen.getByRole('button', { name: 'Bind' }));

    await waitFor(() => expect(patchBodies()).toHaveLength(1));
    expect(patchBodies()[0]).toEqual({
      identityProviderId: PROVIDER.id,
      externalGroupRef: 'Platform-Engineers',
    });
  });

  test('Unbind sends BOTH columns as null — never one alone', async () => {
    asRoot();
    seed([BOUND]);
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Unbind' }));

    await waitFor(() => expect(patchBodies()).toHaveLength(1));
    expect(patchBodies()[0]).toEqual({ identityProviderId: null, externalGroupRef: null });
  });

  test('Bind stays disabled until BOTH halves are supplied', async () => {
    asRoot();
    seed([UNBOUND]);
    renderPage();
    const button = await screen.findByRole('button', { name: 'Bind' });
    // The Identity provider select defaults to the only one; the reference is
    // empty, so the control must refuse to send a half-set pair rather than let
    // the service refuse it.
    expect(button).toBeDisabled();
    await userEvent.type(screen.getByLabelText('External group reference'), 'x');
    await waitFor(() => expect(button).toBeEnabled());
  });
});

/**
 * Cards `98ae591c` / `a865f982` — the binding copy is a SENTENCE.
 *
 * The shipped paragraph read "…and it is matched byte for paste it unchanged.":
 * words had been lost mid-sentence, so the one explanation an operator gets of
 * WHY the reference must be copied rather than retyped said nothing. The suite
 * beside this one passed 8/8 throughout, because none of its assertions looked
 * at the explanatory copy — which is why the pin below is over the RENDERED
 * text of the whole paragraph rather than over a phrase. A partial assertion is
 * how a half-sentence survives a green suite.
 *
 * Pinning the full string also makes any future edit to operator-facing copy a
 * visible diff, which is what the two cards asked for: this is the sentence
 * that tells an operator the reference is opaque and matched byte for byte.
 */
describe('SS-12 · the binding copy an operator actually reads', () => {
  // Written as the operator reads it, one clause per line. `&apos;` renders as
  // U+0027, so these are straight apostrophes; the dashes are em dashes.
  const EXPECTED_INTRO = [
    "Bind a board Group to one group in an Identity provider's directory.",
    "On each federated sign-in the Identity provider's group values are matched against these",
    "bindings, as sent, and matching Groups become that person's directory membership.",
    'The reference is whatever the Identity provider emits — an identifier, a path or a name —',
    'and it is matched byte for byte, so copy and paste it unchanged rather than retyping it.',
    'Groups with no binding are local-only and no sync ever touches them.',
  ].join(' ');

  const introText = async (): Promise<string> => {
    const heading = await screen.findByRole('heading', { name: 'Group directory bindings' });
    const intro = heading.closest('section')?.querySelector('.axm-section-intro');
    if (!intro) throw new Error('the binding section rendered no intro paragraph');
    return (intro.textContent ?? '').replace(/\s+/g, ' ').trim();
  };

  test('the rendered paragraph is the corrected sentence, in full', async () => {
    asRoot();
    seed([UNBOUND, BOUND]);
    renderPage();
    expect(await introText()).toBe(EXPECTED_INTRO);
  });

  test('the malformed fragment is gone, and the words it lost are back', async () => {
    // Named separately from the pin above so a failure says WHICH defect
    // returned rather than printing two paragraphs side by side.
    asRoot();
    seed([UNBOUND]);
    renderPage();
    const copy = await introText();
    expect(copy).not.toContain('matched byte for paste');
    expect(copy).toContain('matched byte for byte');
    expect(copy).toContain('copy and paste it unchanged');
  });
});

// Card 08f0ee70 item 2 (an E802 review leftover): at 1280 the Bind button ran
// past the table's edge and the External group reference input overran its
// 90px track, because this table borrowed the shared five-column template for
// four cells. It now has its own template, by the Identity providers table's
// rules: content floors on every track, a collapse on the table's own width
// that begins no lower than those floors need, and an input that fills its
// track. Both sides of the arithmetic are read from the stylesheets.
describe('the Group directory bindings table lays out inside its own edge (08f0ee70 item 2)', () => {
  const css = readFileSync(resolvePath(__dirname, 'AccessManagerPage.css'), 'utf8');
  const forms = readFileSync(resolvePath(__dirname, '../styles/forms.css'), 'utf8');
  const tokens = readFileSync(resolvePath(__dirname, '../styles/variables.css'), 'utf8');
  const ruleBody = (selector: string) => {
    const match = new RegExp(`(^|\\n)${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\{([^}]*)\\}`).exec(css);
    expect(match, selector).not.toBeNull();
    return match![2];
  };
  const token = (name: string) => {
    const match = new RegExp(`${name}:\\s*([\\d.]+)rem`).exec(tokens);
    expect(match, name).not.toBeNull();
    return Number(match![1]) * 16;
  };
  const collapse = (template: string) => {
    const pattern = new RegExp(`@container \\(max-width: (\\d+)px\\) \\{\\s*\\.axm-trow--binding \\{ grid-template-columns: ${template.replace(/[()]/g, '\\$&')}; \\}`);
    const match = pattern.exec(css);
    expect(match, template).not.toBeNull();
    return Number(match![1]);
  };

  test('every row, the header included, wears the table own template, and the table is a size container', async () => {
    asRoot();
    seed([UNBOUND, BOUND]);
    renderPage();
    const table = await screen.findByRole('table', { name: 'Group directory bindings' });
    expect(table).toHaveClass('axm-table--binding');
    const rows = within(table).getAllByRole('row');
    expect(rows).toHaveLength(3);
    const header = rows[0];
    for (const row of rows) expect(row).toHaveClass('axm-trow--binding');
    expect(ruleBody('.axm-table--binding')).toContain('container-type: inline-size');
    // One track per column the header names: no empty track, no cell without one.
    const template = /grid-template-columns: ([^;]+);/.exec(ruleBody('.axm-trow--binding'))![1];
    const tracks = template.match(/minmax\([^)]*\)/g)!;
    expect(tracks).toHaveLength(within(header).getAllByRole('columnheader').length);
  });

  test('the four-column template never applies below the sum of its own track floors', () => {
    const base = ruleBody('.axm-trow');
    const gap = token(/gap: var\((--space-\d+)\)/.exec(base)![1]);
    const sidePadding = token(/padding: var\(--space-\d+\) var\((--space-\d+)\)/.exec(base)![1]);
    const template = /grid-template-columns: ([^;]+);/.exec(ruleBody('.axm-trow--binding'))![1];
    const floors = template.match(/minmax\([^)]*\)/g)!.map((track) => {
      const floor = /minmax\((\d+)px,/.exec(track);
      expect(floor, `${track} needs a pixel content floor`).not.toBeNull();
      return Number(floor![1]);
    });
    const needed = floors.reduce((sum, floor) => sum + floor, 0) + gap * (floors.length - 1) + sidePadding * 2;
    const two = collapse('repeat(2, minmax(0, 1fr))');
    const one = collapse('minmax(0, 1fr)');
    expect(two).toBeGreaterThanOrEqual(needed);
    expect(one).toBeLessThan(two);
  });

  test('the reference input is the kit input and fills its track instead of keeping its intrinsic width', async () => {
    const style = document.createElement('style');
    style.textContent = forms + '\n' + css;
    document.head.appendChild(style);
    try {
      asRoot();
      seed([UNBOUND]);
      renderPage();
      const field = await screen.findByLabelText('External group reference');
      expect(field).toHaveClass('form-input');
      expect(getComputedStyle(field).width).toBe('100%');
      expect(['0', '0px']).toContain(getComputedStyle(field).minWidth);
      expect(getComputedStyle(field).maxWidth).toBe('100%');
    } finally { style.remove(); }
  });
});
