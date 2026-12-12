import React, { useCallback, useEffect, useState } from 'react';
import {
  Check,
  Copy,
  Download,
  KeyRound,
  Loader2,
  MessageSquareText,
  RefreshCw,
  ShieldAlert,
  Terminal,
  Wrench,
} from 'lucide-react';
import { Button } from '../Button';
import { authenticatedFetch } from '../../utils/auth';
import { formatDateTime } from '../../utils/dateFormat';
import {
  BootstrapInstructions,
  ClientBundlePlatform,
  Connection,
  ConnectionTemplate,
  ConnectionTransport,
  HarnessKey,
  PairingComputerOs,
  PairingReservationStatus,
  composeAgentExchangeBootstrapPrompt,
  composeBrowserDownloadGuide,
  composeManualPackFromToken,
  composePairingBootstrapPrompt,
  installLineFor,
  installNoteFor,
  validateBoardOrigin,
} from '../../types/connections';
import {
  CONFIRMATION_WINDOW_NOTE,
  EXISTING_CONNECTOR_NOTE,
  INSTALLER_OTHER_OS_NOTE,
  ManualReason,
  PERSON_APPROVES_NOTE,
  WHERE,
  confirmationSwitchedOffNote,
  manualSetupHeader,
} from '../../types/connectionSteps';
import { BootstrapPane } from './BootstrapPane';
import { SetupStep } from './StepWhere';
import './connections.css';

const API_BASE = import.meta.env.VITE_API_BASE_URL || '/api';

export type WizardStep3Option = 'download' | 'bootstrap' | 'technical';

export interface PairingSetupData {
  connectorPrincipalId: string;
  connectorName: string;
  slug: string;
  harness: HarnessKey;
  harnessLabel: string;
  platform?: ClientBundlePlatform | null;
  archiveFilename?: string | null;
  archiveSha256?: string | null;
  sourceDigest?: string | null;
  instanceKeyFingerprint?: string | null;
  trustRoot?: 'publisher' | 'instance' | null;
  os?: PairingComputerOs;
  unavailableReason?: ManualReason | null;
  reservationId: string;
  pairingCode: string;
  expiresAt: string;
  scopes: string[];
  transport: 'any' | 'mcp' | 'api';
}

export interface PairingSetupPaneProps {
  data: PairingSetupData;
  origin: string;
  onPairedChange?: (paired: boolean) => void;
  onSecretShown?: (shown: boolean) => void;
  mode?: 'standalone' | 'wizard';
  pollIntervalMs?: number;
}

