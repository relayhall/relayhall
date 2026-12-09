import React, { useCallback, useState } from 'react';
import { AlertTriangle, Plus, Save, Tag, X } from 'lucide-react';
import type { Skill, SkillProvenance, SkillVersion } from '../../types/skill';
import type { PrincipalKind } from '../../types/task';
import { authenticatedFetch } from '../../utils/auth';
import { useMyPrincipal } from '../../hooks/usePrincipals';
import { Button } from '../Button';
import { IconButton } from '../ui/IconButton';
import { Select } from '../ui/Select';
import { SkillDraftFilesSection, type DraftStagedFile } from './SkillFilesPanel';
import './SkillPage.css';

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || '/api';

/*
 * Card f87776ad (owner ruling D37(d)). Provenance attests the KIND of the
 * Principal that creates a Version: the server refuses human-authored from an
 * agent or service and agent-drafted from a human (migration 083's insert
 * trigger, named by SkillManager before it). A new draft is authored by THIS
 * session, so its provenance starts at this session's default - never at the
 * provenance of the Version the form was pre-filled from - and the option the
 * session's kind can never record is not offered. While the session's kind is
 * unresolved every option stays, and the server's refusal names the field.
 */
const PROVENANCE_LABELS: Record<SkillProvenance, string> = {
  'human-authored': 'Human-authored', imported: 'Imported', 'agent-drafted': 'Agent-drafted',
};
function provenanceOptionsFor(kind: PrincipalKind | undefined): SkillProvenance[] {
  if (kind === 'human') return ['human-authored', 'imported'];
  if (kind === 'agent' || kind === 'service') return ['agent-drafted', 'imported'];
  return ['human-authored', 'imported', 'agent-drafted'];
}
function defaultProvenanceFor(kind: PrincipalKind | undefined): SkillProvenance {
  return kind === 'agent' || kind === 'service' ? 'agent-drafted' : 'human-authored';
}

export interface SkillDraftEditorProps {
  /** `create` sends POST /skills; `draft` sends PUT /skills/:id with the Skill's revision. */
  mode: 'create' | 'draft';
  /** The Skill a new draft is written for (draft mode), as the server last answered it. */
  skill?: Skill | null;
  /** The Version the draft form is pre-filled from (draft mode): its content read. */
  source?: SkillVersion | null;
  /** The server's answer to the save: the page moves to what it names. */
  onSaved: (skill: Skill) => void;
  onCancel: () => void;
}

/**
 * THE ONE SKILL EDITOR (design SK-S2, section 4): the create page
 * (`/skills/new`) and the New-draft page (`/skills/:id/draft`). The page that
 * mounts it holds the write guard (`mayWriteSkills`); the editor holds the
 * provenance rule, moved verbatim from the Skill pop-up.
 */
