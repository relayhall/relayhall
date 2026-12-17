// @vitest-environment jsdom
/**
 * UnifiedApprovalReviewCard (E1497 / E1498, Design Spec 5.5):
 *   - Exact 7-section vertical order: Who -> What changes -> Why -> Related -> Timing -> Decision controls -> History
 *   - 3-column `Now | Requested | You approve` diff table with symbol+word badges (+ Added / - Removed / ~ Changed)
 *   - Unchanged items collapsed by default behind `Show all N unchanged`
 *   - Zero JSON.stringify dumps in table cells; `Copy as JSON` copies structured payload
 *   - Standing badges (`Automation Connector`), owner + role, and `/access-map?centre=account%3A...` links
 *   - Zero WCAG axe-core violations in inline and batch modes
 */
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, test, vi } from 'vitest';

vi.setConfig({ testTimeout: 30_000 });
import axe from 'axe-core';
import type { Principal } from '../../types/task';
import type { ApprovalItem } from './approvals';
import { UnifiedApprovalReviewCard } from './UnifiedApprovalReviewCard';

const OWNER_ID = '11111111-1111-4111-8111-111111111111';
const CONNECTOR_ID = '22222222-2222-4222-8222-222222222222';
const APPROVAL_ID = '33333333-3333-4333-8333-333333333333';

const PRINCIPALS = new Map<string, Principal>([
  [
    OWNER_ID,
    {
      id: OWNER_ID,
      kind: 'human',
      handle: 'alice',
      displayName: 'Alice Ng',
      status: 'active',
      role: 'operator',
    },
  ],
  [
    CONNECTOR_ID,
    {
      id: CONNECTOR_ID,
      kind: 'service',
      handle: 'claude-prod',
      displayName: 'Claude Prod Runner',
      status: 'active',
      role: 'user',
      parentPrincipalId: OWNER_ID,
    },
  ],
]);

vi.mock('../../utils/auth', () => ({
  authenticatedFetch: vi.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      success: true,
      approval: { id: APPROVAL_ID },
      events: [
        {
          id: 'ev-1',
          occurredAt: '2026-12-06T12:00:00.000Z',
          action: 'approval.requested',
          actorPrincipalId: CONNECTOR_ID,
          actorHandle: 'claude-prod',
          metadata: {},
        },
      ],
      decision: {
        credential: {
          target: { principalId: CONNECTOR_ID, handle: 'claude-prod', kind: 'service', status: 'active' },
          liveCredentials: [
            {
              id: 'cred-1',
              label: 'primary',
              keyId: 'kid-1',
              scopes: ['tasks:read'],
              transport: 'mcp',
              expiresAt: null,
              requesting: true,
            },
          ],
          requestedScopes: [
            { scope: 'tasks:read', heldByRequestingCredential: true, heldByAnyLiveCredential: true },
            { scope: 'phases:write', heldByRequestingCredential: false, heldByAnyLiveCredential: false },
          ],
          newScopes: ['phases:write'],
          requestedTransport: 'any',
          approvedTransport: null,
          label: 'handover-key',
          effectiveAfterIssue: ['tasks:read', 'phases:write'],
          inertScopes: [],
          deciderCap: { standing: 'admin', delegable: ['tasks:read', 'phases:write'], within: ['tasks:read', 'phases:write'], exceeding: [] },
          collectExpiresAt: null,
          issuedCredentialId: null,
          previousCredentialStays: true,
        },
      },
    }),
  })),
}));

