import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router-dom';
import { AlertTriangle, ChevronDown, ChevronRight, Lock, Shield, Trash2, Users, X } from 'lucide-react';
import { authenticatedFetch } from '../../utils/auth';
import { sendWithStepUpRetry } from '../../utils/stepUpChallenge';
import { useStepUpRetry } from './useStepUpRetry';
import { useFocusTrap } from '../../hooks/useFocusTrap';
import { Button } from '../Button';
import { SearchableMultiSelect, type SearchableMultiSelectGroup, type SearchableMultiSelectOption } from '../ui/SearchableMultiSelect';
import { Select } from '../ui/Select';
import { formatDateTime } from '../../utils/dateFormat';
import './ShareDialog.css';

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || '/api';

export type ShareObjectType = 'project' | 'phase' | 'task' | 'report' | 'skill' | 'blueprint';
export type DelegatedObjectRole = 'user' | 'manager' | 'admin';

export interface ShareableGroupTarget {
  id: string;
  name: string;
  activeMemberCount: number;
  hasDirectoryMembers: boolean;
}

export interface ShareablePersonTarget {
  id: string;
  handle: string;
  displayName: string | null;
  accountRoleCeiling: 'viewer' | 'standard';
}

export interface ObjectRoleGrantRow {
  id: string;
  subjectType: 'account' | 'group';
  subjectId: string;
  subjectLabel: string;
  subjectHandle: string | null;
  subjectStatus: string;
  accountRoleCeiling?: 'viewer' | 'standard';
  activeMemberCount?: number;
  hasDirectoryMembers?: boolean;
  role: DelegatedObjectRole;
  expiresAt: string | null;
  grantedByPrincipalId: string | null;
  grantedByLabel: string | null;
  createdAt: string;
  updatedAt: string;
  editableByViewer: boolean;
}

export interface LegacyVerbGrantRow {
  id: string;
  granteeType: 'principal' | 'group';
  granteeId: string;
  granteeLabel: string;
  verb: string;
  expiresAt: string | null;
  suggestedRole: DelegatedObjectRole | null;
  adoptableByOwner: boolean;
}

export interface EffectivePersonAccess {
  principalId: string;
  handle: string;
  displayName: string | null;
  accountRoleCeiling: 'viewer' | 'standard';
  effectiveRole: 'owner' | 'admin' | 'manager' | 'user';
  effectiveTier: string;
  directActions: string[];
  knowledgeOperation: 'read' | 'write' | 'none';
  paths: Array<{ basis: string; role?: string; label: string; groupId?: string; groupName?: string; expiresAt?: string | null }>;
}

export interface SharePreviewChange {
  accountId: string;
  handle: string;
  displayName: string | null;
  beforeTier: string;
  afterTier: string;
  beforeActions: string[];
  afterActions: string[];
  outcome: 'gained' | 'upgraded' | 'downgraded' | 'revoked' | 'unchanged_retained';
  survivingPaths: string[];
  beforeKnowledge?: 'read' | 'write' | 'none';
  afterKnowledge?: 'read' | 'write' | 'none';
  survivingChildCount?: number;
  authoredActiveGrantCount?: number;
}

export interface ObjectAccessSnapshot {
  object: {
    type: ShareObjectType;
    id: string;
    title: string;
    status: string;
    restrictedAccess: boolean;
    phaseRestrictedAccess: boolean;
    projectId: string | null;
    projectName: string | null;
    phaseId: string | null;
  };
  owner: {
    id: string;
    handle: string;
    displayName: string;
    kind: 'human' | 'group';
    accountRoleCeiling?: 'viewer' | 'standard';
  } | null;
  viewer: {
    effectiveTier: string;
    delegableRoles: DelegatedObjectRole[];
    maxExpiryAt: string | null;
    maxExpiryByRole: Partial<Record<DelegatedObjectRole, string | null>>;
    accountRoleCeiling: 'viewer' | 'standard';
    canManage: boolean;
    canTransferOwner: boolean;
    mySources: Array<{ kind: string; label: string; role?: string }>;
  };
  roleGrants: ObjectRoleGrantRow[];
  legacyVerbGrants: LegacyVerbGrantRow[];
  inheritedSummary: {
    parentProjectRedacted: boolean;
    restrictedAccess: boolean;
    parentProjectId?: string;
    parentProjectName?: string | null;
    note: string;
  } | null;
  effectivePeople: EffectivePersonAccess[];
  truncatedMemberCount: number;
}

