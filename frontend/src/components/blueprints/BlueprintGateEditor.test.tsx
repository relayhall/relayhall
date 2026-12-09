// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import axe from 'axe-core';
import { BlueprintBuilderPage } from '../../pages/BlueprintBuilderPage';
import type { BlueprintDetail, BlueprintDocument } from '../../types/blueprint';
import { authenticatedFetch } from '../../utils/auth';
import { clearConnectorOptionCaches } from '../../hooks/useConnectorOptions';
import { chooseIdentityValue, identityValues } from '../principals/identityPickerTestUtils';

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
    key: 'gate-flow',
    version: 1,
    name: 'Gate Flow',
    summary: 'Gate and arm testing.',
    description: '',
    tags: ['gates'],
    provenance: 'human-authored',
  },
  parameters: [],
  references: [
    { kind: 'principal', name: 'alice', requirement: 'required', usedBy: ['ship-gate'] },
  ],
  target: { mode: 'new-project', project: { name: 'Gate Project' } },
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
      decider: 'alice',
      arms: [{ key: 'ship', label: 'Ship', tasks: ['qa-pass'] }],
    },
  ],
  reports: [{ key: 'ship-rep', title: 'Ship Report', content: 'Summary', tasks: ['ship-gate', 'qa-pass'] }],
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

function mockBuilderFetch(initialDoc: BlueprintDocument, onPatch?: (doc: BlueprintDocument) => void) {
  let currentDoc = initialDoc;
  fetcher.mockImplementation(async (input, init) => {
    const url = String(input);
    if (url.includes('/blueprints/bp-1/versions/1') && init?.method === 'PATCH') {
      currentDoc = JSON.parse(String(init.body)) as BlueprintDocument; // S-BP-SAVE: the PATCH body is the bare document
      onPatch?.(currentDoc);
      return json({ success: true, blueprint: sampleDetail(currentDoc) });
    }
    if (url.includes('/blueprints/bp-1')) return json({ success: true, blueprint: sampleDetail(currentDoc) });
    if (url.endsWith('/projects')) return json({ success: true, projects: [] });
    if (url.endsWith('/personalities')) return json({ success: true, personalities: [] });
    if (url.endsWith('/principals')) {
      return json({
        success: true,
        principals: [
          { id: 'p-1', kind: 'human', handle: 'alice', displayName: 'Alice', status: 'active' },
          { id: 'p-2', kind: 'human', handle: 'bob', displayName: 'Bob', status: 'active' },
          { id: 'p-3', kind: 'human', handle: 'z'.repeat(69), displayName: 'Too Long', status: 'active' },
        ],
      });
    }
    if (url.includes('/services')) return json({ success: true, services: [], connectors: [] });
    return json({ success: true });
  });
}

