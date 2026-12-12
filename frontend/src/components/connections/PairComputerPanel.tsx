import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { Button } from '../Button';
import { authenticatedFetch } from '../../utils/auth';
import { formatDateTime } from '../../utils/dateFormat';
import {
  ClientDistributionStatus, Connection, ConnectionCredential, ConnectionTransport, PairingComputerOs,
  PairingReservationStatus, detectDefaultComputerOs, isHarnessTemplate, servablePlatformForOs, templateForDescription,
} from '../../types/connections';
import {
  OS_LABEL, PAIR_COMPUTER_LABEL, SEPARATE_CONNECTION_NOTE, confirmationSwitchedOffNote,
  pairComputerIntro, pairComputerScopeSentence, pairComputerScopes, pairingFallbackNote,
  pairingUnavailableReason,
} from '../../types/connectionSteps';
import { PairingSetupData, PairingSetupPane } from './PairingSetupPane';
import './connections.css';

const API_BASE = import.meta.env.VITE_API_BASE_URL || '/api';

const RESERVATION_STATE_LABELS: Record<PairingReservationStatus['state'], string> = {
  pending: 'Waiting for device',
  awaiting_approval: 'Awaiting your approval',
  approved: 'Approved — waiting for device',
  used: 'Connected',
  cancelled: 'Cancelled or expired',
};

/**
 * "Pair a computer" for an existing connection (card 008d6ef1, slice A + D-63 E1469).
 *
 * Lists ALL pairing codes / waiting devices from `GET /connectors/:id/pairing`
 * (including codes created from the CLI via `relayhall connectors pair`) so the
 * owner can inspect each reservation's own three words and Approve / Deny / Revoke
 * directly on the RelayHall page (V-220 strict per-reservation binding).
 */
export interface PairComputerPanelProps {
  connection: Connection;
  /** The credential whose scopes the new computer starts from; null when none is live. */
  credential: ConnectionCredential | null;
  /** What this session may delegate now (`GET /principals/me` -> `delegableScopes`). */
  delegableScopes: string[];
  pollIntervalMs?: number;
}

type Phase =
  | { kind: 'choose' }
  | { kind: 'busy' }
  | { kind: 'pairing'; data: PairingSetupData }
  | { kind: 'switched-off'; cancelled: boolean };

