// @vitest-environment jsdom
/**
 * Lifecycle pin race design, slice PIN S2 (Option E #3, Q2 A, E537):
 * Dashboard lifecycle pin status rendering on Services + Knowledge Sources,
 * `?dryRun=true` state-digest preview, and 409 deliberate-stop step-up override.
 */
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { KnowledgeSourceRegistrationPanel } from './KnowledgeSourceRegistrationPanel';
import { KnowledgeSources } from '../knowledge/KnowledgeSources';
import { displayFingerprint } from '../../utils/knowledgeSourceRegistrationApi';

const calls = vi.hoisted(() => ({
  list: [] as Array<{ url: string; init?: RequestInit }>,
  routes: {} as Record<string, (init?: RequestInit) => Response>,
}));

vi.mock('../../utils/auth', () => ({
  authenticatedFetch: vi.fn(async (url: string, init?: RequestInit) => {
    calls.list.push({ url, init });
    const method = init?.method ?? 'GET';
    const handler = calls.routes[`${method} ${url}`];
    return handler ? handler(init) : new Response(JSON.stringify({ code: 'NOT_STUBBED', url, method }), { status: 500 });
  }),
}));

vi.mock('../access/StepUpDialog', () => ({
  StepUpDialog: ({ action, targetId, onToken }: any) => (
    <button onClick={() => onToken('rhsu_deliberate_stop_tok')}>
      Confirm {action} {targetId}
    </button>
  ),
}));

const json = (body: unknown, status = 200) => () => new Response(JSON.stringify(body), { status });

const SERVICE_ID = '11111111-2222-4333-8444-555555555555';
const REVISION = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const FINGERPRINT = '0123456789abcdef'.repeat(4);
const DIGEST_CURRENT = 'sha256:' + 'a'.repeat(64);
const DIGEST_NEXT = 'sha256:' + 'b'.repeat(64);

function pinnedRegistrationState() {
  return {
    schemaVersion: 'rh.knowledge-source.registration-state/1',
    service: { id: SERVICE_ID, slug: 'team-knowledge', name: 'Team knowledge', status: 'published', currentDescriptorVersion: 1 },
    endpoints: { query: 'https://100.64.0.10:8443/knowledge/search', get: null, write: null, allowedNetworks: ['100.64.0.0/24'] },
    fingerprint: {
      sha256: FINGERPRINT,
      display: displayFingerprint(FINGERPRINT),
      confirmation: 'checked' as const,
      confirmedBy: 'p1',
      confirmedAt: '2026-11-15T01:00:00.000Z',
    },
    endpointTrust: 'pinned' as const,
    pinnedCertificate: {
      sha256: FINGERPRINT,
      display: displayFingerprint(FINGERPRINT),
      subject: 'CN=knowledge.example.org',
      subjectAltName: 'DNS:knowledge.example.org',
      notBefore: '2026-01-01T00:00:00.000Z',
      notAfter: '2027-01-01T00:00:00.000Z',
      current: true,
    },
    channel: {
      credentialReference: 'knowledge-source/team-knowledge',
      environmentVariable: 'RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS',
      resolves: true,
      dial: 'ready' as const,
      refusal: null,
    },
    operatorSteps: [],
    lifecycleExport: {
      configured: true,
      keyRecorded: true,
      pinMode: 'state-digest' as const,
      currentServiceState: DIGEST_CURRENT,
      acceptedServiceStates: [DIGEST_CURRENT],
      acceptedStateCount: 1,
      lastGoodRenewalAt: '2026-11-15T03:00:00.000Z',
      lastRefusalReason: 'service_state_not_accepted',
      lastRefusalAt: '2026-11-15T03:05:00.000Z',
    },
    assertionKeysConfigured: true,
    grantsForApproval: {
      scope: 'knowledge-contents:read',
      targetType: 'grant.rows',
      decidedOn: '/approvals',
      change: { rules: [{ resourceType: 'service', selectorForm: 'exact', selectorIds: [SERVICE_ID], verbs: ['read'] }] },
    },
  };
}

beforeEach(() => {
  calls.list = [];
  calls.routes = {};
});

afterEach(cleanup);

