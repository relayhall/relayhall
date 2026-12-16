/**
 * The bounded dynamic execution-profile editor (RH-P2.2, task a44b9b06).
 *
 * Service-first: pick "Basic" (no Connector — model/thinking stay the
 * board-native fields, rendered by the host modal) or a published Connector,
 * after which every remaining field is DISCOVERED from that Connector's
 * pinned capability descriptor and rendered by type:
 * enum → select · boolean → checkbox · number/string → input ·
 * secretReference → select over the connector-declared reference NAMES
 * (never free-form; never secret bytes — RH-DESIGN.5 R5) ·
 * resourceSelector → input (v1).
 * One level of per-option parameters (E-17). The board renders and
 * validates shape client-side for usability; the server re-validates
 * against the pinned version and answers stale-descriptor errors when a
 * newer version published mid-edit.
 */
import { useEffect, type ReactNode } from 'react';
import { Select } from '../ui/Select';
import { TaskExecutionProfile } from '../../types/task';
import {
  useConnectors,
  useConnectorDescriptor,
  ConnectorDescriptor,
  ConnectorSummary,
  DescriptorField,
  DescriptorUnitRole,
} from '../../hooks/useConnectorOptions';
import {
  evaluateDescriptorAvailability,
  pruneUnavailableValues,
  unitAllowsRole,
  unitDisplayLabel,
} from './descriptorAvailability';
import { useMyPrincipal, usePrincipals } from '../../hooks/usePrincipals';
import { ConnectorTreePicker } from './ConnectorTreePicker';
import type { ConnectorTreePrincipal } from './connectorTree';

export interface ExecutionProfileEditorProps {
  value: TaskExecutionProfile | null;
  onChange: (profile: TaskExecutionProfile | null) => void;
  /** Props-only mode (BP-FORM): when `connectors` is provided, zero network fetches run here. */
  connectors?: ConnectorSummary[];
  connectorsLoading?: boolean;
  connectorsError?: string | null;
  descriptor?: ConnectorDescriptor | null;
  descriptorLoading?: boolean;
  descriptorError?: string | null;
  /** Blueprint mode renders Implementer in the People section instead of repeating the Service select here. */
  hideServiceSelect?: boolean;
  disabled?: boolean;
  renderOptionAdornment?: (optionKey: string, paramKey?: string) => ReactNode;
  /** Card d7d19694 (E1190): the id stem of every control, so several editors
   *  (one per Task role) can share a page without duplicated ids. */
  idPrefix?: string;
  /** The Connector picker label (default "Connector"). */
  /** Streamlined presentation inside unified role tiles (no boilerplate hints). */
  compact?: boolean;
  /** Optional filter for descriptor options (e.g. escalation-only editing). */
  optionFilter?: (field: DescriptorField) => boolean;
  serviceLabel?: string;
  /** Optional principal directory + viewer for Human -> Connectors tree grouping & selectability. */
  principals?: readonly ConnectorTreePrincipal[];
  viewerPrincipal?: ConnectorTreePrincipal | null;
  /** Role whose unit list is offered (v3.8 §3.6; defaults to implementer). */
  role?: DescriptorUnitRole;
  /** Label for the Connector unit picker (defaults to "Unit"). */
  unitLabel?: string;
  /** Render the descriptor-driven Unit & unitInputs controls (default true). */
  showUnitPicker?: boolean;
}

type Scalar = string | number | boolean;

function fieldValue(field: DescriptorField, raw: Scalar | undefined): Scalar {
  if (raw !== undefined) return raw;
  if (field.type === 'boolean') return false;
  return '';
}

function formatDefaultHint(field: DescriptorField): string | null {
  if (field.default === undefined || field.type === 'secretReference') return null;
  if (field.type === 'enum') {
    const match = (field.values || []).find((v) => v.value === String(field.default));
    return match?.label || String(field.default);
  }
  return String(field.default);
}

