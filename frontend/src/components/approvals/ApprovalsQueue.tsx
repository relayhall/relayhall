import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { BadgeCheck, History, Inbox, Loader2, RefreshCw, XCircle } from 'lucide-react';
import { Button } from '../Button';
import { HelpTip } from '../ui/HelpTip';
import { Select } from '../ui/Select';
import type { Principal } from '../../types/task';
import { authenticatedFetch } from '../../utils/auth';
import { sendWithStepUpRetry } from '../../utils/stepUpChallenge';
import { formatDateTime, formatInstantUtc } from '../../utils/dateFormat';
import { principalLabel, readJson, type ProfileRule, type StepUpRequest } from '../access/accessShared';
import {
  approvalKind, approvalKindLabel, isAccessRequest, isAuthorityEdit, isChangeRequest, isConnectorHold, isCredentialRequest, isLifecycleStale, isSkillPublish, isVerification,
  pendingApprovals, viewerMayDecide,
  type AccessRequestRuleView, type ApprovalItem, type ApprovalsViewer, type CredentialDecision,
} from './approvals';
import { changeTargetLabel } from './ChangeRequestDetail';
import { UnifiedApprovalReviewCard, type UnifiedDecisionPayload } from './UnifiedApprovalReviewCard';
import { grantExpiry, grantRulesValid } from './unifiedApprovalDiff';
import { groupHubItems, hubListQuery, type HubSection } from './hubGrouping';
import { projectPath } from '../../utils/projectRoutes';
import { APPROVAL_BATCH_MAX, batchReviewHref } from '../../utils/approvalBatch';
import { StepUpRequestView } from './StepUpRequestView';
import { RequestStateChip } from './RequestRow';
import '../../pages/AccessManagerPage.css';
import './ApprovalsQueue.css';

const API_BASE = import.meta.env.VITE_API_BASE_URL || '/api';

type GrantRules = Array<ProfileRule | null>;

/** Which approvals the queue lists. The Access manager offers the first and the last. */
export type ApprovalsQueueFilter = 'pending' | 'decided' | 'all';

/**
 * Where the queue is mounted (card b1e3b16d, lane L1; design B.1).
 *
 *  - `access-manager`: the Access manager's "Pending approvals" panel, exactly
 *    as it was before the extraction — its own status select, the published
 *    deep link `?approval=<id>` expanding and marking the item in place — plus
 *    one link into the hub.
 *  - `hub`: `/approvals`. The status filter is the page's URL state, every
 *    row carries its kind and a History control, and `?approval=<id>` opens
 *    the item's drawer (the page owns the drawer; this list only asks for it).
 *
 * ONE list, one decide flow, one narrowing editor: both mounts render this
 * component, so neither can drift from the other.
 */
export type ApprovalsQueueMount = 'access-manager' | 'hub';

interface ApprovalsQueueProps {
  mount: ApprovalsQueueMount;
  principalById: Map<string, Principal>;
  deepLinkApprovalId: string | null;
  requestStepUp: (request: StepUpRequest) => void;
  surface: (kind: 'notice' | 'error', message: string) => void;
  /** Hub only: the filter the page's URL names. The Access manager keeps its own. */
  statusFilter?: ApprovalsQueueFilter;
  /** Hub only: `?kind=` (one kind) and `?group=` (a class word or a Group id), already validated by the page. */
  kindFilter?: string | null;
  groupFilter?: string | null;
  /** Hub only: open the item's drawer (history), returning focus to `trigger` on close. */
  onOpenHistory?: (approval: ApprovalItem, trigger: HTMLElement) => void;
}

/** Who a grant request asks for: the grantee Account (AZ-A9 clause 4). */
function granteeLabel(approval: ApprovalItem): string {
  const request = approval.accessRequest;
  return request ? (request.granteeHandle ?? request.granteePrincipalId) : '';
}

/** What a row is about, for its title and its History button. */
function subjectLabel(approval: ApprovalItem): string {
  if (isChangeRequest(approval)) {
    const change = approval.change!;
    const grantee = change.granteePrincipalId ? ` for ${change.granteeHandle ?? change.granteePrincipalId}` : '';
    if (change.bulkMode) {
      return `bulk ${changeTargetLabel(change.targetType).toLowerCase()} (${change.bulkTargetCount ?? 0} objects)`;
    }
    return `${changeTargetLabel(change.targetType).toLowerCase()}${grantee}`;
  }
  if (isAuthorityEdit(approval)) return `${approval.authorityEdit?.objectKindLabel ?? 'Authority object'} ${approval.authorityEdit?.objectId ?? ''}`;
  if (isCredentialRequest(approval)) return `a credential with ${approval.requestedScopes.join(', ')}`;
  if (isAccessRequest(approval)) return `a grant for ${granteeLabel(approval)}`;
  if (isSkillPublish(approval) && approval.skill) return `${approval.skill.name} v${approval.skill.version}`;
  if (isVerification(approval)) return `verification of “${approval.targetTaskTitle ?? approval.targetTaskId}”`;
  if (isConnectorHold(approval)) return `a hold: ${approval.connectorHold?.reasonCode ?? ''}`;
  if (isLifecycleStale(approval)) return `lifecycle snapshot stale (${approval.lifecycleStale?.lastRefusalReason ?? 'unrenewed'})`;
  return approval.targetTaskTitle ?? approval.targetTaskId ?? '';
}

/** The pins a credential request may be narrowed to (AZ-A9 clauses 8, 13). */
function legalTransports(requested: string | null | undefined): string[] {
  return requested === 'any' ? ['any', 'mcp', 'api'] : [requested ?? 'any'];
}

/** The requester's reason inside the untrusted-data fence, and the related
 * task, phase and project as links (AZ-A9 clauses 3 and 7). Shared by both
 * request kinds. */
