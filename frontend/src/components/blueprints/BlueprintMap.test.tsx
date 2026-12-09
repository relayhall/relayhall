// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import fs from 'node:fs';
import path from 'node:path';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import axe from 'axe-core';
import { BlueprintMap } from './BlueprintMap';
import { BlueprintBuilderPage } from '../../pages/BlueprintBuilderPage';
import type { BlueprintDetail, BlueprintDocument } from '../../types/blueprint';
import { authenticatedFetch } from '../../utils/auth';
import { clearConnectorOptionCaches } from '../../hooks/useConnectorOptions';
import { identityValues } from '../principals/identityPickerTestUtils';
import { chooseConnectorValue, connectorValues } from '../tasks/connectorTreeTestUtils';

vi.setConfig({ testTimeout: 30_000 });

vi.mock('../../utils/auth', () => ({
  authenticatedFetch: vi.fn(),
  auth: { getToken: () => 't', clearToken: () => {} },
}));

const fetcher = vi.mocked(authenticatedFetch);
const json = (body: unknown, status = 200) =>
  ({ ok: status < 400, status, json: async () => body } as Response);

const sampleDoc = (): BlueprintDocument => ({
  schemaVersion: 'rh.blueprint/1.0',
  blueprint: {
    key: 'release-check',
    version: 1,
    name: 'Release Check',
    summary: 'Verify and release safely.',
    tags: ['release'],
    provenance: 'human-authored',
  },
  parameters: [],
  references: [],
  target: { mode: 'new-project', project: { name: 'Release Project' } },
  phases: [
    { key: 'build', name: 'Build' },
    { key: 'verify', name: 'Verify' },
  ],
  tasks: [
    { key: 'compile', title: 'Compile', phase: 'build', status: 'todo', priority: 'high', roles: {} },
    { key: 'qa-pass', title: 'QA Pass', phase: 'verify', status: 'ideas', priority: 'normal', roles: {} },
  ],
  humanGates: [
    {
      key: 'ship-gate',
      title: 'Approve Ship',
      phase: 'verify',
      decisionPrompt: 'Ship release?',
      decider: 'owner',
      arms: [{ key: 'ship', label: 'Ship', tasks: ['qa-pass'] }],
    },
  ],
  reports: [],
  dependencies: [{ task: 'qa-pass', dependsOn: 'compile' }],
});

const sampleDetail = (doc: BlueprintDocument): BlueprintDetail => ({
  id: 'bp-1',
  key: doc.blueprint.key,
  version: 1,
  name: doc.blueprint.name,
  summary: doc.blueprint.summary,
  tags: doc.blueprint.tags ?? [],
  status: 'draft',
  contentSha256: 'abc',
  identitySha256: 'def',
  availableActions: ['edit', 'submit'],
  parameters: doc.parameters,
  references: doc.references,
  target: doc.target,
  counts: { phases: doc.phases.length, tasks: doc.tasks.length, humanGates: doc.humanGates.length },
  document: doc,
  projection: 'read',
});

if (typeof window !== 'undefined' && typeof window.PointerEvent === 'undefined') {
  class MockPointerEvent extends MouseEvent {
    pointerType: string;
    constructor(type: string, params: PointerEventInit = {}) {
      super(type, params);
      this.pointerType = params.pointerType ?? 'mouse';
    }
  }
  (window as unknown as { PointerEvent: typeof MockPointerEvent }).PointerEvent = MockPointerEvent;
}

