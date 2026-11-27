// @vitest-environment jsdom
/**
 * Lifecycle pin race design, slice PIN S3 frontend coverage (Option E #3,
 * Q4 A, E537, owner ruling E901; card ce5cc236-0b96-427e-98b5-49b4f46b4e15):
 *
 *   - ApprovalsHub / ApprovalsQueue renders `lifecycle-stale` standing-check
 *     items with non-secret renewal diagnostics, link to `/settings/services`,
 *     kind filter option, and NO History / Approve / Deny buttons;
 *   - ActionList (`Needs your action`) renders `decision:lifecycle-stale-<id>`
 *     with clear 45s staleness reason, link to `/settings/services`, and
 *     `Mark seen` support;
 *   - KnowledgeSourceRegistrationPanel and KnowledgeSources render
 *     `Lifecycle stale since` (`staleSinceAt` when stale, `none` / `None` when fresh).
 */
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.setConfig({ testTimeout: 30_000 });

const useMyPrincipal = vi.fn();
vi.mock('../../hooks/usePrincipals', () => ({
  useMyPrincipal: () => useMyPrincipal(),
  usePrincipals: () => ({ principals: [] }),
}));

const SERVICE_ID = '22222222-3333-4444-8555-666666666666';
const STALE_HUB_ID = `lifecycle-stale-${SERVICE_ID}`;
const DIGEST_1 = `sha256:${'a'.repeat(64)}`;
const DIGEST_2 = `sha256:${'b'.repeat(64)}`;
const STALE_AT = '2026-11-15T04:20:50.000Z';
const RENEWED_AT = '2026-11-15T04:20:00.000Z';

let hubItems: any[] = [];
let actionItems: any[] = [];
let registrationStateBody: any = null;
let statusBody: any = null;
const fetchCalls: Array<{ url: string; method: string; body?: unknown }> = [];

vi.mock('../../utils/auth', () => ({
  authenticatedFetch: vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === 'string' ? input : input.toString();
    const method = (init?.method ?? 'GET').toUpperCase();
    const parsedBody = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    fetchCalls.push({ url: raw, method, body: parsedBody });

    const reply = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
      });

    if (raw.includes('/notifications/actions/seen') && method === 'POST') {
      actionItems = actionItems.map((it) => ({ ...it, seen: true }));
      return reply(200, {
        success: true,
        marked: 1,
        items: actionItems,
        counts: { decision: actionItems.length, verify: 0, stuck: 0, skill: 0, total: actionItems.length, unseen: 0 },
        capped: { decision: false, verify: false, stuck: false, skill: false },
      });
    }
    if (raw.includes('/notifications/actions')) {
      const unseen = actionItems.filter((it) => !it.seen).length;
      return reply(200, {
        success: true,
        items: actionItems,
        counts: { decision: actionItems.length, verify: 0, stuck: 0, skill: 0, total: actionItems.length, unseen },
        capped: { decision: false, verify: false, stuck: false, skill: false },
      });
    }
    if (raw.includes('view=hub')) {
      return reply(200, { success: true, view: 'hub', approvals: hubItems });
    }
    if (raw.includes('/knowledge-source-registrations')) {
      return reply(200, {
        success: true,
        schemaVersion: 'rh.knowledge-source.registration-state/1',
        registrations: registrationStateBody ? [registrationStateBody] : [],
      });
    }
    if (raw.includes('/knowledge/sources')) {
      return reply(200, {
        success: true,
        sources: [{ id: SERVICE_ID, slug: 'team-vault', name: 'Team Vault', description: 'Vault', inProcess: false }],
      });
    }
    if (raw.includes('/knowledge-source-administration')) {
      return reply(200, {
        success: true,
        schemaVersion: 'rh.knowledge-source.administration/1',
        sources: registrationStateBody
          ? [{
              id: SERVICE_ID,
              slug: 'team-vault',
              name: 'Team Vault',
              description: 'Vault',
              status: 'published',
              registrationKind: 'bundle',
              ownerPlane: {
                claimsMode: 'asserted',
                subjectMode: 'pairwise',
                relevantGroupsCount: 0,
                allowedNetworksCount: 0,
                credentialReferenceConfigured: true,
                queryEndpointConfigured: true,
                getEndpointConfigured: false,
              },
              registration: registrationStateBody,
            }]
          : [],
      });
    }
    if (raw.includes(`/knowledge-source-status/${SERVICE_ID}`)) {
      return reply(200, statusBody);
    }
    return reply(200, { success: true, approvals: [] });
  }),
  auth: { getToken: () => 't', clearToken: () => {} },
}));