export const PairComputerPanel: React.FC<PairComputerPanelProps> = ({
  connection,
  credential,
  delegableScopes,
  pollIntervalMs = 3000,
}) => {
  const template = templateForDescription(connection.service.description);
  const [clientStatus, setClientStatus] = useState<ClientDistributionStatus | null>(null);
  const [confirmNewDevice, setConfirmNewDevice] = useState<boolean | null>(null);
  const [loading, setLoading] = useState(true);
  const [computerOs, setComputerOs] = useState<PairingComputerOs>(() => detectDefaultComputerOs());
  const [phase, setPhase] = useState<Phase>({ kind: 'choose' });
  const [error, setError] = useState<string | null>(null);
  const [reservations, setReservations] = useState<PairingReservationStatus[]>([]);
  const [reservationActionError, setReservationActionError] = useState<string | null>(null);
  const [busyReservationId, setBusyReservationId] = useState<string | null>(null);

  const loadReservations = useCallback(async () => {
    try {
      const res = await authenticatedFetch(`${API_BASE}/connectors/${connection.principalId}/pairing`);
      if (!res.ok) return;
      const payload = await res.json().catch(() => null);
      if (Array.isArray(payload?.reservations)) {
        setReservations(payload.reservations as PairingReservationStatus[]);
      }
    } catch {
      /* Ignore transient read failures on background poll. */
    }
  }, [connection.principalId]);

  useEffect(() => {
    let active = true;
    (async () => {
      const read = async (path: string) => {
        try {
          const res = await authenticatedFetch(`${API_BASE}${path}`);
          return res.ok ? await res.json().catch(() => null) : null;
        } catch {
          return null;
        }
      };
      const [status, policy, pairing] = await Promise.all([
        read('/connectors/client/status'),
        read('/connectors/pairing/policy'),
        read(`/connectors/${connection.principalId}/pairing`),
      ]);
      if (!active) return;
      setClientStatus(status && Array.isArray(status.platforms)
        ? (status as ClientDistributionStatus)
        : { configured: false, instanceKeyFingerprint: null, platforms: [] });
      const value = policy?.policy?.confirmNewDevice;
      setConfirmNewDevice(typeof value === 'boolean' ? value : null);
      if (Array.isArray(pairing?.reservations)) {
        setReservations(pairing.reservations as PairingReservationStatus[]);
      }
      setLoading(false);
    })();
    return () => { active = false; };
  }, [connection.principalId]);

  const hasOpenReservations = reservations.some(
    (item) => item.state === 'pending' || item.state === 'awaiting_approval' || item.state === 'approved',
  );

  useEffect(() => {
    if (phase.kind === 'pairing' || !hasOpenReservations) return;
    const timer = window.setInterval(() => { void loadReservations(); }, pollIntervalMs);
    return () => window.clearInterval(timer);
  }, [phase.kind, hasOpenReservations, loadReservations, pollIntervalMs]);

  const credentialScopes = useMemo(
    () => credential?.effectiveScopes ?? credential?.scopes ?? [],
    [credential],
  );
  const scopes = useMemo(
    () => pairComputerScopes(credentialScopes, delegableScopes),
    [credentialScopes, delegableScopes],
  );
  const platform = clientStatus?.configured ? servablePlatformForOs(computerOs, clientStatus.platforms) : null;
  const reason = pairingUnavailableReason({
    harness: isHarnessTemplate(template),
    manualSetup: false,
    clientStatus,
    platformServable: Boolean(platform),
    confirmNewDevice,
    os: computerOs,
  });
  const name = connection.service.name;
  const transport: ConnectionTransport = credential?.transport === 'mcp' || credential?.transport === 'api'
    ? credential.transport
    : 'any';

  const handleReservationDecision = async (reservationId: string, action: 'approve' | 'deny' | 'revoke') => {
    setBusyReservationId(reservationId);
    setReservationActionError(null);
    try {
      const res = action === 'revoke'
        ? await authenticatedFetch(`${API_BASE}/connectors/${connection.principalId}/pairing/${reservationId}`, {
          method: 'DELETE',
        })
        : await authenticatedFetch(`${API_BASE}/connectors/${connection.principalId}/pairing/${reservationId}/${action}`, {
          method: 'POST',
        });
      if (!res.ok) {
        const payload = await res.json().catch(() => ({}));
        setReservationActionError(payload?.message || `Could not ${action} this pairing code.`);
        return;
      }
      await loadReservations();
    } catch {
      setReservationActionError(`Could not reach the board to ${action} this pairing code.`);
    } finally {
      setBusyReservationId(null);
    }
  };

  const reserve = async () => {
    if (!isHarnessTemplate(template) || !platform || !clientStatus?.instanceKeyFingerprint || scopes.length === 0) return;
    setPhase({ kind: 'busy' });
    setError(null);
    try {
      const res = await authenticatedFetch(`${API_BASE}/connectors/${connection.principalId}/pairing`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scopes, transport, label: name.slice(0, 128) }),
      });
      const payload = await res.json().catch(() => ({}));
      if (!res.ok || !payload?.reservation) {
        setError(payload?.message || 'Could not start a pairing code.');
        setPhase({ kind: 'choose' });
        return;
      }
      if (payload.reservation.confirmNewDevice !== true) {
        const cancel = await authenticatedFetch(
          `${API_BASE}/connectors/${connection.principalId}/pairing/${String(payload.reservation.id)}`,
          { method: 'DELETE' },
        ).catch(() => null);
        setPhase({ kind: 'switched-off', cancelled: Boolean(cancel?.ok) });
        return;
      }
      setPhase({
        kind: 'pairing',
        data: {
          connectorPrincipalId: connection.principalId,
          connectorName: name,
          slug: connection.service.slug,
          harness: template.harness.key,
          harnessLabel: template.label,
          platform: platform.platform,
          archiveFilename: platform.archiveFilename,
          archiveSha256: platform.archiveSha256,
          sourceDigest: platform.sourceDigest,
          instanceKeyFingerprint: clientStatus.instanceKeyFingerprint,
          trustRoot: platform.signerKind === 'publisher' || platform.signerKind === 'instance' ? platform.signerKind : null,
          reservationId: String(payload.reservation.id),
          pairingCode: String(payload.reservation.pairingCode),
          expiresAt: String(payload.reservation.expiresAt),
          scopes,
          transport,
          os: computerOs,
        },
      });
    } catch {
      setError('Could not reach the board to start a pairing code.');
      setPhase({ kind: 'choose' });
    }
  };

  const titleId = `conn-pair-${connection.principalId}`;
  const visibleReservations = phase.kind === 'pairing'
    ? reservations.filter((item) => item.id !== phase.data.reservationId)
    : reservations;

  return (
    <section className="conn-adv-section conn-pair-panel" aria-labelledby={titleId} data-testid="pair-computer-panel">
      <h3 id={titleId}>{PAIR_COMPUTER_LABEL}</h3>
      <p className="conn-note">{pairComputerIntro(name)}</p>
      <p className="conn-note">{SEPARATE_CONNECTION_NOTE}</p>

      {visibleReservations.length > 0 && (
        <div className="conn-reservations-box" data-testid="pairing-reservations-list">
          <h4 className="conn-reservations-title">Pairing codes &amp; waiting devices</h4>
          {reservations.length >= 25 && (
            <p className="conn-note" data-testid="pairing-reservations-cap">
              Showing the 25 most recent pairing codes.
            </p>
          )}
          {reservationActionError && <p className="conn-error" role="alert">{reservationActionError}</p>}
          <ul className="conn-reservations-list">
            {visibleReservations.map((item) => {
              const busyThis = busyReservationId === item.id;
              return (
                <li key={item.id} className="conn-reservation-item" data-testid={`pairing-reservation-${item.id}`}>
                  <div className="conn-reservation-head">
                    <strong className="conn-reservation-state">{RESERVATION_STATE_LABELS[item.state]}</strong>
                    <span className="conn-note">
                      {item.usedByDevice || item.deviceName || 'Unclaimed code'}
                      {item.deviceOs ? ` (${item.deviceOs})` : ''}
                    </span>
                  </div>
                  <p className="conn-note">
                    {item.statusMessage
                      ? item.statusMessage
                      : item.state === 'pending'
                        ? `Expires ${formatDateTime(item.expiresAt)}`
                        : `Created ${formatDateTime(item.createdAt)}`}
                  </p>
                  {item.state === 'awaiting_approval' && (
                    <div className="conn-reservation-approval">
                      {item.phrase ? (
                        <p className="conn-note" data-testid={`pairing-phrase-${item.id}`}>
                          Check that the three words match your terminal:{' '}
                          <code className="conn-inline-code">{item.phrase}</code>
                        </p>
                      ) : (
                        <p className="conn-warn" role="status">
                          Confirmation phrase missing — deny this code if unexpected.
                        </p>
                      )}
                      <div className="conn-actions">
                        <Button
                          variant="secondary"
                          size="compact"
                          disabled={busyThis || busyReservationId !== null}
                          onClick={() => void handleReservationDecision(item.id, 'deny')}
                        >
                          Deny
                        </Button>
                        <Button
                          size="compact"
                          disabled={busyThis || busyReservationId !== null || !item.phrase}
                          onClick={() => void handleReservationDecision(item.id, 'approve')}
                        >
                          Approve
                        </Button>
                      </div>
                    </div>
                  )}
                  {item.state === 'pending' && (
                    <div className="conn-actions">
                      <Button
                        variant="secondary"
                        size="compact"
                        disabled={busyThis || busyReservationId !== null}
                        onClick={() => void handleReservationDecision(item.id, 'revoke')}
                      >
                        Revoke
                      </Button>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {phase.kind === 'pairing' ? (
        <PairingSetupPane data={phase.data} origin={typeof window !== 'undefined' ? window.location.origin : ''} />
      ) : phase.kind === 'switched-off' ? (
        <p className="conn-warn" role="alert" data-testid="pair-computer-unavailable">
          {confirmationSwitchedOffNote(name, phase.cancelled)}
        </p>
      ) : loading ? (
        <p className="conn-note"><Loader2 className="conn-spin" aria-hidden="true" /> Reading this board&rsquo;s pairing setup&hellip;</p>
      ) : (
        <>
          <div className="conn-templates" role="radiogroup" aria-label="Which computer are you adding?">
            {(['windows', 'macos', 'linux'] as PairingComputerOs[]).map((os) => (
              <div key={os} className="conn-template">
                <button
                  type="button"
                  role="radio"
                  aria-checked={computerOs === os}
                  className={computerOs === os ? 'conn-template-btn conn-template-btn--on' : 'conn-template-btn'}
                  onClick={() => setComputerOs(os)}
                >
                  <span className="conn-template-label">{OS_LABEL[os]}</span>
                </button>
              </div>
            ))}
          </div>
          {!credential ? (
            <p className="conn-note" data-testid="pair-computer-unavailable">
              Choose the credential this computer should start from under Setup first; only a live one can be copied.
            </p>
          ) : reason ? (
            <p className="conn-note" data-testid="pair-computer-unavailable">
              {pairingFallbackNote(reason, computerOs) ?? 'Pairing is not available for this connection.'}{' '}
              Use Setup to install it by hand.
            </p>
          ) : scopes.length === 0 ? (
            <p className="conn-note" data-testid="pair-computer-unavailable">
              Nothing on this connection&rsquo;s token is something you may pass on now, so there is nothing to pair.
            </p>
          ) : (
            <>
              <p className="conn-note">{pairComputerScopeSentence(scopes.length)}</p>
              <div className="conn-actions">
                <Button onClick={() => void reserve()} disabled={phase.kind === 'busy'}>
                  {phase.kind === 'busy' ? 'Starting…' : 'Get a pairing code'}
                </Button>
              </div>
            </>
          )}
          {error && <p className="conn-error" role="alert">{error}</p>}
        </>
      )}
    </section>
  );
};
