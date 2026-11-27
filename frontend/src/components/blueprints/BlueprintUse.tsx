import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Button } from '../Button';
import { TaskForm } from '../tasks/TaskForm';
import type { BlueprintDetail, BlueprintPreview, BlueprintRequest, BlueprintResult, BlueprintValue } from '../../types/blueprint';
import { blueprintError, blueprintJson, blueprintRequest, BlueprintRequestError } from './api';
import { BlueprintMap } from './BlueprintMap';
import { BlueprintData, BlueprintPlan, BlueprintReferences } from './BlueprintPlan';
import { BlueprintParameters, BlueprintReferenceInput } from './BlueprintParameters';
import { BlueprintSetup } from './BlueprintSetup';
import { getTaskGateArmOwnership } from './blueprintToMapGraph';
import {
  buildUseGateDetails,
  buildUseOverlayData,
  buildUsePhaseOptions,
  buildUseTaskFormValue,
  computeHighlightedNodeKeys,
  computeMustFillNodeCounts,
} from './blueprintUseModel';
import { parameterError } from './parameterValidation';
import { projectPath } from '../../utils/projectRoutes';
import '../../pages/TaskDetailPage.css';
import './BlueprintUse.css';

type Attempt = { key: string; body: string };
const previewAllowsCreation = (preview: BlueprintPreview | null) => !!preview && !preview.targetArchived
  && Array.isArray(preview.plan.refusals) && preview.plan.refusals.length === 0
  && preview.plan.authority.every(row => row.allowed)
  && preview.plan.references.every(reference => reference.outcome === 'resolved');
