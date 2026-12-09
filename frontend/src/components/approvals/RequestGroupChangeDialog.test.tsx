// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GROUP_CHANGE_ACTS, RequestGroupChangeButton, groupChangeBody } from './RequestGroupChangeDialog';
import { changeTargetLabel } from './ChangeRequestDetail';
import { chooseIdentityValue } from '../principals/identityPickerTestUtils';

vi.setConfig({ testTimeout: 30_000 });

const GROUP = '11111111-1111-4111-8111-111111111111';
const ACCOUNT = '22222222-2222-4222-8222-222222222222';
const PROFILE = '33333333-3333-4333-8333-333333333333';

const fetchMock = vi.fn();
vi.mock('../../utils/auth', () => ({ authenticatedFetch: (...args: unknown[]) => fetchMock(...args) }));

const json = (status: number, body: unknown) => ({ status, ok: status < 400, json: async () => body });

function renderEntry(groupId = GROUP) {
  return render(<MemoryRouter><RequestGroupChangeButton groupId={groupId} groupName="Crew" accounts={[{ id: ACCOUNT, handle: 'someone' }]} /></MemoryRouter>);
}

describe('the Group-plane change request (design section 9.4, T3 S7)', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockImplementation(async (_url: string, init?: { method?: string }) => (init?.method === 'POST'
      ? json(202, { approval: { id: 'abcdef12-0000-4000-8000-000000000000' } })
      : json(200, { requestable: [], refused: [] })));
  });
  afterEach(() => { cleanup(); });

  it('every act names a type the server builds, and each type is shown in words', () => {
    const types = new Set(Object.values(GROUP_CHANGE_ACTS).map((act) => act.targetType));
    expect([...types].sort()).toEqual(['group.lifecycle', 'group.member', 'group.ownership_status', 'group.steward', 'profile.assignment']);
    for (const type of types) expect(changeTargetLabel(type)).not.toBe(type);
  });

  it('each act files exactly the ratified shape, and an incomplete form files nothing', () => {
    const values = { groupId: GROUP, accountId: ACCOUNT, name: 'New name', profileId: PROFILE, expiryDate: '' };
    expect(groupChangeBody('member-add', values)).toEqual({ kind: 'change', targetType: 'group.member', targetId: GROUP, change: { action: 'add', accountPrincipalId: ACCOUNT } });
    expect(groupChangeBody('manager-appoint', values)).toEqual({ kind: 'change', targetType: 'group.steward', targetId: GROUP, change: { action: 'appoint', role: 'manager', accountPrincipalId: ACCOUNT } });
    expect(groupChangeBody('manager-remove', values)).toEqual({ kind: 'change', targetType: 'group.steward', targetId: GROUP, change: { action: 'remove', accountPrincipalId: ACCOUNT } });
    expect(groupChangeBody('rename', values)).toEqual({ kind: 'change', targetType: 'group.lifecycle', targetId: GROUP, change: { action: 'rename', name: 'New name' } });
    expect(groupChangeBody('create', { ...values, groupId: '' })).toEqual({ kind: 'change', targetType: 'group.lifecycle', change: { action: 'create', name: 'New name' } });
    expect(groupChangeBody('disable', values)).toEqual({ kind: 'change', targetType: 'group.ownership_status', targetId: GROUP, change: { enabled: false } });
    expect(groupChangeBody('profile-assign', values)).toEqual({ kind: 'change', targetType: 'profile.assignment', targetId: PROFILE, granteePrincipalId: GROUP, granteeType: 'group', change: { action: 'assign' } });
    expect(groupChangeBody('member-add', { ...values, accountId: '' })).toBeNull();
    expect(groupChangeBody('rename', { ...values, name: ' ' })).toBeNull();
    expect(groupChangeBody('profile-assign', { ...values, profileId: 'nope' })).toBeNull();
    expect(groupChangeBody('member-remove', { ...values, expiryDate: '2030-01-01' })).not.toHaveProperty('change.expiresAt');
  });

  it('files on the session door with its reason, says the directory never removes a local row, and passes axe populated', async () => {
    const user = userEvent.setup();
    renderEntry();
    await user.click(screen.getByRole('button', { name: 'Request a change' }));
    const dialog = screen.getByRole('dialog', { name: 'Request a change' });
    expect(dialog.textContent).toContain('the directory never removes it');
    expect(screen.getByRole('button', { name: 'File the request' })).toBeDisabled();
    chooseIdentityValue(screen.getByLabelText('Account'), ACCOUNT);
    await user.type(screen.getByLabelText(/^Reason/), 'The crew needs this person on the rota.');
    const results = await axe.run(dialog, { rules: { 'color-contrast': { enabled: false } } });
    expect(results.violations).toEqual([]);
    await user.click(screen.getByRole('button', { name: 'File the request' }));
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('abcdef12'));
    const post = fetchMock.mock.calls.find((entry) => entry[1]?.method === 'POST');
    expect(post?.[0]).toContain('/approvals/requests');
    expect(JSON.parse(post?.[1].body)).toEqual({
      kind: 'change', targetType: 'group.member', targetId: GROUP, change: { action: 'add', accountPrincipalId: ACCOUNT },
      reason: 'The crew needs this person on the rota.',
    });
  });

  it('names what the board would refuse before anything is filed, and a refusal by its code', async () => {
    fetchMock.mockImplementation(async (_url: string, init?: { method?: string }) => (init?.method === 'POST'
      ? json(403, { code: 'REQUEST_STANDING_NONE', message: 'No standing.' })
      : json(200, { requestable: [], refused: [{ targetType: 'group.member', code: 'REQUEST_STANDING_NONE' }] })));
    const user = userEvent.setup();
    renderEntry();
    await user.click(screen.getByRole('button', { name: 'Request a change' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('REQUEST_STANDING_NONE'));
    chooseIdentityValue(screen.getByLabelText('Account'), ACCOUNT);
    await user.type(screen.getByLabelText(/^Reason/), 'The crew needs this person on the rota.');
    await user.click(screen.getByRole('button', { name: 'File the request' }));
    await waitFor(() => expect(screen.getAllByRole('alert').some((node) => node.textContent?.includes('No standing.'))).toBe(true));
  });

  it('with no Group chosen, only a new Group may be asked for', async () => {
    const user = userEvent.setup();
    renderEntry('');
    await user.click(screen.getByRole('button', { name: 'Request a change' }));
    const options = Array.from((screen.getByLabelText(/^What to request/) as HTMLSelectElement).options).map((option) => option.value);
    expect(options).toEqual(['create']);
  });
});
