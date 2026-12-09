// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';

import { authenticatedFetch } from '../../utils/auth';
import { RequestChangeDrawer, RequestChangeDrawerButton } from './RequestChangeDrawer';
import { chooseIdentityValue } from '../principals/identityPickerTestUtils';

vi.mock('../../utils/auth', () => ({ authenticatedFetch: vi.fn() }));
vi.mock('../../hooks/usePrincipals', () => ({
  useMyPrincipal: () => ({
    me: { id: '11111111-1111-4111-8111-111111111111', handle: 'requester', kind: 'human', status: 'active' },
  }),
  usePrincipals: () => ({
    principals: [
      { id: '11111111-1111-4111-8111-111111111111', handle: 'requester', kind: 'human', status: 'active' },
      { id: '22222222-2222-4222-8222-222222222222', handle: 'reviewer', kind: 'human', status: 'active' },
      { id: '33333333-3333-4333-8333-333333333333', handle: 'disabled-user', kind: 'human', status: 'disabled' },
      { id: '44444444-4444-4444-8444-444444444444', handle: 'notes-service', kind: 'service', status: 'active' },
    ],
  }),
}));

const mockFetch = vi.mocked(authenticatedFetch);

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response;
}

const PHASE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const TASK_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const REPORT_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const SKILL_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const PERSONALITY_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const PROJECT_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const CREDENTIAL_ID = '99999999-9999-4999-8999-999999999999';
const APPROVAL_ID = '12345678-1234-4234-8234-1234567890ab';

beforeEach(() => {
  mockFetch.mockReset();
});

afterEach(() => {
  cleanup();
});

