// @vitest-environment jsdom
/**
 * The batch review page shows a Connector's CREDENTIAL request in full
 * (owner ruling E1425; cards aa3f2a58, 86bdd138; design v0.2 Change 1 and
 * Verifier condition C3). Every field the board's decision digest binds
 * (`decisionDigestOfRow`, backend `utils/stepUpGrace.ts`) is either shown on
 * the page, checked here one field per test, or named below with the reason it
 * is not a field she reviews. The list of digest fields is READ from the
 * backend source, so a field added to the digest is red here until it is
 * classified. One more line is pinned: approving starts the 24-hour collect
 * window.
 */
import '@testing-library/jest-dom/vitest';
import fs from 'fs';
import path from 'path';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest';

vi.setConfig({ testTimeout: 30_000 });

let hubItems: unknown[] = [];
vi.mock('../utils/auth', () => ({
  authenticatedFetch: vi.fn(async (url: string) => {
    const reply = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body });
    if (/\/approvals(\?|$)/.test(url)) return reply(200, { success: true, approvals: hubItems, viewer: { isRoot: true, isAdministrator: true } });
    return reply(200, { success: true });
  }),
  auth: { getToken: () => 't', clearToken: () => {} },
}));

import { ApprovalsBatchReviewPage } from './ApprovalsBatchReviewPage';
import { approvalKindLabel } from '../components/approvals/approvals';
import { formatDateTime } from '../utils/dateFormat';

const ID = '0000000c-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SCOPES = ['tasks:read', 'phases:write', 'reports:read'];
const REQUESTED_EXPIRY = '2027-01-04T09:30:00.000Z';
const PENDING_EXPIRY = '2026-12-13T08:00:00.000Z';
const REQUESTED_AT = '2026-12-06T08:00:00.000Z';
const REASON = 'The release handover needs to open and edit phases.';

const CREDENTIAL_ITEM = {
  id: ID, kind: 'credential', status: 'pending', decidable: true,
  requesterPrincipalId: 'c0000000-0000-4000-8000-000000000001', requesterHandle: 'release-connector',
  targetTaskId: null, targetTaskTitle: null,
  requestedScopes: SCOPES, requestedRules: [], approvedScopes: null,
  lapseReason: null, denialReason: null, requestedAt: REQUESTED_AT, pendingExpiresAt: PENDING_EXPIRY, collectExpiresAt: null,
  accessRequest: {
    granteePrincipalId: 'c0000000-0000-4000-8000-000000000001', granteeHandle: 'release-connector', reason: REASON,
    requestedExpiresAt: REQUESTED_EXPIRY, approvedExpiresAt: null,
    relatedTaskId: 'd0000000-0000-4000-8000-000000000002', relatedTaskTitle: 'Ship the handover',
    relatedPhaseId: null, relatedPhaseName: null, relatedProjectId: null, relatedProjectTitle: null, createdGrantIds: [],
    requestedTransport: 'mcp', approvedTransport: null, credentialLabel: 'release handover',
  },
  stepUpOffer: { class: 'B', decisionDigest: 'c'.repeat(64), grace: false, batch: true, verifierFlags: [] },
};

/** The keys of the decider's view the digest hashes, read from the backend source. */
function digestFields(): string[] {
  const source = fs.readFileSync(path.resolve(process.cwd(), '../backend/src/utils/stepUpGrace.ts'), 'utf8');
  const body = source.slice(source.indexOf('export function decisionDigestOfRow'));
  const view = body.slice(body.indexOf('const view = {'), body.indexOf('return crypto.createHash'));
  return [...view.matchAll(/^\s{4,6}(\w+):/gm)].map((m) => m[1]);
}

/** The row value shown beside a field's label inside the `What changes` diff table or `<dl>` facts. */
function fact(item: HTMLElement, label: string): string {
  const terms = [...item.querySelectorAll('dt')].filter((dt) => dt.textContent === label);
  if (terms.length === 1) return terms[0].nextElementSibling?.textContent ?? '';
  const headers = [...item.querySelectorAll('table.unified-review-table tbody th[scope="row"]')].filter((th) => th.textContent === label);
  expect(headers.map((h) => h.textContent)).toEqual([label]);
  const cells = headers[0].parentElement?.querySelectorAll('td') ?? [];
  // Return Requested column text (index 1, after symbol badge span if present)
  const reqCell = cells[1];
  const badge = reqCell?.querySelector('.unified-diff-badge');
  return badge ? (reqCell?.textContent ?? '').replace(badge.textContent ?? '', '').trim() : (reqCell?.textContent ?? '');
}

let ITEM: HTMLElement;

