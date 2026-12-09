import { StepUpDialog } from '../access/StepUpDialog';
import { useStepUpRetry } from '../access/useStepUpRetry';
import { sendWithStepUpRetry } from '../../utils/stepUpChallenge';
import { authenticatedFetch } from '../../utils/auth';
import { useEffect, useId, useRef, useState } from 'react';
import { Button } from '../Button';
import { IdentityPicker } from '../principals/IdentityPicker';
import { WarrantPicker } from '../pickers/ObjectPickers';
import type { BlueprintAgentQuota, BlueprintSetupPlan, BlueprintSetupResult, BlueprintSetupTaskMisfit } from '../../types/blueprint';
import { BLUEPRINT_API_BASE, blueprintAnswer, blueprintError, blueprintJson, blueprintRequest, BlueprintRequestError } from './api';
import { BlueprintData } from './BlueprintPlan';

type Attempt = { key: string; body: string; stepUpToken?: string; createWarrant?: { holderPrincipalId: string } };
/** F7-QUOTA S3: the limits a new workflow Warrant may set for its Agents. */
export const SETUP_AGENT_QUOTAS = [
  { key: 'request_pending', label: 'Open requests per Agent' },
  { key: 'request_daily', label: 'Requests per Agent per 24 hours' },
  { key: 'run_daily', label: 'Agent runs per 24 hours' },
] as const;
type QuotaKey = typeof SETUP_AGENT_QUOTAS[number]['key'];
const wholeOrNull = (raw: string): number | null => (raw.trim() === '' ? null : Number(raw));
/** Assignment is a separately confirmed act. Never derive authority from the
 * staged profile, or send an activation field with this request. */
