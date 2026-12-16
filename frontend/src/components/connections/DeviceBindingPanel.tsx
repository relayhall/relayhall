import React, { useEffect, useState } from 'react';
import { authenticatedFetch } from '../../utils/auth';
import { formatDateTime } from '../../utils/dateFormat';
import { Button } from '../Button';
import type { VerifiedDeviceBindingSummary } from '../../types/connections';

const API_BASE = import.meta.env.VITE_API_BASE_URL || '/api';

const BINDING_STATE_LABEL: Record<VerifiedDeviceBindingSummary['bindingState'], string> = {
  confirmed: 'Confirmed device',
  pending_confirmation: 'Pending confirmation',
  unknown: 'Unbound / Unknown device',
  stale: 'Stale (Reinstall / Needs repair)',
  conflicting: 'Conflicting device identity',
  revoked: 'Revoked binding',
  lost: 'Device marked lost',
  retired: 'Retired binding',
};

const AVAILABILITY_LABEL: Record<VerifiedDeviceBindingSummary['availability'], string> = {
  online: 'Online',
  offline: 'Offline',
  unknown: 'Availability unknown',
};

const FRESHNESS_LABEL: Record<VerifiedDeviceBindingSummary['reportingFreshness'], string> = {
  fresh: 'Reporting fresh',
  stale: 'Reporting stale',
  never_contacted: 'Never reported',
};

const READINESS_LABEL: Record<VerifiedDeviceBindingSummary['launchReadiness'], string> = {
  ready: 'Ready to launch',
  not_ready: 'Not ready to launch',
  manual_only: 'Manual launch only',
  disabled: 'Disabled',
};

const BLOCKER_LABELS: Record<string, string> = {
  connector_draft: 'Connector is a draft',
  connector_retired: 'Connector is retired',
  principal_inactive: 'Connector principal is inactive',
  connector_held: 'Connector is under a safety hold',
  no_active_credential: 'No active credential',
  binding_unknown: 'No confirmed device binding',
  binding_pending_confirmation: 'Owner confirmation pending',
  binding_stale: 'Client reinstalled or binding stale',
  binding_conflicting: 'Conflicting device fingerprints detected',
  binding_revoked: 'Device binding was revoked',
  binding_lost: 'Device was marked lost',
  binding_retired: 'Device binding is retired',
  device_offline: 'Bound device is offline (no failover)',
  device_unknown: 'Device availability unknown',
  manual_start_only: 'Manual start adapter only',
  notification_only: 'Notification-only adapter',
  adapter_unsupported: 'Unsupported unattended adapter',
};

export interface DeliveryReceiptSummary {
  id: string;
  outcome: string;
  reasonCode: string | null;
  channel: string;
  targetDeviceId: string | null;
  failoverAttempted: boolean;
  createdAt: string;
}

export interface DeviceBindingPanelProps {
  connectorPrincipalId: string;
  serviceStatus: string;
  verifiedDevice: VerifiedDeviceBindingSummary;
  busy?: boolean;
  onBusyChange?: (next: boolean) => void;
  onChanged: () => Promise<void> | void;
  onNotice?: (kind: 'notice' | 'error', text: string) => void;
}

