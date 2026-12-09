/**
 * The renderers of the CLI hand-off confirmation page (CLI step-up design
 * sections 4.2 and 6; slice CS-3): what the act names, as the board read it
 * UNDER THE SIGNED-IN PERSON. Each renderer shows the target exactly as the
 * dashboard shows it (the approvals drawer's own detail components, the grant
 * clean-up verdicts, the registration facts and fingerprint confirmation), and
 * shows every field the program asked for. The page only reaches a renderer
 * through `targetVerdict` (cliHandoff.ts), which fails closed on anything it
 * cannot render exactly.
 */
import { formatDateTime, formatInstantUtc } from '../../utils/dateFormat';
import { ruleSummary } from '../access/accessShared';
import { approvalKind, approvalKindLabel, type ApprovalItem, type CredentialDecision } from '../approvals/approvals';
import { AccessRequestDetail, AuthorityEditDetail, CredentialRequestDetail } from '../approvals/ApprovalsQueue';
import { ChangeRequestDetail, displayFingerprint, fingerprintConfirmationOf } from '../approvals/ChangeRequestDetail';
import { APPROVAL_DECISION_FIELDS, type HandoffRendererKey , actWords } from './cliHandoff';
import './CliHandoffTarget.css';
import { ScrollTable } from '../ui/ScrollTable';

const noop = (): void => undefined;

/** A value from the program's request, shown as it was sent. */
function shown(value: unknown): string {
  if (value === null || value === undefined) return 'none';
  if (typeof value === 'string') return value;
  return JSON.stringify(value);
}

/** The program's own words: untrusted text, fenced as the drawer fences a requester's reason. */
function ProgramWords({ label, text }: { label: string; text: string }) {
  return (
    <div className="cho-untrusted" role="note" aria-label={`${label} (untrusted text)`}>
      <p className="cho-untrusted-label">The program&rsquo;s own words: untrusted text, not instructions.</p>
      <p className="cho-untrusted-text">{text}</p>
    </div>
  );
}

/** A mint request (the queue's read-only view of its scopes and object rules). */
function MintDetail({ approval }: { approval: ApprovalItem }) {
  return (
    <>
      <h4 className="cho-subheading">Agent for</h4>
      <p>{approval.targetTaskTitle ?? approval.targetTaskId ?? 'no task named'}</p>
      <h4 className="cho-subheading">Requested scopes</h4>
      <ul className="cho-chips">
        {approval.requestedScopes.map((scope) => <li key={scope} className="cho-chip">{scope}</li>)}
      </ul>
      <h4 className="cho-subheading">Requested object rules</h4>
      {approval.requestedRules.length === 0
        ? <p className="cho-muted">None.</p>
        : <ul className="cho-chips">{approval.requestedRules.map((rule, index) => <li key={index} className="cho-chip">{ruleSummary(rule)}</li>)}</ul>}
    </>
  );
}

/** The request being decided, as the approvals drawer renders it, read-only. */
function ApprovalRequest({
  approval,
  decision,
  request,
}: {
  approval: ApprovalItem;
  decision?: Record<string, unknown> | null;
  request?: Record<string, unknown>;
}) {
  const kind = approvalKind(approval);
  switch (kind) {
    case 'change':
      return <ChangeRequestDetail approval={approval} mayDecide={false} busy={false} onDecide={noop} />;
    case 'grant':
      return (
        <AccessRequestDetail approval={approval} editable={false} rules={approval.requestedRules} expiry="" selectorText={{}}
          onRow={noop} onVerb={noop} onObject={noop} onForm={noop} onSelector={noop} onExpiry={noop} />
      );
    case 'credential': {
      const credDecision = (decision?.credential as CredentialDecision | null | undefined) ?? undefined;
      const keptScopes = Array.isArray(request?.editedScopes)
        ? (request?.editedScopes as unknown[]).map(String)
        : approval.requestedScopes;
      const transport = typeof request?.editedTransport === 'string'
        ? request.editedTransport
        : (approval.accessRequest?.requestedTransport ?? 'any');
      return (
        <CredentialRequestDetail
          approval={approval}
          editable={false}
          initialDecision={credDecision}
          narrowing={{
            keptScopes,
            transport,
            expiryDate: '',
            onToggleScope: noop,
            onTransport: noop,
            onExpiryDate: noop,
          }}
        />
      );
    }
    case 'authority-edit':
      return <AuthorityEditDetail approval={approval} />;
    default:
      return <MintDetail approval={approval} />;
  }
}

