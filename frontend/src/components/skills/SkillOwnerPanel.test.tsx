// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { SkillOwnerPanel } from './SkillOwnerPanel';
import type { Skill } from '../../types/skill';

vi.setConfig({ testTimeout: 30_000 });

const mocks = vi.hoisted(() => ({
  authenticatedFetch: vi.fn(),
  usePrincipals: vi.fn(),
}));

vi.mock('../../utils/auth', () => ({ authenticatedFetch: mocks.authenticatedFetch }));
vi.mock('../../hooks/usePrincipals', () => ({
  usePrincipals: () => mocks.usePrincipals(),
}));

const ALICE_ID = '11111111-1111-4111-8111-111111111111';
const BOB_ID = '22222222-2222-4222-8222-222222222222';
const SKILL_ID = '44444444-4444-4444-8444-444444444444';

function makeSkill(over: Partial<Skill> = {}): Skill {
  return {
    id: SKILL_ID,
    name: 'deploy-helper',
    owner_principal_id: ALICE_ID,
    revision: 'rev-1',
    ...over,
  } as Skill;
}

describe('SkillOwnerPanel (F2 c07f9402 Ownership UX)', () => {
  beforeEach(() => {
    mocks.usePrincipals.mockReturnValue({
      principals: [
        { id: ALICE_ID, kind: 'human', handle: 'alice', displayName: 'Alice Owner', status: 'active', parentPrincipalId: null },
        { id: BOB_ID, kind: 'human', handle: 'bob', displayName: 'Bob Maintainer', status: 'active', parentPrincipalId: null },
      ],
    });

    mocks.authenticatedFetch.mockReset();
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  test('renders friendly current owner without leaking raw UUID and submits owner change via IdentityPicker', async () => {
    const onSaved = vi.fn();
    mocks.authenticatedFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ success: true }),
    });

    const user = userEvent.setup();
    const { container } = render(<SkillOwnerPanel skill={makeSkill()} onSaved={onSaved} />);

    expect(screen.getByText('Current owner:')).toBeInTheDocument();
    expect(screen.getAllByText('Alice Owner').length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByText(ALICE_ID)).not.toBeInTheDocument();

    const results = await axe.run(container, { rules: { 'color-contrast': { enabled: false } } });
    expect(results.violations).toEqual([]);

    await user.click(screen.getByRole('button', { name: /New owner/ }));
    await user.click(await screen.findByRole('treeitem', { name: /Bob Maintainer/ }));
    await user.type(screen.getByLabelText('Reason'), 'Rotate skill ownership');
    await user.click(screen.getByRole('button', { name: 'Change owner' }));

    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(mocks.authenticatedFetch).toHaveBeenCalledWith(
      `/api/skills/${SKILL_ID}/owner`,
      expect.objectContaining({
        method: 'PUT',
        headers: expect.objectContaining({ 'If-Match': 'rev-1' }),
      }),
    );
  });
});
