// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import axe from 'axe-core';
import { BlueprintBuilderPage } from '../../pages/BlueprintBuilderPage';
import type { BlueprintDetail, BlueprintDocument } from '../../types/blueprint';
import { authenticatedFetch } from '../../utils/auth';
import { clearConnectorOptionCaches } from '../../hooks/useConnectorOptions';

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
    key: 'settings-flow',
    version: 1,
    name: 'Settings Flow',
    summary: 'Initial summary',
    description: 'Initial description',
    tags: ['ops'],
    provenance: 'human-authored',
  },
  parameters: [],
  references: [],
  target: { mode: 'new-project', project: { name: 'Target Alpha', description: 'Proj desc', goal: 'Ship safely' } },
  phases: [{ key: 'build', name: 'Build' }],
  tasks: [{ key: 'compile', title: 'Compile', phase: 'build', status: 'todo', priority: 'normal', roles: {} }],
  humanGates: [{ key: 'approve', title: 'Approve Gate', decisionPrompt: 'Go?', decider: 'alice', arms: [{ key: 'go', label: 'Go', tasks: [] }] }],
  reports: [],
  dependencies: [],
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

describe('BlueprintSettings route', () => {
  beforeEach(() => {
    clearConnectorOptionCaches();
    vi.clearAllMocks();
    vi.useRealTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
  });

  test('edits metadata, target mode (new-project & existing-project), and reports[] across tasks and gates', async () => {
    let currentDoc = sampleDoc();
    const patches: BlueprintDocument[] = [];
    fetcher.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes('/blueprints/bp-1/versions/1') && init?.method === 'PATCH') {
        const parsed = JSON.parse(String(init.body)) as { document: BlueprintDocument };
        currentDoc = parsed.document;
        patches.push(currentDoc);
        return json({ success: true, blueprint: sampleDetail(currentDoc) });
      }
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
        <MemoryRouter initialEntries={['/blueprints/bp-1/versions/1/build/settings']}>
          <Routes>
            <Route path="/blueprints/:id/versions/:n/build" element={<BlueprintBuilderPage />} />
            <Route path="/blueprints/:id/versions/:n/build/tasks/:key" element={<BlueprintBuilderPage />} />
            <Route path="/blueprints/:id/versions/:n/build/gates/:key" element={<BlueprintBuilderPage />} />
            <Route path="/blueprints/:id/versions/:n/build/settings" element={<BlueprintBuilderPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    await screen.findByRole('heading', { name: 'Blueprint settings' });

    // Metadata updates
    fireEvent.change(screen.getByLabelText('Blueprint description'), { target: { value: 'Detailed plan' } });
    fireEvent.change(screen.getByLabelText('Blueprint tags'), { target: { value: 'ops, release' } });

    // new-project fields + allowExisting + marks
    fireEvent.change(screen.getByLabelText('Target project description mark'), { target: { value: 'can-change' } });
    fireEvent.change(screen.getByLabelText('Target project goal mark'), { target: { value: 'must-fill' } });
    fireEvent.click(screen.getByLabelText('Allow using an existing Project at instantiation'));

    // Add report, type hyphenated report key preserving focus, edit fields, mark title, link both task and gate
    fireEvent.click(screen.getByRole('button', { name: '+ Add report' }));
    const reportKeyInput = screen.getByLabelText('Report 1 key') as HTMLInputElement;
    reportKeyInput.focus();
    for (const val of ['', 'release', 'release-', 'release-audit']) {
      fireEvent.change(reportKeyInput, { target: { value: val } });
      expect(document.activeElement).toBe(reportKeyInput);
      expect(reportKeyInput.value).toBe(val);
    }
    fireEvent.change(screen.getByLabelText('Report 1 title'), { target: { value: 'Release Audit' } });
    fireEvent.change(screen.getByLabelText('Report 1 summary'), { target: { value: 'Gate and compile audit' } });
    fireEvent.change(screen.getByLabelText('Report 1 content'), { target: { value: 'Checklist body' } });
    fireEvent.change(screen.getByLabelText('Report 1 tags'), { target: { value: 'audit, qa' } });
    fireEvent.change(screen.getByLabelText('Report 1 title mark'), { target: { value: 'can-change' } });
    fireEvent.click(screen.getByLabelText('Compile (compile) — Task'));
    fireEvent.click(screen.getByLabelText('Approve Gate (approve) — Gate'));

    // Switch to existing-project -> creates project-ref parameter omitting default, drops allowExisting
    fireEvent.change(screen.getByLabelText('Target mode'), { target: { value: 'existing-project' } });
    expect(screen.getByText(/Chosen at use/)).toBeInTheDocument();
    expect(screen.queryByLabelText('Target project default')).toBeNull();
    fireEvent.change(screen.getByLabelText('Target project mark'), { target: { value: 'can-change' } });
    expect(screen.queryByLabelText('Target project default')).toBeNull();

    const config = { rules: { 'color-contrast': { enabled: false }, region: { enabled: false } } };
    expect((await axe.run(view.container, config)).violations).toEqual([]);

    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    await waitFor(() => expect(patches.length).toBeGreaterThanOrEqual(1));
    const saved = patches.at(-1)!;
    expect(saved.blueprint.description).toBe('Detailed plan');
    expect(saved.blueprint.tags).toEqual(['ops', 'release']);
    expect(saved.target).toEqual({ mode: 'existing-project', project: '{{target_project}}' });
    const targetParam = saved.parameters.find(p => p.key === 'target_project')!;
    expect(targetParam.type).toBe('project-ref');
    expect(targetParam.required).toBe(false);
    expect('default' in targetParam).toBe(false);

    expect(saved.reports).toHaveLength(1);
    expect(saved.reports[0]).toMatchObject({
      key: 'release-audit',
      title: '{{field_reports_0_title}}',
      summary: 'Gate and compile audit',
      content: 'Checklist body',
      tasks: ['compile', 'approve'],
      tags: ['audit', 'qa'],
    });

    // Remove report
    fireEvent.click(screen.getByRole('button', { name: /Remove report/ }));
    expect(screen.getByText(/No Blueprint Reports yet/)).toBeInTheDocument();
  });

  test('deletes a deletable draft Blueprint from BlueprintBuilderPage and navigates to /blueprints', async () => {
    const doc = sampleDoc();
    const deletableDetail: BlueprintDetail = {
      ...sampleDetail(doc),
      canDelete: true,
      availableActions: ['edit', 'submit', 'delete'],
    };
    let deleteCalls = 0;
    fetcher.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes('/blueprints/bp-1') && init?.method === 'DELETE') {
        deleteCalls += 1;
        return json({ success: true, deleted: { id: 'bp-1', key: doc.blueprint.key } });
      }
      if (url.includes('/blueprints/bp-1')) return json({ success: true, blueprint: deletableDetail });
      if (url.endsWith('/projects')) return json({ success: true, projects: [] });
      if (url.endsWith('/personalities')) return json({ success: true, personalities: [] });
      if (url.endsWith('/principals')) return json({ success: true, principals: [] });
      if (url.includes('/services')) return json({ success: true, services: [], connectors: [] });
      return json({ success: true });
    });

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={['/blueprints/bp-1/versions/1/build']}>
          <Routes>
            <Route path="/blueprints/:id/versions/:n/build" element={<BlueprintBuilderPage />} />
            <Route path="/blueprints" element={<div data-testid="blueprints-registry-landing">Blueprints landing</div>} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    const openDelete = await screen.findByRole('button', { name: 'Delete Blueprint' });
    fireEvent.click(openDelete);

    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveAttribute('aria-modal', 'true');

    // Escape cancels cleanly
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(deleteCalls).toBe(0);

    // Confirm triggers DELETE and navigates to /blueprints (/dashboard/blueprints under Router basename)
    fireEvent.click(screen.getByRole('button', { name: 'Delete Blueprint' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete Blueprint' }));

    await waitFor(() => expect(deleteCalls).toBe(1));
    expect(await screen.findByTestId('blueprints-registry-landing')).toBeInTheDocument();
  });
});