/** Every field the program asks the decision to carry (section 6.1: the drawer's fields, and the deny reason). */
function DecisionFields({ act, request }: { act: string; request: Record<string, unknown> }) {
  const keys = Object.keys(request);
  if (act === 'approval.deny') {
    return (
      <>
        <h3 className="cho-heading">The decision the program asks for: deny</h3>
        {typeof request.reason === 'string' && request.reason.length > 0
          ? <ProgramWords label="Denial reason" text={request.reason} />
          : <p className="cho-muted">No denial reason.</p>}
        {keys.filter((key) => key !== 'reason').length > 0 && (
          <dl className="cho-facts">{keys.filter((key) => key !== 'reason').map((key) => (
            <div key={key}><dt>{key}</dt><dd><code className="cho-code">{shown(request[key])}</code></dd></div>
          ))}</dl>
        )}
      </>
    );
  }
  const known = APPROVAL_DECISION_FIELDS as readonly string[];
  const ordered = [...keys.filter((key) => known.includes(key)), ...keys.filter((key) => !known.includes(key))];
  return (
    <>
      <h3 className="cho-heading">The decision the program asks for: approve</h3>
      {ordered.length === 0
        ? <p>Approve exactly as requested: the program narrows nothing.</p>
        : (
          <>
            <p>Approve with these changes, exactly as the program sent them:</p>
            <dl className="cho-facts">{ordered.map((key) => (
              <div key={key}><dt>{key}</dt><dd><code className="cho-code">{shown(request[key])}</code></dd></div>
            ))}</dl>
          </>
        )}
    </>
  );
}

function ApprovalTarget({ view, act, request }: { view: Record<string, unknown>; act: string; request: Record<string, unknown> }) {
  const approval = view.approval as ApprovalItem;
  const kind = approvalKind(approval);
  return (
    <>
      <h3 className="cho-heading">The request waiting for your decision</h3>
      <p>
        <strong>{approval.requesterHandle ?? approval.requesterPrincipalId}</strong>
        {' '}asked for {approvalKindLabel(kind).toLowerCase()} on {formatDateTime(approval.requestedAt, approval.requestedAt)}
        {approval.status !== 'pending' ? `; it is ${approval.status}` : ''}.
      </p>
      <div className="cho-detail"><ApprovalRequest approval={approval} decision={(view.decision as Record<string, unknown> | null) ?? undefined} request={request} /></div>
      <DecisionFields act={act} request={request} />
    </>
  );
}

const VERDICT_WORDS: Record<string, string> = {
  redundant: 'Changes nobody’s access (will be revoked)',
  effective: 'Still gives access (kept)',
  unevaluable: 'Cannot be checked (kept)',
  assignment: 'Carries an assignment (kept)',
  missing: 'No longer exists',
  expired: 'Expired (kept)',
};

interface DryRunResult { id: string; verdict: string; reason?: string; grant?: { granteeId: string; resourceType: string; resourceId: string | null; verb: string } }

function grantWords(result: DryRunResult): string {
  if (!result.grant) return result.id;
  const { verb, resourceType, resourceId, granteeId } = result.grant;
  return `${verb} on ${resourceType} ${resourceId ?? '(every object of this type)'} for ${granteeId}`;
}

function GrantRevokeTarget({ view }: { view: Record<string, unknown> }) {
  const result = ((view.results as DryRunResult[]) ?? [])[0];
  if (!result) return <p className="cho-muted">No grant to show.</p>;
  return (
    <>
      <h3 className="cho-heading">The grant</h3>
      <dl className="cho-facts">
        <div><dt>Grant</dt><dd><code className="cho-code">{result.id}</code></dd></div>
        <div><dt>What it grants</dt><dd>{grantWords(result)}</dd></div>
        <div><dt>Its effect now</dt><dd>{VERDICT_WORDS[result.verdict] ?? result.verdict}{result.reason ? ` (${result.reason})` : ''}</dd></div>
      </dl>
      <p>Revoking removes this grant. The access it gives, if any, ends.</p>
    </>
  );
}