export const DeviceBindingPanel: React.FC<DeviceBindingPanelProps> = ({
  connectorPrincipalId,
  serviceStatus,
  verifiedDevice,
  busy = false,
  onBusyChange,
  onChanged,
  onNotice,
}) => {
  const [actionsOpen, setActionsOpen] = useState(false);
  const [aliasInput, setAliasInput] = useState(verifiedDevice.displayAlias ?? '');
  const [locationInput, setLocationInput] = useState(verifiedDevice.workingLocation ?? '');
  const [orgInput, setOrgInput] = useState(verifiedDevice.organizationKey || 'default');
  const [fingerprintInput, setFingerprintInput] = useState('');
  const [rotateKeyInput, setRotateKeyInput] = useState('');
  const [lastReceipt, setLastReceipt] = useState<DeliveryReceiptSummary | null>(null);

  useEffect(() => {
    setAliasInput(verifiedDevice.displayAlias ?? '');
    setLocationInput(verifiedDevice.workingLocation ?? '');
    setOrgInput(verifiedDevice.organizationKey || 'default');
  }, [verifiedDevice.displayAlias, verifiedDevice.workingLocation, verifiedDevice.organizationKey]);

  const pid = connectorPrincipalId;
  const isRetired = serviceStatus === 'retired' || verifiedDevice.bindingState === 'retired';

  const runMutation = async (
    path: string,
    method: 'POST' | 'PATCH',
    body: unknown,
    okMessage: string,
    onSuccess?: () => void,
  ) => {
    onBusyChange?.(true);
    try {
      const res = await authenticatedFetch(`${API_BASE}${path}`, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (data?.receipt) setLastReceipt(data.receipt);
        onNotice?.('error', data?.message || data?.error || 'Device operation refused');
        return;
      }
      if (data?.receipt) setLastReceipt(data.receipt);
      onSuccess?.();
      onNotice?.('notice', okMessage);
      await onChanged();
    } finally {
      onBusyChange?.(false);
    }
  };

  const blockerText = verifiedDevice.launchBlockers.map((b) => BLOCKER_LABELS[b] ?? b).join(' · ');

  return (
    <div
      className="conn-verified-device"
      data-testid={`conn-verified-device-${pid}`}
      aria-label="Verified device binding and readiness"
    >
      <div className="conn-verified-device-header">
        <strong>
          {BINDING_STATE_LABEL[verifiedDevice.bindingState]}
          {verifiedDevice.visibleDeviceLabel ? ` · ${verifiedDevice.visibleDeviceLabel}` : ''}
        </strong>
        <span className="conn-meta-pill">Org: {verifiedDevice.organizationKey}</span>
        {verifiedDevice.clientVersion && (
          <span className="conn-meta-pill">Client v{verifiedDevice.clientVersion}</span>
        )}
      </div>

      <dl className="conn-device-status-grid">
        <div>
          <dt>Availability &amp; freshness</dt>
          <dd>
            {AVAILABILITY_LABEL[verifiedDevice.availability]} · {FRESHNESS_LABEL[verifiedDevice.reportingFreshness]}
            {verifiedDevice.lastContactAt ? ` · Contact ${formatDateTime(verifiedDevice.lastContactAt)}` : ''}
          </dd>
        </div>
        <div>
          <dt>Launch readiness</dt>
          <dd>
            {READINESS_LABEL[verifiedDevice.launchReadiness]}
            {blockerText ? ` — ${blockerText}` : ''}
          </dd>
        </div>
        {verifiedDevice.workingLocation && (
          <div>
            <dt>Working location</dt>
            <dd>{verifiedDevice.workingLocation}</dd>
          </div>
        )}
      </dl>

      {verifiedDevice.isApiOnly && (
        <p className="conn-note" data-testid={`conn-api-only-note-${pid}`}>
          API-only connector — authenticates over the REST API without local host device pairing.
        </p>
      )}

      {verifiedDevice.isUnboundLiveRegistration && !verifiedDevice.isApiOnly && (
        <p className="conn-warn" role="status" data-testid={`conn-unbound-alert-${pid}`}>
          Unbound live registration: this connector has active credentials or contact without an owner-confirmed device binding. Reconcile or pair a verified device explicitly (never auto-migrated).
        </p>
      )}

      {(verifiedDevice.bindingState === 'conflicting' || verifiedDevice.bindingState === 'stale') && (
        <p className="conn-warn" role="alert">
          {verifiedDevice.bindingState === 'conflicting'
            ? `Conflict detected (${verifiedDevice.conflictReason ?? 'multiple fingerprints'}). Repair or confirm the intended device before routing.`
            : `Binding is stale (${verifiedDevice.staleReason ?? 'reinstall detected'}). Reconfirm this device before routing.`}
        </p>
      )}

      <div className="conn-actions">
        {verifiedDevice.bindingId && verifiedDevice.bindingState === 'confirmed' && (
          <Button
            variant="secondary"
            size="compact"
            disabled={busy}
            onClick={() => {
              void runMutation(
                `/connectors/${pid}/device-bindings/test-event`,
                'POST',
                { expectedDeviceId: verifiedDevice.deviceId },
                'Test event delivered to confirmed device',
              );
            }}
          >
            Send test event
          </Button>
        )}
        {verifiedDevice.bindingId && (verifiedDevice.bindingState === 'pending_confirmation' || verifiedDevice.bindingState === 'stale' || verifiedDevice.bindingState === 'conflicting') && (
          <Button
            size="compact"
            disabled={busy}
            onClick={() => {
              void runMutation(
                `/connectors/${pid}/device-bindings/${verifiedDevice.bindingId}/confirm`,
                'POST',
                { displayAlias: aliasInput.trim() || undefined },
                'Device binding confirmed',
              );
            }}
          >
            Confirm device binding
          </Button>
        )}
        <Button
          variant="secondary"
          size="compact"
          ariaExpanded={actionsOpen}
          ariaControls={`conn-device-lifecycle-${pid}`}
          disabled={busy || isRetired}
          onClick={() => setActionsOpen((prev) => !prev)}
        >
          {actionsOpen ? 'Hide device controls' : 'Manage device binding'}
        </Button>
      </div>

      {lastReceipt && (
        <p className="conn-note" role="status" data-testid={`conn-test-receipt-${pid}`}>
          Last delivery receipt: <strong>{lastReceipt.outcome}</strong>
          {lastReceipt.reasonCode ? ` (${lastReceipt.reasonCode})` : ''} · Channel: {lastReceipt.channel} · Failover attempted: {lastReceipt.failoverAttempted ? 'yes' : 'no'}
        </p>
      )}

      {actionsOpen && (
        <div id={`conn-device-lifecycle-${pid}`} className="conn-tier2-subpanel">
          <div className="conn-field-row">
            <label className="conn-field" htmlFor={`dev-alias-${pid}`}>
              <span className="conn-field-label">Owner-confirmed device alias</span>
              <input
                id={`dev-alias-${pid}`}
                className="form-input"
                value={aliasInput}
                maxLength={128}
                placeholder="e.g. Desktop Workstation 1"
                onChange={(e) => setAliasInput(e.target.value)}
              />
            </label>
            <label className="conn-field" htmlFor={`dev-org-${pid}`}>
              <span className="conn-field-label">Organization key</span>
              <input
                id={`dev-org-${pid}`}
                className="form-input"
                value={orgInput}
                maxLength={128}
                placeholder="default"
                onChange={(e) => setOrgInput(e.target.value)}
              />
            </label>
            <label className="conn-field" htmlFor={`dev-loc-${pid}`}>
              <span className="conn-field-label">Role working location</span>
              <input
                id={`dev-loc-${pid}`}
                className="form-input"
                value={locationInput}
                maxLength={256}
                placeholder="e.g. C:\\workspace\\relayhall"
                onChange={(e) => setLocationInput(e.target.value)}
              />
            </label>
          </div>

          {!verifiedDevice.bindingId ? (
            <div className="conn-field-row">
              <label className="conn-field" htmlFor={`dev-fp-${pid}`}>
                <span className="conn-field-label">Verified device fingerprint (64-hex SHA-256)</span>
                <input
                  id={`dev-fp-${pid}`}
                  className="form-input"
                  value={fingerprintInput}
                  maxLength={64}
                  placeholder="64-character SHA-256 device identity"
                  onChange={(e) => setFingerprintInput(e.target.value)}
                />
              </label>
              <Button
                size="compact"
                disabled={busy || !aliasInput.trim() || fingerprintInput.trim().length !== 64}
                onClick={() => {
                  void runMutation(
                    `/connectors/${pid}/device-bindings/pair`,
                    'POST',
                    {
                      organizationKey: orgInput.trim() || 'default',
                      deviceFingerprintSha256: fingerprintInput.trim(),
                      displayAlias: aliasInput.trim(),
                      workingLocation: locationInput.trim() || null,
                      confirmImmediately: true,
                    },
                    'Device paired and confirmed',
                    () => setFingerprintInput(''),
                  );
                }}
              >
                Reconcile &amp; confirm device
              </Button>
            </div>
          ) : (
            <div className="conn-actions">
              <Button
                variant="secondary"
                size="compact"
                disabled={busy || !aliasInput.trim()}
                onClick={() => {
                  void runMutation(
                    `/connectors/${pid}/device-bindings/${verifiedDevice.bindingId}/alias`,
                    'PATCH',
                    { displayAlias: aliasInput.trim(), workingLocation: locationInput.trim() || null },
                    'Device alias updated',
                  );
                }}
              >
                Rename device
              </Button>
              <Button
                variant="secondary"
                size="compact"
                disabled={busy || !orgInput.trim()}
                onClick={() => {
                  void runMutation(
                    `/connectors/${pid}/device-bindings/${verifiedDevice.bindingId}/move`,
                    'POST',
                    { targetOrganizationKey: orgInput.trim() },
                    'Moved organization (reconfirmation required)',
                  );
                }}
              >
                Move organization
              </Button>
              <Button
                variant="secondary"
                size="compact"
                disabled={busy}
                onClick={() => {
                  void runMutation(
                    `/connectors/${pid}/device-bindings/${verifiedDevice.bindingId}/repair`,
                    'POST',
                    { confirmImmediately: true },
                    'Device binding repaired and confirmed',
                  );
                }}
              >
                Repair binding
              </Button>
              <Button
                variant="secondary"
                size="compact"
                disabled={busy}
                onClick={() => {
                  void runMutation(
                    `/connectors/${pid}/device-bindings/${verifiedDevice.bindingId}/retire`,
                    'POST',
                    {},
                    'Device binding retired',
                  );
                }}
              >
                Retire binding
              </Button>
              <Button
                variant="danger"
                size="compact"
                disabled={busy}
                onClick={() => {
                  void runMutation(
                    `/connectors/${pid}/device-bindings/${verifiedDevice.bindingId}/lost`,
                    'POST',
                    { reason: 'owner_reported_lost' },
                    'Device marked lost and credentials revoked',
                  );
                }}
              >
                Mark device lost
              </Button>
            </div>
          )}

          {verifiedDevice.bindingId && (
            <div className="conn-field-row">
              <label className="conn-field" htmlFor={`dev-rot-${pid}`}>
                <span className="conn-field-label">Rotate device key (64-hex SHA-256)</span>
                <input
                  id={`dev-rot-${pid}`}
                  className="form-input"
                  value={rotateKeyInput}
                  maxLength={64}
                  placeholder="New public key SHA-256"
                  onChange={(e) => setRotateKeyInput(e.target.value)}
                />
              </label>
              <Button
                variant="secondary"
                size="compact"
                disabled={busy || rotateKeyInput.trim().length !== 64}
                onClick={() => {
                  void runMutation(
                    `/connectors/${pid}/device-bindings/${verifiedDevice.bindingId}/rotate`,
                    'POST',
                    { newPublicKeySha256: rotateKeyInput.trim() },
                    'Device key rotated cleanly',
                    () => setRotateKeyInput(''),
                  );
                }}
              >
                Rotate key
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
