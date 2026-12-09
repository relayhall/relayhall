/**
 * Card d7d19694 (E1190 S1, TRM v1.4 §2.3 / §6) + Unified Execution & Roles:
 * renders the Task's three roles (Assignee, Shepherd, Verifier) as cohesive
 * role sub-cards combining role assignment, execution Connector/options, and
 * model/effort/personality configuration.
 *
 * Every save goes through the existing Task writers:
 *   - Role identities: `PATCH /tasks/:id/roles` (provided by TaskDetailPage)
 *   - Shepherd / Verifier profiles: `PATCH /tasks/:id` with `{ roleProfiles: { <role>: <whole profile> } }`
 *   - Assignee (implementer):
 *       - Connector changes: `{ executionProfile }` ONLY (never wipes model/thinking/personalityId, V-54 C2)
 *       - Basic release: `{ executionProfile: null, model, thinking, personalityId }`
 *       - Model/effort/personality changes: `{ model, thinking, personalityId }` (`implementerFieldsPatch`)
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { authenticatedFetch } from '../../utils/auth';
import { useMyPrincipal } from '../../hooks/usePrincipals';
import { useConnectors } from '../../hooks/useConnectorOptions';
import type { DirectoryPrincipal } from '../principals/principalDirectory';
import { Button } from '../Button';
import { Select } from '../ui/Select';
import type { RoleNeedsAdjustment, RoleNeedsAdjustmentItem, Task, TaskExecutionProfile } from '../../types/task';
import ExecutionProfileEditor from './ExecutionProfileEditor';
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
  principals?: ReadonlyArray<Pick<DirectoryPrincipal, 'id' | 'kind' | 'status'>>;
  onSaveExecution?: (patch: Partial<Task>) => void;
  externalEditing?: boolean;
}

export interface TaskRoleProfilesSectionProps {
  task: Task;
  personalities: ReadonlyArray<RoleProfilePersonality>;
  onEditingChange?: (editing: boolean) => void;
  unified?: TaskRoleUnifiedProps;
  /** Card e8abb985 OL-2c: the Task's Project id, for "Use the Project default" (§4.4). */
  projectId?: string | null;
  /** E1456 (ad038133): when set, renders that role as its own independent top-level tile. */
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

