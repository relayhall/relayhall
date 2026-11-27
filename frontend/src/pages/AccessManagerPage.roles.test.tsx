// @vitest-environment jsdom
/**
 * THE ROLE CONTROL on the Access manager (owner ruling `60307311` §1.2), on
 * the Identities page since card 94e78d19 (slice ADM-S3; design 3.2), where it
 * keeps its `mayChangeRoles` gate.
 *
 * What is load-bearing here is what the control OFFERS, because everything it
 * offers the route must then accept:
 *  - it appears for an administrator — including the `operator` role the
 *    page's own root gate excludes, which is the whole reason the ruling names
 *    operators;
 *  - it does not appear for an ordinary Account;
 *  - the role list is narrowed by the viewer's own role, so an operator is
 *    never offered a choice `canAssignRole` would refuse;
 *  - the target list excludes the caller's own row and the two identities the
 *    route refuses by name, so those refusals are unreachable rather than
 *    merely explained;
 *  - the act goes to the route, as a POST carrying only the role;
 *  - a server refusal is surfaced VERBATIM rather than reinterpreted;
 *  - (card a2d1e317) every role is explained from the board's role catalogue,
 *    under the selector, in the role list and in the confirmation the act now
 *    asks for, and the explanations equal the catalogue.
 */
import '@testing-library/jest-dom/vitest';
import axe from 'axe-core';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, test, vi } from 'vitest';
import catalogueFixture from '../components/access/roleCatalogue.generated.json';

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
const responses = { role: null as null | { ok: boolean; status: number; body: unknown } };
vi.mock('../utils/auth', () => ({
  authenticatedFetch: vi.fn(async (url: string, options?: RequestInit) => {
    fetchCalls.push({ url, options });
    if (url.endsWith('/principals/roles')) {
      return { ok: true, status: 200, json: async () => ({ success: true, roles: catalogueFixture.roles }) };
    }
    if (url.endsWith('/role')) {
      const scripted = responses.role ?? {
        ok: true, status: 200,
        body: {
          success: true,
          principal: { id: 'p-tessa', handle: 'tessa', role: 'editor' },
          previousRole: 'viewer',
          effectiveFrom: 'next-request',
          note: 'tessa carries the role editor from their next request; no re-login is required.',
        },
      };
      return { ok: scripted.ok, status: scripted.status, json: async () => scripted.body };
    }
    return { ok: true, status: 200, json: async () => ({ success: true }) };
  }),
  auth: { getToken: () => 't', clearToken: () => {} },
}));

import { PrincipalsPage } from './PrincipalsPage';

const ME_ADMIN = { id: 'p-ada', handle: 'ada', role: 'admin' };
const ME_OPERATOR = { id: 'p-olive', handle: 'olive', role: 'operator' };
const ME_USER = { id: 'p-ulrich', handle: 'ulrich', role: 'user' };

const DIRECTORY = [
  { id: 'p-ada', handle: 'ada', displayName: 'Ada', kind: 'human', status: 'active', role: 'admin' },
  { id: 'p-tessa', handle: 'tessa', displayName: 'Tessa', kind: 'human', status: 'active', role: 'viewer' },
  { id: 'p-system', handle: 'system', displayName: 'internal', kind: 'service', status: 'active', role: null },
  { id: 'p-owner', handle: 'dashboard_user', displayName: 'Owner', kind: 'human', status: 'active', role: 'orchestrator' },
];

function renderAs(me: unknown, scopes: string[] | null) {
  useMyPrincipal.mockReturnValue({ me, scopes, loading: false });
  usePrincipals.mockReturnValue({ principals: DIRECTORY, reload: vi.fn() });
  render(<MemoryRouter initialEntries={['/admin/identities']}><PrincipalsPage /></MemoryRouter>);
}

const rolesSection = () => screen.getByRole('heading', { name: /^Roles$/ }).closest('section')!;

afterEach(() => { cleanup(); vi.clearAllMocks(); fetchCalls.length = 0; responses.role = null; });

const CATALOGUE = catalogueFixture.roles;
const entryOf = (role: string) => CATALOGUE.find((entry) => entry.role === role)!;

async function pickTessa(section: HTMLElement) {
  await userEvent.click(within(section).getByLabelText('Account'));
  await userEvent.type(screen.getByRole('searchbox', { name: 'Search Account' }), 'tessa');
  await userEvent.click(within(screen.getByRole('listbox', { name: 'Account' })).getByRole('option', { name: /Tessa/ }));
}

