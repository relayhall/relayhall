// @vitest-environment jsdom
/**
 * The requester flag of a Connector credential (CLI step-up design C15,
 * section 7.2; slice CS-3): the control shows the state the board reports,
 * and changes it only through the dashboard's own step-up bound to
 * ('credential.cli_handoff_requester', this credential), posting exactly
 * { enabled, stepUpToken } to the shipped route.
 */
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CliHandoffRequesterControl } from './CliHandoffRequesterControl';
import type { ConnectionCredential } from '../../types/connections';

vi.setConfig({ testTimeout: 30_000 });

/** The action the shipped route consumes, read from the route itself (never from the control under test). */
const ROUTE_ACTION = /export const CLI_HANDOFF_REQUESTER_STEP_UP_ACTION = '([^']+)';/.exec(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../../../backend/src/routes/credentials.ts'), 'utf-8'))?.[1];

const mocks = vi.hoisted(() => ({ authenticatedFetch: vi.fn() }));
vi.mock('../../utils/auth', () => ({ authenticatedFetch: mocks.authenticatedFetch }));

const CREDENTIAL_ID = '6f708192-a3b4-4c5d-8e6f-708192a3b4c5';
const credential = (over: Partial<ConnectionCredential> = {}): ConnectionCredential => ({
  id: CREDENTIAL_ID, keyId: 'k1', label: 'laptop key', scopes: ['tasks:read'], transport: 'api', createdAt: null, expiresAt: null,
  revokedAt: null, lastUsedAt: null, graceUntil: null, revealCount: 0, revealable: false, state: 'live', cliHandoffRequesterAt: null,
  ...over,
});

const reply = (status: number, body: unknown) => Promise.resolve({ ok: status < 300, status, json: () => Promise.resolve(body) } as unknown as Response);
let posts: Array<{ url: string; body: unknown }> = [];

beforeEach(() => {
  posts = [];
  mocks.authenticatedFetch.mockReset();
  mocks.authenticatedFetch.mockImplementation((url: string, init?: RequestInit) => {
    if (url === '/api/auth/step-up/methods') return reply(200, { methods: ['password'] });
    if (url === '/api/auth/step-up') {
      const body = JSON.parse(String(init?.body));
      return reply(200, { success: true, stepUpToken: `rhsu_for_${body.action}_${body.targetId}` });
    }
    if (url === `/api/credentials/${CREDENTIAL_ID}/cli-handoff-requester`) {
      posts.push({ url, body: JSON.parse(String(init?.body)) });
      return reply(200, { success: true, credentialId: CREDENTIAL_ID, cliHandoffRequesterAt: '2026-11-02T10:00:00.000Z' });
    }
    return reply(404, {});
  });
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe('the CLI hand-off requester control', () => {
  test('says the credential may not ask, and enabling it is a step-up bound to this credential', async () => {
    expect(ROUTE_ACTION).toBe('credential.cli_handoff_requester');
    const changed = vi.fn();
    const user = userEvent.setup();
    const { container } = render(<CliHandoffRequesterControl credential={credential()} connectionName="Terminal" onChanged={changed} />);
    expect(screen.getByText('This credential may not ask for CLI hand-offs.')).toBeInTheDocument();
    const results = await axe.run(container, { rules: { 'color-contrast': { enabled: false } }, resultTypes: ['violations'] });
    expect(results.violations.map((v) => v.id)).toEqual([]);
    await user.click(screen.getByRole('button', { name: 'Allow it to ask' }));
    const dialog = await screen.findByRole('dialog');
    await user.type(await within(dialog).findByLabelText('Password'), 'pw');
    await user.click(within(dialog).getByRole('button', { name: 'Continue' }));
    await screen.findByText(/may now ask for CLI hand-offs/);
    expect(posts).toEqual([{
      url: `/api/credentials/${CREDENTIAL_ID}/cli-handoff-requester`,
      body: { enabled: true, stepUpToken: `rhsu_for_${ROUTE_ACTION}_${CREDENTIAL_ID}` },
    }]);
    expect(changed).toHaveBeenCalledTimes(1);
  });

  test('an enabled credential shows since when, and is turned off the same way', async () => {
    const user = userEvent.setup();
    render(<CliHandoffRequesterControl credential={credential({ cliHandoffRequesterAt: '2026-10-30T08:00:00.000Z' })} connectionName="Terminal" onChanged={vi.fn()} />);
    expect(screen.getByText(/This credential may ask for CLI hand-offs, since/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Stop it asking' }));
    const dialog = await screen.findByRole('dialog');
    await user.type(await within(dialog).findByLabelText('Password'), 'pw');
    await user.click(within(dialog).getByRole('button', { name: 'Continue' }));
    await screen.findByText(/can no longer ask for CLI hand-offs/);
    expect(posts.map((post) => (post.body as { enabled: boolean }).enabled)).toEqual([false]);
  });

  test('a credential that is not live cannot be enabled', () => {
    render(<CliHandoffRequesterControl credential={credential({ state: 'revoked' })} connectionName="Terminal" onChanged={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'Allow it to ask' })).toBeDisabled();
  });

  test('a break-glass or bearer refusal is said plainly', async () => {
    mocks.authenticatedFetch.mockImplementation((url: string) => {
      if (url === '/api/auth/step-up/methods') return reply(200, { methods: ['password'] });
      if (url === '/api/auth/step-up') return reply(200, { success: true, stepUpToken: 'rhsu_x' });
      return reply(403, { code: 'SESSION_ONLY' });
    });
    const user = userEvent.setup();
    render(<CliHandoffRequesterControl credential={credential()} connectionName="Terminal" onChanged={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: 'Allow it to ask' }));
    const dialog = await screen.findByRole('dialog');
    await user.type(await within(dialog).findByLabelText('Password'), 'pw');
    await user.click(within(dialog).getByRole('button', { name: 'Continue' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Sign in with your own account');
  });
});
