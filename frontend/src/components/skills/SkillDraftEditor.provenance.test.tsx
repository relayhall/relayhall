// @vitest-environment jsdom
/*
 * Card f87776ad (owner ruling D37(d)). A human session's "New draft -> Save
 * immutable draft" answered 409 SKILL_LIFECYCLE_CONFLICT because the form
 * inherited the provenance of the Version it was pre-filled from: a Skill whose
 * current Version a Connector drafted ("agent-drafted") preselected Agent-drafted
 * for a human, which the server never accepts from a human creator. These tests
 * pin the default to the SESSION's kind and keep the illegal option out.
 *
 * Design SK-S2 moved the editor out of the Skill pop-up into SkillDraftEditor,
 * drawn by the create page (/skills/new) and the New-draft page
 * (/skills/:id/draft); the five assertions are carried over unchanged against
 * it (the pages' own write guard is proved in SkillDetailPage.test.tsx).
 */
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { authenticatedFetch } from '../../utils/auth';
import type { Skill, SkillVersion } from '../../types/skill';
import { SkillDraftEditor } from './SkillDraftEditor';

vi.mock('../../utils/auth', () => ({ authenticatedFetch: vi.fn() }));
vi.setConfig({ testTimeout: 30_000 });

const fetchMock = vi.mocked(authenticatedFetch);
afterEach(() => { cleanup(); vi.resetAllMocks(); });

const REVISION = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SKILL_ID = '5a1f0c3e-2b4d-4e6f-8a9b-0c1d2e3f4a5b';
const SKILL_MD = '---\nname: connector-bootstrap\ndescription: Bootstrap a Connector\n---\n\nConnect first.\n';
const agentDrafted: SkillVersion = {
  id: 'v1', skill_id: SKILL_ID, version: 1, content_sha256: 'a'.repeat(64), description: 'Bootstrap a Connector',
  category: null, tags: [], config: {}, provenance: 'agent-drafted', source_uri: null,
  created_by_principal_id: 'connector-1', created_at: '2026-10-08T20:00:00.000Z', status: 'published',
  status_note: null, status_changed_at: '2026-10-08T20:00:00.000Z', skill_md: SKILL_MD,
};
const skill = {
  id: SKILL_ID, name: 'connector-bootstrap', is_global: false, current_published_version_id: 'v1', revision: REVISION,
  created_at: agentDrafted.created_at, updated_at: agentDrafted.created_at, current_version: agentDrafted,
  published_version: agentDrafted, version: 1, status: 'published', category: null,
  description: agentDrafted.description, tags: [], config: {}, provenance: 'agent-drafted', content_sha256: agentDrafted.content_sha256,
} as Skill;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
type Writes = Array<{ url: string; method: string; headers: Record<string, string>; body: Record<string, unknown> }>;

function serve(kind: 'human' | 'service' | null, write: (body: Record<string, unknown>) => Response = () =>
  json({ success: true, skill }, 201)): Writes {
  const writes: Writes = [];
  fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method || 'GET';
    if (url.endsWith('/principals/me')) {
      return kind ? json({ success: true, principal: { id: 'me', handle: 'ada', kind, status: 'active' }, scopes: ['root'] })
        : json({ success: false, error: 'No principal' }, 404);
    }
    if (method === 'PUT' || method === 'POST') {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      writes.push({ url, method, headers: init?.headers as Record<string, string>, body });
      return write(body);
    }
    throw new Error(`unexpected fetch: ${method} ${url}`);
  });
  return writes;
}

const offered = (select: HTMLElement) => within(select).getAllByRole('option').map(option => option.textContent);

/** The New-draft page's editor, pre-filled from the Connector's Version. */
function openNewDraft(onSaved = vi.fn(), onCancel = vi.fn()) {
  const user = userEvent.setup();
  const view = render(<SkillDraftEditor mode="draft" skill={skill} source={agentDrafted} onSaved={onSaved} onCancel={onCancel} />);
  // The pre-filled SKILL.md is the Connector's.
  expect((screen.getByLabelText('Complete SKILL.md *') as HTMLTextAreaElement).value).toContain('Connect first.');
  return { user, onSaved, onCancel, view };
}

