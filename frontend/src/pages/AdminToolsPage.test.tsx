// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

vi.setConfig({ testTimeout: 30_000 });

const useMyPrincipal = vi.fn();
vi.mock('../hooks/usePrincipals', () => ({ useMyPrincipal: () => useMyPrincipal() }));
vi.mock('../contexts/PluginContext', () => ({
  usePlugins: () => ({ loading: false, pluginRoutes: [], plugins: [], pluginSidebarItems: [] }),
}));
vi.mock('../contexts/RelayHallConfigContext', () => ({
  useRelayHallConfig: () => ({ config: { features: { auditLog: true } } }),
}));
vi.mock('../utils/pluginSettingsApi', () => ({
  fetchAdministeredPlugins: () => Promise.reject(Object.assign(new Error('refused'), { status: 403 })),
}));
vi.mock('../components/access/StepUpDialog', () => ({
  StepUpDialog: ({ action, targetId, onToken, onCancel }: {
    action: string; targetId: string; onToken: (t: string) => void; onCancel: () => void;
  }) => (
    <div role="dialog" aria-label="Confirm step-up">
      <p>{action}:{targetId}</p>
      <button type="button" onClick={() => onToken('su_test_token_123')}>Confirm step-up</button>
      <button type="button" onClick={onCancel}>Cancel step-up</button>
    </div>
  ),
}));
vi.mock('../utils/auth', () => ({
  auth: { getToken: () => 't', clearToken: () => {}, isAuthenticated: () => true },
  authenticatedFetch: vi.fn(),
}));

import { AdminOverview, AdminShell } from './AdminPage';
import { AdminUnavailable, adminChildRoutes } from '../config/adminRoutes';
import { AdminToolsPage } from './AdminToolsPage';
import { RouteUnavailablePage } from './RouteUnavailablePage';
import { authenticatedFetch } from '../utils/auth';
import type { AdminPageId } from '../config/adminNavigation';
import { chooseIdentityValue } from '../components/principals/identityPickerTestUtils';

const SVC_ID = 'aaaaaaaa-0000-4000-8000-000000000001';
const LOCAL_GRP_ID = 'bbbbbbbb-0000-4000-8000-000000000002';
const SSO_GRP_ID = 'cccccccc-0000-4000-8000-000000000003';
const HUMAN_ID = 'dddddddd-0000-4000-8000-000000000004';

const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

const PAGES: Partial<Record<AdminPageId, JSX.Element>> = {
  tools: <AdminToolsPage />,
};

function renderAdmin(path = '/admin/tools') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/admin" element={<AdminShell />}>
          <Route index element={<AdminOverview />} />
          {adminChildRoutes((entry) => PAGES[entry.id] ?? null)}
          <Route path="*" element={<AdminUnavailable />} />
        </Route>
        <Route path="*" element={<RouteUnavailablePage pluginsLoading={false} />} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.mocked(authenticatedFetch).mockReset();
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

test('conceals /admin/tools from non-admin members and makes no tools settings call', async () => {
  useMyPrincipal.mockReturnValue({ me: { id: HUMAN_ID, role: 'viewer' }, scopes: ['tasks:read'], settingsSurfaces: null, loading: false, failed: false, reload: () => {} });
  renderAdmin('/admin/tools');
  expect(await screen.findByRole('heading', { name: /isn’t available|not available|not found/i })).toBeInTheDocument();
  expect(authenticatedFetch).not.toHaveBeenCalled();
});

