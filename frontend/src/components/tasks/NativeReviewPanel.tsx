import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { authenticatedFetch } from '../../utils/auth';
import { useVisibleRefetchInterval } from '../../utils/visibilityPolling';
import { Button } from '../Button';
import { MarkdownHtml } from '../markdown/MarkdownHtml';
import { renderTaskMarkdown } from './renderTaskMarkdown';
import type { ReviewEvidenceReportSummary, ReviewHistoryEntry } from '../../types/task';
import './NativeReviewPanel.css';

const API=import.meta.env.VITE_API_BASE_URL || '/api';
export interface NativeReview {
  id:string; state:string; serviceId:string; verifierPrincipalId:string; createdAt?:string|null; finishedAt?:string|null;
  reviewScope?:{kind:string;includesTaskCriteria:boolean};
  verdict?:{reportId?:string;result?:{status:string}}|null;
  session:{state:string;sessionRef?:string;connectorId?:string;sourceProduct?:string};
}
async function read(path:string, body?:unknown) {
  const response=await authenticatedFetch(`${API}${path}`,body===undefined?undefined:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  const data=await response.json();
  if(!response.ok) throw new Error(data.error || 'Native review unavailable');
  return data;
}
export function nativeSessionPath(session:NativeReview['session']):string|null {
  if(session.state!=='available' || !session.sessionRef || !session.connectorId || !session.sourceProduct) return null;
  return '/sessions?'+new URLSearchParams({sessionRef:session.sessionRef,connectorId:session.connectorId,sourceProduct:session.sourceProduct}).toString();
}
export function useNativeReviews(taskId:string) {
  // Paused while the tab is hidden (see `visibilityPolling`).
  const refetchInterval=useVisibleRefetchInterval(15000);
  return useQuery({queryKey:['native-reviews',taskId],queryFn:async()=>(await read(`/tasks/${taskId}/native-reviews`)).result as NativeReview[],refetchInterval,refetchIntervalInBackground:false});
}

export function latestTaskReviewDecision(legacy:ReviewHistoryEntry[]|undefined, native:NativeReview[]|undefined):string {
  const decisions=[
    ...(legacy || []).map(item=>({at:Date.parse(item.completedAt || item.createdAt), label:item.decision, id:item.id})),
    ...(native || []).filter(item=>item.state==='passed' || item.state==='rejected').map(item=>({
      at:Date.parse(item.finishedAt || ''),
      label:item.state==='passed'?'pass (native verification)':'reject (native verification)',
      id:item.id,
    })),
  ];
  if (!decisions.length) return 'None';
  // A missing timestamp must not hide a known result or be guessed older.
  if (decisions.some(item=>!Number.isFinite(item.at))) return 'Unavailable; decision time missing';
  decisions.sort((a,b)=>b.at-a.at || b.id.localeCompare(a.id));
  return decisions[0].label;
}

export function latestReviewHistoryEntry(legacy: ReviewHistoryEntry[] | undefined): ReviewHistoryEntry | null {
  if (!legacy?.length) return null;
  const indexed = legacy.map((entry, idx) => ({
    entry,
    idx,
    at: Date.parse(entry.completedAt || entry.createdAt || ''),
  }));
  indexed.sort((a, b) => {
    const aValid = Number.isFinite(a.at);
    const bValid = Number.isFinite(b.at);
    if (aValid && bValid && a.at !== b.at) return b.at - a.at;
    return b.idx - a.idx;
  });
  return indexed[0].entry;
}

/**
 * Formats extracted signal strings as inline Markdown without outer list wrappers
 * so bold and code spans render cleanly inside bordered signal rows.
 */
function formatSignalMarkdown(signal: string): string {
  return signal
    .trim()
    .replace(/^\s*[-*+]\s+/, '')
    .replace(/^\s*(\d+)\.\s+/, '$1\\. ');
}

/**
 * Records that `supersedingReportId` supersedes the older failing Report
 * through the one supported link: a Task Reference of kind `report` carrying
 * `metadata.supersedesReportId` (the same route and authority as the CLI, MCP
 * and REST planes). The server refuses the link by name unless both Reports
 * are live, the older one is linked to this Task and the newer one was created
 * after it; the automated Verifier never infers supersession from wording.
 */
export async function recordReportSupersession(taskId: string, supersededReportId: string, supersedingReportId: string, label: string): Promise<void> {
  const response = await authenticatedFetch(`${API}/tasks/${taskId}/references`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() },
    body: JSON.stringify({ kind: 'report', targetId: supersedingReportId, label, metadata: { supersedesReportId: supersededReportId } }),
  });
  let data: { error?: string; code?: string } = {};
  try { data = await response.json(); } catch { data = {}; }
  if (!response.ok) throw new Error(data.error || data.code || 'The supersession link was not recorded');
}

