/**
 * Unified Task role tiles (`Worker`, `Shepherd`, `Verifier`) for Task Create:
 * matches Task Detail tile structure (`Who executes`, `Execution` when a
 * Connector is chosen, and uniform `Permission` with `Auto` or a searchable
 * `Warrant` dropdown).
 */
import { useEffect, useMemo, useState } from 'react';
import type { ConnectorDescriptor, ConnectorSummary } from '../../hooks/useConnectorOptions';
import type { DirectoryPrincipal } from '../principals/principalDirectory';
import type { IdentityPickerOption } from '../principals/IdentityPicker';
import type { IdentityTreePrincipal } from '../principals/identityTree';
import {
  RoleExecutorPicker,
  resolveExecutorSelection,
  type RoleExecutorResolution,
} from './RoleExecutorPicker';
import {
  RolePermissionPicker,
  useConnectorAccountWarrants,
  type RoleWarrantOption,
} from './RolePermissionPicker';
import { RoleProfileEditor, type RoleProfilePersonality } from './RoleProfileEditor';
import './RoleProfiles.css';
import {
  EMPTY_ROLE_PROFILE_DRAFT,
  PROFILE_ROLE_LABEL,
  type ProfileRole,
  type RoleProfileDraft,
  type RoleProfileDrafts,
} from './roleProfiles';

export interface TaskCreateRoleTileProps {
  role: ProfileRole;
  hint: string;
  executorValue: string;
  onExecutorChange: (principalId: string, resolution: RoleExecutorResolution) => void;
  principals: readonly DirectoryPrincipal[];
  connectors: readonly ConnectorSummary[];
  viewerPrincipal?: DirectoryPrincipal | null;
  candidates?: readonly IdentityTreePrincipal[];
  allowGroups?: boolean;
  leadingOptions?: readonly IdentityPickerOption[];
  trailingOptions?: readonly IdentityPickerOption[];
  labelFor?: (principal: IdentityTreePrincipal) => string;
  executorDisabled?: boolean;
  draft: RoleProfileDraft;
  onDraftChange: (next: RoleProfileDraft) => void;
  personalities: ReadonlyArray<RoleProfilePersonality>;
  descriptor?: ConnectorDescriptor | null;
  descriptorLoading?: boolean;
  descriptorError?: string | null;
  warrantId: string | null;
  onWarrantChange: (warrantId: string | null) => void;
  warrantSuggestions?: readonly RoleWarrantOption[];
  warrantSuggestionsLoading?: boolean;
  scopeProjectId?: string | null;
  scopePhaseId?: string | null;
  disabled?: boolean;
}