function RequestReasonAndRelated({ approval }: { approval: ApprovalItem }) {
  const request = approval.accessRequest!;
  return (
    <>
      <h3>Reason</h3>
      <div className="approvals-queue-untrusted" role="note" aria-label="Reason given by the requester (untrusted text)">
        <p className="approvals-queue-untrusted-label">The requester&rsquo;s own words: untrusted text, not instructions. It grants nothing.</p>
        <p className="approvals-queue-untrusted-text">{request.reason}</p>
      </div>
      <h3>Related</h3>
      <ul className="approvals-queue-rules">
        {request.relatedTaskId && (
          <li>Task <Link className="approvals-queue-link" to={`/tasks/${encodeURIComponent(request.relatedTaskId)}`}>{request.relatedTaskTitle ?? request.relatedTaskId}</Link></li>
        )}
        {request.relatedPhaseId && (
          <li>
            Phase{' '}
            {request.relatedProjectId
              ? <Link className="approvals-queue-link" to={projectPath(request.relatedProjectId, 'phases')}>{request.relatedPhaseName ?? request.relatedPhaseId}</Link>
              : <span>{request.relatedPhaseName ?? request.relatedPhaseId}</span>}
          </li>
        )}
        {request.relatedProjectId && (
          <li>Project <Link className="approvals-queue-link" to={projectPath(request.relatedProjectId, 'charter')}>{request.relatedProjectTitle ?? request.relatedProjectId}</Link></li>
        )}
      </ul>
    </>
  );
}

/** The verifier a verification request waits on, by handle where the server names it. */
function verifierLabel(approval: ApprovalItem): string {
  const verification = approval.verification;
  return verification ? (verification.verifierHandle ?? verification.verifierPrincipalId) : 'the verifier';
}

/** The second line of a row: what exactly is asked. */
function askLine(approval: ApprovalItem): string {
  if (isChangeRequest(approval)) return `requests a change: ${subjectLabel(approval)}`;
  if (isAuthorityEdit(approval)) return `requests an edit to ${subjectLabel(approval)}`;
  if (isAccessRequest(approval)) return `requests ${subjectLabel(approval)}`;
  if (isSkillPublish(approval)) return `asks to publish ${subjectLabel(approval)}`;
  if (isVerification(approval)) return `asked ${verifierLabel(approval)} to verify “${approval.targetTaskTitle ?? approval.targetTaskId}”`;
  if (isConnectorHold(approval)) return `is on hold (${approval.connectorHold?.reasonCode ?? 'hold'})`;
  if (isLifecycleStale(approval)) return `lifecycle snapshot has not renewed for over 45s${approval.lifecycleStale?.lastRefusalReason ? ` (${approval.lifecycleStale.lastRefusalReason})` : ''}`;
  return `wants an agent on “${approval.targetTaskTitle ?? approval.targetTaskId}”`;
}

function editValue(value: unknown): string {
  if (value === null || value === undefined) return 'none';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value);
}

export function AuthorityEditDetail({ approval }: { approval: ApprovalItem }) {
  const edit = approval.authorityEdit;
  if (!edit) return <p role="alert">The board did not provide the edit details. This request cannot be approved here.</p>;
  return (
    <>
      <h3>{edit.objectKindLabel}</h3>
      <p>Object {edit.objectId}</p>
      <h3>Requested changes</h3>
      {edit.diff.length === 0 ? <p>No changed fields were reported.</p> : (
        <dl className="approval-drawer-facts">
          {edit.diff.map(({ field, before, after }) => (
            <React.Fragment key={field}>
              <dt>{field}</dt><dd>{editValue(before)} → {editValue(after)}</dd>
            </React.Fragment>
          ))}
        </dl>
      )}
      {edit.objectType === 'credential' && (() => {
        const afterState = (edit.approved ?? edit.requested ?? {}) as { scopes?: string[]; transport?: string; scopeSource?: string };
        const resultingScopes = Array.isArray(afterState.scopes) ? afterState.scopes : [];
        const resultingPin = afterState.transport ?? (edit.before as { transport?: string })?.transport ?? 'any';
        return (
          <p className="axm-muted">
            Resulting scope set in force after edit: {resultingScopes.join(', ') || 'none'}; transport pin: {resultingPin}
            {afterState.scopeSource === 'account-role' ? ' (appointed Main connector: narrowed_scopes updated).' : '.'}
          </p>
        );
      })()}
      {edit.lifetime && <p>Chosen lifetime: {edit.lifetime.label}{edit.lifetime.taskId ? ` (task ${edit.lifetime.taskId})` : ''}{edit.lifetime.revertAt ? `; reverts at ${formatInstantUtc(edit.lifetime.revertAt)}` : ''}{edit.lifetime.revertedAt ? `; reverted ${formatInstantUtc(edit.lifetime.revertedAt)}` : ''}.</p>}
      {approval.accessRequest && <RequestReasonAndRelated approval={approval} />}
    </>
  );
}

/**
 * One requested row as the decider reads it (AZ-A9 clauses 5 and 7): the
 * resource type, each object by title (its id when the title is not served),
 * or "every current and future object of this type", and the verbs.
 */
function RuleViewLine({ view }: { view: AccessRequestRuleView }) {
  return (
    <li className="approvals-queue-rule">
      <strong>{view.resourceType}</strong>{' '}
      {view.allOfType !== null
        ? <em>{view.allOfType}</em>
        : view.objects.map((object, index) => (
          <React.Fragment key={object.id}>
            {index > 0 && ', '}
            {view.resourceType === 'task'
              ? <Link className="approvals-queue-link" to={`/tasks/${encodeURIComponent(object.id)}`}>{object.title ?? object.id}</Link>
              : <span>{object.title ?? object.id}</span>}
            {object.title !== null && <small className="axm-muted"> ({object.id})</small>}
          </React.Fragment>
        ))}
      {' — '}{view.verbs.join(', ')}
    </li>
  );
}