/**
 * Owner ruling E762: recording a supersession link is a verify act (the Task's
 * Verifier or the account owner/Main, never an implementer). The control is
 * offered only when the server's caller-scoped `supersessionLinkAccess` says
 * this viewer holds the act; the write repeats the check either way.
 */
export function supersessionControlTaskId(task: { id: string; supersessionLinkAccess?: { allowed: boolean } | null }): string | undefined {
  return task.supersessionLinkAccess?.allowed === true ? task.id : undefined;
}

function MarkSupersededControl({ taskId, report, candidates }: {
  taskId: string;
  report: { id: string; title?: string | null };
  candidates: Array<{ id: string; title?: string | null }>;
}) {
  const [choice, setChoice] = useState(candidates[0]?.id ?? '');
  const [state, setState] = useState<'idle' | 'busy' | 'done'>('idle');
  const [error, setError] = useState('');
  if (candidates.length === 0) return null;
  const selectId = `supersede-${report.id}`;
  async function submit() {
    if (!choice) return;
    setState('busy'); setError('');
    try {
      const superseding = candidates.find(candidate => candidate.id === choice);
      await recordReportSupersession(taskId, report.id, choice, `Supersedes ${report.title || report.id}: ${superseding?.title || choice}`);
      setState('done');
    } catch (value) {
      setError(value instanceof Error ? value.message : 'The supersession link was not recorded');
      setState('idle');
    }
  }
  if (state === 'done') return <p className="review-evidence-supersede-status" role="status">Supersession recorded. Run the Verifier again to re-evaluate the evidence.</p>;
  return (
    <span className="review-evidence-supersede">
      <label htmlFor={selectId}>Superseded by</label>
      <select id={selectId} value={choice} onChange={event => setChoice(event.target.value)}>
        {candidates.map(candidate => <option key={candidate.id} value={candidate.id}>{candidate.title || candidate.id}</option>)}
      </select>
      <Button size="compact" variant="secondary" disabled={state === 'busy' || !choice} onClick={() => void submit()}>Mark superseded</Button>
      {error && <span className="review-evidence-supersede-error" role="alert"> {error}</span>}
    </span>
  );
}