import { ApprovalsPage } from '../../pages/ApprovalsPage';
import { ActionList } from '../notifications/ActionList';
import { KnowledgeSourceRegistrationPanel } from './KnowledgeSourceRegistrationPanel';
import { KnowledgeSources } from '../knowledge/KnowledgeSources';

function makeHubStaleItem() {
  return {
    id: STALE_HUB_ID,
    kind: 'lifecycle-stale',
    status: 'pending',
    requesterPrincipalId: SERVICE_ID,
    requesterHandle: 'Team Vault',
    requestedAt: STALE_AT,
    pendingExpiresAt: null,
    collectExpiresAt: null,
    targetTaskId: null,
    targetTaskTitle: null,
    requestedScopes: [],
    requestedRules: [],
    approvedScopes: null,
    lapseReason: null,
    denialReason: null,
    lifecycleStale: {
      sourceId: SERVICE_ID,
      sourceSlug: 'team-vault',
      sourceName: 'Team Vault',
      pinMode: 'state-digest',
      staleSinceAt: STALE_AT,
      lastGoodRenewalAt: RENEWED_AT,
      lastRefusalReason: 'service_state_not_accepted',
      lastRefusalAt: STALE_AT,
      currentServiceState: DIGEST_2,
      acceptedServiceStates: [DIGEST_1],
      acceptedStateCount: 1,
    },
    refs: { task: null, phase: null, project: null },
    ownership: { class: 'board', groups: [], basis: null, ownerKind: null, ownerHandle: null, ownerIsViewer: false },
    deciders: {
      rule: 'Root or an administrator signed in to the dashboard: renew the host exporter configuration or apply a deliberate stop on Services; clears automatically on the next good renewal.',
      stepUp: false,
    },
    decidable: true,
    decideVia: { services: '/settings/services' },
  };
}

function makeRegistrationState(staleSinceAt: string | null) {
  return {
    schemaVersion: 'rh.knowledge-source.registration-state/1',
    service: {
      id: SERVICE_ID,
      slug: 'team-vault',
      name: 'Team Vault',
      status: 'published',
      currentDescriptorVersion: 1,
      revision: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    },
    endpoints: {
      query: 'https://vault.example.test/knowledge/search',
      get: null,
      write: null,
      allowedNetworks: [],
    },
    fingerprint: {
      sha256: 'f'.repeat(64),
      display: 'FF:FF:FF',
      confirmation: 'checked',
      confirmedBy: 'admin-1',
      confirmedAt: RENEWED_AT,
    },
    trust: { mode: 'default', certificate: null, replace: null },
    channel: {
      credentialReference: 'knowledge-source/team-vault',
      environmentVariable: 'RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS',
      resolves: true,
      dial: 'ready',
      refusal: null,
    },
    operatorSteps: [],
    lifecycleExport: {
      configured: true,
      keyRecorded: true,
      pinMode: 'state-digest',
      currentServiceState: DIGEST_1,
      acceptedServiceStates: [DIGEST_1],
      acceptedStateCount: 1,
      lastGoodRenewalAt: RENEWED_AT,
      lastRefusalReason: staleSinceAt ? 'service_state_not_accepted' : null,
      lastRefusalAt: staleSinceAt,
      staleSinceAt,
    },
    assertionKeysConfigured: true,
    grantsForApproval: {
      scope: 'knowledge-contents:read',
      targetType: 'grant.rows',
      change: { rules: [{ resourceType: 'service', selectorForm: 'exact', selectorIds: [SERVICE_ID], verbs: ['read'] }] },
      decidedOn: '/approvals',
    },
  };
}

