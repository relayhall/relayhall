/**
 * ApprovalsBatchReviewPage - "Approve selected" (design W95 v1.4 sections 4.2
 * and 4.4; owner ruling E988, Q4 A: board requests, grants, ownership and
 * access changes, and Verifier changes flagged red).
 *
 * The hub sends up to 10 ticked requests here. Every one is shown in full,
 * one after another, with a red line on any item that removes review from a
 * Task or names its own requester (or the Task's Assignee) as Verifier. Only
 * when all of them have rendered is "Sign in once and approve these N"
 * enabled. The sign-in is bound to a manifest of exactly these requests and
 * the server's digest of each as shown here; then each is approved on its own,
 * in order, and the page says which were approved and which were not, and why.
 *
 * THE PAGE DECIDES NOTHING. The board judges the switch, the cap, the class of
 * each request, its digest and the binding, at the sign-in and again at each
 * approval. A request that changed after it was shown is refused and stays
 * waiting; nothing is retried with its token.
 *
 * nginx serves this URL with `frame-ancestors 'none'` and `X-Frame-Options:
 * DENY`, as it serves the CLI hand-off page: no page can frame it, the
 * dashboard included.
 */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, ListChecks } from 'lucide-react';
import { Button } from '../components/Button';
import { StepUpDialog } from '../components/access/StepUpDialog';
import { StepUpRequestView } from '../components/approvals/StepUpRequestView';
import { approvalKind, approvalKindLabel, type ApprovalItem } from '../components/approvals/approvals';
import { changeTargetLabel } from '../components/approvals/ChangeRequestDetail';
import { authenticatedFetch } from '../utils/auth';
import { APPROVAL_BATCH_MAX, manifestHash, type BatchManifestItem } from '../utils/approvalBatch';
import './ApprovalsBatchReviewPage.css';

const API_BASE = import.meta.env.VITE_API_BASE_URL || '/api';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export { APPROVALS_BATCH_REVIEW_ROUTE } from '../utils/approvalBatch';

/**
 * Round-1 B1: the page renders only at the one spelling nginx serves with
 * `frame-ancestors 'none'` and DENY (`…/approvals-batch-review/`, one slash
 * each). The router also matches other spellings; a future route or proxy
 * change must not quietly render the page under the dashboard's own policy.
 */
export function servedOnDenyPath(pathname: string): boolean {
  return /\/approvals-batch-review\/$/.test(pathname) && !pathname.includes('//');
}

/** The ids the hub asked to review, in its order, distinct, well-formed. */
export function reviewIds(search: string): string[] {
  const raw = new URLSearchParams(search).get('ids') ?? '';
  return [...new Set(raw.split(',').map((id) => id.trim().toLowerCase()).filter((id) => UUID.test(id)))];
}

/** How the summary names one request: who asked, and for what. */
function subjectOf(item: ApprovalItem | undefined): string {
  if (!item) return 'a request';
  const what = item.change ? changeTargetLabel(item.change.targetType) : approvalKindLabel(approvalKind(item));
  return `${item.requesterHandle ?? item.requesterPrincipalId}: ${what}`;
}

type Load =
  | { status: 'loading' }
  | { status: 'problem'; text: string }
  | { status: 'ready'; items: ApprovalItem[]; missing: number };

interface Outcome { approvalId: string; approved: boolean; reason: string | null }

const REFUSAL_WORDS: Record<string, string> = {
  APPROVAL_CHANGED_SINCE_SHOWN: 'changed after you reviewed it',
  APPROVAL_NOT_PENDING: 'was already decided',
  STEP_UP_REQUIRED: 'could not be approved with this sign-in',
};

