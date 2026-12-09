import { AlertTriangle } from 'lucide-react';
import { formatDateTime } from '../../utils/dateFormat';
import { ruleSummary } from '../access/accessShared';
import { VERIFIER_FLAG_SENTENCES } from '../../utils/approvalBatch';
import { approvalKind, approvalKindLabel, type ApprovalItem } from './approvals';
import { changeTargetLabel } from './ChangeRequestDetail';
import './StepUpRequestView.css';
import { ScrollTable } from '../ui/ScrollTable';

/**
 * W95 (design v1.4 G7a and section 4.2; owner ruling E988): ONE request shown
 * in full before it is approved without a sign-in of its own — who asks, what
 * kind, when it was filed, every field before and after (or, for a grant, every
 * rule and the expiry), and a red line on anything that removes review or
 * names its own requester or the Task's Assignee as Verifier. The board binds
 * the approval to the digest of exactly this view.
 */
function shown(value: unknown): string {
  if (value === null || value === undefined || value === '') return '(none)';
  return typeof value === 'string' ? value : JSON.stringify(value);
}

export function StepUpRequestView({ approval }: { approval: ApprovalItem }) {
  const kind = approvalKind(approval);
  const flags = approval.stepUpOffer?.verifierFlags ?? [];
  const change = approval.change;
  const rows = approval.fieldDiff ?? [];
  const access = approval.accessRequest;
  return (
    <article className="stepup-request" aria-label={`Request from ${approval.requesterHandle ?? approval.requesterPrincipalId}`}>
      <dl className="stepup-request-facts">
        <dt>Requested by</dt><dd>{approval.requesterHandle ?? approval.requesterPrincipalId}</dd>
        <dt>Kind</dt><dd>{change ? changeTargetLabel(change.targetType) : approvalKindLabel(kind)}</dd>
        <dt>Filed</dt><dd>{formatDateTime(approval.requestedAt, approval.requestedAt)}</dd>
        {change?.targetId && (<><dt>Object</dt><dd>{change.targetId}</dd></>)}
        {access && (<><dt>For Account</dt><dd>{access.granteeHandle ?? access.granteePrincipalId}</dd></>)}
        {access?.reason && (<><dt>Reason</dt><dd>{access.reason}</dd></>)}
        {change?.reason && (<><dt>Reason</dt><dd>{change.reason}</dd></>)}
      </dl>
      {flags.map((flag) => (
        <p key={flag} className="stepup-request-flag" role="note">
          <AlertTriangle size={16} aria-hidden="true" /> {VERIFIER_FLAG_SENTENCES[flag] ?? flag}
        </p>
      ))}
      {change && (
        <ScrollTable caption="Before and after">
        <table className="stepup-request-diff">
          <caption>Before and after</caption>
          <thead><tr><th scope="col">Field</th><th scope="col">Before</th><th scope="col">After</th></tr></thead>
          <tbody>
            {rows.length === 0
              ? <tr><td colSpan={3}>No field changes.</td></tr>
              : rows.map((row) => (
                <tr key={row.field}><th scope="row">{row.field}</th><td>{shown(row.before)}</td><td>{shown(row.after)}</td></tr>
              ))}
          </tbody>
        </table>
        </ScrollTable>
      )}
      {access && (
        <>
          <ul className="stepup-request-rules" aria-label="Requested rules">
            {approval.requestedRules.map((rule, index) => <li key={index}>{ruleSummary(rule)}</li>)}
          </ul>
          <p className="stepup-request-expiry">Expires {formatDateTime(access.requestedExpiresAt, access.requestedExpiresAt)}</p>
        </>
      )}
    </article>
  );
}