test('a human session drafts from an agent-drafted Version as human-authored, in one click', async () => {
  const writes = serve('human');
  const { user, onSaved } = openNewDraft();
  const select = screen.getByLabelText('Provenance') as HTMLSelectElement;
  // The red proof on main: this read 'agent-drafted', the loaded Version's provenance.
  expect(select.value).toBe('human-authored');
  await waitFor(() => expect(offered(select)).toEqual(['Human-authored', 'Imported']));
  expect(select.value).toBe('human-authored');
  await user.click(screen.getByRole('button', { name: 'Save immutable draft' }));
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  expect(writes).toHaveLength(1);
  expect(writes[0]).toEqual(expect.objectContaining({ method: 'PUT', url: expect.stringMatching(new RegExp(`/skills/${SKILL_ID}$`)) }));
  expect(writes[0].headers['If-Match']).toBe(REVISION);
  expect(writes[0].body.provenance).toBe('human-authored');
  expect(screen.queryByText(/Illegal Skill lifecycle change/)).not.toBeInTheDocument();
});

test('a human session creating a Skill defaults to human-authored and is never offered Agent-drafted', async () => {
  const writes = serve('human');
  const user = userEvent.setup();
  const onSaved = vi.fn();
  render(<SkillDraftEditor mode="create" onSaved={onSaved} onCancel={vi.fn()} />);
  const select = screen.getByLabelText('Provenance') as HTMLSelectElement;
  await waitFor(() => expect(offered(select)).toEqual(['Human-authored', 'Imported']));
  expect(select.value).toBe('human-authored');
  await user.type(screen.getByLabelText('Agent Skills name *'), 'review-checklist');
  await user.click(screen.getByRole('button', { name: 'Save immutable draft' }));
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  expect(writes).toEqual([expect.objectContaining({ method: 'POST', body: expect.objectContaining({ provenance: 'human-authored' }) })]);
});

test('a choice made for one draft does not leak into the next New draft', async () => {
  serve('human');
  const { user, onCancel, view } = openNewDraft();
  const select = screen.getByLabelText('Provenance') as HTMLSelectElement;
  await waitFor(() => expect(offered(select)).toEqual(['Human-authored', 'Imported']));
  await user.selectOptions(select, 'imported');
  expect(select.value).toBe('imported');
  await user.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(onCancel).toHaveBeenCalledTimes(1);
  // Cancel leaves the draft page; opening New draft again mounts a fresh editor.
  view.unmount();
  openNewDraft();
  expect((screen.getByLabelText('Provenance') as HTMLSelectElement).value).toBe('human-authored');
});

test('the mirror: a service session defaults to agent-drafted and is never offered Human-authored', async () => {
  const writes = serve('service');
  const { user, onSaved } = openNewDraft();
  const select = screen.getByLabelText('Provenance') as HTMLSelectElement;
  await waitFor(() => expect(offered(select)).toEqual(['Agent-drafted', 'Imported']));
  expect(select.value).toBe('agent-drafted');
  await user.click(screen.getByRole('button', { name: 'Save immutable draft' }));
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  expect(writes[0].body.provenance).toBe('agent-drafted');
});

test('with the session kind unresolved every option stays and the server refusal names the provenance', async () => {
  const refusal = "provenance 'agent-drafted' cannot be recorded by a human Principal: agent-drafted provenance requires an agent or service Principal; a human Principal may record human-authored or imported";
  const writes = serve(null, () => json({ success: false, code: 'INVALID_SKILL_VALUE', error: refusal, message: refusal,
    details: { field: 'provenance', provenance: 'agent-drafted', principalKind: 'human', allowed: ['human-authored', 'imported'] } }, 422));
  const onSaved = vi.fn();
  const { user } = openNewDraft(onSaved);
  await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(expect.stringMatching(/\/principals\/me$/)));
  const select = screen.getByLabelText('Provenance') as HTMLSelectElement;
  expect(offered(select)).toEqual(['Human-authored', 'Imported', 'Agent-drafted']);
  expect(select.value).toBe('human-authored');
  await user.selectOptions(select, 'agent-drafted');
  await user.click(screen.getByRole('button', { name: 'Save immutable draft' }));
  expect(await screen.findByText(refusal, { exact: false })).toBeInTheDocument();
  expect(writes[0].body.provenance).toBe('agent-drafted');
  expect(onSaved).not.toHaveBeenCalled();
});