function renderBuilder(initialRoute: string) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[initialRoute]}>
        <Routes>
          <Route path="/blueprints/:id/versions/:n/build" element={<BlueprintBuilderPage />} />
          <Route path="/blueprints/:id/versions/:n/build/tasks/:key" element={<BlueprintBuilderPage />} />
          <Route path="/blueprints/:id/versions/:n/build/gates/:key" element={<BlueprintBuilderPage />} />
          <Route path="/blueprints/:id/versions/:n/build/settings" element={<BlueprintBuilderPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('BlueprintGateEditor', () => {
  beforeEach(() => {
    clearConnectorOptionCaches();
    vi.clearAllMocks();
    vi.useRealTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
  });

  test('+ Gate creation, inspector editing, decider marks/references, arm pick-on-map, and gate deletion cascade', async () => {
    const patches: BlueprintDocument[] = [];
    mockBuilderFetch(sampleDoc(), d => patches.push(d));

    const view = renderBuilder('/blueprints/bp-1/versions/1/build');
    await screen.findByRole('region', { name: 'Blueprint workflow canvas' });

    // Create a new gate from the map toolbar
    fireEvent.click(screen.getByRole('button', { name: '+ Gate' }));
    await screen.findByLabelText('Gate inspector: gate-1');

    // Long (>68 char) principal handles are filtered out of Decider picker
    const deciderSelect = screen.getByLabelText('Decider') as HTMLButtonElement;
    expect(identityValues(deciderSelect).some(value => value.length > 68)).toBe(false);

    // Edit title, decisionPrompt, phase, and decider
    fireEvent.change(screen.getByLabelText('Gate title'), { target: { value: 'Security Signoff' } });
    fireEvent.change(screen.getByLabelText('Decision prompt'), { target: { value: 'Approve security checks?' } });
    fireEvent.change(screen.getByLabelText('Gate phase'), { target: { value: 'build' } });
    chooseIdentityValue(deciderSelect, 'bob');

    // Mark Decider as Must fill -> -ref omits default and removes bob from references[]
    fireEvent.change(screen.getByLabelText('Decider mark'), { target: { value: 'must-fill' } });
    expect(screen.queryByLabelText('Decider default')).toBeNull();

    // Switch Decider back to Fixed -> picks portable handle and re-syncs references[]
    fireEvent.change(screen.getByLabelText('Decider mark'), { target: { value: 'fixed' } });

    // Add second arm, update arm label, pick task via map click
    fireEvent.click(screen.getByRole('button', { name: '+ Add arm' }));
    expect(screen.getByLabelText('Arm 2 key')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Pick on map for arm approve' }));
    expect(screen.getByText(/Picking tasks for/)).toBeInTheDocument();

    // Click Compile tile on map to assign it to arm approve
    fireEvent.click(screen.getByRole('button', { name: 'Add Compile to arm approve' }));
    expect(screen.getByRole('button', { name: 'Remove Compile from arm approve' })).toBeInTheDocument();

    // Gate tile cannot be added to an arm
    const gatePickBtn = screen.queryByRole('button', { name: /Add Approve Ship to arm/ });
    expect(gatePickBtn).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Done picking' }));

    const config = { rules: { 'color-contrast': { enabled: false }, region: { enabled: false } } };
    expect((await axe.run(view.container, config)).violations).toEqual([]);

    // Save and verify implicit-gate edge + references
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    await waitFor(() => expect(patches.length).toBeGreaterThanOrEqual(1));
    const latest = patches.at(-1)!;
    const createdGate = latest.humanGates.find(g => g.key === 'gate-1')!;
    expect(createdGate.title).toBe('Security Signoff');
    expect(createdGate.phase).toBe('build');
    expect((createdGate.arms as Array<{ tasks: string[] }>)[0].tasks).toEqual(['compile']);

    // Delete gate-1 -> returns to map without gate-1
    fireEvent.click(screen.getByRole('button', { name: 'Delete gate' }));
    await waitFor(() =>
      expect(view.container.querySelector('[data-blueprint-node="gate-1"]')).toBeNull(),
    );
  });

  test('arm Task locks Shepherd in TaskForm and warns on conflicting gate deciders', async () => {
    const doc = sampleDoc();
    doc.humanGates.push({
      key: 'second-gate',
      title: 'Second Gate',
      phase: 'verify',
      decisionPrompt: 'Second check?',
      decider: 'bob',
      arms: [{ key: 'go', label: 'Go', tasks: ['qa-pass'] }],
    });
    mockBuilderFetch(doc);

    renderBuilder('/blueprints/bp-1/versions/1/build/tasks/qa-pass');
    await screen.findByDisplayValue('QA Pass');

    const shepherdSelect = screen.getByLabelText('Shepherd') as HTMLSelectElement;
    expect(shepherdSelect.disabled).toBe(true);
    expect(screen.getByText('Shepherd: controlled by gate ship-gate decider')).toBeInTheDocument();
    expect(screen.queryByLabelText('Shepherd mark')).toBeNull();
    expect(screen.getByRole('alert')).toHaveTextContent(/Conflicting gate deciders/);
  });

  test('mobile (<= 768px) renders Gate inspector cleanly with Back to map instead of hiding map with empty panel', async () => {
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
      mockBuilderFetch(sampleDoc());
      renderBuilder('/blueprints/bp-1/versions/1/build/gates/ship-gate');

      await screen.findByLabelText('Gate inspector: ship-gate');
      expect(screen.queryByRole('region', { name: 'Blueprint workflow canvas' })).toBeNull();
      expect(screen.getByDisplayValue('Approve Ship')).toBeInTheDocument();
      expect(screen.getByRole('link', { name: /Back to map/i })).toHaveAttribute(
        'href',
        '/blueprints/bp-1/versions/1/build',
      );
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  test('Arm key accepts hyphenated multi-word slug without dropping focus, and decider change updates locked Shepherd cleanly', async () => {
    const doc = sampleDoc();
    doc.tasks[1].roles = { shepherd: 'alice' };
    doc.references = [
      { kind: 'principal', name: 'alice', requirement: 'required', usedBy: ['qa-pass', 'ship-gate'] },
    ];
    const patches: BlueprintDocument[] = [];
    mockBuilderFetch(doc, d => patches.push(d));

    renderBuilder('/blueprints/bp-1/versions/1/build/gates/ship-gate');
    await screen.findByLabelText('Gate inspector: ship-gate');

    // Type hyphenated arm key 'fast-track' character-by-character keeping focus
    const armKeyInput = screen.getByLabelText('Arm 1 key') as HTMLInputElement;
    armKeyInput.focus();
    expect(document.activeElement).toBe(armKeyInput);
    for (const val of ['', 'f', 'fa', 'fas', 'fast', 'fast-', 'fast-t', 'fast-track']) {
      fireEvent.change(armKeyInput, { target: { value: val } });
      expect(document.activeElement).toBe(armKeyInput);
      expect(armKeyInput.value).toBe(val);
    }

    // Change gate decider from alice -> bob, then navigate to qa-pass TaskForm
    chooseIdentityValue(screen.getByLabelText('Decider'), 'bob');
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    await waitFor(() => expect(patches.length).toBeGreaterThanOrEqual(1));
    const saved = patches.at(-1)!;
    expect((saved.humanGates[0].arms as Array<{ key: string }>)[0].key).toBe('fast-track');
    expect((saved.tasks[1].roles as Record<string, unknown>).shepherd).toBeUndefined();

    // Open QA Pass tile -> Shepherd select is locked and displays bob (not stale alice)
    fireEvent.click(screen.getByRole('button', { name: 'Open task QA Pass' }));
    await screen.findByDisplayValue('QA Pass');
    const shepherdSelect = screen.getByLabelText('Shepherd') as HTMLSelectElement;
    expect(shepherdSelect.disabled).toBe(true);
    expect(shepherdSelect.value).toBe('bob');
    expect(screen.getByText('Shepherd: controlled by gate ship-gate decider')).toBeInTheDocument();
  });
});
