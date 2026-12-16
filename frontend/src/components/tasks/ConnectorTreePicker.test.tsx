// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import axe from 'axe-core';
import { ConnectorTreePicker } from './ConnectorTreePicker';
import { buildConnectorTree, type ConnectorTreePrincipal } from './connectorTree';
import { chooseConnectorValue, connectorRowTexts, connectorValues } from './connectorTreeTestUtils';
import { identityRowTexts } from '../principals/identityPickerTestUtils';
import ExecutionProfileEditor from './ExecutionProfileEditor';
import { DefaultRolesSection } from '../projects/DefaultRolesSection';
import { TaskForm, type TaskFormValue } from './TaskForm';
import { clearConnectorOptionCaches, type ConnectorSummary } from '../../hooks/useConnectorOptions';
import { authenticatedFetch } from '../../utils/auth';

vi.mock('../../utils/auth', () => ({ authenticatedFetch: vi.fn() }));
vi.setConfig({ testTimeout: 30_000 });

const ALICE: ConnectorTreePrincipal = { id: 'u-alice', kind: 'human', handle: 'alice', displayName: 'Alice Chen', parentPrincipalId: null };
const BOB: ConnectorTreePrincipal = { id: 'u-bob', kind: 'human', handle: 'bob', displayName: 'Bob Patel', parentPrincipalId: null };
const CAROL: ConnectorTreePrincipal = { id: 'u-carol', kind: 'human', handle: 'carol', displayName: 'Carol Diaz', parentPrincipalId: null };
const ALICE_SVC_P: ConnectorTreePrincipal = { id: 'sp-alice', kind: 'service', handle: 'alice-runner', parentPrincipalId: 'u-alice' };
const BOB_SVC_P: ConnectorTreePrincipal = { id: 'sp-bob-pub', kind: 'service', handle: 'bob-pub', parentPrincipalId: 'u-bob' };
const BOB_PRIV_P: ConnectorTreePrincipal = { id: 'sp-bob-priv', kind: 'service', handle: 'bob-priv', parentPrincipalId: 'u-bob' };
const ORG_SVC_P: ConnectorTreePrincipal = { id: 'sp-org', kind: 'service', handle: 'org-ci', parentPrincipalId: null };

const PRINCIPALS: ConnectorTreePrincipal[] = [ALICE, BOB, CAROL, ALICE_SVC_P, BOB_SVC_P, BOB_PRIV_P, ORG_SVC_P];

const CONNECTORS: ConnectorSummary[] = [
  { id: 'c-alice-own', slug: 'alice-runner', name: 'Alice Runner', principalId: 'sp-alice', selectability: 'personal', currentDescriptorVersion: 1 },
  { id: 'c-bob-approval', slug: 'bob-deploy', name: 'Bob Deploy', principalId: 'sp-bob-pub', selectability: 'on_approval', currentDescriptorVersion: 2 },
  { id: 'c-bob-private', slug: 'bob-secret', name: 'Bob Private Box', principalId: 'sp-bob-priv', selectability: 'personal', currentDescriptorVersion: 1 },
  { id: 'c-org-shared', slug: 'org-ci', name: 'Org CI Runner', principalId: 'sp-org', selectability: 'shared', currentDescriptorVersion: 4 },
];

beforeEach(() => {
  vi.clearAllMocks();
  clearConnectorOptionCaches();
});

afterEach(cleanup);

