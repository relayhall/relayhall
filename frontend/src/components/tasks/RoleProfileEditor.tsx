/**
 * Capability-driven execution profile editor for one role (Worker, Shepherd,
 * or Verifier). When no Connector is selected (Human, Group, or Unassigned),
 * all execution fields are hidden. When a Connector is selected, ONLY the
 * capabilities declared by that Connector's Registry descriptor render (zero
 * extra fields when the Connector declares none).
 */
import type { ReactNode } from 'react';
import ExecutionProfileEditor from './ExecutionProfileEditor';
import {
  useConnectorDescriptor,
  type ConnectorDescriptor,
  type ConnectorSummary,
  type DescriptorField,
} from '../../hooks/useConnectorOptions';
import { Select } from '../ui/Select';
import './RoleProfiles.css';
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
  /** false: the Connector is not edited here; `connectorNote` says where it is. */
  showConnector?: boolean;
  hideServiceSelect?: boolean;
  connectorNote?: ReactNode;
  /** 'escalation': model and effort options only. */
  fields?: 'all' | 'escalation';
  disabled?: boolean;
  personalityDisabled?: boolean;
  /** Kept for compatibility when viewing legacy person-held profiles. */
  personHeld?: boolean;
  /** Optional pre-fetched connectors & descriptor (BP-FORM props-only mode). */
  connectors?: ConnectorSummary[];
  descriptor?: ConnectorDescriptor | null;
  descriptorLoading?: boolean;
  descriptorError?: string | null;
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
  connectors,
  descriptor: providedDescriptor,
  descriptorLoading: providedDescriptorLoading,
  descriptorError: providedDescriptorError,
}: RoleProfileEditorProps) {
  const label = PROFILE_ROLE_LABEL[role];
  const escalationOnly = fields === 'escalation';
  const hasConnector = Boolean(value.execution?.serviceId);
  const connectedDescriptor = useConnectorDescriptor(
    providedDescriptor === undefined ? (value.execution?.serviceId ?? null) : null,
  );
  const descriptor = providedDescriptor !== undefined ? providedDescriptor : connectedDescriptor.descriptor;
  const descriptorLoading = providedDescriptor !== undefined ? Boolean(providedDescriptorLoading) : connectedDescriptor.loading;
  const descriptorError = providedDescriptor !== undefined ? (providedDescriptorError ?? null) : connectedDescriptor.error;

  // When Human, Group, or Unassigned is selected (no Connector), hide all execution fields.
  if (!hasConnector || personHeld) {
    return connectorNote ? (
      <div className="role-profile-editor">
        <p className="task-detail-hint">{connectorNote}</p>
      </div>
    ) : null;
  }

  const descriptorHasCapabilities = Boolean(
    descriptor && (descriptor.options.length > 0 || (descriptor.units && descriptor.units.length > 0)),
  );
  const showPersonality = Boolean(
    !escalationOnly
    && descriptorHasCapabilities
    && descriptor?.personality !== 'ignored'
    && (personalities.length > 0 || Boolean(value.personalityId)),
  );
  const knownPersonality = !value.personalityId || personalities.some(p => p.id === value.personalityId);
  const executionValue = value.execution
    ? {
        ...value.execution,
        ...(value.unitRef ? { unitRef: value.unitRef } : {}),
        ...(value.unitInputs && Object.keys(value.unitInputs).length > 0 ? { unitInputs: value.unitInputs } : {}),
      }
    : null;

  const optionFilter = escalationOnly
    ? (field: DescriptorField) => field.key === 'model' || field.key === 'effort'
    : undefined;

  return (
    <div className="role-profile-editor">
      {!escalationOnly && showConnector && hideServiceSelect && connectorNote ? (
        <p className="task-detail-hint">{connectorNote}</p>
      ) : null}
      {showConnector ? (
        <ExecutionProfileEditor
          idPrefix={`${idPrefix}-execution`}
          serviceLabel={`${label} Connector`}
          unitLabel={`${label} unit`}
          role={role}
          value={executionValue}
          connectors={connectors}
          descriptor={providedDescriptor}
          descriptorLoading={providedDescriptorLoading}
          descriptorError={providedDescriptorError}
          hideServiceSelect={hideServiceSelect}
          showUnitPicker={!escalationOnly}
          compact
          optionFilter={optionFilter}
          disabled={disabled}
          onChange={execution => {
            const optModel = typeof execution?.options?.model === 'string' ? execution.options.model : '';
            const optEffort = typeof execution?.options?.effort === 'string' ? execution.options.effort : '';
            const declaresModel = Boolean(descriptor?.options.some(o => o.key === 'model'));
            const declaresEffort = Boolean(descriptor?.options.some(o => o.key === 'effort'));
            const hasOptModel = Boolean(execution?.options && 'model' in execution.options);
            const hasOptEffort = Boolean(execution?.options && 'effort' in execution.options);
            onChange({
              ...value,
              execution,
              unitRef: execution?.unitRef || '',
              unitInputs: execution?.unitInputs ? { ...execution.unitInputs } : {},
              model: declaresModel || hasOptModel ? optModel : value.model,
              effort: declaresEffort || hasOptEffort ? optEffort : value.effort,
            });
          }}
        />
      ) : null}
      {showPersonality && !descriptorLoading && !descriptorError ? (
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
