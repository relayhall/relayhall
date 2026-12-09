/**
 * Card d7d19694 (E1190 S1, TRM v1.4 §6 "Create Task with Roles & Profiles"):
 * the per-role execution panels on Task create. The page sends them as
 * `roleProfiles` on `POST /tasks` (createRoleProfilesPayload); the server
 * validates every field and every Connector.
 */
import { RoleProfileEditor, type RoleProfilePersonality } from './RoleProfileEditor';
import './RoleProfiles.css';
import {
  EMPTY_ROLE_PROFILE_DRAFT,
  PROFILE_ROLE_LABEL,
  type ProfileRole,
  type RoleProfileDrafts,
} from './roleProfiles';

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
  whoLabels,
  roleHasConnector,
  personHeldRoles,
  disabled = false,
}: TaskCreateRoleProfilesProps) {
  const panel = (role: ProfileRole) => {
    const headingId = `task-create-role-profile-${role}`;
    const draft = value[role] ?? EMPTY_ROLE_PROFILE_DRAFT;
    const hasConnector = role === 'implementer'
      ? assigneeHasConnector
      : Boolean(roleHasConnector?.[role] ?? draft.execution?.serviceId);
    const personHeld = Boolean(personHeldRoles?.[role]);
    const whoText = whoLabels?.[role]
      ?? (role === 'implementer' ? (assigneeHasConnector ? 'Connector' : 'Anyone who may take it') : 'Inherited / unassigned');

    return (
      <section key={role} className="task-role-profile task-role-card" aria-labelledby={headingId}>
        <h4 id={headingId}>{`${PROFILE_ROLE_LABEL[role]} profile`}</h4>
        <div className="task-role-part task-role-identity" data-role-part="who">
          <span className="task-role-part-label">Who</span>
          <span className="task-role-identity-value">{whoText}</span>
        </div>
        <div
          className={['task-role-part', 'task-role-execution', personHeld ? 'task-role-execution--held' : ''].filter(Boolean).join(' ')}
          data-role-part="execution"
        >
          <span className="task-role-part-label">Execution</span>
          {role === 'implementer' && !assigneeHasConnector ? (
            <p className="task-detail-hint">Without a Connector, Model, Thinking and Personality under Execution are the Assignee&apos;s profile.</p>
          ) : (
            <RoleProfileEditor
              role={role}
              idPrefix={`task-create-role-${role}`}
              value={draft}
              onChange={next => onChange({ ...value, [role]: next })}
              personalities={personalities}
              showConnector={role !== 'implementer'}
              connectorNote={role === 'implementer' ? 'The Assignee’s Connector is the one chosen under Execution.' : null}
              personHeld={personHeld}
              disabled={disabled}
            />
          )}
        </div>
        {hasConnector ? (
          <div className="task-role-part task-role-permission" data-role-part="permission">
            <span className="task-role-part-label">Permission</span>
            <div className="task-role-permission-row">
              <span className="task-role-permission-badge">Auto</span>
              <span className="task-role-permission-state">Default execution permission</span>
            </div>
          </div>
        ) : null}
      </section>
    );
  };
  return (
    <section className="task-detail-rail-group task-role-profiles" aria-labelledby="task-create-role-execution-heading">
      <h3 id="task-create-role-execution-heading">Role execution</h3>
      <p className="task-detail-hint">Leave a role empty to take its Phase or Project default profile.</p>
      <div className="task-role-profiles-grid">
        {panel('implementer')}
        {panel('shepherd')}
        {panel('verifier')}
      </div>
    </section>
  );
}