/**
 * The grant request's requested facts stay visible beside the decider's
 * downward-only draft. The server validates the final editedRules/expiry.
 */
export function AccessRequestDetail({ approval, editable, rules, expiry, selectorText, onRow, onVerb, onObject, onForm, onSelector, onExpiry }: {
  approval: ApprovalItem; editable: boolean; rules: GrantRules; expiry: string;
  selectorText: Record<string, string>;
  onRow: (index: number) => void; onVerb: (index: number, verb: string) => void;
  onObject: (index: number, id: string) => void; onForm: (index: number, form: 'exact' | 'all-of-type') => void;
  onSelector: (index: number, text: string) => void; onExpiry: (value: string) => void;
}) {
  const request = approval.accessRequest!;
  const views: AccessRequestRuleView[] = request.ruleViews ?? approval.requestedRules.map((rule) => ({
    resourceType: rule.resourceType,
    selectorForm: rule.selectorForm,
    verbs: [...rule.verbs],
    objects: rule.selectorForm === 'exact' ? rule.selectorIds.map((id) => ({ id, title: null })) : [],
    allOfType: rule.selectorForm === 'all-of-type' ? 'every current and future object of this type' : null,
  }));
  return (
    <>
      <h3>Grantee Account</h3>
      <p>{granteeLabel(approval)} <small className="axm-muted">(the requester&rsquo;s own Account; its connectors and agents reach these rows only within their own caps)</small></p>
      <h3>Requested rows</h3>
      <ul className="approvals-queue-rules">
        {views.map((view, index) => <RuleViewLine key={`${view.resourceType}-${index}`} view={view} />)}
      </ul>
      {editable && (
        <>
          <h3>Approve with <small>(remove authority before approving)</small></h3>
          <div className="approvals-queue-grant-editor">
            {approval.requestedRules.map((requested, index) => {
              const rule = rules[index];
              const view = views[index];
              return (
                <fieldset key={`${requested.resourceType}-${index}`} className="approvals-queue-grant-row">
                  <legend>{requested.resourceType}</legend>
                  <label className="axm-scope">
                    <input type="checkbox" checked={Boolean(rule)} onChange={() => onRow(index)} /> Include row
                  </label>
                  {rule && (
                    <>
                      <p className="axm-muted">Keep verbs</p>
                      <div className="axm-chipset">
                        {requested.verbs.map((verb) => (
                          <label key={verb} className={`axm-scope ${rule.verbs.includes(verb) ? '' : 'axm-scope--dropped'}`}>
                            <input type="checkbox" checked={rule.verbs.includes(verb)} onChange={() => onVerb(index, verb)} /> {verb}
                          </label>
                        ))}
                      </div>
                      {requested.selectorForm === 'all-of-type' ? (
                        <div className="form-group">
                          <label htmlFor={`grant-selector-form-${approval.id}-${index}`}>Selector for {requested.resourceType}</label>
                          <Select id={`grant-selector-form-${approval.id}-${index}`} value={rule.selectorForm}
                            onChange={(event) => onForm(index, event.target.value as 'exact' | 'all-of-type')}>
                            <option value="all-of-type">Every current and future object</option>
                            <option value="exact">Only these exact IDs</option>
                          </Select>
                          {rule.selectorForm === 'exact' && (
                            <>
                              <label htmlFor={`grant-selector-ids-${approval.id}-${index}`}>Exact {requested.resourceType} IDs <span className="axm-muted">full UUIDs, separated by commas or spaces</span></label>
                              <textarea id={`grant-selector-ids-${approval.id}-${index}`} className="form-input"
                                value={selectorText[`${approval.id}:${index}`] ?? ''}
                                onChange={(event) => onSelector(index, event.target.value)} />
                            </>
                          )}
                        </div>
                      ) : (
                        <>
                          <p className="axm-muted">Keep requested objects</p>
                          <div className="axm-chipset">
                            {requested.selectorIds.map((id) => (
                              <label key={id} className={`axm-scope ${rule.selectorIds.includes(id) ? '' : 'axm-scope--dropped'}`}>
                                <input type="checkbox" checked={rule.selectorIds.includes(id)} onChange={() => onObject(index, id)} />
                                {view?.objects.find((object) => object.id === id)?.title ?? id}
                              </label>
                            ))}
                          </div>
                        </>
                      )}
                    </>
                  )}
                </fieldset>
              );
            })}
          </div>
          <div className="form-group">
            <label htmlFor={`grant-expiry-${approval.id}`}>Approve until (UTC) <span className="axm-muted">optional; earlier than requested</span></label>
            <input id={`grant-expiry-${approval.id}`} className="form-input" type="datetime-local"
              value={expiry} max={request.requestedExpiresAt.slice(0, 16)} onChange={(event) => onExpiry(event.target.value)} />
            <p className="axm-muted">{expiry && grantRulesValid(rules, request.requestedExpiresAt, expiry)
              ? `Proposed expiry: ${formatInstantUtc(grantExpiry(expiry)!)}.`
              : `Requested expiry remains ${formatInstantUtc(request.requestedExpiresAt)} unless shortened.`}</p>
          </div>
          {!grantRulesValid(rules, request.requestedExpiresAt, expiry) && (
            <p role="alert">Keep at least one row, one verb and a valid selector per row; any new expiry must be in the future and no later than requested.</p>
          )}
        </>
      )}
      {request.approvedRuleViews && (
        <>
          <h3>Approved rows</h3>
          <ul className="approvals-queue-rules">
            {request.approvedRuleViews.map((view, index) => <RuleViewLine key={`${view.resourceType}-${index}`} view={view} />)}
          </ul>
        </>
      )}
      <h3>Expires</h3>
      <p>
        Requested until <time dateTime={request.requestedExpiresAt}>{formatDateTime(request.requestedExpiresAt, request.requestedExpiresAt)}</time>
        {request.approvedExpiresAt && (
          <>; approved until <time dateTime={request.approvedExpiresAt}>{formatDateTime(request.approvedExpiresAt, request.approvedExpiresAt)}</time></>
        )}
        . The grants are revoked when the related task (for a phase-only request, the phase) is completed or archived.
      </p>
      <RequestReasonAndRelated approval={approval} />
      {request.createdGrantIds.length > 0 && (
        <p className="axm-muted">Wrote {request.createdGrantIds.length} grant row{request.createdGrantIds.length === 1 ? '' : 's'}.</p>
      )}
    </>
  );
}

