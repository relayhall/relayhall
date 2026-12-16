/*
 * Verifier V-218 condition R3 (card 008d6ef1), on the pane itself: it shows a
 * device and three words only for its own reservation. The wizard and
 * My connections > Pair a computer cases live beside those surfaces'
 * own tests; this file pins the pane's answer when its own code is absent
 * after it expired, and the poll of a code that is no longer the pane's.
 */
// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { PairingSetupData, PairingSetupPane } from './PairingSetupPane';

const fetchMock = vi.fn();
vi.mock('../../utils/auth', () => ({
  authenticatedFetch: (...args: unknown[]) => fetchMock(...args),
}));

const CONNECTOR = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const SHA = '1234abcd'.repeat(8);

const data = (overrides: Partial<PairingSetupData> = {}): PairingSetupData => ({
  connectorPrincipalId: CONNECTOR,
  connectorName: 'Laptop',
  slug: 'laptop',
  harness: 'claude-code',
  harnessLabel: 'Claude Code',
  platform: 'windows-x64',
  archiveFilename: 'relayhall-connector-1.9.0-windows-x64.zip',
  archiveSha256: SHA,
  sourceDigest: SHA,
  instanceKeyFingerprint: 'abcd1234'.repeat(8),
  reservationId: 'res-own',
  pairingCode: 'RH-AB12-CD34-EF56',
  expiresAt: '2099-01-01T00:10:00Z',
  scopes: ['tasks:read'],
  transport: 'any',
  ...overrides,
});

const awaiting = (id: string, deviceName: string, phrase: string) => ({
  id, connectorPrincipalId: CONNECTOR, state: 'awaiting_approval', scopes: ['tasks:read'], transport: 'any',
  createdAt: '2099-01-01T00:00:00Z', expiresAt: '2099-01-01T00:20:00Z', claimedAt: '2099-01-01T00:01:00Z',
  deviceName, deviceOs: 'win32', clientVersion: '1.9.0', phrase, approvedAt: null, usedAt: null,
  usedByDevice: null, cancelledAt: null, cancelReason: null, statusMessage: null,
});

const ok = (payload: unknown) => ({ ok: true, status: 200, json: async () => payload });

async function settle(minPolls: number) {
  await waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(minPolls));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
}

beforeEach(() => { fetchMock.mockReset(); });
afterEach(cleanup);

