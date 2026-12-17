import { useMemo, useState, type ReactNode, type RefObject } from 'react';
import type { Project } from '../../types/project';
import type { PersonalitySummary } from '../../types/personality';
import type { Task, TaskDueAtWrite, TaskExecutionProfile, TaskPriority, TaskStatus } from '../../types/task';
import type { ConnectorDescriptor, ConnectorSummary } from '../../hooks/useConnectorOptions';
import { principalDisplayLabel, type DirectoryPrincipal } from '../principals/principalDirectory';
import { Button } from '../Button';
import { Select } from '../ui/Select';
import { IdentityPicker } from '../principals/IdentityPicker';
import ExecutionProfileEditor, { DescriptorFieldControl } from './ExecutionProfileEditor';
import { ConnectorTreePicker } from './ConnectorTreePicker';
import { TaskCreateRoleTile } from './TaskCreateRoleProfiles';
import { EMPTY_ROLE_PROFILE_DRAFT, type RoleProfileDraft, type RoleProfileDrafts } from './roleProfiles';
import { ReportSearchPicker, type ReportCandidate } from './TaskReportLinksField';
import { taskDetailSectionsFor } from './taskDetailSectionRegistry';
import { PhaseSelect, type PhaseOption } from './PhaseSelect';
import './RoleProfiles.css';
import {
  DueAtInput,
  ModelInput,
  PersonalitySelect,
  PrioritySelect,
  ProjectSelect,
  StatusSelect,
  TagsInput,
  TaskSectionShell,
  ThinkingSelect,
} from './taskFieldEditors';
import type { WarrantSuggestion } from './AccessVehiclePicker';

export type TaskFormMode = 'task' | 'blueprint';

export interface TaskFormDraftSubtask {
  id: string;
  text: string;
  completed: boolean;
  status: 'empty';
}

export interface TaskFormDraftLink {
  title: string;
  url: string;
  type: string;
}

export interface BlueprintRoleProfileFormValue {
  serviceName: string;
  unitRef: string;
  personality: string;
  model: string;
  effort: string;
  executionProfile: TaskExecutionProfile | null;
}

export interface TaskFormValue {
  title: string;
  description: string;
  definitionOfDone: string;
  definitionOfDoneItems?: string[];
  successCriteria?: string;
  successCriteriaItems?: string[];
  constraints: string;
  constraintsItems?: string[];
  status: TaskStatus;
  priority: TaskPriority;
  projectName: string;
  phaseId: string;
  tags: string;
  dueAt: TaskDueAtWrite;
  personalityId: string;
  model: string;
  thinking: string;
  executionProfile: TaskExecutionProfile | null;
  executionWarrantId: string | null;
  shepherdWarrantId?: string | null;
  verifierWarrantId?: string | null;
  roleProfiles?: RoleProfileDrafts;
  subtasks: TaskFormDraftSubtask[];
  links: TaskFormDraftLink[];
  blockedReason: string;
  /** Task mode: optional explicit Shepherd principal UUID (null = inherit default/none). */
  shepherdPrincipalId?: string | null;
  /** Task mode: optional pre-assigned active human Account UUID (open pool when null). */
  intendedAssigneePrincipalId?: string | null;
  /** Task mode: optional run retry budget (0..20, default 3). */
  maxRunRetries?: number;
  /** Task mode: chosen default Verifier principal UUID (null = inherit default). */
  verifierPrincipalId: string | null;
  /** Task & Blueprint modes: explicit "No verification (finish completes Task)". */
  verificationNone: boolean;
  /** Blueprint mode: principal handle or {{param}} for tasks[].roles.shepherd. */
  shepherdHandle: string;
  /** Blueprint mode: principal handle or {{param}} for tasks[].roles.verifier. */
  verifierHandle: string;
  /** Blueprint mode: optional principal handle or {{param}} for tasks[].roles.intendedAssignee. */
  intendedAssigneeHandle?: string;
  /** Blueprint mode: Service name (not UUID) or {{param}} for defaults.executionProfile.service. */
  implementerServiceName: string;
  /** Blueprint mode: Unit ref or {{param}} for defaults.executionProfile.unitRef. */
  implementerUnitRef?: string;
  /** Blueprint mode: per-role execution profiles for Shepherd & Verifier. */
  shepherdProfile?: BlueprintRoleProfileFormValue;
  verifierProfile?: BlueprintRoleProfileFormValue;
  /** Blueprint mode: retry budget (1..10) or {{param}} for defaults.maxRetries. */
  maxRetries?: number | string;
  /** Optional inline draft fields so parent dirty checks cover half-typed entries. */
  draftSubtask?: string;
  draftLinkTitle?: string;
  draftLinkUrl?: string;
}

export interface TaskFormOptionsInput {
  projects?: ReadonlyArray<Project>;
  phases?: ReadonlyArray<PhaseOption>;
  personalities?: ReadonlyArray<PersonalitySummary>;
  principals?: ReadonlyArray<DirectoryPrincipal>;
  viewerPrincipal?: DirectoryPrincipal | null;
  connectors?: ConnectorSummary[];
  connectorsLoading?: boolean;
  connectorsError?: string | null;
  descriptor?: ConnectorDescriptor | null;
  descriptorLoading?: boolean;
  descriptorError?: string | null;
  shepherdDescriptor?: ConnectorDescriptor | null;
  shepherdDescriptorLoading?: boolean;
  shepherdDescriptorError?: string | null;
  verifierDescriptor?: ConnectorDescriptor | null;
  verifierDescriptorLoading?: boolean;
  verifierDescriptorError?: string | null;
  warrantSuggestions?: WarrantSuggestion[];
  warrantSuggestionsLoading?: boolean;
  warrantSuggestionsUnavailable?: boolean;
  reportSearchTerm?: string;
  onReportSearchTermChange?: (term: string) => void;
  reportSearchResults?: ReportCandidate[];
  reportsSearching?: boolean;
  reportsError?: boolean;
}

export interface TaskFormProps {
  value: TaskFormValue;
  onChange: (next: TaskFormValue) => void;
  mode?: TaskFormMode;
  options: TaskFormOptionsInput;
  readOnly?: boolean;
  fieldAdornment?: (field: string) => ReactNode;
  lockedFields?: Record<string, string | boolean>;
  errorsByField?: Record<string, string>;
  backLink?: ReactNode;
  headerActions?: ReactNode;
  formError?: string | null;
  dueRefusal?: string | null;
  titleRef?: RefObject<HTMLInputElement>;
  reportIdsInLinks?: ReadonlySet<string>;
  /** Card d7d19694: rail sections the caller renders itself (Task create's
   *  per-role execution panels), keyed by their registry id. */
  railExtras?: Record<string, ReactNode>;
}