/** Choose an Account and a role, press Change role, and return the dialog. */
async function openConfirmation(role: string) {
  const section = rolesSection();
  await pickTessa(section);
  await userEvent.selectOptions(within(section).getByLabelText(/New role/), role);
  await userEvent.click(within(section).getByRole('button', { name: 'Change role' }));
  return screen.findByRole('dialog', { name: 'Change role?' });
}

describe('who is offered the control', () => {
  test('an admin session', async () => {
    renderAs(ME_ADMIN, ['root']);
    expect(await screen.findByRole('heading', { name: /^Roles$/ })).toBeInTheDocument();
  });

  test('an OPERATOR session — the role the page own root gate excludes', async () => {
    renderAs(ME_OPERATOR, ['principals:admin', 'tasks:write']);
    expect(await screen.findByRole('heading', { name: /^Roles$/ })).toBeInTheDocument();
    // ...and the root-only panels beside it stay hidden, so this is not the
    // root gate wearing a new name.
    expect(screen.queryByRole('heading', { name: /Granted-access inventory/ })).not.toBeInTheDocument();
  });

  test('never an ordinary Account', async () => {
    renderAs(ME_USER, ['tasks:read']);
    // The control: the page itself rendered; only the role acts are absent.
    await screen.findByRole('heading', { level: 1, name: 'Identities' });
    expect(screen.queryByRole('heading', { name: /^Roles$/ })).not.toBeInTheDocument();
  });
});

describe('what the control offers', () => {
  test('an admin is offered every assignable role', async () => {
    renderAs(ME_ADMIN, ['root']);
    await screen.findByRole('heading', { name: /^Roles$/ });
    const options = within(rolesSection()).getByLabelText(/New role/).querySelectorAll('option');
    const values = Array.from(options).map((option) => option.getAttribute('value')).filter(Boolean);
    expect(values).toContain('admin');
    expect(values).toContain('orchestrator');
    expect(values).toContain('viewer');
  });

  test('an operator is NOT offered the two roles that derive root', async () => {
    renderAs(ME_OPERATOR, ['principals:admin']);
    await screen.findByRole('heading', { name: /^Roles$/ });
    const options = within(rolesSection()).getByLabelText(/New role/).querySelectorAll('option');
    const values = Array.from(options).map((option) => option.getAttribute('value')).filter(Boolean);
    expect(values).not.toContain('admin');
    expect(values).not.toContain('orchestrator');
    // The control for the pair: it is a NARROWING, not an empty list.
    expect(values).toContain('editor');
    expect(values).toContain('viewer');
  });

  test('the target list leaves out the caller, `system` and the break-glass identity', async () => {
    renderAs(ME_ADMIN, ['root']);
    await screen.findByRole('heading', { name: /^Roles$/ });
    await userEvent.click(within(rolesSection()).getByLabelText('Account'));
    const labels = within(screen.getByRole('listbox', { name: 'Account' })).getAllByRole('option').map((option) => option.textContent);
    expect(labels).toEqual(['Choose an identity…', 'Tessa (tessa) · human · viewer']);
    await userEvent.keyboard('{Escape}');
  });
});

describe('the control is reachable', () => {
  test('axe finds no structural violation in the Roles section', async () => {
    // The colour-contrast rule needs a layout engine jsdom does not have; the
    // pairing matrix owns that, per Theme, in scripts/check-design-contrast.py.
    renderAs(ME_ADMIN, ['root']);
    await screen.findByRole('heading', { name: /^Roles$/ });
    const results = await axe.run(rolesSection(), {
      rules: { 'color-contrast': { enabled: false } },
      resultTypes: ['violations'],
    });
    expect(results.violations.map((violation) => violation.id)).toEqual([]);
  });

  test('both controls are labelled, and the section is named by its heading', async () => {
    renderAs(ME_ADMIN, ['root']);
    await screen.findByRole('heading', { name: /^Roles$/ });
    const section = rolesSection();
    expect(within(section).getByLabelText('Account')).toBeInTheDocument();
    expect(within(section).getByLabelText(/New role/)).toBeInTheDocument();
    expect(section.getAttribute('aria-labelledby')).toBe('axm-roles-heading');
  });
});

