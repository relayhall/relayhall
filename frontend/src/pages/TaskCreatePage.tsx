import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft } from 'lucide-react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { Task, TaskDueAtWrite, TaskExecutionProfile, TaskPriority, TaskStatus, TaskWritePayload } from '../types/task';
import { Button } from '../components/Button';
import { authenticatedFetch } from '../utils/auth';
import { useOptionalToast } from '../contexts/ToastContext';
import { inboxPhaseInForce } from '../components/tasks/PhaseSelect';
import { TASK_STATUS_OPTIONS, parseTagsInput } from '../components/tasks/taskFieldEditors';
import {
  TaskForm,
  splitTaskFormReportLinks,
  type TaskFormDraftLink,
  type TaskFormDraftSubtask,
  type TaskFormValue,
} from '../components/tasks/TaskForm';
import { useTaskFormOptions } from '../hooks/useTaskFormOptions';
import { TaskCreateRoleProfiles } from '../components/tasks/TaskCreateRoleProfiles';
import { createRoleProfilesPayload, type RoleProfileDrafts } from '../components/tasks/roleProfiles';
import { createdParkedForAdjustment } from '../components/tasks/RoleNeedsAdjustmentNotice';
import './TaskDetailPage.css';
import './TaskCreatePage.css';

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || '/api';

/**
 * Routed Task creation (design 986be411 §7, owner ruling E6 — the declared
 * amendment to spec 3cdf6e65 §3.7): `/tasks/new` mounts the Task-details
 * design language in CREATE mode, delegating presentation to the pure shared
 * `TaskForm` (`BP-FORM`, design §4.1) and data fetching to `useTaskFormOptions`.
 *
 * Tasks are created PARKED: arming is an explicit act on the details page
 * the creator lands on (strategy §2.6 direction).
 */
const parseMultilineList = (value: string): string[] =>
  value.split('\n').map(line => line.replace(/^[-*]\s*/, '').trim()).filter(Boolean);

export const splitReportLinks = splitTaskFormReportLinks;