beforeEach(() => {
  useMyPrincipal.mockReturnValue({
    me: { id: 'admin-1', role: 'admin', handle: 'admin-owner' },
    scopes: ['root'],
    loading: false,
  });
  fetchCalls.length = 0;
  hubItems = [];
  actionItems = [];
  registrationStateBody = null;
  statusBody = null;
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('PIN S3 — stale lifecycle snapshot UI & 4-plane status surfaces', () => {
  test('ApprovalsPage renders lifecycle-stale item with renewal diagnostics, Services link, Kind option, and no History/Approve/Deny buttons', async () => {
    hubItems = [makeHubStaleItem()];
    render(
      <MemoryRouter initialEntries={['/approvals']}>
        <ApprovalsPage />
      </MemoryRouter>,
    );

    const row = (await screen.findByText('Team Vault')).closest('li') as HTMLElement;
    expect(within(row).getByText('Lifecycle snapshot stale')).toBeInTheDocument();
    expect(within(row).getByText(/lifecycle snapshot has not renewed for over 45s/i)).toBeInTheDocument();
    expect(within(row).queryByRole('button', { name: /History/i })).not.toBeInTheDocument();

    // Kind filter offers Lifecycle snapshot stale
    expect(screen.getByRole('option', { name: 'Lifecycle snapshot stale' })).toBeInTheDocument();

    // Expand details and verify diagnostics + Administration > Services link + absence of Approve/Deny controls
    await userEvent.click(within(row).getByRole('button', { name: 'Review' }));
    expect(within(row).getByText('Lifecycle renewal status')).toBeInTheDocument();
    expect(within(row).getByText(DIGEST_2)).toBeInTheDocument();
    expect(within(row).getByText(DIGEST_1)).toBeInTheDocument();
    expect(within(row).getAllByText(/service_state_not_accepted/).length).toBeGreaterThanOrEqual(2);
    const servicesLink = within(row).getByRole('link', { name: 'Administration > Services' });
    expect(servicesLink).toHaveAttribute('href', '/admin/services');
    expect(within(row).queryByRole('button', { name: /Approve/i })).not.toBeInTheDocument();
    expect(within(row).queryByRole('button', { name: /Deny/i })).not.toBeInTheDocument();
  });

  test('ActionList renders decision:lifecycle-stale item with 45s staleness reason and marks seen cleanly', async () => {
    actionItems = [{
      key: `decision:${STALE_HUB_ID}`,
      kind: 'decision',
      seen: false,
      reasons: ['lifecycle-stale'],
      since: STALE_AT,
      object: { type: 'approval', id: STALE_HUB_ID, title: 'Team Vault' },
      project: null,
      href: '/settings/services',
      detail: {
        approvalKind: 'lifecycle-stale',
        requesterHandle: 'Team Vault',
        sourceId: SERVICE_ID,
        staleSinceAt: STALE_AT,
        lastGoodRenewalAt: RENEWED_AT,
        lastRefusalReason: 'service_state_not_accepted',
      },
    }];
    render(
      <MemoryRouter>
        <ActionList />
      </MemoryRouter>,
    );

    const link = await screen.findByRole('link', { name: 'Team Vault' });
    expect(link).toHaveAttribute('href', '/settings/services');
    expect(
      screen.getByText(/Lifecycle snapshot stale \(> 45s without renewal; last refusal: service_state_not_accepted\)/),
    ).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Mark seen: Team Vault' }));
    expect(fetchCalls.some((c) => c.url.includes('/notifications/actions/seen') && c.method === 'POST')).toBe(true);
  });

  test('KnowledgeSourceRegistrationPanel and KnowledgeSources render staleSinceAt when stale and none/None when fresh', async () => {
    registrationStateBody = makeRegistrationState(STALE_AT);
    statusBody = {
      success: true,
      schemaVersion: 'rh.knowledge-source.status/1',
      sourceId: SERVICE_ID,
      audience: 'estate',
      windowDays: 7,
      windowStart: '2026-11-08T00:00:00.000Z',
      recordedBy: 'As recorded by the core.',
      reached: { searches: 2, gets: 1, lastAt: RENEWED_AT },
      sourceFailure: { searches: 0, gets: 0, lastAt: null },
      refusedForCaller: { searches: 0, gets: 0, lastAt: null },
      lifecyclePin: {
        configured: true,
        pinMode: 'state-digest',
        currentServiceState: DIGEST_1,
        acceptedServiceStates: [DIGEST_1],
        acceptedStateCount: 1,
        lastGoodRenewalAt: RENEWED_AT,
        lastRefusalReason: 'service_state_not_accepted',
        lastRefusalAt: STALE_AT,
        staleSinceAt: STALE_AT,
      },
    };

    const { unmount } = render(
      <MemoryRouter>
        <KnowledgeSourceRegistrationPanel />
      </MemoryRouter>,
    );
    expect(await screen.findByText('Lifecycle stale since')).toBeInTheDocument();
    expect(screen.getAllByText(/2026-11-15 04:20 UTC/).length).toBeGreaterThanOrEqual(1);
    unmount();

    // Fresh registration renders `none` for Lifecycle stale since
    registrationStateBody = makeRegistrationState(null);
    statusBody = {
      ...statusBody,
      lifecyclePin: { ...statusBody.lifecyclePin, lastRefusalReason: null, lastRefusalAt: null, staleSinceAt: null },
    };
    render(
      <MemoryRouter>
        <KnowledgeSources />
      </MemoryRouter>,
    );
    const pinBlock = await screen.findByTestId('knowledge-source-lifecycle-pin');
    expect(within(pinBlock).getByText('Lifecycle stale since')).toBeInTheDocument();
    const dts = Array.from(pinBlock.querySelectorAll('dt'));
    const staleDt = dts.find((el) => el.textContent === 'Lifecycle stale since');
    expect(staleDt?.nextElementSibling?.textContent).toBe('None');
    fireEvent.click(pinBlock);
  });
});
