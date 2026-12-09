import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ChevronLeft, Maximize2, Minimize2 } from 'lucide-react';
import type { BlueprintDocument } from '../../types/blueprint';
import { Button } from '../Button';
import { Select } from '../ui/Select';
import { IdentityPicker } from '../principals/IdentityPicker';
import {
  principalDisplayLabel,
  type DirectoryPrincipal,
} from '../principals/principalDirectory';
import { FieldMarkAdornment } from './FieldMarkAdornment';
import {
  filterPortablePrincipals,
  isPlaceholderString,
} from './blueprintMarks';
import {
  addGateArm,
  deleteGateArm,
  toggleGateArmTask,
  updateGateArmMeta,
  updateGateInDocument,
} from './blueprintToMapGraph';
import './BlueprintGateInspector.css';

export interface BlueprintGateInspectorProps {
  document: BlueprintDocument;
  gateIndex: number;
  gate: Record<string, unknown>;
  principals: ReadonlyArray<DirectoryPrincipal>;
  basePath: string;
  readOnly: boolean;
  expanded?: boolean;
  onToggleExpand?: () => void;
  cycleError: string | null;
  validationError?: { field: string; message: string } | null;
  pickingArmKey: string | null;
  onChangeDocument: (next: BlueprintDocument) => void;
  onRenameGateKey: (oldKey: string, newKey: string) => { ok: boolean; error?: string };
  onDeleteGate: (gateKey: string) => void;
  onToggleDependency: (targetKey: string, checked: boolean) => void;
  onToggleMapPick: (armKey: string) => void;
  onArmError: (message: string | null) => void;
}

interface GateArmCardProps {
  document: BlueprintDocument;
  gateIndex: number;
  gateKey: string;
  arm: Record<string, unknown>;
  armIndex: number;
  armsCount: number;
  tasks: ReadonlyArray<Record<string, unknown>>;
  readOnly: boolean;
  isPicking: boolean;
  onChangeDocument: (next: BlueprintDocument) => void;
  onToggleMapPick: (armKey: string) => void;
  onArmError: (message: string | null) => void;
}

