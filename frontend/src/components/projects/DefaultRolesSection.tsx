/**
 * Unified Default Roles & Execution section for Project Overview and Phase Edit.
 *
 * Combines each role's default identity picker (Default Shepherd / Default Verifier)
 * with its execution options (Connector options, unit, model, effort, personality)
 * inside two side-by-side cards so identity and execution stay visually and
 * behaviorally unified across both Project and Phase surfaces.
 */
import { useEffect, useRef, useState } from 'react';
import { authenticatedFetch } from '../../utils/auth';
import { Button } from '../Button';
import { useConnectors } from '../../hooks/useConnectorOptions';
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
import { DefaultShepherdField, type DefaultShepherdSaved } from './DefaultShepherdField';
import {
  DefaultVerifierField,
  type DefaultVerifierCandidate,
  type DefaultVerifierSaved,
} from './DefaultVerifierField';

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || '/api';

export interface DefaultRolesSectionProps {
  target: 'projects' | 'phases';
  objectId: string;
  projectId: string;
  revision: string;
  /** Shown in empty-option labels and inheritance hint when editing a Phase. */
  projectName?: string;
  shepherdPrincipalId: string | null | undefined;
  verifierPrincipalId: string | null | undefined;
  /** Optional Project defaults when target === 'phases' so inherited Verifier Connector status is resolved. */
  inheritedShepherdPrincipalId?: string | null;
  inheritedVerifierPrincipalId?: string | null;
  canEdit: boolean;
  onShepherdSaved: (saved: DefaultShepherdSaved) => void;
  onVerifierSaved: (saved: DefaultVerifierSaved) => void;
  onProfileSaved: (saved: { revision: string }) => void;
  onConflict: () => void;
  onMessage: (message: string) => void;
}