export const PairingSetupPane: React.FC<PairingSetupPaneProps> = ({
  data,
  origin,
  onPairedChange,
  onSecretShown,
  mode = 'standalone',
  pollIntervalMs = 3000,
}) => {
  const [pairingCode, setPairingCode] = useState(data.pairingCode);
  const [reservationId, setReservationId] = useState(data.reservationId);
  const [expiresAt, setExpiresAt] = useState(data.expiresAt);
  const [reservation, setReservation] = useState<PairingReservationStatus | null>(null);
  const [ownMissing, setOwnMissing] = useState(false);
  const [, setExpiryTick] = useState(0);
  const [copied, setCopied] = useState<'prompt' | 'code' | 'run' | 'api' | 'mcp' | 'blocked' | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [confirmationOff, setConfirmationOff] = useState<null | { cancelled: boolean }>(null);
  const [activeOption, setActiveOption] = useState<WizardStep3Option>(() => (data.platform ? 'download' : 'bootstrap'));
  const [manualSecret, setManualSecret] = useState<string | null>(null);
  const [manualMintError, setManualMintError] = useState<string | null>(null);
  const [mintingManual, setMintingManual] = useState(false);

  useEffect(() => {
    setPairingCode(data.pairingCode);
    setReservationId(data.reservationId);
    setExpiresAt(data.expiresAt);
    setReservation(null);
    setOwnMissing(false);
    setActiveOption(data.platform ? 'download' : 'bootstrap');
  }, [data.pairingCode, data.reservationId, data.expiresAt, data.platform]);

  const pollStatus = useCallback(async () => {
    try {
      const res = await authenticatedFetch(`${API_BASE}/connectors/${data.connectorPrincipalId}/pairing/${reservationId}`);
      if (res.status === 404) {
        setReservation(null);
        setOwnMissing(true);
        onPairedChange?.(false);
        return;
      }
      if (!res.ok) return;
      const payload = await res.json().catch(() => null);
      const current = payload?.reservation && typeof payload.reservation === 'object'
        ? (payload.reservation as PairingReservationStatus)
        : Array.isArray(payload?.reservations)
          ? ((payload.reservations as PairingReservationStatus[]).find((item) => item.id === reservationId) ?? null)
          : null;
      setReservation(current);
      setOwnMissing(current === null);
      onPairedChange?.(current?.state === 'used');
    } catch {
      /* Ignore transient poll errors; next tick retries. */
    }
  }, [data.connectorPrincipalId, reservationId, onPairedChange]);

  const own = reservation && reservation.id === reservationId ? reservation : null;

  useEffect(() => {
    void pollStatus();
    if (own?.state === 'used' || own?.state === 'cancelled') return;
    const timer = window.setInterval(() => { void pollStatus(); }, pollIntervalMs);
    return () => window.clearInterval(timer);
  }, [pollStatus, pollIntervalMs, own?.state]);

  // V-220 N1: redraw right when expiresAt passes so an absent own reservation
  // transitions cleanly from "Waiting..." to "no longer open" without waiting
  // for another poll response.
  useEffect(() => {
    if (!ownMissing || own?.state === 'used' || own?.state === 'cancelled') return;
    const deadlineMs = Date.parse(expiresAt);
    if (!Number.isFinite(deadlineMs)) return;
    const remaining = deadlineMs - Date.now();
    if (remaining <= 0) return;
    const timer = window.setTimeout(() => {
      setExpiryTick((tick) => tick + 1);
    }, remaining + 20);
    return () => window.clearTimeout(timer);
  }, [ownMissing, own?.state, expiresAt]);

  const cleanOrigin = validateBoardOrigin(origin);
  const hasSignedBundle = Boolean(
    data.platform && data.archiveFilename && data.archiveSha256 && data.instanceKeyFingerprint,
  );
  const computerOs: PairingComputerOs = data.os ?? (data.platform?.startsWith('darwin')
    ? 'macos'
    : data.platform?.startsWith('linux')
      ? 'linux'
      : 'windows');

  const prompt = cleanOrigin
    ? (hasSignedBundle
      ? composePairingBootstrapPrompt({
        origin: cleanOrigin,
        harness: data.harness,
        harnessLabel: data.harnessLabel,
        platform: data.platform as ClientBundlePlatform,
        archiveFilename: data.archiveFilename as string,
        archiveSha256: data.archiveSha256 as string,
        instanceKeyFingerprint: data.instanceKeyFingerprint as string,
        pairingCode,
        connectorName: data.slug,
        trustRoot: data.trustRoot ?? undefined,
      })
      : composeAgentExchangeBootstrapPrompt({
        origin: cleanOrigin,
        harness: data.harness,
        harnessLabel: data.harnessLabel,
        os: computerOs,
        pairingCode,
        connectorName: data.slug,
      }))
    : null;

  const downloadUrl = cleanOrigin && hasSignedBundle
    ? `${cleanOrigin}/connectors/client/${data.platform}/${data.archiveFilename}`
    : null;
  const guide = cleanOrigin && hasSignedBundle
    ? composeBrowserDownloadGuide({
      origin: cleanOrigin,
      platform: data.platform as ClientBundlePlatform,
      archiveFilename: data.archiveFilename as string,
      archiveSha256: data.archiveSha256 as string,
    })
    : null;

  const trustFlags = data.trustRoot === 'instance'
    ? " --trust-root instance --instance-public-key '<verified-instance-key>'"
    : data.trustRoot === 'publisher' ? ' --trust-root publisher' : '';
  const installCommand = cleanOrigin && hasSignedBundle
    ? (String(data.platform).startsWith('windows')
      ? `'${pairingCode}' | & '<folder>\\relayhall.cmd' connector install --harness ${data.harness} --board ${cleanOrigin} --pair-stdin --instance-key ${data.instanceKeyFingerprint}${trustFlags}${data.slug ? ` --name "${data.slug}"` : ''}`
      : `printf '%s\\n' '${pairingCode}' | <folder>/relayhall connector install --harness ${data.harness} --board ${cleanOrigin} --pair-stdin --instance-key ${data.instanceKeyFingerprint}${trustFlags}${data.slug ? ` --name "${data.slug}"` : ''}`)
    : null;

  const technicalDetails = {
    boardOrigin: cleanOrigin,
    apiEndpoint: `${cleanOrigin}/api`,
    mcpEndpoint: `${cleanOrigin}/api/mcp`,
    harness: data.harness,
    connectorPrincipalId: data.connectorPrincipalId,
    slug: data.slug,
    transport: data.transport,
    reservationId,
    ...(hasSignedBundle ? {
      platform: data.platform,
      downloadUrl,
      archiveFilename: data.archiveFilename,
      archiveSha256: data.archiveSha256,
      sourceDigest: data.sourceDigest,
      instanceKeyFingerprint: data.instanceKeyFingerprint,
    } : {}),
  };

  const copyValue = async (which: 'prompt' | 'code' | 'run' | 'api' | 'mcp', value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(which);
      window.setTimeout(() => setCopied((c) => (c === which ? null : c)), 2000);
    } catch {
      setCopied('blocked');
    }
  };

  const handlePairAgain = async () => {
    setBusyAction('reissue');
    setActionError(null);
    try {
      const res = await authenticatedFetch(`${API_BASE}/connectors/${data.connectorPrincipalId}/pairing`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scopes: data.scopes,
          transport: data.transport,
          label: data.connectorName.slice(0, 128),
        }),
      });
      const payload = await res.json().catch(() => ({}));
      if (!res.ok || !payload?.reservation) {
        setActionError(payload?.message || 'Could not create a new pairing code.');
        return;
      }
      if (payload.reservation.confirmNewDevice !== true) {
        const cancel = await authenticatedFetch(`${API_BASE}/connectors/${data.connectorPrincipalId}/pairing`, { method: 'DELETE' })
          .catch(() => null);
        setConfirmationOff({ cancelled: Boolean(cancel?.ok) });
        onPairedChange?.(false);
        return;
      }
      setPairingCode(String(payload.reservation.pairingCode));
      setReservationId(String(payload.reservation.id));
      setExpiresAt(String(payload.reservation.expiresAt));
      setReservation(null);
      setOwnMissing(false);
      onPairedChange?.(false);
    } catch {
      setActionError('Could not reach the board to start a new pairing code.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleDecision = async (decision: 'approve' | 'deny') => {
    setBusyAction(decision);
    setActionError(null);
    try {
      const res = await authenticatedFetch(
        `${API_BASE}/connectors/${data.connectorPrincipalId}/pairing/${reservationId}/${decision}`,
        { method: 'POST' },
      );
      if (!res.ok) {
        const payload = await res.json().catch(() => ({}));
        setActionError(payload?.message || `Could not ${decision} this device.`);
        return;
      }
      await pollStatus();
    } catch {
      setActionError(`Could not reach the board to ${decision} this device.`);
    } finally {
      setBusyAction(null);
    }
  };

  const handleRevoke = async () => {
    setBusyAction('revoke');
    setActionError(null);
    try {
      const res = await authenticatedFetch(`${API_BASE}/connectors/${data.connectorPrincipalId}/pairing`, {
        method: 'DELETE',
      });
      if (!res.ok) {
        const payload = await res.json().catch(() => ({}));
        setActionError(payload?.message || 'Could not revoke open pairing codes.');
        return;
      }
      await pollStatus();
    } catch {
      setActionError('Could not reach the board to revoke open pairing codes.');
    } finally {
      setBusyAction(null);
    }
  };

  const mintManualToken = async () => {
    setMintingManual(true);
    setManualMintError(null);
    try {
      const res = await authenticatedFetch(`${API_BASE}/principals/me/connectors/${data.connectorPrincipalId}/credentials`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          label: `${data.connectorName.slice(0, 100)} (manual)`,
          transport: data.transport,
          scopes: data.scopes,
        }),
      });
      const payload = await res.json().catch(() => ({}));
      if (!res.ok || payload?.success !== true || typeof payload?.secretOnce !== 'string') {
        setManualMintError(payload?.message || payload?.error || 'Could not generate a manual token.');
        return;
      }
      setManualSecret(payload.secretOnce);
      onSecretShown?.(true);
    } catch {
      setManualMintError('Could not reach the board to generate a manual token.');
    } finally {
      setMintingManual(false);
    }
  };

  const state = own?.state ?? 'pending';
  const ownExpired = ownMissing && Date.parse(expiresAt) <= Date.now();

  if (!prompt) {
    return (
      <div className="conn-bootstrap">
        <p className="conn-error" role="alert" data-testid="pairing-origin-invalid">
          The board address is malformed, so the pairing prompt was withheld. Open RelayHall on a valid http(s) origin.
        </p>
      </div>
    );
  }

  if (confirmationOff) {
    return (
      <div className="conn-bootstrap">
        <p className="conn-warn" role="alert" data-testid="pairing-switched-off">
          <ShieldAlert size={16} aria-hidden="true" />
          <span>{confirmationSwitchedOffNote(data.connectorName, confirmationOff.cancelled)}</span>
        </p>
      </div>
    );
  }

  const confirmationPanel = (
    <div className="conn-authority" data-testid="pairing-status-panel" aria-live="polite">
      {state === 'used' ? (
        <p className="conn-note">Approved. The token went to that computer.</p>
      ) : state === 'awaiting_approval' ? (
        <div>
          <p className="conn-authority-line">
            <strong>Confirm this device:</strong>{' '}
            <span>{own?.deviceName || 'A computer'}</span>
          </p>
          {own?.phrase && (
            <p className="conn-note" data-testid="pairing-confirmation-phrase">
              Check that the three words match your terminal: <code className="conn-inline-code">{own.phrase}</code>
            </p>
          )}
          <div className="conn-actions">
            <Button variant="secondary" onClick={() => handleDecision('deny')} disabled={busyAction !== null}>
              Deny
            </Button>
            <Button onClick={() => handleDecision('approve')} disabled={busyAction !== null}>
              Approve
            </Button>
          </div>
        </div>
      ) : state === 'cancelled' ? (
        <p className="conn-note">This pairing code was cancelled or expired before use.</p>
      ) : ownExpired ? (
        <p className="conn-note" data-testid="pairing-own-missing">
          This pairing code is no longer open. Use Pair again for a new code.
        </p>
      ) : (
        <p className="conn-authority-line">
          <Loader2 size={16} className="conn-spin" aria-hidden="true" />
          <span>Waiting for your computer&hellip; (code expires {formatDateTime(expiresAt)})</span>
        </p>
      )}

      <p className="conn-note">{PERSON_APPROVES_NOTE}</p>
      <p className="conn-note">{CONFIRMATION_WINDOW_NOTE}</p>

      {actionError && <p className="conn-error" role="alert">{actionError}</p>}

      <div className="conn-actions">
        <Button variant="secondary" onClick={handlePairAgain} disabled={busyAction !== null} icon={<RefreshCw size={16} aria-hidden="true" />}>
          Pair again
        </Button>
        {state !== 'used' && state !== 'cancelled' && (
          <Button variant="secondary" onClick={handleRevoke} disabled={busyAction !== null}>
            Revoke
          </Button>
        )}
      </div>
    </div>
  );

  const connectedStep = (
    <SetupStep number={mode === 'wizard' ? 3 : 3} title="Connected" where={WHERE.pairingDone}>
      {state === 'used' ? (
        <div className="conn-notice" data-testid="pairing-connected-banner">
          <strong>Connected: {own?.usedByDevice || own?.deviceName || 'Paired computer'}</strong>
        </div>
      ) : (
        <p className="conn-note">Not connected yet.</p>
      )}
    </SetupStep>
  );

  if (mode === 'standalone') {
    return (
      <div className="conn-bootstrap">
        <SetupStep number={1} title="Copy the setup prompt" where={WHERE.pairingPrompt(data.platform ?? 'windows-x64')} startHere>
          <p className="conn-note">{EXISTING_CONNECTOR_NOTE}</p>
          <div className="conn-copyblock">
            <div className="conn-copyblock-head">
              <span className="conn-copyblock-title">
                <MessageSquareText size={16} aria-hidden="true" /> Setup prompt (no secret token inside)
              </span>
              <button
                type="button"
                className="conn-copybtn"
                onClick={() => copyValue('prompt', prompt)}
                aria-label="Copy the setup prompt"
              >
                {copied === 'prompt'
                  ? <><Check size={16} aria-hidden="true" /> Copied</>
                  : <><Copy size={16} aria-hidden="true" /> Copy</>}
              </button>
            </div>
            <pre className="conn-copyblock-body conn-copyblock-body--wrap" data-testid="pairing-bootstrap-prompt">
              <code>{prompt}</code>
            </pre>
          </div>
          {copied === 'blocked' && (
            <p className="conn-warn" role="status">
              Your browser refused clipboard access — select the setup prompt above and copy it by hand.
            </p>
          )}
        </SetupStep>

        <SetupStep number={2} title="Confirm this device" where={WHERE.pairingConfirm}>
          {confirmationPanel}
        </SetupStep>

        {connectedStep}

        <details className="conn-manual" data-testid="pairing-technical-details">
          <summary className="conn-manual-summary">Technical details</summary>
          <pre className="conn-copyblock-body conn-copyblock-body--wrap"><code>{JSON.stringify(technicalDetails, null, 2)}</code></pre>
        </details>

        {guide && downloadUrl && data.archiveFilename && (
          <details className="conn-manual" data-testid="pairing-browser-guide">
            <summary className="conn-manual-summary">{guide.title}</summary>
            <p className="conn-note">{guide.summary}</p>
            <p className="conn-note">
              Download:{' '}
              <a href={downloadUrl} target="_blank" rel="noopener noreferrer">
                {data.archiveFilename}
              </a>
            </p>
            <ol className="conn-bootstrap-guidance">
              {guide.steps.map((step) => (
                <li key={step}>{step.replace(/^\d+\.\s+/, '')}</li>
              ))}
            </ol>
            <p className="conn-warn" role="note">
              <ShieldAlert size={16} aria-hidden="true" />
              <span>{guide.noWarningStatement}</span>
            </p>
          </details>
        )}
      </div>
    );
  }

  const manualPack = manualSecret
    ? composeManualPackFromToken({
      boardEndpoint: `${cleanOrigin}/api`,
      secretOnce: manualSecret,
      scopes: data.scopes,
    })
    : null;

  return (
    <div className="conn-bootstrap">
      <div className="conn-step3-tabs" role="tablist" aria-label="Setup options">
        <button
          type="button"
          role="tab"
          aria-selected={activeOption === 'download'}
          className={activeOption === 'download' ? 'conn-step3-tab conn-step3-tab--on' : 'conn-step3-tab'}
          onClick={() => setActiveOption('download')}
          data-testid="wizard-tab-download"
        >
          <Download size={16} aria-hidden="true" />
          <span>1. Download installer</span>
          {data.platform && <span className="conn-start-here">Default</span>}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeOption === 'bootstrap'}
          className={activeOption === 'bootstrap' ? 'conn-step3-tab conn-step3-tab--on' : 'conn-step3-tab'}
          onClick={() => setActiveOption('bootstrap')}
          data-testid="wizard-tab-bootstrap"
        >
          <MessageSquareText size={16} aria-hidden="true" />
          <span>2. Agent Bootstrap</span>
          {!data.platform && <span className="conn-start-here">Default</span>}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeOption === 'technical'}
          className={activeOption === 'technical' ? 'conn-step3-tab conn-step3-tab--on' : 'conn-step3-tab'}
          onClick={() => setActiveOption('technical')}
          data-testid="wizard-tab-technical"
        >
          <Wrench size={16} aria-hidden="true" />
          <span>3. Technical details</span>
        </button>
      </div>

      {activeOption === 'download' && (
        <div role="tabpanel" className="conn-step3-panel" data-testid="wizard-option-download">
          {hasSignedBundle && downloadUrl && data.archiveFilename ? (
            <>
              <div className="conn-download-card">
                <p className="conn-note">
                  Easiest setup — no pre-installed CLI required. Download the client package, run it with your
                  temporary onboarding code, then approve the device here.
                </p>
                <div className="conn-actions">
                  <a
                    className="btn btn-primary conn-download-btn"
                    href={downloadUrl}
                    download={data.archiveFilename}
                    data-testid="wizard-download-btn"
                  >
                    <Download size={16} aria-hidden="true" /> Click here to download ({data.archiveFilename})
                  </a>
                </div>
              </div>

              <SetupStep number={1} title="Run with your temporary onboarding code" where={WHERE.installLine} startHere>
                <div className="conn-copyblock">
                  <div className="conn-copyblock-head">
                    <span className="conn-copyblock-title">
                      <KeyRound size={16} aria-hidden="true" /> Temporary onboarding code (10 min, single-use)
                    </span>
                    <button
                      type="button"
                      className="conn-copybtn"
                      onClick={() => copyValue('code', pairingCode)}
                      aria-label="Copy the temporary onboarding code"
                    >
                      {copied === 'code'
                        ? <><Check size={16} aria-hidden="true" /> Copied</>
                        : <><Copy size={16} aria-hidden="true" /> Copy</>}
                    </button>
                  </div>
                  <pre className="conn-install-body" data-testid="wizard-onboarding-code"><code>{pairingCode}</code></pre>
                </div>
                {installCommand && (
                  <div className="conn-copyblock">
                    <div className="conn-copyblock-head">
                      <span className="conn-copyblock-title">
                        <Terminal size={16} aria-hidden="true" /> Run extracted launcher
                      </span>
                      <button
                        type="button"
                        className="conn-copybtn"
                        onClick={() => copyValue('run', installCommand)}
                        aria-label="Copy the launcher command"
                      >
                        {copied === 'run'
                          ? <><Check size={16} aria-hidden="true" /> Copied</>
                          : <><Copy size={16} aria-hidden="true" /> Copy</>}
                      </button>
                    </div>
                    <pre className="conn-install-body" data-testid="wizard-download-run"><code>{installCommand}</code></pre>
                  </div>
                )}
              </SetupStep>

              <SetupStep number={2} title="Confirm this device" where={WHERE.pairingConfirm}>
                {confirmationPanel}
              </SetupStep>

              {connectedStep}

              {guide && (
                <details className="conn-manual" data-testid="pairing-browser-guide">
                  <summary className="conn-manual-summary">{guide.title}</summary>
                  <p className="conn-note">{guide.summary}</p>
                  <ol className="conn-bootstrap-guidance">
                    {guide.steps.map((step) => (
                      <li key={step}>{step.replace(/^\d+\.\s+/, '')}</li>
                    ))}
                  </ol>
                  <p className="conn-warn" role="note">
                    <ShieldAlert size={16} aria-hidden="true" />
                    <span>{guide.noWarningStatement}</span>
                  </p>
                </details>
              )}
            </>
          ) : (
            <div className="conn-download-card" data-testid="wizard-download-unavailable">
              <p className="conn-note">
                {manualSetupHeader(data.unavailableReason ?? 'no-signing-key', computerOs)} A downloadable client
                installer package is not served on this board yet.
              </p>
              <p className="conn-note">
                Use <strong>Agent Bootstrap</strong> to let your local agent exchange a one-time onboarding code
                directly into secure storage (no raw <code className="conn-inline-code">rh_</code> token in chat), or
                open <strong>Technical details</strong> for manual configuration.
              </p>
              <div className="conn-actions">
                <Button onClick={() => setActiveOption('bootstrap')}>
                  Use Agent Bootstrap (recommended)
                </Button>
                <Button variant="secondary" onClick={() => setActiveOption('technical')}>
                  Open Technical details
                </Button>
              </div>
            </div>
          )}
        </div>
      )}

      {activeOption === 'bootstrap' && (
        <div role="tabpanel" className="conn-step3-panel" data-testid="wizard-option-bootstrap">
          <SetupStep number={1} title="Paste this single block into your agent" where={WHERE.pairingPrompt(data.platform ?? 'windows-x64')} startHere>
            <p className="conn-note">
              Carries only a short-lived one-time onboarding exchange code — your local agent exchanges it straight into
              secure storage, so raw <code className="conn-inline-code">rh_</code> tokens never enter chat logs.
            </p>
            <p className="conn-note">{EXISTING_CONNECTOR_NOTE}</p>
            <div className="conn-copyblock">
              <div className="conn-copyblock-head">
                <span className="conn-copyblock-title">
                  <MessageSquareText size={16} aria-hidden="true" /> Agent Bootstrap ({data.harnessLabel} — no secret token inside)
                </span>
                <button
                  type="button"
                  className="conn-copybtn"
                  onClick={() => copyValue('prompt', prompt)}
                  aria-label="Copy the agent bootstrap prompt"
                >
                  {copied === 'prompt'
                    ? <><Check size={16} aria-hidden="true" /> Copied</>
                    : <><Copy size={16} aria-hidden="true" /> Copy</>}
                </button>
              </div>
              <pre className="conn-copyblock-body conn-copyblock-body--wrap" data-testid="pairing-bootstrap-prompt">
                <code>{prompt}</code>
              </pre>
            </div>
          </SetupStep>

          <SetupStep number={2} title="Confirm this device" where={WHERE.pairingConfirm}>
            {confirmationPanel}
          </SetupStep>

          {connectedStep}
        </div>
      )}

      {activeOption === 'technical' && (
        <div role="tabpanel" className="conn-step3-panel" data-testid="wizard-option-technical">
          <div className="conn-copyblock">
            <div className="conn-copyblock-head">
              <span className="conn-copyblock-title">API &amp; MCP endpoints</span>
            </div>
            <div className="conn-tech-fields">
              <div className="conn-tech-row">
                <span>API endpoint: <code className="conn-inline-code">{technicalDetails.apiEndpoint}</code></span>
                <button
                  type="button"
                  className="conn-copybtn"
                  onClick={() => copyValue('api', technicalDetails.apiEndpoint)}
                  aria-label="Copy API endpoint"
                >
                  {copied === 'api' ? <><Check size={16} aria-hidden="true" /> Copied</> : <><Copy size={16} aria-hidden="true" /> Copy</>}
                </button>
              </div>
              <div className="conn-tech-row">
                <span>MCP endpoint: <code className="conn-inline-code">{technicalDetails.mcpEndpoint}</code></span>
                <button
                  type="button"
                  className="conn-copybtn"
                  onClick={() => copyValue('mcp', technicalDetails.mcpEndpoint)}
                  aria-label="Copy MCP endpoint"
                >
                  {copied === 'mcp' ? <><Check size={16} aria-hidden="true" /> Copied</> : <><Copy size={16} aria-hidden="true" /> Copy</>}
                </button>
              </div>
            </div>
          </div>

          <details className="conn-manual" data-testid="pairing-technical-details">
            <summary className="conn-manual-summary">Connection metadata &amp; JSON summary</summary>
            <pre className="conn-copyblock-body conn-copyblock-body--wrap"><code>{JSON.stringify(technicalDetails, null, 2)}</code></pre>
          </details>

          {!manualPack ? (
            <div className="conn-download-card">
              <p className="conn-note">
                Need a raw <code className="conn-inline-code">rh_</code> token and manual JSON/TOML configs for{' '}
                Claude Code, Codex, Antigravity, VS Code, or CLI? Generate a one-time manual token below.
              </p>
              {manualMintError && <p className="conn-error" role="alert">{manualMintError}</p>}
              <div className="conn-actions">
                <Button
                  variant="secondary"
                  onClick={() => void mintManualToken()}
                  disabled={mintingManual}
                  icon={<KeyRound size={16} aria-hidden="true" />}
                >
                  {mintingManual ? 'Generating…' : 'Generate one-time manual token'}
                </Button>
              </div>
            </div>
          ) : (
            <BootstrapPane
              mcpConfig={manualPack.mcpConfig}
              cliEnv={manualPack.cliEnv}
              bootstrapLine={manualPack.bootstrapLine}
              bootstrapPrompt={manualPack.bootstrapPrompt}
              configurationGuidance={manualPack.configurationGuidance}
              boardEndpoint={manualPack.boardEndpoint}
              transport={data.transport}
              initialTab={data.harness === 'claude-code' ? 'claudeCode' : data.harness === 'codex' ? 'codex' : 'generic'}
              place={computerOs === 'windows' ? 'client' : 'harness-other-os'}
              carriesSecret
              recovery="open My connections > Advanced > Create credential"
            />
          )}
        </div>
      )}

      {copied === 'blocked' && (
        <p className="conn-warn" role="status">
          Your browser refused clipboard access — select the block above and copy it by hand.
        </p>
      )}
    </div>
  );
};

