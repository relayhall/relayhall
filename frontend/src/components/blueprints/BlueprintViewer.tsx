import { useMemo, useState } from 'react';
import { ArrowLeft, ChevronDown, ChevronUp, Eye, Maximize2, Minimize2 } from 'lucide-react';
import type { BlueprintDetail } from '../../types/blueprint';
import { Button } from '../Button';
import { BlueprintMap } from './BlueprintMap';
import { BlueprintReferencesPanel } from './BlueprintReferencesPanel';
import { computeHighlightedNodeKeys, computeMustFillNodeCounts } from './blueprintUseModel';
import {
  buildBlueprintSequence,
  buildGateShowDetails,
  buildTaskShowDetails,
  classifyParameters,
  inspectFieldValue,
  type ClassifiedParameter,
  type InspectedFieldValue,
} from './blueprintShowModel';
import './BlueprintViewer.css';

export interface BlueprintViewerProps {
  blueprint: BlueprintDetail;
  onBack: () => void;
}

function ClassificationBadge({
  classification,
  label,
}: {
  classification: InspectedFieldValue['classification'];
  label: string;
}) {
  return (
    <span className={`blueprint-viewer-badge blueprint-viewer-badge--${classification}`}>
      {label}
    </span>
  );
}

function InspectedFieldBlock({
  label,
  field,
  emptyFallback = 'None',
}: {
  label: string;
  field: InspectedFieldValue | null;
  emptyFallback?: string;
}) {
  if (!field || !field.rawText) {
    return (
      <div className="blueprint-viewer-field">
        <div className="blueprint-viewer-field-head">
          <span className="blueprint-viewer-field-label">{label}</span>
        </div>
        <p className="blueprint-viewer-field-empty">{emptyFallback}</p>
      </div>
    );
  }

  return (
    <div className="blueprint-viewer-field">
      <div className="blueprint-viewer-field-head">
        <span className="blueprint-viewer-field-label">{label}</span>
        <ClassificationBadge
          classification={field.classification}
          label={field.classificationLabel}
        />
      </div>
      <div className="blueprint-viewer-field-value">{field.rawText}</div>
      {field.parameters.length > 0 && (
        <ul className="blueprint-viewer-param-hints">
          {field.parameters.map(param => (
            <li key={param.key}>
              <code>{`{{${param.key}}}`}</code> — <strong>{param.classificationLabel}</strong>
              {' '}({param.type})
              {param.classification === 'optional-input' && (
                <span>
                  {' · '}
                  {param.defaultDisplay !== null ? `Default: ${param.defaultDisplay}` : 'No default'}
                </span>
              )}
              {param.constraintsSummary && <span> · {param.constraintsSummary}</span>}
              {param.promptText && param.promptText !== param.label && (
                <span> · Prompt: {param.promptText}</span>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function BlueprintViewer({ blueprint, onBack }: BlueprintViewerProps) {
  const doc = blueprint.document;
  const [selectedNodeKey, setSelectedNodeKey] = useState<string | null>(null);
  const [focusedParamKey, setFocusedParamKey] = useState<string | null>(null);
  const [inspectorExpanded, setInspectorExpanded] = useState(false);
  const [showSequencePanel, setShowSequencePanel] = useState(true);

  const classifiedParams = useMemo<ClassifiedParameter[]>(
    () => classifyParameters(doc, blueprint.parameters),
    [doc, blueprint.parameters],
  );

  const paramByKey = useMemo(() => {
    const map = new Map<string, ClassifiedParameter>();
    for (const p of classifiedParams) map.set(p.key, p);
    return map;
  }, [classifiedParams]);

  const effectiveParameters = useMemo(
    () => (blueprint.parameters.length > 0 ? blueprint.parameters : (doc.parameters ?? [])),
    [blueprint.parameters, doc.parameters],
  );

  const mustFillCounts = useMemo(
    () => computeMustFillNodeCounts(doc, effectiveParameters, {}),
    [doc, effectiveParameters],
  );

  const highlightedNodeKeys = useMemo(
    () => computeHighlightedNodeKeys(doc, focusedParamKey),
    [doc, focusedParamKey],
  );

  const sequenceSteps = useMemo(() => buildBlueprintSequence(doc), [doc]);

  const selectedTask = useMemo(
    () => (selectedNodeKey ? buildTaskShowDetails(selectedNodeKey, doc, paramByKey) : null),
    [selectedNodeKey, doc, paramByKey],
  );

  const selectedGate = useMemo(
    () => (selectedNodeKey ? buildGateShowDetails(selectedNodeKey, doc, paramByKey) : null),
    [selectedNodeKey, doc, paramByKey],
  );

  const targetSummary = useMemo(() => {
    if (doc.target?.mode === 'existing-project') {
      return inspectFieldValue(
        typeof doc.target.project === 'string' && doc.target.project
          ? doc.target.project
          : 'Existing Project (chosen at use)',
        paramByKey,
      );
    }
    const projectObj =
      doc.target?.project && typeof doc.target.project === 'object'
        ? (doc.target.project as Record<string, unknown>)
        : {};
    return inspectFieldValue(
      typeof projectObj.name === 'string' && projectObj.name ? projectObj.name : blueprint.name,
      paramByKey,
    );
  }, [doc.target, blueprint.name, paramByKey]);

  const requiredCount = classifiedParams.filter(p => p.classification === 'required-input').length;
  const optionalCount = classifiedParams.filter(p => p.classification === 'optional-input').length;
  const taskCount = doc.tasks?.length ?? 0;
  const gateCount = doc.humanGates?.length ?? 0;
  const phaseCount = doc.phases?.length ?? 0;
  const depCount = doc.dependencies?.length ?? 0;

  return (
    <section className="blueprint-viewer" aria-label={`Show blueprint: ${blueprint.name}`}>
      <header className="blueprint-viewer-header">
        <div className="blueprint-viewer-title-block">
          <div className="blueprint-viewer-title-row">
            <Button
              variant="secondary"
              size="compact"
              icon={<ArrowLeft size={16} aria-hidden="true" />}
              onClick={onBack}
            >
              Back to version detail
            </Button>
            <h2>{blueprint.name}</h2>
            <span className="blueprint-badge blueprint-badge--version">v{blueprint.version}</span>
            <span className={`blueprint-badge blueprint-badge--status blueprint-badge--${blueprint.status}`}>
              {blueprint.status}
            </span>
            <span className="blueprint-viewer-readonly-pill">
              <Eye size={16} aria-hidden="true" /> Read-only view
            </span>
          </div>
          {blueprint.summary && <p className="blueprint-viewer-summary">{blueprint.summary}</p>}
          <p className="blueprint-viewer-hint">
            Explore phases, tasks, human gates, dependencies, and variable inputs without creating drafts or Projects.
          </p>
        </div>
        <dl className="blueprint-viewer-metrics" aria-label="Workflow structure summary">
          <div className="blueprint-viewer-metric">
            <dt>Phases</dt>
            <dd>{phaseCount}</dd>
          </div>
          <div className="blueprint-viewer-metric">
            <dt>Tasks</dt>
            <dd>{taskCount}</dd>
          </div>
          <div className="blueprint-viewer-metric">
            <dt>Human Gates</dt>
            <dd>{gateCount}</dd>
          </div>
          <div className="blueprint-viewer-metric">
            <dt>Dependencies</dt>
            <dd>{depCount}</dd>
          </div>
          <div className="blueprint-viewer-metric">
            <dt>Variables</dt>
            <dd>{classifiedParams.length}</dd>
          </div>
        </dl>
      </header>

      <section className="blueprint-viewer-variables" aria-label="Blueprint variables and fixed target">
        <div className="blueprint-viewer-section-head">
          <div>
            <h3>Variables and Blueprint values</h3>
            <p className="blueprint-viewer-section-sub">
              {classifiedParams.length === 0
                ? 'All values in this Blueprint are fixed values supplied by the Blueprint.'
                : `${requiredCount} required input${requiredCount === 1 ? '' : 's'}, ${optionalCount} optional editable input${optionalCount === 1 ? '' : 's'}; unparameterized fields are fixed values supplied by the Blueprint.`}
            </p>
          </div>
          <div className="blueprint-viewer-target-chip">
            <span className="blueprint-viewer-field-label">
              Target ({doc.target?.mode === 'existing-project' ? 'Existing Project' : 'New Project'}):
            </span>
            <span>{targetSummary.rawText}</span>
            <ClassificationBadge
              classification={targetSummary.classification}
              label={targetSummary.classificationLabel}
            />
          </div>
        </div>

        {classifiedParams.length > 0 && (
          <ul className="blueprint-viewer-var-list">
            {classifiedParams.map(param => {
              const isHighlighted = focusedParamKey === param.key;
              return (
                <li
                  key={param.key}
                  className={`blueprint-viewer-var-card${isHighlighted ? ' blueprint-viewer-var-card--active' : ''}`}
                >
                  <div className="blueprint-viewer-var-top">
                    <div className="blueprint-viewer-var-title">
                      <strong>{param.label}</strong>
                      <code className="blueprint-code-key">{`{{${param.key}}}`}</code>
                      <code className="blueprint-code-key">{param.type}</code>
                    </div>
                    <ClassificationBadge
                      classification={param.classification}
                      label={param.classificationLabel}
                    />
                  </div>
                  <p className="blueprint-viewer-var-prompt">{param.promptText}</p>
                  {param.help && <p className="blueprint-viewer-var-help">{param.help}</p>}
                  <div className="blueprint-viewer-var-meta">
                    {param.classification === 'optional-input' && (
                      <span>
                        <strong>Default:</strong>{' '}
                        {param.defaultDisplay !== null ? param.defaultDisplay : 'None (optional)'}
                      </span>
                    )}
                    {param.constraintsSummary && <span>{param.constraintsSummary}</span>}
                    {param.usedIn.length > 0 && (
                      <span>Used in: {param.usedIn.join(', ')}</span>
                    )}
                  </div>
                  <div className="blueprint-viewer-var-actions">
                    <Button
                      variant={isHighlighted ? 'primary' : 'secondary'}
                      size="compact"
                      ariaPressed={isHighlighted}
                      onClick={() => setFocusedParamKey(prev => (prev === param.key ? null : param.key))}
                    >
                      {isHighlighted ? 'Clear tile highlight' : 'Highlight affected tiles'}
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section className="blueprint-viewer-sequence" aria-label="Overall workflow sequence">
        <div className="blueprint-viewer-section-head">
          <div>
            <h3>Overall sequence &amp; phases</h3>
            <p className="blueprint-viewer-section-sub">
              Ordered from earliest prerequisites to downstream work. Select any item to inspect its full details.
            </p>
          </div>
          <Button
            variant="secondary"
            size="compact"
            icon={showSequencePanel ? <ChevronUp size={16} aria-hidden="true" /> : <ChevronDown size={16} aria-hidden="true" />}
            ariaExpanded={showSequencePanel}
            onClick={() => setShowSequencePanel(prev => !prev)}
          >
            {showSequencePanel ? 'Hide sequence' : 'Show sequence'}
          </Button>
        </div>

        {showSequencePanel && (
          <div className="blueprint-viewer-sequence-body">
            {doc.phases.length > 0 && (
              <div className="blueprint-viewer-phases-strip" aria-label="Phases in order">
                {doc.phases.map((phase, idx) => (
                  <div key={String(phase.key ?? idx)} className="blueprint-viewer-phase-pill">
                    <span className="blueprint-viewer-phase-index">{idx + 1}</span>
                    <span>{String(phase.name ?? phase.key ?? `Phase ${idx + 1}`)}</span>
                    <code className="blueprint-code-key">{String(phase.key ?? '')}</code>
                  </div>
                ))}
              </div>
            )}

            {sequenceSteps.length === 0 ? (
              <p className="blueprint-viewer-field-empty">This Blueprint version contains no tasks or human gates.</p>
            ) : (
              <ol className="blueprint-viewer-steps">
                {sequenceSteps.map(step => (
                  <li key={step.step} className="blueprint-viewer-step">
                    <span className="blueprint-viewer-step-num">Step {step.step}</span>
                    <div className="blueprint-viewer-step-nodes">
                      {step.nodes.map(node => (
                        <Button
                          key={node.key}
                          variant={selectedNodeKey === node.key ? 'primary' : 'secondary'}
                          size="compact"
                          onClick={() => setSelectedNodeKey(node.key)}
                        >
                          {node.nodeKind === 'gate' ? 'Gate: ' : ''}
                          {node.title} ({node.phaseName})
                        </Button>
                      ))}
                    </div>
                  </li>
                ))}
              </ol>
            )}
          </div>
        )}
      </section>

      <div
        className={`blueprint-viewer-workspace${
          inspectorExpanded && selectedNodeKey
            ? ' blueprint-viewer-workspace--expanded'
            : selectedNodeKey && (selectedTask || selectedGate)
              ? ' blueprint-viewer-workspace--with-inspector'
              : ''
        }`}
      >
        {!(inspectorExpanded && selectedNodeKey) && (
          <BlueprintMap
            document={doc}
            selectedKey={selectedNodeKey}
            readOnly={true}
            highlightedNodeKeys={highlightedNodeKeys}
            mustFillCounts={mustFillCounts}
            onSelectNode={key => setSelectedNodeKey(prev => (prev === key ? null : key))}
          />
        )}

        {selectedNodeKey && selectedTask && (
          <aside
            className={`blueprint-viewer-inspector${inspectorExpanded ? ' blueprint-viewer-inspector--expanded' : ''}`}
            aria-label={`Task details: ${selectedTask.key}`}
          >
            <div className="blueprint-viewer-inspector-head">
              <div>
                <span className="blueprint-viewer-inspector-kind">Task · <code className="blueprint-code-key">{selectedTask.key}</code></span>
                <h3>{selectedTask.title.rawText || selectedTask.key}</h3>
              </div>
              <div className="blueprint-viewer-inspector-actions">
                <Button
                  variant="secondary"
                  size="compact"
                  icon={inspectorExpanded ? <Minimize2 size={16} aria-hidden="true" /> : <Maximize2 size={16} aria-hidden="true" />}
                  ariaLabel={inspectorExpanded ? 'Collapse tile details' : 'Expand tile details'}
                  ariaExpanded={inspectorExpanded}
                  onClick={() => setInspectorExpanded(prev => !prev)}
                >
                  {inspectorExpanded ? 'Collapse' : 'Expand'}
                </Button>
                <Button
                  variant="secondary"
                  size="compact"
                  onClick={() => {
                    setInspectorExpanded(false);
                    setSelectedNodeKey(null);
                  }}
                >
                  Close details
                </Button>
              </div>
            </div>

            <div className="blueprint-viewer-inspector-sections">
              <InspectedFieldBlock label="Title" field={selectedTask.title} />
              <InspectedFieldBlock label="Phase" field={selectedTask.phase} />
              <div className="blueprint-viewer-inline-pair">
                <div className="blueprint-viewer-field">
                  <div className="blueprint-viewer-field-head">
                    <span className="blueprint-viewer-field-label">Initial status</span>
                    <ClassificationBadge classification="fixed" label="Fixed value supplied by blueprint" />
                  </div>
                  <div className="blueprint-viewer-field-value">{selectedTask.status}</div>
                </div>
                <InspectedFieldBlock label="Priority" field={selectedTask.priority} />
              </div>

              {selectedTask.description && (
                <InspectedFieldBlock label="Description" field={selectedTask.description} />
              )}

              {selectedTask.tags.length > 0 && (
                <div className="blueprint-viewer-field">
                  <div className="blueprint-viewer-field-head">
                    <span className="blueprint-viewer-field-label">Tags</span>
                    <ClassificationBadge classification="fixed" label="Fixed value supplied by blueprint" />
                  </div>
                  <ul className="blueprint-tag-list">
                    {selectedTask.tags.map(tag => (
                      <li key={tag} className="blueprint-tag-chip">{tag}</li>
                    ))}
                  </ul>
                </div>
              )}

              <section className="blueprint-viewer-subsection" aria-label="Execution and roles">
                <h4>Execution &amp; Roles</h4>
                <div className="blueprint-viewer-role-grid">
                  {selectedTask.roles.map(role => (
                    <div key={role.roleKey} className="blueprint-viewer-role-card">
                      <h5>{role.roleLabel}</h5>
                      {role.verificationNone ? (
                        <div className="blueprint-viewer-field">
                          <div className="blueprint-viewer-field-head">
                            <span className="blueprint-viewer-field-label">Verification</span>
                            <ClassificationBadge classification="fixed" label="Fixed value supplied by blueprint" />
                          </div>
                          <div className="blueprint-viewer-field-value">No verification (finish completes Task)</div>
                        </div>
                      ) : (
                        <>
                          <InspectedFieldBlock
                            label={role.roleKey === 'implementer' ? 'Intended Assignee' : role.roleLabel}
                            field={role.identity}
                            emptyFallback="Unassigned"
                          />
                          <InspectedFieldBlock
                            label="Connector"
                            field={role.connector}
                            emptyFallback="Basic (no Connector)"
                          />
                          {role.unitRef && <InspectedFieldBlock label="Unit" field={role.unitRef} />}
                        </>
                      )}
                      {role.model && <InspectedFieldBlock label="Model" field={role.model} />}
                      {role.effort && <InspectedFieldBlock label="Thinking / Effort" field={role.effort} />}
                      {role.personality && <InspectedFieldBlock label="Personality" field={role.personality} />}
                      {role.executionOptions.length > 0 && (
                        <div className="blueprint-viewer-field">
                          <div className="blueprint-viewer-field-head">
                            <span className="blueprint-viewer-field-label">Execution options</span>
                          </div>
                          <ul className="blueprint-viewer-item-list">
                            {role.executionOptions.map(opt => (
                              <li key={opt.key}>
                                <InspectedFieldBlock label={opt.key} field={opt.value} />
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
                {selectedTask.maxRetries && (
                  <InspectedFieldBlock label="Max retries" field={selectedTask.maxRetries} />
                )}
              </section>

              {selectedTask.subtasks.length > 0 && (
                <section className="blueprint-viewer-subsection" aria-label="Subtasks">
                  <h4>Subtasks</h4>
                  <ul className="blueprint-viewer-item-list">
                    {selectedTask.subtasks.map((sub, idx) => (
                      <li key={idx}>
                        <InspectedFieldBlock label={`Subtask ${idx + 1}`} field={sub} />
                      </li>
                    ))}
                  </ul>
                </section>
              )}

              {selectedTask.definitionOfDone.length > 0 && (
                <section className="blueprint-viewer-subsection" aria-label="Definition of done">
                  <h4>Definition of done</h4>
                  <ul className="blueprint-viewer-item-list">
                    {selectedTask.definitionOfDone.map((item, idx) => (
                      <li key={idx}>
                        <InspectedFieldBlock label={`Item ${idx + 1}`} field={item} />
                      </li>
                    ))}
                  </ul>
                </section>
              )}

              {selectedTask.successCriteria.length > 0 && (
                <section className="blueprint-viewer-subsection" aria-label="Success criteria">
                  <h4>Success criteria</h4>
                  <ul className="blueprint-viewer-item-list">
                    {selectedTask.successCriteria.map((item, idx) => (
                      <li key={idx}>
                        <InspectedFieldBlock label={`Criterion ${idx + 1}`} field={item} />
                      </li>
                    ))}
                  </ul>
                </section>
              )}

              {selectedTask.constraints.length > 0 && (
                <section className="blueprint-viewer-subsection" aria-label="Constraints">
                  <h4>Constraints</h4>
                  <ul className="blueprint-viewer-item-list">
                    {selectedTask.constraints.map((item, idx) => (
                      <li key={idx}>
                        <InspectedFieldBlock label={`Constraint ${idx + 1}`} field={item} />
                      </li>
                    ))}
                  </ul>
                </section>
              )}

              {selectedTask.notes && <InspectedFieldBlock label="Notes" field={selectedTask.notes} />}

              {selectedTask.references.length > 0 && (
                <div className="blueprint-viewer-field">
                  <div className="blueprint-viewer-field-head">
                    <span className="blueprint-viewer-field-label">Referenced items</span>
                  </div>
                  <ul className="blueprint-tag-list">
                    {selectedTask.references.map(ref => (
                      <li key={ref} className="blueprint-tag-chip">{ref}</li>
                    ))}
                  </ul>
                </div>
              )}

              <section className="blueprint-viewer-subsection" aria-label="Task dependencies">
                <h4>Dependencies</h4>
                <div className="blueprint-viewer-dep-group">
                  <span className="blueprint-viewer-field-label">Depends on (upstream)</span>
                  {selectedTask.dependsOn.length === 0 ? (
                    <p className="blueprint-viewer-field-empty">None — can start immediately in sequence.</p>
                  ) : (
                    <div className="blueprint-viewer-dep-chips">
                      {selectedTask.dependsOn.map(dep => (
                        <Button
                          key={`${dep.key}:${dep.implicit ? 'implicit' : 'explicit'}`}
                          variant="secondary"
                          size="compact"
                          onClick={() => setSelectedNodeKey(dep.key)}
                        >
                          {dep.nodeKind === 'gate' ? 'Gate: ' : ''}
                          {dep.title}
                          {dep.implicit ? ' (via gate)' : ''}
                        </Button>
                      ))}
                    </div>
                  )}
                </div>
                <div className="blueprint-viewer-dep-group">
                  <span className="blueprint-viewer-field-label">Unlocks (downstream)</span>
                  {selectedTask.unlocks.length === 0 ? (
                    <p className="blueprint-viewer-field-empty">No downstream tasks depend on this task.</p>
                  ) : (
                    <div className="blueprint-viewer-dep-chips">
                      {selectedTask.unlocks.map(dep => (
                        <Button
                          key={`${dep.key}:${dep.implicit ? 'implicit' : 'explicit'}`}
                          variant="secondary"
                          size="compact"
                          onClick={() => setSelectedNodeKey(dep.key)}
                        >
                          {dep.nodeKind === 'gate' ? 'Gate: ' : ''}
                          {dep.title}
                          {dep.implicit ? ' (via gate)' : ''}
                        </Button>
                      ))}
                    </div>
                  )}
                </div>
              </section>
            </div>
          </aside>
        )}

        {selectedNodeKey && selectedGate && (
          <aside
            className={`blueprint-viewer-inspector${inspectorExpanded ? ' blueprint-viewer-inspector--expanded' : ''}`}
            aria-label={`Human gate details: ${selectedGate.key}`}
          >
            <div className="blueprint-viewer-inspector-head">
              <div>
                <span className="blueprint-viewer-inspector-kind">Human Gate · <code className="blueprint-code-key">{selectedGate.key}</code></span>
                <h3>{selectedGate.title.rawText || selectedGate.key}</h3>
              </div>
              <div className="blueprint-viewer-inspector-actions">
                <Button
                  variant="secondary"
                  size="compact"
                  icon={inspectorExpanded ? <Minimize2 size={16} aria-hidden="true" /> : <Maximize2 size={16} aria-hidden="true" />}
                  ariaLabel={inspectorExpanded ? 'Collapse tile details' : 'Expand tile details'}
                  ariaExpanded={inspectorExpanded}
                  onClick={() => setInspectorExpanded(prev => !prev)}
                >
                  {inspectorExpanded ? 'Collapse' : 'Expand'}
                </Button>
                <Button
                  variant="secondary"
                  size="compact"
                  onClick={() => {
                    setInspectorExpanded(false);
                    setSelectedNodeKey(null);
                  }}
                >
                  Close details
                </Button>
              </div>
            </div>

            <div className="blueprint-viewer-inspector-sections">
              <InspectedFieldBlock label="Gate title" field={selectedGate.title} />
              <InspectedFieldBlock label="Phase" field={selectedGate.phase} />
              <InspectedFieldBlock label="Decider" field={selectedGate.decider} emptyFallback="Unassigned" />
              <InspectedFieldBlock label="Decision prompt" field={selectedGate.decisionPrompt} emptyFallback="None" />

              <section className="blueprint-viewer-subsection" aria-label="Decision arms">
                <h4>Decision arms</h4>
                {selectedGate.arms.length === 0 ? (
                  <p className="blueprint-viewer-field-empty">No arms declared.</p>
                ) : (
                  <ul className="blueprint-viewer-item-list">
                    {selectedGate.arms.map(arm => (
                      <li key={arm.key} className="blueprint-viewer-arm-card">
                        <InspectedFieldBlock label={`Arm (${arm.key})`} field={arm.label} />
                        <div className="blueprint-viewer-dep-group">
                          <span className="blueprint-viewer-field-label">Tasks in arm</span>
                          {arm.tasks.length === 0 ? (
                            <p className="blueprint-viewer-field-empty">No tasks assigned to this arm.</p>
                          ) : (
                            <div className="blueprint-viewer-dep-chips">
                              {arm.tasks.map(t => (
                                <Button
                                  key={t.key}
                                  variant="secondary"
                                  size="compact"
                                  onClick={() => setSelectedNodeKey(t.key)}
                                >
                                  {t.title}
                                </Button>
                              ))}
                            </div>
                          )}
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              <section className="blueprint-viewer-subsection" aria-label="Human gate dependencies">
                <h4>Dependencies</h4>
                <div className="blueprint-viewer-dep-group">
                  <span className="blueprint-viewer-field-label">Depends on (upstream)</span>
                  {selectedGate.dependsOn.length === 0 ? (
                    <p className="blueprint-viewer-field-empty">None — ready immediately.</p>
                  ) : (
                    <div className="blueprint-viewer-dep-chips">
                      {selectedGate.dependsOn.map(dep => (
                        <Button
                          key={dep.key}
                          variant="secondary"
                          size="compact"
                          onClick={() => setSelectedNodeKey(dep.key)}
                        >
                          {dep.nodeKind === 'gate' ? 'Gate: ' : ''}
                          {dep.title}
                        </Button>
                      ))}
                    </div>
                  )}
                </div>
                <div className="blueprint-viewer-dep-group">
                  <span className="blueprint-viewer-field-label">Unlocks (downstream)</span>
                  {selectedGate.unlocks.length === 0 ? (
                    <p className="blueprint-viewer-field-empty">No downstream tasks depend on this gate.</p>
                  ) : (
                    <div className="blueprint-viewer-dep-chips">
                      {selectedGate.unlocks.map(dep => (
                        <Button
                          key={`${dep.key}:${dep.implicit ? 'implicit' : 'explicit'}`}
                          variant="secondary"
                          size="compact"
                          onClick={() => setSelectedNodeKey(dep.key)}
                        >
                          {dep.nodeKind === 'gate' ? 'Gate: ' : ''}
                          {dep.title}
                          {dep.implicit ? ' (via gate)' : ''}
                        </Button>
                      ))}
                    </div>
                  )}
                </div>
              </section>
            </div>
          </aside>
        )}
      </div>

      <BlueprintReferencesPanel references={doc.references ?? []} />
    </section>
  );
}