export function BlueprintUse({ blueprint, projectId, onClose }: { blueprint: BlueprintDetail; projectId?: string; onClose: () => void }) {
  const projectParameter = typeof blueprint.document.target.project === 'string' ? /^\{\{([a-z][a-z0-9_]*)\}\}$/.exec(blueprint.document.target.project)?.[1] : undefined;
  const [values, setValues] = useState<Record<string, BlueprintValue>>(() => {
    const initial: Record<string, BlueprintValue> = {};
    for (const parameter of blueprint.parameters) if (parameter.default !== undefined && parameter.default !== null) initial[parameter.key] = parameter.default;
    if (projectId && projectParameter) initial[projectParameter] = projectId;
    return initial;
  });
  const [targetMode,setTargetMode]=useState<'new-project'|'existing-project'>(projectId && blueprint.document.target.allowExisting===true ? 'existing-project' : blueprint.target.mode);
  const [targetProject,setTargetProject]=useState(projectId || '');
  const nonTargetFields=JSON.stringify({tasks:blueprint.document.tasks,phases:blueprint.document.phases,humanGates:blueprint.document.humanGates,reports:blueprint.document.reports});
  const newProjectFields=JSON.stringify(blueprint.document.target.project);
  const parameters=blueprint.parameters.filter(parameter=>!(targetMode==='existing-project' && blueprint.document.target.allowExisting
    && newProjectFields.includes('{{'+parameter.key+'}}') && !nonTargetFields.includes('{{'+parameter.key+'}}')));

  const [step, setStep] = useState(3); const [showSetup, setShowSetup] = useState(false); const [pending, setPending] = useState(false); const [showErrors, setShowErrors] = useState(false);
  const [preview, setPreview] = useState<BlueprintPreview | null>(null); const [previewBody, setPreviewBody] = useState<string | null>(null);
  const [attempt, setAttempt] = useState<Attempt | null>(null); const [result, setResult] = useState<BlueprintResult | null>(null);
  const [error, setError] = useState<BlueprintRequestError | null>(null); const errorRef = useRef<HTMLDivElement>(null);
  const [focusedParamKey, setFocusedParamKey] = useState<string | null>(null);
  const [selectedNodeKey, setSelectedNodeKey] = useState<string | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null); const generation = useRef(0); const inFlight = useRef(false);
  useEffect(() => { headingRef.current?.focus(); }, [step]);
  useEffect(() => { if (error) errorRef.current?.focus(); }, [error]);
  useEffect(() => () => { generation.current++; }, []);
  const selectedProject = projectParameter && typeof values[projectParameter] === 'string' ? String(values[projectParameter]) : targetProject;
  const edit = () => { generation.current++; setStep(3); setPreview(null); setPreviewBody(null); setAttempt(null); setError(null); setPending(false); };
  const change = (key: string, value: BlueprintValue) => {
    edit(); setValues(current => { const next = { ...current }; if (value === '') delete next[key]; else next[key] = value; return next; });
  };
  const getPreview = async () => {
    setShowErrors(true); setError(null);
    const invalid = parameters.find(parameter => parameterError(parameter, values[parameter.key]));
    if (invalid) { document.getElementById(`blueprint-parameter-${invalid.key}`)?.focus(); return; }
    if (targetMode === 'existing-project' && !selectedProject) {
      setError(new BlueprintRequestError('Choose an existing Project.', 'PROJECT_REQUIRED')); return;
    }
    const request: BlueprintRequest = { target: { mode: targetMode, ...(targetMode === 'existing-project' ? { project: selectedProject } : {}) }, parameterValues: { ...values } };
    const body = JSON.stringify(request); const current = ++generation.current; setPending(true); setAttempt(null); setPreview(null); setPreviewBody(null);
    try {
      const next = await blueprintRequest<BlueprintPreview>(`/blueprints/${encodeURIComponent(blueprint.id)}/instantiations/preview`, { ...blueprintJson(request), body });
      if (current !== generation.current) return;
      setPreview(next); setPreviewBody(body); setStep(4);
    } catch (failure) { if (current === generation.current) setError(blueprintError(failure)); }
    finally { if (current === generation.current) setPending(false); }
  };
  const instantiate = async (confirmed: Attempt) => {
    if (inFlight.current) return;
    inFlight.current = true; setPending(true); setError(null); setStep(6);
    try {
      const next = await blueprintRequest<BlueprintResult>(`/blueprints/${encodeURIComponent(blueprint.id)}/instantiations`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': confirmed.key }, body: confirmed.body,
      });
      setResult(next); setStep(7);
    } catch (failure) { setError(blueprintError(failure)); }
    finally { inFlight.current = false; setPending(false); }
  };
  const confirm = () => {
    if (!previewBody || !preview || inFlight.current || !previewAllowsCreation(preview)) return;
    // This is the sole key creation site: an explicit confirmation, after preview.
    try {
      const key = typeof crypto.randomUUID === 'function' ? crypto.randomUUID()
        : Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
      const confirmed = { key, body: previewBody }; setAttempt(confirmed); void instantiate(confirmed);
    } catch { setError(new BlueprintRequestError('A safe retry identifier could not be created. Please try again in a supported browser.', 'CONFIRMATION_UNAVAILABLE')); }
  };

  const activePreview = step === 4 ? preview : null;
  const mustFillCounts = useMemo(
    () => computeMustFillNodeCounts(blueprint.document, parameters, values),
    [blueprint.document, parameters, values],
  );
  const highlightedNodeKeys = useMemo(
    () => computeHighlightedNodeKeys(blueprint.document, focusedParamKey),
    [blueprint.document, focusedParamKey],
  );
  const { resolvedOverlays, resolvedTitles } = useMemo(
    () => buildUseOverlayData(activePreview),
    [activePreview],
  );
  const blueprintPhaseOptions = useMemo(
    () => buildUsePhaseOptions(blueprint.document, activePreview),
    [blueprint.document, activePreview],
  );
  const selectedTaskValue = useMemo(
    () => (selectedNodeKey ? buildUseTaskFormValue(selectedNodeKey, blueprint.document, activePreview) : null),
    [selectedNodeKey, blueprint.document, activePreview],
  );
  const selectedTaskLockedFields = useMemo<Record<string, string | boolean>>(() => {
    const locked: Record<string, string | boolean> = {};
    if (!selectedNodeKey) return locked;
    const ownership = getTaskGateArmOwnership(blueprint.document, selectedNodeKey);
    if (ownership.controllingGate) {
      locked['roles.shepherd'] = `Shepherd: controlled by gate ${ownership.controllingGate.key} decider`;
    }
    return locked;
  }, [blueprint.document, selectedNodeKey]);
  const selectedGateDetails = useMemo(
    () => (selectedNodeKey ? buildUseGateDetails(selectedNodeKey, blueprint.document, activePreview) : null),
    [selectedNodeKey, blueprint.document, activePreview],
  );

  const canInstantiate = previewAllowsCreation(preview);
  return <section className="blueprint-wizard" aria-label="Instantiate Blueprint">
    <h2 ref={headingRef} tabIndex={-1}>Use Blueprint — {blueprint.name}</h2>
    {error && <div ref={errorRef} role="alert" tabIndex={-1} className="blueprint-error"><strong>{error.code}</strong>: {error.message}{error.field && <p>Field: {error.field}</p>}</div>}
    {!attempt && !result && <form onSubmit={event => { event.preventDefault(); void getPreview(); }} noValidate>
      <p>{targetMode === 'existing-project' ? 'Add ordinary work to the selected existing Project.' : 'Create a Project and its ordinary work from this Blueprint.'}</p>
      {blueprint.document.target.allowExisting === true && <label>Target Project<select value={targetMode} onChange={event=>{edit();setTargetMode(event.target.value as 'new-project'|'existing-project');}}><option value="new-project">Create a new Project</option><option value="existing-project">Use an existing Project</option></select></label>}
      {targetMode==='existing-project' && !projectParameter && <label>Existing Project<BlueprintReferenceInput parameter={{key:'target_project',label:'Project',promptText:'Project',type:'project-ref',required:true}} id="blueprint-target-project" value={targetProject} onChange={value=>{edit();setTargetProject(value);}} /></label>}
      <BlueprintParameters
        parameters={parameters}
        values={values}
        onChange={change}
        projectId={selectedProject}
        showErrors={showErrors}
        serverField={error?.field}
        onFocusParameter={key => setFocusedParamKey(key)}
        onBlurParameter={() => setFocusedParamKey(null)}
      />
      <div className="blueprint-actions"><Button variant="secondary" onClick={onClose} disabled={pending}>Back to description</Button><Button type="submit" disabled={pending}>{pending ? 'Preparing preview…' : 'Preview plan'}</Button></div>
    </form>}
    {!attempt && !result && <div className="blueprint-use-workspace">
      <div className="blueprint-use-map-header">
        <h3>Workflow map</h3>
        <p className="blueprint-use-map-hint">
          {activePreview
            ? 'Resolved roles and gate dispositions are overlaid from your preview. Select any tile for read-only details.'
            : 'Focus a parameter to highlight affected tiles. Select any tile to inspect its Blueprint defaults.'}
        </p>
      </div>
      <BlueprintMap
        document={blueprint.document}
        selectedKey={selectedNodeKey}
        readOnly={true}
        highlightedNodeKeys={highlightedNodeKeys}
        mustFillCounts={mustFillCounts}
        resolvedOverlays={activePreview ? resolvedOverlays : undefined}
        resolvedTitles={activePreview ? resolvedTitles : undefined}
        onSelectNode={key => setSelectedNodeKey(current => (current === key ? null : key))}
      />
      {selectedNodeKey && selectedTaskValue && (
        <aside className="blueprint-use-inspector" aria-label={`Task inspector: ${selectedNodeKey}`}>
          <div className="blueprint-use-inspector-head">
            <div className="blueprint-use-inspector-title">
              <h3>{selectedTaskValue.title || selectedNodeKey}</h3>
              <p className="blueprint-use-inspector-status">
                {activePreview ? 'Resolved plan preview (read-only)' : 'Blueprint document defaults (read-only)'}
              </p>
            </div>
            <Button variant="secondary" size="compact" onClick={() => setSelectedNodeKey(null)}>
              Close inspector
            </Button>
          </div>
          <TaskForm
            value={selectedTaskValue}
            onChange={() => {}}
            mode="blueprint"
            readOnly={true}
            options={{ phases: blueprintPhaseOptions }}
            lockedFields={selectedTaskLockedFields}
          />
          {selectedTaskValue.executionProfile?.options && Object.keys(selectedTaskValue.executionProfile.options).length > 0 && (
            <details>
              <summary>Execution options</summary>
              <BlueprintData value={selectedTaskValue.executionProfile} />
            </details>
          )}
        </aside>
      )}
      {selectedNodeKey && selectedGateDetails && (
        <aside className="blueprint-use-inspector" aria-label={`Gate inspector: ${selectedGateDetails.key}`}>
          <div className="blueprint-use-inspector-head">
            <div className="blueprint-use-inspector-title">
              <h3>{selectedGateDetails.title}</h3>
              <p className="blueprint-use-inspector-status">
                {activePreview ? 'Resolved human gate disposition (read-only)' : 'Blueprint human gate (read-only)'}
              </p>
            </div>
            <Button variant="secondary" size="compact" onClick={() => setSelectedNodeKey(null)}>
              Close inspector
            </Button>
          </div>
          <dl className="blueprint-data">
            <div><dt>Key</dt><dd>{selectedGateDetails.key}</dd></div>
            <div><dt>Decider</dt><dd>{selectedGateDetails.decider}</dd></div>
            <div><dt>Phase</dt><dd>{selectedGateDetails.phase || 'No phase'}</dd></div>
            <div><dt>Decision prompt</dt><dd>{selectedGateDetails.decisionPrompt || 'None'}</dd></div>
            {activePreview && (
              <>
                <div><dt>Status</dt><dd>{selectedGateDetails.allParked ? 'All tasks parked' : 'Pending'}</dd></div>
                <div><dt>Disposition</dt><dd>{selectedGateDetails.disposition || 'None'}</dd></div>
              </>
            )}
            <div>
              <dt>Arms</dt>
              <dd>
                {selectedGateDetails.arms.length ? (
                  <ul className="blueprint-use-gate-arms">
                    {selectedGateDetails.arms.map(arm => (
                      <li key={arm.key}>
                        <strong>{arm.label}</strong> ({arm.key}): {arm.tasks.length ? arm.tasks.join(', ') : 'No tasks'}
                      </li>
                    ))}
                  </ul>
                ) : 'None'}
              </dd>
            </div>
          </dl>
        </aside>
      )}
    </div>}
    {!!blueprint.references.length && !result && <details><summary>Collect references</summary><p>These functions must be available to your account before Create becomes available.</p><ul>{blueprint.references.map((reference,index)=><li key={index}>{String(reference.name)} ({String(reference.kind)})</li>)}</ul></details>}
    {step === 4 && preview && <><p>Published version {preview.blueprint.version}</p><BlueprintPlan plan={preview.plan} targetArchived={preview.targetArchived} />
      {!canInstantiate && <p className="blueprint-error">This preview cannot be instantiated with the current authority, references or plan state. The diagnostics above explain what is needed.</p>}
      <div className="blueprint-actions"><Button variant="secondary" onClick={edit}>Edit answers</Button><Button onClick={confirm} disabled={pending || !canInstantiate}>Create</Button></div>
    </>}
    {step === 6 && <><p role="status">{pending ? 'Creating the confirmed work…' : 'The creation request has not produced a successful receipt.'}</p>
      {error?.uncertain && <p>The request may already have committed. Retry with the same confirmation before changing the plan; a retry returns the original result.</p>}
      <div className="blueprint-actions"><Button onClick={() => attempt && void instantiate(attempt)} disabled={pending || !attempt}>Retry same request</Button>
        {!error?.uncertain && <Button variant="secondary" onClick={edit} disabled={pending}>Edit answers and preview again</Button>}</div>
    </>}
    {step === 7 && result && <><p role="status">The work was created. All tasks remain parked.</p>
      <p>Project: <Link to={projectPath(result.projectId)}>{result.projectId}</Link></p>
      <p>Instantiation: <Link to={`/blueprints?blueprint=${encodeURIComponent(result.blueprint.key)}&instantiation=${encodeURIComponent(result.instantiationId)}`}>{result.instantiationId}</Link></p>
      <h3>Created objects</h3><BlueprintData value={{ phases: result.phases, tasks: result.tasks, reports: result.reports }} />
      <h3>Warnings</h3>{result.warnings.length ? <BlueprintReferences references={result.warnings} /> : <p>No reference warnings.</p>}
      <p>Human gate arms remain parked until an authorized caller acts. Unchosen arms remain parked; no work was armed automatically.</p>
      {result.executionSetup?.required && <>{!showSetup && <Button onClick={() => setShowSetup(true)}>Set up workflow now</Button>}{showSetup && <BlueprintSetup key={result.instantiationId} instantiationId={result.instantiationId} />}</>}
      <Button variant="secondary" onClick={onClose}>Back to Blueprint</Button>
    </>}
  </section>;
}