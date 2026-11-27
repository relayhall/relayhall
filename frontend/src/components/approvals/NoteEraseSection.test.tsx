// @vitest-environment jsdom
/**
 * THE NOTE ERASE SECTION (note erase design v1.4 sections 4.3, 4.4, 6 and 8
 * test 14; owner ruling E786 Q4 = B; E537): the request page and the decider's
 * drawer show the residual lines before the decision and after the run, the
 * order's state from `decision.noteErase`, the signed order only where the
 * session point read returns it AND the server says this viewer handles the
 * order, and a step-up form that posts the receipt envelope or one refusal
 * code to `POST /approvals/:id/erasure-receipt`, showing the API's error
 * codes plainly. Every reply below is what the API serves.
 */
import '@testing-library/jest-dom/vitest';
import axe from 'axe-core';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.setConfig({ testTimeout: 30_000 });

const calls: Array<{ url: string; method: string; body: any }> = [];
let replies: Array<{ match: (url: string, method: string) => boolean; status: number; body: unknown }> = [];
vi.mock('../../utils/auth', () => ({
  authenticatedFetch: vi.fn(async (input: string, init?: { method?: string; body?: string }) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    calls.push({ url, method, body: init?.body ? JSON.parse(init.body) : null });
    const reply = replies.find((candidate) => candidate.match(url, method));
    return new Response(JSON.stringify(reply?.body ?? { success: true }), { status: reply?.status ?? 200 });
  }),
}));

import { ChangeRequestDetail } from './ChangeRequestDetail';
import { NoteEraseSection, orderFileOf } from './NoteEraseSection';
import type { ApprovalItem } from './approvals';

const ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SOURCE = '3f0b7c5e-1a2b-4c3d-8e9f-0a1b2c3d4e5f';
const SHA = '6495cf08efec5e1af0fbbebc812dd303bea753732c22f21a4af2976e18c945a2';
const SIGNED = 'eyJhbGciOiJFZERTQSJ9.eyJyaWQiOiJ4In0.c2lnbmF0dXJl';
const CODES = ['order unsigned', 'order signature', 'erasure needs a tombstoned head: retire the live note first', 'order request_id mismatch'];
const RESIDUALS = [
  { key: 'receipt_residuals', text: "The source's erasure receipt residuals: write-ahead log, database backups, freed blocks, planner statistics and a standby window, until the backup deadline." },
  { key: 'host_snapshots', text: "Machine-level snapshots and whole-machine backups of the source's host, until they expire." },
  { key: 'governor_proposal_titles', text: "Every title this note had is still held in the source's write-proposal records. They are not erased." },
];
const EXP = '2026-11-16T12:00:00.000Z';

function approval(status: ApprovalItem['status'], over: Partial<ApprovalItem> = {}): ApprovalItem {
  return {
    id: ID, kind: 'change', status, requesterPrincipalId: 'p-admin', requesterHandle: 'admin', targetTaskId: null, targetTaskTitle: null,
    requestedScopes: [], requestedRules: [], approvedScopes: null, lapseReason: null, denialReason: null,
    requestedAt: '2026-11-09T10:00:00.000Z', pendingExpiresAt: null, collectExpiresAt: null,
    change: {
      targetType: 'knowledge.note_erase', targetId: SOURCE, targetObjects: null, granteeType: null, granteePrincipalId: null, granteeHandle: null,
      reason: 'The note holds data that must not be kept any longer.',
      spec: {
        type: 'knowledge.note_erase', before: { sourceId: SOURCE, refSha256: SHA, ownerAccountId: 'p-owner', compartment: 'cmp-1', firstCommitAt: '2026-11-01T08:00:00.000Z', filingArm: 'administrator' },
        requested: { erase: true, refSha256: SHA }, approved: status === 'pending' ? null : { erase: true, refSha256: SHA }, diff: null,
        facts: { filedBy: 'administrator' },
      },
      requestedLifetime: null, revertAt: null, revertedAt: null, appliedAt: null, appliedEffect: null, deciderStanding: null,
    } as any,
    view: 'decider', decidable: status === 'pending', ...over,
  } as ApprovalItem;
}