type DecisionState =
  | { status: 'loading' }
  | { status: 'failed' }
  | { status: 'ready'; credential: CredentialDecision | null };

interface CredentialNarrowing {
  keptScopes: string[];
  transport: string;
  expiryDate: string;
  onToggleScope: (scope: string) => void;
  onTransport: (transport: string) => void;
  onExpiryDate: (date: string) => void;
}

/**
 * The detail of a CREDENTIAL request (AZ-A9 clause 13; card 785e1eed P1-B-2):
 * a connector asks for ONE new credential on itself, carrying scopes it lacks.
 * What the decider needs to judge it (clause 7) is read on expand from
 * `GET /approvals/:id` — the credentials the connector already holds (label,
 * key id, scopes, pin; never a secret), which requested scopes are new, which
 * would be carried but unusable, and what this session may put on a
 * credential. A decider narrows here: untick scopes, narrow the pin from any,
 * shorten the expiry. Approval issues nothing: the connector collects the new
 * credential itself, once, within 24 hours, and its current credential stays.
 */
export function CredentialRequestDetail({ approval, editable, narrowing, initialDecision }: {
  approval: ApprovalItem; editable: boolean; narrowing: CredentialNarrowing; initialDecision?: CredentialDecision | null;
}) {
  const request = approval.accessRequest!;
  const [decision, setDecision] = useState<DecisionState>(() =>
    initialDecision !== undefined ? { status: 'ready', credential: initialDecision } : { status: 'loading' }
  );
  useEffect(() => {
    if (initialDecision !== undefined) {
      setDecision({ status: 'ready', credential: initialDecision });
      return undefined;
    }
    let live = true;
    (async () => {
      try {
        const data = await readJson(await authenticatedFetch(`${API_BASE}/approvals/${encodeURIComponent(approval.id)}`));
        const credential = data?.decision?.credential ?? null;
        if (live) setDecision({ status: 'ready', credential: credential as CredentialDecision | null });
      } catch {
        if (live) setDecision({ status: 'failed' });
      }
    })();
    return () => { live = false; };
  }, [approval.id, initialDecision]);
  const held = decision.status === 'ready' ? decision.credential : null;
  const isNew = (scope: string): boolean | null => {
    if (!held) return null;
    const entry = held.requestedScopes.find((candidate) => candidate.scope === scope);
    return entry ? !entry.heldByAnyLiveCredential : null;
  };
  const requester = approval.requesterHandle ?? approval.requesterPrincipalId;
  const transports = legalTransports(request.requestedTransport);
  const transportId = `credential-transport-${approval.id}`;
  const expiryId = `credential-expiry-${approval.id}`;
  return (
    <>
      <h3>Credential for</h3>
      <p>
        {requester}{' '}
        <small className="axm-muted">(the requesting connector itself; the new credential is added beside its current one, which stays live)</small>
      </p>
      <h3>Credentials it holds now</h3>
      {decision.status === 'loading' && <p className="axm-muted">Loading the connector&rsquo;s credentials…</p>}
      {decision.status === 'failed' && <p className="axm-muted" role="status">Couldn&rsquo;t load the connector&rsquo;s credentials.</p>}
      {decision.status === 'ready' && !held && (
        <p className="axm-muted">Only root or an administrator sees the credentials a connector holds.</p>
      )}
      {held && (
        <ul className="approvals-queue-rules">
          {held.liveCredentials.map((credential) => (
            <li key={credential.id}>
              <strong>{credential.label ?? credential.keyId ?? credential.id}</strong>
              {credential.requesting && <small className="axm-muted"> (filed this request)</small>}
              {' — '}{credential.scopes.join(', ')}{'; pin '}{credential.transport ?? 'any'}
              {credential.expiresAt && <>{'; expires '}<time dateTime={credential.expiresAt}>{formatDateTime(credential.expiresAt, credential.expiresAt)}</time></>}
            </li>
          ))}
        </ul>
      )}
      <h3>Requested scopes {editable && <small>(untick to narrow before approving)</small>}</h3>
      <div className="axm-chipset">
        {approval.requestedScopes.map((scope) => {
          const fresh = isNew(scope);
          const tag = fresh === null ? null : <span className="approvals-queue-scope-tag">{fresh ? 'new' : 'already held'}</span>;
          return editable ? (
            <label key={scope} className={`axm-scope ${narrowing.keptScopes.includes(scope) ? '' : 'axm-scope--dropped'}`}>
              <input
                type="checkbox"
                checked={narrowing.keptScopes.includes(scope)}
                onChange={() => narrowing.onToggleScope(scope)}
              /> {scope} {tag}
            </label>
          ) : <span key={scope} className="axm-scope">{scope} {tag}</span>;
        })}
      </div>
      {approval.approvedScopes && approval.status !== 'pending' && (
        <>
          <h3>Approved scopes</h3>
          <div className="axm-chipset">
            {approval.approvedScopes.map((scope) => <span key={scope} className="axm-scope">{scope}</span>)}
          </div>
        </>
      )}
      {held && held.inertScopes.length > 0 && (
        <p className="axm-muted">
          Carried but unusable by this connector — its Account or chain does not reach them: {held.inertScopes.join(', ')}.
        </p>
      )}
      {held && held.deciderCap.exceeding.length > 0 && (
        <p className="axm-muted" role="status">
          Beyond what you may put on a credential, so approving as is will be refused: {held.deciderCap.exceeding.join(', ')}.
        </p>
      )}
      {(() => {
        const chosenScopes = editable
          ? narrowing.keptScopes
          : (approval.approvedScopes ?? approval.requestedScopes);
        const realSet = held
          ? chosenScopes.filter((scope) => held.effectiveAfterIssue.includes(scope) || !held.inertScopes.includes(scope))
          : chosenScopes;
        const effectiveSet = held && !editable && chosenScopes.length === (approval.approvedScopes ?? approval.requestedScopes).length
          ? held.effectiveAfterIssue
          : realSet;
        const effectivePin = editable
          ? narrowing.transport
          : (held?.effectiveTransport ?? request.approvedTransport ?? request.requestedTransport ?? 'any');
        return (
          <>
            <h3>What the new credential will hold</h3>
            <p>
              Real scope set in force when issued: {effectiveSet.join(', ') || 'none'}; transport pin: {effectivePin}
              {held?.scopeSource === 'account-role'
                ? ' (appointed Main connector: narrowed_scopes is seeded so this key holds only this set).'
                : '.'}
            </p>
          </>
        );
      })()}
      <h3>Transport</h3>
      {editable && transports.length > 1 ? (
        <div className="form-group">
          <label htmlFor={transportId}>Transport pin <span className="axm-muted">narrow from any, never wider</span></label>
          <Select id={transportId} value={narrowing.transport} onChange={(event) => narrowing.onTransport(event.target.value)}>
            {transports.map((pin) => <option key={pin} value={pin}>{pin}</option>)}
          </Select>
        </div>
      ) : (
        <p>{request.approvedTransport ?? request.requestedTransport ?? 'any'}</p>
      )}
      <h3>Expires</h3>
      <p>
        Requested until <time dateTime={request.requestedExpiresAt}>{formatDateTime(request.requestedExpiresAt, request.requestedExpiresAt)}</time>
        {request.approvedExpiresAt && (
          <>; approved until <time dateTime={request.approvedExpiresAt}>{formatDateTime(request.approvedExpiresAt, request.approvedExpiresAt)}</time></>
        )}
        . The credential is revoked when the related task (for a phase-only request, the phase) is completed or archived.
      </p>
      {editable && (
        <div className="form-group">
          <label htmlFor={expiryId}>Approve until <span className="axm-muted">optional; no later than requested</span></label>
          <input
            id={expiryId}
            className="form-input"
            type="date"
            value={narrowing.expiryDate}
            max={request.requestedExpiresAt.slice(0, 10)}
            onChange={(event) => narrowing.onExpiryDate(event.target.value)}
          />
        </div>
      )}
      {request.credentialLabel && <p>Label: {request.credentialLabel}</p>}
      <RequestReasonAndRelated approval={approval} />
      {approval.status === 'approved' && approval.collectExpiresAt && (
        <p className="axm-muted">
          Approved: the connector collects it with the same key until{' '}
          <time dateTime={approval.collectExpiresAt}>{formatDateTime(approval.collectExpiresAt, approval.collectExpiresAt)}</time>.
        </p>
      )}
      {request.issuedCredentialId && (
        <p className="axm-muted">Issued credential {request.issuedCredentialId.slice(0, 8)}.</p>
      )}
    </>
  );
}

