// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { ToolDetailPage } from './ToolDetailPage';
import { AddToolWizardModal } from '../components/tools/AddToolWizardModal';
import { ToolSharingPanel } from '../components/tools/ToolSharingPanel';
import { ToolAreaAudienceDialog } from '../components/tools/ToolAreaAudienceDialog';
import { authenticatedFetch } from '../utils/auth';
import { chooseIdentityValue } from '../components/principals/identityPickerTestUtils';

vi.setConfig({ testTimeout: 30_000 });
vi.mock('../utils/auth', () => ({ authenticatedFetch: vi.fn() }));
const mockDetailPrincipal = vi.hoisted(() => vi.fn(() => ({
  me: { id: 'admin-1', role: 'admin' },
  scopes: ['root', 'skills:write'],
})));
vi.mock('../hooks/usePrincipals', () => ({
  useMyPrincipal: () => mockDetailPrincipal(),
}));
vi.mock('../components/access/StepUpDialog', () => ({
  StepUpDialog: ({ action, targetId, onToken, onCancel }: {
    action: string; targetId: string; onToken: (t: string) => void; onCancel: () => void;
  }) => (
    <div role="dialog" aria-label="Confirm step-up">
      <p>{action}:{targetId}</p>
      <button type="button" onClick={() => onToken('su_tok_v16')}>Confirm step-up</button>
      <button type="button" onClick={onCancel}>Cancel step-up</button>
    </div>
  ),
}));

beforeEach(() => {
  mockDetailPrincipal.mockReturnValue({ me: { id: 'admin-1', role: 'admin' }, scopes: ['root', 'skills:write'] });
});
afterEach(() => { cleanup(); vi.resetAllMocks(); });

const reply = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });

const SVC_ID = 'aaaaaaaa-1111-4111-8111-111111111111';
const USER_2 = 'bbbbbbbb-2222-4222-8222-222222222222';
const GRP_1 = 'cccccccc-3333-4333-8333-333333333333';

test('ToolDetailPage renders builtin human detail, copyable MCP/CLI examples, and zero run controls', async () => {
  vi.mocked(authenticatedFetch).mockResolvedValue(
    reply({
      success: true,
      origin: 'builtin_operation',
      tool: {
        origin: 'builtin_operation',
        id: 'relayhall_task_list',
        name: 'relayhall_task_list',
        area: 'tasks',
        humanTitle: 'List Tasks',
        humanSummary: 'Browse board Tasks.',
        humanLongDescription: 'Detailed explanation of task listing.',
        permissionLabel: 'Requires tasks:read',
        cliExample: 'relayhall list --status todo',
        mcpExample: '{"name":"relayhall_task_list","arguments":{}}',
        audienceMode: 'everyone',
        audienceAllowed: true,
        description: 'List tasks',
        plane: 'introspection',
        effect: 'read',
        requiredScope: 'tasks:read',
        inputSchema: { type: 'object', properties: { limit: { type: 'number', description: 'Limit rows' } }, required: [] },
        isEnabled: true,
        linkedSkills: [],
      },
    }),
  );

  render(
    <MemoryRouter initialEntries={['/tools/relayhall_task_list']}>
      <Routes>
        <Route path="/tools/:idOrSlug" element={<ToolDetailPage />} />
      </Routes>
    </MemoryRouter>,
  );

  expect(await screen.findByRole('heading', { name: 'List Tasks' })).toBeInTheDocument();
  expect(screen.getByText('Detailed explanation of task listing.')).toBeInTheDocument();
  expect(screen.getByText('relayhall list --status todo')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: /Copy MCP call/i })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: /Copy CLI command/i })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /run|execute|invoke/i })).not.toBeInTheDocument();
});

