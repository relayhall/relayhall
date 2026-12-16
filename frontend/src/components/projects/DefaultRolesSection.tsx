/**
 * Unified Default Roles & Execution section for Project Overview and Phase Edit.
 *
 * Renders three identical cards — Default Worker, Default Shepherd, and Default
 * Verifier — each using the unified searchable "Who executes" picker,
 * Connector-only capability fields (hidden for Humans, Groups, or Unassigned),
 * and read-only `Auto` permission display.
 */
import { useEffect, useRef, useState } from 'react';
import { authenticatedFetch } from '../../utils/auth';
import { Button } from '../Button';
import { useConnectors } from '../../hooks/useConnectorOptions';
import { useMyPrincipal } from '../../hooks/usePrincipals';
import { RoleExecutorPicker, resolveExecutorSelection } from '../tasks/RoleExecutorPicker';
import { RolePermissionPicker } from '../tasks/RolePermissionPicker';
import { RoleProfileEditor, type RoleProfilePersonality } from '../tasks/RoleProfileEditor';
import { RoleProfileSummary } from '../tasks/RoleProfileSummary';
import {
  RoleNeedsAdjustmentFieldNote,
  RoleNeedsAdjustmentNotice,
  driftFieldsOf,
  isBlockingDrift,
} from '../tasks/RoleNeedsAdjustmentNotice';
import type { RoleNeedsAdjustment } from '../../types/task';
import '../tasks/RoleProfiles.css';
import {
  DEFAULT_PROFILE_ROLES,
  PROFILE_ROLE_LABEL,
  draftFromStored,
  EMPTY_ROLE_PROFILE_DRAFT,
  isEmptyStored,
  refusalText,
  roleProfileBody,
  type ProfileRole,
  type RoleProfileDraft,
  type StoredRoleProfile,
} from '../tasks/roleProfiles';
import type { DefaultShepherdSaved } from './DefaultShepherdField';
import type { DefaultVerifierCandidate, DefaultVerifierSaved } from './DefaultVerifierField';

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || '/api';

export interface DefaultWorkerSaved {
  revision: string;
  defaultWorkerPrincipalId: string | null;
}

export interface DefaultRolesSectionProps {
  target: 'projects' | 'phases';
  objectId: string;
  projectId: string;
  revision: string;
  /** Shown in empty-option labels and inheritance hint when editing a Phase. */
  projectName?: string;
  workerPrincipalId?: string | null;
  shepherdPrincipalId: string | null | undefined;
  verifierPrincipalId: string | null | undefined;
  /** Optional Project defaults when target === 'phases' so inherited Connector status is resolved. */
  inheritedWorkerPrincipalId?: string | null;
  inheritedShepherdPrincipalId?: string | null;
  inheritedVerifierPrincipalId?: string | null;
  canEdit: boolean;
  onWorkerSaved?: (saved: DefaultWorkerSaved) => void;
  onShepherdSaved: (saved: DefaultShepherdSaved) => void;
  onVerifierSaved: (saved: DefaultVerifierSaved) => void;
  onProfileSaved: (saved: { revision: string }) => void;
  onConflict: () => void;
  onMessage: (message: string) => void;
}

const DEFAULT_ROLE_HINT: Record<ProfileRole, string> = {
  implementer: 'Executes the task work',
  shepherd: 'Guides progress and task handoffs',
  verifier: 'Reviews work before completion',
};

