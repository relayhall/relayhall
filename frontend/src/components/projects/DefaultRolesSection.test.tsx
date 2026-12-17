// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { authenticatedFetch } from '../../utils/auth';
import { chooseIdentityValue } from '../principals/identityPickerTestUtils';
import { DefaultRolesSection } from './DefaultRolesSection';

vi.mock('../../utils/auth', () => ({ authenticatedFetch: vi.fn() }));
vi.mock('../../hooks/usePrincipals', () => ({
  useMyPrincipal: () => ({
    me: { id: '22222222-2222-4222-8222-222222222222', kind: 'human', handle: 'ada', displayName: 'Ada', role: 'admin', status: 'active' },
    scopes: ['root'],
  }),
  usePrincipals: () => ({ principals: [], loading: false, error: null }),
}));

const mockDescriptor = {
  version: 3,
  retired: false,
  options: [
    { key: 'model', type: 'string' as const, label: 'Model' },
    {
      key: 'effort',
      type: 'enum' as const,
      label: 'Effort',
      values: [{ value: 'low' }, { value: 'high' }],
    },
  ],
};

vi.mock('../../hooks/useConnectorOptions', () => ({
  useConnectors: () => ({
    connectors: [
      {
        id: 'svc-1',
        slug: 'review',
        name: 'Review Connector',
        principalId: '33333333-3333-4333-8333-333333333333',
        currentDescriptorVersion: 3,
      },
      {
        id: 'svc-empty',
        slug: 'empty',
        name: 'Plain Connector',
        principalId: '44444444-4444-4444-8444-444444444444',
        currentDescriptorVersion: 1,
      },
    ],
    loading: false,
    error: null,
  }),
  useConnectorDescriptor: (serviceId: string | null) => ({
    descriptor: serviceId === 'svc-empty' ? { version: 1, retired: false, options: [] } : mockDescriptor,
    loading: false,
    error: null,
  }),
}));

const PROJECT = '11111111-1111-4111-8111-111111111111';
const PHASE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PERSON = '22222222-2222-4222-8222-222222222222';
const GROUP = '55555555-5555-4555-8555-555555555555';
const CONNECTOR_PRINCIPAL = '33333333-3333-4333-8333-333333333333';
const EMPTY_CONNECTOR_PRINCIPAL = '44444444-4444-4444-8444-444444444444';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

const stored = {
  success: true,
  profiles: {
    shepherd: {
      role: 'shepherd',
      serviceId: 'svc-1',
      descriptorVersion: 3,
      options: { model: 'watch-model', effort: 'low' },
      model: 'watch-model',
      effort: 'low',
      personalityId: null,
    },
  },
};

const baseCandidates = {
  success: true,
  candidates: [
    { id: PERSON, kind: 'human', handle: 'ada', displayName: 'Ada', parentPrincipalId: null },
    {
      id: CONNECTOR_PRINCIPAL,
      kind: 'service',
      handle: 'review-bot',
      displayName: 'Review Connector',
      parentPrincipalId: null,
    },
    {
      id: EMPTY_CONNECTOR_PRINCIPAL,
      kind: 'service',
      handle: 'plain-conn',
      displayName: 'Plain Connector',
      parentPrincipalId: null,
    },
  ],
};

const workerCandidates = {
  success: true,
  candidates: [
    ...baseCandidates.candidates,
    { id: GROUP, kind: 'group', handle: 'ops-team', displayName: 'Ops Team', parentPrincipalId: null },
  ],
};

function arm({
  profilesBody = stored,
  onPut,
}: {
  profilesBody?: unknown;
  onPut?: (url: string, init?: RequestInit) => Response;
} = {}) {
  vi.mocked(authenticatedFetch).mockImplementation(async (input, init) => {
    const url = String(input);
    if (init?.method === 'PUT') return onPut ? onPut(url, init) : json({ success: true });
    if (url.endsWith('/default-role-profiles')) return json(profilesBody);
    if (url.endsWith('/default-worker/candidates')) return json(workerCandidates);
    if (url.endsWith('/default-verifier/candidates') || url.endsWith('/default-shepherd/candidates')) {
      return json(baseCandidates);
    }
    if (url.endsWith('/personalities')) return json({ success: true, personalities: [] });
    return json({ success: true });
  });
}