test('AddToolWizardModal submits guided connector with kind=connector, area, unit, and step-up', async () => {
  const onCreated = vi.fn();
  const onClose = vi.fn();

  vi.mocked(authenticatedFetch).mockImplementation(async (input, init) => {
    const url = String(input).replace(/^.*?\/api(?=\/)/, '');
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (method === 'POST' && url === '/tools/connectors') {
      expect(body.kind).toBe('connector');
      expect(body.area).toBe('knowledge');
      expect(body.stepUpToken).toBe('su_tok_v16');
      return reply({
        success: true,
        connector: {
          origin: 'connector_unit',
          serviceId: SVC_ID,
          slug: body.slug,
          name: body.name,
          description: body.description,
          status: 'draft',
          visibilityTier: 'unrestricted',
          currentDescriptorVersion: 1,
          isEnabled: false,
          hasSettingsRow: true,
          ownerPrincipalId: 'admin-1',
          revision: 'r1',
          audienceMode: 'restricted',
          sharedWithMe: true,
          shareCount: 0,
          units: [],
          legacyListedTools: [],
        },
        service: { id: SVC_ID },
      }, 201);
    }
    return reply({ error: 'unexpected' }, 404);
  });

  const user = userEvent.setup();
  render(<AddToolWizardModal open onClose={onClose} onCreated={onCreated} />);

  await user.type(screen.getByLabelText(/Tool name/i), 'Knowledge Syncer');
  await user.type(screen.getByLabelText(/What it does/i), 'Syncs knowledge securely');
  await user.selectOptions(screen.getByLabelText(/^Area$/i), 'knowledge');
  await user.type(screen.getByLabelText(/Unit title/i), 'Sync Notes');
  await user.type(screen.getByLabelText(/Unit reference/i), 'sync.notes');
  await user.click(screen.getByRole('button', { name: /Create Connector/i }));

  expect(screen.getByText('tool.connector.create:connector-create')).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Confirm step-up' }));

  expect(onCreated).toHaveBeenCalledWith(expect.objectContaining({ serviceId: SVC_ID, isEnabled: false, audienceMode: 'restricted' }));
});

test('ToolSharingPanel saves include-only shares with step-up', async () => {
  vi.mocked(authenticatedFetch).mockImplementation(async (input, init) => {
    const url = String(input).replace(/^.*?\/api(?=\/)/, '');
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (method === 'GET' && url === `/tools/connectors/${SVC_ID}/shares`) {
      return reply({ success: true, serviceId: SVC_ID, slug: 'k-sync', name: 'K Sync', audienceMode: 'restricted', sharedWithMe: true, shareCount: 0, shares: [] });
    }
    if (method === 'GET' && url.startsWith('/object-access/shareable-targets')) {
      return reply({
        success: true,
        groups: [{ id: GRP_1, name: 'Data Team', activeMemberCount: 3 }],
        people: [{ id: USER_2, handle: 'carol', displayName: 'Carol', accountRoleCeiling: 'user' }],
      });
    }
    if (method === 'PUT' && url === `/tools/connectors/${SVC_ID}/shares`) {
      expect(body.shares).toEqual([{ subjectType: 'group', subjectId: GRP_1 }]);
      return reply({
        success: true,
        serviceId: SVC_ID,
        slug: 'k-sync',
        name: 'K Sync',
        audienceMode: 'restricted',
        sharedWithMe: true,
        shareCount: 1,
        shares: [{ subjectType: 'group', subjectId: GRP_1, label: 'Data Team', handle: null, createdAt: '2026-11-28T00:00:00Z' }],
      });
    }
    return reply({ error: 'not found' }, 404);
  });

  const user = userEvent.setup();
  render(<ToolSharingPanel serviceId={SVC_ID} toolName="K Sync" canManage />);

  const select = await screen.findByLabelText(/Add person or group to tool shares/i);
  await user.selectOptions(select, `group:${GRP_1}`);
  await user.click(screen.getByRole('button', { name: 'Include' }));
  await user.click(screen.getByRole('button', { name: /Save sharing settings/i }));

  expect(screen.getByText(`tool.connector.share:${SVC_ID}`)).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Confirm step-up' }));
  expect(await screen.findByText(/Updated: shared with 1 entry/i)).toBeInTheDocument();
});

