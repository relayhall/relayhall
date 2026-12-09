import React, { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import type { AreaAudienceEntry, ShareableTargetOption, ToolAudienceSubjectEntry } from '../../types/tool';
import { fetchShareableTargets, updateToolAreaAudience } from '../../services/tools';
import { Button } from '../Button';
import { IconButton } from '../ui/IconButton';
import { Select } from '../ui/Select';
import { StepUpDialog } from '../access/StepUpDialog';
import './ToolAreaAudienceDialog.css';

interface ToolAreaAudienceDialogProps {
  areaEntry: AreaAudienceEntry | null;
  onClose: () => void;
  onSaved: (updated: AreaAudienceEntry) => void | Promise<void>;
}

export const ToolAreaAudienceDialog: React.FC<ToolAreaAudienceDialogProps> = ({
  areaEntry,
  onClose,
  onSaved,
}) => {
  const [audienceMode, setAudienceMode] = useState<'everyone' | 'restricted'>('everyone');
  const [members, setMembers] = useState<ToolAudienceSubjectEntry[]>([]);
  const [targets, setTargets] = useState<ShareableTargetOption[]>([]);
  const [selectedKey, setSelectedKey] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [awaitingStepUp, setAwaitingStepUp] = useState(false);

  useEffect(() => {
    if (!areaEntry) return;
    setAudienceMode(areaEntry.audienceMode);
    setMembers(areaEntry.members ?? []);
    setError(null);
    setSelectedKey('');
    const controller = new AbortController();
    fetchShareableTargets('', 100, controller.signal)
      .then(setTargets)
      .catch(() => setTargets([]));
    return () => controller.abort();
  }, [areaEntry]);

  useEffect(() => {
    if (!areaEntry) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !awaitingStepUp && !saving) onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [areaEntry, awaitingStepUp, saving, onClose]);

  if (!areaEntry) return null;

  const availableOptions = targets.filter(
    (opt) => !members.some((m) => m.subjectType === opt.subjectType && m.subjectId.toLowerCase() === opt.subjectId.toLowerCase()),
  );

  const handleAdd = () => {
    if (!selectedKey) return;
    const [subjectType, subjectId] = selectedKey.split(':');
    const found = targets.find((t) => t.subjectType === subjectType && t.subjectId === subjectId);
    if (!found) return;
    setMembers((prev) => [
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
  };

  const handleSaveToken = async (stepUpToken: string) => {
    setAwaitingStepUp(false);
    setSaving(true);
    setError(null);
    try {
      const updated = await updateToolAreaAudience(areaEntry.area, {
        audienceMode,
        members: audienceMode === 'restricted'
          ? members.map((m) => ({ subjectType: m.subjectType, subjectId: m.subjectId }))
          : [],
        stepUpToken,
      });
      await onSaved(updated);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not update area audience.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="area-aud-backdrop" role="presentation" onClick={() => { if (!saving && !awaitingStepUp) onClose(); }}>
      <div
        className="area-aud-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="area-aud-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="area-aud-header">
          <div>
            <h2 id="area-aud-title">Who can use {areaEntry.title} tools</h2>
            <p className="area-aud-subtitle">
              {areaEntry.explanation} Enforced on REST, MCP, and CLI for everyone outside the include-only list.
            </p>
          </div>
          <IconButton icon={<X size={20} />} ariaLabel="Close area audience dialog" onClick={onClose} disabled={saving} />
        </div>

        <div className="area-aud-body">
          <div className="area-aud-modes">
            <label className="area-aud-radio">
              <input
                type="radio"
                name={`area-aud-${areaEntry.area}`}
                checked={audienceMode === 'everyone'}
                onChange={() => setAudienceMode('everyone')}
              />
              <span>Everyone with credential permission (default)</span>
            </label>
            <label className="area-aud-radio">
              <input
                type="radio"
                name={`area-aud-${areaEntry.area}`}
                checked={audienceMode === 'restricted'}
                onChange={() => setAudienceMode('restricted')}
              />
              <span>Restricted — include-only list of people &amp; groups</span>
            </label>
          </div>

          {audienceMode === 'restricted' && (
            <div className="area-aud-members">
              <div className="area-aud-add-row">
                <Select
                  id="area-aud-select"
                  aria-label="Add person or group to area audience"
                  value={selectedKey}
                  onChange={(e) => setSelectedKey(e.target.value)}
                >
                  <option value="">Choose person or group…</option>
                  {availableOptions.map((opt) => (
                    <option key={`${opt.subjectType}:${opt.subjectId}`} value={`${opt.subjectType}:${opt.subjectId}`}>
                      {opt.label}{opt.subtitle ? ` (${opt.subtitle})` : ''}
                    </option>
                  ))}
                </Select>
                <Button variant="secondary" size="compact" type="button" onClick={handleAdd} disabled={!selectedKey}>
                  Include
                </Button>
              </div>

              {members.length === 0 ? (
                <p className="area-aud-muted">Include at least one person or group before restricting this area.</p>
              ) : (
                <ul className="area-aud-chips" aria-label="Included people and groups">
                  {members.map((m) => (
                    <li key={`${m.subjectType}:${m.subjectId}`} className="area-aud-chip">
                      <span>{m.subjectType === 'group' ? 'Group: ' : ''}{m.label}</span>
                      <button
                        type="button"
                        className="area-aud-chip-remove"
                        aria-label={`Remove ${m.label}`}
                        onClick={() => setMembers((prev) => prev.filter((x) => !(x.subjectType === m.subjectType && x.subjectId === m.subjectId)))}
                      >
                        <X size={16} aria-hidden="true" />
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {error && <div className="area-aud-error" role="alert">{error}</div>}

          <div className="area-aud-actions">
            <Button variant="secondary" type="button" onClick={onClose} disabled={saving}>Cancel</Button>
            <Button
              variant="primary"
              type="button"
              onClick={() => {
                if (audienceMode === 'restricted' && members.length === 0) {
                  setError('Include at least one person or group when restricting an area.');
                  return;
                }
                setError(null);
                setAwaitingStepUp(true);
              }}
              disabled={saving || (audienceMode === 'restricted' && members.length === 0)}
            >
              {saving ? 'Saving…' : 'Save area audience'}
            </Button>
          </div>
        </div>

        {awaitingStepUp && (
          <StepUpDialog
            action="tool.area.audience"
            targetId={areaEntry.area}
            description={`Update ${areaEntry.title} area audience`}
            onToken={(token) => { void handleSaveToken(token); }}
            onCancel={() => setAwaitingStepUp(false)}
          />
        )}
      </div>
    </div>
  );
};