describe('RELAYHAL-50 Skill draft validation failure is visible where the user is', () => {
  test('scrolls to and focuses the aria-live error, shows an inline failure summary next to Save, repeats on consecutive failures, shows no success state, and passes axe', async () => {
    const validationMsg = 'SKILL.md frontmatter requires a non-empty description';
    serve('human', () => json({ success: false, code: 'INVALID_SKILL_VALUE', error: validationMsg, message: validationMsg }, 400));
    const onSaved = vi.fn();
    const { user, view } = openNewDraft(onSaved);

    const scrollSpy = vi.fn();
    const origScrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollSpy;
    try {
      const saveBtn = screen.getByRole('button', { name: 'Save immutable draft' });
      await user.click(saveBtn);

      const alertEl = await screen.findByTestId('skill-draft-error');
      expect(alertEl).toHaveAttribute('role', 'alert');
      expect(alertEl.parentElement).toHaveAttribute('aria-live', 'assertive');
      expect(alertEl.parentElement).toHaveAttribute('aria-atomic', 'true');
      expect(alertEl).toHaveTextContent(validationMsg);
      expect(alertEl).toHaveFocus();
      expect(scrollSpy).toHaveBeenCalledTimes(1);

      const inlineStatus = screen.getByTestId('skill-draft-save-status');
      expect(inlineStatus).toHaveAttribute('aria-live', 'polite');
      expect(inlineStatus).toHaveTextContent(/Draft not saved/);
      expect(saveBtn).toHaveAccessibleDescription(expect.stringContaining('Draft not saved'));
      expect(onSaved).not.toHaveBeenCalled();

      // Clicking Save a second time with the same error still brings attention back to the error.
      await user.click(saveBtn);
      await waitFor(() => expect(scrollSpy).toHaveBeenCalledTimes(2));
      expect(await screen.findByTestId('skill-draft-error')).toHaveFocus();
      expect(onSaved).not.toHaveBeenCalled();

      const axeRes = await axe.run(view.container, { rules: { 'color-contrast': { enabled: false } } });
      expect(axeRes.violations).toEqual([]);
    } finally {
      Element.prototype.scrollIntoView = origScrollIntoView;
    }
  });

  test('client-side validation failure (invalid JSON config) also scrolls to and focuses the error without calling fetch or onSaved', async () => {
    const writes = serve('human');
    const onSaved = vi.fn();
    const { user } = openNewDraft(onSaved);

    const scrollSpy = vi.fn();
    const origScrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollSpy;
    try {
      const configBox = screen.getByLabelText('Config (JSON)');
      await user.clear(configBox);
      await user.type(configBox, '{{not-json');
      await user.click(screen.getByRole('button', { name: 'Save immutable draft' }));

      const alertEl = await screen.findByTestId('skill-draft-error');
      expect(alertEl).toHaveTextContent('Config must be valid JSON');
      expect(alertEl).toHaveFocus();
      expect(scrollSpy).toHaveBeenCalledTimes(1);
      expect(configBox).toHaveAttribute('aria-invalid', 'true');
      expect(configBox).toHaveAccessibleDescription('Config must be valid JSON');
      expect(screen.getByTestId('skill-draft-save-status')).toHaveTextContent(/Draft not saved/);
      expect(writes).toHaveLength(0);
      expect(onSaved).not.toHaveBeenCalled();
    } finally {
      Element.prototype.scrollIntoView = origScrollIntoView;
    }
  });

  test('companion filename with spaces shows an inline field error beside the file input, suppresses success/onSaved on 422, and saves cleanly once fixed', async () => {
    const writes: Writes = [];
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method || 'GET';
      if (url.endsWith('/principals/me')) {
        return json({ success: true, principal: { id: 'me', handle: 'ada', kind: 'human', status: 'active' }, scopes: ['root'] });
      }
      if (method === 'POST' && url.endsWith(`/skills/${SKILL_ID}/blobs`)) {
        return json({ success: true, blob: { sha256: 'e'.repeat(64), byteSize: 18, mime: 'text/markdown' } }, 201);
      }
      if (method === 'PUT' && url.endsWith(`/skills/${SKILL_ID}`)) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        writes.push({ url, method, headers: init?.headers as Record<string, string>, body });
        const files = Array.isArray(body.files) ? (body.files as Array<{ path: string }>) : [];
        if (files.some((f) => /\s/.test(f.path))) {
          return json({
            success: false,
            code: 'INVALID_SKILL_FILE_PATH',
            error: 'Each path segment must match [A-Za-z0-9._-]+ and cannot be . or ..',
            message: 'Each path segment must match [A-Za-z0-9._-]+ and cannot be . or ..',
            details: { field: 'path' },
          }, 422);
        }
        return json({ success: true, skill }, 201);
      }
      throw new Error(`unexpected fetch: ${method} ${url}`);
    });

    const onSaved = vi.fn();
    const { user, view } = openNewDraft(onSaved);

    const fileInput = screen.getByLabelText('Choose files to attach') as HTMLInputElement;
    await user.upload(fileInput, new File(['# Guide\nhello\n'], 'my guide.md', { type: 'text/markdown' }));

    const pathInput = await screen.findByLabelText('Companion file path 1') as HTMLInputElement;
    expect(pathInput.value).toBe('my guide.md');
    expect(pathInput).toHaveAttribute('aria-invalid', 'true');
    const inlineFileError = screen.getByTestId('skill-file-path-error');
    expect(inlineFileError).toHaveTextContent(/cannot contain spaces/i);
    expect(pathInput).toHaveAccessibleDescription(/cannot contain spaces/i);

    const scrollSpy = vi.fn();
    const origScrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollSpy;
    try {
      const saveBtn = screen.getByRole('button', { name: 'Save immutable draft' });
      await user.click(saveBtn);

      const alertEl = await screen.findByTestId('skill-draft-error');
      expect(alertEl).toHaveTextContent('Each path segment must match [A-Za-z0-9._-]+ and cannot be . or ..');
      expect(alertEl).toHaveFocus();
      expect(scrollSpy).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('skill-draft-save-status')).toHaveTextContent(/Draft not saved/);
      expect(screen.getByTestId('skill-file-path-error')).toHaveTextContent(/cannot contain spaces/i);
      expect(pathInput).toHaveAttribute('aria-invalid', 'true');
      expect(onSaved).not.toHaveBeenCalled();
      expect(screen.queryByText(/saved successfully|immutable draft saved/i)).not.toBeInTheDocument();

      const axeRes = await axe.run(view.container, { rules: { 'color-contrast': { enabled: false } } });
      expect(axeRes.violations).toEqual([]);

      await user.clear(pathInput);
      await user.type(pathInput, 'my-guide.md');
      expect(pathInput.value).toBe('my-guide.md');
      expect(pathInput).not.toHaveAttribute('aria-invalid', 'true');
      expect(screen.queryByTestId('skill-file-path-error')).not.toBeInTheDocument();

      await user.click(saveBtn);
      await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
      expect(writes).toHaveLength(2);
      expect(writes[1].body.files).toEqual([
        { path: 'my-guide.md', sha256: 'e'.repeat(64), executable: false },
      ]);
      expect(screen.queryByTestId('skill-draft-error')).not.toBeInTheDocument();
      expect(screen.queryByTestId('skill-draft-save-status')).not.toBeInTheDocument();
    } finally {
      Element.prototype.scrollIntoView = origScrollIntoView;
    }
  });
});
