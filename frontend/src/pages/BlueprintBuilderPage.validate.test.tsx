// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import axe from 'axe-core';
import { BlueprintBuilderPage, BLUEPRINT_VALIDATE_DEBOUNCE_MS } from './BlueprintBuilderPage';
import type { BlueprintDetail, BlueprintDocument } from '../types/blueprint';
import { authenticatedFetch } from '../utils/auth';
import { clearConnectorOptionCaches } from '../hooks/useConnectorOptions';

vi.setConfig({ testTimeout: 30_000 });

vi.mock('../utils/auth', () => ({
  authenticatedFetch: vi.fn(),
  auth: { getToken: () => 't', clearToken: () => {} },
}));

const fetcher = vi.mocked(authenticatedFetch);
const json = (body: unknown, status = 200) =>
  ({ ok: status < 400, status, json: async () => body } as Response);

const sampleDoc = (): BlueprintDocument => ({
  schemaVersion: 'rh.blueprint/1.0',
  blueprint: {
    key: 'validate-flow',
    version: 1,
    name: 'Validate Flow',
    summary: 'Live validation checks.',
    description: 'Draft description',
    tags: ['validate'],
    provenance: 'human-authored',
  },
  parameters: [],
  references: [],
  target: { mode: 'new-project', project: { name: 'Validate Project' } },
  phases: [{ key: 'build', name: 'Build' }],
  tasks: [
    { key: 'compile', title: 'Compile', phase: 'build', status: 'todo', priority: 'high', roles: {} },
    { key: 'package', title: 'Package', phase: 'build', status: 'ideas', priority: 'normal', roles: {} },
  ],
  humanGates: [
    {
      key: 'ship-gate',
      title: 'Approve Ship',
      phase: 'build',
      decisionPrompt: 'Ship?',
      decider: 'alice',
      arms: [{ key: 'ship', label: 'Ship', tasks: [] }],
    },
  ],
  reports: [],
  dependencies: [],
});

const sampleDetail = (doc: BlueprintDocument, status: BlueprintDetail['status'] = 'draft'): BlueprintDetail => ({
  id: 'bp-1',
  key: doc.blueprint.key,
  version: 1,
  name: doc.blueprint.name,
  summary: doc.blueprint.summary,
  tags: doc.blueprint.tags ?? [],
  status,
  contentSha256: 'abc',
  identitySha256: 'def',
  availableActions: status === 'draft' ? ['edit', 'submit'] : ['instantiate'],
  parameters: doc.parameters,
  references: doc.references,
  target: doc.target,
  counts: { phases: doc.phases.length, tasks: doc.tasks.length, humanGates: doc.humanGates.length },
  document: doc,
  projection: 'read',
});

// The draft-save route (`PATCH /blueprints/:id/versions/:n`) takes the BARE
// document and refuses any top-level key the document contract does not name,
// the way `validateBlueprintDocument` does (S-BP-SAVE). This stand-in answers
// in the route's refusal shape so a wrapped body fails here as it does live;
// the real route is measured in backend `blueprintLiveContract.test.ts`.
const DOCUMENT_KEYS = ['schemaVersion', 'blueprint', 'parameters', 'references', 'target', 'phases', 'tasks', 'humanGates', 'reports', 'dependencies'];
function draftRoute(init: RequestInit | undefined): Response {
  const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
  const unknown = Object.keys(body).find(key => !DOCUMENT_KEYS.includes(key));
  if (unknown) {
    return json({ success: false, code: 'BLUEPRINT_DOCUMENT_REFUSED', error: 'Unknown field', field: `document.${unknown}` }, 422);
  }
  return json({ success: true, blueprint: sampleDetail(body as unknown as BlueprintDocument) });
}

function renderBuilder(initialPath = '/blueprints/bp-1/versions/1/build/tasks/compile') {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[initialPath]}>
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

