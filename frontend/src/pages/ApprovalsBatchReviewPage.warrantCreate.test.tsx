// @vitest-environment jsdom
/**
 * The batch review page shows a WARRANT CREATION request in full (owner ruling
 * E1425; cards aa3f2a58, 86bdd138; design v0.2 Change 1 and Verifier
 * conditions C2 and C3). Every field the board's decision digest binds
 * (`decisionDigestOfRow`, backend `utils/stepUpGrace.ts`) is either shown,
 * checked here one field per test, or named below with the reason it is not a
 * Warrant creation's. Inside the change spec, every field a warrant.create
 * filing may carry (backend `WARRANT_CREATE_FIELDS`) is shown, one test per
 * field; both lists are READ from the backend source, so a field added there
 * is red here until it is shown. As migration 098 states it: the scope ceiling
 * is optional ("no scope ceiling: capped by the requester's own scopes"), and
 * a single-Task Warrant may carry no date ("ends with the Task").
 */
import '@testing-library/jest-dom/vitest';
import fs from 'fs';
import path from 'path';
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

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
import { changeTargetLabel } from '../components/approvals/ChangeRequestDetail';
import { ruleSummary } from '../components/access/accessShared';
import { formatDateTime } from '../utils/dateFormat';

const ID_FULL = '0000000a-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ID_BARE = '0000000b-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const HOLDER = 'b0000000-0000-4000-8000-000000000003';
const PROJECT = 'e0000000-0000-4000-8000-000000000004';
const TASK = 'f0000000-0000-4000-8000-000000000005';
const EXPIRES = '2027-01-31T00:00:00.000Z';
const PENDING_EXPIRY = '2026-12-13T08:00:00.000Z';
const REASON = 'The release runner needs its own Agents for the checks.';
const RULE = { resourceType: 'project', selectorForm: 'exact' as const, selectorIds: [PROJECT], verbs: ['read'] };

const FULL_SPEC: Record<string, unknown> = {
  name: 'release-runner warrant', description: 'Runs the release checks', holderPrincipalId: HOLDER,
  anchors: [{ anchorType: 'project', anchorId: PROJECT }], ceilingRules: [RULE], ceilingScopes: ['tasks:read', 'reports:write'],
  expiresAt: EXPIRES, transportPin: 'mcp', agentMaxAgeHours: 8, maxConcurrent: 2, maxTotal: 20,
};
/** A single-Task Warrant with a pinned profile, no scope ceiling and no date (migration 098). */
const BARE_SPEC: Record<string, unknown> = {
  name: 'one-task warrant', holderPrincipalId: HOLDER, anchors: [{ anchorType: 'task', anchorId: TASK }],
  ceilingProfileId: 'a0000000-0000-4000-8000-0000000000aa', ceilingScopes: null, expiresAt: null, transportPin: 'any',
};

function warrantItem(id: string, spec: Record<string, unknown>) {
  const before = { holder: { principalId: HOLDER, handle: 'release-runner', status: 'active' } };
  return {
    id, kind: 'change', status: 'pending', decidable: true,
    requesterPrincipalId: 'c0000000-0000-4000-8000-000000000001', requesterHandle: 'river',
    targetTaskId: null, targetTaskTitle: null, requestedScopes: [], requestedRules: [], approvedScopes: null,
    lapseReason: null, denialReason: null, requestedAt: '2026-12-06T08:00:00.000Z', pendingExpiresAt: PENDING_EXPIRY, collectExpiresAt: null,
    change: {
      targetType: 'warrant.create', targetId: HOLDER, targetObjects: null, granteeType: null, granteePrincipalId: null, granteeHandle: null,
      reason: REASON, spec: { type: 'warrant.create', before, requested: spec, approved: null, diff: null },
      appliedAt: null, appliedEffect: null, deciderStanding: null, relatedTaskId: null, relatedPhaseId: null,
    },
    fieldDiff: Object.keys(spec).sort().filter((k) => spec[k] !== null && spec[k] !== undefined)
      .map((field) => ({ field, before: null, after: spec[field] })),
    lifetime: { options: ['keep'], preselected: 'keep', filed: { choice: 'keep' } },
    view: 'decider',
    stepUpOffer: { class: 'B', decisionDigest: id.slice(7, 8).repeat(64), grace: false, batch: true, verifierFlags: [] },
  };
}

function backendSource(relative: string): string {
  return fs.readFileSync(path.resolve(process.cwd(), '../backend/src', relative), 'utf8');
}

/** The keys of the decider's view the digest hashes, read from the backend source. */
function digestFields(): string[] {
  const source = backendSource('utils/stepUpGrace.ts');
  const body = source.slice(source.indexOf('export function decisionDigestOfRow'));
  const view = body.slice(body.indexOf('const view = {'), body.indexOf('return crypto.createHash'));
  return [...view.matchAll(/^\s{4,6}(\w+):/gm)].map((m) => m[1]);
}

