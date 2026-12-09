// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import axe from 'axe-core';
import { BlueprintTile } from './BlueprintTile';
import type { BlueprintSummary } from '../../types/blueprint';
import type { DirectoryPrincipal } from '../principals/principalDirectory';

vi.setConfig({ testTimeout: 30_000 });

const RAW_AUTHOR_UUID = '11111111-2222-4333-8444-555555555555';
const RAW_OWNER_UUID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

function makeSummary(overrides: Partial<BlueprintSummary> = {}): BlueprintSummary {
  return {
    id: 'bp-tile-1',
    key: 'deploy-service',
    version: 3,
    name: 'Deploy Service',
    summary: 'Safe rollout workflow.',
    tags: ['deploy', 'prod'],
    status: 'published',
    authorPrincipalId: RAW_AUTHOR_UUID,
    ownerPrincipalId: RAW_OWNER_UUID,
    ownerKind: 'human',
    ownerDisplayName: null,
    parameters: [],
    references: [],
    target: { mode: 'new-project', project: { name: 'Rollout' } },
    counts: { phases: 2, tasks: 4, humanGates: 1 },
    projection: 'read',
    document: {
      schemaVersion: 'rh.blueprint/1.0',
      blueprint: { key: 'deploy-service', version: 3, name: 'Deploy Service', tags: ['deploy', 'prod'] },
      target: { mode: 'new-project', project: { name: 'Rollout' } },
      parameters: [],
      references: [],
      phases: [
        { key: 'build', name: 'Build' },
        { key: 'ship', name: 'Ship' },
      ],
      tasks: [
        { key: 't1', title: 'Compile', phase: 'build', status: 'todo', priority: 'normal' },
        { key: 't2', title: 'Test', phase: 'build', status: 'todo', priority: 'normal' },
      ],
      humanGates: [
        { key: 'g1', title: 'Approve', phase: 'ship', decisionPrompt: 'Go?', decider: 'alice', arms: [{ key: 'yes', label: 'Yes', tasks: [] }] },
      ],
      reports: [],
      dependencies: [{ task: 't2', dependsOn: 't1' }],
    },
    ...overrides,
  };
}

describe('BlueprintTile & BlueprintMapThumbnail (BP-USE §4.5, ff841b29)', () => {
  afterEach(cleanup);

  test('renders static aria-hidden map thumbnail SVG, metadata counts, and resolves ownerDisplayName', () => {
    const onSelect = vi.fn();
    const { container } = render(
      <BlueprintTile
        blueprint={makeSummary({ ownerDisplayName: 'Ada Lovelace' })}
        onSelect={onSelect}
      />,
    );

    const thumb = container.querySelector('.blueprint-tile-thumbnail');
    expect(thumb).toBeInTheDocument();
    expect(thumb).toHaveAttribute('aria-hidden', 'true');
    expect(thumb?.querySelector('svg')).toBeInTheDocument();
    expect(thumb?.querySelectorAll('button, select, a, input')).toHaveLength(0);

    expect(screen.getByText('Version 3 · published')).toBeInTheDocument();
    expect(screen.getByText('2 phases · 4 tasks · 1 gates')).toBeInTheDocument();
    expect(screen.getByText('Owner: Ada Lovelace')).toBeInTheDocument();
    expect(container.textContent).not.toContain(RAW_AUTHOR_UUID);
    expect(container.textContent).not.toContain(RAW_OWNER_UUID);

    fireEvent.click(screen.getByRole('button', { name: 'Describe Deploy Service' }));
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  test('resolves owner from loaded principals when ownerDisplayName is absent, formats groups, and never leaks raw UUIDs', () => {
    const principals: DirectoryPrincipal[] = [
      { id: RAW_OWNER_UUID, kind: 'human', handle: 'grace', displayName: 'Grace Hopper', status: 'active' },
      { id: RAW_AUTHOR_UUID, kind: 'human', handle: 'linus', displayName: 'Linus Torvalds', status: 'active' },
    ];

    const { rerender, container } = render(
      <BlueprintTile
        blueprint={makeSummary({ ownerDisplayName: null })}
        principals={principals}
        onSelect={vi.fn()}
      />,
    );
    expect(screen.getByText('Owner: Linus Torvalds')).toBeInTheDocument();

    // Falls back to ownerPrincipalId when authorPrincipalId is absent
    rerender(
      <BlueprintTile
        blueprint={makeSummary({ ownerDisplayName: null, authorPrincipalId: undefined, ownerPrincipalId: RAW_OWNER_UUID })}
        principals={principals}
        onSelect={vi.fn()}
      />,
    );
    expect(screen.getByText('Owner: Grace Hopper')).toBeInTheDocument();
    expect(container.textContent).not.toContain(RAW_OWNER_UUID);

    // Group ownerDisplayName includes (Group)
    rerender(
      <BlueprintTile
        blueprint={makeSummary({ ownerDisplayName: 'Platform Team', ownerKind: 'group' })}
        onSelect={vi.fn()}
      />,
    );
    expect(screen.getByText('Owner: Platform Team (Group)')).toBeInTheDocument();

    // Missing or UUID-shaped ownerDisplayName never leaks raw UUID
    rerender(
      <BlueprintTile
        blueprint={makeSummary({ ownerDisplayName: RAW_OWNER_UUID, ownerPrincipalId: RAW_OWNER_UUID, authorPrincipalId: RAW_AUTHOR_UUID })}
        principals={[]}
        onSelect={vi.fn()}
      />,
    );
    expect(screen.getByText('Owner: Owner undisclosed')).toBeInTheDocument();
    expect(container.textContent).not.toContain(RAW_OWNER_UUID);
    expect(container.textContent).not.toContain(RAW_AUTHOR_UUID);
  });

  test('passes axe-core accessibility check', async () => {
    const { container } = render(
      <BlueprintTile
        blueprint={makeSummary({ ownerDisplayName: 'Ada Lovelace' })}
        onSelect={vi.fn()}
      />,
    );
    const axeConfig = { rules: { 'color-contrast': { enabled: false }, region: { enabled: false } } };
    expect((await axe.run(container, axeConfig)).violations).toEqual([]);
  });
});