describe('PairingSetupPane: only its own reservation (V-218 R3)', () => {
  it('own code absent and past its expiry: says the code is no longer open, never another code\'s details', async () => {
    fetchMock.mockImplementation(async () => ok({ success: true, reservations: [awaiting('res-other', 'OTHER-PC', 'copper lantern meadow')] }));
    render(<PairingSetupPane data={data({ expiresAt: '2000-01-01T00:00:00Z' })} origin="https://board.example" pollIntervalMs={20} />);
    await settle(3);
    const status = screen.getByTestId('pairing-status-panel');
    expect(status).not.toHaveTextContent('OTHER-PC');
    expect(status).not.toHaveTextContent('copper lantern meadow');
    expect(within(status).queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
    expect(within(status).queryByRole('button', { name: 'Deny' })).not.toBeInTheDocument();
    expect(within(status).getByTestId('pairing-own-missing')).toHaveTextContent(/no longer open/);
  });

  it('a later poll that no longer lists its own code clears the device and words it showed', async () => {
    let list: unknown[] = [awaiting('res-own', 'MY-LAPTOP', 'amber falcon river')];
    fetchMock.mockImplementation(async () => ok({ success: true, reservations: list }));
    const paired = vi.fn();
    render(<PairingSetupPane data={data()} origin="https://board.example" pollIntervalMs={20} onPairedChange={paired} />);
    const status = screen.getByTestId('pairing-status-panel');
    await waitFor(() => expect(within(status).getByTestId('pairing-confirmation-phrase')).toHaveTextContent('amber falcon river'));
    expect(status).toHaveTextContent('MY-LAPTOP');

    list = [awaiting('res-other', 'OTHER-PC', 'copper lantern meadow')];
    const seen = fetchMock.mock.calls.length;
    await settle(seen + 2);
    expect(status).not.toHaveTextContent('MY-LAPTOP');
    expect(status).not.toHaveTextContent('OTHER-PC');
    expect(status).not.toHaveTextContent('copper lantern meadow');
    expect(within(status).queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
    expect(paired).toHaveBeenLastCalledWith(false);
  });

  it('V-220 N1: updates the "no longer open" line at expiresAt via timer without waiting for another poll', async () => {
    vi.useFakeTimers();
    const baseNow = Date.parse('2099-01-01T00:00:00.000Z');
    vi.setSystemTime(baseNow);
    fetchMock.mockResolvedValue(ok({ success: true, reservations: [] }));
    try {
      render(
        <PairingSetupPane
          data={data({ expiresAt: '2099-01-01T00:00:05.000Z' })}
          origin="https://board.example"
          pollIntervalMs={60_000}
        />,
      );
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      const status = screen.getByTestId('pairing-status-panel');
      expect(status).toHaveTextContent(/Waiting for your computer/);
      expect(within(status).queryByTestId('pairing-own-missing')).not.toBeInTheDocument();
      const pollsBefore = fetchMock.mock.calls.length;

      await act(async () => { await vi.advanceTimersByTimeAsync(5050); });
      expect(within(status).getByTestId('pairing-own-missing')).toHaveTextContent(/no longer open/);
      expect(fetchMock.mock.calls.length).toBe(pollsBefore);
    } finally {
      vi.useRealTimers();
    }
  });

  it('V-220 N2: polls GET /connectors/:id/pairing/:reservationId by reservation ID and handles 404 expiry cleanly', async () => {
    fetchMock.mockImplementation(async (url: unknown) => {
      const target = String(url);
      if (target.endsWith(`/connectors/${CONNECTOR}/pairing/res-own`)) {
        return { ok: false, status: 404, json: async () => ({ code: 'PAIRING_RESERVATION_NOT_FOUND' }) };
      }
      throw new Error(`unexpected fetch: ${target}`);
    });
    render(<PairingSetupPane data={data({ expiresAt: '2000-01-01T00:00:00Z' })} origin="https://board.example" pollIntervalMs={20} />);
    await waitFor(() => expect(screen.getByTestId('pairing-own-missing')).toHaveTextContent(/no longer open/));
    expect(fetchMock.mock.calls.some(([u]) => String(u).endsWith(`/connectors/${CONNECTOR}/pairing/res-own`))).toBe(true);
  });

  it('V-209 (2): withholds prompt and alerts cleanly when board origin host is malformed', async () => {
    fetchMock.mockImplementation(async () => ok({ success: true, reservation: awaiting('res-own', 'MY-LAPTOP', 'amber falcon river') }));
    render(<PairingSetupPane data={data()} origin="https://bad;host.example" pollIntervalMs={5000} />);
    const alert = await screen.findByTestId('pairing-origin-invalid');
    expect(alert).toHaveAttribute('role', 'alert');
    expect(screen.queryByTestId('pairing-bootstrap-prompt')).not.toBeInTheDocument();
  });

  it('defaults to 1. Bootstrap prompt regardless of data.platform and renders options in order (1. Bootstrap prompt -> 2. Download installer -> 3. Manual advanced configuration)', async () => {
    fetchMock.mockImplementation(async () => ok({ success: true, reservation: awaiting('res-own', 'MY-LAPTOP', 'amber falcon river') }));
    const noPlatform = data({
      platform: undefined,
      archiveFilename: null,
      archiveSha256: null,
      sourceDigest: null,
      instanceKeyFingerprint: null,
      unavailableReason: 'no-signing-key',
    });
    const { rerender } = render(<PairingSetupPane mode="wizard" data={noPlatform} origin="https://board.example" pollIntervalMs={5000} />);
    const tabs = screen.getAllByRole('tab');
    expect(tabs.map((tab) => tab.getAttribute('data-testid'))).toEqual([
      'wizard-tab-bootstrap',
      'wizard-tab-download',
      'wizard-tab-technical',
    ]);
    expect(tabs[0]).toHaveTextContent(/1\. Bootstrap prompt/);
    expect(tabs[1]).toHaveTextContent(/2\. Download installer/);
    expect(tabs[2]).toHaveTextContent(/3\. Manual advanced configuration/);
    expect(screen.getByTestId('wizard-tab-bootstrap')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('wizard-option-bootstrap')).toBeInTheDocument();

    rerender(<PairingSetupPane mode="wizard" data={data()} origin="https://board.example" pollIntervalMs={5000} />);
    await waitFor(() => expect(screen.getByTestId('wizard-tab-bootstrap')).toHaveAttribute('aria-selected', 'true'));
    expect(screen.getByTestId('wizard-option-bootstrap')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('wizard-tab-download'));
    expect(screen.getByTestId('wizard-tab-download')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('wizard-option-download')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('wizard-tab-technical'));
    expect(screen.getByTestId('wizard-tab-technical')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('wizard-option-technical')).toBeInTheDocument();
  });
});