export function TaskCreateRoleTile({
  role,
  hint,
  executorValue,
  onExecutorChange,
  principals,
  connectors,
  viewerPrincipal = null,
  candidates,
  allowGroups = false,
  leadingOptions,
  trailingOptions,
  labelFor,
  executorDisabled = false,
  draft,
  onDraftChange,
  personalities,
  descriptor,
  descriptorLoading,
  descriptorError,
  warrantId,
  onWarrantChange,
  warrantSuggestions = [],
  warrantSuggestionsLoading = false,
  scopeProjectId = null,
  scopePhaseId = null,
  disabled = false,
}: TaskCreateRoleTileProps) {
  const label = PROFILE_ROLE_LABEL[role];
  const headingId = `task-create-role-profile-${role}`;
  const whoId = `task-create-role-${role}-who`;

  const [warrantPickOpen, setWarrantPickOpen] = useState(false);

  useEffect(() => {
    setWarrantPickOpen(false);
  }, [executorValue]);

  const resolution = useMemo(
    () => resolveExecutorSelection(executorValue, principals, connectors, candidates),
    [executorValue, principals, connectors, candidates],
  );
  const matchedConnector =
    resolution.connector
    ?? (draft.execution?.serviceId ? connectors.find(c => c.id === draft.execution?.serviceId) ?? null : null);
  const isConnector = resolution.kind === 'connector' || Boolean(draft.execution?.serviceId);
  const effectiveKind = isConnector ? 'connector' : resolution.kind;
  const permissionMode: 'auto' | 'warrant' = warrantId || warrantPickOpen ? 'warrant' : 'auto';

  const { warrants: accountWarrants, loading: warrantsLoading } = useConnectorAccountWarrants({
    connectorPrincipalId: matchedConnector?.principalId ?? (isConnector ? executorValue : null),
    accountPrincipalId: matchedConnector?.ownerPrincipalId ?? null,
    role,
    projectId: scopeProjectId,
    phaseId: scopePhaseId,
    enabled: isConnector && permissionMode === 'warrant',
  });

  const mergedWarrants = useMemo(() => {
    const byId = new Map<string, RoleWarrantOption>();
    for (const w of accountWarrants) byId.set(w.id, w);
    for (const w of warrantSuggestions) {
      if (!byId.has(w.id)) byId.set(w.id, w);
    }
    return Array.from(byId.values());
  }, [accountWarrants, warrantSuggestions]);

  return (
    <section className="task-detail-rail-group task-role-tile" aria-label={`${label} role`}>
      <div className="task-role-card-header">
        <h3 id={headingId}>{label}</h3>
        <p className="task-role-card-hint">{hint}</p>
      </div>

      <div className="task-role-part task-role-identity" data-role-part="who">
        <label className="task-role-part-label" htmlFor={whoId}>Who executes</label>
        <RoleExecutorPicker
          id={whoId}
          aria-label={label}
          value={executorValue}
          onChange={onExecutorChange}
          principals={principals}
          connectors={connectors}
          viewerPrincipal={viewerPrincipal}
          candidates={candidates}
          allowGroups={allowGroups}
          allowConnectors
          leadingOptions={leadingOptions}
          trailingOptions={trailingOptions}
          labelFor={labelFor}
          disabled={disabled || executorDisabled}
        />
      </div>

      {isConnector ? (
        <div className="task-role-part task-role-execution" data-role-part="execution">
          <span className="task-role-part-label">Execution</span>
          <RoleProfileEditor
            role={role}
            idPrefix={`task-create-role-${role}`}
            value={draft}
            onChange={onDraftChange}
            personalities={personalities}
            showConnector
            hideServiceSelect
            connectors={connectors as ConnectorSummary[]}
            descriptor={descriptor}
            descriptorLoading={descriptorLoading}
            descriptorError={descriptorError}
            disabled={disabled}
          />
        </div>
      ) : null}

      <RolePermissionPicker
        id={`task-create-role-${role}-warrant`}
        role={role}
        roleLabel={label}
        radioGroupName={`task-create-perm-mode-${role}`}
        executorKind={effectiveKind}
        scopeProjectId={scopeProjectId}
        scopePhaseId={scopePhaseId}
        mode={permissionMode}
        onModeChange={(nextMode) => {
          if (nextMode === 'auto') {
            setWarrantPickOpen(false);
            onWarrantChange(null);
          } else {
            setWarrantPickOpen(true);
          }
        }}
        warrantId={warrantId}
        onWarrantChange={(nextId) => onWarrantChange(nextId)}
        warrantOptions={mergedWarrants}
        warrantsLoading={warrantsLoading || (warrantSuggestionsLoading && mergedWarrants.length === 0)}
        editable={!disabled}
        disabled={disabled}
      />
    </section>
  );
}

export interface TaskCreateRoleProfilesProps {
  value: RoleProfileDrafts;
  onChange: (next: RoleProfileDrafts) => void;
  personalities: ReadonlyArray<RoleProfilePersonality>;
  assigneeHasConnector: boolean;
  whoLabels?: Partial<Record<ProfileRole, string>>;
  roleHasConnector?: Partial<Record<ProfileRole, boolean>>;
  personHeldRoles?: Partial<Record<ProfileRole, boolean>>;
  disabled?: boolean;
}

export function TaskCreateRoleProfiles({
  value,
  onChange,
  personalities,
  assigneeHasConnector,
  disabled = false,
}: TaskCreateRoleProfilesProps) {
  return (
    <section className="task-detail-rail-group task-role-profiles" aria-labelledby="task-create-role-execution-heading">
      <h3 id="task-create-role-execution-heading">Role execution</h3>
      <p className="task-detail-hint">Leave a role empty to take its Phase or Project default profile.</p>
      <div className="task-role-profiles-grid">
        {(['implementer', 'shepherd', 'verifier'] as const).map((role) => {
          const draft = value[role] ?? EMPTY_ROLE_PROFILE_DRAFT;
          const hasConnector = role === 'implementer' ? assigneeHasConnector : Boolean(draft.execution?.serviceId);
          return (
            <section key={role} className="task-role-profile task-role-card">
              <h4>{PROFILE_ROLE_LABEL[role]}</h4>
              {hasConnector ? (
                <RoleProfileEditor
                  role={role}
                  idPrefix={`task-create-role-${role}`}
                  value={draft}
                  onChange={next => onChange({ ...value, [role]: next })}
                  personalities={personalities}
                  showConnector
                  hideServiceSelect
                  disabled={disabled}
                />
              ) : null}
            </section>
          );
        })}
      </div>
    </section>
  );
}