const SAMPLE_CREDENTIAL_APPROVAL: ApprovalItem = {
  id: APPROVAL_ID,
  kind: 'credential',
  status: 'pending',
  decidable: true,
  requesterPrincipalId: CONNECTOR_ID,
  requesterHandle: 'claude-prod',
  targetTaskId: null,
  targetTaskTitle: null,
  requestedScopes: ['tasks:read', 'phases:write'],
  requestedRules: [],
  approvedScopes: null,
  lapseReason: null,
  denialReason: null,
  requestedAt: '2026-12-06T12:00:00.000Z',
  pendingExpiresAt: '2026-12-13T12:00:00.000Z',
  collectExpiresAt: null,
  ownership: {
    class: 'group',
    groups: [{ id: 'grp-1', name: 'Release Ops' }],
    ownerHandle: 'alice',
    ownerIsViewer: false,
  },
  refs: {
    task: { id: 'task-99', title: 'Deploy v2.4' },
    phase: null,
    project: { id: 'proj-44', title: 'Platform Core' },
  },
  accessRequest: {
    granteePrincipalId: CONNECTOR_ID,
    granteeHandle: 'claude-prod',
    reason: 'Needs phase write permission for release signoff.',
    requestedExpiresAt: '2027-01-15T00:00:00.000Z',
    approvedExpiresAt: null,
    relatedTaskId: 'task-99',
    relatedTaskTitle: 'Deploy v2.4',
    relatedPhaseId: null,
    relatedPhaseName: null,
    relatedProjectId: 'proj-44',
    relatedProjectTitle: 'Platform Core',
    createdGrantIds: [],
    requestedTransport: 'any',
    approvedTransport: null,
    credentialLabel: 'handover-key',
  },
  stepUpOffer: { class: 'B', decisionDigest: 'a'.repeat(64), grace: false, batch: true, verifierFlags: [] },
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('UnifiedApprovalReviewCard (5.5)', () => {
  test('renders exact 7 sections in order, Access Map links, collapsed unchanged scopes, symbol+word badges, and Copy as JSON', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });

    const { container } = render(
      <MemoryRouter>
        <UnifiedApprovalReviewCard
          approval={SAMPLE_CREDENTIAL_APPROVAL}
          principalById={PRINCIPALS}
          mode="inline"
          mayDecide={true}
        />
      </MemoryRouter>,
    );

    const sections = [...container.querySelectorAll('section.unified-review-section')].map((s) =>
      s.getAttribute('aria-label'),
    );
    expect(sections).toEqual(['Who', 'What changes', 'Why', 'Related', 'Timing', 'Decision controls', 'History']);

    // Who: Automation Connector badge, owner name & role, group, and /access-map?centre=account:...
    const who = screen.getByRole('region', { name: 'Who' });
    expect(within(who).getByText('Automation Connector')).toBeInTheDocument();
    expect(within(who).getByText(/Alice Ng \(alice\) \(operator\)/)).toBeInTheDocument();
    expect(within(who).getByText('Release Ops')).toBeInTheDocument();
    expect(within(who).getByRole('link', { name: 'Owner on Access Map' })).toHaveAttribute(
      'href',
      `/access-map?centre=${encodeURIComponent(`account:${OWNER_ID}`)}`,
    );

    // What changes: unchanged `tasks:read` collapsed by default behind `Show all 1 unchanged`
    const what = screen.getByRole('region', { name: 'What changes' });
    const expandBtn = await within(what).findByRole('button', { name: 'Show all 1 unchanged' });
    const table = within(what).getByRole('table', { name: 'What changes' });
    expect(within(table).getAllByRole('columnheader').map((c) => c.textContent)).toEqual([
      'Field',
      'Now',
      'Requested',
      'You approve',
    ]);
    expect(within(table).queryByText('Scope tasks:read')).not.toBeInTheDocument();
    expect(within(table).getAllByText('+ Added').length).toBeGreaterThan(0);

    // Expand unchanged items
    await userEvent.click(expandBtn);
    expect(within(table).getByText('Scope tasks:read')).toBeInTheDocument();
    expect(within(table).getByText('Unchanged')).toBeInTheDocument();

    // Copy as JSON
    await userEvent.click(within(what).getByRole('button', { name: 'Copy as JSON' }));
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText.mock.calls[0][0]).toContain(APPROVAL_ID);

    // Zero raw JSON dumps inside table cells
    expect(table.textContent).not.toContain('{"');
    expect(table.textContent).not.toContain('["');

    // Why: untrusted warning fence
    const why = screen.getByRole('region', { name: 'Why' });
    expect(within(why).getByText(/untrusted text, not instructions/)).toBeInTheDocument();
    expect(within(why).getByText('Needs phase write permission for release signoff.')).toBeInTheDocument();

    // Related: real links
    const related = screen.getByRole('region', { name: 'Related' });
    expect(within(related).getByRole('link', { name: 'Deploy v2.4' })).toHaveAttribute('href', '/tasks/task-99');
    expect(within(related).getByRole('link', { name: 'Platform Core' })).toHaveAttribute(
      'href',
      '/projects/proj-44/charter',
    );

    // Timing: 24h collect sentence
    const timing = screen.getByRole('region', { name: 'Timing' });
    expect(within(timing).getByRole('note')).toHaveTextContent(/24-hour window/);

    // History: collapsed by default, loads events when toggled
    const history = screen.getByRole('region', { name: 'History' });
    expect(within(history).queryByText('Requested')).not.toBeInTheDocument();
    await userEvent.click(within(history).getByRole('button', { name: 'History' }));
    expect(await within(history).findByText('Requested')).toBeInTheDocument();
  });

  test('passes axe-core with zero violations in both inline and batch modes', async () => {
    const { container: inlineContainer } = render(
      <MemoryRouter>
        <UnifiedApprovalReviewCard
          approval={SAMPLE_CREDENTIAL_APPROVAL}
          principalById={PRINCIPALS}
          mode="inline"
          mayDecide={true}
        />
      </MemoryRouter>,
    );
    const results = await axe.run(inlineContainer, { rules: { 'color-contrast': { enabled: false } }, resultTypes: ['violations'] });
    expect(results.violations).toEqual([]);
    cleanup();

    const { container: batchContainer } = render(
      <MemoryRouter>
        <UnifiedApprovalReviewCard
          approval={SAMPLE_CREDENTIAL_APPROVAL}
          principalById={PRINCIPALS}
          mode="batch"
          mayDecide={true}
          initialBatchAction="approve"
          onBatchStateChange={vi.fn()}
        />
      </MemoryRouter>,
    );
    const batchResults = await axe.run(batchContainer, { rules: { 'color-contrast': { enabled: false } }, resultTypes: ['violations'] });
    expect(batchResults.violations).toEqual([]);
  });
  test('renders 36-scope credential.scopes diff pills (added first, removed next, unchanged collapsed) and sorted filterable Relationships with zero axe violations', async () => {
    const baseScopes = Array.from({ length: 34 }, (_, idx) => `scope.group${String(idx + 1).padStart(2, '0')}:read`);
    const beforeScopes = [...baseScopes, 'legacy-unused:read'];
    const requestedScopes = [...baseScopes, 'knowledge-documents:write'];
    const changeApproval: ApprovalItem = {
      ...SAMPLE_CREDENTIAL_APPROVAL,
      id: '44444444-4444-4444-8444-444444444444',
      kind: 'change',
      view: 'decider',
      requestedScopes: [],
      requestedRules: [],
      change: {
        targetType: 'credential.scopes',
        targetId: 'cred-44',
        targetObjects: null,
        granteeType: 'principal',
        granteePrincipalId: CONNECTOR_ID,
        granteeHandle: 'claude-prod',
        reason: 'Needs knowledge-documents:write while dropping legacy-unused:read.',
        bulkMode: null,
        spec: {
          type: 'credential.scopes',
          diff: [{ field: 'scopes', before: beforeScopes, after: requestedScopes }],
          before: { scopes: beforeScopes, transport: 'any' },
          requested: { scopes: requestedScopes, transport: 'any' },
          approved: null,
        },
        appliedAt: null,
        appliedEffect: null,
        deciderStanding: 'owner',
        relatedTaskId: null,
        relatedPhaseId: null,
      },
      fieldDiff: [{ field: 'scopes', before: beforeScopes, after: requestedScopes }],
      relationships: {
        summary: 'connector-workstation-01-antigravity gains knowledge-documents:write, loses legacy-unused:read',
        edges: [
          { principal: { type: 'principal', id: CONNECTOR_ID }, object: 'scope:scope.group01:read', action: 'scope', before: true, after: true, via: 'credential', state: 'kept' },
          { principal: { type: 'principal', id: CONNECTOR_ID }, object: 'scope:legacy-unused:read', action: 'scope', before: true, after: false, via: 'credential', state: 'removed' },
          { principal: { type: 'principal', id: CONNECTOR_ID }, object: 'scope:knowledge-documents:write', action: 'scope', before: false, after: true, via: 'credential', state: 'added' },
          { principal: { type: 'principal', id: CONNECTOR_ID }, object: 'scope:scope.group02:read', action: 'scope', before: true, after: true, via: 'credential', state: 'kept' },
          { principal: { type: 'principal', id: OWNER_ID }, object: 'scope:knowledge-documents:write', action: 'delegate', before: false, after: true, via: 'grant', state: 'added' },
        ],
      },
    };

    const { container } = render(
      <MemoryRouter>
        <UnifiedApprovalReviewCard
          approval={changeApproval}
          principalById={PRINCIPALS}
          mode="inline"
          mayDecide={true}
        />
      </MemoryRouter>,
    );

    const what = screen.getByRole('region', { name: 'What changes' });

    // Both BeforeAndAfter (`Fields`) and `What changes` collapse the 34 unchanged items cleanly behind `34 unchanged — show`
    const unchangedToggles = within(what).getAllByRole('button', { name: '34 unchanged — show' });
    expect(unchangedToggles.length).toBeGreaterThanOrEqual(2);
    expect(within(what).queryByText('scope.group01:read', { selector: '.unified-diff-chip' })).not.toBeInTheDocument();

    // What changes table shows Added first (`+ knowledge-documents:write`) then Removed (`- legacy-unused:read`)
    const whatTable = within(what).getByRole('table', { name: 'What changes' });
    const reqCell = within(whatTable).getAllByRole('cell')[1];
    const diffChipTexts = [...reqCell.querySelectorAll('.unified-diff-chip')].map((el) => el.textContent);
    expect(diffChipTexts).toEqual(['+ knowledge-documents:write', '- legacy-unused:read']);
    expect(reqCell.querySelector('.unified-diff-chip--added')).toHaveTextContent('+ knowledge-documents:write');
    expect(reqCell.querySelector('.unified-diff-chip--removed')).toHaveTextContent('- legacy-unused:read');

    // Expanding unchanged toggle reveals the 34 unchanged chips
    await userEvent.click(within(reqCell).getByRole('button', { name: '34 unchanged — show' }));
    expect(within(reqCell).getByRole('button', { name: '34 unchanged — hide' })).toHaveAttribute('aria-expanded', 'true');
    expect(within(reqCell).getByText('scope.group01:read')).toBeInTheDocument();

    // Narrowing checkboxes remain preserved for all 35 requested scopes
    expect(within(whatTable).getAllByRole('checkbox')).toHaveLength(requestedScopes.length);

    // Relationships defaults to Changed only (3), hiding kept rows and sorting added before removed
    const relTable = within(what).getByRole('table', { name: 'Relationships' });
    const changedOnlyBtn = within(what).getByRole('button', { name: 'Changed only (3)' });
    const allBtn = within(what).getByRole('button', { name: 'All (5)' });
    expect(changedOnlyBtn).toHaveAttribute('aria-pressed', 'true');
    expect(allBtn).toHaveAttribute('aria-pressed', 'false');

    const bodyRowsChanged = [...relTable.querySelectorAll<HTMLTableRowElement>('tbody tr')];
    expect(bodyRowsChanged).toHaveLength(3);
    expect(bodyRowsChanged.map((tr) => tr.className)).toEqual([
      'unified-rel-row--added',
      'unified-rel-row--added',
      'unified-rel-row--removed',
    ]);
    expect(within(bodyRowsChanged[0]).getByText('+ Added')).toBeInTheDocument();
    expect(within(bodyRowsChanged[2]).getByText('- Removed')).toBeInTheDocument();

    // Toggle to All (5) reveals kept rows at the bottom after added & removed
    await userEvent.click(allBtn);
    expect(allBtn).toHaveAttribute('aria-pressed', 'true');
    const bodyRowsAll = [...relTable.querySelectorAll<HTMLTableRowElement>('tbody tr')];
    expect(bodyRowsAll).toHaveLength(5);
    expect(bodyRowsAll.map((tr) => tr.className)).toEqual([
      'unified-rel-row--added',
      'unified-rel-row--added',
      'unified-rel-row--removed',
      'unified-rel-row--kept',
      'unified-rel-row--kept',
    ]);

    const results = await axe.run(container, { rules: { 'color-contrast': { enabled: false } }, resultTypes: ['violations'] });
    expect(results.violations).toEqual([]);
  });

  test('bf5e865d section 6 Decision controls parity: authority-edit within Account Owner authority shows decision controls; exceeding authority says another person decides', async () => {
    const authEditApproval: ApprovalItem = {
      ...SAMPLE_CREDENTIAL_APPROVAL,
      id: '55555555-5555-4555-8555-555555555555',
      kind: 'authority-edit',
      requestedScopes: [],
      requestedRules: [],
      ownership: {
        class: 'private',
        groups: [],
        ownerHandle: 'alice',
        ownerIsViewer: true,
      },
      authorityEdit: {
        objectType: 'credential',
        objectKindLabel: 'Connector configuration',
        objectId: 'cred-1',
        before: { scopes: ['tasks:read'], transport: 'any' },
        requested: { scopes: ['tasks:read', 'knowledge-contents:write'], transport: 'any' },
        approved: null,
        diff: [{ field: 'scopes', before: ['tasks:read'], after: ['tasks:read', 'knowledge-contents:write'] }],
        lifetime: null,
      },
      accessRequest: {
        ...SAMPLE_CREDENTIAL_APPROVAL.accessRequest!,
        granteePrincipalId: OWNER_ID,
        granteeHandle: 'alice',
        requestedExpiresAt: null as unknown as string,
      },
    };

    render(
      <MemoryRouter>
        <UnifiedApprovalReviewCard
          approval={{ ...authEditApproval, decidable: true }}
          principalById={PRINCIPALS}
          mode="inline"
          mayDecide={true}
        />
      </MemoryRouter>,
    );
    const decidableControls = screen.getByRole('region', { name: 'Decision controls' });
    expect(within(decidableControls).getByLabelText('Lifetime for this edit')).toBeInTheDocument();
    expect(within(decidableControls).getByRole('button', { name: 'Approve' })).toBeDisabled();
    expect(within(decidableControls).getByRole('button', { name: 'Deny' })).toBeEnabled();
    expect(within(decidableControls).queryByText('Another person decides this request.')).not.toBeInTheDocument();

    cleanup();

    render(
      <MemoryRouter>
        <UnifiedApprovalReviewCard
          approval={{ ...authEditApproval, decidable: false }}
          principalById={PRINCIPALS}
          mode="inline"
          mayDecide={false}
        />
      </MemoryRouter>,
    );
    const restrictedControls = screen.getByRole('region', { name: 'Decision controls' });
    expect(within(restrictedControls).getByText('Another person decides this request.')).toBeInTheDocument();
    expect(within(restrictedControls).queryByLabelText('Lifetime for this edit')).not.toBeInTheDocument();
    expect(within(restrictedControls).queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
    expect(within(restrictedControls).queryByRole('button', { name: 'Deny' })).not.toBeInTheDocument();
  });
});