export interface ShareDialogProps {
  objectType: ShareObjectType;
  objectId: string;
  objectTitle?: string;
  open?: boolean;
  embedded?: boolean;
  onClose?: () => void;
  onChanged?: () => void;
}

const ROLE_LABELS: Record<DelegatedObjectRole, { title: string; summary: string }> = {
  user: { title: 'User', summary: 'Read & use only \u2014 never edits, claims Tasks, or writes Knowledge' },
  manager: { title: 'Manager', summary: 'Edit, claim & work items, Knowledge write, and share Users' },
  admin: { title: 'Admin', summary: 'Manage shares & access policy (step-up required; Accountable Owner keeps delete & ownership transfer)' },
};

const OBJECT_TYPE_LABELS: Record<ShareObjectType, string> = {
  project: 'Project',
  phase: 'Phase',
  task: 'Task',
  report: 'Report',
  skill: 'Skill',
  blueprint: 'Blueprint',
};

function targetValueKey(type: 'account' | 'group', id: string): string {
  return `${type}:${id}`;
}

function parseTargetValueKey(key: string): { subjectType: 'account' | 'group'; subjectId: string } | null {
  const [t, id] = key.split(':');
  if ((t === 'account' || t === 'group') && id) return { subjectType: t, subjectId: id };
  return null;
}

