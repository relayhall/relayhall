// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { authenticatedFetch } from '../../utils/auth';
import { chooseIdentityValue, identityRowTexts } from '../principals/identityPickerTestUtils';
import { RoleExecutorPicker, resolveExecutorSelection } from './RoleExecutorPicker';
import { RolePermissionPicker, useConnectorAccountWarrants } from './RolePermissionPicker';

vi.mock('../../utils/auth', () => ({ authenticatedFetch: vi.fn() }));

const VIEWER = { id: 'h-viewer', kind: 'human', handle: 'ada', displayName: 'Ada Lovelace', status: 'active', parentPrincipalId: null };
const OTHER = { id: 'h-other', kind: 'human', handle: 'bob', displayName: 'Bob Other', status: 'active', parentPrincipalId: null };
const GROUP = { id: 'g-ops', kind: 'group', handle: 'ops', displayName: 'Ops Team', status: 'active', parentPrincipalId: null };

const CONNECTORS = [
  {
    id: 'svc-own',
    slug: 'mac-runner',
    name: 'Mac Runner',
    principalId: 'conn-own',
    ownerPrincipalId: 'h-viewer',
    selectability: 'personal' as const,
    currentDescriptorVersion: 2,
  },
  {
    id: 'svc-other-personal',
    slug: 'bob-secret',
    name: 'Bob Private Runner',
    principalId: 'conn-bob',
    ownerPrincipalId: 'h-other',
    selectability: 'personal' as const,
    currentDescriptorVersion: 1,
  },
  {
    id: 'svc-shared',
    slug: 'shared-runner',
    name: 'Shared CI Runner',
    principalId: 'conn-shared',
    ownerPrincipalId: 'h-other',
    selectability: 'shared' as const,
    currentDescriptorVersion: 4,
  },
];

beforeEach(() => {
  vi.resetAllMocks();
});
afterEach(() => {
  cleanup();
});

