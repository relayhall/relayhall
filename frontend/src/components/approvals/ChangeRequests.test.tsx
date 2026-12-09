// @vitest-environment jsdom
/**
 * The universal change request's surfaces (card 502fb19e, slice S3; design
 * sections 5.4, 6 and 9.4): the generic decide form narrows only by the
 * fields its target type admits and sends only what was narrowed; the Before
 * and after region shows a decider the relationships and a requester the
 * fields only; the "Request a change" dialog files what the preview admits on
 * the session door; My requests lists the requester's own items and withdraws
 * a pending one its Account filed.
 */
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

// A CPU-heavy file (machinery 9b761f09): whole-page renders, the map plane's layout or an
// axe walk, with no clock in them. On a loaded runner every test here slows by the same
// factor and outgrows vitest's 5 s default without being stuck. The budget is per file
// and bounded: a real hang still fails at 30 s (src/testTimeBudgetCensus.test.ts).
vi.setConfig({ testTimeout: 30_000 });

const calls: Array<{ url: string; method: string; body: unknown }> = [];
let replies: Array<{ match: (url: string, method: string) => boolean; status: number; body: unknown }> = [];
vi.mock('../../utils/auth', () => ({
  authenticatedFetch: vi.fn(async (input: string, init?: { method?: string; body?: string }) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    calls.push({ url, method, body: init?.body ? JSON.parse(init.body) : null });
    const reply = replies.find((candidate) => candidate.match(url, method));
    const status = reply?.status ?? 200;
    return new Response(JSON.stringify(reply?.body ?? { success: true }), { status });
  }),
}));
vi.mock('../../hooks/usePrincipals', () => ({
  useMyPrincipal: () => ({ me: { id: 'p-me', role: 'user', handle: 'me' }, loading: false }),
  usePrincipals: () => ({ principals: [
    { id: 'p-me', kind: 'human', handle: 'me', status: 'active' },
    { id: 'p-reader', kind: 'human', handle: 'reader-one', status: 'active' },
    { id: 'p-gone', kind: 'human', handle: 'gone', status: 'disabled' },
  ] }),
}));

import { BeforeAndAfter, ChangeRequestDetail, editedChangeOf, exactIdsOf, narrowerRoles, specFieldDiff } from './ChangeRequestDetail';
import { RequestChangeDialog } from './RequestChangeDialog';
import { MyRequests, RequestRoleChange } from './MyRequests';
import type { ApprovalItem } from './approvals';
import { chooseIdentityValue } from '../principals/identityPickerTestUtils';

const P1 = '11111111-1111-4111-8111-111111111111';
const P2 = '22222222-2222-4222-8222-222222222222';
const IN_14_DAYS = new Date(Date.now() + 14 * 86400000).toISOString();

function item(overrides: Partial<ApprovalItem> & { targetType: string; requested: Record<string, unknown> }): ApprovalItem {
  const { targetType, requested, ...rest } = overrides;
  return {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', kind: 'change', status: 'pending', requesterPrincipalId: 'p-requester',
    requesterHandle: 'requester', targetTaskId: null, targetTaskTitle: null, requestedScopes: [], requestedRules: [],
    approvedScopes: null, lapseReason: null, denialReason: null, requestedAt: new Date().toISOString(),
    pendingExpiresAt: IN_14_DAYS, collectExpiresAt: null,
    change: {
      targetType, targetId: null, targetObjects: null, granteeType: 'principal', granteePrincipalId: 'p-reader', granteeHandle: 'reader-one',
      reason: 'The assistant needs the notes of these projects.',
      spec: { type: targetType, before: {}, requested, approved: null, diff: null },
      appliedAt: null, appliedEffect: null, deciderStanding: null, relatedTaskId: null, relatedPhaseId: null,
    },
    fieldDiff: [{ field: 'projectIds', before: null, after: [P1, P2] }],
    relationships: { summary: '1 principal gains read on 2 objects; nothing is removed', edges: [
      { principal: { type: 'principal', id: 'p-reader' }, object: `compartment:${P1}`, action: 'read', before: false, after: true, via: 'knowledge', state: 'added' },
    ] },
    view: 'decider', decidable: true,
    ...rest,
  } as ApprovalItem;
}

const draft = (patch: Record<string, unknown>) => ({
  rules: [], scopes: [], projectIds: [], operation: 'read', transport: 'any', expiryDate: '', role: '', ...patch,
}) as Parameters<typeof editedChangeOf>[2];

beforeEach(() => { calls.length = 0; replies = []; });
afterEach(() => cleanup());

describe('the narrowing of each target type (section 5.4)', () => {
  test('grant.rows: an unticked verb or object is sent; nothing unticked sends nothing; an empty row is invalid', () => {
    const rule = { resourceType: 'project', selectorForm: 'exact' as const, selectorIds: [P1, P2], verbs: ['read', 'write'] };
    const requested = { rules: [rule], expiresAt: IN_14_DAYS };
    expect(editedChangeOf('grant.rows', requested, draft({ rules: [rule] }))).toEqual({ edited: null, invalid: null });
    expect(editedChangeOf('grant.rows', requested, draft({ rules: [{ ...rule, verbs: ['read'], selectorIds: [P1] }] })).edited)
      .toEqual({ rules: [{ ...rule, verbs: ['read'], selectorIds: [P1] }] });
    expect(editedChangeOf('grant.rows', requested, draft({ rules: [{ ...rule, verbs: [] }] })).invalid).toMatch(/Keep at least one row/);
    expect(editedChangeOf('grant.rows', requested, draft({ rules: [null] })).invalid).toMatch(/Keep at least one row/);
  });

  test('grant.rows: an all-of-type row narrows to exact ids; a non-UUID or an empty id list is invalid', () => {
    const rule = { resourceType: 'task', selectorForm: 'all-of-type' as const, selectorIds: [] as string[], verbs: ['read'] };
    const requested = { rules: [rule], expiresAt: IN_14_DAYS };
    const exact = { ...rule, selectorForm: 'exact' as const, selectorIds: [P1, P2] };
    expect(editedChangeOf('grant.rows', requested, draft({ rules: [exact] })).edited).toEqual({ rules: [exact] });
    expect(editedChangeOf('grant.rows', requested, draft({ rules: [{ ...exact, selectorIds: [P1, 'not-an-id'] }] })).invalid).toMatch(/full UUIDs/);
    expect(editedChangeOf('grant.rows', requested, draft({ rules: [{ ...exact, selectorIds: [] }] })).invalid).toMatch(/Keep at least one row/);
    expect(exactIdsOf(` ${P1}, ${P2};${P1}\n`)).toEqual([P1, P2]);
  });

  test('knowledge.compartment: drop a Project, write to read; dropping every Project is invalid', () => {
    const requested = { sourceId: 's', operation: 'write', projectIds: [P1, P2], expiresAt: IN_14_DAYS };
    expect(editedChangeOf('knowledge.compartment', requested, draft({ projectIds: [P2], operation: 'read' })).edited)
      .toEqual({ projectIds: [P2], operation: 'read' });
    expect(editedChangeOf('knowledge.compartment', requested, draft({ projectIds: [], operation: 'write' })).invalid).toMatch(/at least one Project/);
  });

  test('credential.issue: untick a scope and narrow the pin; a shorter expiry is the end of that day, never later than requested', () => {
    const requested = { scopes: ['tasks:read', 'reports:read'], transport: 'any', expiresAt: IN_14_DAYS };
    const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
    const out = editedChangeOf('credential.issue', requested, draft({ scopes: ['reports:read'], transport: 'mcp', expiryDate: tomorrow }));
    expect(out.edited).toEqual({ scopes: ['reports:read'], transport: 'mcp', expiresAt: `${tomorrow}T23:59:59.000Z` });
    const past = editedChangeOf('credential.issue', requested, draft({ scopes: ['reports:read'], expiryDate: '2000-01-01' }));
    expect(past.invalid).toMatch(/future date/);
  });
});