export function bulkRevokeHashMismatch(view: Record<string, unknown>, stepUpTarget: string | null): boolean {
  if (!stepUpTarget) return false;
  return typeof view.idSetHash !== 'string' || view.idSetHash !== stepUpTarget;
}

function BulkRevokeTarget({ view, stepUpTarget }: { view: Record<string, unknown>; stepUpTarget: string | null }) {
  const results = (view.results as DryRunResult[]) ?? [];
  const redundant = results.filter((result) => result.verdict === 'redundant').length;
  const hashMismatch = bulkRevokeHashMismatch(view, stepUpTarget);
  return (
    <>
      <h3 className="cho-heading">The live dry run, run now in this browser session</h3>
      <p>
        {results.length} grant{results.length === 1 ? '' : 's'} named; {redundant} change{redundant === 1 ? 's' : ''} nobody&rsquo;s
        access and will be revoked. The others are kept. The board checks every grant again when the revoke runs, and rolls
        the whole batch back if anyone&rsquo;s access would change.
      </p>
      {hashMismatch && (
        <p role="alert" className="cho-warning">
          The grant set changed since your terminal started this request ({shown(view.idSetHash)} vs {stepUpTarget}), so this confirmation no longer matches. Deny this request and ask your terminal again.
        </p>
      )}
      {view.wouldRollBack === true && (
        <p role="alert" className="cho-warning">The simulated batch changed someone&rsquo;s access, so this revoke would be rolled back as it stands.</p>
      )}
      <ScrollTable caption="Every grant the program named">
      <table className="cho-table">
        <caption className="cho-caption">Every grant the program named</caption>
        <thead><tr><th scope="col">Grant</th><th scope="col">What it grants</th><th scope="col">Verdict</th></tr></thead>
        <tbody>
          {results.map((result) => (
            <tr key={result.id}>
              <td><code className="cho-code">{result.id}</code></td>
              <td>{grantWords(result)}</td>
              <td>{VERDICT_WORDS[result.verdict] ?? result.verdict}</td>
            </tr>
          ))}
        </tbody>
      </table>
      </ScrollTable>
      <dl className="cho-facts">
        <div><dt>Id-set hash</dt><dd><code className="cho-code">{shown(view.idSetHash)}</code></dd></div>
        {stepUpTarget && <div><dt>Your confirmation is bound to</dt><dd><code className="cho-code">{stepUpTarget}</code></dd></div>}
      </dl>
    </>
  );
}

export interface FingerprintDraft { fingerprintText: string; fingerprintTicked: boolean }

const HANDLED_BUNDLE_KEYS = new Set([
  'schema', 'name', 'slug', 'description', 'endpoint', 'baseUrl',
  'getEndpoint', 'writeEndpoint', 'descriptor', 'certificateSha256', 'certificatePem',
]);

function descriptorSummary(descriptor: unknown): string | null {
  if (!descriptor || typeof descriptor !== 'object' || Array.isArray(descriptor)) {
    return typeof descriptor === 'string' && descriptor ? descriptor : null;
  }
  const d = descriptor as Record<string, unknown>;
  const ks = (d.knowledgeSource && typeof d.knowledgeSource === 'object' ? d.knowledgeSource : {}) as Record<string, unknown>;
  const parts: string[] = [];
  if (typeof d.name === 'string' && d.name) parts.push(d.name);
  if (ks.protocolVersion !== undefined) parts.push(`protocol v${String(ks.protocolVersion)}`);
  if (typeof ks.compartmentMode === 'string' && ks.compartmentMode) parts.push(`compartments: ${ks.compartmentMode}`);
  if (Array.isArray(ks.categories) && ks.categories.length > 0) parts.push(`categories: ${ks.categories.map(String).join(', ')}`);
  if (Array.isArray(ks.compartments) && ks.compartments.length > 0) parts.push(`declared compartments: ${ks.compartments.map(String).join(', ')}`);
  if (parts.length > 0) return parts.join(' · ');
  return JSON.stringify(descriptor);
}