export function BlueprintSetup({ instantiationId }: { instantiationId: string }) {
  const inputId = useId();
  const [warrantId, setWarrantId] = useState('');
  const [mode,setMode]=useState('existing');
  const [holder,setHolder]=useState('');const [profile,setProfile]=useState('');const [expiresAt,setExpiresAt]=useState('');
  const [profiles,setProfiles]=useState<Array<{id:string;name:string}>>([]);
  const [holders,setHolders]=useState<Array<{id:string;handle:string;kind:string}>>([]);
  const [maxConcurrent,setMaxConcurrent]=useState('');const [maxTotal,setMaxTotal]=useState('');
  const [quota,setQuota]=useState<Record<QuotaKey,string>>({request_pending:'',request_daily:'',run_daily:''});
  const [stepUp,setStepUp]=useState(false);
  const { askForToken, retryDialog } = useStepUpRetry();
  useEffect(()=>{if(mode!=='new')return;let live=true;
    blueprintRequest<{profiles:typeof profiles}>('/access-profiles').then(data=>{if(live)setProfiles(data.profiles || []);}).catch(()=>{});
    blueprintRequest<{principals:typeof holders}>('/principals').then(data=>{if(live)setHolders((data.principals || []).filter(row=>row.kind==='service'));}).catch(()=>{});
    return()=>{live=false;};
  },[mode]);
  const [plan, setPlan] = useState<BlueprintSetupPlan | null>(null);
  const [attempt, setAttempt] = useState<Attempt | null>(null);
  const [result, setResult] = useState<BlueprintSetupResult | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<BlueprintRequestError | null>(null);
  const generation = useRef(0); const inFlight = useRef(false);
  const errorRef = useRef<HTMLDivElement>(null); const planRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => () => { generation.current++; }, []);
  useEffect(() => { if (error) errorRef.current?.focus(); }, [error]);
  useEffect(() => { if (plan) planRef.current?.focus(); }, [plan]);
  const path = `/instantiations/${encodeURIComponent(instantiationId)}/setup`;
  /** The new Warrant as the person entered it; the caps and limits are sent only when given (the server checks them). */
  const newWarrant = () => {
    const agentQuota: BlueprintAgentQuota = {};
    for (const { key } of SETUP_AGENT_QUOTAS) { const value = wholeOrNull(quota[key]); if (value !== null) agentQuota[key] = value; }
    const concurrent = wholeOrNull(maxConcurrent); const total = wholeOrNull(maxTotal);
    return { holderPrincipalId: holder, ceilingProfileId: profile, expiresAt: new Date(expiresAt+'Z').toISOString(),
      ...(concurrent !== null ? { maxConcurrent: concurrent } : {}), ...(total !== null ? { maxTotal: total } : {}),
      ...(Object.keys(agentQuota).length > 0 ? { agentQuota } : {}) };
  };
  /** C4: the Blueprint's suggestion fills the limits; the person previews again before anything is created. */
  const applySuggestion = (suggestion: BlueprintAgentQuota) => {
    setQuota(current => ({ ...current, ...Object.fromEntries(SETUP_AGENT_QUOTAS.filter(({ key }) => suggestion[key] !== undefined).map(({ key }) => [key, String(suggestion[key])])) }));
    setPlan(null); setAttempt(null); setError(null);
  };
  const preview = async () => {
    if (inFlight.current) return;
    inFlight.current = true; const current = ++generation.current;
    setPending(true); setError(null); setPlan(null); setAttempt(null);
    try {
      const next = await blueprintRequest<{ plan: BlueprintSetupPlan }>(`${path}/preview`, blueprintJson(mode==='existing' ? { warrantId: warrantId.trim() } : {createWarrant:newWarrant()}));
      if (current === generation.current) setPlan(next.plan);
    } catch (failure) { if (current === generation.current) setError(blueprintError(failure)); }
    finally { inFlight.current = false; if (current === generation.current) setPending(false); }
  };
  const apply = async (confirmed: Attempt) => {
    if (inFlight.current) return;
    inFlight.current = true; const current = ++generation.current; setPending(true); setError(null);
    try {
      let next: BlueprintSetupResult;
      if (confirmed.stepUpToken && confirmed.createWarrant) {
        // Card 72b8fb97 (SU-33): a new Warrant's token that no longer counts
        // is answered with the step-up challenge for (warrant.create,
        // holder); nothing was committed, so the person confirms once more
        // and the SAME setup (same key, same body, the new token) is sent ONE
        // more time. The attempt kept for "Retry same setup" carries it.
        const send = (token: string) => {
          const body = token === confirmed.stepUpToken ? confirmed.body
            : JSON.stringify({ ...JSON.parse(confirmed.body), stepUpToken: token });
          if (token !== confirmed.stepUpToken) setAttempt({ ...confirmed, body, stepUpToken: token });
          return authenticatedFetch(`${BLUEPRINT_API_BASE}${path}`, {
            method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': confirmed.key }, body,
          });
        };
        let sent;
        try {
          sent = await sendWithStepUpRetry(send, confirmed.stepUpToken,
            { action: 'warrant.create', targetId: confirmed.createWarrant.holderPrincipalId }, askForToken);
        } catch { throw new BlueprintRequestError('The connection ended before a response was received. Retry the same request.', 'CONNECTION_UNCERTAIN', undefined, true); }
        next = blueprintAnswer<BlueprintSetupResult>(sent.response, sent.body);
      } else {
        next = await blueprintRequest<BlueprintSetupResult>(path, {
          method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': confirmed.key }, body: confirmed.body,
        });
      }
      if (current === generation.current) setResult(next);
    } catch (failure) { if (current === generation.current) setError(blueprintError(failure)); }
    finally { inFlight.current = false; if (current === generation.current) setPending(false); }
  };
  const confirm = (stepUpToken?: string) => {
    if (!plan || attempt || inFlight.current) return;
    try {
      const key = typeof crypto.randomUUID === 'function' ? crypto.randomUUID()
        : Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
      const next = { key, body: JSON.stringify({ ...(plan.createWarrant ? {createWarrant:{holderPrincipalId:plan.createWarrant.holderPrincipalId,ceilingProfileId:plan.createWarrant.ceilingProfileId,expiresAt:plan.createWarrant.expiresAt,
        ...(plan.createWarrant.maxConcurrent !== undefined ? {maxConcurrent:plan.createWarrant.maxConcurrent} : {}),
        ...(plan.createWarrant.maxTotal !== undefined ? {maxTotal:plan.createWarrant.maxTotal} : {}),
        ...(plan.createWarrant.agentQuota !== undefined ? {agentQuota:plan.createWarrant.agentQuota} : {})},stepUpToken} : {warrantId:plan.warrantId}),
        tasks: plan.tasks.map(task => ({ id: task.id, revision: task.revision })), confirmationHash: plan.confirmationHash }),
        ...(plan.createWarrant && stepUpToken ? { stepUpToken, createWarrant: { holderPrincipalId: plan.createWarrant.holderPrincipalId } } : {}) };
      setAttempt(next); void apply(next);
    } catch { setError(new BlueprintRequestError('A safe retry identifier could not be created.', 'CONFIRMATION_UNAVAILABLE')); }
  };
  const edit = () => { setPlan(null); setAttempt(null); setError(null); };
    const setupTaskMisfits = Array.isArray(error?.details?.taskMisfits)
      ? (error.details.taskMisfits as BlueprintSetupTaskMisfit[])
      : [];
    const approvalRequiredFixedKeys = Array.isArray(error?.details?.fixedKeys) ? (error.details.fixedKeys as string[]) : [];
    const approvalRequiredParamKeys = Array.isArray(error?.details?.parameterKeys) ? (error.details.parameterKeys as string[]) : [];
    return <section className="blueprint-setup" aria-label="Workflow execution setup">
    <h3>Set up workflow</h3>
    <p>The workflow already exists. Assign its displayed Tasks using an existing Warrant, or confirm a new Warrant and its exact access profile assignments. Setup keeps every Task parked and does not enroll later Tasks.</p>
    {error && <div ref={errorRef} className="blueprint-error" role="alert" tabIndex={-1}>
      <strong>{error.code}</strong>: {error.message}{error.field && <p>Field: {error.field}</p>}
      {setupTaskMisfits.length > 0 && <ul aria-label="Setup descriptor misfits">{setupTaskMisfits.map(tm => <li key={tm.taskId}><strong>{tm.title || tm.localKey || tm.taskId}</strong>: {tm.misfits.map(m => `${m.role}${m.key ? ` (${m.key})` : ''}: ${m.message}`).join('; ')}</li>)}</ul>}
      {(approvalRequiredFixedKeys.length > 0 || approvalRequiredParamKeys.length > 0) && <p>Fixed inputs: {approvalRequiredFixedKeys.join(', ') || 'none'}; parameter inputs requiring approval: {approvalRequiredParamKeys.join(', ') || 'none'}.</p>}
    </div>}
    {result ? <><p role="status">Execution was assigned. No Tasks were armed.</p><BlueprintData value={result} /></> : <>
      {!plan && !attempt && <form onSubmit={event => { event.preventDefault(); void preview(); }}>
        <label>Workflow authority<select value={mode} disabled={pending} onChange={event=>setMode(event.target.value)}><option value="existing">Use an existing Warrant</option><option value="new">Create a Warrant for this workflow</option></select></label>
        {mode==='existing' ? <><label htmlFor={inputId}>Existing Warrant</label>
        <WarrantPicker id={inputId} value={warrantId} required disabled={pending} onChange={next => { setWarrantId(next); setError(null); }} />
        <p>Choose an existing Warrant that covers these Tasks. The server checks its current authority when you confirm.</p>
        </> : <>
          <label>Workflow Connector or service Account<IdentityPicker required value={holder} onChange={setHolder} leadingOptions={[{ value: '', label: 'Choose a holder' }]} candidates={holders.map(row => ({ ...row, status: 'active' }))} labelFor={row => row.handle} /></label>
          <label>Published access profile<select required value={profile} onChange={event=>setProfile(event.target.value)}><option value="">Choose a profile</option>{profiles.map(row=><option key={row.id} value={row.id}>{row.name}</option>)}</select></label>
          <label>Warrant expiry (UTC)<input type="datetime-local" required value={expiresAt} onChange={event=>setExpiresAt(event.target.value)} /></label>
          <fieldset><legend>Agents under this Warrant (optional)</legend>
            <label>Most Agents at once<input type="number" min={1} step={1} inputMode="numeric" value={maxConcurrent} onChange={event=>setMaxConcurrent(event.target.value)} /></label>
            <label>Most Agents in total<input type="number" min={1} step={1} inputMode="numeric" value={maxTotal} onChange={event=>setMaxTotal(event.target.value)} /></label>
            {SETUP_AGENT_QUOTAS.map(({ key, label }) => <label key={key}>{label}<input type="number" min={0} step={1} inputMode="numeric" value={quota[key]} onChange={event=>{const value=event.target.value;setQuota(current=>({...current,[key]:value}));}} /></label>)}
            <p>Empty means the deployment default. Setting an Agent limit above the default needs an administrator.</p>
          </fieldset>
          <p>The preview checks that you hold every permission this profile delegates.</p>
        </>}
        <Button type="submit" disabled={pending || (mode==='existing' ? !warrantId.trim() : !holder || !profile || !expiresAt)}>{pending ? 'Preparing setup…' : 'Preview execution setup'}</Button>
      </form>}
      {plan && <><h4 ref={planRef} tabIndex={-1}>Confirm this exact Task set</h4>
        {plan.createWarrant ? <><h4>New Warrant</h4><BlueprintData value={plan.createWarrant} />
          {plan.quotaSuggestion && Object.keys(plan.quotaSuggestion).length > 0 && <div>
            <p>This Blueprint suggests Agent limits: {SETUP_AGENT_QUOTAS.filter(({ key }) => plan.quotaSuggestion?.[key] !== undefined).map(({ key, label }) => `${label} ${plan.quotaSuggestion?.[key]}`).join('; ')}. They are not applied unless you use them.</p>
            {!attempt && <Button variant="secondary" onClick={() => applySuggestion(plan.quotaSuggestion ?? {})} disabled={pending}>Use the suggested limits</Button>}
          </div>}
          <h4>Access to be assigned</h4><BlueprintData value={plan.grants} /></> : <p>Warrant: {plan.warrantId}</p>}<p>{plan.tasks.length} Tasks. Service profiles and options below are the staged defaults visible to this session.</p>
        <BlueprintData value={plan.tasks} />
        {!attempt && <div className="blueprint-actions"><Button variant="secondary" onClick={edit} disabled={pending}>Change Warrant</Button><Button onClick={()=>plan.requiresStepUp ? setStepUp(true) : confirm()} disabled={pending}>Confirm execution setup</Button></div>}
      </>}
      {attempt && <><p role="status">{pending ? 'Assigning the confirmed Task set…' : 'No successful setup receipt has been received.'}</p>
        {error?.uncertain && <p>Setup may have committed. Retry this exact request to recover its receipt before making another setup plan.</p>}
        <div className="blueprint-actions"><Button onClick={() => void apply(attempt)} disabled={pending}>Retry same setup</Button>
          {!pending && error && !error.uncertain && <Button variant="secondary" onClick={edit}>Preview setup again</Button>}</div>
      </>}
    </>}
    {stepUp && plan?.createWarrant && <StepUpDialog action="warrant.create" targetId={plan.createWarrant.holderPrincipalId}
      description="Confirm the displayed workflow Warrant and access assignments." onCancel={()=>setStepUp(false)}
      onToken={token=>{setStepUp(false);confirm(token);}} />}
    {retryDialog}
  </section>;
}
