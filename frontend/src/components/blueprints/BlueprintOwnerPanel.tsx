import React, { useEffect, useMemo, useState } from 'react';
import { Shield } from 'lucide-react';
import type { BlueprintDetail } from '../../types/blueprint';
import { authenticatedFetch } from '../../utils/auth';
import { sendWithStepUpRetry } from '../../utils/stepUpChallenge';
import { useStepUpRetry } from '../access/useStepUpRetry';
import { useMyPrincipal, usePrincipals } from '../../hooks/usePrincipals';
import { isRawPrincipalUuid } from './blueprintUseModel';
import { Button } from '../Button';
import { IdentityPicker } from '../principals/IdentityPicker';
import { PrincipalName } from '../principals/principalDirectory';
import './BlueprintOwnerPanel.css';

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || '/api';

export interface BlueprintOwnerPanelProps {
  blueprint: BlueprintDetail;
  onChanged: () => void;
}

interface OwnerCandidate {
  id: string;
  label: string;
  kind: 'person' | 'group';
}

export const BlueprintOwnerPanel: React.FC<BlueprintOwnerPanelProps> = ({ blueprint, onChanged }) => {
  const { me, scopes } = useMyPrincipal();
  const canTransfer = useMemo(() => {
    const isAdmin = Array.isArray(scopes) && (scopes.includes('root') || scopes.includes('blueprints:admin'));
    const isHumanOwner = Boolean(me?.id && blueprint.ownerPrincipalId && me.id.toLowerCase() === blueprint.ownerPrincipalId.toLowerCase());
    return isAdmin || isHumanOwner;
  }, [scopes, me?.id, blueprint.ownerPrincipalId]);
  const { principals } = usePrincipals({
    enabled: Boolean(
      canTransfer
      && blueprint.ownerPrincipalId
      && (!blueprint.ownerDisplayName || isRawPrincipalUuid(blueprint.ownerDisplayName)),
    ),
  });
  const directory = useMemo(
    () => new Map(principals.map((p) => [p.id, { ...p, displayName: p.displayName ?? null }])),
    [principals],
  );
  const { askForToken, retryDialog } = useStepUpRetry(
    'Confirm your identity once more to transfer accountable Blueprint ownership.',
  );
  const [formOpen, setFormOpen] = useState(false);
  const [candidates, setCandidates] = useState<OwnerCandidate[]>([]);
  const [loadingCandidates, setLoadingCandidates] = useState(false);
  const [nextOwnerId, setNextOwnerId] = useState(blueprint.ownerPrincipalId ?? '');
  const [reason, setReason] = useState('');
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);

  useEffect(() => {
    if (!canTransfer || !formOpen) return;
    let cancelled = false;
    setLoadingCandidates(true);
    authenticatedFetch(`${API_BASE_URL}/object-access/shareable-targets?limit=150`)
      .then((res) => res.json())
      .then((data) => {
        if (cancelled) return;
        const people = Array.isArray(data?.people)
          ? data.people.map((p: { id: string; handle: string; displayName?: string | null }) => ({
              id: p.id,
              label: p.displayName || p.handle,
              kind: 'person' as const,
            }))
          : [];
        const groups = Array.isArray(data?.groups)
          ? data.groups.map((g: { id: string; name: string }) => ({
              id: g.id,
              label: g.name,
              kind: 'group' as const,
            }))
          : [];
        setCandidates([...groups, ...people]);
      })
      .catch(() => {
        if (!cancelled) setCandidates([]);
      })
      .finally(() => {
        if (!cancelled) setLoadingCandidates(false);
      });
    return () => { cancelled = true; };
  }, [canTransfer, formOpen]);

  const ownerDisplay = useMemo(() => {
    if (!blueprint.ownerPrincipalId) return 'Unassigned (Global admin governed)';
    if (blueprint.ownerDisplayName && !isRawPrincipalUuid(blueprint.ownerDisplayName)) {
      const trimmed = blueprint.ownerDisplayName.trim();
      if (trimmed) {
        return blueprint.ownerKind === 'group' ? `${trimmed} (Group)` : trimmed;
      }
    }
    const found = candidates.find((c) => c.id.toLowerCase() === blueprint.ownerPrincipalId?.toLowerCase());
    if (found && !isRawPrincipalUuid(found.label)) {
      return found.kind === 'group' ? `${found.label} (Group)` : found.label;
    }
    const dirEntry = directory.get(blueprint.ownerPrincipalId);
    const dirLabel = (dirEntry?.displayName || dirEntry?.handle || '').trim();
    if (!dirLabel || isRawPrincipalUuid(dirLabel)) {
      return 'Owner undisclosed';
    }
    return <PrincipalName id={blueprint.ownerPrincipalId} directory={directory} />;
  }, [blueprint.ownerPrincipalId, blueprint.ownerDisplayName, blueprint.ownerKind, candidates, directory]);

  const transferOwner = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!nextOwnerId || !reason.trim() || saving) return;
    setSaving(true);
    setMessage(null);
    const stepUpAction = 'blueprint.owner.change';
    const stepUpTarget = blueprint.id;
    try {
      const submitTransfer = (stepUpToken?: string) => authenticatedFetch(
        `${API_BASE_URL}/blueprints/${encodeURIComponent(blueprint.id)}/owner`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ownerPrincipalId: nextOwnerId,
            reason: reason.trim(),
            ...(stepUpToken ? { stepUpToken } : {}),
          }),
        },
      );
      const token = await askForToken({ action: stepUpAction, targetId: stepUpTarget });
      if (!token) {
        setSaving(false);
        return;
      }
      const { response, body } = await sendWithStepUpRetry(
        submitTransfer,
        token,
        { action: stepUpAction, targetId: stepUpTarget },
        askForToken,
      );
      if (!response.ok || !(body as { success?: boolean })?.success) {
        setMessage({ kind: 'error', text: (body as { error?: string })?.error || 'Could not transfer Blueprint ownership.' });
        return;
      }
      setReason('');
      setFormOpen(false);
      setMessage({ kind: 'success', text: 'Blueprint ownership updated.' });
      onChanged();
    } catch {
      setMessage({ kind: 'error', text: 'Connection error while transferring Blueprint ownership.' });
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="blueprint-owner-panel" aria-label="Blueprint ownership">
      <div className="blueprint-owner-panel-header">
        <Shield size={16} aria-hidden="true" />
        <h3>Blueprint Owner</h3>
      </div>
      <p className="blueprint-owner-panel-current">Current owner: <strong>{ownerDisplay}</strong></p>
      {message && (
        <p role={message.kind === 'error' ? 'alert' : 'status'} className="blueprint-owner-panel-msg">
          {message.text}
        </p>
      )}
      {canTransfer && !formOpen && (
        <Button type="button" variant="secondary" size="compact" onClick={() => setFormOpen(true)}>
          Transfer owner
        </Button>
      )}
      {canTransfer && formOpen && (
        <form className="blueprint-owner-panel-form" onSubmit={transferOwner}>
          <div className="blueprint-owner-panel-field">
            <label htmlFor="blueprint-owner-select">New accountable owner</label>
            <IdentityPicker
              id="blueprint-owner-select"
              value={nextOwnerId}
              disabled={saving || loadingCandidates}
              onChange={setNextOwnerId}
              searchPlaceholder="Search people or groups…"
              placeholder={loadingCandidates ? 'Loading owners...' : 'Select owner...'}
              leadingOptions={[{ value: '', label: loadingCandidates ? 'Loading owners...' : 'Select owner...' }]}
              candidates={candidates.map((c) => ({
                id: c.id, kind: c.kind === 'group' ? 'group' : 'human', handle: c.label, displayName: c.label, status: 'active', parentPrincipalId: null,
                ownerKind: c.kind,
              }))}
              labelFor={(c) => `${c.handle} (${c.ownerKind})`}
            />
          </div>
          <div className="blueprint-owner-panel-field">
            <label htmlFor="blueprint-owner-reason">Reason</label>
            <input
              id="blueprint-owner-reason"
              type="text"
              className="blueprint-owner-panel-input"
              value={reason}
              disabled={saving}
              placeholder="Explain ownership transfer..."
              onChange={(e) => setReason(e.target.value)}
            />
          </div>
          <Button type="submit" variant="secondary" size="compact" disabled={saving || !nextOwnerId || !reason.trim()}>
            {saving ? 'Transferring...' : 'Transfer owner'}
          </Button>
        </form>
      )}
      {retryDialog}
    </section>
  );
};