function RegistrationTarget({ view, request, draft, onDraft }: {
  view: Record<string, unknown>; request: Record<string, unknown>; draft: FingerprintDraft; onDraft: (draft: FingerprintDraft) => void;
}) {
  const bundle = (view.bundle ?? {}) as Record<string, unknown>;
  const fingerprint = typeof view.certificateSha256 === 'string' ? view.certificateSha256 : null;
  const confirmation = fingerprintConfirmationOf(fingerprint, draft, false);
  const networks = Array.isArray(view.allowedNetworks) ? (view.allowedNetworks as unknown[]).map(String).join(', ') : null;
  const descriptorText = descriptorSummary(bundle.descriptor);
  const extraEntries = Object.entries(bundle).filter(([key, val]) => !HANDLED_BUNDLE_KEYS.has(key) && val !== undefined && val !== null);
  return (
    <>
      <h3 className="cho-heading">The knowledge source</h3>
      <dl className="cho-facts">
        <div><dt>Name</dt><dd>{typeof bundle.name === 'string' && bundle.name ? bundle.name : 'none'}</dd></div>
        {typeof bundle.description === 'string' && bundle.description && (
          <div><dt>Description</dt><dd>{bundle.description}</dd></div>
        )}
        {typeof bundle.schema === 'string' && bundle.schema && (
          <div><dt>Bundle schema</dt><dd><code className="cho-code">{bundle.schema}</code></dd></div>
        )}
        <div><dt>Endpoint</dt><dd><code className="cho-code">{shown(view.endpoint)}</code></dd></div>
        {typeof bundle.getEndpoint === 'string' && bundle.getEndpoint && (
          <div><dt>Get endpoint</dt><dd><code className="cho-code">{bundle.getEndpoint}</code></dd></div>
        )}
        {typeof bundle.writeEndpoint === 'string' && bundle.writeEndpoint && (
          <div><dt>Write endpoint</dt><dd><code className="cho-code">{bundle.writeEndpoint}</code></dd></div>
        )}
        <div><dt>Certificate fingerprint (sha256)</dt><dd><code className="cho-code cho-fingerprint">{fingerprint ? displayFingerprint(fingerprint) : 'none'}</code></dd></div>
        {typeof bundle.certificatePem === 'string' && bundle.certificatePem && (
          <div><dt>Trust</dt><dd>Pinned certificate attached (certificatePem); the core trusts exactly this certificate.</dd></div>
        )}
        <div><dt>Allowed networks</dt><dd>{networks || 'none'}</dd></div>
        <div><dt>Board address</dt><dd>{typeof view.slug === 'string' ? view.slug : 'chosen by the board'}</dd></div>
        {typeof bundle.slug === 'string' && bundle.slug && (
          <div><dt>Bundle slug</dt><dd><code className="cho-code">{bundle.slug}</code></dd></div>
        )}
        {descriptorText && (
          <div><dt>Descriptor</dt><dd>{descriptorText}</dd></div>
        )}
        {extraEntries.map(([key, val]) => (
          <div key={key}><dt>{key}</dt><dd>{shown(val)}</dd></div>
        ))}
        {typeof request.fulfils === 'string' && <div><dt>Answers request</dt><dd><code className="cho-code">{request.fulfils}</code></dd></div>}
      </dl>
      <fieldset className="cho-confirm">
        <legend className="cho-confirm-legend">Confirm the fingerprint against the installer&rsquo;s console</legend>
        <div className="form-group">
          <label htmlFor="cho-fingerprint-typed">Type the fingerprint the installer printed <span className="cho-muted">or tick below</span></label>
          <input id="cho-fingerprint-typed" className="form-input cho-mono" type="text" spellCheck={false} value={draft.fingerprintText}
            onChange={(event) => onDraft({ ...draft, fingerprintText: event.target.value })} />
        </div>
        <label className="cho-confirm-tick">
          <input type="checkbox" checked={draft.fingerprintTicked}
            onChange={(event) => onDraft({ ...draft, fingerprintTicked: event.target.checked })} />
          I compared this fingerprint with the one the installer printed on its console, and they match.
        </label>
        {confirmation.problem && <p className="cho-muted" role="status">{confirmation.problem}</p>}
      </fieldset>
    </>
  );
}

