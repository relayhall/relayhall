/**
 * Unified Task role tiles (`Worker`, `Shepherd`, `Verifier`) on Task Detail:
 * each role renders the exact same card layout — `Who executes`, `Execution`
 * (Connector-declared capabilities only; hidden for Humans, Groups, or
 * Unassigned), and `Permission` (`Auto` vs searchable `Warrant` dropdown).
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { authenticatedFetch } from '../../utils/auth';
import { useMyPrincipal } from '../../hooks/usePrincipals';
import { useConnectors, type ConnectorSummary } from '../../hooks/useConnectorOptions';
import type { DirectoryPrincipal } from '../principals/principalDirectory';
import { Button } from '../Button';
import type { RoleNeedsAdjustment, RoleNeedsAdjustmentItem, Task, TaskExecutionProfile } from '../../types/task';
import { resolveExecutorSelection, type RoleExecutorKind } from './RoleExecutorPicker';
import {
  RolePermissionPicker,
  useConnectorAccountWarrants,
  type RoleWarrantOption,
} from './RolePermissionPicker';
import { RoleProfileEditor, type RoleProfilePersonality } from './RoleProfileEditor';
import './RoleProfiles.css';
import { RoleProfileSummary } from './RoleProfileSummary';
import {
  RoleNeedsAdjustmentFieldNote,
  RoleNeedsAdjustmentNotice,
  driftFieldsOf,
  isBlockingDrift,
  type DriftField,
} from './RoleNeedsAdjustmentNotice';
import {
  EMPTY_ROLE_PROFILE_DRAFT,
  PROFILE_ROLES,
  PROFILE_ROLE_LABEL,
  draftFromStored,
  formatExecutionWriteNotice,
  implementerFieldsPatch,
  isEmptyStored,
  refusalText,
  roleProfileBody,
  storedRoleProfiles,
  type ProfileRole,
  type RoleProfileDraft,
  type StoredRoleProfile,
} from './roleProfiles';

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || '/api';

export interface TaskRoleUnifiedProps {
  assigneeIdentity?: ReactNode;
  assigneePermission?: ReactNode;
  shepherdIdentity?: ReactNode;
  verifierIdentity?: ReactNode;
  executionOptions?: ReadonlyArray<readonly [string, unknown]>;
  principals?: ReadonlyArray<
    Pick<DirectoryPrincipal, 'id' | 'kind' | 'status'>
    & Partial<Pick<DirectoryPrincipal, 'handle' | 'displayName' | 'parentPrincipalId'>>
  >;
  onSaveExecution?: (patch: Partial<Task>) => void;
  externalEditing?: boolean;
}

export interface TaskRoleProfilesSectionProps {
  task: Task;
  personalities: ReadonlyArray<RoleProfilePersonality>;
  onEditingChange?: (editing: boolean) => void;
  unified?: TaskRoleUnifiedProps;
  projectId?: string | null;
  role?: ProfileRole;
}

type ScopeDefaults = {
  profiles?: Partial<Record<'shepherd' | 'verifier', StoredRoleProfile | null>>;
  needsAdjustment?: Partial<Record<'shepherd' | 'verifier', RoleNeedsAdjustment>>;
};

async function readScopeDefaults(target: 'projects' | 'phases', id: string): Promise<ScopeDefaults | null> {
  const response = await authenticatedFetch(`${API_BASE_URL}/${target}/${encodeURIComponent(id)}/default-role-profiles`);
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data?.success === false) return null;
  return {
    profiles: data?.profiles && typeof data.profiles === 'object' ? data.profiles : {},
    needsAdjustment: data?.needsAdjustment && typeof data.needsAdjustment === 'object' ? data.needsAdjustment : {},
  };
}

const ROLE_HINTS: Record<ProfileRole, string> = {
  implementer: 'Executes the task and produces deliverables',
  shepherd: 'Guides progress and clears blockers',
  verifier: 'Checks completed work before acceptance',
};

function implementerStored(task: Task, stored: StoredRoleProfile | undefined): StoredRoleProfile {
  const personalityObj = typeof task.personality === 'object' && task.personality !== null
    ? (task.personality as { id?: unknown; name?: unknown })
    : null;
  const personalityId =
    task.personalityId
    ?? (typeof personalityObj?.id === 'string' ? personalityObj.id : null)
    ?? stored?.personalityId
    ?? null;
  const personalityName =
    typeof task.personality === 'string' && task.personality
      ? task.personality
      : typeof personalityObj?.name === 'string'
        ? personalityObj.name
        : stored?.personalityName ?? null;
  return {
    ...(stored ?? {}),
    serviceId: stored?.serviceId ?? task.executionProfile?.serviceId ?? null,
    descriptorVersion: stored?.descriptorVersion ?? task.executionProfile?.descriptorVersion ?? null,
    unitRef: task.executionProfile?.unitRef ?? stored?.unitRef ?? null,
    unitInputs: task.executionProfile?.unitInputs ?? stored?.unitInputs ?? null,
    options: task.executionProfile?.options ?? stored?.options ?? null,
    parameters: task.executionProfile?.parameters ?? stored?.parameters ?? null,
    model: task.model ?? stored?.model ?? null,
    effort: task.thinking ?? stored?.effort ?? null,
    personalityId,
    personalityName,
  };
}

function executionEqual(a: TaskExecutionProfile | null | undefined, b: TaskExecutionProfile | null | undefined): boolean {
  const norm = (x: TaskExecutionProfile | null | undefined) =>
    x?.serviceId
      ? {
          serviceId: x.serviceId,
          descriptorVersion: x.descriptorVersion ?? null,
          ...(x.unitRef ? { unitRef: x.unitRef } : {}),
          ...(x.unitInputs && Object.keys(x.unitInputs).length > 0 ? { unitInputs: x.unitInputs } : {}),
          options: x.options ?? {},
          ...(x.parameters && Object.keys(x.parameters).length > 0 ? { parameters: x.parameters } : {}),
        }
      : null;
  return JSON.stringify(norm(a)) === JSON.stringify(norm(b));
}

function TaskRolePermissionSlot({
  task,
  role,
  executorKind,
  matchedConnector,
  rolePrincipalId,
  allowPick,
  pickOpen,
  onPickOpenChange,
  fallbackWarrants,
  onSaveWarrant,
  saving,
  extraNode,
}: {
  task: Task;
  role: ProfileRole;
  executorKind: RoleExecutorKind;
  matchedConnector: ConnectorSummary | undefined;
  rolePrincipalId: string | null;
  allowPick: boolean;
  pickOpen: boolean;
  onPickOpenChange: (open: boolean) => void;
  fallbackWarrants: readonly RoleWarrantOption[];
  onSaveWarrant: (warrantId: string | null) => void;
  saving: boolean;
  extraNode?: ReactNode;
}) {
  const label = PROFILE_ROLE_LABEL[role];
  const entry = task.rolePermissions?.[role];
  const isWarrantMode = entry?.mode === 'warrant';
  const selectMode = isWarrantMode || pickOpen;

  const { warrants: accountWarrants, loading: warrantsLoading } = useConnectorAccountWarrants({
    connectorPrincipalId: rolePrincipalId ?? matchedConnector?.principalId ?? null,
    accountPrincipalId: matchedConnector?.ownerPrincipalId ?? null,
    role,
    taskId: task.id,
    enabled: executorKind === 'connector' && allowPick && selectMode,
  });

  const mergedWarrants = useMemo(() => {
    const byId = new Map<string, RoleWarrantOption>();
    for (const w of accountWarrants) byId.set(w.id, w);
    for (const w of fallbackWarrants) {
      if (!byId.has(w.id)) byId.set(w.id, w);
    }
    return Array.from(byId.values());
  }, [accountWarrants, fallbackWarrants]);

  const concealedNamed = isWarrantMode && !entry?.warrant;
  const warrantStatus = entry?.warrant?.status ?? 'active';
  const inactiveWarrant = isWarrantMode && Boolean(entry?.warrant) && warrantStatus !== 'active';
  const stateSummary = isWarrantMode
    ? concealedNamed
      ? 'Named Warrant'
      : inactiveWarrant
        ? `Named Warrant: ${entry?.warrant?.name || entry?.warrant?.id} (${warrantStatus} — minting blocked; switch to Auto or pick an active Warrant)`
        : `Named Warrant: ${entry?.warrant?.name || entry?.warrant?.id}`
    : entry?.state
      ? entry.warrant?.name
        ? `${entry.state}: ${entry.warrant.name}`
        : entry.state
      : undefined;

  return (
    <>
      <RolePermissionPicker
        id={`task-detail-role-${role}-warrant`}
        role={role}
        roleLabel={label}
        radioGroupName={`task-role-perm-mode-${role}`}
        executorKind={executorKind}
        scopeProjectId={task.project ?? null}
        scopePhaseId={task.phaseId ?? null}
        mode={selectMode ? 'warrant' : 'auto'}
        onModeChange={(nextMode) => {
          if (nextMode === 'auto') {
            if (isWarrantMode) {
              onSaveWarrant(null);
            } else {
              onPickOpenChange(false);
            }
          } else {
            onPickOpenChange(true);
          }
        }}
        warrantId={entry?.warrant?.id ?? null}
        onWarrantChange={(nextId) => {
          if (nextId) onSaveWarrant(nextId);
        }}
        warrantOptions={mergedWarrants}
        warrantsLoading={warrantsLoading && mergedWarrants.length === 0}
        stateSummary={stateSummary}
        activeWarrant={entry?.warrant ?? null}
        editable={allowPick}
        disabled={saving}
      />
      {extraNode}
    </>
  );
}

export function useTaskRoleProfiles({
  task,
  personalities,
  onEditingChange,
  unified,
  projectId = null,
  role: singleRole,
}: TaskRoleProfilesSectionProps) {
  const queryClient = useQueryClient();
  const { me, scopes } = useMyPrincipal();
  const { connectors } = useConnectors();
  const [editing, setEditing] = useState<ProfileRole | null>(null);
  const [draft, setDraft] = useState<RoleProfileDraft>(draftFromStored(null));
  const [saving, setSaving] = useState(false);
  const [refusal, setRefusal] = useState<{ role: ProfileRole; text: string } | null>(null);
  const [pendingNotice, setPendingNotice] = useState<{ role: ProfileRole; text: string } | null>(null);
  const [roleWarrants, setRoleWarrants] = useState<Partial<Record<ProfileRole, RoleWarrantOption[]>>>({});
  const [warrantPickOpen, setWarrantPickOpen] = useState<Partial<Record<ProfileRole, boolean>>>({});
  const refusalRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (refusal) refusalRef.current?.focus();
  }, [refusal]);

  const stored = storedRoleProfiles(task.roleProfiles);

  const scopeRoleDrifted = (['shepherd', 'verifier'] as const).some((r) => isBlockingDrift(task.needsAdjustment?.[r]));
  const phaseIdForDefaults = task.phaseId ?? null;
  const defaultsQuery = useQuery({
    queryKey: ['scope-default-role-profiles', projectId, phaseIdForDefaults],
    enabled: scopeRoleDrifted && Boolean(projectId || phaseIdForDefaults),
    staleTime: 30_000,
    queryFn: async () => ({
      phase: phaseIdForDefaults ? await readScopeDefaults('phases', phaseIdForDefaults) : null,
      project: projectId ? await readScopeDefaults('projects', projectId) : null,
    }),
  });
  const scopeDefaultFor = (role: ProfileRole): { profile: StoredRoleProfile; source: 'Phase' | 'Project' } | null => {
    if (role === 'implementer' || !defaultsQuery.data) return null;
    for (const [source, scope] of [['Phase', defaultsQuery.data.phase], ['Project', defaultsQuery.data.project]] as const) {
      const profile = scope?.profiles?.[role];
      if (!profile || isEmptyStored(profile)) continue;
      if (isBlockingDrift(scope?.needsAdjustment?.[role])) return null;
      return { profile, source };
    }
    return null;
  };
  const profileFor = (role: ProfileRole): StoredRoleProfile | undefined =>
    role === 'implementer' ? implementerStored(task, stored.implementer) : stored[role];

  const administers =
    Boolean(scopes?.includes('root'))
    || ['admin', 'operator', 'orchestrator'].includes(String(me?.role || '').toLowerCase());
  const shepherdView = Boolean(me && task.shepherdPrincipalId && me.id === task.shepherdPrincipalId && !administers);
  const verifierEditHidden = (() => {
    if (administers) return false;
    if (!me) return true;
    const same = (id: string | null | undefined) =>
      Boolean(id) && String(id).toLowerCase() === me.id.toLowerCase();
    const accountOwnerId =
      (task as Task & { accountOwnerPrincipalId?: string | null }).accountOwnerPrincipalId
      ?? task.accountOwner?.principalId
      ?? (task.accountOwner as { id?: string } | undefined)?.id
      ?? null;
    if (same(accountOwnerId) || same(task.verifierPrincipalId)) return false;
    return same(task.assigneePrincipalId ?? task.ownerPrincipalId) || same(task.intendedAssigneePrincipalId);
  })();

  const principalsForResolution = useMemo(
    () =>
      (unified?.principals || []).map((p) => ({
        id: p.id,
        kind: p.kind,
        handle: p.handle || p.id.slice(0, 8),
        displayName: p.displayName ?? null,
        status: p.status,
        parentPrincipalId: p.parentPrincipalId ?? null,
      })),
    [unified?.principals],
  );

  const roleHolderState = (role: ProfileRole, storedProfile: StoredRoleProfile | undefined) => {
    if (role === 'verifier' && task.verificationNone === true) {
      return {
        executorKind: 'none' as RoleExecutorKind,
        rolePrincipalId: null as string | null,
        matchedConnector: undefined as ConnectorSummary | undefined,
      };
    }
    const rawPrincipalId =
      role === 'implementer'
        ? (task.ownerPrincipalId ?? task.assigneePrincipalId ?? task.intendedAssigneePrincipalId ?? null)
        : role === 'shepherd'
          ? (task.shepherdPrincipalId ?? null)
          : (task.verifierPrincipalId ?? null);

    if (rawPrincipalId) {
      const resolution = resolveExecutorSelection(rawPrincipalId, principalsForResolution, connectors);
      if (resolution.kind === 'connector') {
        return {
          executorKind: 'connector' as RoleExecutorKind,
          rolePrincipalId: rawPrincipalId,
          matchedConnector:
            resolution.connector
            ?? (storedProfile?.serviceId ? connectors.find(c => c.id === storedProfile.serviceId) : undefined),
        };
      }
      if (resolution.kind === 'human' || resolution.kind === 'group') {
        return {
          executorKind: resolution.kind,
          rolePrincipalId: rawPrincipalId,
          matchedConnector: undefined,
        };
      }
    }

    if (storedProfile?.serviceId) {
      const conn = connectors.find(c => c.id === storedProfile.serviceId);
      return {
        executorKind: 'connector' as RoleExecutorKind,
        rolePrincipalId: rawPrincipalId ?? conn?.principalId ?? null,
        matchedConnector: conn,
      };
    }

    return {
      executorKind: (rawPrincipalId ? 'other' : 'none') as RoleExecutorKind,
      rolePrincipalId: rawPrincipalId,
      matchedConnector: undefined,
    };
  };

  const canEditPermission = (role: ProfileRole, editable: boolean): boolean => {
    if (!me) return false;
    const entry = task.rolePermissions?.[role];
    if (entry?.mode === 'warrant' && !entry.warrant) return false;
    if (role === 'verifier') {
      return !verifierEditHidden && me.kind !== 'agent';
    }
    return editable && !shepherdView;
  };

  const activeRoles = singleRole ? [singleRole] : PROFILE_ROLES;
  const needsRoleWarrants = Boolean(me) && activeRoles.some((r) => {
    const ed = (!shepherdView || r === 'implementer') && !(r === 'verifier' && verifierEditHidden);
    const { executorKind } = roleHolderState(r, profileFor(r));
    return executorKind === 'connector'
      && canEditPermission(r, ed)
      && (task.rolePermissions?.[r]?.mode === 'warrant' || Boolean(warrantPickOpen[r]));
  });

  useEffect(() => {
    if (!task.id || !needsRoleWarrants) return;
    let active = true;
    (async () => {
      try {
        const res = await authenticatedFetch(`${API_BASE_URL}/tasks/${encodeURIComponent(task.id)}/role-warrants`);
        if (!res.ok) return;
        const data = await res.json().catch(() => null);
        if (active && data && data.warrants && typeof data.warrants === 'object') {
          setRoleWarrants(data.warrants as Partial<Record<ProfileRole, RoleWarrantOption[]>>);
        }
      } catch {
        // Tolerate unmocked endpoints in unit test harnesses cleanly.
      }
    })();
    return () => { active = false; };
  }, [
    task.id,
    needsRoleWarrants,
    task.phaseId,
    task.executionProfile?.serviceId,
    task.shepherdPrincipalId,
    task.verifierPrincipalId,
    task.rolePermissions,
  ]);

  const saveRoleWarrant = async (role: ProfileRole, warrantId: string | null) => {
    setSaving(true);
    setRefusal(null);
    try {
      const response = await authenticatedFetch(`${API_BASE_URL}/tasks/${encodeURIComponent(task.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          roleProfiles: {
            [role]: { warrantId },
          },
        }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || data.success === false) {
        setRefusal({
          role,
          text: refusalText(data, `The ${PROFILE_ROLE_LABEL[role]} Warrant selection was not saved.`),
        });
        return;
      }
      const writeNotice = formatExecutionWriteNotice(data);
      setPendingNotice(writeNotice ? { role, text: writeNotice } : null);
      if (warrantId === null) {
        setWarrantPickOpen(prev => ({ ...prev, [role]: false }));
      }
      await queryClient.invalidateQueries({ queryKey: ['task-detail'] });
    } catch {
      setRefusal({
        role,
        text: `The ${PROFILE_ROLE_LABEL[role]} Warrant selection could not be saved.`,
      });
    } finally {
      setSaving(false);
    }
  };

  const begin = (role: ProfileRole) => {
    const currentStored = profileFor(role);
    const nextDraft = draftFromStored(currentStored);
    const { executorKind, matchedConnector } = roleHolderState(role, currentStored);
    if (executorKind !== 'connector') {
      nextDraft.execution = null;
      nextDraft.unitRef = '';
    } else if (matchedConnector) {
      if (matchedConnector.currentDescriptorVersion === null) {
        nextDraft.execution = null;
        nextDraft.unitRef = '';
      } else if (nextDraft.execution?.serviceId !== matchedConnector.id) {
        nextDraft.execution = {
          serviceId: matchedConnector.id,
          descriptorVersion: matchedConnector.currentDescriptorVersion ?? undefined,
          options: nextDraft.execution?.options ?? {},
        };
      }
    }
    setDraft(nextDraft);
    setRefusal(null);
    setEditing(role);
    onEditingChange?.(true);
  };

  const end = () => {
    setEditing(null);
    onEditingChange?.(false);
  };

  const save = async (role: ProfileRole) => {
    const currentImplementer = profileFor('implementer');
    if (role === 'implementer' && unified?.onSaveExecution && !shepherdView) {
      const textLocked = Boolean(task.textLock?.locked);
      const fieldsPatch = implementerFieldsPatch(draft, {
        model: currentImplementer?.model,
        thinking: currentImplementer?.effort,
        personalityId: currentImplementer?.personalityId,
      });
      if (textLocked) delete (fieldsPatch as Record<string, unknown>).personalityId;
      const hasFieldChanges = Object.keys(fieldsPatch).length > 0;
      const execChanged = !executionEqual(draft.execution, task.executionProfile);
      let patch: Partial<Task>;
      if (!draft.execution?.serviceId) {
        if (task.executionProfile?.serviceId || execChanged) {
          patch = {
            executionProfile: null,
            model: draft.model.trim() || null,
            thinking: draft.effort || null,
            ...(textLocked ? {} : { personalityId: draft.personalityId || null }),
          } as unknown as Partial<Task>;
        } else {
          if (!hasFieldChanges) {
            end();
            return;
          }
          patch = fieldsPatch as unknown as Partial<Task>;
        }
      } else if (!hasFieldChanges) {
        patch = { executionProfile: draft.execution } as unknown as Partial<Task>;
      } else if (execChanged) {
        patch = { executionProfile: draft.execution, ...fieldsPatch } as unknown as Partial<Task>;
      } else {
        patch = fieldsPatch as unknown as Partial<Task>;
      }
      unified.onSaveExecution(patch);
      end();
      return;
    }

    const body =
      role === 'implementer' && shepherdView
        ? implementerFieldsPatch(draft, {
            model: task.model,
            thinking: task.thinking,
            personalityId: task.personalityId,
          })
        : { roleProfiles: { [role]: roleProfileBody(draft, { connector: true }) } };
    if (Object.keys(body).length === 0) {
      end();
      return;
    }
    setSaving(true);
    setRefusal(null);
    try {
      const response = await authenticatedFetch(`${API_BASE_URL}/tasks/${encodeURIComponent(task.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || data.success === false) {
        setRefusal({
          role,
          text: refusalText(data, `The ${PROFILE_ROLE_LABEL[role]} execution profile was not saved.`),
        });
        return;
      }
      const writeNotice = formatExecutionWriteNotice(data);
      if (data.pendingApproval) {
        setPendingNotice({
          role,
          text: `Approval requested (${data.pendingApproval.approvalId}) to use this Connector for ${PROFILE_ROLE_LABEL[role]}; current assignment left unchanged until its owner approves.${writeNotice ? ` ${writeNotice}` : ''}`,
        });
      } else if (writeNotice) {
        setPendingNotice({ role, text: writeNotice });
      } else {
        setPendingNotice(null);
      }
      await queryClient.invalidateQueries({ queryKey: ['task-detail'] });
      end();
    } catch {
      setRefusal({
        role,
        text: `The ${PROFILE_ROLE_LABEL[role]} execution profile could not be sent.`,
      });
    } finally {
      setSaving(false);
    }
  };

  const clearRoleProfile = async (role: ProfileRole) => {
    if (role === 'implementer' && unified?.onSaveExecution && !shepherdView) {
      unified.onSaveExecution({ executionProfile: null, model: null, thinking: null, personalityId: null } as unknown as Partial<Task>);
      end();
      return;
    }
    setSaving(true);
    setRefusal(null);
    try {
      const response = await authenticatedFetch(`${API_BASE_URL}/tasks/${encodeURIComponent(task.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          roleProfiles: {
            [role]: roleProfileBody(EMPTY_ROLE_PROFILE_DRAFT, { connector: true }),
          },
        }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || data.success === false) {
        setRefusal({
          role,
          text: refusalText(data, `The ${PROFILE_ROLE_LABEL[role]} execution profile was not cleared.`),
        });
        return;
      }
      await queryClient.invalidateQueries({ queryKey: ['task-detail'] });
      end();
    } catch {
      setRefusal({
        role,
        text: `The ${PROFILE_ROLE_LABEL[role]} execution profile could not be cleared.`,
      });
    } finally {
      setSaving(false);
    }
  };

  const clearableDriftItem = (item: RoleNeedsAdjustmentItem): boolean =>
    item.address.startsWith('model=') || item.address.startsWith('effort=');

  const clearDriftedChoice = async (role: ProfileRole, item: RoleNeedsAdjustmentItem) => {
    const field: 'model' | 'effort' = item.address.startsWith('model=') ? 'model' : 'effort';
    if (role === 'implementer') {
      const patch = field === 'model' ? { model: null } : { thinking: null };
      if (unified?.onSaveExecution && !shepherdView) {
        unified.onSaveExecution(patch as unknown as Partial<Task>);
        return;
      }
    }
    const body = role === 'implementer'
      ? (field === 'model' ? { model: null } : { thinking: null })
      : { roleProfiles: { [role]: roleProfileBody({ ...draftFromStored(stored[role]), [field]: '' }, { connector: true }) } };
    await patchRole(role, body, `The withdrawn ${field} was not cleared.`, `The withdrawn ${field} could not be cleared.`);
  };

  const applyScopeDefault = async (role: ProfileRole, profile: StoredRoleProfile, source: 'Phase' | 'Project') => {
    const body = { roleProfiles: { [role]: roleProfileBody(draftFromStored(profile), { connector: true }) } };
    await patchRole(role, body, `The ${source} default was not applied.`, `The ${source} default could not be applied.`);
  };

  const patchRole = async (role: ProfileRole, body: Record<string, unknown>, refused: string, failed: string) => {
    setSaving(true);
    setRefusal(null);
    try {
      const response = await authenticatedFetch(`${API_BASE_URL}/tasks/${encodeURIComponent(task.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || data.success === false) {
        setRefusal({ role, text: refusalText(data, refused) });
        return;
      }
      const writeNotice = formatExecutionWriteNotice(data);
      setPendingNotice(writeNotice ? { role, text: writeNotice } : null);
      await queryClient.invalidateQueries({ queryKey: ['task-detail'] });
    } catch {
      setRefusal({ role, text: failed });
    } finally {
      setSaving(false);
    }
  };

  const renderRoleCard = (role: ProfileRole, { standalone = false }: { standalone?: boolean } = {}): ReactNode => {
    const label = PROFILE_ROLE_LABEL[role];
    const headingId = `task-detail-role-profile-${role}`;
    const editable = (!shepherdView || role === 'implementer') && !(role === 'verifier' && verifierEditHidden);
    const storedProfile = profileFor(role);
    const { executorKind, rolePrincipalId, matchedConnector } = roleHolderState(role, storedProfile);
    const isConnector = executorKind === 'connector';
    const personHeld = executorKind === 'human';
    const identitySlot =
      role === 'implementer'
        ? unified?.assigneeIdentity
        : role === 'shepherd'
          ? unified?.shepherdIdentity
          : unified?.verifierIdentity;

    const roleDrift = task.needsAdjustment?.[role];
    const driftFields = driftFieldsOf(roleDrift);
    const blockingDrift = isBlockingDrift(roleDrift);
    const driftControlsDisabled = editing !== null || saving || Boolean(unified?.externalEditing);
    const fieldNote = (field: DriftField): ReactNode => (driftFields.has(field) ? (
      <RoleNeedsAdjustmentFieldNote
        roleLabel={label}
        drift={roleDrift}
        field={field}
        disabled={driftControlsDisabled}
        onClearItem={editable ? (item) => { void clearDriftedChoice(role, item); } : undefined}
        canClear={clearableDriftItem}
      />
    ) : null);
    const scopeDefault = editable && blockingDrift ? scopeDefaultFor(role) : null;

    const invalidRoleList = task.invalidRoles || [];
    const showTileInvalid = standalone && Boolean(task.selectionInvalid)
      && (invalidRoleList.includes(role) || (invalidRoleList.length === 0 && role === 'implementer'));
    const showTileShepherdHint = standalone && shepherdView && role === 'implementer';

    const hasStoredExecution = Boolean(storedProfile && !isEmptyStored(storedProfile));
    const showExecutionSection =
      isConnector
      || editing === role
      || Boolean(roleDrift)
      || (role === 'implementer' && Boolean(task.invokerStale || task.legacyExecutionProfile));
    const connectorSupportsEdit =
      isConnector && (!matchedConnector || matchedConnector.currentDescriptorVersion !== null);

    return (
      <section
        key={role}
        className={standalone ? 'task-detail-rail-group task-role-tile' : 'task-role-profile task-role-card'}
        aria-label={`${label} role`}
      >
        <div className="task-role-card-header">
          {standalone ? <h3 id={headingId}>{label}</h3> : <h4 id={headingId}>{label}</h4>}
          <p className="task-role-card-hint">{ROLE_HINTS[role]}</p>
        </div>
        {showTileInvalid ? (
          <p className="task-detail-inline-error" role="alert">
            Connector selection is no longer valid for {(task.invalidRoles || []).join(', ')}. Claim, mint, and wake are blocked until reassigned or approved.
          </p>
        ) : null}
        {showTileShepherdHint ? (
          <p className="task-detail-hint">
            As this Task&apos;s Shepherd you may change the Worker&apos;s model and effort freely if you are a person;
            a Shepherd&apos;s Agent may only raise the effort. The Verifier&apos;s and your own profile, and every
            Connector, are set by the Task&apos;s owner or an administrator.
          </p>
        ) : null}
        {identitySlot ? (
          <div className="task-role-part task-role-identity" data-role-part="who">
            <span className="task-role-part-label">Who executes</span>
            {identitySlot}
          </div>
        ) : null}

        {showExecutionSection ? (
          <div
            className={[
              'task-role-part',
              'task-role-execution',
              personHeld ? 'task-role-execution--held' : '',
            ].filter(Boolean).join(' ')}
            data-role-part="execution"
          >
            <span className="task-role-part-label">Execution</span>
            {role === 'implementer' && task.invokerStale ? (
              <p className="task-detail-inline-error" role="alert">
                Execution profile changed since armed — arm again
              </p>
            ) : null}
            {editing === role ? (
              <div className="task-detail-rail-editor">
                <RoleNeedsAdjustmentNotice
                  roleLabel={label}
                  drift={task.needsAdjustment?.[role]}
                  armed={task.autoStart === true}
                />
                <RoleProfileEditor
                  role={role}
                  idPrefix={`task-detail-role-${role}`}
                  value={draft}
                  onChange={setDraft}
                  personalities={personalities}
                  showConnector
                  hideServiceSelect
                  fields={shepherdView ? 'escalation' : 'all'}
                  disabled={saving}
                  personalityDisabled={role === 'implementer' && Boolean(task.textLock?.locked)}
                  personHeld={personHeld}
                />
                {refusal?.role === role ? (
                  <p ref={refusalRef} tabIndex={-1} className="task-detail-inline-error" role="alert">
                    {refusal.text}
                  </p>
                ) : null}
                <div className="task-detail-editor-actions">
                  <Button
                    variant="secondary"
                    size="compact"
                    disabled={saving}
                    onClick={() => {
                      void save(role);
                    }}
                  >
                    {saving ? 'Saving…' : `Save ${label} execution`}
                  </Button>
                  <Button variant="secondary" size="compact" disabled={saving} onClick={end}>
                    {`Cancel ${label} execution`}
                  </Button>
                </div>
              </div>
            ) : (
              <>
                <RoleProfileSummary
                  profile={storedProfile}
                  personalities={personalities}
                  personHeld={personHeld}
                  automationMarked={Boolean(task.roleNamings?.[role]?.automationMarked)}
                  automationLabel={task.roleNamings?.[role]?.automationLabel ?? null}
                  fieldNote={fieldNote}
                />
                <RoleNeedsAdjustmentNotice
                  roleLabel={label}
                  drift={roleDrift}
                  armed={task.autoStart === true}
                  fieldNotes
                  disabled={driftControlsDisabled}
                  onUseDefault={scopeDefault ? () => { void applyScopeDefault(role, scopeDefault.profile, scopeDefault.source); } : undefined}
                  useDefaultLabel={scopeDefault ? `Use the ${scopeDefault.source} default` : undefined}
                />
                {task.roleNamings?.[role] ? (
                  <p className="task-detail-hint">
                    Named by {task.roleNamings[role]?.namedByHandle || task.roleNamings[role]?.namedByPrincipalId || 'owner'} ({task.roleNamings[role]?.basis}
                    {task.roleNamings[role]?.revertedAt ? ', reverted' : ''}).
                    {task.roleNamings[role]?.automationMarked && !storedProfile?.serviceId ? (
                      <> <span className="connector-tree-badge">{task.roleNamings[role]?.automationLabel || 'Automation Connector'}</span></>
                    ) : null}
                  </p>
                ) : null}
                {pendingNotice?.role === role ? (
                  <p className="task-detail-hint" role="status">{pendingNotice.text}</p>
                ) : null}
                {task.pendingApprovals?.filter(pa => pa.role === role).map(pa => (
                  <p key={pa.approvalId} className="task-detail-hint">
                    Pending owner approval ({pa.approvalId}) for {pa.serviceName || pa.serviceId || 'Connector'}.
                  </p>
                ))}
                {task.wouldBeRefusedHints?.filter(h => h.role === role).map(h => (
                  <p key={`${h.role}-${h.serviceId}`} className="task-detail-inline-error" role="note">
                    {h.reason} {h.amendment1Note}
                  </p>
                ))}
                {refusal?.role === role ? (
                  <p ref={refusalRef} tabIndex={-1} className="task-detail-inline-error" role="alert">
                    {refusal.text}
                  </p>
                ) : null}
                {editable && (connectorSupportsEdit || blockingDrift || hasStoredExecution) ? (
                  <div className="task-detail-editor-actions">
                    {connectorSupportsEdit || blockingDrift ? (
                      <Button
                        variant="secondary"
                        size="compact"
                        disabled={editing !== null || saving || Boolean(unified?.externalEditing)}
                        onClick={() => begin(role)}
                      >
                        {blockingDrift ? `Adjust ${label} execution` : `Edit ${label} execution`}
                      </Button>
                    ) : null}
                    {hasStoredExecution && !(role === 'implementer' && shepherdView) ? (
                      <Button
                        variant="secondary"
                        size="compact"
                        disabled={editing !== null || saving || Boolean(unified?.externalEditing)}
                        onClick={() => {
                          void clearRoleProfile(role);
                        }}
                      >
                        {`Clear ${label} execution`}
                      </Button>
                    ) : null}
                  </div>
                ) : null}
              </>
            )}
          </div>
        ) : (
          <>
            {pendingNotice?.role === role ? (
              <p className="task-detail-hint" role="status">{pendingNotice.text}</p>
            ) : null}
            {refusal?.role === role ? (
              <p ref={refusalRef} tabIndex={-1} className="task-detail-inline-error" role="alert">
                {refusal.text}
              </p>
            ) : null}
          </>
        )}

        <TaskRolePermissionSlot
          task={task}
          role={role}
          executorKind={executorKind}
          matchedConnector={matchedConnector}
          rolePrincipalId={rolePrincipalId}
          allowPick={canEditPermission(role, editable)}
          pickOpen={Boolean(warrantPickOpen[role])}
          onPickOpenChange={(open) => setWarrantPickOpen(prev => ({ ...prev, [role]: open }))}
          fallbackWarrants={roleWarrants[role] ?? []}
          onSaveWarrant={(warrantId) => { void saveRoleWarrant(role, warrantId); }}
          saving={saving}
          extraNode={role === 'implementer' ? unified?.assigneePermission : undefined}
        />
      </section>
    );
  };

  return {
    shepherdView,
    renderRoleCard,
    renderRoleTile: (role: ProfileRole) => renderRoleCard(role, { standalone: true }),
  };
}

export function TaskRoleProfilesSection(props: TaskRoleProfilesSectionProps) {
  const { task, role } = props;
  const { shepherdView, renderRoleCard, renderRoleTile } = useTaskRoleProfiles(props);

  if (role) {
    return <>{renderRoleTile(role)}</>;
  }

  return (
    <section
      className="task-detail-rail-group task-role-profiles"
      aria-labelledby="task-detail-role-execution-heading"
    >
      <h3 id="task-detail-role-execution-heading">Execution &amp; Roles</h3>
      {task.selectionInvalid ? (
        <p className="task-detail-inline-error" role="alert">
          Connector selection is no longer valid for {(task.invalidRoles || []).join(', ')}. Claim, mint, and wake are blocked until reassigned or approved.
        </p>
      ) : null}
      {shepherdView ? (
        <p className="task-detail-hint">
          As this Task&apos;s Shepherd you may change the Worker&apos;s model and effort freely if you are a person;
          a Shepherd&apos;s Agent may only raise the effort. The Verifier&apos;s and your own profile, and every
          Connector, are set by the Task&apos;s owner or an administrator.
        </p>
      ) : null}
      <div className="task-role-profiles-grid">
        {PROFILE_ROLES.map(role => renderRoleCard(role))}
      </div>
    </section>
  );
}
