import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link, useInRouterContext } from 'react-router-dom';
import { FilePlus2, Loader2, X } from 'lucide-react';
import { Button } from '../Button';
import { IconButton } from '../ui/IconButton';
import { Select } from '../ui/Select';
import { useFocusTrap } from '../../hooks/useFocusTrap';
import { useMyPrincipal, usePrincipals } from '../../hooks/usePrincipals';
import { authenticatedFetch } from '../../utils/auth';
import './ChangeRequests.css';

const API_BASE = import.meta.env.VITE_API_BASE_URL || '/api';
const REASON_MIN = 20;
const REASON_MAX = 2000;
const DAY_MS = 24 * 60 * 60 * 1000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_VERBS = ['read', 'write', 'create', 'delete', 'admin'] as const;

export type PhaseChangeAct = 'grant.rows' | 'phase.goal' | 'phase.default_verifier' | 'phase.access';
export type TaskChangeAct = 'task.roles' | 'task.account_owner' | 'task.access' | 'grant.rows';
export type ReportChangeAct = 'report.visibility' | 'report.account_owner' | 'grant.rows';
export type IdentityChangeAct =
  | 'grant.rows'
  | 'identity.role'
  | 'identity.status'
  | 'credential.issue'
  | 'credential.scopes'
  | 'credential.revoke'
  | 'identity.create';

export interface IdentityPickerEntry {
  id: string;
  handle: string;
  kind: string;
  status?: string;
}

export type RequestChangeDrawerTarget =
  | { kind: 'phase'; phaseId: string; phaseName?: string; initialGoal?: string; defaultAct?: PhaseChangeAct }
  | { kind: 'task'; taskId: string; taskTitle?: string; defaultAct?: TaskChangeAct }
  | { kind: 'report'; reportId: string; reportTitle?: string; defaultAct?: ReportChangeAct }
  | { kind: 'skill'; skillId: string; skillName: string }
  | { kind: 'personality'; personalityId: string; personalityName: string }
  | {
      kind: 'identity';
      principalId?: string;
      principalHandle?: string;
      principalKind?: string;
      principals?: IdentityPickerEntry[];
      defaultAct?: IdentityChangeAct;
    }
  | { kind: 'charter'; projectId: string; projectName?: string; initialContent?: string }
  | { kind: 'credential'; credentialId: string; initialScopes: string[] };

interface PreviewRequestableEntry {
  targetType: string;
  grantees: 'any' | 'self' | 'none';
  fields: string[];
  bound: { verbs?: string[]; defaultExpiryDays?: number; maxExpiryDays?: number };
  deciders: Array<{ standing: string; rule: string }>;
  before?: Record<string, unknown> | null;
  lifetimes?: { options: Array<'until-date' | 'until-task' | 'keep'>; preselected: string };
}

interface PreviewAnswer {
  requestable: PreviewRequestableEntry[];
  refused: Array<{ targetType: string; code: string; hint?: string }>;
}

type PreviewState =
  | { status: 'idle' | 'loading' }
  | { status: 'ready'; preview: PreviewAnswer }
  | { status: 'failed'; message: string };

type SubmitResult =
  | { status: 'idle' | 'sending' }
  | { status: 'filed'; id: string; rule: string | null }
  | { status: 'refused'; code: string; message: string };

function initialActForTarget(target: RequestChangeDrawerTarget): string {
  switch (target.kind) {
    case 'phase':
      return target.defaultAct ?? 'phase.goal';
    case 'task':
      return target.defaultAct ?? 'task.roles';
    case 'report':
      return target.defaultAct ?? 'report.visibility';
    case 'skill':
    case 'personality':
      return 'grant.rows';
    case 'identity':
      if (target.defaultAct) return target.defaultAct;
      return target.principalKind === 'service' ? 'grant.rows' : 'identity.role';
    case 'charter':
      return 'charter.revision';
    case 'credential':
      return 'credential.scopes';
  }
}

