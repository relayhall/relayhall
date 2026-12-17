import { useId, useState, type FormEvent, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { authenticatedFetch } from '../../utils/auth';
import { formatDateTime } from '../../utils/dateFormat';
import { useVisibleRefetchInterval } from '../../utils/visibilityPolling';
import { Button } from '../Button';
import { Select } from '../ui/Select';
import './TaskReviewControlsPanel.css';

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || '/api';

/* Task 1f225c9f: the read model behind "why is this Task Stuck", "how many
   review attempts are left" and "who may add more". Shapes mirror
   GET /tasks/:id/review-controls; the server decides every permission and the
   UI only shows what `viewer` allows, with the server's refusal text. */
export type PrincipalRef = { principalId: string | null; handle: string | null };
export type ReviewDecision = {
  id: string; decision: 'pass' | 'reject' | 'escalate'; summary: string; at: string | null;
  statusBefore: string | null; statusAfter: string | null; triggeredBy: string | null;
  charged: boolean;
};
export type BlockerCategory = 'decision_needed' | 'access_missing' | 'device_offline' | 'external_blocker';
export type WorkCondition =
  | 'true_stuck'
  | 'inactivity_in_progress'
  | 'stalled_dispatch'
  | 'active_session'
  | 'deliberate_park'
  | 'dependency_blocked'
  | 'permission_refusal'
  | 'human_decision_pending'
  | 'terminal_or_review'
  | 'healthy';
export type RecoveryAttempt = {
  id: string;
  episodeId: string;
  attemptNo: number;
  actionKind: 'factual_answer' | 'precision_question' | 'unclaimed_todo_rearm' | 'diagnostic_nudge' | 'early_escalation';
  outcome: 'recovered' | 'progressed' | 'no_progress' | 'escalated';
  summary: string;
  question: string | null;
  remainingBlocker: string | null;
  nextEligibleAction: string | null;
  evidenceRefs: Array<{ type: string; id: string; label?: string }>;
  actorPrincipalId: string | null;
  actorHandle: string;
  actorHarness: string;
  createdAt: string;
};
export type ShepherdRecoverySummary = {
  maxAttempts: number;
  attemptsUsed: number;
  attemptsRemaining: number;
  condition: WorkCondition;
  conditionLabel: string;
  eligibleForAttempt: boolean;
  inCooldown: boolean;
  cooldownUntil: string | null;
  remainingBlocker: string | null;
  nextEligibleAction: string | null;
  lastAckAt: string | null;
  preflight: {
    condition: WorkCondition;
    conditionLabel: string;
    livenessState: 'active' | 'stale' | 'idle' | 'unknown';
    activeLease: { id: string; harness: string; sessionKey: string | null; expiresAt: string } | null;
    activeSession: { sourceProduct: string; sessionRef: string; lastEventAt: string } | null;
    openDependencies: Array<{ taskId: string; title: string; status: string }>;
    pendingHumanQuestions: number;
    openRefusal: { eventType: string; code: string | null; at: string | null } | null;
    assignedShepherd: {
      principalId: string | null;
      handle: string | null;
      status: string | null;
      harness: string | null;
      isClaudeCode: boolean;
      claudeCodeEvidence: string[];
    };
    currentAuthority: {
      narrowestScopes: string[];
      callerIsAssignedShepherd: boolean;
      callerRoleConflict: 'assignee' | 'verifier' | null;
      canInspect: boolean;
      canAcknowledge: boolean;
      canAttemptRecovery: boolean;
      unclaimedTodoRearmEligible: boolean;
      reasonsBlocked: string[];
    };
  };
  attempts: RecoveryAttempt[];
};
export type StuckOrigin = 'assignee_blocker' | 'shepherd_recovery_exhausted' | 'shepherd_early_escalation'
  | 'verifier_escalation' | 'review_attempts_exhausted' | 'run_retries_exhausted' | 'subtask_escalation' | 'unrecorded';
export type StuckEscalation = {
  id: string; origin: 'assignee_blocker' | 'shepherd_recovery_exhausted' | 'shepherd_early_escalation'; statusBefore: string;
  reason: string; question: string; evidence: string; safeNextStep: string;
  blockerCategory?: BlockerCategory | null;
  requiredAuthorityHint?: string | null;
  targetServiceId?: string | null;
  supportGuidance?: string | null;
  grantReference?: string | null;
  raisedBy: PrincipalRef; raisedAt: string;
  response: string | null; respondedBy: PrincipalRef | null; respondedAt: string | null;
  resolvedAt: string | null; resolvedBy: PrincipalRef | null;
};
export type ReviewLimitExtension = {
  id: string; channel: 'panel' | 'main_connector';
  actor: PrincipalRef; instructedBy: PrincipalRef | null; instruction: string | null;
  reason: string; guidance: string | null;
  priorLimit: number; newLimit: number; attemptsUsed: number;
  remainingBefore: number; remainingAfter: number; createdAt: string;
};
export type ReviewControlAction = 'raiseStuck' | 'respond' | 'extend' | 'resume';
export type ReviewControls = {
  taskId: string; status: string;
  review: {
    used: number; limit: number; remaining: number; exhausted: boolean;
    noPriorReview: boolean; lastDecision: ReviewDecision | null; decisions: ReviewDecision[];
  };
  runRetries: { used: number; limit: number };
  criteria: {
    count: number;
    customCount?: number;
    missing: boolean;
    usingDefaultCriteria?: boolean;
    items?: string[];
    howToAdd: string;
    whoCanAdd: string;
    viewerCanAdd: boolean;
  };
  stuck: null | {
    origin: StuckOrigin; originLabel: string; since: string | null;
    latestBlocker: string | null; owner: PrincipalRef | null;
    decisionNeeded: string; howToResume: string; reviewConsumed: boolean;
  };
  idle: null | { since: string; reason: 'lease_expired' | 'activity_stale'; label: string };
  shepherdRecovery?: ShepherdRecoverySummary;
  escalations: StuckEscalation[];
  extensions: ReviewLimitExtension[];
  viewer: {
    canRaiseStuck: boolean; canRespond: boolean; canExtend: boolean; canResume: boolean;
    refusals: Partial<Record<ReviewControlAction, string>>;
  };
  bounds: { maxLimit: number; maxPerExtension: number };
};

export const STUCK_ORIGIN_LABELS: Record<StuckOrigin, string> = {
  assignee_blocker: 'Direct Stuck by the worker',
  shepherd_recovery_exhausted: 'Shepherd recovery exhausted (3/3 failed)',
  shepherd_early_escalation: 'Early Shepherd escalation',
  verifier_escalation: 'Verifier escalation',
  review_attempts_exhausted: 'Review attempts exhausted',
  run_retries_exhausted: 'Run retries exhausted',
  subtask_escalation: 'Subtask escalation',
  unrecorded: 'Origin not recorded (legacy Stuck)',
};

const ACTION_LABELS: Record<ReviewControlAction, string> = {
  raiseStuck: 'Mark Stuck',
  respond: 'Answer escalation',
  extend: 'Add review attempts',
  resume: 'Resume to To Do',
};

export const reviewControlsQueryKey = (taskId: string) => ['task-review-controls', taskId] as const;

class ReviewControlsError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) { super(message); }
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  try { return await response.json() as Record<string, unknown>; } catch { return {}; }
}