/** Digest fields that are not a credential request's: null or empty on its row, or the binding itself. */
const NOT_A_CREDENTIAL_FIELD: Record<string, string> = {
  id: 'the manifest names the request by id; it is not a field she reviews',
  updated_at: 'any change after it was shown refuses the approval (409), so it is never shown',
  requesting_credential_id: 'the filing credential of the requester shown as "Requested by"',
  target_task_id: 'null on a credential request (agent-mint only)',
  requested_role: 'null on a credential request',
  requested_rules: 'an empty list on a credential request (its scopes are the request)',
  grantee_type: 'null on a credential request',
  related_phase_id: 'shown as "For Phase" when filed; null here',
  edit_object_type: 'authority-edit only', edit_object_id: 'authority-edit only',
  edit_before: 'authority-edit only', edit_requested: 'authority-edit only',
  target_type: 'change only', target_id: 'change only', target_objects: 'change only', change: 'change only',
  field_diff: 'change only', requested_lifetime: 'change only',
  bulk_mode: 'bulk change only', bulk_selector: 'bulk change only', bulk_summary: 'bulk change only',
  bulk_target_count: 'bulk change only', bulk_snapshot_hash: 'bulk change only',
};

/** Each digest field a credential request carries, and how the page shows it. */
const SHOWN: Record<string, () => void> = {
  kind: () => expect(fact(ITEM, 'Kind')).toBe(approvalKindLabel('credential')),
  requester_principal_id: () => expect(fact(ITEM, 'Requested by')).toContain('release-connector'),
  grantee_principal_id: () => expect(fact(ITEM, 'For Account')).toBe('release-connector'),
  requested_scopes: () => {
    const checkboxes = within(ITEM).getAllByRole('checkbox');
    expect(checkboxes).toHaveLength(SCOPES.length);
    for (const s of SCOPES) expect(within(ITEM).getByRole('checkbox', { name: new RegExp(s) })).toBeChecked();
  },
  requested_transport: () => expect(fact(ITEM, 'Transport pin')).toBe('mcp'),
  credential_label: () => expect(fact(ITEM, 'Label')).toBe('release handover'),
  requested_expires_at: () => expect(fact(ITEM, 'Expires')).toBe(formatDateTime(REQUESTED_EXPIRY, REQUESTED_EXPIRY)),
  reason: () => expect(within(ITEM).getByText(REASON)).toBeInTheDocument(),
  related_task_id: () => expect(within(ITEM).getByRole('link', { name: 'Ship the handover' })).toHaveAttribute('href', '/dashboard/tasks/d0000000-0000-4000-8000-000000000002'),
  pending_expires_at: () => expect(fact(ITEM, 'Lapses if not decided')).toBe(formatDateTime(PENDING_EXPIRY, PENDING_EXPIRY)),
};

beforeAll(async () => {
  hubItems = [CREDENTIAL_ITEM];
  window.history.replaceState({}, '', `/dashboard/approvals-batch-review/?ids=${ID}`);
  render(<ApprovalsBatchReviewPage />);
  await screen.findByRole('heading', { name: /Review 1 selected/ });
  ITEM = screen.getAllByRole('listitem').find((li) => li.parentElement?.classList.contains('abr-items')) as HTMLElement;
  expect(ITEM).toBeTruthy();
});

afterEach(() => { vi.clearAllMocks(); });

describe('the batch review page shows a credential request in full (E1425, C3)', () => {
  test('every digest field is either shown or named as not a credential field, exactly once', () => {
    const fields = digestFields();
    expect(fields.length).toBeGreaterThan(20);
    const unclassified = fields.filter((f) => !(f in SHOWN) && !(f in NOT_A_CREDENTIAL_FIELD));
    const both = fields.filter((f) => f in SHOWN && f in NOT_A_CREDENTIAL_FIELD);
    const stale = [...Object.keys(SHOWN), ...Object.keys(NOT_A_CREDENTIAL_FIELD)].filter((f) => !fields.includes(f));
    expect({ unclassified, both, stale }).toEqual({ unclassified: [], both: [], stale: [] });
  });

  test.each(Object.keys(SHOWN))('shows %s', (field) => {
    SHOWN[field]();
  });

  test('says that approving starts the 24-hour collect window', () => {
    const timing = within(ITEM).getByRole('region', { name: 'Timing' });
    expect(within(timing).getByRole('note')).toHaveTextContent(
      'Approving starts a 24-hour window for the Connector to collect this credential.');
  });

  test('the sign-in stays bound to this one request', async () => {
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Sign in once and approve these 1' })).toBeEnabled(),
    );
  });
});

afterAll(() => { cleanup(); });
