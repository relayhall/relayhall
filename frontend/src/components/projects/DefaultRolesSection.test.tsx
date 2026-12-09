// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { authenticatedFetch } from '../../utils/auth';
import { DefaultRolesSection } from './DefaultRolesSection';

vi.mock('../../utils/auth', () => ({ authenticatedFetch: vi.fn() }));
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
    ],
    loading: false,
    error: null,
  }),
  useConnectorDescriptor: () => ({
    descriptor: { version: 3, retired: false, options: [] },
    loading: false,
    error: null,
  }),
}));

const PROJECT = '11111111-1111-4111-8111-111111111111';
const PHASE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PERSON = '22222222-2222-4222-8222-222222222222';
const CONNECTOR_PRINCIPAL = '33333333-3333-4333-8333-333333333333';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

const stored = {
  success: true,
  profiles: {
    shepherd: {
      role: 'shepherd',
      serviceId: null,
      model: 'watch-model',
      effort: 'low',
      personalityId: null,
    },
  },
};

const candidates = {
  success: true,
  candidates: [
    { id: PERSON, kind: 'human', handle: 'ada', displayName: 'Ada', parentPrincipalId: null },
    {
      id: CONNECTOR_PRINCIPAL,
      kind: 'service',
      handle: 'review-bot',
      displayName: 'Review Bot',
      parentPrincipalId: null,
    },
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
    if (url.endsWith('/default-verifier/candidates') || url.endsWith('/default-shepherd/candidates')) {
      return json(candidates);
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
    shepherdPrincipalId: null,
    verifierPrincipalId: null,
    canEdit: true,
    onShepherdSaved: vi.fn(),
    onVerifierSaved: vi.fn(),
    onProfileSaved: vi.fn(),
    onConflict: vi.fn(),
    onMessage: vi.fn(),
    ...overrides,
  };
  const view = render(<DefaultRolesSection {...props} />);
  return { ...props, rerenderSection: (next: Partial<Parameters<typeof DefaultRolesSection>[0]>) => view.rerender(<DefaultRolesSection {...props} {...next} />) };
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
  test('renders both role cards with identity pickers and calm default copy', async () => {
    arm();
    renderSection();
    expect(screen.getByRole('heading', { name: 'Default Roles & Execution' })).toBeInTheDocument();
    expect(await within(card('Default Shepherd')).findByText('watch-model')).toBeInTheDocument();
    expect(within(card('Default Verifier')).getByText('Using default execution options')).toBeInTheDocument();
    expect(within(card('Default Shepherd')).getByLabelText('Default Shepherd')).toHaveTextContent('Inherit from Project (Alpha)');
    expect(within(card('Default Verifier')).getByLabelText('Default Verifier')).toHaveTextContent('Inherit from Project (Alpha)');
  });

  test('binds Connector automatically for a Connector Verifier without a redundant Connector dropdown', async () => {
    arm({
      profilesBody: { success: true, profiles: {} },
      onPut: () =>
        json({
          success: true,
          profile: {
            role: 'verifier',
            serviceId: 'svc-1',
            descriptorVersion: 3,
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
      verifierPrincipalId: CONNECTOR_PRINCIPAL,
    });
    await waitFor(() =>
      expect(within(card('Default Verifier')).getByLabelText('Default Verifier')).toHaveTextContent('Review Bot (Connector)'),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Edit execution options for Verifier' }));
    expect(screen.queryByLabelText('Verifier Connector')).not.toBeInTheDocument();
    expect(within(card('Default Verifier')).getByText('Using Connector: Review Connector')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Verifier effort'), { target: { value: 'high' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save execution options for Verifier' }));
    await waitFor(() => expect(props.onProfileSaved).toHaveBeenCalledWith({ revision: 'rev-2' }));
    const [url, init] = putCalls()[0];
    expect(url).toBe(`/api/projects/${PROJECT}/default-role-profiles/verifier`);
    expect((init?.headers as Record<string, string>)['If-Match']).toBe('rev-1');
    expect(JSON.parse(String(init?.body))).toEqual({
      serviceId: 'svc-1',
      descriptorVersion: 3,
      options: {},
      unitRef: null,
      model: null,
      effort: 'high',
      personalityId: null,
    });
    expect(await within(card('Default Verifier')).findByText('Review Connector · v3')).toBeInTheDocument();
  });

  test('hides Connector picker and sends serviceId: null when Verifier is a person', async () => {
    arm({
      profilesBody: { success: true, profiles: {} },
      onPut: () =>
        json({
          success: true,
          profile: { role: 'verifier', serviceId: null, model: 'judge-model', effort: 'medium', personalityId: null },
          revision: 'rev-2',
        }),
    });
    const props = renderSection({
      target: 'projects',
      objectId: PROJECT,
      verifierPrincipalId: PERSON,
    });
    await waitFor(() =>
      expect(within(card('Default Verifier')).getByLabelText('Default Verifier')).toHaveTextContent('Ada'),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Edit execution options for Verifier' }));
    expect(screen.queryByLabelText('Verifier Connector')).not.toBeInTheDocument();
    expect(
      within(card('Default Verifier')).getByText('Select a Connector as Default Verifier above to set Connector options.'),
    ).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Verifier model'), { target: { value: 'judge-model' } });
    fireEvent.change(screen.getByLabelText('Verifier effort'), { target: { value: 'medium' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save execution options for Verifier' }));
    await waitFor(() => expect(props.onProfileSaved).toHaveBeenCalledWith({ revision: 'rev-2' }));
    expect(JSON.parse(String(putCalls()[0][1]?.body))).toEqual({
      serviceId: null,
      model: 'judge-model',
      effort: 'medium',
      personalityId: null,
    });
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
                    model: null,
                    effort: null,
                    personalityId: null,
                  },
                },
              },
        );
      }
      if (url.endsWith('/default-verifier/candidates') || url.endsWith('/default-shepherd/candidates')) {
        return json(candidates);
      }
      return json({ success: true });
    });

    const { rerenderSection } = renderSection({
      target: 'projects',
      objectId: PROJECT,
      revision: 'rev-1',
      verifierPrincipalId: PERSON,
    });
    expect(await within(card('Default Verifier')).findByText('Using default execution options')).toBeInTheDocument();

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
      expect(within(card('Default Shepherd')).getByText('Using default execution options')).toBeInTheDocument(),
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
    renderSection({ canEdit: false });
    await screen.findByText('watch-model');
    expect(screen.getByRole('button', { name: 'Edit execution options for Verifier' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Clear execution options for Shepherd' })).toBeDisabled();
    expect(within(card('Default Shepherd')).getByLabelText('Default Shepherd')).toBeDisabled();
    expect(within(card('Default Verifier')).getByLabelText('Default Verifier')).toBeDisabled();
    expect(putCalls()).toHaveLength(0);
  });

  // Card e8abb985 OL-2c (design §4.4, C2): the defaults read answers a
  // per-role drift block; the panel puts each line under its field and says
  // "Needs adjustment" once, and a reader without read on the Connector gets
  // only that the default needs adjustment.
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
      renderSection();
      const note = await within(card('Default Verifier')).findByRole('note', { name: 'Default Verifier needs adjustment' });
      expect(note).toHaveAttribute('data-drift-field', 'model');
      expect(note).toHaveTextContent('Needs adjustment: Old Model was withdrawn in v3 (3 Dec 2026). Pick a replacement.');
      expect((card('Default Verifier').textContent ?? '').match(/Needs adjustment/g)).toHaveLength(1);
      expect(within(card('Default Verifier')).getByRole('button', { name: 'Edit execution options for Verifier' })).toHaveTextContent('Adjust execution options');
      expect(within(card('Default Shepherd')).queryByRole('note')).toBeNull();
    });

    test('C2: the concealed block names no label and no version', async () => {
      arm({ profilesBody: { ...driftedVerifier, needsAdjustment: { verifier: { blocksAutoRun: true, classes: ['CHOICE_WITHDRAWN'] } } } });
      renderSection();
      const note = await within(card('Default Verifier')).findByRole('note', { name: 'Default Verifier needs adjustment' });
      expect(note).toHaveTextContent('Needs adjustment: a Connector choice this role holds is no longer offered.');
      expect(note.textContent).not.toMatch(/Old Model|v\d/);
    });

    test('a defaults read without a drift block shows no note', async () => {
      arm({ profilesBody: driftedVerifier });
      renderSection();
      await within(card('Default Verifier')).findByText('old-model');
      expect(screen.queryByRole('note')).toBeNull();
      expect(within(card('Default Verifier')).getByRole('button', { name: 'Edit execution options for Verifier' })).toHaveTextContent('Edit execution options');
    });
  });
});
