// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import axe from 'axe-core';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { PublishDescriptorDialog } from './PublishDescriptorDialog';
import { PublishedServiceDescriptorsPanel } from './PublishedServiceDescriptorsPanel';

vi.setConfig({ testTimeout: 30_000 });

const calls = vi.hoisted(() => ({
  routes: {} as Record<string, (init?: RequestInit) => Response>,
}));

vi.mock('../../utils/auth', () => ({
  authenticatedFetch: vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const handler = calls.routes[`${method} ${url}`];
    return handler ? handler(init) : new Response(JSON.stringify({ code: 'NOT_STUBBED', url, method }), { status: 404 });
  }),
}));

vi.mock('../access/StepUpDialog', () => ({
  StepUpDialog: ({ action, targetId, onToken }: any) => (
    <button onClick={() => onToken('su_publish_desc_tok')}>
      Confirm {action} {targetId}
    </button>
  ),
}));

const SERVICE_ID = '11111111-2222-4333-8444-555555555555';
const REV_V9 = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const REV_V10 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const DIGEST_NEXT = 'sha256:' + 'b'.repeat(64);
const HASH_V9 = '9'.repeat(64);
const HASH_V10 = 'a'.repeat(64);

const json = (body: unknown, status = 200) => () => new Response(JSON.stringify(body), { status });