const REPORT_LINK_UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/i;
export function splitTaskFormReportLinks(links: TaskFormDraftLink[]): {
  links: TaskFormDraftLink[];
  reportIds: string[];
  unresolved: number;
} {
  const reportIds: string[] = [];
  const rest: TaskFormDraftLink[] = [];
  let unresolved = 0;
  for (const link of links) {
    if (link.type !== 'report') { rest.push(link); continue; }
    const id = REPORT_LINK_UUID.exec(link.url)?.[0].toLowerCase();
    if (!id) unresolved += 1;
    else if (!reportIds.includes(id)) reportIds.push(id);
  }
  return { links: rest, reportIds, unresolved };
}

const VERIFICATION_NONE_SENTINEL = '__none__';
const BLUEPRINT_STATUS_OPTIONS: readonly TaskStatus[] = ['ideas', 'todo'];
const MAX_BLUEPRINT_HANDLE_LEN = 68;
const PLACEHOLDER_RE = /^\{\{[a-z][a-z0-9_]*\}\}$/;

function FormSection({ id, heading, children }: { id: string; heading: string; children: ReactNode }) {
  return (
    <TaskSectionShell id={id} heading={heading}>
      {children}
    </TaskSectionShell>
  );
}

/**
 * Pure, fetch-free Task form (BP-FORM, design §4.1): renders the routed
 * Task-details design language for both live Task creation (`mode="task"`) and
 * Blueprint Task editing (`mode="blueprint"`). Zero network calls live here;
 * callers feed `options` from `useTaskFormOptions()` or document state.
 */