/**
 * T10, the hub's item facts (card b1e3b16d): who asked, what exactly, when,
 * where it belongs and who decides — each from the server's hub fields. The
 * decider sentence and whether THIS session may decide are the server's
 * (`deciders`, `decidable`: the decide route's own rule); nothing here works
 * authority out.
 */
function HubFacts({ approval }: { approval: ApprovalItem }) {
  const refs = approval.refs;
  const groups = approval.ownership?.groups ?? [];
  return (
    <div className="approvals-queue-facts">
      <p className="approvals-queue-fact">
        {isConnectorHold(approval) ? 'Held since' : isLifecycleStale(approval) ? 'Stale since' : 'Asked'} {formatDateTime(approval.requestedAt, approval.requestedAt)}
        {approval.status === 'pending' && approval.pendingExpiresAt && !isConnectorHold(approval) && !isLifecycleStale(approval) && (
          <>; lapses {formatDateTime(approval.pendingExpiresAt, approval.pendingExpiresAt)}</>
        )}
        {approval.status === 'pending' && isSkillPublish(approval) && <>; waits until someone decides</>}
        .
      </p>
      {refs && (refs.project || refs.phase || refs.task) && (
        <p className="approvals-queue-fact">
          About{' '}
          {refs.task && (
            refs.task.title !== null
              ? <Link className="approvals-queue-link" to={`/tasks/${encodeURIComponent(refs.task.id)}`}>{refs.task.title}</Link>
              : <span>a task you cannot read</span>
          )}
          {refs.phase && (<>{refs.task ? ', phase ' : 'phase '}{refs.phase.title ?? 'not visible to you'}</>)}
          {refs.project && (
            refs.project.title !== null
              ? (
                <>
                  {refs.task || refs.phase ? ', in project ' : 'project '}
                  <Link className="approvals-queue-link" to={projectPath(refs.project.id, 'charter')}>{refs.project.title}</Link>
                </>
              )
              : <>{refs.task || refs.phase ? ', in ' : ''}<span>a project you cannot read</span></>
          )}
          {groups.length > 1 && (
            <span className="approvals-queue-groups-more" title={groups.map((group) => group.name).join(', ')}>
              {' '}+{groups.length - 1} {groups.length - 1 === 1 ? 'group' : 'groups'}
            </span>
          )}
        </p>
      )}
      {approval.deciders && (isVerification(approval) ? (
        <p className="approvals-queue-fact">
          Verified by: {approval.deciders.rule}{' '}
          <span className="approvals-queue-others">Waiting on the verifier</span>
        </p>
      ) : (
        <p className="approvals-queue-fact">
          Decided by: {approval.deciders.rule}{' '}
          {approval.status === 'pending' && (approval.decidable
            ? <span className="approvals-queue-yours">You can decide this</span>
            : <span className="approvals-queue-others">Waiting on someone else</span>)}
        </p>
      ))}
    </div>
  );
}

