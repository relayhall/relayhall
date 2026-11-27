// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import axe from 'axe-core';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
afterEach(() => cleanup());

vi.setConfig({ testTimeout: 30_000 });
import { authenticatedFetch } from '../../utils/auth';
import { ShareDialog } from './ShareDialog';

vi.mock('../../utils/auth', () => ({ authenticatedFetch: vi.fn() }));

const OBJ_ID = '11111111-1111-4111-8111-111111111111';
const OWNER_ID = '22222222-2222-4222-8222-222222222222';
const ALICE_ID = '33333333-3333-4333-8333-333333333333';
const GRP_ID = '44444444-4444-4444-8444-444444444444';

function jsonRes(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status });
}

describe('ShareDialog & Unified Sharing UX', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('renders directory-Group S8 warning, debounced preview diff, owner legacy grant adoption, "Why?" toggle, and passes axe', async () => {
    const user = userEvent.setup();
    vi.mocked(authenticatedFetch).mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.includes(`/object-access/project/${OBJ_ID}`) && method === 'GET') {
        return jsonRes({
          success: true,
          object: { type: 'project', id: OBJ_ID, title: 'Job Hunter', status: 'active', restrictedAccess: false, phaseRestrictedAccess: false, projectId: OBJ_ID, projectName: 'Job Hunter', phaseId: null },
          owner: { id: OWNER_ID, handle: 'owner', displayName: 'Project Owner', kind: 'human' },
          viewer: { effectiveTier: 'owner', delegableRoles: ['admin', 'manager', 'user'], maxExpiryAt: null, maxExpiryByRole: {}, accountRoleCeiling: 'standard', canManage: true, canTransferOwner: true, mySources: [] },
          roleGrants: [{ id: '55555555-5555-4555-8555-555555555555', subjectType: 'account', subjectId: ALICE_ID, subjectLabel: 'Alice', subjectHandle: 'alice', subjectStatus: 'active', accountRoleCeiling: 'standard', role: 'manager', expiresAt: null, grantedByPrincipalId: OWNER_ID, grantedByLabel: 'Project Owner', createdAt: '2026-11-18T00:00:00Z', updatedAt: '2026-11-18T00:00:00Z', editableByViewer: true }],
          legacyVerbGrants: [{ id: '66666666-6666-4666-8666-666666666666', granteeType: 'principal', granteeId: ALICE_ID, granteeLabel: 'Alice', verb: 'read', expiresAt: null, suggestedRole: 'user', adoptableByOwner: true }],
          inheritedSummary: null,
          effectivePeople: [{ principalId: ALICE_ID, handle: 'alice', displayName: 'Alice', accountRoleCeiling: 'standard', effectiveRole: 'manager', effectiveTier: 'manager', directActions: ['read', 'write'], knowledgeOperation: 'write', paths: [{ basis: 'object-role', label: 'Direct project share (manager)' }] }],
          truncatedMemberCount: 0,
        });
      }
      if (url.includes('/object-access/shareable-targets')) {
        return jsonRes({
          success: true,
          groups: [{ id: GRP_ID, name: 'siblings', activeMemberCount: 2, hasDirectoryMembers: true }],
          people: [{ id: ALICE_ID, handle: 'alice', displayName: 'Alice', accountRoleCeiling: 'standard' }],
        });
      }
      if (url.endsWith('/preview') && method === 'POST') {
        return jsonRes({
          success: true,
          requiresStepUp: false,
          changes: [{ accountId: ALICE_ID, handle: 'alice', displayName: 'Alice', beforeTier: 'manager', afterTier: 'manager', beforeActions: ['read', 'write'], afterActions: ['read', 'write'], outcome: 'gained', survivingPaths: ['Group siblings'], afterKnowledge: 'read' }],
          truncatedMemberCount: 0,
        });
      }
      if (url.endsWith('/grants') && method === 'POST') {
        return jsonRes({
          success: true,
          grants: [],
          changes: [{ accountId: ALICE_ID, handle: 'alice', displayName: 'Alice', beforeTier: 'none', afterTier: 'user', beforeActions: [], afterActions: ['read'], outcome: 'gained', survivingPaths: [], afterKnowledge: 'read' }],
          truncatedMemberCount: 0,
          removedRowsCount: 0,
        });
      }
      return jsonRes({ success: true });
    });

    const { container } = render(
      <MemoryRouter>
        <ShareDialog objectType="project" objectId={OBJ_ID} objectTitle="Job Hunter" embedded />
      </MemoryRouter>,
    );

    expect(await screen.findByRole('button', { name: 'Adopt into User' })).toBeInTheDocument();
    expect(screen.getAllByText('Alice').length).toBeGreaterThan(0);

    // Select directory Group -> shows S8 warning + live preview + saves cleanly
    await user.click(screen.getByRole('button', { name: /Add people and groups/i }));
    const listbox = await screen.findByRole('listbox');
    await user.click(within(listbox).getByRole('option', { name: /siblings/i }));
    await user.keyboard('{Escape}');

    expect(await screen.findByText(/Directory-synced Group selected/i)).toBeInTheDocument();
    expect(await screen.findByText(/Preview of access changes/i)).toBeInTheDocument();

    // Toggle "Why?" attribution panel
    const whyBtn = screen.getByRole('button', { name: /Alice.*Why\?/i });
    await user.click(whyBtn);
    expect(screen.getByText('Direct project share (manager)')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Save shares' }));
    expect(await screen.findByText(/Updated sharing on Job Hunter/i)).toBeInTheDocument();

    const a11y = await axe.run(container, { rules: { 'color-contrast': { enabled: false } }, resultTypes: ['violations'] });
    expect(a11y.violations).toEqual([]);
  });

  test('B5 & N4: non-manager Task reader sees redacted parent Project and own mySources only', async () => {
    vi.mocked(authenticatedFetch).mockResolvedValueOnce(jsonRes({
      success: true,
      object: { type: 'task', id: OBJ_ID, title: 'Secret Task', status: 'todo', restrictedAccess: true, phaseRestrictedAccess: false, projectId: null, projectName: null, phaseId: null },
      owner: null,
      viewer: { effectiveTier: 'user', delegableRoles: [], maxExpiryAt: null, maxExpiryByRole: {}, accountRoleCeiling: 'standard', canManage: false, canTransferOwner: false, mySources: [{ kind: 'object-role', label: 'Direct task share (user)' }] },
      roleGrants: [],
      legacyVerbGrants: [],
      inheritedSummary: { parentProjectRedacted: true, restrictedAccess: true, note: 'Restricted to direct access on this item and Project owners' },
      effectivePeople: [],
      truncatedMemberCount: 0,
    }));

    render(
      <MemoryRouter>
        <ShareDialog objectType="task" objectId={OBJ_ID} objectTitle="Secret Task" embedded />
      </MemoryRouter>,
    );

    expect(await screen.findByText(/Why you have access \(user\)/i)).toBeInTheDocument();
    expect(screen.getByText('Direct task share (user)')).toBeInTheDocument();
    expect(screen.getByText(/details redacted/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Save shares/i })).toBeNull();
  });
});