/** Every field a warrant.create filing may carry, read from the backend source. */
function warrantCreateFields(): string[] {
  const source = backendSource('services/ChangeRequestService.ts');
  const list = source.match(/const WARRANT_CREATE_FIELDS = \[([\s\S]*?)\] as const;/);
  expect(list).not.toBeNull();
  return [...list![1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
}

function factCell(item: HTMLElement, label: string): HTMLElement {
  const terms = [...item.querySelectorAll('dt')].filter((dt) => dt.textContent === label);
  if (terms.length === 1) return terms[0].nextElementSibling as HTMLElement;
  const headers = [...item.querySelectorAll('table.unified-review-table tbody th[scope="row"]')].filter((th) => th.textContent === label);
  expect(headers.map((h) => h.textContent)).toEqual([label]);
  return headers[0].parentElement?.querySelectorAll('td')[1] as HTMLElement;
}
const factText = (item: HTMLElement, label: string): string => {
  const cell = factCell(item, label);
  const badge = cell.querySelector('.unified-diff-badge');
  return badge ? (cell.textContent ?? '').replace(badge.textContent ?? '', '').trim() : (cell.textContent ?? '');
};

let FULL: HTMLElement;
let BARE: HTMLElement;

/** Digest fields that are not a Warrant creation's: null or empty on its row, or the binding itself. */
const NOT_A_WARRANT_CREATE_FIELD: Record<string, string> = {
  id: 'the manifest names the request by id; it is not a field she reviews',
  updated_at: 'any change after it was shown refuses the approval (409), so it is never shown',
  requesting_credential_id: 'the filing credential of the requester shown as "Requested by"',
  target_task_id: 'agent-mint only', requested_scopes: 'empty on a change (its spec is the request)',
  requested_role: 'null on a change', requested_rules: 'empty on a change', grantee_principal_id: 'null on warrant.create',
  grantee_type: 'null on warrant.create', requested_expires_at: 'grant and credential only (the Warrant expiry is in the spec)',
  requested_transport: 'credential only (the Warrant pin is in the spec)', credential_label: 'credential only',
  related_task_id: 'shown as "For Task" when filed; null here', related_phase_id: 'shown as "For Phase" when filed; null here',
  edit_object_type: 'authority-edit only', edit_object_id: 'authority-edit only',
  edit_before: 'authority-edit only', edit_requested: 'authority-edit only',
  target_objects: 'null on warrant.create (one holder)',
  bulk_mode: 'bulk change only', bulk_selector: 'bulk change only', bulk_summary: 'bulk change only',
  bulk_target_count: 'bulk change only', bulk_snapshot_hash: 'bulk change only',
};

const SHOWN: Record<string, () => void> = {
  kind: () => expect(factText(FULL, 'Kind')).toBe(changeTargetLabel('warrant.create')),
  target_type: () => expect(factText(BARE, 'Kind')).toBe(changeTargetLabel('warrant.create')),
  requester_principal_id: () => expect(factText(FULL, 'Requested by')).toContain('river'),
  target_id: () => expect(factText(FULL, 'Object')).toBe(HOLDER),
  reason: () => expect(within(FULL).getByText(REASON)).toBeInTheDocument(),
  change: () => expect(factText(FULL, 'Holder')).toBe('release-runner (active)'),
  field_diff: () => {
    const table = within(FULL).getByRole('table', { name: 'What changes' });
    const fields = within(table).getAllByRole('rowheader').map((th) => th.textContent);
    expect(fields.length).toBeGreaterThanOrEqual(Object.keys(FULL_SPEC).length);
  },
  requested_lifetime: () => expect(within(FULL).getByText(/Filed lifetime: Keep \(until reversed\)/)).toBeInTheDocument(),
  pending_expires_at: () => expect(factText(FULL, 'Lapses if not decided')).toBe(formatDateTime(PENDING_EXPIRY, PENDING_EXPIRY)),
};

/** Each requested Warrant field: the label it is shown under and what it must say, on the full or the bare request. */
const SPEC_FIELDS: Record<string, () => void> = {
  name: () => expect(factText(FULL, 'Name')).toBe('release-runner warrant'),
  description: () => expect(factText(FULL, 'Description')).toBe('Runs the release checks'),
  holderPrincipalId: () => expect(factText(FULL, 'Holder id')).toBe(HOLDER),
  anchors: () => {
    expect(factText(FULL, 'Anchored to')).toBe(`project ${PROJECT}`);
    expect(factText(BARE, 'Anchored to')).toBe(`task ${TASK}`);
  },
  ceilingProfileId: () => expect(factText(BARE, 'Object ceiling profile')).toBe(BARE_SPEC.ceilingProfileId),
  ceilingRules: () => expect(factText(FULL, 'Object ceiling rules')).toBe(ruleSummary(RULE)),
  ceilingScopes: () => {
    expect(factText(FULL, 'Scope ceiling')).toBe('tasks:read, reports:write');
    expect(factText(BARE, 'Scope ceiling')).toBe("No scope ceiling: capped by the requester's own scopes.");
  },
  expiresAt: () => {
    expect(factText(FULL, 'Expires')).toBe(formatDateTime(EXPIRES, EXPIRES));
    expect(factText(BARE, 'Expires')).toBe('No date: ends with the Task.');
  },
  transportPin: () => {
    expect(factText(FULL, 'Transport pin')).toBe('mcp');
    expect(factText(BARE, 'Transport pin')).toBe('any');
  },
  agentMaxAgeHours: () => {
    expect(factText(FULL, 'Agent max age')).toBe('8 hours');
    expect(factText(BARE, 'Agent max age')).toBe('(none)');
  },
  maxConcurrent: () => expect(factText(FULL, 'Max concurrent Agents')).toBe('2'),
  maxTotal: () => expect(factText(FULL, 'Max Agents in total')).toBe('20'),
};

beforeAll(async () => {
  hubItems = [warrantItem(ID_FULL, FULL_SPEC), warrantItem(ID_BARE, BARE_SPEC)];
  window.history.replaceState({}, '', `/dashboard/approvals-batch-review/?ids=${ID_FULL},${ID_BARE}`);
  render(<ApprovalsBatchReviewPage />);
  await screen.findByRole('heading', { name: /Review 2 selected/ });
  const items = screen.getAllByRole('listitem').filter((li) => li.parentElement?.classList.contains('abr-items'));
  expect(items).toHaveLength(2);
  [FULL, BARE] = items as HTMLElement[];
  // Expand collapsed default-null warrant fields on BARE so null defaults are verified explicitly too.
  const bareUnchanged = within(BARE).queryByRole('button', { name: /Show all \d+ unchanged/ });
  if (bareUnchanged) bareUnchanged.click();
});

afterAll(() => { cleanup(); });

describe('the batch review page shows a Warrant creation in full (E1425, C2, C3)', () => {
  test('every digest field is either shown or named as not a Warrant creation field, exactly once', () => {
    const fields = digestFields();
    expect(fields.length).toBeGreaterThan(20);
    const unclassified = fields.filter((f) => !(f in SHOWN) && !(f in NOT_A_WARRANT_CREATE_FIELD));
    const both = fields.filter((f) => f in SHOWN && f in NOT_A_WARRANT_CREATE_FIELD);
    const stale = [...Object.keys(SHOWN), ...Object.keys(NOT_A_WARRANT_CREATE_FIELD)].filter((f) => !fields.includes(f));
    expect({ unclassified, both, stale }).toEqual({ unclassified: [], both: [], stale: [] });
  });

  test('every field a warrant.create filing may carry has its own test below', () => {
    expect(Object.keys(SPEC_FIELDS).sort()).toEqual(warrantCreateFields().sort());
  });

  test.each(Object.keys(SHOWN))('shows digest field %s', (field) => {
    SHOWN[field]();
  });

  test.each(Object.keys(SPEC_FIELDS))('shows requested Warrant field %s', (field) => {
    SPEC_FIELDS[field]();
  });

  test('a Warrant creation starts no collect clock', () => {
    const timing = within(FULL).getByRole('region', { name: 'Timing' });
    expect(within(timing).queryByRole('note')).toBeNull();
  });

  test('V-211 N3: very long unknown Warrant field keys and raw values render cleanly alongside action controls', async () => {
    const longKey = 'unknown_unwrapped_warrant_policy_extension_field_' + 'segment_'.repeat(12) + 'end';
    const longVal = 'raw_unspaced_value_' + 'a1b2c3d4e5f6'.repeat(18);
    const prev = hubItems;
    cleanup();
    hubItems = [warrantItem('0000000c-aaaa-4aaa-8aaa-aaaaaaaaaaaa', { ...BARE_SPEC, [longKey]: longVal })];
    window.history.replaceState({}, '', '/dashboard/approvals-batch-review/?ids=0000000c-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
    try {
      render(<ApprovalsBatchReviewPage />);
      await screen.findByRole('heading', { name: /Review 1 selected/ });
      expect(screen.getAllByText(longVal).length).toBeGreaterThanOrEqual(1);
      expect(screen.getByRole('button', { name: /Sign in once and approve/i })).toBeInTheDocument();
    } finally {
      cleanup();
      hubItems = prev;
    }
  });
});
