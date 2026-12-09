/**
 * InvokerDisclosurePanel.tsx — Runner identity S2 / Verifier V-219 R5:
 * "What this Connector is told" panel on the dashboard Connections page.
 *
 * Reads GET /services/:id/invoker-disclosure (ids only) and GET /groups
 * (to resolve human-readable names for Groups the viewer may already read,
 * per V-219 Q4).
 *
 * Actions:
 *   - Owner or administrator narrows immediately via PUT /services/:id/invoker-disclosure
 *     (remove group, direct -> pairwise, handle off, push off).
 *   - Administrator widens via PUT /services/:id/invoker-disclosure with single-use
 *     step-up bound to (service.invoker_disclosure.widen, serviceId).
 *   - Non-administrator owner files a connector.invoker_disclosure request via
 *     POST /approvals/requests.
 */
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Button } from '../Button';
import { Select } from '../ui/Select';
import { authenticatedFetch } from '../../utils/auth';
import { useStepUpRetry } from '../access/useStepUpRetry';
import { readStepUpChallenge } from '../../utils/stepUpChallenge';
import './InvokerDisclosurePanel.css';

const API_BASE = import.meta.env.VITE_API_BASE_URL || '/api';

export interface InvokerDisclosureView {
  serviceId: string;
  standing: 'connector' | 'owner' | 'administrator';
  groupIds: string[];
  subjectMode: 'pairwise' | 'direct';
  handleDisclosed: boolean;
  pushEnabled: boolean;
}

interface GroupSummary {
  id: string;
  name: string;
  status?: string;
}

export interface InvokerDisclosurePanelProps {
  serviceId: string;
  connectorName?: string;
  onNotice?: (kind: 'notice' | 'error', message: string) => void;
}