function GateArmCard({
  document,
  gateIndex,
  gateKey,
  arm,
  armIndex,
  armsCount,
  tasks,
  readOnly,
  isPicking,
  onChangeDocument,
  onToggleMapPick,
  onArmError,
}: GateArmCardProps) {
  const armKey = String(arm.key ?? '');
  const armLabel = String(arm.label ?? '');
  const armTasks = Array.isArray(arm.tasks) ? arm.tasks.map(String) : [];

  const lastCommittedKeyRef = useRef(armKey);
  const [armKeyDraft, setArmKeyDraft] = useState(armKey);
  const [armKeyError, setArmKeyError] = useState<string | null>(null);

  useEffect(() => {
    if (armKey !== lastCommittedKeyRef.current) {
      lastCommittedKeyRef.current = armKey;
      setArmKeyDraft(armKey);
      setArmKeyError(null);
    }
  }, [armKey]);

  return (
    <div className="blueprint-gate-arm-card">
      <div className="blueprint-gate-field">
        <label>
          Arm key
          <input
            aria-label={`Arm ${armIndex + 1} key`}
            value={armKeyDraft}
            disabled={readOnly}
            onChange={event => {
              const nextVal = event.target.value;
              setArmKeyDraft(nextVal);
              const res = updateGateArmMeta(document, gateKey, armIndex, { key: nextVal });
              if (!res.ok) {
                setArmKeyError(res.error);
                return;
              }
              lastCommittedKeyRef.current = nextVal.trim();
              setArmKeyError(null);
              onArmError(null);
              onChangeDocument(res.document);
            }}
          />
        </label>
        {armKeyError ? (
          <p className="blueprint-gate-inline-error" role="alert">{armKeyError}</p>
        ) : null}
      </div>

      <div className="blueprint-gate-field">
        <label>
          Arm label
          <input
            aria-label={`Arm ${armIndex + 1} label`}
            value={armLabel}
            disabled={readOnly || isPlaceholderString(armLabel)}
            onChange={event => {
              const res = updateGateArmMeta(document, gateKey, armIndex, { label: event.target.value });
              if (!res.ok) {
                onArmError(res.error);
                return;
              }
              onArmError(null);
              onChangeDocument(res.document);
            }}
          />
        </label>
        <FieldMarkAdornment
          document={document}
          path={['humanGates', gateIndex, 'arms', armIndex, 'label']}
          fieldLabel={`Arm ${armIndex + 1} label`}
          onChangeDocument={onChangeDocument}
          readOnly={readOnly}
        />
      </div>

      {!readOnly && (
        <div className="blueprint-gate-arm-actions">
          <Button
            variant={isPicking ? 'primary' : 'secondary'}
            size="compact"
            ariaLabel={isPicking ? `Done picking tasks for arm ${armKey}` : `Pick on map for arm ${armKey}`}
            onClick={() => onToggleMapPick(armKey)}
          >
            {isPicking ? 'Done picking' : 'Pick on map'}
          </Button>
          <Button
            variant="danger"
            size="compact"
            disabled={armsCount <= 1}
            ariaLabel={`Remove arm ${armLabel || armKey}`}
            onClick={() => {
              const res = deleteGateArm(document, gateKey, armIndex);
              if (!res.ok) {
                onArmError(res.error);
                return;
              }
              onArmError(null);
              onChangeDocument(res.document);
            }}
          >
            Remove arm
          </Button>
        </div>
      )}

      <fieldset className="blueprint-gate-arm-tasks">
        <legend>Arm tasks</legend>
        {tasks.length === 0 ? (
          <p className="blueprint-builder-note">Add Tasks to the Blueprint to assign arm tasks.</p>
        ) : (
          <ul className="blueprint-builder-deps-list">
            {tasks.map(task => {
              const taskKey = String(task.key ?? '');
              const taskTitle = String(task.title || taskKey);
              const checked = armTasks.includes(taskKey);
              return (
                <li key={taskKey}>
                  <label>
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={readOnly}
                      onChange={() => {
                        const res = toggleGateArmTask(document, gateKey, armIndex, taskKey);
                        if (!res.ok) {
                          onArmError(res.error);
                          return;
                        }
                        onArmError(null);
                        onChangeDocument(res.document);
                      }}
                    />
                    <span>{taskTitle} ({taskKey})</span>
                  </label>
                </li>
              );
            })}
          </ul>
        )}
      </fieldset>
    </div>
  );
}