test('ToolAreaAudienceDialog restricts an area with step-up', async () => {
  const onSaved = vi.fn();
  const onClose = vi.fn();
  vi.mocked(authenticatedFetch).mockImplementation(async (input, init) => {
    const url = String(input).replace(/^.*?\/api(?=\/)/, '');
    const method = (init?.method ?? 'GET').toUpperCase();
    if (method === 'GET' && url.startsWith('/object-access/shareable-targets')) {
      return reply({
        success: true,
        groups: [],
        people: [{ id: USER_2, handle: 'carol', displayName: 'Carol', accountRoleCeiling: 'user' }],
      });
    }
    if (method === 'PUT' && url === '/tools/areas/knowledge/audience') {
      return reply({
        success: true,
        area: {
          area: 'knowledge',
          title: 'Knowledge',
          explanation: 'Knowledge tools',
          audienceMode: 'restricted',
          allowedForMe: true,
          revision: 'r2',
          updatedByPrincipalId: 'admin-1',
          updatedAt: '2026-11-28T00:00:00Z',
          members: [{ subjectType: 'account', subjectId: USER_2, label: 'Carol (carol)', handle: 'carol', createdAt: '2026-11-28T00:00:00Z' }],
        },
      });
    }
    return reply({ error: 'not found' }, 404);
  });

  const user = userEvent.setup();
  render(
    <ToolAreaAudienceDialog
      areaEntry={{
        area: 'knowledge',
        title: 'Knowledge',
        explanation: 'Knowledge tools',
        audienceMode: 'everyone',
        allowedForMe: true,
        revision: 'r1',
        updatedByPrincipalId: null,
        updatedAt: '2026-11-28T00:00:00Z',
        members: [],
      }}
      onClose={onClose}
      onSaved={onSaved}
    />,
  );

  await user.click(screen.getByLabelText(/Restricted — include-only/i));
  const sel = await screen.findByLabelText(/Add person or group to area audience/i);
  await user.selectOptions(sel, `account:${USER_2}`);
  await user.click(screen.getByRole('button', { name: 'Include' }));
  await user.click(screen.getByRole('button', { name: /Save area audience/i }));
  expect(screen.getByText('tool.area.audience:knowledge')).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Confirm step-up' }));

  expect(onSaved).toHaveBeenCalled();
  expect(onClose).toHaveBeenCalled();
});

function LocationEcho() {
  const loc = useLocation();
  return <div data-testid="loc">{loc.pathname}{loc.search}</div>;
}

test('ToolDetailPage "Create a task with this tool" points to /tasks?create=1 with serviceId and unitRef', async () => {
  vi.mocked(authenticatedFetch).mockResolvedValue(
    reply({
      success: true,
      origin: 'connector_unit',
      connector: {
        origin: 'connector_unit',
        serviceId: SVC_ID,
        slug: 'sem-prod',
        name: 'Semaphore Prod',
        description: 'Runs playbooks',
        status: 'published',
        visibilityTier: 'unrestricted',
        currentDescriptorVersion: 3,
        isEnabled: true,
        hasSettingsRow: true,
        ownerPrincipalId: null,
        revision: 'r1',
        audienceMode: 'restricted',
        sharedWithMe: true,
        shareCount: 1,
        units: [{
          unitRef: 'deploy.web',
          kind: 'workflow',
          title: 'Deploy Web',
          summary: 'Deploy site',
          area: 'projects',
          description: null,
          version: '1.0',
          tags: [],
          roles: ['implementer'],
          inputs: [],
          schemaOrigin: 'declared',
          linkedSkills: [],
        }],
        legacyListedTools: [],
      },
      unit: {
        unitRef: 'deploy.web',
        kind: 'workflow',
        title: 'Deploy Web',
        summary: 'Deploy site',
        area: 'projects',
        description: null,
        version: '1.0',
        tags: [],
        roles: ['implementer'],
        inputs: [],
        schemaOrigin: 'declared',
        linkedSkills: [],
      },
    }),
  );

  const user = userEvent.setup();
  render(
    <MemoryRouter initialEntries={['/tools/connector%3Asem-prod%3Adeploy.web']}>
      <Routes>
        <Route path="/tools/:idOrSlug" element={<ToolDetailPage />} />
        <Route path="/tasks" element={<LocationEcho />} />
      </Routes>
    </MemoryRouter>,
  );

  const link = await screen.findByRole('link', { name: /Create a task with this tool/i });
  await user.click(link);
  expect(screen.getByTestId('loc')).toHaveTextContent(`/tasks?create=1&serviceId=${SVC_ID}&unitRef=deploy.web&descriptorVersion=3`);
});


