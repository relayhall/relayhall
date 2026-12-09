import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import { ChevronLeft, Maximize2, Minimize2, Settings } from 'lucide-react';
import { Button } from '../components/Button';
import { OpenInAccessMapLink } from '../components/accessMap/OpenInAccessMapLink';
import { Select } from '../components/ui/Select';
import { TaskForm, type TaskFormValue } from '../components/tasks/TaskForm';
import type { PhaseOption } from '../components/tasks/PhaseSelect';
import { useTaskFormOptions } from '../hooks/useTaskFormOptions';
import { useConnectorDescriptor } from '../hooks/useConnectorOptions';
import type { BlueprintDetail, BlueprintDocument } from '../types/blueprint';
import { blueprintDeleteBlockedMessage, blueprintError, blueprintJson, blueprintRequest, BlueprintRequestError } from '../components/blueprints/api';
import { blueprintDraftSaveRequest } from '../components/blueprints/draftSaveRequest';
import { BlueprintDeleteDialog } from '../components/blueprints/BlueprintDeleteDialog';
import { BlueprintMap } from '../components/blueprints/BlueprintMap';
import { BlueprintGateInspector } from '../components/blueprints/BlueprintGateInspector';
import { BlueprintReportsEditor } from '../components/blueprints/BlueprintReportsEditor';
import { BlueprintReferencesPanel } from '../components/blueprints/BlueprintReferencesPanel';
import { BlueprintDriftFieldNote } from '../components/tasks/RoleNeedsAdjustmentNotice';
import { FieldMarkAdornment } from '../components/blueprints/FieldMarkAdornment';
import {
  buildServiceCatalogFromConnectors,
  filterPortablePrincipals,
  isPlaceholderString,
  pruneOrphanedParameters,
  setFieldMark,
  syncDocumentReferences,
  type BlueprintPath,
} from '../components/blueprints/blueprintMarks';
import {
  addDependencyEdge,
  addGateToDocument,
  addPhaseToDocument,
  addTaskToDocument,
  applyFormValueToTask,
  CHOSEN_AT_USE_LABEL,
  deleteGateFromDocument,
  deletePhaseFromDocument,
  deleteTaskFromDocument,
  getTaskGateArmOwnership,
  moveTaskToPhase,
  removeDependencyEdge,
  renameGateKeyInDocument,
  renamePhaseInDocument,
  reorderPhaseInDocument,
  setTaskDependencies,
  taskToFormValue,
  toggleGateArmTask,
} from '../components/blueprints/blueprintToMapGraph';
import './TaskDetailPage.css';
import './BlueprintBuilderPage.css';

export const BLUEPRINT_VALIDATE_DEBOUNCE_MS = 1000;

export type BlueprintValidationState =
  | 'idle'
  | 'pending'
  | 'validating'
  | 'valid'
  | 'invalid'
  | 'unavailable';

export interface BlueprintValidationIssue {
  code: string;
  field: string;
  message: string;
}

interface ValidationTarget {
  nodeKey?: string;
  taskIndex?: number;
  gateIndex?: number;
  subField?: string;
  route?: string;
  label?: string;
}

function mapTaskValidationSubField(subField: string): string {
  if (subField === 'verification') return 'roles.verifier';
  if (subField === 'defaults.effort') return 'thinking';
  if (subField === 'defaults.executionProfile') return 'defaults.executionProfile.service';
  const rpMatch = /^roleProfiles\.(implementer|shepherd|verifier)\.executionProfile$/.exec(subField);
  if (rpMatch) return `roleProfiles.${rpMatch[1]}.service`;
  return subField;
}

function resolveValidationTarget(
  doc: BlueprintDocument | null,
  field: string | undefined,
  basePath: string,
): ValidationTarget | null {
  if (!doc || !field) return null;
  const taskMatch = /^tasks\.(\d+)(?:\.(.+))?$/.exec(field);
  if (taskMatch) {
    const idx = Number(taskMatch[1]);
    const task = doc.tasks?.[idx];
    if (!task?.key) return null;
    const key = String(task.key);
    return {
      nodeKey: key,
      taskIndex: idx,
      subField: taskMatch[2] ? mapTaskValidationSubField(taskMatch[2]) : undefined,
      route: `${basePath}/tasks/${encodeURIComponent(key)}`,
      label: String(task.title || key),
    };
  }
  const gateMatch = /^humanGates\.(\d+)(?:\.(.+))?$/.exec(field);
  if (gateMatch) {
    const idx = Number(gateMatch[1]);
    const gate = doc.humanGates?.[idx];
    if (!gate?.key) return null;
    const key = String(gate.key);
    return {
      nodeKey: key,
      gateIndex: idx,
      subField: gateMatch[2],
      route: `${basePath}/gates/${encodeURIComponent(key)}`,
      label: String(gate.title || key),
    };
  }
  const depMatch = /^dependencies\.(\d+)$/.exec(field);
  if (depMatch) {
    const edge = doc.dependencies?.[Number(depMatch[1])];
    if (!edge?.task) return null;
    const isGate = (doc.humanGates ?? []).some(g => String(g.key) === edge.task);
    return {
      nodeKey: edge.task,
      route: `${basePath}/${isGate ? 'gates' : 'tasks'}/${encodeURIComponent(edge.task)}`,
      label: edge.task,
    };
  }
  if (/^(?:blueprint|target|reports|parameters|schemaVersion)(?:\.|$)/.test(field)) {
    return {
      route: `${basePath}/settings`,
      label: 'Settings',
    };
  }
  return null;
}

function useIsNarrowViewport(breakpointPx = 768): boolean {
  const [narrow, setNarrow] = useState(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
    return window.matchMedia(`(max-width: ${breakpointPx}px)`).matches;
  });

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined;
    const mq = window.matchMedia(`(max-width: ${breakpointPx}px)`);
    const update = () => setNarrow(mq.matches);
    update();
    mq.addEventListener?.('change', update);
    return () => mq.removeEventListener?.('change', update);
  }, [breakpointPx]);

  return narrow;
}

