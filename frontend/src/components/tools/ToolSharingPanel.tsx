import React, { useEffect, useState } from 'react';
import { Shield, Users, X } from 'lucide-react';
import type { ShareableTargetOption, ToolAudienceSubjectEntry } from '../../types/tool';
import {
  fetchConnectorShares,
  fetchShareableTargets,
  updateConnectorShares,
} from '../../services/tools';
import { Button } from '../Button';
import { Select } from '../ui/Select';
import { StepUpDialog } from '../access/StepUpDialog';
import './ToolSharingPanel.css';

interface ToolSharingPanelProps {
  serviceId: string;
  toolName: string;
  canManage: boolean;
  onLoaded?: (summary: { audienceMode: 'restricted' | 'everyone'; sharedWithMe: boolean; shareCount: number }) => void;
  onUpdated?: () => void | Promise<void>;
}

export const ToolSharingPanel: React.FC<ToolSharingPanelProps> = ({
  serviceId,
  toolName,
  canManage,
  onLoaded,
  onUpdated,
}) => {
  const [audienceMode, setAudienceMode] = useState<'restricted' | 'everyone'>('restricted');
  const [shares, setShares] = useState<ToolAudienceSubjectEntry[]>([]);
  const [targets, setTargets] = useState<ShareableTargetOption[]>([]);
  const [selectedKey, setSelectedKey] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [awaitingStepUp, setAwaitingStepUp] = useState(false);

  useEffect(() => {
    if (!canManage) {
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    Promise.all([
      fetchConnectorShares(serviceId, controller.signal),
      fetchShareableTargets('', 100, controller.signal).catch(() => [] as ShareableTargetOption[]),
    ])
      .then(([shareRes, targetOpts]) => {
        setAudienceMode(shareRes.audienceMode);
        const loadedShares = shareRes.shares ?? [];
        setShares(loadedShares);
        setTargets(targetOpts);
        onLoaded?.({
          audienceMode: shareRes.audienceMode,
          sharedWithMe: shareRes.sharedWithMe,
          shareCount: typeof shareRes.shareCount === 'number' ? shareRes.shareCount : loadedShares.length,
        });
      })
      .catch((e) => {
        if ((e as Error)?.name === 'AbortError') return;
        setError(e instanceof Error ? e.message : 'Could not load sharing list.');
      })
      .finally(() => setLoading(false));
    return () => controller.abort();
  }, [serviceId, canManage]);

  if (!canManage) return null;

  const availableOptions = targets.filter(
    (opt) => !shares.some((s) => s.subjectType === opt.subjectType && s.subjectId.toLowerCase() === opt.subjectId.toLowerCase()),
  );

  const handleAddTarget = () => {
    if (!selectedKey) return;
    const [subjectType, subjectId] = selectedKey.split(':');
    const found = targets.find((t) => t.subjectType === subjectType && t.subjectId === subjectId);
    if (!found) return;
    setShares((prev) => [
      ...prev,
      {
        subjectType: found.subjectType,
        subjectId: found.subjectId,
        label: found.label,
        handle: found.handle,
        createdAt: new Date().toISOString(),
      },
    ]);
    setSelectedKey('');
    setNotice(null);
  };

  const handleRemove = (subjectType: 'account' | 'group', subjectId: string) => {
    setShares((prev) => prev.filter((s) => !(s.subjectType === subjectType && s.subjectId === subjectId)));
    setNotice(null);
  };

  const handleSaveWithToken = async (stepUpToken: string) => {
    setAwaitingStepUp(false);
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const updated = await updateConnectorShares(serviceId, {
        audienceMode,
        shares: audienceMode === 'restricted'
          ? shares.map((s) => ({ subjectType: s.subjectType, subjectId: s.subjectId }))
          : [],
        stepUpToken,
      });
      setAudienceMode(updated.audienceMode);
      const updatedShares = updated.shares ?? [];
      setShares(updatedShares);
      const nextCount = typeof updated.shareCount === 'number' ? updated.shareCount : updatedShares.length;
      onLoaded?.({
        audienceMode: updated.audienceMode,
        sharedWithMe: updated.sharedWithMe,
        shareCount: nextCount,
      });
      setNotice(
        updated.audienceMode === 'everyone'
          ? 'Updated: everyone holding credential access can use this tool.'
          : `Updated: shared with ${nextCount} ${nextCount === 1 ? 'entry' : 'entries'}.`,
      );
      await onUpdated?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save sharing list.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="tool-sharing-panel" aria-labelledby="tool-sharing-heading">
      <div className="tool-sharing-header">
        <h3 id="tool-sharing-heading">
          <Users size={16} aria-hidden="true" /> Who can use this installed tool (include-only)
        </h3>
        <p className="tool-sharing-note">
          <Shield size={16} aria-hidden="true" /> Including a person or group here opens the share list only; their credential still requires matching invocation permission.
        </p>
      </div>

      {loading ? (
        <p className="tool-sharing-muted">Loading sharing list…</p>
      ) : (
        <>
          <div className="tool-sharing-mode-row">
            <label className="tool-sharing-radio">
              <input
                type="radio"
                name={`share-mode-${serviceId}`}
                checked={audienceMode === 'restricted'}
                onChange={() => { setAudienceMode('restricted'); setNotice(null); }}
              />
              <span>Restricted — only included people &amp; groups (default)</span>
            </label>
            <label className="tool-sharing-radio">
              <input
                type="radio"
                name={`share-mode-${serviceId}`}
                checked={audienceMode === 'everyone'}
                onChange={() => { setAudienceMode('everyone'); setNotice(null); }}
              />
              <span>Everyone with credential permission</span>
            </label>
          </div>

          {audienceMode === 'restricted' && (
            <div className="tool-sharing-members">
              <div className="tool-sharing-add-row">
                <Select
                  id={`tool-share-select-${serviceId}`}
                  aria-label="Add person or group to tool shares"
                  value={selectedKey}
                  onChange={(e) => setSelectedKey(e.target.value)}
                >
                  <option value="">Choose person or group to include…</option>
                  {availableOptions.map((opt) => (
                    <option key={`${opt.subjectType}:${opt.subjectId}`} value={`${opt.subjectType}:${opt.subjectId}`}>
                      {opt.label}{opt.subtitle ? ` (${opt.subtitle})` : ''}
                    </option>
                  ))}
                </Select>
                <Button variant="secondary" size="compact" type="button" onClick={handleAddTarget} disabled={!selectedKey}>
                  Include
                </Button>
              </div>

              {shares.length === 0 ? (
                <p className="tool-sharing-muted">Shared with nobody yet (only the owner or admins can manage it).</p>
              ) : (
                <ul className="tool-sharing-chips" aria-label="Included people and groups">
                  {shares.map((s) => (
                    <li key={`${s.subjectType}:${s.subjectId}`} className="tool-sharing-chip">
                      <span>{s.subjectType === 'group' ? 'Group: ' : ''}{s.label}</span>
                      <button
                        type="button"
                        className="tool-sharing-chip-remove"
                        aria-label={`Remove ${s.label} from shares`}
                        onClick={() => handleRemove(s.subjectType, s.subjectId)}
                      >
                        <X size={16} aria-hidden="true" />
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {error && <div className="tool-sharing-error" role="alert">{error}</div>}
          {notice && <div className="tool-sharing-notice" role="status">{notice}</div>}

          <div className="tool-sharing-actions">
            <Button
              variant="primary"
              size="compact"
              type="button"
              onClick={() => setAwaitingStepUp(true)}
              disabled={saving}
            >
              {saving ? 'Saving…' : 'Save sharing settings'}
            </Button>
          </div>
        </>
      )}

      {awaitingStepUp && (
        <StepUpDialog
          action="tool.connector.share"
          targetId={serviceId.toLowerCase()}
          description={`Update sharing for "${toolName}"`}
          onToken={(token) => { void handleSaveWithToken(token); }}
          onCancel={() => setAwaitingStepUp(false)}
        />
      )}
    </section>
  );
};