describe('RoleExecutorPicker & RolePermissionPicker', () => {
  test('filters Groups by allowGroups, enforces Connector selectability, and resolves selection kinds', () => {
    const onWorkerChange = vi.fn();
    render(
      <RoleExecutorPicker
        aria-label="Worker"
        value=""
        onChange={onWorkerChange}
        principals={[VIEWER, OTHER, GROUP]}
        connectors={CONNECTORS}
        viewerPrincipal={VIEWER}
        allowGroups
        leadingOptions={[{ value: '', label: 'Anyone who may take it' }]}
      />,
    );

    const workerBtn = screen.getByLabelText('Worker');
    const rows = identityRowTexts(workerBtn);
    expect(rows.some(r => r.includes('Ada Lovelace'))).toBe(true);
    expect(rows.some(r => r.includes('Ops Team'))).toBe(true);
    expect(rows.some(r => r.includes('Mac Runner'))).toBe(true);
    expect(rows.some(r => r.includes('Shared CI Runner'))).toBe(true);
    expect(rows.some(r => r.includes('Bob Private Runner'))).toBe(false);

    chooseIdentityValue(workerBtn, 'g-ops');
    expect(onWorkerChange).toHaveBeenCalledWith(
      'g-ops',
      expect.objectContaining({ principalId: 'g-ops', kind: 'group', connector: null }),
    );

    chooseIdentityValue(workerBtn, 'conn-own');
    expect(onWorkerChange).toHaveBeenCalledWith(
      'conn-own',
      expect.objectContaining({
        principalId: 'conn-own',
        kind: 'connector',
        connector: expect.objectContaining({ id: 'svc-own' }),
      }),
    );

    cleanup();
    render(
      <RoleExecutorPicker
        aria-label="Shepherd"
        value=""
        onChange={vi.fn()}
        principals={[VIEWER, GROUP]}
        connectors={CONNECTORS}
        viewerPrincipal={VIEWER}
        allowGroups={false}
      />,
    );
    expect(identityRowTexts(screen.getByLabelText('Shepherd')).some(r => r.includes('Ops Team'))).toBe(false);
    expect(resolveExecutorSelection('', [VIEWER, GROUP], CONNECTORS).kind).toBe('none');
  });

  test('queries GET /warrants scoped to Connector owning account and filters in searchable Warrant dropdown', async () => {
    const calls: string[] = [];
    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      const url = String(input);
      calls.push(url);
      return new Response(
        JSON.stringify({
          success: true,
          warrants: [
            { id: 'w-read', name: 'Readonly Repo Warrant', status: 'active', expiresAt: '2027-01-01T00:00:00Z' },
            { id: 'w-deploy', name: 'Prod Deploy Warrant', status: 'active', expiresAt: null },
          ],
        }),
        { status: 200 },
      );
    });

    const onWarrantChange = vi.fn();
    function Harness() {
      const { warrants, loading } = useConnectorAccountWarrants({
        connectorPrincipalId: 'conn-own',
        accountPrincipalId: 'h-viewer',
        role: 'implementer',
        enabled: true,
      });
      return (
        <RolePermissionPicker
          id="perm-warrant"
          roleLabel="Worker"
          radioGroupName="perm-mode"
          executorKind="connector"
          mode="warrant"
          onModeChange={vi.fn()}
          warrantId={null}
          onWarrantChange={onWarrantChange}
          warrantOptions={warrants}
          warrantsLoading={loading}
          editable
        />
      );
    }

    render(<Harness />);
    await waitFor(() =>
      expect(calls[0]).toContain('/api/warrants?activeOnly=true&includeAutoManaged=false&limit=100&accountPrincipalId=h-viewer&role=implementer'),
    );
    const trigger = await screen.findByRole('button', { name: /Worker warrant/ });
    fireEvent.click(trigger);
    const searchInput = await screen.findByPlaceholderText('Search warrants…');
    fireEvent.change(searchInput, { target: { value: 'Deploy' } });
    expect(screen.queryByRole('option', { name: /Readonly Repo Warrant/ })).toBeNull();
    const deployOpt = screen.getByRole('option', { name: /Prod Deploy Warrant/ });
    fireEvent.click(deployOpt);
    expect(onWarrantChange).toHaveBeenCalledWith('w-deploy');
  });

  test('filters shepherd and verifier warrant queries strictly by connectorPrincipalId without sibling accountPrincipalId leakage', async () => {
    const calls: string[] = [];
    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      calls.push(String(input));
      return new Response(
        JSON.stringify({
          success: true,
          warrants: [{ id: 'w-conn', name: 'Connector Scoped Warrant', status: 'active', expiresAt: null }],
        }),
        { status: 200 },
      );
    });

    function RoleHarness({ role, connectorId }: { role: 'shepherd' | 'verifier'; connectorId: string | null }) {
      const { warrants } = useConnectorAccountWarrants({
        connectorPrincipalId: connectorId,
        accountPrincipalId: 'h-viewer',
        role,
        enabled: true,
      });
      return <span data-testid={`count-${role}`}>{warrants.length}</span>;
    }

    const { rerender } = render(<RoleHarness role="shepherd" connectorId="conn-shepherd" />);
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toContain('connectorPrincipalId=conn-shepherd');
    expect(calls[0]).toContain('role=shepherd');
    expect(calls[0]).not.toContain('accountPrincipalId=');

    rerender(<RoleHarness role="verifier" connectorId="conn-verifier" />);
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]).toContain('connectorPrincipalId=conn-verifier');
    expect(calls[1]).toContain('role=verifier');
    expect(calls[1]).not.toContain('accountPrincipalId=');

    // Without a selected connectorPrincipalId, shepherd/verifier must not fall back to accountPrincipalId
    rerender(<RoleHarness role="shepherd" connectorId={null} />);
    await waitFor(() => expect(screen.getByTestId('count-shepherd')).toHaveTextContent('0'));
    expect(calls).toHaveLength(2);
  });
});