function view(over: Record<string, unknown> = {}) {
  return { orderState: 'pending', refusalCode: null, orderExpiresAt: null, receipt: null, residuals: RESIDUALS, refusalCodes: CODES,
    orderLifetimeSeconds: 604800, mayHandleOrder: true, ...over };
}

function serve(noteErase: Record<string, unknown>, signedOrder: string | null = null) {
  replies = [
    { match: (url, method) => method === 'GET' && url.endsWith(`/approvals/${ID}`), status: 200,
      body: { success: true, approval: { id: ID, change: { appliedEffect: signedOrder ? { order: { exp: 1, signedOrder } } : null } }, decision: { noteErase } } },
    ...replies,
  ];
}

beforeEach(() => { calls.length = 0; replies = []; });
afterEach(() => cleanup());

const residualItems = async () => {
  const list = await screen.findByRole('list', { name: 'What survives the erasure' });
  return within(list).getAllByRole('listitem').map((item) => item.textContent ?? '');
};

describe('the residual lines and the order state (design section 4.4, test 14)', () => {
  test('BEFORE the decision, in the decider drawer: all three residuals, the past titles line last, and the order is not yet signed', async () => {
    serve(view());
    render(<MemoryRouter><ChangeRequestDetail approval={approval('pending')} mayDecide busy={false} onDecide={vi.fn()} /></MemoryRouter>);
    const items = await residualItems();
    expect(items).toHaveLength(3);
    expect(items[2]).toContain('Every title this note had is still held');
    expect(items[0]).toContain('The backup deadline is set when the erasure runs.');
    expect(screen.getByText(/Not decided: no order exists/)).toBeInTheDocument();
    // The decider reads the note's facts: the ref sha prefix, the compartment, the first commit, the filer.
    expect(screen.getByText(`ref sha256 ${SHA.slice(0, 12)}…`)).toBeInTheDocument();
    expect(screen.getByText('cmp-1')).toBeInTheDocument();
    expect(screen.getByText('administrator')).toBeInTheDocument();
    expect(screen.queryByLabelText(/Signed order/)).toBeNull();
    expect(screen.queryByRole('button', { name: /Record with step-up/ })).toBeNull();
    expect(calls.filter((call) => call.method === 'GET').map((call) => call.url)).toEqual([`/api/approvals/${ID}`]);
  });

  test('AFTER the run: the residuals carry the backup and WAL-archive deadlines and the state is erased', async () => {
    serve(view({ orderState: 'erased', orderExpiresAt: EXP, receipt: {
      receiptId: 'rcpt-1', closedAt: '2026-11-09T10:05:00+00:00', backupDeadline: '2026-12-09T10:05:00+00:00', walArchiveDeadline: '2026-11-16T10:05:00+00:00',
    } }), SIGNED);
    render(<NoteEraseSection approval={approval('approved')} requestStepUp={vi.fn()} />);
    const items = await residualItems();
    expect(items[0]).toMatch(/Database backups taken before the erasure are held until 09\/12\/2026/);
    expect(items[0]).toMatch(/write-ahead log archive is held until 16\/11\/2026/);
    expect(items[2]).toContain('They are not erased.');
    expect(screen.getByText(/Erased: the run’s receipt rcpt-1 is recorded/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Record with step-up/ })).toBeNull();
  });

  test('refused shows its code; lapsed says a new request may be filed', async () => {
    serve(view({ orderState: 'refused', refusalCode: 'order request_id mismatch', orderExpiresAt: EXP }));
    const { unmount } = render(<NoteEraseSection approval={approval('approved')} />);
    expect(await screen.findByText(/Refused order request_id mismatch: the run refused the order/)).toBeInTheDocument();
    unmount();
    replies = [];
    serve(view({ orderState: 'lapsed', orderExpiresAt: EXP }));
    render(<NoteEraseSection approval={approval('approved')} />);
    expect(await screen.findByText(/Lapsed: the order expired at 16\/11\/2026/)).toBeInTheDocument();
  });
});