export interface ConnectionSetupPaneProps {
  connection: Connection;
  instructions: BootstrapInstructions;
  transport: ConnectionTransport;
  template: ConnectionTemplate | null;
  recovery: string;
  mayPairComputer: boolean;
  onOpenPair?: () => void;
}

/**
 * Re-shown Setup guide for an existing connection in My connections (`E1519`).
 * Shares the exact same 3-option progressive setup layout as ConnectAgentWizard Step 3:
 *   1. Step-by-step guide with option to download/pair a computer when ready,
 *   2. Single all-in-one Agent Bootstrap prompt (no raw secret inside),
 *   3. Technical details with API/MCP endpoints and all client JSON config files.
 */
export const ConnectionSetupPane: React.FC<ConnectionSetupPaneProps> = ({
  connection,
  instructions,
  transport,
  template,
  recovery,
  mayPairComputer,
  onOpenPair,
}) => {
  const [activeOption, setActiveOption] = useState<WizardStep3Option>('download');
  const [copied, setCopied] = useState<'install' | 'prompt' | 'api' | 'mcp' | 'blocked' | null>(null);

  const installLine = installLineFor(template, instructions.boardEndpoint);
  const installNote = installNoteFor(template);
  const cleanApiEndpoint = instructions.boardEndpoint.replace(/\/+$/, '');
  const mcpEndpoint = `${cleanApiEndpoint}/mcp`;
  const guidanceList = Array.isArray(instructions.configurationGuidance)
    ? instructions.configurationGuidance
    : typeof instructions.configurationGuidance === 'string' && String(instructions.configurationGuidance).trim()
      ? [String(instructions.configurationGuidance)]
      : [];
  const cliEnvList = Array.isArray(instructions.cliEnv) ? instructions.cliEnv : [];

  const copyValue = async (which: 'install' | 'prompt' | 'api' | 'mcp', value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(which);
      window.setTimeout(() => setCopied((c) => (c === which ? null : c)), 2000);
    } catch {
      setCopied('blocked');
    }
  };

  return (
    <div className="conn-bootstrap" data-testid={`connection-setup-${connection.principalId}`}>
      <div className="conn-step3-tabs" role="tablist" aria-label="Setup options">
        <button
          type="button"
          role="tab"
          aria-selected={activeOption === 'download'}
          className={activeOption === 'download' ? 'conn-step3-tab conn-step3-tab--on' : 'conn-step3-tab'}
          onClick={() => setActiveOption('download')}
          data-testid="wizard-tab-download"
        >
          <Download size={16} aria-hidden="true" />
          <span>1. Step-by-step &amp; Download</span>
          <span className="conn-start-here">Default</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeOption === 'bootstrap'}
          className={activeOption === 'bootstrap' ? 'conn-step3-tab conn-step3-tab--on' : 'conn-step3-tab'}
          onClick={() => setActiveOption('bootstrap')}
          data-testid="wizard-tab-bootstrap"
        >
          <MessageSquareText size={16} aria-hidden="true" />
          <span>2. Agent Bootstrap</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeOption === 'technical'}
          className={activeOption === 'technical' ? 'conn-step3-tab conn-step3-tab--on' : 'conn-step3-tab'}
          onClick={() => setActiveOption('technical')}
          data-testid="wizard-tab-technical"
        >
          <Wrench size={16} aria-hidden="true" />
          <span>3. Technical details</span>
        </button>
      </div>

      {activeOption === 'download' && (
        <div role="tabpanel" className="conn-step3-panel" data-testid="wizard-option-download">
          {installLine ? (
            <SetupStep number={1} title="Step-by-step setup" where={WHERE.installLine} startHere>
              <div className="conn-copyblock">
                <div className="conn-copyblock-head">
                  <span className="conn-copyblock-title">
                    <Terminal size={16} aria-hidden="true" /> Install command
                  </span>
                  <button
                    type="button"
                    className="conn-copybtn"
                    onClick={() => copyValue('install', installLine)}
                    aria-label="Copy the install command"
                  >
                    {copied === 'install'
                      ? <><Check size={16} aria-hidden="true" /> Copied</>
                      : <><Copy size={16} aria-hidden="true" /> Copy</>}
                  </button>
                </div>
                <pre className="conn-install-body" data-testid="install-line"><code>{installLine}</code></pre>
              </div>
              <p className="conn-note">
                The token was shown once, when the connection was made. Keep it ready for the installer&rsquo;s prompt, or{' '}
                {recovery}.
              </p>
              {installNote && <p className="conn-note">{installNote}</p>}
              <p className="conn-note">{INSTALLER_OTHER_OS_NOTE}</p>
            </SetupStep>
          ) : (
            <SetupStep number={1} title="Step-by-step setup" where={WHERE.manualClient} startHere>
              <p className="conn-note">
                Configure your client to connect to <code className="conn-inline-code">{cleanApiEndpoint}</code> using{' '}
                <strong>Agent Bootstrap</strong> for a single all-in-one prompt or <strong>Technical details</strong> for
                client JSON config files.
              </p>
              <p className="conn-note">
                The credential is not re-shown: it was displayed once when this connection was created. If you no longer
                have it, {recovery}.
              </p>
            </SetupStep>
          )}

          <SetupStep
            number={2}
            title={mayPairComputer && onOpenPair ? 'Download or pair a computer when ready' : 'Continue with prompt or JSON configs'}
            where={mayPairComputer && onOpenPair ? WHERE.pairingConfirm : WHERE.manualClient}
          >
            {mayPairComputer && onOpenPair ? (
              <p className="conn-note">
                Ready to add or re-pair a workstation? Download the signed client package and confirm a temporary
                onboarding code here, or use the agent prompt / manual JSON configs.
              </p>
            ) : (
              <p className="conn-note">
                Choose the single copyable agent prompt or inspect all JSON/CLI configuration files below.
              </p>
            )}
            <div className="conn-actions">
              {mayPairComputer && onOpenPair && (
                <Button
                  size="compact"
                  icon={<Download size={16} aria-hidden="true" />}
                  onClick={onOpenPair}
                >
                  Download &amp; pair a computer
                </Button>
              )}
              {transport !== 'api' && instructions.bootstrapPrompt && (
                <Button variant="secondary" size="compact" onClick={() => setActiveOption('bootstrap')}>
                  Open Agent Bootstrap
                </Button>
              )}
              <Button variant="secondary" size="compact" onClick={() => setActiveOption('technical')}>
                Open Technical details
              </Button>
            </div>
          </SetupStep>
        </div>
      )}

      {activeOption === 'bootstrap' && (
        <div role="tabpanel" className="conn-step3-panel" data-testid="wizard-option-bootstrap">
          {transport !== 'api' && instructions.bootstrapPrompt ? (
            <SetupStep number={1} title="Paste this single block into your agent" where={WHERE.bootstrapAfterManual} startHere>
              <p className="conn-note">
                Paste this into your agent and let it configure itself. This prompt carries no secret token; keep your
                credential in your secure store.
              </p>
              <div className="conn-copyblock">
                <div className="conn-copyblock-head">
                  <span className="conn-copyblock-title">
                    <MessageSquareText size={16} aria-hidden="true" /> Agent Bootstrap (no secret token inside)
                  </span>
                  <button
                    type="button"
                    className="conn-copybtn"
                    onClick={() => copyValue('prompt', instructions.bootstrapPrompt as string)}
                    aria-label="Copy the agent bootstrap prompt"
                  >
                    {copied === 'prompt'
                      ? <><Check size={16} aria-hidden="true" /> Copied</>
                      : <><Copy size={16} aria-hidden="true" /> Copy</>}
                  </button>
                </div>
                <pre className="conn-copyblock-body conn-copyblock-body--wrap" data-testid="setup-bootstrap-prompt">
                  <code>{instructions.bootstrapPrompt}</code>
                </pre>
              </div>
              {guidanceList.length > 0 && (
                <ol className="conn-bootstrap-guidance">
                  {guidanceList.map((line) => <li key={line}>{line}</li>)}
                </ol>
              )}
            </SetupStep>
          ) : (
            <div className="conn-download-card">
              <p className="conn-note">
                {transport === 'api'
                  ? 'API-only credentials are refused on the MCP endpoint, so an MCP agent prompt is not used.'
                  : 'No agent bootstrap prompt is needed here.'}{' '}
                Open <strong>Technical details</strong> for endpoints and client configuration files.
              </p>
              <div className="conn-actions">
                <Button variant="secondary" size="compact" onClick={() => setActiveOption('technical')}>
                  Open Technical details
                </Button>
              </div>
            </div>
          )}
        </div>
      )}

      {activeOption === 'technical' && (
        <div role="tabpanel" className="conn-step3-panel" data-testid="wizard-option-technical">
          <div className="conn-copyblock">
            <div className="conn-copyblock-head">
              <span className="conn-copyblock-title">API &amp; MCP endpoints</span>
            </div>
            <div className="conn-tech-fields">
              <div className="conn-tech-row">
                <span>API endpoint: <code className="conn-inline-code">{cleanApiEndpoint}</code></span>
                <button
                  type="button"
                  className="conn-copybtn"
                  onClick={() => copyValue('api', cleanApiEndpoint)}
                  aria-label="Copy API endpoint"
                >
                  {copied === 'api' ? <><Check size={16} aria-hidden="true" /> Copied</> : <><Copy size={16} aria-hidden="true" /> Copy</>}
                </button>
              </div>
              <div className="conn-tech-row">
                <span>MCP endpoint: <code className="conn-inline-code">{mcpEndpoint}</code></span>
                <button
                  type="button"
                  className="conn-copybtn"
                  onClick={() => copyValue('mcp', mcpEndpoint)}
                  aria-label="Copy MCP endpoint"
                >
                  {copied === 'mcp' ? <><Check size={16} aria-hidden="true" /> Copied</> : <><Copy size={16} aria-hidden="true" /> Copy</>}
                </button>
              </div>
            </div>
          </div>

          <BootstrapPane
            mcpConfig={instructions.mcpConfig}
            cliEnv={cliEnvList}
            bootstrapLine={instructions.bootstrapLine}
            bootstrapPrompt={instructions.bootstrapPrompt}
            configurationGuidance={guidanceList.length > 0 ? guidanceList : undefined}
            installLine={installLine}
            installNote={installNote}
            boardEndpoint={instructions.boardEndpoint}
            transport={transport}
            initialTab={template?.defaultTab}
            carriesSecret={false}
            recovery={recovery}
          />
        </div>
      )}

      {copied === 'blocked' && (
        <p className="conn-warn" role="status">
          Your browser refused clipboard access — select the block above and copy it by hand.
        </p>
      )}
    </div>
  );
};