export function TaskCreatePage() {
  const navigate = useNavigate();
  const toast = useOptionalToast();
  const [searchParams] = useSearchParams();

  const chosenStatus = (value: string | null): TaskStatus | null =>
    TASK_STATUS_OPTIONS.some(status => status.value === value && status.value !== 'archived') ? (value as TaskStatus) : null;

  const [title, setTitle] = useState(() => searchParams.get('title') ?? '');
  const [description, setDescription] = useState('');
  const [definitionOfDone, setDefinitionOfDone] = useState('');
  const [constraints, setConstraints] = useState('');
  const [statusChoice, setStatusChoice] = useState<TaskStatus | null>(() => chosenStatus(searchParams.get('status')));
  const [priority, setPriority] = useState<TaskPriority>('normal');
  const [projectName, setProjectName] = useState(() => searchParams.get('project') ?? '');
  const [phaseChoice, setPhaseChoice] = useState<string | null>(() => searchParams.get('phaseId') || null);
  const [tags, setTags] = useState('');
  const [dueAt, setDueAt] = useState<TaskDueAtWrite>(null);
  const [dueRefusal, setDueRefusal] = useState<string | null>(null);
  const [personalityId, setPersonalityId] = useState('');
  const [model, setModel] = useState('');
  const [thinking, setThinking] = useState('');
  const [executionProfile, setExecutionProfile] = useState<TaskExecutionProfile | null>(() => {
    const prefillServiceId = searchParams.get('serviceId')?.trim();
    if (!prefillServiceId) return null;
    const prefillUnitRef = searchParams.get('unitRef')?.trim();
    const prefillVerRaw = Number(searchParams.get('descriptorVersion'));
    return {
      serviceId: prefillServiceId,
      ...(Number.isInteger(prefillVerRaw) && prefillVerRaw > 0 ? { descriptorVersion: prefillVerRaw } : {}),
      ...(prefillUnitRef ? { unitRef: prefillUnitRef } : {}),
      options: {},
    } as TaskExecutionProfile;
  });
  const [executionWarrantId, setExecutionWarrantId] = useState<string | null>(null);
  const [shepherdPrincipalId, setShepherdPrincipalId] = useState<string | null>(null);
  const [intendedAssigneePrincipalId, setIntendedAssigneePrincipalId] = useState<string | null>(null);
  const [maxRunRetries, setMaxRunRetries] = useState<number | undefined>(undefined);
  const [verifierPrincipalId, setVerifierPrincipalId] = useState<string | null>(null);
  const [verificationNone, setVerificationNone] = useState(false);
  const [roleProfileDrafts, setRoleProfileDrafts] = useState<RoleProfileDrafts>({});
  const [subtasks, setSubtasks] = useState<TaskFormDraftSubtask[]>([]);
  const [newSubtask, setNewSubtask] = useState('');
  const [links, setLinks] = useState<TaskFormDraftLink[]>([]);
  const [newLinkTitle, setNewLinkTitle] = useState('');
  const [newLinkUrl, setNewLinkUrl] = useState('');
  const [blockedReason, setBlockedReason] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const titleRef = useRef<HTMLInputElement>(null);

  const initialSnapshotRef = useRef<string | null>(null);
  const formSnapshot = JSON.stringify({
    title, description, definitionOfDone, constraints, statusChoice, priority,
    projectName, phaseChoice, tags, personalityId, model, thinking,
    executionProfile, verifierPrincipalId, verificationNone, roleProfileDrafts, subtasks, links, blockedReason,
    dueAt,
    newSubtask, newLinkTitle, newLinkUrl,
  });
  if (initialSnapshotRef.current === null) initialSnapshotRef.current = formSnapshot;
  const dirty = formSnapshot !== initialSnapshotRef.current;
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;

  useEffect(() => { titleRef.current?.focus(); }, []);

  const guardedHistoryIndexRef = useRef<number | null>(null);
  const restoringHistoryRef = useRef(false);
  useEffect(() => {
    guardedHistoryIndexRef.current = typeof window.history.state?.idx === 'number' ? window.history.state.idx : null;
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (!dirtyRef.current) return;
      event.preventDefault();
      event.returnValue = '';
    };
    const guardLinks = (event: MouseEvent) => {
      if (!dirtyRef.current) return;
      const link = (event.target as Element | null)?.closest('a[href]');
      if (!link || !window.confirm('Discard this unsaved Task?')) { if (link) event.preventDefault(); }
    };
    const guardHistoryTraversal = (event: PopStateEvent) => {
      if (restoringHistoryRef.current) {
        restoringHistoryRef.current = false;
        event.stopImmediatePropagation();
        return;
      }
      if (!dirtyRef.current) return;
      if (window.confirm('Discard this unsaved Task?')) return;
      event.stopImmediatePropagation();
      const currentIndex = guardedHistoryIndexRef.current;
      const nextIndex = typeof event.state?.idx === 'number' ? event.state.idx : null;
      restoringHistoryRef.current = true;
      if (currentIndex !== null && nextIndex !== null && currentIndex !== nextIndex) {
        window.history.go(currentIndex - nextIndex);
      } else {
        window.history.forward();
      }
    };
    window.addEventListener('beforeunload', beforeUnload);
    window.addEventListener('popstate', guardHistoryTraversal, true);
    document.addEventListener('click', guardLinks, true);
    return () => {
      window.removeEventListener('beforeunload', beforeUnload);
      window.removeEventListener('popstate', guardHistoryTraversal, true);
      document.removeEventListener('click', guardLinks, true);
    };
  }, []);
  useEffect(() => { document.title = 'New Task · RelayHall'; }, []);

  const formOptions = useTaskFormOptions({
    projectName,
    phaseChoice,
    serviceId: executionProfile?.serviceId ?? null,
    warrantsEnabled: Boolean(executionProfile?.serviceId),
  });
  const currentProject = useMemo(
    () => formOptions.projects.find(project => project.name === projectName) || null,
    [formOptions.projects, projectName],
  );

  const inboxPhaseId = inboxPhaseInForce(formOptions.phases, currentProject?.inboxPhaseId);
  const phaseId = phaseChoice ?? inboxPhaseId ?? '';
  const status: TaskStatus = statusChoice ?? (inboxPhaseId !== null && phaseId === inboxPhaseId ? 'ideas' : 'todo');

  const matchedConnector = executionProfile?.serviceId
    ? formOptions.connectors.find((c) => c.id === executionProfile.serviceId) ?? null
    : null;

  const formValue: TaskFormValue = {
    title,
    description,
    definitionOfDone,
    constraints,
    status,
    priority,
    projectName,
    phaseId,
    tags,
    dueAt,
    personalityId,
    model,
    thinking,
    executionProfile,
    executionWarrantId,
    shepherdPrincipalId,
    intendedAssigneePrincipalId,
    maxRunRetries,
    verifierPrincipalId,
    verificationNone,
    shepherdHandle: '',
    verifierHandle: '',
    implementerServiceName: matchedConnector?.name ?? '',
    subtasks,
    links,
    blockedReason,
    draftSubtask: newSubtask,
    draftLinkTitle: newLinkTitle,
    draftLinkUrl: newLinkUrl,
  };

  const handleFormChange = (next: TaskFormValue) => {
    setTitle(next.title);
    setDescription(next.description);
    setDefinitionOfDone(next.definitionOfDone);
    setConstraints(next.constraints);
    if (next.status !== status) setStatusChoice(next.status);
    setPriority(next.priority);
    if (next.projectName !== projectName) {
      setProjectName(next.projectName);
      setPhaseChoice(null);
      setVerifierPrincipalId(null);
      setExecutionWarrantId(null);
    } else if (next.phaseId !== phaseId) {
      setPhaseChoice(next.phaseId);
    }
    setTags(next.tags);
    if (next.dueAt !== dueAt) {
      setDueAt(next.dueAt);
      setDueRefusal(null);
    }
    setPersonalityId(next.personalityId);
    setModel(next.model);
    setThinking(next.thinking);
    setExecutionProfile(next.executionProfile);
    setExecutionWarrantId(next.executionWarrantId);
    setShepherdPrincipalId(next.shepherdPrincipalId ?? null);
    setIntendedAssigneePrincipalId(next.intendedAssigneePrincipalId ?? null);
    setMaxRunRetries(next.maxRunRetries);
    setVerifierPrincipalId(next.verifierPrincipalId);
    setVerificationNone(next.verificationNone);
    setSubtasks(next.subtasks);
    setLinks(next.links);
    setBlockedReason(next.blockedReason);
    setNewSubtask(next.draftSubtask ?? '');
    setNewLinkTitle(next.draftLinkTitle ?? '');
    setNewLinkUrl(next.draftLinkUrl ?? '');
  };

  const create = async () => {
    if (!title.trim()) {
      setError('Title is required');
      titleRef.current?.focus();
      return;
    }
    if (dueRefusal) {
      setError(dueRefusal);
      return;
    }
    setSaving(true);
    setError('');
    const chosen = splitReportLinks(links);
    const roleProfiles = createRoleProfilesPayload(roleProfileDrafts, { assigneeHasConnector: Boolean(executionProfile?.serviceId) });
    const payload: TaskWritePayload = {
      title: title.trim(),
      description: description.trim(),
      project: projectName.trim() || undefined,
      phaseId: phaseId || (phaseChoice === '' ? null : undefined),
      priority,
      status,
      tags: parseTagsInput(tags),
      // F4: connector tasks carry no board-native model — descriptor options
      // are the sole execution source.
      model: executionProfile?.serviceId ? undefined : (model || undefined),
      thinking: executionProfile?.serviceId ? undefined : ((thinking || undefined) as Task['thinking']),
      ...(executionProfile ? { executionProfile } : {}),
      ...(executionProfile?.serviceId && executionWarrantId ? { executionWarrantId } : {}),
      ...(shepherdPrincipalId ? { shepherdPrincipalId } : {}),
      ...(intendedAssigneePrincipalId ? { intendedAssigneePrincipalId } : {}),
      ...(maxRunRetries !== undefined ? { maxRunRetries } : {}),
      ...(verifierPrincipalId ? { verifierPrincipalId } : {}),
      ...(verificationNone ? { verificationNone: true } : {}),
      ...(roleProfiles ? { roleProfiles } : {}),
      definitionOfDone: parseMultilineList(definitionOfDone),
      constraints: parseMultilineList(constraints),
      personalityId: personalityId || undefined,
      subtasks: subtasks as unknown as Task['subtasks'],
      links: chosen.links as unknown as Task['links'],
      blockedReason: status === 'stuck' ? blockedReason.trim() : undefined,
      ...(dueAt ? { dueAt } : {}),
    };
    try {
      const response = await authenticatedFetch(`${API_BASE_URL}/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.success || !data.task?.id) {
        const message = data.error || data.message || 'The Task could not be created.';
        if ((data.details?.field ?? data.field) === 'dueAt') {
          setDueRefusal(message);
          return;
        }
        setError(message);
        return;
      }
      let notLinked = chosen.unresolved;
      for (const reportId of chosen.reportIds) {
        try {
          const linked = await authenticatedFetch(`${API_BASE_URL}/tasks/${encodeURIComponent(data.task.id)}/report-links`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ reportId }),
          });
          const answer = await linked.json().catch(() => ({}));
          if (!linked.ok || answer.success === false) notLinked += 1;
        } catch { notLinked += 1; }
      }
      if (notLinked > 0) toast?.showError(`The Task was created, but ${notLinked === 1 ? 'one chosen Report was' : `${notLinked} chosen Reports were`} not linked. Link them from the Task's Reports & handovers section.`);
      // Card e8abb985 OL-2b: a Task born armed with a drifted role is created parked;
      // the Task page says so. The plain navigation below stays one line (FEAT-A drill anchor).
      if (createdParkedForAdjustment(data)) {
        navigate(`/tasks/${data.task.id}`, { state: { dueAtResolution: data.dueAtResolution, createdParkedForAdjustment: true } });
        return;
      }
      navigate(`/tasks/${data.task.id}`, { state: { dueAtResolution: data.dueAtResolution } });
    } catch {
      setError('The Task could not be created.');
    } finally {
      setSaving(false);
    }
  };

  const cancel = () => {
    if (dirty && !window.confirm('Discard this unsaved Task?')) return;
    navigate('/tasks');
  };

  const principalLabel = (id: string | null) => {
    if (!id) return null;
    const found = formOptions.principals.find(p => p.id === id);
    if (!found) return id;
    return found.displayName ? `${found.displayName} (@${found.handle})` : `@${found.handle}`;
  };
  const roleWhoLabels = {
    implementer: matchedConnector?.name ?? executionProfile?.serviceId ?? principalLabel(intendedAssigneePrincipalId) ?? 'Anyone who may take it',
    shepherd: principalLabel(shepherdPrincipalId) ?? 'Inherited / unassigned',
    verifier: verificationNone ? 'No verification' : (principalLabel(verifierPrincipalId) ?? 'Inherited / unassigned'),
  };
  const roleConnectorFlags = {
    implementer: Boolean(executionProfile?.serviceId),
    shepherd: Boolean(roleProfileDrafts.shepherd?.execution?.serviceId || (shepherdPrincipalId && formOptions.principals.find(p => p.id === shepherdPrincipalId)?.kind === 'service')),
    verifier: !verificationNone && Boolean(roleProfileDrafts.verifier?.execution?.serviceId || (verifierPrincipalId && formOptions.principals.find(p => p.id === verifierPrincipalId)?.kind === 'service')),
  };
  const personHeldRoles = {
    implementer: Boolean(!executionProfile?.serviceId && intendedAssigneePrincipalId),
    shepherd: Boolean(!roleProfileDrafts.shepherd?.execution?.serviceId && shepherdPrincipalId && formOptions.principals.find(p => p.id === shepherdPrincipalId)?.kind === 'human'),
    verifier: Boolean(!verificationNone && !roleProfileDrafts.verifier?.execution?.serviceId && verifierPrincipalId && formOptions.principals.find(p => p.id === verifierPrincipalId)?.kind === 'human'),
  };

  return (
    <div className="task-detail-page task-create-page">
      <TaskForm
        value={formValue}
        onChange={handleFormChange}
        mode="task"
        options={formOptions}
        dueRefusal={dueRefusal}
        formError={error}
        titleRef={titleRef}
        railExtras={{
          'role-execution': (
            <TaskCreateRoleProfiles
              value={roleProfileDrafts}
              onChange={setRoleProfileDrafts}
              personalities={formOptions.personalities ?? []}
              assigneeHasConnector={Boolean(executionProfile?.serviceId)}
              whoLabels={roleWhoLabels}
              roleHasConnector={roleConnectorFlags}
              personHeldRoles={personHeldRoles}
              disabled={saving}
            />
          ),
        }}
        backLink={<Link className="task-detail-back" to="/tasks"><ChevronLeft size={16} aria-hidden="true" /> Tasks</Link>}
        headerActions={(
          <>
            <Button variant="primary" className="task-create-primary" disabled={saving || dueRefusal !== null} onClick={() => void create()}>
              {saving ? 'Creating…' : 'Create Task'}
            </Button>
            <Button variant="secondary" disabled={saving} onClick={cancel}>Cancel</Button>
          </>
        )}
      />
    </div>
  );
}