describe('BlueprintMap & BlueprintBuilderPage', () => {
  beforeEach(() => {
  clearConnectorOptionCaches();
    vi.clearAllMocks();
    vi.useRealTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    cleanup();
  });

  test('renders phase bands, No phase band with Chosen at use on existing-project, and implicit gate edges', () => {
    const doc = sampleDoc();
    doc.target = { mode: 'existing-project', project: '{{target_project}}' };
    const onAddTask = vi.fn();
    const onAddAfter = vi.fn();
    const onAddDependency = vi.fn();
    const onRemoveDependency = vi.fn();

    const { container } = render(
      <BlueprintMap
        document={doc}
        selectedKey={null}
        onSelectNode={vi.fn()}
        onAddTask={onAddTask}
        onAddAfter={onAddAfter}
        onAddDependency={onAddDependency}
        onRemoveDependency={onRemoveDependency}
        onMoveNodeToPhase={vi.fn()}
        onAddPhase={vi.fn()}
        onRenamePhase={vi.fn()}
        onReorderPhase={vi.fn()}
        onDeletePhase={vi.fn()}
      />,
    );

    expect(screen.getByRole('region', { name: 'Build' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Verify' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'No phase' })).toBeInTheDocument();
    expect(screen.getAllByText('Chosen at use').length).toBeGreaterThan(0);

    expect(container.querySelector('[data-blueprint-node="compile"]')).toBeInTheDocument();
    expect(container.querySelector('[data-blueprint-node="ship-gate"][data-node-kind="gate"]')).toBeInTheDocument();

    const explicit = container.querySelector('[data-edge-kind="dependency"][data-edge-from="qa-pass"][data-edge-to="compile"]');
    const implicit = container.querySelector('[data-edge-kind="implicit-gate"][data-edge-from="qa-pass"][data-edge-to="ship-gate"]');
    expect(explicit).toBeInTheDocument();
    expect(implicit).toBeInTheDocument();
    expect(implicit).toHaveAttribute('stroke-dasharray', '4 4');

    // Click explicit dependency edge removes it; implicit edge has no click remove target
    const removeHit = container.querySelector('[data-remove-edge="qa-pass->compile"]');
    expect(removeHit).toBeInTheDocument();
    expect(container.querySelector('[data-remove-edge="qa-pass->ship-gate"]')).toBeNull();
    fireEvent.click(removeHit!);
    expect(onRemoveDependency).toHaveBeenCalledWith('qa-pass', 'compile');

    // + Task and Add after callbacks
    fireEvent.click(screen.getByRole('button', { name: '+ Task' }));
    expect(onAddTask).toHaveBeenCalledWith(null);
    fireEvent.click(screen.getByRole('button', { name: 'Add task after Compile' }));
    expect(onAddAfter).toHaveBeenCalledWith('compile');

    // Link gesture connects dependency
    fireEvent.click(screen.getByRole('button', { name: 'Link dependency from Compile' }));
    fireEvent.click(screen.getByRole('button', { name: 'Connect compile before Approve Ship' }));
    expect(onAddDependency).toHaveBeenCalledWith('ship-gate', 'compile');
  });

  test('phase CRUD and drag tile between bands emit expected mutations', () => {
    const doc = sampleDoc();
    const onMoveNode = vi.fn();
    const onRenamePhase = vi.fn();
    const onReorderPhase = vi.fn();
    const onDeletePhase = vi.fn();

    render(
      <BlueprintMap
        document={doc}
        selectedKey={null}
        onSelectNode={vi.fn()}
        onAddTask={vi.fn()}
        onAddAfter={vi.fn()}
        onAddDependency={vi.fn()}
        onRemoveDependency={vi.fn()}
        onMoveNodeToPhase={onMoveNode}
        onAddPhase={vi.fn()}
        onRenamePhase={onRenamePhase}
        onReorderPhase={onReorderPhase}
        onDeletePhase={onDeletePhase}
      />,
    );

    // Rename phase
    fireEvent.click(screen.getByRole('button', { name: 'Rename phase Build' }));
    fireEvent.change(screen.getByLabelText('Phase name for Build'), { target: { value: 'Compile & Package' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(onRenamePhase).toHaveBeenCalledWith('build', 'Compile & Package');

    // Reorder phase
    fireEvent.click(screen.getByRole('button', { name: 'Move phase Build down' }));
    expect(onReorderPhase).toHaveBeenCalledWith('build', 'down');

    // Delete phase
    fireEvent.click(screen.getByRole('button', { name: 'Delete phase Verify' }));
    expect(onDeletePhase).toHaveBeenCalledWith('verify');

    // Drag tile onto No phase band
    const tile = document.querySelector('[data-blueprint-node="compile"]')!;
    const noPhaseBand = screen.getByRole('region', { name: 'No phase' });
    fireEvent.dragStart(tile);
    fireEvent.drop(noPhaseBand);
    expect(onMoveNode).toHaveBeenCalledWith('compile', null);
  });

  test('BlueprintBuilderPage routes, TaskForm inspector, Depends on cycle refusal, and debounced PATCH autosave', async () => {
    let currentDoc = sampleDoc();
    const patchBodies: BlueprintDocument[] = [];
    fetcher.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes('/blueprints/bp-1') && (!init?.method || init.method === 'GET')) {
        return json({ success: true, blueprint: sampleDetail(currentDoc) });
      }
      if (url.includes('/blueprints/bp-1/versions/1') && init?.method === 'PATCH') {
        currentDoc = JSON.parse(String(init.body)) as BlueprintDocument; // S-BP-SAVE: the PATCH body is the bare document
        patchBodies.push(currentDoc);
        return json({ success: true, blueprint: sampleDetail(currentDoc) });
      }
      if (url.endsWith('/projects')) return json({ success: true, projects: [] });
      if (url.endsWith('/personalities')) return json({ success: true, personalities: [] });
      if (url.endsWith('/principals')) return json({ success: true, principals: [] });
      if (url.includes('/services')) return json({ success: true, services: [], connectors: [] });
      return json({ success: true });
    });

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={['/blueprints/bp-1/versions/1/build/tasks/compile']}>
          <Routes>
            <Route path="/blueprints/:id/versions/:n/build" element={<BlueprintBuilderPage />} />
            <Route path="/blueprints/:id/versions/:n/build/tasks/:key" element={<BlueprintBuilderPage />} />
            <Route path="/blueprints/:id/versions/:n/build/settings" element={<BlueprintBuilderPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    const titleInput = await screen.findByDisplayValue('Compile');
    expect(screen.getByRole('group', { name: 'Depends on' })).toBeInTheDocument();

    // Toggling qa-pass as dependency of compile creates a cycle (qa-pass -> compile -> qa-pass) and must be refused
    const qaCheckbox = screen.getByLabelText('QA Pass (qa-pass)');
    fireEvent.click(qaCheckbox);
    expect(await screen.findByRole('alert')).toHaveTextContent(/cycle/i);
    expect(patchBodies).toHaveLength(0);

    // Editing title through shared TaskForm triggers debounced PATCH autosave
    vi.useFakeTimers();
    fireEvent.change(titleInput, { target: { value: 'Compile artifacts' } });
    expect(patchBodies).toHaveLength(0);
    await act(async () => {
      vi.advanceTimersByTime(650);
      await Promise.resolve();
      await Promise.resolve();
    });
    vi.useRealTimers();

    await waitFor(() => expect(patchBodies.length).toBeGreaterThanOrEqual(1));
    expect(patchBodies.at(-1)?.tasks[0].title).toBe('Compile artifacts');
  });

  test('BlueprintBuilderPage settings route and axe accessibility pass', async () => {
    const currentDoc = sampleDoc();
    fetcher.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/blueprints/bp-1')) return json({ success: true, blueprint: sampleDetail(currentDoc) });
      if (url.endsWith('/projects')) return json({ success: true, projects: [] });
      if (url.endsWith('/personalities')) return json({ success: true, personalities: [] });
      if (url.endsWith('/principals')) return json({ success: true, principals: [] });
      if (url.includes('/services')) return json({ success: true, services: [], connectors: [] });
      return json({ success: true });
    });

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={['/blueprints/bp-1/versions/1/build']}>
          <Routes>
            <Route path="/blueprints/:id/versions/:n/build" element={<BlueprintBuilderPage />} />
            <Route path="/blueprints/:id/versions/:n/build/tasks/:key" element={<BlueprintBuilderPage />} />
            <Route path="/blueprints/:id/versions/:n/build/settings" element={<BlueprintBuilderPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    await screen.findByRole('region', { name: 'Blueprint workflow canvas' });
    const config = { rules: { 'color-contrast': { enabled: false }, region: { enabled: false } } };
    expect((await axe.run(view.container, config)).violations).toEqual([]);

    fireEvent.click(screen.getByRole('link', { name: /Settings/i }));
    await screen.findByRole('heading', { name: 'Blueprint settings' });
    expect((await axe.run(view.container, config)).violations).toEqual([]);
  });

  test('mobile viewport (<= 768px) opens task inspector as full sub-route with Back to map', async () => {
    const originalMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query.includes('768px'),
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
    try {
      const currentDoc = sampleDoc();
      fetcher.mockImplementation(async (input) => {
        const url = String(input);
        if (url.includes('/blueprints/bp-1')) return json({ success: true, blueprint: sampleDetail(currentDoc) });
        if (url.endsWith('/projects')) return json({ success: true, projects: [] });
        if (url.endsWith('/personalities')) return json({ success: true, personalities: [] });
        if (url.endsWith('/principals')) return json({ success: true, principals: [] });
        if (url.includes('/services')) return json({ success: true, services: [], connectors: [] });
        return json({ success: true });
      });

      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={['/blueprints/bp-1/versions/1/build/tasks/compile']}>
            <Routes>
              <Route path="/blueprints/:id/versions/:n/build" element={<BlueprintBuilderPage />} />
              <Route path="/blueprints/:id/versions/:n/build/tasks/:key" element={<BlueprintBuilderPage />} />
              <Route path="/blueprints/:id/versions/:n/build/settings" element={<BlueprintBuilderPage />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );

      await screen.findByDisplayValue('Compile');
      expect(screen.queryByRole('region', { name: 'Blueprint workflow canvas' })).toBeNull();
      expect(screen.getByRole('link', { name: /Back to map/i })).toHaveAttribute(
        'href',
        '/blueprints/bp-1/versions/1/build',
      );
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  test('BlueprintBuilderPage renders marks, auto-maintains service/principal references, and passes axe with inspector marks', async () => {
    const currentDoc = sampleDoc();
    currentDoc.tasks[0].defaults = { maxRetries: 3 };
    const patchBodies: BlueprintDocument[] = [];

    fetcher.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes('/blueprints/bp-1') && init?.method === 'PATCH') {
        const parsed = JSON.parse(String(init.body)) as BlueprintDocument; // S-BP-SAVE: bare document
        patchBodies.push(parsed);
        return json({ success: true, blueprint: sampleDetail(parsed) });
      }
      if (url.includes('/blueprints/bp-1')) return json({ success: true, blueprint: sampleDetail(currentDoc) });
      if (url.endsWith('/projects')) return json({ success: true, projects: [] });
      if (url.endsWith('/personalities')) {
        return json({ success: true, personalities: [{ id: 'per-1', slug: 'analyst', name: 'Analyst' }] });
      }
      if (url.endsWith('/principals')) {
        return json({
          success: true,
          principals: [
            { id: 'p-1', kind: 'human', handle: 'alice', displayName: 'Alice', status: 'active' },
            { id: 'p-2', kind: 'human', handle: 'x'.repeat(70), displayName: 'Long Handle', status: 'active' },
          ],
        });
      }
      if (url.includes('/services/svc-1/descriptor')) {
        return json({
          success: true,
          descriptorVersion: {
            version: 7,
            contentHash: 'd'.repeat(64),
            retiredAt: null,
            descriptor: {
              options: [
                { key: 'env', type: 'string', label: 'Environment' },
                { key: 'retries', type: 'number', label: 'Connector retries' },
              ],
            },
          },
        });
      }
      if (url.includes('/services')) {
        return json({
          success: true,
          services: [{ id: 'svc-1', slug: 'runner', name: 'Runner Service', currentDescriptorVersion: 7 }],
        });
      }
      return json({ success: true });
    });

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={['/blueprints/bp-1/versions/1/build/tasks/compile']}>
          <Routes>
            <Route path="/blueprints/:id/versions/:n/build" element={<BlueprintBuilderPage />} />
            <Route path="/blueprints/:id/versions/:n/build/tasks/:key" element={<BlueprintBuilderPage />} />
            <Route path="/blueprints/:id/versions/:n/build/settings" element={<BlueprintBuilderPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    await screen.findByDisplayValue('Compile');
    expect(screen.getByRole('region', { name: 'This Blueprint needs' })).toBeInTheDocument();

    // Long handle (> 68 chars) is omitted from Shepherd picker
    const shepherdSelect = screen.getByLabelText('Shepherd');
    expect(identityValues(shepherdSelect).some(value => value.length > 68)).toBe(false);

    // Pick Implementer -> loads descriptor and pins service minVersion + descriptorSha256
    const assigneeConn = screen.getByLabelText('Assignee Connector');
    await waitFor(() => expect(connectorValues(assigneeConn)).toContain('Runner Service'));
    chooseConnectorValue(assigneeConn, 'Runner Service');
    await screen.findByLabelText('Environment mark');
    expect((screen.getByLabelText('Connector retries mark') as HTMLSelectElement).disabled).toBe(true);
    expect(await screen.findByText(/sha256:dddddddddddd/)).toBeInTheDocument();

    // Mark Title as Can change, Max retries as Must fill
    fireEvent.change(screen.getByLabelText('Title mark'), { target: { value: 'can-change' } });
    expect(screen.getByText(/Default: Compile/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Max retries mark'), { target: { value: 'must-fill' } });
    expect(screen.getByLabelText('Max retries parameter label')).toBeInTheDocument();

    const config = { rules: { 'color-contrast': { enabled: false }, region: { enabled: false } } };
    expect((await axe.run(view.container, config)).violations).toEqual([]);

    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    await waitFor(() => expect(patchBodies.length).toBeGreaterThanOrEqual(1));
    const saved = patchBodies.at(-1)!;
    expect(saved.references).toContainEqual({
      kind: 'service',
      name: 'Runner Service',
      requirement: 'required',
      usedBy: ['compile'],
      minVersion: 7,
      descriptorSha256: 'd'.repeat(64),
    });
  });

  test('unstick CSS overrides sticky Task headers inside blueprint inspector', () => {
    const css = fs.readFileSync(path.resolve(__dirname, '../../pages/BlueprintBuilderPage.css'), 'utf8');
    expect(css).toMatch(/\.blueprint-builder-inspector\s+\.task-detail-page-header,[\s\S]*?position:\s*static;[\s\S]*?z-index:\s*auto;/);
    expect(css).toContain('.blueprint-builder-inspector .task-detail-pane-header');
    expect(css).toContain('column-width: 22rem');
  });

  test('Task and Gate inspectors toggle full-width masonry expansion and preserve axe a11y', async () => {
    const doc = sampleDoc();
    fetcher.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/blueprints/bp-1')) return json({ success: true, blueprint: sampleDetail(doc) });
      if (url.endsWith('/projects')) return json({ success: true, projects: [] });
      if (url.endsWith('/personalities')) return json({ success: true, personalities: [] });
      if (url.endsWith('/principals')) {
        return json({ success: true, principals: [{ id: 'p-1', kind: 'human', handle: 'owner', displayName: 'Owner', status: 'active' }] });
      }
      if (url.includes('/services')) return json({ success: true, services: [] });
      return json({ success: true });
    });

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={['/blueprints/bp-1/versions/1/build/tasks/compile']}>
          <Routes>
            <Route path="/blueprints/:id/versions/:n/build" element={<BlueprintBuilderPage />} />
            <Route path="/blueprints/:id/versions/:n/build/tasks/:key" element={<BlueprintBuilderPage />} />
            <Route path="/blueprints/:id/versions/:n/build/gates/:key" element={<BlueprintBuilderPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    await screen.findByDisplayValue('Compile');
    const expandBtn = screen.getByRole('button', { name: 'Expand inspector' });
    expect(expandBtn).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByRole('region', { name: 'Blueprint map' })).toBeInTheDocument();

    fireEvent.click(expandBtn);
    const collapseBtn = screen.getByRole('button', { name: 'Collapse inspector' });
    expect(collapseBtn).toHaveAttribute('aria-expanded', 'true');
    expect(view.container.querySelector('.blueprint-builder-workspace--inspector-expanded')).toBeInTheDocument();
    expect(view.container.querySelector('.blueprint-builder-inspector--expanded')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Blueprint map' })).toBeNull();
    expect(view.container.querySelector('.blueprint-builder-header')).toHaveTextContent('Release Check');
    expect(screen.getByText('Depends on')).toBeInTheDocument();

    const config = { rules: { 'color-contrast': { enabled: false }, region: { enabled: false } } };
    expect((await axe.run(view.container, config)).violations).toEqual([]);

    fireEvent.click(collapseBtn);
    expect(screen.getByRole('button', { name: 'Expand inspector' })).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByRole('region', { name: 'Blueprint map' })).toBeInTheDocument();

    // Open gate and expand gate inspector too
    fireEvent.click(screen.getByRole('button', { name: 'Open gate Approve Ship' }));
    await screen.findByDisplayValue('ship-gate');
    fireEvent.click(screen.getByRole('button', { name: 'Expand inspector' }));
    expect(view.container.querySelector('.blueprint-builder-inspector--expanded')).toBeInTheDocument();
    expect((await axe.run(view.container, config)).violations).toEqual([]);
  });

  test('tactile + and - ports support live drag wiring, cycle preview, popover disconnect, and tile reflow', async () => {
    const doc = sampleDoc();
    doc.tasks.push({ key: 'deploy', title: 'Deploy', phase: 'verify', status: 'todo', priority: 'normal', roles: {} });
    doc.dependencies = [
      { task: 'qa-pass', dependsOn: 'compile' },
      { task: 'deploy', dependsOn: 'compile' },
      { task: 'deploy', dependsOn: 'qa-pass' },
    ];
    const onAddDependency = vi.fn();
    const onRemoveDependency = vi.fn();

    const { container } = render(
      <BlueprintMap
        document={doc}
        selectedKey={null}
        onSelectNode={vi.fn()}
        onAddDependency={onAddDependency}
        onRemoveDependency={onRemoveDependency}
      />,
    );

    const parseSlot = (nodeId: string) => {
      const tileEl = container.querySelector(`[data-blueprint-node="${nodeId}"]`)!;
      const slot = tileEl.closest('.blueprint-map-tile-slot') as HTMLElement;
      const m = /translate3d\(([-\d.]+)px,\s*([-\d.]+)px/.exec(slot.style.transform);
      return { x: Number(m?.[1] ?? 0), y: Number(m?.[2] ?? 0) };
    };
    const compilePos = parseSlot('compile');
    const qaPos = parseSlot('qa-pass');
    const deployPos = parseSlot('deploy');

    //Wait a frame for --animated layout flag
    await act(async () => {
      await new Promise(resolve => window.setTimeout(resolve, 30));
    });
    expect(container.querySelector('.blueprint-map-plane--animated')).toBeInTheDocument();

    // Drag + from qa-pass -> compile (cycle preview invalid)
    const qaOut = container.querySelector('[data-blueprint-port="out"][data-port-node="qa-pass"]')!;
    fireEvent.pointerDown(qaOut, { button: 0, pointerType: 'mouse', clientX: qaPos.x + 170, clientY: qaPos.y + 48 });
    fireEvent.pointerMove(window, { clientX: compilePos.x, clientY: compilePos.y + 48 });
    expect(container.querySelector('.blueprint-map-live-wire[data-live-wire="invalid"]')).toBeInTheDocument();
    expect(container.querySelector('[data-blueprint-node="compile"].blueprint-tile-card--drag-invalid')).toBeInTheDocument();
    fireEvent.pointerUp(window, { clientX: compilePos.x, clientY: compilePos.y + 48 });
    expect(container.querySelector('.blueprint-map-live-wire')).toBeNull();

    // Drag + from compile -> ship-gate (valid target)
    const shipPos = parseSlot('ship-gate');
    const compileOut = container.querySelector('[data-blueprint-port="out"][data-port-node="compile"]')!;
    fireEvent.pointerDown(compileOut, { button: 0, pointerType: 'mouse', clientX: compilePos.x + 170, clientY: compilePos.y + 48 });
    fireEvent.pointerMove(window, { clientX: shipPos.x, clientY: shipPos.y + 48 });
    expect(container.querySelector('.blueprint-map-live-wire[data-live-wire="valid"]')).toBeInTheDocument();
    expect(container.querySelector('[data-blueprint-node="ship-gate"].blueprint-tile-card--drag-valid')).toBeInTheDocument();
    fireEvent.pointerUp(window, { clientX: shipPos.x, clientY: shipPos.y + 48 });
    expect(onAddDependency).toHaveBeenCalledWith('ship-gate', 'compile');

    // Click - on single-dependency tile (qa-pass) removes compile directly
    fireEvent.click(screen.getByRole('button', { name: 'Remove dependency compile from QA Pass' }));
    expect(onRemoveDependency).toHaveBeenCalledWith('qa-pass', 'compile');

    // Click - on multi-dependency tile (deploy) opens popover to remove individually
    fireEvent.click(screen.getByRole('button', { name: 'Remove incoming dependencies from Deploy (2)' }));
    const dialog = screen.getByRole('dialog', { name: 'Incoming dependencies for Deploy' });
    expect(dialog).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Remove dependency qa-pass from Deploy' }));
    expect(onRemoveDependency).toHaveBeenCalledWith('deploy', 'qa-pass');

    // Drag - from deploy to compile (already linked) disconnects directly
    const deployIn = container.querySelector('[data-blueprint-port="in"][data-port-node="deploy"]')!;
    fireEvent.pointerDown(deployIn, { button: 0, pointerType: 'mouse', clientX: deployPos.x, clientY: deployPos.y + 48 });
    fireEvent.pointerMove(window, { clientX: compilePos.x + 170, clientY: compilePos.y + 48 });
    fireEvent.pointerUp(window, { clientX: compilePos.x + 170, clientY: compilePos.y + 48 });
    expect(onRemoveDependency).toHaveBeenCalledWith('deploy', 'compile');
  });


  test('map canvas prevents text selection, wire drag calls preventDefault, and tile drag handle isolates HTML5 drag from panning', () => {
    const css = fs.readFileSync(path.resolve(__dirname, './BlueprintMap.css'), 'utf8');
    expect(css).toMatch(/\.blueprint-map-canvas\s*\{[\s\S]*?overflow:\s*hidden;[\s\S]*?user-select:\s*none;[\s\S]*?-webkit-user-select:\s*none;[\s\S]*?touch-action:\s*none;/);
    expect(css).toMatch(/\.blueprint-map-rename-form\s+input\s*\{[\s\S]*?user-select:\s*text;/);
    expect(css).toContain('.blueprint-map-canvas--panning .blueprint-map-plane');

    const builderCss = fs.readFileSync(path.resolve(__dirname, '../../pages/BlueprintBuilderPage.css'), 'utf8');
    expect(builderCss).toContain('.blueprint-builder-inspector input:not([type="checkbox"]):not([type="radio"])');
    expect(builderCss).toContain('background: var(--bg-elevated)');

    const onMoveNode = vi.fn();
    const doc = sampleDoc();
    const { container } = render(
      <BlueprintMap
        document={doc}
        selectedKey={null}
        onSelectNode={vi.fn()}
        onMoveNodeToPhase={onMoveNode}
      />,
    );

    const tile = container.querySelector('[data-blueprint-node="compile"]') as HTMLElement;
    const canvas = container.querySelector('.blueprint-map-canvas') as HTMLElement;
    expect(tile).toHaveAttribute('draggable', 'false');

    // Dragging across tile title pans the canvas without triggering HTML5 drag
    fireEvent.pointerDown(tile, { button: 0, pointerType: 'mouse', clientX: 100, clientY: 100 });
    fireEvent.pointerMove(canvas, { clientX: 140, clientY: 120 });
    expect(canvas).toHaveClass('blueprint-map-canvas--panning');
    fireEvent.pointerUp(canvas, { clientX: 140, clientY: 120 });
    expect(canvas).not.toHaveClass('blueprint-map-canvas--panning');

    // Wire port pointerdown calls preventDefault
    const outPort = container.querySelector('[data-blueprint-port="out"][data-port-node="compile"]') as HTMLElement;
    const wireEvent = new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: 120, clientY: 120 });
    outPort.dispatchEvent(wireEvent);
    expect(wireEvent.defaultPrevented).toBe(true);
    fireEvent.pointerUp(window, { clientX: 120, clientY: 120 });

    // Pressing the drag-to-phase handle arms draggable, drop moves phase, dragEnd disarms
    const handle = container.querySelector('[data-blueprint-drag-handle="compile"]') as HTMLElement;
    expect(handle).toHaveAttribute('data-no-map-pan', 'true');
    fireEvent.pointerDown(handle, { button: 0, pointerType: 'mouse' });
    expect(tile).toHaveAttribute('draggable', 'true');
    const noPhaseBand = screen.getByRole('region', { name: 'No phase' });
    fireEvent.dragStart(tile);
    fireEvent.drop(noPhaseBand);
    expect(onMoveNode).toHaveBeenCalledWith('compile', null);
    fireEvent.dragEnd(tile);
    expect(tile).toHaveAttribute('draggable', 'false');
  });

});