function actOptionsForTarget(target: RequestChangeDrawerTarget): Array<{ value: string; label: string }> {
  switch (target.kind) {
    case 'phase':
      return [
        { value: 'phase.goal', label: 'Phase goal' },
        { value: 'phase.default_verifier', label: 'Default Verifier' },
        { value: 'phase.access', label: 'Restricted access' },
        { value: 'grant.rows', label: 'Access to this Phase (grant rows)' },
      ];
    case 'task':
      return [
        { value: 'task.roles', label: 'Task roles (Shepherd or Verifier)' },
        { value: 'task.account_owner', label: 'Task account owner' },
        { value: 'task.access', label: 'Restricted access' },
        { value: 'grant.rows', label: 'Access to this Task (grant rows)' },
      ];
    case 'report':
      return [
        { value: 'report.visibility', label: 'Open visibility (shared or public)' },
        { value: 'report.account_owner', label: 'Report account owner' },
        { value: 'grant.rows', label: 'Access to this Report (grant rows)' },
      ];
    case 'skill':
      return [{ value: 'grant.rows', label: 'Access to this Skill (grant rows)' }];
    case 'personality':
      return [{ value: 'grant.rows', label: 'Access to this Personality (grant rows)' }];
    case 'identity':
      return [
        { value: 'identity.role', label: 'Account role (identity.role)' },
        { value: 'identity.status', label: 'Account status (identity.status)' },
        { value: 'grant.rows', label: 'Access to a Service (grant rows)' },
        { value: 'credential.issue', label: 'Issue a Connector credential (credential.issue)' },
        { value: 'credential.scopes', label: 'Edit credential scopes (credential.scopes)' },
        { value: 'credential.revoke', label: 'Revoke a credential (credential.revoke)' },
        { value: 'identity.create', label: 'Create a new Account (identity.create)' },
      ];
    case 'charter':
      return [{ value: 'charter.revision', label: 'Approve Charter revision' }];
    case 'credential':
      return [{ value: 'credential.scopes', label: 'Edit credential scopes' }];
  }
}

function targetHeadingSuffix(target: RequestChangeDrawerTarget): string {
  switch (target.kind) {
    case 'phase':
      return target.phaseName ? ` on ${target.phaseName}` : ' on this Phase';
    case 'task':
      return target.taskTitle ? ` on ${target.taskTitle}` : ' on this Task';
    case 'report':
      return target.reportTitle ? ` on ${target.reportTitle}` : ' on this Report';
    case 'skill':
      return ` on ${target.skillName}`;
    case 'personality':
      return ` on ${target.personalityName}`;
    case 'identity':
      return target.principalHandle ? ` on ${target.principalHandle}` : '';
    case 'charter':
      return target.projectName ? ` on ${target.projectName}` : ' on this Charter';
    case 'credential':
      return ' on this credential';
  }
}

/**
 * THE UNIVERSAL "REQUEST A CHANGE" DRAWER (design sections 3, 4.3, 9.4; T3 S9).
 * Opens from object pages, Services/Identities, Charter and My connections
 * Advanced (`File a request instead`), previews via `GET /approvals/requests/preview`,
 * and files on `POST /approvals/requests` without mutating any authority table.
 * Disabled principals are hidden from every grantee and principal picker (E312).
 */