export function BlueprintGateInspector({
  document,
  gateIndex,
  gate,
  principals,
  basePath,
  readOnly,
  expanded = false,
  onToggleExpand,
  cycleError,
  validationError = null,
  pickingArmKey,
  onChangeDocument,
  onRenameGateKey,
  onDeleteGate,
  onToggleDependency,
  onToggleMapPick,
  onArmError,
}: BlueprintGateInspectorProps) {
  const gateKey = String(gate.key ?? '');
  const [keyDraft, setKeyDraft] = useState(gateKey);
  const [keyError, setKeyError] = useState<string | null>(null);
  const [armError, setArmError] = useState<string | null>(null);

  useEffect(() => {
    setKeyDraft(gateKey);
    setKeyError(null);
  }, [gateKey]);

  const portablePrincipals = useMemo(
    () => filterPortablePrincipals(principals),
    [principals],
  );

  const activeDeps = useMemo(
    () => (document.dependencies ?? []).filter(edge => edge.task === gateKey).map(edge => edge.dependsOn),
    [document.dependencies, gateKey],
  );

  const availableDependencyTargets = useMemo(() => {
    return [
      ...(document.tasks ?? []).map(t => ({ key: String(t.key), title: String(t.title || t.key) })),
      ...(document.humanGates ?? []).map(g => ({ key: String(g.key), title: String(g.title || g.key) })),
    ].filter(node => node.key !== gateKey);
  }, [document.tasks, document.humanGates, gateKey]);

  const phaseRefParams = useMemo(
    () => (document.parameters ?? []).filter(p => p.type === 'phase-ref'),
    [document.parameters],
  );

  const deciderValue = typeof gate.decider === 'string' ? gate.decider : '';
  const phaseValue = typeof gate.phase === 'string' ? gate.phase : '';
  const arms = Array.isArray(gate.arms) ? (gate.arms as Record<string, unknown>[]) : [];
  const tasks = document.tasks ?? [];
  const isExistingTarget = document.target?.mode === 'existing-project';

  const reportArmError = (message: string | null) => {
    setArmError(message);
    onArmError(message);
  };

  return (
    <div className={`blueprint-gate-inspector${expanded ? ' blueprint-gate-inspector--expanded' : ''}`}>
      <div className="blueprint-builder-inspector-head">
        <Link className="blueprint-builder-nav-link" to={basePath}>
          <ChevronLeft size={16} aria-hidden="true" /> Back to map
        </Link>
        <div className="blueprint-builder-inspector-actions">
          {onToggleExpand ? (
            <Button
              variant="secondary"
              size="compact"
              icon={expanded ? <Minimize2 size={16} aria-hidden="true" /> : <Maximize2 size={16} aria-hidden="true" />}
              ariaLabel={expanded ? 'Collapse inspector' : 'Expand inspector'}
              ariaExpanded={expanded}
              onClick={onToggleExpand}
            >
              {expanded ? 'Collapse' : 'Expand'}
            </Button>
          ) : null}
          {!readOnly && (
            <Button
              variant="danger"
              size="compact"
              onClick={() => onDeleteGate(gateKey)}
            >
              Delete gate
            </Button>
          )}
        </div>
      </div>

      {validationError ? (
        <p className="blueprint-gate-inline-error" role="alert">
          {validationError.message}
        </p>
      ) : null}

      <fieldset className="blueprint-builder-depends-on">
        <legend>Depends on</legend>
        {cycleError ? (
          <p className="blueprint-builder-error" role="alert">
            {cycleError}
          </p>
        ) : null}
        {availableDependencyTargets.length === 0 ? (
          <p className="blueprint-builder-note">Add another Task or Gate to link dependencies.</p>
        ) : (
          <ul className="blueprint-builder-deps-list">
            {availableDependencyTargets.map(target => {
              const checked = activeDeps.includes(target.key);
              return (
                <li key={target.key}>
                  <label>
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={readOnly}
                      onChange={event => onToggleDependency(target.key, event.target.checked)}
                    />
                    <span>{target.title} ({target.key})</span>
                  </label>
                </li>
              );
            })}
          </ul>
        )}
      </fieldset>

      <div className="blueprint-gate-field">
        <label>
          Gate key
          <input
            aria-label="Gate key"
            value={keyDraft}
            disabled={readOnly}
            onChange={event => {
              const nextVal = event.target.value;
              setKeyDraft(nextVal);
              const result = onRenameGateKey(gateKey, nextVal);
              setKeyError(result.ok ? null : (result.error ?? 'Invalid gate key.'));
            }}
          />
        </label>
        {keyError ? (
          <p className="blueprint-gate-inline-error" role="alert">{keyError}</p>
        ) : null}
      </div>

      <div className="blueprint-gate-field">
        <label>
          Gate title
          <input
            aria-label="Gate title"
            value={String(gate.title ?? '')}
            disabled={readOnly || isPlaceholderString(gate.title)}
            onChange={event =>
              onChangeDocument(updateGateInDocument(document, gateKey, { title: event.target.value }))
            }
          />
        </label>
        <FieldMarkAdornment
          document={document}
          path={['humanGates', gateIndex, 'title']}
          fieldLabel="Gate title"
          onChangeDocument={onChangeDocument}
          readOnly={readOnly}
        />
      </div>

      <div className="blueprint-gate-field">
        <label>
          Decision prompt
          <textarea
            aria-label="Decision prompt"
            rows={3}
            value={String(gate.decisionPrompt ?? '')}
            disabled={readOnly || isPlaceholderString(gate.decisionPrompt)}
            onChange={event =>
              onChangeDocument(updateGateInDocument(document, gateKey, { decisionPrompt: event.target.value }))
            }
          />
        </label>
        <FieldMarkAdornment
          document={document}
          path={['humanGates', gateIndex, 'decisionPrompt']}
          fieldLabel="Decision prompt"
          onChangeDocument={onChangeDocument}
          readOnly={readOnly}
        />
      </div>

      <div className="blueprint-gate-field">
        <label>
          Phase
          <Select
            aria-label="Gate phase"
            value={phaseValue}
            disabled={readOnly}
            onChange={event =>
              onChangeDocument(
                updateGateInDocument(document, gateKey, {
                  phase: event.target.value ? event.target.value : null,
                }),
              )
            }
          >
            <option value="">No phase</option>
            {(document.phases ?? []).map(phase => (
              <option key={String(phase.key)} value={String(phase.key)}>
                {String(phase.name || phase.key)}
              </option>
            ))}
            {isExistingTarget &&
              phaseRefParams.map(param => (
                <option key={param.key} value={`{{${param.key}}}`}>
                  Parameter: {param.label} ({`{{${param.key}}}`})
                </option>
              ))}
            {isExistingTarget &&
              phaseValue &&
              isPlaceholderString(phaseValue) &&
              !phaseRefParams.some(p => `{{${p.key}}}` === phaseValue) ? (
              <option value={phaseValue}>Parameter {phaseValue}</option>
            ) : null}
          </Select>
        </label>
      </div>

      <div className="blueprint-gate-field">
        <label>
          Decider
          <IdentityPicker
            aria-label="Decider"
            value={deciderValue}
            disabled={readOnly || isPlaceholderString(deciderValue)}
            onChange={next =>
              onChangeDocument(updateGateInDocument(document, gateKey, { decider: next }))
            }
            leadingOptions={[{ value: '', label: 'Select a decider' }]}
            candidates={portablePrincipals}
            context={principals}
            valueFor={principal => principal.handle}
            labelFor={principal => `${principalDisplayLabel(principal, principal.id)} (@${principal.handle})`}
            trailingOptions={deciderValue && !portablePrincipals.some(p => p.handle === deciderValue)
              ? [{ value: deciderValue, label: isPlaceholderString(deciderValue) ? `Parameter ${deciderValue}` : `@${deciderValue}` }]
              : []}
          />
        </label>
        <FieldMarkAdornment
          document={document}
          path={['humanGates', gateIndex, 'decider']}
          fieldLabel="Decider"
          onChangeDocument={onChangeDocument}
          fallbackValue={portablePrincipals[0]?.handle ?? ''}
          readOnly={readOnly}
        />
      </div>

      <section className="blueprint-gate-arms" aria-label="Gate arms">
        <div className="blueprint-gate-arms-head">
          <h2>Arms</h2>
          {!readOnly && (
            <Button
              variant="secondary"
              size="compact"
              onClick={() => {
                reportArmError(null);
                onChangeDocument(addGateArm(document, gateKey).document);
              }}
            >
              + Add arm
            </Button>
          )}
        </div>

        {armError ? (
          <p className="blueprint-builder-error" role="alert">{armError}</p>
        ) : null}

        {arms.map((arm, armIdx) => (
          <GateArmCard
            key={`${gateKey}:${armIdx}`}
            document={document}
            gateIndex={gateIndex}
            gateKey={gateKey}
            arm={arm}
            armIndex={armIdx}
            armsCount={arms.length}
            tasks={tasks}
            readOnly={readOnly}
            isPicking={pickingArmKey === String(arm.key ?? '')}
            onChangeDocument={onChangeDocument}
            onToggleMapPick={onToggleMapPick}
            onArmError={reportArmError}
          />
        ))}
      </section>
    </div>
  );
}