test('B1/B2/M1/M2: AddToolWizardModal owner selector submits ownerPrincipalId; ToolDetailPage supports Tool Manager canManageShares, syncs share badge, fixes CLI fallback, and renders built-in Everyone audience + admin manage button', async () => {
  const onCreated = vi.fn();
  const onClose = vi.fn();

  vi.mocked(authenticatedFetch).mockImplementation(async (input, init) => {
    const url = String(input).replace(/^.*?\/api(?=\/)/, '');
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (method === 'GET' && url.startsWith('/object-access/shareable-targets')) {
      return reply({
        success: true,
        groups: [{ id: GRP_1, name: 'Tool Managers', activeMemberCount: 2 }],
        people: [{ id: USER_2, handle: 'carol', displayName: 'Carol', accountRoleCeiling: 'user' }],
      });
    }
    if (method === 'POST' && url === '/tools/connectors') {
      expect(body.ownerPrincipalId).toBe(USER_2);
      return reply({
        success: true,
        connector: {
          origin: 'connector_unit',
          serviceId: SVC_ID,
          slug: body.slug,
          name: body.name,
          description: body.description,
          status: 'published',
          visibilityTier: 'unrestricted',
          currentDescriptorVersion: 1,
          isEnabled: false,
          hasSettingsRow: true,
          ownerPrincipalId: USER_2,
          revision: 'r1',
          audienceMode: 'restricted',
          sharedWithMe: true,
          shareCount: 0,
          units: [],
          legacyListedTools: [],
        },
      }, 201);
    }
    return reply({ error: 'unexpected' }, 404);
  });

  const user = userEvent.setup();
  render(<AddToolWizardModal open onClose={onClose} onCreated={onCreated} />);
  const ownerSelect = await screen.findByLabelText(/Who owns it/i);
  chooseIdentityValue(ownerSelect, USER_2);
  await user.type(screen.getByLabelText(/Tool name/i), 'Owned Sync');
  await user.type(screen.getByLabelText(/What it does/i), 'Owned tool description');
  await user.type(screen.getByLabelText(/Unit title/i), 'Sync Owned');
  await user.type(screen.getByLabelText(/Unit reference/i), 'sync.owned');
  await user.click(screen.getByRole('button', { name: /Create Connector/i }));
  await user.click(screen.getByRole('button', { name: 'Confirm step-up' }));
  expect(onCreated).toHaveBeenCalledWith(expect.objectContaining({ ownerPrincipalId: USER_2 }));

  // Built-in detail (M2): admin sees Audience: Everyone + Who can use this tool + Manage area audience
  cleanup();
  mockDetailPrincipal.mockReturnValue({ me: { id: 'admin-1', role: 'admin' }, scopes: ['root'] });
  vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
    const url = String(input).replace(/^.*?\/api(?=\/)/, '');
    if (url === '/tools/relayhall_task_list') {
      return reply({
        success: true,
        origin: 'builtin_operation',
        tool: {
          origin: 'builtin_operation',
          id: 'relayhall_task_list',
          name: 'relayhall_task_list',
          area: 'tasks',
          humanTitle: 'List Tasks',
          humanSummary: 'Browse board Tasks.',
          humanLongDescription: 'Detailed explanation.',
          permissionLabel: 'Tasks: read',
          cliExample: 'relayhall list --status todo',
          mcpExample: '{"name":"relayhall_task_list","arguments":{}}',
          audienceMode: 'everyone',
          audienceAllowed: true,
          description: 'List tasks',
          plane: 'introspection',
          effect: 'read',
          requiredScope: 'tasks:read',
          inputSchema: { type: 'object', properties: {} },
          isEnabled: true,
          linkedSkills: [],
        },
      });
    }
    return reply({ error: 'not found' }, 404);
  });

  render(
    <MemoryRouter initialEntries={['/tools/relayhall_task_list']}>
      <Routes>
        <Route path="/tools/:idOrSlug" element={<ToolDetailPage />} />
      </Routes>
    </MemoryRouter>,
  );
  expect(await screen.findByText('Audience: Everyone')).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: /Who can use this tool/i })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: /Manage area audience/i })).toBeInTheDocument();

  // Connector detail (B1/B2/M1): Tool Manager (non-admin, non-owner, no c.shares array) with canManageShares=true sees Refresh units & ToolSharingPanel, synced badge count, and valid CLI fallback
  cleanup();
  mockDetailPrincipal.mockReturnValue({ me: { id: 'tm-1', role: 'user' }, scopes: ['tasks:read'] });
  vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
    const url = String(input).replace(/^.*?\/api(?=\/)/, '');
    if (url === '/tools/connector%3Asem-prod%3Adeploy.web') {
      return reply({
        success: true,
        origin: 'connector_unit',
        connector: {
          origin: 'connector_unit',
          serviceId: SVC_ID,
          slug: 'sem-prod',
          name: 'Semaphore Prod',
          description: 'Runs playbooks',
          status: 'published',
          visibilityTier: 'unrestricted',
          currentDescriptorVersion: 3,
          isEnabled: true,
          hasSettingsRow: true,
          ownerPrincipalId: USER_2,
          revision: 'r1',
          audienceMode: 'restricted',
          sharedWithMe: true,
          shareCount: 2,
          canManageShares: true,
          units: [{
            unitRef: 'deploy.web',
            kind: 'workflow',
            title: 'Deploy Web',
            summary: 'Deploy site',
            area: 'projects',
            description: null,
            version: '1.0',
            tags: [],
            roles: ['implementer'],
            inputs: [],
            schemaOrigin: 'declared',
            linkedSkills: [],
          }],
          legacyListedTools: [],
        },
        unit: {
          unitRef: 'deploy.web',
          kind: 'workflow',
          title: 'Deploy Web',
          summary: 'Deploy site',
          area: 'projects',
          description: null,
          version: '1.0',
          tags: [],
          roles: ['implementer'],
          inputs: [],
          schemaOrigin: 'declared',
          linkedSkills: [],
        },
      });
    }
    if (url === `/tools/connectors/${SVC_ID}/shares`) {
      return reply({
        success: true,
        serviceId: SVC_ID,
        slug: 'sem-prod',
        name: 'Semaphore Prod',
        audienceMode: 'restricted',
        sharedWithMe: true,
        shareCount: 1,
        shares: [{ subjectType: 'account', subjectId: USER_2, label: 'Carol (carol)', handle: 'carol', createdAt: '2026-11-28T00:00:00Z' }],
      });
    }
    if (url.startsWith('/object-access/shareable-targets')) {
      return reply({ success: true, groups: [], people: [] });
    }
    return reply({ error: 'not found' }, 404);
  });

  render(
    <MemoryRouter initialEntries={['/tools/connector%3Asem-prod%3Adeploy.web']}>
      <Routes>
        <Route path="/tools/:idOrSlug" element={<ToolDetailPage />} />
      </Routes>
    </MemoryRouter>,
  );
  expect(await screen.findByRole('button', { name: /Refresh units/i })).toBeInTheDocument();
  expect(await screen.findByText('Carol (carol)')).toBeInTheDocument();
  expect(screen.getByText('Restricted (1 share)')).toBeInTheDocument();
  expect(screen.getByText('relayhall create "Run Deploy Web" --service sem-prod --unit deploy.web')).toBeInTheDocument();
});


test('ToolAreaAudienceDialog refuses empty audience when restricting an area (E1149)', async () => {
  const onSaved = vi.fn();
  const onClose = vi.fn();
  vi.mocked(authenticatedFetch).mockResolvedValue(
    reply({ success: true, groups: [], people: [] }),
  );

  const user = userEvent.setup();
  render(
    <ToolAreaAudienceDialog
      areaEntry={{
        area: 'projects',
        title: 'Projects',
        explanation: 'Projects tools',
        audienceMode: 'everyone',
        allowedForMe: true,
        revision: 'r1',
        updatedByPrincipalId: null,
        updatedAt: '2026-11-28T00:00:00Z',
        members: [],
      }}
      onClose={onClose}
      onSaved={onSaved}
    />,
  );

  await user.click(screen.getByLabelText(/Restricted — include-only/i));
  expect(screen.getByText(/Include at least one person or group before restricting this area/i)).toBeInTheDocument();
  const saveBtn = screen.getByRole('button', { name: /Save area audience/i });
  expect(saveBtn).toBeDisabled();
  expect(screen.queryByText('tool.area.audience:projects')).not.toBeInTheDocument();
  expect(onSaved).not.toHaveBeenCalled();
});
