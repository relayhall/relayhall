import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Link2, Plus, X } from 'lucide-react';
import type { BuiltinToolEntry, ConnectorToolEntry, SkillLinkTarget } from '../../types/tool';
import { fetchTools, linkSkillToTool, unlinkSkillFromTool } from '../../services/tools';
import { Button } from '../Button';
import { Select } from '../ui/Select';
import './SkillLinkedToolsPanel.css';

interface LinkedToolItem {
  key: string;
  label: string;
  detailRef: string;
  kindLabel: string;
  relationNote: string | null;
  target: SkillLinkTarget;
}

interface ToolOption {
  key: string;
  label: string;
  target: SkillLinkTarget;
}

interface SkillLinkedToolsPanelProps {
  skillId: string;
  skillName: string;
  canWrite: boolean;
  refreshKey?: number;
}

export const SkillLinkedToolsPanel: React.FC<SkillLinkedToolsPanelProps> = ({
  skillId,
  skillName,
  canWrite,
  refreshKey = 0,
}) => {
  const [linked, setLinked] = useState<LinkedToolItem[]>([]);
  const [options, setOptions] = useState<ToolOption[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [selectedKey, setSelectedKey] = useState('');
  const [relationNote, setRelationNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadLinks = useCallback(async (signal?: AbortSignal) => {
    try {
      const data = await fetchTools({}, signal);
      const nextLinked: LinkedToolItem[] = [];
      const nextOptions: ToolOption[] = [];

      const collectBuiltin = (b: BuiltinToolEntry) => {
        const key = `builtin:${b.name}`;
        const target: SkillLinkTarget = { origin: 'builtin_operation', builtinName: b.name };
        nextOptions.push({ key, label: `${b.name} (built-in)`, target });
        const hit = b.linkedSkills.find((s) => s.skillId.toLowerCase() === skillId.toLowerCase());
        if (hit) {
          nextLinked.push({
            key,
            label: b.name,
            detailRef: b.name,
            kindLabel: 'built-in',
            relationNote: hit.relationNote,
            target,
          });
        }
      };

      const collectConnector = (c: ConnectorToolEntry) => {
        for (const u of c.units) {
          const key = `unit:${c.serviceId}:${u.unitRef}`;
          const target: SkillLinkTarget = { origin: 'connector_unit', serviceId: c.serviceId, unitRef: u.unitRef };
          nextOptions.push({ key, label: `${c.name} / ${u.title} (${u.unitRef})`, target });
          const hit = u.linkedSkills.find((s) => s.skillId.toLowerCase() === skillId.toLowerCase());
          if (hit) {
            nextLinked.push({
              key,
              label: `${c.name} · ${u.title}`,
              detailRef: `connector:${c.slug}:${u.unitRef}`,
              kindLabel: u.kind,
              relationNote: hit.relationNote,
              target,
            });
          }
        }
      };

      data.builtins.forEach(collectBuiltin);
      data.connectors.forEach(collectConnector);
      setLinked(nextLinked);
      setOptions(nextOptions);
      setLoaded(true);
    } catch (e) {
      if ((e as Error)?.name === 'AbortError') return;
      // Non-blocking on SkillOverview when tools endpoint is unavailable
      setLoaded(true);
    }
  }, [skillId]);

  useEffect(() => {
    const controller = new AbortController();
    void loadLinks(controller.signal);
    return () => controller.abort();
  }, [loadLinks, refreshKey]);

  const handleLink = async (event: React.FormEvent) => {
    event.preventDefault();
    const chosen = options.find((o) => o.key === selectedKey);
    if (!chosen) {
      setError('Choose a tool to link.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await linkSkillToTool(chosen.target, skillId, relationNote);
      setSelectedKey('');
      setRelationNote('');
      setPickerOpen(false);
      await loadLinks();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not link tool.');
    } finally {
      setBusy(false);
    }
  };

  const handleUnlink = async (item: LinkedToolItem) => {
    setBusy(true);
    setError(null);
    try {
      await unlinkSkillFromTool(item.target, skillId);
      await loadLinks();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not unlink tool.');
    } finally {
      setBusy(false);
    }
  };

  const linkedKeys = new Set(linked.map((l) => l.key));
  const availableOptions = options.filter((o) => !linkedKeys.has(o.key));

  return (
    <section className="skill-tools-panel" aria-labelledby="skill-linked-tools-heading">
      <div className="skill-tools-header">
        <h3 id="skill-linked-tools-heading" className="skill-tools-heading">
          <Link2 size={16} aria-hidden="true" /> Linked tools
        </h3>
        {canWrite && loaded && !pickerOpen && options.length > 0 && (
          <Button
            variant="secondary"
            size="compact"
            icon={<Plus size={16} />}
            onClick={() => { setError(null); setPickerOpen(true); }}
            disabled={busy}
          >
            Link tool
          </Button>
        )}
      </div>

      {error && <p className="skill-tools-error" role="alert">{error}</p>}

      {!loaded ? (
        <p className="skill-tools-note">Loading linked tools…</p>
      ) : linked.length === 0 ? (
        <p className="skill-tools-note">No tools are linked to {skillName} yet.</p>
      ) : (
        <ul className="skill-tools-pills">
          {linked.map((item) => (
            <li key={item.key} className="skill-tools-pill">
              <Link className="skill-tools-pill-link" to={`/tools?detail=${encodeURIComponent(item.detailRef)}`}>
                {item.label}
              </Link>
              <span className="skill-tools-pill-kind">{item.kindLabel}</span>
              {item.relationNote && <span className="skill-tools-pill-note">{item.relationNote}</span>}
              {canWrite && (
                <button
                  type="button"
                  className="skill-tools-pill-remove"
                  aria-label={`Unlink tool ${item.label}`}
                  disabled={busy}
                  onClick={() => { void handleUnlink(item); }}
                >
                  <X size={16} aria-hidden="true" />
                </button>
              )}
            </li>
          ))}
        </ul>
      )}

      {pickerOpen && canWrite && (
        <form className="skill-tools-form" onSubmit={(e) => { void handleLink(e); }}>
          <div className="skill-tools-field">
            <label htmlFor="skill-overview-tool-select">Tool or Connector unit</label>
            <Select
              id="skill-overview-tool-select"
              value={selectedKey}
              onChange={(e) => setSelectedKey(e.target.value)}
              disabled={busy}
            >
              <option value="">Select a tool</option>
              {availableOptions.map((opt) => (
                <option key={opt.key} value={opt.key}>{opt.label}</option>
              ))}
            </Select>
          </div>
          <div className="skill-tools-field">
            <label htmlFor="skill-overview-tool-note">Relation note (optional)</label>
            <input
              id="skill-overview-tool-note"
              type="text"
              className="form-input"
              value={relationNote}
              onChange={(e) => setRelationNote(e.target.value)}
              maxLength={512}
              placeholder="Usage guidance for this tool"
              disabled={busy}
            />
          </div>
          <div className="skill-tools-actions">
            <Button type="submit" variant="primary" size="compact" disabled={busy}>
              Save tool link
            </Button>
            <Button type="button" variant="secondary" size="compact" onClick={() => setPickerOpen(false)} disabled={busy}>
              Cancel
            </Button>
          </div>
        </form>
      )}
    </section>
  );
};