function coerce(field: DescriptorField, raw: string): Scalar {
  if (field.type === 'number') {
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : raw;
  }
  return raw;
}

const BLUEPRINT_PLACEHOLDER_RE = /^\{\{[a-z][a-z0-9_]*\}\}$/;

export function DescriptorFieldControl({
  field,
  raw,
  onSet,
  idPrefix,
  disabled = false,
  allowedValues,
}: {
  field: DescriptorField;
  raw: Scalar | undefined;
  onSet: (value: Scalar | undefined) => void;
  idPrefix: string;
  disabled?: boolean;
  allowedValues?: ReadonlySet<string>;
}) {
  const inputId = `${idPrefix}-${field.key}`;
  const label = field.label || field.key;
  const current = fieldValue(field, raw);
  const defaultHint = formatDefaultHint(field);
  const inputPlaceholder = raw === undefined && defaultHint !== null ? `Connector default: ${defaultHint}` : undefined;
  const isParameterized = typeof raw === 'string' && BLUEPRINT_PLACEHOLDER_RE.test(raw);
  const controlDisabled = disabled || isParameterized;

  return (
    <div className="task-detail-ai-field execution-profile-field">
      <label htmlFor={inputId}>
        {label}
        {field.required ? ' *' : ''}
      </label>
      {field.type === 'enum' || field.type === 'secretReference' ? (
        <Select
          id={inputId}
          value={String(current)}
          disabled={controlDisabled}
          onChange={(e) => onSet(e.target.value === '' ? undefined : e.target.value)}
        >
          <option value="">{field.required ? 'Select…' : '(unset)'}</option>
          {field.type === 'enum'
            ? (field.values || [])
                .filter((v) => !allowedValues || allowedValues.has(v.value))
                .map((v) => (
                  <option key={v.value} value={v.value}>{v.label || v.value}</option>
                ))
            : (field.allowedReferences || []).map((name) => (
                <option key={name} value={name}>{name}</option>
              ))}
        </Select>
      ) : field.type === 'boolean' ? (
        <input
          id={inputId}
          type="checkbox"
          checked={current === true}
          disabled={controlDisabled}
          onChange={(e) => onSet(e.target.checked)}
        />
      ) : (
        <input
          id={inputId}
          type={field.type === 'number' ? 'number' : 'text'}
          value={String(current)}
          placeholder={inputPlaceholder}
          disabled={controlDisabled}
          onChange={(e) => onSet(e.target.value === '' ? undefined : coerce(field, e.target.value))}
        />
      )}
      {defaultHint !== null ? (
        <p className="task-detail-hint execution-profile-default">Connector default: {defaultHint}</p>
      ) : null}
      {field.help ? <p className="task-detail-hint execution-profile-help">{field.help}</p> : null}
    </div>
  );
}