async function fetchReviewControls(taskId: string): Promise<ReviewControls> {
  const response = await authenticatedFetch(`${API_BASE_URL}/tasks/${encodeURIComponent(taskId)}/review-controls`);
  const data = await readJson(response);
  if (!response.ok || data.success === false || !data.controls) {
    throw new ReviewControlsError(String(data.error || data.code || 'Review controls could not be read.'), response.status, typeof data.code === 'string' ? data.code : undefined);
  }
  return data.controls as ReviewControls;
}

async function postReviewControl(path: string, body: Record<string, unknown>): Promise<{ controls?: ReviewControls }> {
  const response = await authenticatedFetch(`${API_BASE_URL}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await readJson(response);
  if (!response.ok || data.success === false) {
    throw new ReviewControlsError(String(data.error || data.code || 'The request was refused.'), response.status, typeof data.code === 'string' ? data.code : undefined);
  }
  return data as { controls?: ReviewControls };
}

/** Shared read; TaskDetailPage uses the same key so the counts and the panel never disagree. */
export function useTaskReviewControls(taskId: string, enabled = true) {
  // Paused while the tab is hidden (see `visibilityPolling`).
  const refetchInterval = useVisibleRefetchInterval(30000);
  return useQuery({
    queryKey: reviewControlsQueryKey(taskId),
    queryFn: () => fetchReviewControls(taskId),
    enabled,
    retry: (failureCount, error) => !(error instanceof ReviewControlsError && error.status >= 400 && error.status < 500) && failureCount < 2,
    refetchInterval,
    refetchIntervalInBackground: false,
  });
}

export function principalLabel(ref: PrincipalRef | null | undefined): string {
  if (!ref) return 'Unknown';
  if (ref.handle) return ref.handle.startsWith('@') ? ref.handle : `@${ref.handle}`;
  if (ref.principalId) return ref.principalId.length > 12 ? `${ref.principalId.slice(0, 8)}…` : ref.principalId;
  return 'Unknown';
}

const when = (value: string | null | undefined) => (value ? formatDateTime(value, 'time not recorded') : 'time not recorded');

export function reviewAttemptsText(review: ReviewControls['review']): string {
  return `${review.used} / ${review.limit} (${review.remaining} remaining)`;
}

export function runRetriesText(runRetries: ReviewControls['runRetries']): string {
  return `${runRetries.used} / ${runRetries.limit}`;
}

export function shepherdRecoveryText(recovery: Pick<ShepherdRecoverySummary, 'attemptsUsed' | 'maxAttempts' | 'attemptsRemaining'>): string {
  return `${recovery.attemptsUsed} / ${recovery.maxAttempts} (${recovery.attemptsRemaining} remaining)`;
}

const RECOVERY_ACTION_LABELS: Record<RecoveryAttempt['actionKind'], string> = {
  factual_answer: 'Factual answer from evidence',
  precision_question: 'Precise missing-decision question',
  unclaimed_todo_rearm: 'Unclaimed To Do re-arm',
  diagnostic_nudge: 'Diagnostic Shepherd nudge',
  early_escalation: 'Early escalation to human queue',
};

const BLOCKER_CATEGORY_OPTIONS: Array<{ value: '' | BlockerCategory; label: string }> = [
  { value: '', label: 'General / unspecified' },
  { value: 'decision_needed', label: 'Decision needed' },
  { value: 'access_missing', label: 'Missing access / credentials' },
  { value: 'device_offline', label: 'Target device / connector offline' },
  { value: 'external_blocker', label: 'External dependency / gate' },
];

const channelLabel = (channel: ReviewLimitExtension['channel']) => channel === 'panel' ? 'Task panel' : 'Main connector';

function newRequestKey(): string {
  return crypto.randomUUID();
}

function Field({ label, children, hint, id }: { label: string; children: (id: string, hintId?: string) => ReactNode; hint?: string; id?: string }) {
  const generated = useId();
  const fieldId = id ?? generated;
  const hintId = hint ? `${fieldId}-hint` : undefined;
  return (
    <div className="task-review-controls-field">
      <label htmlFor={fieldId}>{label}</label>
      {children(fieldId, hintId)}
      {hint ? <p id={hintId} className="task-review-controls-hint">{hint}</p> : null}
    </div>
  );
}

function Fact({ term, children }: { term: string; children: ReactNode }) {
  return <div><dt>{term}</dt><dd>{children}</dd></div>;
}

function MetaChip({ term, children }: { term: string; children: ReactNode }) {
  return <div className="task-review-controls-meta-chip"><dt>{term}</dt><dd>{children}</dd></div>;
}

function ProseBlock({ term, tone = 'default', children }: { term: string; tone?: 'default' | 'emphasis' | 'calm'; children: ReactNode }) {
  const cls = [
    'task-review-controls-prose-block',
    tone === 'emphasis' ? 'task-review-controls-prose-block--emphasis' : tone === 'calm' ? 'task-review-controls-prose-block--calm' : '',
  ].filter(Boolean).join(' ');
  return <div className={cls}><dt>{term}</dt><dd>{children}</dd></div>;
}

type Submit = (path: string, body: Record<string, unknown>) => Promise<void>;

function ActionError({ message }: { message: string }) {
  return message ? <p className="task-review-controls-error" role="alert">{message}</p> : null;
}

function useActionForm(submit: Submit) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [requestKey, setRequestKey] = useState(newRequestKey);
  const run = async (path: string, body: Record<string, unknown>, onDone: () => void) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      // The same key is resent on a retry of this submission, so a lost reply replays instead of writing twice.
      await submit(path, { ...body, requestKey });
      setRequestKey(newRequestKey());
      onDone();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'The request was refused.');
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, run };
}

function MarkStuckForm({ taskId, submit, onClose }: { taskId: string; submit: Submit; onClose: () => void }) {
  const [reason, setReason] = useState('');
  const [question, setQuestion] = useState('');
  const [evidence, setEvidence] = useState('');
  const [safeNextStep, setSafeNextStep] = useState('');
  const [blockerCategory, setBlockerCategory] = useState<'' | BlockerCategory>('');
  const [requiredAuthorityHint, setRequiredAuthorityHint] = useState('');
  const { busy, error, run } = useActionForm(submit);
  const complete = [reason, question, evidence, safeNextStep].every(value => value.trim());
  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!complete) return;
    void run(`/tasks/${encodeURIComponent(taskId)}/stuck-escalations`, {
      reason: reason.trim(),
      question: question.trim(),
      evidence: evidence.trim(),
      safeNextStep: safeNextStep.trim(),
      ...(blockerCategory ? { blockerCategory } : {}),
      ...(requiredAuthorityHint.trim() ? { requiredAuthorityHint: requiredAuthorityHint.trim() } : {}),
    }, onClose);
  };
  return (
    <form className="task-review-controls-form" aria-label="Mark Stuck" onSubmit={onSubmit} aria-busy={busy}>
      <p className="task-review-controls-hint">Moves the Task to Stuck for an immediate human decision without cycling through recovery retries. It uses zero review attempts, run retries, or Shepherd attempts.</p>
      <Field label="Blocker category">
        {id => (
          <Select id={id} aria-label="Blocker category" value={blockerCategory} onChange={event => setBlockerCategory(event.target.value as '' | BlockerCategory)}>
            {BLOCKER_CATEGORY_OPTIONS.map(opt => <option key={opt.value || 'none'} value={opt.value}>{opt.label}</option>)}
          </Select>
        )}
      </Field>
      <Field label="Reason (what blocks you)">{id => <textarea id={id} className="form-textarea" rows={2} required value={reason} onChange={event => setReason(event.target.value)} />}</Field>
      <Field label="Question or requested action">{id => <textarea id={id} className="form-textarea" rows={2} required value={question} onChange={event => setQuestion(event.target.value)} />}</Field>
      <Field label="Current evidence">{id => <textarea id={id} className="form-textarea" rows={2} required value={evidence} onChange={event => setEvidence(event.target.value)} />}</Field>
      <Field label="Safe next step">{id => <textarea id={id} className="form-textarea" rows={2} required value={safeNextStep} onChange={event => setSafeNextStep(event.target.value)} />}</Field>
      <Field label="Required authority / device hint (optional)">
        {id => <input id={id} className="form-input" type="text" placeholder="e.g. prod-connector grant or staging runner online" value={requiredAuthorityHint} onChange={event => setRequiredAuthorityHint(event.target.value)} />}
      </Field>
      <ActionError message={error} />
      <div className="task-review-controls-form-actions">
        <Button type="button" variant="secondary" size="compact" onClick={onClose}>Cancel</Button>
        <Button type="submit" variant="danger" size="compact" disabled={busy || !complete}>{busy ? 'Marking Stuck…' : 'Submit Stuck escalation'}</Button>
      </div>
    </form>
  );
}

function AnswerForm({ taskId, escalation, submit, onClose }: { taskId: string; escalation: StuckEscalation; submit: Submit; onClose: () => void }) {
  const [response, setResponse] = useState('');
  const [supportGuidance, setSupportGuidance] = useState('');
  const [grantReference, setGrantReference] = useState('');
  const { busy, error, run } = useActionForm(submit);
  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!response.trim()) return;
    void run(`/tasks/${encodeURIComponent(taskId)}/stuck-escalations/${encodeURIComponent(escalation.id)}/response`, {
      response: response.trim(),
      ...(supportGuidance.trim() ? { supportGuidance: supportGuidance.trim() } : {}),
      ...(grantReference.trim() ? { grantReference: grantReference.trim() } : {}),
    }, onClose);
  };
  return (
    <form className="task-review-controls-form" aria-label="Answer escalation" onSubmit={onSubmit} aria-busy={busy}>
      <Field label="Answer for the worker" hint="Recorded on the escalation. The Task stays Stuck until it is resumed.">
        {(id, hintId) => <textarea id={id} aria-describedby={hintId} className="form-textarea" rows={3} required value={response} onChange={event => setResponse(event.target.value)} />}
      </Field>
      <Field label="Support guidance (optional)">
        {id => <textarea id={id} className="form-textarea" rows={2} placeholder="Separate operational guidance for safe return to work" value={supportGuidance} onChange={event => setSupportGuidance(event.target.value)} />}
      </Field>
      <Field label="Separately authorized grant reference (optional)">
        {id => <input id={id} className="form-input" type="text" placeholder="e.g. warrant:w-123 or access-ticket-42" value={grantReference} onChange={event => setGrantReference(event.target.value)} />}
      </Field>
      <ActionError message={error} />
      <div className="task-review-controls-form-actions">
        <Button type="button" variant="secondary" size="compact" onClick={onClose}>Cancel</Button>
        <Button type="submit" size="compact" disabled={busy || !response.trim()}>{busy ? 'Saving answer…' : 'Save answer'}</Button>
      </div>
    </form>
  );
}

function ExtendForm({ taskId, controls, submit, onClose }: { taskId: string; controls: ReviewControls; submit: Submit; onClose: () => void }) {
  const headroom = Math.max(0, controls.bounds.maxLimit - controls.review.limit);
  const maxAdd = Math.min(controls.bounds.maxPerExtension, headroom);
  const [additional, setAdditional] = useState(Math.min(1, maxAdd));
  const [reason, setReason] = useState('');
  const [guidance, setGuidance] = useState('');
  const { busy, error, run } = useActionForm(submit);
  const newLimit = controls.review.limit + additional;
  const remainingAfter = Math.max(0, newLimit - controls.review.used);
  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!reason.trim() || additional < 1) return;
    void run(`/tasks/${encodeURIComponent(taskId)}/review-limit/extensions`, {
      additionalAttempts: additional,
      reason: reason.trim(),
      ...(guidance.trim() ? { guidance: guidance.trim() } : {}),
      channel: 'panel',
      expectedLimit: controls.review.limit,
    }, onClose);
  };
  if (maxAdd < 1) {
    return <p className="task-review-controls-hint" role="note">The review attempt limit is already at the maximum of {controls.bounds.maxLimit}. No more attempts can be added.</p>;
  }
  return (
    <form className="task-review-controls-form" aria-label="Add review attempts" onSubmit={onSubmit} aria-busy={busy}>
      <Field label="Attempts to add" hint={`Limit ${controls.review.limit} → ${newLimit}; ${remainingAfter} remaining after. At most ${controls.bounds.maxPerExtension} at a time, ${controls.bounds.maxLimit} in total. Does not change the Task status.`}>
        {(id, hintId) => (
          <Select id={id} aria-label="Attempts to add" aria-describedby={hintId} value={additional} onChange={event => setAdditional(Number(event.target.value))}>
            {Array.from({ length: maxAdd }, (_, index) => index + 1).map(value => <option key={value} value={value}>{value}</option>)}
          </Select>
        )}
      </Field>
      <Field label="Reason">{id => <textarea id={id} className="form-textarea" rows={2} required value={reason} onChange={event => setReason(event.target.value)} />}</Field>
      <Field label="Guidance for the next attempt (optional)">{id => <textarea id={id} className="form-textarea" rows={2} value={guidance} onChange={event => setGuidance(event.target.value)} />}</Field>
      <ActionError message={error} />
      <div className="task-review-controls-form-actions">
        <Button type="button" variant="secondary" size="compact" onClick={onClose}>Cancel</Button>
        <Button type="submit" size="compact" disabled={busy || !reason.trim()}>{busy ? 'Adding attempts…' : `Add ${additional} review attempt${additional === 1 ? '' : 's'}`}</Button>
      </div>
    </form>
  );
}

function ResumeForm({ taskId, controls, openEscalation, submit, onClose }: { taskId: string; controls: ReviewControls; openEscalation: StuckEscalation | null; submit: Submit; onClose: () => void }) {
  const [guidance, setGuidance] = useState('');
  const [response, setResponse] = useState('');
  const [grantReference, setGrantReference] = useState('');
  const [confirmAvailability, setConfirmAvailability] = useState(false);
  const { busy, error, run } = useActionForm(submit);
  const activeOpen = controls.escalations.find(item => !item.resolvedAt) ?? openEscalation;
  const needsResponse = Boolean(openEscalation);
  const needsAvailConfirm = activeOpen?.blockerCategory === 'access_missing' || activeOpen?.blockerCategory === 'device_offline';
  const hasExistingGrant = Boolean(activeOpen?.grantReference);
  const blockedByLimit = controls.review.exhausted;
  const complete = Boolean(guidance.trim())
    && (!needsResponse || Boolean(response.trim()))
    && (!needsAvailConfirm || confirmAvailability || Boolean(grantReference.trim()) || hasExistingGrant);
  const noteId = useId();
  const confirmId = useId();
  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!complete || blockedByLimit) return;
    void run(`/tasks/${encodeURIComponent(taskId)}/resume`, {
      guidance: guidance.trim(),
      ...(needsResponse ? { response: response.trim() } : {}),
      ...(grantReference.trim() ? { grantReference: grantReference.trim() } : {}),
      ...(confirmAvailability ? { confirmAvailability: true } : {}),
    }, onClose);
  };
  return (
    <form className="task-review-controls-form" aria-label="Resume to To Do" onSubmit={onSubmit} aria-busy={busy}>
      {needsResponse ? (
        <Field label="Answer to the open escalation" hint={openEscalation ? `Question: ${openEscalation.question}` : undefined}>
          {(id, hintId) => <textarea id={id} aria-describedby={hintId} className="form-textarea" rows={2} required value={response} onChange={event => setResponse(event.target.value)} />}
        </Field>
      ) : null}
      {activeOpen?.blockerCategory === 'access_missing' && !hasExistingGrant ? (
        <Field label="Access grant reference">
          {id => <input id={id} className="form-input" type="text" placeholder="Grant or warrant reference authorizing access" value={grantReference} onChange={event => setGrantReference(event.target.value)} />}
        </Field>
      ) : null}
      {needsAvailConfirm ? (
        <label htmlFor={confirmId} className="task-review-controls-checkbox">
          <input id={confirmId} type="checkbox" checked={confirmAvailability} onChange={event => setConfirmAvailability(event.target.checked)} />
          <span>Confirmed required access or target device availability is online and ready for work</span>
        </label>
      ) : null}
      <Field label="Guidance for the worker">{id => <textarea id={id} className="form-textarea" rows={3} required value={guidance} onChange={event => setGuidance(event.target.value)} />}</Field>
      {blockedByLimit ? <p id={noteId} className="task-review-controls-hint" role="note">All {controls.review.limit} review attempts are used. Add review attempts before resuming.</p> : null}
      <ActionError message={error} />
      <div className="task-review-controls-form-actions">
        <Button type="button" variant="secondary" size="compact" onClick={onClose}>Cancel</Button>
        <Button type="submit" size="compact" disabled={busy || !complete || blockedByLimit} ariaDescribedBy={blockedByLimit ? noteId : undefined}>{busy ? 'Resuming…' : 'Resume to To Do'}</Button>
      </div>
    </form>
  );
}

export interface TaskReviewControlsPanelProps {
  taskId: string;
  /** Called after any successful action, so the page can refetch the Task. */
  onChanged?: () => void;
  /** The page may already render the counts in its own facts list. */
  showCounts?: boolean;
}

type OpenForm = null | 'raiseStuck' | 'extend' | 'resume' | { answer: string };

export function TaskReviewControlsPanel({ taskId, onChanged, showCounts = true }: TaskReviewControlsPanelProps) {
  const queryClient = useQueryClient();
  const query = useTaskReviewControls(taskId);
  const [openForm, setOpenForm] = useState<OpenForm>(null);
  const headingId = useId();

  const submit: Submit = async (path, body) => {
    try {
      const result = await postReviewControl(path, body);
      if (result.controls) queryClient.setQueryData(reviewControlsQueryKey(taskId), result.controls);
    } catch (error) {
      // A stale limit or status: show the server's words and read the current state.
      void queryClient.invalidateQueries({ queryKey: reviewControlsQueryKey(taskId) });
      throw error;
    }
    void queryClient.invalidateQueries({ queryKey: reviewControlsQueryKey(taskId) });
    void queryClient.invalidateQueries({ queryKey: ['task-detail', taskId] });
    onChanged?.();
  };

  if (query.isPending) return <p className="task-review-controls-muted">Checking review controls…</p>;
  if (query.isError || !query.data) {
    return <p className="task-review-controls-muted">Review controls unavailable: {query.error instanceof Error ? query.error.message : 'they could not be read.'}</p>;
  }
  const controls = query.data;
  const { review, runRetries, criteria, stuck, idle, shepherdRecovery, escalations, extensions, viewer } = controls;
  const openUnanswered = escalations.find(item => !item.resolvedAt && !item.response) ?? null;
  const close = () => setOpenForm(null);
  const refusals = (Object.keys(ACTION_LABELS) as ReviewControlAction[])
    .filter(key => viewer.refusals[key] && !viewer[({ raiseStuck: 'canRaiseStuck', respond: 'canRespond', extend: 'canExtend', resume: 'canResume' } as const)[key]])
    // "Answer" only means something while an escalation is waiting for one.
    .filter(key => key !== 'respond' || Boolean(openUnanswered));

  return (
    <div className="task-review-controls" aria-labelledby={headingId} role="group">
      <h4 id={headingId} className="sr-only">Review controls</h4>
      {showCounts ? (
        <dl className="task-review-controls-facts">
          <Fact term="Review attempts">{reviewAttemptsText(review)}</Fact>
          <Fact term="Run retries">{runRetriesText(runRetries)}</Fact>
        </dl>
      ) : null}
      {review.noPriorReview
        ? <p className="task-review-controls-muted" data-testid="review-no-prior">No prior review. No Verifier decision has been recorded for this Task.</p>
        : review.lastDecision ? (
          <p className="task-review-controls-muted">Last review: {review.lastDecision.decision} — {review.lastDecision.summary} ({when(review.lastDecision.at)}){review.lastDecision.charged ? '. Used one review attempt.' : '. Did not use a review attempt.'}</p>
        ) : null}

      {criteria.usingDefaultCriteria && (criteria.items?.length ?? 0) > 0 ? (
        <section className="task-review-controls-card" aria-label="Built-in default success criteria" data-testid="default-success-criteria-card">
          <h4>Built-in default success criteria</h4>
          <p className="task-review-controls-muted">No custom criteria are stored, so RelayHall applies built-in baseline criteria during review:</p>
          <ul className="task-review-controls-list">
            {criteria.items!.map((item, idx) => (
              <li key={idx}>{item}</li>
            ))}
          </ul>
          {criteria.viewerCanAdd ? (
            <p className="task-review-controls-hint">{criteria.howToAdd}</p>
          ) : null}
        </section>
      ) : criteria.missing ? (
        <section className="task-review-controls-card task-review-controls-card--warning" aria-label="Success criteria missing">
          <h4>Success criteria missing</h4>
          <p>No success criteria are stored for this Task, so a Verifier has nothing to check the work against.</p>
          <dl className="task-review-controls-prose-stack" data-layout="prose-stack">
            <ProseBlock term="How to add" tone="calm">{criteria.howToAdd}</ProseBlock>
            <ProseBlock term="Who can add">{criteria.whoCanAdd}</ProseBlock>
          </dl>
        </section>
      ) : null}

      {stuck ? (
        <section className="task-review-controls-card task-review-controls-card--stuck" aria-label="Why this Task is Stuck">
          <div className="task-review-controls-card-head">
            <h4>Why this Task is Stuck</h4>
            <p className="task-review-controls-origin" data-origin={stuck.origin}>{stuck.originLabel || STUCK_ORIGIN_LABELS[stuck.origin]}</p>
          </div>
          <dl className="task-review-controls-meta-strip" data-layout="meta-strip">
            <MetaChip term="Stuck since">{when(stuck.since)}</MetaChip>
            <MetaChip term="Decision owner">{stuck.owner ? principalLabel(stuck.owner) : 'No owner recorded'}</MetaChip>
            <MetaChip term="Review attempt used">{stuck.reviewConsumed ? 'Yes, this Stuck used one review attempt' : 'No review attempt was used'}</MetaChip>
          </dl>
          <dl className="task-review-controls-prose-stack" data-layout="prose-stack">
            <ProseBlock term="Decision needed" tone="emphasis">{stuck.decisionNeeded}</ProseBlock>
            <ProseBlock term="Latest blocker" tone="emphasis">{stuck.latestBlocker || 'No blocker was recorded'}</ProseBlock>
            <ProseBlock term="How to resume" tone="calm">{stuck.howToResume}</ProseBlock>
          </dl>
        </section>
      ) : null}

      {idle ? (
        <section className="task-review-controls-card task-review-controls-card--idle" aria-label="In Progress inactivity alert">
          <h4>In Progress: no recent activity</h4>
          <p>{idle.label} Since {when(idle.since)}.</p>
          <p className="task-review-controls-muted">This is an inactivity alert. The Task is not Stuck and no review attempt was used.</p>
        </section>
      ) : null}

      {shepherdRecovery ? (() => {
        const isDanger = shepherdRecovery.attemptsUsed >= shepherdRecovery.maxAttempts
          || (shepherdRecovery.attemptsUsed > 0 && shepherdRecovery.condition === 'human_decision_pending');
        const needsRecovery = !isDanger && (
          shepherdRecovery.eligibleForAttempt
          || shepherdRecovery.inCooldown
          || shepherdRecovery.condition === 'true_stuck'
          || shepherdRecovery.condition === 'inactivity_in_progress'
          || shepherdRecovery.condition === 'stalled_dispatch'
          || shepherdRecovery.attemptsUsed > 0
        );
        const shepherdCardClass = [
          'task-review-controls-card',
          'task-review-controls-shepherd',
          isDanger ? 'task-review-controls-shepherd--danger' : needsRecovery ? 'task-review-controls-shepherd--recovery' : '',
        ].filter(Boolean).join(' ');
        const harnessTag = shepherdRecovery.preflight.assignedShepherd.harness
          && shepherdRecovery.preflight.assignedShepherd.harness !== 'unassigned'
          ? ` (${shepherdRecovery.preflight.assignedShepherd.harness})`
          : '';
        return (
        <section className={shepherdCardClass} aria-label="Shepherd recovery" data-testid="shepherd-recovery-section">
          <div className="task-review-controls-shepherd-head">
            <h4>Shepherd recovery</h4>
            {showCounts ? (
              <span className="task-review-controls-origin" data-testid="shepherd-attempts-counter">{shepherdRecoveryText(shepherdRecovery)}</span>
            ) : null}
          </div>
          <dl className="task-review-controls-meta-strip" data-layout="meta-strip">
            <MetaChip term="Work condition">{shepherdRecovery.conditionLabel}</MetaChip>
            <MetaChip term="Liveness">{shepherdRecovery.preflight.livenessState}{shepherdRecovery.preflight.activeLease ? ` (active ${shepherdRecovery.preflight.activeLease.harness} lease)` : ''}</MetaChip>
            <MetaChip term="Assigned Shepherd">{shepherdRecovery.preflight.assignedShepherd.handle ? `@${shepherdRecovery.preflight.assignedShepherd.handle}` : 'None'}{harnessTag}</MetaChip>
            {shepherdRecovery.cooldownUntil ? <MetaChip term="Cooldown until">{when(shepherdRecovery.cooldownUntil)}</MetaChip> : null}
            {shepherdRecovery.lastAckAt ? <MetaChip term="Last poll/ack">{when(shepherdRecovery.lastAckAt)} (non-counting)</MetaChip> : null}
          </dl>
          <dl className="task-review-controls-prose-stack" data-layout="prose-stack">
            <ProseBlock term="Remaining blocker" tone={shepherdRecovery.remainingBlocker ? 'emphasis' : 'calm'}>{shepherdRecovery.remainingBlocker || 'None recorded'}</ProseBlock>
            <ProseBlock term="Next eligible action" tone="calm">{shepherdRecovery.nextEligibleAction || 'No recovery attempt eligible'}</ProseBlock>
          </dl>
          {shepherdRecovery.preflight.currentAuthority.reasonsBlocked.length ? (
            <ul className="task-review-controls-refusals" aria-label="Recovery safety gates">
              {shepherdRecovery.preflight.currentAuthority.reasonsBlocked.map((msg, idx) => <li key={idx}>{msg}</li>)}
            </ul>
          ) : null}
          {shepherdRecovery.attempts.length ? (
            <ol className="task-review-controls-list" aria-label="Shepherd recovery attempt history">
              {shepherdRecovery.attempts.map(attempt => (
                <li key={attempt.id} className="task-review-controls-item">
                  <p className="task-review-controls-extension-head">Attempt {attempt.attemptNo}/{shepherdRecovery.maxAttempts} · {RECOVERY_ACTION_LABELS[attempt.actionKind]} · {attempt.outcome}</p>
                  <dl className="task-review-controls-meta-strip" data-layout="meta-strip">
                    <MetaChip term="When">{when(attempt.createdAt)}</MetaChip>
                  </dl>
                  <dl className="task-review-controls-prose-stack" data-layout="prose-stack">
                    <ProseBlock term="Summary">{attempt.summary}</ProseBlock>
                    {attempt.question ? <ProseBlock term="Question" tone="emphasis">{attempt.question}</ProseBlock> : null}
                    {attempt.remainingBlocker ? <ProseBlock term="Remaining blocker" tone="emphasis">{attempt.remainingBlocker}</ProseBlock> : null}
                    {attempt.nextEligibleAction ? <ProseBlock term="Next action" tone="calm">{attempt.nextEligibleAction}</ProseBlock> : null}
                  </dl>
                </li>
              ))}
            </ol>
          ) : (
            <p className="task-review-controls-hint">No Shepherd recovery attempt recorded for the current episode. Polls and acknowledgements never count against the 3-attempt limit.</p>
          )}
        </section>
        );
      })() : null}

      {escalations.length ? (
        <section className="task-review-controls-list-section" aria-label="Stuck escalations">
          <h4>Stuck escalations</h4>
          <ol className="task-review-controls-list">
            {escalations.map(item => (
              <li key={item.id} className="task-review-controls-item">
                <dl className="task-review-controls-meta-strip" data-layout="meta-strip">
                  {item.blockerCategory ? <MetaChip term="Blocker category">{item.blockerCategory}</MetaChip> : null}
                  <MetaChip term="Raised">{principalLabel(item.raisedBy)}, {when(item.raisedAt)}</MetaChip>
                  {item.resolvedAt ? <MetaChip term="Resolved">{principalLabel(item.resolvedBy)}, {when(item.resolvedAt)}</MetaChip> : null}
                  {item.grantReference ? <MetaChip term="Grant reference">{item.grantReference}</MetaChip> : null}
                </dl>
                <dl className="task-review-controls-prose-stack" data-layout="prose-stack">
                  <ProseBlock term="Question" tone="emphasis">{item.question}</ProseBlock>
                  <ProseBlock term="Reason">{item.reason}</ProseBlock>
                  <ProseBlock term="Evidence">{item.evidence}</ProseBlock>
                  <ProseBlock term="Safe next step" tone="calm">{item.safeNextStep}</ProseBlock>
                  {item.requiredAuthorityHint ? <ProseBlock term="Required authority / device">{item.requiredAuthorityHint}</ProseBlock> : null}
                  <ProseBlock term="Owner response" tone={item.response ? 'emphasis' : 'calm'}>{item.response ? `${item.response} (${principalLabel(item.respondedBy)}, ${when(item.respondedAt)})` : 'Awaiting owner response'}</ProseBlock>
                  {item.supportGuidance ? <ProseBlock term="Support guidance" tone="calm">{item.supportGuidance}</ProseBlock> : null}
                </dl>
                {viewer.canRespond && !item.resolvedAt && !item.response ? (
                  typeof openForm === 'object' && openForm?.answer === item.id
                    ? <AnswerForm taskId={taskId} escalation={item} submit={submit} onClose={close} />
                    : <div className="task-review-controls-action-row"><Button variant="secondary" size="compact" onClick={() => setOpenForm({ answer: item.id })}>Answer</Button></div>
                ) : null}
              </li>
            ))}
          </ol>
        </section>
      ) : null}

      {extensions.length ? (
        <section className="task-review-controls-list-section" aria-label="Review limit extensions">
          <h4>Review limit extensions</h4>
          <ol className="task-review-controls-list">
            {extensions.map(item => (
              <li key={item.id} className="task-review-controls-item">
                <p className="task-review-controls-extension-head">Limit {item.priorLimit} → {item.newLimit} · {item.attemptsUsed} used · remaining {item.remainingBefore} → {item.remainingAfter}</p>
                <dl className="task-review-controls-meta-strip" data-layout="meta-strip">
                  <MetaChip term="By">{principalLabel(item.actor)} via {channelLabel(item.channel)}{item.instructedBy ? `, instructed by ${principalLabel(item.instructedBy)}` : ''}</MetaChip>
                  <MetaChip term="When">{when(item.createdAt)}</MetaChip>
                </dl>
                <dl className="task-review-controls-prose-stack" data-layout="prose-stack">
                  <ProseBlock term="Reason">{item.reason}</ProseBlock>
                  {item.guidance ? <ProseBlock term="Guidance" tone="calm">{item.guidance}</ProseBlock> : null}
                  {item.instruction ? <ProseBlock term="Instruction" tone="calm">{item.instruction}</ProseBlock> : null}
                </dl>
              </li>
            ))}
          </ol>
        </section>
      ) : null}

      {(viewer.canRaiseStuck || viewer.canExtend || viewer.canResume || refusals.length) ? (
        <section className="task-review-controls-actions" aria-label="Review actions">
          <div className="task-review-controls-action-row">
            {viewer.canRaiseStuck ? <Button variant="secondary" size="compact" ariaExpanded={openForm === 'raiseStuck'} onClick={() => setOpenForm(openForm === 'raiseStuck' ? null : 'raiseStuck')}>Mark Stuck…</Button> : null}
            {viewer.canExtend ? <Button variant="secondary" size="compact" ariaExpanded={openForm === 'extend'} onClick={() => setOpenForm(openForm === 'extend' ? null : 'extend')}>Add review attempts…</Button> : null}
            {viewer.canResume ? <Button variant="secondary" size="compact" ariaExpanded={openForm === 'resume'} onClick={() => setOpenForm(openForm === 'resume' ? null : 'resume')}>Resume to To Do…</Button> : null}
          </div>
          {openForm === 'raiseStuck' && viewer.canRaiseStuck ? <MarkStuckForm taskId={taskId} submit={submit} onClose={close} /> : null}
          {openForm === 'extend' && viewer.canExtend ? <ExtendForm taskId={taskId} controls={controls} submit={submit} onClose={close} /> : null}
          {openForm === 'resume' && viewer.canResume ? <ResumeForm taskId={taskId} controls={controls} openEscalation={openUnanswered} submit={submit} onClose={close} /> : null}
          {refusals.length ? (
            <ul className="task-review-controls-refusals" aria-label="Unavailable review actions">
              {refusals.map(key => <li key={key}><strong>{ACTION_LABELS[key]}:</strong> {viewer.refusals[key]}</li>)}
            </ul>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}