describe('connectorTree & ConnectorTreePicker (27070841)', () => {
  test('filters out other humans personal Connectors while keeping own, on_approval, shared, and graceful pre-219 fallback', () => {
    const filtered = buildConnectorTree({
      connectors: CONNECTORS,
      principals: PRINCIPALS,
      viewerPrincipal: ALICE,
    });

    expect(filtered.hiddenPrivateCount).toBe(1);
    expect(filtered.visibleConnectors.map((c) => c.id)).toEqual([
      'c-alice-own',
      'c-bob-approval',
      'c-org-shared',
    ]);
    expect(filtered.groups.map((g) => ({ id: g.id, label: g.label, children: g.children.map((l) => l.connector.id) }))).toEqual([
      { id: 'u-alice', label: 'Alice Chen (@alice)', children: ['c-alice-own'] },
      { id: 'u-bob', label: 'Bob Patel (@bob)', children: ['c-bob-approval'] },
      { id: '__shared_org__', label: 'Shared / Org Service Connectors', children: ['c-org-shared'] },
    ]);

    // Pre-219 fallback (no selectability column on API response) keeps connectors visible
    const pre219 = CONNECTORS.map(({ selectability: _s, ...rest }) => rest);
    const fallback = buildConnectorTree({ connectors: pre219, principals: PRINCIPALS, viewerPrincipal: ALICE });
    expect(fallback.hiddenPrivateCount).toBe(0);
    expect(fallback.visibleConnectors).toHaveLength(4);
  });

  test('renders Basic (no Connector) at top, Human -> Connectors branches, On approval badge, and searches by Connector and Human owner', async () => {
    const onChange = vi.fn();
    const view = render(
      <label>
        Connector
        <ConnectorTreePicker
          value=""
          onChange={onChange}
          connectors={CONNECTORS}
          principals={PRINCIPALS}
          viewerPrincipal={ALICE}
        />
      </label>,
    );

    const trigger = screen.getByLabelText('Connector');
    expect(trigger).toHaveAttribute('aria-haspopup', 'tree');
    expect(connectorValues(trigger)).toEqual(['', 'c-alice-own', 'c-bob-approval', 'c-org-shared']);

    const texts = connectorRowTexts(trigger);
    expect(texts[0]).toContain('Basic (no Connector)');
    expect(texts.some((t) => t.includes('Alice Chen (@alice) (You)'))).toBe(true);
    expect(texts.some((t) => t.includes('Bob Patel (@bob)'))).toBe(true);
    expect(texts.some((t) => t.includes('Shared / Org Service Connectors'))).toBe(true);
    expect(texts.some((t) => t.includes('Bob Private Box'))).toBe(false);

    // Search by owning human handle ("bob") shows Bob's on_approval connector with badge
    fireEvent.click(trigger);
    const search = screen.getByRole('textbox', { name: 'Search Connector' });
    fireEvent.change(search, { target: { value: 'bob' } });

    const tree = screen.getByRole('tree', { name: 'Connector' });
    expect(within(tree).getByText('Bob Deploy')).toBeInTheDocument();
    expect(within(tree).getByText('On approval')).toBeInTheDocument();
    expect(within(tree).queryByText('Alice Runner')).toBeNull();
    expect(within(tree).queryByText('Org CI Runner')).toBeNull();

    // Search by Connector name ("org-ci") finds shared connector
    fireEvent.change(search, { target: { value: 'org-ci' } });
    expect(within(tree).getByText('Org CI Runner')).toBeInTheDocument();
    expect(within(tree).getByText('Shared')).toBeInTheDocument();

    // Keyboard navigation: ArrowDown + Enter selects Org CI Runner and restores focus
    fireEvent.change(search, { target: { value: '' } });
    const config = { rules: { 'color-contrast': { enabled: false }, region: { enabled: false } } };
    expect((await axe.run(view.container, config)).violations).toEqual([]);

    fireEvent.keyDown(search, { key: 'ArrowDown' }); // Alice group
    fireEvent.keyDown(search, { key: 'ArrowDown' }); // Alice Runner
    fireEvent.keyDown(search, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith('c-alice-own');
    expect(document.activeElement).toBe(trigger);

    // chooseConnectorValue selects Bob Deploy directly
    chooseConnectorValue(trigger, 'c-bob-approval');
    expect(onChange).toHaveBeenCalledWith('c-bob-approval');
  });

  test('ExecutionProfileEditor labels picker Connector (not Service) and uses searchable tree picker', async () => {
    vi.mocked(authenticatedFetch).mockImplementation(async (url) => {
      const path = String(url);
      if (path.includes('/services?kind=connector')) return { ok: true, status: 200, json: async () => ({ success: true, services: CONNECTORS }) } as Response;
      if (path.includes('/principals/me')) return { ok: true, status: 200, json: async () => ({ success: true, principal: ALICE }) } as Response;
      if (path.includes('/principals')) return { ok: true, status: 200, json: async () => ({ success: true, principals: PRINCIPALS }) } as Response;
      return { ok: true, status: 200, json: async () => ({ success: true, descriptorVersion: { version: 2, descriptor: { options: [] } } }) } as Response;
    });

    const onChange = vi.fn();
    render(<ExecutionProfileEditor value={null} onChange={onChange} />);

    const trigger = await screen.findByLabelText('Connector');
    expect(screen.queryByLabelText('Service')).toBeNull();
    await waitFor(() => expect(connectorValues(trigger)).toContain('c-bob-approval'));
    chooseConnectorValue(trigger, 'c-bob-approval');
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ serviceId: 'c-bob-approval' }));
  });

  test('DefaultRolesSection (Project/Phase Default Roles & Execution) edits Shepherd Connector via tree picker', async () => {
    vi.mocked(authenticatedFetch).mockImplementation(async (url) => {
      const path = String(url);
      if (path.includes('/default-role-profiles')) return { ok: true, status: 200, json: async () => ({ success: true, profiles: {} }) } as Response;
      if (path.includes('/personalities')) return { ok: true, status: 200, json: async () => ({ success: true, personalities: [] }) } as Response;
      if (path.includes('/services?kind=connector')) return { ok: true, status: 200, json: async () => ({ success: true, services: CONNECTORS }) } as Response;
      if (path.includes('/principals/me')) return { ok: true, status: 200, json: async () => ({ success: true, principal: ALICE }) } as Response;
      if (path.includes('/principals')) return { ok: true, status: 200, json: async () => ({ success: true, principals: PRINCIPALS }) } as Response;
      if (path.includes('/default-shepherd/candidates')) {
        return { ok: true, status: 200, json: async () => ({ success: true, candidates: [ALICE, ALICE_SVC_P, BOB_PRIV_P, ORG_SVC_P] }) } as Response;
      }
      return { ok: true, status: 200, json: async () => ({ success: true, candidates: [] }) } as Response;
    });

    render(
      <DefaultRolesSection
        target="projects"
        objectId="proj-1"
        projectId="proj-1"
        revision="rev-1"
        canEdit={true}
        shepherdPrincipalId={null}
        verifierPrincipalId={null}
        onShepherdSaved={vi.fn()}
        onVerifierSaved={vi.fn()}
        onProfileSaved={vi.fn()}
        onConflict={vi.fn()}
        onMessage={vi.fn()}
      />,
    );

    const shepherdCard = screen.getByRole('group', { name: 'Default Shepherd' });
    const shepherdPicker = await within(shepherdCard).findByRole('button', { name: /Default Shepherd/ });
    expect(shepherdPicker).toHaveAttribute('aria-haspopup', 'tree');
    await waitFor(() => expect(identityRowTexts(shepherdPicker).some(t => t.includes('Alice Runner'))).toBe(true));
    expect(identityRowTexts(shepherdPicker).some(t => t.includes('Bob Private Box'))).toBe(false);
    expect(screen.queryByLabelText('Shepherd Connector')).toBeNull();
  });

  test('TaskForm mode="blueprint" Execution & Roles selects Connectors via Human -> Connectors tree picker', () => {
    const onChange = vi.fn();
    const baseValue: TaskFormValue = {
      title: 'Check tree',
      description: '',
      definitionOfDone: '',
      constraints: '',
      status: 'todo',
      priority: 'normal',
      projectName: '',
      phaseId: '',
      tags: '',
      dueAt: null,
      personalityId: '',
      model: '',
      thinking: '',
      executionProfile: null,
      executionWarrantId: null,
      verifierPrincipalId: null,
      verificationNone: false,
      shepherdHandle: '',
      verifierHandle: '',
      implementerServiceName: '',
      subtasks: [],
      links: [],
      blockedReason: '',
    };

    render(
      <TaskForm
        value={baseValue}
        onChange={onChange}
        mode="blueprint"
        options={{
          projects: [],
          phases: [],
          personalities: [],
          principals: PRINCIPALS as any,
          viewerPrincipal: ALICE as any,
          connectors: CONNECTORS,
        }}
      />,
    );

    const assigneeConn = screen.getByLabelText('Worker Connector');
    expect(assigneeConn).toHaveAttribute('aria-haspopup', 'tree');
    expect(connectorValues(assigneeConn)).toEqual(['', 'Alice Runner', 'Bob Deploy', 'Org CI Runner']);
    chooseConnectorValue(assigneeConn, 'Bob Deploy');
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ implementerServiceName: 'Bob Deploy' }));
  });

  test('X3: shows Automation Connector badge on automation-marked Connectors in picker tree and trigger', () => {
    const connectorsWithAuto = CONNECTORS.map((c) => (
      c.id === 'c-alice-own' ? { ...c, automationMarked: true } : c
    ));
    render(
      <ConnectorTreePicker
        id="auto-picker"
        aria-label="Connector"
        value="c-alice-own"
        onChange={() => {}}
        connectors={connectorsWithAuto}
        principals={PRINCIPALS as any}
        viewerPrincipal={ALICE as any}
      />,
    );
    const trigger = screen.getByRole('button', { name: /Connector/i });
    expect(trigger).toHaveTextContent('Alice Runner (Automation Connector)');
    fireEvent.click(trigger);
    expect(screen.getByText('Automation Connector')).toBeInTheDocument();
  });

  test('omits Unconfirmed and Device unbound clutter for unknown/unbound device summaries', () => {
    const connectorsWithUnknownDevice: ConnectorSummary[] = [
      {
        ...CONNECTORS[0],
        deviceBinding: {
          bindingState: 'unknown',
          visibleDeviceLabel: null,
          availability: 'unknown',
          reportingFreshness: 'never_contacted',
          launchReadiness: 'not_ready',
        },
      },
    ];
    render(
      <ConnectorTreePicker
        id="unknown-device-picker"
        aria-label="Connector"
        value=""
        onChange={() => {}}
        connectors={connectorsWithUnknownDevice}
        principals={PRINCIPALS as any}
        viewerPrincipal={ALICE as any}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /Connector/i }));
    const tree = screen.getByRole('tree', { name: 'Connector' });
    expect(within(tree).getByText('Alice Runner')).toBeInTheDocument();
    expect(within(tree).queryByText(/Unconfirmed/i)).toBeNull();
    expect(within(tree).queryByText(/Device unbound/i)).toBeNull();
  });
});
