import { useState } from 'react';
import { AlertTriangle, ListFilter } from 'lucide-react';
import { Button } from '../Button';
import { BulkItemsModal } from './BulkItemsModal';
import { computeBulkAfterState, formatBulkStateSummary, type ApprovalItem } from './approvals';
import './ChangeRequests.css';
import { ScrollTable } from '../ui/ScrollTable';

function formatFlagLabel(code: string): string {
  switch (code) {
    case 'VERIFIER_IN_GUARD_CHAIN':
    case 'guardChainConflictCount':
      return 'Verifier is in task guard chain G(Task)';
    case 'CLAIMANT_VERIFIER_CONFLICT':
    case 'assigneeAsVerifierCount':
      return 'Verifier equals task claimant / assignee';
    case 'VERIFICATION_NONE_TASK_STARTED':
      return 'Verification-none disabled on already-started tasks';
    case 'removesReviewCount':
      return 'Removes verification requirement (verificationNone)';
    case 'removesVerifierCount':
      return 'Removes existing Verifier assignment';
    case 'requesterAsVerifierCount':
      return 'Names requester as Verifier';
    default:
      return code;
  }
}

function summarizeBeforeKey(rawKey: string, labelOf?: (value: string) => string): string {
  try {
    const parsed = JSON.parse(rawKey) as Record<string, unknown>;
    return Object.entries(parsed)
      .map(([k, v]) => `${k}: ${typeof v === 'string' && labelOf ? labelOf(v) : String(v ?? 'none')}`)
      .join(', ');
  } catch {
    return rawKey;
  }
}

