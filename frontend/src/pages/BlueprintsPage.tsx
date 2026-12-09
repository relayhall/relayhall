import { BLUEPRINT_GUIDE_URL } from '../utils/build';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { ArrowLeft, BookOpen, Check, Copy, Download, Plus, Upload } from 'lucide-react';
import { Button } from '../components/Button';
import { PageHeader } from '../components/ui/PageHeader';
import { useMyPrincipal, usePrincipals } from '../hooks/usePrincipals';
import { authenticatedFetch } from '../utils/auth';
import { formatDateTime } from '../utils/dateFormat';
import type { BlueprintDetail, BlueprintDocument, BlueprintOmittedUnitInput, BlueprintParameter, BlueprintSummary, BlueprintVersion } from '../types/blueprint';
import { BLUEPRINT_API_BASE, blueprintDeleteBlockedMessage, blueprintError, blueprintJson, blueprintRequest, BlueprintRequestError } from '../components/blueprints/api';
import { BlueprintDeleteDialog, type BlueprintDeleteTarget } from '../components/blueprints/BlueprintDeleteDialog';
import { BlueprintUse } from '../components/blueprints/BlueprintUse';
import { BlueprintViewer } from '../components/blueprints/BlueprintViewer';
import { BlueprintTile } from '../components/blueprints/BlueprintTile';
import { BlueprintLedger } from '../components/blueprints/BlueprintLedger';
import { OpenInAccessMapLink } from '../components/accessMap/OpenInAccessMapLink';
import { BlueprintOwnerPanel } from '../components/blueprints/BlueprintOwnerPanel';
import { ShareButton } from '../components/access/ShareButton';
import { ScrollTable } from '../components/ui/ScrollTable';
import './BlueprintsPage.css';

type EditorMode = 'import';
const emptyDocument = (): BlueprintDocument => ({ schemaVersion: 'rh.blueprint/1.0', blueprint: { key: 'new-blueprint', version: 1, name: 'New Blueprint', summary: '', description: '', provenance: 'human-authored', tags: [] },
  parameters: [], references: [], target: { mode: 'new-project', project: { name: 'New Project' } }, phases: [], tasks: [], reports: [], humanGates: [], dependencies: [] });

const LIFECYCLE_LABELS: Record<string, string> = {
  submit: 'Submit for review',
  withdraw: 'Withdraw review',
  reject: 'Reject version',
  publish: 'Publish version',
  retire: 'Retire version',
};

const REFERENCE_KIND_LABELS: Record<string, string> = {
  principal: 'Principal',
  service: 'Connector',
  personality: 'Personality',
  skill: 'Skill',
  report: 'Report',
  tool: 'Tool',
};

function formatParameterConstraints(constraints?: BlueprintParameter['constraints']): string {
  if (!constraints) return '';
  const parts: string[] = [];
  if (constraints.min !== undefined && constraints.min !== null) parts.push(`min: ${constraints.min}`);
  if (constraints.max !== undefined && constraints.max !== null) parts.push(`max: ${constraints.max}`);
  if (constraints.minLength !== undefined && constraints.minLength !== null) parts.push(`min length: ${constraints.minLength}`);
  if (constraints.maxLength !== undefined && constraints.maxLength !== null) parts.push(`max length: ${constraints.maxLength}`);
  if (constraints.enum?.length) parts.push(`options: ${constraints.enum.join(', ')}`);
  if (constraints.pattern) parts.push(`pattern: ${constraints.pattern}`);
  return parts.join(' · ');
}

function formatTargetProjectLabel(target: BlueprintDocument['target']): string {
  if (typeof target.project === 'string') return target.project || '—';
  if (target.project && typeof target.project.name === 'string' && target.project.name) return target.project.name;
  return '—';
}