export const SkillDraftEditor: React.FC<SkillDraftEditorProps> = ({ mode, skill = null, source = null, onSaved, onCancel }) => {
  const isCreate = mode === 'create';
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState(isCreate ? '' : skill?.name || '');
  const [category, setCategory] = useState(source?.category || '');
  const [description, setDescription] = useState('');
  const [skillMd, setSkillMd] = useState(source?.skill_md || '');
  const [configText, setConfigText] = useState(JSON.stringify(source?.config || {}, null, 2));
  const [tags, setTags] = useState<string[]>(source?.tags || []);
  const [tagInput, setTagInput] = useState('');
  const initialFiles: DraftStagedFile[] = (source?.files ?? []).map((f) => ({
    path: f.path, sha256: f.sha256, byteSize: f.byteSize, mime: f.mime, executable: f.executable,
  }));
  const [stagedFiles, setStagedFiles] = useState<DraftStagedFile[]>(initialFiles);
  const filesChanged = JSON.stringify(stagedFiles.map(f => [f.path, f.sha256, Boolean(f.executable)]))
    !== JSON.stringify(initialFiles.map(f => [f.path, f.sha256, Boolean(f.executable)]));
  const { me } = useMyPrincipal();
  const provenanceOptions = provenanceOptionsFor(me?.kind);
  const [provenanceChoice, setProvenanceChoice] = useState<SkillProvenance | null>(null);
  const provenance = provenanceChoice && provenanceOptions.includes(provenanceChoice)
    ? provenanceChoice : defaultProvenanceFor(me?.kind);
  const [sourceUri, setSourceUri] = useState(source?.source_uri || '');

  const addTag = useCallback(() => {
    const next = tagInput.trim().toLowerCase();
    if (next && !tags.includes(next)) setTags([...tags, next]);
    setTagInput('');
  }, [tagInput, tags]);

  const saveDraft = useCallback(async () => {
    if (!name.trim()) { setError('Skill name is required'); return; }
    if (!isCreate && !skill) { setError('The Skill is not loaded'); return; }
    let config: Record<string, unknown>;
    try { config = JSON.parse(configText); } catch { setError('Config must be valid JSON'); return; }
    setSaving(true); setError(null);
    try {
      const includeFiles = !isCreate && (filesChanged || stagedFiles.length > 0);
      const body = isCreate
        ? { name: name.trim(), description, usage_instructions: skillMd, category: category || undefined,
            config, tags, provenance, source_uri: provenance === 'imported' ? sourceUri : undefined }
        : { skill_md: skillMd, category: category || undefined, config, tags, provenance,
            source_uri: provenance === 'imported' ? sourceUri : undefined,
            ...(includeFiles ? { files: stagedFiles.map(f => ({ path: f.path, sha256: f.sha256, executable: Boolean(f.executable) })) } : {}) };
      const response = await authenticatedFetch(
        isCreate ? `${API_BASE_URL}/skills` : `${API_BASE_URL}/skills/${encodeURIComponent(skill!.id)}`,
        { method: isCreate ? 'POST' : 'PUT', headers: {
          'Content-Type': 'application/json', ...(!isCreate ? { 'If-Match': skill!.revision } : {}),
        }, body: JSON.stringify(body) },
      );
      const data = await response.json();
      if (!response.ok || !data.success || !data.skill) throw new Error(data.error || 'Unable to save Skill Version');
      onSaved(data.skill as Skill);
    } catch (err) { setError(err instanceof Error ? err.message : 'Unable to save Skill Version'); }
    finally { setSaving(false); }
  }, [name, description, skillMd, category, configText, tags, provenance, sourceUri, isCreate, skill, onSaved, filesChanged, stagedFiles]);

  return (
    <div className="skill-page-form">
      {error && <div className="skill-page-error" role="alert"><AlertTriangle size={16} aria-hidden="true" /> {error}</div>}
      <div className="form-group"><label htmlFor="skill-name">Agent Skills name *</label>
        <input id="skill-name" className="form-input" value={name} disabled={!isCreate}
          onChange={e => setName(e.target.value)} placeholder="lowercase-hyphenated-name" />
      </div>
      <div className="form-row skill-page-form-row">
        <div className="form-group"><label htmlFor="skill-category">Category</label>
          <input id="skill-category" className="form-input" value={category} onChange={e => setCategory(e.target.value)} />
        </div>
        <div className="form-group"><label htmlFor="skill-provenance">Provenance</label>
          <Select id="skill-provenance" value={provenance}
            onChange={e => setProvenanceChoice(e.target.value as SkillProvenance)}>
            {provenanceOptions.map(value => <option key={value} value={value}>{PROVENANCE_LABELS[value]}</option>)}
          </Select>
        </div>
      </div>
      {provenance === 'imported' && <div className="form-group"><label htmlFor="skill-source">Source URI *</label>
        <input id="skill-source" className="form-input" value={sourceUri} onChange={e => setSourceUri(e.target.value)} />
      </div>}
      {isCreate && <div className="form-group"><label htmlFor="skill-description">Description *</label>
        <textarea id="skill-description" className="form-textarea" rows={2} value={description}
          onChange={e => setDescription(e.target.value)} />
      </div>}
      <div className="form-group"><label htmlFor="skill-md">{isCreate ? 'Markdown instructions' : 'Complete SKILL.md *'}</label>
        <textarea id="skill-md" className="form-textarea form-textarea-mono form-textarea-lg" rows={12}
          value={skillMd} onChange={e => setSkillMd(e.target.value)}
          placeholder={isCreate ? 'Instructions placed after generated YAML frontmatter' : '---\nname: ...\ndescription: ...\n---\n\nInstructions'} />
      </div>
      <div className="form-group"><label htmlFor="skill-config">Config (JSON)</label>
        <textarea id="skill-config" className="form-textarea form-textarea-mono" rows={4}
          value={configText} onChange={e => setConfigText(e.target.value)} />
      </div>
      <div className="form-group"><span className="skill-page-label" id="skill-tags-label"><Tag size={16} aria-hidden="true" /> Tags</span>
        <div className="skill-page-tag-list">{tags.map(tag => <span className="skill-page-tag" key={tag}>{tag}
          <IconButton className="skill-page-tag-remove" variant="ghost" ariaLabel={`Remove tag ${tag}`} icon={<X size={16} />} onClick={() => setTags(tags.filter(value => value !== tag))} />
        </span>)}</div>
        <div className="skill-page-tag-add"><label className="sr-only" htmlFor="skill-draft-tag-add">Add a tag</label><input id="skill-draft-tag-add" className="form-input" placeholder="Add a tag" value={tagInput}
          onChange={e => setTagInput(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); addTag(); } }} />
          <Button variant="secondary" size="compact" icon={<Plus size={16} />} onClick={addTag} disabled={!tagInput.trim()}>Add</Button></div>
      </div>
      {!isCreate && skill && (
        <SkillDraftFilesSection
          skillId={skill.id}
          files={stagedFiles}
          onChange={setStagedFiles}
        />
      )}
      <div className="form-actions"><Button variant="secondary" size="compact" onClick={onCancel}>Cancel</Button>
        <Button variant="primary" size="compact" icon={<Save size={16} />} onClick={saveDraft} disabled={saving}>{saving ? 'Saving…' : 'Save immutable draft'}</Button>
      </div>
    </div>
  );
};