export const InvokerDisclosurePanel: React.FC<InvokerDisclosurePanelProps> = ({
  serviceId,
  connectorName,
  onNotice,
}) => {
  const [view, setView] = useState<InvokerDisclosureView | null>(null);
  const [groups, setGroups] = useState<GroupSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [selectedAddGroupId, setSelectedAddGroupId] = useState('');
  const [requestGroupId, setRequestGroupId] = useState('');
  const [requestSubjectMode, setRequestSubjectMode] = useState<'keep' | 'direct'>('keep');
  const [requestHandleOn, setRequestHandleOn] = useState(false);
  const [requestReason, setRequestReason] = useState(
    'Allow this Connector to read the requested invoker context during runs.',
  );

  const { askForToken, retryDialog } = useStepUpRetry(
    'Confirm widening what this Connector is told about the invoking person.',
  );

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [discRes, groupsRes] = await Promise.all([
        authenticatedFetch(`${API_BASE}/services/${encodeURIComponent(serviceId)}/invoker-disclosure`),
        authenticatedFetch(`${API_BASE}/groups`),
      ]);
      const discData = await discRes.json().catch(() => null);
      if (!discRes.ok || !discData?.invokerDisclosure) {
        setError(discData?.message || discData?.error || 'Could not load invoker disclosure settings.');
        setView(null);
        return;
      }
      setView(discData.invokerDisclosure as InvokerDisclosureView);

      if (groupsRes.ok) {
        const gData = await groupsRes.json().catch(() => null);
        const list = Array.isArray(gData?.groups) ? gData.groups : [];
        setGroups(
          list.map((g: any) => ({
            id: String(g.id).toLowerCase(),
            name: String(g.name || g.id),
            status: g.status ? String(g.status) : undefined,
          })),
        );
      }
    } catch {
      setError('Could not reach the board to read invoker disclosure settings.');
    } finally {
      setLoading(false);
    }
  }, [serviceId]);

  useEffect(() => {
    void load();
  }, [load]);

  const groupNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const g of groups) map.set(g.id, g.name);
    return map;
  }, [groups]);

  const addableGroups = useMemo(() => {
    const existing = new Set((view?.groupIds ?? []).map((id) => id.toLowerCase()));
    return groups.filter((g) => !existing.has(g.id) && (!g.status || g.status === 'active'));
  }, [groups, view]);

  const applyChange = async (patch: {
    groupIds?: string[];
    subjectMode?: 'pairwise' | 'direct';
    handleDisclosed?: boolean;
    pushEnabled?: boolean;
  }) => {
    setBusy(true);
    setError(null);
    setStatusMessage(null);
    try {
      const sendPut = async (stepUpToken?: string) =>
        authenticatedFetch(`${API_BASE}/services/${encodeURIComponent(serviceId)}/invoker-disclosure`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(stepUpToken ? { ...patch, stepUpToken } : patch),
        });

      let res = await sendPut();
      let data = await res.json().catch(() => ({}));
      const challenge = readStepUpChallenge(res.status, data) ?? (
        res.status === 403 && data?.code === 'STEP_UP_REQUIRED' && data?.stepUp
          ? {
              action: String(data.stepUp.action || 'service.invoker_disclosure.widen'),
              targetId: String(data.stepUp.targetId || serviceId),
              methods: Array.isArray(data.stepUp.methods) ? data.stepUp.methods : undefined,
            }
          : null
      );
      if (challenge) {
        const token = await askForToken(challenge);
        if (!token) return;
        res = await sendPut(token);
        data = await res.json().catch(() => ({}));
      }

      if (!res.ok || !data?.invokerDisclosure) {
        const msg = data?.message || data?.error || 'Could not update invoker disclosure settings.';
        setError(msg);
        onNotice?.('error', msg);
        return;
      }

      setView(data.invokerDisclosure as InvokerDisclosureView);
      const okMsg = `Updated invoker disclosure settings for ${connectorName || 'Connector'}.`;
      setStatusMessage(okMsg);
      onNotice?.('notice', okMsg);
    } catch {
      setError('Could not reach the board to update invoker disclosure settings.');
    } finally {
      setBusy(false);
    }
  };

  const fileWidenRequest = async () => {
    if (!view) return;
    const change: Record<string, unknown> = {};
    if (requestGroupId && !view.groupIds.includes(requestGroupId)) {
      change.groupIds = [...view.groupIds, requestGroupId].sort();
    }
    if (requestSubjectMode === 'direct' && view.subjectMode !== 'direct') {
      change.subjectMode = 'direct';
    }
    if (requestHandleOn && !view.handleDisclosed) {
      change.handleDisclosed = true;
    }
    if (Object.keys(change).length === 0) {
      setError('Select at least one widening change (Group, direct subject, or handle) to request.');
      return;
    }
    if (requestReason.trim().length < 20) {
      setError('Reason must be at least 20 characters.');
      return;
    }

    setBusy(true);
    setError(null);
    setStatusMessage(null);
    try {
      const res = await authenticatedFetch(`${API_BASE}/approvals/requests`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          targetType: 'connector.invoker_disclosure',
          targetId: serviceId,
          change,
          reason: requestReason.trim(),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const msg = data?.message || data?.error || 'Could not file invoker disclosure widening request.';
        setError(msg);
        onNotice?.('error', msg);
        return;
      }
      const approvalId = data?.approval?.id;
      const okMsg = approvalId
        ? `Widening request filed (${approvalId}) for administrator decision.`
        : 'Widening request filed for administrator decision.';
      setStatusMessage(okMsg);
      onNotice?.('notice', okMsg);
    } catch {
      setError('Could not reach the board to file the widening request.');
    } finally {
      setBusy(false);
    }
  };

  if (loading) {
    return (
      <section className="invoker-disclosure-panel" aria-label="What this Connector is told">
        <p className="invoker-disclosure-note">Loading invoker disclosure settings…</p>
      </section>
    );
  }

  if (!view) {
    return (
      <section className="invoker-disclosure-panel" aria-label="What this Connector is told">
        <p className="invoker-disclosure-error" role="alert">
          {error || 'Invoker disclosure settings unavailable.'}
        </p>
      </section>
    );
  }

  const canWrite = view.standing === 'owner' || view.standing === 'administrator';
  const isAdmin = view.standing === 'administrator';

  return (
    <section className="invoker-disclosure-panel" aria-label="What this Connector is told">
      <div className="invoker-disclosure-head">
        <h3 className="invoker-disclosure-title">What this Connector is told</h3>
        <span className="invoker-disclosure-note">
          Pull statements expire in 60s by default (300s max).
        </span>
      </div>
      {error && <p className="invoker-disclosure-error" role="alert">{error}</p>}
      {statusMessage && <p className="invoker-disclosure-note" role="status">{statusMessage}</p>}

      <div className="invoker-disclosure-grid">
        <div className="invoker-disclosure-row">
          <span>
            Subject identifier:{' '}
            <strong>
              {view.subjectMode === 'direct'
                ? 'Direct (Account principal id)'
                : 'Pairwise (opaque per-Connector ref)'}
            </strong>
          </span>
          {canWrite && view.subjectMode === 'direct' && (
            <Button
              variant="secondary"
              size="compact"
              disabled={busy}
              onClick={() => void applyChange({ subjectMode: 'pairwise' })}
            >
              Switch to pairwise
            </Button>
          )}
          {isAdmin && view.subjectMode === 'pairwise' && (
            <Button
              variant="secondary"
              size="compact"
              disabled={busy}
              onClick={() => void applyChange({ subjectMode: 'direct' })}
            >
              Switch to direct (step-up)
            </Button>
          )}
        </div>

        <div className="invoker-disclosure-row">
          <span>
            Invoker handle (<code>hdl</code>):{' '}
            <strong>{view.handleDisclosed ? 'Disclosed on pull' : 'Hidden'}</strong>
          </span>
          {canWrite && view.handleDisclosed && (
            <Button
              variant="secondary"
              size="compact"
              disabled={busy}
              onClick={() => void applyChange({ handleDisclosed: false })}
            >
              Hide handle
            </Button>
          )}
          {isAdmin && !view.handleDisclosed && (
            <Button
              variant="secondary"
              size="compact"
              disabled={busy}
              onClick={() => void applyChange({ handleDisclosed: true })}
            >
              Disclose handle (step-up)
            </Button>
          )}
        </div>

        <div className="invoker-disclosure-row">
          <span>
            Push notifications:{' '}
            <strong>
              {view.pushEnabled
                ? 'Enabled (pairwise only, no handle)'
                : 'Disabled (re-enable via administrator approval)'}
            </strong>
          </span>
          {canWrite && view.pushEnabled && (
            <Button
              variant="secondary"
              size="compact"
              disabled={busy}
              onClick={() => void applyChange({ pushEnabled: false })}
            >
              Turn push off
            </Button>
          )}
        </div>

        <div>
          <p className="invoker-disclosure-note">
            Disclosed Groups ({view.groupIds.length}):{' '}
            {view.groupIds.length === 0 ? 'None — no group context is released.' : ''}
          </p>
          {view.groupIds.length > 0 && (
            <ul className="invoker-disclosure-groups">
              {view.groupIds.map((gid) => {
                const label = groupNameById.get(gid);
                return (
                  <li key={gid} className="invoker-disclosure-group-item">
                    <span>
                      {label ? <><strong>{label}</strong> (<code>{gid}</code>)</> : <code>{gid}</code>}
                    </span>
                    {canWrite && (
                      <Button
                        variant="secondary"
                        size="compact"
                        disabled={busy}
                        onClick={() =>
                          void applyChange({
                            groupIds: view.groupIds.filter((id) => id !== gid),
                          })
                        }
                      >
                        Remove group
                      </Button>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        {isAdmin && (
          <div className="invoker-disclosure-controls">
            <div className="invoker-disclosure-field">
              <label htmlFor={`invoker-add-group-${serviceId}`}>Add disclosed Group (administrator step-up)</label>
              <Select
                id={`invoker-add-group-${serviceId}`}
                value={selectedAddGroupId}
                disabled={busy || addableGroups.length === 0}
                onChange={(e) => setSelectedAddGroupId(e.target.value)}
              >
                <option value="">
                  {addableGroups.length === 0 ? 'No other active Groups available' : 'Select a Group…'}
                </option>
                {addableGroups.map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.name}
                  </option>
                ))}
              </Select>
            </div>
            <Button
              variant="secondary"
              size="compact"
              disabled={busy || !selectedAddGroupId}
              onClick={() => {
                if (!selectedAddGroupId) return;
                void applyChange({ groupIds: [...view.groupIds, selectedAddGroupId].sort() });
              }}
            >
              Add group (step-up)
            </Button>
          </div>
        )}

        {view.standing === 'owner' && (
          <div className="invoker-disclosure-controls">
            <div className="invoker-disclosure-field">
              <label htmlFor={`invoker-req-group-${serviceId}`}>Request adding a Group (admin approval)</label>
              <Select
                id={`invoker-req-group-${serviceId}`}
                value={requestGroupId}
                disabled={busy || addableGroups.length === 0}
                onChange={(e) => setRequestGroupId(e.target.value)}
              >
                <option value="">None</option>
                {addableGroups.map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.name}
                  </option>
                ))}
              </Select>
            </div>
            <div className="invoker-disclosure-field">
              <label htmlFor={`invoker-req-sub-${serviceId}`}>Subject mode request</label>
              <Select
                id={`invoker-req-sub-${serviceId}`}
                value={requestSubjectMode}
                disabled={busy || view.subjectMode === 'direct'}
                onChange={(e) => setRequestSubjectMode(e.target.value as 'keep' | 'direct')}
              >
                <option value="keep">Keep current ({view.subjectMode})</option>
                <option value="direct">Switch to direct Account id</option>
              </Select>
            </div>
            <div className="invoker-disclosure-field">
              <label htmlFor={`invoker-req-reason-${serviceId}`}>Reason</label>
              <input
                id={`invoker-req-reason-${serviceId}`}
                className="invoker-disclosure-input"
                value={requestReason}
                disabled={busy}
                onChange={(e) => setRequestReason(e.target.value)}
              />
            </div>
            {!view.handleDisclosed && (
              <label className="invoker-disclosure-note">
                <input
                  type="checkbox"
                  checked={requestHandleOn}
                  disabled={busy}
                  onChange={(e) => setRequestHandleOn(e.target.checked)}
                />{' '}
                Request handle disclosure
              </label>
            )}
            <Button variant="secondary" size="compact" disabled={busy} onClick={() => void fileWidenRequest()}>
              Request widening
            </Button>
          </div>
        )}
      </div>
      {retryDialog}
    </section>
  );
};
