// @vitest-environment jsdom
/**
 * StepUpDialog — the W95 grace path and batch binding (card 0ea090b2; design
 * v1.4 G7a and section 4.4; owner ruling E988).
 *  - When the board offers a reusable sign-in for a listed approval, the dialog
 *    shows the request in full and "Using your sign-in from …", and one Approve
 *    asks for a grace token with the server's digest: no sign-in window, no
 *    countdown, no password field.
 *  - Without the board's offer, or for a caller that did not ask for grace,
 *    the dialog is exactly the ordinary one.
 *  - A refused grace mint falls back to signing in; a changed request says so.
 *  - A batch sign-in sends its manifest and hands back one token per item.
 */
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import axe from 'axe-core';

vi.setConfig({ testTimeout: 30_000 });

const fetchCalls: Array<{ url: string; options?: RequestInit }> = [];
const replies = new Map<string, { status?: number; body: unknown }>();
vi.mock('../../utils/auth', () => ({
  authenticatedFetch: vi.fn(async (url: string, options?: RequestInit) => {
    fetchCalls.push({ url, options });
    const keys = [...replies.keys()].sort((a, b) => b.length - a.length);
    const key = keys.find((candidate) => url.endsWith(candidate));
    const reply = key ? replies.get(key)! : { body: { success: true } };
    const status = reply.status ?? 200;
    return { ok: status < 400, status, json: async () => reply.body };
  }),
}));

import { StepUpDialog } from './StepUpDialog';

const DIGEST = 'a'.repeat(64);
const soon = () => new Date(Date.now() + 80_000).toISOString();
const signedAt = () => new Date(Date.now() - 40_000).toISOString();

function renderGrace(withGrace = true) {
  const onToken = vi.fn();
  const onCancel = vi.fn();
  render(
    <StepUpDialog action="approval.decide" targetId="approval-1" description="Approve the Phase goal change."
      onToken={onToken} onCancel={onCancel}
      {...(withGrace ? { grace: { decisionDigest: DIGEST, request: <p>The request in full: goal before and after</p> } } : {})} />,
  );
  return { onToken, onCancel };
}

const bodies = (suffix: string) => fetchCalls.filter((c) => c.url.endsWith(suffix) && c.options?.method === 'POST')
  .map((c) => JSON.parse(String(c.options?.body)));

beforeEach(() => {
  fetchCalls.length = 0;
  replies.clear();
});
afterEach(() => cleanup());

describe('the grace confirmation', () => {
  test('a live anchor shows the request in full and approves with one click, with no sign-in window', async () => {
    replies.set('/auth/step-up/methods', { body: { success: true, methods: ['sso'], preferred: 'sso', grace: { expiresAt: soon(), authenticatedAt: signedAt() } } });
    replies.set('/auth/step-up', { body: { success: true, method: 'grace', provenance: 'grace', stepUpToken: 'rhsu_grace' } });
    const open = vi.spyOn(window, 'open');
    const { onToken } = renderGrace();
    expect(await screen.findByText('The request in full: goal before and after')).toBeInTheDocument();
    expect(screen.getByText(/Using your sign-in from .* left\)\./)).toBeInTheDocument();
    expect(screen.queryByLabelText('Password')).not.toBeInTheDocument();
    expect(screen.queryByText('Continue with single sign-on')).not.toBeInTheDocument();
    expect(screen.queryByRole('timer')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(onToken).toHaveBeenCalledWith('rhsu_grace'));
    expect(bodies('/auth/step-up')).toEqual([{ method: 'grace', action: 'approval.decide', targetId: 'approval-1', decisionDigest: DIGEST }]);
    expect(open).not.toHaveBeenCalled();
    open.mockRestore();
  });

  test('without the board offer, or without asking for grace, the dialog is the ordinary one', async () => {
    replies.set('/auth/step-up/methods', { body: { success: true, methods: ['password'], preferred: 'password' } });
    renderGrace();
    expect(await screen.findByLabelText('Password')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
    cleanup();
    replies.set('/auth/step-up/methods', { body: { success: true, methods: ['password'], preferred: 'password', grace: { expiresAt: soon(), authenticatedAt: signedAt() } } });
    renderGrace(false);
    expect(await screen.findByLabelText('Password')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
  });

  test('a refused grace mint falls back to signing in, and a changed request says so', async () => {
    replies.set('/auth/step-up/methods', { body: { success: true, methods: ['password'], preferred: 'password', grace: { expiresAt: soon(), authenticatedAt: signedAt() } } });
    replies.set('/auth/step-up', { status: 403, body: { code: 'STEP_UP_GRACE_UNAVAILABLE', reason: 'window_passed' } });
    const { onToken } = renderGrace();
    await userEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    expect(await screen.findByLabelText('Password')).toBeInTheDocument();
    expect(screen.getByText('Your recent sign-in cannot be used for this request, so confirm it is you.')).toBeInTheDocument();
    expect(onToken).not.toHaveBeenCalled();
    cleanup();
    replies.set('/auth/step-up', { status: 409, body: { code: 'APPROVAL_CHANGED_SINCE_SHOWN' } });
    renderGrace();
    await userEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('This request changed after you saw it. Close this and review it again.');
  });

  test('the grace confirmation is axe-clean', async () => {
    replies.set('/auth/step-up/methods', { body: { success: true, methods: ['sso'], preferred: 'sso', grace: { expiresAt: soon(), authenticatedAt: signedAt() } } });
    renderGrace();
    await screen.findByRole('button', { name: 'Approve' });
    const results = await axe.run(document.body, { rules: { region: { enabled: false }, 'color-contrast': { enabled: false } } });
    expect(results.violations.map((v) => v.id)).toEqual([]);
  });
});

describe('a batch sign-in', () => {
  test('sends its manifest with the password and hands back one token per item', async () => {
    replies.set('/auth/step-up/methods', { body: { success: true, methods: ['password'], preferred: 'password' } });
    replies.set('/auth/step-up', { body: { success: true, provenance: 'batch', manifestHash: 'b'.repeat(64),
      batch: [{ approvalId: 'a1', stepUpToken: 'rhsu_1' }, { approvalId: 'a2', stepUpToken: 'rhsu_2' }] } });
    const onTokens = vi.fn();
    const manifest = [{ approvalId: 'a1', decisionDigest: DIGEST }, { approvalId: 'a2', decisionDigest: 'c'.repeat(64) }];
    render(<StepUpDialog action="approval.decide_batch" targetId={'b'.repeat(64)} description="Approve these 2."
      onToken={vi.fn()} onCancel={vi.fn()} batch={{ manifest, onTokens }} />);
    await userEvent.type(await screen.findByLabelText('Password'), 'secret');
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(onTokens).toHaveBeenCalledWith([{ approvalId: 'a1', stepUpToken: 'rhsu_1' }, { approvalId: 'a2', stepUpToken: 'rhsu_2' }]));
    expect(bodies('/auth/step-up')).toEqual([{ password: 'secret', action: 'approval.decide_batch', targetId: 'b'.repeat(64), manifest }]);
  });
});