function emptyText(filter: ApprovalsQueueFilter, mount: ApprovalsQueueMount): string {
  if (mount === 'access-manager') return `No ${filter === 'pending' ? 'pending ' : ''}approvals.`;
  if (filter === 'pending') return 'No pending decisions.';
  if (filter === 'decided') return 'No decided approvals.';
  return 'No approvals.';
}

function isBatchSelectable(approval: ApprovalItem): boolean {
  return (
    approval.status === 'pending' &&
    approval.decidable === true &&
    !isSkillPublish(approval) &&
    !isVerification(approval) &&
    !isConnectorHold(approval) &&
    !isLifecycleStale(approval)
  );
}

function nonSelectableReason(approval: ApprovalItem): string | null {
  if (isVerification(approval)) return 'Only a verifier on the Task decides this';
  if (isSkillPublish(approval)) return 'Decided on the Skill page';
  if (isConnectorHold(approval)) return 'Connector holds are released individually';
  if (isLifecycleStale(approval)) return 'Clears on exporter renewal';
  if (approval.decisionRefusal?.message) return approval.decisionRefusal.message;
  return null;
}

export const ApprovalsQueue: React.FC<ApprovalsQueueProps> = ({
  mount, principalById, deepLinkApprovalId, requestStepUp, surface, statusFilter, onOpenHistory,
  kindFilter = null, groupFilter = null,
}) => {
  const hub = mount === 'hub';
  const [approvals, setApprovals] = useState<ApprovalItem[]>([]);
  const [ownFilter, setOwnFilter] = useState<'pending' | 'all'>('pending');
  const filter: ApprovalsQueueFilter = hub ? (statusFilter ?? 'pending') : ownFilter;
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(deepLinkApprovalId);
  const [viewer, setViewer] = useState<ApprovalsViewer | null>(null);
  /** E1497 / W95 (hub only): pending decidable items ticked for Approve/Deny selected (max 10). */
  const [selected, setSelected] = useState<string[]>([]);
  const deepLinkRef = useRef<HTMLLIElement>(null);
  const headingId = hub ? 'approvals-queue-heading' : 'axm-approvals-heading';

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const query = hub
        ? hubListQuery(filter, kindFilter, groupFilter)
        : (filter === 'pending' ? '?status=pending' : '');
      const data = await readJson(await authenticatedFetch(`${API_BASE}/approvals${query}`));
      if (!Array.isArray(data.approvals)) throw new Error('Could not load approvals');
      const listed = data.approvals as ApprovalItem[];
      setApprovals(filter === 'decided' ? listed.filter((approval) => approval.status !== 'pending') : listed);
      const standing = data.viewer;
      setViewer(standing && typeof standing.isRoot === 'boolean' && typeof standing.isAdministrator === 'boolean'
        ? {
            isRoot: standing.isRoot,
            isAdministrator: standing.isAdministrator,
            ...(Array.isArray(standing.authorityEditDecidableIds)
              ? { authorityEditDecidableIds: standing.authorityEditDecidableIds.map(String) }
              : {}),
          }
        : null);
      setLoadFailed(false);
    } catch (caught) {
      setLoadFailed(true);
      surface('error', caught instanceof Error ? caught.message : 'Could not load approvals');
    } finally {
      setLoading(false);
    }
  }, [filter, surface, hub, kindFilter, groupFilter]);

  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    if (deepLinkApprovalId && typeof deepLinkRef.current?.scrollIntoView === 'function') {
      deepLinkRef.current.scrollIntoView({ block: 'center' });
    }
  }, [deepLinkApprovalId, approvals.length]);

  const handleUnifiedSingleDecide = (approval: ApprovalItem, payload: UnifiedDecisionPayload) => {
    const offer = approval.stepUpOffer;
    const graceable = hub && payload.decision === 'approve' && !payload.requiresInteractiveStepUp && offer?.grace === true;
    const credential = isCredentialRequest(approval);
    const authorityEdit = isAuthorityEdit(approval);
    const grant = isAccessRequest(approval) && !credential;
    const changeRequest = isChangeRequest(approval);
    requestStepUp({
      action: 'approval.decide',
      targetId: approval.id,
      description: payload.description,
      ...(graceable && offer ? { grace: { decisionDigest: offer.decisionDigest, request: <StepUpRequestView approval={approval} /> } } : {}),
      onToken: async (stepUpToken) => {
        setBusyId(approval.id);
        try {
          const sent = await sendWithStepUpRetry(
            (token) => authenticatedFetch(`${API_BASE}/approvals/${approval.id}/${payload.decision}`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ ...payload.body, stepUpToken: token }),
            }),
            stepUpToken,
            { action: 'approval.decide', targetId: approval.id },
            (challenge) => new Promise<string | null>((resolve) => requestStepUp({
              action: challenge.action,
              targetId: challenge.targetId,
              description: 'Your confirmation was no longer valid when the decision arrived. Confirm it is you once more to finish this decision.',
              onToken: resolve,
              onCancel: () => resolve(null),
            })),
          );
          const answer = (sent.body ?? {}) as {
            success?: boolean;
            message?: string;
            error?: string;
            code?: string;
            selfApproved?: boolean;
            bulkRun?: { status?: string; totalItems?: number };
          };
          if (!sent.response.ok || answer.success === false) {
            const said = answer.message || answer.error || `Request failed (${sent.response.status})`;
            if (answer.code === 'EDIT_STALE') {
              await load();
              void pendingApprovals.refresh();
              throw new Error(`EDIT_STALE: ${said} This request has lapsed and the queue was refreshed.`);
            }
            throw new Error(changeRequest && answer.code ? `${answer.code}: ${said}` : said);
          }
          if (payload.decision === 'deny') {
            surface('notice', 'Denied and recorded in the audit ledger.');
          } else if (changeRequest) {
            const bulkQueued = answer.bulkRun?.status === 'queued';
            surface('notice', bulkQueued
              ? `Approved. Queued bulk run (${answer.bulkRun?.totalItems ?? approval.change?.bulkTargetCount ?? 0} items) for background execution.`
              : answer.selfApproved
                ? 'Approved (recorded as self-approval). The change is applied now and recorded in the audit ledger.'
                : 'Approved. The change is applied now and recorded in the audit ledger.');
          } else if (authorityEdit) {
            surface('notice', 'Approved. The edit is applied now with the chosen lifetime.');
          } else if (credential) {
            surface('notice', 'Approved. The connector collects the new credential with the same key within 24 hours; the secret is shown to it once, and its current credential stays live.');
          } else if (grant && approval.accessRequest) {
            const exp = typeof payload.body.editedExpiresAt === 'string'
              ? payload.body.editedExpiresAt
              : approval.accessRequest.requestedExpiresAt;
            surface('notice', `Approved. The grant rows are written on the Account now and expire at ${formatDateTime(exp, exp)}.`);
          } else {
            surface('notice', 'Approved. The requesting connector collects the credential with the same key it requested with; the authorization lapses unused after 24 hours.');
          }
          await load();
          void pendingApprovals.refresh();
        } catch (caught) {
          surface('error', caught instanceof Error ? caught.message : `Could not ${payload.decision} the approval`);
        } finally {
          setBusyId(null);
        }
      },
    });
  };

  const releaseHold = (approval: ApprovalItem, release: { durationHours: number; extraShare: number | null }) => {
    const route = approval.decideVia?.release;
    if (!route) return;
    requestStepUp({
      action: 'connector.hold.release',
      targetId: approval.id,
      description: `Release the hold on ${approval.requesterHandle ?? approval.requesterPrincipalId} for ${release.durationHours} hours${release.extraShare !== null ? `, with ${release.extraShare} extra points` : ''}.`,
      onToken: async (stepUpToken) => {
        setBusyId(approval.id);
        try {
          const body: Record<string, unknown> = { durationHours: release.durationHours };
          if (release.extraShare !== null) body.extraShare = release.extraShare;
          const sent = await sendWithStepUpRetry(
            (token) => authenticatedFetch(`${API_BASE}${route}`, {
              method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...body, stepUpToken: token }),
            }),
            stepUpToken,
            { action: 'connector.hold.release', targetId: approval.id },
            (challenge) => new Promise<string | null>((resolve) => requestStepUp({
              action: challenge.action,
              targetId: challenge.targetId,
              description: 'Your confirmation was no longer valid when the release arrived. Confirm it is you once more to finish it.',
              onToken: resolve,
              onCancel: () => resolve(null),
            })),
          );
          const answer = (sent.body ?? {}) as { success?: boolean; message?: string; error?: string };
          if (!sent.response.ok || answer.success === false) {
            throw new Error(answer.message || answer.error || `Request failed (${sent.response.status})`);
          }
          surface('notice', 'Released. The connector may start work again; the release is recorded in the audit ledger and the Timeline.');
          await load();
          void pendingApprovals.refresh();
        } catch (caught) {
          surface('error', caught instanceof Error ? caught.message : 'Could not release the hold');
        } finally {
          setBusyId(null);
        }
      },
    });
  };

  const selectableIds = hub ? approvals.filter(isBatchSelectable).map((a) => a.id) : [];
  const allCapSelected =
    selectableIds.length > 0 && selectableIds.slice(0, APPROVAL_BATCH_MAX).every((id) => selected.includes(id));

  /** One item, in either mount: the row, the hub's facts, and the unified review card. */
  const renderItem = (approval: ApprovalItem): React.ReactElement => {
    const expanded = expandedId === approval.id;
    const requester = principalById.get(approval.requesterPrincipalId);
    const grant = isAccessRequest(approval);
    const authorityEdit = isAuthorityEdit(approval);
    const skillPublish = isSkillPublish(approval);
    const verification = isVerification(approval);
    const changeRequest = isChangeRequest(approval);
    const connectorHold = isConnectorHold(approval);
    const lifecycleStale = isLifecycleStale(approval);
    const mayDecide = hub
      ? (approval.status === 'pending' && approval.decidable === true)
      : (approval.status === 'pending' && (changeRequest ? approval.decidable === true : approval.decidable !== false && viewerMayDecide(viewer, approval)));
    const selectable = hub && isBatchSelectable(approval);
    return (
      <li key={approval.id} ref={approval.id === deepLinkApprovalId ? deepLinkRef : undefined}
          className={`axm-item ${approval.id === deepLinkApprovalId ? 'axm-item--linked' : ''}`}>
        <div className="axm-item-row">
          {selectable && (
            <input
              type="checkbox" className="approvals-queue-select"
              aria-label={`Select for batch decision: ${approval.requesterHandle ?? principalLabel(requester)}, ${subjectLabel(approval)}`}
              checked={selected.includes(approval.id)}
              disabled={!selected.includes(approval.id) && selected.length >= APPROVAL_BATCH_MAX}
              onChange={(event) => {
                const on = event.target.checked;
                setSelected((current) => (on ? (current.length >= APPROVAL_BATCH_MAX || current.includes(approval.id) ? current : [...current, approval.id])
                  : current.filter((id) => id !== approval.id)));
              }}
            />
          )}
          <RequestStateChip status={approval.status} />
          {(hub || grant || authorityEdit || changeRequest) && <span className="approvals-queue-kind">{authorityEdit ? approval.authorityEdit?.objectKindLabel ?? 'Authority edit' : approvalKindLabel(approvalKind(approval))}</span>}
          <span className="axm-item-title">
            <strong>{approval.requesterHandle ?? principalLabel(requester)}</strong>
            <small>{askLine(approval)}</small>
          </span>
          {hub && approval.status === 'pending' && !selectable && (() => {
            const reason = nonSelectableReason(approval);
            return reason ? <span className="approvals-queue-nonselectable">{reason}</span> : null;
          })()}
          <span className="axm-item-meta">{formatDateTime(approval.requestedAt, approval.requestedAt)}</span>
          {hub && onOpenHistory && !skillPublish && !verification && !connectorHold && !lifecycleStale && (
            <Button
              variant="secondary" size="compact" icon={<History size={16} />}
              ariaLabel={`History: ${approval.requesterHandle ?? principalLabel(requester)}, ${subjectLabel(approval)}`}
              onClick={(event) => onOpenHistory(approval, event.currentTarget)}
            >
              History
            </Button>
          )}
          <Button
            variant="secondary" size="compact"
            ariaExpanded={expanded}
            onClick={() => setExpandedId(expanded ? null : approval.id)}
          >
            {expanded ? 'Hide' : 'Review'}
          </Button>
        </div>
        {hub && <HubFacts approval={approval} />}
        {expanded && (
          <div className="axm-item-detail">
            <UnifiedApprovalReviewCard
              approval={approval}
              principalById={principalById}
              mode="inline"
              mayDecide={mayDecide}
              busy={busyId !== null}
              onSingleDecide={handleUnifiedSingleDecide}
              onReleaseHold={releaseHold}
              requestStepUp={requestStepUp}
              onOpenHistory={hub ? onOpenHistory : undefined}
            />
          </div>
        )}
      </li>
    );
  };

  return (
    <section className="axm-section" aria-labelledby={headingId}>
      <div className="axm-section-head">
        <h2 id={headingId}><Inbox aria-hidden="true" /> {hub ? 'Requests' : 'Pending approvals'}</h2>
        <div className="axm-section-tools">
          {!hub && (
            <label className="axm-filter">
              Show
              <Select value={ownFilter} onChange={(event) => setOwnFilter(event.target.value as 'pending' | 'all')}>
                <option value="pending">pending only</option>
                <option value="all">every state</option>
              </Select>
            </label>
          )}
          {hub && selectableIds.length > 0 && (
            <Button
              variant="secondary"
              size="compact"
              disabled={allCapSelected}
              onClick={() => setSelected(selectableIds.slice(0, APPROVAL_BATCH_MAX))}
            >
              Select all I can decide
            </Button>
          )}
          <Button variant="secondary" size="compact" icon={<RefreshCw size={16} />} onClick={() => load()} ariaLabel="Refresh approvals">Refresh</Button>
        </div>
      </div>
      <p className="axm-section-intro">
        Review each request&rsquo;s diff, requester standing, and expiry before approving or denying with step-up confirmation.{' '}
        <HelpTip label="Help: Approval rules" title="Approval authority and step-up" docPath="/docs/approvals">
          Root and administrators decide all requests; Account owners decide their own connectors&rsquo; agent-mint requests. Approved credentials and agents collect within 24 hours.
        </HelpTip>
      </p>
      {!hub && (
        <p className="approvals-queue-hub-link">
          <Link to={deepLinkApprovalId ? `/approvals?approval=${encodeURIComponent(deepLinkApprovalId)}` : '/approvals'}>
            Open in approvals hub
          </Link>
        </p>
      )}
      {loading ? (
        <div className="axm-state"><Loader2 className="axm-spin" aria-hidden="true" /> Loading approvals…</div>
      ) : loadFailed ? (
        <div className="approvals-queue-failed" role="alert">
          <span>Couldn&rsquo;t load approvals.</span>
          <Button variant="secondary" size="compact" onClick={() => load()}>Retry</Button>
        </div>
      ) : approvals.length === 0 ? (
        <div className="axm-empty">{emptyText(filter, mount)}</div>
      ) : hub ? (
        <>
        {selected.length > 0 && (
          <div className="approvals-queue-batch" role="region" aria-label="Selected approvals">
            <span>{selected.length} selected (max {APPROVAL_BATCH_MAX}). Review diffs together before confirming.</span>
            <Button variant="secondary" size="compact" onClick={() => setSelected([])}>Clear</Button>
            <Button variant="danger" size="compact" icon={<XCircle size={16} />} onClick={() => window.location.assign(batchReviewHref(selected, 'deny'))}>
              Deny selected
            </Button>
            <Button variant="success" size="compact" icon={<BadgeCheck size={16} />} onClick={() => window.location.assign(batchReviewHref(selected, 'approve'))}>
              Approve selected
            </Button>
          </div>
        )}
        {groupHubItems(approvals).map((section: HubSection<ApprovalItem>) => (
          <section key={section.key} className="approvals-queue-section" aria-labelledby={`approvals-section-${section.key}`}>
            <h3 id={`approvals-section-${section.key}`} className="approvals-queue-section-heading">
              {section.title} <span className="axm-muted">({section.items.length})</span>
            </h3>
            <ul className="axm-list">{section.items.map(renderItem)}</ul>
          </section>
        ))}
        </>
      ) : (
        <ul className="axm-list">{approvals.map(renderItem)}</ul>
      )}
    </section>
  );
};