describe('the signed order: the owner, root and administrators only (design sections 4.3 and 6)', () => {
  test('a holder whose session read returns the order sees the order file and can copy it', async () => {
    const writeText = vi.fn(async () => undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    serve(view({ orderState: 'ordered', orderExpiresAt: EXP }), SIGNED);
    render(<NoteEraseSection approval={approval('approved')} requestStepUp={vi.fn()} />);
    const box = await screen.findByLabelText(/Signed order/);
    expect(box).toHaveValue(orderFileOf(SIGNED));
    expect(box).toHaveAttribute('readonly');
    await userEvent.click(screen.getByRole('button', { name: 'Copy the signed order' }));
    expect(writeText).toHaveBeenCalledWith(`{"signed_order":"${SIGNED}"}`);
    expect(await screen.findByRole('button', { name: 'Signed order copied' })).toBeInTheDocument();
  });

  test('a viewer the server does not name a holder never sees it, even if a token were in the read', async () => {
    serve(view({ orderState: 'ordered', orderExpiresAt: EXP, mayHandleOrder: false }), SIGNED);
    render(<NoteEraseSection approval={approval('approved')} requestStepUp={vi.fn()} />);
    await residualItems();
    expect(screen.queryByLabelText(/Signed order/)).toBeNull();
    expect(document.body.textContent).not.toContain(SIGNED);
    expect(screen.queryByRole('button', { name: /Record with step-up/ })).toBeNull();
  });

  test('a requester read (no token returned, flag absent) shows no order and no form', async () => {
    const { mayHandleOrder: _omit, ...rest } = view({ orderState: 'ordered', orderExpiresAt: EXP });
    serve(rest);
    render(<NoteEraseSection approval={approval('approved', { view: 'requester' })} requestStepUp={vi.fn()} />);
    await residualItems();
    expect(screen.queryByLabelText(/Signed order/)).toBeNull();
    expect(screen.queryByRole('button', { name: /Record with step-up/ })).toBeNull();
  });
});

describe('the receipt-or-refusal form (design section 4.3): step-up, the API call and its errors', () => {
  const stepUp = () => vi.fn((request: { action: string; targetId: string; onToken: (token: string) => void }) => { request.onToken('step-up-token'); });

  test('an envelope is posted as the API takes it, under a step-up bound to (knowledge.note.erasure.receipt, approval id)', async () => {
    serve(view({ orderState: 'ordered', orderExpiresAt: EXP }), SIGNED);
    replies.push({ match: (url, method) => method === 'POST' && url.endsWith(`/approvals/${ID}/erasure-receipt`), status: 200,
      body: { success: true, approvalId: ID, orderState: 'erased' } });
    const requestStepUp = stepUp();
    render(<NoteEraseSection approval={approval('approved')} requestStepUp={requestStepUp} />);
    const envelope = { request_id: ID, receipt_sha256: 'ab', additional_residuals: ['governor_proposal_titles'] };
    await userEvent.click(await screen.findByLabelText(/Receipt envelope/));
    await userEvent.paste(JSON.stringify(envelope));
    await userEvent.click(screen.getByRole('button', { name: 'Record with step-up' }));
    await waitFor(() => expect(calls.some((call) => call.method === 'POST')).toBe(true));
    expect(requestStepUp.mock.calls[0][0]).toMatchObject({ action: 'knowledge.note.erasure.receipt', targetId: ID });
    const post = calls.find((call) => call.method === 'POST')!;
    expect(post.url).toBe(`/api/approvals/${ID}/erasure-receipt`);
    expect(post.body).toEqual({ envelope, stepUpToken: 'step-up-token' });
    expect(await screen.findByText('The receipt is recorded.')).toBeInTheDocument();
    // The page reads the state again after the record.
    expect(calls.filter((call) => call.method === 'GET')).toHaveLength(2);
  });

  test('a refusal code is chosen from the closed list and posted as {request_id, refused}', async () => {
    serve(view({ orderState: 'ordered', orderExpiresAt: EXP }), SIGNED);
    replies.push({ match: (_url, method) => method === 'POST', status: 200, body: { success: true, orderState: 'refused' } });
    render(<NoteEraseSection approval={approval('approved')} requestStepUp={stepUp()} />);
    await userEvent.click(await screen.findByRole('radio', { name: /A refusal code/ }));
    const select = screen.getByLabelText(/Refusal code/);
    expect(within(select).getAllByRole('option').map((option) => option.textContent)).toEqual(['Choose the code', ...CODES]);
    await userEvent.selectOptions(select, 'erasure needs a tombstoned head: retire the live note first');
    await userEvent.click(screen.getByRole('button', { name: 'Record with step-up' }));
    await waitFor(() => expect(calls.some((call) => call.method === 'POST')).toBe(true));
    expect(calls.find((call) => call.method === 'POST')!.body).toEqual({
      refusal: { request_id: ID, refused: 'erasure needs a tombstoned head: retire the live note first' }, stepUpToken: 'step-up-token',
    });
  });

  test("the API's error code and message are shown plainly, and focus moves to them", async () => {
    serve(view({ orderState: 'ordered', orderExpiresAt: EXP }), SIGNED);
    replies.push({ match: (_url, method) => method === 'POST', status: 422,
      body: { error: 'Refused', code: 'RECEIPT_SHA256_MISMATCH', message: 'receipt_sha256 is not the sha256 of the canonical receipt', field: 'receipt_sha256' } });
    render(<NoteEraseSection approval={approval('approved')} requestStepUp={stepUp()} />);
    await userEvent.click(await screen.findByLabelText(/Receipt envelope/));
    await userEvent.paste('{"request_id":"x"}');
    await userEvent.click(screen.getByRole('button', { name: 'Record with step-up' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('RECEIPT_SHA256_MISMATCH: receipt_sha256 is not the sha256 of the canonical receipt (field receipt_sha256)');
    expect(alert).toHaveFocus();
  });

  test('text that is not a JSON object, or no chosen code, is refused here with no step-up and no call', async () => {
    serve(view({ orderState: 'refused', refusalCode: 'order signature', orderExpiresAt: EXP }), SIGNED);
    const requestStepUp = stepUp();
    render(<NoteEraseSection approval={approval('approved')} requestStepUp={requestStepUp} />);
    await userEvent.click(await screen.findByLabelText(/Receipt envelope/));
    await userEvent.paste('refused: order signature');
    await userEvent.click(screen.getByRole('button', { name: 'Record with step-up' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('not a JSON object');
    await userEvent.click(screen.getByRole('radio', { name: /A refusal code/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Record with step-up' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Choose the code the run printed.');
    expect(requestStepUp).not.toHaveBeenCalled();
    expect(calls.filter((call) => call.method === 'POST')).toHaveLength(0);
  });

  test('the keyboard reaches every control of the order and the form, in order', async () => {
    serve(view({ orderState: 'ordered', orderExpiresAt: EXP }), SIGNED);
    render(<NoteEraseSection approval={approval('approved')} requestStepUp={stepUp()} />);
    await screen.findByLabelText(/Receipt envelope/);
    const order = screen.getByLabelText(/Signed order/);
    order.focus();
    await userEvent.tab();
    expect(screen.getByRole('button', { name: 'Copy the signed order' })).toHaveFocus();
    await userEvent.tab();
    expect(screen.getByRole('radio', { name: /Its receipt envelope/ })).toHaveFocus();
    await userEvent.tab();
    expect(screen.getByLabelText(/Receipt envelope/)).toHaveFocus();
    await userEvent.tab();
    expect(screen.getByRole('button', { name: 'Record with step-up' })).toHaveFocus();
  });
});

describe('accessibility', () => {
  test('axe finds no violation before the decision or with the order and the form shown', async () => {
    serve(view());
    const { container, unmount } = render(<NoteEraseSection approval={approval('pending')} />);
    await residualItems();
    let result = await axe.run(container, { rules: { 'color-contrast': { enabled: false } } });
    expect(result.violations.map((violation) => violation.id)).toEqual([]);
    unmount();
    replies = [];
    serve(view({ orderState: 'ordered', orderExpiresAt: EXP }), SIGNED);
    const second = render(<NoteEraseSection approval={approval('approved')} requestStepUp={vi.fn()} />);
    await screen.findByLabelText(/Signed order/);
    result = await axe.run(second.container, { rules: { 'color-contrast': { enabled: false } } });
    expect(result.violations.map((violation) => violation.id)).toEqual([]);
  });
});

describe('DD-7: the same section for a knowledge.document_erase request (document door section 10)', () => {
  const docApproval = (status: ApprovalItem['status']) => {
    const item = approval(status);
    (item.change as any).targetType = 'knowledge.document_erase';
    (item.change as any).spec.type = 'knowledge.document_erase';
    return item;
  };
  const serveDocument = (documentErase: Record<string, unknown>) => {
    replies = [
      { match: (url, method) => method === 'GET' && url.endsWith(`/approvals/${ID}`), status: 200,
        body: { success: true, approval: { id: ID, change: { appliedEffect: null } }, decision: { documentErase } } },
      ...replies,
    ];
  };
  const STATEMENT = 'The record, its derived text, chunks, lexical rows and projections are erased; no copy remains reachable through this record.';

  test('the decider drawer renders the document view: the document noun, the statement, and no bytes line for the owner', async () => {
    serveDocument(view({ kind: 'document', statement: STATEMENT }));
    render(<MemoryRouter><ChangeRequestDetail approval={docApproval('pending')} mayDecide busy={false} onDecide={vi.fn()} /></MemoryRouter>);
    await residualItems();
    expect(screen.getByText(/Not decided: no order exists until the document’s owner approves/)).toBeInTheDocument();
    expect(screen.getByText(STATEMENT)).toBeInTheDocument();
    expect(screen.getByText('Document')).toBeInTheDocument();
    expect(screen.queryByText(/Bytes:/)).toBeNull();
    expect(screen.getByText('A knowledge document erased')).toBeInTheDocument();
  });

  test('root or an administrator reads the bytes line the API returns to it', async () => {
    serveDocument(view({ kind: 'document', statement: STATEMENT, orderState: 'erased', bytesStatus: 'bytes retained: referenced elsewhere',
      receipt: { receiptId: 'rcpt-2', closedAt: null, backupDeadline: null, walArchiveDeadline: null } }));
    render(<NoteEraseSection approval={docApproval('approved')} />);
    expect(await screen.findByText('bytes retained: referenced elsewhere')).toBeInTheDocument();
  });

  test('B1: a run whose post-erasure check failed reads as a verification warning, never as plain Erased, and offers no second record', async () => {
    serveDocument(view({ kind: 'document', statement: STATEMENT, orderState: 'erased_verification_failed', orderExpiresAt: EXP,
      receipt: { receiptId: 'rcpt-3', closedAt: '2026-11-11T10:05:00+00:00', backupDeadline: null, walArchiveDeadline: null,
        documentVerification: { status: 'failed', basis: 'before-erasure', failures: ['byte_length changed', 'digestion_state changed'] } } }));
    render(<NoteEraseSection approval={docApproval('approved')} requestStepUp={vi.fn()} />);
    const state = await screen.findByText(/Erased, with a verification warning/);
    expect(state.closest('[data-state]')).toHaveAttribute('data-state', 'erased_verification_failed');
    expect(state.textContent).toContain('rcpt-3');
    const warning = screen.getByRole('list', { name: 'What the source’s check found' });
    expect(within(warning).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['byte_length changed', 'digestion_state changed']);
    expect(screen.getByText(/baseline read before the erasure/)).toBeInTheDocument();
    expect(screen.queryByText(/^Erased: the run’s receipt/)).toBeNull();
    expect(screen.queryByRole('button', { name: /Record with step-up/ })).toBeNull();
    const results = await axe.run(document.body, { rules: { 'color-contrast': { enabled: false } } });
    expect(results.violations.map((v) => v.id)).toEqual([]);
  });

  test('B1: a verified run states its check passed beside Erased', async () => {
    serveDocument(view({ kind: 'document', statement: STATEMENT, orderState: 'erased', orderExpiresAt: EXP,
      receipt: { receiptId: 'rcpt-4', closedAt: null, backupDeadline: null, walArchiveDeadline: null,
        documentVerification: { status: 'verified', basis: 'none', failures: [] } } }));
    render(<NoteEraseSection approval={docApproval('approved')} />);
    expect(await screen.findByText(/Erased: the run’s receipt rcpt-4 is recorded/)).toBeInTheDocument();
    expect(screen.getByText(/The source’s check of the document after the erasure passed/)).toBeInTheDocument();
  });
});