export function BlueprintsPage() {
  const [search, setSearch] = useSearchParams(); const navigate = useNavigate(); const location = useLocation(); const { scopes } = useMyPrincipal(); const { principals } = usePrincipals();
  const capturedOmittedUnitInputs = Array.isArray((location.state as { omittedUnitInputs?: unknown } | null)?.omittedUnitInputs)
    ? ((location.state as { omittedUnitInputs: BlueprintOmittedUnitInput[] }).omittedUnitInputs)
    : [];
  const [items, setItems] = useState<BlueprintSummary[]>([]); const [loading, setLoading] = useState(true); const [query, setQuery] = useState('');
  const [statusFilter,setStatusFilter]=useState('');const [targetFilter,setTargetFilter]=useState('');
  const [detail, setDetail] = useState<BlueprintDetail | null>(null); const [detailLoading, setDetailLoading] = useState(false); const [wizard, setWizard] = useState(false);
  const [error, setError] = useState<BlueprintRequestError | null>(null); const [notice, setNotice] = useState<string | null>(null); const errorRef = useRef<HTMLDivElement>(null);
  const [versions, setVersions] = useState<BlueprintVersion[] | null>(null); const [showLedger, setShowLedger] = useState(false);
  const [editor, setEditor] = useState<EditorMode | null>(null); const [documentText, setDocumentText] = useState(''); const [rename, setRename] = useState('');
  const [lifecycle, setLifecycle] = useState<string | null>(null); const [note, setNote] = useState(''); const [busy, setBusy] = useState(false); const [deleteTarget, setDeleteTarget] = useState<BlueprintDeleteTarget | null>(null);
  const [copiedDoc, setCopiedDoc] = useState(false);
  const listGeneration = useRef(0); const detailGeneration = useRef(0); const fileGeneration = useRef(0); const copyTimer = useRef<number | null>(null);
  const canWrite = !!scopes && (scopes.includes('blueprints:write') || scopes.includes('root') || scopes.includes('*'));
  const chosen = search.get('blueprint'); const projectId = search.get('project') || undefined; const instantiationId = search.get('instantiation') || undefined;
  const versionQuery = search.get('version');
  const showMap = search.get('view') === 'map';
  const loadList = useCallback(async () => {
    const current = ++listGeneration.current; setLoading(true);
    try { const data = await blueprintRequest<{ blueprints: BlueprintSummary[] }>('/blueprints'); if (current === listGeneration.current) setItems(data.blueprints); }
    catch (failure) { if (current === listGeneration.current) setError(blueprintError(failure)); }
    finally { if (current === listGeneration.current) setLoading(false); }
  }, []);
  const loadDetail = useCallback(async () => {
    const current = ++detailGeneration.current; setDetail(null); setVersions(null); setLifecycle(null); setWizard(false); setShowLedger(!!instantiationId);
    if (!chosen) { setDetailLoading(false); return; }
    setDetailLoading(true); setError(null);
    try {
      const data = await blueprintRequest<{ blueprint: BlueprintDetail }>(`/blueprints/${encodeURIComponent(chosen)}${versionQuery ? `?version=${encodeURIComponent(versionQuery)}` : ''}`);
      if (current === detailGeneration.current) setDetail(data.blueprint);
    } catch (failure) { if (current === detailGeneration.current) setError(blueprintError(failure)); }
    finally { if (current === detailGeneration.current) setDetailLoading(false); }
  }, [chosen, versionQuery, instantiationId]);
  useEffect(() => { void loadList(); return () => { listGeneration.current++; }; }, [loadList]);
  useEffect(() => { void loadDetail(); return () => { detailGeneration.current++; }; }, [loadDetail]);
  useEffect(() => { errorRef.current?.focus(); }, [error]);
  useEffect(() => () => { if (copyTimer.current !== null) window.clearTimeout(copyTimer.current); }, []);
  const openShowMap = () => {
    setError(null);
    const next = new URLSearchParams(search);
    next.set('view', 'map');
    setSearch(next);
  };
  const closeShowMap = () => {
    const next = new URLSearchParams(search);
    next.delete('view');
    setSearch(next);
  };
  const select = (id: string, version?: number) => {
    setError(null); setNotice(null); setEditor(null); setRename('');
    const next = new URLSearchParams(); next.set('blueprint', id); if (projectId) next.set('project', projectId); if (version !== undefined) next.set('version', String(version)); setSearch(next);
  };
  const backToRegistry = () => {
    const next = new URLSearchParams();
    if (projectId) next.set('project', projectId);
    setSearch(next);
  };
  const openEditor = (_mode: EditorMode) => {
    setDocumentText(''); setEditor('import'); setRename(''); setError(null); setNotice(null);
  };
  const createDraft = async () => {
    if (busy) return; setError(null); setNotice(null); setBusy(true);
    try {
      const starter = emptyDocument();
      starter.blueprint.key = `blueprint-${Date.now().toString(36)}`;
      const data = await blueprintRequest<{ blueprint: { id: string; version: number } }>('/blueprints', blueprintJson(starter, 'POST'));
      navigate(`/blueprints/${encodeURIComponent(data.blueprint.id)}/versions/${data.blueprint.version}/build`);
    } catch (failure) { setError(blueprintError(failure)); }
    finally { setBusy(false); }
  };
  const createNewVersion = async () => {
    if (busy || !detail) return; setError(null); setNotice(null); setBusy(true);
    try {
      const nextDocument = structuredClone(detail.document);
      nextDocument.blueprint.version = Math.max(detail.version, ...(versions || []).map(row => row.version)) + 1;
      const data = await blueprintRequest<{ blueprint: { id: string; version: number } }>(
        `/blueprints/${encodeURIComponent(detail.id)}/versions`,
        blueprintJson(nextDocument, 'POST'),
      );
      navigate(`/blueprints/${encodeURIComponent(data.blueprint.id)}/versions/${data.blueprint.version}/build`);
    } catch (failure) { setError(blueprintError(failure)); }
    finally { setBusy(false); }
  };
  const saveDocument = async () => {
    if (busy || !editor) return; setError(null);
    let document: unknown;
    try { document = JSON.parse(documentText); } catch { setError(new BlueprintRequestError('Enter a valid JSON document.', 'BLUEPRINT_JSON_INVALID')); return; }
    setBusy(true);
    try {
      const body = { document, ...(rename.trim() ? { rename: rename.trim() } : {}) };
      const data = await blueprintRequest<{ blueprint: { id: string; version: number } }>('/blueprints/import', blueprintJson(body, 'POST'));
      setEditor(null); setNotice('Draft saved. Publication requires independent review.'); await loadList(); select(data.blueprint.id, data.blueprint.version);
    } catch (failure) { setError(blueprintError(failure)); }
    finally { setBusy(false); }
  };
  const transition = async () => {
    if (!detail || !lifecycle || busy) return;
    if (lifecycle === 'reject' && !note.trim()) { setError(new BlueprintRequestError('A rejection note is required.', 'BLUEPRINT_NOTE_REQUIRED')); return; }
    setBusy(true); setError(null);
    try {
      const data = await blueprintRequest<{ blueprint: { supersededVersion?: number | null } }>(`/blueprints/${encodeURIComponent(detail.id)}/versions/${detail.version}/${lifecycle}`, blueprintJson({ note: note.trim() || undefined }));
      setNotice(data.blueprint.supersededVersion ? `Version ${data.blueprint.supersededVersion} was retired. Existing instances are unchanged.` : 'Version status updated. Existing instances are unchanged.');
      setLifecycle(null); setNote(''); await Promise.all([loadList(), loadDetail()]);
    } catch (failure) { setError(blueprintError(failure)); }
    finally { setBusy(false); }
  };
  const history = async () => {
    if (!detail) return; setBusy(true); setError(null);
    try { const data = await blueprintRequest<{ versions: BlueprintVersion[] }>(`/blueprints/${encodeURIComponent(detail.id)}/versions`); setVersions(data.versions); }
    catch (failure) { setError(blueprintError(failure)); } finally { setBusy(false); }
  };
  const download = async () => {
    if (!detail) return; setBusy(true); setError(null);
    try {
      const response = await authenticatedFetch(`${BLUEPRINT_API_BASE}/blueprints/${encodeURIComponent(detail.id)}/versions/${detail.version}/export`);
      if (!response.ok) { const body = await response.json(); throw new BlueprintRequestError(body.error || 'Export is unavailable.', body.code || 'BLUEPRINT_EXPORT_REFUSED'); }
      const url = URL.createObjectURL(await response.blob()); const link = document.createElement('a'); link.href = url; link.download = `${detail.key}-v${detail.version}.json`; link.click(); URL.revokeObjectURL(url);
    } catch (failure) { setError(blueprintError(failure)); } finally { setBusy(false); }
  };
  const copyDocumentJson = async () => {
    if (!detail) return;
    try {
      await navigator.clipboard?.writeText(JSON.stringify(detail.document, null, 2));
      setCopiedDoc(true);
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setCopiedDoc(false), 2000);
    } catch {
      setError(new BlueprintRequestError('Clipboard access is unavailable.', 'BLUEPRINT_CLIPBOARD_UNAVAILABLE'));
    }
  };
  const actions = detail?.availableActions || [];
  const canDeleteDetail = Boolean(detail && (detail.canDelete || actions.includes('delete')));
  const detailDeleteBlocked = detail && !canDeleteDetail ? blueprintDeleteBlockedMessage(detail.deleteBlockedReason, detail.instantiationCount) : null;
  const waitingForReview = Boolean(detail && detail.status === 'review' && !actions.includes('publish'));
  const showDisabledExport = Boolean(actions.includes('history') && !actions.includes('export'));
  const filtered = items.filter(item => (!statusFilter || item.status===statusFilter) && (!targetFilter || item.target.mode===targetFilter || targetFilter==='existing-project' && item.target.allowExisting===true) && (!projectId || item.target.mode === 'existing-project' || item.target.allowExisting===true) && `${item.name} ${item.key} ${item.summary} ${item.tags.join(' ')}`.toLowerCase().includes(query.toLowerCase()));
  const doc = detail?.document;
  const docDescription = typeof doc?.blueprint?.description === 'string' ? doc.blueprint.description.trim() : '';
  return <div className="blueprints-page">
    <PageHeader
      icon={<BookOpen aria-hidden="true" size={24} />}
      title="Blueprints"
      subtitle={<>Reusable plans that create ordinary Project work. <a href={BLUEPRINT_GUIDE_URL} target="_blank" rel="noreferrer noopener">Blueprint guide</a></>}
      className="blueprint-page-header"
      actionsClassName="blueprint-actions blueprint-header-actions"
      secondaryActions={!wizard && !showMap && !editor ? [
        ...(chosen ? [{ id: 'back-registry', label: 'Back to registry', icon: <ArrowLeft size={16} aria-hidden="true" />, onClick: backToRegistry }] : []),
        ...(canWrite ? [{ id: 'import-json', label: 'Import JSON', icon: <Upload size={16} aria-hidden="true" />, onClick: () => openEditor('import') }] : []),
      ] : []}
      primaryAction={!wizard && !showMap && !editor && canWrite ? (
        <Button icon={<Plus size={16} aria-hidden="true" />} disabled={busy} onClick={() => { void createDraft(); }}>New Blueprint</Button>
      ) : undefined}
    />
    {notice && <p role="status">{notice}</p>}
    {error && <div className="blueprint-error" role="alert" tabIndex={-1} ref={errorRef}><strong>{error.code}</strong>: {error.message}{error.field && <p>Field: {error.field}</p>}</div>}
    {editor ? <section aria-label="Blueprint document editor"><h2>Import as a draft</h2>
      <p>Import a portable Blueprint JSON document as an editable draft. Saving never publishes a Blueprint.</p>
      <label>Choose JSON file<input type="file" accept=".json,application/json" onChange={async event => {
        const file = event.target.files?.[0]; if (!file) return; const current = ++fileGeneration.current;
        if (file.size > 65536) { setError(new BlueprintRequestError('The JSON document exceeds 64 KiB.', 'BLUEPRINT_DOCUMENT_TOO_LARGE')); return; }
        try { const text = await file.text(); if (current === fileGeneration.current) setDocumentText(text); }
        catch { if (current === fileGeneration.current) setError(new BlueprintRequestError('The selected JSON file could not be read.', 'BLUEPRINT_FILE_UNAVAILABLE')); }
      }} /></label>
      <label htmlFor="blueprint-document">Blueprint JSON</label><textarea id="blueprint-document" className="blueprint-document" value={documentText} onChange={event => setDocumentText(event.target.value)} rows={18} spellCheck={false} />
      <label htmlFor="blueprint-rename">Rename key explicitly if it already exists<input id="blueprint-rename" value={rename} onChange={event => setRename(event.target.value)} /></label>
      <div className="blueprint-actions"><Button variant="secondary" disabled={busy} onClick={() => { fileGeneration.current++; setEditor(null); setError(null); }}>Cancel</Button><Button disabled={busy} onClick={saveDocument}>{busy ? 'Saving…' : 'Save draft'}</Button></div>
    </section> : wizard && detail ? <BlueprintUse key={`${detail.id}:${detail.version}`} blueprint={detail} projectId={projectId} onClose={() => setWizard(false)} /> : showMap && detail ? <BlueprintViewer key={`${detail.id}:${detail.version}:view`} blueprint={detail} onBack={closeShowMap} /> : chosen ? <>
      {detailLoading && <p role="status">Loading Blueprint…</p>}
      {detail && <section className="blueprint-detail-view" aria-label="Blueprint description">
        <div className="blueprint-detail-hero">
          <div className="blueprint-detail-hero-main">
            <div className="blueprint-detail-title-row">
              <h2>{detail.name}</h2>
              <span className="blueprint-badge blueprint-badge--version">v{detail.version}</span>
              <span className={`blueprint-badge blueprint-badge--status blueprint-badge--${detail.status}`}>{detail.status}</span>
            </div>
            {detail.summary && <p className="blueprint-detail-summary">{detail.summary}</p>}
            {docDescription && docDescription !== (detail.summary ?? '').trim() && (
              <p className="blueprint-detail-description">{docDescription}</p>
            )}
            <div className="blueprint-detail-meta-row">
              <span className="blueprint-badge blueprint-badge--target">
                Target: {detail.target.mode === 'existing-project' ? 'Existing Project' : 'New Project'}
              </span>
              <span className="blueprint-detail-visibility">
                {detail.projection === 'use' ? 'Published content available for use.' : 'Version content visible to this session.'}
              </span>
            </div>
            {detail.tags.length > 0 && (
              <ul className="blueprint-tag-list" aria-label="Blueprint tags">
                {detail.tags.map(tag => <li key={tag} className="blueprint-tag-chip">{tag}</li>)}
              </ul>
            )}
            {detail.statusNote && <p className="blueprint-status-note">{detail.statusNote}</p>}
          </div>
          <dl className="blueprint-detail-metrics" aria-label="Blueprint structure counts">
            <div className="blueprint-metric-tile">
              <dt>Phases</dt>
              <dd>{detail.counts?.phases ?? doc?.phases?.length ?? 0}</dd>
            </div>
            <div className="blueprint-metric-tile">
              <dt>Tasks</dt>
              <dd>{detail.counts?.tasks ?? doc?.tasks?.length ?? 0}</dd>
            </div>
            <div className="blueprint-metric-tile">
              <dt>Reports</dt>
              <dd>{detail.counts?.reports ?? doc?.reports?.length ?? 0}</dd>
            </div>
            <div className="blueprint-metric-tile">
              <dt>Human Gates</dt>
              <dd>{detail.counts?.humanGates ?? doc?.humanGates?.length ?? 0}</dd>
            </div>
          </dl>
        </div>
        <div className="blueprint-actions">
          <ShareButton objectType="blueprint" objectId={detail.id} objectTitle={detail.name} size="standard" onChanged={() => { void loadDetail(); }} />
          <OpenInAccessMapLink nodeId={`blueprint:${detail.id}`} />
          {actions.includes('instantiate') && <Button onClick={() => { setError(null); setWizard(true); }}>Use Blueprint</Button>}
          <Button variant="secondary" onClick={openShowMap}>Show blueprint</Button>
          {actions.includes('edit') && <Button variant="secondary" onClick={() => navigate(`/blueprints/${encodeURIComponent(detail.id)}/versions/${detail.version}/build`)}>Open builder</Button>}
          {actions.includes('new-version') && <Button variant="secondary" disabled={busy} onClick={() => { void createNewVersion(); }}>New version</Button>}
          {actions.includes('history') && <Button variant="secondary" disabled={busy} onClick={history}>Version history</Button>}
          {actions.includes('ledger') && <Button variant="secondary" onClick={() => setShowLedger(value => !value)}>Instantiation ledger</Button>}
          {actions.includes('export') && <Button variant="secondary" disabled={busy} icon={<Download size={16} aria-hidden="true" />} onClick={download}>Export JSON</Button>}
          {showDisabledExport && (
            <Button
              variant="secondary"
              disabled
              title="Export JSON is available once this version is published"
              icon={<Download size={16} aria-hidden="true" />}
            >
              Export JSON
            </Button>
          )}
          {['submit', 'withdraw', 'reject', 'publish', 'retire'].filter(action => actions.includes(action)).map(action => <Button key={action} variant="secondary" disabled={busy} onClick={() => { setLifecycle(action); setNote(''); setError(null); }}>{LIFECYCLE_LABELS[action]}</Button>)}
          {canDeleteDetail && detail && <Button variant="danger" disabled={busy} onClick={() => setDeleteTarget({ id: detail.id, key: detail.key, name: detail.name })}>Delete Blueprint</Button>}
          {detailDeleteBlocked && <Button variant="danger" disabled ariaDescribedBy="blueprint-detail-delete-blocked">Delete Blueprint</Button>}
        </div>
        {detailDeleteBlocked && <p id="blueprint-detail-delete-blocked" className="blueprint-delete-blocked-reason">{detailDeleteBlocked}</p>}
        {waitingForReview && (
          <div className="blueprint-review-callout" role="status">
            <strong>Waiting for independent review</strong>
            <p>
              Publication requires an independent administrator. Use <strong>Share</strong> above to grant{' '}
              <code className="blueprint-code-key">Admin</code> access to another human administrator so they can publish this version.
            </p>
          </div>
        )}
        {capturedOmittedUnitInputs.length > 0 && (
          <div className="blueprint-review-callout" role="status" aria-label="Omitted non-text unit inputs">
            <strong>Non-text unit inputs left out on capture</strong>
            <p>
              Only text unit inputs become parameters on capture. Set these inputs as Fixed in the Builder before publishing:
            </p>
            <ul>
              {capturedOmittedUnitInputs.map((item, idx) => (
                <li key={`${item.taskKey}:${item.role}:${item.unitRef}:${item.key}:${idx}`}>
                  <code>{item.taskKey}</code> ({item.role} · <code>{item.unitRef}</code>): <strong>{item.label || item.key}</strong> (<code>{item.type}</code>)
                </li>
              ))}
            </ul>
          </div>
        )}
        <BlueprintOwnerPanel key={detail.id} blueprint={detail} onChanged={() => { void Promise.all([loadList(), loadDetail()]); }} />
        {lifecycle && <form className="blueprint-lifecycle" onSubmit={event => { event.preventDefault(); void transition(); }}><h3>Confirm {lifecycle} of version {detail.version}</h3>
          <p>Publication affects future instantiations. Existing Projects and Tasks are unchanged.</p><label htmlFor="blueprint-status-note">{lifecycle === 'reject' ? 'Rejection note (required)' : 'Status note (optional)'}</label><textarea id="blueprint-status-note" value={note} onChange={event => setNote(event.target.value)} />
          <div className="blueprint-actions"><Button variant="secondary" disabled={busy} onClick={() => setLifecycle(null)}>Cancel</Button><Button type="submit" disabled={busy || lifecycle === 'reject' && !note.trim()}>Confirm {lifecycle}</Button></div>
        </form>}
        <details className="blueprint-detail-card">
          <summary>Parameters and references</summary>
          <div className="blueprint-detail-card-body">
            <div className="blueprint-detail-card-section">
              <h3>Parameters</h3>
              {detail.parameters.length === 0 ? (
                <p className="blueprint-empty-note">No parameters defined.</p>
              ) : (
                <ScrollTable caption="Parameters">
                  <table className="blueprint-detail-table">
                    <thead>
                      <tr>
                        <th scope="col">Key</th>
                        <th scope="col">Label</th>
                        <th scope="col">Type</th>
                        <th scope="col">Requirement</th>
                        <th scope="col">Default</th>
                        <th scope="col">Prompt and constraints</th>
                      </tr>
                    </thead>
                    <tbody>
                      {detail.parameters.map(param => {
                        const constraintSummary = formatParameterConstraints(param.constraints);
                        return (
                          <tr key={param.key}>
                            <td><code className="blueprint-code-key">{param.key}</code></td>
                            <td>{param.label}</td>
                            <td><code className="blueprint-code-key">{param.type}</code></td>
                            <td>
                              <span className={`blueprint-pill ${param.required ? 'blueprint-pill--required' : 'blueprint-pill--optional'}`}>
                                {param.required ? 'Required' : 'Optional'}
                              </span>
                            </td>
                            <td>{param.default !== undefined && param.default !== null && param.default !== '' ? String(param.default) : '—'}</td>
                            <td>
                              <div>{param.promptText}</div>
                              {param.help && <small>{param.help}</small>}
                              {constraintSummary && <small className="blueprint-constraint-note">{constraintSummary}</small>}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </ScrollTable>
              )}
            </div>
            <div className="blueprint-detail-card-section">
              <h3>References</h3>
              {detail.references.length === 0 ? (
                <p className="blueprint-empty-note">No references required.</p>
              ) : (
                <ScrollTable caption="References">
                  <table className="blueprint-detail-table">
                    <thead>
                      <tr>
                        <th scope="col">Kind</th>
                        <th scope="col">Name</th>
                        <th scope="col">Requirement</th>
                        <th scope="col">Details</th>
                      </tr>
                    </thead>
                    <tbody>
                      {detail.references.map((ref, idx) => {
                        const kind = String(ref.kind ?? 'reference');
                        const name = String(ref.name ?? '');
                        const requirement = String(ref.requirement ?? 'required');
                        const isRequired = requirement !== 'optional';
                        const minVersion = ref.minVersion;
                        const sha = typeof ref.descriptorSha256 === 'string' ? ref.descriptorSha256 : null;
                        const usedBy = Array.isArray(ref.usedBy) ? ref.usedBy.map(String).filter(Boolean) : [];
                        const parts: string[] = [];
                        if (minVersion != null) parts.push(`min v${String(minVersion)}`);
                        if (usedBy.length > 0) parts.push(`used by: ${usedBy.join(', ')}`);
                        if (sha) parts.push(`sha256:${sha.slice(0, 12)}…`);
                        return (
                          <tr key={`${kind}:${name}:${idx}`}>
                            <td>{REFERENCE_KIND_LABELS[kind] ?? kind}</td>
                            <td><code className="blueprint-code-key">{name || '—'}</code></td>
                            <td>
                              <span className={`blueprint-pill ${isRequired ? 'blueprint-pill--required' : 'blueprint-pill--optional'}`}>
                                {isRequired ? 'Required' : 'Optional'}
                              </span>
                            </td>
                            <td>{parts.length ? parts.join(' · ') : '—'}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </ScrollTable>
              )}
            </div>
          </div>
        </details>
        <details className="blueprint-detail-card">
          <summary>Portable document</summary>
          <div className="blueprint-detail-card-body">
            <div className="blueprint-document-toolbar">
              <span>Schema <code className="blueprint-code-key">{doc?.schemaVersion ?? 'rh.blueprint/1.0'}</code></span>
              <Button
                variant="secondary"
                size="compact"
                icon={copiedDoc ? <Check size={16} aria-hidden="true" /> : <Copy size={16} aria-hidden="true" />}
                onClick={() => { void copyDocumentJson(); }}
              >
                {copiedDoc ? 'Copied JSON' : 'Copy JSON'}
              </Button>
            </div>
            {doc && (
              <>
                <div className="blueprint-detail-card-section">
                  <h3>Document overview</h3>
                  <ScrollTable caption="Document overview">
                    <table className="blueprint-detail-table">
                      <thead>
                        <tr>
                          <th scope="col">Field</th>
                          <th scope="col">Value</th>
                        </tr>
                      </thead>
                      <tbody>
                        <tr><td>Schema version</td><td><code className="blueprint-code-key">{doc.schemaVersion}</code></td></tr>
                        <tr><td>Blueprint key</td><td><code className="blueprint-code-key">{doc.blueprint.key}</code></td></tr>
                        <tr><td>Name</td><td>{doc.blueprint.name}</td></tr>
                        <tr><td>Version</td><td>v{doc.blueprint.version}</td></tr>
                        <tr><td>Provenance</td><td>{String(doc.blueprint.provenance ?? '—')}</td></tr>
                        <tr><td>Target mode</td><td>{doc.target.mode === 'existing-project' ? 'Existing Project' : 'New Project'}</td></tr>
                        <tr><td>Target project</td><td>{formatTargetProjectLabel(doc.target)}</td></tr>
                        <tr><td>Tags</td><td>{doc.blueprint.tags?.length ? doc.blueprint.tags.join(', ') : 'None'}</td></tr>
                      </tbody>
                    </table>
                  </ScrollTable>
                </div>
                {doc.phases.length > 0 && (
                  <div className="blueprint-detail-card-section">
                    <h3>Phases</h3>
                    <ScrollTable caption="Phases">
                      <table className="blueprint-detail-table">
                        <thead>
                          <tr>
                            <th scope="col">Key</th>
                            <th scope="col">Name</th>
                          </tr>
                        </thead>
                        <tbody>
                          {doc.phases.map((phase, idx) => (
                            <tr key={String(phase.key ?? idx)}>
                              <td><code className="blueprint-code-key">{String(phase.key ?? '—')}</code></td>
                              <td>{String(phase.name ?? phase.title ?? '—')}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </ScrollTable>
                  </div>
                )}
                {doc.tasks.length > 0 && (
                  <div className="blueprint-detail-card-section">
                    <h3>Tasks</h3>
                    <ScrollTable caption="Tasks">
                      <table className="blueprint-detail-table">
                        <thead>
                          <tr>
                            <th scope="col">Key</th>
                            <th scope="col">Title</th>
                            <th scope="col">Phase</th>
                            <th scope="col">Priority</th>
                          </tr>
                        </thead>
                        <tbody>
                          {doc.tasks.map((taskRow, idx) => (
                            <tr key={String(taskRow.key ?? idx)}>
                              <td><code className="blueprint-code-key">{String(taskRow.key ?? '—')}</code></td>
                              <td>{String(taskRow.title ?? '—')}</td>
                              <td>{taskRow.phaseKey ? <code className="blueprint-code-key">{String(taskRow.phaseKey)}</code> : '—'}</td>
                              <td>{String(taskRow.priority ?? 'normal')}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </ScrollTable>
                  </div>
                )}
                {doc.reports.length > 0 && (
                  <div className="blueprint-detail-card-section">
                    <h3>Reports</h3>
                    <ScrollTable caption="Reports">
                      <table className="blueprint-detail-table">
                        <thead>
                          <tr>
                            <th scope="col">Key</th>
                            <th scope="col">Title</th>
                            <th scope="col">Task</th>
                          </tr>
                        </thead>
                        <tbody>
                          {doc.reports.map((reportRow, idx) => (
                            <tr key={String(reportRow.key ?? idx)}>
                              <td><code className="blueprint-code-key">{String(reportRow.key ?? '—')}</code></td>
                              <td>{String(reportRow.title ?? '—')}</td>
                              <td>{reportRow.task ? <code className="blueprint-code-key">{String(reportRow.task)}</code> : '—'}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </ScrollTable>
                  </div>
                )}
                {doc.humanGates.length > 0 && (
                  <div className="blueprint-detail-card-section">
                    <h3>Human gates</h3>
                    <ScrollTable caption="Human gates">
                      <table className="blueprint-detail-table">
                        <thead>
                          <tr>
                            <th scope="col">Key</th>
                            <th scope="col">Question or prompt</th>
                            <th scope="col">Arms</th>
                          </tr>
                        </thead>
                        <tbody>
                          {doc.humanGates.map((gateRow, idx) => {
                            const arms = Array.isArray(gateRow.arms) ? gateRow.arms.map((arm: Record<string, unknown>) => String(arm.label ?? arm.key ?? '')).filter(Boolean) : [];
                            return (
                              <tr key={String(gateRow.key ?? idx)}>
                                <td><code className="blueprint-code-key">{String(gateRow.key ?? '—')}</code></td>
                                <td>{String(gateRow.question ?? gateRow.prompt ?? gateRow.title ?? '—')}</td>
                                <td>{arms.length ? arms.join(', ') : '—'}</td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </ScrollTable>
                  </div>
                )}
                {doc.dependencies.length > 0 && (
                  <div className="blueprint-detail-card-section">
                    <h3>Dependencies</h3>
                    <ScrollTable caption="Dependencies">
                      <table className="blueprint-detail-table">
                        <thead>
                          <tr>
                            <th scope="col">Task</th>
                            <th scope="col">Depends on</th>
                          </tr>
                        </thead>
                        <tbody>
                          {doc.dependencies.map((dep, idx) => (
                            <tr key={`${dep.task}:${dep.dependsOn}:${idx}`}>
                              <td><code className="blueprint-code-key">{dep.task}</code></td>
                              <td><code className="blueprint-code-key">{dep.dependsOn}</code></td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </ScrollTable>
                  </div>
                )}
              </>
            )}
          </div>
        </details>
        {versions && <section aria-label="Version history"><h3>Version history</h3><ul>{versions.map(version => <li key={version.version}><Button size="compact" variant="secondary" onClick={() => select(detail.id, version.version)}>Version {version.version}</Button> {version.status}{version.status_note ? ` — ${version.status_note}` : ''}{version.status_changed_at ? ` — ${formatDateTime(version.status_changed_at)}` : ''}</li>)}</ul></section>}
        {showLedger && actions.includes('ledger') && <BlueprintLedger blueprintId={detail.id} instantiationId={instantiationId} />}
        {showLedger && !actions.includes('ledger') && <p>The instantiation ledger is not available to this session.</p>}
      </section>}
    </> : <section aria-label="Blueprint registry">
      {projectId && <p>Showing Blueprints for adding work to the selected existing Project.</p>}
      <label htmlFor="blueprint-search">Find a Blueprint</label><input id="blueprint-search" type="search" value={query} onChange={event => setQuery(event.target.value)} placeholder="Name, key or tag" />
      <div className="blueprint-actions"><label>Status<select value={statusFilter} onChange={event=>setStatusFilter(event.target.value)}><option value="">All statuses</option>{['draft','review','published','retired'].map(status=><option key={status}>{status}</option>)}</select></label>
      <label>Target<select value={targetFilter} onChange={event=>setTargetFilter(event.target.value)}><option value="">All targets</option><option value="new-project">New Project</option><option value="existing-project">Existing Project</option></select></label></div>
      {loading ? <p role="status">Loading visible Blueprints…</p> : <><p>{filtered.length} visible Blueprints</p>
        {items.length > 0 && filtered.length === 0 && <p className="blueprint-no-match">{query.trim() ? `No match for "${query.trim()}".` : 'No match for these filters.'} Search looks at the name, key, summary and tags of the {items.length} visible Blueprints.</p>}
        <div className="blueprint-registry">{filtered.map(item => <BlueprintTile key={item.id} blueprint={item} principals={principals} onSelect={() => select(item.id, item.version)} onDelete={bp => setDeleteTarget({ id: bp.id, key: bp.key, name: bp.name })} />)}</div></>}
      {!loading && !items.length && !error && <p>No Blueprints are visible to this session.</p>}{error && <Button variant="secondary" onClick={loadList}>Retry discovery</Button>}
    </section>}
    {deleteTarget && <BlueprintDeleteDialog blueprint={deleteTarget} onCancel={() => setDeleteTarget(null)} onDeleted={async () => {
      const deletedName = deleteTarget.name;
      setDeleteTarget(null); setDetail(null); setVersions(null); setLifecycle(null); setShowLedger(false); setError(null);
      setNotice(`Blueprint "${deletedName}" deleted.`);
      if (chosen) { const next = new URLSearchParams(); if (projectId) next.set('project', projectId); setSearch(next); }
      await loadList();
    }} />}
  </div>;
}
