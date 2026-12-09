// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import axe from 'axe-core';
import { BlueprintOwnerPanel } from './BlueprintOwnerPanel';
import { BlueprintLedger } from './BlueprintLedger';
import type { BlueprintDetail, BlueprintLedgerRow } from '../../types/blueprint';
import type { DirectoryPrincipal } from '../principals/principalDirectory';

vi.setConfig({ testTimeout: 30_000 });

const OWNER_UUID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const ACTOR_UUID = '11111111-2222-4333-8444-555555555555';
const UNKNOWN_UUID = '99999999-8888-4777-8666-555555555555';

const state = vi.hoisted(() => ({
  principals: [] as DirectoryPrincipal[],
  ledgerRows: [] as BlueprintLedgerRow[],
}));

vi.mock('../../hooks/usePrincipals', () => ({
  useMyPrincipal: () => ({ me: { id: OWNER_UUID }, scopes: ['blueprints:read'] }),
  usePrincipals: () => ({
    principals: state.principals,
    byId: new Map(),
    byHandle: new Map(),
    loading: false,
    unavailable: false,
    failed: false,
    reload: async () => {},
  }),
}));

vi.mock('../../utils/auth', () => ({
  authenticatedFetch: vi.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => ({ success: true, instantiations: state.ledgerRows }),
  })),
}));

function makeDetail(overrides: Partial<BlueprintDetail> = {}): BlueprintDetail {
  return {
    id: 'bp-1',
    key: 'bp-one',
    version: 1,
    name: 'Blueprint One',
    summary: 'Summary',
    tags: [],
    status: 'published',
    contentSha256: 'c-sha',
    identitySha256: 'i-sha',
    availableActions: ['read'],
    authorPrincipalId: ACTOR_UUID,
    ownerPrincipalId: OWNER_UUID,
    ownerKind: 'human',
    ownerDisplayName: null,
    parameters: [],
    references: [],
    target: { mode: 'new-project', project: 'Demo' },
    counts: { phases: 1, tasks: 1, humanGates: 0 },
    projection: 'read',
    document: {
      schemaVersion: 'rh.blueprint/1.0',
      blueprint: { key: 'bp-one', version: 1, name: 'Blueprint One', tags: [] },
      target: { mode: 'new-project', project: 'Demo' },
      parameters: [],
      references: [],
      phases: [],
      tasks: [],
      humanGates: [],
      reports: [],
      dependencies: [],
    },
    ...overrides,
  };
}

describe('ff841b29 BlueprintOwnerPanel & BlueprintLedger principal display', () => {
  beforeEach(() => {
    state.principals = [
      { id: OWNER_UUID, kind: 'human', handle: 'ada', displayName: 'Ada Lovelace', status: 'active' },
      { id: ACTOR_UUID, kind: 'human', handle: 'grace', displayName: 'Grace Hopper', status: 'active' },
    ];
    state.ledgerRows = [
      {
        id: 'inst-1',
        blueprint_key: 'bp-one',
        blueprint_version: 1,
        root_project_id: 'proj-1',
        actor_principal_id: ACTOR_UUID,
        created_at: '2026-12-01T10:00:00Z',
        parameter_projection: {},
        reference_outcomes: [],
        response_snapshot: { instantiationId: 'inst-1', projectId: 'proj-1', phases: {}, tasks: {}, reports: {}, blueprint: { key: 'bp-one', version: 1 }, warnings: [] },
      },
    ];
  });

  afterEach(cleanup);

  test('BlueprintOwnerPanel resolves friendly owner name from directory without opening transfer form and never leaks raw UUID', async () => {
    const { container, rerender } = render(
      <MemoryRouter>
        <BlueprintOwnerPanel blueprint={makeDetail({ ownerDisplayName: null, ownerPrincipalId: OWNER_UUID })} onChanged={vi.fn()} />
      </MemoryRouter>,
    );
    expect(screen.getByText('Ada Lovelace')).toBeInTheDocument();
    expect(container.textContent).not.toContain(OWNER_UUID);

    rerender(
      <MemoryRouter>
        <BlueprintOwnerPanel blueprint={makeDetail({ ownerDisplayName: UNKNOWN_UUID, ownerPrincipalId: UNKNOWN_UUID })} onChanged={vi.fn()} />
      </MemoryRouter>,
    );
    expect(screen.getByText('Owner undisclosed')).toBeInTheDocument();
    expect(container.textContent).not.toContain(UNKNOWN_UUID);

    const axeResults = await axe.run(container, { rules: { 'color-contrast': { enabled: false }, region: { enabled: false } } });
    expect(axeResults.violations).toEqual([]);
  });

  test('BlueprintLedger resolves actor principal UUID via directory and suppresses unresolved raw UUIDs', async () => {
    const { container } = render(
      <MemoryRouter>
        <BlueprintLedger blueprintId="bp-1" />
      </MemoryRouter>,
    );
    expect(await screen.findByText('Actor: Grace Hopper')).toBeInTheDocument();
    expect(container.textContent).not.toContain(ACTOR_UUID);

    cleanup();
    state.ledgerRows = [{ ...state.ledgerRows[0], actor_principal_id: UNKNOWN_UUID }];
    const hidden = render(
      <MemoryRouter>
        <BlueprintLedger blueprintId="bp-1" />
      </MemoryRouter>,
    );
    expect(await screen.findByText('Actor: Principal undisclosed')).toBeInTheDocument();
    expect(hidden.container.textContent).not.toContain(UNKNOWN_UUID);
  });
});
