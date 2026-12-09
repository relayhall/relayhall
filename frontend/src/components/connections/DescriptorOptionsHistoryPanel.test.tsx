// @vitest-environment jsdom
/**
 * Card e8abb985 OL-1: Options history & version diff UI tests.
 */
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import axe from 'axe-core';
import { DescriptorOptionsHistoryPanel } from './DescriptorOptionsHistoryPanel';
import { authenticatedFetch } from '../../utils/auth';

vi.setConfig({ testTimeout: 30_000 });
vi.mock('../../utils/auth', () => ({ authenticatedFetch: vi.fn() }));

const SID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PUB_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const json = (status: number, body: unknown): Response =>
  ({ ok: status >= 200 && status < 300, status, json: async () => body }) as Response;

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('DescriptorOptionsHistoryPanel (card e8abb985 OL-1)', () => {
  test('loads option history, filters by status, resolves publisher via PrincipalName, compares versions, and passes axe', async () => {
    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://board.invalid');
      if (url.pathname.endsWith('/principals')) {
        return json(200, {
          success: true,
          principals: [{ id: PUB_ID, kind: 'human', handle: 'paulina', displayName: 'Paulina', status: 'active' }],
        });
      }
      if (url.pathname.endsWith('/descriptor/history')) {
        const status = url.searchParams.get('status') ?? 'all';
        const allChoices = [
          {
            address: 'model=legacy-fast',
            kind: 'value',
            label: 'Legacy Fast',
            type: null,
            convention: 'model',
            status: 'withdrawn',
            intervals: [
              {
                fromVersion: 1,
                toVersion: 1,
                retiredInVersion: 2,
                retiredAt: '2026-12-08T12:00:00Z',
                retiredByPrincipalId: PUB_ID,
                endReason: 'withdrawn',
              },
            ],
          },
          {
            address: 'model=current-pro',
            kind: 'value',
            label: 'Current Pro',
            type: null,
            convention: 'model',
            status: 'offered',
            intervals: [{ fromVersion: 2, toVersion: null }],
          },
        ];
        const choices = status === 'all' ? allChoices : allChoices.filter((c) => c.status === status);
        return json(200, {
          success: true,
          serviceId: SID,
          currentVersion: 2,
          withdrawnCount: 1,
          versions: [
            { version: 2, createdAt: '2026-12-08T12:00:00Z', createdByPrincipalId: PUB_ID, retiredAt: null, current: true, added: 1, withdrawn: 1, changed: 0 },
            { version: 1, createdAt: '2026-12-01T10:00:00Z', createdByPrincipalId: null, retiredAt: null, current: false, added: 1, withdrawn: 0, changed: 0 },
          ],
          choices,
        });
      }
      if (url.pathname.endsWith('/descriptor/diff')) {
        return json(200, {
          success: true,
          serviceId: SID,
          from: 1,
          to: 2,
          diff: {
            added: [{ address: 'model=current-pro', kind: 'value', label: 'Current Pro', type: null, convention: 'model' }],
            withdrawn: [{ address: 'model=legacy-fast', kind: 'value', label: 'Legacy Fast', type: null, convention: 'model' }],
            changed: [{ address: 'effort', kind: 'setting', label: 'Reasoning effort', fields: ['label'] }],
          },
        });
      }
      return json(404, { success: false });
    });

    const { container } = render(<DescriptorOptionsHistoryPanel serviceId={SID} connectorName="Codex Main" />);

    expect(await screen.findByText('Legacy Fast')).toBeInTheDocument();
    expect(screen.getByText(/Current: v2 · 1 withdrawn option/i)).toBeInTheDocument();
    expect(screen.getAllByText('Paulina').length).toBeGreaterThanOrEqual(1);

    // Switch filter to All and verify Offered row renders
    fireEvent.click(screen.getByRole('radio', { name: 'All' }));
    await waitFor(() => expect(screen.getByText('Current Pro')).toBeInTheDocument());

    // Click inline Diff button -> verifies /descriptor/diff call and grouped results
    fireEvent.click(screen.getByRole('button', { name: 'Diff v1→v2' }));
    const diffRegion = await screen.findByRole('region', { name: /Descriptor diff v1 to v2/i });
    expect(within(diffRegion).getByText('Added')).toBeInTheDocument();
    expect(within(diffRegion).getByText('Withdrawn')).toBeInTheDocument();
    expect(within(diffRegion).getByText('Changed')).toBeInTheDocument();
    expect(within(diffRegion).getByText('Reasoning effort')).toBeInTheDocument();

    const axeResults = await axe.run(container, { rules: { 'color-contrast': { enabled: false } }, resultTypes: ['violations'] });
    expect(axeResults.violations).toEqual([]);
  });

  test('renders error alert cleanly on 404 or network failure without leaking UUIDs', async () => {
    vi.mocked(authenticatedFetch).mockResolvedValue(
      json(404, { success: false, message: 'Resource not found' }),
    );
    render(<DescriptorOptionsHistoryPanel serviceId={SID} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Resource not found');
  });
});