function EvidenceReportList({ reports, keyPrefix, showDisposition = false, fallbackReason, taskId, supersedingCandidates }: {
  reports: ReviewEvidenceReportSummary[];
  keyPrefix: string;
  showDisposition?: boolean;
  fallbackReason?: string;
  taskId?: string;
  supersedingCandidates?: ReviewEvidenceReportSummary[];
}) {
  if (reports.length === 0) return null;
  return (
    <ul className="review-evidence-list">
      {reports.map(report => {
        const reason = report.dispositionReason || fallbackReason;
        const badgeClass = report.disposition === 'current_failure' || report.disposition === 'inaccessible'
          ? 'review-evidence-disposition review-evidence-disposition--danger'
          : 'review-evidence-disposition';
        return (
          <li key={`${keyPrefix}-${report.id}`} className="review-evidence-report-item">
            <div className="review-evidence-report-row">
              <Link className="review-evidence-report-link" to={`/reports/${report.id}`}>{report.title || report.id}</Link>
              {showDisposition && report.disposition ? (
                <span className={badgeClass}>{report.disposition.replace(/_/g, ' ')}</span>
              ) : null}
            </div>
            {reason ? <span className="review-evidence-reason">{reason}</span> : null}
            {taskId && report.disposition === 'current_failure' && supersedingCandidates ? (
              <MarkSupersededControl
                taskId={taskId}
                report={report}
                candidates={supersedingCandidates.filter(candidate => candidate.id !== report.id)}
              />
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

function EvidenceSignalList({ signals, keyPrefix }: { signals: string[]; keyPrefix: string }) {
  if (signals.length === 0) return null;
  return (
    <ul className="review-evidence-list">
      {signals.map((signal, idx) => (
        <li key={`${keyPrefix}-${idx}`} className="review-evidence-signal-item">
          <MarkdownHtml className="review-evidence-signal-md" html={renderTaskMarkdown(formatSignalMarkdown(signal))} />
        </li>
      ))}
    </ul>
  );
}

export function ReviewEvidenceBreakdown({ reviewHistory, taskId }: { reviewHistory: ReviewHistoryEntry[] | undefined; taskId?: string }) {
  const latest = latestReviewHistoryEntry(reviewHistory);
  if (!latest) return null;
  const errorFindings = (latest.findings || []).filter(finding => finding.severity === 'error');
  const reports = latest.evidence?.reports || [];
  const unresolvedReports = reports.filter(
    report =>
      report.disposition === 'current_failure' ||
      report.disposition === 'conflicting' ||
      report.disposition === 'inaccessible'
  );
  const currentPassReports = reports.filter(report => report.disposition === 'current_pass');
  const resolvedReports = reports.filter(report => report.disposition === 'resolved_historical');
  const currentSignals = latest.evidence?.testSignals || [];
  const resolvedSignals = latest.evidence?.resolvedTestSignals || [];

  const hasUnresolved = errorFindings.length > 0 || unresolvedReports.length > 0;
  const hasCurrentPass = currentPassReports.length > 0 || currentSignals.length > 0;
  const hasResolved = resolvedReports.length > 0 || resolvedSignals.length > 0;

  if (!hasUnresolved && !hasCurrentPass && !hasResolved) return null;

  const currentPassCountParts = [
    currentPassReports.length ? `${currentPassReports.length} ${currentPassReports.length === 1 ? 'report' : 'reports'}` : '',
    currentSignals.length ? `${currentSignals.length} ${currentSignals.length === 1 ? 'signal' : 'signals'}` : '',
  ].filter(Boolean);

  const resolvedCountParts = [
    resolvedReports.length ? `${resolvedReports.length} ${resolvedReports.length === 1 ? 'report' : 'reports'}` : '',
    resolvedSignals.length ? `${resolvedSignals.length} ${resolvedSignals.length === 1 ? 'signal' : 'signals'}` : '',
  ].filter(Boolean);

  return (
    <div className="review-evidence-breakdown">
      {hasUnresolved ? (
        <div className="review-evidence-card review-evidence-card--danger" role="region" aria-label="Current unresolved failures">
          <div className="review-evidence-head">
            <h3>Current unresolved failures</h3>
            <span className="review-evidence-count">{errorFindings.length + unresolvedReports.length}</span>
          </div>
          {errorFindings.length > 0 ? (
            <ul className="review-evidence-list">
              {errorFindings.map((finding, idx) => (
                <li key={`err-${idx}`} className="review-evidence-finding-item">{finding.message}</li>
              ))}
            </ul>
          ) : null}
          <EvidenceReportList
            reports={unresolvedReports}
            keyPrefix="rep-fail"
            showDisposition
            taskId={taskId}
            supersedingCandidates={currentPassReports}
          />
        </div>
      ) : null}
      {hasCurrentPass ? (
        <div className="review-evidence-card review-evidence-card--pass" role="region" aria-label="Current verification evidence">
          <div className="review-evidence-head">
            <h3>Current verification evidence</h3>
            <span className="review-evidence-count">{currentPassCountParts.join(' · ')}</span>
          </div>
          {currentPassReports.length > 0 ? (
            <details className="review-evidence-disclosure" open={currentPassReports.length <= 5}>
              <summary>Linked passing reports ({currentPassReports.length})</summary>
              <EvidenceReportList reports={currentPassReports} keyPrefix="rep-pass" />
            </details>
          ) : null}
          {currentSignals.length > 0 ? (
            <details className="review-evidence-disclosure" open={currentSignals.length <= 3}>
              <summary>Extracted verification signals ({currentSignals.length})</summary>
              <EvidenceSignalList signals={currentSignals} keyPrefix="sig-pass" />
            </details>
          ) : null}
        </div>
      ) : null}
      {hasResolved ? (
        <div className="review-evidence-card review-evidence-card--historical" role="region" aria-label="Resolved historical evidence">
          <div className="review-evidence-head">
            <h3>Resolved historical evidence</h3>
            <span className="review-evidence-count">{resolvedCountParts.join(' · ')}</span>
          </div>
          <details className="review-evidence-disclosure">
            <summary>Show resolved historical items ({resolvedReports.length + resolvedSignals.length})</summary>
            <EvidenceReportList reports={resolvedReports} keyPrefix="rep-hist" fallbackReason="Preserved historical report" />
            <EvidenceSignalList signals={resolvedSignals} keyPrefix="sig-hist" />
          </details>
        </div>
      ) : null}
    </div>
  );
}

export function NativeReviewPanel({taskId,verifierPrincipalId,status}:{taskId:string;verifierPrincipalId?:string|null;status:string}) {
  const cache=useQueryClient(); const [error,setError]=useState(''); const [busy,setBusy]=useState(false);
  const query=useNativeReviews(taskId);
  const capability=useQuery({queryKey:['native-review-capability',taskId,verifierPrincipalId],enabled:status==='review' && !!verifierPrincipalId,queryFn:async()=>{
    const services=(await read(`/tasks/${taskId}/native-reviews/capabilities`)).result as Array<{id:string;name:string;version:number}>;
    return services.length===1?services[0]:null;
  }});
  async function request() {
    if(!capability.data) return; setBusy(true); setError('');
    try {
      const input=(await read(`/tasks/${taskId}/native-reviews/inputs`)).result;
      await read(`/tasks/${taskId}/native-reviews`,{serviceId:capability.data.id,descriptorVersion:capability.data.version,requestKey:crypto.randomUUID(),expectedInputDigest:input.inputDigest});
      await cache.invalidateQueries({queryKey:['native-reviews',taskId]});
    } catch(value) { setError(value instanceof Error?value.message:'Review request failed; inspect requests before trying again.'); }
    finally {setBusy(false);}
  }
  return <section className="native-review-panel" aria-labelledby="native-review-heading"><h3 id="native-review-heading">Native verification</h3>
    <p>The assigned Verifier reviews this Task without taking the implementation assignment.</p>
    {query.isPending?<p role="status">Loading verification requests…</p>:query.error?<p className="native-review-error" role="alert">Verification requests could not be read.</p>:query.data?.length?<ul className="native-review-list">{query.data.map(review=>{
      const path=nativeSessionPath(review.session);
      return <li className="native-review-item" key={review.id}>Verification {review.state}. Scope: {review.reviewScope?.kind || 'unavailable'}. {review.verdict?.result && <span>Task status: {review.verdict.result.status}.</span>} {['passed','rejected'].includes(review.state) && !review.verdict && <span> Evidence details restricted.</span>} {path?<Link to={path}>View reported native session</Link>:<span>Session {review.session.state}.</span>}
        {['pending','expired'].includes(review.state) && <Button size="compact" variant="secondary" onClick={()=>void read(`/tasks/${taskId}/native-reviews/${review.id}/cancel`,{inputDigest:(review as NativeReview & {inputDigest:string}).inputDigest}).then(()=>cache.invalidateQueries({queryKey:['native-reviews',taskId]})).catch(()=>setError('Cancellation refused; inspect current request.'))}>Cancel unstarted review</Button>}
        {review.verdict?.reportId && <Link to={`/reports/${review.verdict.reportId}`}>Review evidence</Link>}
      </li>;
    })}</ul>:<p>No native verification requested.</p>}
    {status==='review' && (capability.data?<Button size="compact" variant="primary" disabled={busy || query.data?.some(item=>['pending','leased','attested','uncertain'].includes(item.state))} onClick={()=>void request()}>Request native verification</Button>:<p>The assigned Verifier has no available native review capability.</p>)}
    {error && <p className="native-review-error" role="alert">{error}</p>}
  </section>;
}