export function TaskForm({
  value,
  onChange,
  mode = 'task',
  options,
  readOnly = false,
  fieldAdornment,
  lockedFields,
  errorsByField,
  backLink,
  headerActions,
  formError,
  dueRefusal = null,
  titleRef,
  reportIdsInLinks,
  railExtras,
}: TaskFormProps) {
  const [pickingReport, setPickingReport] = useState(false);

  const projects = options.projects ?? [];
  const phases = options.phases ?? [];
  const personalities = options.personalities ?? [];
  const principals = options.principals ?? [];
  const connectors = options.connectors ?? [];

  const isLocked = (field: string) => Boolean(readOnly || lockedFields?.[field]);
  const lockNote = (field: string): string | null => {
    const entry = lockedFields?.[field];
    return typeof entry === 'string' && entry.length > 0 ? entry : null;
  };
  const renderFieldExtras = (field: string) => {
    const note = lockNote(field);
    const fieldError = errorsByField?.[field];
    const adornment = fieldAdornment?.(field);
    if (!note && !fieldError && !adornment) return null;
    return (
      <>
        {adornment}
        {note ? <p className="task-detail-empty-line">{note}</p> : null}
        {fieldError ? <p className="task-detail-inline-error" role="alert">{fieldError}</p> : null}
      </>
    );
  };

  const currentProject = useMemo(
    () => projects.find(project => project.name === value.projectName) || null,
    [projects, value.projectName],
  );
  const currentPhase = useMemo(
    () => phases.find(phase => phase.id === value.phaseId) || null,
    [phases, value.phaseId],
  );
  const principalMap = useMemo(() => {
    const map = new Map<string, DirectoryPrincipal>();
    for (const principal of principals) map.set(principal.id, principal);
    return map;
  }, [principals]);

  // Task create mode: Verifier picker offers Project and Phase defaults only
  // (plus verificationNone), matching routes/tasks.ts:234-242 and TaskManagerDB.createTask.
  const taskDefaultVerifiers = useMemo(() => {
    const entries: Array<{ id: string; label: string }> = [];
    const seen = new Set<string>();
    const add = (id: string | null | undefined, sourceLabel: string) => {
      if (!id) return;
      const key = id.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      const name = principalDisplayLabel(principalMap.get(id), id);
      entries.push({ id, label: `${name} (${sourceLabel})` });
    };

    const phaseDefault = currentPhase && currentPhase.status !== 'archived' ? currentPhase.defaultVerifierPrincipalId : null;
    const projectDefault = currentProject?.defaultVerifierPrincipalId ?? null;

    if (phaseDefault && projectDefault && phaseDefault.toLowerCase() === projectDefault.toLowerCase()) {
      add(phaseDefault, 'Phase & Project default');
    } else {
      add(phaseDefault, 'Phase default');
      add(projectDefault, 'Project default');
    }
    for (const phase of phases) {
      if (phase.status === 'archived') continue;
      add(phase.defaultVerifierPrincipalId, `Phase ${phase.name} default`);
    }
    return entries;
  }, [currentPhase, currentProject, phases, principalMap]);

  // The same entries as identities, so the shared picker can place each under
  // its Account and Connector; the label keeps the default's source.
  const taskDefaultVerifierLabels = useMemo(
    () => new Map(taskDefaultVerifiers.map(entry => [entry.id, entry.label])),
    [taskDefaultVerifiers],
  );
  const taskDefaultVerifierCandidates = useMemo(
    () => taskDefaultVerifiers
      .map((entry): DirectoryPrincipal => principalMap.get(entry.id)
        ?? { id: entry.id, kind: 'unknown', handle: entry.id, displayName: null, status: 'active', parentPrincipalId: null })
      .filter(p => p.kind !== 'agent'),
    [taskDefaultVerifiers, principalMap],
  );

  const inheritedDefaultLabel = useMemo(() => {
    const phaseDefault = currentPhase && currentPhase.status !== 'archived' ? currentPhase.defaultVerifierPrincipalId : null;
    const projectDefault = currentProject?.defaultVerifierPrincipalId ?? null;
    const effective = phaseDefault || projectDefault;
    if (!effective) return 'Default (unassigned)';
    const name = principalDisplayLabel(principalMap.get(effective), effective);
    return `Default (inherit: ${name})`;
  }, [currentPhase, currentProject, principalMap]);

  // Blueprint mode: principal document pickers offer active non-Agent principals with portable handles (<= 68 chars).
  const blueprintPrincipals = useMemo(
    () => principals.filter(p => p.status === 'active' && p.kind !== 'agent' && Boolean(p.handle) && p.handle.length <= MAX_BLUEPRINT_HANDLE_LEN),
    [principals],
  );

  const excludeReportIds = useMemo(
    () => reportIdsInLinks ? new Set(reportIdsInLinks) : new Set(splitTaskFormReportLinks(value.links).reportIds),
    [reportIdsInLinks, value.links],
  );

  const draftSubtask = value.draftSubtask ?? '';
  const draftLinkTitle = value.draftLinkTitle ?? '';
  const draftLinkUrl = value.draftLinkUrl ?? '';

  const isPlaceholder = (val: unknown): boolean =>
    typeof val === 'string' && PLACEHOLDER_RE.test(val);

  const renderBlueprintListSection = (
    sectionId: string,
    heading: string,
    fieldKey: 'definitionOfDone' | 'successCriteria' | 'constraints',
    itemsKey: 'definitionOfDoneItems' | 'successCriteriaItems' | 'constraintsItems',
    legacyText: string,
    placeholder: string,
  ) => {
    const items = value[itemsKey];
    if (mode !== 'blueprint' || items === undefined) {
      if (fieldKey === 'successCriteria' && mode !== 'blueprint') return null;
      return (
        <FormSection id={sectionId} heading={heading}>
          <label htmlFor={`task-create-${sectionId}`} className="sr-only">{heading}</label>
          <textarea
            id={`task-create-${sectionId}`}
            rows={3}
            value={legacyText}
            disabled={isLocked(fieldKey) || isPlaceholder(legacyText)}
            placeholder={placeholder}
            onChange={event => onChange({ ...value, [fieldKey]: event.target.value })}
          />
          {renderFieldExtras(fieldKey)}
        </FormSection>
      );
    }

    return (
      <FormSection id={sectionId} heading={heading}>
        {items.length ? (
          <ul className="task-create-draft-list">
            {items.map((item, idx) => (
              <li key={`${fieldKey}-${idx}`} className="blueprint-structured-item">
                <div className="blueprint-structured-row">
                  <input
                    aria-label={`${heading} item ${idx + 1}`}
                    value={item}
                    disabled={isLocked(fieldKey) || isLocked(`${fieldKey}.${idx}`) || isPlaceholder(item)}
                    placeholder={placeholder}
                    onChange={event => {
                      const nextItems = items.map((entry, i) => (i === idx ? event.target.value : entry));
                      onChange({
                        ...value,
                        [itemsKey]: nextItems,
                        [fieldKey]: nextItems.join('\n'),
                      });
                    }}
                  />
                  <Button
                    variant="secondary"
                    size="compact"
                    disabled={isLocked(fieldKey)}
                    onClick={() => {
                      const nextItems = items.filter((_, i) => i !== idx);
                      onChange({
                        ...value,
                        [itemsKey]: nextItems,
                        [fieldKey]: nextItems.join('\n'),
                      });
                    }}
                  >
                    Remove
                  </Button>
                </div>
                {renderFieldExtras(`${fieldKey}.${idx}`)}
              </li>
            ))}
          </ul>
        ) : (
          <p className="task-create-empty-line">No {heading.toLowerCase()} items yet.</p>
        )}
        <div className="task-detail-editor-actions">
          <Button
            variant="secondary"
            size="compact"
            disabled={isLocked(fieldKey)}
            onClick={() => {
              const nextItems = [...items, ''];
              onChange({
                ...value,
                [itemsKey]: nextItems,
                [fieldKey]: nextItems.join('\n'),
              });
            }}
          >
            Add {fieldKey} item
          </Button>
        </div>
      </FormSection>
    );
  };

  const addDraftSubtask = () => {
    const trimmed = draftSubtask.trim();
    if (!trimmed) return;
    onChange({
      ...value,
      subtasks: [
        ...value.subtasks,
        { id: `draft-${Date.now()}-${value.subtasks.length}`, text: trimmed, completed: false, status: 'empty' },
      ],
      draftSubtask: '',
    });
  };

  const addDraftLink = () => {
    const t = draftLinkTitle.trim();
    const u = draftLinkUrl.trim();
    if (!t || !u) return;
    onChange({
      ...value,
      links: [...value.links, { title: t, url: u, type: 'reference' }],
      draftLinkTitle: '',
      draftLinkUrl: '',
    });
  };

  const contentSections: Record<string, ReactNode> = {
    description: (
      <FormSection id="description" heading="Description">
        <label htmlFor="task-create-description" className="sr-only">Description</label>
        <textarea
          id="task-create-description"
          rows={5}
          value={value.description}
          disabled={isLocked('description') || isPlaceholder(value.description)}
          placeholder="What needs doing"
          onChange={event => onChange({ ...value, description: event.target.value })}
        />
        {renderFieldExtras('description')}
      </FormSection>
    ),
    dod: renderBlueprintListSection(
      'dod',
      'Definition of done',
      'definitionOfDone',
      'definitionOfDoneItems',
      value.definitionOfDone,
      'One check per line',
    ),
    constraints: renderBlueprintListSection(
      'constraints',
      'Constraints',
      'constraints',
      'constraintsItems',
      value.constraints,
      'One constraint per line',
    ),
    ...(mode === 'blueprint' ? {
      'verifier-settings': renderBlueprintListSection(
        'verifier-settings',
        'Success criteria',
        'successCriteria',
        'successCriteriaItems',
        value.successCriteria ?? '',
        'One criterion per line',
      ),
    } : {}),
    subtasks: (
      <FormSection id="subtasks" heading="Subtasks">
        {value.subtasks.length ? (
          <ul className="task-create-draft-list">
            {value.subtasks.map((subtask, idx) => (
              <li key={subtask.id} className="blueprint-structured-item">
                <div className="blueprint-structured-row">
                  <span>{subtask.text}</span>
                  <Button
                    variant="secondary"
                    size="compact"
                    disabled={isLocked('subtasks')}
                    onClick={() => onChange({ ...value, subtasks: value.subtasks.filter(item => item.id !== subtask.id) })}
                  >
                    Remove
                  </Button>
                </div>
                {mode === 'blueprint' ? renderFieldExtras(`subtasks.${idx}.text`) : null}
              </li>
            ))}
          </ul>
        ) : <p className="task-create-empty-line">No Subtasks yet.</p>}
        <div className="task-create-inline-add">
          <label className="sr-only" htmlFor="task-create-subtask">Add subtask</label>
          <input
            id="task-create-subtask"
            value={draftSubtask}
            disabled={isLocked('subtasks')}
            placeholder="Add a subtask"
            onChange={event => onChange({ ...value, draftSubtask: event.target.value })}
            onKeyDown={event => {
              if (event.key === 'Enter') {
                event.preventDefault();
                addDraftSubtask();
              }
            }}
          />
          <Button variant="secondary" size="compact" disabled={isLocked('subtasks')} onClick={addDraftSubtask}>
            Add subtask
          </Button>
        </div>
        {renderFieldExtras('subtasks')}
      </FormSection>
    ),
    ...(mode === 'task' ? {
      links: (
        <FormSection id="links" heading="Links">
          {value.links.length ? (
            <ul className="task-create-draft-list">
              {value.links.map(link => (
                <li key={`${link.title}-${link.url}`}>
                  <span>{link.title} · <code>{link.url}</code></span>
                  <Button
                    variant="secondary"
                    size="compact"
                    disabled={isLocked('links')}
                    onClick={() => onChange({ ...value, links: value.links.filter(item => item !== link) })}
                  >
                    Remove
                  </Button>
                </li>
              ))}
            </ul>
          ) : <p className="task-create-empty-line">No Links yet.</p>}
          <div className="task-create-inline-add">
            <label className="sr-only" htmlFor="task-create-link-title">Link title</label>
            <input
              id="task-create-link-title"
              value={draftLinkTitle}
              disabled={isLocked('links')}
              placeholder="Link title"
              onChange={event => onChange({ ...value, draftLinkTitle: event.target.value })}
            />
            <label className="sr-only" htmlFor="task-create-link-url">Link URL</label>
            <input
              id="task-create-link-url"
              value={draftLinkUrl}
              disabled={isLocked('links')}
              placeholder="https://…"
              onChange={event => onChange({ ...value, draftLinkUrl: event.target.value })}
            />
            <Button variant="secondary" size="compact" disabled={isLocked('links')} onClick={addDraftLink}>Add link</Button>
          </div>
          {pickingReport
            ? (
              <ReportSearchPicker
                excludeIds={excludeReportIds}
                doneLabel="Done choosing Reports"
                searchTerm={options.reportSearchTerm}
                onSearchTermChange={options.onReportSearchTermChange}
                searchResults={options.reportSearchResults}
                searching={options.reportsSearching}
                searchError={options.reportsError}
                onPick={report => onChange({
                  ...value,
                  links: [...value.links, { title: report.title, url: `/reports/${report.id}`, type: 'report' }],
                })}
                onDone={() => setPickingReport(false)}
              />
            ) : (
              <div className="task-detail-editor-actions">
                <Button variant="secondary" size="compact" disabled={isLocked('links')} onClick={() => setPickingReport(true)}>Link a Report</Button>
              </div>
            )}
        </FormSection>
      ),
    } : {}),
  };

  const taskVerifierSelectValue = value.verificationNone
    ? VERIFICATION_NONE_SENTINEL
    : (value.verifierPrincipalId ?? '');

  const blueprintVerifierSelectValue = value.verificationNone
    ? VERIFICATION_NONE_SENTINEL
    : value.verifierHandle;

  const emptyRoleProfile: BlueprintRoleProfileFormValue = {
    serviceName: '',
    unitRef: '',
    personality: '',
    model: '',
    effort: '',
    executionProfile: null,
  };

  const renderBlueprintRoleCard = (cfg: {
    roleKey: 'implementer' | 'shepherd' | 'verifier';
    heading: string;
    hint: string;
    emptyConnectorLabel: string;
    identityControl: ReactNode;
    identityExtrasKey: string;
    hideExecutionSettings?: boolean;
    hiddenExecutionNote?: string;
    profile: BlueprintRoleProfileFormValue;
    onProfileChange: (next: BlueprintRoleProfileFormValue) => void;
    descriptor?: ConnectorDescriptor | null;
    descriptorLoading?: boolean;
    descriptorError?: string | null;
    fieldKeys: {
      service: string;
      unitRef: string;
      model: string;
      effort: string;
      personality: string;
      optionPrefix: string;
      paramPrefix: string;
      unitInputPrefix: string;
    };
  }) => {
    const {
      roleKey,
      heading,
      hint,
      emptyConnectorLabel,
      identityControl,
      identityExtrasKey,
      hideExecutionSettings = false,
      hiddenExecutionNote,
      profile,
      onProfileChange,
      descriptor,
      descriptorLoading,
      descriptorError,
      fieldKeys,
    } = cfg;
    const roleHasConnector = Boolean(profile.serviceName);
    const serviceParameterized = isPlaceholder(profile.serviceName);
    const allUnits = descriptor?.units ?? [];
    const declaredUnits = allUnits.filter(u => !Array.isArray(u.roles) || u.roles.length === 0 || u.roles.includes(roleKey));
    const activeUnit = allUnits.find(u => u.unitRef === profile.unitRef) ?? null;
    const unitInputs = activeUnit?.inputs ?? [];

    const setUnitInput = (inputKey: string, nextVal: string | number | boolean | undefined) => {
      const baseExec = profile.executionProfile ?? {
        serviceId: profile.serviceName,
        options: {},
      };
      const nextInputs = { ...(baseExec.unitInputs ?? {}) };
      if (nextVal === undefined) delete nextInputs[inputKey];
      else nextInputs[inputKey] = nextVal;
      const nextExec = { ...baseExec };
      if (Object.keys(nextInputs).length > 0) nextExec.unitInputs = nextInputs;
      else delete nextExec.unitInputs;
      onProfileChange({ ...profile, executionProfile: nextExec });
    };

    return (
      <section key={roleKey} className="task-role-profile task-role-card" aria-label={`${heading} role`}>
        <div className="task-role-card-header">
          <h4>{heading}</h4>
          <p className="task-role-card-hint">{hint}</p>
        </div>

        <div className="task-role-identity">
          <div className="task-detail-ai-field">
            {identityControl}
            {renderFieldExtras(identityExtrasKey)}
          </div>
        </div>

        <div className="task-role-execution">
          <span className="task-role-section-label">Execution options</span>
          {hideExecutionSettings ? (
            <p className="task-detail-hint">{hiddenExecutionNote}</p>
          ) : (
            <div className="task-create-rail-fields">
              <div className="task-detail-ai-field">
                <label>{`${heading} Connector`}
                  <ConnectorTreePicker
                    aria-label={`${heading} Connector`}
                    value={profile.serviceName}
                    connectors={connectors}
                    principals={principals}
                    viewerPrincipal={options.viewerPrincipal ?? null}
                    valueFor={c => c.name}
                    emptyLabel={emptyConnectorLabel}
                    trailingOptions={
                      profile.serviceName && !connectors.some(c => c.name === profile.serviceName)
                        ? [{
                            value: profile.serviceName,
                            label: PLACEHOLDER_RE.test(profile.serviceName)
                              ? `Parameter ${profile.serviceName}`
                              : profile.serviceName,
                          }]
                        : []
                    }
                    disabled={isLocked(fieldKeys.service) || serviceParameterized}
                    onChange={serviceName => {
                      if (serviceName === profile.serviceName) return;
                      if (!serviceName) {
                        onProfileChange({
                          ...profile,
                          serviceName: '',
                          unitRef: '',
                          executionProfile: null,
                        });
                        return;
                      }
                      const matched = connectors.find(c => c.name === serviceName || c.slug === serviceName);
                      onProfileChange({
                        ...profile,
                        serviceName,
                        unitRef: '',
                        executionProfile: {
                          serviceId: matched?.id ?? serviceName,
                          ...(matched?.currentDescriptorVersion != null ? { descriptorVersion: matched.currentDescriptorVersion } : {}),
                          options: {},
                        },
                      });
                    }}
                  />
                </label>
                {renderFieldExtras(fieldKeys.service)}
              </div>

              {roleHasConnector && !serviceParameterized && (
                <>
                  <div className="task-detail-ai-field">
                    <label>{`${heading} unit (optional)`}
                      {declaredUnits.length > 0 && !isPlaceholder(profile.unitRef) ? (
                        <Select
                          aria-label={`${heading} unit`}
                          value={profile.unitRef}
                          disabled={isLocked(fieldKeys.unitRef)}
                          onChange={event => {
                            const nextUnitRef = event.target.value;
                            const baseExec = profile.executionProfile
                              ? { ...profile.executionProfile }
                              : undefined;
                            if (baseExec && nextUnitRef !== profile.unitRef) delete baseExec.unitInputs;
                            onProfileChange({
                              ...profile,
                              unitRef: nextUnitRef,
                              ...(baseExec ? { executionProfile: baseExec } : {}),
                            });
                          }}
                        >
                          <option value="">Default (none)</option>
                          {declaredUnits.map(unit => (
                            <option key={unit.unitRef} value={unit.unitRef}>
                              {unit.title || unit.label ? `${unit.title || unit.label} (${unit.unitRef})` : unit.unitRef}
                            </option>
                          ))}
                          {profile.unitRef && !declaredUnits.some(u => u.unitRef === profile.unitRef) && (
                            <option value={profile.unitRef}>{profile.unitRef}</option>
                          )}
                        </Select>
                      ) : (
                        <input
                          aria-label={`${heading} unit`}
                          value={profile.unitRef}
                          disabled={isLocked(fieldKeys.unitRef) || isPlaceholder(profile.unitRef)}
                          placeholder="A unit the Connector declares"
                          onChange={event => onProfileChange({ ...profile, unitRef: event.target.value })}
                        />
                      )}
                    </label>
                    {renderFieldExtras(fieldKeys.unitRef)}
                  </div>

                  {unitInputs.length > 0 && !isPlaceholder(profile.unitRef) && (
                    <div className="execution-profile-editor">
                      {unitInputs.map(inputField => (
                        <div key={inputField.key} className="execution-profile-option">
                          <DescriptorFieldControl
                            field={inputField}
                            raw={profile.executionProfile?.unitInputs?.[inputField.key]}
                            onSet={nextVal => setUnitInput(inputField.key, nextVal)}
                            idPrefix={`bp-role-${roleKey}-unit-input`}
                            disabled={isLocked('defaults.executionProfile') || isLocked(fieldKeys.service)}
                          />
                          {renderFieldExtras(`${fieldKeys.unitInputPrefix}.${inputField.key}`)}
                        </div>
                      ))}
                    </div>
                  )}

                  <ExecutionProfileEditor
                    idPrefix={`bp-role-${roleKey}`}
                    value={profile.executionProfile}
                    onChange={executionProfile => onProfileChange({ ...profile, executionProfile })}
                    connectors={connectors}
                    connectorsLoading={options.connectorsLoading}
                    connectorsError={options.connectorsError}
                    descriptor={descriptor}
                    descriptorLoading={descriptorLoading}
                    descriptorError={descriptorError}
                    hideServiceSelect={true}
                    showUnitPicker={false}
                    disabled={isLocked('defaults.executionProfile') || isLocked(fieldKeys.service)}
                    renderOptionAdornment={
                      fieldAdornment
                        ? (optionKey, paramKey) =>
                            fieldAdornment(
                              paramKey
                                ? `${fieldKeys.paramPrefix}.${optionKey}.${paramKey}`
                                : `${fieldKeys.optionPrefix}.${optionKey}`,
                            )
                        : undefined
                    }
                  />
                </>
              )}

              <div className="task-detail-ai-field">
                <label>{`${heading} model`}
                  <ModelInput
                    ariaLabel={`${heading} model`}
                    value={profile.model}
                    disabled={isLocked(fieldKeys.model) || isPlaceholder(profile.model)}
                    onChange={model => onProfileChange({ ...profile, model })}
                  />
                </label>
                {renderFieldExtras(fieldKeys.model)}
              </div>

              <div className="task-detail-ai-field">
                <label>{`${heading} effort`}
                  <ThinkingSelect
                    ariaLabel={`${heading} effort`}
                    value={profile.effort}
                    disabled={isLocked(fieldKeys.effort) || isPlaceholder(profile.effort)}
                    onChange={effort => onProfileChange({ ...profile, effort })}
                  />
                </label>
                {renderFieldExtras(fieldKeys.effort)}
              </div>

              <div className="task-detail-ai-field">
                <label>{`${heading} personality`}
                  <PersonalitySelect
                    ariaLabel={`${heading} personality`}
                    personalities={personalities}
                    value={profile.personality}
                    valueKey="slug"
                    disabled={isLocked(fieldKeys.personality) || isPlaceholder(profile.personality)}
                    onChange={personality => onProfileChange({ ...profile, personality })}
                  />
                </label>
                {renderFieldExtras(fieldKeys.personality)}
              </div>
            </div>
          )}
        </div>
      </section>
    );
  };

  const railSections: Record<string, ReactNode> = {
    placement: (
      <section className="task-detail-rail-group">
        <h3>Placement</h3>
        <div className="task-create-rail-fields">
          {mode === 'task' && (
            <label>Project
              <ProjectSelect
                projects={projects}
                value={currentProject?.id ?? ''}
                disabled={isLocked('project')}
                onChange={projectId => {
                  const selected = projects.find(project => project.id === projectId);
                  onChange({
                    ...value,
                    projectName: selected?.name ?? '',
                    phaseId: '',
                    verifierPrincipalId: null,
                    executionWarrantId: null,
                  });
                }}
              />
              {renderFieldExtras('project')}
            </label>
          )}
          <div className="task-detail-ai-field">
            <label>Phase
              <PhaseSelect
                projectId={mode === 'blueprint' ? 'blueprint' : (currentProject?.id || null)}
                value={value.phaseId}
                options={phases}
                allowNoProject={mode === 'blueprint'}
                emptyLabel={mode === 'blueprint' ? 'No phase' : undefined}
                currentPhase={null}
                disabled={isLocked('phase') || isPlaceholder(value.phaseId)}
                onChange={nextPhaseId => onChange({ ...value, phaseId: nextPhaseId })}
              />
            </label>
            {renderFieldExtras('phase')}
          </div>
          <div className="task-detail-ai-field">
            <label>Tags
              <TagsInput
                value={value.tags}
                disabled={isLocked('tags')}
                onChange={tags => onChange({ ...value, tags })}
              />
            </label>
            {renderFieldExtras('tags')}
          </div>
          {mode === 'task' && (
            <label>Due
              <DueAtInput
                value={typeof value.dueAt === 'string' ? value.dueAt : null}
                refusal={dueRefusal}
                disabled={isLocked('dueAt')}
                onChange={dueAt => onChange({ ...value, dueAt })}
              />
              {renderFieldExtras('dueAt')}
            </label>
          )}
        </div>
      </section>
    ),
    people: null,
    execution: null,
    ...(mode === 'task' ? {
      'role-assignee': (() => {
        const currentConnectorPrincipal = value.executionProfile?.serviceId
          ? connectors.find(c => c.id === value.executionProfile?.serviceId)?.principalId ?? ''
          : '';
        const workerValue = currentConnectorPrincipal || (value.intendedAssigneePrincipalId ?? '');
        const baseDraft: RoleProfileDraft = value.roleProfiles?.implementer ?? {
          ...EMPTY_ROLE_PROFILE_DRAFT,
          execution: value.executionProfile,
          unitRef: value.executionProfile?.unitRef ?? '',
          unitInputs: value.executionProfile?.unitInputs ?? {},
          model: value.model,
          effort: value.thinking,
          personalityId: value.personalityId,
        };
        const workerDraft: RoleProfileDraft = {
          ...baseDraft,
          execution: value.executionProfile ?? baseDraft.execution,
        };
        return (
          <TaskCreateRoleTile
            role="implementer"
            hint="Executes the task and produces deliverables"
            executorValue={workerValue}
            onExecutorChange={(nextId, resolution) => {
              if (resolution.kind === 'connector' && resolution.connector) {
                const conn = resolution.connector;
                const nextExecution: TaskExecutionProfile = {
                  serviceId: conn.id,
                  ...(typeof conn.currentDescriptorVersion === 'number'
                    ? { descriptorVersion: conn.currentDescriptorVersion }
                    : {}),
                  options: {},
                };
                onChange({
                  ...value,
                  intendedAssigneePrincipalId: null,
                  executionProfile: nextExecution,
                  executionWarrantId: null,
                  model: '',
                  thinking: '',
                  personalityId: '',
                  roleProfiles: {
                    ...(value.roleProfiles || {}),
                    implementer: {
                      ...EMPTY_ROLE_PROFILE_DRAFT,
                      execution: nextExecution,
                    },
                  },
                });
              } else {
                const nextRoleProfiles = { ...(value.roleProfiles || {}) };
                delete nextRoleProfiles.implementer;
                onChange({
                  ...value,
                  intendedAssigneePrincipalId: nextId || null,
                  executionProfile: null,
                  executionWarrantId: null,
                  model: '',
                  thinking: '',
                  personalityId: '',
                  roleProfiles: nextRoleProfiles,
                });
              }
            }}
            principals={principals}
            connectors={connectors}
            viewerPrincipal={options.viewerPrincipal ?? null}
            allowGroups
            leadingOptions={[{ value: '', label: 'Anyone who may take it' }]}
            executorDisabled={isLocked('intendedAssigneePrincipalId') || isLocked('defaults.executionProfile')}
            draft={workerDraft}
            onDraftChange={(nextDraft) => {
              onChange({
                ...value,
                executionProfile: nextDraft.execution,
                model: nextDraft.model,
                thinking: nextDraft.effort,
                personalityId: nextDraft.personalityId,
                roleProfiles: {
                  ...(value.roleProfiles || {}),
                  implementer: nextDraft,
                },
              });
            }}
            personalities={personalities}
            descriptor={options.descriptor}
            descriptorLoading={options.descriptorLoading}
            descriptorError={options.descriptorError}
            warrantId={value.executionWarrantId}
            onWarrantChange={(nextWarrantId) => {
              onChange({ ...value, executionWarrantId: nextWarrantId });
            }}
            warrantSuggestions={(options.warrantSuggestions || []).map(w => ({
              id: w.id,
              name: w.name,
              status: w.status,
              expiresAt: w.expiresAt,
              holderHandle: w.holderHandle,
            }))}
            warrantSuggestionsLoading={options.warrantSuggestionsLoading}
            scopeProjectId={currentProject?.id ?? null}
            scopePhaseId={value.phaseId || null}
          />
        );
      })(),
      'role-shepherd': (() => {
        const shepherdDraft = value.roleProfiles?.shepherd ?? EMPTY_ROLE_PROFILE_DRAFT;
        return (
          <TaskCreateRoleTile
            role="shepherd"
            hint="Guides progress and clears blockers"
            executorValue={value.shepherdPrincipalId ?? ''}
            onExecutorChange={(nextId, resolution) => {
              if (resolution.kind === 'connector' && resolution.connector) {
                const conn = resolution.connector;
                const nextDraft: RoleProfileDraft = {
                  ...EMPTY_ROLE_PROFILE_DRAFT,
                  execution: {
                    serviceId: conn.id,
                    ...(typeof conn.currentDescriptorVersion === 'number'
                      ? { descriptorVersion: conn.currentDescriptorVersion }
                      : {}),
                    options: {},
                  },
                };
                onChange({
                  ...value,
                  shepherdPrincipalId: nextId,
                  shepherdWarrantId: null,
                  roleProfiles: {
                    ...(value.roleProfiles || {}),
                    shepherd: nextDraft,
                  },
                });
              } else {
                const nextRoleProfiles = { ...(value.roleProfiles || {}) };
                delete nextRoleProfiles.shepherd;
                onChange({
                  ...value,
                  shepherdPrincipalId: nextId || null,
                  shepherdWarrantId: null,
                  roleProfiles: nextRoleProfiles,
                });
              }
            }}
            principals={principals}
            connectors={connectors}
            viewerPrincipal={options.viewerPrincipal ?? null}
            allowGroups
            leadingOptions={[{ value: '', label: 'Default (inherit Phase/Project or none)' }]}
            executorDisabled={isLocked('shepherdPrincipalId')}
            draft={shepherdDraft}
            onDraftChange={(nextDraft) => {
              onChange({
                ...value,
                roleProfiles: {
                  ...(value.roleProfiles || {}),
                  shepherd: nextDraft,
                },
              });
            }}
            personalities={personalities}
            warrantId={value.shepherdWarrantId ?? null}
            onWarrantChange={(nextWarrantId) => {
              const curr = value.roleProfiles?.shepherd ?? EMPTY_ROLE_PROFILE_DRAFT;
              onChange({
                ...value,
                shepherdWarrantId: nextWarrantId,
                roleProfiles: {
                  ...(value.roleProfiles || {}),
                  shepherd: { ...curr, warrantId: nextWarrantId },
                },
              });
            }}
            scopeProjectId={currentProject?.id ?? null}
            scopePhaseId={value.phaseId || null}
          />
        );
      })(),
      'role-verifier': (() => {
        const verifierDraft = value.roleProfiles?.verifier ?? EMPTY_ROLE_PROFILE_DRAFT;
        return (
          <TaskCreateRoleTile
            role="verifier"
            hint="Checks completed work before acceptance"
            executorValue={taskVerifierSelectValue}
            onExecutorChange={(nextId, resolution) => {
              if (nextId === VERIFICATION_NONE_SENTINEL) {
                const nextRoleProfiles = { ...(value.roleProfiles || {}) };
                delete nextRoleProfiles.verifier;
                onChange({
                  ...value,
                  verificationNone: true,
                  verifierPrincipalId: null,
                  verifierWarrantId: null,
                  roleProfiles: nextRoleProfiles,
                });
              } else if (resolution.kind === 'connector' && resolution.connector) {
                const conn = resolution.connector;
                const nextDraft: RoleProfileDraft = {
                  ...EMPTY_ROLE_PROFILE_DRAFT,
                  execution: {
                    serviceId: conn.id,
                    ...(typeof conn.currentDescriptorVersion === 'number'
                      ? { descriptorVersion: conn.currentDescriptorVersion }
                      : {}),
                    options: {},
                  },
                };
                onChange({
                  ...value,
                  verificationNone: false,
                  verifierPrincipalId: nextId,
                  verifierWarrantId: null,
                  roleProfiles: {
                    ...(value.roleProfiles || {}),
                    verifier: nextDraft,
                  },
                });
              } else {
                const nextRoleProfiles = { ...(value.roleProfiles || {}) };
                delete nextRoleProfiles.verifier;
                onChange({
                  ...value,
                  verificationNone: false,
                  verifierPrincipalId: nextId || null,
                  verifierWarrantId: null,
                  roleProfiles: nextRoleProfiles,
                });
              }
            }}
            principals={principals}
            connectors={connectors}
            viewerPrincipal={options.viewerPrincipal ?? null}
            candidates={taskDefaultVerifierCandidates}
            allowGroups
            leadingOptions={[{ value: '', label: inheritedDefaultLabel }]}
            trailingOptions={[{ value: VERIFICATION_NONE_SENTINEL, label: 'No verification (finish completes Task)' }]}
            labelFor={principal => taskDefaultVerifierLabels.get(principal.id) ?? (principal.displayName || principal.handle)}
            executorDisabled={isLocked('verifierPrincipalId')}
            draft={verifierDraft}
            onDraftChange={(nextDraft) => {
              onChange({
                ...value,
                roleProfiles: {
                  ...(value.roleProfiles || {}),
                  verifier: nextDraft,
                },
              });
            }}
            personalities={personalities}
            warrantId={value.verifierWarrantId ?? null}
            onWarrantChange={(nextWarrantId) => {
              const curr = value.roleProfiles?.verifier ?? EMPTY_ROLE_PROFILE_DRAFT;
              onChange({
                ...value,
                verifierWarrantId: nextWarrantId,
                roleProfiles: {
                  ...(value.roleProfiles || {}),
                  verifier: { ...curr, warrantId: nextWarrantId },
                },
              });
            }}
            scopeProjectId={currentProject?.id ?? null}
            scopePhaseId={value.phaseId || null}
          />
        );
      })(),
      advanced: (
        <section className="task-detail-rail-group">
          <h3>Advanced</h3>
          <div className="task-create-rail-fields">
            <div className="task-detail-ai-field">
              <label htmlFor="task-create-max-run-retries">Max run retries</label>
              <input
                id="task-create-max-run-retries"
                type="number"
                min={0}
                max={20}
                placeholder="3"
                value={value.maxRunRetries ?? ''}
                disabled={isLocked('maxRunRetries')}
                onChange={event => {
                  const raw = event.target.value;
                  if (raw === '') {
                    onChange({ ...value, maxRunRetries: undefined });
                    return;
                  }
                  const num = Number(raw);
                  onChange({ ...value, maxRunRetries: Number.isFinite(num) ? Math.min(20, Math.max(0, Math.round(num))) : 3 });
                }}
              />
            </div>
          </div>
        </section>
      ),
    } : {}),
    ...(mode === 'blueprint' ? {
      'role-execution': (
        <section className="task-detail-rail-group task-role-profiles" aria-labelledby="bp-role-execution-heading">
          <h3 id="bp-role-execution-heading">Execution &amp; Roles</h3>
          {renderBlueprintRoleCard({
            roleKey: 'implementer',
            heading: 'Worker',
            hint: 'Executes the task and produces deliverables',
            emptyConnectorLabel: 'Basic (no Connector)',
            identityExtrasKey: 'roles.intendedAssignee',
            identityControl: (
              <label>Worker
                <IdentityPicker
                  aria-label="Worker"
                  value={value.intendedAssigneeHandle ?? ''}
                  disabled={isLocked('roles.intendedAssignee') || isPlaceholder(value.intendedAssigneeHandle)}
                  onChange={next => onChange({ ...value, intendedAssigneeHandle: next })}
                  leadingOptions={[{ value: '', label: 'Anyone who may take it' }]}
                  candidates={blueprintPrincipals}
                  context={principals}
                  valueFor={principal => principal.handle}
                  labelFor={principal => `${principalDisplayLabel(principal, principal.id)} (@${principal.handle})`}
                  trailingOptions={value.intendedAssigneeHandle && !blueprintPrincipals.some(p => p.handle === value.intendedAssigneeHandle)
                    ? [{ value: value.intendedAssigneeHandle, label: PLACEHOLDER_RE.test(value.intendedAssigneeHandle) ? `Parameter ${value.intendedAssigneeHandle}` : `@${value.intendedAssigneeHandle}` }]
                    : []}
                />
              </label>
            ),
            profile: {
              serviceName: value.implementerServiceName,
              unitRef: value.implementerUnitRef ?? '',
              personality: value.personalityId,
              model: value.model,
              effort: value.thinking,
              executionProfile: value.executionProfile,
            },
            onProfileChange: next => onChange({
              ...value,
              implementerServiceName: next.serviceName,
              implementerUnitRef: next.unitRef,
              personalityId: next.personality,
              model: next.model,
              thinking: next.effort,
              executionProfile: next.executionProfile,
            }),
            descriptor: options.descriptor,
            descriptorLoading: options.descriptorLoading,
            descriptorError: options.descriptorError,
            fieldKeys: {
              service: 'defaults.executionProfile.service',
              unitRef: 'defaults.executionProfile.unitRef',
              model: 'defaults.model',
              effort: 'thinking',
              personality: 'defaults.personality',
              optionPrefix: 'defaults.executionProfile.options',
              paramPrefix: 'defaults.executionProfile.parameters',
              unitInputPrefix: 'defaults.executionProfile.unitInputs',
            },
          })}
          {renderBlueprintRoleCard({
            roleKey: 'shepherd',
            heading: 'Shepherd',
            hint: 'Guides progress and clears blockers',
            emptyConnectorLabel: 'None (inherit / unassigned)',
            identityExtrasKey: 'roles.shepherd',
            identityControl: (
              <label>Shepherd
                <IdentityPicker
                  aria-label="Shepherd"
                  value={value.shepherdHandle}
                  disabled={isLocked('roles.shepherd') || isPlaceholder(value.shepherdHandle)}
                  onChange={next => onChange({ ...value, shepherdHandle: next })}
                  leadingOptions={[{ value: '', label: 'Unassigned' }]}
                  candidates={blueprintPrincipals}
                  context={principals}
                  valueFor={principal => principal.handle}
                  labelFor={principal => `${principalDisplayLabel(principal, principal.id)} (@${principal.handle})`}
                  trailingOptions={value.shepherdHandle && !blueprintPrincipals.some(p => p.handle === value.shepherdHandle)
                    ? [{ value: value.shepherdHandle, label: PLACEHOLDER_RE.test(value.shepherdHandle) ? `Parameter ${value.shepherdHandle}` : `@${value.shepherdHandle}` }]
                    : []}
                />
              </label>
            ),
            profile: value.shepherdProfile ?? emptyRoleProfile,
            onProfileChange: next => onChange({ ...value, shepherdProfile: next }),
            descriptor: options.shepherdDescriptor,
            descriptorLoading: options.shepherdDescriptorLoading,
            descriptorError: options.shepherdDescriptorError,
            fieldKeys: {
              service: 'roleProfiles.shepherd.service',
              unitRef: 'roleProfiles.shepherd.unitRef',
              model: 'roleProfiles.shepherd.model',
              effort: 'roleProfiles.shepherd.effort',
              personality: 'roleProfiles.shepherd.personality',
              optionPrefix: 'roleProfiles.shepherd.executionProfile.options',
              paramPrefix: 'roleProfiles.shepherd.executionProfile.parameters',
              unitInputPrefix: 'roleProfiles.shepherd.executionProfile.unitInputs',
            },
          })}
          {renderBlueprintRoleCard({
            roleKey: 'verifier',
            heading: 'Verifier',
            hint: 'Checks completed work before acceptance',
            emptyConnectorLabel: 'None (inherit / unassigned)',
            identityExtrasKey: 'roles.verifier',
            hideExecutionSettings: value.verificationNone,
            hiddenExecutionNote: 'No verification — finishing this Task marks it completed without a Verifier profile.',
            identityControl: (
              <label>Verifier
                <IdentityPicker
                  aria-label="Verifier"
                  value={blueprintVerifierSelectValue}
                  disabled={isLocked('roles.verifier') || isPlaceholder(value.verifierHandle)}
                  leadingOptions={[{ value: '', label: 'Unassigned' }]}
                  candidates={blueprintPrincipals}
                  context={principals}
                  valueFor={principal => principal.handle}
                  labelFor={principal => `${principalDisplayLabel(principal, principal.id)} (@${principal.handle})`}
                  trailingOptions={[
                    ...(value.verifierHandle && !blueprintPrincipals.some(p => p.handle === value.verifierHandle)
                      ? [{ value: value.verifierHandle, label: PLACEHOLDER_RE.test(value.verifierHandle) ? `Parameter ${value.verifierHandle}` : `@${value.verifierHandle}` }]
                      : []),
                    { value: VERIFICATION_NONE_SENTINEL, label: 'No verification (finish completes Task)' },
                  ]}
                  onChange={next => {
                    if (next === VERIFICATION_NONE_SENTINEL) {
                      onChange({ ...value, verificationNone: true, verifierHandle: '', verifierProfile: emptyRoleProfile });
                    } else {
                      onChange({ ...value, verificationNone: false, verifierHandle: next });
                    }
                  }}
                />
              </label>
            ),
            profile: value.verifierProfile ?? emptyRoleProfile,
            onProfileChange: next => onChange({ ...value, verifierProfile: next }),
            descriptor: options.verifierDescriptor,
            descriptorLoading: options.verifierDescriptorLoading,
            descriptorError: options.verifierDescriptorError,
            fieldKeys: {
              service: 'roleProfiles.verifier.service',
              unitRef: 'roleProfiles.verifier.unitRef',
              model: 'roleProfiles.verifier.model',
              effort: 'roleProfiles.verifier.effort',
              personality: 'roleProfiles.verifier.personality',
              optionPrefix: 'roleProfiles.verifier.executionProfile.options',
              paramPrefix: 'roleProfiles.verifier.executionProfile.parameters',
              unitInputPrefix: 'roleProfiles.verifier.executionProfile.unitInputs',
            },
          })}
        </section>
      ),
      'dates-counters': (
        <section className="task-detail-rail-group">
          <h3>Retries</h3>
          <div className="task-create-rail-fields">
            <div className="task-detail-ai-field">
              <label htmlFor="task-blueprint-max-retries">Max retries</label>
              <input
                id="task-blueprint-max-retries"
                type={isPlaceholder(value.maxRetries) ? 'text' : 'number'}
                min={1}
                max={10}
                placeholder="3"
                value={value.maxRetries ?? ''}
                disabled={isLocked('defaults.maxRetries') || isPlaceholder(value.maxRetries)}
                onChange={event => {
                  const raw = event.target.value;
                  if (raw === '') {
                    onChange({ ...value, maxRetries: undefined });
                    return;
                  }
                  const num = Number(raw);
                  onChange({
                    ...value,
                    maxRetries: Number.isFinite(num) ? Math.min(10, Math.max(1, Math.round(num))) : 3,
                  });
                }}
              />
              {renderFieldExtras('defaults.maxRetries')}
            </div>
          </div>
        </section>
      ),
    } : {}),
  };

  return (
    <>
      <header className="task-detail-page-header" aria-label={mode === 'blueprint' ? 'Blueprint Task' : 'New Task'}>
        {backLink}
        <div className="task-detail-heading">
          <h1 className="sr-only">{mode === 'blueprint' ? 'Blueprint Task' : 'New Task'}</h1>
          <div className="task-detail-title-editor">
            <label htmlFor="task-create-title" className="sr-only">Title</label>
            <input
              id="task-create-title"
              ref={titleRef}
              value={value.title}
              disabled={isLocked('title') || isPlaceholder(value.title)}
              placeholder="Task title"
              onChange={event => onChange({ ...value, title: event.target.value })}
            />
            {renderFieldExtras('title')}
          </div>
        </div>
        <div className="task-detail-page-header-controls">
          <div className="task-detail-ai-field">
            <label>Status
              <StatusSelect
                value={value.status}
                includeArchived={false}
                allowedStatuses={mode === 'blueprint' ? BLUEPRINT_STATUS_OPTIONS : undefined}
                disabled={isLocked('status')}
                onChange={status => onChange({ ...value, status })}
              />
            </label>
            {renderFieldExtras('status')}
          </div>
          <div className="task-detail-ai-field">
            <label>Priority
              <PrioritySelect
                value={value.priority}
                disabled={isLocked('priority') || isPlaceholder(value.priority)}
                onChange={priority => onChange({ ...value, priority })}
              />
            </label>
            {renderFieldExtras('priority')}
          </div>
          {headerActions}
        </div>
        {mode === 'task' && value.status === 'stuck' ? (
          <label className="task-create-blocked">Stuck reason
            <input
              aria-label="Stuck reason"
              value={value.blockedReason}
              onChange={event => onChange({ ...value, blockedReason: event.target.value })}
            />
          </label>
        ) : null}
        {formError ? <p className="task-detail-inline-error" role="alert">{formError}</p> : null}
      </header>
      <div className="task-detail-layout" data-create-mode="true">
        <aside className="task-detail-left-rail" aria-labelledby="task-create-details-heading">
          <h2 id="task-create-details-heading" className="task-create-details-heading">Details</h2>
          {taskDetailSectionsFor('left-rail').map(descriptor => (
            <div key={descriptor.id}>{descriptor.render({} as Task, { sections: railExtras ? { ...railSections, ...railExtras } : railSections })}</div>
          ))}
        </aside>
        <div className="task-detail-work" role="region" id="task-detail-work" aria-label={mode === 'blueprint' ? 'Blueprint Task content' : 'New Task content'}>
          {taskDetailSectionsFor('content').map(descriptor => (
            <div key={descriptor.id}>{descriptor.render({} as Task, { sections: contentSections })}</div>
          ))}
        </div>
      </div>
    </>
  );
}