export function DefaultRolesSection({
  target,
  objectId,
  projectId,
  revision,
  projectName,
  shepherdPrincipalId,
  verifierPrincipalId,
  inheritedVerifierPrincipalId,
  canEdit,
  onShepherdSaved,
  onVerifierSaved,
  onProfileSaved,
  onConflict,
  onMessage,
}: DefaultRolesSectionProps) {
  const [profiles, setProfiles] = useState<Partial<Record<ProfileRole, StoredRoleProfile | null>>>({});
  // Card e8abb985 OL-2c (design §4.4): the read's per-reader drift block (C2 decided by the server).
  const [needsAdjustment, setNeedsAdjustment] = useState<Partial<Record<ProfileRole, RoleNeedsAdjustment>>>({});
  const [personalities, setPersonalities] = useState<RoleProfilePersonality[]>([]);
  const [verifierCandidates, setVerifierCandidates] = useState<DefaultVerifierCandidate[]>([]);
  const { connectors } = useConnectors();
  const [loadFailed, setLoadFailed] = useState(false);
  const [editing, setEditing] = useState<ProfileRole | null>(null);
  const [draft, setDraft] = useState<RoleProfileDraft>(EMPTY_ROLE_PROFILE_DRAFT);
  const [saving, setSaving] = useState(false);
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
  }, [target, objectId, revision, shepherdPrincipalId, verifierPrincipalId]);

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
    setEditing(current => (current === 'shepherd' ? null : current));
  }, [shepherdPrincipalId]);

  useEffect(() => {
    setEditing(current => (current === 'verifier' ? null : current));
  }, [verifierPrincipalId]);

  useEffect(() => {
    if (refusal) refusalRef.current?.focus();
  }, [refusal]);

  const effectiveVerifierPrincipalId =
    verifierPrincipalId ?? (target === 'phases' ? (inheritedVerifierPrincipalId ?? null) : null);
  const effectiveVerifierCandidate = effectiveVerifierPrincipalId
    ? verifierCandidates.find(candidate => candidate.id === effectiveVerifierPrincipalId)
    : undefined;
  const verifierIsKnownConnector = effectiveVerifierCandidate?.kind === 'service';
  const matchedVerifierConnector =
    verifierIsKnownConnector && effectiveVerifierPrincipalId
      ? connectors.find(connector => connector.principalId === effectiveVerifierPrincipalId)
      : undefined;
  const verifierInheritanceResolved =
    target === 'projects'
    || (verifierPrincipalId !== null && verifierPrincipalId !== undefined)
    || inheritedVerifierPrincipalId !== undefined;
  const verifierKnownNonConnector =
    verifierInheritanceResolved
    && (effectiveVerifierPrincipalId === null
      || (effectiveVerifierCandidate !== undefined && effectiveVerifierCandidate.kind !== 'service'));

  const beginEdit = (role: ProfileRole) => {
    const stored = profiles[role];
    const nextDraft = draftFromStored(stored);
    if (role === 'verifier') {
      if (verifierKnownNonConnector) {
        nextDraft.execution = null;
        nextDraft.unitRef = '';
      } else if (verifierIsKnownConnector && matchedVerifierConnector) {
        if (matchedVerifierConnector.currentDescriptorVersion === null) {
          nextDraft.execution = null;
          nextDraft.unitRef = '';
        } else if (nextDraft.execution?.serviceId !== matchedVerifierConnector.id) {
          nextDraft.execution = { serviceId: matchedVerifierConnector.id, options: {} };
          nextDraft.unitRef = '';
        }
      }
    }
    setDraft(nextDraft);
    setRefusal(null);
    setEditing(role);
  };

  const write = async (role: ProfileRole, body: Record<string, unknown>, cleared: boolean) => {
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
          const verifierUsesLockedConnector =
            role === 'verifier'
            && verifierIsKnownConnector
            && Boolean(matchedVerifierConnector)
            && matchedVerifierConnector?.currentDescriptorVersion !== null;
          const verifierHidesConnector =
            role === 'verifier'
            && (verifierKnownNonConnector
              || (verifierIsKnownConnector
                && Boolean(matchedVerifierConnector)
                && matchedVerifierConnector?.currentDescriptorVersion === null));
          const verifierConnectorNote =
            role !== 'verifier'
              ? null
              : verifierKnownNonConnector
                ? 'Select a Connector as Default Verifier above to set Connector options.'
                : verifierUsesLockedConnector && matchedVerifierConnector
                  ? `Using Connector: ${matchedVerifierConnector.name}`
                  : verifierIsKnownConnector && matchedVerifierConnector?.currentDescriptorVersion === null
                    ? `${matchedVerifierConnector.name} has no published capability descriptor options.`
                    : null;

          return (
            <section key={role} className="default-role-card" role="group" aria-labelledby={cardHeadingId}>
              <div className="default-role-card-header">
                <h4 id={cardHeadingId} className="default-role-card-title">{`Default ${label}`}</h4>
                <p className="default-role-card-hint">
                  {role === 'shepherd'
                    ? 'Guides progress and task handoffs'
                    : 'Reviews work before completion'}
                </p>
              </div>

              {role === 'shepherd' ? (
                <DefaultShepherdField
                  embedded
                  target={target}
                  objectId={objectId}
                  projectId={projectId}
                  revision={revision}
                  value={shepherdPrincipalId}
                  canEdit={canEdit}
                  emptyLabel={target === 'phases' ? phaseInheritEmptyLabel : 'No default Shepherd'}
                  onSaved={onShepherdSaved}
                  onConflict={onConflict}
                  onMessage={onMessage}
                />
              ) : (
                <DefaultVerifierField
                  embedded
                  target={target}
                  objectId={objectId}
                  projectId={projectId}
                  revision={revision}
                  value={verifierPrincipalId}
                  canEdit={canEdit}
                  emptyLabel={target === 'phases' ? phaseInheritEmptyLabel : 'No default Verifier'}
                  onCandidatesLoaded={setVerifierCandidates}
                  onSaved={onVerifierSaved}
                  onConflict={onConflict}
                  onMessage={onMessage}
                />
              )}

              <div className="default-role-execution">
                <span className="default-role-field-label">Execution options</span>
                {editing === role ? (
                  <div className="default-role-editor">
                    <RoleNeedsAdjustmentNotice roleLabel={`Default ${label}`} drift={needsAdjustment[role]} />
                    <RoleProfileEditor
                      role={role}
                      idPrefix={`${idStem}-${role}`}
                      value={draft}
                      onChange={setDraft}
                      personalities={personalities}
                      showConnector={!verifierHidesConnector}
                      hideServiceSelect={verifierUsesLockedConnector}
                      connectorNote={verifierConnectorNote}
                      disabled={saving}
                    />
                    {refusal?.role === role ? (
                      <p ref={refusalRef} tabIndex={-1} className="default-role-inline-error" role="alert">
                        {refusal.text}
                      </p>
                    ) : null}
                    <div className="default-role-card-actions">
                      <Button
                        variant="secondary"
                        size="compact"
                        disabled={saving}
                        ariaLabel={`Save execution options for ${label}`}
                        onClick={() => {
                          void write(role, roleProfileBody(draft, { connector: true }), false);
                        }}
                      >
                        {saving ? 'Saving…' : 'Save execution options'}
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
                    {isEmptyStored(stored) ? (
                      <p className="default-role-empty-state">Using default execution options</p>
                    ) : (
                      <RoleProfileSummary
                        profile={stored}
                        personalities={personalities}
                        fieldNote={(field) => (driftFieldsOf(needsAdjustment[role]).has(field) ? (
                          <RoleNeedsAdjustmentFieldNote roleLabel={`Default ${label}`} drift={needsAdjustment[role]} field={field} />
                        ) : null)}
                      />
                    )}
                    {refusal?.role === role ? (
                      <p ref={refusalRef} tabIndex={-1} className="default-role-inline-error" role="alert">
                        {refusal.text}
                      </p>
                    ) : null}
                    <div className="default-role-card-actions">
                      <Button
                        variant="secondary"
                        size="compact"
                        disabled={!canEdit || saving || editing !== null}
                        title={canEdit ? undefined : readOnlyNote}
                        ariaLabel={`Edit execution options for ${label}`}
                        onClick={() => beginEdit(role)}
                      >
                        {isBlockingDrift(needsAdjustment[role]) ? 'Adjust execution options' : 'Edit execution options'}
                      </Button>
                      {stored ? (
                        <Button
                          variant="secondary"
                          size="compact"
                          disabled={!canEdit || saving || editing !== null}
                          title={canEdit ? undefined : readOnlyNote}
                          ariaLabel={`Clear execution options for ${label}`}
                          onClick={() => {
                            void write(role, {}, true);
                          }}
                        >
                          Clear execution options
                        </Button>
                      ) : null}
                    </div>
                  </>
                )}
              </div>
            </section>
          );
        })}
      </div>
    </section>
  );
}
