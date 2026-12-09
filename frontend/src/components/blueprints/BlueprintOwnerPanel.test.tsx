// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { BlueprintOwnerPanel } from './BlueprintOwnerPanel';
import type { BlueprintDetail } from '../../types/blueprint';

vi.setConfig({ testTimeout: 30_000 });

const mocks = vi.hoisted(() => ({
  authenticatedFetch: vi.fn(),
  useMyPrincipal: vi.fn(),
  usePrincipals: vi.fn(),
}));

vi.mock('../../utils/auth', () => ({ authenticatedFetch: mocks.authenticatedFetch }));
vi.mock('../../hooks/usePrincipals', () => ({
  useMyPrincipal: () => mocks.useMyPrincipal(),
  usePrincipals: (opts?: unknown) => mocks.usePrincipals(opts),
}));

const OWNER_ID = '11111111-1111-4111-8111-111111111111';
const GROUP_ID = '22222222-2222-4222-8222-222222222222';
const BLUEPRINT_ID = '33333333-3333-4333-8333-333333333333';

function makeBlueprint(over: Partial<BlueprintDetail> = {}): BlueprintDetail {
  return {
    id: BLUEPRINT_ID,
    name: 'Incident Drill',
    description: null,
    status: 'active',
    ownerPrincipalId: OWNER_ID,
    ownerDisplayName: null,
    ownerKind: 'human',
    currentVersionId: null,
    currentVersionNumber: 1,
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
    versions: [],
    ...over,
  } as BlueprintDetail;
}

describe('BlueprintOwnerPanel (F2 c07f9402 Ownership UX)', () => {
  beforeEach(() => {
    mocks.useMyPrincipal.mockReturnValue({
      me: { id: OWNER_ID, handle: 'alice', displayName: 'Alice' },
      scopes: ['root'],
    });
    mocks.usePrincipals.mockReturnValue({ principals: [] });
    mocks.authenticatedFetch.mockReset();
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  test('never leaks raw or short owner UUID when ownerDisplayName is absent; renders Owner undisclosed until directory resolves', async () => {
    const { rerender, container } = render(
      <BlueprintOwnerPanel blueprint={makeBlueprint({ ownerDisplayName: null })} onChanged={vi.fn()} />,
    );
    expect(screen.queryByText(OWNER_ID)).not.toBeInTheDocument();
    expect(screen.queryByText('11111111')).not.toBeInTheDocument();
    expect(screen.getByText('Owner undisclosed')).toBeInTheDocument();
    const axe1 = await axe.run(container, { rules: { 'color-contrast': { enabled: false } } });
    expect(axe1.violations).toEqual([]);

    mocks.usePrincipals.mockReturnValue({
      principals: [{ id: OWNER_ID, kind: 'human', handle: 'alice', displayName: 'Alice Owner', status: 'active' }],
    });
    rerender(<BlueprintOwnerPanel blueprint={makeBlueprint({ ownerDisplayName: null })} onChanged={vi.fn()} />);
    expect(screen.getByText('Alice Owner')).toHaveAttribute('title', OWNER_ID);
    expect(screen.queryByText(OWNER_ID)).not.toBeInTheDocument();
  });

  test('RELAYHAL-56: non-admin viewer sees resolved human/group ownerDisplayName and falls back to Owner undisclosed without leaking 15e4255b short UUID', () => {
    const nonAdminOwnerId = '15e4255b-1111-4111-8111-111111111111';
    mocks.useMyPrincipal.mockReturnValue({
      me: { id: '99999999-9999-4999-8999-999999999999', handle: 'bob', displayName: 'Bob Viewer' },
      scopes: ['blueprints:read'],
    });
    mocks.usePrincipals.mockReturnValue({ principals: [] });

    const { rerender, container } = render(
      <BlueprintOwnerPanel
        blueprint={makeBlueprint({ ownerPrincipalId: nonAdminOwnerId, ownerKind: 'human', ownerDisplayName: 'Ada Lovelace' })}
        onChanged={vi.fn()}
      />,
    );
    expect(mocks.usePrincipals).toHaveBeenCalledWith({ enabled: false });
    expect(screen.getByText('Ada Lovelace')).toBeInTheDocument();
    expect(container.textContent).not.toContain('15e4255b');
    expect(container.textContent).not.toContain(nonAdminOwnerId);

    rerender(
      <BlueprintOwnerPanel
        blueprint={makeBlueprint({ ownerPrincipalId: GROUP_ID, ownerKind: 'group', ownerDisplayName: 'Platform Crew' })}
        onChanged={vi.fn()}
      />,
    );
    expect(screen.getByText('Platform Crew (Group)')).toBeInTheDocument();
    expect(container.textContent).not.toContain('22222222');

    rerender(
      <BlueprintOwnerPanel
        blueprint={makeBlueprint({ ownerPrincipalId: nonAdminOwnerId, ownerKind: 'human', ownerDisplayName: null })}
        onChanged={vi.fn()}
      />,
    );
    expect(screen.getByText('Owner undisclosed')).toBeInTheDocument();
    expect(container.textContent).not.toContain('15e4255b');
    expect(container.textContent).not.toContain(nonAdminOwnerId);
  });

  test('transfers ownership via IdentityPicker keyboard/search selection and step-up confirmation', async () => {
    const onChanged = vi.fn();
    mocks.usePrincipals.mockReturnValue({
      principals: [{ id: OWNER_ID, kind: 'human', handle: 'alice', displayName: 'Alice Owner', status: 'active' }],
    });
    mocks.authenticatedFetch.mockImplementation(async (url: string) => {
      if (url.includes('/object-access/shareable-targets')) {
        return {
          ok: true,
          json: async () => ({
            people: [{ id: OWNER_ID, handle: 'alice', displayName: 'Alice Owner' }],
            groups: [{ id: GROUP_ID, name: 'Platform Crew' }],
          }),
        };
      }
      if (url.endsWith('/auth/step-up/methods')) {
        return { ok: true, json: async () => ({ methods: ['password'], preferred: 'password' }) };
      }
      if (url.endsWith('/auth/step-up')) {
        return { ok: true, json: async () => ({ success: true, stepUpToken: 'tok-bp-1' }) };
      }
      if (url.endsWith(`/blueprints/${BLUEPRINT_ID}/owner`)) {
        return { ok: true, json: async () => ({ success: true }) };
      }
      return { ok: false, json: async () => ({}) };
    });

    const user = userEvent.setup();
    render(<BlueprintOwnerPanel blueprint={makeBlueprint()} onChanged={onChanged} />);
    await user.click(screen.getByRole('button', { name: 'Transfer owner' }));

    const trigger = await screen.findByRole('button', { name: /New accountable owner/ });
    await waitFor(() => expect(trigger).not.toBeDisabled());
    await user.click(trigger);
    await user.type(screen.getByRole('searchbox', { name: 'Search New accountable owner' }), 'Platform');
    const groupItem = await screen.findByRole('treeitem', { name: /Platform Crew/ });
    await user.click(groupItem);

    await user.type(screen.getByLabelText('Reason'), 'Handing blueprint to Platform Crew');
    await user.click(screen.getByRole('button', { name: 'Transfer owner' }));

    const pw = await screen.findByLabelText('Password');
    fireEvent.change(pw, { target: { value: 'secret-pw' } });
    await user.click(screen.getByRole('button', { name: 'Continue' }));

    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    expect(screen.getByRole('status')).toHaveTextContent('Blueprint ownership updated.');
  });
});
