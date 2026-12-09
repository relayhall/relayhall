/*
 * Card e8abb985 OL-3 (Connector option lifecycle, design v0.2 section 5): the
 * "Affected assignments" panel of a Connector.
 *
 * The panel decides nothing: it renders the groups GET /services/:id/drift
 * gives this reader and expands one group through ?group= (keyset-paged). A
 * concealed group (a reader who cannot read the Connector, C2) is said with
 * its class only, even if a stray label were present in the answer; a holder
 * row shows a held value only where the server sent one (C3).
 */
// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { AffectedAssignmentsPanel, groupTitle, holderCountsText, remapActionsFor, remapItemWords } from './AffectedAssignmentsPanel';
import { adjustReason } from '../notifications/notifications';

const fetchMock = vi.fn();
vi.mock('../../utils/auth', () => ({
  authenticatedFetch: (...args: unknown[]) => fetchMock(...args),
}));

const SID = '11111111-1111-4111-8111-111111111111';
const TASK1 = '22222222-2222-4222-8222-222222222222';
const TASK2 = '33333333-3333-4333-8333-333333333333';
const reply = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body });

const READABLE = {
  key: `${SID}|model=gpt-legacy`, concealed: false, serviceId: SID, connectorName: 'Codex Main', address: 'model=gpt-legacy',
  legacyLabel: 'GPT Legacy', classes: ['CHOICE_WITHDRAWN'], retiredInVersion: 3, retiredAt: '2026-12-02T10:00:00.000Z',
  currentVersion: 4, blocksAutoRun: true, counts: { task: 2, projectDefault: 1, phaseDefault: 0, blueprintDraft: 0, total: 3 },
};
const CONCEALED = {
  key: 'concealed|UNIT_WITHDRAWN', concealed: true, classes: ['UNIT_WITHDRAWN'], blocksAutoRun: true,
  counts: { task: 1, projectDefault: 0, phaseDefault: 0, blueprintDraft: 0, total: 1 },
  // A stray label must never be shown for a concealed group.
  legacyLabel: 'SHOULD NOT SHOW',
};
const item = (id: string, title: string) => ({
  holder: { kind: 'task', id, role: 'implementer', title, href: `/tasks?task=${id}` },
  classes: ['CHOICE_WITHDRAWN'], blocksAutoRun: true, legacyLabel: 'GPT Legacy', heldValue: 'gpt-legacy', pinnedVersion: 3, currentVersion: 4,
});

let pages: Record<string, unknown>;
let remapCalls: Array<{ dryRun: boolean; body: Record<string, unknown>; key: string | null }>;
let applyStatus = 200;
const PREVIEW = {
  success: true, dryRun: true, serviceId: SID, address: 'model=gpt-legacy', action: 'replace', currentVersion: 4, previewHash: 'h'.repeat(64),
  counts: { items: 2, actionable: 1, alreadyAtTarget: 0, ineligible: 1 },
  items: [
    { itemKey: `task|${TASK1}|implementer||`, holder: { kind: 'task', id: TASK1, role: 'implementer', title: 'Write the release notes' }, revision: 'r1',
      eligibility: 'actionable', before: { field: 'model', value: 'gpt-legacy' }, after: { field: 'model', value: 'gpt-5' },
      cleared: [{ role: 'implementer', field: 'options', key: 'tone' }], staleRequests: ['a1'] },
    { itemKey: `task|${TASK2}|implementer||`, holder: { kind: 'task', id: TASK2, role: 'implementer', title: 'Port the importer' }, revision: 'r2',
      eligibility: 'ineligible', reason: 'not_yours', before: { field: 'model', value: 'gpt-legacy' }, cleared: [], staleRequests: [] },
  ],
};
function remapReply(target: URL, init?: RequestInit) {
  const dryRun = target.searchParams.get('dryRun') === 'true';
  const headers = (init?.headers ?? {}) as Record<string, string>;
  remapCalls.push({ dryRun, body: JSON.parse(String(init?.body ?? '{}')), key: headers['Idempotency-Key'] ?? null });
  expect(init?.method).toBe('POST');
  if (dryRun) return reply(200, PREVIEW);
  if (applyStatus === 409) return reply(409, { success: false, code: 'REMAP_PREVIEW_STALE', message: 'changed', previewHash: 'x'.repeat(64) });
  return reply(200, { ...PREVIEW, dryRun: false, batchId: 'b1' });
}
beforeEach(() => {
  remapCalls = [];
  applyStatus = 200;
  fetchMock.mockReset();
  pages = {};
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    const target = new URL(String(url), 'http://board.test');
    if (target.pathname === `/api/services/${SID}/drift/remap`) return remapReply(target, init);
    expect(target.pathname).toBe(`/api/services/${SID}/drift`);
    const group = target.searchParams.get('group');
    if (!group) return reply(200, { success: true, serviceId: SID, groups: [READABLE, CONCEALED], counts: { groups: 2, holders: { task: 3, projectDefault: 1, phaseDefault: 0, blueprintDraft: 0, total: 4 } }, capped: false, asOf: '2026-12-06T00:00:00.000Z' });
    const cursor = target.searchParams.get('cursor') ?? '';
    const page = pages[`${group}|${cursor}`];
    if (!page) throw new Error(`unexpected page ${group} ${cursor}`);
    return reply(200, page);
  });
});
afterEach(() => cleanup());