describe('BlueprintBuilderPage live validation', () => {
  beforeEach(() => {
    clearConnectorOptionCaches();
    vi.clearAllMocks();
    vi.useRealTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
  });

  test('debounces POST /blueprints/validate across rapid edits and sends latest document', async () => {
    const doc = sampleDoc();
    const validatePayloads: BlueprintDocument[] = [];
    fetcher.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/blueprints/validate') && init?.method === 'POST') {
        const parsed = JSON.parse(String(init.body)) as { document: BlueprintDocument };
        validatePayloads.push(parsed.document);
        return json({ success: true, valid: true });
      }
      if (url.includes('/blueprints/bp-1/versions/1') && init?.method === 'PATCH') {
        return draftRoute(init);
      }
      if (url.includes('/blueprints/bp-1')) return json({ success: true, blueprint: sampleDetail(doc) });
      if (url.endsWith('/projects')) return json({ success: true, projects: [] });
      if (url.endsWith('/personalities')) return json({ success: true, personalities: [] });
      if (url.endsWith('/principals')) return json({ success: true, principals: [] });
      if (url.includes('/services')) return json({ success: true, services: [], connectors: [] });
      return json({ success: true });
    });

    renderBuilder();
    const titleInput = await screen.findByDisplayValue('Compile');
    await waitFor(() => expect(validatePayloads.length).toBeGreaterThanOrEqual(1));
    validatePayloads.length = 0;

    vi.useFakeTimers();
    fireEvent.change(titleInput, { target: { value: 'Compile 1' } });
    await act(async () => {
      vi.advanceTimersByTime(Math.max(100, BLUEPRINT_VALIDATE_DEBOUNCE_MS - 300));
    });
    expect(validatePayloads).toHaveLength(0);

    fireEvent.change(titleInput, { target: { value: 'Compile 2' } });
    await act(async () => {
      vi.advanceTimersByTime(BLUEPRINT_VALIDATE_DEBOUNCE_MS - 100);
    });
    expect(validatePayloads).toHaveLength(0);

    await act(async () => {
      vi.advanceTimersByTime(150);
      await Promise.resolve();
      await Promise.resolve();
    });
    vi.useRealTimers();

    await waitFor(() => expect(validatePayloads).toHaveLength(1));
    expect(validatePayloads[0].tasks[0].title).toBe('Compile 2');
    expect(screen.getByRole('status', { name: 'Validation status' })).toHaveTextContent('Valid');
  });

  test('aborts superseded validation request and ignores stale out-of-order responses', async () => {
    const doc = sampleDoc();
    interface DeferredValidate {
      document: BlueprintDocument;
      signal?: AbortSignal;
      resolve: (res: Response) => void;
    }
    const pendingValidates: DeferredValidate[] = [];

    fetcher.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/blueprints/validate') && init?.method === 'POST') {
        const parsed = JSON.parse(String(init.body)) as { document: BlueprintDocument };
        if (parsed.document.tasks[0].title === 'Compile') {
          return json({ success: true, valid: true });
        }
        return new Promise<Response>(resolve => {
          pendingValidates.push({
            document: parsed.document,
            signal: init.signal ?? undefined,
            resolve,
          });
        });
      }
      if (url.includes('/blueprints/bp-1/versions/1') && init?.method === 'PATCH') {
        return draftRoute(init);
      }
      if (url.includes('/blueprints/bp-1')) return json({ success: true, blueprint: sampleDetail(doc) });
      if (url.endsWith('/projects')) return json({ success: true, projects: [] });
      if (url.endsWith('/personalities')) return json({ success: true, personalities: [] });
      if (url.endsWith('/principals')) return json({ success: true, principals: [] });
      if (url.includes('/services')) return json({ success: true, services: [], connectors: [] });
      return json({ success: true });
    });

    renderBuilder();
    const titleInput = await screen.findByDisplayValue('Compile');
    await waitFor(() =>
      expect(screen.getByRole('status', { name: 'Validation status' })).toHaveTextContent('Valid'),
    );

    vi.useFakeTimers();
    fireEvent.change(titleInput, { target: { value: 'Stale title' } });
    await act(async () => {
      vi.advanceTimersByTime(BLUEPRINT_VALIDATE_DEBOUNCE_MS + 50);
      await Promise.resolve();
    });
    expect(pendingValidates).toHaveLength(1);
    const req1 = pendingValidates[0];
    expect(req1.signal?.aborted).toBe(false);

    fireEvent.change(titleInput, { target: { value: 'Final title' } });
    expect(req1.signal?.aborted).toBe(true);

    await act(async () => {
      vi.advanceTimersByTime(BLUEPRINT_VALIDATE_DEBOUNCE_MS + 50);
      await Promise.resolve();
    });
    vi.useRealTimers();

    expect(pendingValidates).toHaveLength(2);
    const req2 = pendingValidates[1];

    await act(async () => {
      req2.resolve(json({ success: true, valid: true }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByRole('status', { name: 'Validation status' })).toHaveTextContent('Valid');

    await act(async () => {
      req1.resolve(
        json({
          success: true,
          valid: false,
          error: {
            code: 'BLUEPRINT_INPUT_INVALID',
            field: 'tasks.0.title',
            message: 'Stale title error must never appear',
          },
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.queryByText(/Stale title error must never appear/)).toBeNull();
    expect(screen.getByRole('status', { name: 'Validation status' })).toHaveTextContent('Valid');
    expect((screen.getByDisplayValue('Final title') as HTMLInputElement).value).toBe('Final title');
  });

  test('renders inline validation error pinned to tile and TaskForm field, clears on valid fix, and passes axe', async () => {
    const doc = sampleDoc();
    fetcher.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/blueprints/validate') && init?.method === 'POST') {
        const parsed = JSON.parse(String(init.body)) as { document: BlueprintDocument };
        const title = String(parsed.document.tasks[0]?.title ?? '');
        if (!title.trim()) {
          return json({
            success: true,
            valid: false,
            error: {
              code: 'BLUEPRINT_INPUT_INVALID',
              field: 'tasks.0.title',
              message: 'Task title is required',
            },
          });
        }
        return json({
          success: true,
          valid: true,
          warnings: [{ code: 'NO_VERIFIER', field: 'tasks.0.roles.verifier', message: 'No verifier assigned' }],
        });
      }
      if (url.includes('/blueprints/bp-1/versions/1') && init?.method === 'PATCH') {
        return draftRoute(init);
      }
      if (url.includes('/blueprints/bp-1')) return json({ success: true, blueprint: sampleDetail(doc) });
      if (url.endsWith('/projects')) return json({ success: true, projects: [] });
      if (url.endsWith('/personalities')) return json({ success: true, personalities: [] });
      if (url.endsWith('/principals')) return json({ success: true, principals: [] });
      if (url.includes('/services')) return json({ success: true, services: [], connectors: [] });
      return json({ success: true });
    });

    const view = renderBuilder();
    const titleInput = await screen.findByDisplayValue('Compile');
    await waitFor(() =>
      expect(screen.getByRole('status', { name: 'Validation status' })).toHaveTextContent('Valid'),
    );
    expect(screen.getByText(/No verifier assigned/)).toBeInTheDocument();

    vi.useFakeTimers();
    fireEvent.change(titleInput, { target: { value: '' } });
    await act(async () => {
      vi.advanceTimersByTime(BLUEPRINT_VALIDATE_DEBOUNCE_MS + 50);
      await Promise.resolve();
      await Promise.resolve();
    });
    vi.useRealTimers();

    await waitFor(() =>
      expect(screen.getByRole('status', { name: 'Validation status' })).toHaveTextContent('Validation error'),
    );
    expect(screen.getByRole('alert')).toHaveTextContent('Task title is required');
    const compileTile = view.container.querySelector('[data-blueprint-node="compile"]');
    expect(compileTile).toHaveAttribute('data-invalid', 'true');

    const config = { rules: { 'color-contrast': { enabled: false }, region: { enabled: false } } };
    expect((await axe.run(view.container, config)).violations).toEqual([]);

    vi.useFakeTimers();
    fireEvent.change(titleInput, { target: { value: 'Compile fixed' } });
    await act(async () => {
      vi.advanceTimersByTime(BLUEPRINT_VALIDATE_DEBOUNCE_MS + 50);
      await Promise.resolve();
      await Promise.resolve();
    });
    vi.useRealTimers();

    await waitFor(() =>
      expect(screen.getByRole('status', { name: 'Validation status' })).toHaveTextContent('Valid'),
    );
    expect(screen.queryByRole('alert')).toBeNull();
    expect(compileTile).not.toHaveAttribute('data-invalid', 'true');
  });

  test('handles offline, 5xx, and 4xx validate responses safely without blocking edits or autosave', async () => {
    const doc = sampleDoc();
    let validateMode: 'network' | '500' | '403' | 'valid' = 'network';
    const patchBodies: BlueprintDocument[] = [];

    fetcher.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/blueprints/validate') && init?.method === 'POST') {
        if (validateMode === 'network') throw new Error('Network offline');
        if (validateMode === '500') return json({ success: false, error: 'Validator backend error' }, 500);
        if (validateMode === '403') return json({ success: false, code: 'FORBIDDEN', error: 'Write scope required' }, 403);
        return json({ success: true, valid: true });
      }
      if (url.includes('/blueprints/bp-1/versions/1') && init?.method === 'PATCH') {
        patchBodies.push(JSON.parse(String(init.body)) as BlueprintDocument);
        return draftRoute(init);
      }
      if (url.includes('/blueprints/bp-1')) return json({ success: true, blueprint: sampleDetail(doc) });
      if (url.endsWith('/projects')) return json({ success: true, projects: [] });
      if (url.endsWith('/personalities')) return json({ success: true, personalities: [] });
      if (url.endsWith('/principals')) return json({ success: true, principals: [] });
      if (url.includes('/services')) return json({ success: true, services: [], connectors: [] });
      return json({ success: true });
    });

    renderBuilder();
    const titleInput = await screen.findByDisplayValue('Compile');
    await waitFor(() =>
      expect(screen.getByRole('status', { name: 'Validation status' })).toHaveTextContent('Validation unavailable'),
    );

    validateMode = '500';
    vi.useFakeTimers();
    fireEvent.change(titleInput, { target: { value: 'Compile offline edit' } });
    await act(async () => {
      vi.advanceTimersByTime(BLUEPRINT_VALIDATE_DEBOUNCE_MS + 50);
      await Promise.resolve();
      await Promise.resolve();
    });
    vi.useRealTimers();
    await waitFor(() => expect(patchBodies.length).toBeGreaterThanOrEqual(1));
    expect(patchBodies.at(-1)?.tasks[0].title).toBe('Compile offline edit');
    expect(screen.getByText(/Validator backend error/)).toBeInTheDocument();

    validateMode = '403';
    vi.useFakeTimers();
    fireEvent.change(titleInput, { target: { value: 'Compile 403 edit' } });
    await act(async () => {
      vi.advanceTimersByTime(BLUEPRINT_VALIDATE_DEBOUNCE_MS + 50);
      await Promise.resolve();
      await Promise.resolve();
    });
    vi.useRealTimers();
    await waitFor(() => expect(screen.getByText(/Write scope required/)).toBeInTheDocument());

    validateMode = 'valid';
    vi.useFakeTimers();
    fireEvent.change(titleInput, { target: { value: 'Compile recovered' } });
    await act(async () => {
      vi.advanceTimersByTime(BLUEPRINT_VALIDATE_DEBOUNCE_MS + 50);
      await Promise.resolve();
      await Promise.resolve();
    });
    vi.useRealTimers();
    await waitFor(() =>
      expect(screen.getByRole('status', { name: 'Validation status' })).toHaveTextContent('Valid'),
    );
    expect(screen.queryByText(/Write scope required/)).toBeNull();
  });

  test('autosave PATCHes the bare document (S-BP-SAVE) and a refusal names its field', async () => {
    const doc = sampleDoc();
    const patchBodies: Record<string, unknown>[] = [];
    let refuse = false;
    fetcher.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/blueprints/validate') && init?.method === 'POST') return json({ success: true, valid: true });
      if (url.endsWith('/blueprints/bp-1/versions/1') && init?.method === 'PATCH') {
        patchBodies.push(JSON.parse(String(init.body)));
        if (refuse) {
          return json({ success: false, code: 'BLUEPRINT_DOCUMENT_REFUSED', error: 'Expected text of 1..500 characters', field: 'tasks.0.title' }, 422);
        }
        return draftRoute(init);
      }
      if (url.includes('/blueprints/bp-1')) return json({ success: true, blueprint: sampleDetail(doc) });
      if (url.endsWith('/projects')) return json({ success: true, projects: [] });
      if (url.endsWith('/personalities')) return json({ success: true, personalities: [] });
      if (url.endsWith('/principals')) return json({ success: true, principals: [] });
      if (url.includes('/services')) return json({ success: true, services: [], connectors: [] });
      return json({ success: true });
    });

    renderBuilder();
    const titleInput = await screen.findByDisplayValue('Compile');
    fireEvent.change(titleInput, { target: { value: 'Compile saved' } });
    await waitFor(() => expect(patchBodies).toHaveLength(1), { timeout: 5_000 });
    expect(Object.keys(patchBodies[0]).sort()).toEqual([...DOCUMENT_KEYS].sort());
    expect(patchBodies[0].blueprint).toEqual(doc.blueprint);
    expect((patchBodies[0].tasks as BlueprintDocument['tasks'])[0].title).toBe('Compile saved');
    await waitFor(() => expect(screen.getByText('Saved')).toBeInTheDocument());

    refuse = true;
    fireEvent.change(titleInput, { target: { value: 'Compile refused' } });
    await waitFor(() => expect(screen.getByText('Save failed')).toBeInTheDocument(), { timeout: 5_000 });
    expect(screen.getByText('tasks.0.title: Expected text of 1..500 characters')).toBeInTheDocument();
  });

  // Card e8abb985 OL-2c (design §4.4): the server's judgement of a draft is
  // marked under the role entry's field; labels only, never a held value (C3).
  test("marks a draft role entry that is not in its Connector's current version under its field", async () => {
    const doc = sampleDoc();
    const detail: BlueprintDetail = {
      ...sampleDetail(doc),
      needsAdjustment: [{
        taskKey: 'compile', role: 'implementer', field: 'defaults.executionProfile.service', checkedAtSetup: false,
        classes: ['UNIT_WITHDRAWN'], blocksAutoRun: true, serviceId: 'svc-1', connectorName: 'Review Connector', currentVersion: 9,
        items: [{ class: 'UNIT_WITHDRAWN', address: 'unit:review', legacyLabel: 'Review pass', retiredInVersion: 7, retiredAt: '2026-12-03T10:00:00.000Z', field: 'defaults.executionProfile.unitRef' }],
      }, {
        taskKey: 'package', role: 'implementer', field: 'defaults.executionProfile.service', checkedAtSetup: true, classes: [], blocksAutoRun: false,
      }],
    };
    fetcher.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/blueprints/validate') && init?.method === 'POST') return json({ success: true, valid: true, warnings: [] });
      if (url.includes('/blueprints/bp-1/versions/1') && init?.method === 'PATCH') return draftRoute(init);
      if (url.includes('/blueprints/bp-1')) return json({ success: true, blueprint: detail });
      if (url.endsWith('/projects')) return json({ success: true, projects: [] });
      if (url.endsWith('/personalities')) return json({ success: true, personalities: [] });
      if (url.endsWith('/principals')) return json({ success: true, principals: [] });
      if (url.includes('/services')) return json({ success: true, services: [], connectors: [] });
      return json({ success: true });
    });

    const view = renderBuilder();
    const note = await screen.findByRole('note', { name: 'Blueprint role entry needs adjustment' });
    expect(note).toHaveAttribute('data-drift-field', 'defaults.executionProfile.service');
    expect(note).toHaveTextContent('Needs adjustment: Review pass is not in Review Connector v9 (withdrawn in v7, 3 Dec 2026). Pick a replacement.');
    // The other Task's "Checked at setup" entry is not shown on this Task.
    expect(screen.queryByText(/Checked at setup/)).toBeNull();
    const config = { rules: { 'color-contrast': { enabled: false }, region: { enabled: false } } };
    expect((await axe.run(view.container, config)).violations).toEqual([]);
  });

  test('does not call POST /blueprints/validate for read-only non-draft blueprints', async () => {
    const doc = sampleDoc();
    let validateCalls = 0;
    fetcher.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/blueprints/validate') && init?.method === 'POST') {
        validateCalls += 1;
        return json({ success: true, valid: true });
      }
      if (url.includes('/blueprints/bp-1')) return json({ success: true, blueprint: sampleDetail(doc, 'published') });
      if (url.endsWith('/projects')) return json({ success: true, projects: [] });
      if (url.endsWith('/personalities')) return json({ success: true, personalities: [] });
      if (url.endsWith('/principals')) return json({ success: true, principals: [] });
      if (url.includes('/services')) return json({ success: true, services: [], connectors: [] });
      return json({ success: true });
    });

    renderBuilder('/blueprints/bp-1/versions/1/build');
    expect(await screen.findByText(/Read-only \(published\)/)).toBeInTheDocument();
    expect(validateCalls).toBe(0);
    expect(screen.queryByRole('status', { name: 'Validation status' })).toBeNull();
  });

  test('pins gate errors to tile and BlueprintGateInspector and provides jump link from map', async () => {
    const doc = sampleDoc();
    fetcher.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/blueprints/validate') && init?.method === 'POST') {
        return json({
          success: true,
          valid: false,
          error: {
            code: 'BLUEPRINT_INPUT_INVALID',
            field: 'humanGates.0.decider',
            message: 'Gate decider must be a declared principal reference',
          },
        });
      }
      if (url.includes('/blueprints/bp-1')) return json({ success: true, blueprint: sampleDetail(doc) });
      if (url.endsWith('/projects')) return json({ success: true, projects: [] });
      if (url.endsWith('/personalities')) return json({ success: true, personalities: [] });
      if (url.endsWith('/principals')) return json({ success: true, principals: [] });
      if (url.includes('/services')) return json({ success: true, services: [], connectors: [] });
      return json({ success: true });
    });

    const view = renderBuilder('/blueprints/bp-1/versions/1/build');
    const jumpLink = await screen.findByRole('link', { name: /Inspect Approve Ship/i });
    expect(screen.getByRole('alert')).toHaveTextContent('Gate decider must be a declared principal reference');
    const gateTile = view.container.querySelector('[data-blueprint-node="ship-gate"]');
    expect(gateTile).toHaveAttribute('data-invalid', 'true');

    fireEvent.click(jumpLink);
    expect(await screen.findByLabelText('Gate key')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('Gate decider must be a declared principal reference');
  });

  test('aborts in-flight validation request on unmount', async () => {
    const doc = sampleDoc();
    let capturedSignal: AbortSignal | undefined;
    fetcher.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/blueprints/validate') && init?.method === 'POST') {
        capturedSignal = init.signal ?? undefined;
        return new Promise<Response>(() => {});
      }
      if (url.includes('/blueprints/bp-1')) return json({ success: true, blueprint: sampleDetail(doc) });
      if (url.endsWith('/projects')) return json({ success: true, projects: [] });
      if (url.endsWith('/personalities')) return json({ success: true, personalities: [] });
      if (url.endsWith('/principals')) return json({ success: true, principals: [] });
      if (url.includes('/services')) return json({ success: true, services: [], connectors: [] });
      return json({ success: true });
    });

    const view = renderBuilder('/blueprints/bp-1/versions/1/build');
    await waitFor(() => expect(capturedSignal).toBeDefined());
    expect(capturedSignal?.aborted).toBe(false);
    view.unmount();
    expect(capturedSignal?.aborted).toBe(true);
  });

  test('RELAYHAL-18: desktop split workspace keeps inspector sticky and independently scrollable beside left map', async () => {
    const css = (await import('node:fs')).readFileSync('src/pages/BlueprintBuilderPage.css', 'utf8');
    const rule = css.match(/\.blueprint-builder-workspace:not\(\.blueprint-builder-workspace--inspector-expanded\)\s*>\s*\.blueprint-builder-inspector\s*\{[^}]*\}/)?.[0] ?? '';
    expect(rule).toMatch(/position:\s*sticky/);
    expect(rule).toMatch(/max-height:\s*calc\(100vh - 8rem\)/);
    expect(rule).toMatch(/overflow-y:\s*auto/);
    expect(rule).toMatch(/overscroll-behavior:\s*contain/);
    expect(css).toMatch(/\.blueprint-builder-workspace:not\(\.blueprint-builder-workspace--inspector-expanded\)\s*>\s*\.blueprint-builder-inspector\s*>\s*\*\s*\{[^}]*flex-shrink:\s*0/);
  });

  test('V-199: renders truncation warning banner when needsAdjustmentTruncated is true', async () => {
    const doc = sampleDoc();
    vi.mocked(authenticatedFetch).mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/blueprints/bp-1')) {
        return json({
          success: true,
          blueprint: {
            ...sampleDetail(doc),
            needsAdjustmentTruncated: true,
            needsAdjustmentRefCap: 100,
            needsAdjustmentWarning: 'Blueprint connector drift check evaluated the first 100 of 105 distinct connector references; remaining references were not checked.',
          },
        });
      }
      if (url.endsWith('/blueprints/validate')) return json({ success: true, valid: true, warnings: [], errors: [] });
      if (url.endsWith('/projects')) return json({ success: true, projects: [] });
      if (url.endsWith('/personalities')) return json({ success: true, personalities: [] });
      if (url.endsWith('/principals')) return json({ success: true, principals: [] });
      if (url.includes('/services')) return json({ success: true, services: [], connectors: [] });
      return json({ success: true });
    });

    renderBuilder('/blueprints/bp-1/versions/1/build');
    expect(await screen.findByText(/first 100 of 105 distinct connector references/i)).toBeInTheDocument();
  });
});