function toDatetimeLocalValue(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const ShareFocusTrapBridge: React.FC<{ containerRef: React.RefObject<HTMLDivElement> }> = ({ containerRef }) => {
  useFocusTrap(containerRef);
  return null;
};

export const ShareDialog: React.FC<ShareDialogProps> = ({
  objectType,
  objectId,
  objectTitle,
  open = true,
  embedded = false,
  onClose,
  onChanged,
}) => {
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const { askForToken, retryDialog } = useStepUpRetry(
    'Confirm your identity once more to delegate or revoke Object Admin.',
  );

  const [snapshot, setSnapshot] = useState<ObjectAccessSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [groups, setGroups] = useState<ShareableGroupTarget[]>([]);
  const [people, setPeople] = useState<ShareablePersonTarget[]>([]);
  const [targetsLoading, setTargetsLoading] = useState(false);

  const [selectedTargets, setSelectedTargets] = useState<string[]>([]);
  const [batchRole, setBatchRole] = useState<DelegatedObjectRole>('user');
  const [batchExpiresLocal, setBatchExpiresLocal] = useState<string>('');
  const [perTargetRoleOverrides, setPerTargetRoleOverrides] = useState<Record<string, DelegatedObjectRole>>({});
  const [stagedRemovals, setStagedRemovals] = useState<string[]>([]);

  const [previewChanges, setPreviewChanges] = useState<SharePreviewChange[] | null>(null);
  const [previewRequiresStepUp, setPreviewRequiresStepUp] = useState(false);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);

  const [saving, setSaving] = useState(false);
  const [saveBanner, setSaveBanner] = useState<{ kind: 'success' | 'error'; text: string; changes?: SharePreviewChange[] } | null>(null);
  const [expandedPersonIds, setExpandedPersonIds] = useState<Record<string, boolean>>({});
  const previewSeq = useRef(0);

  const fetchSnapshot = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const res = await authenticatedFetch(`${API_BASE_URL}/object-access/${objectType}/${encodeURIComponent(objectId)}`);
      const body = await res.json().catch(() => null);
      if (!res.ok || !body?.success || !body?.viewer || !body?.object) {
        setLoadError(body?.error || 'Unable to inspect access on this object.');
        setSnapshot(null);
        return;
      }
      const next = body as ObjectAccessSnapshot;
      setSnapshot(next);
      if (next.viewer.delegableRoles.length > 0 && !next.viewer.delegableRoles.includes(batchRole)) {
        setBatchRole(next.viewer.delegableRoles[0]);
      }
      if (next.viewer.canManage) {
        setTargetsLoading(true);
        try {
          const tRes = await authenticatedFetch(`${API_BASE_URL}/object-access/shareable-targets?limit=150`);
          const tBody = await tRes.json().catch(() => null);
          if (tRes.ok && tBody?.success) {
            setGroups(tBody.groups ?? []);
            setPeople(tBody.people ?? []);
          }
        } finally {
          setTargetsLoading(false);
        }
      }
    } catch {
      setLoadError('Connection error while reading object access.');
    } finally {
      setLoading(false);
    }
  }, [objectType, objectId]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!open && !embedded) return;
    void fetchSnapshot();
  }, [open, embedded, fetchSnapshot]);

  useEffect(() => {
    if (!open || embedded || !onClose) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open, embedded, onClose]);

  const targetGroups: SearchableMultiSelectGroup[] = useMemo(() => {
    const groupOpts: SearchableMultiSelectOption[] = groups.map((g) => ({
      value: targetValueKey('group', g.id),
      label: g.name,
      kind: 'group',
      description: `Group \u00b7 ${g.activeMemberCount} active member${g.activeMemberCount === 1 ? '' : 's'}${g.hasDirectoryMembers ? ' \u00b7 Directory-synced' : ''}`,
      badge: g.hasDirectoryMembers ? 'Directory-synced' : undefined,
      keywords: [g.id, g.hasDirectoryMembers ? 'directory scim oidc' : 'local'],
    }));
    const personOpts: SearchableMultiSelectOption[] = people.map((p) => ({
      value: targetValueKey('account', p.id),
      label: p.displayName ? `${p.displayName} (${p.handle})` : p.handle,
      kind: 'person',
      description: p.accountRoleCeiling === 'viewer' ? 'Person \u00b7 Read-only Viewer account' : 'Person',
      badge: p.accountRoleCeiling === 'viewer' ? 'Read-only' : undefined,
      keywords: [p.handle, p.displayName ?? '', p.id],
    }));
    const out: SearchableMultiSelectGroup[] = [];
    if (groupOpts.length > 0) out.push({ key: 'groups', label: 'Groups', kind: 'group', options: groupOpts });
    if (personOpts.length > 0) out.push({ key: 'people', label: 'People', kind: 'person', options: personOpts });
    return out;
  }, [groups, people]);

  const hasSelectedDirectoryGroup = useMemo(() => {
    const dirIds = new Set(groups.filter((g) => g.hasDirectoryMembers).map((g) => targetValueKey('group', g.id)));
    return selectedTargets.some((k) => dirIds.has(k));
  }, [groups, selectedTargets]);

  const batchExpiresAtIso = useMemo(() => {
    if (!batchExpiresLocal) return null;
    const parsed = new Date(batchExpiresLocal);
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
  }, [batchExpiresLocal]);

  const stagedUpserts = useMemo(() => {
    return selectedTargets
      .map((key) => {
        const parsed = parseTargetValueKey(key);
        if (!parsed) return null;
        return {
          subjectType: parsed.subjectType,
          subjectId: parsed.subjectId,
          role: perTargetRoleOverrides[key] ?? batchRole,
          expiresAt: batchExpiresAtIso,
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
  }, [selectedTargets, perTargetRoleOverrides, batchRole, batchExpiresAtIso]);

  const hasStagedWork = stagedUpserts.length > 0 || stagedRemovals.length > 0;

  // Debounced live diff preview (250ms)
  useEffect(() => {
    if (!snapshot?.viewer?.canManage || !hasStagedWork) {
      setPreviewChanges(null);
      setPreviewRequiresStepUp(false);
      setPreviewError(null);
      return undefined;
    }
    const seq = ++previewSeq.current;
    const timer = window.setTimeout(async () => {
      setPreviewBusy(true);
      setPreviewError(null);
      try {
        const res = await authenticatedFetch(
          `${API_BASE_URL}/object-access/${objectType}/${encodeURIComponent(objectId)}/preview`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ upserts: stagedUpserts, removals: stagedRemovals }),
          },
        );
        const body = await res.json().catch(() => null);
        if (seq !== previewSeq.current) return;
        if (!res.ok || !body?.success) {
          setPreviewChanges(null);
          setPreviewError(body?.error || 'Could not compute access diff preview.');
        } else {
          setPreviewChanges(body.changes ?? []);
          setPreviewRequiresStepUp(Boolean(body.requiresStepUp));
        }
      } catch {
        if (seq === previewSeq.current) setPreviewError('Network error computing preview.');
      } finally {
        if (seq === previewSeq.current) setPreviewBusy(false);
      }
    }, 250);
    return () => window.clearTimeout(timer);
  }, [snapshot?.viewer?.canManage, hasStagedWork, stagedUpserts, stagedRemovals, objectType, objectId]);

  const applyBatch = async () => {
    if (!hasStagedWork || saving) return;
    setSaving(true);
    setSaveBanner(null);
    const stepUpAction = 'object_share.admin';
    const stepUpTarget = `${objectType}:${objectId}`;
    try {
      const send = (stepUpToken?: string) => authenticatedFetch(
        `${API_BASE_URL}/object-access/${objectType}/${encodeURIComponent(objectId)}/grants`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            upserts: stagedUpserts,
            removals: stagedRemovals,
            ...(stepUpToken ? { stepUpToken } : {}),
          }),
        },
      );

      let firstToken: string | undefined;
      if (previewRequiresStepUp) {
        const tok = await askForToken({ action: stepUpAction, targetId: stepUpTarget });
        if (!tok) {
          setSaving(false);
          return;
        }
        firstToken = tok;
      }

      const attempt = firstToken
        ? await sendWithStepUpRetry(send, firstToken, { action: stepUpAction, targetId: stepUpTarget }, askForToken)
        : await (async () => {
            const firstRes = await send();
            const firstBody = await firstRes.json().catch(() => null);
            if (firstRes.status === 403 && firstBody?.code === 'STEP_UP_REQUIRED') {
              const tok = await askForToken({
                action: firstBody?.stepUp?.action ?? stepUpAction,
                targetId: firstBody?.stepUp?.targetId ?? stepUpTarget,
                methods: firstBody?.stepUp?.methods,
              });
              if (!tok) return { response: firstRes, body: firstBody };
              const retryRes = await send(tok);
              return { response: retryRes, body: await retryRes.json().catch(() => null) };
            }
            return { response: firstRes, body: firstBody };
          })();

      const { response, body } = attempt;
      if (!response.ok || !(body as any)?.success) {
        setSaveBanner({ kind: 'error', text: (body as any)?.error || 'Could not update object shares.' });
        return;
      }
      setSelectedTargets([]);
      setPerTargetRoleOverrides({});
      setStagedRemovals([]);
      setBatchExpiresLocal('');
      setPreviewChanges(null);
      setSaveBanner({
        kind: 'success',
        text: `Updated sharing on ${snapshot?.object?.title ?? objectTitle ?? OBJECT_TYPE_LABELS[objectType]}.`,
        changes: (body as any).changes ?? [],
      });
      await fetchSnapshot();
      onChanged?.();
    } catch {
      setSaveBanner({ kind: 'error', text: 'Connection error while saving shares.' });
    } finally {
      setSaving(false);
    }
  };

  const updateExistingGrantRole = async (grant: ObjectRoleGrantRow, nextRole: DelegatedObjectRole) => {
    if (saving || grant.role === nextRole) return;
    setSaving(true);
    setSaveBanner(null);
    const stepUpAction = 'object_share.admin';
    const stepUpTarget = `${objectType}:${objectId}`;
    try {
      const send = (stepUpToken?: string) => authenticatedFetch(
        `${API_BASE_URL}/object-access/${objectType}/${encodeURIComponent(objectId)}/grants/${grant.id}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ role: nextRole, ...(stepUpToken ? { stepUpToken } : {}) }),
        },
      );
      let res = await send();
      let body = await res.json().catch(() => null);
      if (res.status === 403 && body?.code === 'STEP_UP_REQUIRED') {
        const tok = await askForToken({
          action: body?.stepUp?.action ?? stepUpAction,
          targetId: body?.stepUp?.targetId ?? stepUpTarget,
          methods: body?.stepUp?.methods,
        });
        if (!tok) { setSaving(false); return; }
        res = await send(tok);
        body = await res.json().catch(() => null);
      }
      if (!res.ok || !body?.success) {
        setSaveBanner({ kind: 'error', text: body?.error || 'Could not update role.' });
        return;
      }
      setSaveBanner({ kind: 'success', text: `Updated ${grant.subjectLabel} to ${ROLE_LABELS[nextRole].title}.`, changes: body.changes });
      await fetchSnapshot();
      onChanged?.();
    } finally {
      setSaving(false);
    }
  };

  const revokeExistingGrant = async (grant: ObjectRoleGrantRow) => {
    if (saving) return;
    setSaving(true);
    setSaveBanner(null);
    const stepUpAction = 'object_share.admin';
    const stepUpTarget = `${objectType}:${objectId}`;
    try {
      const send = (stepUpToken?: string) => authenticatedFetch(
        `${API_BASE_URL}/object-access/${objectType}/${encodeURIComponent(objectId)}/grants/${grant.id}`,
        {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(stepUpToken ? { stepUpToken } : {}),
        },
      );
      let res = await send();
      let body = await res.json().catch(() => null);
      if (res.status === 403 && body?.code === 'STEP_UP_REQUIRED') {
        const tok = await askForToken({
          action: body?.stepUp?.action ?? stepUpAction,
          targetId: body?.stepUp?.targetId ?? stepUpTarget,
          methods: body?.stepUp?.methods,
        });
        if (!tok) { setSaving(false); return; }
        res = await send(tok);
        body = await res.json().catch(() => null);
      }
      if (!res.ok || !body?.success) {
        setSaveBanner({ kind: 'error', text: body?.error || 'Could not revoke grant.' });
        return;
      }
      const note = body.authoredActiveGrantCount > 0
        ? ` (${body.authoredActiveGrantCount} grant(s) they authored on this object stay active until reviewed.)`
        : '';
      setSaveBanner({ kind: 'success', text: `Revoked ${grant.subjectLabel}.${note}`, changes: body.changes });
      await fetchSnapshot();
      onChanged?.();
    } finally {
      setSaving(false);
    }
  };

  const adoptLegacyGrant = (lg: LegacyVerbGrantRow) => {
    if (!lg.suggestedRole) return;
    const key = targetValueKey(lg.granteeType === 'group' ? 'group' : 'account', lg.granteeId);
    if (!selectedTargets.includes(key)) {
      setSelectedTargets((prev) => [...prev, key]);
    }
    setPerTargetRoleOverrides((prev) => ({ ...prev, [key]: lg.suggestedRole! }));
    if (lg.expiresAt) setBatchExpiresLocal(toDatetimeLocalValue(lg.expiresAt));
  };

  if (!open && !embedded) return null;

  const displayTitle = snapshot?.object?.title ?? objectTitle ?? OBJECT_TYPE_LABELS[objectType];
  const callerHorizon = snapshot?.viewer?.maxExpiryByRole?.[batchRole] ?? snapshot?.viewer?.maxExpiryAt ?? null;

  const innerContent = (
    <div className="share-dialog-body">
      <div className="share-dialog-header">
        <div>
          <h2 id={titleId} className="share-dialog-title">
            {embedded ? 'Share with people & groups' : `Share ${OBJECT_TYPE_LABELS[objectType]} \u00b7 ${displayTitle}`}
          </h2>
          <p className="share-dialog-subtitle">
            Grant object-scoped roles to named people and groups. Accountable ownership remains separate.
          </p>
        </div>
        {!embedded && onClose && (
          <button type="button" className="share-dialog-close" aria-label="Close sharing dialog" onClick={onClose}>
            <X size={20} aria-hidden="true" />
          </button>
        )}
      </div>

      {loading && <div className="share-dialog-status" role="status">Loading object access...</div>}
      {loadError && <div className="share-dialog-alert" role="alert">{loadError}</div>}
      {saveBanner && (
        <div
          className={saveBanner.kind === 'error' ? 'share-dialog-alert' : 'share-dialog-notice'}
          role={saveBanner.kind === 'error' ? 'alert' : 'status'}
        >
          <div>{saveBanner.text}</div>
          {saveBanner.changes && saveBanner.changes.length > 0 && (
            <ul className="share-dialog-diff-list">
              {saveBanner.changes.map((c) => (
                <li key={c.accountId}>
                  <strong>{c.displayName || c.handle}</strong>: {c.beforeTier} &rarr; {c.afterTier}
                  {c.afterKnowledge && c.afterKnowledge !== 'none' ? ` (Knowledge: ${c.afterKnowledge})` : ''}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {snapshot && snapshot.inheritedSummary && (
        <div className="share-dialog-inheritance" role="note">
          {snapshot.inheritedSummary.restrictedAccess ? <Lock size={16} aria-hidden="true" /> : <Users size={16} aria-hidden="true" />}
          <span>{snapshot.inheritedSummary.note}</span>
        </div>
      )}

      {snapshot && !snapshot.viewer.canManage && (
        <section className="share-dialog-section" aria-label="Why you have access">
          <h3 className="share-dialog-section-title">Why you have access ({snapshot.viewer.effectiveTier})</h3>
          {snapshot.viewer.mySources.length > 0 ? (
            <ul className="share-dialog-source-list">
              {snapshot.viewer.mySources.map((src, idx) => (
                <li key={idx}>{src.label}</li>
              ))}
            </ul>
          ) : (
            <p className="share-dialog-muted">You hold read access on this {OBJECT_TYPE_LABELS[objectType].toLowerCase()}.</p>
          )}
          {snapshot.owner ? (
            <p className="share-dialog-muted">Owner: {snapshot.owner.displayName || snapshot.owner.handle}</p>
          ) : snapshot.inheritedSummary?.parentProjectRedacted ? (
            <p className="share-dialog-muted">Owner: Parent Project owner (details redacted)</p>
          ) : null}
        </section>
      )}

      {snapshot && snapshot.viewer.canManage && (
        <>
          <section className="share-dialog-section" aria-label="Add people and groups">
            <label htmlFor="share-dialog-target-picker" className="share-dialog-label">
              Add people and groups
            </label>
            <SearchableMultiSelect
              id="share-dialog-target-picker"
              selectedValues={selectedTargets}
              onChange={setSelectedTargets}
              groups={targetGroups}
              loading={targetsLoading}
              placeholder="Search people or groups by name or handle..."
              aria-label="Add people and groups"
            />

            {hasSelectedDirectoryGroup && (
              <div className="share-dialog-warning" role="status">
                <AlertTriangle size={16} aria-hidden="true" />
                <span>
                  Directory-synced Group selected: upstream directory membership changes immediately grant or revoke access to this {OBJECT_TYPE_LABELS[objectType].toLowerCase()}.
                </span>
              </div>
            )}

            <div className="share-dialog-batch-row">
              <div className="share-dialog-field">
                <label htmlFor="share-dialog-batch-role" className="share-dialog-label">Role</label>
                <Select
                  id="share-dialog-batch-role"
                  value={batchRole}
                  onChange={(e) => setBatchRole(e.target.value as DelegatedObjectRole)}
                >
                  {snapshot.viewer.delegableRoles.map((r) => (
                    <option key={r} value={r}>{ROLE_LABELS[r].title}</option>
                  ))}
                </Select>
              </div>
              <div className="share-dialog-field">
                <label htmlFor="share-dialog-batch-expiry" className="share-dialog-label">
                  Expires{callerHorizon ? ` (max ${formatDateTime(callerHorizon)})` : ' (optional)'}
                </label>
                <input
                  id="share-dialog-batch-expiry"
                  type="datetime-local"
                  className="share-dialog-datetime"
                  value={batchExpiresLocal}
                  max={callerHorizon ? toDatetimeLocalValue(callerHorizon) : undefined}
                  onChange={(e) => setBatchExpiresLocal(e.target.value)}
                />
              </div>
            </div>
            <p className="share-dialog-help">{ROLE_LABELS[batchRole].summary}</p>

            {selectedTargets.length > 0 && (
              <div className="share-dialog-staged-roles">
                {selectedTargets.map((key) => {
                  const gOpt = groups.find((g) => targetValueKey('group', g.id) === key);
                  const pOpt = people.find((p) => targetValueKey('account', p.id) === key);
                  const label = gOpt ? `${gOpt.name} (Group)` : (pOpt?.displayName || pOpt?.handle || key);
                  const effectiveRowRole = perTargetRoleOverrides[key] ?? batchRole;
                  return (
                    <div key={key} className="share-dialog-staged-item">
                      <span className="share-dialog-staged-name">{label}</span>
                      <Select
                        aria-label={`Role for ${label}`}
                        value={effectiveRowRole}
                        onChange={(e) => setPerTargetRoleOverrides((prev) => ({
                          ...prev,
                          [key]: e.target.value as DelegatedObjectRole,
                        }))}
                      >
                        {snapshot.viewer.delegableRoles.map((r) => (
                          <option key={r} value={r}>{ROLE_LABELS[r].title}</option>
                        ))}
                      </Select>
                    </div>
                  );
                })}
              </div>
            )}

            {previewBusy && <div className="share-dialog-status" role="status">Computing effective access preview...</div>}
            {previewError && <div className="share-dialog-alert" role="alert">{previewError}</div>}
            {previewChanges && (
              <div className="share-dialog-preview" role="region" aria-label="Pending access changes">
                <div className="share-dialog-preview-header">
                  <strong>Preview of access changes</strong>
                  {previewRequiresStepUp && <span className="share-dialog-stepup-tag"><Shield size={16} aria-hidden="true" /> Step-up required</span>}
                </div>
                {previewChanges.length === 0 ? (
                  <p className="share-dialog-muted">No change to effective access for selected targets.</p>
                ) : (
                  <ul className="share-dialog-diff-list">
                    {previewChanges.map((c) => (
                      <li key={c.accountId}>
                        <span><strong>{c.displayName || c.handle}</strong>: {c.beforeTier} &rarr; {c.afterTier}</span>
                        {c.survivingChildCount && c.survivingChildCount > 0 ? (
                          <span className="share-dialog-muted"> ({c.survivingChildCount} child direct grant(s) unaffected)</span>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            <div className="share-dialog-actions">
              <Button
                variant="primary"
                size="compact"
                disabled={!hasStagedWork || saving}
                onClick={() => { void applyBatch(); }}
              >
                {saving ? 'Applying...' : previewRequiresStepUp ? 'Confirm & share' : 'Save shares'}
              </Button>
              {hasStagedWork && (
                <Button
                  variant="secondary"
                  size="compact"
                  disabled={saving}
                  onClick={() => {
                    setSelectedTargets([]);
                    setPerTargetRoleOverrides({});
                    setStagedRemovals([]);
                    setBatchExpiresLocal('');
                    setPreviewChanges(null);
                  }}
                >
                  Clear draft
                </Button>
              )}
            </div>
          </section>

          <section className="share-dialog-section" aria-label="Who has access">
            <h3 className="share-dialog-section-title">Who has access</h3>

            <div className="share-dialog-grant-list">
              <div className="share-dialog-grant-row share-dialog-grant-owner">
                <div className="share-dialog-grant-info">
                  <strong>{snapshot.owner ? (snapshot.owner.displayName || snapshot.owner.handle) : 'Project owner'}</strong>
                  <span className="share-dialog-muted">
                    {snapshot.owner
                      ? `Accountable Owner \u00b7 ${snapshot.owner.kind === 'group' ? 'Group owner' : 'Human owner'}`
                      : 'Details redacted because parent Project is hidden'}
                  </span>
                </div>
                <span className="share-dialog-owner-badge">Owner</span>
              </div>

              {snapshot.roleGrants.map((g) => (
                <div key={g.id} className="share-dialog-grant-row">
                  <div className="share-dialog-grant-info">
                    <strong>{g.subjectLabel}</strong>
                    <span className="share-dialog-muted">
                      {g.subjectType === 'group' ? `Group \u00b7 ${g.activeMemberCount ?? 0} members` : (g.subjectHandle ?? 'Person')}
                      {g.accountRoleCeiling === 'viewer' ? ' \u00b7 Capped at read-only (Viewer account)' : ''}
                      {g.expiresAt ? ` \u00b7 Expires ${formatDateTime(g.expiresAt)}` : ''}
                    </span>
                  </div>
                  <div className="share-dialog-grant-controls">
                    {g.editableByViewer && snapshot.viewer.delegableRoles.length > 0 ? (
                      <>
                        <Select
                          aria-label={`Change role for ${g.subjectLabel}`}
                          value={g.role}
                          disabled={saving}
                          onChange={(e) => { void updateExistingGrantRole(g, e.target.value as DelegatedObjectRole); }}
                        >
                          {snapshot.viewer.delegableRoles.map((r) => (
                            <option key={r} value={r}>{ROLE_LABELS[r].title}</option>
                          ))}
                        </Select>
                        <button
                          type="button"
                          className="share-dialog-revoke-btn"
                          aria-label={`Revoke access for ${g.subjectLabel}`}
                          disabled={saving}
                          onClick={() => { void revokeExistingGrant(g); }}
                        >
                          <Trash2 size={16} aria-hidden="true" />
                        </button>
                      </>
                    ) : (
                      <span className="share-dialog-role-pill">{ROLE_LABELS[g.role]?.title ?? g.role}</span>
                    )}
                  </div>
                </div>
              ))}
            </div>

            {snapshot.legacyVerbGrants.length > 0 && (
              <div className="share-dialog-legacy">
                <div className="share-dialog-legacy-header">
                  <strong>Legacy exact verb grants (public.grants)</strong>
                  <Link to="/access-grants" className="share-dialog-legacy-link">Open Legacy Grants</Link>
                </div>
                {snapshot.legacyVerbGrants.map((lg) => (
                  <div key={lg.id} className="share-dialog-grant-row">
                    <div className="share-dialog-grant-info">
                      <strong>{lg.granteeLabel}</strong>
                      <span className="share-dialog-muted">
                        Legacy {lg.verb} grant ({lg.granteeType}){lg.expiresAt ? ` \u00b7 Expires ${formatDateTime(lg.expiresAt)}` : ''}
                      </span>
                    </div>
                    {lg.adoptableByOwner && lg.suggestedRole && (
                      <Button variant="secondary" size="compact" onClick={() => adoptLegacyGrant(lg)}>
                        Adopt into {ROLE_LABELS[lg.suggestedRole].title}
                      </Button>
                    )}
                  </div>
                ))}
              </div>
            )}

            {snapshot.effectivePeople.length > 0 && (
              <div className="share-dialog-effective">
                <h4 className="share-dialog-subheading">Effective access breakdown</h4>
                {snapshot.effectivePeople.map((person) => {
                  const isExpanded = Boolean(expandedPersonIds[person.principalId]);
                  return (
                    <div key={person.principalId} className="share-dialog-person-item">
                      <button
                        type="button"
                        className="share-dialog-why-toggle"
                        aria-expanded={isExpanded}
                        onClick={() => setExpandedPersonIds((prev) => ({ ...prev, [person.principalId]: !isExpanded }))}
                      >
                        {isExpanded ? <ChevronDown size={16} aria-hidden="true" /> : <ChevronRight size={16} aria-hidden="true" />}
                        <span>
                          <strong>{person.displayName || person.handle}</strong> ({person.effectiveTier})
                          {objectType === 'project' ? ` \u2014 Knowledge: ${person.knowledgeOperation}` : ''}
                        </span>
                        <span className="share-dialog-why-label">Why?</span>
                      </button>
                      {isExpanded && (
                        <ul className="share-dialog-source-list">
                          {person.paths.map((pth, i) => (
                            <li key={i}>{pth.label}</li>
                          ))}
                        </ul>
                      )}
                    </div>
                  );
                })}
                {snapshot.truncatedMemberCount > 0 && (
                  <p className="share-dialog-muted">
                    Showing top people; {snapshot.truncatedMemberCount} additional effective member(s) truncated (200 cap).
                  </p>
                )}
              </div>
            )}
          </section>
        </>
      )}
      {retryDialog}
    </div>
  );

  if (embedded) {
    return <section className="share-dialog-embedded" aria-label="Object sharing">{innerContent}</section>;
  }

  const modal = (
    <div className="share-dialog-backdrop" onClick={() => onClose?.()}>
      <div
        ref={dialogRef}
        className="share-dialog-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onClick={(e) => e.stopPropagation()}
      >
        {Boolean(open && !embedded) && <ShareFocusTrapBridge containerRef={dialogRef} />}
        {innerContent}
      </div>
    </div>
  );

  return typeof document !== 'undefined' && document.body ? createPortal(modal, document.body) : modal;
};