export const ApprovalsBatchReviewPage: React.FC = () => {
  const ids = useMemo(() => reviewIds(window.location.search), []);
  const [load, setLoad] = useState<Load>({ status: 'loading' });
  const [signingIn, setSigningIn] = useState<{ manifest: BatchManifestItem[]; hash: string } | null>(null);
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
      if (ids.length === 0) { setLoad({ status: 'problem', text: 'No requests were selected. Go back to Approvals and tick the ones to approve.' }); return; }
      if (ids.length > APPROVAL_BATCH_MAX) { setLoad({ status: 'problem', text: `At most ${APPROVAL_BATCH_MAX} requests can be approved with one sign-in.` }); return; }
      try {
        const response = await authenticatedFetch(`${API_BASE}/approvals?view=hub&status=pending`, { cache: 'no-store' });
        const data = await response.json();
        if (!live) return;
        if (!response.ok || !Array.isArray(data?.approvals)) { setLoad({ status: 'problem', text: 'The requests could not be read. Reload this page.' }); return; }
        const byId = new Map((data.approvals as ApprovalItem[]).map((item) => [String(item.id).toLowerCase(), item]));
        const items = ids.map((id) => byId.get(id)).filter((item): item is ApprovalItem => Boolean(item && item.stepUpOffer?.batch));
        setLoad({ status: 'ready', items, missing: ids.length - items.length });
      } catch {
        if (live) setLoad({ status: 'problem', text: 'The requests could not be read. Reload this page.' });
      }
    })();
    return () => { live = false; };
  }, [ids]);

  useEffect(() => { if (outcomes) headingRef.current?.focus(); }, [outcomes]);

  const items = load.status === 'ready' ? load.items : [];
  const ready = load.status === 'ready' && items.length > 0 && load.missing === 0 && !outcomes;

  const signIn = async () => {
    const manifest = items.map((item) => ({ approvalId: String(item.id), decisionDigest: item.stepUpOffer!.decisionDigest }));
    setSigningIn({ manifest, hash: await manifestHash(manifest) });
  };

  const approveAll = async (tokens: Array<{ approvalId: string; stepUpToken: string }>) => {
    setSigningIn(null);
    setWorking(true);
    const results: Outcome[] = [];
    for (const token of tokens) {
      try {
        const response = await authenticatedFetch(`${API_BASE}/approvals/${token.approvalId}/approve`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ stepUpToken: token.stepUpToken }),
        });
        const data = await response.json().catch(() => ({}));
        results.push(response.ok && data?.success !== false
          ? { approvalId: token.approvalId, approved: true, reason: null }
          : { approvalId: token.approvalId, approved: false, reason: REFUSAL_WORDS[String(data?.code)] ?? String(data?.message ?? 'was refused') });
      } catch {
        results.push({ approvalId: token.approvalId, approved: false, reason: 'could not be sent' });
      }
    }
    setOutcomes(results);
    setWorking(false);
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
            <h1 id="abr-problem-title" className="abr-title">Nothing to approve here</h1>
            <p>{load.text}</p>
          </div>
        </section>
      </div>
    );
  }

  const approvedCount = outcomes ? outcomes.filter((o) => o.approved).length : 0;
  const itemById = new Map(items.map((item) => [String(item.id), item]));
  return (
    <div className="abr-page">
      <section className="abr-card" aria-labelledby="abr-title">
        <h1 id="abr-title" ref={headingRef} tabIndex={-1} className="abr-title">
          <ListChecks size={24} aria-hidden="true" /> {outcomes ? `Approved ${approvedCount} of ${outcomes.length}` : `Review ${items.length} selected`}
        </h1>
        {load.missing > 0 && !outcomes && (
          <p className="abr-problem" role="alert">
            {load.missing === 1 ? 'One selected request is' : `${load.missing} selected requests are`} no longer waiting or cannot be approved together. Go back to Approvals and select again.
          </p>
        )}
        {outcomes && outcomes.some((o) => !o.approved) && (
          <ul className="abr-outcomes" aria-label="Not approved">
            {outcomes.filter((o) => !o.approved).map((o) => (
              <li key={o.approvalId}>
                Not approved: &ldquo;{subjectOf(itemById.get(o.approvalId))}&rdquo; {o.reason}; it is still waiting.
              </li>
            ))}
          </ul>
        )}
        {!outcomes && (
          <>
            <ol className="abr-items">
              {items.map((item) => <li key={item.id}><StepUpRequestView approval={item} /></li>)}
            </ol>
            <div className="abr-actions">
              <Button variant="secondary" size="compact" onClick={() => window.location.assign('/dashboard/approvals')}>Back to Approvals</Button>
              <Button variant="primary" size="compact" disabled={!ready || working || signingIn !== null} onClick={() => { void signIn(); }}>
                {working ? 'Approving…' : `Sign in once and approve these ${items.length}`}
              </Button>
            </div>
          </>
        )}
        {outcomes && (
          <div className="abr-actions">
            <Button variant="primary" size="compact" onClick={() => window.location.assign('/dashboard/approvals')}>Back to Approvals</Button>
          </div>
        )}
      </section>
      {signingIn && (
        <StepUpDialog
          action="approval.decide_batch"
          targetId={signingIn.hash}
          description={`Approve these ${signingIn.manifest.length} requests, exactly as shown on this page.`}
          batch={{ manifest: signingIn.manifest, onTokens: (tokens) => { void approveAll(tokens); } }}
          onToken={() => undefined}
          onCancel={() => setSigningIn(null)}
        />
      )}
    </div>
  );
};