export function BulkChangeRequestCard({
  approval,
  labelOf,
}: {
  approval: ApprovalItem;
  labelOf?: (principalId: string) => string;
}) {
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const change = approval.change!;
  const summary = change.bulkSummary;
  const selector = change.bulkSelector;
  const run = change.bulkRun;
  const drift = change.driftSummary;
  const requested = (change.spec.approved ?? change.spec.requested ?? {}) as Record<string, unknown>;
  const histogramEntries = Object.entries(summary?.beforeHistogram ?? {});
  const verifierFlagEntries = approval.view === 'requester'
    ? []
    : Object.entries(summary?.verifierFlags ?? {}).filter(([, count]) => Number(count) > 0);
  const sampleItems = summary?.sampleItems ?? [];
  const omittedSamples = Number(summary?.omittedUnreadableCount ?? 0);
  const omittedProjects = Number(summary?.omittedUnreadableProjectCount ?? 0);
  const omittedSelector = selector && typeof selector.omittedUnreadableSelectorCount === 'number'
    ? selector.omittedUnreadableSelectorCount
    : 0;

  const progressTotal = run?.totalItems ?? 0;
  const progressDone = (run?.appliedCount ?? 0) + (run?.skippedCount ?? 0) + (run?.failedCount ?? 0);
  const progressPct = progressTotal > 0 ? Math.min(100, Math.round((progressDone / progressTotal) * 100)) : 0;

  return (
    <section className="bulk-change-card" aria-label="Bulk change request summary">
      <div className="bulk-change-card-head">
        <h4>Bulk change summary</h4>
        <div className="bulk-change-badges">
          <span className="approvals-queue-kind">{change.bulkMode === 'predicate' ? 'Selector (predicate)' : 'Explicit IDs'}</span>
          {summary?.crossProject && <span className="bulk-change-badge bulk-change-badge--warn">Cross-project</span>}
        </div>
      </div>

      <dl className="change-request-facts">
        <dt>Total matched</dt>
        <dd>{String(change.bulkTargetCount ?? 0)}</dd>
        <dt>Actionable</dt>
        <dd>{String(summary?.actionableCount ?? 0)}</dd>
        <dt>Skipped at filing</dt>
        <dd>
          {String(summary?.skippedCounts?.alreadyAtTarget ?? 0)} already at target,{' '}
          {String(summary?.skippedCounts?.ineligible ?? 0)} ineligible
        </dd>
        <dt>Requested change</dt>
        <dd>
          {Object.entries(requested)
            .map(([k, v]) => `${k}: ${typeof v === 'string' && labelOf ? labelOf(v) : String(v ?? 'none')}`)
            .join(', ') || '—'}
        </dd>
        {omittedProjects > 0 && (
          <>
            <dt>Redacted projects</dt>
            <dd>{omittedProjects} project{omittedProjects === 1 ? '' : 's'} omitted (no read access)</dd>
          </>
        )}
      </dl>

      {selector && (
        <div className="bulk-change-selector">
          <strong>Selector</strong>
          <code>{JSON.stringify(selector)}</code>
          {omittedSelector > 0 && (
            <span className="change-request-muted"> ({omittedSelector} unreadable selector ID{omittedSelector === 1 ? '' : 's'} redacted)</span>
          )}
        </div>
      )}

      {histogramEntries.length > 0 && (
        <div className="bulk-change-histogram">
          <h5>Before state distribution</h5>
          <ul>
            {histogramEntries.map(([key, count]) => (
              <li key={key}>
                <strong>{count}</strong> × {summarizeBeforeKey(key, labelOf)}
              </li>
            ))}
          </ul>
        </div>
      )}

      {verifierFlagEntries.length > 0 && (
        <div className="bulk-change-alert" role="alert">
          <AlertTriangle size={16} aria-hidden="true" />
          <div>
            <strong>Guard &amp; eligibility flags:</strong>{' '}
            {verifierFlagEntries.map(([code, count]) => `${formatFlagLabel(code)} (${count})`).join('; ')}
          </div>
        </div>
      )}

      {drift && (drift.leftSnapshotCount > 0 || (drift.newlyMatchingCount ?? 0) > 0) && (
        <div className="bulk-change-banner" role="note">
          Live drift detected since filing: {drift.leftSnapshotCount} snapshot item{drift.leftSnapshotCount === 1 ? '' : 's'} changed or left scope
          {drift.newlyMatchingCount !== null ? `; ${drift.newlyMatchingCount} new matching object${drift.newlyMatchingCount === 1 ? '' : 's'} outside frozen snapshot` : ''}.
        </div>
      )}

      {run && (
        <div className="bulk-change-run" aria-label="Bulk execution progress">
          <div className="bulk-change-run-head">
            <strong>Execution: {run.status}</strong>
            <span>{progressDone} / {progressTotal} ({progressPct}%)</span>
          </div>
          <div className="bulk-change-progress" role="progressbar" aria-valuenow={progressPct} aria-valuemin={0} aria-valuemax={100}>
            <div className="bulk-change-progress-fill" style={{ width: `${progressPct}%` }} />
          </div>
          <p className="change-request-muted">
            Applied: {run.appliedCount} · Skipped: {run.skippedCount} · Failed: {run.failedCount}
            {run.lastError ? ` · Halted: ${run.lastError}` : ''}
          </p>
        </div>
      )}

      <div className="bulk-change-samples">
        <div className="bulk-change-samples-head">
          <h5>Sample items ({sampleItems.length} shown)</h5>
          <Button variant="secondary" size="compact" icon={<ListFilter size={16} />} onClick={() => setInspectorOpen(true)}>
            Inspect all items
          </Button>
        </div>

        {omittedSamples > 0 && (
          <p className="bulk-change-banner" role="note">
            {omittedSamples} item{omittedSamples === 1 ? '' : 's'} omitted (no read access)
          </p>
        )}

        {sampleItems.length > 0 && (
          <ScrollTable caption="Sample items">
            <table className="change-request-table">
              <thead>
                <tr>
                  <th scope="col">#</th>
                  <th scope="col">Object</th>
                  <th scope="col">Eligibility</th>
                  <th scope="col">Before</th>
                  <th scope="col">After</th>
                </tr>
              </thead>
              <tbody>
                {sampleItems.map((sample) => {
                  const afterState = computeBulkAfterState(sample.beforeState, requested, sample.filingEligibility);
                  return (
                    <tr key={sample.ordinal}>
                      <td>{sample.ordinal + 1}</td>
                      <td>{sample.title || sample.objectId}</td>
                      <td>{sample.filingEligibility}{sample.filingCode ? ` (${sample.filingCode})` : ''}</td>
                      <td><code>{formatBulkStateSummary(sample.beforeState, labelOf)}</code></td>
                      <td><code>{afterState ? formatBulkStateSummary(afterState, labelOf) : 'Unchanged (skipped)'}</code></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </ScrollTable>
        )}
      </div>

      <BulkItemsModal approvalId={approval.id} open={inspectorOpen} onClose={() => setInspectorOpen(false)} requested={requested} labelOf={labelOf} />
    </section>
  );
}
