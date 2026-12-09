// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { ToolsPage } from './ToolsPage';
import { ToolDetailPage } from './ToolDetailPage';
import { authenticatedFetch } from '../utils/auth';

vi.setConfig({ testTimeout: 30_000 });
vi.mock('../utils/auth', () => ({ authenticatedFetch: vi.fn() }));
const mockUseMyPrincipal = vi.hoisted(() => vi.fn(() => ({ me: { id: 'u-1', role: 'editor' }, scopes: ['tasks:read', 'skills:write'] })));
vi.mock('../hooks/usePrincipals', () => ({
  useMyPrincipal: () => mockUseMyPrincipal(),
}));

beforeEach(() => {
  mockUseMyPrincipal.mockReturnValue({ me: { id: 'u-1', role: 'editor' }, scopes: ['tasks:read', 'skills:write'] });
});
afterEach(() => { cleanup(); vi.resetAllMocks(); });

const SVC_ID = '11111111-1111-4111-8111-111111111111';
const SKILL_ID = '22222222-2222-4222-8222-222222222222';
const SKILL_2_ID = '33333333-3333-4333-8333-333333333333';

const builtins = [
  {
    origin: 'builtin_operation' as const,
    id: 'relayhall_task_list',
    name: 'relayhall_task_list',
    area: 'tasks' as const,
    humanTitle: 'List Tasks',
    humanSummary: 'Browse and filter board Tasks.',
    humanLongDescription: 'Read tasks visible to your Account across Projects and Phases.',
    permissionLabel: 'Requires tasks:read',
    cliExample: 'relayhall task list',
    mcpExample: '{"name":"relayhall_task_list","arguments":{}}',
    audienceMode: 'everyone' as const,
    audienceAllowed: true,
    description: 'Read board tasks',
    plane: 'introspection',
    effect: 'read' as const,
    requiredScope: 'tasks:read',
    inputSchema: { type: 'object', properties: { limit: { type: 'number', description: 'Max tasks' } } },
    isEnabled: true as const,
    linkedSkills: [
      { linkId: 'lnk-1', skillId: SKILL_ID, skillName: 'task-triage', relationNote: 'Read first', createdAt: '2026-11-27T00:00:00.000Z' },
    ],
  },
  {
    origin: 'builtin_operation' as const,
    id: 'relayhall_task_create',
    name: 'relayhall_task_create',
    area: 'tasks' as const,
    humanTitle: 'Create a Task',
    humanSummary: 'Open a new Task on the board.',
    permissionLabel: 'Requires tasks:write',
    description: 'Create a task',
    plane: 'work',
    effect: 'change' as const,
    requiredScope: 'tasks:write',
    inputSchema: { type: 'object' },
    isEnabled: true as const,
    linkedSkills: [],
  },
];

const connectors = [
  {
    origin: 'connector_unit' as const,
    serviceId: SVC_ID,
    slug: 'sem-prod',
    name: 'Semaphore Prod',
    description: 'Runs playbooks safely',
    status: 'published',
    visibilityTier: 'unrestricted',
    currentDescriptorVersion: 2,
    isEnabled: false,
    hasSettingsRow: true,
    ownerPrincipalId: null,
    revision: 'rev-1',
    audienceMode: 'restricted' as const,
    sharedWithMe: true,
    shareCount: 1,
    units: [
      {
        unitRef: 'deploy-web',
        kind: 'template' as const,
        title: 'Deploy Web',
        summary: 'Deploy web service safely',
        area: 'projects' as const,
        description: '<script>alert(1)</script> Deploy web service',
        version: '1.0.0',
        tags: ['prod'],
        roles: ['implementer' as const],
        inputs: [{ name: 'env', type: 'string', required: true, description: 'Target environment' }],
        schemaOrigin: 'declared' as const,
        cliExample: 'relayhall create "Run Deploy Web" --service sem-prod --unit deploy-web',
        mcpExample: '{"name":"relayhall_task_create","arguments":{}}',
        linkedSkills: [
          { linkId: 'lnk-2', skillId: SKILL_ID, skillName: 'task-triage', relationNote: null, createdAt: '2026-11-27T00:00:00.000Z' },
        ],
      },
    ],
    legacyListedTools: [
      { name: 'legacy-webhook', description: 'Old descriptor entry', status: 'listed_not_runnable' as const },
    ],
  },
];