function renderSection(overrides: Partial<Parameters<typeof DefaultRolesSection>[0]> = {}) {
  const props = {
    target: 'phases' as const,
    objectId: PHASE,
    projectId: PROJECT,
    revision: 'rev-1',
    projectName: 'Alpha',
    workerPrincipalId: null,
    shepherdPrincipalId: CONNECTOR_PRINCIPAL,
    verifierPrincipalId: null,
    canEdit: true,
    onWorkerSaved: vi.fn(),
    onShepherdSaved: vi.fn(),
    onVerifierSaved: vi.fn(),
    onProfileSaved: vi.fn(),
    onConflict: vi.fn(),
    onMessage: vi.fn(),
    ...overrides,
  };
  const view = render(<DefaultRolesSection {...props} />);
  return {
    ...props,
    rerenderSection: (next: Partial<Parameters<typeof DefaultRolesSection>[0]>) =>
      view.rerender(<DefaultRolesSection {...props} {...next} />),
  };
}

const putCalls = () => vi.mocked(authenticatedFetch).mock.calls.filter(([, init]) => init?.method === 'PUT');
const card = (name: string) => screen.getByRole('group', { name });

beforeEach(() => {
  vi.resetAllMocks();
});
afterEach(() => {
  cleanup();
});

describe('DefaultRolesSection', () => {
  test('renders all three unified role cards (Worker, Shepherd, Verifier) with Who executes and Auto permission', async () => {
    arm();
    renderSection({ workerPrincipalId: GROUP });
    expect(screen.getByRole('heading', { name: 'Default Roles & Execution' })).toBeInTheDocument();

    expect(card('Default Worker')).toBeInTheDocument();
    expect(card('Default Shepherd')).toBeInTheDocument();
    expect(card('Default Verifier')).toBeInTheDocument();

    await waitFor(() =>
      expect(within(card('Default Worker')).getByLabelText('Default Worker')).toHaveTextContent('Ops Team'),
    );
    expect(within(card('Default Worker')).queryByText('Execution')).not.toBeInTheDocument();
    expect(within(card('Default Worker')).getByText(/Direct (?:role )?access — no execution warrant required/)).toBeInTheDocument();

    expect(await within(card('Default Shepherd')).findByText('watch-model')).toBeInTheDocument();
    expect(within(card('Default Shepherd')).getByText('Auto')).toBeInTheDocument();

    expect(within(card('Default Verifier')).getByLabelText('Default Verifier')).toHaveTextContent('Inherit from Project (Alpha)');
    expect(within(card('Default Verifier')).queryByText('Execution')).not.toBeInTheDocument();
  });

  test('saves Default Worker Group selection via PUT /default-worker', async () => {
    arm({
      profilesBody: { success: true, profiles: {} },
      onPut: () => json({
        success: true,
        phase: { id: PHASE, projectId: PROJECT, defaultWorkerPrincipalId: GROUP, revision: 'rev-2' },
      }),
    });
    const props = renderSection({ target: 'phases', objectId: PHASE, shepherdPrincipalId: null });
    const workerPicker = await within(card('Default Worker')).findByLabelText('Default Worker');
    await waitFor(() => expect(workerPicker).toBeEnabled());
    chooseIdentityValue(workerPicker, GROUP);

    await waitFor(() =>
      expect(props.onWorkerSaved).toHaveBeenCalledWith({
        revision: 'rev-2',
        defaultWorkerPrincipalId: GROUP,
      }),
    );
    expect(putCalls()[0][0]).toBe(`/api/phases/${PHASE}/default-worker`);
    expect(JSON.parse(String(putCalls()[0][1]?.body))).toEqual({ principalId: GROUP });
  });

  test('renders only Connector-declared options on Connector role and never sends warrantId', async () => {
    arm({
      profilesBody: { success: true, profiles: {} },
      onPut: () =>
        json({
          success: true,
          profile: {
            role: 'verifier',
            serviceId: 'svc-1',
            descriptorVersion: 3,
            options: { effort: 'high' },
            model: null,
            effort: 'high',
            personalityId: null,
          },
          revision: 'rev-2',
        }),
    });
    const props = renderSection({
      target: 'projects',
      objectId: PROJECT,
      shepherdPrincipalId: null,
      verifierPrincipalId: CONNECTOR_PRINCIPAL,
    });
    await waitFor(() =>
      expect(within(card('Default Verifier')).getByLabelText('Default Verifier')).toHaveTextContent('Review Connector'),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Edit execution options for Verifier' }));
    expect(screen.queryByLabelText('Verifier Connector')).not.toBeInTheDocument();
    fireEvent.change(within(card('Default Verifier')).getByLabelText('Effort'), { target: { value: 'high' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save execution options for Verifier' }));
    await waitFor(() => expect(props.onProfileSaved).toHaveBeenCalledWith({ revision: 'rev-2' }));
    const [url, init] = putCalls()[0];
    expect(url).toBe(`/api/projects/${PROJECT}/default-role-profiles/verifier`);
    expect((init?.headers as Record<string, string>)['If-Match']).toBe('rev-1');
    const body = JSON.parse(String(init?.body));
    expect(body).toEqual({
      serviceId: 'svc-1',
      descriptorVersion: 3,
      options: { effort: 'high' },
      unitRef: null,
      model: null,
      effort: 'high',
      personalityId: null,
    });
    expect(body).not.toHaveProperty('warrantId');
    expect(await within(card('Default Verifier')).findByText('Review Connector · v3')).toBeInTheDocument();
  });

  test('hides execution fields for a person and renders zero extra fields for an empty Connector', async () => {
    arm({ profilesBody: { success: true, profiles: {} } });
    renderSection({
      target: 'projects',
      objectId: PROJECT,
      shepherdPrincipalId: EMPTY_CONNECTOR_PRINCIPAL,
      verifierPrincipalId: PERSON,
    });
    await waitFor(() =>
      expect(within(card('Default Verifier')).getByLabelText('Default Verifier')).toHaveTextContent('Ada'),
    );
    expect(within(card('Default Verifier')).queryByRole('button', { name: 'Edit execution options for Verifier' })).not.toBeInTheDocument();
    expect(within(card('Default Verifier')).queryByLabelText(/model|effort/i)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Edit execution options for Shepherd' }));
    expect(within(card('Default Shepherd')).queryByLabelText(/model|effort|personality/i)).not.toBeInTheDocument();
  });

  test('re-fetches default role profiles when revision or verifier identity changes', async () => {
    let profileFetchCount = 0;
    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/default-role-profiles')) {
        profileFetchCount += 1;
        return json(
          profileFetchCount === 1
            ? { success: true, profiles: {} }
            : {
                success: true,
                profiles: {
                  verifier: {
                    role: 'verifier',
                    serviceId: 'svc-1',
                    descriptorVersion: 3,
                    options: {},
                    model: null,
                    effort: null,
                    personalityId: null,
                  },
                },
              },
        );
      }
      if (url.endsWith('/default-worker/candidates')) return json(workerCandidates);
      if (url.endsWith('/default-verifier/candidates') || url.endsWith('/default-shepherd/candidates')) {
        return json(baseCandidates);
      }
      return json({ success: true });
    });

    const { rerenderSection } = renderSection({
      target: 'projects',
      objectId: PROJECT,
      revision: 'rev-1',
      shepherdPrincipalId: null,
      verifierPrincipalId: PERSON,
    });
    await waitFor(() => expect(profileFetchCount).toBe(1));

    rerenderSection({ revision: 'rev-2', verifierPrincipalId: CONNECTOR_PRINCIPAL });
    expect(await within(card('Default Verifier')).findByText('Review Connector · v3')).toBeInTheDocument();
    expect(profileFetchCount).toBe(2);
  });

  test('clear sends an empty object and reverts to default copy', async () => {
    arm({ onPut: () => json({ success: true, profile: null, revision: 'rev-2' }) });
    renderSection();
    await screen.findByText('watch-model');
    fireEvent.click(screen.getByRole('button', { name: 'Clear execution options for Shepherd' }));
    await waitFor(() =>
      expect(within(card('Default Shepherd')).getByText('Using default Connector options')).toBeInTheDocument(),
    );
    expect(putCalls()[0][0]).toBe(`/api/phases/${PHASE}/default-role-profiles/shepherd`);
    expect(JSON.parse(String(putCalls()[0][1]?.body))).toEqual({});
  });

  test('a refusal is shown verbatim with its code and focuses alert on conflict', async () => {
    arm({
      onPut: () =>
        json(
          {
            success: false,
            code: 'REVISION_MISMATCH',
            error: 'The Phase changed since it was last read; reload and retry',
          },
          409,
        ),
    });
    const props = renderSection();
    await screen.findByText('watch-model');
    fireEvent.click(screen.getByRole('button', { name: 'Edit execution options for Shepherd' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save execution options for Shepherd' }));
    const alert = await within(card('Default Shepherd')).findByRole('alert');
    expect(alert).toHaveTextContent(
      'The Phase changed since it was last read; reload and retry (REVISION_MISMATCH)',
    );
    expect(props.onConflict).toHaveBeenCalled();
    await waitFor(() => expect(alert).toHaveFocus());
    expect(props.onProfileSaved).not.toHaveBeenCalled();
  });

  test('read-only users see disabled controls and perform zero writes', async () => {
    arm();
    renderSection({ canEdit: false, verifierPrincipalId: CONNECTOR_PRINCIPAL });
    await screen.findByText('watch-model');
    expect(screen.getByRole('button', { name: 'Edit execution options for Verifier' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Clear execution options for Shepherd' })).toBeDisabled();
    expect(within(card('Default Worker')).getByLabelText('Default Worker')).toBeDisabled();
    expect(within(card('Default Shepherd')).getByLabelText('Default Shepherd')).toBeDisabled();
    expect(within(card('Default Verifier')).getByLabelText('Default Verifier')).toBeDisabled();
    expect(putCalls()).toHaveLength(0);
  });

  describe('Needs adjustment on the defaults panel (OL-2c)', () => {
    const driftedVerifier = {
      success: true,
      profiles: {
        ...stored.profiles,
        verifier: { role: 'verifier', serviceId: 'svc-1', descriptorVersion: 2, model: 'old-model', effort: 'high', personalityId: null },
      },
    };
    const detail = {
      verifier: {
        blocksAutoRun: true,
        classes: ['CHOICE_WITHDRAWN'],
        serviceId: 'svc-1',
        currentVersion: 3,
        pinnedVersion: 2,
        items: [{ class: 'CHOICE_WITHDRAWN', address: 'model=old-model', legacyLabel: 'Old Model', retiredInVersion: 3, retiredAt: '2026-12-03T09:00:00Z' }],
      },
    };

    test('a reader of the Connector sees the withdrawn label under the Model field, once, and one Adjust button', async () => {
      arm({ profilesBody: { ...driftedVerifier, needsAdjustment: detail } });
      renderSection({ verifierPrincipalId: CONNECTOR_PRINCIPAL });
      const note = await within(card('Default Verifier')).findByRole('note', { name: 'Default Verifier needs adjustment' });
      expect(note).toHaveAttribute('data-drift-field', 'model');
      expect(note).toHaveTextContent('Needs adjustment: Old Model was withdrawn in v3 (3 Dec 2026). Pick a replacement.');
      expect((card('Default Verifier').textContent ?? '').match(/Needs adjustment/g)).toHaveLength(1);
      expect(within(card('Default Verifier')).getByRole('button', { name: 'Edit execution options for Verifier' })).toHaveTextContent('Adjust execution');
      expect(within(card('Default Shepherd')).queryByRole('note')).toBeNull();
    });

    test('C2: the concealed block names no label and no version', async () => {
      arm({ profilesBody: { ...driftedVerifier, needsAdjustment: { verifier: { blocksAutoRun: true, classes: ['CHOICE_WITHDRAWN'] } } } });
      renderSection({ verifierPrincipalId: CONNECTOR_PRINCIPAL });
      const note = await within(card('Default Verifier')).findByRole('note', { name: 'Default Verifier needs adjustment' });
      expect(note).toHaveTextContent('Needs adjustment: a Connector choice this role holds is no longer offered.');
      expect(note.textContent).not.toMatch(/Old Model|v\d/);
    });

    test('a defaults read without a drift block shows no note', async () => {
      arm({ profilesBody: driftedVerifier });
      renderSection({ verifierPrincipalId: CONNECTOR_PRINCIPAL });
      await within(card('Default Verifier')).findByText('old-model');
      expect(screen.queryByRole('note')).toBeNull();
      expect(within(card('Default Verifier')).getByRole('button', { name: 'Edit execution options for Verifier' })).toHaveTextContent('Edit execution');
    });
  });

  describe('Wave 19 Track A: Groups across all 3 default roles and Warrant permission picker', () => {
    const groupCandidates = {
      success: true,
      candidates: [
        ...baseCandidates.candidates,
        { id: GROUP, kind: 'group', handle: 'ops-team', displayName: 'Ops Team', parentPrincipalId: null },
      ],
    };

    test('allows selecting and saving a Group on Default Shepherd (phase) and Default Verifier (project)', async () => {
      vi.mocked(authenticatedFetch).mockImplementation(async (input, init) => {
        const url = String(input);
        if (init?.method === 'PUT') {
          const body = JSON.parse(String(init.body));
          return json({ success: true, phase: { revision: 'rev-2', defaultShepherdPrincipalId: body.principalId } });
        }
        if (url.endsWith('/default-role-profiles')) return json({ success: true, profiles: {} });
        if (url.endsWith('/candidates')) return json(groupCandidates);
        if (url.endsWith('/personalities')) return json({ success: true, personalities: [] });
        return json({ success: true });
      });

      const first = renderSection({
        target: 'phases',
        objectId: PHASE,
        projectId: PROJECT,
        workerPrincipalId: null,
        shepherdPrincipalId: null,
        verifierPrincipalId: null,
      });

      const shepTrigger = await within(card('Default Shepherd')).findByRole('button', { name: /Default Shepherd/i });
      fireEvent.click(shepTrigger);
      const opsItems = await screen.findAllByRole('treeitem', { name: /Ops Team/ });
      fireEvent.click(opsItems[0]);

      await waitFor(() => expect(putCalls()).toHaveLength(1));
      expect(putCalls()[0][0]).toBe(`/api/phases/${PHASE}/default-shepherd`);
      expect(JSON.parse(String(putCalls()[0][1]?.body))).toEqual({ principalId: GROUP });
      await waitFor(() =>
        expect(first.onShepherdSaved).toHaveBeenCalledWith({
          revision: 'rev-2',
          defaultShepherdPrincipalId: GROUP,
        }),
      );

      cleanup();
      vi.mocked(authenticatedFetch).mockClear();
      vi.mocked(authenticatedFetch).mockImplementation(async (input, init) => {
        const url = String(input);
        if (init?.method === 'PUT') {
          const body = JSON.parse(String(init.body));
          return json({ success: true, project: { revision: 'rev-2', defaultVerifierPrincipalId: body.principalId } });
        }
        if (url.endsWith('/default-role-profiles')) return json({ success: true, profiles: {} });
        if (url.endsWith('/candidates')) return json(groupCandidates);
        if (url.endsWith('/personalities')) return json({ success: true, personalities: [] });
        return json({ success: true });
      });

      const proj = renderSection({
        target: 'projects',
        objectId: PROJECT,
        projectId: PROJECT,
        workerPrincipalId: null,
        shepherdPrincipalId: null,
        verifierPrincipalId: null,
      });

      const verTrigger = await within(card('Default Verifier')).findByRole('button', { name: /Default Verifier/i });
      fireEvent.click(verTrigger);
      const verOps = await screen.findAllByRole('treeitem', { name: /Ops Team/ });
      fireEvent.click(verOps[0]);

      await waitFor(() => expect(putCalls()).toHaveLength(1));
      expect(putCalls()[0][0]).toBe(`/api/projects/${PROJECT}/default-verifier`);
      expect(JSON.parse(String(putCalls()[0][1]?.body))).toEqual({ principalId: GROUP });
      await waitFor(() =>
        expect(proj.onVerifierSaved).toHaveBeenCalledWith({
          revision: 'rev-2',
          defaultVerifierPrincipalId: GROUP,
        }),
      );
    });

    test.each([
      {
        target: 'projects' as const,
        objectId: PROJECT,
        role: 'implementer' as const,
        cardTitle: 'Default Worker',
        roleLabel: 'Default Worker',
      },
      {
        target: 'phases' as const,
        objectId: PHASE,
        role: 'shepherd' as const,
        cardTitle: 'Default Shepherd',
        roleLabel: 'Default Shepherd',
      },
      {
        target: 'projects' as const,
        objectId: PROJECT,
        role: 'verifier' as const,
        cardTitle: 'Default Verifier',
        roleLabel: 'Default Verifier',
      },
    ])(
      'selects a Warrant, persists across reload, shows upper-bound warning, and resets to Auto on $cardTitle ($target)',
      async ({ target, objectId, role, cardTitle, roleLabel }) => {
        const WARRANT_BROAD = '77777777-7777-4777-8777-777777777777';
        const WARRANT_NARROW = '88888888-8888-4888-8888-888888888888';
        let savedProfiles: Record<string, unknown> = {
          [role]: {
            role,
            serviceId: 'svc-1',
            descriptorVersion: 3,
            options: {},
            warrantId: null,
            permissionMode: 'auto',
            warrant: null,
          },
        };

        const broadWarrantSummary = {
          id: WARRANT_BROAD,
          name: 'Workspace Wide Warrant',
          status: 'active',
          expiresAt: null,
          holderHandle: 'review-bot',
          ceilingScopes: ['tasks:shepherd', 'tasks:verify', 'projects:write'],
          ceilingProfileId: null,
          ceilingRulesCount: 0,
          anchors: [{ targetType: 'project', targetId: PROJECT, title: 'Alpha' }],
        };
        const narrowWarrantSummary = {
          id: WARRANT_NARROW,
          name: 'Scoped Role Warrant',
          status: 'active',
          expiresAt: null,
          holderHandle: 'review-bot',
          ceilingScopes: role === 'implementer' ? ['tasks:write'] : role === 'shepherd' ? ['tasks:shepherd'] : ['tasks:verify'],
          ceilingProfileId: null,
          ceilingRulesCount: 1,
          anchors: [
            target === 'phases'
              ? { targetType: 'phase', targetId: PHASE, title: 'Phase 1' }
              : { targetType: 'project', targetId: PROJECT, title: 'Alpha' },
          ],
        };

        vi.mocked(authenticatedFetch).mockImplementation(async (input, init) => {
          const url = String(input);
          if (init?.method === 'PUT' && url.endsWith(`/default-role-profiles/${role}`)) {
            const body = JSON.parse(String(init.body));
            const nextWarrantId = body.warrantId ?? null;
            savedProfiles = {
              [role]: {
                role,
                serviceId: 'svc-1',
                descriptorVersion: 3,
                options: body.options ?? {},
                warrantId: nextWarrantId,
                permissionMode: nextWarrantId ? 'warrant' : 'auto',
                warrant:
                  nextWarrantId === WARRANT_BROAD
                    ? broadWarrantSummary
                    : nextWarrantId === WARRANT_NARROW
                      ? narrowWarrantSummary
                      : null,
              },
            };
            return json({ success: true, profile: savedProfiles[role] });
          }
          if (url.endsWith('/default-role-profiles')) return json({ success: true, profiles: savedProfiles });
          if (url.endsWith('/candidates')) return json(groupCandidates);
          if (url.includes('/api/warrants?')) {
            expect(url).toContain(`role=${role}`);
            if (target === 'phases') expect(url).toContain(`phaseId=${PHASE}`);
            else expect(url).toContain(`projectId=${PROJECT}`);
            return json({ success: true, warrants: [broadWarrantSummary, narrowWarrantSummary] });
          }
          if (url.endsWith('/personalities')) return json({ success: true, personalities: [] });
          return json({ success: true });
        });

        const initialProps = {
          target,
          objectId,
          projectId: PROJECT,
          workerPrincipalId: role === 'implementer' ? CONNECTOR_PRINCIPAL : null,
          shepherdPrincipalId: role === 'shepherd' ? CONNECTOR_PRINCIPAL : null,
          verifierPrincipalId: role === 'verifier' ? CONNECTOR_PRINCIPAL : null,
        };
        renderSection(initialProps);

        const roleCard = card(cardTitle);
        expect(await within(roleCard).findByText('Review Connector · v3')).toBeInTheDocument();

        fireEvent.click(within(roleCard).getByRole('radio', { name: 'Warrant' }));
        const warrantToggle = await within(roleCard).findByRole('button', { name: new RegExp(`${roleLabel} warrant`) });
        fireEvent.click(warrantToggle);

        const broadOpt = await screen.findByRole('option', { name: /Workspace Wide Warrant/ });
        fireEvent.click(broadOpt);

        await waitFor(() => expect(putCalls()).toHaveLength(1));
        expect(putCalls()[0][0]).toBe(`/api/${target}/${objectId}/default-role-profiles/${role}`);
        expect(JSON.parse(String(putCalls()[0][1]?.body))).toMatchObject({
          serviceId: 'svc-1',
          warrantId: WARRANT_BROAD,
        });

        expect(await within(roleCard).findByRole('note')).toHaveTextContent(/Upper-bound warning:/);

        // Simulate reload: unmount + remount reading persisted savedProfiles from GET default-role-profiles
        cleanup();
        renderSection(initialProps);
        const reloadedCard = card(cardTitle);
        expect(await within(reloadedCard).findByRole('radio', { name: 'Warrant' })).toBeChecked();
        expect(within(reloadedCard).getByText('Workspace Wide Warrant')).toBeInTheDocument();
        expect(within(reloadedCard).getByRole('note')).toHaveTextContent(/Upper-bound warning:/);

        // Switch back to Auto -> persists warrantId: null and clears upper-bound warning
        fireEvent.click(within(reloadedCard).getByRole('radio', { name: 'Auto' }));
        await waitFor(() => expect(putCalls().length).toBeGreaterThanOrEqual(2));
        const resetCall = putCalls()[putCalls().length - 1];
        expect(JSON.parse(String(resetCall[1]?.body))).toMatchObject({
          serviceId: 'svc-1',
          warrantId: null,
        });
        await waitFor(() => expect(within(reloadedCard).queryByRole('note')).toBeNull());
      },
    );
  });
});
