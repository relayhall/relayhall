/**
 * ApprovalsBatchReviewPage - Unified batch & mixed review ("Approve selected" /
 * "Deny selected", design E1497 / E1498 & W95 v1.4).
 *
 * Uses the exact same `UnifiedApprovalReviewCard` component (7-section order,
 * 3-column `Now | Requested | You approve` diff table, collapsed unchanged items,
 * standing + Access Map links, and downward narrowing / denial reason controls)
 * as the single-item Approvals queue.
 *
 * Client partition execution (`5.5` §2 Q1 & Q3):
 *   1. Unedited `Approve` cards eligible for `stepUpOffer.batch === true` run
 *      through ONE `approval.decide_batch` sign-in bound to `manifestHash`.
 *   2. Edited `Approve` cards, `H`-class `Approve` cards, and `Deny` cards step
 *      cleanly through sequential interactive `approval.decide` confirmations.
 *   3. `Skip` cards stay pending untouched.
 *
 * nginx serves this URL with `frame-ancestors 'none'` and `X-Frame-Options: DENY`.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, ListChecks } from 'lucide-react';
import type { Principal } from '../types/task';
import { Button } from '../components/Button';
import { StepUpDialog } from '../components/access/StepUpDialog';
import { StepUpRequestView } from '../components/approvals/StepUpRequestView';
import { approvalKind, approvalKindLabel, type ApprovalItem } from '../components/approvals/approvals';
import { changeTargetLabel } from '../components/approvals/ChangeRequestDetail';
import {
  UnifiedApprovalReviewCard,
  type CardBatchAction,
  type UnifiedBatchCardState,
} from '../components/approvals/UnifiedApprovalReviewCard';
import { authenticatedFetch } from '../utils/auth';
import {
  APPROVAL_BATCH_MAX,
  manifestHash,
  type BatchManifestItem,
} from '../utils/approvalBatch';
import './ApprovalsBatchReviewPage.css';

const API_BASE = import.meta.env.VITE_API_BASE_URL || '/api';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export { APPROVALS_BATCH_REVIEW_ROUTE } from '../utils/approvalBatch';

export function servedOnDenyPath(pathname: string): boolean {
  return /\/approvals-batch-review\/$/.test(pathname) && !pathname.includes('//');
}

export function reviewIds(search: string): string[] {
  const raw = new URLSearchParams(search).get('ids') ?? '';
  return [...new Set(raw.split(',').map((id) => id.trim().toLowerCase()).filter((id) => UUID.test(id)))];
}

export function reviewInitialIntent(search: string): CardBatchAction {
  return new URLSearchParams(search).get('intent') === 'deny' ? 'deny' : 'approve';
}

function subjectOf(item: ApprovalItem | undefined): string {
  if (!item) return 'a request';
  const what = item.change ? changeTargetLabel(item.change.targetType) : approvalKindLabel(approvalKind(item));
  return `${item.requesterHandle ?? item.requesterPrincipalId}: ${what}`;
}

type Load =
  | { status: 'loading' }
  | { status: 'problem'; text: string }
  | { status: 'ready'; items: ApprovalItem[]; missing: number };

interface Outcome {
  approvalId: string;
  decision: 'approve' | 'deny' | 'skip';
  succeeded: boolean;
  reason: string | null;
}

const REFUSAL_WORDS: Record<string, string> = {
  APPROVAL_CHANGED_SINCE_SHOWN: 'changed after you reviewed it',
  APPROVAL_NOT_PENDING: 'was already decided',
  EDIT_STALE: 'lapsed because the Task or Connector changed since filing',
  STEP_UP_REQUIRED: 'could not be decided with this sign-in',
};

interface BatchSignInState {
  manifest: BatchManifestItem[];
  hash: string;
  batchItems: ApprovalItem[];
  interactiveAfter: Array<{ item: ApprovalItem; state: UnifiedBatchCardState }>;
}

interface InteractiveQueueState {
  queue: Array<{ item: ApprovalItem; state: UnifiedBatchCardState }>;
  index: number;
  priorOutcomes: Outcome[];
}

export const ApprovalsBatchReviewPage: React.FC = () => {
  const ids = useMemo(() => reviewIds(window.location.search), []);
  const initialIntent = useMemo(() => reviewInitialIntent(window.location.search), []);
  const emptyPrincipals = useMemo(() => new Map<string, Principal>(), []);
  const [load, setLoad] = useState<Load>({ status: 'loading' });
  const [cardStates, setCardStates] = useState<Record<string, UnifiedBatchCardState>>({});
  const [signingInBatch, setSigningInBatch] = useState<BatchSignInState | null>(null);
  const [interactiveQueue, setInteractiveQueue] = useState<InteractiveQueueState | null>(null);
  const [outcomes, setOutcomes] = useState<Outcome[] | null>(null);
  const [working, setWorking] = useState(false);
  const headingRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    let live = true;
    (async () => {
      if (!servedOnDenyPath(window.location.pathname)) {
        setLoad({ status: 'problem', text: 'Open the review from Approvals: this address cannot show it.' });
        return;
      }
      if (ids.length === 0) {
        setLoad({ status: 'problem', text: 'No requests were selected. Go back to Approvals and tick the ones to review.' });
        return;
      }
      if (ids.length > APPROVAL_BATCH_MAX) {
        setLoad({ status: 'problem', text: `At most ${APPROVAL_BATCH_MAX} requests can be reviewed together.` });
        return;
      }
      try {
        const response = await authenticatedFetch(`${API_BASE}/approvals?view=hub&status=pending`, { cache: 'no-store' });
        const data = await response.json();
        if (!live) return;
        if (!response.ok || !Array.isArray(data?.approvals)) {
          setLoad({ status: 'problem', text: 'The requests could not be read. Reload this page.' });
          return;
        }
        const byId = new Map((data.approvals as ApprovalItem[]).map((item) => [String(item.id).toLowerCase(), item]));
        const items = ids
          .map((id) => byId.get(id))
          .filter((item): item is ApprovalItem => Boolean(item && item.status === 'pending' && item.decidable !== false));
        setLoad({ status: 'ready', items, missing: ids.length - items.length });
      } catch {
        if (live) setLoad({ status: 'problem', text: 'The requests could not be read. Reload this page.' });
      }
    })();
    return () => { live = false; };
  }, [ids]);

  useEffect(() => {
    if (outcomes) headingRef.current?.focus();
  }, [outcomes]);

  const handleCardStateChange = useCallback((approvalId: string, state: UnifiedBatchCardState) => {
    setCardStates((prev) => {
      const existing = prev[approvalId];
      if (
        existing &&
        existing.action === state.action &&
        existing.denialReason === state.denialReason &&
        existing.valid === state.valid &&
        existing.narrowed === state.narrowed &&
        existing.canUseBatchSignIn === state.canUseBatchSignIn &&
        existing.payload.description === state.payload.description &&
        JSON.stringify(existing.payload.body) === JSON.stringify(state.payload.body)
      ) {
        return prev;
      }
      return { ...prev, [approvalId]: state };
    });
  }, []);

  const items = load.status === 'ready' ? load.items : [];
  const activePartition = useMemo(() => {
    const batchItems: ApprovalItem[] = [];
    const interactiveItems: Array<{ item: ApprovalItem; state: UnifiedBatchCardState }> = [];
    const skippedItems: ApprovalItem[] = [];
    let allValid = true;
    for (const item of items) {
      const state = cardStates[item.id];
      if (!state) continue;
      if (state.action === 'skip') {
        skippedItems.push(item);
        continue;
      }
      if (!state.valid) allValid = false;
      if (state.action === 'approve' && state.canUseBatchSignIn) {
        batchItems.push(item);
      } else {
        interactiveItems.push({ item, state });
      }
    }
    return {
      batchItems,
      interactiveItems,
      skippedItems,
      allValid,
      decidedCount: batchItems.length + interactiveItems.length,
    };
  }, [items, cardStates]);

  const ready =
    load.status === 'ready' &&
    items.length > 0 &&
    load.missing === 0 &&
    !outcomes &&
    Object.keys(cardStates).length >= items.length &&
    activePartition.decidedCount > 0 &&
    activePartition.allValid;

  const startExecution = async () => {
    const skippedOutcomes: Outcome[] = activePartition.skippedItems.map((item) => ({
      approvalId: item.id,
      decision: 'skip',
      succeeded: true,
      reason: null,
    }));
    if (activePartition.batchItems.length > 0) {
      const manifest: BatchManifestItem[] = activePartition.batchItems.map((item) => ({
        approvalId: String(item.id),
        decisionDigest: item.stepUpOffer!.decisionDigest,
      }));
      const hash = await manifestHash(manifest);
      setSigningInBatch({
        manifest,
        hash,
        batchItems: activePartition.batchItems,
        interactiveAfter: activePartition.interactiveItems,
      });
      return;
    }
    if (activePartition.interactiveItems.length > 0) {
      setInteractiveQueue({
        queue: activePartition.interactiveItems,
        index: 0,
        priorOutcomes: skippedOutcomes,
      });
    }
  };

  const executeBatchTokens = async (
    tokens: Array<{ approvalId: string; stepUpToken: string }>,
    batchState: BatchSignInState,
  ) => {
    setSigningInBatch(null);
    setWorking(true);
    const results: Outcome[] = activePartition.skippedItems.map((item) => ({
      approvalId: item.id,
      decision: 'skip',
      succeeded: true,
      reason: null,
    }));
    for (const token of tokens) {
      try {
        const response = await authenticatedFetch(`${API_BASE}/approvals/${token.approvalId}/approve`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ stepUpToken: token.stepUpToken }),
        });
        const data = await response.json().catch(() => ({}));
        results.push(
          response.ok && data?.success !== false
            ? { approvalId: token.approvalId, decision: 'approve', succeeded: true, reason: null }
            : {
                approvalId: token.approvalId,
                decision: 'approve',
                succeeded: false,
                reason: REFUSAL_WORDS[String(data?.code)] ?? String(data?.message ?? 'was refused'),
              },
        );
      } catch {
        results.push({ approvalId: token.approvalId, decision: 'approve', succeeded: false, reason: 'could not be sent' });
      }
    }
    setWorking(false);
    if (batchState.interactiveAfter.length > 0) {
      setInteractiveQueue({
        queue: batchState.interactiveAfter,
        index: 0,
        priorOutcomes: results,
      });
    } else {
      setOutcomes(results);
    }
  };

  const executeInteractiveToken = async (stepUpToken: string) => {
    if (!interactiveQueue) return;
    const current = interactiveQueue.queue[interactiveQueue.index];
    const remainingIndex = interactiveQueue.index + 1;
    const prior = interactiveQueue.priorOutcomes;
    const queueRef = interactiveQueue.queue;
    setInteractiveQueue(null);
    setWorking(true);
    let outcome: Outcome;
    try {
      const response = await authenticatedFetch(
        `${API_BASE}/approvals/${current.item.id}/${current.state.payload.decision}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...current.state.payload.body, stepUpToken }),
        },
      );
      const data = await response.json().catch(() => ({}));
      outcome =
        response.ok && data?.success !== false
          ? { approvalId: current.item.id, decision: current.state.payload.decision, succeeded: true, reason: null }
          : {
              approvalId: current.item.id,
              decision: current.state.payload.decision,
              succeeded: false,
              reason: REFUSAL_WORDS[String(data?.code)] ?? String(data?.message ?? 'was refused'),
            };
    } catch {
      outcome = {
        approvalId: current.item.id,
        decision: current.state.payload.decision,
        succeeded: false,
        reason: 'could not be sent',
      };
    }
    setWorking(false);
    const updatedOutcomes = [...prior, outcome];
    if (remainingIndex < queueRef.length) {
      setInteractiveQueue({
        queue: queueRef,
        index: remainingIndex,
        priorOutcomes: updatedOutcomes,
      });
    } else {
      setOutcomes(updatedOutcomes);
    }
  };

  if (load.status === 'loading') {
    return <div className="abr-page"><p role="status">Loading the selected requests&hellip;</p></div>;
  }
  if (load.status === 'problem') {
    return (
      <div className="abr-page">
        <section className="abr-card abr-card--problem" aria-labelledby="abr-problem-title">
          <AlertTriangle size={24} aria-hidden="true" />
          <div>
            <h1 id="abr-problem-title" className="abr-title">Nothing to review here</h1>
            <p>{load.text}</p>
          </div>
        </section>
      </div>
    );
  }

  const itemById = new Map(items.map((item) => [String(item.id), item]));
  const approvedDone = outcomes ? outcomes.filter((o) => o.decision === 'approve' && o.succeeded).length : 0;
  const deniedDone = outcomes ? outcomes.filter((o) => o.decision === 'deny' && o.succeeded).length : 0;
  const skippedDone = outcomes ? outcomes.filter((o) => o.decision === 'skip').length : 0;
  const failedOutcomes = outcomes ? outcomes.filter((o) => o.decision !== 'skip' && !o.succeeded) : [];
  const decidedOutcomesTotal = outcomes ? outcomes.filter((o) => o.decision !== 'skip').length : 0;

  const settled = Object.keys(cardStates).length >= items.length;
  const onlyBatchApprove = settled
    ? activePartition.batchItems.length === items.length &&
      activePartition.interactiveItems.length === 0 &&
      activePartition.skippedItems.length === 0
    : initialIntent === 'approve' && items.every((i) => i.stepUpOffer?.batch === true);

  const summaryButtonLabel = working
    ? 'Confirming…'
    : onlyBatchApprove
      ? `Sign in once and approve these ${items.length}`
      : `Confirm ${activePartition.decidedCount} decision${activePartition.decidedCount === 1 ? '' : 's'}`;

  const currentInteractive = interactiveQueue ? interactiveQueue.queue[interactiveQueue.index] : null;
  const currentInteractiveGrace =
    currentInteractive &&
    currentInteractive.state.payload.decision === 'approve' &&
    !currentInteractive.state.narrowed &&
    currentInteractive.item.stepUpOffer?.grace === true
      ? currentInteractive.item.stepUpOffer
      : null;

  return (
    <div className="abr-page">
      <section className="abr-card" aria-labelledby="abr-title">
        <h1 id="abr-title" ref={headingRef} tabIndex={-1} className="abr-title">
          <ListChecks size={24} aria-hidden="true" />{' '}
          {outcomes
            ? deniedDone === 0 && skippedDone === 0
              ? `Approved ${approvedDone} of ${decidedOutcomesTotal}`
              : `Completed: ${approvedDone} approved, ${deniedDone} denied${skippedDone > 0 ? `, ${skippedDone} skipped` : ''}`
            : `Review ${items.length} selected`}
        </h1>

        {load.missing > 0 && !outcomes && (
          <p className="abr-problem" role="alert">
            {load.missing === 1 ? 'One selected request is' : `${load.missing} selected requests are`} no longer waiting or cannot be decided by this session. Go back to Approvals and select again.
          </p>
        )}

        {interactiveQueue && (
          <p role="status">
            Confirming item {interactiveQueue.index + 1} of {interactiveQueue.queue.length}&hellip;
          </p>
        )}

        {outcomes && failedOutcomes.length > 0 && (
          <ul className="abr-outcomes" aria-label="Not decided">
            {failedOutcomes.map((o) => (
              <li key={o.approvalId}>
                Not decided: &ldquo;{subjectOf(itemById.get(o.approvalId))}&rdquo; {o.reason}; it is still waiting.
              </li>
            ))}
          </ul>
        )}

        {!outcomes && (
          <>
            <ol className="abr-items">
              {items.map((item) => (
                <li key={item.id}>
                  <UnifiedApprovalReviewCard
                    approval={item}
                    principalById={emptyPrincipals}
                    mode="batch"
                    mayDecide={true}
                    busy={working}
                    initialBatchAction={initialIntent}
                    onBatchStateChange={handleCardStateChange}
                  />
                </li>
              ))}
            </ol>
            <div className="abr-actions">
              <Button variant="secondary" size="compact" onClick={() => window.location.assign('/dashboard/approvals')}>
                Back to Approvals
              </Button>
              <Button
                variant="primary"
                size="compact"
                disabled={!ready || working || signingInBatch !== null || interactiveQueue !== null}
                onClick={() => { void startExecution(); }}
              >
                {summaryButtonLabel}
              </Button>
            </div>
          </>
        )}

        {outcomes && (
          <div className="abr-actions">
            <Button variant="primary" size="compact" onClick={() => window.location.assign('/dashboard/approvals')}>
              Back to Approvals
            </Button>
          </div>
        )}
      </section>

      {signingInBatch && (
        <StepUpDialog
          action="approval.decide_batch"
          targetId={signingInBatch.hash}
          description={`Approve these ${signingInBatch.manifest.length} requests, exactly as shown on this page.`}
          batch={{
            manifest: signingInBatch.manifest,
            onTokens: (tokens) => { void executeBatchTokens(tokens, signingInBatch); },
          }}
          onToken={() => undefined}
          onCancel={() => setSigningInBatch(null)}
        />
      )}

      {currentInteractive && interactiveQueue && (
        <StepUpDialog
          action="approval.decide"
          targetId={currentInteractive.item.id}
          description={`Confirming item ${interactiveQueue.index + 1} of ${interactiveQueue.queue.length}: ${currentInteractive.state.payload.description}`}
          {...(currentInteractiveGrace
            ? {
                grace: {
                  decisionDigest: currentInteractiveGrace.decisionDigest,
                  request: <StepUpRequestView approval={currentInteractive.item} />,
                },
              }
            : {})}
          onToken={(token) => { void executeInteractiveToken(token); }}
          onCancel={() => {
            const cancelledOutcomes: Outcome[] = interactiveQueue.queue
              .slice(interactiveQueue.index)
              .map((entry) => ({
                approvalId: entry.item.id,
                decision: entry.state.payload.decision,
                succeeded: false,
                reason: 'cancelled during step-up confirmation',
              }));
            setInteractiveQueue(null);
            setOutcomes([...interactiveQueue.priorOutcomes, ...cancelledOutcomes]);
          }}
        />
      )}
    </div>
  );
};