const reply = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const mount = (initial = '/tools') => render(
  <MemoryRouter initialEntries={[initial]}>
    <Routes>
      <Route path="/tools" element={<ToolsPage />} />
      <Route path="/tools/:idOrSlug" element={<ToolDetailPage />} />
    </Routes>
  </MemoryRouter>,
);

test('renders manual banner, 8 area groups, Built-in vs Installed distinction, Developer toggle, and zero execution buttons', async () => {
  vi.mocked(authenticatedFetch).mockResolvedValue(reply({ success: true, builtins, connectors }));
  const user = userEvent.setup();
  mount();

  expect(await screen.findByText('Deploy Web')).toBeInTheDocument();
  expect(screen.getByRole('note')).toHaveTextContent(/Listing a tool here grants nothing/i);
  expect(screen.getByRole('heading', { name: 'Tasks' })).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: 'Knowledge' })).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: 'Projects' })).toBeInTheDocument();

  // People view hides raw snake_case builtin id in main heading until Developer view is toggled
  expect(screen.getByRole('link', { name: 'List Tasks' })).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: /Developer view/i }));
  expect(screen.getByRole('link', { name: 'relayhall_task_list' })).toBeInTheDocument();

  // Untrusted connector text renders as plain text, not HTML
  expect(screen.getByText('Deploy web service safely')).toBeInTheDocument();
  expect(document.querySelector('script')).toBeNull();

  // Origin filter
  await user.selectOptions(screen.getByLabelText(/Tool origin/i), 'connector_unit');
  expect(screen.queryByRole('link', { name: 'relayhall_task_list' })).not.toBeInTheDocument();
  expect(screen.getByText(/Disabled for unit dispatch/i)).toBeInTheDocument();

  await user.selectOptions(screen.getByLabelText(/Tool origin/i), 'all');
  await user.selectOptions(screen.getByLabelText(/Operation type/i), 'read');
  expect(screen.getByRole('link', { name: 'relayhall_task_list' })).toBeInTheDocument();
  expect(screen.queryByRole('link', { name: 'relayhall_task_create' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /run|execute|invoke/i })).not.toBeInTheDocument();
});

test('navigates to /tools/:idOrSlug detail page with copyable examples, Create a task link, and skill linking', async () => {
  const currentBuiltins = structuredClone(builtins);
  vi.mocked(authenticatedFetch).mockImplementation(async (input, init) => {
    const url = String(input).replace(/^.*?\/api(?=\/)/, '');
    const method = (init?.method ?? 'GET').toUpperCase();
    if (method === 'GET' && url === '/tools') {
      return reply({ success: true, builtins: currentBuiltins, connectors });
    }
    if (method === 'GET' && url === '/tools/connector%3Asem-prod%3Adeploy-web') {
      return reply({ success: true, origin: 'connector_unit', connector: connectors[0], unit: connectors[0].units[0] });
    }
    if (method === 'GET' && url.startsWith('/skills')) {
      return reply({ success: true, skills: [{ id: SKILL_2_ID, name: 'deploy-checklist' }] });
    }
    if (method === 'POST' && url === `/tools/builtins/relayhall_task_create/skills/${SKILL_2_ID}`) {
      currentBuiltins[1].linkedSkills = [{
        linkId: 'lnk-new', skillId: SKILL_2_ID, skillName: 'deploy-checklist', relationNote: 'Always verify', createdAt: '2026-11-27T01:00:00.000Z',
      }];
      return reply({ success: true, link: { id: 'lnk-new' } }, 201);
    }
    if (method === 'DELETE' && url === `/tools/builtins/relayhall_task_create/skills/${SKILL_2_ID}`) {
      currentBuiltins[1].linkedSkills = [];
      return reply({ success: true });
    }
    return reply({ error: 'Not found' }, 404);
  });

  const user = userEvent.setup();
  mount();
  expect(await screen.findByText('Deploy Web')).toBeInTheDocument();

  // Link and unlink a skill on builtin tool
  const card = screen.getByRole('link', { name: 'Create a Task' }).closest('article')!;
  await user.click(within(card).getByRole('button', { name: /Link skill/i }));
  await user.selectOptions(within(card).getByLabelText(/Choose skill/i), SKILL_2_ID);
  await user.type(within(card).getByLabelText(/Relation note/i), 'Always verify');
  await user.click(within(card).getByRole('button', { name: /Save link/i }));
  expect(await within(card).findByRole('link', { name: 'deploy-checklist' })).toBeInTheDocument();

  await user.click(within(card).getByRole('button', { name: /Unlink deploy-checklist/i }));
  expect(within(card).queryByRole('link', { name: 'deploy-checklist' })).not.toBeInTheDocument();

  // Navigate to dedicated /tools/:idOrSlug detail route for Connector unit
  await user.click(screen.getByRole('link', { name: 'Deploy Web' }));
  expect(await screen.findByRole('heading', { name: 'Deploy Web' })).toBeInTheDocument();
  expect(screen.getByText('Target environment')).toBeInTheDocument();
  const createTaskLink = screen.getByRole('link', { name: /Create a task with this tool/i });
  expect(createTaskLink).toHaveAttribute('href', `/tasks?create=1&serviceId=${SVC_ID}&unitRef=deploy-web&descriptorVersion=2`);
});