export function DefaultRolesSection({
  target,
  objectId,
  projectId,
  revision,
  projectName,
  workerPrincipalId,
  shepherdPrincipalId,
  verifierPrincipalId,
  inheritedWorkerPrincipalId,
  inheritedShepherdPrincipalId,
  inheritedVerifierPrincipalId,
  canEdit,
  onWorkerSaved,
  onShepherdSaved,
  onVerifierSaved,
  onProfileSaved,
  onConflict,
  onMessage,
}: DefaultRolesSectionProps) {
  const [profiles, setProfiles] = useState<Partial<Record<ProfileRole, StoredRoleProfile | null>>>({});
  const [needsAdjustment, setNeedsAdjustment] = useState<Partial<Record<ProfileRole, RoleNeedsAdjustment>>>({});
  const [personalities, setPersonalities] = useState<RoleProfilePersonality[]>([]);
  const [candidatesByRole, setCandidatesByRole] = useState<Partial<Record<ProfileRole, DefaultVerifierCandidate[]>>>({});
  const [candidatesFailedByRole, setCandidatesFailedByRole] = useState<Partial<Record<ProfileRole, boolean>>>({});
  const { connectors } = useConnectors();
  const { me: viewerPrincipal } = useMyPrincipal();
  const [loadFailed, setLoadFailed] = useState(false);
  const [editing, setEditing] = useState<ProfileRole | null>(null);
  const [draft, setDraft] = useState<RoleProfileDraft>(EMPTY_ROLE_PROFILE_DRAFT);
  const [saving, setSaving] = useState(false);
  const [savingIdentityRole, setSavingIdentityRole] = useState<ProfileRole | null>(null);
  const [refusal, setRefusal] = useState<{ role: ProfileRole; text: string } | null>(null);
  const refusalRef = useRef<HTMLParagraphElement | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const response = await authenticatedFetch(
          `${API_BASE_URL}/${target}/${encodeURIComponent(objectId)}/default-role-profiles`,
        );
        const data = await response.json().catch(() => ({}));
        if (cancelled) return;
        if (response.ok && data.success !== false) {
          setProfiles(
            (data.profiles && typeof data.profiles === 'object' ? data.profiles : {}) as Partial<
              Record<ProfileRole, StoredRoleProfile | null>
            >,
          );
          setNeedsAdjustment(
            (data.needsAdjustment && typeof data.needsAdjustment === 'object' ? data.needsAdjustment : {}) as Partial<
              Record<ProfileRole, RoleNeedsAdjustment>
            >,
          );
          setLoadFailed(false);
        } else {
          setLoadFailed(true);
        }
      } catch {
        if (!cancelled) setLoadFailed(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [target, objectId, revision, workerPrincipalId, shepherdPrincipalId, verifierPrincipalId]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const response = await authenticatedFetch(`${API_BASE_URL}/personalities`);
        const data = await response.json().catch(() => ({}));
        if (!cancelled && response.ok && Array.isArray(data.personalities)) {
          setPersonalities(
            data.personalities.map((item: { id: string; name: string }) => ({
              id: item.id,
              name: item.name,
            })),
          );
        }
      } catch {
        // Optional display labels fall back gracefully if personalities cannot be loaded.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    const endpoints: Record<ProfileRole, string> = {
      implementer: `${API_BASE_URL}/${target}/${encodeURIComponent(objectId)}/default-worker/candidates`,
      shepherd: `${API_BASE_URL}/projects/${encodeURIComponent(projectId)}/default-shepherd/candidates`,
      verifier: `${API_BASE_URL}/projects/${encodeURIComponent(projectId)}/default-verifier/candidates`,
    };
    (async () => {
      await Promise.all(
        DEFAULT_PROFILE_ROLES.map(async (role) => {
          try {
            const response = await authenticatedFetch(endpoints[role]);
            const data = await response.json().catch(() => ({}));
            if (cancelled) return;
            if (response.ok && Array.isArray(data.candidates)) {
              setCandidatesByRole(prev => ({
                ...prev,
                [role]: data.candidates as DefaultVerifierCandidate[],
              }));
              setCandidatesFailedByRole(prev => ({ ...prev, [role]: false }));
            } else {
              setCandidatesFailedByRole(prev => ({ ...prev, [role]: true }));
            }
          } catch {
            if (!cancelled) setCandidatesFailedByRole(prev => ({ ...prev, [role]: true }));
          }
        }),
      );
    })();
    return () => {
      cancelled = true;
    };
  }, [target, objectId, projectId]);

  useEffect(() => {
    setEditing(current => (current === 'implementer' ? null : current));
  }, [workerPrincipalId]);

  useEffect(() => {
    setEditing(current => (current === 'shepherd' ? null : current));
  }, [shepherdPrincipalId]);

  useEffect(() => {
    setEditing(current => (current === 'verifier' ? null : current));
  }, [verifierPrincipalId]);

  useEffect(() => {
    if (refusal) refusalRef.current?.focus();
  }, [refusal]);

  const roleValue = (role: ProfileRole): string | null | undefined => {
    if (role === 'implementer') return workerPrincipalId;
    if (role === 'shepherd') return shepherdPrincipalId;
    return verifierPrincipalId;
  };

  const inheritedValue = (role: ProfileRole): string | null | undefined => {
    if (role === 'implementer') return inheritedWorkerPrincipalId;
    if (role === 'shepherd') return inheritedShepherdPrincipalId;
    return inheritedVerifierPrincipalId;
  };

  const effectivePrincipalFor = (role: ProfileRole): string | null => {
    const own = roleValue(role);
    if (own !== null && own !== undefined) return own;
    return target === 'phases' ? (inheritedValue(role) ?? null) : null;
  };

  const resolveRoleConnectorState = (role: ProfileRole) => {
    const effectivePid = effectivePrincipalFor(role);
    const candidates = candidatesByRole[role] ?? [];
    const resolution = resolveExecutorSelection(effectivePid ?? '', [], connectors, candidates);
    const matchedConnector = resolution.connector;
    const isConnector = resolution.kind === 'connector';
    return {
      effectivePid,
      candidates,
      executorKind: effectivePid ? resolution.kind : ('none' as const),
      isConnector,
      matchedConnector,
    };
  };

  const saveIdentity = async (role: ProfileRole, nextId: string) => {
    const currentStored = roleValue(role) ?? '';
    if (nextId === currentStored) return;
    const label = PROFILE_ROLE_LABEL[role];
    const endpointSegment =
      role === 'implementer' ? 'default-worker' : role === 'shepherd' ? 'default-shepherd' : 'default-verifier';
    setSavingIdentityRole(role);
    setRefusal(null);
    try {
      const response = await authenticatedFetch(
        `${API_BASE_URL}/${target}/${encodeURIComponent(objectId)}/${endpointSegment}`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', 'If-Match': revision },
          body: JSON.stringify({ principalId: nextId === '' ? null : nextId }),
        },
      );
      const data = await response.json().catch(() => ({}));
      const saved = target === 'projects' ? data.project : data.phase;
      if (response.status === 202 && data.pendingApproval) {
        onMessage(`Default ${label} change submitted for approval`);
      } else if (response.ok && data.success && saved) {
        const nextRevision = String(saved.revision);
        if (role === 'implementer') {
          onWorkerSaved?.({
            revision: nextRevision,
            defaultWorkerPrincipalId: saved.defaultWorkerPrincipalId ?? null,
          });
        } else if (role === 'shepherd') {
          onShepherdSaved({
            revision: nextRevision,
            defaultShepherdPrincipalId: saved.defaultShepherdPrincipalId ?? null,
          });
        } else {
          onVerifierSaved({
            revision: nextRevision,
            defaultVerifierPrincipalId: saved.defaultVerifierPrincipalId ?? null,
          });
        }
        onMessage(nextId === '' ? `Default ${label} cleared` : `Default ${label} updated`);
      } else if (data.code === 'REVISION_MISMATCH') {
        onConflict();
      } else {
        setRefusal({
          role,
          text: refusalText(data, `Failed to update the default ${label}`),
        });
      }
    } catch {
      setRefusal({ role, text: `Failed to update the default ${label}` });
    } finally {
      setSavingIdentityRole(null);
    }
  };

  const beginEdit = (role: ProfileRole) => {
    const stored = profiles[role];
    const nextDraft = draftFromStored(stored);
    const { isConnector, matchedConnector } = resolveRoleConnectorState(role);
    if (!isConnector) {
      nextDraft.execution = null;
      nextDraft.unitRef = '';
    } else if (matchedConnector) {
      if (matchedConnector.currentDescriptorVersion === null) {
        nextDraft.execution = null;
        nextDraft.unitRef = '';
      } else if (nextDraft.execution?.serviceId !== matchedConnector.id) {
        nextDraft.execution = { serviceId: matchedConnector.id, options: {} };
        nextDraft.unitRef = '';
      }
    }
    setDraft(nextDraft);
    setRefusal(null);
    setEditing(role);
  };

  const writeProfile = async (role: ProfileRole, body: Record<string, unknown>, cleared: boolean) => {
    setSaving(true);
    setRefusal(null);
    try {
      const response = await authenticatedFetch(
        `${API_BASE_URL}/${target}/${encodeURIComponent(objectId)}/default-role-profiles/${role}`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', 'If-Match': revision },
          body: JSON.stringify(body),
        },
      );
      const data = await response.json().catch(() => ({}));
      if (response.ok && data.success !== false) {
        setProfiles(prev => ({
          ...prev,
          [role]: (data.profile ?? null) as StoredRoleProfile | null,
        }));
        if (typeof data.revision === 'string') onProfileSaved({ revision: data.revision });
        onMessage(`Default ${PROFILE_ROLE_LABEL[role]} execution options ${cleared ? 'cleared' : 'updated'}`);
        setEditing(null);
        return;
      }
      if (data.code === 'REVISION_MISMATCH') onConflict();
      setRefusal({
        role,
        text: refusalText(data, `The default ${PROFILE_ROLE_LABEL[role]} execution options were not saved.`),
      });
    } catch {
      setRefusal({
        role,
        text: `The default ${PROFILE_ROLE_LABEL[role]} execution options could not be sent.`,
      });
    } finally {
      setSaving(false);
    }
  };

  const idStem = `default-roles-${target}-${objectId}`;
  const headingId = `${idStem}-heading`;
  const readOnlyNote = 'Only the Project owner or an administrator can change default roles and execution options';
  const phaseInheritEmptyLabel = `Inherit from Project (${projectName || 'its default'})`;

  return (
    <section className="default-roles-section" aria-labelledby={headingId}>
      <div className="default-roles-header">
        <h3 id={headingId} className="default-roles-title">Default Roles &amp; Execution</h3>
        <p className="default-roles-subtitle">
          New tasks inherit these identities and execution options
          {target === 'phases' && projectName ? `; unset roles inherit from ${projectName}` : ''}.
          {' '}Existing tasks are never changed.
        </p>
      </div>
      {loadFailed ? (
        <p className="default-role-status-note" role="status">
          Default execution options could not be loaded.
        </p>
      ) : null}
      <div className="default-roles-grid">
        {DEFAULT_PROFILE_ROLES.map(role => {
          const label = PROFILE_ROLE_LABEL[role];
          const stored = profiles[role];
          const cardHeadingId = `${idStem}-${role}-heading`;
          const identityFieldId = `${idStem}-${role}-identity`;
          const storedPrincipalId = roleValue(role) ?? '';
          const { candidates, executorKind, isConnector, matchedConnector } = resolveRoleConnectorState(role);
          const candidatesFailed = Boolean(candidatesFailedByRole[role]);
          const storedCandidateKnown = storedPrincipalId === '' || candidates.some(c => c.id === storedPrincipalId);

          const emptyIdentityLabel =
            target === 'phases' ? phaseInheritEmptyLabel : `No default ${label}`;
          const pickerCandidates = [
            ...candidates.map(c => ({ ...c, status: 'active' })),
            ...(!storedCandidateKnown
              ? [{
                  id: storedPrincipalId,
                  kind: 'human',
                  handle: storedPrincipalId.slice(0, 8),
                  displayName: 'Stored default (not currently selectable)',
                  status: 'active',
                  parentPrincipalId: null,
                }]
              : []),
          ];

          const connectorHasCapabilities = Boolean(
            isConnector && (!matchedConnector || matchedConnector.currentDescriptorVersion !== null),
          );
          const hasStoredExecution = Boolean(stored && !isEmptyStored(stored));
          const hasDrift = Boolean(needsAdjustment[role]);
          const showExecutionBlock = isConnector || hasStoredExecution || hasDrift || editing === role;

          return (
            <section key={role} className="default-role-card" role="group" aria-labelledby={cardHeadingId}>
              <div className="default-role-card-header">
                <h4 id={cardHeadingId} className="default-role-card-title">{`Default ${label}`}</h4>
                <p className="default-role-card-hint">{DEFAULT_ROLE_HINT[role]}</p>
              </div>

              <div className="default-role-identity">
                <label className="default-role-field-label" htmlFor={identityFieldId}>Who executes</label>
                <span className="default-role-identity-control">
                  <RoleExecutorPicker
                    id={identityFieldId}
                    aria-label={`Default ${label}`}
                    value={storedPrincipalId}
                    principals={[]}
                    connectors={connectors}
                    viewerPrincipal={viewerPrincipal}
                    candidates={pickerCandidates}
                    allowGroups={role === 'implementer'}
                    leadingOptions={[{ value: '', label: emptyIdentityLabel }]}
                    disabled={!canEdit || savingIdentityRole === role}
                    onChange={(nextId) => {
                      void saveIdentity(role, nextId);
                    }}
                  />
                  {candidatesFailed ? (
                    <span className="default-role-status-note">Candidates could not be loaded</span>
                  ) : null}
                </span>
              </div>

              {showExecutionBlock ? (
                <div className="default-role-execution">
                  <span className="default-role-field-label">Execution</span>
                  {editing === role ? (
                    <div className="default-role-editor">
                      <RoleNeedsAdjustmentNotice roleLabel={`Default ${label}`} drift={needsAdjustment[role]} />
                      <RoleProfileEditor
                        role={role}
                        idPrefix={`${idStem}-${role}`}
                        value={draft}
                        onChange={setDraft}
                        personalities={personalities}
                        hideServiceSelect
                        connectors={connectors}
                        connectorNote={
                          matchedConnector
                            ? `Using Connector: ${matchedConnector.name}`
                            : undefined
                        }
                        disabled={saving}
                      />
                      <div className="default-role-card-actions">
                        <Button
                          variant="secondary"
                          size="compact"
                          disabled={saving}
                          ariaLabel={`Save execution options for ${label}`}
                          onClick={() => {
                            void writeProfile(role, roleProfileBody(draft, { connector: true }), false);
                          }}
                        >
                          {saving ? 'Saving…' : 'Save execution'}
                        </Button>
                        <Button
                          variant="secondary"
                          size="compact"
                          disabled={saving}
                          ariaLabel={`Cancel editing execution options for ${label}`}
                          onClick={() => setEditing(null)}
                        >
                          Cancel
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <>
                      {hasStoredExecution || hasDrift ? (
                        <RoleProfileSummary
                          profile={stored}
                          personalities={personalities}
                          fieldNote={(field) => (driftFieldsOf(needsAdjustment[role]).has(field) ? (
                            <RoleNeedsAdjustmentFieldNote roleLabel={`Default ${label}`} drift={needsAdjustment[role]} field={field} />
                          ) : null)}
                        />
                      ) : (
                        <p className="default-role-empty-state">Using default Connector options</p>
                      )}
                      <div className="default-role-card-actions">
                        {connectorHasCapabilities ? (
                          <Button
                            variant="secondary"
                            size="compact"
                            disabled={!canEdit || saving || editing !== null}
                            title={canEdit ? undefined : readOnlyNote}
                            ariaLabel={`Edit execution options for ${label}`}
                            onClick={() => beginEdit(role)}
                          >
                            {isBlockingDrift(needsAdjustment[role]) ? 'Adjust execution' : 'Edit execution'}
                          </Button>
                        ) : null}
                        {hasStoredExecution ? (
                          <Button
                            variant="secondary"
                            size="compact"
                            disabled={!canEdit || saving || editing !== null}
                            title={canEdit ? undefined : readOnlyNote}
                            ariaLabel={`Clear execution options for ${label}`}
                            onClick={() => {
                              void writeProfile(role, {}, true);
                            }}
                          >
                            Clear
                          </Button>
                        ) : null}
                      </div>
                    </>
                  )}
                </div>
              ) : null}

              <RolePermissionPicker
                id={`${idStem}-${role}-permission`}
                roleLabel={`Default ${label}`}
                radioGroupName={`${idStem}-${role}-perm`}
                executorKind={executorKind}
                defaultAutoOnly
                mode="auto"
                warrantId={null}
                warrantOptions={[]}
                editable={false}
              />

              {refusal?.role === role ? (
                <p ref={refusalRef} tabIndex={-1} className="default-role-inline-error" role="alert">
                  {refusal.text}
                </p>
              ) : null}
            </section>
          );
        })}
      </div>
    </section>
  );
}
