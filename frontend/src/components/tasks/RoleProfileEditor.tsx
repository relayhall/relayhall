/**
 * Card d7d19694 (E1190 S1): the editor for ONE role's execution profile —
 * Connector (with the options its pinned descriptor declares) and unit,
 * model, effort and personality (TRM v1.4 §2.3, §3.1). It is a controlled
 * form only: it never writes, and it holds no authority rule. The caller
 * sends the draft through an existing route and shows the server's answer.
 */
import type { ReactNode } from 'react';
import ExecutionProfileEditor from './ExecutionProfileEditor';
import { useConnectorDescriptor } from '../../hooks/useConnectorOptions';
import { Select } from '../ui/Select';
import './RoleProfiles.css';
import { THINKING_LEVEL_OPTIONS } from './taskFieldEditors';
import { PROFILE_ROLE_LABEL, type ProfileRole, type RoleProfileDraft } from './roleProfiles';

export interface RoleProfilePersonality {
  id: string;
  name: string;
}

export interface RoleProfileEditorProps {
  role: ProfileRole;
  /** Unique per page: every control id starts with it. */
  idPrefix: string;
  value: RoleProfileDraft;
  onChange: (next: RoleProfileDraft) => void;
  personalities: ReadonlyArray<RoleProfilePersonality>;
  /** false: the Connector is not edited here (the Assignee's Connector is the
   *  Execution assignment); `connectorNote` says where it is. */
  showConnector?: boolean;
  hideServiceSelect?: boolean;
  connectorNote?: ReactNode;
  /** 'escalation': model and effort only (what a Shepherd may raise). */
  fields?: 'all' | 'escalation';
  disabled?: boolean;
  personalityDisabled?: boolean;
  /** v3.8 §5.3 (E1342): when a Person holds the role, kept model/effort are
   *  greyed out / disabled with a clear note and preserved untouched on save. */
  personHeld?: boolean;
}

export function RoleProfileEditor({
  role,
  idPrefix,
  value,
  onChange,
  personalities,
  showConnector = true,
  hideServiceSelect = false,
  connectorNote = null,
  fields = 'all',
  disabled = false,
  personalityDisabled = false,
  personHeld = false,
}: RoleProfileEditorProps) {
  const label = PROFILE_ROLE_LABEL[role];
  const escalationOnly = fields === 'escalation';
  const hasConnector = Boolean(value.execution?.serviceId);
  const { descriptor } = useConnectorDescriptor(value.execution?.serviceId ?? null);
  const descriptorDeclaresUnits = Boolean(descriptor?.units && descriptor.units.length > 0);
  const knownEffort = THINKING_LEVEL_OPTIONS.includes(value.effort);
  const knownPersonality = !value.personalityId || personalities.some(p => p.id === value.personalityId);
  const executionValue = value.execution
    ? {
        ...value.execution,
        ...(value.unitRef ? { unitRef: value.unitRef } : {}),
        ...(value.unitInputs && Object.keys(value.unitInputs).length > 0 ? { unitInputs: value.unitInputs } : {}),
      }
    : null;

  return (
    <div className="role-profile-editor">
      {!escalationOnly && showConnector && hideServiceSelect && connectorNote ? (
        <p className="task-detail-hint">{connectorNote}</p>
      ) : null}
      {!escalationOnly && showConnector ? (
        <ExecutionProfileEditor
          idPrefix={`${idPrefix}-execution`}
          serviceLabel={`${label} Connector`}
          unitLabel={`${label} unit`}
          role={role}
          value={executionValue}
          hideServiceSelect={hideServiceSelect}
          disabled={disabled}
          onChange={execution =>
            onChange({
              ...value,
              execution,
              unitRef: execution?.unitRef || '',
              unitInputs: execution?.unitInputs ? { ...execution.unitInputs } : {},
            })
          }
        />
      ) : null}
      {!escalationOnly && showConnector && hasConnector && !descriptorDeclaresUnits ? (
        <div className="task-detail-ai-field">
          <label htmlFor={`${idPrefix}-unit`}>{label} unit (optional)</label>
          <input
            id={`${idPrefix}-unit`}
            value={value.unitRef}
            disabled={disabled}
            placeholder="A unit the Connector declares"
            onChange={event => onChange({ ...value, unitRef: event.target.value })}
          />
        </div>
      ) : null}
      {!escalationOnly && !showConnector && connectorNote ? (
        <p className="task-detail-hint">{connectorNote}</p>
      ) : null}
      <div className={personHeld ? 'task-role-execution-held' : undefined}>
        <div className="task-detail-ai-field">
          <label htmlFor={`${idPrefix}-model`}>{label} model</label>
          <input
            id={`${idPrefix}-model`}
            value={value.model}
            disabled={disabled || personHeld}
            placeholder="Default model"
            onChange={event => onChange({ ...value, model: event.target.value })}
          />
        </div>
        <div className="task-detail-ai-field">
          <label htmlFor={`${idPrefix}-effort`}>{label} effort</label>
          <Select
            id={`${idPrefix}-effort`}
            value={value.effort}
            disabled={disabled || personHeld}
            onChange={event => onChange({ ...value, effort: event.target.value })}
          >
            {THINKING_LEVEL_OPTIONS.map(level => <option key={level} value={level}>{level || 'Default'}</option>)}
            {!knownEffort && value.effort ? <option value={value.effort}>{value.effort}</option> : null}
          </Select>
        </div>
        {personHeld ? (
          <p className="task-detail-hint task-role-held-note">
            Kept unused while a Person holds this role (applies if a Connector takes it).
          </p>
        ) : null}
      </div>
      {!escalationOnly ? (
        <div className="task-detail-ai-field">
          <label htmlFor={`${idPrefix}-personality`}>{label} personality</label>
          <Select
            id={`${idPrefix}-personality`}
            value={value.personalityId}
            disabled={disabled || personalityDisabled}
            onChange={event => onChange({ ...value, personalityId: event.target.value })}
          >
            <option value="">No personality</option>
            {personalities.map(personality => (
              <option key={personality.id} value={personality.id}>{personality.name}</option>
            ))}
            {!knownPersonality ? <option value={value.personalityId}>Current personality (unavailable)</option> : null}
          </Select>
        </div>
      ) : null}
    </div>
  );
}