export function RequestChangeDrawer({ target, onClose }: { target: RequestChangeDrawerTarget; onClose: () => void }) {
  const dialogRef = useRef<HTMLDivElement>(null);
  useFocusTrap(dialogRef);
  const inRouter = useInRouterContext();
  const idBase = useId();
  const headingId = `${idBase}-heading`;
  const { me } = useMyPrincipal();
  const { principals: fetchedPrincipals } = usePrincipals();

  const [act, setAct] = useState<string>(() => initialActForTarget(target));
  const [preview, setPreview] = useState<PreviewState>({ status: 'idle' });
  const [verbs, setVerbs] = useState<string[]>(['read']);
  const [grantee, setGrantee] = useState<string>('');
  const [expiryDate, setExpiryDate] = useState<string>('');
  const [lifetime, setLifetime] = useState<'' | 'until-date' | 'until-task'>('');
  const [relatedTaskId, setRelatedTaskId] = useState<string>('');
  const [reason, setReason] = useState<string>('');
  const [result, setResult] = useState<SubmitResult>({ status: 'idle' });

  // Target-specific fields
  const [phaseGoal, setPhaseGoal] = useState<string>(target.kind === 'phase' ? (target.initialGoal ?? '') : '');
  const [verifierId, setVerifierId] = useState<string>('');
  const [shepherdId, setShepherdId] = useState<string>('');
  const [ownerId, setOwnerId] = useState<string>('');
  const [restrictedChoice, setRestrictedChoice] = useState<'true' | 'false'>('true');
  const [visibilityChoice, setVisibilityChoice] = useState<'shared' | 'public'>('shared');
  const [charterContent, setCharterContent] = useState<string>(target.kind === 'charter' ? (target.initialContent ?? '') : '');
  const [selectedPrincipalId, setSelectedPrincipalId] = useState<string>(
    target.kind === 'identity' ? (target.principalId ?? '') : '',
  );
  const [identityRole, setIdentityRole] = useState<string>('member');
  const [identityStatus, setIdentityStatus] = useState<'active' | 'disabled'>('disabled');
  const [newHandle, setNewHandle] = useState<string>('');
  const [newKind, setNewKind] = useState<'human' | 'service'>('service');
  const [credentialIdInput, setCredentialIdInput] = useState<string>(
    target.kind === 'credential' ? target.credentialId : '',
  );
  const [scopesInput, setScopesInput] = useState<string>(
    target.kind === 'credential' ? target.initialScopes.join(', ') : 'tasks:read',
  );
  const [credentialLabel, setCredentialLabel] = useState<string>('');

  const mergedPrincipals: IdentityPickerEntry[] = (() => {
    const base = target.kind === 'identity' && target.principals && target.principals.length > 0
      ? target.principals
      : fetchedPrincipals;
    return base.filter((p) => (p.status ?? 'active') === 'active' && !(p as { legacyIdentity?: boolean }).legacyIdentity);
  })();

  const activeAccounts = mergedPrincipals.filter((p) => p.kind === 'human' || p.kind === 'service' || p.kind === 'group');
  const activeHumanAccounts = mergedPrincipals.filter((p) => p.kind === 'human');
  const activeServices = mergedPrincipals.filter((p) => p.kind === 'service');

  useEffect(() => {
    if (target.kind === 'identity' && !selectedPrincipalId && mergedPrincipals.length > 0) {
      setSelectedPrincipalId(mergedPrincipals[0].id);
    }
  }, [target.kind, selectedPrincipalId, mergedPrincipals]);

  useEffect(() => {
    const controller = new AbortController();
    let query: Record<string, string> | null = null;
    if (target.kind === 'phase') {
      query = { objectType: 'phase', targetId: target.phaseId };
    } else if (target.kind === 'task') {
      query = { objectType: 'task', targetId: target.taskId };
    } else if (target.kind === 'report') {
      query = { objectType: 'report', targetId: target.reportId };
    } else if (target.kind === 'skill') {
      query = { objectType: 'skill', targetId: target.skillId };
    } else if (target.kind === 'personality') {
      query = { objectType: 'personality', targetId: target.personalityId };
    } else if (target.kind === 'charter') {
      query = { targetType: 'charter.revision', targetId: target.projectId };
    } else if (target.kind === 'credential') {
      query = { targetType: 'credential.scopes', targetId: target.credentialId };
    } else if (target.kind === 'identity') {
      if (act === 'grant.rows' && UUID_RE.test(selectedPrincipalId)) {
        query = { objectType: 'service', targetId: selectedPrincipalId };
      } else if (act === 'identity.create') {
        query = { targetType: 'identity.create' };
      } else if ((act === 'credential.scopes' || act === 'credential.revoke') && UUID_RE.test(credentialIdInput.trim())) {
        query = { targetType: act, targetId: credentialIdInput.trim() };
      } else if (UUID_RE.test(selectedPrincipalId)) {
        query = { targetType: act, targetId: selectedPrincipalId };
      }
    }

    if (!query) {
      setPreview({ status: 'idle' });
      return () => controller.abort();
    }

    const search = new URLSearchParams(query);
    setPreview({ status: 'loading' });
    authenticatedFetch(`${API_BASE}/approvals/requests/preview?${search.toString()}`, { signal: controller.signal })
      .then(async (response) => {
        const body = await response.json().catch(() => null);
        if (!response.ok || !body) {
          throw new Error(typeof body?.message === 'string' ? body.message : 'The preview could not be loaded.');
        }
        setPreview({
          status: 'ready',
          preview: {
            requestable: Array.isArray(body.requestable) ? body.requestable : [],
            refused: Array.isArray(body.refused) ? body.refused : [],
          },
        });
      })
      .catch((caught) => {
        if (!controller.signal.aborted) {
          setPreview({ status: 'failed', message: caught instanceof Error ? caught.message : 'The preview failed.' });
        }
      });
    return () => controller.abort();
  }, [target, act, selectedPrincipalId, credentialIdInput]);

  const entry = preview.status === 'ready'
    ? preview.preview.requestable.find((item) => item.targetType === act) ?? null
    : null;
  const refused = preview.status === 'ready'
    ? preview.preview.refused.find((item) => item.targetType === act) ?? null
    : null;

  const boundVerbs = entry?.bound.verbs && entry.bound.verbs.length > 0 ? entry.bound.verbs : [...DEFAULT_VERBS];
  const maxDays = entry?.bound.maxExpiryDays ?? 90;
  const maxExpiryDate = new Date(Date.now() + maxDays * DAY_MS).toISOString().slice(0, 10);
  const admitsAnyGrantee = entry?.grantees === 'any';
  const lifetimeOptions = entry?.lifetimes?.options ?? [];

  useEffect(() => {
    setVerbs((current) => {
      const filtered = current.filter((verb) => boundVerbs.includes(verb));
      return filtered.length > 0 ? filtered : boundVerbs.slice(0, 1);
    });
  }, [boundVerbs.join(',')]);

  const parsedScopes = scopesInput
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const reasonLen = [...reason.trim()].length;
  const reasonOk = reasonLen >= REASON_MIN && reasonLen <= REASON_MAX;
  const taskLifetimeOk = lifetime !== 'until-task' || UUID_RE.test(relatedTaskId.trim());

  const buildPayload = (): Record<string, unknown> | null => {
    if (!reasonOk || !taskLifetimeOk || refused) return null;
    const base: Record<string, unknown> = {
      targetType: act,
      reason: reason.trim(),
    };
    if (lifetime) {
      base.lifetime = { choice: lifetime, ...(lifetime === 'until-date' && expiryDate ? { expiresAt: new Date(`${expiryDate}T23:59:59.000Z`).toISOString() } : {}) };
      if (lifetime === 'until-task') base.relatedTaskId = relatedTaskId.trim();
    }

    if (act === 'grant.rows') {
      if (verbs.length === 0) return null;
      const resourceType = target.kind === 'identity' ? 'service' : target.kind;
      const resourceId = target.kind === 'phase' ? target.phaseId
        : target.kind === 'task' ? target.taskId
        : target.kind === 'report' ? target.reportId
        : target.kind === 'skill' ? target.skillId
        : target.kind === 'personality' ? target.personalityId
        : target.kind === 'identity' ? selectedPrincipalId
        : '';
      if (!resourceId) return null;
      const change: Record<string, unknown> = {
        rules: [{ resourceType, selectorForm: 'exact', selectorIds: [resourceId], verbs }],
      };
      if (expiryDate) change.expiresAt = new Date(`${expiryDate}T23:59:59.000Z`).toISOString();
      if (admitsAnyGrantee && grantee) {
        const chosen = activeAccounts.find((p) => p.id === grantee);
        base.granteePrincipalId = grantee;
        if (chosen?.kind === 'group') base.granteeType = 'group';
      }
      return { ...base, change };
    }

    if (act === 'phase.goal' && target.kind === 'phase') {
      return { ...base, targetId: target.phaseId, change: { goal: phaseGoal.trim() ? phaseGoal.trim() : null } };
    }
    if (act === 'phase.default_verifier' && target.kind === 'phase') {
      return { ...base, targetId: target.phaseId, change: { defaultVerifierPrincipalId: verifierId || null } };
    }
    if (act === 'phase.access' && target.kind === 'phase') {
      return { ...base, targetId: target.phaseId, change: { restricted: restrictedChoice === 'true' } };
    }
    if (act === 'task.roles' && target.kind === 'task') {
      const change: Record<string, unknown> = {};
      if (shepherdId) change.shepherdPrincipalId = shepherdId;
      if (verifierId === '__clear__') change.verifierPrincipalId = null;
      else if (verifierId) change.verifierPrincipalId = verifierId;
      if (Object.keys(change).length === 0) return null;
      return { ...base, targetId: target.taskId, change };
    }
    if (act === 'task.account_owner' && target.kind === 'task') {
      return { ...base, targetId: target.taskId, change: { accountOwnerPrincipalId: ownerId || null } };
    }
    if (act === 'task.access' && target.kind === 'task') {
      return { ...base, targetId: target.taskId, change: { restricted: restrictedChoice === 'true' } };
    }
    if (act === 'report.visibility' && target.kind === 'report') {
      return { ...base, targetId: target.reportId, change: { visibility: visibilityChoice } };
    }
    if (act === 'report.account_owner' && target.kind === 'report') {
      if (!ownerId) return null;
      return { ...base, targetId: target.reportId, change: { accountOwnerPrincipalId: ownerId } };
    }
    if (act === 'charter.revision' && target.kind === 'charter') {
      if (!charterContent.trim()) return null;
      return { ...base, targetId: target.projectId, change: { content: charterContent } };
    }
    if (act === 'credential.scopes') {
      const credId = target.kind === 'credential' ? target.credentialId : credentialIdInput.trim();
      if (!UUID_RE.test(credId) || parsedScopes.length === 0) return null;
      return { ...base, targetId: credId, change: { scopes: parsedScopes } };
    }
    if (act === 'credential.revoke') {
      if (!UUID_RE.test(credentialIdInput.trim())) return null;
      return { ...base, targetId: credentialIdInput.trim(), change: { revoke: true } };
    }
    if (act === 'credential.issue') {
      if (!UUID_RE.test(selectedPrincipalId) || parsedScopes.length === 0) return null;
      const change: Record<string, unknown> = { scopes: parsedScopes };
      if (credentialLabel.trim()) change.label = credentialLabel.trim();
      if (expiryDate) change.expiresAt = new Date(`${expiryDate}T23:59:59.000Z`).toISOString();
      return { ...base, targetId: selectedPrincipalId, change };
    }
    if (act === 'identity.role') {
      if (!UUID_RE.test(selectedPrincipalId) || !identityRole) return null;
      return { ...base, targetId: selectedPrincipalId, change: { role: identityRole } };
    }
    if (act === 'identity.status') {
      if (!UUID_RE.test(selectedPrincipalId)) return null;
      return { ...base, targetId: selectedPrincipalId, change: { status: identityStatus } };
    }
    if (act === 'identity.create') {
      if (!newHandle.trim()) return null;
      return {
        ...base,
        targetId: `handle:${newHandle.trim()}`,
        change: { handle: newHandle.trim(), kind: newKind },
      };
    }
    return null;
  };

  const payload = buildPayload();
  const canSubmit = payload !== null && result.status !== 'sending';

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!payload) return;
    setResult({ status: 'sending' });
    try {
      const response = await authenticatedFetch(`${API_BASE}/approvals/requests`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const answer = await response.json().catch(() => null);
      if (response.ok && answer?.approval?.id) {
        setResult({
          status: 'filed',
          id: String(answer.approval.id),
          rule: entry?.deciders?.[0]?.rule ?? null,
        });
      } else {
        setResult({
          status: 'refused',
          code: typeof answer?.code === 'string' ? answer.code : `HTTP_${response.status}`,
          message: typeof answer?.message === 'string' ? answer.message : 'The board refused this change request.',
        });
      }
    } catch {
      setResult({ status: 'refused', code: 'NETWORK', message: 'The request could not be sent. Try again.' });
    }
  };

  const actOptions = actOptionsForTarget(target);

  return createPortal(
    <div className="change-request-scrim" onClick={(event) => { event.stopPropagation(); onClose(); }}>
      <div
        className="change-request-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={headingId}
        tabIndex={-1}
        ref={dialogRef}
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.stopPropagation();
            onClose();
          }
        }}
      >
        <div className="change-request-dialog-head">
          <h2 id={headingId}>Request a change</h2>
          <IconButton icon={<X size={16} aria-hidden="true" />} ariaLabel="Close the change request" onClick={onClose} />
        </div>
        <p className="change-request-muted">
          A request changes nothing by itself. A person who may make the change decides it on the approvals hub,
          after confirming it is them, and may approve less than you ask for.
        </p>
        {result.status === 'filed' ? (
          <div className="change-request-form" role="status">
            <p>
              Filed. Request {result.id.slice(0, 8)} waits for a decision
              {result.rule ? `: ${result.rule}` : '.'}
            </p>
            <p>
              {inRouter ? (
                <Link className="approval-drawer-link" to="/action-center?tab=requests">
                  See it under My requests
                </Link>
              ) : (
                <a className="approval-drawer-link" href="/action-center?tab=requests">
                  See it under My requests
                </a>
              )}
            </p>
            <div className="change-request-actions">
              <Button variant="secondary" size="compact" onClick={onClose}>
                Close
              </Button>
            </div>
          </div>
        ) : (
          <form className="change-request-form" onSubmit={submit}>
            {actOptions.length > 1 && (
              <div className="form-group">
                <label htmlFor={`${idBase}-act`}>What to request{targetHeadingSuffix(target)}</label>
                <Select
                  id={`${idBase}-act`}
                  value={act}
                  onChange={(event) => {
                    setAct(event.target.value);
                    setResult({ status: 'idle' });
                  }}
                >
                  {actOptions.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </Select>
              </div>
            )}

            {target.kind === 'personality' && (
              <p className="change-request-muted">
                A use grant on a Personality lets session-brief compilation inline its text when it is not the Project or Task default.
              </p>
            )}

            {preview.status === 'loading' && (
              <p className="change-request-muted" role="status">
                <Loader2 className="axm-spin" size={16} aria-hidden="true" /> Checking what you may request here…
              </p>
            )}
            {preview.status === 'failed' && <p role="alert">{preview.message}</p>}
            {refused && (
              <p role="alert">
                You cannot request this here ({refused.code}).
              </p>
            )}

            {target.kind === 'identity' &&
              act !== 'identity.create' &&
              act !== 'credential.scopes' &&
              act !== 'credential.revoke' &&
              !target.principalId && (
                <div className="form-group">
                  <label htmlFor={`${idBase}-principal`}>
                    {act === 'grant.rows' ? 'Service' : 'Account or Service'}
                  </label>
                  <Select
                    id={`${idBase}-principal`}
                    value={selectedPrincipalId}
                    onChange={(event) => setSelectedPrincipalId(event.target.value)}
                  >
                    <option value="">Choose a principal</option>
                    {(act === 'grant.rows' ? activeServices : activeAccounts).map((principal) => (
                      <option key={principal.id} value={principal.id}>
                        {principal.handle} ({principal.kind})
                      </option>
                    ))}
                  </Select>
                </div>
              )}

            {act === 'grant.rows' && (
              <>
                <fieldset className="change-request-fieldset">
                  <legend>Verbs</legend>
                  <div className="axm-chipset">
                    {boundVerbs.map((verb) => (
                      <label key={verb} className={`axm-scope ${verbs.includes(verb) ? '' : 'axm-scope--dropped'}`}>
                        <input
                          type="checkbox"
                          checked={verbs.includes(verb)}
                          onChange={() =>
                            setVerbs((current) =>
                              current.includes(verb) ? current.filter((v) => v !== verb) : [...current, verb],
                            )
                          }
                        />{' '}
                        {verb}
                      </label>
                    ))}
                  </div>
                </fieldset>
                {admitsAnyGrantee && (
                  <div className="form-group">
                    <label htmlFor={`${idBase}-grantee`}>For</label>
                    <Select
                      id={`${idBase}-grantee`}
                      value={grantee}
                      onChange={(event) => setGrantee(event.target.value)}
                    >
                      <option value="">Myself ({me?.handle ?? 'my Account'})</option>
                      {activeAccounts
                        .filter((p) => p.id !== me?.id)
                        .map((principal) => (
                          <option key={principal.id} value={principal.id}>
                            {principal.handle}
                          </option>
                        ))}
                    </Select>
                  </div>
                )}
              </>
            )}

            {act === 'phase.goal' && (
              <div className="form-group">
                <label htmlFor={`${idBase}-phase-goal`}>Requested Phase goal</label>
                <textarea
                  id={`${idBase}-phase-goal`}
                  className="form-input"
                  value={phaseGoal}
                  onChange={(event) => setPhaseGoal(event.target.value)}
                />
              </div>
            )}

            {act === 'phase.default_verifier' && (
              <div className="form-group">
                <label htmlFor={`${idBase}-phase-verifier`}>Default Verifier</label>
                <Select
                  id={`${idBase}-phase-verifier`}
                  value={verifierId}
                  onChange={(event) => setVerifierId(event.target.value)}
                >
                  <option value="">None (clear default Verifier)</option>
                  {activeHumanAccounts.map((principal) => (
                    <option key={principal.id} value={principal.id}>
                      {principal.handle}
                    </option>
                  ))}
                </Select>
              </div>
            )}

            {(act === 'phase.access' || act === 'task.access') && (
              <div className="form-group">
                <label htmlFor={`${idBase}-access-restricted`}>Access policy</label>
                <Select
                  id={`${idBase}-access-restricted`}
                  value={restrictedChoice}
                  onChange={(event) => setRestrictedChoice(event.target.value as 'true' | 'false')}
                >
                  <option value="true">Restricted (explicit grants only)</option>
                  <option value="false">Standard (inherits from parent)</option>
                </Select>
              </div>
            )}

            {act === 'task.roles' && (
              <>
                <div className="form-group">
                  <label htmlFor={`${idBase}-task-shepherd`}>Shepherd</label>
                  <Select
                    id={`${idBase}-task-shepherd`}
                    value={shepherdId}
                    onChange={(event) => setShepherdId(event.target.value)}
                  >
                    <option value="">Keep current Shepherd</option>
                    {activeAccounts.map((principal) => (
                      <option key={principal.id} value={principal.id}>
                        {principal.handle}
                      </option>
                    ))}
                  </Select>
                </div>
                <div className="form-group">
                  <label htmlFor={`${idBase}-task-verifier`}>Verifier</label>
                  <Select
                    id={`${idBase}-task-verifier`}
                    value={verifierId}
                    onChange={(event) => setVerifierId(event.target.value)}
                  >
                    <option value="">Keep current Verifier</option>
                    <option value="__clear__">None (clear Verifier)</option>
                    {activeAccounts.map((principal) => (
                      <option key={principal.id} value={principal.id}>
                        {principal.handle}
                      </option>
                    ))}
                  </Select>
                </div>
              </>
            )}

            {(act === 'task.account_owner' || act === 'report.account_owner') && (
              <div className="form-group">
                <label htmlFor={`${idBase}-account-owner`}>Account owner</label>
                <Select
                  id={`${idBase}-account-owner`}
                  value={ownerId}
                  onChange={(event) => setOwnerId(event.target.value)}
                >
                  <option value="">
                    {act === 'task.account_owner' ? 'Inherit from Project (clear override)' : 'Choose an Account owner'}
                  </option>
                  {activeAccounts.map((principal) => (
                    <option key={principal.id} value={principal.id}>
                      {principal.handle}
                    </option>
                  ))}
                </Select>
              </div>
            )}

            {act === 'report.visibility' && (
              <div className="form-group">
                <label htmlFor={`${idBase}-report-visibility`}>Open Report visibility to</label>
                <Select
                  id={`${idBase}-report-visibility`}
                  value={visibilityChoice}
                  onChange={(event) => setVisibilityChoice(event.target.value as 'shared' | 'public')}
                >
                  <option value="shared">Shared</option>
                  <option value="public">Public</option>
                </Select>
              </div>
            )}

            {act === 'charter.revision' && (
              <div className="form-group">
                <label htmlFor={`${idBase}-charter-content`}>Charter markdown content</label>
                <textarea
                  id={`${idBase}-charter-content`}
                  className="form-input"
                  value={charterContent}
                  onChange={(event) => setCharterContent(event.target.value)}
                />
              </div>
            )}

            {act === 'identity.role' && (
              <div className="form-group">
                <label htmlFor={`${idBase}-identity-role`}>Requested role</label>
                <Select
                  id={`${idBase}-identity-role`}
                  value={identityRole}
                  onChange={(event) => setIdentityRole(event.target.value)}
                >
                  <option value="member">member</option>
                  <option value="viewer">viewer</option>
                  <option value="admin">admin</option>
                  <option value="owner">owner</option>
                </Select>
              </div>
            )}

            {act === 'identity.status' && (
              <div className="form-group">
                <label htmlFor={`${idBase}-identity-status`}>Requested status</label>
                <Select
                  id={`${idBase}-identity-status`}
                  value={identityStatus}
                  onChange={(event) => setIdentityStatus(event.target.value as 'active' | 'disabled')}
                >
                  <option value="disabled">disabled</option>
                  <option value="active">active</option>
                </Select>
              </div>
            )}

            {act === 'identity.create' && (
              <>
                <div className="form-group">
                  <label htmlFor={`${idBase}-identity-handle`}>New Account handle</label>
                  <input
                    id={`${idBase}-identity-handle`}
                    className="form-input"
                    type="text"
                    value={newHandle}
                    onChange={(event) => setNewHandle(event.target.value)}
                  />
                </div>
                <div className="form-group">
                  <label htmlFor={`${idBase}-identity-kind`}>Account kind</label>
                  <Select
                    id={`${idBase}-identity-kind`}
                    value={newKind}
                    onChange={(event) => setNewKind(event.target.value as 'human' | 'service')}
                  >
                    <option value="service">service</option>
                    <option value="human">human</option>
                  </Select>
                </div>
              </>
            )}

            {(act === 'credential.scopes' || act === 'credential.revoke') && target.kind !== 'credential' && (
              <div className="form-group">
                <label htmlFor={`${idBase}-credential-id`}>Credential UUID</label>
                <input
                  id={`${idBase}-credential-id`}
                  className="form-input"
                  type="text"
                  value={credentialIdInput}
                  onChange={(event) => setCredentialIdInput(event.target.value)}
                />
              </div>
            )}

            {(act === 'credential.scopes' || act === 'credential.issue') && (
              <div className="form-group">
                <label htmlFor={`${idBase}-credential-scopes`}>Requested scopes (comma-separated)</label>
                <input
                  id={`${idBase}-credential-scopes`}
                  className="form-input"
                  type="text"
                  value={scopesInput}
                  onChange={(event) => setScopesInput(event.target.value)}
                />
              </div>
            )}

            {act === 'credential.issue' && (
              <div className="form-group">
                <label htmlFor={`${idBase}-credential-label`}>Credential label (optional)</label>
                <input
                  id={`${idBase}-credential-label`}
                  className="form-input"
                  type="text"
                  value={credentialLabel}
                  onChange={(event) => setCredentialLabel(event.target.value)}
                />
              </div>
            )}

            {(act === 'grant.rows' || act === 'credential.issue') && (
              <div className="form-group">
                <label htmlFor={`${idBase}-expiry`}>
                  Until (UTC) <span className="change-request-muted">optional; default 14 days, at most {maxDays}</span>
                </label>
                <input
                  id={`${idBase}-expiry`}
                  className="form-input"
                  type="date"
                  value={expiryDate}
                  max={maxExpiryDate}
                  onChange={(event) => setExpiryDate(event.target.value)}
                />
              </div>
            )}

            {lifetimeOptions.length > 1 && (
              <div className="form-group">
                <label htmlFor={`${idBase}-lifetime`}>Lifetime</label>
                <Select
                  id={`${idBase}-lifetime`}
                  value={lifetime}
                  onChange={(event) => setLifetime(event.target.value as '' | 'until-date' | 'until-task')}
                >
                  <option value="">Natural lifetime</option>
                  {lifetimeOptions.includes('until-date') && <option value="until-date">Until a date</option>}
                  {lifetimeOptions.includes('until-task') && <option value="until-task">Until a Task completes</option>}
                </Select>
              </div>
            )}

            {lifetime === 'until-task' && (
              <div className="form-group">
                <label htmlFor={`${idBase}-related-task`}>Related task id</label>
                <input
                  id={`${idBase}-related-task`}
                  className="form-input"
                  type="text"
                  value={relatedTaskId}
                  onChange={(event) => setRelatedTaskId(event.target.value)}
                />
              </div>
            )}

            {entry?.deciders?.[0]?.rule && (
              <p className="change-request-muted">Who decides: {entry.deciders[0].rule}</p>
            )}

            <div className="form-group">
              <label htmlFor={`${idBase}-reason`}>
                Reason <span className="change-request-muted">{REASON_MIN} to {REASON_MAX} characters</span>
              </label>
              <textarea
                id={`${idBase}-reason`}
                className="form-input"
                value={reason}
                maxLength={REASON_MAX}
                onChange={(event) => setReason(event.target.value)}
              />
            </div>

            {result.status === 'refused' && (
              <p role="alert">
                Refused ({result.code}): {result.message}
              </p>
            )}

            <div className="change-request-actions">
              <Button variant="secondary" size="compact" onClick={onClose}>
                Cancel
              </Button>
              <Button
                type="submit"
                variant="primary"
                size="compact"
                icon={<FilePlus2 size={16} aria-hidden="true" />}
                disabled={!canSubmit}
              >
                {result.status === 'sending' ? 'Filing…' : 'File the request'}
              </Button>
            </div>
          </form>
        )}
      </div>
    </div>,
    document.body,
  );
}

/**
 * The "Request a change" (or "File a request instead") opener button on object
 * pages, Services/Identities, Charter, and My connections Advanced (section 9.4).
 */
export function RequestChangeDrawerButton({
  target,
  intro,
  label = 'Request a change',
  ariaLabel,
}: {
  target: RequestChangeDrawerTarget;
  intro?: string;
  label?: string;
  ariaLabel?: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="change-request-entry">
      {intro && <span className="change-request-muted">{intro}</span>}
      <Button
        variant="secondary"
        size="compact"
        icon={<FilePlus2 size={16} aria-hidden="true" />}
        ariaLabel={ariaLabel}
        ariaHaspopup="dialog"
        onClick={() => setOpen(true)}
      >
        {label}
      </Button>
      {open && <RequestChangeDrawer target={target} onClose={() => setOpen(false)} />}
    </div>
  );
}
