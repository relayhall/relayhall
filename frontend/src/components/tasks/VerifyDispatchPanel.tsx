import { useId, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { authenticatedFetch } from '../../utils/auth';
import { formatDateTime } from '../../utils/dateFormat';
import { Button } from '../Button';
import { Select } from '../ui/Select';
import './VerifyDispatchPanel.css';

const API = import.meta.env.VITE_API_BASE_URL || '/api';

export type VerifyDispatchItem = {
  id: string;
  taskId: string;
  subtaskId: number | null;
  scopeKind: 'task' | 'subtask';
  scopeKey: string;
  occurrenceKey: string;
  evidenceRevision: string;
  evidenceDigest: string;
  permittedActions: string[];
  parentState: {
    status: string;
    attemptCount: number;
    maxRetries: number;
    subtaskCount: number;
    serviceVerifierId: string | null;
    nativeReviewActiveState: string | null;
  };
  verifierPrincipalId: string | null;
  serviceId: string | null;
  dispatchChannel: 'connector' | 'codex_cli' | 'human_only' | 'ineligible';
  runId?: string | null;
  codexRunId: string | null;
  targetHarness?: string | null;
  executionConfig?: {
    connectorId?: string | null;
    connectorName?: string | null;
    harness?: string | null;
    deliveryMode?: string | null;
    model?: string | null;
    effort?: string | null;
    personalityId?: string | null;
    personalityName?: string | null;
  } | null;
  state: string;
  queueBucket: 'agent_pending' | 'agent_working' | 'human_required' | 'resolved';
  humanRequiredReason: string | null;
  ackCount: number;
  ackedAt: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  verdict: { decision?: string; summary?: string; actorHandle?: string } | null;
  reworkFeedback: string | null;
  reconciliationReason: string | null;
  createdAt: string;
};

export type VerifyDispatchInspection = {
  scope: {
    scopeKind: 'task' | 'subtask';
    scopeKey: string;
    subtaskId: number | null;
    subtaskIndex: number | null;
    subtaskTitle: string | null;
    evidenceRevision: string;
    evidenceDigest: string;
    permittedActions: string[];
    neverCompleteParent: true;
    neverCompleteSiblings: true;
    usingDefaultCriteria?: boolean;
    effectiveSuccessCriteria?: string[];
    parentState: VerifyDispatchItem['parentState'];
    interactionSummary: {
      serviceVerifierAuthority: string;
      nativeReviewCoexistence: string;
      actionCenterBucket: VerifyDispatchItem['queueBucket'];
    };
  };
  eligibility: {
    hasAssignedVerifier: boolean;
    verifierHandle: string | null;
    verifierKind?: string | null;
    independentFromImplementation: boolean;
    hasUsableCredential: boolean;
    profileValid: boolean;
    isCodexCliProfile?: boolean;
    targetHarness?: string | null;
    executionConfig?: {
      connectorId?: string | null;
      connectorName?: string | null;
      harness?: string | null;
      deliveryMode?: string | null;
      model?: string | null;
      effort?: string | null;
      personalityId?: string | null;
      personalityName?: string | null;
    } | null;
    serviceName?: string | null;
    deviceAvailable: boolean;
    hasMissingWorker: boolean;
    ownerOrSecurityOnly: boolean;
    nativeReviewConflict: boolean;
    reasons: string[];
  };
  recommendedChannel: 'connector' | 'codex_cli' | 'human_only' | 'ineligible';
  dispatches: VerifyDispatchItem[];
};

const BUCKET_LABELS: Record<VerifyDispatchItem['queueBucket'], string> = {
  agent_pending: 'Agent pending',
  agent_working: 'Agent working',
  human_required: 'Human required',
  resolved: 'Resolved',
};

export interface VerifyDispatchPanelProps {
  taskId: string;
  subtasks?: Array<{ id: number; index: number; title: string; status: string }>;
  onChanged?: () => void;
}

export function VerifyDispatchPanel({ taskId, subtasks = [], onChanged }: VerifyDispatchPanelProps) {
  const queryClient = useQueryClient();
  const [scopeKind, setScopeKind] = useState<'task' | 'subtask'>('task');
  const [selectedSubtaskId, setSelectedSubtaskId] = useState<string>(subtasks[0] ? String(subtasks[0].id) : '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const scopeSelectId = useId();
  const subtaskSelectId = useId();

  const effectiveScopeKind: 'task' | 'subtask' = scopeKind === 'subtask' && subtasks.length > 0 ? 'subtask' : 'task';
  const resolvedSubtaskId = subtasks.some((st) => String(st.id) === selectedSubtaskId)
    ? selectedSubtaskId
    : (subtasks[0] ? String(subtasks[0].id) : '');
  const effectiveSubtaskId = effectiveScopeKind === 'subtask' && resolvedSubtaskId ? Number(resolvedSubtaskId) : undefined;
  const queryUrl = `${API}/tasks/${encodeURIComponent(taskId)}/verify-dispatch?scopeKind=${effectiveScopeKind}${effectiveSubtaskId ? `&subtaskId=${effectiveSubtaskId}` : ''}`;

  const query = useQuery({
    queryKey: ['verify-dispatch', taskId, effectiveScopeKind, effectiveSubtaskId ?? null],
    queryFn: async () => {
      const res = await authenticatedFetch(queryUrl);
      const data = await res.json().catch(() => null);
      if (!res.ok || data?.success === false) throw new Error(data?.error || 'Could not inspect verify dispatch');
      if (!data?.scope || !data?.eligibility) return null;
      return data as VerifyDispatchInspection;
    },
    retry: false,
  });

  const dispatchReview = async (queueHuman = false) => {
    if (busy || !query.data) return;
    setBusy(true);
    setError('');
    try {
      const res = await authenticatedFetch(`${API}/tasks/${encodeURIComponent(taskId)}/verify-dispatch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scopeKind: effectiveScopeKind,
          ...(effectiveSubtaskId ? { subtaskId: effectiveSubtaskId } : {}),
          expectedEvidenceDigest: query.data.scope.evidenceDigest,
          occurrenceKey: `occ-${crypto.randomUUID()}`,
          requestKey: `req-${crypto.randomUUID()}`,
          queueHumanRequiredOnIneligible: queueHuman,
        }),
      });
      const data = await res.json();
      if (!res.ok || data.success === false) throw new Error(data.error || 'Dispatch refused');
      await queryClient.invalidateQueries({ queryKey: ['verify-dispatch', taskId] });
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Verification dispatch failed');
    } finally {
      setBusy(false);
    }
  };

  const data = query.data ?? null;

  if (query.status === 'success' && !data) {
    return null;
  }

  const isAgentEligible = Boolean(
    data && (data.recommendedChannel === 'connector' || data.recommendedChannel === 'codex_cli'),
  );
  const verifierLabel = data
    ? (data.eligibility.executionConfig?.connectorName
      ?? data.eligibility.serviceName
      ?? (data.eligibility.verifierHandle ? `@${data.eligibility.verifierHandle}` : null)
      ?? data.eligibility.executionConfig?.harness
      ?? data.eligibility.targetHarness
      ?? 'Configured Verifier')
    : 'Configured Verifier';
  const executionMetaParts = data?.eligibility.executionConfig
    ? [
        data.eligibility.executionConfig.harness,
        data.eligibility.executionConfig.deliveryMode === 'webhook'
          ? 'Webhook doorbell'
          : data.eligibility.executionConfig.deliveryMode
            ? `${data.eligibility.executionConfig.deliveryMode}`
            : null,
        data.eligibility.executionConfig.model,
        data.eligibility.executionConfig.effort ? `effort:${data.eligibility.executionConfig.effort}` : null,
        data.eligibility.executionConfig.personalityName,
      ].filter(Boolean)
    : [];

  return (
    <section className="verify-dispatch-panel" aria-label="Independent verification dispatch" data-testid="verify-dispatch-panel">
      <div className="verify-dispatch-head">
        <h4>Independent verification dispatch</h4>
        {data ? (
          <span className="verify-dispatch-badge" data-channel={data.recommendedChannel}>
            {isAgentEligible
              ? `Eligible · ${verifierLabel}`
              : data.recommendedChannel === 'human_only'
                ? 'Human owner / security only'
                : 'Not eligible for background dispatch'}
          </span>
        ) : null}
      </div>

      {query.isPending ? <p className="verify-dispatch-muted">Inspecting verification scope and eligibility…</p> : null}
      {query.isError ? <p className="verify-dispatch-muted">{query.error instanceof Error ? query.error.message : 'Verification inspection unavailable.'}</p> : null}

      {data ? (
        <>
          <div className="verify-dispatch-controls">
            <div className="verify-dispatch-field">
              <label htmlFor={scopeSelectId}>Review scope</label>
              <Select id={scopeSelectId} value={effectiveScopeKind} onChange={(e) => setScopeKind(e.target.value === 'subtask' ? 'subtask' : 'task')}>
                <option value="task">Whole Task</option>
                {subtasks.length > 0 ? <option value="subtask">Single Subtask (isolated)</option> : null}
              </Select>
            </div>
            {effectiveScopeKind === 'subtask' && subtasks.length > 0 ? (
              <div className="verify-dispatch-field">
                <label htmlFor={subtaskSelectId}>Target Subtask</label>
                <Select id={subtaskSelectId} value={resolvedSubtaskId} onChange={(e) => setSelectedSubtaskId(e.target.value)}>
                  {subtasks.map((st) => (
                    <option key={st.id} value={String(st.id)}>
                      #{st.index + 1} · {st.title} ({st.status})
                    </option>
                  ))}
                </Select>
              </div>
            ) : null}
          </div>
          <dl className="verify-dispatch-meta-strip" data-layout="meta-strip">
            <div className="verify-dispatch-meta-chip"><dt>Action bucket</dt><dd>{BUCKET_LABELS[data.scope.interactionSummary.actionCenterBucket]}</dd></div>
            {data.scope.effectiveSuccessCriteria ? (
              <div className="verify-dispatch-meta-chip"><dt>Success criteria</dt><dd>{data.scope.usingDefaultCriteria ? 'Built-in default baseline' : `Custom (${data.scope.effectiveSuccessCriteria.length})`}</dd></div>
            ) : null}
            <div className="verify-dispatch-meta-chip"><dt>Parent state</dt><dd>{data.scope.parentState.status} · {data.scope.parentState.subtaskCount} subtasks</dd></div>
          </dl>

          <dl className="verify-dispatch-prose-stack" data-layout="prose-stack">
            <div className="verify-dispatch-prose-block verify-dispatch-prose-block--calm"><dt>Verifier / target</dt><dd>{verifierLabel}{executionMetaParts.length ? ` (${executionMetaParts.join(' · ')})` : ''}</dd></div>
            <div className="verify-dispatch-prose-block"><dt>Evidence revision</dt><dd>{data.scope.evidenceRevision}</dd></div>
            <div className="verify-dispatch-prose-block"><dt>Permitted actions</dt><dd>{data.scope.permittedActions.join(', ')} (siblings/parent never auto-completed)</dd></div>
            <div className="verify-dispatch-prose-block"><dt>Service Verifier</dt><dd>{data.scope.interactionSummary.serviceVerifierAuthority}</dd></div>
            <div className="verify-dispatch-prose-block verify-dispatch-prose-block--emphasis"><dt>Native review link</dt><dd>{data.scope.interactionSummary.nativeReviewCoexistence}</dd></div>
          </dl>

          {data.eligibility.reasons.length > 0 ? (
            <ul className="verify-dispatch-reasons" aria-label="Verification eligibility checks">
              {data.eligibility.reasons.map((r, i) => <li key={i}>{r}</li>)}
            </ul>
          ) : null}

          <div className="verify-dispatch-actions">
            <Button
              size="compact"
              variant="secondary"
              disabled={busy || !isAgentEligible}
              onClick={() => { void dispatchReview(false); }}
            >
              {busy ? 'Dispatching…' : 'Dispatch verification'}
            </Button>
            {!isAgentEligible ? (
              <Button
                size="compact"
                variant="secondary"
                disabled={busy}
                onClick={() => { void dispatchReview(true); }}
              >
                Queue in Human required
              </Button>
            ) : null}
          </div>

          {error ? <p className="verify-dispatch-error" role="alert">{error}</p> : null}

          {data.dispatches.length > 0 ? (
            <ol className="verify-dispatch-list" aria-label="Verification dispatch history">
              {data.dispatches.map((item) => {
                const runTag = item.runId ?? item.codexRunId;
                return (
                <li key={item.id} className="verify-dispatch-item">
                  <div className="verify-dispatch-item-head">
                    <strong>{item.scopeKind === 'subtask' ? `Subtask #${item.subtaskId}` : 'Whole Task'} · {item.state}</strong>
                    <span className="verify-dispatch-badge">{BUCKET_LABELS[item.queueBucket]}</span>
                  </div>
                  <dl className="verify-dispatch-meta-strip" data-layout="meta-strip">
                    <div className="verify-dispatch-meta-chip"><dt>Channel / run</dt><dd>{item.dispatchChannel}{item.targetHarness ? ` · ${item.targetHarness}` : ''}{runTag ? ` (${runTag})` : ''}</dd></div>
                    <div className="verify-dispatch-meta-chip"><dt>Acknowledgements</dt><dd>{item.ackCount} ({item.ackedAt ? formatDateTime(item.ackedAt, item.ackedAt) : 'not yet acked'})</dd></div>
                  </dl>
                  {(item.reconciliationReason || item.verdict?.summary || item.reworkFeedback) ? (
                    <dl className="verify-dispatch-prose-stack" data-layout="prose-stack">
                      {item.reconciliationReason ? <div className="verify-dispatch-prose-block"><dt>Reconciliation</dt><dd>{item.reconciliationReason}</dd></div> : null}
                      {item.verdict?.summary ? <div className="verify-dispatch-prose-block verify-dispatch-prose-block--emphasis"><dt>Verdict</dt><dd>{item.verdict.decision}: {item.verdict.summary}</dd></div> : null}
                      {item.reworkFeedback ? <div className="verify-dispatch-prose-block verify-dispatch-prose-block--calm"><dt>Rework feedback</dt><dd>{item.reworkFeedback}</dd></div> : null}
                    </dl>
                  ) : null}
                </li>
                );
              })}
            </ol>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