/** The Task's own fields are the Assignee's model / effort / personality. */
function implementerStored(task: Task, stored: StoredRoleProfile | undefined): StoredRoleProfile {
  return {
    ...(stored ?? {}),
    serviceId: stored?.serviceId ?? task.executionProfile?.serviceId ?? null,
    descriptorVersion: stored?.descriptorVersion ?? task.executionProfile?.descriptorVersion ?? null,
    unitRef: task.executionProfile?.unitRef ?? stored?.unitRef ?? null,
    unitInputs: task.executionProfile?.unitInputs ?? stored?.unitInputs ?? null,
    model: task.model ?? stored?.model ?? null,
    effort: task.thinking ?? stored?.effort ?? null,
    personalityId: task.personalityId ?? stored?.personalityId ?? null,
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
  const [assigneeExecutionDraft, setAssigneeExecutionDraft] = useState<TaskExecutionProfile | null>(
    task.executionProfile ?? null,
  );
  type RoleWarrantOption = { id: string; name: string; status: string; expiresAt: string | null };
  const [saving, setSaving] = useState(false);
  const [refusal, setRefusal] = useState<{ role: ProfileRole; text: string } | null>(null);
  const [pendingNotice, setPendingNotice] = useState<{ role: ProfileRole; text: string } | null>(null);
  const [roleWarrants, setRoleWarrants] = useState<Partial<Record<ProfileRole, RoleWarrantOption[]>>>({});
  const [warrantPickOpen, setWarrantPickOpen] = useState<Partial<Record<ProfileRole, boolean>>>({});
  // V-54 (b): a refusal takes focus, so keyboard and screen-reader users land on it.
  const refusalRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (refusal) refusalRef.current?.focus();
  }, [refusal]);

  const stored = storedRoleProfiles(task.roleProfiles);

  // Card e8abb985 OL-2c (design §4.4): "Use the Project default" where a default
  // exists. Read only when a Shepherd or Verifier role needs adjustment; the
  // Phase's own default wins over its Project's, and a default that itself
  // needs adjustment is not offered.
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

  // A convenience view only (see the header): the server decides.
  const administers =
    Boolean(scopes?.includes('root'))
    || ['admin', 'operator', 'orchestrator'].includes(String(me?.role || '').toLowerCase());
  const shepherdView = Boolean(me && task.shepherdPrincipalId && me.id === task.shepherdPrincipalId && !administers);
  // Verifier V-54 C3 (revised): the server's guard on the Verifier profile
  // covers Agents only, so until the owner rules on non-Agent role holders a
  // person whose ONLY standing here is Assignee is not offered the Verifier
  // editor. Owners, administrators and everyone else keep it; the server still decides.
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

  const principalConnectorState = (principalId: string | null | undefined, disabledByNone = false) => {
    if (disabledByNone || principalId === null) {
      return { knownNonConnector: true, isKnownConnector: false, matchedConnector: undefined };
    }
    if (!principalId || !unified?.principals) {
      return { knownNonConnector: false, isKnownConnector: false, matchedConnector: undefined };
    }
    const principal = unified.principals.find(p => p.id === principalId);
    if (!principal) {
      return { knownNonConnector: false, isKnownConnector: false, matchedConnector: undefined };
    }
    if (principal.kind !== 'service') {
      return { knownNonConnector: true, isKnownConnector: false, matchedConnector: undefined };
    }
    const matched = connectors.find(c => c.principalId === principal.id);
    return { knownNonConnector: false, isKnownConnector: true, matchedConnector: matched };
  };

  const verifierConnState = principalConnectorState(
    task.verifierPrincipalId ?? null,
    task.verificationNone === true,
  );
  const shepherdConnState = principalConnectorState(task.shepherdPrincipalId ?? null, false);

  type RoleHolderKind = 'anyone' | 'person' | 'connector' | 'agent' | 'unassigned' | 'none' | 'unknown';
  const holderKindFor = (role: ProfileRole, storedProfile: StoredRoleProfile | undefined): RoleHolderKind => {
    if (role === 'implementer') {
      if (task.executionProfile?.serviceId || storedProfile?.serviceId) return 'connector';
      const holderId = task.assigneePrincipalId ?? task.ownerPrincipalId ?? task.intendedAssigneePrincipalId ?? null;
      if (!holderId) return 'anyone';
      const principal = unified?.principals?.find(p => p.id === holderId);
      if (principal?.kind === 'service') return 'connector';
      if (principal?.kind === 'agent') return 'agent';
      if (principal?.kind === 'human') return 'person';
      return 'unknown';
    }
    if (role === 'verifier' && task.verificationNone === true) return 'none';
    const rolePrincipalId = role === 'shepherd' ? task.shepherdPrincipalId : task.verifierPrincipalId;
    if (!rolePrincipalId) return storedProfile?.serviceId ? 'connector' : 'unassigned';
    const principal = unified?.principals?.find(p => p.id === rolePrincipalId);
    if (principal?.kind === 'service') return 'connector';
    if (principal?.kind === 'agent') return 'agent';
    if (principal?.kind === 'human') return 'person';
    return storedProfile?.serviceId ? 'connector' : 'unknown';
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
    return holderKindFor(r, profileFor(r)) === 'connector'
      && canEditPermission(r, ed)
      && (task.rolePermissions?.[r]?.mode === 'warrant' || Boolean(warrantPickOpen[r]));
  });

  useEffect(() => {
    if (!task.id || !needsRoleWarrants) {
      return;
    }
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



  const renderPermissionDetail = (role: ProfileRole, editable: boolean) => {
    const label = PROFILE_ROLE_LABEL[role];
    const entry = task.rolePermissions?.[role];
    const isWarrantMode = entry?.mode === 'warrant';
    const concealedNamed = isWarrantMode && !entry?.warrant;
    const warrantStatus = entry?.warrant?.status ?? 'active';
    const inactiveWarrant = isWarrantMode && Boolean(entry?.warrant) && warrantStatus !== 'active';
    const stateLabel = isWarrantMode
      ? concealedNamed
        ? 'Named Warrant'
        : inactiveWarrant
          ? `Named Warrant: ${entry?.warrant?.name || entry?.warrant?.id} (${warrantStatus} — minting blocked; switch to Auto or pick an active Warrant)`
          : `Named Warrant: ${entry?.warrant?.name || entry?.warrant?.id}`
      : entry?.state
        ? entry.warrant?.name
          ? `${entry.state}: ${entry.warrant.name}`
          : entry.state
        : 'Default execution permission';

    const allowPick = canEditPermission(role, editable);
    const eligible = roleWarrants[role] ?? [];
    const currentWarrantId = entry?.warrant?.id ?? '';
    const selectMode = isWarrantMode || Boolean(warrantPickOpen[role]);
    const hasUnavailableNamed = Boolean(
      entry?.warrant?.id && !eligible.some(w => w.id === entry.warrant?.id),
    );
    const options: RoleWarrantOption[] = [
      ...(hasUnavailableNamed && entry?.warrant
        ? [{
            id: entry.warrant.id,
            name: `${entry.warrant.name || entry.warrant.id} (${entry.warrant.status ?? 'unavailable'})`,
            status: entry.warrant.status ?? 'unavailable',
            expiresAt: entry.warrant.expiresAt ?? null,
          }]
        : []),
      ...eligible,
    ];

    return (
      <div className="task-role-part task-role-permission" data-role-part="permission">
        <span className="task-role-part-label">Permission</span>
        <div className="task-role-permission-row">
          {!allowPick ? (
            <span className="task-role-permission-badge">{isWarrantMode ? 'Warrant' : 'Auto'}</span>
          ) : null}
          <span className="task-role-permission-state">{stateLabel}</span>
        </div>
        {allowPick ? (
          <fieldset className="task-role-permission-controls">
            <legend className="sr-only">{label} permission mode</legend>
            <div className="task-role-permission-radios">
              <label className="task-role-permission-radio">
                <input
                  type="radio"
                  name={`task-role-perm-mode-${role}`}
                  value="auto"
                  checked={!selectMode}
                  disabled={saving}
                  onChange={() => {
                    if (isWarrantMode) {
                      void saveRoleWarrant(role, null);
                    } else {
                      setWarrantPickOpen(prev => ({ ...prev, [role]: false }));
                    }
                  }}
                />
                <span>Auto</span>
              </label>
              <label className="task-role-permission-radio">
                <input
                  type="radio"
                  name={`task-role-perm-mode-${role}`}
                  value="warrant"
                  checked={selectMode}
                  disabled={saving}
                  onChange={() => {
                    setWarrantPickOpen(prev => ({ ...prev, [role]: true }));
                  }}
                />
                <span>Warrant</span>
              </label>
            </div>
            {selectMode ? (
              options.length > 0 ? (
                <Select
                  id={`task-detail-role-${role}-warrant`}
                  aria-label={`${label} warrant`}
                  value={currentWarrantId}
                  disabled={saving}
                  onChange={(e) => {
                    const nextId = e.target.value;
                    if (nextId) void saveRoleWarrant(role, nextId);
                  }}
                >
                  <option value="">Select a Warrant…</option>
                  {options.map(w => (
                    <option key={w.id} value={w.id}>{w.name || w.id}</option>
                  ))}
                </Select>
              ) : (
                <p className="task-detail-hint">
                  No eligible Warrant covers this Task for {label}.
                </p>
              )
            ) : null}
          </fieldset>
        ) : null}
        {role === 'implementer' ? unified?.assigneePermission : null}
      </div>
    );
  };

  const begin = (role: ProfileRole) => {
    const currentStored = profileFor(role);
    const nextDraft = draftFromStored(currentStored);
    if (role === 'implementer') {
      setAssigneeExecutionDraft(task.executionProfile ?? null);
    } else {
      const connState = role === 'verifier' ? verifierConnState : shepherdConnState;
      if (unified?.principals && connState.knownNonConnector) {
        nextDraft.execution = null;
        nextDraft.unitRef = '';
      } else if (connState.isKnownConnector && connState.matchedConnector) {
        if (connState.matchedConnector.currentDescriptorVersion === null) {
          nextDraft.execution = null;
          nextDraft.unitRef = '';
        } else if (nextDraft.execution?.serviceId !== connState.matchedConnector.id) {
          nextDraft.execution = { serviceId: connState.matchedConnector.id, options: {} };
          nextDraft.unitRef = '';
        }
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
    if (role === 'implementer' && unified?.onSaveExecution && !shepherdView) {
      const textLocked = Boolean(task.textLock?.locked);
      const fieldsPatch = implementerFieldsPatch(draft, {
        model: task.model,
        thinking: task.thinking,
        personalityId: task.personalityId,
      });
      if (textLocked) delete (fieldsPatch as Record<string, unknown>).personalityId;
      const hasFieldChanges = Object.keys(fieldsPatch).length > 0;
      const execChanged = !executionEqual(assigneeExecutionDraft, task.executionProfile);
      let patch: Partial<Task>;
      if (!assigneeExecutionDraft?.serviceId) {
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
        // V-54 C2: Connector-only save sends ONLY executionProfile so Assignee model/thinking/personality stay intact.
        patch = { executionProfile: assigneeExecutionDraft } as unknown as Partial<Task>;
      } else if (execChanged) {
        patch = { executionProfile: assigneeExecutionDraft, ...fieldsPatch } as unknown as Partial<Task>;
      } else {
        patch = fieldsPatch as unknown as Partial<Task>;
      }
      unified.onSaveExecution(patch);
      end();
      return;
    }

    const body =
      role === 'implementer'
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

  const clearRoleProfile = async (role: 'shepherd' | 'verifier') => {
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

  // Card e8abb985 OL-2b (design v0.2 §4.4): "Clear" is offered for a drifted
  // model or effort; every other choice is adjusted in the role's editor.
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

  // OL-2c: "Use the Project default" copies the default profile onto the role through the same writer.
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

  const personalityLabel = (() => {
    if (typeof task.personality === 'string' && task.personality) return task.personality;
    const pObj = task.personality as { name?: string } | undefined;
    if (pObj?.name) return pObj.name;
    if (task.personalityId) {
      return personalities.find(p => p.id === task.personalityId)?.name ?? task.personalityId;
    }
    return 'Not set';
  })();

  const assigneeConnectorLabel = (() => {
    const sid = task.executionProfile?.serviceId;
    if (!sid) return 'Basic (no Connector)';
    return connectors.find(c => c.id === sid)?.name ?? sid;
  })();

  const renderRoleCard = (role: ProfileRole, { standalone = false }: { standalone?: boolean } = {}): ReactNode => {
        const label = PROFILE_ROLE_LABEL[role];
        const headingId = `task-detail-role-profile-${role}`;
        const editable = (!shepherdView || role === 'implementer') && !(role === 'verifier' && verifierEditHidden);
        const storedProfile = profileFor(role);
        const holderKind = holderKindFor(role, storedProfile);
        const personHeld = holderKind === 'person';
        const showPermission = holderKind === 'connector';
        const identitySlot =
          role === 'implementer'
            ? unified?.assigneeIdentity
            : role === 'shepherd'
              ? unified?.shepherdIdentity
              : unified?.verifierIdentity;

        const roleConnState = role === 'verifier' ? verifierConnState : shepherdConnState;
        const usesLockedConnector =
          role !== 'implementer'
          && roleConnState.isKnownConnector
          && Boolean(roleConnState.matchedConnector)
          && roleConnState.matchedConnector?.currentDescriptorVersion !== null;
        const hidesConnector =
          role === 'implementer'
          || (Boolean(unified?.principals)
            && (roleConnState.knownNonConnector
              || (roleConnState.isKnownConnector
                && Boolean(roleConnState.matchedConnector)
                && roleConnState.matchedConnector?.currentDescriptorVersion === null)));
        const roleConnectorNote =
          role === 'implementer'
            ? unified?.onSaveExecution
              ? null
              : 'The Assignee’s Connector is the Task’s execution assignment; change it under Execution.'
            : roleConnState.knownNonConnector && unified?.principals
              ? `Assign a Connector as ${label} above to set Connector options.`
              : usesLockedConnector && roleConnState.matchedConnector
                ? `Using Connector: ${roleConnState.matchedConnector.name}`
                : roleConnState.isKnownConnector && roleConnState.matchedConnector?.currentDescriptorVersion === null
                  ? `${roleConnState.matchedConnector.name} has no published capability descriptor options.`
                  : null;

        // OL-2c (design §4.4): the notice sits under the affected field.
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
                As this Task&apos;s Shepherd you may change the Assignee&apos;s model and effort freely if you are a person;
                a Shepherd&apos;s Agent may only raise the effort. The Verifier&apos;s and your own profile, and every
                Connector, are set by the Task&apos;s owner or an administrator.
              </p>
            ) : null}
            {identitySlot ? (
              <div className="task-role-part task-role-identity" data-role-part="who">
                <span className="task-role-part-label">Who</span>
                {identitySlot}
              </div>
            ) : null}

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
                  {role === 'implementer' && unified?.onSaveExecution && !shepherdView ? (
                    <ExecutionProfileEditor
                      idPrefix="task-detail-assignee-execution"
                      serviceLabel="Connector"
                      unitLabel="Assignee unit"
                      role="implementer"
                      value={assigneeExecutionDraft}
                      onChange={setAssigneeExecutionDraft}
                      disabled={saving}
                    />
                  ) : null}
                  <RoleProfileEditor
                    role={role}
                    idPrefix={`task-detail-role-${role}`}
                    value={draft}
                    onChange={setDraft}
                    personalities={personalities}
                    showConnector={!hidesConnector}
                    hideServiceSelect={usesLockedConnector}
                    connectorNote={roleConnectorNote}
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
                  {role === 'implementer' && unified?.onSaveExecution ? (
                    <dl className="role-profile-summary">
                      <div>
                        <dt>Connector</dt>
                        <dd>
                          {assigneeConnectorLabel}
                          {(task.roleNamings?.implementer?.automationMarked || (task.executionProfile?.serviceId && connectors.find(c => c.id === task.executionProfile?.serviceId)?.automationMarked)) ? (
                            <> <span className="connector-tree-badge">{task.roleNamings?.implementer?.automationLabel || 'Automation Connector'}</span></>
                          ) : null}
                          {fieldNote('connector')}
                        </dd>
                      </div>
                      {(unified.executionOptions || []).map(([key, value]) => (
                        <div key={key}>
                          <dt>{key}</dt>
                          <dd>{String(value)}</dd>
                        </div>
                      ))}
                      {storedProfile?.unitRef || driftFields.has('unit') ? (
                        <div>
                          <dt>Unit</dt>
                          <dd>{storedProfile?.unitRef || 'None'}{fieldNote('unit')}</dd>
                        </div>
                      ) : null}
                      {(storedProfile?.unitInputs && Object.keys(storedProfile.unitInputs).length > 0) || driftFields.has('unitInputs') ? (
                        <div>
                          <dt>Unit inputs</dt>
                          <dd>{Object.entries(storedProfile?.unitInputs ?? {}).map(([k, v]) => `${k}: ${String(v)}`).join(', ') || 'None'}{fieldNote('unitInputs')}</dd>
                        </div>
                      ) : null}
                      {personHeld ? (
                        <div className="role-profile-summary-held">
                          <div>
                            <dt>Model</dt>
                            <dd>{task.model || storedProfile?.model || 'Not set'}</dd>
                          </div>
                          <div>
                            <dt>Thinking</dt>
                            <dd>{task.thinking || storedProfile?.effort || 'Not set'}</dd>
                          </div>
                        </div>
                      ) : (
                        <>
                          <div>
                            <dt>Model</dt>
                            <dd>{task.model || storedProfile?.model || 'Not set'}{fieldNote('model')}</dd>
                          </div>
                          <div>
                            <dt>Thinking</dt>
                            <dd>{task.thinking || storedProfile?.effort || 'Not set'}{fieldNote('effort')}</dd>
                          </div>
                        </>
                      )}
                      <div>
                        <dt>Personality</dt>
                        <dd>{personalityLabel}</dd>
                      </div>
                      {personHeld ? (
                        <p className="task-detail-hint task-role-held-note">
                          Kept unused while a Person holds this role (applies if a Connector takes it).
                        </p>
                      ) : null}
                      {task.legacyExecutionProfile ? (
                        <div>
                          <dt>Legacy profile</dt>
                          <dd className="task-detail-read-only">Read-only</dd>
                        </div>
                      ) : null}
                    </dl>
                  ) : (
                    <RoleProfileSummary
                      profile={storedProfile}
                      personalities={personalities}
                      emptyConnectorLabel={role === 'implementer' ? 'Basic (no Connector)' : 'None'}
                      personHeld={personHeld}
                      automationMarked={Boolean(task.roleNamings?.[role]?.automationMarked)}
                      automationLabel={task.roleNamings?.[role]?.automationLabel ?? null}
                      fieldNote={fieldNote}
                    />
                  )}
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
                      {task.roleNamings[role]?.automationMarked && !(role === 'implementer' && unified?.onSaveExecution ? Boolean(task.executionProfile?.serviceId) : Boolean(storedProfile?.serviceId)) ? (
                        <> <span className="connector-tree-badge">{task.roleNamings[role]?.automationLabel || 'Automation Connector'}</span></>
                      ) : null}
                    </p>
                  ) : null}
                  {(pendingNotice?.role === role) ? (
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
                  {editable ? (
                    <div className="task-detail-editor-actions">
                      <Button
                        variant="secondary"
                        size="compact"
                        disabled={editing !== null || saving || Boolean(unified?.externalEditing)}
                        onClick={() => begin(role)}
                      >
                        {/* OL-2c: one button; it opens the editor on the current choices (§4.4). */}
                        {blockingDrift ? `Adjust ${label} execution` : `Edit ${label} execution`}
                      </Button>
                      {role !== 'implementer' && unified?.onSaveExecution && !isEmptyStored(stored[role]) ? (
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
            {showPermission ? renderPermissionDetail(role, editable) : null}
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
          As this Task&apos;s Shepherd you may change the Assignee&apos;s model and effort freely if you are a person;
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
