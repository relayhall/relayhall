import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import { Link2, Plus, X } from 'lucide-react';
import type { LinkedSkillSummary, SkillLinkTarget } from '../../types/tool';
import {
  fetchReadableSkills,
  linkSkillToTool,
  unlinkSkillFromTool,
  type ReadableSkillOption,
} from '../../services/tools';
import { Button } from '../Button';
import { Select } from '../ui/Select';
import './SkillToolLinksSection.css';

interface SkillToolLinksSectionProps {
  target: SkillLinkTarget;
  targetLabel: string;
  linkedSkills: LinkedSkillSummary[];
  canEdit: boolean;
  onChanged: () => void | Promise<void>;
}

export const SkillToolLinksSection: React.FC<SkillToolLinksSectionProps> = ({
  target,
  targetLabel,
  linkedSkills,
  canEdit,
  onChanged,
}) => {
  const [open, setOpen] = useState(false);
  const [skills, setSkills] = useState<ReadableSkillOption[]>([]);
  const [loadingSkills, setLoadingSkills] = useState(false);
  const [selectedSkillId, setSelectedSkillId] = useState('');
  const [relationNote, setRelationNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const openPicker = async () => {
    setError(null);
    setOpen(true);
    if (skills.length > 0) return;
    setLoadingSkills(true);
    try {
      const list = await fetchReadableSkills();
      setSkills(list);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load skills.');
    } finally {
      setLoadingSkills(false);
    }
  };

  const handleLink = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!selectedSkillId) {
      setError('Choose a skill to link.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await linkSkillToTool(target, selectedSkillId, relationNote);
      setSelectedSkillId('');
      setRelationNote('');
      setOpen(false);
      await onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not link skill.');
    } finally {
      setBusy(false);
    }
  };

  const handleUnlink = async (skillId: string) => {
    setBusy(true);
    setError(null);
    try {
      await unlinkSkillFromTool(target, skillId);
      await onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not unlink skill.');
    } finally {
      setBusy(false);
    }
  };

  const linkedIds = new Set(linkedSkills.map((s) => s.skillId.toLowerCase()));
  const availableSkills = skills.filter((s) => !linkedIds.has(s.id.toLowerCase()));
  const selectId = `skill-link-select-${target.origin === 'builtin_operation' ? target.builtinName : `${target.serviceId}-${target.unitRef}`}`;
  const noteId = `skill-link-note-${target.origin === 'builtin_operation' ? target.builtinName : `${target.serviceId}-${target.unitRef}`}`;

  return (
    <div className="tool-skill-links">
      <div className="tool-skill-links-header">
        <span className="tool-skill-links-title">
          <Link2 size={16} aria-hidden="true" /> Linked skills
        </span>
        {canEdit && !open && (
          <Button
            variant="secondary"
            size="compact"
            icon={<Plus size={16} />}
            onClick={() => { void openPicker(); }}
            disabled={busy}
          >
            Link skill
          </Button>
        )}
      </div>

      {error && (
        <p className="tool-skill-links-error" role="alert">
          {error}
        </p>
      )}

      {linkedSkills.length === 0 ? (
        <p className="tool-skill-links-empty">No linked skills.</p>
      ) : (
        <ul className="tool-skill-pill-list">
          {linkedSkills.map((s) => (
            <li key={s.linkId} className="tool-skill-pill">
              <Link className="tool-skill-pill-link" to={`/skills/${encodeURIComponent(s.skillId)}`}>
                {s.skillName}
              </Link>
              {s.relationNote && (
                <span className="tool-skill-pill-note" title={s.relationNote}>
                  {s.relationNote}
                </span>
              )}
              {canEdit && (
                <button
                  type="button"
                  className="tool-skill-pill-remove"
                  aria-label={`Unlink ${s.skillName} from ${targetLabel}`}
                  disabled={busy}
                  onClick={() => { void handleUnlink(s.skillId); }}
                >
                  <X size={16} aria-hidden="true" />
                </button>
              )}
            </li>
          ))}
        </ul>
      )}

      {open && canEdit && (
        <form className="tool-skill-link-form" onSubmit={(e) => { void handleLink(e); }}>
          <div className="tool-skill-link-fields">
            <label htmlFor={selectId}>Choose skill</label>
            <Select
              id={selectId}
              value={selectedSkillId}
              onChange={(e) => setSelectedSkillId(e.target.value)}
              disabled={loadingSkills || busy}
            >
              <option value="">{loadingSkills ? 'Loading skills...' : 'Select a skill'}</option>
              {availableSkills.map((s) => (
                <option key={s.id} value={s.id}>{s.name}</option>
              ))}
            </Select>
          </div>
          <div className="tool-skill-link-fields">
            <label htmlFor={noteId}>Relation note (optional)</label>
            <input
              id={noteId}
              type="text"
              className="form-input"
              value={relationNote}
              onChange={(e) => setRelationNote(e.target.value)}
              maxLength={512}
              placeholder="When agents should read this skill"
              disabled={busy}
            />
          </div>
          <div className="tool-skill-link-actions">
            <Button type="submit" variant="primary" size="compact" disabled={busy || loadingSkills}>
              Save link
            </Button>
            <Button type="button" variant="secondary" size="compact" onClick={() => setOpen(false)} disabled={busy}>
              Cancel
            </Button>
          </div>
        </form>
      )}
    </div>
  );
};