describe('what the control does', () => {
  test('POSTs the role to the act and reports what the server said', async () => {
    renderAs(ME_ADMIN, ['root']);
    await screen.findByRole('heading', { name: /^Roles$/ });
    const dialog = await openConfirmation('editor');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Change role' }));

    await waitFor(() => expect(fetchCalls.some((call) => call.url.endsWith('/principals/p-tessa/role'))).toBe(true));
    const call = fetchCalls.find((entry) => entry.url.endsWith('/principals/p-tessa/role'))!;
    expect(call.options?.method).toBe('POST');
    expect(JSON.parse(String(call.options?.body))).toEqual({ role: 'editor' });
    // The server's own sentence about when it takes effect, not a local guess.
    expect(await screen.findByText(/no re-login is required/)).toBeInTheDocument();
  });

  test('a server refusal is surfaced verbatim', async () => {
    responses.role = {
      ok: false, status: 403,
      body: {
        error: 'Forbidden', code: 'ROLE_ABOVE_YOUR_AUTHORITY',
        message: "Cannot assign role 'admin' — it is above your own authority ('operator').",
      },
    };
    renderAs(ME_ADMIN, ['root']);
    await screen.findByRole('heading', { name: /^Roles$/ });
    const dialog = await openConfirmation('editor');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Change role' }));
    expect(await screen.findByText(/above your own authority/)).toBeInTheDocument();
  });

  test('the act cannot fire before both fields are chosen', async () => {
    renderAs(ME_ADMIN, ['root']);
    await screen.findByRole('heading', { name: /^Roles$/ });
    const section = rolesSection();
    expect(within(section).getByRole('button', { name: 'Change role' })).toBeDisabled();
    await pickTessa(section);
    expect(within(section).getByRole('button', { name: 'Change role' })).toBeDisabled();
    expect(fetchCalls.some((call) => call.url.endsWith('/role'))).toBe(false);
  });

  test('pressing Change role asks first, and Cancel sends nothing', async () => {
    renderAs(ME_ADMIN, ['root']);
    await screen.findByRole('heading', { name: /^Roles$/ });
    const dialog = await openConfirmation('editor');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(fetchCalls.some((call) => call.url.endsWith('/role'))).toBe(false);
  });
});

describe('every role is explained from the catalogue (card a2d1e317)', () => {
  test('the catalogue is read from the board, once', async () => {
    renderAs(ME_ADMIN, ['root']);
    await screen.findByRole('heading', { name: /^Roles$/ });
    await waitFor(() => expect(fetchCalls.filter((call) => call.url.endsWith('/principals/roles'))).toHaveLength(1));
  });

  test('the role list in the Roles section equals the catalogue', async () => {
    renderAs(ME_ADMIN, ['root']);
    await screen.findByRole('heading', { name: /^Roles$/ });
    const list = await within(rolesSection()).findByRole('list', { name: 'Role catalogue' });
    const items = within(list).getAllByRole('listitem');
    expect(items.map((item) => item.querySelector('.role-cat-name')?.textContent)).toEqual(CATALOGUE.map((entry) => entry.role));
    items.forEach((item, index) => {
      const entry = CATALOGUE[index];
      expect(item).toHaveTextContent(entry.purpose);
      expect(item).toHaveTextContent(entry.mayReach);
      expect(item).toHaveTextContent(entry.neverReaches);
      expect(item).toHaveTextContent(entry.meantForText);
    });
  });

  test('every role the selector offers has its entry under the selector', async () => {
    renderAs(ME_ADMIN, ['root']);
    await screen.findByRole('heading', { name: /^Roles$/ });
    await within(rolesSection()).findByRole('list', { name: 'Role catalogue' });
    const section = rolesSection();
    await pickTessa(section);
    const select = within(section).getByLabelText(/New role/) as HTMLSelectElement;
    const offered = Array.from(select.querySelectorAll('option')).map((option) => option.value).filter(Boolean);
    expect(offered.length).toBe(CATALOGUE.length);
    for (const role of offered) {
      await userEvent.selectOptions(select, role);
      const explanation = section.querySelector('#axm-role-description .role-expl')!;
      expect(explanation.getAttribute('data-role')).toBe(role);
      expect(explanation.querySelector('.role-expl-purpose')?.textContent).toBe(entryOf(role).purpose);
    }
  });

  test('the confirmation names the Account and both roles, and shows the same entry as the list', async () => {
    renderAs(ME_ADMIN, ['root']);
    await screen.findByRole('heading', { name: /^Roles$/ });
    await within(rolesSection()).findByRole('list', { name: 'Role catalogue' });
    const dialog = await openConfirmation('editor');
    expect(dialog).toHaveTextContent(/carries the role viewer now/);
    const inDialog = dialog.querySelector('.role-expl[data-role="editor"]')!;
    const inList = rolesSection().querySelector('.role-cat-list .role-expl[data-role="editor"]')!;
    expect(inDialog.textContent).toBe(inList.textContent);
    expect(inDialog).toHaveTextContent(entryOf('editor').neverReaches);
  });
});
