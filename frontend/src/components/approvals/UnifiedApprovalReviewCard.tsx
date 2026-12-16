import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useInRouterContext } from 'react-router-dom';
import {
  AlertTriangle,
  BadgeCheck,
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  ClipboardCheck,
  Copy,
  History,
  ShieldAlert,
  XCircle,
} from 'lucide-react';
import type { Principal } from '../../types/task';
import { authenticatedFetch } from '../../utils/auth';
import { formatDateTime, formatInstantUtc } from '../../utils/dateFormat';
import {
  COLLECT_CLOCK_SENTENCE,
  VERIFIER_FLAG_SENTENCES,
  startsCollectClock,
} from '../../utils/approvalBatch';
import { projectPath } from '../../utils/projectRoutes';
import { skillPath, skillVersionPath } from '../../utils/skillRoutes';
import { Button } from '../Button';
import { HelpTip } from '../ui/HelpTip';
import { ScrollTable } from '../ui/ScrollTable';
import { Select } from '../ui/Select';
import { ruleSummary, type ProfileRule, type StepUpRequest } from '../access/accessShared';
import { actionLabel } from './ApprovalDrawer';
import { BeforeAndAfter } from './ChangeRequestDetail';
import {
  type ApprovalEvent,
  type ApprovalItem,
  type ChangeLifetimeChoice,
  type CredentialDecision,
  CHANGE_LIFETIME_LABELS,
  changeLifetimeChoice,
  isAccessRequest,
  isAuthorityEdit,
  isChangeRequest,
  isConnectorHold,
  isCredentialRequest,
  isLifecycleStale,
  isSkillPublish,
  isVerification,
} from './approvals';
import { BulkChangeRequestCard } from './BulkChangeRequestCard';
import {
  IdentityTerminateFacts,
  KNOWLEDGE_CONFIGURATION_TARGET,
  KNOWLEDGE_SOURCE_TARGETS,
  KnowledgeConfigurationFacts,
  KnowledgeSourceFacts,
  KnowledgeSourceRetireFacts,
  TaskExecutionSettingsFacts,
  changeExpiryFromDate,
  changeTargetLabel,
  draftOf,
  editedChangeOf,
  exactIdsOf,
  factsFingerprint,
  fingerprintConfirmationOf,
  isRegisterNotice,
  narrowerRoles,
  useProjectTitles,
  type Draft,
} from './ChangeRequestDetail';
import { ArrayBeforeChips, ArrayDiffChips, RelationshipsDiffTable } from './ApprovalDiffWidgets';
import { NoteEraseSection } from './NoteEraseSection';
import {
  authorityEditLifetime,
  buildApprovalJsonPayload,
  extractStringArrayDiff,
  buildUnifiedDiffRows,
  diffBadgeText,
  formatUtcDateDisplay,
  grantExpiry,
  grantRulesValid,
  lifetimeWords,
  resolveRequesterStanding,
  revertHintWords,
  subjectHeading,
  type UnifiedDiffRow,
} from './unifiedApprovalDiff';
import './UnifiedApprovalReviewCard.css';

// Entry point for unified approval review card.

const API_BASE = import.meta.env.VITE_API_BASE_URL || '/api';
const DAY_MS = 24 * 60 * 60 * 1000;

export type CardBatchAction = 'approve' | 'deny' | 'skip';

export interface UnifiedDecisionPayload {
  decision: 'approve' | 'deny';
  body: Record<string, unknown>;
  narrowed: boolean;
  description: string;
  requiresInteractiveStepUp: boolean;
}

export interface UnifiedBatchCardState {
  action: CardBatchAction;
  denialReason: string;
  valid: boolean;
  narrowed: boolean;
  canUseBatchSignIn: boolean;
  payload: UnifiedDecisionPayload;
}

export interface UnifiedApprovalReviewCardProps {
  approval: ApprovalItem;
  principalById: Map<string, Principal>;
  mode: 'inline' | 'batch';
  mayDecide: boolean;
  busy?: boolean;
  initialBatchAction?: CardBatchAction;
  initialCredentialDecision?: CredentialDecision | null;
  onBatchStateChange?: (approvalId: string, state: UnifiedBatchCardState) => void;
  onSingleDecide?: (approval: ApprovalItem, payload: UnifiedDecisionPayload) => void;
  onReleaseHold?: (approval: ApprovalItem, release: { durationHours: number; extraShare: number | null }) => void;
  requestStepUp?: (request: StepUpRequest) => void;
  onOpenHistory?: (approval: ApprovalItem, trigger: HTMLElement) => void;
  headingLevel?: 3 | 4;
}

function SafeLink({ to, className, children }: { to: string; className?: string; children: React.ReactNode }) {
  const inRouter = useInRouterContext();
  const combined = className ? `approvals-queue-link ${className}` : 'approvals-queue-link';
  if (inRouter) {
    return <Link className={combined} to={to}>{children}</Link>;
  }
  const href = to.startsWith('/dashboard') ? to : `/dashboard${to.startsWith('/') ? to : `/${to}`}`;
  return <a className={combined} href={href}>{children}</a>;
}

function expiryFromDateInput(date: string, requestedExpiresAt: string): string | null {
  if (!date) return null;
  const endOfDay = Date.parse(`${date}T23:59:59.000Z`);
  if (Number.isNaN(endOfDay)) return null;
  return new Date(Math.min(endOfDay, Date.parse(requestedExpiresAt))).toISOString();
}