describe('RequestChangeDrawer (T3 S9)', () => {
  test('Phase edit form entry: previews phase targets, hides disabled principals, and files phase.goal or phase.default_verifier', async () => {
    const calls: Array<{ url: string; method: string; body?: unknown }> = [];
    mockFetch.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url, method, body });
      if (url.includes('/approvals/requests/preview')) {
        return jsonResponse({
          success: true,
          requestable: [
            { targetType: 'phase.goal', grantees: 'none', fields: ['goal'], bound: {}, deciders: [{ standing: 'owner', rule: 'Root, an administrator, or the Project owner.' }] },
            { targetType: 'phase.default_verifier', grantees: 'none', fields: ['defaultVerifierPrincipalId'], bound: {}, deciders: [{ standing: 'owner', rule: 'Root, an administrator, or the Project owner.' }] },
          ],
          refused: [],
        });
      }
      if (url.endsWith('/approvals/requests') && method === 'POST') {
        return jsonResponse({ success: true, approval: { id: APPROVAL_ID } }, 202);
      }
      return jsonResponse({ success: true });
    });

    render(
      <MemoryRouter>
        <RequestChangeDrawerButton target={{ kind: 'phase', phaseId: PHASE_ID, phaseName: 'Phase 1', initialGoal: 'Old goal' }} />
      </MemoryRouter>,
    );

    await userEvent.click(screen.getByRole('button', { name: 'Request a change' }));
    const dialog = await screen.findByRole('dialog', { name: 'Request a change' });
    await within(dialog).findByText(/Who decides: Root, an administrator, or the Project owner\./);

    await userEvent.selectOptions(within(dialog).getByLabelText(/What to request/), 'phase.default_verifier');
    const verifierSelect = within(dialog).getByLabelText('Default Verifier');
    expect(within(verifierSelect).queryByText('disabled-user')).not.toBeInTheDocument();
    chooseIdentityValue(verifierSelect, '22222222-2222-4222-8222-222222222222');

    await userEvent.type(within(dialog).getByLabelText(/^Reason/), 'Assign reviewer as the default Verifier for Phase 1.');
    await userEvent.click(within(dialog).getByRole('button', { name: 'File the request' }));

    await within(dialog).findByText(/Filed\. Request 12345678 waits for a decision/);
    const post = calls.find((c) => c.method === 'POST');
    expect(post?.body).toEqual({
      targetType: 'phase.default_verifier',
      targetId: PHASE_ID,
      change: { defaultVerifierPrincipalId: '22222222-2222-4222-8222-222222222222' },
      reason: 'Assign reviewer as the default Verifier for Phase 1.',
    });
  });

  test('Task detail rail entry: files task.roles, task.account_owner, or task.access', async () => {
    const calls: Array<{ url: string; method: string; body?: unknown }> = [];
    mockFetch.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url, method, body });
      if (url.includes('/approvals/requests/preview')) {
        return jsonResponse({
          success: true,
          requestable: [
            { targetType: 'task.roles', grantees: 'none', fields: ['shepherdPrincipalId', 'verifierPrincipalId'], bound: {}, deciders: [{ standing: 'owner', rule: 'Root, an administrator, or the Task owner.' }] },
            { targetType: 'task.access', grantees: 'none', fields: ['restricted'], bound: {}, deciders: [{ standing: 'owner', rule: 'Root, an administrator, or the Task owner.' }] },
          ],
          refused: [{ targetType: 'task.account_owner', code: 'REQUEST_STANDING_NONE' }],
        });
      }
      if (url.endsWith('/approvals/requests') && method === 'POST') {
        return jsonResponse({ success: true, approval: { id: APPROVAL_ID } }, 202);
      }
      return jsonResponse({ success: true });
    });

    render(
      <MemoryRouter>
        <RequestChangeDrawer target={{ kind: 'task', taskId: TASK_ID, taskTitle: 'Inspect rail' }} onClose={vi.fn()} />
      </MemoryRouter>,
    );

    const dialog = await screen.findByRole('dialog', { name: 'Request a change' });
    await userEvent.selectOptions(within(dialog).getByLabelText(/What to request/), 'task.account_owner');
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('You cannot request this here (REQUEST_STANDING_NONE).');

    await userEvent.selectOptions(within(dialog).getByLabelText(/What to request/), 'task.access');
    await userEvent.type(within(dialog).getByLabelText(/^Reason/), 'Restrict this Task to explicit grants during the audit.');
    await userEvent.click(within(dialog).getByRole('button', { name: 'File the request' }));

    await within(dialog).findByText(/Filed\. Request 12345678/);
    const post = calls.find((c) => c.method === 'POST');
    expect(post?.body).toEqual({
      targetType: 'task.access',
      targetId: TASK_ID,
      change: { restricted: true },
      reason: 'Restrict this Task to explicit grants during the audit.',
    });
  });

  test('Report detail, Skill modal, Personality page, Charter page, Identity page, and My connections Advanced File a request instead', async () => {
    const calls: Array<{ url: string; method: string; body?: unknown }> = [];
    mockFetch.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url, method, body });
      if (url.includes('/approvals/requests/preview')) {
        return jsonResponse({
          success: true,
          requestable: [
            { targetType: 'report.visibility', grantees: 'none', fields: ['visibility'], bound: {}, deciders: [{ standing: 'owner', rule: 'Root, an administrator, or the Report owner.' }] },
            { targetType: 'grant.rows', grantees: 'self', fields: ['rules', 'expiresAt'], bound: { verbs: ['read', 'use'] }, deciders: [{ standing: 'root', rule: 'Root or an administrator.' }] },
            { targetType: 'charter.revision', grantees: 'none', fields: ['content'], bound: {}, deciders: [{ standing: 'owner', rule: 'Root, an administrator, or the Project owner.' }] },
            { targetType: 'credential.scopes', grantees: 'none', fields: ['scopes'], bound: {}, deciders: [{ standing: 'root', rule: 'Root or an administrator.' }] },
          ],
          refused: [],
        });
      }
      if (url.endsWith('/approvals/requests') && method === 'POST') {
        return jsonResponse({ success: true, approval: { id: APPROVAL_ID } }, 202);
      }
      return jsonResponse({ success: true });
    });

    // 1. Report detail
    const { unmount: u1 } = render(
      <MemoryRouter>
        <RequestChangeDrawer target={{ kind: 'report', reportId: REPORT_ID, reportTitle: 'Audit summary' }} onClose={vi.fn()} />
      </MemoryRouter>,
    );
    await userEvent.type(screen.getByLabelText(/^Reason/), 'Open this standalone Report to shared visibility.');
    await userEvent.click(screen.getByRole('button', { name: 'File the request' }));
    await screen.findByText(/Filed\. Request 12345678/);
    expect(calls.filter((c) => c.method === 'POST').pop()?.body).toEqual({
      targetType: 'report.visibility',
      targetId: REPORT_ID,
      change: { visibility: 'shared' },
      reason: 'Open this standalone Report to shared visibility.',
    });
    u1();

    // 2. Skill modal & Personality page
    const { unmount: u2 } = render(
      <MemoryRouter>
        <RequestChangeDrawer target={{ kind: 'personality', personalityId: PERSONALITY_ID, personalityName: 'Calm' }} onClose={vi.fn()} />
      </MemoryRouter>,
    );
    expect(screen.getByText(/A use grant on a Personality lets session-brief compilation inline its text/)).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText(/^Reason/), 'Need a use grant on this Personality for the Task brief.');
    await userEvent.click(screen.getByRole('button', { name: 'File the request' }));
    await screen.findByText(/Filed\. Request 12345678/);
    u2();

    // 3. My connections Advanced: File a request instead (credential.scopes)
    const { unmount: u3 } = render(
      <MemoryRouter>
        <RequestChangeDrawerButton
          label="File a request instead"
          target={{ kind: 'credential', credentialId: CREDENTIAL_ID, initialScopes: ['tasks:read', 'tasks:write'] }}
        />
      </MemoryRouter>,
    );
    await userEvent.click(screen.getByRole('button', { name: 'File a request instead' }));
    await userEvent.type(screen.getByLabelText(/^Reason/), 'The Connector needs tasks:write to update progress.');
    await userEvent.click(screen.getByRole('button', { name: 'File the request' }));
    await screen.findByText(/Filed\. Request 12345678/);
    expect(calls.filter((c) => c.method === 'POST').pop()?.body).toEqual({
      targetType: 'credential.scopes',
      targetId: CREDENTIAL_ID,
      change: { scopes: ['tasks:read', 'tasks:write'] },
      reason: 'The Connector needs tasks:write to update progress.',
    });
    u3();

    // 4. Skill modal target
    const { unmount: u4 } = render(
      <MemoryRouter>
        <RequestChangeDrawer target={{ kind: 'skill', skillId: SKILL_ID, skillName: 'deploy-helper' }} onClose={vi.fn()} />
      </MemoryRouter>,
    );
    await userEvent.type(screen.getByLabelText(/^Reason/), 'Need read access to the deploy-helper Skill.');
    await userEvent.click(screen.getByRole('button', { name: 'File the request' }));
    await screen.findByText(/Filed\. Request 12345678/);
    u4();

    // 5. Charter page target
    const { unmount: u5 } = render(
      <MemoryRouter>
        <RequestChangeDrawer target={{ kind: 'charter', projectId: PROJECT_ID, projectName: 'Garden', initialContent: '# Charter v2' }} onClose={vi.fn()} />
      </MemoryRouter>,
    );
    await userEvent.type(screen.getByLabelText(/^Reason/), 'Propose Charter v2 with updated standing directives.');
    await userEvent.click(screen.getByRole('button', { name: 'File the request' }));
    await screen.findByText(/Filed\. Request 12345678/);
    expect(calls.filter((c) => c.method === 'POST').pop()?.body).toEqual({
      targetType: 'charter.revision',
      targetId: PROJECT_ID,
      change: { content: '# Charter v2' },
      reason: 'Propose Charter v2 with updated standing directives.',
    });
    u5();
  });
});