test('Services panel renders lifecycle pin status, previews ?dryRun=true digest, and completes 409 deliberate-stop override with StepUpDialog', async () => {
  calls.routes['GET /api/knowledge-source-registrations'] = json({
    success: true,
    registrations: [pinnedRegistrationState()],
  });
  calls.routes[`GET /api/services/${SERVICE_ID}`] = json({
    success: true,
    service: { id: SERVICE_ID, revision: REVISION },
  });
  calls.routes[`PUT /api/services/${SERVICE_ID}/descriptor?dryRun=true`] = json({
    success: true,
    dryRun: true,
    service: { id: SERVICE_ID, revision: REVISION },
    descriptorVersion: { version: 2, contentHash: 'c'.repeat(64) },
    lifecycleStateDigest: DIGEST_NEXT,
    lifecycleStateAccepted: false,
  }, 201);

  let overridePayloadReceived: Record<string, unknown> | null = null;
  calls.routes[`PUT /api/services/${SERVICE_ID}/descriptor`] = (init?: RequestInit) => {
    const parsed = JSON.parse(String(init?.body ?? '{}'));
    if (parsed.allowUnacceptedLifecycleState === true && parsed.stepUpToken === 'rhsu_deliberate_stop_tok') {
      overridePayloadReceived = parsed;
      return new Response(
        JSON.stringify({
          success: true,
          service: { id: SERVICE_ID, revision: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' },
          descriptorVersion: { version: 2, contentHash: 'c'.repeat(64) },
        }),
        { status: 201 },
      );
    }
    return new Response(
      JSON.stringify({
        success: false,
        code: 'LIFECYCLE_STATE_NOT_ACCEPTED',
        message: `Lifecycle state ${DIGEST_NEXT} is not in acceptedServiceStates`,
        lifecycleStateDigest: DIGEST_NEXT,
        details: { lifecycleStateDigest: DIGEST_NEXT },
      }),
      { status: 409 },
    );
  };

  render(<MemoryRouter><KnowledgeSourceRegistrationPanel /></MemoryRouter>);

  // Verify lifecycle pin status facts render on RegistrationCard
  expect(await screen.findByText('state-digest (1 accepted)')).toBeInTheDocument();
  expect(screen.getAllByText(DIGEST_CURRENT).length).toBeGreaterThanOrEqual(1);
  expect(screen.getByText(/service_state_not_accepted/)).toBeInTheDocument();

  // Open dry-run / update form
  fireEvent.click(screen.getByRole('button', { name: 'Preview or update descriptor / owner plane' }));
  fireEvent.change(screen.getByLabelText(/Descriptor JSON/), {
    target: { value: JSON.stringify({ options: [] }) },
  });

  // 1. Run ?dryRun=true preview
  fireEvent.click(screen.getByRole('button', { name: 'Preview digest (dry run)' }));
  const previewBox = await screen.findByTestId('ksr-dryrun-preview');
  expect(within(previewBox).getByText(DIGEST_NEXT)).toBeInTheDocument();
  expect(within(previewBox).getByText(/stage this digest in acceptedServiceStates/)).toBeInTheDocument();

  // 2. Click Apply update -> receives 409 LIFECYCLE_STATE_NOT_ACCEPTED -> offers deliberate-stop override
  fireEvent.click(screen.getByRole('button', { name: 'Apply update' }));
  expect(await screen.findByText(/Deliberate stop: apply this unaccepted state anyway/)).toBeInTheDocument();
  const overrideBtn = screen.getByRole('button', { name: 'Override pin with step-up' });
  expect(overrideBtn).toBeDisabled();

  fireEvent.click(screen.getByLabelText(/Deliberate stop: apply this unaccepted state anyway/));
  expect(overrideBtn).toBeEnabled();
  fireEvent.click(overrideBtn);

  // 3. StepUpDialog bound to (knowledge.source.lifecycle_deliberate_stop, serviceId)
  fireEvent.click(
    await screen.findByRole('button', {
      name: `Confirm knowledge.source.lifecycle_deliberate_stop ${SERVICE_ID}`,
    }),
  );

  await waitFor(() => {
    expect(overridePayloadReceived).toEqual({
      descriptor: { options: [] },
      allowUnacceptedLifecycleState: true,
      stepUpToken: 'rhsu_deliberate_stop_tok',
    });
  });
});

test('KnowledgeSources tab renders lifecyclePin facts on Reachability and pin mode on Registration', async () => {
  calls.routes['GET /api/knowledge/sources'] = json({
    success: true,
    sources: [{ id: SERVICE_ID, slug: 'team-knowledge', name: 'Team knowledge', description: 'Notes', inProcess: false }],
  });
  calls.routes['GET /api/knowledge-source-administration'] = json({
    success: true,
    schemaVersion: 'rh.knowledge-source.administration/1',
    sources: [{
      id: SERVICE_ID,
      slug: 'team-knowledge',
      name: 'Team knowledge',
      description: 'Notes',
      status: 'published',
      registrationKind: 'bundle',
      ownerPlane: {
        claimsMode: 'asserted',
        subjectMode: 'pairwise',
        relevantGroupsCount: 0,
        allowedNetworksCount: 1,
        credentialReferenceConfigured: true,
        queryEndpointConfigured: true,
        getEndpointConfigured: false,
      },
      registration: pinnedRegistrationState(),
    }],
  });
  calls.routes[`GET /api/knowledge-source-status/${SERVICE_ID}`] = json({
    success: true,
    schemaVersion: 'rh.knowledge-source.status/1',
    sourceId: SERVICE_ID,
    audience: 'estate',
    windowDays: 7,
    windowStart: '2026-11-08T00:00:00.000Z',
    recordedBy: 'As recorded by the core; a search whose audit write failed is not counted.',
    reached: { searches: 4, gets: 2, lastAt: '2026-11-15T03:00:00.000Z' },
    sourceFailure: { searches: 0, gets: 0, lastAt: null },
    refusedForCaller: { searches: 0, gets: 0, lastAt: null },
    lifecyclePin: {
      configured: true,
      pinMode: 'state-digest',
      currentServiceState: DIGEST_CURRENT,
      acceptedServiceStates: [DIGEST_CURRENT],
      acceptedStateCount: 1,
      lastGoodRenewalAt: '2026-11-15T03:00:00.000Z',
      lastRefusalReason: 'service_state_not_accepted',
      lastRefusalAt: '2026-11-15T03:05:00.000Z',
    },
  });

  render(<MemoryRouter><KnowledgeSources /></MemoryRouter>);

  const pinBlock = await screen.findByTestId('knowledge-source-lifecycle-pin');
  expect(within(pinBlock).getByText('state-digest (1 accepted)')).toBeInTheDocument();
  expect(within(pinBlock).getAllByText(DIGEST_CURRENT).length).toBeGreaterThanOrEqual(1);
  expect(within(pinBlock).getByText(/service_state_not_accepted/)).toBeInTheDocument();
  expect(screen.getByText(/pin state-digest \(1 accepted\)/)).toBeInTheDocument();
});