const renderPanel = () => render(<MemoryRouter><AffectedAssignmentsPanel serviceId={SID} connectorName="Codex Main" /></MemoryRouter>);

describe('Affected assignments panel', () => {
  it('lists the groups with their counts, readable detail only where the Connector is readable', async () => {
    renderPanel();
    expect(await screen.findByText('GPT Legacy')).toBeInTheDocument();
    expect(screen.getByText(/Withdrawn in v3/)).toBeInTheDocument();
    expect(screen.getByText(/2 Task roles, 1 Project default/)).toBeInTheDocument();
    expect(screen.getByText('A choice on a Connector you cannot read needs adjustment')).toBeInTheDocument();
    expect(screen.queryByText(/SHOULD NOT SHOW/)).toBeNull();
    expect(screen.getByText(/3 Task roles, 1 Project default affected, in 2 groups/)).toBeInTheDocument();
  });

  it('expands a group into its holders and pages with the cursor the server gave', async () => {
    pages[`${READABLE.key}|`] = { success: true, group: READABLE, items: [item(TASK1, 'Write the release notes')], nextCursor: 'CURSOR1', hasMore: true };
    pages[`${READABLE.key}|CURSOR1`] = { success: true, group: READABLE, items: [item(TASK2, 'Port the importer')], nextCursor: null, hasMore: false };
    renderPanel();
    await screen.findByText('GPT Legacy');
    const [show] = screen.getAllByRole('button', { name: /Show/ });
    await userEvent.click(show);
    const first = await screen.findByRole('link', { name: 'Write the release notes' });
    expect(first).toHaveAttribute('href', `/tasks?task=${TASK1}`);
    expect(screen.getByText(/Assignee · holds gpt-legacy · pinned v3 · automatic runs held/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Show more' }));
    expect(await screen.findByRole('link', { name: 'Port the importer' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Write the release notes' })).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull());
  });

  it('wires per-group aria-describedby / aria-controls and deduplicates double-clicked Show more', async () => {
    let releaseSecondPage: (() => void) | null = null;
    pages[`${READABLE.key}|`] = { success: true, group: READABLE, items: [item(TASK1, 'Write the release notes')], nextCursor: 'CURSOR1', hasMore: true };
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const target = new URL(String(url), 'http://board.test');
      if (target.pathname === `/api/services/${SID}/drift/remap`) return remapReply(target, init);
      const group = target.searchParams.get('group');
      if (!group) return reply(200, { success: true, serviceId: SID, groups: [READABLE, CONCEALED], counts: { groups: 2, holders: { task: 3, projectDefault: 1, phaseDefault: 0, blueprintDraft: 0, total: 4 } }, capped: false, asOf: '2026-12-06T00:00:00.000Z' });
      const cursor = target.searchParams.get('cursor') ?? '';
      if (cursor === 'CURSOR1') {
        await new Promise<void>((resolve) => { releaseSecondPage = resolve; });
        return reply(200, { success: true, group: READABLE, items: [item(TASK1, 'Write the release notes'), item(TASK2, 'Port the importer')], nextCursor: null, hasMore: false });
      }
      return reply(200, pages[`${group}|${cursor}`]);
    });

    renderPanel();
    await screen.findByText('GPT Legacy');
    const [showBtn] = screen.getAllByRole('button', { name: 'Show' });
    const remapBtn = screen.getByRole('button', { name: 'Remap' });
    expect(showBtn).toHaveAttribute('aria-describedby');
    expect(remapBtn).toHaveAttribute('aria-describedby', showBtn.getAttribute('aria-describedby')!);
    expect(remapBtn).toHaveAttribute('aria-controls');
    expect(document.getElementById(showBtn.getAttribute('aria-describedby')!)).toHaveTextContent('GPT Legacy');

    await userEvent.click(showBtn);
    await screen.findByRole('link', { name: 'Write the release notes' });

    const moreBtn = screen.getByRole('button', { name: 'Show more' });
    fireEvent.click(moreBtn);
    fireEvent.click(screen.getByRole('button', { name: 'Loading…' }));
    expect(screen.getByRole('button', { name: 'Loading…' })).toHaveAttribute('aria-disabled', 'true');
    releaseSecondPage!();

    expect(await screen.findByRole('link', { name: 'Port the importer' })).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: 'Write the release notes' })).toHaveLength(1);
    const cursorCalls = fetchMock.mock.calls.filter(([u]) => String(u).includes('cursor=CURSOR1'));
    expect(cursorCalls).toHaveLength(1);
  });

  it('says plainly when nothing needs adjustment, and when the Connector cannot be read', async () => {
    fetchMock.mockImplementationOnce(async () => reply(200, { success: true, groups: [], counts: { groups: 0, holders: { total: 0 } }, capped: false }));
    renderPanel();
    expect(await screen.findByText('Nothing you can read needs adjustment on this Connector.')).toBeInTheDocument();
    cleanup();
    fetchMock.mockImplementationOnce(async () => reply(404, { success: false, code: 'SERVICE_NOT_FOUND' }));
    renderPanel();
    expect(await screen.findByText('This Connector is not one you can read.')).toBeInTheDocument();
  });
});