test('allows administrator to configure local-only Tool Managers Group, toggle Connector, and change owner with step-up', async () => {
  useMyPrincipal.mockReturnValue({ me: { id: HUMAN_ID, role: 'admin' }, scopes: ['root'], settingsSurfaces: null, loading: false, failed: false, reload: () => {} });
  let enabled = false;
  let managerGroupId: string | null = null;
  let ownerPrincipalId: string | null = null;

  vi.mocked(authenticatedFetch).mockImplementation(async (input, init) => {
    const url = String(input).replace(/^.*?\/api(?=\/)/, '');
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) : null;

    if (method === 'GET' && url === '/tools/settings/manager-group') {
      return reply({
        success: true,
        settings: {
          managerGroupPrincipalId: managerGroupId,
          managerGroupName: managerGroupId ? 'Tool Stewards' : null,
          revision: 'rev-mg',
          updatedByPrincipalId: null,
          updatedAt: '2026-11-27T00:00:00.000Z',
        },
      });
    }
    if (method === 'PUT' && url === '/tools/settings/manager-group') {
      managerGroupId = body.managerGroupPrincipalId;
      return reply({
        success: true,
        settings: {
          managerGroupPrincipalId: managerGroupId,
          managerGroupName: 'Tool Stewards',
          revision: 'rev-mg-2',
          updatedByPrincipalId: HUMAN_ID,
          updatedAt: '2026-11-27T00:01:00.000Z',
        },
      });
    }
    if (method === 'GET' && url === '/tools?origin=connector_unit') {
      return reply({
        success: true,
        builtins: [],
        connectors: [{
          origin: 'connector_unit',
          serviceId: SVC_ID,
          slug: 'sem-prod',
          name: 'Semaphore Prod',
          description: 'Runs playbooks',
          status: 'published',
          visibilityTier: 'unrestricted',
          currentDescriptorVersion: 1,
          isEnabled: enabled,
          hasSettingsRow: true,
          ownerPrincipalId,
          revision: 'rev-c1',
          units: [{ unitRef: 'deploy', kind: 'template', title: 'Deploy', description: null, version: null, tags: [], roles: ['implementer'], inputs: [], schemaOrigin: 'declared', linkedSkills: [] }],
          legacyListedTools: [],
        }],
      });
    }
    if (method === 'POST' && url === `/tools/connectors/${SVC_ID}/enable`) {
      enabled = true;
      return reply({ success: true, connector: { serviceId: SVC_ID, isEnabled: true } });
    }
    if (method === 'PUT' && url === `/tools/connectors/${SVC_ID}/owner`) {
      ownerPrincipalId = body.ownerPrincipalId;
      return reply({ success: true, connector: { serviceId: SVC_ID, ownerPrincipalId } });
    }
    if (method === 'GET' && url === '/groups') {
      return reply({
        success: true,
        groups: [
          { id: LOCAL_GRP_ID, name: 'Tool Stewards', description: '', memberCount: 2, identityProviderId: null, externalGroupRef: null },
          { id: SSO_GRP_ID, name: 'SSO Admins', description: '', memberCount: 5, identityProviderId: 'idp-1', externalGroupRef: 'cn=sso' },
        ],
      });
    }
    if (method === 'GET' && url.startsWith('/principals')) {
      return reply({
        success: true,
        principals: [
          { id: HUMAN_ID, kind: 'human', handle: 'ada', displayName: 'Ada', status: 'active', role: 'admin', parentPrincipalId: null },
        ],
      });
    }
    return reply({ error: 'Not found' }, 404);
  });

  const user = userEvent.setup();
  renderAdmin('/admin/tools');

  expect(await screen.findByRole('heading', { name: 'Tools' })).toBeInTheDocument();
  expect(await screen.findByText('Semaphore Prod')).toBeInTheDocument();
  expect(screen.getByText('Disabled for unit dispatch')).toBeInTheDocument();

  const mgSelect = screen.getByRole('combobox', { name: /Tool Managers Group/i });
  expect(within(mgSelect).getByRole('option', { name: /Tool Stewards/ })).toBeInTheDocument();
  expect(within(mgSelect).queryByRole('option', { name: /SSO Admins/ })).not.toBeInTheDocument();

  await user.selectOptions(mgSelect, LOCAL_GRP_ID);
  await user.click(screen.getByRole('button', { name: /Save manager group/i }));
  expect(screen.getByText('tool.manager_group.set:tool-registry-settings')).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Confirm step-up' }));
  expect(await screen.findByText(/Tool Managers Group updated/i)).toBeInTheDocument();

  await user.click(screen.getByRole('button', { name: /Enable unit dispatch/i }));
  expect(screen.getByText(`tool.connector.enable:${SVC_ID}`)).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Confirm step-up' }));
  expect(await screen.findByText('Enabled for unit dispatch')).toBeInTheDocument();

  const ownerSelect = screen.getByLabelText(/Owner for Semaphore Prod/i);
  chooseIdentityValue(ownerSelect, HUMAN_ID);
  await user.click(screen.getByRole('button', { name: /Update owner/i }));
  expect(screen.getByText(`tool.connector.owner:${SVC_ID}`)).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Confirm step-up' }));
  expect(await screen.findByText(/Connector owner updated/i)).toBeInTheDocument();
});