describe('the generic decide form', () => {
  test('a decider reads the relationships; dropping a Project approves narrowed with only projectIds sent', async () => {
    const onDecide = vi.fn();
    render(<MemoryRouter><ChangeRequestDetail approval={item({ targetType: 'knowledge.compartment',
      requested: { sourceId: 's', operation: 'read', projectIds: [P1, P2], expiresAt: IN_14_DAYS } })} mayDecide busy={false} onDecide={onDecide} /></MemoryRouter>);
    const region = screen.getByRole('region', { name: 'Before and after' });
    expect(within(region).getByRole('table', { name: 'Relationships' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('checkbox', { name: P2 }));
    await userEvent.click(screen.getByRole('button', { name: 'Approve narrowed' }));
    expect(onDecide).toHaveBeenCalledWith(expect.objectContaining({ decision: 'approve', editedChange: { projectIds: [P1] } }));
  });

  test('an all-of-type grant row narrows to the exact ids the decider types, sent as rules[].selectorForm exact', async () => {
    const onDecide = vi.fn();
    const rule = { resourceType: 'task', selectorForm: 'all-of-type', selectorIds: [], verbs: ['read', 'write'] };
    render(<MemoryRouter><ChangeRequestDetail approval={item({ targetType: 'grant.rows', requested: { rules: [rule], expiresAt: IN_14_DAYS } })}
      mayDecide busy={false} onDecide={onDecide} /></MemoryRouter>);
    const selector = screen.getByLabelText('Selector for task');
    expect(selector).toHaveValue('all-of-type');
    expect(screen.getByRole('button', { name: 'Approve as requested' })).toBeEnabled();
    await userEvent.selectOptions(selector, 'exact');
    // No id typed yet: nothing approvable is left on the row.
    expect(screen.getByRole('alert')).toHaveTextContent(/Keep at least one row/);
    expect(screen.getByRole('button', { name: /^Approve/ })).toBeDisabled();
    const ids = screen.getByLabelText(/^Exact task ids/);
    await userEvent.type(ids, 'not-an-id');
    expect(screen.getByRole('alert')).toHaveTextContent(/full UUIDs/);
    await userEvent.clear(ids);
    await userEvent.type(ids, `${P1}, ${P2}`);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Approve narrowed' }));
    expect(onDecide).toHaveBeenCalledWith(expect.objectContaining({
      decision: 'approve',
      editedChange: { rules: [{ resourceType: 'task', selectorForm: 'exact', selectorIds: [P1, P2], verbs: ['read', 'write'] }] },
    }));
  });

  test('a decider whose own filing the server lifted (case a) is told approving records a self-approval; another lifted case, or no decision, shows no such line', () => {
    const { unmount } = render(<MemoryRouter><ChangeRequestDetail approval={item({ targetType: 'grant.revoke', requested: {}, view: 'decider',
      decidable: true, selfCases: ['a', 'c'] })} mayDecide busy={false} onDecide={vi.fn()} /></MemoryRouter>);
    expect(screen.getByText('You, or your Connector/Agent, filed this: approving records a self-approval.')).toBeInTheDocument();
    unmount();
    const { unmount: second } = render(<MemoryRouter><ChangeRequestDetail approval={item({ targetType: 'grant.revoke', requested: {}, view: 'decider',
      decidable: true, selfCases: ['c'] })} mayDecide busy={false} onDecide={vi.fn()} /></MemoryRouter>);
    expect(screen.queryByText('You, or your Connector/Agent, filed this: approving records a self-approval.')).not.toBeInTheDocument();
    second();
    render(<MemoryRouter><ChangeRequestDetail approval={item({ targetType: 'grant.revoke', requested: {}, view: 'decider',
      decidable: false, selfCases: ['a'] })} mayDecide={false} busy={false} onDecide={vi.fn()} /></MemoryRouter>);
    expect(screen.queryByText('You, or your Connector/Agent, filed this: approving records a self-approval.')).not.toBeInTheDocument();
  });

  test('the requester reads the fields only, offers no decision, and is told why', () => {
    render(<MemoryRouter><ChangeRequestDetail approval={item({ targetType: 'grant.revoke', requested: {}, view: 'requester', relationships: null,
      decidable: false, decisionRefusal: { code: 'SELF_DECISION_REFUSED', message: 'another person decides' } })} mayDecide={false} busy={false} onDecide={vi.fn()} /></MemoryRouter>);
    expect(screen.getByRole('table', { name: 'Fields' })).toBeInTheDocument();
    expect(screen.queryByRole('table', { name: 'Relationships' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Approve/ })).not.toBeInTheDocument();
    expect(screen.getByText(/You do not decide this change: another person decides/)).toBeInTheDocument();
  });

  test('a plain queue row with no hub field diff reads the diff from its own spec, and points to the hub to decide', () => {
    const plain = item({ targetType: 'grant.edit', requested: { verb: 'read' }, fieldDiff: undefined, relationships: undefined,
      view: undefined, decidable: undefined });
    plain.change!.spec.before = { verb: 'write', expiresAt: null };
    expect(specFieldDiff(plain.change!.spec)).toEqual([{ field: 'verb', before: 'write', after: 'read' }]);
    render(<MemoryRouter><ChangeRequestDetail approval={plain} mayDecide={false} busy={false} onDecide={vi.fn()} /></MemoryRouter>);
    expect(within(screen.getByRole('table', { name: 'Fields' })).getByText('write')).toBeInTheDocument();
    expect(screen.getByText(/decided on the approvals hub/)).toBeInTheDocument();
  });

  test('Before and after says so when no field changes', () => {
    render(<BeforeAndAfter fields={[]} />);
    expect(screen.getByRole('region', { name: 'Before and after' })).toHaveTextContent('No field changes.');
  });
});

describe('the Request a change dialog', () => {
  test('on a Project: reads the preview, hides disabled principals, and files grant rows for the chosen Account', async () => {
    replies = [
      { match: (url) => url.includes('/approvals/requests/preview'), status: 200, body: { success: true,
        requestable: [{ targetType: 'grant.rows', grantees: 'any', fields: ['rules', 'expiresAt'], bound: { verbs: ['read', 'write'] },
          deciders: [{ standing: 'root', rule: 'Root, or the owner, with step-up.' }] }], refused: [] } },
      { match: (url) => url.includes('/knowledge-sources'), status: 200, body: { success: true, sources: [] } },
      { match: (url, method) => url.endsWith('/approvals/requests') && method === 'POST', status: 202,
        body: { success: true, approval: { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' } } },
    ];
    render(<MemoryRouter><RequestChangeDialog target={{ kind: 'project', projectId: P1, projectName: 'Garden' }} onClose={vi.fn()} /></MemoryRouter>);
    await userEvent.click(await screen.findByRole('checkbox', { name: 'read' }));
    const forSelect = screen.getByLabelText('For');
    expect(within(forSelect).queryByText('gone')).not.toBeInTheDocument();
    chooseIdentityValue(forSelect, 'p-reader');
    await userEvent.type(screen.getByLabelText(/^Reason/), 'The reader needs to read this project for the handover.');
    await userEvent.click(screen.getByRole('button', { name: 'File the request' }));
    await screen.findByText(/Filed\. Request bbbbbbbb waits for a decision: Root, or the owner, with step-up\./);
    const filed = calls.find((call) => call.method === 'POST')!;
    expect(filed.body).toEqual({
      targetType: 'grant.rows', granteePrincipalId: 'p-reader', reason: 'The reader needs to read this project for the handover.',
      change: { rules: [{ resourceType: 'project', selectorForm: 'exact', selectorIds: [P1], verbs: ['read'] }] },
    });
  });

  const P3 = '33333333-3333-4333-8333-333333333333';
  const compartmentPreview = (projectId: string, answer: 'requestable' | 'refused') => ({
    match: (url: string, method: string) => method === 'GET' && url.includes('/approvals/requests/preview?')
      && url.includes(`targetId=${projectId}`) && url.includes('sourceId=src-1') && url.includes('objectType=project'),
    status: 200,
    body: answer === 'requestable'
      ? { success: true, refused: [], requestable: [{ targetType: 'knowledge.compartment', grantees: 'self', fields: ['projectIds'], bound: { operations: ['read'] },
        deciders: [{ standing: 'owner', rule: 'Root, an administrator, or the owner of every object it names.' }] }] }
      : { success: true, requestable: [], refused: [{ targetType: 'knowledge.compartment', code: 'KNOWLEDGE_NOT_EXPORTED' }] },
  });

  test('from the Knowledge page: previews each ticked Project, names a refusal before filing, and files the requestable ones in one request', async () => {
    replies = [
      compartmentPreview(P1, 'requestable'), compartmentPreview(P2, 'refused'), compartmentPreview(P3, 'requestable'),
      { match: (url) => url.includes('/projects'), status: 200, body: { success: true, projects: [{ id: P1, name: 'One' }, { id: P2, name: 'Two' }, { id: P3, name: 'Three' }] } },
      { match: (url, method) => url.endsWith('/approvals/requests') && method === 'POST', status: 202,
        body: { success: true, approval: { id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' } } },
    ];
    render(<MemoryRouter><RequestChangeDialog target={{ kind: 'knowledge', sources: [{ id: 'src-1', name: 'Brain' }] }} onClose={vi.fn()} /></MemoryRouter>);
    await userEvent.click(await screen.findByRole('checkbox', { name: /One/ }));
    await userEvent.click(screen.getByRole('checkbox', { name: /Two/ }));
    await userEvent.click(screen.getByRole('checkbox', { name: /Three/ }));
    await userEvent.type(screen.getByLabelText(/^Reason/), 'My assistant needs the notes of my projects.');
    // The refused Project is named by its code, and nothing can be filed while it is ticked.
    expect(await screen.findByRole('alert')).toHaveTextContent('Two: refused (KNOWLEDGE_NOT_EXPORTED)');
    expect(screen.getByRole('alert')).not.toHaveTextContent(/One|Three/);
    expect(screen.getByRole('button', { name: 'File the request' })).toBeDisabled();
    // Each ticked Project was previewed once, for the chosen source; the preview wrote nothing.
    const previews = calls.filter((call) => call.url.includes('/approvals/requests/preview?'));
    expect(previews.map((call) => new URL(call.url, 'http://board').searchParams.get('targetId')).sort()).toEqual([P1, P2, P3].sort());
    expect(calls.some((call) => call.method === 'POST')).toBe(false);
    await userEvent.click(screen.getByRole('checkbox', { name: /Two/ }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'File the request' }));
    await screen.findByText(/Filed\. Request dddddddd waits for a decision: Root, an administrator, or the owner of every object it names\./);
    expect(calls.filter((call) => call.method === 'POST').map((call) => call.body)).toEqual([{
      targetType: 'knowledge.compartment', reason: 'My assistant needs the notes of my projects.',
      change: { sourceId: 'src-1', operation: 'read', projectIds: [P1, P3] },
    }]);
  });

  test('from the Knowledge page: a refusal at filing (the preview cannot see it) is still shown by name', async () => {
    replies = [
      compartmentPreview(P1, 'requestable'), compartmentPreview(P2, 'requestable'),
      { match: (url) => url.includes('/projects'), status: 200, body: { success: true, projects: [{ id: P1, name: 'One' }, { id: P2, name: 'Two' }] } },
      { match: (url, method) => url.endsWith('/approvals/requests') && method === 'POST', status: 409,
        body: { error: 'Refused', code: 'TARGET_OUT_OF_SCOPE', message: 'the Projects have different owners' } },
    ];
    render(<MemoryRouter><RequestChangeDialog target={{ kind: 'knowledge', sources: [{ id: 'src-1', name: 'Brain' }] }} onClose={vi.fn()} /></MemoryRouter>);
    await userEvent.click(await screen.findByRole('checkbox', { name: /One/ }));
    await userEvent.click(screen.getByRole('checkbox', { name: /Two/ }));
    await userEvent.type(screen.getByLabelText(/^Reason/), 'My assistant needs the notes of my projects.');
    await waitFor(() => expect(screen.getByRole('button', { name: 'File the request' })).toBeEnabled());
    await userEvent.click(screen.getByRole('button', { name: 'File the request' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Refused (TARGET_OUT_OF_SCOPE): the Projects have different owners');
    expect(calls.find((call) => call.method === 'POST')!.body).toEqual({
      targetType: 'knowledge.compartment', reason: 'My assistant needs the notes of my projects.',
      change: { sourceId: 'src-1', operation: 'read', projectIds: [P1, P2] },
    });
  });

  test('a short reason keeps the request unfiled', async () => {
    render(<MemoryRouter><RequestChangeDialog target={{ kind: 'knowledge', sources: [] }} onClose={vi.fn()} /></MemoryRouter>);
    await userEvent.type(screen.getByLabelText(/Knowledge Service id/), P1);
    await userEvent.type(screen.getByLabelText(/^Reason/), 'too short');
    expect(screen.getByRole('button', { name: 'File the request' })).toBeDisabled();
  });
});

describe('My requests', () => {
  // Replaced by design v0.2 (cards aa3f2a58 / 86bdd138, slice S3): the list reads
  // `view=mine`, where the server sends only the viewer's chain and says which row
  // is withdrawable; the hub's requester filter is gone. MyRequests.test.tsx holds the rest.
  test('lists the rows view=mine returns, and withdraws the one the server marks withdrawable', async () => {
    const row = (id: string, withdrawable: boolean) => ({
      id, kind: 'change', targetType: 'grant.rows', summary: `Grant rows ${id}`, filedBy: { principalId: 'p-me', handle: 'me', layer: 'account' },
      forWhom: null, status: 'pending', statusReason: null, reason: null, requestedAt: new Date().toISOString(), lapsesAt: IN_14_DAYS,
      decidedAt: null, deciders: { rule: 'An administrator.' }, decidableByYou: false, needsSomeoneElse: true, collect: null,
      refs: { task: null, phase: null, project: null }, fieldDiff: [], withdrawable, openIn: null,
    });
    const mine = row('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', true);
    replies = [
      { match: (url) => url.includes('/approvals?view=mine&status=open'), status: 200, body: { success: true, view: 'mine', approvals: [mine, row('cccccccc-cccc-4ccc-8ccc-cccccccccccc', false)], limit: 50, nextCursor: null } },
      { match: (url, method) => url.includes('/withdraw') && method === 'POST', status: 200, body: { success: true } },
    ];
    render(<MemoryRouter><MyRequests /></MemoryRouter>);
    await screen.findByText(`Grant rows ${mine.id}`);
    const list = screen.getByRole('list');
    expect(within(list).getAllByRole('listitem')).toHaveLength(2);
    expect(within(list).getAllByRole('button', { name: /^Withdraw: Grant rows/ })).toHaveLength(1);
    await userEvent.click(within(list).getByRole('button', { name: /^Withdraw: Grant rows/ }));
    await waitFor(() => expect(calls.some((call) => call.method === 'POST' && call.url.endsWith(`/approvals/${mine.id}/withdraw`))).toBe(true));
  });
});

describe('the identity targets (card 9ce0b0b0, slice S4)', () => {
  test('identity.role narrows to a lower role only: the requested one, or a lower one other than the role held', () => {
    expect(narrowerRoles('operator', 'viewer')).toEqual(['operator', 'editor', 'user', 'reviewer', 'qa', 'agent']);
    expect(narrowerRoles('editor', 'viewer')).toEqual(['editor']);
    expect(editedChangeOf('identity.role', { role: 'operator' }, draft({ role: 'operator' }))).toEqual({ edited: null, invalid: null });
    expect(editedChangeOf('identity.role', { role: 'operator' }, draft({ role: 'editor' })).edited).toEqual({ role: 'editor' });
  });

  test('a role change offers the lower roles; a revoke is approved or denied as filed', async () => {
    const onDecide = vi.fn();
    const role = item({ targetType: 'identity.role', requested: { role: 'operator' } });
    role.change!.spec.before = { role: 'viewer' };
    render(<MemoryRouter><ChangeRequestDetail approval={role} mayDecide busy={false} onDecide={onDecide} /></MemoryRouter>);
    expect(screen.getByRole('heading', { name: 'A role' })).toBeInTheDocument();
    const select = screen.getByLabelText(/^Role/) as HTMLSelectElement;
    expect([...select.options].map((option) => option.value)).toEqual(['operator', 'editor', 'user', 'reviewer', 'qa', 'agent']);
    await userEvent.selectOptions(select, 'editor');
    await userEvent.click(screen.getByRole('button', { name: 'Approve narrowed' }));
    expect(onDecide).toHaveBeenCalledWith(expect.objectContaining({ decision: 'approve', editedChange: { role: 'editor' } }));
    cleanup();
    render(<MemoryRouter><ChangeRequestDetail approval={item({ targetType: 'credential.revoke', requested: { revoke: true } })}
      mayDecide busy={false} onDecide={vi.fn()} /></MemoryRouter>);
    expect(screen.getByText(/approved or denied as filed/)).toBeInTheDocument();
  });

  test('an object target (slice S5) reads by its words and is approved or denied as filed, with nothing to narrow', async () => {
    const onDecide = vi.fn();
    const verifier = item({ targetType: 'project.default_verifier', requested: { defaultVerifierPrincipalId: 'p-verifier' } });
    verifier.change!.spec.before = { defaultVerifierPrincipalId: null };
    render(<MemoryRouter><ChangeRequestDetail approval={verifier} mayDecide busy={false} onDecide={onDecide} /></MemoryRouter>);
    expect(screen.getByRole('heading', { name: "A Project's default Verifier" })).toBeInTheDocument();
    expect(screen.getByText(/approved or denied as filed/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Approve as requested' }));
    expect(onDecide).toHaveBeenCalledWith(expect.objectContaining({ decision: 'approve' }));
    expect(onDecide.mock.calls[0][0].editedChange ?? null).toBeNull();
    cleanup();
    render(<MemoryRouter><ChangeRequestDetail approval={item({ targetType: 'charter.revision', requested: { content: 'The Charter.', contentHash: 'abc' } })}
      mayDecide busy={false} onDecide={vi.fn()} /></MemoryRouter>);
    expect(screen.getByRole('heading', { name: 'A Charter revision' })).toBeInTheDocument();
    expect(screen.getByText(/approved or denied as filed/)).toBeInTheDocument();
  });

  test('Ask for a different role files identity.role for the signed-in Account on the session door', async () => {
    const onFiled = vi.fn();
    replies = [{ match: (url, method) => url.endsWith('/approvals/requests') && method === 'POST', status: 202, body: { success: true, approval: { id: 'x' } } }];
    render(<MemoryRouter><RequestRoleChange principalId="p-me" onFiled={onFiled} /></MemoryRouter>);
    await userEvent.click(screen.getByText('Ask for a different role'));
    await userEvent.selectOptions(screen.getByLabelText('Role'), 'editor');
    const ask = screen.getByRole('button', { name: 'Ask for this role' });
    expect(ask).toBeDisabled();
    await userEvent.type(screen.getByLabelText(/^Reason/), 'I review the release notes every week now.');
    await userEvent.click(ask);
    await waitFor(() => expect(onFiled).toHaveBeenCalled());
    expect(calls.find((call) => call.method === 'POST')?.body).toEqual({
      targetType: 'identity.role', targetId: 'p-me', change: { role: 'editor' }, reason: 'I review the release notes every week now.',
    });
  });
});

describe('the lifetime choice (card 9ce0b0b0, slice S6; design sections 5.4 and 7.4)', () => {
  const IN_A_WEEK = new Date(Date.now() + 7 * 86400000).toISOString();
  const later = (days: number) => new Date(Date.now() + days * 86400000).toISOString().slice(0, 16);

  test('the decide form preselects the filed lifetime; approving it as filed sends no lifetime', async () => {
    const onDecide = vi.fn();
    const role = item({ targetType: 'identity.role', requested: { role: 'user' },
      lifetime: { options: ['keep', 'until-date', 'until-task'], preselected: 'until-date', filed: { choice: 'until-date', revertAt: IN_A_WEEK } } });
    role.change!.spec.before = { role: 'viewer' };
    render(<MemoryRouter><ChangeRequestDetail approval={role} mayDecide busy={false} onDecide={onDecide} /></MemoryRouter>);
    const select = screen.getByLabelText(/^Lifetime/) as HTMLSelectElement;
    expect(select).toHaveValue('until-date');
    expect([...select.options].map((option) => option.value)).toEqual(['keep', 'until-date', 'until-task']);
    await userEvent.click(screen.getByRole('button', { name: 'Approve as requested' }));
    expect(onDecide.mock.calls[0][0].lifetime).toBeUndefined();
  });

  test('a decider who chooses a shorter lifetime sends it; a dated choice without a future date cannot be approved', async () => {
    const onDecide = vi.fn();
    const role = item({ targetType: 'identity.role', requested: { role: 'user' },
      lifetime: { options: ['keep', 'until-date', 'until-task'], preselected: 'keep', filed: { choice: 'keep' } } });
    role.change!.spec.before = { role: 'viewer' };
    render(<MemoryRouter><ChangeRequestDetail approval={role} mayDecide busy={false} onDecide={onDecide} /></MemoryRouter>);
    expect(screen.getByLabelText(/^Lifetime/)).toHaveValue('keep');
    await userEvent.selectOptions(screen.getByLabelText(/^Lifetime/), 'until-date');
    expect(screen.getByRole('button', { name: /^Approve/ })).toBeDisabled();
    await userEvent.type(screen.getByLabelText(/^Revert at/), later(3));
    await userEvent.click(screen.getByRole('button', { name: 'Approve narrowed' }));
    expect(onDecide.mock.calls[0][0].lifetime).toMatchObject({ choice: 'until-date' });
    expect(typeof onDecide.mock.calls[0][0].lifetime.revertAt).toBe('string');
  });

  test('a row that expires offers until its date or until the task ends, with no date of its own', async () => {
    const onDecide = vi.fn();
    const rule = { resourceType: 'project', selectorForm: 'exact', selectorIds: [P1], verbs: ['read'] };
    const rows = item({ targetType: 'grant.rows', requested: { rules: [rule], expiresAt: IN_14_DAYS },
      lifetime: { options: ['until-date', 'until-task'], preselected: 'until-date', filed: { choice: 'until-date', revertAt: IN_14_DAYS } } });
    render(<MemoryRouter><ChangeRequestDetail approval={rows} mayDecide busy={false} onDecide={onDecide} /></MemoryRouter>);
    await userEvent.selectOptions(screen.getByLabelText(/^Lifetime/), 'until-task');
    expect(screen.queryByLabelText(/^Revert at/)).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Approve narrowed' }));
    expect(onDecide.mock.calls[0][0].lifetime).toEqual({ choice: 'until-task' });
  });

  test('a target with one lifetime offers no choice', () => {
    const verifier = item({ targetType: 'project.default_verifier', requested: { defaultVerifierPrincipalId: 'p-verifier' },
      lifetime: { options: ['keep'], preselected: 'keep', filed: { choice: 'keep' } } });
    render(<MemoryRouter><ChangeRequestDetail approval={verifier} mayDecide busy={false} onDecide={vi.fn()} /></MemoryRouter>);
    expect(screen.queryByLabelText(/^Lifetime/)).not.toBeInTheDocument();
  });

  test('Ask for a different role files a dated role with its lifetime', async () => {
    replies = [{ match: (url, method) => url.endsWith('/approvals/requests') && method === 'POST', status: 202, body: { success: true, approval: { id: 'x' } } }];
    render(<MemoryRouter><RequestRoleChange principalId="p-me" onFiled={vi.fn()} /></MemoryRouter>);
    await userEvent.click(screen.getByText('Ask for a different role'));
    await userEvent.selectOptions(screen.getByLabelText('Role'), 'editor');
    await userEvent.selectOptions(screen.getByLabelText('For how long'), 'until-date');
    await userEvent.type(screen.getByLabelText(/^Reason/), 'I review the release notes every week now.');
    expect(screen.getByRole('button', { name: 'Ask for this role' })).toBeDisabled();
    await userEvent.type(screen.getByLabelText(/^Back to my current role/), later(5));
    await userEvent.click(screen.getByRole('button', { name: 'Ask for this role' }));
    await waitFor(() => expect(calls.find((call) => call.method === 'POST')).toBeDefined());
    expect(calls.find((call) => call.method === 'POST')?.body).toMatchObject({
      targetType: 'identity.role', change: { role: 'editor' }, lifetime: { choice: 'until-date' },
    });
  });

  test('the dialog files grant rows until a related task ends when the preview admits it', async () => {
    const TASK = '44444444-4444-4444-8444-444444444444';
    replies = [
      { match: (url) => url.includes('/approvals/requests/preview'), status: 200, body: { success: true,
        requestable: [{ targetType: 'grant.rows', grantees: 'self', fields: ['rules', 'expiresAt'], bound: { verbs: ['read'] },
          deciders: [{ standing: 'root', rule: 'Root, or the owner, with step-up.' }], lifetimes: { options: ['until-date', 'until-task'], preselected: 'until-date' } }], refused: [] } },
      { match: (url) => url.includes('/knowledge-sources'), status: 200, body: { success: true, sources: [] } },
      { match: (url, method) => url.endsWith('/approvals/requests') && method === 'POST', status: 202,
        body: { success: true, approval: { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' } } },
    ];
    render(<MemoryRouter><RequestChangeDialog target={{ kind: 'project', projectId: P1, projectName: 'Garden' }} onClose={vi.fn()} /></MemoryRouter>);
    await userEvent.click(await screen.findByRole('checkbox', { name: 'read' }));
    await userEvent.selectOptions(screen.getByLabelText('Lifetime'), 'until-task');
    await userEvent.type(screen.getByLabelText(/^Reason/), 'The handover needs this project until the task ends.');
    expect(screen.getByRole('button', { name: 'File the request' })).toBeDisabled();
    await userEvent.type(screen.getByLabelText('Task id'), TASK);
    await userEvent.click(screen.getByRole('button', { name: 'File the request' }));
    await screen.findByText(/Filed\./);
    expect(calls.find((call) => call.method === 'POST')?.body).toMatchObject({ lifetime: { choice: 'until-task' }, relatedTaskId: TASK });
  });
});

describe('the knowledge-source drawers (KA-2, owner ruling E612)', () => {
  const SHA = 'ab'.repeat(32);
  const SHOWN = (SHA.toUpperCase().match(/.{2}/g) ?? []).join(':');
  const register = (extra: Partial<ApprovalItem> = {}) => {
    const base = item({ targetType: 'knowledge.source_register',
      requested: { bundle: { certificateSha256: SHA }, allowedNetworks: ['198.51.100.0/24', '203.0.113.0/24'], slug: 'notes' } });
    return {
      ...base,
      change: { ...base.change!, granteeType: null, granteePrincipalId: null, granteeHandle: null, targetId: SHA,
        spec: { ...base.change!.spec, before: { registered: false },
          facts: { name: 'Team notes', slug: 'notes', endpoint: 'https://notes.example.test/knowledge/search', allowedNetworks: ['198.51.100.0/24', '203.0.113.0/24'],
            certificateSha256: SHA, bundleSha256: 'cd'.repeat(32), endpointTrust: 'pinned', credentialReference: 'knowledge-source/notes',
            certificate: { sha256: SHA, subject: 'CN=notes.example.test', subjectAltName: 'DNS:notes.example.test',
              notBefore: '2026-10-01T00:00:00.000Z', notAfter: '2027-10-01T00:00:00.000Z' } } } },
      fingerprintConfirmation: { required: true as const, typedRequired: false },
      fieldDiff: [{ field: 'bundle', before: null, after: { certificateSha256: SHA } }, { field: 'slug', before: null, after: 'notes' }],
      ...extra,
    } as ApprovalItem;
  };

  test('the register drawer says what would be registered, never shows the raw bundle, and approves only once the fingerprint is confirmed', async () => {
    const onDecide = vi.fn();
    render(<MemoryRouter><ChangeRequestDetail approval={register()} mayDecide busy={false} onDecide={onDecide} /></MemoryRouter>);
    const facts = screen.getByLabelText('What this registration would record');
    expect(within(facts).getByText('https://notes.example.test/knowledge/search')).toBeInTheDocument();
    expect(within(facts).getByText(SHOWN)).toBeInTheDocument();
    expect(within(facts).getByText(/stays pinned for its whole life/)).toBeInTheDocument();
    expect(screen.getByText(/not from an agent.s message or this request/)).toBeInTheDocument();
    const region = screen.getByRole('region', { name: 'Before and after' });
    expect(within(region).queryByText('bundle')).not.toBeInTheDocument();
    const approve = screen.getByRole('button', { name: /^Approve/ });
    expect(approve).toBeDisabled();
    await userEvent.type(screen.getByLabelText(/^Fingerprint read from the host/), 'ff'.repeat(32));
    expect(screen.getByText(/does not match this certificate/)).toBeInTheDocument();
    expect(approve).toBeDisabled();
    await userEvent.clear(screen.getByLabelText(/^Fingerprint read from the host/));
    await userEvent.type(screen.getByLabelText(/^Fingerprint read from the host/), SHOWN);
    expect(approve).toBeEnabled();
    await userEvent.click(approve);
    expect(onDecide).toHaveBeenCalledWith(expect.objectContaining({
      decision: 'approve', editedChange: null, fingerprintConfirmation: { mode: 'typed', value: SHOWN } }));
  });

  test('a tick confirms when the item is not her own; dropping a network and renaming the slug are the only edits sent', async () => {
    const onDecide = vi.fn();
    render(<MemoryRouter><ChangeRequestDetail approval={register()} mayDecide busy={false} onDecide={onDecide} /></MemoryRouter>);
    await userEvent.click(screen.getByRole('checkbox', { name: '203.0.113.0/24' }));
    const slug = screen.getByLabelText(/^Slug/);
    await userEvent.clear(slug);
    await userEvent.type(slug, 'team-notes');
    await userEvent.click(screen.getByRole('checkbox', { name: /matches the one on the host/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Approve narrowed' }));
    expect(onDecide).toHaveBeenCalledWith(expect.objectContaining({
      decision: 'approve', editedChange: { allowedNetworks: ['198.51.100.0/24'], slug: 'team-notes' },
      fingerprintConfirmation: { mode: 'checked', value: SHA } }));
  });

  test('her own Account\'s request offers no tick: only a typed fingerprint approves it', async () => {
    render(<MemoryRouter><ChangeRequestDetail approval={register({ fingerprintConfirmation: { required: true, typedRequired: true } })}
      mayDecide busy={false} onDecide={vi.fn()} /></MemoryRouter>);
    expect(screen.queryByRole('checkbox', { name: /matches the one on the host/ })).not.toBeInTheDocument();
    expect(screen.getByText(/filed under your own Account: type the fingerprint/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Approve/ })).toBeDisabled();
  });

  test('the certificate drawer shows the current and the new fingerprint and takes no edit; without facts it is not approvable', async () => {
    const base = item({ targetType: 'knowledge.source_certificate', requested: { certificatePem: 'PEM', certificateSha256: SHA, expectedCurrentSha256: 'cd'.repeat(32) } });
    const certificate = { ...base, change: { ...base.change!, granteeType: null, granteePrincipalId: null, granteeHandle: null, targetId: P1,
      spec: { ...base.change!.spec, facts: { serviceId: P1, slug: 'notes', name: 'Team notes', currentCertificateSha256: 'cd'.repeat(32),
        certificate: { sha256: SHA, subject: 'CN=notes.example.test', subjectAltName: 'DNS:notes.example.test', notBefore: '2026-10-01T00:00:00.000Z', notAfter: '2027-10-01T00:00:00.000Z' } } } },
    fingerprintConfirmation: { required: true as const, typedRequired: false } } as ApprovalItem;
    const { unmount } = render(<MemoryRouter><ChangeRequestDetail approval={certificate} mayDecide busy={false} onDecide={vi.fn()} /></MemoryRouter>);
    const facts = screen.getByLabelText('What this replacement would record');
    expect(within(facts).getByText('Current fingerprint (as filed; re-checked at decide)')).toBeInTheDocument();
    expect(within(facts).getByText(SHOWN)).toBeInTheDocument();
    expect(within(facts).getByText((('cd'.repeat(32)).toUpperCase().match(/.{2}/g) ?? []).join(':'))).toBeInTheDocument();
    expect(screen.queryByLabelText(/^Slug/)).not.toBeInTheDocument();
    unmount();
    const bare = { ...certificate, change: { ...certificate.change!, spec: { ...certificate.change!.spec, facts: undefined } } } as ApprovalItem;
    render(<MemoryRouter><ChangeRequestDetail approval={bare} mayDecide busy={false} onDecide={vi.fn()} /></MemoryRouter>);
    await userEvent.click(screen.getByRole('checkbox', { name: /matches the one on the host/ }));
    expect(screen.getByRole('button', { name: /^Approve/ })).toBeDisabled();
  });
});

describe('a knowledge-source configuration change (KA-3, owner ruling E612, K-C6)', () => {
  const configurationItem = (extra: Partial<ApprovalItem> = {}, facts: Record<string, unknown> | null = {
    serviceId: P1, slug: 'notes', name: 'Team notes', fields: ['knowledgeCoreCredentialRef', 'knowledgeSubjectMode'],
    credentialReferences: ['notes/core', 'notes/next'],
  }): ApprovalItem => {
    const base = item({ targetType: 'knowledge.source_configuration',
      requested: { knowledgeCoreCredentialRef: 'notes/next', knowledgeSubjectMode: 'pairwise' } });
    return { ...base,
      change: { ...base.change!, granteeType: null, granteePrincipalId: null, granteeHandle: null, targetId: P1,
        spec: { ...base.change!.spec, before: { knowledgeCoreCredentialRef: 'notes/core', knowledgeSubjectMode: 'direct' }, facts: facts ?? undefined } },
      fieldDiff: [
        { field: 'knowledgeCoreCredentialRef', before: 'notes/core', after: 'notes/next' },
        { field: 'knowledgeSubjectMode', before: 'direct', after: 'pairwise' },
      ],
      relationships: { summary: 'no principal gains or loses anything', edges: [] },
      credentialReferences: [{ side: 'before', name: 'notes/core', resolves: true }, { side: 'after', name: 'notes/next', resolves: false }],
      ...extra } as ApprovalItem;
  };

  test('the drawer names the source, shows every field before and after and the reference names with whether they resolve; approve sends nothing else', async () => {
    const onDecide = vi.fn();
    render(<MemoryRouter><ChangeRequestDetail approval={configurationItem()} mayDecide busy={false} onDecide={onDecide} /></MemoryRouter>);
    expect(screen.getByRole('heading', { name: "Change a knowledge source's configuration" })).toBeInTheDocument();
    const facts = screen.getByLabelText('What this configuration change would set');
    expect(within(facts).getByText('Team notes')).toBeInTheDocument();
    expect(within(facts).getByText('notes/core: resolves on the server')).toBeInTheDocument();
    expect(within(facts).getByText('notes/next: does not resolve on the server')).toBeInTheDocument();
    const table = screen.getByRole('table', { name: 'Fields' });
    expect(within(table).getByText('knowledgeSubjectMode')).toBeInTheDocument();
    expect(within(table).getByText('pairwise')).toBeInTheDocument();
    expect(screen.getByText(/approved or denied as filed/)).toBeInTheDocument();
    expect(screen.queryByText(/Confirm the certificate fingerprint/)).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Approve as requested' }));
    expect(onDecide).toHaveBeenCalledTimes(1);
    const decision = onDecide.mock.calls[0][0];
    expect([decision.decision, decision.editedChange, decision.fingerprintConfirmation]).toEqual(['approve', null, undefined]);
  });

  test('without its facts it is not approvable (fail closed); an operator reads why she does not decide it', () => {
    const { unmount } = render(<MemoryRouter><ChangeRequestDetail approval={configurationItem({}, null)} mayDecide busy={false} onDecide={vi.fn()} /></MemoryRouter>);
    expect(screen.getByRole('button', { name: 'Approve as requested' })).toBeDisabled();
    unmount();
    const operator = configurationItem({ decidable: false,
      decisionRefusal: { code: 'APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR', message: 'a knowledge.source_configuration change is decided by a root session only' } });
    render(<MemoryRouter><ChangeRequestDetail approval={operator} mayDecide={false} busy={false} onDecide={vi.fn()} /></MemoryRouter>);
    expect(screen.getByText(/You do not decide this change: a knowledge.source_configuration change is decided by a root session only/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Approve/ })).not.toBeInTheDocument();
  });
});

describe('a request for a new source (KA-4 part C, owner rulings E622 and E629-E635)', () => {
  const NOTICE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const notice = (extra: Partial<ApprovalItem> = {}): ApprovalItem => {
    const base = item({ targetType: 'knowledge.source_register', requested: {} });
    return {
      ...base, id: NOTICE_ID, fieldDiff: [], relationships: null,
      change: { ...base.change!, granteeType: null, granteePrincipalId: null, granteeHandle: null, targetId: 'ef'.repeat(32),
        reason: 'Please register the team handbook source; it runs beside the wiki.',
        spec: { ...base.change!.spec, before: { registered: false }, requested: {} } },
      ...extra,
    } as ApprovalItem;
  };

  test('the drawer asks no fingerprint and offers no Approve: deny it, or register the source citing it', async () => {
    const onDecide = vi.fn();
    render(<MemoryRouter><ChangeRequestDetail approval={notice()} mayDecide busy={false} onDecide={onDecide} /></MemoryRouter>);
    expect(screen.getByRole('heading', { name: 'Request for a new source' })).toBeInTheDocument();
    expect(screen.getByText('Approving writes nothing: register the source citing this request, or deny it.')).toBeInTheDocument();
    expect(screen.getByRole('note', { name: /untrusted text/ })).toHaveTextContent('Please register the team handbook source');
    expect(screen.queryByRole('button', { name: /^Approve/ })).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/^Fingerprint read from the host/)).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Register this source' })).toHaveAttribute('href', `/admin/services?fulfils=${NOTICE_ID}`);
    expect(screen.getByText(NOTICE_ID)).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText(/^Denial reason/), 'not on this core');
    await userEvent.click(screen.getByRole('button', { name: 'Deny' }));
    expect(onDecide).toHaveBeenCalledWith(expect.objectContaining({ decision: 'deny', editedChange: null, denialReason: 'not on this core' }));
  });

  test('a fulfilled request says so and when, naming the source only when the server named it', () => {
    const decidedAt = '2026-11-01T18:00:00.000Z';
    const fulfilled = notice({ status: 'fulfilled', decidedAt, view: 'requester', decidable: false } as Partial<ApprovalItem>);
    const named = { ...fulfilled, change: { ...fulfilled.change!, appliedEffect: { fulfilledBy: { serviceId: P1, name: 'Team handbook' } } } } as ApprovalItem;
    const { unmount } = render(<MemoryRouter><ChangeRequestDetail approval={named} mayDecide={false} busy={false} onDecide={vi.fn()} /></MemoryRouter>);
    expect(screen.getByText('Fulfilled')).toBeInTheDocument();
    expect(screen.getByText('Team handbook')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Register this source' })).not.toBeInTheDocument();
    unmount();
    const unnamed = { ...fulfilled, change: { ...fulfilled.change!, appliedEffect: { fulfilledBy: {} } } } as ApprovalItem;
    render(<MemoryRouter><ChangeRequestDetail approval={unnamed} mayDecide={false} busy={false} onDecide={vi.fn()} /></MemoryRouter>);
    expect(screen.getByText('Fulfilled')).toBeInTheDocument();
    expect(screen.queryByText('Source')).not.toBeInTheDocument();
  });

  test('a register item WITH a bundle keeps the full drawer (the notice variant is for no bundle only)', () => {
    const full = item({ targetType: 'knowledge.source_register', requested: { bundle: { certificateSha256: 'ab'.repeat(32) }, slug: 'notes' } });
    render(<MemoryRouter><ChangeRequestDetail approval={full} mayDecide busy={false} onDecide={vi.fn()} /></MemoryRouter>);
    expect(screen.queryByRole('heading', { name: 'Request for a new source' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Approve/ })).toBeDisabled();
  });

  test('the dialog files the reason alone as a register change with an empty change', async () => {
    replies = [{ match: (url, method) => method === 'POST' && url.endsWith('/approvals/requests'), status: 202, body: { success: true, approval: { id: NOTICE_ID } } }];
    render(<MemoryRouter><RequestChangeDialog target={{ kind: 'new-source' }} onClose={vi.fn()} /></MemoryRouter>);
    const dialog = screen.getByRole('dialog', { name: 'Request a new source' });
    expect(within(dialog).queryByLabelText(/^Until \(UTC\)/)).not.toBeInTheDocument();
    const file = within(dialog).getByRole('button', { name: 'File the request' });
    await userEvent.type(within(dialog).getByLabelText(/^Which source, and why/), 'too short');
    expect(file).toBeDisabled();
    await userEvent.type(within(dialog).getByLabelText(/^Which source, and why/), ': the team handbook source, beside the wiki');
    await userEvent.click(file);
    await screen.findByText(/waits for an administrator to register the source/);
    const post = calls.find((entry) => entry.method === 'POST')!;
    expect(post.body).toEqual({ targetType: 'knowledge.source_register', change: {}, reason: 'too short: the team handbook source, beside the wiki' });
  });
});

describe('a knowledge.source_retire change (F2-MAIN S1, Check Note N4)', () => {
  test('the board retire decision page states it permanently removes Reports, Tasks and Skills from knowledge search and that retire is irreversible', async () => {
    const onDecide = vi.fn();
    const base = item({ targetType: 'knowledge.source_retire', requested: { action: 'retire', serviceId: P1, expectedRevision: 'rev-1', retirementReason: 'retiring board' } });
    const boardRetire: ApprovalItem = {
      ...base,
      fieldDiff: [{ field: 'status', before: 'active', after: 'retired' }],
      change: {
        ...base.change!,
        targetId: P1,
        spec: {
          ...base.change!.spec,
          before: { serviceId: P1, name: 'Board knowledge', slug: 'board', status: 'active' },
          requested: { action: 'retire', serviceId: P1, expectedRevision: 'rev-1', retirementReason: 'retiring board' },
          facts: {
            serviceId: P1,
            name: 'Board knowledge',
            slug: 'board',
            sourceKind: 'built-in',
            action: 'retire',
            ends: ['search queries against this knowledge source', 'the built-in board source indexing of Reports, Tasks and Skills'],
            irreversible: true,
            warning: 'Retiring or deleting the built-in board source permanently removes Reports, Tasks and Skills from knowledge search. Retire is irreversible.',
            removesFromKnowledgeSearch: ['Reports', 'Tasks', 'Skills'],
          },
        } as any,
      },
    };
    render(<MemoryRouter><ChangeRequestDetail approval={boardRetire} mayDecide busy={false} onDecide={onDecide} /></MemoryRouter>);
    expect(screen.getByRole('heading', { name: 'A knowledge source retired, deleted or version-retired' })).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Retiring or deleting the built-in board source permanently removes Reports, Tasks and Skills from knowledge search. Retire is irreversible.',
    );
    const facts = screen.getByLabelText('What retiring this knowledge source ends');
    expect(within(facts).getByText('Reports, Tasks, Skills')).toBeInTheDocument();
    expect(screen.getByText(/approved or denied as filed/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Approve as requested' }));
    expect(onDecide).toHaveBeenCalledTimes(1);
    expect(onDecide.mock.calls[0][0].editedChange).toBeNull();
  });
});

describe('an identity.terminate change (F2-MAIN T3d, Check Note N6)', () => {
  test('the terminate decision page shows the subtree count and whether the subtree holds the decider', async () => {
    const onDecide = vi.fn();
    const base = item({ targetType: 'identity.terminate', requested: { principalId: P1, reason: 'terminate account and connectors' } });
    const terminateApproval: ApprovalItem = {
      ...base,
      fieldDiff: [{ field: 'status', before: 'active', after: 'terminated' }],
      change: {
        ...base.change!,
        targetId: P1,
        spec: {
          ...base.change!.spec,
          before: { principalId: P1, handle: 'alice', status: 'active', subtreeCount: 3, subtreeHandles: ['alice', 'alice-conn', 'alice-agent'] },
          requested: { principalId: P1, status: 'terminated', reason: 'terminate account and connectors' },
          facts: {
            principalId: P1,
            handle: 'alice',
            subtreeCount: 3,
            holdsDecider: true,
            subtreePrincipalIds: [P1, P2, '33333333-3333-4333-8333-333333333333'],
            subtreeHandles: ['alice', 'alice-conn', 'alice-agent'],
          },
        } as any,
      },
    };
    render(<MemoryRouter><ChangeRequestDetail approval={terminateApproval} mayDecide busy={false} onDecide={onDecide} /></MemoryRouter>);
    expect(screen.getByRole('heading', { name: 'A principal terminated' })).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Warning: this termination cascades across 3 principal(s) and holds the deciding Account in its subtree.',
    );
    const facts = screen.getByLabelText('What terminating this principal cascades to');
    expect(within(facts).getByText('3')).toBeInTheDocument();
    expect(within(facts).getByText('yes')).toBeInTheDocument();
    expect(within(facts).getByText('alice, alice-conn, alice-agent')).toBeInTheDocument();
    expect(screen.getByText(/approved or denied as filed/)).toBeInTheDocument();
  });

  test('CC-2: renders Task content snapshot and forwards 11-field consentDigests on task.connector_selection approve', async () => {
    const user = userEvent.setup();
    const onDecide = vi.fn();
    const digests = {
      title: 'a'.repeat(64),
      description: 'b'.repeat(64),
      notes: 'c'.repeat(64),
      subtasks: 'd'.repeat(64),
      definitionOfDone: 'e'.repeat(64),
      constraints: 'f'.repeat(64),
      links: '0'.repeat(64),
      tags: '1'.repeat(64),
      personality: '2'.repeat(64),
      projectId: '3'.repeat(64),
      phaseId: '4'.repeat(64),
    };
    const selection = item({
      targetType: 'task.connector_selection',
      requested: { targetType: 'task', targetId: P1, role: 'implementer', serviceId: P2, consentDigests: null },
    });
    selection.change!.targetId = P2;
    selection.contentConsentSnapshot = {
      taskId: P1,
      currentDigest: '9'.repeat(64),
      fields: {
        title: { value: 'Snapshot Task Title', sha256: digests.title },
        description: { value: 'Snapshot Task Description', sha256: digests.description },
      },
      consentDigests: digests,
      requiredFields: Object.keys(digests),
    };
    render(<MemoryRouter><ChangeRequestDetail approval={selection} mayDecide busy={false} onDecide={onDecide} /></MemoryRouter>);
    expect(screen.getByText('Snapshot Task Title')).toBeInTheDocument();
    expect(screen.getByText('Snapshot Task Description')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Approve as requested/i }));
    expect(onDecide).toHaveBeenCalledWith(expect.objectContaining({ decision: 'approve', consentDigests: digests }));
  });

  test('X5 (§7, §18 row 20, E1369): renders task.execution_settings facts, Warrant decider notice, and selfApproved summary', () => {
    const req = item({
      targetType: 'task.execution_settings',
      requested: {
        role: 'implementer',
        serviceId: 'svc-new',
        unitRef: 'build-unit',
        unitInputs: { repo: 'nim/relayhall' },
        model: 'gpt-5',
        effort: 'high',
        executionWarrantId: P2,
      },
      selfCases: ['a'],
    });
    req.change!.spec.before = { role: 'implementer', serviceId: 'svc-old', unitRef: 'old-unit', model: 'm1', effort: 'low' };
    render(<MemoryRouter><ChangeRequestDetail approval={req} mayDecide busy={false} onDecide={vi.fn()} /></MemoryRouter>);
    expect(screen.getByRole('heading', { name: "A Task role's execution settings" })).toBeInTheDocument();
    expect(screen.getByText('Assignee')).toBeInTheDocument();
    expect(screen.getByText('build-unit')).toBeInTheDocument();
    expect(screen.getByText('repo: nim/relayhall')).toBeInTheDocument();
    expect(screen.getByText(/only someone who may pick this Warrant/i)).toBeInTheDocument();
    expect(screen.getByText(/approving records a self-approval/i)).toBeInTheDocument();

    cleanup();
    const decided = item({
      targetType: 'task.execution_settings',
      requested: { role: 'shepherd', effort: 'high' },
    });
    decided.change!.spec.before = { role: 'shepherd', effort: 'low' };
    decided.change!.spec.approved = { role: 'shepherd', effort: 'high' };
    decided.status = 'approved';
    decided.selfApproved = true;
    render(<MemoryRouter><ChangeRequestDetail approval={decided} mayDecide={false} busy={false} onDecide={vi.fn()} /></MemoryRouter>);
    expect(screen.getByText(/Self-approved/i)).toBeInTheDocument();
  });
});