describe('the bulk remap (OL-4)', () => {
  it('previews, shows what each holder gets, clears and makes stale, then applies that preview with its hash and one key', async () => {
    renderPanel();
    await screen.findByText('GPT Legacy');
    // Only the readable group offers a remap; the concealed one names nothing to remap (C2).
    const remap = screen.getAllByRole('button', { name: 'Remap' });
    expect(remap).toHaveLength(1);
    await userEvent.click(remap[0]);
    await userEvent.type(screen.getByLabelText('New choice'), 'gpt-5');
    await userEvent.click(screen.getByRole('button', { name: 'Preview' }));
    expect(await screen.findByText('1 will be changed, 0 already as asked, 1 not changed.')).toBeInTheDocument();
    expect(screen.getByText(/Will be changed · model = gpt-legacy → model = gpt-5 · also clears options.tone · 1 pending request goes stale/)).toBeInTheDocument();
    expect(screen.getByText(/Not changed: you cannot change it/)).toBeInTheDocument();
    expect(remapCalls).toEqual([{ dryRun: true, body: { address: 'model=gpt-legacy', action: 'replace', target: { value: 'gpt-5' } }, key: null }]);

    await userEvent.click(screen.getByRole('button', { name: 'Apply to 1' }));
    expect(await screen.findByText('Remapped 1 of 2.')).toBeInTheDocument();
    expect(remapCalls[1]).toEqual(expect.objectContaining({
      dryRun: false, body: { address: 'model=gpt-legacy', action: 'replace', target: { value: 'gpt-5' }, expectedPreviewHash: 'h'.repeat(64) },
    }));
    expect(remapCalls[1].key).toMatch(/^[0-9a-f-]{16,128}$/);
  });

  it('a stale preview writes nothing and asks for a new preview; a retry of the same apply reuses its key', async () => {
    applyStatus = 409;
    renderPanel();
    await screen.findByText('GPT Legacy');
    await userEvent.click(screen.getByRole('button', { name: 'Remap' }));
    await userEvent.selectOptions(screen.getByLabelText('Remap'), 'clear');
    await userEvent.click(screen.getByRole('button', { name: 'Preview' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Apply to 1' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('changed since the preview; nothing was written. Preview again.');
    expect(screen.queryByRole('button', { name: 'Apply to 1' })).toBeNull();
    expect(remapCalls.map((c) => [c.dryRun, c.body.action])).toEqual([[true, 'clear'], [false, 'clear']]);

    // Two previews get two keys; the key belongs to one preview.
    applyStatus = 200;
    await userEvent.click(screen.getByRole('button', { name: 'Preview' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Apply to 1' }));
    await screen.findByText('Remapped 1 of 2.');
    expect(remapCalls[3].key).not.toBe(remapCalls[1].key);
  });

  it('says the actions an address takes and the reasons in words', () => {
    expect(remapActionsFor('pin:3')).toEqual(['repin']);
    expect(remapActionsFor('version:2')).toEqual([]);
    expect(remapActionsFor('model=x')).toEqual(['replace', 'clear', 'useDefault']);
    expect(remapActionsFor(undefined)).toEqual([]);
    expect(remapItemWords({ eligibility: 'ineligible', reason: 'not_a_draft' } as never)).toMatch(/not a draft/);
    expect(remapItemWords({ eligibility: 'ineligible', reason: 'connector_tool_disabled' } as never)).toBe('Not changed: connector tool disabled');
    expect(remapItemWords({ eligibility: 'already_at_target' } as never)).toBe('Already as asked');
  });
});

describe('the words', () => {
  it('names a concealed group by class only', () => {
    expect(groupTitle({ ...CONCEALED, classes: ['UNIT_WITHDRAWN'] } as never)).toBe('A choice on a Connector you cannot read needs adjustment');
    expect(holderCountsText({ task: 1 })).toBe('1 Task role');
    expect(holderCountsText({})).toBe('No holders');
  });

  it('says how many need adjustment on which Connector, for the Action Center item', () => {
    expect(adjustReason({ object: { type: 'service', id: SID, title: 'Codex Main' }, detail: { counts: { task: 4, projectDefault: 0, phaseDefault: 0, blueprintDraft: 0, total: 4 } } }))
      .toBe('4 Task roles need adjustment on Codex Main');
    expect(adjustReason({ object: { type: 'service', id: SID, title: 'Codex Main' }, detail: { counts: { task: 1, blueprintDraft: 1 } } }))
      .toBe('1 Task role, 1 Blueprint draft need adjustment on Codex Main');
    expect(adjustReason({ object: { type: 'service', id: SID, title: 'Codex Main' }, detail: {} }))
      .toBe('Assignments need adjustment on Codex Main');
  });
});