test.each([403, 500])('shows HTTP %s as error, not empty; retry recovers', async status => {
  vi.mocked(authenticatedFetch)
    .mockResolvedValueOnce(reply({}, status))
    .mockResolvedValueOnce(reply({ success: true, builtins, connectors: [] }));
  const user = userEvent.setup();
  mount();
  expect(await screen.findByRole('alert')).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByRole('link', { name: 'List Tasks' })).toBeInTheDocument();
});

test('distinguishes a valid empty tool registry', async () => {
  vi.mocked(authenticatedFetch).mockResolvedValue(reply({ success: true, builtins: [], connectors: [] }));
  mount();
  expect(await screen.findByText(/No tools are visible/i)).toBeInTheDocument();
});


test('B1/B3: Add tool gated by viewerCanAddTools (not editor role), installed rows show Makes changes + Connector share + Services: invoke, and effect/permission filters work', async () => {
  mockUseMyPrincipal.mockReturnValue({ me: { id: 'u-1', role: 'editor' }, scopes: ['tasks:read', 'services:write', 'tools:write'] });
  vi.mocked(authenticatedFetch).mockResolvedValue(
    reply({ success: true, builtins, connectors, viewerCanAddTools: false }),
  );
  const user = userEvent.setup();
  mount();

  expect(await screen.findByText('Deploy Web')).toBeInTheDocument();
  // Non-manager editor must NOT see Add tool button even with services:write/tools:write
  expect(screen.queryByRole('button', { name: /Add tool/i })).not.toBeInTheDocument();

  // Installed connector row shows effect (Makes changes) and permission needed (Connector share + Services: invoke)
  const connCard = screen.getByRole('link', { name: 'Deploy Web' }).closest('article')!;
  expect(within(connCard).getByText('Makes changes')).toBeInTheDocument();
  expect(within(connCard).getByText('Connector share + Services: invoke')).toBeInTheDocument();

  // Operation type = change includes installed connectors AND change built-ins, excluding read built-ins
  await user.selectOptions(screen.getByLabelText(/Operation type/i), 'change');
  expect(screen.getByRole('link', { name: 'Deploy Web' })).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Create a Task' })).toBeInTheDocument();
  expect(screen.queryByRole('link', { name: 'List Tasks' })).not.toBeInTheDocument();

  // Permission needed filter isolates installed connectors
  await user.selectOptions(screen.getByLabelText(/Operation type/i), 'all');
  await user.selectOptions(screen.getByLabelText(/Permission needed/i), 'Connector share + Services: invoke');
  expect(screen.getByRole('link', { name: 'Deploy Web' })).toBeInTheDocument();
  expect(screen.queryByRole('link', { name: 'Create a Task' })).not.toBeInTheDocument();

  // Non-admin Tool Manager user DOES see Add tool when viewerCanAddTools=true
  cleanup();
  mockUseMyPrincipal.mockReturnValue({ me: { id: 'u-2', role: 'user' }, scopes: ['tasks:read'] });
  vi.mocked(authenticatedFetch).mockResolvedValue(
    reply({ success: true, builtins, connectors, viewerCanAddTools: true }),
  );
  mount();
  expect(await screen.findByRole('button', { name: /Add tool/i })).toBeInTheDocument();
});