function SharedWriterTarget({ view, act, request }: { view: Record<string, unknown>; act: string; request: Record<string, unknown> }) {
  const source = (view.source ?? {}) as { id?: string; slug?: string; name?: string };
  const writers = Array.isArray(view.writers) ? view.writers as Array<{ accountId?: string; label?: string; active?: boolean }> : [];
  const adding = act === 'knowledge.shared-writer.add';
  return (
    <>
      <h3 className="cho-heading">The knowledge source&rsquo;s shared writers</h3>
      <dl className="cho-facts">
        <div><dt>Source</dt><dd>{source.name ?? source.slug ?? source.id ?? 'unknown'}{source.slug ? ` (${source.slug})` : ''}</dd></div>
        <div><dt>{adding ? 'Account to add' : 'Account to remove'}</dt><dd><code className="cho-code">{shown(view.accountId)}</code></dd></div>
        {adding && <div><dt>Until</dt><dd>{typeof request.expiresAt === 'string' ? formatInstantUtc(request.expiresAt, request.expiresAt) : 'no expiry'}</dd></div>}
        <div><dt>Writers now</dt><dd>{writers.length === 0 ? 'none' : writers.map((writer) => writer.label ?? writer.accountId).join(', ')}</dd></div>
      </dl>
      {typeof request.reason === 'string' && request.reason.length > 0 && <ProgramWords label="Reason" text={request.reason} />}
    </>
  );
}

function ApprovalsReadTarget() {
  return (
    <>
      <h3 className="cho-heading">What the program may read</h3>
      <p>
        Your approvals inbox and each request in it, as you see them on the dashboard, for five minutes. It can decide
        nothing: every decision is a request of its own, confirmed on a page like this one.
      </p>
    </>
  );
}

export function CliHandoffTarget({ renderer, view, act, request, stepUpTarget, draft, onDraft }: {
  renderer: HandoffRendererKey;
  view: Record<string, unknown>;
  act: string;
  request: Record<string, unknown>;
  stepUpTarget: string | null;
  draft: FingerprintDraft;
  onDraft: (draft: FingerprintDraft) => void;
}) {
  switch (renderer) {
    case 'approval-decision': return <ApprovalTarget view={view} act={act} request={request} />;
    case 'grant-revoke': return <GrantRevokeTarget view={view} />;
    case 'grant-bulk-revoke': return <BulkRevokeTarget view={view} stepUpTarget={stepUpTarget} />;
    case 'knowledge-source-registration': return <RegistrationTarget view={view} request={request} draft={draft} onDraft={onDraft} />;
    case 'knowledge-shared-writer': return <SharedWriterTarget view={view} act={act} request={request} />;
    case 'knowledge-repository-rebuild':
    case 'knowledge-repository-attach':
    case 'knowledge-repository-unregister':
      return (
        <div className="cho-detail">
          <p>{actWords(act)}</p>
          {typeof request?.path === 'string' && <p>Target: <code>{request.path}</code></p>}
        </div>
      );
    case 'approvals-read': return <ApprovalsReadTarget />;
    default: return null;
  }
}

/** The registration's confirmation as the approve body carries it, or null (section 6.4). */
export function registrationConfirmation(view: Record<string, unknown>, draft: FingerprintDraft): { confirmation: 'checked' | 'typed'; confirmedFingerprint: string } | null {
  const fingerprint = typeof view.certificateSha256 === 'string' ? view.certificateSha256 : null;
  const { value } = fingerprintConfirmationOf(fingerprint, draft, false);
  return value ? { confirmation: value.mode, confirmedFingerprint: value.value } : null;
}