describe('PublishDescriptorDialog & PublishedServiceDescriptorsPanel (1abadb70 / E1524)', () => {
  beforeEach(() => {
    calls.routes = {};
  });
  afterEach(cleanup);

  test('pre-loads active v9 descriptor, renders ?dryRun=true diff/impact/warnings + pin warning, and publishes with step-up override', async () => {
    calls.routes[`GET /api/services/${SERVICE_ID}`] = json({
      success: true,
      service: { id: SERVICE_ID, revision: REV_V9 },
    });
    calls.routes[`GET /api/services/${SERVICE_ID}/descriptor`] = json({
      success: true,
      descriptorVersion: {
        version: 9,
        contentHash: HASH_V9,
        descriptor: { options: [], knowledgeSource: { protocol_version: 2, categories: ['docs'] } },
      },
    });
    calls.routes[`PUT /api/services/${SERVICE_ID}/descriptor?dryRun=true`] = json({
      success: true,
      dryRun: true,
      service: { id: SERVICE_ID, revision: REV_V9 },
      previousVersion: 9,
      descriptorVersion: { version: 10, contentHash: HASH_V10 },
      diff: {
        added: [{ address: 'option:ocr.languages', kind: 'setting', label: 'OCR Languages', type: 'enum', convention: null }],
        changed: [{ address: 'option:documents.accounts', kind: 'setting', label: 'Accounts', fields: ['label'], from: {}, to: {} }],
        withdrawn: [{ address: 'option:legacy.flag', kind: 'setting', label: 'Legacy Flag', type: 'boolean', convention: null }],
      },
      impact: {
        countedOver: 'readable_holders',
        previousVersion: 9,
        classes: {},
        holders: { taskRoles: 2, projectDefaults: 1, phaseDefaults: 0, total: 3 },
        notComputed: [],
      },
      warnings: [
        { code: 'DESCRIPTOR_CHOICE_NEVER_AVAILABLE', field: 'options[0]', message: 'Choice is gated by disabled flag' },
      ],
      lifecycleStateDigest: DIGEST_NEXT,
      lifecycleStateAccepted: false,
    }, 201);

    let publishedBody: Record<string, unknown> | null = null;
    calls.routes[`PUT /api/services/${SERVICE_ID}/descriptor`] = (init?: RequestInit) => {
      publishedBody = JSON.parse(String(init?.body ?? '{}'));
      return new Response(
        JSON.stringify({
          success: true,
          service: { id: SERVICE_ID, revision: REV_V10 },
          descriptorVersion: { version: 10, contentHash: HASH_V10 },
        }),
        { status: 201 },
      );
    };

    const onPublished = vi.fn();
    const { container } = render(
      <PublishDescriptorDialog
        serviceId={SERVICE_ID}
        serviceName="RelayBrain Knowledge"
        serviceSlug="relaybrain"
        currentVersion={9}
        onPublished={onPublished}
        onClose={vi.fn()}
      />,
    );

    const editor = await screen.findByLabelText(/Step 1 — Draft descriptor JSON/i) as HTMLTextAreaElement;
    expect(editor.value).toContain('"protocol_version": 2');
    expect(screen.getByText('v9')).toBeInTheDocument();

    fireEvent.change(editor, {
      target: { value: JSON.stringify({ options: [{ key: 'ocr', type: 'boolean' }], knowledgeSource: { protocol_version: 2, categories: ['docs'] } }, null, 2) },
    });

    fireEvent.click(screen.getByRole('button', { name: 'Preview changes (dry run)' }));
    const preview = await screen.findByTestId('pdd-dryrun-preview');
    expect(within(preview).getByText(/\+ Added/)).toBeInTheDocument();
    expect(within(preview).getByText('option:ocr.languages')).toBeInTheDocument();
    expect(within(preview).getByText(/~ Changed/)).toBeInTheDocument();
    expect(within(preview).getByText(/- Withdrawn/)).toBeInTheDocument();
    expect(within(preview).getByText('3 readable holder(s) affected')).toBeInTheDocument();
    expect(within(preview).getByText('DESCRIPTOR_CHOICE_NEVER_AVAILABLE')).toBeInTheDocument();
    expect(within(preview).getByText('Pin renewal paused unless host re-pinned')).toBeInTheDocument();
    expect(within(preview).getByText(DIGEST_NEXT)).toBeInTheDocument();

    const publishBtn = screen.getByRole('button', { name: 'Publish descriptor' });
    expect(publishBtn).toBeDisabled();

    fireEvent.click(screen.getByLabelText(/Deliberate stop override/i));
    const overrideBtn = screen.getByRole('button', { name: 'Publish with step-up override' });
    expect(overrideBtn).toBeEnabled();
    fireEvent.click(overrideBtn);

    fireEvent.click(await screen.findByRole('button', { name: `Confirm knowledge.source.lifecycle_deliberate_stop ${SERVICE_ID}` }));

    const receipt = await screen.findByTestId('pdd-publish-receipt');
    expect(receipt).toHaveTextContent('Published v10');
    expect(onPublished).toHaveBeenCalledTimes(1);
    expect(publishedBody).toMatchObject({
      allowUnacceptedLifecycleState: true,
      stepUpToken: 'su_publish_desc_tok',
    });

    const audit = await axe.run(container, { rules: { 'color-contrast': { enabled: false } }, resultTypes: ['violations'] });
    expect(audit.violations).toEqual([]);
  });

  test('PublishedServiceDescriptorsPanel lists published Connectors and opens PublishDescriptorDialog', async () => {
    calls.routes['GET /api/services?status=published'] = json({
      success: true,
      services: [
        { id: SERVICE_ID, slug: 'claude-code', name: 'Claude Code', kind: 'connector', status: 'published', currentDescriptorVersion: 4, revision: REV_V9 },
      ],
    });
    calls.routes[`GET /api/services/${SERVICE_ID}`] = json({ success: true, service: { id: SERVICE_ID, revision: REV_V9 } });
    calls.routes[`GET /api/services/${SERVICE_ID}/descriptor`] = json({
      success: true,
      descriptorVersion: { version: 4, contentHash: HASH_V9, descriptor: { options: [] } },
    });

    render(<MemoryRouter><PublishedServiceDescriptorsPanel /></MemoryRouter>);
    const openBtn = await screen.findByRole('button', { name: 'Publish new descriptor (currently v4)' });
    fireEvent.click(openBtn);
    expect(await screen.findByTestId('publish-descriptor-dialog')).toBeInTheDocument();
    expect(await screen.findByLabelText(/Step 1 — Draft descriptor JSON/i)).toBeInTheDocument();
  });

  test('surfaces DESCRIPTOR_UNCHANGED inline without silent version bump', async () => {
    calls.routes[`GET /api/services/${SERVICE_ID}`] = json({ success: true, service: { id: SERVICE_ID, revision: REV_V9 } });
    calls.routes[`GET /api/services/${SERVICE_ID}/descriptor`] = json({
      success: true,
      descriptorVersion: { version: 9, contentHash: HASH_V9, descriptor: { options: [] } },
    });
    calls.routes[`PUT /api/services/${SERVICE_ID}/descriptor?dryRun=true`] = json({
      success: false,
      code: 'DESCRIPTOR_UNCHANGED',
      message: 'Descriptor matches current version',
    }, 409);

    render(
      <PublishDescriptorDialog
        serviceId={SERVICE_ID}
        serviceName="RelayBrain Knowledge"
        serviceSlug="relaybrain"
        currentVersion={9}
        onClose={vi.fn()}
      />,
    );

    await screen.findByLabelText(/Step 1 — Draft descriptor JSON/i);
    fireEvent.click(screen.getByRole('button', { name: 'Preview changes (dry run)' }));
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('No changes detected vs v9');
    });
  });

  test('wires per-service aria-controls/aria-describedby on PublishedServiceDescriptorsPanel and restores focus when PublishDescriptorDialog closes', async () => {
    calls.routes['GET /api/services?status=published'] = json({
      success: true,
      services: [
        {
          id: SERVICE_ID,
          name: 'RelayBrain Knowledge',
          slug: 'relaybrain',
          kind: 'knowledge',
          status: 'active',
          currentDescriptorVersion: 4,
        },
      ],
    });
    calls.routes[`GET /api/services/${SERVICE_ID}`] = json({ success: true, service: { id: SERVICE_ID, revision: REV_V9 } });
    calls.routes[`GET /api/services/${SERVICE_ID}/descriptor`] = json({
      success: true,
      descriptorVersion: { version: 4, contentHash: HASH_V9, descriptor: { options: [] } },
    });
    calls.routes[`GET /api/services/${SERVICE_ID}/descriptor/history?status=all`] = json({
      success: true,
      serviceId: SERVICE_ID,
      currentVersion: 4,
      versions: [],
      options: [],
    });

    render(<MemoryRouter><PublishedServiceDescriptorsPanel /></MemoryRouter>);
    const publishBtn = await screen.findByRole('button', { name: 'Publish new descriptor (currently v4)' });
    const historyBtn = screen.getByRole('button', { name: 'Options history' });
    expect(historyBtn).toHaveAttribute('aria-controls', `pdd-svc-history-${SERVICE_ID}`);
    expect(historyBtn).toHaveAttribute('aria-describedby', `pdd-svc-title-${SERVICE_ID}`);
    expect(publishBtn).toHaveAttribute('aria-describedby', `pdd-svc-title-${SERVICE_ID}`);
    expect(document.getElementById(`pdd-svc-title-${SERVICE_ID}`)).toHaveTextContent('RelayBrain Knowledge (relaybrain)');

    fireEvent.click(historyBtn);
    expect(document.getElementById(`pdd-svc-history-${SERVICE_ID}`)).toBeInTheDocument();

    publishBtn.focus();
    expect(document.activeElement).toBe(publishBtn);
    fireEvent.click(publishBtn);
    await screen.findByLabelText(/Step 1 — Draft descriptor JSON/i);

    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => {
      expect(screen.queryByTestId('publish-descriptor-dialog')).not.toBeInTheDocument();
    });
    expect(document.activeElement).toBe(publishBtn);
  });
});