export const UnifiedApprovalReviewCard: React.FC<UnifiedApprovalReviewCardProps> = ({
  approval,
  principalById,
  mode,
  mayDecide,
  busy = false,
  initialBatchAction = 'approve',
  initialCredentialDecision,
  onBatchStateChange,
  onSingleDecide,
  onReleaseHold,
  requestStepUp,
  onOpenHistory,
  headingLevel = 3,
}) => {
  const idBase = `unified-review-${approval.id}`;
  const Heading = headingLevel === 3 ? 'h3' : 'h4';
  const fetchedDetailForRef = useRef<string | null>(null);
  const fetchedHistoryForRef = useRef<string | null>(null);

  const pending = approval.status === 'pending';
  const credential = isCredentialRequest(approval);
  const accessRequest = isAccessRequest(approval);
  const grant = accessRequest && !credential;
  const authorityEdit = isAuthorityEdit(approval);
  const skillPublish = isSkillPublish(approval);
  const verification = isVerification(approval);
  const changeRequest = isChangeRequest(approval);
  const connectorHold = isConnectorHold(approval);
  const lifecycleStale = isLifecycleStale(approval);

  const change = approval.change;
  const changeTargetType = change?.targetType ?? '';
  const changeRequested = (change?.spec.requested ?? {}) as Record<string, any>;
  const changeApprovedOrReq = (change?.spec.approved ?? change?.spec.requested ?? {}) as Record<string, any>;
  const isRegisterReq = Boolean(changeRequest && isRegisterNotice(changeTargetType, changeRequested));
  const isBulk = Boolean(change?.bulkMode);
  const knowledgeSource = Boolean(changeRequest && KNOWLEDGE_SOURCE_TARGETS.includes(changeTargetType));
  const configuration = Boolean(changeRequest && changeTargetType === KNOWLEDGE_CONFIGURATION_TARGET);
  const isTaskConnectorConsent = Boolean(
    changeRequest && changeTargetType === 'task.connector_selection' && String(changeRequested.targetType ?? '') === 'task',
  );
  const consentSnapshot = isTaskConnectorConsent ? (approval.contentConsentSnapshot ?? null) : null;
  const facts = (change?.spec.facts ?? null) as Record<string, any> | null;

  // Shared UI toggles
  const [showUnchanged, setShowUnchanged] = useState(false);
  const [copiedJson, setCopiedJson] = useState(false);
  const [copiedRegId, setCopiedRegId] = useState(false);

  // History / lazy detail state
  const [historyOpen, setHistoryOpen] = useState(false);
  const [detailStatus, setDetailStatus] = useState<'idle' | 'loading' | 'ready' | 'failed'>(
    initialCredentialDecision !== undefined ? 'ready' : 'idle',
  );
  const [credentialDetail, setCredentialDetail] = useState<CredentialDecision | null>(
    initialCredentialDecision ?? null,
  );
  const [events, setEvents] = useState<ApprovalEvent[] | null>(null);

  // Decision controls state
  const [batchAction, setBatchAction] = useState<CardBatchAction>(initialBatchAction);
  const [denialReason, setDenialReason] = useState('');

  // Agent-mint / Credential / Grant narrowing state
  const [keptScopes, setKeptScopes] = useState<string[]>(() => [...approval.requestedScopes]);
  const [droppedMintRuleIndexes, setDroppedMintRuleIndexes] = useState<number[]>([]);
  const [credTransport, setCredTransport] = useState<string>(approval.accessRequest?.requestedTransport ?? 'any');
  const [credExpiryDate, setCredExpiryDate] = useState<string>('');
  const [grantRules, setGrantRules] = useState<Array<ProfileRule | null>>(() =>
    approval.requestedRules.map((r) => ({ ...r, selectorIds: [...r.selectorIds], verbs: [...r.verbs] })),
  );
  const [grantSelectorText, setGrantSelectorText] = useState<Record<number, string>>({});
  const [grantExpiryInput, setGrantExpiryInput] = useState('');

  // Authority-edit lifetime
  const [authLifetimeChoice, setAuthLifetimeChoice] = useState<'' | 'keep' | 'until-task'>('');
  const [authRevertAt, setAuthRevertAt] = useState('');
  const [authRevertTouched, setAuthRevertTouched] = useState(false);

  // Change request narrowing state
  const [changeDraft, setChangeDraft] = useState<Draft>(() => draftOf(changeRequested));
  const offer = approval.lifetime ?? null;
  const [changeLifetimeChoiceVal, setChangeLifetimeChoiceVal] = useState<ChangeLifetimeChoice | ''>(
    offer?.preselected ?? '',
  );
  const [changeLifetimeDate, setChangeLifetimeDate] = useState('');

  // Connector hold controls
  const [holdHours, setHoldHours] = useState('24');
  const [holdExtra, setHoldExtra] = useState('');

  // Reset card-local edits when approval changes
  useEffect(() => {
    fetchedDetailForRef.current = null;
    fetchedHistoryForRef.current = null;
    setKeptScopes([...approval.requestedScopes]);
    setDroppedMintRuleIndexes([]);
    setCredTransport(approval.accessRequest?.requestedTransport ?? 'any');
    setCredExpiryDate('');
    setGrantRules(approval.requestedRules.map((r) => ({ ...r, selectorIds: [...r.selectorIds], verbs: [...r.verbs] })));
    setGrantSelectorText({});
    setGrantExpiryInput('');
    setAuthLifetimeChoice('');
    setAuthRevertAt('');
    setAuthRevertTouched(false);
    setChangeDraft(draftOf((approval.change?.spec.requested ?? {}) as Record<string, any>));
    setChangeLifetimeChoiceVal(approval.lifetime?.preselected ?? '');
    setChangeLifetimeDate('');
    setDenialReason('');
    setBatchAction(initialBatchAction);
    if (initialCredentialDecision !== undefined) {
      setCredentialDetail(initialCredentialDecision);
      setDetailStatus('ready');
    } else {
      setCredentialDetail(null);
      setDetailStatus('idle');
    }
    setEvents(null);
  }, [approval.id, initialBatchAction, initialCredentialDecision]);

  // Fetch credential held details when credential request expands or mounts, and lazy-load events when History opens.
  useEffect(() => {
    const wantsCredential =
      credential && initialCredentialDecision === undefined && fetchedDetailForRef.current !== approval.id;
    const wantsHistory = historyOpen && fetchedHistoryForRef.current !== approval.id;
    if (!wantsCredential && !wantsHistory) return undefined;
    if (wantsCredential) fetchedDetailForRef.current = approval.id;
    if (wantsHistory) fetchedHistoryForRef.current = approval.id;
    let live = true;
    setDetailStatus('loading');
    (async () => {
      try {
        const response = await authenticatedFetch(`${API_BASE}/approvals/${encodeURIComponent(approval.id)}`);
        const data = response.ok ? await response.json().catch(() => null) : null;
        if (!live) return;
        if (!data) {
          setDetailStatus('failed');
          return;
        }
        if (data.decision?.credential !== undefined) {
          setCredentialDetail(data.decision.credential as CredentialDecision | null);
        }
        if (Array.isArray(data.events)) {
          setEvents(data.events as ApprovalEvent[]);
        }
        setDetailStatus('ready');
      } catch {
        if (live) setDetailStatus('failed');
      }
    })();
    return () => {
      live = false;
    };
  }, [approval.id, credential, initialCredentialDecision, historyOpen]);

  // Resolve project titles for change requests referencing projectIds / grant rules.
  const referencedProjectIds = useMemo(() => {
    const ids = new Set<string>();
    if (Array.isArray(changeRequested.projectIds)) {
      for (const id of changeRequested.projectIds as string[]) ids.add(id.toLowerCase());
    }
    if (Array.isArray(changeRequested.rules)) {
      for (const rule of changeRequested.rules as ProfileRule[]) {
        if (rule.resourceType === 'project') for (const id of rule.selectorIds) ids.add(id.toLowerCase());
      }
    }
    return [...ids];
  }, [changeRequested]);
  const projectTitles = useProjectTitles(referencedProjectIds.length > 0);
  const projectName = (id: string) => projectTitles.get(id.toLowerCase()) ?? id;
  const labelOf = (value: string): string => {
    const [type, id] = value.includes(':') ? value.split(':', 2) : ['', value];
    if ((type === 'project' || type === 'compartment') && id) {
      return `${type === 'compartment' ? 'Compartment of ' : 'Project '}${projectName(id)}`;
    }
    const found = principalById.get(value);
    return found ? (found.displayName ? `${found.displayName} (${found.handle})` : found.handle) : value;
  };

  const standing = useMemo(() => resolveRequesterStanding(approval, principalById), [approval, principalById]);

  const heldScopeSet = useMemo(() => {
    if (!credentialDetail) return null;
    const set = new Set<string>();
    for (const entry of credentialDetail.requestedScopes) {
      if (entry.heldByAnyLiveCredential) set.add(entry.scope);
    }
    return set;
  }, [credentialDetail]);

  const { changedRows, unchangedRows } = useMemo(
    () =>
      buildUnifiedDiffRows(approval, {
        principalById,
        heldCredentialScopes: heldScopeSet,
        mayDecide: pending && mayDecide,
      }),
    [approval, principalById, heldScopeSet, pending, mayDecide],
  );

  // Change request validation & payload derivation
  const changeOutcome = useMemo(
    () => (changeRequest ? editedChangeOf(changeTargetType, changeRequested, changeDraft) : { edited: null, invalid: null }),
    [changeRequest, changeTargetType, changeRequested, changeDraft],
  );
  const changeLifetimeOutcome = useMemo(
    () => (changeRequest && offer && changeLifetimeChoiceVal ? changeLifetimeChoice(offer, changeLifetimeChoiceVal, changeLifetimeDate) : null),
    [changeRequest, offer, changeLifetimeChoiceVal, changeLifetimeDate],
  );
  const changeLifetimeInvalid = Boolean(changeRequest && offer !== null && changeLifetimeOutcome === null);
  const expectedFingerprint = knowledgeSource && facts ? factsFingerprint(changeTargetType, facts) : null;
  const fingerprintConfirmation = knowledgeSource
    ? fingerprintConfirmationOf(expectedFingerprint, changeDraft, approval.fingerprintConfirmation?.typedRequired === true)
    : { value: null, problem: null };

  // Derived approve payload & validity for the current card state
  const computed = useMemo((): {
    valid: boolean;
    narrowed: boolean;
    approveBody: Record<string, unknown>;
    approveDescription: string;
    denyDescription: string;
  } => {
    const requesterName = approval.requesterHandle ?? approval.requesterPrincipalId;
    if (changeRequest && change) {
      const targetWords = `${changeTargetLabel(changeTargetType)}${change.granteePrincipalId ? ` for ${change.granteeHandle ?? labelOf(change.granteePrincipalId)}` : ''}`;
      const narrowed = !isBulk && (changeOutcome.edited !== null || Boolean(changeLifetimeOutcome?.send));
      const body: Record<string, unknown> = {};
      if (!isBulk && changeOutcome.edited) body.editedChange = changeOutcome.edited;
      if (!isBulk && changeLifetimeOutcome?.send) body.lifetime = changeLifetimeOutcome.send;
      if (knowledgeSource && fingerprintConfirmation.value) body.fingerprintConfirmation = fingerprintConfirmation.value;
      if (isBulk && change.bulkDecisionDigest) body.shownDigest = change.bulkDecisionDigest;
      if (isTaskConnectorConsent && consentSnapshot?.consentDigests) body.consentDigests = consentSnapshot.consentDigests;
      const valid =
        !isRegisterReq &&
        !(isBulk && !change.bulkDecisionDigest) &&
        !(!isBulk && (changeOutcome.invalid !== null || changeLifetimeInvalid)) &&
        !(knowledgeSource && fingerprintConfirmation.value === null) &&
        !(configuration && !facts) &&
        !(isTaskConnectorConsent && !consentSnapshot);
      const descSubject = isBulk
        ? `bulk ${changeTargetLabel(changeTargetType).toLowerCase()} (${change.bulkTargetCount ?? 0} objects)`
        : targetWords;
      return {
        valid,
        narrowed,
        approveBody: body,
        approveDescription: `Approve${narrowed ? ', narrowed,' : ', as requested,'} the change request from ${requesterName}: ${descSubject}. ${isBulk ? 'Confirmed against the frozen bulk snapshot.' : 'It is applied as soon as you confirm.'}`,
        denyDescription: `Deny the change request from ${requesterName}: ${descSubject}.`,
      };
    }
    if (credential && approval.accessRequest) {
      const req = approval.accessRequest;
      const until = expiryFromDateInput(credExpiryDate, req.requestedExpiresAt);
      const pinChanged = credTransport !== (req.requestedTransport ?? 'any');
      const scopesChanged = keptScopes.length !== approval.requestedScopes.length;
      const narrowed = scopesChanged || pinChanged || until !== null;
      const body: Record<string, unknown> = {};
      if (scopesChanged) body.editedScopes = keptScopes;
      if (pinChanged) body.editedTransport = credTransport;
      if (until !== null) body.editedExpiresAt = until;
      return {
        valid: keptScopes.length > 0,
        narrowed,
        approveBody: body,
        approveDescription: `Approve${narrowed ? ', narrowed,' : ''} the credential request from ${requesterName} for ${keptScopes.join(', ')}. The connector collects the new credential with the same key within 24 hours; the secret is shown to it once.`,
        denyDescription: `Deny the credential request from ${requesterName}.`,
      };
    }
    if (grant && approval.accessRequest) {
      const req = approval.accessRequest;
      const valid = grantRulesValid(grantRules, req.requestedExpiresAt, grantExpiryInput);
      const editedGrantExpiry = grantExpiryInput ? grantExpiry(grantExpiryInput) : null;
      const ruleEdit =
        JSON.stringify(grantRules.filter((r) => r !== null)) !== JSON.stringify(approval.requestedRules);
      const narrowed =
        ruleEdit || (editedGrantExpiry !== null && Date.parse(editedGrantExpiry) < Date.parse(req.requestedExpiresAt));
      const body: Record<string, unknown> = {};
      if (ruleEdit) body.editedRules = grantRules.filter((r) => r !== null);
      if (editedGrantExpiry !== null && Date.parse(editedGrantExpiry) < Date.parse(req.requestedExpiresAt)) {
        body.editedExpiresAt = editedGrantExpiry;
      }
      const grantee = req.granteeHandle ?? req.granteePrincipalId;
      return {
        valid,
        narrowed,
        approveBody: body,
        approveDescription: `Approve${narrowed ? ', narrowed,' : ', as requested,'} the grant request from ${requesterName} for Account ${grantee}.`,
        denyDescription: `Deny the grant request from ${requesterName}.`,
      };
    }
    if (authorityEdit) {
      const lifetime = authorityEditLifetime(authLifetimeChoice, approval.accessRequest?.relatedTaskId, authRevertAt);
      const valid = Boolean(approval.authorityEdit && lifetime);
      const body: Record<string, unknown> = lifetime ? { lifetime } : {};
      const words = lifetime ? lifetimeWords(lifetime) : '';
      const subject = `${approval.authorityEdit?.objectKindLabel ?? 'Authority object'} ${approval.authorityEdit?.objectId ?? ''}`;
      return {
        valid,
        narrowed: false,
        approveBody: body,
        approveDescription: `Approve the edit to ${subject} with lifetime ${words}.`,
        denyDescription: `Deny the edit to ${subject}.`,
      };
    }
    // Agent mint fallback
    const scopesChanged = keptScopes.length !== approval.requestedScopes.length;
    const rulesChanged = droppedMintRuleIndexes.length > 0;
    const narrowed = scopesChanged || rulesChanged;
    const body: Record<string, unknown> = {};
    if (scopesChanged) body.editedScopes = keptScopes;
    if (rulesChanged) {
      body.editedRules = approval.requestedRules.filter((_, idx) => !droppedMintRuleIndexes.includes(idx));
    }
    return {
      valid: keptScopes.length > 0,
      narrowed,
      approveBody: body,
      approveDescription: `Approve the agent-mint request from ${requesterName} for task “${approval.targetTaskTitle ?? approval.targetTaskId}”.`,
      denyDescription: `Deny the agent-mint request from ${requesterName}.`,
    };
  }, [
    approval,
    authorityEdit,
    authLifetimeChoice,
    authRevertAt,
    change,
    changeLifetimeInvalid,
    changeLifetimeOutcome,
    changeOutcome,
    changeRequest,
    changeTargetType,
    configuration,
    consentSnapshot,
    credExpiryDate,
    credTransport,
    credential,
    droppedMintRuleIndexes,
    facts,
    fingerprintConfirmation.value,
    grant,
    grantExpiryInput,
    grantRules,
    isBulk,
    isRegisterReq,
    isTaskConnectorConsent,
    keptScopes,
    knowledgeSource,
  ]);

  const effectiveBatchAction: CardBatchAction = isRegisterReq && batchAction === 'approve' ? 'skip' : batchAction;

  // Report batch state to parent coordinator (`ApprovalsBatchReviewPage`)
  useEffect(() => {
    if (mode !== 'batch' || !onBatchStateChange) return;
    const chosenDecision: 'approve' | 'deny' = effectiveBatchAction === 'deny' ? 'deny' : 'approve';
    const trimmedDeny = denialReason.trim();
    const valid = effectiveBatchAction === 'skip' ? true : chosenDecision === 'deny' ? true : computed.valid;
    const canUseBatchSignIn =
      effectiveBatchAction === 'approve' &&
      !computed.narrowed &&
      approval.stepUpOffer?.batch === true &&
      !knowledgeSource &&
      !isTaskConnectorConsent &&
      !isBulk;
    const body: Record<string, unknown> =
      chosenDecision === 'approve'
        ? computed.approveBody
        : trimmedDeny
          ? { reason: trimmedDeny }
          : {};
    onBatchStateChange(approval.id, {
      action: effectiveBatchAction,
      denialReason: trimmedDeny,
      valid,
      narrowed: computed.narrowed,
      canUseBatchSignIn,
      payload: {
        decision: chosenDecision,
        body,
        narrowed: chosenDecision === 'approve' ? computed.narrowed : false,
        description: chosenDecision === 'approve' ? computed.approveDescription : computed.denyDescription,
        requiresInteractiveStepUp: !canUseBatchSignIn,
      },
    });
  }, [
    approval.id,
    approval.stepUpOffer?.batch,
    computed,
    denialReason,
    effectiveBatchAction,
    isBulk,
    isTaskConnectorConsent,
    knowledgeSource,
    mode,
    onBatchStateChange,
  ]);

  const copyJson = () => {
    const json = buildApprovalJsonPayload(approval);
    void navigator.clipboard?.writeText(json).then(() => {
      setCopiedJson(true);
      window.setTimeout(() => setCopiedJson(false), 2000);
    }).catch(() => undefined);
  };

  const toggleScope = (scope: string, list: string[], setList: (next: string[]) => void) => {
    setList(list.includes(scope) ? list.filter((s) => s !== scope) : [...list, scope]);
  };

  const visibleRows = showUnchanged ? [...changedRows, ...unchangedRows] : changedRows;
  const hiddenCount = unchangedRows.length;

  const renderYouApproveCell = (row: UnifiedDiffRow) => {
    if (!pending || !mayDecide || (mode === 'batch' && effectiveBatchAction !== 'approve')) {
      const readonlySummary =
        row.key === 'mint-rules' || row.key === 'grant-rules'
          ? (approval.status === 'approved' ? 'Approved as requested' : approval.status === 'denied' ? 'Denied' : 'Pending decision')
          : row.requestedText;
      return (
        <span>
          {mode === 'batch' && effectiveBatchAction === 'deny'
            ? '(will deny)'
            : mode === 'batch' && effectiveBatchAction === 'skip'
              ? '(skipped)'
              : readonlySummary}
        </span>
      );
    }

    switch (row.editControl) {
      case 'scopes': {
        const list = changeRequest ? changeDraft.scopes : keptScopes;
        const onToggle = (scope: string) => {
          if (changeRequest) {
            setChangeDraft((curr) => ({
              ...curr,
              scopes: curr.scopes.includes(scope) ? curr.scopes.filter((s) => s !== scope) : [...curr.scopes, scope],
            }));
          } else {
            toggleScope(scope, keptScopes, setKeptScopes);
          }
        };
        const requestedList = changeRequest ? ((changeRequested.scopes ?? []) as string[]) : approval.requestedScopes;
        const freshMap = new Map<string, boolean>();
        if (credential && credentialDetail) {
          for (const entry of credentialDetail.requestedScopes) {
            freshMap.set(entry.scope, !entry.heldByAnyLiveCredential);
          }
        }
        return (
          <div className="unified-review-edit-box">
            <span className="unified-review-muted">Approve with</span>
            <div className="axm-chipset">
              {requestedList.map((scope) => {
                const fresh = freshMap.has(scope) ? freshMap.get(scope) : null;
                return (
                  <label key={scope} className={`axm-scope ${list.includes(scope) ? '' : 'axm-scope--dropped'}`}>
                    <input type="checkbox" checked={list.includes(scope)} onChange={() => onToggle(scope)} />{' '}
                    <span className="unified-review-mono">{scope}</span>
                    {fresh !== null && (
                      <>
                        {' '}
                        <span className="approvals-queue-scope-tag">{fresh ? 'new' : 'already held'}</span>
                      </>
                    )}
                  </label>
                );
              })}
            </div>
          </div>
        );
      }
      case 'agentMintRules': {
        return (
          <div className="unified-review-edit-box">
            <div className="axm-chipset">
              {approval.requestedRules.map((rule, index) => (
                <label key={index} className={`axm-scope ${droppedMintRuleIndexes.includes(index) ? 'axm-scope--dropped' : ''}`}>
                  <input
                    type="checkbox"
                    checked={!droppedMintRuleIndexes.includes(index)}
                    onChange={() =>
                      setDroppedMintRuleIndexes((curr) =>
                        curr.includes(index) ? curr.filter((i) => i !== index) : [...curr, index],
                      )
                    }
                  />{' '}
                  {ruleSummary(rule)}
                </label>
              ))}
            </div>
            {droppedMintRuleIndexes.length === approval.requestedRules.length && (
              <p className="unified-review-muted">
                Every rule unticked: approved with none, the agent can still claim, move, report on and finish its bound task — that task only, and never beyond what the requesting connector may do there. Untick tasks:write to withhold that too.
              </p>
            )}
          </div>
        );
      }
      case 'transport': {
        const reqPin = changeRequest
          ? String(changeRequested.transport ?? 'any')
          : String(approval.accessRequest?.requestedTransport ?? 'any');
        const options = reqPin === 'any' ? ['any', 'mcp', 'api'] : [reqPin];
        if (options.length <= 1) return <span>{reqPin}</span>;
        const val = changeRequest ? changeDraft.transport : credTransport;
        const transportInputId = `${idBase}-transport`;
        return (
          <div className="unified-review-edit-box">
            <label htmlFor={transportInputId} className="unified-review-muted">
              Transport pin <span className="axm-muted">narrow from any, never wider</span>
            </label>
            <Select
              id={transportInputId}
              value={val}
              onChange={(e) => {
                if (changeRequest) setChangeDraft((curr) => ({ ...curr, transport: e.target.value }));
                else setCredTransport(e.target.value);
              }}
            >
              {options.map((pin) => <option key={pin} value={pin}>{pin}</option>)}
            </Select>
          </div>
        );
      }
      case 'expiresAt': {
        if (grant && approval.accessRequest) {
          return (
            <div className="unified-review-edit-box">
              <label htmlFor={`${idBase}-grant-expiry`} className="unified-review-muted">
                Approve until (UTC) <span className="axm-muted">optional; earlier than requested</span>
              </label>
              <input
                id={`${idBase}-grant-expiry`}
                className="form-input"
                type="datetime-local"
                value={grantExpiryInput}
                max={approval.accessRequest.requestedExpiresAt.slice(0, 16)}
                onChange={(e) => setGrantExpiryInput(e.target.value)}
              />
            </div>
          );
        }
        const reqIso = changeRequest ? String(changeRequested.expiresAt ?? '') : String(approval.accessRequest?.requestedExpiresAt ?? '');
        const maxDate = reqIso ? reqIso.slice(0, 10) : new Date(Date.now() + 90 * DAY_MS).toISOString().slice(0, 10);
        const val = changeRequest ? changeDraft.expiryDate : credExpiryDate;
        return (
          <div className="unified-review-edit-box">
            <label htmlFor={`${idBase}-date-expiry`} className="unified-review-muted">
              Approve until (UTC, optional)
            </label>
            <input
              id={`${idBase}-date-expiry`}
              className="form-input"
              type="date"
              value={val}
              max={maxDate}
              onChange={(e) => {
                if (changeRequest) setChangeDraft((curr) => ({ ...curr, expiryDate: e.target.value }));
                else setCredExpiryDate(e.target.value);
              }}
            />
            {val && changeRequest && changeExpiryFromDate(val, changeRequested.expiresAt) === null && (
              <p className="unified-review-muted" role="alert">Expiry must be in the future and no later than requested.</p>
            )}
          </div>
        );
      }
      case 'grantRules': {
        const sourceRules = changeRequest ? ((changeRequested.rules ?? []) as ProfileRule[]) : approval.requestedRules;
        const currentRules = changeRequest ? changeDraft.rules : grantRules;
        const setRuleAt = (idx: number, edit: (curr: ProfileRule | null, orig: ProfileRule) => ProfileRule | null) => {
          if (changeRequest) {
            setChangeDraft((curr) => {
              const next = [...curr.rules];
              next[idx] = edit(next[idx], sourceRules[idx]);
              return { ...curr, rules: next };
            });
          } else {
            setGrantRules((curr) => {
              const next = [...curr];
              next[idx] = edit(next[idx], sourceRules[idx]);
              return next;
            });
          }
        };
        return (
          <div className="unified-review-edit-box">
            <span className="unified-review-muted">Approve with</span>
            {sourceRules.map((orig, idx) => {
              const kept = currentRules[idx];
              const selectorTxt = changeRequest
                ? (changeDraft.selectorText?.[idx] ?? '')
                : (grantSelectorText[idx] ?? '');
              return (
                <fieldset key={`${orig.resourceType}-${idx}`} className="change-request-fieldset">
                  <legend>{orig.resourceType}</legend>
                  <label className="axm-scope">
                    <input
                      type="checkbox"
                      checked={Boolean(kept)}
                      onChange={() =>
                        setRuleAt(idx, (c, o) =>
                          c ? null : { ...o, selectorIds: [...o.selectorIds], verbs: [...o.verbs] },
                        )
                      }
                    />{' '}
                    Include row
                  </label>
                  {kept && (
                    <>
                      <div className="axm-chipset">
                        {orig.verbs.map((verb) => (
                          <label key={verb} className={`axm-scope ${kept.verbs.includes(verb) ? '' : 'axm-scope--dropped'}`}>
                            <input
                              type="checkbox"
                              checked={kept.verbs.includes(verb)}
                              onChange={() =>
                                setRuleAt(idx, (c, o) =>
                                  c
                                    ? {
                                        ...c,
                                        verbs: o.verbs.filter((v) =>
                                          v === verb ? !c.verbs.includes(v) : c.verbs.includes(v),
                                        ),
                                      }
                                    : null,
                                )
                              }
                            />{' '}
                            {verb}
                          </label>
                        ))}
                      </div>
                      {orig.selectorForm === 'all-of-type' ? (
                        <div>
                          <Select
                            aria-label={`Selector for ${orig.resourceType}`}
                            value={kept.selectorForm}
                            onChange={(e) => {
                              const form = e.target.value === 'exact' ? 'exact' : 'all-of-type';
                              setRuleAt(idx, (c) =>
                                c ? { ...c, selectorForm: form, selectorIds: form === 'exact' ? exactIdsOf(selectorTxt) : [] } : null,
                              );
                            }}
                          >
                            <option value="all-of-type">Every current and future {orig.resourceType}</option>
                            <option value="exact">Only these exact IDs</option>
                          </Select>
                          {kept.selectorForm === 'exact' && (
                            <textarea
                              aria-label={`Exact ${orig.resourceType} IDs`}
                              className="form-input"
                              value={selectorTxt}
                              onChange={(e) => {
                                const text = e.target.value;
                                if (changeRequest) {
                                  setChangeDraft((curr) => {
                                    const arr = [...(curr.selectorText ?? [])];
                                    arr[idx] = text;
                                    const nextRules = [...curr.rules];
                                    const row = nextRules[idx];
                                    if (row) nextRules[idx] = { ...row, selectorIds: exactIdsOf(text) };
                                    return { ...curr, selectorText: arr, rules: nextRules };
                                  });
                                } else {
                                  setGrantSelectorText((curr) => ({ ...curr, [idx]: text }));
                                  setRuleAt(idx, (c) => (c ? { ...c, selectorIds: exactIdsOf(text) } : null));
                                }
                              }}
                            />
                          )}
                        </div>
                      ) : (
                        <div className="axm-chipset">
                          {orig.selectorIds.map((id) => {
                            const objectTitle = !changeRequest
                              ? approval.accessRequest?.ruleViews?.[idx]?.objects.find((o) => o.id === id)?.title
                              : undefined;
                            return (
                              <label
                                key={id}
                                className={`axm-scope ${kept.selectorIds.includes(id) ? '' : 'axm-scope--dropped'}`}
                              >
                                <input
                                  type="checkbox"
                                  checked={kept.selectorIds.includes(id)}
                                  onChange={() =>
                                    setRuleAt(idx, (c, o) =>
                                      c
                                        ? {
                                            ...c,
                                            selectorIds: o.selectorIds.filter((v) =>
                                              v === id ? !c.selectorIds.includes(v) : c.selectorIds.includes(v),
                                            ),
                                          }
                                        : null,
                                    )
                                  }
                                />{' '}
                                {objectTitle ?? (orig.resourceType === 'project' ? projectName(id) : id)}
                              </label>
                            );
                          })}
                        </div>
                      )}
                    </>
                  )}
                </fieldset>
              );
            })}
          </div>
        );
      }
      case 'projectIds': {
        const allIds = (changeRequested.projectIds ?? []) as string[];
        return (
          <div className="axm-chipset">
            {allIds.map((pid) => (
              <label key={pid} className={`axm-scope ${changeDraft.projectIds.includes(pid) ? '' : 'axm-scope--dropped'}`}>
                <input
                  type="checkbox"
                  checked={changeDraft.projectIds.includes(pid)}
                  onChange={() =>
                    setChangeDraft((curr) => ({
                      ...curr,
                      projectIds: curr.projectIds.includes(pid)
                        ? curr.projectIds.filter((x) => x !== pid)
                        : [...curr.projectIds, pid],
                    }))
                  }
                />{' '}
                {projectName(pid)}
              </label>
            ))}
          </div>
        );
      }
      case 'operation':
        return (
          <Select
            aria-label="Operation"
            value={changeDraft.operation}
            onChange={(e) => setChangeDraft((curr) => ({ ...curr, operation: e.target.value }))}
          >
            <option value="write">write</option>
            <option value="read">read</option>
          </Select>
        );
      case 'role': {
        const heldRole = typeof change?.spec.before?.role === 'string' ? (change.spec.before.role as string) : null;
        return (
          <Select
            aria-label="Role"
            value={changeDraft.role}
            onChange={(e) => setChangeDraft((curr) => ({ ...curr, role: e.target.value }))}
          >
            {narrowerRoles(String(changeRequested.role ?? ''), heldRole).map((role) => (
              <option key={role} value={role}>{role}</option>
            ))}
          </Select>
        );
      }
      case 'allowedNetworks': {
        const nets = (Array.isArray(changeRequested.allowedNetworks) ? changeRequested.allowedNetworks : []) as string[];
        return (
          <div className="axm-chipset">
            {nets.map((net) => (
              <label
                key={net}
                className={`axm-scope ${(changeDraft.allowedNetworks ?? []).includes(net) ? '' : 'axm-scope--dropped'}`}
              >
                <input
                  type="checkbox"
                  checked={(changeDraft.allowedNetworks ?? []).includes(net)}
                  onChange={() =>
                    setChangeDraft((curr) => {
                      const prev = curr.allowedNetworks ?? [];
                      return {
                        ...curr,
                        allowedNetworks: prev.includes(net) ? prev.filter((n) => n !== net) : [...prev, net],
                      };
                    })
                  }
                />{' '}
                {net}
              </label>
            ))}
          </div>
        );
      }
      case 'slug':
        return (
          <input
            aria-label="Slug"
            className="form-input"
            type="text"
            value={changeDraft.slug ?? ''}
            onChange={(e) => setChangeDraft((curr) => ({ ...curr, slug: e.target.value }))}
          />
        );
      default:
        if (row.key === 'mint-rules') {
          return <span>Bound task only (with tasks:write)</span>;
        }
        return <span>{row.requestedText}</span>;
    }
  };

  // Related refs extraction (accessRequest carries resolved explicit titles when set)
  const taskId = approval.accessRequest?.relatedTaskId ?? approval.refs?.task?.id ?? approval.targetTaskId ?? change?.relatedTaskId ?? null;
  const taskTitle = approval.accessRequest?.relatedTaskTitle ?? approval.refs?.task?.title ?? approval.targetTaskTitle ?? null;
  const phaseId = approval.accessRequest?.relatedPhaseId ?? approval.refs?.phase?.id ?? change?.relatedPhaseId ?? null;
  const phaseTitle = approval.accessRequest?.relatedPhaseName ?? approval.refs?.phase?.title ?? null;
  const projectId = approval.accessRequest?.relatedProjectId ?? approval.refs?.project?.id ?? null;
  const projectTitle = approval.accessRequest?.relatedProjectTitle ?? approval.refs?.project?.title ?? null;

  const reasonText = change?.reason ?? approval.accessRequest?.reason ?? null;
  const verifierFlags = approval.view === 'requester' ? [] : (approval.stepUpOffer?.verifierFlags ?? []);
  const relationships = approval.view === 'requester' ? null : (approval.relationships ?? null);

  const authLifetimeResolved = authorityEdit
    ? authorityEditLifetime(authLifetimeChoice, approval.accessRequest?.relatedTaskId, authRevertAt)
    : null;
  const authShowRevertError =
    authorityEdit &&
    authLifetimeChoice === 'until-task' &&
    !authLifetimeResolved &&
    (Boolean(authRevertAt) || authRevertTouched);

  const durationHoursNum = Number(holdHours);
  const extraShareNum = holdExtra.trim() === '' ? null : Number(holdExtra);
  const holdDurationValid = Number.isFinite(durationHoursNum) && durationHoursNum > 0 && durationHoursNum <= 168;
  const holdExtraValid =
    extraShareNum === null || (Number.isFinite(extraShareNum) && extraShareNum > 0 && extraShareNum <= 100);

  return (
    <div className="unified-review-card" data-approval-id={approval.id}>
      {/* SECTION 1: WHO */}
      <section className="unified-review-section" aria-label="Who">
        <div className="unified-review-section-head">
          <Heading className="unified-review-section-title">1. Who</Heading>
          <div className="unified-review-who-row">
            {standing.isAutomationConnector && (
              <span className="unified-review-standing-badge unified-review-standing-badge--connector">
                Automation Connector
              </span>
            )}
            <span className="unified-review-standing-badge">{standing.requesterKind}</span>
            {standing.ownerRole && (
              <span className="unified-review-standing-badge">Role: {standing.ownerRole}</span>
            )}
          </div>
        </div>
        <dl className="unified-review-facts">
          <dt>Kind</dt>
          <dd>{subjectHeading(approval)}</dd>
          <dt>Requested by</dt>
          <dd>
            {`Requester: ${standing.requesterLabel}`}{' '}
            <SafeLink className="unified-review-link" to={standing.requesterAccessMapHref}>
              View on Access Map
            </SafeLink>
          </dd>
          {standing.ownerLabel && (
            <>
              <dt>Account Owner</dt>
              <dd>
                {`Owner: ${standing.ownerLabel}${standing.ownerRole ? ` (${standing.ownerRole})` : ''}`}
                {standing.ownerAccessMapHref && (
                  <>
                    {' '}
                    <SafeLink className="unified-review-link" to={standing.ownerAccessMapHref}>
                      Owner on Access Map
                    </SafeLink>
                  </>
                )}
              </dd>
            </>
          )}
          {(standing.groupsLabel || standing.ownershipClass) && (
            <>
              <dt>Group stewardship</dt>
              <dd>{standing.groupsLabel ?? standing.ownershipClass}</dd>
            </>
          )}
          {approval.accessRequest && (
            <>
              <dt>For Account</dt>
              <dd>{approval.accessRequest.granteeHandle ?? approval.accessRequest.granteePrincipalId}</dd>
            </>
          )}
          {change?.targetType === 'warrant.create' && (() => {
            const holder = (change.spec.before as Record<string, unknown> | undefined)?.holder as Record<string, unknown> | undefined;
            return (
              <>
                <dt>Holder</dt>
                <dd>{holder ? `${String(holder.handle ?? '')} (${String(holder.status ?? '')})` : String(change.targetId ?? '')}</dd>
              </>
            );
          })()}
          {(change?.targetId || approval.authorityEdit?.objectId) && (
            <>
              <dt>Object</dt>
              <dd className="unified-review-mono">{change?.targetId ?? approval.authorityEdit?.objectId}</dd>
            </>
          )}
          {verification && approval.verification && (
            <>
              <dt>Verifier</dt>
              <dd>
                {standing.verifierLabel}
                {approval.verification.serviceName ? ` through ${approval.verification.serviceName}` : ''}
              </dd>
            </>
          )}
        </dl>
        {verifierFlags.map((flag) => (
          <p key={flag} className="unified-review-flag" role="note">
            <AlertTriangle size={16} aria-hidden="true" /> {VERIFIER_FLAG_SENTENCES[flag] ?? flag}
          </p>
        ))}
        {pending && mayDecide && approval.selfCases?.includes('a') && (
          <p className="unified-review-flag" role="note">
            <ShieldAlert size={16} aria-hidden="true" /> You, or your Connector/Agent, filed this: approving records a self-approval.
          </p>
        )}
      </section>

      {/* SECTION 2: WHAT CHANGES */}
      <section className="unified-review-section" aria-label="What changes">
        <div className="unified-review-section-head">
          <Heading className="unified-review-section-title">2. What changes</Heading>
          <div className="unified-review-section-tools">
            {hiddenCount > 0 && (
              <Button
                type="button"
                variant="secondary"
                size="compact"
                onClick={() => setShowUnchanged((v) => !v)}
              >
                {showUnchanged ? 'Hide unchanged' : `Show all ${hiddenCount} unchanged`}
              </Button>
            )}
            <Button
              type="button"
              variant="secondary"
              size="compact"
              icon={copiedJson ? <Check size={16} /> : <Copy size={16} />}
              onClick={copyJson}
            >
              {copiedJson ? 'Copied JSON' : 'Copy as JSON'}
            </Button>
          </div>
        </div>

        {isBulk && approval.change && (
          <BulkChangeRequestCard approval={approval} labelOf={labelOf} />
        )}
        {changeRequest && approval.change && (
          <BeforeAndAfter
            fields={approval.fieldDiff ?? []}
            relationships={relationships}
            labelOf={labelOf}
            headingLevel={headingLevel}
          />
        )}

        <ScrollTable caption="What changes">
          <table className="unified-review-table" aria-label="What changes">
            <caption>What changes</caption>
            <thead>
              <tr>
                <th scope="col">Field</th>
                <th scope="col">Now</th>
                <th scope="col">Requested</th>
                <th scope="col">You approve</th>
              </tr>
            </thead>
            <tbody>
              {visibleRows.length === 0 ? (
                <tr>
                  <td colSpan={4}>No field changes.</td>
                </tr>
              ) : (
                visibleRows.map((row) => (
                  <tr key={row.key}>
                    <th scope="row">{row.label}</th>
                    <td>{row.arrayDiff ? <ArrayBeforeChips diff={row.arrayDiff} /> : row.nowText}</td>
                    <td>
                      <span className={`unified-diff-badge unified-diff-badge--${row.status}`}>
                        {diffBadgeText(row.status)}
                      </span>{' '}
                      {row.key === 'grant-rules' && approval.accessRequest?.ruleViews ? (
                        <ul className="approvals-queue-rules">
                          {approval.accessRequest.ruleViews.map((view, idx) => (
                            <li key={`${view.resourceType}-${idx}`} className="approvals-queue-rule">
                              <strong>{view.resourceType}</strong>{' '}
                              {view.allOfType !== null ? (
                                <em>{view.allOfType}</em>
                              ) : (
                                view.objects.map((obj, oIdx) => (
                                  <React.Fragment key={obj.id}>
                                    {oIdx > 0 && ', '}
                                    {view.resourceType === 'task' ? (
                                      <SafeLink className="unified-review-link" to={`/tasks/${encodeURIComponent(obj.id)}`}>
                                        {obj.title ?? obj.id}
                                      </SafeLink>
                                    ) : (
                                      <span>{obj.title ?? obj.id}</span>
                                    )}
                                  </React.Fragment>
                                ))
                              )}
                              {` — ${view.verbs.join(', ')}`}
                            </li>
                          ))}
                        </ul>
                      ) : row.key === 'mint-rules' && approval.requestedRules.length > 0 ? (
                        <ul className="approvals-queue-rules">
                          {approval.requestedRules.map((rule, idx) => (
                            <li key={idx} className="approvals-queue-rule">
                              <span>{ruleSummary(rule)}</span>
                            </li>
                          ))}
                        </ul>
                      ) : row.arrayDiff ? (
                        <ArrayDiffChips diff={row.arrayDiff} />
                      ) : (
                        <span>{row.requestedText}</span>
                      )}
                    </td>
                    <td>{renderYouApproveCell(row)}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </ScrollTable>

        {connectorHold && approval.connectorHold && (
          <p className="unified-review-muted">
            {approval.connectorHold.agentsOnly
              ? 'Only the connector’s agents: its own credential keeps working, but no new agent run starts.'
              : 'The connector and every agent under it: they may read, record where they stopped and finish, but not claim, create or verify.'}
          </p>
        )}

        {credential && (() => {
          const chosenScopes = pending && mayDecide ? keptScopes : (approval.approvedScopes ?? approval.requestedScopes);
          const realSet = credentialDetail
            ? chosenScopes.filter((s) => credentialDetail.effectiveAfterIssue.includes(s) || !credentialDetail.inertScopes.includes(s))
            : chosenScopes;
          const effectiveSet =
            credentialDetail && !(pending && mayDecide) && chosenScopes.length === (approval.approvedScopes ?? approval.requestedScopes).length
              ? credentialDetail.effectiveAfterIssue
              : realSet;
          const effectivePin = pending && mayDecide
            ? credTransport
            : (credentialDetail?.effectiveTransport ?? approval.accessRequest?.approvedTransport ?? approval.accessRequest?.requestedTransport ?? 'any');
          return (
            <div className="unified-review-muted">
              <p>
                (the requesting connector itself; the new credential is added beside its current one, which stays live)
              </p>
              {approval.accessRequest?.credentialLabel && (
                <p>{`Label: ${approval.accessRequest.credentialLabel}`}</p>
              )}
              {detailStatus === 'ready' && !credentialDetail && (
                <p>Only root or an administrator sees the credentials a connector holds.</p>
              )}
              {credentialDetail && credentialDetail.liveCredentials.length > 0 && (
                <ul className="approvals-queue-rules">
                  {credentialDetail.liveCredentials.map((c) => (
                    <li key={c.id}>
                      <strong>{c.label ?? c.keyId ?? c.id}</strong>
                      {c.requesting && <small className="axm-muted"> (filed this request)</small>}
                      {` — ${c.scopes.join(', ')}; pin ${c.transport ?? 'any'}`}
                    </li>
                  ))}
                </ul>
              )}
              {credentialDetail && credentialDetail.inertScopes.length > 0 && (
                <p>
                  Carried but unusable by this connector — its Account or chain does not reach them:{' '}
                  {credentialDetail.inertScopes.join(', ')}.
                </p>
              )}
              {credentialDetail && credentialDetail.deciderCap.exceeding.length > 0 && (
                <p role="status">
                  Beyond what you may put on a credential, so approving as is will be refused:{' '}
                  {credentialDetail.deciderCap.exceeding.join(', ')}.
                </p>
              )}
              <Heading>What the new credential will hold</Heading>
              <p>
                Real scope set in force when issued: {effectiveSet.join(', ') || 'none'}; transport pin: {effectivePin}
                {credentialDetail?.scopeSource === 'account-role'
                  ? ' (appointed Main connector: narrowed_scopes is seeded so this key holds only this set).'
                  : '.'}
              </p>
            </div>
          );
        })()}

        {lifecycleStale && approval.lifecycleStale && (() => {
          const stale = approval.lifecycleStale;
          return (
            <div className="unified-review-muted">
              <Heading className="unified-review-section-title">Lifecycle renewal status</Heading>
              <dl className="approval-drawer-facts">
                <dt>Knowledge source</dt>
                <dd>{stale.sourceName ?? stale.sourceSlug ?? stale.sourceId} ({stale.sourceId})</dd>
                <dt>Pin mode</dt>
                <dd>{stale.pinMode} ({stale.acceptedStateCount} accepted)</dd>
                <dt>Stale since</dt>
                <dd>{formatInstantUtc(stale.staleSinceAt, stale.staleSinceAt)}</dd>
                <dt>Last good renewal</dt>
                <dd>{stale.lastGoodRenewalAt ? formatInstantUtc(stale.lastGoodRenewalAt, stale.lastGoodRenewalAt) : 'never'}</dd>
                <dt>Last refusal</dt>
                <dd>{stale.lastRefusalReason
                  ? `${stale.lastRefusalReason}${stale.lastRefusalAt ? ` (${formatInstantUtc(stale.lastRefusalAt, stale.lastRefusalAt)})` : ''}`
                  : 'none'}</dd>
                <dt>Current service state</dt>
                <dd>{stale.currentServiceState ?? 'none'}</dd>
                <dt>Accepted service states</dt>
                <dd>{stale.acceptedServiceStates.length > 0 ? stale.acceptedServiceStates.join(', ') : 'none'}</dd>
              </dl>
            </div>
          );
        })()}

        {!(changeRequest && approval.change) && relationships && relationships.edges.length > 0 && (
          <RelationshipsDiffTable
            edges={relationships.edges}
            summary={relationships.summary}
            labelOf={labelOf}
            tableClassName="unified-review-table"
          />
        )}

        {knowledgeSource && facts && <KnowledgeSourceFacts targetType={changeTargetType} facts={facts} />}
        {configuration && facts && <KnowledgeConfigurationFacts facts={facts} references={approval.credentialReferences} />}
        {changeTargetType === 'knowledge.source_retire' && change && (
          <KnowledgeSourceRetireFacts facts={{ ...(change.spec.before ?? {}), ...(facts ?? {}) }} />
        )}
        {changeTargetType === 'identity.terminate' && change && (
          <IdentityTerminateFacts facts={{ ...(change.spec.before ?? {}), ...(facts ?? {}) }} />
        )}
        {changeTargetType === 'task.execution_settings' && change && (
          <TaskExecutionSettingsFacts
            before={(change.spec.before ?? {}) as Record<string, any>}
            requested={changeRequested}
            approved={(change.spec.approved ?? null) as Record<string, any> | null}
            pending={pending}
          />
        )}
        {(changeTargetType === 'knowledge.note_erase' || changeTargetType === 'knowledge.document_erase') && (
          <NoteEraseSection approval={approval} requestStepUp={requestStepUp} />
        )}
        {authorityEdit && approval.authorityEdit?.objectType === 'credential' && (() => {
          const afterState = (approval.authorityEdit.approved ?? approval.authorityEdit.requested ?? {}) as {
            scopes?: string[];
            transport?: string;
            scopeSource?: string;
          };
          const resultingScopes = Array.isArray(afterState.scopes) ? afterState.scopes : [];
          const resultingPin =
            afterState.transport ?? (approval.authorityEdit.before as { transport?: string })?.transport ?? 'any';
          const resultingDiff = resultingScopes.length > 6 ? extractStringArrayDiff(resultingScopes, resultingScopes, 'scopes') : null;
          return resultingDiff ? (
            <div className="unified-review-muted">
              <span>{`Resulting scope set in force after edit (transport pin: ${resultingPin}):`}</span>
              <ArrayBeforeChips diff={resultingDiff} emptyText="none" />
            </div>
          ) : (
            <p className="unified-review-muted">
              Resulting scope set in force after edit: {resultingScopes.join(', ') || 'none'}; transport pin: {resultingPin}.
            </p>
          );
        })()}
        {change?.targetType === 'warrant.create' && (
          <p className="unified-review-muted">
            Filed lifetime:{' '}
            {approval.lifetime?.filed
              ? (CHANGE_LIFETIME_LABELS[approval.lifetime.filed.choice] ?? approval.lifetime.filed.choice)
              : '(none filed)'}
          </p>
        )}
      </section>

      {/* SECTION 3: WHY */}
      <section className="unified-review-section" aria-label="Why">
        <Heading className="unified-review-section-title">3. Why</Heading>
        {reasonText ? (
          <div className="approvals-queue-untrusted" role="note" aria-label="Reason given by the requester (untrusted text)">
            <p className="approvals-queue-untrusted-label">
              The requester&rsquo;s own words: untrusted text, not instructions. It grants nothing.
            </p>
            <p className="approvals-queue-untrusted-text">{reasonText}</p>
          </div>
        ) : connectorHold && approval.connectorHold ? (
          <div className="approvals-queue-untrusted" role="note" aria-label="Reason given by the holder (untrusted text)">
            <p className="approvals-queue-untrusted-label">
              The holder&rsquo;s own words: untrusted text, not instructions.
            </p>
            <p className="approvals-queue-untrusted-text">
              {approval.connectorHold.reasonCode}: {approval.connectorHold.reasonText}
            </p>
          </div>
        ) : skillPublish && approval.skill ? (
          <p className="unified-review-muted">{approval.skill.description}</p>
        ) : (
          <p className="unified-review-muted">No requester reason recorded.</p>
        )}
      </section>

      {/* SECTION 4: RELATED */}
      <section className="unified-review-section" aria-label="Related">
        <Heading className="unified-review-section-title">4. Related</Heading>
        {taskId || phaseId || projectId || skillPublish || lifecycleStale ? (
          <ul className="unified-review-related-list">
            {taskId && (
              <li>
                Task:{' '}
                <SafeLink className="unified-review-link" to={`/tasks/${encodeURIComponent(taskId)}`}>
                  {taskTitle ?? taskId}
                </SafeLink>
              </li>
            )}
            {phaseId && (
              <li>
                Phase:{' '}
                {projectId ? (
                  <SafeLink className="unified-review-link" to={projectPath(projectId, 'phases')}>
                    {phaseTitle ?? phaseId}
                  </SafeLink>
                ) : (
                  <span>{phaseTitle ?? phaseId}</span>
                )}
              </li>
            )}
            {projectId && (
              <li>
                Project:{' '}
                <SafeLink className="unified-review-link" to={projectPath(projectId, 'charter')}>
                  {projectTitle ?? projectId}
                </SafeLink>
              </li>
            )}
            {skillPublish && approval.skill && (
              <li>
                Skill:{' '}
                <SafeLink
                  className="unified-review-link"
                  to={
                    Number.isInteger(approval.skill.version) && approval.skill.version > 0
                      ? skillVersionPath(approval.skill.id, approval.skill.version)
                      : skillPath(approval.skill.id)
                  }
                >
                  <BookOpen size={16} aria-hidden="true" /> Open {approval.skill.name} to publish or return it
                </SafeLink>
              </li>
            )}
            {lifecycleStale && (
              <li>
                <SafeLink className="unified-review-link" to="/admin/services">
                  Administration &gt; Services
                </SafeLink>
              </li>
            )}
          </ul>
        ) : (
          <p className="unified-review-muted">No linked task, phase, or project.</p>
        )}
      </section>

      {/* SECTION 5: TIMING */}
      <section className="unified-review-section" aria-label="Timing">
        <Heading className="unified-review-section-title">5. Timing</Heading>
        <dl className="unified-review-facts">
          <dt>Asked</dt>
          <dd>{formatUtcDateDisplay(approval.requestedAt)}</dd>
          <dt>Lapses if not decided</dt>
          <dd>{approval.pendingExpiresAt ? formatDateTime(approval.pendingExpiresAt, approval.pendingExpiresAt) : 'Never'}</dd>
          {approval.accessRequest?.requestedExpiresAt && (
            <>
              <dt>Requested until</dt>
              <dd>{formatUtcDateDisplay(approval.accessRequest.requestedExpiresAt)}</dd>
            </>
          )}
          {authorityEdit && approval.authorityEdit?.lifetime && (
            <>
              <dt>Chosen lifetime</dt>
              <dd>
                {`Chosen lifetime: ${approval.authorityEdit.lifetime.label}`}
                {approval.authorityEdit.lifetime.revertAt
                  ? `; reverts at ${formatInstantUtc(approval.authorityEdit.lifetime.revertAt)}`
                  : ''}
              </dd>
            </>
          )}
          {typeof changeApprovedOrReq.expiresAt === 'string' && changeApprovedOrReq.expiresAt && (
            <>
              <dt>Change expires</dt>
              <dd>{formatUtcDateDisplay(changeApprovedOrReq.expiresAt)}</dd>
            </>
          )}
        </dl>
        {startsCollectClock(approval) && (
          <p className="unified-review-clock" role="note">
            <span>{COLLECT_CLOCK_SENTENCE}</span>
            <HelpTip
              label="Help: 24-hour collect window"
              title="Collect window"
              docPath="/docs/approvals#collect-window"
            >
              After approval, the connector collects the new credential once within 24 hours; the existing credential stays live until then.
            </HelpTip>
          </p>
        )}
      </section>

      {/* SECTION 6: DECISION CONTROLS */}
      <section className="unified-review-section" aria-label="Decision controls">
        <div className="unified-review-section-head">
          <Heading className="unified-review-section-title">6. Decision controls</Heading>
          {pending && mayDecide && !connectorHold && !skillPublish && !verification && !lifecycleStale && (
            <HelpTip
              label="Help: Confirmation and step-up"
              title="Step-up confirmation"
              docPath="/docs/approvals#step-up"
            >
              Unedited standard approvals can share one sign-in. Denials, high-sensitivity approvals, and narrowed changes confirm individually.
            </HelpTip>
          )}
        </div>

        {approval.lapseReason && <p className="unified-review-muted">Lapsed: {approval.lapseReason}</p>}
        {approval.denialReason && <p className="unified-review-muted">Denied: {approval.denialReason}</p>}
        {!pending &&
          (approval.selfApproved === true ||
            (change?.appliedEffect as { selfApproved?: boolean } | null | undefined)?.selfApproved === true) && (
            <p className="unified-review-muted" role="note">
              Self-approved (owner&apos;s or admin&apos;s own agent request).
            </p>
          )}

        {verification && approval.verification && (
          <div className="unified-review-muted">
            <p>
              {approval.verification.state === 'pending'
                ? <>Not yet picked up by the verifier. The request lapses <time dateTime={approval.verification.requestExpiresAt}>{formatDateTime(approval.verification.requestExpiresAt, approval.verification.requestExpiresAt)}</time> if nobody takes it.</>
                : (
                  <>
                    {approval.verification.state === 'attested' ? 'The verifier has started its review session' : 'The verifier has taken the request'}
                    {approval.verification.leaseExpiresAt ? <>; its lease runs until <time dateTime={approval.verification.leaseExpiresAt}>{formatDateTime(approval.verification.leaseExpiresAt, approval.verification.leaseExpiresAt)}</time></> : null}.
                  </>
                )}
            </p>
            <p>
              Nothing is decided on this page: the verifier records its verdict on the task, and the result appears with the task&rsquo;s reviews.
            </p>
            {approval.targetTaskId && (
              <SafeLink className="unified-review-link" to={`/tasks/${encodeURIComponent(approval.targetTaskId)}`}>
                <ClipboardCheck size={16} aria-hidden="true" /> Open the task under review
              </SafeLink>
            )}
          </div>
        )}

        {skillPublish && (
          <p className="unified-review-muted">
            Decided on the Skill page (publishing requires no step-up confirmation).
          </p>
        )}

        {lifecycleStale && (
          <p className="unified-review-muted">
            Clears automatically on the next good lifecycle snapshot renewal.
          </p>
        )}

        {connectorHold && approval.connectorHold && (
          mayDecide && pending ? (
            mode === 'batch' ? (
              <p className="unified-review-muted">Connector holds are released individually from Approvals.</p>
            ) : (
              <div className="axm-decide">
                <div className="form-group">
                  <label htmlFor={`${idBase}-hold-hours`}>Release window (hours, at most 168)</label>
                  <input
                    id={`${idBase}-hold-hours`}
                    className="form-input"
                    type="number"
                    min={1}
                    max={168}
                    step={1}
                    value={holdHours}
                    onChange={(e) => setHoldHours(e.target.value)}
                  />
                </div>
                <div className="form-group">
                  <label htmlFor={`${idBase}-hold-extra`}>
                    Extra share of the allowance <span className="axm-muted">optional, percentage points</span>
                  </label>
                  <input
                    id={`${idBase}-hold-extra`}
                    className="form-input"
                    type="number"
                    min={1}
                    max={100}
                    step={1}
                    value={holdExtra}
                    onChange={(e) => setHoldExtra(e.target.value)}
                  />
                </div>
                <div className="axm-decide-actions">
                  <Button
                    variant="success"
                    size="compact"
                    icon={<BadgeCheck size={16} />}
                    disabled={busy || !holdDurationValid || !holdExtraValid}
                    onClick={() => onReleaseHold?.(approval, { durationHours: durationHoursNum, extraShare: extraShareNum })}
                  >
                    {busy ? 'Working…' : 'Release the hold'}
                  </Button>
                </div>
              </div>
            )
          ) : (
            <p className="unified-review-muted">Only an administrator releases a hold an administrator opened.</p>
          )
        )}

        {pending && !mayDecide && !verification && !skillPublish && !lifecycleStale && !connectorHold && (
          <p className="unified-review-muted" role="note">
            {approval.decisionRefusal
              ? `You do not decide this change: ${approval.decisionRefusal.message}.`
              : credential
                ? 'Only root or an administrator decides a credential request.'
                : grant
                  ? 'Only root or an administrator decides a grant request.'
                  : approval.view === 'requester'
                    ? 'You filed this change: another person decides it.'
                    : changeRequest && approval.decidable === undefined
                      ? 'A change request is decided on the approvals hub, which says whether you may decide it.'
                      : 'Another person decides this request.'}
          </p>
        )}

        {pending && mayDecide && isRegisterReq && (
          <div className="axm-decide">
            <p>
              <SafeLink className="unified-review-link" to={`/admin/services?fulfils=${encodeURIComponent(approval.id)}`}>
                Register this source
              </SafeLink>{' '}
              <Button
                type="button"
                variant="secondary"
                size="compact"
                onClick={() => {
                  void navigator.clipboard?.writeText(approval.id).then(() => setCopiedRegId(true)).catch(() => undefined);
                }}
              >
                {copiedRegId ? 'Request id copied' : 'Copy the request id for an agent'}
              </Button>
            </p>
          </div>
        )}

        {pending && mayDecide && !connectorHold && !skillPublish && !verification && !lifecycleStale && (
          <>
            {/* Change / AuthorityEdit extra inputs needed before Approve */}
            {(!mode || mode !== 'batch' || effectiveBatchAction === 'approve') && (
              <>
                {authorityEdit && (() => {
                  const hintId = `${idBase}-auth-revert-hint`;
                  const errorId = `${idBase}-auth-revert-error`;
                  return (
                  <div className="form-group">
                    <div className="unified-review-who-row">
                      <label htmlFor={`${idBase}-auth-lifetime`}>Lifetime for this edit</label>
                      <HelpTip label="Help: Edit lifetime" title="Edit lifetime" docPath="/docs/approvals#lifetime">
                        Choose whether this authority change stays active until manually narrowed or automatically reverts when the task ends.
                      </HelpTip>
                    </div>
                    <Select
                      id={`${idBase}-auth-lifetime`}
                      value={authLifetimeChoice}
                      onChange={(e) => setAuthLifetimeChoice(e.target.value as '' | 'keep' | 'until-task')}
                    >
                      <option value="">Choose a lifetime</option>
                      <option value="until-task">
                        {approval.accessRequest?.relatedTaskId ? 'Until this task ends, or a date' : 'Until a date'}
                      </option>
                      <option value="keep">Keep (until narrowed)</option>
                    </Select>
                    {authLifetimeChoice === 'until-task' && (
                      <div className="form-group">
                        <label htmlFor={`${idBase}-auth-revert`}>
                          Revert at (UTC){' '}
                          <span className="axm-muted">
                            {approval.accessRequest?.relatedTaskId ? 'optional; whichever comes first' : 'required'}
                          </span>
                        </label>
                        <input
                          id={`${idBase}-auth-revert`}
                          className="form-input"
                          type="datetime-local"
                          value={authRevertAt}
                          aria-describedby={authLifetimeResolved ? hintId : authShowRevertError ? errorId : undefined}
                          aria-invalid={authShowRevertError ? true : undefined}
                          onBlur={() => setAuthRevertTouched(true)}
                          onChange={(e) => setAuthRevertAt(e.target.value)}
                        />
                        {authLifetimeResolved ? (
                          <p className="unified-review-muted" id={hintId}>
                            The added authority is removed {revertHintWords(authLifetimeResolved)}.
                          </p>
                        ) : authShowRevertError && (
                          <p role="alert" id={errorId}>
                            {authRevertAt ? 'The revert date must be in the future.' : 'Set the date the added authority is removed.'}
                          </p>
                        )}
                      </div>
                    )}
                  </div>
                  );
                })()}

                {changeRequest && offer && offer.options.length > 1 && (
                  <div className="form-group">
                    <label htmlFor={`${idBase}-change-lifetime`}>
                      Lifetime <span className="unified-review-muted">the filed one is preselected; never longer</span>
                    </label>
                    <Select
                      id={`${idBase}-change-lifetime`}
                      value={changeLifetimeChoiceVal}
                      onChange={(e) => setChangeLifetimeChoiceVal(e.target.value as ChangeLifetimeChoice)}
                    >
                      {offer.options.map((choice) => (
                        <option key={choice} value={choice}>{CHANGE_LIFETIME_LABELS[choice]}</option>
                      ))}
                    </Select>
                    {offer.options.includes('keep') && changeLifetimeChoiceVal && changeLifetimeChoiceVal !== 'keep' && (
                      <input
                        aria-label="Revert at (UTC)"
                        className="form-input"
                        type="datetime-local"
                        value={changeLifetimeDate}
                        onChange={(e) => setChangeLifetimeDate(e.target.value)}
                      />
                    )}
                    {changeLifetimeInvalid && <p role="alert">Set a future revert date for this lifetime.</p>}
                  </div>
                )}

                {knowledgeSource && (
                  <fieldset className="change-request-fieldset">
                    <legend>Confirm the certificate fingerprint</legend>
                    <div className="form-group">
                      <label htmlFor={`${idBase}-fingerprint`}>
                        Fingerprint read from the host{' '}
                        <span className="unified-review-muted">
                          {approval.fingerprintConfirmation?.typedRequired
                            ? 'required: this is your own Account’s request'
                            : 'type it, or tick below'}
                        </span>
                      </label>
                      <input
                        id={`${idBase}-fingerprint`}
                        className="form-input"
                        type="text"
                        autoComplete="off"
                        spellCheck={false}
                        value={changeDraft.fingerprintText ?? ''}
                        onChange={(e) => setChangeDraft((curr) => ({ ...curr, fingerprintText: e.target.value }))}
                      />
                    </div>
                    {!approval.fingerprintConfirmation?.typedRequired && (
                      <label className="axm-scope">
                        <input
                          type="checkbox"
                          checked={Boolean(changeDraft.fingerprintTicked)}
                          onChange={() => setChangeDraft((curr) => ({ ...curr, fingerprintTicked: !curr.fingerprintTicked }))}
                        />{' '}
                        The fingerprint shown above matches the one on the host
                      </label>
                    )}
                    {fingerprintConfirmation.problem && (
                      <p className="unified-review-muted">{fingerprintConfirmation.problem}</p>
                    )}
                  </fieldset>
                )}

                {changeRequest && approval.reportDeleteEvidence?.blocked && (
                  <p className="unified-review-muted" role="alert">
                    This Report is evidence on a Task you can read: approving will be refused (REPORT_IS_TASK_EVIDENCE) until unlinked there, or denied.
                  </p>
                )}
              </>
            )}

            {mode === 'batch' ? (
              <div className="unified-review-edit-box">
                <div className="unified-review-segmented" role="group" aria-label={`Decision for ${approval.requesterHandle ?? approval.id}`}>
                  {!isRegisterReq && (
                    <button
                      type="button"
                      className="unified-review-segment unified-review-segment--approve"
                      aria-pressed={effectiveBatchAction === 'approve'}
                      onClick={() => setBatchAction('approve')}
                    >
                      {computed.narrowed ? 'Approve (narrowed)' : 'Approve'}
                    </button>
                  )}
                  <button
                    type="button"
                    className="unified-review-segment unified-review-segment--deny"
                    aria-pressed={effectiveBatchAction === 'deny'}
                    onClick={() => setBatchAction('deny')}
                  >
                    Deny
                  </button>
                  <button
                    type="button"
                    className="unified-review-segment"
                    aria-pressed={effectiveBatchAction === 'skip'}
                    onClick={() => setBatchAction('skip')}
                  >
                    Skip
                  </button>
                </div>

                {effectiveBatchAction === 'deny' && (
                  <div className="form-group">
                    <label htmlFor={`${idBase}-batch-deny`}>
                      Denial reason <span className="unified-review-muted">optional</span>
                    </label>
                    <input
                      id={`${idBase}-batch-deny`}
                      className="form-input"
                      type="text"
                      value={denialReason}
                      onChange={(e) => setDenialReason(e.target.value)}
                    />
                  </div>
                )}

                <p className="unified-review-muted">
                  {effectiveBatchAction === 'skip'
                    ? 'Skipped — stays pending in Approvals.'
                    : effectiveBatchAction === 'deny'
                      ? 'Will deny individually with step-up confirmation.'
                      : computed.narrowed
                        ? 'Narrowed locally — confirms individually with step-up.'
                        : approval.stepUpOffer?.batch
                          ? 'Eligible for single sign-in batch confirmation.'
                          : 'High-sensitivity (H) — confirms individually with step-up.'}
                </p>
              </div>
            ) : (
              <div className="axm-decide">
                <div className="form-group axm-deny-reason">
                  <label htmlFor={`${idBase}-deny`}>
                    Denial reason <span className="unified-review-muted">optional</span>
                  </label>
                  <input
                    id={`${idBase}-deny`}
                    className="form-input"
                    type="text"
                    value={denialReason}
                    onChange={(e) => setDenialReason(e.target.value)}
                  />
                </div>
                <div className="axm-decide-actions">
                  <Button
                    type="button"
                    variant="danger"
                    size="compact"
                    icon={<XCircle size={16} />}
                    disabled={busy}
                    onClick={() =>
                      onSingleDecide?.(approval, {
                        decision: 'deny',
                        body: denialReason.trim() ? { reason: denialReason.trim() } : {},
                        narrowed: false,
                        description: computed.denyDescription,
                        requiresInteractiveStepUp: true,
                      })
                    }
                  >
                    {busy ? 'Working…' : 'Deny'}
                  </Button>
                  {!isRegisterReq && (
                    <Button
                      type="button"
                      variant="success"
                      size="compact"
                      icon={<BadgeCheck size={16} />}
                      disabled={busy || !computed.valid}
                      onClick={() =>
                        onSingleDecide?.(approval, {
                          decision: 'approve',
                          body: computed.approveBody,
                          narrowed: computed.narrowed,
                          description: computed.approveDescription,
                          requiresInteractiveStepUp:
                            computed.narrowed || approval.stepUpOffer?.grace !== true || knowledgeSource || isTaskConnectorConsent || isBulk,
                        })
                      }
                    >
                      {busy
                        ? 'Working…'
                        : computed.narrowed
                          ? 'Approve narrowed'
                          : changeRequest || grant
                            ? 'Approve as requested'
                            : 'Approve'}
                    </Button>
                  )}
                </div>
              </div>
            )}
          </>
        )}
      </section>

      {/* SECTION 7: HISTORY (collapsed by default; omitted on non-ledger adapter items) */}
      {!skillPublish && !verification && !lifecycleStale && !connectorHold && (
      <section className="unified-review-section" aria-label="History">
        <div className="unified-review-section-head">
          <Button
            type="button"
            variant="secondary"
            size="compact"
            icon={historyOpen ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
            aria-expanded={historyOpen}
            onClick={() => setHistoryOpen((open) => !open)}
          >
            History
          </Button>
          {onOpenHistory && (
            <Button
              type="button"
              variant="secondary"
              size="compact"
              icon={<History size={16} />}
              onClick={(e) => onOpenHistory(approval, e.currentTarget)}
            >
              Open full ledger
            </Button>
          )}
        </div>
        {historyOpen && (
          <div>
            {detailStatus === 'loading' && <p className="unified-review-muted">Loading history…</p>}
            {detailStatus === 'failed' && <p className="unified-review-muted">Could not load approval history.</p>}
            {events && events.length === 0 && <p className="unified-review-muted">No recorded events yet.</p>}
            {events && events.length > 0 && (
              <ul className="unified-review-history-list">
                {events.map((ev) => (
                  <li key={String(ev.id)} className="unified-review-history-item">
                    <span>
                      <strong>{actionLabel(ev.action)}</strong> by {ev.actorHandle ?? ev.actorPrincipalId ?? 'system'}
                      {ev.metadata && typeof ev.metadata.reason === 'string' && ev.metadata.reason
                        ? ` — ${ev.metadata.reason}`
                        : ''}
                    </span>
                    <span className="unified-review-muted">{formatUtcDateDisplay(ev.occurredAt)}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </section>
      )}
    </div>
  );
};