export function ExecutionProfileEditorView({
  value,
  onChange,
  connectors = [],
  connectorsLoading = false,
  connectorsError = null,
  descriptor = null,
  descriptorLoading = false,
  descriptorError = null,
  hideServiceSelect = false,
  disabled = false,
  renderOptionAdornment,
  idPrefix = 'execution',
  serviceLabel = 'Connector',
  principals = [],
  viewerPrincipal = null,
  role = 'implementer',
  unitLabel = 'Unit',
  showUnitPicker = true,
  compact = false,
  optionFilter,
}: ExecutionProfileEditorProps) {
  const serviceId = value?.serviceId ?? null;

  // Materialize declared defaults into the ACTUAL profile payload (review
  // 66c78a1d F3): what the form shows selected must be what submits, or a
  // required defaulted option renders complete yet fails validation.
  // Secret references are never defaulted (they carry no defaults by
  // contract) and user-set values are never overwritten.
  // Pin the descriptor version when a live descriptor loads, without copying
  // declared defaults into task options (v3.8 §4.1 E1347).
  useEffect(() => {
    if (!value || !descriptor || descriptor.retired) return;
    if (value.descriptorVersion !== descriptor.version) {
      onChange({
        ...value,
        descriptorVersion: descriptor.version,
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [descriptor, serviceId]);

  const selectService = (nextServiceId: string) => {
    if (!nextServiceId) {
      onChange(null);
      return;
    }
    onChange({ serviceId: nextServiceId, options: {} });
  };

  const allowedUnits = (descriptor?.units || []).filter((u) => unitAllowsRole(u, role));
  const selectedUnit = value?.unitRef
    ? (descriptor?.units || []).find((u) => u.unitRef === value.unitRef) ?? null
    : null;
  const optionAvailability = descriptor
    ? evaluateDescriptorAvailability(descriptor.options, value?.options || {})
    : null;
  const unitInputAvailability = descriptor && selectedUnit?.inputs?.length
    ? evaluateDescriptorAvailability(
        selectedUnit.inputs,
        value?.unitInputs || {},
        descriptor.options,
        value?.options || {},
      )
    : null;

  const setOption = (field: DescriptorField, next: Scalar | undefined) => {
    if (!value) return;
    const rawOptions = { ...value.options };
    if (next === undefined) {
      delete rawOptions[field.key];
    } else {
      rawOptions[field.key] = next;
    }
    const options = descriptor
      ? pruneUnavailableValues(descriptor.options, rawOptions)
      : rawOptions;
    // Dropping an option drops its parameters with it; parameter defaults stay
    // Connector-side suggestions until explicitly set by a person (v3.8 §4.1).
    const parameters = { ...(value.parameters || {}) };
    for (const key of Object.keys(parameters)) {
      if (options[key] === undefined) {
        delete parameters[key];
      } else {
        const optField = descriptor?.options.find((f) => f.key === key);
        if (optField?.parameters?.length) {
          const prunedParams = pruneUnavailableValues(
            optField.parameters,
            parameters[key],
            descriptor?.options || [],
            options,
          );
          if (Object.keys(prunedParams).length > 0) parameters[key] = prunedParams;
          else delete parameters[key];
        }
      }
    }
    const nextProfile: TaskExecutionProfile = {
      ...value,
      descriptorVersion: descriptor?.version,
      options,
    };
    if (Object.keys(parameters).length > 0) {
      nextProfile.parameters = parameters;
    } else {
      delete nextProfile.parameters;
    }
    if (value.unitInputs && selectedUnit?.inputs?.length && descriptor) {
      const prunedUnitInputs = pruneUnavailableValues(
        selectedUnit.inputs,
        value.unitInputs,
        descriptor.options,
        options,
      );
      if (Object.keys(prunedUnitInputs).length > 0) nextProfile.unitInputs = prunedUnitInputs;
      else delete nextProfile.unitInputs;
    }
    onChange(nextProfile);
  };

  const selectUnit = (nextUnitRef: string) => {
    if (!value) return;
    const nextProfile: TaskExecutionProfile = {
      ...value,
      descriptorVersion: descriptor?.version,
    };
    if (!nextUnitRef) {
      delete nextProfile.unitRef;
      delete nextProfile.unitInputs;
    } else if (nextUnitRef !== value.unitRef) {
      nextProfile.unitRef = nextUnitRef;
      // §6.2: switching unit clears prior unit inputs so stale values never linger.
      delete nextProfile.unitInputs;
    }
    onChange(nextProfile);
  };

  const setUnitInput = (field: DescriptorField, next: Scalar | undefined) => {
    if (!value) return;
    const rawInputs = { ...(value.unitInputs || {}) };
    if (next === undefined) {
      delete rawInputs[field.key];
    } else {
      rawInputs[field.key] = next;
    }
    const pruned = descriptor && selectedUnit?.inputs?.length
      ? pruneUnavailableValues(
          selectedUnit.inputs,
          rawInputs,
          descriptor.options,
          value.options || {},
        )
      : rawInputs;
    const nextProfile: TaskExecutionProfile = {
      ...value,
      descriptorVersion: descriptor?.version,
    };
    if (Object.keys(pruned).length > 0) nextProfile.unitInputs = pruned;
    else delete nextProfile.unitInputs;
    onChange(nextProfile);
  };

  const setParameter = (optionKey: string, field: DescriptorField, next: Scalar | undefined) => {
    if (!value) return;
    const forOption = { ...(value.parameters?.[optionKey] || {}) };
    if (next === undefined) {
      delete forOption[field.key];
    } else {
      forOption[field.key] = next;
    }
    const parameters = { ...(value.parameters || {}) };
    if (Object.keys(forOption).length > 0) {
      parameters[optionKey] = forOption;
    } else {
      delete parameters[optionKey];
    }
    onChange({
      ...value,
      descriptorVersion: descriptor?.version,
      ...(Object.keys(parameters).length > 0 ? { parameters } : { parameters: undefined }),
    });
  };

  return (
    <div className="execution-profile-editor">
      {!hideServiceSelect && (
        <div className="task-detail-ai-field execution-profile-field">
          <label htmlFor={`${idPrefix}-profile-service`}>{serviceLabel}</label>
          <ConnectorTreePicker
            id={`${idPrefix}-profile-service`}
            value={serviceId ?? ''}
            connectors={connectors}
            principals={principals}
            viewerPrincipal={viewerPrincipal}
            emptyLabel="Basic (no Connector)"
            disabled={disabled}
            onChange={selectService}
          />
          {connectorsLoading ? <p className="task-detail-hint">Loading the Service registry…</p> : null}
          {connectorsError ? (
            <p className="task-detail-hint execution-profile-error">Service registry unavailable — basic profile only ({connectorsError})</p>
          ) : null}
          {!connectorsLoading && !connectorsError && connectors.length === 0 ? (
            <p className="task-detail-hint">No published Connectors are registered yet — basic profile only.</p>
          ) : null}
        </div>
      )}

      {serviceId && descriptorLoading ? <p className="task-detail-hint">Loading the capability descriptor…</p> : null}
      {serviceId && descriptorError ? (
        <p className="task-detail-hint execution-profile-error">Descriptor unavailable: {descriptorError}</p>
      ) : null}

      {serviceId && descriptor ? (
        <>
          {!compact || descriptor.retired ? (
            <p className="task-detail-hint execution-profile-pin">
              Descriptor v{descriptor.version}
              {descriptor.retired ? ' (RETIRED — pick another Connector or wait for a live version)' : ''}
              {!compact ? ' — options are declared by the Connector; the board validates and never interprets them.' : ''}
            </p>
          ) : null}
          {!compact && descriptor.personality === 'ignored' ? (
            <p className="task-detail-hint">This Connector ignores Personality.</p>
          ) : null}
          {descriptor.options
            .filter((field) => (!optionAvailability || optionAvailability.availableSettings.has(field.key)) && (!optionFilter || optionFilter(field)))
            .map((field) => {
              const paramAvail = field.parameters && value?.options?.[field.key] !== undefined
                ? evaluateDescriptorAvailability(
                    field.parameters,
                    value?.parameters?.[field.key] || {},
                    descriptor.options,
                    value?.options || {},
                  )
                : null;
              return (
                <div key={field.key} className="execution-profile-option">
                  <DescriptorFieldControl
                    field={field}
                    raw={value?.options?.[field.key]}
                    onSet={(next) => setOption(field, next)}
                    idPrefix={`${idPrefix}-option`}
                    disabled={disabled}
                    allowedValues={optionAvailability?.availableChoices.get(field.key)}
                  />
                  {renderOptionAdornment?.(field.key)}
                  {field.parameters && value?.options?.[field.key] !== undefined
                    ? field.parameters
                        .filter((param) => !paramAvail || paramAvail.availableSettings.has(param.key))
                        .map((param) => (
                          <div key={param.key}>
                            <DescriptorFieldControl
                              field={param}
                              raw={value?.parameters?.[field.key]?.[param.key]}
                              onSet={(next) => setParameter(field.key, param, next)}
                              idPrefix={`${idPrefix}-param-${field.key}`}
                              disabled={disabled}
                              allowedValues={paramAvail?.availableChoices.get(param.key)}
                            />
                            {renderOptionAdornment?.(field.key, param.key)}
                          </div>
                        ))
                    : null}
                </div>
              );
            })}
          {showUnitPicker && ((descriptor.units && descriptor.units.length > 0) || value?.unitRef) ? (
            <div className="execution-profile-unit-section">
              <div className="task-detail-ai-field execution-profile-field">
                <label htmlFor={`${idPrefix}-unit`}>{unitLabel}</label>
                <Select
                  id={`${idPrefix}-unit`}
                  value={value?.unitRef ?? ''}
                  disabled={disabled}
                  onChange={(e) => selectUnit(e.target.value)}
                >
                  <option value="">(Connector default)</option>
                  {allowedUnits.map((unit) => (
                    <option key={unit.unitRef} value={unit.unitRef}>
                      {unitDisplayLabel(unit)}
                    </option>
                  ))}
                  {value?.unitRef && !allowedUnits.some((u) => u.unitRef === value.unitRef) ? (
                    <option value={value.unitRef}>{`${value.unitRef} (unavailable for this role)`}</option>
                  ) : null}
                </Select>
              </div>
              {selectedUnit?.inputs?.length ? (
                <div className="execution-profile-unit-inputs">
                  {selectedUnit.inputs
                    .filter((input) => !unitInputAvailability || unitInputAvailability.availableSettings.has(input.key))
                    .map((input) => (
                      <DescriptorFieldControl
                        key={input.key}
                        field={input}
                        raw={value?.unitInputs?.[input.key]}
                        onSet={(next) => setUnitInput(input, next)}
                        idPrefix={`${idPrefix}-unit-input`}
                        disabled={disabled}
                        allowedValues={unitInputAvailability?.availableChoices.get(input.key)}
                      />
                    ))}
                </div>
              ) : null}
            </div>
          ) : null}
          {!compact && descriptor.options.length === 0 && !(descriptor.units && descriptor.units.length > 0) ? (
            <p className="task-detail-hint">This Connector declares no execution options.</p>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

function ConnectedExecutionProfileEditor(props: ExecutionProfileEditorProps) {
  const { connectors: fetchedConnectors, loading: connectorsLoading, error: connectorsError } = useConnectors();
  const { principals: fetchedPrincipals } = usePrincipals({ enabled: props.principals === undefined });
  const { me: fetchedViewer } = useMyPrincipal();
  const serviceId = props.value?.serviceId ?? null;
  const { descriptor: fetchedDescriptor, loading: descriptorLoading, error: descriptorError } = useConnectorDescriptor(
    props.descriptor === undefined ? serviceId : null,
  );
  return (
    <ExecutionProfileEditorView
      {...props}
      connectors={props.connectors ?? fetchedConnectors}
      connectorsLoading={props.connectorsLoading ?? connectorsLoading}
      connectorsError={props.connectorsError !== undefined ? props.connectorsError : connectorsError}
      descriptor={props.descriptor !== undefined ? props.descriptor : fetchedDescriptor}
      descriptorLoading={props.descriptorLoading ?? descriptorLoading}
      descriptorError={props.descriptorError !== undefined ? props.descriptorError : descriptorError}
      principals={props.principals ?? fetchedPrincipals}
      viewerPrincipal={props.viewerPrincipal !== undefined ? props.viewerPrincipal : fetchedViewer}
    />
  );
}

export default function ExecutionProfileEditor(props: ExecutionProfileEditorProps) {
  if (props.connectors !== undefined && (props.descriptor !== undefined || props.disabled)) {
    return <ExecutionProfileEditorView {...props} />;
  }
  return <ConnectedExecutionProfileEditor {...props} />;
}