export function BlueprintBuilderPage() {
  const { id = '', n = '1', key: routeNodeKey } = useParams<{ id: string; n: string; key?: string }>();
  const location = useLocation();
  const navigate = useNavigate();
  const isSettings = location.pathname.endsWith('/settings');
  const isMobile = useIsNarrowViewport(768);

  const [detail, setDetail] = useState<BlueprintDetail | null>(null);
  const [doc, setDoc] = useState<BlueprintDocument | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<BlueprintRequestError | null>(null);
  const [saveState, setSaveState] = useState<'idle' | 'dirty' | 'saving' | 'saved' | 'error'>('idle');
  const [saveError, setSaveError] = useState<string | null>(null);
  const [validationState, setValidationState] = useState<BlueprintValidationState>('idle');
  const [validationError, setValidationError] = useState<BlueprintValidationIssue | null>(null);
  const [validationWarnings, setValidationWarnings] = useState<BlueprintValidationIssue[]>([]);
  const [validationUnavailable, setValidationUnavailable] = useState<string | null>(null);
  const [cycleError, setCycleError] = useState<string | null>(null);
  const [inspectorExpanded, setInspectorExpanded] = useState(false);
  const [pickingArmState, setPickingArmState] = useState<{ gateKey: string; armKey: string } | null>(null);
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);

  const saveTimerRef = useRef<number | null>(null);
  const validateTimerRef = useRef<number | null>(null);
  const validateAbortRef = useRef<AbortController | null>(null);
  const validateSeqRef = useRef(0);
  const latestDocRef = useRef<BlueprintDocument | null>(null);
  const loadGenRef = useRef(0);

  const basePath = `/blueprints/${encodeURIComponent(id)}/versions/${encodeURIComponent(n)}/build`;
  const selectedNodeKey = routeNodeKey ?? null;
  useEffect(() => {
    if (!selectedNodeKey) setInspectorExpanded(false);
  }, [selectedNodeKey]);

  const cancelPendingValidation = useCallback(() => {
    if (validateTimerRef.current !== null) {
      window.clearTimeout(validateTimerRef.current);
      validateTimerRef.current = null;
    }
    validateAbortRef.current?.abort();
    validateAbortRef.current = null;
    validateSeqRef.current += 1;
  }, []);

  const validateDraft = useCallback(async (documentToValidate: BlueprintDocument) => {
    validateAbortRef.current?.abort();
    const controller = new AbortController();
    validateAbortRef.current = controller;
    const seq = ++validateSeqRef.current;
    setValidationState('validating');
    setValidationUnavailable(null);

    try {
      const data = await blueprintRequest<{
        success: true;
        valid?: boolean;
        error?: { code?: string; field?: string; message?: string };
        warnings?: Array<{ code?: string; field?: string; message?: string }>;
      }>(
        '/blueprints/validate',
        {
          ...blueprintJson({ document: documentToValidate }, 'POST'),
          signal: controller.signal,
        },
      );
      if (controller.signal.aborted || seq !== validateSeqRef.current) return;
      if (typeof data?.valid !== 'boolean') {
        setValidationState('idle');
        setValidationError(null);
        setValidationWarnings([]);
        setValidationUnavailable(null);
        return;
      }
      const nextWarnings = Array.isArray(data.warnings)
        ? data.warnings
            .filter((item): item is { code?: string; field?: string; message: string } =>
              Boolean(item && typeof item.message === 'string' && item.message.trim()),
            )
            .map(item => ({
              code: typeof item.code === 'string' ? item.code : 'VALIDATION_WARNING',
              field: typeof item.field === 'string' && item.field.trim() ? item.field : 'document',
              message: item.message,
            }))
        : [];
      setValidationWarnings(nextWarnings);
      setValidationUnavailable(null);
      if (data.valid) {
        setValidationState('valid');
        setValidationError(null);
      } else {
        setValidationState('invalid');
        const err = data.error;
        setValidationError({
          code: typeof err?.code === 'string' ? err.code : 'BLUEPRINT_INVALID',
          field: typeof err?.field === 'string' && err.field.trim() ? err.field : 'document',
          message: typeof err?.message === 'string' && err.message.trim()
            ? err.message
            : 'Blueprint validation failed.',
        });
      }
    } catch (failure) {
      if (controller.signal.aborted || seq !== validateSeqRef.current) return;
      const err = blueprintError(failure);
      if (err.field && !err.uncertain) {
        setValidationState('invalid');
        setValidationError({
          code: err.code,
          field: err.field,
          message: err.message,
        });
        setValidationUnavailable(null);
        return;
      }
      setValidationState('unavailable');
      setValidationError(null);
      setValidationWarnings([]);
      setValidationUnavailable(err.message);
    } finally {
      if (validateAbortRef.current === controller) {
        validateAbortRef.current = null;
      }
    }
  }, []);

  const loadDraft = useCallback(async () => {
    const currentGen = ++loadGenRef.current;
    cancelPendingValidation();
    setValidationState('idle');
    setValidationError(null);
    setValidationWarnings([]);
    setValidationUnavailable(null);
    setLoading(true);
    setLoadError(null);
    try {
      const data = await blueprintRequest<{ blueprint: BlueprintDetail }>(
        `/blueprints/${encodeURIComponent(id)}?version=${encodeURIComponent(n)}`,
      );
      if (currentGen !== loadGenRef.current) return;
      setDetail(data.blueprint);
      setDoc(data.blueprint.document);
      latestDocRef.current = data.blueprint.document;
      setSaveState('idle');
      setSaveError(null);
      if (data.blueprint.status === 'draft') {
        void validateDraft(data.blueprint.document);
      }
    } catch (failure) {
      if (currentGen !== loadGenRef.current) return;
      setLoadError(blueprintError(failure));
    } finally {
      if (currentGen === loadGenRef.current) setLoading(false);
    }
  }, [id, n, cancelPendingValidation, validateDraft]);

  useEffect(() => {
    void loadDraft();
    return () => {
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      cancelPendingValidation();
    };
  }, [loadDraft, cancelPendingValidation]);

  const saveDraft = useCallback(async (documentToSave: BlueprintDocument) => {
    setSaveState('saving');
    setSaveError(null);
    try {
      const { path, ...request } = blueprintDraftSaveRequest(id, n, documentToSave);
      const data = await blueprintRequest<{ blueprint: BlueprintDetail }>(path, request);
      if (data?.blueprint) setDetail(data.blueprint);
      setSaveState('saved');
    } catch (failure) {
      const err = blueprintError(failure);
      setSaveState('error');
      setSaveError(err.field ? `${err.field}: ${err.message}` : err.message);
    }
  }, [id, n]);

  const commitDocument = useCallback((nextDoc: BlueprintDocument) => {
    setDoc(nextDoc);
    latestDocRef.current = nextDoc;
    setSaveState('dirty');
    setSaveError(null);
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
    }
    saveTimerRef.current = window.setTimeout(() => {
      saveTimerRef.current = null;
      if (latestDocRef.current) void saveDraft(latestDocRef.current);
    }, 600);

    cancelPendingValidation();
    setValidationUnavailable(null);
    if (detail?.status === 'draft') {
      setValidationState('pending');
      validateTimerRef.current = window.setTimeout(() => {
        validateTimerRef.current = null;
        if (latestDocRef.current) void validateDraft(latestDocRef.current);
      }, BLUEPRINT_VALIDATE_DEBOUNCE_MS);
    }
  }, [saveDraft, cancelPendingValidation, validateDraft, detail?.status]);

  const flushSaveNow = useCallback(() => {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    if (latestDocRef.current) void saveDraft(latestDocRef.current);
  }, [saveDraft]);

  const readOnly = detail ? detail.status !== 'draft' : false;

  const activeTaskIndex = useMemo(
    () => (doc && selectedNodeKey ? (doc.tasks ?? []).findIndex(t => String(t.key) === selectedNodeKey) : -1),
    [doc, selectedNodeKey],
  );
  const activeTask = activeTaskIndex >= 0 && doc ? doc.tasks[activeTaskIndex] : null;
  const activeGateIndex = useMemo(
    () => (doc && selectedNodeKey ? (doc.humanGates ?? []).findIndex(g => String(g.key) === selectedNodeKey) : -1),
    [doc, selectedNodeKey],
  );
  const activeGate = activeGateIndex >= 0 && doc ? doc.humanGates[activeGateIndex] : null;

  const armOwnership = useMemo(
    () => (doc && activeTask ? getTaskGateArmOwnership(doc, String(activeTask.key)) : null),
    [doc, activeTask],
  );

  const activeTaskFormValue = useMemo(() => {
    if (!doc || !activeTask) return null;
    const base = taskToFormValue(activeTask, doc);
    if (armOwnership?.controllingGate && !armOwnership.hasConflict) {
      return { ...base, shepherdHandle: armOwnership.controllingGate.decider };
    }
    return base;
  }, [doc, activeTask, armOwnership]);

  const formOptions = useTaskFormOptions({
    serviceName: activeTaskFormValue?.implementerServiceName ?? null,
  });

  const resolveConnectorId = useCallback(
    (nameOrSlug: string | undefined) => {
      if (!nameOrSlug || isPlaceholderString(nameOrSlug)) return null;
      return formOptions.connectors.find(c => c.name === nameOrSlug || c.slug === nameOrSlug)?.id ?? null;
    },
    [formOptions.connectors],
  );

  const shepherdServiceId = resolveConnectorId(activeTaskFormValue?.shepherdProfile?.serviceName);
  const verifierServiceId = resolveConnectorId(
    activeTaskFormValue?.verificationNone ? undefined : activeTaskFormValue?.verifierProfile?.serviceName,
  );
  const shepherdDescState = useConnectorDescriptor(shepherdServiceId);
  const verifierDescState = useConnectorDescriptor(verifierServiceId);

  const referenceCatalog = useMemo(
    () =>
      buildServiceCatalogFromConnectors(
        formOptions.connectors,
        activeTaskFormValue?.implementerServiceName,
        formOptions.descriptor,
        [
          {
            serviceName: activeTaskFormValue?.shepherdProfile?.serviceName,
            descriptor: shepherdDescState.descriptor,
          },
          {
            serviceName: activeTaskFormValue?.verifierProfile?.serviceName,
            descriptor: verifierDescState.descriptor,
          },
        ],
      ),
    [
      formOptions.connectors,
      activeTaskFormValue?.implementerServiceName,
      activeTaskFormValue?.shepherdProfile?.serviceName,
      activeTaskFormValue?.verifierProfile?.serviceName,
      formOptions.descriptor,
      shepherdDescState.descriptor,
      verifierDescState.descriptor,
    ],
  );

  const blueprintPhaseOptions = useMemo<PhaseOption[]>(() => {
    if (!doc) return [];
    return (doc.phases ?? []).map((phase, idx) => ({
      id: String(phase.key ?? ''),
      name: String(phase.name || phase.key || `Phase ${idx + 1}`),
      status: 'active',
      position: idx,
    }));
  }, [doc]);

  const taskLockedFields = useMemo<Record<string, string | boolean>>(() => {
    const locked: Record<string, string | boolean> = {};
    if (doc?.target?.mode === 'existing-project' && blueprintPhaseOptions.length === 0) {
      locked.phase = CHOSEN_AT_USE_LABEL;
    }
    if (armOwnership?.controllingGate) {
      locked['roles.shepherd'] = `Shepherd: controlled by gate ${armOwnership.controllingGate.key} decider`;
    }
    return locked;
  }, [doc, blueprintPhaseOptions.length, armOwnership]);

  const validationTarget = useMemo(
    () => resolveValidationTarget(doc, validationError?.field, basePath),
    [doc, validationError, basePath],
  );

  const taskValidationFieldError = useMemo(() => {
    if (!validationError || activeTaskIndex < 0) return null;
    if (validationTarget?.taskIndex !== activeTaskIndex || !validationTarget.subField) return null;
    return { field: validationTarget.subField, message: validationError.message };
  }, [validationError, activeTaskIndex, validationTarget]);

  const gateValidationError = useMemo(() => {
    if (!validationError || activeGateIndex < 0) return null;
    if (validationTarget?.gateIndex !== activeGateIndex) return null;
    return { field: validationError.field, message: validationError.message };
  }, [validationError, activeGateIndex, validationTarget]);

  const nodeValidationErrors = useMemo(() => {
    const map = new Map<string, string>();
    if (validationError && validationTarget?.nodeKey) {
      map.set(validationTarget.nodeKey, validationError.message);
    }
    return map;
  }, [validationError, validationTarget]);

  const taskErrorsByField = useMemo<Record<string, string>>(() => {
    const errors: Record<string, string> = {};
    if (taskValidationFieldError) {
      errors[taskValidationFieldError.field] = taskValidationFieldError.message;
    }
    if (armOwnership?.hasConflict) {
      errors['roles.shepherd'] = `Conflicting gate deciders claim this task: ${armOwnership.gates.map(g => `${g.key} (${g.decider || 'unset'})`).join(', ')}.`;
    }
    return errors;
  }, [armOwnership, taskValidationFieldError]);

  const activeTaskDeps = useMemo(() => {
    if (!doc || !selectedNodeKey) return [];
    return (doc.dependencies ?? [])
      .filter(edge => edge.task === selectedNodeKey)
      .map(edge => edge.dependsOn);
  }, [doc, selectedNodeKey]);

  const availableDependencyTargets = useMemo(() => {
    if (!doc || !selectedNodeKey) return [];
    return [
      ...(doc.tasks ?? []).map(t => ({ key: String(t.key), title: String(t.title || t.key) })),
      ...(doc.humanGates ?? []).map(g => ({ key: String(g.key), title: String(g.title || g.key) })),
    ].filter(node => node.key !== selectedNodeKey);
  }, [doc, selectedNodeKey]);

  const activePickingArm = useMemo(() => {
    if (!doc || !pickingArmState || !activeGate || String(activeGate.key) !== pickingArmState.gateKey) {
      return null;
    }
    const arms = Array.isArray(activeGate.arms) ? (activeGate.arms as Record<string, unknown>[]) : [];
    const armIdx = arms.findIndex(a => String(a.key ?? '') === pickingArmState.armKey);
    if (armIdx < 0) return null;
    const arm = arms[armIdx];
    return {
      gateKey: pickingArmState.gateKey,
      armKey: pickingArmState.armKey,
      armIndex: armIdx,
      tasks: Array.isArray(arm.tasks) ? arm.tasks.map(String) : [],
    };
  }, [doc, pickingArmState, activeGate]);

  const handleSelectNode = useCallback((key: string) => {
    setPickingArmState(null);
    const isGate = (doc?.humanGates ?? []).some(g => String(g.key) === key);
    navigate(`${basePath}/${isGate ? 'gates' : 'tasks'}/${encodeURIComponent(key)}`);
  }, [doc?.humanGates, navigate, basePath]);

  const handleAddTask = useCallback((phaseKey: string | null) => {
    if (!doc || readOnly) return;
    setCycleError(null);
    setPickingArmState(null);
    const result = addTaskToDocument(doc, { phaseKey });
    commitDocument(result.document);
    navigate(`${basePath}/tasks/${encodeURIComponent(result.taskKey)}`);
  }, [doc, readOnly, commitDocument, navigate, basePath]);

  const handleAddGate = useCallback((phaseKey: string | null) => {
    if (!doc || readOnly) return;
    setCycleError(null);
    setPickingArmState(null);
    const portable = filterPortablePrincipals(formOptions.principals);
    const result = addGateToDocument(doc, {
      phaseKey,
      defaultDecider: portable[0]?.handle ?? null,
    });
    commitDocument(result.document);
    navigate(`${basePath}/gates/${encodeURIComponent(result.gateKey)}`);
  }, [doc, readOnly, formOptions.principals, commitDocument, navigate, basePath]);

  const handleAddAfter = useCallback((afterKey: string) => {
    if (!doc || readOnly) return;
    setCycleError(null);
    setPickingArmState(null);
    const result = addTaskToDocument(doc, { afterKey });
    commitDocument(result.document);
    navigate(`${basePath}/tasks/${encodeURIComponent(result.taskKey)}`);
  }, [doc, readOnly, commitDocument, navigate, basePath]);

  const handleAddDependency = useCallback((taskKey: string, dependsOnKey: string) => {
    if (!doc || readOnly) return;
    const outcome = addDependencyEdge(doc, taskKey, dependsOnKey);
    if (!outcome.ok) {
      setCycleError(outcome.error);
      return;
    }
    setCycleError(null);
    commitDocument(outcome.document);
  }, [doc, readOnly, commitDocument]);

  const handleRemoveDependency = useCallback((taskKey: string, dependsOnKey: string) => {
    if (!doc || readOnly) return;
    setCycleError(null);
    commitDocument(removeDependencyEdge(doc, taskKey, dependsOnKey));
  }, [doc, readOnly, commitDocument]);

  const handleToggleDependency = useCallback((targetKey: string, checked: boolean) => {
    if (!doc || !selectedNodeKey || readOnly) return;
    const nextList = checked
      ? [...activeTaskDeps, targetKey]
      : activeTaskDeps.filter(k => k !== targetKey);
    const outcome = setTaskDependencies(doc, selectedNodeKey, nextList);
    if (!outcome.ok) {
      setCycleError(outcome.error);
      return;
    }
    setCycleError(null);
    commitDocument(outcome.document);
  }, [doc, selectedNodeKey, readOnly, activeTaskDeps, commitDocument]);

  const handleDeleteTask = useCallback((taskKey: string) => {
    if (!doc || readOnly) return;
    setCycleError(null);
    setPickingArmState(null);
    commitDocument(deleteTaskFromDocument(doc, taskKey));
    navigate(basePath);
  }, [doc, readOnly, commitDocument, navigate, basePath]);

  const handleDeleteGate = useCallback((gateKey: string) => {
    if (!doc || readOnly) return;
    setCycleError(null);
    setPickingArmState(null);
    commitDocument(deleteGateFromDocument(doc, gateKey));
    navigate(basePath);
  }, [doc, readOnly, commitDocument, navigate, basePath]);

  const handleRenameGateKey = useCallback((oldKey: string, newKey: string) => {
    if (!doc || readOnly) return { ok: false, error: 'Read-only draft' };
    const result = renameGateKeyInDocument(doc, oldKey, newKey);
    if (!result.ok) return { ok: false, error: result.error };
    if (result.gateKey !== oldKey) {
      commitDocument(result.document);
      if (pickingArmState?.gateKey === oldKey) {
        setPickingArmState({ ...pickingArmState, gateKey: result.gateKey });
      }
      navigate(`${basePath}/gates/${encodeURIComponent(result.gateKey)}`, { replace: true });
    }
    return { ok: true };
  }, [doc, readOnly, commitDocument, pickingArmState, navigate, basePath]);

  const handleToggleArmTaskFromMap = useCallback((taskKey: string) => {
    if (!doc || !activePickingArm || readOnly) return;
    const res = toggleGateArmTask(doc, activePickingArm.gateKey, activePickingArm.armIndex, taskKey);
    if (!res.ok) {
      setCycleError(res.error);
      return;
    }
    setCycleError(null);
    commitDocument(res.document);
  }, [doc, activePickingArm, readOnly, commitDocument]);

  useEffect(() => {
    if (!doc || readOnly) return;
    const hasLoadedDesc = Boolean(
      (formOptions.descriptor && activeTaskFormValue?.implementerServiceName) ||
      (shepherdDescState.descriptor && activeTaskFormValue?.shepherdProfile?.serviceName) ||
      (verifierDescState.descriptor && activeTaskFormValue?.verifierProfile?.serviceName),
    );
    if (!hasLoadedDesc) return;
    const synced = syncDocumentReferences(doc, referenceCatalog);
    if (JSON.stringify(synced.references) !== JSON.stringify(doc.references)) {
      commitDocument(synced);
    }
  }, [
    doc,
    readOnly,
    formOptions.descriptor,
    shepherdDescState.descriptor,
    verifierDescState.descriptor,
    activeTaskFormValue?.implementerServiceName,
    activeTaskFormValue?.shepherdProfile?.serviceName,
    activeTaskFormValue?.verifierProfile?.serviceName,
    referenceCatalog,
    commitDocument,
  ]);

  const handleTaskFormChange = useCallback((nextForm: TaskFormValue) => {
    if (!doc || !activeTask || readOnly) return;
    const taskKey = String(activeTask.key);
    let effectiveForm = nextForm;
    if (armOwnership?.controllingGate) {
      const existingRoles = (activeTask.roles && typeof activeTask.roles === 'object'
        ? activeTask.roles
        : {}) as Record<string, unknown>;
      effectiveForm = {
        ...nextForm,
        shepherdHandle: typeof existingRoles.shepherd === 'string' ? existingRoles.shepherd : '',
      };
    }
    commitDocument(applyFormValueToTask(doc, taskKey, effectiveForm, referenceCatalog));
  }, [doc, activeTask, armOwnership, readOnly, commitDocument, referenceCatalog]);

  const renderTaskFieldAdornment = useCallback((field: string) => {
    if (!doc || activeTaskIndex < 0) return null;
    const resolveTarget = (): { path: BlueprintPath; label: string; fallbackValue?: unknown; descriptor?: typeof formOptions.descriptor; unitRef?: string } | null => {
      if (field === 'title') return { path: ['tasks', activeTaskIndex, 'title'], label: 'Title' };
      if (field === 'status') return { path: ['tasks', activeTaskIndex, 'status'], label: 'Status' };
      if (field === 'priority') return { path: ['tasks', activeTaskIndex, 'priority'], label: 'Priority', fallbackValue: 'normal' };
      if (field === 'phase') return { path: ['tasks', activeTaskIndex, 'phase'], label: 'Phase' };
      if (field === 'tags') return { path: ['tasks', activeTaskIndex, 'tags'], label: 'Tags' };
      if (field === 'roles.intendedAssignee') {
        return { path: ['tasks', activeTaskIndex, 'roles', 'intendedAssignee'], label: 'Assignee' };
      }
      if (field === 'roles.shepherd') {
        if (armOwnership?.controllingGate) return null;
        return { path: ['tasks', activeTaskIndex, 'roles', 'shepherd'], label: 'Shepherd' };
      }
      if (field === 'roles.verifier') return { path: ['tasks', activeTaskIndex, 'roles', 'verifier'], label: 'Verifier' };
      if (field === 'defaults.executionProfile.service') {
        return { path: ['tasks', activeTaskIndex, 'defaults', 'executionProfile', 'service'], label: 'Assignee Connector' };
      }
      if (field === 'defaults.executionProfile.unitRef') {
        return { path: ['tasks', activeTaskIndex, 'defaults', 'executionProfile', 'unitRef'], label: 'Assignee Unit' };
      }
      if (field === 'defaults.personality') return { path: ['tasks', activeTaskIndex, 'defaults', 'personality'], label: 'Personality' };
      if (field === 'defaults.model') return { path: ['tasks', activeTaskIndex, 'defaults', 'model'], label: 'Model' };
      if (field === 'thinking') return { path: ['tasks', activeTaskIndex, 'thinking'], label: 'Thinking' };
      if (field === 'defaults.maxRetries') return { path: ['tasks', activeTaskIndex, 'defaults', 'maxRetries'], label: 'Max retries', fallbackValue: 3 };
      if (field === 'description') return { path: ['tasks', activeTaskIndex, 'description'], label: 'Description' };
      if (field === 'definitionOfDone') return { path: ['tasks', activeTaskIndex, 'definitionOfDone'], label: 'Definition of done' };
      if (field === 'successCriteria') return { path: ['tasks', activeTaskIndex, 'successCriteria'], label: 'Success criteria' };
      if (field === 'constraints') return { path: ['tasks', activeTaskIndex, 'constraints'], label: 'Constraints' };

      const rpMatch = /^roleProfiles\.(implementer|shepherd|verifier)\.(.+)$/.exec(field);
      if (rpMatch) {
        const roleKey = rpMatch[1] as 'implementer' | 'shepherd' | 'verifier';
        const sub = rpMatch[2];
        const roleName = roleKey === 'implementer' ? 'Assignee' : roleKey === 'shepherd' ? 'Shepherd' : 'Verifier';
        const roleDescriptor =
          roleKey === 'implementer'
            ? formOptions.descriptor
            : roleKey === 'shepherd'
              ? shepherdDescState.descriptor
              : verifierDescState.descriptor;

        if (sub === 'service') return { path: ['tasks', activeTaskIndex, 'roleProfiles', roleKey, 'service'], label: `${roleName} Connector` };
        if (sub === 'unitRef') return { path: ['tasks', activeTaskIndex, 'roleProfiles', roleKey, 'unitRef'], label: `${roleName} Unit` };
        if (sub === 'model') return { path: ['tasks', activeTaskIndex, 'roleProfiles', roleKey, 'model'], label: `${roleName} model` };
        if (sub === 'effort') return { path: ['tasks', activeTaskIndex, 'roleProfiles', roleKey, 'effort'], label: `${roleName} effort` };
        if (sub === 'personality') return { path: ['tasks', activeTaskIndex, 'roleProfiles', roleKey, 'personality'], label: `${roleName} personality` };
        if (sub.startsWith('executionProfile.options.')) {
          const optionKey = sub.slice('executionProfile.options.'.length);
          const opt = roleDescriptor?.options.find(o => o.key === optionKey);
          return {
            path: ['tasks', activeTaskIndex, 'roleProfiles', roleKey, 'executionProfile', 'options', optionKey],
            label: opt?.label || optionKey,
            fallbackValue: opt?.default ?? '',
            descriptor: roleDescriptor,
          };
        }
        if (sub.startsWith('executionProfile.unitInputs.')) {
          const inputKey = sub.slice('executionProfile.unitInputs.'.length);
          const rpObj = ((activeTask as Record<string, unknown>).roleProfiles as Record<string, unknown> | undefined)?.[roleKey] as Record<string, unknown> | undefined;
          const rpExec = rpObj?.executionProfile as Record<string, unknown> | undefined;
          const roleUnitRef =
            (typeof rpObj?.unitRef === 'string' && rpObj.unitRef) ||
            (typeof rpExec?.unitRef === 'string' && rpExec.unitRef) ||
            '';
          const unit = roleDescriptor?.units?.find(u => u.unitRef === roleUnitRef);
          const inp = unit?.inputs?.find(i => i.key === inputKey);
          return {
            path: ['tasks', activeTaskIndex, 'roleProfiles', roleKey, 'executionProfile', 'unitInputs', inputKey],
            label: inp?.label || inputKey,
            fallbackValue: inp?.default ?? '',
            descriptor: roleDescriptor,
            unitRef: roleUnitRef || undefined,
          };
        }
        if (sub.startsWith('executionProfile.parameters.')) {
          const rest = sub.slice('executionProfile.parameters.'.length);
          const dotIdx = rest.indexOf('.');
          if (dotIdx > 0) {
            const optionKey = rest.slice(0, dotIdx);
            const paramKey = rest.slice(dotIdx + 1);
            const param = roleDescriptor?.options
              .find(o => o.key === optionKey)
              ?.parameters?.find(p => p.key === paramKey);
            return {
              path: ['tasks', activeTaskIndex, 'roleProfiles', roleKey, 'executionProfile', 'parameters', optionKey, paramKey],
              label: param?.label || paramKey,
              fallbackValue: param?.default ?? '',
              descriptor: roleDescriptor,
            };
          }
        }
      }

      const listMatch = /^(definitionOfDone|successCriteria|constraints)\.(\d+)$/.exec(field);
      if (listMatch) {
        const idx = Number(listMatch[2]);
        const nameMap: Record<string, string> = {
          definitionOfDone: 'Definition of done',
          successCriteria: 'Success criteria',
          constraints: 'Constraints',
        };
        return {
          path: ['tasks', activeTaskIndex, listMatch[1], idx],
          label: `${nameMap[listMatch[1]]} ${idx + 1}`,
        };
      }

      const subMatch = /^subtasks\.(\d+)\.text$/.exec(field);
      if (subMatch) {
        const idx = Number(subMatch[1]);
        return {
          path: ['tasks', activeTaskIndex, 'subtasks', idx, 'text'],
          label: `Subtask ${idx + 1}`,
        };
      }

      if (field.startsWith('defaults.executionProfile.options.')) {
        const optionKey = field.slice('defaults.executionProfile.options.'.length);
        const opt = formOptions.descriptor?.options.find(o => o.key === optionKey);
        return {
          path: ['tasks', activeTaskIndex, 'defaults', 'executionProfile', 'options', optionKey],
          label: opt?.label || optionKey,
          fallbackValue: opt?.default ?? '',
        };
      }

      if (field.startsWith('defaults.executionProfile.unitInputs.')) {
        const inputKey = field.slice('defaults.executionProfile.unitInputs.'.length);
        const defExec = ((activeTask as Record<string, unknown>).defaults as Record<string, unknown> | undefined)?.executionProfile as Record<string, unknown> | undefined;
        const unitRef = typeof defExec?.unitRef === 'string' ? defExec.unitRef : '';
        const unit = formOptions.descriptor?.units?.find(u => u.unitRef === unitRef);
        const inp = unit?.inputs?.find(i => i.key === inputKey);
        return {
          path: ['tasks', activeTaskIndex, 'defaults', 'executionProfile', 'unitInputs', inputKey],
          label: inp?.label || inputKey,
          fallbackValue: inp?.default ?? '',
          descriptor: formOptions.descriptor,
          unitRef: unitRef || undefined,
        };
      }

      if (field.startsWith('defaults.executionProfile.parameters.')) {
        const rest = field.slice('defaults.executionProfile.parameters.'.length);
        const dotIdx = rest.indexOf('.');
        if (dotIdx > 0) {
          const optionKey = rest.slice(0, dotIdx);
          const paramKey = rest.slice(dotIdx + 1);
          const param = formOptions.descriptor?.options
            .find(o => o.key === optionKey)
            ?.parameters?.find(p => p.key === paramKey);
          return {
            path: ['tasks', activeTaskIndex, 'defaults', 'executionProfile', 'parameters', optionKey, paramKey],
            label: param?.label || paramKey,
            fallbackValue: param?.default ?? '',
          };
        }
      }

      return null;
    };

    // Card e8abb985 OL-2c (design §4.4): the drift mark of a role entry, from the server's judgement.
    const driftNote = (
      <BlueprintDriftFieldNote
        marks={detail?.needsAdjustment}
        taskKey={typeof (activeTask as { key?: unknown } | null)?.key === 'string' ? String((activeTask as { key: string }).key) : undefined}
        field={field}
      />
    );
    const resolved = resolveTarget();
    if (!resolved) return driftNote;
    return (
      <>
      <FieldMarkAdornment
        document={doc}
        path={resolved.path}
        fieldLabel={resolved.label}
        onChangeDocument={commitDocument}
        context={{ descriptor: resolved.descriptor ?? formOptions.descriptor, ...(resolved.unitRef ? { unitRef: resolved.unitRef } : {}) }}
        referenceCatalog={referenceCatalog}
        readOnly={readOnly}
        fallbackValue={resolved.fallbackValue}
      />
      {driftNote}
      </>
    );
  }, [doc, detail?.needsAdjustment, activeTask, activeTaskIndex, armOwnership, formOptions.descriptor, shepherdDescState.descriptor, verifierDescState.descriptor, referenceCatalog, readOnly, commitDocument]);

  const canDeleteBuilder = Boolean(detail && (detail.canDelete || detail.availableActions?.includes('delete')));
  const builderDeleteBlocked = detail && !canDeleteBuilder ? blueprintDeleteBlockedMessage(detail.deleteBlockedReason, detail.instantiationCount) : null;
  const showMobileInspectorOnly = isMobile && !isSettings && Boolean(selectedNodeKey);
  const hasInlineInspectorAlert = Boolean(
    !isSettings && (
      (activeTask && taskValidationFieldError) ||
      (activeGate && gateValidationError)
    ),
  );

  return (
    <div className="blueprint-builder-page">
      <header className="blueprint-builder-header">
        <div className="blueprint-builder-title">
          <Link className="blueprint-builder-back" to={`/blueprints?blueprint=${encodeURIComponent(id)}&version=${encodeURIComponent(n)}`}>
            <ChevronLeft size={16} aria-hidden="true" /> Blueprints
          </Link>
          <h1>{doc?.blueprint?.name ? `${String(doc.blueprint.name)} · Builder` : 'Blueprint Builder'}</h1>
          <span className="blueprint-builder-status" role="status">
            {saveState === 'saving'
              ? 'Saving…'
              : saveState === 'saved'
                ? 'Saved'
                : saveState === 'dirty'
                  ? 'Unsaved changes'
                  : saveState === 'error'
                    ? 'Save failed'
                    : readOnly
                      ? `Read-only (${detail?.status})`
                      : `Draft v${n}`}
          </span>
          {!readOnly && doc && validationState !== 'idle' ? (
            <span
              className="blueprint-builder-validation-status"
              data-validation-state={validationState}
              role="status"
              aria-label="Validation status"
              aria-live="polite"
            >
              {validationState === 'pending'
                ? 'Validation pending…'
                : validationState === 'validating'
                  ? 'Validating…'
                  : validationState === 'valid'
                    ? 'Valid'
                    : validationState === 'invalid'
                      ? 'Validation error'
                      : 'Validation unavailable'}
            </span>
          ) : null}
        </div>
        <div className="blueprint-builder-actions">
          {id && <OpenInAccessMapLink nodeId={`blueprint:${id}`} />}
          <Link
            className="blueprint-builder-nav-link"
            to={isSettings ? basePath : `${basePath}/settings`}
          >
            <Settings size={16} aria-hidden="true" /> {isSettings ? 'Canvas' : 'Settings'}
          </Link>
          {!readOnly && doc ? (
            <Button
              variant="secondary"
              size="compact"
              disabled={saveState === 'saving'}
              onClick={flushSaveNow}
            >
              Save draft
            </Button>
          ) : null}
          {canDeleteBuilder ? (
            <Button
              variant="danger"
              size="compact"
              onClick={() => setDeleteDialogOpen(true)}
            >
              Delete Blueprint
            </Button>
          ) : builderDeleteBlocked ? (
            <Button
              variant="danger"
              size="compact"
              disabled
              ariaDescribedBy="blueprint-builder-delete-blocked"
            >
              Delete Blueprint
            </Button>
          ) : null}
        </div>
      </header>
      {builderDeleteBlocked ? (
        <p id="blueprint-builder-delete-blocked" className="blueprint-builder-note">
          {builderDeleteBlocked}
        </p>
      ) : null}

      {loadError ? (
        <div className="blueprint-builder-error" role="alert">
          <p>{loadError.message}</p>
          <Button variant="secondary" size="compact" onClick={() => void loadDraft()}>
            Retry
          </Button>
        </div>
      ) : null}

      {saveError ? (
        <div className="blueprint-builder-error" role="alert">
          {saveError}
        </div>
      ) : null}

      {!readOnly && validationError ? (
        <div
          className="blueprint-builder-error blueprint-builder-validation-banner"
          role={hasInlineInspectorAlert ? 'region' : 'alert'}
          aria-label={hasInlineInspectorAlert ? 'Blueprint validation error' : undefined}
        >
          <div>
            <strong>{validationError.message}</strong>
            <span className="blueprint-builder-validation-field"> ({validationError.field})</span>
          </div>
          {validationTarget?.route && location.pathname !== validationTarget.route ? (
            <Link className="blueprint-builder-nav-link" to={validationTarget.route}>
              Inspect {validationTarget.label}
            </Link>
          ) : null}
        </div>
      ) : null}

      {!readOnly && validationWarnings.length > 0 ? (
        <div className="blueprint-builder-warning" role="status" aria-live="polite">
          {validationWarnings.map((warning, idx) => (
            <p key={`${warning.code}:${warning.field}:${idx}`}>
              {warning.message} ({warning.field})
            </p>
          ))}
        </div>
      ) : null}

      {!readOnly && validationUnavailable ? (
        <div className="blueprint-builder-validation-unavailable" role="status" aria-live="polite">
          Live validation unavailable: {validationUnavailable}
        </div>
      ) : null}

      {detail?.needsAdjustmentTruncated ? (
        <div className="blueprint-builder-warning" role="status" aria-live="polite">
          <p>
            {detail.needsAdjustmentWarning
              ?? `Connector drift check evaluated only the first ${detail.needsAdjustmentRefCap ?? 100} distinct connector references.`}
          </p>
        </div>
      ) : null}

      {loading ? (
        <p role="status">Loading Blueprint builder…</p>
      ) : doc && isSettings ? (
        <section className="blueprint-builder-settings" aria-label="Blueprint settings">
          <h2>Blueprint settings</h2>
          <div className="blueprint-builder-settings-grid">
            <label>
              Name
              <input
                value={String(doc.blueprint.name ?? '')}
                disabled={readOnly}
                onChange={event => commitDocument({
                  ...doc,
                  blueprint: { ...doc.blueprint, name: event.target.value },
                })}
              />
            </label>
            <label>
              Key
              <input
                value={String(doc.blueprint.key ?? '')}
                disabled={readOnly}
                onChange={event => commitDocument({
                  ...doc,
                  blueprint: { ...doc.blueprint, key: event.target.value },
                })}
              />
            </label>
            <label>
              Summary
              <input
                value={String(doc.blueprint.summary ?? '')}
                disabled={readOnly}
                onChange={event => commitDocument({
                  ...doc,
                  blueprint: { ...doc.blueprint, summary: event.target.value },
                })}
              />
            </label>
            <label>
              Tags
              <input
                aria-label="Blueprint tags"
                value={Array.isArray(doc.blueprint.tags) ? doc.blueprint.tags.map(String).join(', ') : ''}
                disabled={readOnly}
                placeholder="comma-separated tags"
                onChange={event => commitDocument({
                  ...doc,
                  blueprint: {
                    ...doc.blueprint,
                    tags: event.target.value.split(',').map(tag => tag.trim()).filter(Boolean),
                  },
                })}
              />
            </label>
            <label>
              Target mode
              <Select
                value={doc.target.mode}
                disabled={readOnly}
                onChange={event => {
                  const nextMode = event.target.value === 'existing-project' ? 'existing-project' : 'new-project';
                  if (nextMode === 'existing-project') {
                    const baseExisting: BlueprintDocument = {
                      ...doc,
                      target: { mode: 'existing-project', project: '' },
                    };
                    const withBinding = setFieldMark(baseExisting, ['target', 'project'], 'must-fill', {
                      targetMode: 'existing-project',
                      label: 'Target project',
                      parameterKey: 'target_project',
                    });
                    commitDocument(pruneOrphanedParameters(withBinding));
                  } else {
                    const nextDoc: BlueprintDocument = {
                      ...doc,
                      target: { mode: 'new-project', project: { name: String(doc.blueprint.name || 'New Project') } },
                    };
                    commitDocument(pruneOrphanedParameters(nextDoc));
                  }
                }}
              >
                <option value="new-project">New Project</option>
                <option value="existing-project">Existing Project</option>
              </Select>
            </label>
          </div>

          <div className="blueprint-builder-target-field">
            <label>
              Description
              <textarea
                aria-label="Blueprint description"
                className="blueprint-builder-textarea"
                rows={3}
                value={String(doc.blueprint.description ?? '')}
                disabled={readOnly}
                onChange={event => commitDocument({
                  ...doc,
                  blueprint: { ...doc.blueprint, description: event.target.value },
                })}
              />
            </label>
          </div>

          {doc.target.mode === 'new-project' && typeof doc.target.project === 'object' ? (
            <div className="blueprint-builder-target-fields">
              <div className="blueprint-builder-target-field">
                <label>
                  New Project name
                  <input
                    value={String((doc.target.project as Record<string, unknown>).name ?? '')}
                    disabled={readOnly || isPlaceholderString((doc.target.project as Record<string, unknown>).name)}
                    onChange={event =>
                      commitDocument({
                        ...doc,
                        target: {
                          ...doc.target,
                          project: {
                            ...(doc.target.project as Record<string, unknown>),
                            name: event.target.value,
                          },
                        },
                      })
                    }
                  />
                </label>
                <FieldMarkAdornment
                  document={doc}
                  path={['target', 'project', 'name']}
                  fieldLabel="Target project name"
                  onChangeDocument={commitDocument}
                  readOnly={readOnly}
                />
              </div>

              <div className="blueprint-builder-target-field">
                <label>
                  New Project description
                  <textarea
                    aria-label="Target project description"
                    className="blueprint-builder-textarea"
                    rows={2}
                    value={String((doc.target.project as Record<string, unknown>).description ?? '')}
                    disabled={readOnly || isPlaceholderString((doc.target.project as Record<string, unknown>).description)}
                    onChange={event =>
                      commitDocument({
                        ...doc,
                        target: {
                          ...doc.target,
                          project: {
                            ...(doc.target.project as Record<string, unknown>),
                            description: event.target.value,
                          },
                        },
                      })
                    }
                  />
                </label>
                <FieldMarkAdornment
                  document={doc}
                  path={['target', 'project', 'description']}
                  fieldLabel="Target project description"
                  onChangeDocument={commitDocument}
                  readOnly={readOnly}
                />
              </div>

              <div className="blueprint-builder-target-field">
                <label>
                  New Project goal
                  <textarea
                    aria-label="Target project goal"
                    className="blueprint-builder-textarea"
                    rows={2}
                    value={String((doc.target.project as Record<string, unknown>).goal ?? '')}
                    disabled={readOnly || isPlaceholderString((doc.target.project as Record<string, unknown>).goal)}
                    onChange={event =>
                      commitDocument({
                        ...doc,
                        target: {
                          ...doc.target,
                          project: {
                            ...(doc.target.project as Record<string, unknown>),
                            goal: event.target.value,
                          },
                        },
                      })
                    }
                  />
                </label>
                <FieldMarkAdornment
                  document={doc}
                  path={['target', 'project', 'goal']}
                  fieldLabel="Target project goal"
                  onChangeDocument={commitDocument}
                  readOnly={readOnly}
                />
              </div>

              <label className="blueprint-builder-checkbox">
                <input
                  type="checkbox"
                  checked={Boolean(doc.target.allowExisting)}
                  disabled={readOnly}
                  onChange={event => {
                    const nextTarget: BlueprintDocument['target'] = {
                      mode: 'new-project',
                      project: doc.target.project,
                    };
                    if (event.target.checked) {
                      nextTarget.allowExisting = true;
                    }
                    commitDocument({ ...doc, target: nextTarget });
                  }}
                />
                <span>Allow using an existing Project at instantiation</span>
              </label>
            </div>
          ) : (
            <div className="blueprint-builder-target-field">
              <p className="blueprint-builder-note">
                Target project & phase bands: {CHOSEN_AT_USE_LABEL} ({String(doc.target.project || '')})
              </p>
              <FieldMarkAdornment
                document={doc}
                path={['target', 'project']}
                fieldLabel="Target project"
                onChangeDocument={commitDocument}
                context={{ targetMode: 'existing-project' }}
                readOnly={readOnly}
              />
            </div>
          )}

          <BlueprintReportsEditor
            document={doc}
            onChangeDocument={commitDocument}
            readOnly={readOnly}
          />

          <BlueprintReferencesPanel references={doc.references ?? []} />
          <Link className="blueprint-builder-nav-link" to={basePath}>
            Back to map
          </Link>
        </section>
      ) : doc ? (
        <div
          className={`blueprint-builder-workspace${inspectorExpanded && selectedNodeKey ? ' blueprint-builder-workspace--inspector-expanded' : ''}`}
        >
          {!showMobileInspectorOnly && !(inspectorExpanded && selectedNodeKey) ? (
            <BlueprintMap
              document={doc}
              selectedKey={selectedNodeKey}
              readOnly={readOnly}
              nodeErrors={nodeValidationErrors}
              cycleError={cycleError}
              onClearCycleError={() => setCycleError(null)}
              onSelectNode={handleSelectNode}
              onAddTask={handleAddTask}
              onAddGate={handleAddGate}
              pickingArm={activePickingArm}
              onToggleArmTask={handleToggleArmTaskFromMap}
              onCancelArmPicking={() => setPickingArmState(null)}
              onAddAfter={handleAddAfter}
              onAddDependency={handleAddDependency}
              onRemoveDependency={handleRemoveDependency}
              onMoveNodeToPhase={(nodeKey, phaseKey) => commitDocument(moveTaskToPhase(doc, nodeKey, phaseKey))}
              onAddPhase={() => commitDocument(addPhaseToDocument(doc).document)}
              onRenamePhase={(phaseKey, name) => commitDocument(renamePhaseInDocument(doc, phaseKey, name))}
              onReorderPhase={(phaseKey, dir) => commitDocument(reorderPhaseInDocument(doc, phaseKey, dir))}
              onDeletePhase={phaseKey => commitDocument(deletePhaseFromDocument(doc, phaseKey))}
            />
          ) : null}

          {selectedNodeKey && activeTask && activeTaskFormValue ? (
            <aside
              className={`blueprint-builder-inspector${inspectorExpanded ? ' blueprint-builder-inspector--expanded' : ''}`}
              aria-label={`Task inspector: ${selectedNodeKey}`}
            >
              <div className="blueprint-builder-inspector-head">
                <Link className="blueprint-builder-nav-link" to={basePath}>
                  <ChevronLeft size={16} aria-hidden="true" /> Back to map
                </Link>
                <div className="blueprint-builder-inspector-actions">
                  <Button
                    variant="secondary"
                    size="compact"
                    icon={inspectorExpanded ? <Minimize2 size={16} aria-hidden="true" /> : <Maximize2 size={16} aria-hidden="true" />}
                    ariaLabel={inspectorExpanded ? 'Collapse inspector' : 'Expand inspector'}
                    ariaExpanded={inspectorExpanded}
                    onClick={() => setInspectorExpanded(prev => !prev)}
                  >
                    {inspectorExpanded ? 'Collapse' : 'Expand'}
                  </Button>
                  {!readOnly && (
                    <Button
                      variant="danger"
                      size="compact"
                      onClick={() => handleDeleteTask(selectedNodeKey)}
                    >
                      Delete task
                    </Button>
                  )}
                </div>
              </div>

              <TaskForm
                value={activeTaskFormValue}
                onChange={handleTaskFormChange}
                mode="blueprint"
                options={{
                  ...formOptions,
                  phases: blueprintPhaseOptions,
                  shepherdDescriptor: shepherdDescState.descriptor,
                  shepherdDescriptorLoading: shepherdDescState.loading,
                  shepherdDescriptorError: shepherdDescState.error,
                  verifierDescriptor: verifierDescState.descriptor,
                  verifierDescriptorLoading: verifierDescState.loading,
                  verifierDescriptorError: verifierDescState.error,
                }}
                fieldAdornment={renderTaskFieldAdornment}
                lockedFields={taskLockedFields}
                errorsByField={taskErrorsByField}
              />

              <fieldset className="blueprint-builder-depends-on">
                <legend>Depends on</legend>
                {cycleError ? (
                  <p className="blueprint-builder-error" role={showMobileInspectorOnly ? 'alert' : undefined}>
                    {cycleError}
                  </p>
                ) : null}
                {availableDependencyTargets.length === 0 ? (
                  <p className="blueprint-builder-note">Add another Task or Gate to link dependencies.</p>
                ) : (
                  <ul className="blueprint-builder-deps-list">
                    {availableDependencyTargets.map(target => {
                      const checked = activeTaskDeps.includes(target.key);
                      return (
                        <li key={target.key}>
                          <label>
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={readOnly}
                              onChange={event => handleToggleDependency(target.key, event.target.checked)}
                            />
                            <span>{target.title} ({target.key})</span>
                          </label>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </fieldset>
            </aside>
          ) : selectedNodeKey && activeGate ? (
            <aside
              className={`blueprint-builder-inspector${inspectorExpanded ? ' blueprint-builder-inspector--expanded' : ''}`}
              aria-label={`Gate inspector: ${selectedNodeKey}`}
            >
              <BlueprintGateInspector
                document={doc}
                gateIndex={activeGateIndex}
                gate={activeGate}
                principals={formOptions.principals}
                basePath={basePath}
                readOnly={readOnly}
                expanded={inspectorExpanded}
                onToggleExpand={() => setInspectorExpanded(prev => !prev)}
                cycleError={cycleError}
                validationError={gateValidationError}
                pickingArmKey={activePickingArm?.armKey ?? null}
                onChangeDocument={commitDocument}
                onRenameGateKey={handleRenameGateKey}
                onDeleteGate={handleDeleteGate}
                onToggleDependency={handleToggleDependency}
                onToggleMapPick={armKey => {
                  const gateKey = String(activeGate.key ?? '');
                  setPickingArmState(prev =>
                    prev && prev.gateKey === gateKey && prev.armKey === armKey
                      ? null
                      : { gateKey, armKey },
                  );
                }}
                onArmError={setCycleError}
              />
            </aside>
          ) : selectedNodeKey ? (
            <aside className="blueprint-builder-inspector" aria-label="Inspector unavailable">
              <p className="blueprint-builder-note">
                Node "{selectedNodeKey}" was not found in this Blueprint.
              </p>
              <Link className="blueprint-builder-nav-link" to={basePath}>
                <ChevronLeft size={16} aria-hidden="true" /> Back to map
              </Link>
            </aside>
          ) : null}
          {!showMobileInspectorOnly && !(inspectorExpanded && selectedNodeKey) ? (
            <BlueprintReferencesPanel references={doc.references ?? []} />
          ) : null}
        </div>
      ) : null}
      {deleteDialogOpen && detail ? (
        <BlueprintDeleteDialog
          blueprint={{ id: detail.id, key: detail.key, name: detail.name }}
          onBeforeDelete={() => {
            if (saveTimerRef.current !== null) {
              window.clearTimeout(saveTimerRef.current);
              saveTimerRef.current = null;
            }
            cancelPendingValidation();
          }}
          onCancel={() => setDeleteDialogOpen(false)}
          onDeleted={() => {
            setDeleteDialogOpen(false);
            navigate('/blueprints', { replace: true });
          }}
        />
      ) : null}
    </div>
  );
}
