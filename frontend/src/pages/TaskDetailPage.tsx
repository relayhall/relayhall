import { TaskAccountOwnershipPanel } from '../components/tasks/TaskAccountOwnershipPanel';
import { TaskContentHoldSection } from '../components/tasks/TaskContentHoldSection';
import { RequestChangeDrawerButton } from '../components/approvals/RequestChangeDrawer';
import { useTaskActivity } from '../hooks/useTaskActivity';
import { useTaskAgentWrites } from '../hooks/useTaskAgentWrites';
import { TaskAgentWriteLine, agentWriteWords } from '../components/tasks/TaskAgentWriteLine';
import { useTaskSessionActivity } from '../hooks/useTaskSessionActivity';
import { TaskSessionLine, sessionActivityWords } from '../components/tasks/TaskSessionLine';
import { taskWorkState } from '../components/tasks/taskWorkState';
import { MENU_FOLD_KEYS, formsAtLevel, lastAppliedStep, planHeaderFold, rowWidthAtLevel, type FoldForm, type FoldItem, type FoldKey } from '../components/tasks/taskHeaderFold';
import { TaskAgentSessionsPanel } from '../components/tasks/TaskAgentSessionsPanel';
import { ContextPreview, ContextPreviewTrigger, ContextPreviewPanel, usePreviewDisclosure } from '../components/BriefContextPreview';
import { ShareButton } from '../components/access/ShareButton';
import { OpenInAccessMapLink, useAccessMapLinkAllowed } from '../components/accessMap/OpenInAccessMapLink';
import { TaskTextSectionEditor as EditableSection } from '../components/tasks/TaskTextSectionEditor';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertOctagon, AlertTriangle, ChevronLeft, Copy, FileText, GitFork, Info, Lock, MoreHorizontal, PanelRight, PauseCircle, RotateCcw, Share2, Undo2, UserCheck, Zap } from 'lucide-react';
import { Link, Navigate, useHref, useLocation, useNavigate, useParams } from 'react-router-dom';
import { DueAtResolution, SubtaskStatus, SubtaskTransitionDetails, Task, TaskDueAtWrite, TaskPriority, TaskStatus, TaskWritePayload } from '../types/task';
import { TaskRoleProfilesSection, type TaskRoleProfilesSectionProps } from '../components/tasks/TaskRoleProfilesSection';
import { CREATED_PARKED_TEXT } from '../components/tasks/RoleNeedsAdjustmentNotice';
import { formatExecutionWriteNotice } from '../components/tasks/roleProfiles';
import { authenticatedFetch } from '../utils/auth';
import { TaskSuccessCriteria } from '../components/tasks/TaskSuccessCriteria';
import { TaskDependenciesField, TaskDependentsList } from '../components/tasks/TaskDependenciesField';
import { TaskReportsUnified } from '../components/tasks/TaskReportLinksField';
import { KnowledgeDocumentUpload } from '../components/knowledge/KnowledgeDocumentUpload';
import { KnowledgeAttachmentPreview } from '../components/knowledge/KnowledgeAttachmentPreview';
import { KnowledgeDocumentLinkDialog, UNAVAILABLE_DOCUMENT_MESSAGE, type KnowledgeDocumentAttachmentData } from '../components/knowledge/KnowledgeDocumentLinkDialog';
import { formatBytes, uploadableDocumentSourcesOf } from '../components/knowledge/knowledgeDocumentUpload';
import type { KnowledgeSource } from '../components/knowledge/knowledgeModel';
import { makeIdempotencyKey } from '../utils/resources';
import { TaskDetailColumnHeader, handleColumnExpandEscape, useCurrentSection } from '../components/tasks/TaskDetailColumn';
import { getTaskBoardOriginBoardUrl } from '../utils/taskBoardNavigation';
import { useRelayHallConfig } from '../contexts/RelayHallConfigContext';
import { useOptionalToast } from '../contexts/ToastContext';
import { taskDetailSectionsFor } from '../components/tasks/taskDetailSectionRegistry';
import { parseTaskDetailSections } from '../components/tasks/taskDetailSections';
import { renderTaskMarkdown } from '../components/tasks/renderTaskMarkdown';
import { MarkdownHtml } from '../components/markdown/MarkdownHtml';
import { SubtaskList } from '../components/tasks/SubtaskList';
import { subtaskStatusOf } from '../components/tasks/SubtaskProgressBar';
import { NativeReviewPanel, ReviewEvidenceBreakdown, latestTaskReviewDecision, supersessionControlTaskId, useNativeReviews } from '../components/tasks/NativeReviewPanel';
import { NativeExecutionPanel } from '../components/tasks/NativeExecutionPanel';
import { TaskReviewControlsPanel, reviewAttemptsText, runRetriesText, shepherdRecoveryText, useTaskReviewControls } from '../components/tasks/TaskReviewControlsPanel';
import { VerifyDispatchPanel } from '../components/tasks/VerifyDispatchPanel';
import { TaskTimeline } from '../components/tasks/TaskTimeline';
import { PrincipalName, principalDisplayLabel, usePrincipalDirectory, type DirectoryPrincipal } from '../components/principals/principalDirectory';
import { RoleExecutorPicker, type RoleExecutorResolution } from '../components/tasks/RoleExecutorPicker';
import { useConnectors } from '../hooks/useConnectorOptions';
import { VerifierReviewBanner } from '../components/tasks/VerifierReviewBanner';
import { VerificationNoneBadge, verificationModeLabel } from '../components/tasks/VerificationNoneBadge';
import { useMyPrincipal } from '../hooks/usePrincipals';
import { useWebSocket } from '../hooks/useWebSocket';
import { PhaseName, PhaseSelect } from '../components/tasks/PhaseSelect';
import { Button } from '../components/Button';
import { IconButton } from '../components/ui/IconButton';
import { useLabelTips } from '../components/ui/LabelTip';
import { Select } from '../components/ui/Select';
import { DueAtInput, EditableFrame, PrioritySelect, ProjectSelect, StatusSelect, TagsInput, TASK_STATUS_OPTIONS, parseTagsInput } from '../components/tasks/taskFieldEditors';
import './TaskDetailPage.css';
import { dueTone, formatDateTime, formatDateTimeLong, formatInstantUtc, formatRelativeDue } from '../utils/dateFormat';

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || '/api';
/** Task 1f225c9f: a Verifier return (request changes) must say what to fix. */
const RETURN_FEEDBACK_MIN_LENGTH = 12;
// The pattern lives in utils/uuid (design SK-S2); re-exported for this page's importers.
import { FULL_UUID_PATTERN } from '../utils/uuid';
export { FULL_UUID_PATTERN };

// Status/priority vocabularies and controls are the SHARED field editors
// (taskFieldEditors, candidate A5) — one source of truth for both modes.
const ARM_ACCESS_REASONS: Record<string, string> = {
  WRITE_SCOPE_REQUIRED: 'Your current sign-in or credential does not permit Task writes.',
  TASK_WRITE_REQUIRED: 'This action requires Task write access. Ask an administrator for access or hand off to an authorized executor.',
};
const UNKNOWN_ARM_ACCESS = 'Task permissions are unavailable. Refresh to check access.';
// Card 3fc32dd1: a disabled Claim says why, in the words of the lifecycle
// projection's reason (lifecycleAccess.claim.reason) — the same reason a
// refused claim answers in details.reason and records on the audit row.
const CLAIM_ACCESS_REASONS: Record<string, string> = {
  ...ARM_ACCESS_REASONS,
  TASK_ALREADY_ASSIGNED: "Another principal is this Task's Worker.",
  INDEPENDENT_VERIFIER: "You are this Task's Verifier, and a Verifier cannot also be its Worker.",
  TASK_NOT_ARMED: 'Arm this Task before claiming it.',
  TASK_BLOCKED: 'This Task can be claimed when every dependency is completed.',
};
const UNKNOWN_CLAIM_ACCESS = 'Claim permissions are unavailable. Refresh to check access.';
const CLAIMED_NOTICE = "You are now this Task's Worker.";
const CLAIMED_NEXT_STEP = ' Set Status to In progress to start work and save progress Reports.';
const ALREADY_ASSIGNEE_NOTICE = "You are already this Task's Worker.";

/**
 * Card 3fc32dd1: the one supported dashboard path to a progress Report, read
 * from the server's own decisions. The claimant that maintains a progress
 * Report is the Task's Assignee — a human Account exactly as a Connector — and
 * saving opens while the Task is In progress. Review, Completed and Archived
 * freeze editing by design, so they get no path.
 */
export function reportPathGuidance(task: Task): string | null {
  if (!['ideas', 'todo', 'stuck'].includes(task.status)) return null;
  const reason = task.reportMaintenanceAccess?.reason;
  if (reason === 'TASK_REPORT_FROZEN') return "You are this Task's Worker. Set Status to In progress to save a progress Report.";
  if (reason !== 'TASK_CLAIMANT_REQUIRED') return null;
  const claim = task.lifecycleAccess?.claim;
  if (claim?.allowed) return "Progress Reports are saved by this Task's Worker while it is In progress: Claim Task, then set Status to In progress.";
  if (claim?.reason === 'TASK_NOT_ARMED') return "Progress Reports are saved by this Task's Worker while it is In progress: Arm this Task, Claim Task, then set Status to In progress.";
  return null;
}

interface TaskReference {
  id?: string;
  kind?: string;
  provenance?: string;
  value?: unknown;
  label?: string;
  target_uri?: string | null;
  target_id?: string | null;
  document?: KnowledgeDocumentAttachmentData;
}

export class TaskDetailRequestError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    /** The body field the server named, when it named one. Card 7d38a6e0: a
     *  refusal that names `dueAt` is shown ON the deadline control rather than
     *  only in the page banner, so it is announced where it happened. */
    public readonly field?: string,
    public readonly code?: string,
  ) {
    super(message);
  }
}

function isTaskReadRefusal(error: unknown): boolean {
  return error instanceof TaskDetailRequestError && [401, 403, 404].includes(error.status);
}

async function readEnvelope(response: Response) {
  return response.json().catch(() => ({}));
}

/** One of the caller's own progress Reports, with the body and hash the
 * progress-report editor continues from. */
type EditableTaskReport = { id: string; title: string; content: string; content_hash: string; author_principal_id: string; status?: string };

/**
 * Card 50b5e9c4 slice 3: `GET /tasks/:id/reports` answers bounded summaries,
 * never bodies. The progress-report editor needs the caller's OWN active
 * progress Reports with their content and content hash, so this pages the
 * task-bound summaries (`scope=progress`, following `nextCursor`) and then
 * fetches each editable body explicitly from the Task-authority read
 * `GET /tasks/:id/reports/:reportId`, which needs Task read authority only,
 * as the full-row list it replaces did (round-1 B1).
 */
export async function fetchEditableTaskReports(taskId: string, principalId: string): Promise<EditableTaskReport[]> {
  const summaries: Array<{ id: string; status?: string; authorPrincipalId?: string | null }> = [];
  let cursor: string | null = null;
  for (let page = 0; page < 100; page += 1) {
    const query = new URLSearchParams({ scope: 'progress', limit: '50' });
    if (cursor) query.set('cursor', cursor);
    const response = await authenticatedFetch(`${API_BASE_URL}/tasks/${taskId}/reports?${query.toString()}`);
    const data = await readEnvelope(response);
    if (!response.ok) throw new Error(data.error || 'Task Reports are unavailable.');
    summaries.push(...(Array.isArray(data.reports) ? data.reports : []));
    cursor = data.pagination?.hasMore && typeof data.pagination.nextCursor === 'string' ? data.pagination.nextCursor : null;
    if (!cursor) break;
  }
  const own = summaries.filter(summary => summary.authorPrincipalId === principalId && summary.status === 'active');
  return Promise.all(own.map(async summary => {
    const response = await authenticatedFetch(`${API_BASE_URL}/tasks/${taskId}/reports/${summary.id}`);
    const data = await readEnvelope(response);
    if (!response.ok || !data.report) throw new Error(data.error || 'Task Reports are unavailable.');
    const report = data.report;
    return { id: report.id, title: report.title, content: report.content, content_hash: report.content_hash, author_principal_id: report.author_principal_id, status: report.status };
  }));
}

export async function fetchTaskDetail(taskId: string): Promise<Task> {
  const response = await authenticatedFetch(`${API_BASE_URL}/tasks/${encodeURIComponent(taskId)}`);
  const data = await readEnvelope(response);
  if (!response.ok || !data.success || !data.task) {
    throw new TaskDetailRequestError(response.status, data.error || data.message || 'Task details could not be loaded.');
  }
  return data.task as Task;
}

async function patchTaskDetail(taskId: string, updates: TaskWritePayload): Promise<{ task: Task; warning?: string; dueAtResolution?: DueAtResolution }> {
  const response = await authenticatedFetch(`${API_BASE_URL}/tasks/${encodeURIComponent(taskId)}`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(updates),
  });
  const data = await readEnvelope(response);
  if (!response.ok || !data.success) {
    throw new TaskDetailRequestError(response.status, data.error || data.message || 'The Task update was rejected.', typeof data.details?.field === 'string' ? data.details.field : (typeof data.field === 'string' ? data.field : undefined));
  }
  const warning = formatExecutionWriteNotice(data);
  return {
    task: (data.task || updates) as Task,
    warning,
    // Card 7d38a6e0: present when the deadline was sent as a wall clock plus a
    // zone. It carries the offset the server used and whether that clock was
    // ambiguous, which is the one thing a reader cannot work out for
    // themselves from an echoed UTC instant.
    dueAtResolution: (data.dueAtResolution || undefined) as DueAtResolution | undefined,
  };
}

async function transitionTaskSubtask(
  task: Task,
  subtaskId: string,
  nextStatus: SubtaskStatus,
  details?: SubtaskTransitionDetails,
): Promise<void> {
  const index = (task.subtasks ?? []).findIndex(subtask => subtask.id === subtaskId);
  if (index < 0) throw new Error('The subtask no longer exists.');
  const currentStatus = subtaskStatusOf(task.subtasks[index]);
  let path = `${API_BASE_URL}/tasks/${encodeURIComponent(task.id)}/subtasks/by-id/${encodeURIComponent(subtaskId)}/status`;
  let method: 'PATCH' | 'POST' = 'PATCH';
  let body: Record<string, unknown> = { status: nextStatus, reviewNote: details?.reviewNote, blockedReason: details?.blockedReason };
  const positionalRoot = `${API_BASE_URL}/tasks/${encodeURIComponent(task.id)}/subtasks/${index}`;
  if (!task.ownerControl && nextStatus === 'completed') { path = `${positionalRoot}/approve`; method = 'POST'; body = {}; }
  else if (!task.ownerControl && currentStatus === 'review' && nextStatus === 'empty') { path = `${positionalRoot}/reject`; method = 'POST'; body = { note: details?.reviewNote }; }
  else if (!task.ownerControl && nextStatus === 'skipped') { path = `${positionalRoot}/skip`; method = 'POST'; body = {}; }
  const response = await authenticatedFetch(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = await readEnvelope(response);
  if (!response.ok || !data.success) throw new Error(data.error || data.message || 'The subtask lifecycle transition was rejected.');
}

/** Report the server-selected offset for every zoned write, including folds. */
export function dueAtAmbiguityNote(resolution?: DueAtResolution): string {
  if (!resolution) return '';
  return `Deadline set to ${formatInstantUtc(resolution.instant)} in ${resolution.zone} `
    + `(UTC${resolution.offset}). If the local time happens twice, the server uses the offset after the clock change.`;
}

/**
 * E1418: in the row's last-resort scroll mode (a phone too narrow for the
 * controls that never fold) a popover inside the row would be clipped by the
 * scroller, so it is placed against the viewport instead, under its trigger.
 * Returns the custom properties the --viewport popover class reads.
 */
function useViewportPopover(
  enabled: boolean,
  open: boolean,
  anchorRef: React.RefObject<HTMLElement>,
  popoverRef: React.RefObject<HTMLElement>,
  align: 'start' | 'end',
): CSSProperties | undefined {
  const [style, setStyle] = useState<CSSProperties | undefined>(undefined);
  useLayoutEffect(() => {
    if (!enabled || !open) { setStyle(undefined); return undefined; }
    const place = () => {
      const anchor = anchorRef.current;
      const popover = popoverRef.current;
      if (!anchor || !popover) return;
      const box = anchor.getBoundingClientRect();
      const viewport = document.documentElement.clientWidth || window.innerWidth;
      const width = popover.getBoundingClientRect().width;
      const margin = 12;
      const left = align === 'start'
        ? Math.min(Math.max(margin, box.left), Math.max(margin, viewport - width - margin))
        : Math.max(margin, Math.min(box.right - width, viewport - width - margin));
      setStyle({ '--task-header-popover-top': `${Math.round(box.bottom + 4)}px`, '--task-header-popover-left': `${Math.round(left)}px` } as CSSProperties);
    };
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [enabled, open, anchorRef, popoverRef, align]);
  return style;
}

/**
 * E1418 (card 08e36f18, design 49dae6fb section 2): the header chip's inputs
 * and its state, read once per header. The ruler and the chip share it, so the
 * measured word is the shown word.
 */
function useTaskWork(task: Task) {
  const { me } = useMyPrincipal();
  const { directory } = usePrincipalDirectory();
  const key = task.id.toLowerCase();
  const writes = useTaskAgentWrites([task.id], me?.id ?? null);
  const activity = useTaskActivity([task], me?.id ?? null);
  const sessions = useTaskSessionActivity([task.id], me?.id ?? null);
  const write = writes.get(key);
  const heartbeat = activity.get(key);
  const sessionActivity = sessions.get(key);
  const assignee = task.assigneePrincipalId ?? task.ownerPrincipalId ?? null;
  const work = taskWorkState(task, heartbeat, sessionActivity, write, {
    assigneeName: assignee ? principalDisplayLabel(directory?.get(assignee), assignee) : null,
    verifierName: task.verifierPrincipalId ? principalDisplayLabel(directory?.get(task.verifierPrincipalId), task.verifierPrincipalId) : null,
  });
  return { work, write, sessionActivity };
}

type TaskWork = ReturnType<typeof useTaskWork>;

/**
 * Header v2 (card 650220f6), chip semantics per E1418: the chip says whether
 * the Task is being worked (taskWorkState), with the details on hover/focus
 * and in a click/tap popover. Board cards and the Map keep their own lines.
 */
function TaskDetailActivity({ taskWork, dotOnly, viewportPopover }: { taskWork: TaskWork; dotOnly: boolean; viewportPopover: boolean }) {
  const { work, write, sessionActivity } = taskWork;
  const [pinned, setPinned] = useState(false);
  const [hoverOpen, setHoverOpen] = useState(false);
  const [popoverShift, setPopoverShift] = useState(0);
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const closeTimerRef = useRef<number | null>(null);
  // Escape returns focus to the chip; that focus must not reopen what Escape closed.
  const keepClosedRef = useRef(false);
  const open = pinned || hoverOpen;

  const cancelHoverClose = () => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  };

  useEffect(() => () => cancelHoverClose(), []);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) {
        setPinned(false);
        setHoverOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, [open]);

  // The popover opens under the chip and is pulled back inside the viewport
  // when the chip sits near its end (a phone).
  const viewportStyle = useViewportPopover(viewportPopover, open, triggerRef, popoverRef, 'start');

  useLayoutEffect(() => {
    if (!open || viewportPopover) { setPopoverShift(0); return; }
    const popover = popoverRef.current;
    if (!popover) return;
    const box = popover.getBoundingClientRect();
    const viewport = document.documentElement.clientWidth || window.innerWidth;
    const margin = 12;
    const over = box.right - popoverShift - (viewport - margin);
    const next = over > 0 ? -Math.min(over, Math.max(0, box.left - popoverShift - margin)) : 0;
    if (Math.abs(next - popoverShift) > 0.5) setPopoverShift(next);
  }, [open, popoverShift, viewportPopover]);

  if (work.kind === 'hidden') return null;

  const writeWords = work.showAgentWriteLine && write ? agentWriteWords(write) : null;
  const sessionWords = work.showSessionLine && sessionActivity ? sessionActivityWords(sessionActivity) : null;
  const details = [writeWords?.sentence, ...work.lines, sessionWords?.sentence, work.editedLine].filter(Boolean).join(' · ');
  const summary = details ? `${work.label} · ${details}` : work.label;

  return (
    <div
      ref={wrapRef}
      className="task-header-activity"
      onMouseEnter={() => {
        cancelHoverClose();
        setHoverOpen(true);
      }}
      onMouseLeave={() => {
        cancelHoverClose();
        closeTimerRef.current = window.setTimeout(() => setHoverOpen(false), 160);
      }}
      onFocus={() => {
        cancelHoverClose();
        if (keepClosedRef.current) return;
        setHoverOpen(true);
      }}
      onBlur={event => {
        keepClosedRef.current = false;
        if (!pinned && wrapRef.current && !wrapRef.current.contains(event.relatedTarget as Node | null)) {
          cancelHoverClose();
          closeTimerRef.current = window.setTimeout(() => setHoverOpen(false), 120);
        }
      }}
      onKeyDown={event => {
        if (event.key === 'Escape' && open) {
          event.stopPropagation();
          setPinned(false);
          setHoverOpen(false);
          keepClosedRef.current = true;
          triggerRef.current?.focus();
        }
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        className={`task-header-activity-trigger task-activity task-header-activity-trigger--${work.tone}${dotOnly ? ' task-header-activity-trigger--dot' : ''}`}
        aria-expanded={open}
        aria-controls="task-header-activity-popover"
        title={summary}
        data-work-state={work.kind}
        onClick={() => {
          cancelHoverClose();
          if (pinned) {
            setPinned(false);
            setHoverOpen(false);
          } else {
            setPinned(true);
            setHoverOpen(false);
          }
        }}
      >
        {work.tone === 'attention'
          ? <AlertTriangle size={16} aria-hidden="true" className="task-header-activity-icon" />
          : <span className={`task-header-activity-dot task-header-activity-dot--${work.tone}`} aria-hidden="true" />}
        <span className="task-header-activity-label">{work.label}</span>
        {details ? <span className="sr-only">{` · ${details}`}</span> : null}
      </button>

      {open ? (
        <div
          ref={popoverRef}
          id="task-header-activity-popover"
          className={`task-header-activity-popover${viewportPopover ? ' task-header-popover--viewport' : ''}`}
          role="region"
          aria-label="Task activity details"
          style={viewportPopover ? viewportStyle : popoverShift ? { insetInlineStart: `${popoverShift}px` } : undefined}
        >
          {work.showAgentWriteLine ? <TaskAgentWriteLine write={write} focusableTime /> : null}
          {work.lines.map(line => <span key={line} className="task-header-activity-line">{line}</span>)}
          {work.showSessionLine ? <TaskSessionLine activity={sessionActivity} /> : null}
          {work.editedLine ? (
            <span className="task-header-activity-line task-header-activity-line--edited" data-testid="task-header-edited-line">{work.editedLine}</span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return <div className="task-detail-field"><dt>{label}</dt><dd>{children || 'Not set'}</dd></div>;
}

function DateValue({ value }: { value?: string | null }) {
  if (!value) return <>Not set</>;
  const date = new Date(value);
  return <time dateTime={value}>{Number.isNaN(date.valueOf()) ? value : formatDateTime(date)}</time>;
}

/**
 * Card f3322b25 (E767): a `report` entry of the legacy `links` field is a
 * Report link. It is shown and changed only in "Reports & handovers", through
 * the Report link door; the Links editor neither shows it nor drops it, so a
 * saved Links edit always sends the Task's report set back unchanged.
 */
const isReportLink = (link: { type: string }) => link.type === 'report';

export const REFERENCES_PREVIEW_LIMIT = 3;

export function isReportReference(reference: TaskReference): boolean {
  return (reference.kind || '').trim().toLowerCase() === 'report';
}

function TaskDetailState({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  const { taskId = '' } = useParams<{ taskId: string }>();
  const boardReturnPath = getTaskBoardOriginBoardUrl(taskId) || '/tasks';
  const requestError = error instanceof TaskDetailRequestError ? error : null;
  const permissionDenied = requestError?.status === 403;
  const notFound = requestError?.status === 404;
  const heading = permissionDenied ? 'Permission denied' : notFound ? 'Task not found' : 'Task details could not be loaded';
  const fallback = permissionDenied
    ? 'You need permission to view this Task.'
    : notFound ? 'The requested Task does not exist.' : 'Task details could not be loaded.';
  const stateClass = permissionDenied
    ? 'task-detail-state task-detail-state--permission'
    : notFound
      ? 'task-detail-state task-detail-state--not-found'
      : 'task-detail-state task-detail-state--error';
  return (
    <section className={stateClass} aria-labelledby="task-detail-error-heading">
      {permissionDenied ? <Lock size={24} aria-hidden="true" /> : null}
      <h1 id="task-detail-error-heading">{heading}</h1>
      <p role="alert">{requestError?.message || fallback}</p>
      <div className="task-detail-state-actions">
        {!permissionDenied && !notFound ? <Button variant="secondary" size="compact" onClick={onRetry}>Retry</Button> : null}
        <Link to={boardReturnPath}>Back to Tasks</Link>
      </div>
    </section>
  );
}

/**
 * Card 41e24358: where the Verifier came from, beside its name. An inherited
 * Phase default names the card's Phase (design wording "(inherited from Phase
 * <name>)"); a card without a Phase keeps the bare sentence.
 */
function verifierSourceNote(source: Task['verifierSource'], phaseId?: string | null): ReactNode {
  if (source === 'inherited-phase') return phaseId ? <> (inherited from Phase <PhaseName phaseId={phaseId} nameOnly />)</> : ' (inherited from Phase)';
  if (source === 'inherited-project') return ' (inherited from Project)';
  if (source === 'explicit') return ' (named at creation)';
  return '';
}

function TaskRegionNavigation({ route }: { route: string }) {
  return (
    <nav className="task-detail-tabs" aria-label="Task details regions">
      <a href={`${route}#task-detail-work`}>Work</a>
      <a href={`${route}#task-detail-panel-details`}>Details</a>
      <a href={`${route}#task-detail-timeline`}>Timeline</a>
    </nav>
  );
}

function LeftRail({ task, update, onEditingChange, dueRefusal, onDueEdited }: { task: Task; update: (updates: TaskWritePayload, onSuccess?: () => void) => void; onEditingChange: (editing: boolean) => void; dueRefusal: string | null; onDueEdited: () => void }) {
  type RailEditor = 'project' | 'phase' | 'tags' | 'due' | 'worker' | 'shepherd' | 'verifier' | 'links';
  type ProjectOption = { id: string; name: string };
  type DependencyTask = { id: string; title: string; status?: TaskStatus };
  const [activeEditor, setActiveEditor] = useState<RailEditor | null>(null);
  const [workerDraft, setWorkerDraft] = useState('');
  const [workerResolution, setWorkerResolution] = useState<RoleExecutorResolution | null>(null);
  const [shepherdDraft, setShepherdDraft] = useState('');
  const [shepherdResolution, setShepherdResolution] = useState<RoleExecutorResolution | null>(null);
  const [verifierDraft, setVerifierDraft] = useState('');
  const [verifierResolution, setVerifierResolution] = useState<RoleExecutorResolution | null>(null);
  const [rolesError, setRolesError] = useState('');
  const [rolesNotice, setRolesNotice] = useState('');
  const [linksDraft, setLinksDraft] = useState<Array<{ type: string; title: string; url: string }>>([]);
  const [linkTitleDraft, setLinkTitleDraft] = useState('');
  const [linkUrlDraft, setLinkUrlDraft] = useState('');
  const queryClient = useQueryClient();
  const { directory } = usePrincipalDirectory();
  // Card 41e24358: "Set Verifier" on the Review banner for those the roles
  // route admits - the Task's Shepherd or an administrator (the server decides).
  const { me: viewerPrincipal, scopes: myScopes } = useMyPrincipal();
  const { connectors } = useConnectors();
  const [uploadSources, setUploadSources] = useState<KnowledgeSource[]>([]);
  const [uploadDialogOpen, setUploadDialogOpen] = useState(false);
  const [linkDialogOpen, setLinkDialogOpen] = useState(false);
  const [previewReferenceKey, setPreviewReferenceKey] = useState<string | null>(null);
  const [referencesExpanded, setReferencesExpanded] = useState(false);
  useEffect(() => {
    setReferencesExpanded(false);
    setPreviewReferenceKey(null);
  }, [task.id]);
  const hasTaskWriteScopes = myScopes === undefined || myScopes === null
    || myScopes.includes('root')
    || myScopes.includes('tasks:write');
  const hasTaskDocScopes = myScopes === undefined || myScopes === null
    || myScopes.includes('root')
    || (myScopes.includes('tasks:write') && myScopes.includes('knowledge-documents:write'));
  useEffect(() => {
    if (!hasTaskDocScopes) {
      setUploadSources([]);
      return undefined;
    }
    let live = true;
    void authenticatedFetch(`${API_BASE_URL}/knowledge-sources`)
      .then((res) => (res && res.ok ? res.json() : null))
      .then((data: { sources?: KnowledgeSource[] } | null) => {
        if (!live) return;
        const list = Array.isArray(data?.sources) ? uploadableDocumentSourcesOf(data.sources) : [];
        setUploadSources(list);
      })
      .catch(() => {
        if (live) setUploadSources([]);
      });
    return () => { live = false; };
  }, [hasTaskDocScopes]);
  // Card b3d8b1d5 (RELAYHAL-13): the server decides who may change the
  // Shepherd or set the Verifier. GET /tasks/{id} carries `roleEditAccess`,
  // asked of the roles door's own checks; no role, scope or Task identity is
  // read here to guess. An absent hint disables both controls. Clearing the
  // Verifier needs the Shepherd change's standing, so it follows `shepherd`.
  const canEditWorker = task.roleEditAccess?.implementer?.allowed === true;
  const canEditShepherd = task.roleEditAccess?.shepherd?.allowed === true;
  const canAssignRoles = task.roleEditAccess?.verifier?.allowed === true;
  const canClearVerifier = canEditShepherd;
  const workerEditDisabled = !canEditWorker;
  const shepherdEditDisabled = !canEditShepherd;
  const verifierEditDisabled = !canAssignRoles;
  const workerDisabledReason =
    task.roleEditAccess?.implementer?.reason === 'TASK_TERMINAL'
      ? 'Worker cannot be changed on a completed or archived task.'
      : task.roleEditAccess?.implementer?.reason === 'ACTIVE_CLAIM_CONFLICT'
        ? 'Release or park the active claim before changing Worker.'
        : task.roleEditAccess?.implementer?.reason === 'ACTIVE_LEASE_CONFLICT'
          ? 'Wait for the active run lease to finish before changing Worker.'
          : 'Only the Task owner or an administrator may change the Worker.';
  const shepherdDisabledReason = 'Only the Task owner or an administrator may change the Shepherd.';
  const verifierDisabledReason = 'Only the Task owner, Shepherd, or an administrator may change the Verifier.';
  const allPrincipals: DirectoryPrincipal[] = Array.from(directory?.values() ?? []);
  // v3.8 §5.3 (E1341): existing Agents are never listed in role pickers —
  // Agents are created automatically only when needed.
  const activePrincipals: DirectoryPrincipal[] = allPrincipals.filter(
    principal => principal.status === 'active' && principal.kind !== 'agent',
  );
  const legacyAgentTrailingOption = (principalId: string | null | undefined) => {
    if (!principalId) return [];
    const principal = directory?.get(principalId);
    if (!principal || principal.kind !== 'agent') return [];
    return [{ value: principalId, label: `${principalDisplayLabel(principal, principalId)} (Agent)` }];
  };
  const endRolesEditor = () => { setRolesError(''); endEditor(); };
  // Role assignment goes over the DEDICATED server-owned surface (§8): the
  // generic PATCH rejects these fields; authorization failures map cleanly.
  const saveRoles = async (body: {
    implementerPrincipalId?: string | null;
    shepherdPrincipalId?: string | null;
    verifierPrincipalId?: string | null;
    verificationNone?: boolean;
    roleProfiles?: Record<string, Record<string, unknown> | null>;
  }) => {
    setRolesError('');
    setRolesNotice('');
    try {
      const response = await authenticatedFetch(`${API_BASE_URL}/tasks/${task.id}/roles`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const data = await response.json().catch(() => ({}));
      if (response.status === 202 && data.pendingApproval) {
        setRolesNotice(`Approval requested (${data.pendingApproval.approvalId}) to use this Connector.`);
        queryClient.invalidateQueries({ queryKey: ['task-detail'] });
        endEditor();
        return;
      }
      if (!response.ok || data.success === false) {
        const rawMsg = typeof data.message === 'string' ? data.message : typeof data.error === 'string' ? data.error : '';
        const isGenericUnauthorized = !data.code && /not authorized/i.test(rawMsg);
        if (data.code === 'OWNER_OR_ADMIN_REQUIRED' || isGenericUnauthorized || (response.status === 403 && !data.code && !rawMsg)) {
          setRolesError('Only the Task owner, Shepherd, or an administrator may change this role.');
          return;
        }
        setRolesError(rawMsg || 'The role assignment was rejected.');
        return;
      }
      // Card 3402be18 (E1255): a person's Verifier change; the server says what followed in the profile.
      const followed = Array.isArray(data.warnings)
        ? data.warnings.find((warning: { code?: string; message?: string }) => warning?.code === 'VERIFIER_PROFILE_FOLLOWED')
        : undefined;
      if (followed?.message) setRolesNotice(String(followed.message));
      queryClient.invalidateQueries({ queryKey: ['task-detail'] });
      endEditor();
    } catch { setRolesError('The role assignment could not be sent.'); }
  };
  const [projectDraft, setProjectDraft] = useState('');
  const [phaseDraft, setPhaseDraft] = useState(task.phaseId || '');
  const [tagsDraft, setTagsDraft] = useState(task.tags?.join(', ') || '');
  // Card 7d38a6e0. null is a real value here (no deadline), so the draft is
  // nullable rather than an empty string standing in for one. It holds what
  // will be SENT — a wall clock with its zone after an edit, the stored
  // instant verbatim when the clock was not touched.
  const [dueDraft, setDueDraft] = useState<TaskDueAtWrite>(task.dueAt ?? null);

  const personalitiesQuery = useQuery({
    queryKey: ['task-detail-personalities'],
    queryFn: async () => {
      const response = await authenticatedFetch(`${API_BASE_URL}/personalities`);
      const data = await readEnvelope(response);
      if (!response.ok || !data.success) throw new TaskDetailRequestError(response.status, data.error || 'Personalities could not be loaded.');
      return (data.personalities || []) as Array<{ id: string; name: string; slug: string }>;
    },
  });
  const referencesQuery = useQuery({
    queryKey: ['task-detail-references', task.id],
    queryFn: async () => {
      try {
        const response = await authenticatedFetch(`${API_BASE_URL}/tasks/${task.id}/references`);
        if (!response || !response.ok) return null;
        const data = await readEnvelope(response);
        if (!data || !data.success || !Array.isArray(data.references)) return null;
        return data.references as TaskReference[];
      } catch {
        return null;
      }
    },
  });
  const references = referencesQuery.data ?? ((task as Task & { references?: TaskReference[] }).references || []);
  const visibleReferences = useMemo(
    () => references.filter((reference) => !isReportReference(reference)),
    [references],
  );
  const shownReferences =
    visibleReferences.length > REFERENCES_PREVIEW_LIMIT && !referencesExpanded
      ? visibleReferences.slice(0, REFERENCES_PREVIEW_LIMIT)
      : visibleReferences;
  const nonReportLinksCount = useMemo(
    () => (task.links || []).filter((link) => !isReportLink(link)).length,
    [task.links],
  );
  const linkHandleToTask = useCallback(async (handle: string) => {
    const response = await authenticatedFetch(`${API_BASE_URL}/tasks/${task.id}/references`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': makeIdempotencyKey(),
      },
      body: JSON.stringify({ kind: 'knowledge-document', handle }),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data?.success) {
      throw new Error(data?.message || data?.error || UNAVAILABLE_DOCUMENT_MESSAGE);
    }
    await queryClient.invalidateQueries({ queryKey: ['task-detail-references', task.id] });
    await queryClient.invalidateQueries({ queryKey: ['task-detail'] });
  }, [task.id, queryClient]);
  const executionOptions = Object.entries(task.executionProfile?.options || {});
  const projectsQuery = useQuery({
    queryKey: ['task-detail-projects'],
    queryFn: async () => {
      const response = await authenticatedFetch(`${API_BASE_URL}/projects?includeHidden=true&includeArchived=true`);
      const data = await readEnvelope(response);
      if (!response.ok || !data.success) throw new TaskDetailRequestError(response.status, data.error || 'Projects could not be loaded.');
      return (data.projects || []).map((project: ProjectOption) => ({ id: project.id, name: project.name })) as ProjectOption[];
    },
  });
  const dependenciesQuery = useQuery({
    queryKey: ['task-detail-dependencies', task.id],
    queryFn: async () => {
      const response = await authenticatedFetch(`${API_BASE_URL}/tasks/${encodeURIComponent(task.id)}/dependencies`);
      const data = await readEnvelope(response);
      if (!response.ok || !data.success) throw new TaskDetailRequestError(response.status, data.error || 'Dependencies could not be loaded.');
      return { dependsOn: (data.dependsOn || []) as DependencyTask[], blockedBy: (data.blockedBy || []) as DependencyTask[] };
    },
  });
  const textLocked = Boolean(task.textLock?.locked);
  const textLockReason = task.textLock?.reason || 'This Task is being worked on. Its text cannot be changed until the run ends or the Task is released.';
  const projects = projectsQuery.data || [];
  const currentProject = projects.find(project => project.name === task.project);
  const beginEditor = (editor: RailEditor) => {
    if (editor === 'project') setProjectDraft(currentProject?.id || '');
    if (editor === 'phase') setPhaseDraft(task.phaseId || '');
    if (editor === 'tags') setTagsDraft(task.tags?.join(', ') || '');
    if (editor === 'due') { setDueDraft(task.dueAt ?? null); onDueEdited(); }

    setActiveEditor(editor);
    onEditingChange(true);
  };
  const endEditor = () => { setActiveEditor(null); onEditingChange(false); };
  const placement = <section className="task-detail-rail-group"><h3>Placement</h3><dl>
    <Field label="Project">{activeEditor === 'project' ? <div className="task-detail-field-editor"><ProjectSelect projects={projects} value={projectDraft} onChange={setProjectDraft} /><div className="task-detail-editor-actions"><Button variant="secondary" size="compact" onClick={() => { const selected = projects.find(project => project.id === projectDraft); update({ project: selected?.name || undefined, phaseId: selected?.name === task.project ? task.phaseId : null }); endEditor(); }}>Save Project</Button><Button variant="secondary" size="compact" onClick={endEditor}>Cancel Project</Button></div></div> : <EditableFrame label="Project" disabled={textLocked} disabledReason={textLockReason} onEdit={() => beginEditor('project')}><span>{task.project || 'No Project'}</span></EditableFrame>}</Field>
    <Field label="Phase">{activeEditor === 'phase' ? <div className="task-detail-field-editor"><PhaseSelect projectId={currentProject?.id || null} value={phaseDraft} currentPhase={task.phaseId ? { id: task.phaseId, name: 'Current phase' } : null} onChange={setPhaseDraft} /><div className="task-detail-editor-actions"><Button variant="secondary" size="compact" onClick={() => { update({ phaseId: phaseDraft || null }); endEditor(); }}>Save Phase</Button><Button variant="secondary" size="compact" onClick={endEditor}>Cancel Phase</Button></div></div> : <EditableFrame label="Phase" disabled={!currentProject || textLocked} disabledReason={textLocked ? textLockReason : undefined} onEdit={() => beginEditor('phase')}><span>{task.phaseId ? <PhaseName phaseId={task.phaseId} /> : 'No phase (backlog)'}</span></EditableFrame>}</Field>
    <Field label="Tags">{activeEditor === 'tags' ? <div className="task-detail-field-editor"><label className="sr-only" htmlFor="task-detail-tags-editor">Tags</label><TagsInput id="task-detail-tags-editor" value={tagsDraft} onChange={setTagsDraft} /><div className="task-detail-editor-actions"><Button variant="secondary" size="compact" onClick={() => { update({ tags: parseTagsInput(tagsDraft) }); endEditor(); }}>Save Tags</Button><Button variant="secondary" size="compact" onClick={endEditor}>Cancel Tags</Button></div></div> : <EditableFrame label="Tags" disabled={textLocked} disabledReason={textLockReason} onEdit={() => beginEditor('tags')}>{task.tags?.length ? <ul className="task-detail-chip-list">{task.tags.map(tag => <li key={tag}>{tag}</li>)}</ul> : <span>No Tags</span>}</EditableFrame>}</Field>
    <Field label="Due">{activeEditor === 'due' ? <div className="task-detail-field-editor"><label className="sr-only" htmlFor="task-detail-due-editor">Due</label><DueAtInput id="task-detail-due-editor" value={task.dueAt ?? null} refusal={dueRefusal} onChange={next => { setDueDraft(next); onDueEdited(); }} /><div className="task-detail-editor-actions"><Button variant="secondary" size="compact" disabled={dueRefusal !== null} onClick={() => { update({ dueAt: dueDraft }, endEditor); }}>Save Due</Button><Button variant="secondary" size="compact" onClick={() => { setDueDraft(null); onDueEdited(); update({ dueAt: null }, endEditor); }}>Clear Due</Button><Button variant="secondary" size="compact" onClick={endEditor}>Cancel Due</Button></div></div> : <EditableFrame label="Due" onEdit={() => beginEditor('due')}>{task.dueAt ? <span className={`task-detail-due task-detail-due--${dueTone(task.dueAt)}`}>{formatDateTimeLong(task.dueAt)}<span className="task-detail-due-relative">{` — ${formatRelativeDue(task.dueAt)}`}</span></span> : <span>No due date</span>}</EditableFrame>}</Field>
  </dl></section>;
  const dependencyTasks = dependenciesQuery.data?.dependsOn || [];
  const dependentTasks = dependenciesQuery.data?.blockedBy || [];
  const effectiveOwnerId =
    task.accountOwner?.id ??
    task.accountOwner?.principalId ??
    task.accountOwnerPrincipalId ??
    null;
  const roleTilesProps: Omit<TaskRoleProfilesSectionProps, 'role'> = {
    task,
    projectId: currentProject?.id ?? null,
    personalities: personalitiesQuery.data || [],
    onEditingChange,
    unified: {
      executionOptions,
      principals: allPrincipals,
      onSaveExecution: patch => update(patch as unknown as TaskWritePayload),
      externalEditing: activeEditor === 'worker' || activeEditor === 'shepherd' || activeEditor === 'verifier',
      assigneeIdentity: (() => {
        const currentWorkerPrincipalId =
          task.ownerPrincipalId
          ?? task.assigneePrincipalId
          ?? task.intendedAssigneePrincipalId
          ?? (task.executionProfile?.serviceId
            ? connectors.find(c => c.id === task.executionProfile?.serviceId)?.principalId ?? ''
            : '')
          ?? '';
        const workerConnectorName = task.executionProfile?.serviceId
          ? connectors.find(c => c.id === task.executionProfile?.serviceId)?.name ?? null
          : null;
        return activeEditor === 'worker' ? (
          <div className="task-detail-field-editor">
            <label className="sr-only" htmlFor="task-detail-worker-editor">Worker</label>
            <RoleExecutorPicker
              id="task-detail-worker-editor"
              value={workerDraft}
              onChange={(nextId, res) => {
                setWorkerDraft(nextId);
                setWorkerResolution(res);
              }}
              principals={activePrincipals}
              connectors={connectors}
              viewerPrincipal={viewerPrincipal as DirectoryPrincipal | null}
              allowGroups
              leadingOptions={[{ value: '', label: 'Anyone who may take it' }]}
              trailingOptions={legacyAgentTrailingOption(currentWorkerPrincipalId)}
            />
            <div className="task-detail-editor-actions">
              <Button
                variant="secondary"
                size="compact"
                onClick={() => {
                  const nextConn = workerResolution?.kind === 'connector' ? workerResolution.connector : null;
                  const payload: Parameters<typeof saveRoles>[0] = {
                    implementerPrincipalId: workerDraft || null,
                    ...(nextConn && workerDraft !== currentWorkerPrincipalId
                      ? {
                          roleProfiles: {
                            implementer: {
                              serviceId: nextConn.id,
                              ...(typeof nextConn.currentDescriptorVersion === 'number'
                                ? { descriptorVersion: nextConn.currentDescriptorVersion }
                                : {}),
                              options: {},
                            },
                          },
                        }
                      : {}),
                  };
                  void saveRoles(payload);
                }}
              >
                Save Worker
              </Button>
              <Button variant="secondary" size="compact" onClick={endRolesEditor}>Cancel Worker</Button>
            </div>
            {rolesError ? <p className="task-detail-inline-error" role="alert">{rolesError}</p> : null}
          </div>
        ) : (
          <>
            <EditableFrame
              label="Worker"
              disabled={workerEditDisabled}
              disabledReason={workerDisabledReason}
              onEdit={() => {
                setWorkerDraft(currentWorkerPrincipalId);
                setWorkerResolution(null);
                setRolesError('');
                beginEditor('worker');
              }}
            >
              <span>
                {(task.ownerPrincipalId ?? task.assigneePrincipalId ?? task.intendedAssigneePrincipalId)
                  ? <PrincipalName id={(task.ownerPrincipalId ?? task.assigneePrincipalId ?? task.intendedAssigneePrincipalId)!} directory={directory} />
                  : workerConnectorName
                    ? workerConnectorName
                    : 'Anyone who may take it'}
              </span>
            </EditableFrame>
            {workerEditDisabled ? <p className="task-detail-hint">{workerDisabledReason}</p> : null}
          </>
        );
      })(),
      shepherdIdentity: activeEditor === 'shepherd' ? (
        <div className="task-detail-field-editor">
          <label className="sr-only" htmlFor="task-detail-shepherd-editor">Shepherd</label>
          <RoleExecutorPicker
            id="task-detail-shepherd-editor"
            value={shepherdDraft}
            onChange={(nextId, res) => {
              setShepherdDraft(nextId);
              setShepherdResolution(res);
            }}
            principals={activePrincipals}
            connectors={connectors}
            viewerPrincipal={viewerPrincipal as DirectoryPrincipal | null}
            allowGroups={false}
            leadingOptions={[{ value: '', label: 'Unassigned' }]}
            trailingOptions={legacyAgentTrailingOption(task.shepherdPrincipalId)}
          />
          <div className="task-detail-editor-actions">
            <Button
              variant="secondary"
              size="compact"
              onClick={() => {
                const nextConn = shepherdResolution?.kind === 'connector' ? shepherdResolution.connector : null;
                void saveRoles({
                  shepherdPrincipalId: shepherdDraft || null,
                  ...(nextConn && shepherdDraft !== task.shepherdPrincipalId
                    ? {
                        roleProfiles: {
                          shepherd: {
                            serviceId: nextConn.id,
                            ...(typeof nextConn.currentDescriptorVersion === 'number'
                              ? { descriptorVersion: nextConn.currentDescriptorVersion }
                              : {}),
                            options: {},
                          },
                        },
                      }
                    : {}),
                });
              }}
            >
              Save Shepherd
            </Button>
            <Button variant="secondary" size="compact" onClick={endRolesEditor}>Cancel Shepherd</Button>
          </div>
          {rolesError ? <p className="task-detail-inline-error" role="alert">{rolesError}</p> : null}
        </div>
      ) : (
        <>
          <EditableFrame
            label="Shepherd"
            disabled={shepherdEditDisabled}
            disabledReason={shepherdDisabledReason}
            onEdit={() => { setShepherdDraft(task.shepherdPrincipalId || ''); setShepherdResolution(null); setRolesError(''); beginEditor('shepherd'); }}
          >
            <span>{task.shepherdPrincipalId ? <PrincipalName id={task.shepherdPrincipalId} directory={directory} /> : 'Unassigned'}</span>
          </EditableFrame>
          {shepherdEditDisabled ? <p className="task-detail-hint">{shepherdDisabledReason}</p> : null}
        </>
      ),
      verifierIdentity: (
        <>
          {activeEditor === 'verifier' ? (
            <div className="task-detail-field-editor">
              <label className="sr-only" htmlFor="task-detail-verifier-editor">Verifier</label>
              <RoleExecutorPicker
                id="task-detail-verifier-editor"
                value={verifierDraft}
                onChange={(nextId, res) => {
                  setVerifierDraft(nextId);
                  setVerifierResolution(res);
                }}
                principals={activePrincipals}
                connectors={connectors}
                viewerPrincipal={viewerPrincipal as DirectoryPrincipal | null}
                allowGroups={false}
                leadingOptions={[
                  ...(canClearVerifier || !task.verifierPrincipalId ? [{ value: '', label: 'Unassigned' }] : []),
                  { value: '__none__', label: 'No verification' },
                ]}
                trailingOptions={legacyAgentTrailingOption(task.verifierPrincipalId)}
              />
              <div className="task-detail-editor-actions">
                <Button
                  variant="secondary"
                  size="compact"
                  onClick={() => {
                    if (verifierDraft === '__none__') {
                      void saveRoles({ verificationNone: true });
                      return;
                    }
                    if (!verifierDraft && task.verificationNone === true) {
                      void saveRoles({ verificationNone: false });
                      return;
                    }
                    const nextConn = verifierResolution?.kind === 'connector' ? verifierResolution.connector : null;
                    void saveRoles({
                      verifierPrincipalId: verifierDraft || null,
                      ...(nextConn && verifierDraft !== task.verifierPrincipalId
                        ? {
                            roleProfiles: {
                              verifier: {
                                serviceId: nextConn.id,
                                ...(typeof nextConn.currentDescriptorVersion === 'number'
                                  ? { descriptorVersion: nextConn.currentDescriptorVersion }
                                  : {}),
                                options: {},
                              },
                            },
                          }
                        : {}),
                    });
                  }}
                >
                  Save Verifier
                </Button>
                <Button variant="secondary" size="compact" onClick={endRolesEditor}>Cancel Verifier</Button>
              </div>
            </div>
          ) : (
            <>
              <EditableFrame
                label="Verifier"
                disabled={verifierEditDisabled}
                disabledReason={verifierDisabledReason}
                onEdit={() => {
                  setVerifierDraft(task.verificationNone ? '__none__' : (task.verifierPrincipalId || ''));
                  setVerifierResolution(null);
                  setRolesError('');
                  beginEditor('verifier');
                }}
              >
                <span>
                  {task.verifierPrincipalId
                    ? <><PrincipalName id={task.verifierPrincipalId} directory={directory} />{verifierSourceNote(task.verifierSource, task.phaseId)}{verificationModeLabel(task.verificationMode)}</>
                    : task.verificationNone === true
                      ? <VerificationNoneBadge />
                      : 'Unassigned'}
                </span>
              </EditableFrame>
              {verifierEditDisabled ? <p className="task-detail-hint">{verifierDisabledReason}</p> : null}
            </>
          )}
          {rolesError && (activeEditor === 'verifier' || !activeEditor) ? <p className="task-detail-inline-error" role="alert">{rolesError}</p> : null}
          {rolesNotice ? <p className="task-detail-read-only" role="status">{rolesNotice}</p> : null}
          <VerifierReviewBanner
            task={task}
            verifierName={task.verifierPrincipalId ? principalDisplayLabel(directory?.get(task.verifierPrincipalId), task.verifierPrincipalId) : null}
            onSetVerifier={canAssignRoles ? () => { setVerifierDraft(task.verificationNone ? '__none__' : (task.verifierPrincipalId || '')); setVerifierResolution(null); setRolesError(''); beginEditor('verifier'); } : undefined}
          />
        </>
      ),
    },
  };
  const sections: Record<string, ReactNode> = {
    placement,
    people: <section className="task-detail-rail-group"><h3>People</h3>
      <dl>
      <Field label="Owner">{task.accountOwner?.kind === 'group' ? (task.accountOwner.displayName || 'Group') : effectiveOwnerId ? <PrincipalName id={effectiveOwnerId} directory={directory} /> : 'Unassigned'}{task.accountOwnerPrincipalId == null && effectiveOwnerId != null ? ' (inherited from Project)' : null} <Button variant="secondary" size="compact" className="task-detail-inline-link" onClick={() => { const el = document.getElementById('task-detail-account-ownership') as HTMLDetailsElement | null; const advanced = el?.closest('details.task-detail-advanced') as HTMLDetailsElement | null; if (advanced) advanced.open = true; if (el) { el.open = true; el.scrollIntoView?.({ block: 'nearest' }); const summary = el.querySelector('summary'); if (summary instanceof HTMLElement) summary.focus(); } }}>Manage access</Button></Field>
      <Field label="Creator">{task.creatorPrincipalId ? <PrincipalName id={task.creatorPrincipalId} directory={directory} /> : 'Unknown'}</Field>
    </dl>
      <RequestChangeDrawerButton target={{ kind: 'task', taskId: task.id, taskTitle: task.title }} />
    </section>,
    'role-assignee': <TaskRoleProfilesSection role="implementer" {...roleTilesProps} />,
    'role-shepherd': <TaskRoleProfilesSection role="shepherd" {...roleTilesProps} />,
    'role-verifier': <TaskRoleProfilesSection role="verifier" {...roleTilesProps} />,
    relations: <section className="task-detail-rail-group"><h3>Relations</h3><dl>
      <Field label="Dependencies"><TaskDependenciesField taskId={task.id} access={task.dependencyAccess} dependencies={dependencyTasks} blocked={task.blocked} blockingTasks={task.blockingTasks} loading={dependenciesQuery.isLoading} failed={Boolean(dependenciesQuery.error)} /></Field>
      {!dependenciesQuery.isLoading && !dependenciesQuery.error ? <Field label="Dependents"><TaskDependentsList dependents={dependentTasks} /></Field> : null}
      <Field label="References">{visibleReferences.length ? <><ul className="task-detail-reference-list">{shownReferences.map((reference, index) => {
        const refKey = reference.id || `${reference.kind || 'reference'}-${index}`;
        if (reference.kind === 'knowledge-document') {
          const doc = reference.document;
          const readable = doc?.status === 'readable' && typeof doc.handle === 'string' && Boolean(doc.handle);
          const displayName = readable ? (doc.name || reference.label || 'Document') : UNAVAILABLE_DOCUMENT_MESSAGE;
          const previewing = previewReferenceKey === refKey && readable;
          return <li key={refKey}><strong>Document</strong><span>{displayName}</span>{readable && doc.mediaType ? <small>{doc.mediaType}{typeof doc.byteLength === 'number' ? ` · ${formatBytes(doc.byteLength)}` : ''}</small> : null}{readable && doc.handle ? <><div className="task-detail-editor-actions"><Button variant="secondary" size="compact" ariaExpanded={previewing} onClick={() => setPreviewReferenceKey(previewing ? null : refKey)}>{previewing ? 'Hide preview' : 'Preview'}</Button></div>{previewing ? <KnowledgeAttachmentPreview originalHandle={doc.handle} filename={displayName} autoLoad /> : null}</> : null}</li>;
        }
        return <li key={refKey}><strong>{reference.kind || 'reference'}</strong><span>{reference.provenance || reference.label || 'system'}</span><code>{String(reference.value ?? reference.target_uri ?? reference.target_id ?? '')}</code></li>;
      })}</ul>{visibleReferences.length > REFERENCES_PREVIEW_LIMIT ? <div className="task-detail-editor-actions"><Button variant="secondary" size="compact" ariaExpanded={referencesExpanded} onClick={() => setReferencesExpanded(current => !current)}>{referencesExpanded ? 'Show fewer references' : `Show all ${visibleReferences.length} references`}</Button></div> : null}</> : 'No References'}{(uploadSources.length > 0 && hasTaskDocScopes) || hasTaskWriteScopes ? <div className="task-detail-editor-actions">{uploadSources.length > 0 && hasTaskDocScopes ? <Button variant="secondary" size="compact" onClick={() => setUploadDialogOpen(true)}>Upload document</Button> : null}{hasTaskWriteScopes ? <Button variant="secondary" size="compact" onClick={() => setLinkDialogOpen(true)}>Link file</Button> : null}</div> : null}</Field>
      <Field label="Links">{activeEditor === 'links' ? <div className="task-detail-field-editor">
        {linksDraft.length ? <ul className="task-detail-links-editor-list">{linksDraft.map((link, index) => <li key={`${link.url}-${index}`}><span>{link.title}</span><Button variant="secondary" size="compact" ariaLabel={`Remove link ${link.title}`} onClick={() => setLinksDraft(current => current.filter((_, i) => i !== index))}>Remove</Button></li>)}</ul> : <p className="task-detail-empty-line">No Links yet.</p>}
        <label>Link title<input value={linkTitleDraft} onChange={event => setLinkTitleDraft(event.target.value)} /></label>
        <label>Link URL<input value={linkUrlDraft} onChange={event => setLinkUrlDraft(event.target.value)} /></label>
        <Button variant="secondary" size="compact" disabled={!linkTitleDraft.trim() || !linkUrlDraft.trim()} onClick={() => { setLinksDraft(current => [...current, { type: 'reference', title: linkTitleDraft.trim(), url: linkUrlDraft.trim() }]); setLinkTitleDraft(''); setLinkUrlDraft(''); }}>Add link</Button>
        <div className="task-detail-editor-actions"><Button variant="secondary" size="compact" onClick={() => { update({ links: [...linksDraft, ...(task.links || []).filter(isReportLink)] } as unknown as Partial<Task>); endEditor(); }}>Save Links</Button><Button variant="secondary" size="compact" onClick={endEditor}>Cancel Links</Button></div>
      </div> : <EditableFrame label="Links" disabled={textLocked} disabledReason={textLockReason} onEdit={() => { setLinksDraft(task.links ? task.links.filter(link => !isReportLink(link)).map(link => ({ ...link })) : []); setLinkTitleDraft(''); setLinkUrlDraft(''); beginEditor('links'); }}>{task.links?.some(link => !isReportLink(link)) ? <ul>{task.links.filter(link => !isReportLink(link)).map(link => <li key={`${link.type}-${link.url}`}><a className="task-detail-inline-link" href={link.url}>{link.title}</a></li>)}</ul> : <span>No Links</span>}</EditableFrame>}</Field>
    </dl></section>,
    'dates-counters': <section className="task-detail-rail-group"><h3>Dates &amp; counters</h3><dl className="task-detail-dates-grid">
      <Field label="Created"><DateValue value={task.created} /></Field><Field label="Updated"><DateValue value={task.updated} /></Field>
      <Field label="Started"><DateValue value={task.startedAt} /></Field><Field label="Completed"><DateValue value={task.completedAt || task.completed} /></Field>
      <Field label="Archived"><DateValue value={task.archivedAt} /></Field><Field label="Attempts">{task.attemptCount ?? 0} / {task.maxRetries ?? 3}</Field>
    </dl></section>,
    advanced: <details className="task-detail-advanced"><summary><h3>Advanced</h3></summary><dl>
      <Field label="Discord thread">{task.discordThreadId || 'Not set'}</Field>
      <Field label="Tracker URL">{task.trackerUrl || 'Not set'}</Field><Field label="UUID"><code>{task.id}</code></Field>
    </dl>
      {/* E387(4): Account ownership lives here, a nested disclosure of the
          Advanced section, instead of a full-width block above the columns.
          Keyed by Task so a pending read never crosses Tasks. */}
      <details id="task-detail-account-ownership" className="task-detail-ownership-disclosure"><summary>Account ownership</summary><TaskAccountOwnershipPanel key={task.id} taskId={task.id} hideRequestButton /></details>
    </details>,
  };
  const wideRelations =
    visibleReferences.length >= 2 ||
    dependencyTasks.length + dependentTasks.length + visibleReferences.length + nonReportLinksCount >= 3;
  return <><div className="task-detail-rail-mosaic">{taskDetailSectionsFor('left-rail').map(descriptor => { const content = descriptor.render(task, { sections }); return content ? <div key={descriptor.id} className="task-detail-rail-mosaic-item" data-rail-section={descriptor.id} data-wide-relations={descriptor.id === 'relations' && wideRelations ? 'true' : undefined}>{content}</div> : null; })}</div>{uploadDialogOpen && <KnowledgeDocumentUpload sources={uploadSources} taskContext={{ taskId: task.id, taskTitle: task.title, projectId: currentProject?.id ?? null, projectName: currentProject?.name ?? task.project ?? null }} onCommitted={async (receipt) => { if (receipt.handle) await linkHandleToTask(receipt.handle); }} onClose={() => setUploadDialogOpen(false)} />}{linkDialogOpen && <KnowledgeDocumentLinkDialog title="Link document to Task" subtitle="Link a live readable knowledge document to this Task's References." onLinkHandle={linkHandleToTask} onClose={() => setLinkDialogOpen(false)} />}</>;
}

/** §8 empty states: one compact line per section — the tall five-card icon
 *  repetition retired. CoreSurfacePlaceholder remains for empty SURFACES. */
function EmptySection({ description }: { heading?: string; description: string }) {
  return <p className="task-detail-empty-line">{description}</p>;
}


interface TaskReport {
  id: string;
  title: string;
  /** The verified attribution (card 91599cd2). `author_name` never existed on
   * any response this page reads - it was a field the backend has never
   * produced, so this list fell through to the unverified `author` label for
   * every Report it has ever rendered. */
  author_actor_name?: string | null;
  updated?: string;
  updated_at?: string;
  summary?: string | null;
  handover?: Record<string, unknown> | null;
  via_gateway_service_id?: string | null;
  via_gateway_slug?: string | null;
  last_updated_via_gateway_service_id?: string | null;
  last_updated_via_gateway_slug?: string | null;
}

const listFrom = (value: string | string[] | undefined): string[] =>
  Array.isArray(value) ? value.filter(Boolean) : value ? [value] : [];
const listAsLines = (value: string | string[] | undefined): string => listFrom(value).join('\n');
const linesAsList = (value: string): string[] =>
  value.split('\n').map(line => line.replace(/^[-*]\s*/, '').trim()).filter(Boolean);

function BoardTextQuote({ children }: { children: ReactNode }) {
  return <blockquote><span>Board text · reported</span><p>{children}</p></blockquote>;
}

function HandoverBoardText({ value }: { value: unknown }) {
  const values = Array.isArray(value) ? value : [value];
  return <>{values.map((item, index) => <BoardTextQuote key={`${String(item)}-${index}`}>{String(item ?? '')}</BoardTextQuote>)}</>;
}

type ReportDraft = { title: string; content: string; reportId: string; expectedContentHash: string };
type PendingReport = { key: string; body: Record<string, string>; requestHash: string };
const REPORT_HASH_PATTERN = /^[a-f0-9]{64}$/;
const REPORT_STORAGE_RECOVERY = "Saved Task Report storage is invalid or unavailable. Original evidence is preserved; saving and reconciliation are blocked. Choose a version below when available, or keep this page open and ask for help recovering the saved evidence. An uncertain save must be checked before another save can be made.";

function strictReportRecord(value: unknown, fields: string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype
    && Object.keys(value).every(key => fields.includes(key));
}

function validReportPair(reportId: unknown, hash: unknown): boolean {
  return typeof reportId === "string" && FULL_UUID_PATTERN.test(reportId)
    && typeof hash === "string" && REPORT_HASH_PATTERN.test(hash);
}

export function validateStoredReportDraft(value: unknown): { draft: ReportDraft; dirty: boolean } {
  if (!strictReportRecord(value, ["draft", "dirty"]) || typeof value.dirty !== "boolean"
    || !strictReportRecord(value.draft, ["title", "content", "reportId", "expectedContentHash"]))
    throw new Error(REPORT_STORAGE_RECOVERY);
  const draft = value.draft;
  if (typeof draft.title !== "string" || typeof draft.content !== "string"
    || !(draft.reportId === "" && draft.expectedContentHash === "" || validReportPair(draft.reportId, draft.expectedContentHash)))
    throw new Error(REPORT_STORAGE_RECOVERY);
  return value as { draft: ReportDraft; dirty: boolean };
}

async function canonicalReportBodyHash(body: Record<string, string>): Promise<string> {
  // Exact server reportRequestHash ordering and null defaults; no trimming.
  const canonical = JSON.stringify({title: body.title, content: body.content, summary: null,
    reportId: body.reportId ?? null, expectedContentHash: body.expectedContentHash ?? null});
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  return Array.from(new Uint8Array(digest)).map(byte => byte.toString(16).padStart(2, "0")).join("");
}

export async function validatePendingReport(value: unknown): Promise<PendingReport> {
  if (!strictReportRecord(value, ["key", "body", "requestHash"])
    || typeof value.key !== "string" || !FULL_UUID_PATTERN.test(value.key)
    || typeof value.requestHash !== "string" || !REPORT_HASH_PATTERN.test(value.requestHash)
    || !strictReportRecord(value.body, ["title", "content", "reportId", "expectedContentHash"]))
    throw new Error(REPORT_STORAGE_RECOVERY);
  const body = value.body;
  if (typeof body.title !== "string" || !body.title.trim() || body.title.length > 500
    || typeof body.content !== "string" || !body.content.trim()
    || !(body.reportId === undefined && body.expectedContentHash === undefined || validReportPair(body.reportId, body.expectedContentHash)))
    throw new Error(REPORT_STORAGE_RECOVERY);
  if (await canonicalReportBodyHash(body as Record<string, string>) !== value.requestHash)
    throw new Error(REPORT_STORAGE_RECOVERY);
  return value as PendingReport;
}

const emptyReportDraft = (): ReportDraft => ({ title: "", content: "", reportId: "", expectedContentHash: "" });
const pendingReportDraft = (operation: PendingReport): ReportDraft => ({
  title: operation.body.title, content: operation.body.content,
  reportId: operation.body.reportId ?? "", expectedContentHash: operation.body.expectedContentHash ?? "",
});
const sameReportDraft = (a: ReportDraft, b: ReportDraft): boolean =>
  a.title === b.title && a.content === b.content && a.reportId === b.reportId && a.expectedContentHash === b.expectedContentHash;
const hasReportEvidence = (draft: ReportDraft): boolean => Object.values(draft).some(value => value !== "");

type PreservedReportDraft = { draft: ReportDraft; dirty: boolean };
type ReportRecoveryConflict = {
  taskId: string; scope: string; principalId: string; memory: string; repaired: string;
  live: { draft: ReportDraft; dirty: boolean; pending: PendingReport | null } | null;
  saved: { draft: PreservedReportDraft | null; pending: PendingReport | null };
  raw: string | null; rawDraft: string | null; rawPreserved: string | null;
};
const MAX_PRESERVED_REPORT_BYTES = 262144;
export function validatePreservedReportDrafts(raw: string | null): PreservedReportDraft[] {
  if (raw === null) return [];
  if (new TextEncoder().encode(raw).byteLength > MAX_PRESERVED_REPORT_BYTES) throw new Error(REPORT_STORAGE_RECOVERY);
  const value: unknown = JSON.parse(raw);
  if (!strictReportRecord(value, ["version", "drafts"]) || value.version !== 1
    || !Array.isArray(value.drafts) || value.drafts.length > 2) throw new Error(REPORT_STORAGE_RECOVERY);
  return value.drafts.map(validateStoredReportDraft);
}
type ReportRestore = {
  version: 1; scope: string; pendingRaw: string | null;
  beforeDraft: string | null; beforePreserved: string | null;
  afterDraft: string; afterPreserved: string;
};
// Short-lived scoped safety record retains exact bytes until BOTH replacements
// read back durably. A partial swap blocks writes and is resumed only by a button.
export function validateReportRestore(raw: string, scope: string): ReportRestore {
  if (new TextEncoder().encode(raw).byteLength > 1048576) throw new Error(REPORT_STORAGE_RECOVERY);
  const value: unknown = JSON.parse(raw);
  if (!strictReportRecord(value, ["version", "scope", "pendingRaw", "beforeDraft", "beforePreserved", "afterDraft", "afterPreserved"])
    || value.version !== 1 || value.scope !== scope
    || !(value.pendingRaw === null || typeof value.pendingRaw === "string")
    || !(value.beforeDraft === null || typeof value.beforeDraft === "string")
    || !(value.beforePreserved === null || typeof value.beforePreserved === "string")
    || typeof value.afterDraft !== "string" || typeof value.afterPreserved !== "string") throw new Error(REPORT_STORAGE_RECOVERY);
  const before = value.beforeDraft === null ? null : validateStoredReportDraft(JSON.parse(value.beforeDraft));
  const chosen = validateStoredReportDraft(JSON.parse(value.afterDraft));
  const previous = validatePreservedReportDrafts(value.beforePreserved);
  const next = validatePreservedReportDrafts(value.afterPreserved);
  for (const item of [...previous, ...(before ? [before] : [])]) {
    if (hasReportEvidence(item.draft) && ![chosen, ...next].some(other => sameReportDraft(item.draft, other.draft))) throw new Error(REPORT_STORAGE_RECOVERY);
  }
  return value as ReportRestore;
}
const RESTORE_CANONICAL_REFUSAL = "This page is opened for a different Report. No versions were replaced. Open the Task without Report selection, then restore the preserved version.";
function ReadableReportVersion({ name, draft }: { name: string; draft: ReportDraft | undefined }) {
  return <section aria-label={name}><h3>{name}</h3><p>{draft?.title || "Untitled Report"}</p><pre style={{whiteSpace:"pre-wrap"}}>{draft?.content || "No progress text"}</pre><p>{draft?.reportId ? "Changes to an existing Report" : "New Report draft"}</p></section>;
}

function ContentRegion({ task, updatedElsewhere, onEditingChange, saveTask, refreshTask, onViewReviewEvents }: {
  task: Task;
  updatedElsewhere: boolean;
  onEditingChange: (editing: boolean) => void;
  saveTask: (updates: Partial<Task>) => Promise<void>;
  refreshTask: () => Promise<void>;
  onViewReviewEvents: () => void;
}) {
  const [activeEditor, setActiveEditor] = useState<string | null>(null);
  const [reportDraft, setReportDraft] = useState({ title: '', content: '', reportId: '', expectedContentHash: '' });
  const [reportError, setReportError] = useState('');
  const [restoreNotice,setRestoreNotice]=useState("");
  const location = useLocation();
  const requestedReportId = new URLSearchParams(location.search).get('report');
  const navigateReport = useNavigate();
  const latestRequestedReportId = useRef(requestedReportId); latestRequestedReportId.current = requestedReportId;
  const reportScope = useRef<string | null>(null);
  const reportGeneration = useRef(0);
  const [identityRefresh, setIdentityRefresh] = useState(0);
  const explicitReportRecovery = useRef(false);
  const [reportRecoveryConflict, setReportRecoveryConflict] = useState<ReportRecoveryConflict | null>(null);
  const [preservedReportDrafts, setPreservedReportDrafts] = useState<PreservedReportDraft[]>([]);
  // Last draft actually persisted by this page, retained across authority refresh.
  // A refresh must compare newer durable bytes BEFORE blessing live persistence.
  const reportDurableDraft = useRef<{scope: string; rawDraft: string} | null>(null);
  const recoveryPersistence = useRef<{scope: string; raw: string | null; rawDraft: string | null} | null>(null);
  const [choosingRecovery, setChoosingRecovery] = useState(false);
  const [copyingRecovery, setCopyingRecovery] = useState(false);
  type ReportMutation = { generation: number; taskId: string; principalId: string };
  const reportMutation = useRef<ReportMutation | null>(null);
  const [reportMutationBusy, setReportMutationBusy] = useState(false);
  // Synchronous reservation before any await or render, shared by all mutations.
  // An old finally can release only its own owner, never a newer scoped action.
  const reserveReportMutation = (principalId: string): ReportMutation | null => {
    if (reportMutation.current) return null;
    const owner = {generation: reportGeneration.current, taskId: task.id, principalId};
    reportMutation.current = owner; setReportMutationBusy(true); return owner;
  };
  const releaseReportMutation = (owner: ReportMutation) => {
    if (reportMutation.current !== owner) return;
    reportMutation.current = null; setReportMutationBusy(false);
  };
  const [reportRestore, setReportRestore] = useState<{raw: string; swap: ReportRestore; principalId: string} | null>(null);
  const [reportPrincipal, setReportPrincipal] = useState<{ taskId: string; id: string } | null>(null);
  // The server shares its current locked Report policy; Arm is not Report WRITE.
  const canMaintainReport = task.status === "in-progress"
    && reportPrincipal?.taskId === task.id
    && reportPrincipal.id === task.ownerPrincipalId
    && reportPrincipal.id !== task.verifierPrincipalId
    && task.reportMaintenanceAccess?.allowed === true;
  const [reportDirty, setReportDirty] = useState(false);
  const progressReports = useQuery({ queryKey: ['task-progress-reports', task.id, reportPrincipal?.id], enabled: reportPrincipal?.taskId===task.id, queryFn: async () =>
    fetchEditableTaskReports(task.id, reportPrincipal?.id ?? '') });
  const [reportSaving, setReportSaving] = useState(false);
  const [pendingReport, setPendingReport] = useState<PendingReport|null>(null);
  const [reportRecoveryBlocked, setReportRecoveryBlocked] = useState(false);
  const [reportStorageKey,setReportStorageKey]=useState<string|null>(null);
  const reportLiveWork=useRef({draft:reportDraft,dirty:reportDirty,pending:pendingReport});
  reportLiveWork.current={draft:reportDraft,dirty:reportDirty,pending:pendingReport};
  useEffect(() => {
    const refresh = () => setIdentityRefresh(value => value + 1);
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, []);
  useEffect(()=>{
    const explicitRecovery = explicitReportRecovery.current; explicitReportRecovery.current = false;
    setReportRecoveryConflict(null); setPreservedReportDrafts([]); setReportRestore(null); setRestoreNotice(""); recoveryPersistence.current = null;
    let current=true; ++reportGeneration.current; reportMutation.current=null; setReportMutationBusy(false); setChoosingRecovery(false); setCopyingRecovery(false); setReportPrincipal(null); setReportStorageKey(null); setReportSaving(false);
    void (async()=>{try{
      const response=await authenticatedFetch(`${API_BASE_URL}/principals/me`);const data=await readEnvelope(response);
      if(!response.ok||typeof data.principal?.id!=="string")throw new Error("Sign in again to recover Task Report saves.");
      const storageKey=`relayhall-task-report:${window.location.origin}:${data.principal.id}:${task.id}`;
      const raw=sessionStorage.getItem(storageKey);
      const rawDraft=sessionStorage.getItem(`${storageKey}:draft`);
      const rawPreserved=sessionStorage.getItem(`${storageKey}:preserved`);
      const rawRestore=sessionStorage.getItem(`${storageKey}:restore`);
      const swap=rawRestore===null ? null : validateReportRestore(rawRestore,storageKey);
      const preserved=validatePreservedReportDrafts(rawPreserved);
      const stored=raw === null ? null : await validatePendingReport(JSON.parse(raw));
      const draft=rawDraft === null ? null : validateStoredReportDraft(JSON.parse(rawDraft));
      if(current){
        // Digest validation must not publish a snapshot whose evidence changed.
        if(sessionStorage.getItem(storageKey)!==raw || sessionStorage.getItem(`${storageKey}:draft`)!==rawDraft
          || sessionStorage.getItem(`${storageKey}:preserved`)!==rawPreserved
          || sessionStorage.getItem(`${storageKey}:restore`)!==rawRestore) {
          setReportRecoveryBlocked(true);setReportError("Saved evidence changed while it was being checked. Nothing was replaced. Recheck to compare the latest versions.");return;
        }
        if(swap && rawRestore!==null) {
          if(swap.pendingRaw!==raw || ![swap.beforeDraft,swap.afterDraft].includes(rawDraft)
            || ![swap.beforePreserved,swap.afterPreserved].includes(rawPreserved)
            || stored && !sameReportDraft(pendingReportDraft(stored),validateStoredReportDraft(JSON.parse(swap.afterDraft)).draft))
            throw new Error(REPORT_STORAGE_RECOVERY);
          setReportRestore({raw:rawRestore,swap,principalId:data.principal.id});
          setReportRecoveryBlocked(true);setReportError("Restoration was interrupted. All versions are kept in this tab. Finish restoring when storage is available.");
          return;
        }
        setPreservedReportDrafts(preserved);
        const sameScope = reportScope.current === storageKey;
        const durableDraftChanged = !explicitRecovery && !reportRecoveryBlocked
          && sameScope && reportDurableDraft.current?.scope === storageKey
          && reportDurableDraft.current.rawDraft !== rawDraft;
        if(!sameScope || explicitRecovery || reportRecoveryBlocked || durableDraftChanged){
          const recoveredDraft = stored ? pendingReportDraft(stored) : draft?.draft;
          // A pending body is immutable. A differing draft is separate evidence,
          // not permission to replace either record with the other.
          const storageConflict = stored && draft && hasReportEvidence(draft.draft)
            && !sameReportDraft(pendingReportDraft(stored), draft.draft);
          const memoryConflict = sameScope && (
            recoveredDraft && hasReportEvidence(reportDraft) && !sameReportDraft(reportDraft, recoveredDraft)
            || pendingReport && (!stored || pendingReport.key !== stored.key || pendingReport.requestHash !== stored.requestHash));
          if(storageConflict || memoryConflict || durableDraftChanged){
            setReportRecoveryConflict({taskId:task.id, scope:storageKey, principalId:data.principal.id,
              live:sameScope ? {draft:reportDraft,dirty:reportDirty,pending:pendingReport} : null,
              saved:{draft,pending:stored}, raw,rawDraft,rawPreserved,
              memory:JSON.stringify(sameScope ? {draft:reportDraft,dirty:reportDirty,pending:pendingReport} : null, null, 2),
              repaired:JSON.stringify({draft, pending:stored}, null, 2)});
            setReportRecoveryBlocked(true);setReportError(REPORT_STORAGE_RECOVERY);
            return;
          }
          reportScope.current=storageKey;
          setReportError("");setReportSaving(false);setPendingReport(stored);
          // Missing storage is not an instruction to erase live evidence.
          setReportDraft(recoveredDraft ?? (sameScope ? reportDraft : emptyReportDraft()));
          setReportDirty(Boolean(draft?.dirty) || sameScope && reportDirty);
        }
        recoveryPersistence.current={scope:storageKey,raw,rawDraft};
        setReportRecoveryBlocked(false);
        setReportPrincipal({taskId:task.id,id:data.principal.id});setReportStorageKey(storageKey);
      }
    }catch{if(current){setReportRecoveryBlocked(true);setReportError(REPORT_STORAGE_RECOVERY);}}})();
    return()=>{current=false;++reportGeneration.current;reportMutation.current=null;};
  },[task.id, task.ownerPrincipalId, task.verifierPrincipalId, task.status, task.reportMaintenanceAccess?.allowed, identityRefresh]);
  // Shared entry/pre-write comparison with the last verified observation. A
  // stable new value is not an accepted baseline until explicitly recovered.
  const checkCurrentReportDraft = (retainLive = false): boolean => {
    const scope=reportStorageKey;
    if(!scope || !reportPrincipal || reportScope.current!==scope) return false;
    const live=reportLiveWork.current;
    let raw: string|null=null,rawDraft: string|null=null,rawPreserved: string|null=null;
    let saved: PreservedReportDraft|null=null;
    let stored: PendingReport|null=null;
    let message="Saved work changed. Nothing was replaced. Compare the versions before continuing.";
    try {
      raw=sessionStorage.getItem(scope);rawDraft=sessionStorage.getItem(`${scope}:draft`);
      const snapshot=recoveryPersistence.current;
      const observed=snapshot?.scope===scope ? snapshot : reportDurableDraft.current?.scope===scope ? reportDurableDraft.current : null;
      if(observed && observed.rawDraft===rawDraft) return true;
      rawPreserved=sessionStorage.getItem(`${scope}:preserved`);
      saved=rawDraft===null?null:validateStoredReportDraft(JSON.parse(rawDraft));
      const preserved=validatePreservedReportDrafts(rawPreserved);
      if(raw!==null && pendingReport && raw===JSON.stringify(pendingReport)) stored=pendingReport;
      // On an ordinary edit, keep the characters just typed without replacing C.
      // Only append within the existing bounded archive; never evict or expand it.
      if(retainLive || live.dirty && !sameReportDraft(live.draft,reportDraft)) {
        if(sessionStorage.getItem(`${scope}:restore`)!==null || raw!==null || pendingReport)
          throw new Error(REPORT_STORAGE_RECOVERY);
        validateStoredReportDraft({draft:live.draft,dirty:live.dirty});
        if(hasReportEvidence(live.draft) && !preserved.some(item=>sameReportDraft(item.draft,live.draft))) {
          const archive=JSON.stringify({version:1,drafts:[...preserved,{draft:live.draft,dirty:live.dirty}]});
          validatePreservedReportDrafts(archive);
          sessionStorage.setItem(`${scope}:preserved`,archive);
          if(sessionStorage.getItem(`${scope}:preserved`)!==archive) throw new Error(REPORT_STORAGE_RECOVERY);
          rawPreserved=archive;
        }
        message="Saved work changed. Your latest page edit is also kept in this tab for reload. Compare the versions before continuing.";
      }
    } catch {
      message="Saved work cannot safely be replaced. Keep this page open: the latest page work may not be kept for reload. Copy the visible work before rechecking or reloading.";
    }
    recoveryPersistence.current=null;
    setReportRecoveryConflict({taskId:task.id,scope,principalId:reportPrincipal.id,live,
      saved:{draft:saved,pending:stored},raw,rawDraft,rawPreserved,
      memory:JSON.stringify(live,null,2),repaired:JSON.stringify({draft:saved,pending:stored},null,2)});
    setReportRecoveryBlocked(true);setReportError(message);
    return false;
  };
  useEffect(() => {
    if(!reportRecoveryBlocked && reportStorageKey && reportScope.current===reportStorageKey) {
      try {
      const snapshot=recoveryPersistence.current;
      if(snapshot && (snapshot.scope!==reportStorageKey || sessionStorage.getItem(reportStorageKey)!==snapshot.raw
        || sessionStorage.getItem(`${reportStorageKey}:draft`)!==snapshot.rawDraft)) {
        recoveryPersistence.current=null;setReportStorageKey(null);setReportPrincipal(null);
        setReportRecoveryBlocked(true);setReportError("Saved evidence changed before recovery finished. Nothing was replaced. Recheck the latest versions.");return;
      }
      if(!checkCurrentReportDraft(true)) return;
      recoveryPersistence.current=null;
      if(sessionStorage.getItem(`${reportStorageKey}:restore`)!==null) throw new Error(REPORT_STORAGE_RECOVERY);
      const persistedDraft=JSON.stringify({draft:reportDraft,dirty:reportDirty});
      sessionStorage.setItem(`${reportStorageKey}:draft`,persistedDraft);
      if(sessionStorage.getItem(`${reportStorageKey}:draft`)!==persistedDraft) throw new Error(REPORT_STORAGE_RECOVERY);
      reportDurableDraft.current={scope:reportStorageKey,rawDraft:persistedDraft}; }
      catch {setReportRecoveryBlocked(true);setReportError(REPORT_STORAGE_RECOVERY);}
    }
  },[reportStorageKey,reportDraft,reportDirty,reportRecoveryBlocked]);
  const recoveryAuthorId=reportRestore?.principalId ?? reportRecoveryConflict?.principalId ?? reportPrincipal?.id;
  const canChooseRecovery=task.status==="in-progress" && recoveryAuthorId===task.ownerPrincipalId
    && recoveryAuthorId!==task.verifierPrincipalId && task.reportMaintenanceAccess?.allowed===true;
  const currentRecoveryAuthority=useRef({taskId:task.id,authorId:recoveryAuthorId,allowed:canChooseRecovery});
  currentRecoveryAuthority.current={taskId:task.id,authorId:recoveryAuthorId,allowed:canChooseRecovery};
  const assertReportMutation = (owner: ReportMutation) => {
    const authority=currentRecoveryAuthority.current;
    if(reportMutation.current!==owner || owner.generation!==reportGeneration.current
      || authority.taskId!==owner.taskId || authority.authorId!==owner.principalId || !authority.allowed)
      throw new Error("Authenticated actor or Task access changed; all versions remain recoverable.");
  };
  const chooseRecoveryVersion = async (choice: "memory" | "saved" | "pending" | number) => {
    setRestoreNotice("");
    const conflict=reportRecoveryConflict;
    const scope=conflict?.scope ?? reportStorageKey;
    const principalId=conflict?.principalId ?? reportPrincipal?.id;
    if(reportMutation.current || choosingRecovery || !scope || !principalId || task.status!=="in-progress"
      || task.ownerPrincipalId!==principalId || task.verifierPrincipalId===principalId
      || task.reportMaintenanceAccess?.allowed!==true) return;
    // Ordinary Restore shares the last verified outgoing-draft boundary.
    if(!conflict && !checkCurrentReportDraft()) return;
    const owner=reserveReportMutation(principalId);if(!owner)return;
    const generation=owner.generation;
    setChoosingRecovery(true);
    try {
      const raw=conflict ? conflict.raw : sessionStorage.getItem(scope);
      const rawDraft=conflict ? conflict.rawDraft : sessionStorage.getItem(`${scope}:draft`);
      const rawPreserved=conflict ? conflict.rawPreserved : sessionStorage.getItem(`${scope}:preserved`);
      const preserved=validatePreservedReportDrafts(rawPreserved);
      // The displayed choice, not a freshly read index, is the entry baseline.
      // A stable pre-entry reorder/replacement must not authorize another target.
      if(!conflict && JSON.stringify(preserved)!==JSON.stringify(preservedReportDrafts)) {
        const live=reportLiveWork.current;
        const saved=rawDraft===null ? null : validateStoredReportDraft(JSON.parse(rawDraft));
        setReportRecoveryConflict({taskId:task.id,scope,principalId,live,
          saved:{draft:saved,pending:null},raw,rawDraft,rawPreserved,
          memory:JSON.stringify(live,null,2),repaired:JSON.stringify({draft:saved,pending:null},null,2)});
        throw new Error("The preserved versions changed. Nothing was restored. Recheck the versions before choosing again.");
      }
      if(sessionStorage.getItem(`${scope}:restore`)!==null)
        throw new Error("An interrupted restoration is still preserved. Finish it before choosing another version.");
      const stored=raw===null ? null : await validatePendingReport(JSON.parse(raw));
      assertReportMutation(owner);
      const saved=rawDraft===null ? null : validateStoredReportDraft(JSON.parse(rawDraft));
      const live=conflict ? conflict.live ?? {draft:emptyReportDraft(),dirty:false,pending:null} : reportLiveWork.current;
      // A missing or divergent live operation cannot be discarded or re-keyed.
      if(live.pending && (!stored || JSON.stringify(live.pending)!==JSON.stringify(stored)))
        throw new Error("Two different uncertain saves need help from support. Neither save was changed. Keep this page open; do not start another save.");
      if(stored && choice!=="pending" || typeof choice==="number" && pendingReport)
        throw new Error("Check the uncertain save first. Other versions remain preserved.");
      const chosen=typeof choice==="number" ? preserved[choice]
        : choice==="memory" ? {draft:live.draft,dirty:live.dirty}
        : choice==="pending" && stored ? {draft:pendingReportDraft(stored),dirty:true} : saved;
      if(!chosen) throw new Error("This version is no longer available. Recheck the saved evidence.");
      if(!chosen.dirty && latestRequestedReportId.current && latestRequestedReportId.current!==chosen.draft.reportId)
        throw new Error(RESTORE_CANONICAL_REFUSAL);
      const alternates: PreservedReportDraft[]=[];
      for(const version of [...preserved,{draft:live.draft,dirty:live.dirty},...(saved?[saved]:[])]) {
        if(hasReportEvidence(version.draft) && !sameReportDraft(version.draft,chosen.draft)
          && !alternates.some(item=>sameReportDraft(item.draft,version.draft))) alternates.push(version);
      }
      const archive=JSON.stringify({version:1,drafts:alternates});
      if(alternates.length>2) throw new Error("There are already two preserved versions. Keep this page open and ask support to retain all versions before continuing.");
      validatePreservedReportDrafts(archive); // bounded, strict and never silently evicts evidence
      const response=await authenticatedFetch(`${API_BASE_URL}/principals/me`);const data=await readEnvelope(response);
      if(generation!==reportGeneration.current) return;
      assertReportMutation(owner);
      if(!response.ok || data.principal?.id!==principalId) {
        setIdentityRefresh(value=>value+1);throw new Error("Your sign-in changed. Recheck before choosing a version.");
      }
      if(sessionStorage.getItem(scope)!==raw || sessionStorage.getItem(`${scope}:draft`)!==rawDraft
        || sessionStorage.getItem(`${scope}:preserved`)!==rawPreserved)
        throw new Error("Saved evidence changed while choosing. Nothing was replaced. Recheck the latest versions.");
      if(!chosen.dirty && latestRequestedReportId.current && latestRequestedReportId.current!==chosen.draft.reportId)
        throw new Error(RESTORE_CANONICAL_REFUSAL);
      if(sessionStorage.getItem(`${scope}:restore`)!==null)
        throw new Error("An interrupted restoration is still preserved. Finish it before choosing another version.");
      const swap:ReportRestore={version:1,scope,pendingRaw:raw,beforeDraft:rawDraft,beforePreserved:rawPreserved,
        afterDraft:JSON.stringify(chosen),afterPreserved:archive};
      const swapRaw=JSON.stringify(swap);validateReportRestore(swapRaw,scope);
      sessionStorage.setItem(`${scope}:restore`,swapRaw);
      if(sessionStorage.getItem(`${scope}:restore`)!==swapRaw) throw new Error(REPORT_STORAGE_RECOVERY);
      // Keep the safety record through either partial write, including reload.
      // Preserve alternate drafts durably BEFORE replacing the active draft.
      // The pending record is never written, removed or given a new identity here.
      sessionStorage.setItem(`${scope}:preserved`,archive);
      if(sessionStorage.getItem(`${scope}:preserved`)!==archive) throw new Error(REPORT_STORAGE_RECOVERY);
      sessionStorage.setItem(`${scope}:draft`,JSON.stringify(chosen));
      if(sessionStorage.getItem(`${scope}:draft`)!==swap.afterDraft || sessionStorage.getItem(`${scope}:preserved`)!==archive
        || sessionStorage.getItem(scope)!==raw || sessionStorage.getItem(`${scope}:restore`)!==swapRaw) throw new Error(REPORT_STORAGE_RECOVERY);
      sessionStorage.removeItem(`${scope}:restore`);
      if(sessionStorage.getItem(`${scope}:restore`)!==null) throw new Error(REPORT_STORAGE_RECOVERY);
      reportScope.current=scope;recoveryPersistence.current={scope,raw,rawDraft:JSON.stringify(chosen)};
      setPreservedReportDrafts(alternates);setReportDraft(chosen.draft);setReportDirty(chosen.dirty);
      setPendingReport(stored);setReportRecoveryConflict(null);setReportRecoveryBlocked(false);setReportError("");
      setReportPrincipal({taskId:task.id,id:principalId});setReportStorageKey(scope);
    } catch(error) {
      if(generation===reportGeneration.current) {
        const message=error instanceof Error?error.message:REPORT_STORAGE_RECOVERY;setReportError(message);
        if(message!==RESTORE_CANONICAL_REFUSAL) setReportRecoveryBlocked(true);else setRestoreNotice(message);
        try {const preservedSwap=sessionStorage.getItem(`${scope}:restore`);
          if(preservedSwap!==null)setReportRestore({raw:preservedSwap,swap:validateReportRestore(preservedSwap,scope),principalId});
        } catch { /* Unreadable storage stays blocked; no record is overwritten. */ }
      }
    } finally {if(reportMutation.current===owner)setChoosingRecovery(false);releaseReportMutation(owner);}
  };
  const finishReportRestore = async () => {
    const recovery=reportRestore;
    if(reportMutation.current || !recovery || choosingRecovery || !canChooseRecovery) return;
    const owner=reserveReportMutation(recovery.principalId);if(!owner)return;
    const generation=owner.generation;setChoosingRecovery(true);
    try {
      const {swap,raw,principalId}=recovery;const scope=swap.scope;
      const beforeDraft=sessionStorage.getItem(`${scope}:draft`);
      const beforePreserved=sessionStorage.getItem(`${scope}:preserved`);
      const pendingRaw=sessionStorage.getItem(scope);
      if(sessionStorage.getItem(`${scope}:restore`)!==raw || pendingRaw!==swap.pendingRaw
        || ![swap.beforeDraft,swap.afterDraft].includes(beforeDraft)
        || ![swap.beforePreserved,swap.afterPreserved].includes(beforePreserved)) throw new Error(REPORT_STORAGE_RECOVERY);
      validateReportRestore(raw,scope);
      const stored=pendingRaw===null ? null : await validatePendingReport(JSON.parse(pendingRaw));
      assertReportMutation(owner);
      const chosen=validateStoredReportDraft(JSON.parse(swap.afterDraft));
      if(stored && !sameReportDraft(pendingReportDraft(stored),chosen.draft)) throw new Error(REPORT_STORAGE_RECOVERY);
      const response=await authenticatedFetch(`${API_BASE_URL}/principals/me`);const data=await readEnvelope(response);
      if(generation!==reportGeneration.current) return;
      assertReportMutation(owner);
      if(!response.ok || data.principal?.id!==principalId) {setReportRestore(null);setIdentityRefresh(value=>value+1);throw new Error("Your sign-in changed. Recheck before restoring.");}
      if(currentRecoveryAuthority.current.taskId!==task.id || currentRecoveryAuthority.current.authorId!==principalId || !currentRecoveryAuthority.current.allowed) throw new Error("Your Task access changed. All versions remain preserved; recheck before restoring.");
      if(!chosen.dirty && latestRequestedReportId.current && latestRequestedReportId.current!==chosen.draft.reportId) throw new Error(RESTORE_CANONICAL_REFUSAL);
      if(sessionStorage.getItem(`${scope}:restore`)!==raw || sessionStorage.getItem(scope)!==pendingRaw
        || sessionStorage.getItem(`${scope}:draft`)!==beforeDraft || sessionStorage.getItem(`${scope}:preserved`)!==beforePreserved)
        throw new Error("Saved evidence changed while restoring. Nothing was replaced. Recheck the latest versions.");
      sessionStorage.setItem(`${scope}:preserved`,swap.afterPreserved);
      if(sessionStorage.getItem(`${scope}:preserved`)!==swap.afterPreserved) throw new Error(REPORT_STORAGE_RECOVERY);
      sessionStorage.setItem(`${scope}:draft`,swap.afterDraft);
      if(sessionStorage.getItem(`${scope}:draft`)!==swap.afterDraft || sessionStorage.getItem(`${scope}:preserved`)!==swap.afterPreserved
        || sessionStorage.getItem(scope)!==pendingRaw || sessionStorage.getItem(`${scope}:restore`)!==raw) throw new Error(REPORT_STORAGE_RECOVERY);
      sessionStorage.removeItem(`${scope}:restore`);
      if(sessionStorage.getItem(`${scope}:restore`)!==null) throw new Error(REPORT_STORAGE_RECOVERY);
      reportScope.current=scope;recoveryPersistence.current={scope,raw:pendingRaw,rawDraft:swap.afterDraft};
      setPreservedReportDrafts(validatePreservedReportDrafts(swap.afterPreserved));setReportDraft(chosen.draft);setReportDirty(chosen.dirty);
      setPendingReport(stored);setReportRestore(null);setReportRecoveryConflict(null);setReportRecoveryBlocked(false);setReportError("");
      setReportPrincipal({taskId:task.id,id:principalId});setReportStorageKey(scope);
    } catch(error) {if(generation===reportGeneration.current){setReportRecoveryBlocked(true);setReportError(error instanceof Error?error.message:REPORT_STORAGE_RECOVERY);}}
    finally {if(reportMutation.current===owner)setChoosingRecovery(false);releaseReportMutation(owner);}
  };
  const copyRecoveryEvidence = async () => {
    const conflict=reportRecoveryConflict;if(!conflict || copyingRecovery) return;
    const generation=reportGeneration.current;setCopyingRecovery(true);
    try {
      const response=await authenticatedFetch(`${API_BASE_URL}/principals/me`);const data=await readEnvelope(response);
      if(generation!==reportGeneration.current) return;
      if(!response.ok || data.principal?.id!==conflict.principalId) {setIdentityRefresh(value=>value+1);return;}
      if(!navigator.clipboard?.writeText) throw new Error("Copy is unavailable. Keep this page open and use the technical evidence below with support.");
      await navigator.clipboard.writeText(JSON.stringify({page:conflict.live,saved:conflict.saved},null,2));
      if(generation===reportGeneration.current)setReportError("Both versions copied for support. This has not resolved the uncertain saves; keep this page open.");
    } catch {if(generation===reportGeneration.current)setReportError("Copy is unavailable. Keep this page open and use the technical evidence below with support.");}
    finally {if(generation===reportGeneration.current)setCopyingRecovery(false);}
  };
  const editableReports = progressReports.data?.filter(report =>
    report.author_principal_id === reportPrincipal?.id && report.status === 'active');
  const canonicalMismatch = Boolean(requestedReportId && requestedReportId !== reportDraft.reportId);
  useEffect(() => {
    if (!requestedReportId || !canMaintainReport || !progressReports.isSuccess || requestedReportId === reportDraft.reportId) return;
    if (reportDirty || pendingReport || reportSaving) {
      setReportError("Report switch refused: keep your draft and reconcile any pending save before switching.");
      const search=new URLSearchParams(location.search);
      if(reportDraft.reportId) search.set("report",reportDraft.reportId); else search.delete("report");
      navigateReport({pathname:location.pathname,search:search.toString(),hash:location.hash},{replace:true});
      return;
    }
    const report = editableReports?.find(row => row.id === requestedReportId);
    if (!report) {
      setReportError("This Report is not available for you to edit on this Task.");
      return;
    }
    setReportError("");
    setReportDraft({title:report.title,content:report.content,reportId:report.id,expectedContentHash:report.content_hash});
  }, [requestedReportId, canMaintainReport, progressReports.isSuccess, editableReports, pendingReport, reportDirty, reportSaving, reportDraft.reportId, location, navigateReport]);
  const checkReportIdentity = async (owner: ReportMutation) => {
    assertReportMutation(owner);
    const response=await authenticatedFetch(`${API_BASE_URL}/principals/me`);const data=await readEnvelope(response);
    assertReportMutation(owner);
    if(!response.ok || data.principal?.id!==owner.principalId){
      setIdentityRefresh(value=>value+1);
      throw new Error("Authenticated actor or Task changed; the original draft and operation remain recoverable.");
    }
  };
  const saveProgressReport = async () => {
    if(reportMutation.current) return;
    if(reportRecoveryBlocked || !canMaintainReport || canonicalMismatch){setReportError("Only the current claimant with Task write access may maintain this Report.");return;}
    if(!reportStorageKey || !reportPrincipal){setReportError("Wait for your authenticated identity before saving.");return;}
    if(!checkCurrentReportDraft()) return;
    const owner=reserveReportMutation(reportPrincipal.id);if(!owner)return;
    setReportSaving(true); setReportError("");
    const generation=owner.generation;
    let operation=pendingReport;
    let evidenceChanged=false;
    try {
      const scope=reportStorageKey;
      let pendingRaw=sessionStorage.getItem(scope);
      const draftRaw=sessionStorage.getItem(`${scope}:draft`);
      const preservedRaw=sessionStorage.getItem(`${scope}:preserved`);
      const restoreRaw=sessionStorage.getItem(`${scope}:restore`);
      const assertEvidence = () => {
        assertReportMutation(owner);
        if(sessionStorage.getItem(scope)!==pendingRaw || sessionStorage.getItem(`${scope}:draft`)!==draftRaw
          || sessionStorage.getItem(`${scope}:preserved`)!==preservedRaw || sessionStorage.getItem(`${scope}:restore`)!==restoreRaw
          || restoreRaw!==null || latestRequestedReportId.current && latestRequestedReportId.current!==reportDraft.reportId) {
          evidenceChanged=true;
          throw new Error("Saved evidence changed during this save. Nothing newer was replaced. Recheck the latest versions before continuing.");
        }
      };
      if((operation ? pendingRaw===null || JSON.stringify(JSON.parse(pendingRaw))!==JSON.stringify(operation) : pendingRaw!==null)) {
        evidenceChanged=true;throw new Error("The uncertain save changed. Recheck the preserved evidence before continuing.");
      }
      const storedDraft=draftRaw===null?null:validateStoredReportDraft(JSON.parse(draftRaw));
      const storedPreserved=validatePreservedReportDrafts(preservedRaw);
      if(storedDraft && (!sameReportDraft(storedDraft.draft,reportDraft) || storedDraft.dirty!==reportDirty)
        || JSON.stringify(storedPreserved)!==JSON.stringify(preservedReportDrafts)) {
        evidenceChanged=true;throw new Error("Saved drafts changed before this save. Nothing was replaced. Recheck the latest versions.");
      }
      assertEvidence();await checkReportIdentity(owner);assertEvidence();
      if (!operation) {
        const body:Record<string,string>={title:reportDraft.title,content:reportDraft.content,
          ...(reportDraft.reportId?{reportId:reportDraft.reportId,expectedContentHash:reportDraft.expectedContentHash}:{})};
        const requestHash=await canonicalReportBodyHash(body);assertEvidence();
        operation={key:crypto.randomUUID(),body,requestHash};pendingRaw=JSON.stringify(operation);
        sessionStorage.setItem(scope,pendingRaw);
        if(sessionStorage.getItem(scope)!==pendingRaw) {evidenceChanged=true;throw new Error(REPORT_STORAGE_RECOVERY);}
        setPendingReport(operation);
      }
      operation=await validatePendingReport(operation);assertEvidence();
      await checkReportIdentity(owner);assertEvidence();
      let response = pendingReport
        ? await authenticatedFetch(`${API_BASE_URL}/tasks/${task.id}/report-operations/${encodeURIComponent(operation.key)}?requestHash=${operation.requestHash}`)
        : await authenticatedFetch(`${API_BASE_URL}/tasks/${task.id}/reports`, {method:"POST",
            headers:{"Content-Type":"application/json","Idempotency-Key":operation.key},body:JSON.stringify(operation.body)});
      let data=await readEnvelope(response);assertEvidence();
      if(pendingReport && response.status===404 && data.code==="TASK_REPORT_OPERATION_UNKNOWN"){
        await checkReportIdentity(owner);assertEvidence();
        response=await authenticatedFetch(`${API_BASE_URL}/tasks/${task.id}/reports`,{method:"POST",headers:{"Content-Type":"application/json","Idempotency-Key":operation.key},body:JSON.stringify(operation.body)});data=await readEnvelope(response);assertEvidence();
      }
      if (!response.ok) {
        throw new Error(data.error||"The save outcome is uncertain. Reconcile this operation before creating another Report.");
      }
      if (data.operation?.key!==operation.key || data.operation?.requestHash!==operation.requestHash
        || data.operation?.contentHash!==data.report?.content_hash) throw new Error("The committed operation does not match this save.");
      await checkReportIdentity(owner);assertEvidence();
      const saved=data.report;
      sessionStorage.removeItem(scope);
      if(sessionStorage.getItem(scope)!==null){evidenceChanged=true;throw new Error(REPORT_STORAGE_RECOVERY);}
      setPendingReport(null);setReportDirty(false);
      setReportDraft({title:saved.title,content:saved.content,reportId:saved.id,expectedContentHash:saved.content_hash});
      await Promise.all([reportsQuery.refetch(),progressReports.refetch()]);
    } catch(error) {if(generation===reportGeneration.current){
      if(evidenceChanged){recoveryPersistence.current=null;setReportRecoveryBlocked(true);}
      setReportError(error instanceof Error?error.message:"Reconcile the uncertain Task Report save.");
    }} finally {if(reportMutation.current===owner)setReportSaving(false);releaseReportMutation(owner);}
  };
  const editReportWork = (field: "title" | "content", value: string) => {
    if(reportMutation.current || reportRecoveryBlocked || !canMaintainReport) return;
    const draft={...reportLiveWork.current.draft,[field]:value};
    reportLiveWork.current={draft,dirty:true,pending:pendingReport};
    setReportDirty(true);setReportDraft(draft);
  };
  const handOverProgressReport = async () => {
    if(reportMutation.current) return;
    if(reportRecoveryBlocked || !canMaintainReport || canonicalMismatch || reportDirty || pendingReport || !reportDraft.reportId){setReportError("Only the current claimant with Task write access may hand over this Report.");return;}
    if(!checkCurrentReportDraft()) return;
    if(reportLiveWork.current.dirty || !sameReportDraft(reportLiveWork.current.draft,reportDraft)) return;
    const owner=reserveReportMutation(reportPrincipal!.id);if(!owner)return;
    setReportSaving(true); setReportError("");
    const generation=owner.generation;
    try {
      const scope=reportStorageKey!;
      const evidence=[scope,`${scope}:draft`,`${scope}:preserved`,`${scope}:restore`].map(key=>sessionStorage.getItem(key));
      const assertEvidence=()=>{
        assertReportMutation(owner);
        if([scope,`${scope}:draft`,`${scope}:preserved`,`${scope}:restore`].some((key,index)=>sessionStorage.getItem(key)!==evidence[index])
          || evidence[0]!==null || evidence[3]!==null || latestRequestedReportId.current && latestRequestedReportId.current!==reportDraft.reportId)
          throw new Error("Saved evidence changed before handover. All versions remain preserved; recheck before continuing.");
      };
      const currentDraft=evidence[1]===null ? null : validateStoredReportDraft(JSON.parse(evidence[1]));
      const currentPreserved=validatePreservedReportDrafts(evidence[2]);
      if(!currentDraft || currentDraft.dirty || !sameReportDraft(currentDraft.draft,reportDraft)
        || JSON.stringify(currentPreserved)!==JSON.stringify(preservedReportDrafts))
        throw new Error("Saved evidence changed before handover. Recheck before continuing.");
      assertEvidence();await checkReportIdentity(owner);assertEvidence();
      const response = await authenticatedFetch(`${API_BASE_URL}/tasks/${task.id}/finish`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reportId: reportDraft.reportId, handover: `Report filed: ${reportDraft.reportId}` }),
      });
      const data = await readEnvelope(response);assertEvidence();
      if (!response.ok) throw new Error(data.error || "The Task could not be handed over.");
      await checkReportIdentity(owner);assertEvidence();
      await refreshTask();
    } catch (error) { if(generation===reportGeneration.current)setReportError(error instanceof Error ? error.message : "The Task could not be handed over."); }
    finally { if(reportMutation.current===owner)setReportSaving(false);releaseReportMutation(owner); }
  };

  const reportsQuery = useQuery({
    queryKey: ['task-reports', task.id, reportPrincipal?.id],
    queryFn: async () => {
      const response = await authenticatedFetch(`${API_BASE_URL}/reports?taskId=${encodeURIComponent(task.id)}`);
      const data = await readEnvelope(response);
      if (!response.ok) throw new TaskDetailRequestError(response.status, data.error || data.message || 'Reports could not be loaded.');
      return (data.reports || []) as TaskReport[];
    },
  });
  const setEditor = (id: string | null) => { setActiveEditor(id); onEditingChange(Boolean(id)); };
  const textLocked = Boolean(task.textLock?.locked);
  const textLockReason = task.textLock?.reason || 'This Task is being worked on. Its text cannot be changed until the run ends or the Task is released.';
  const parsed = parseTaskDetailSections(task.description || '');
  const nativeReviewsQuery = useNativeReviews(task.id);
  const latestDecision = latestTaskReviewDecision(task.reviewHistory, nativeReviewsQuery.data);
  // Task 1f225c9f: review attempts and run retries are separate quantities; the
  // review-controls read is authoritative, the Task fields are the fallback.
  const reviewControls = useTaskReviewControls(task.id).data;

  const [subtaskDraft, setSubtaskDraft] = useState('');
  const [subtaskEditError, setSubtaskEditError] = useState('');
  const [savingSubtasks, setSavingSubtasks] = useState(false);
  const subtaskSavePending = useRef(false);
  // Add and rename ride the EXISTING generic-PATCH full-replacement contract
  // (the same one the create page uses); by-id PUT owns status only. §8
  // records this as the chartered route — no silent backend widening.
  const patchSubtasks = async (subtasks: Array<Record<string, unknown>>) => {
    if (subtaskSavePending.current) return false;
    subtaskSavePending.current = true;
    setSavingSubtasks(true);
    setSubtaskEditError('');
    try { await saveTask({ subtasks } as unknown as Partial<Task>); return true; }
    catch (cause) { setSubtaskEditError(cause instanceof Error ? cause.message : 'The Subtask change was rejected.'); return false; }
    finally { subtaskSavePending.current = false; setSavingSubtasks(false); }
  };
  const addSubtask = async () => {
    const title = subtaskDraft.trim();
    if (!title) return;
    const saved = await patchSubtasks([...(task.subtasks ?? []).map(subtask => ({ ...subtask })), { text: title, status: 'empty' }]);
    if (saved) setSubtaskDraft('');
  };
  const renameSubtask = (subtaskId: string, newText: string) => {
    void patchSubtasks((task.subtasks ?? []).map(subtask => subtask.id === subtaskId ? { ...subtask, text: newText } : { ...subtask }));
  };
  const transitionSubtask = async (subtaskId: string, nextStatus: SubtaskStatus, details?: SubtaskTransitionDetails) => {
    await transitionTaskSubtask(task, subtaskId, nextStatus, details);
    await refreshTask();
  };

  const sections: Record<string, ReactNode> = {
    description: <EditableSection id="description" heading="Description" value={task.description || ''} activeEditor={activeEditor} updatedElsewhere={updatedElsewhere} locked={textLocked} lockReason={textLockReason} onBegin={setEditor} onEnd={() => setEditor(null)} onSave={description => saveTask({ description })}>
      {task.description ? <MarkdownHtml className="task-detail-markdown" html={renderTaskMarkdown(parsed.overviewMarkdown || task.description)} /> : <EmptySection heading="No Description" description="This Task has no Description yet." />}
      {parsed.additionalSections.map(section => <div key={section.title} className="task-detail-additional-section"><h3>{section.title}</h3><MarkdownHtml className="task-detail-markdown" html={renderTaskMarkdown(section.markdown)} /></div>)}
    </EditableSection>,
    // Canonical structured fields (986be411 §7, candidate A5): these sections
    // render/edit the FIELDS; the description-embedded markdown lists remain
    // only as the read-only fallback for legacy tasks (never the write path).
    dod: <EditableSection id="dod" heading="Definition of done" value={listAsLines(task.definitionOfDone)} activeEditor={activeEditor} updatedElsewhere={updatedElsewhere} locked={textLocked} lockReason={textLockReason} onBegin={setEditor} onEnd={() => setEditor(null)} onSave={value => saveTask({ definitionOfDone: linesAsList(value) })}>
      {listFrom(task.definitionOfDone).length
        ? <ul className="task-detail-structured-list">{listFrom(task.definitionOfDone).map(item => <li key={item}>{item}</li>)}</ul>
        : parsed.definitionOfDone.length
          ? <><p className="task-detail-legacy-note" role="note">Read from the Description (legacy) — editing writes the structured field.</p><ul className="task-detail-structured-list">{parsed.definitionOfDone.map(item => <li key={item}>{item}</li>)}</ul></>
          : <EmptySection heading="No Definition of done" description="No Definition of done is stored." />}
    </EditableSection>,
    constraints: <EditableSection id="constraints" heading="Constraints" value={listAsLines(task.constraints)} activeEditor={activeEditor} updatedElsewhere={updatedElsewhere} locked={textLocked} lockReason={textLockReason} onBegin={setEditor} onEnd={() => setEditor(null)} onSave={value => saveTask({ constraints: linesAsList(value) })}>
      {listFrom(task.constraints).length
        ? <ul className="task-detail-structured-list">{listFrom(task.constraints).map(item => <li key={item}>{item}</li>)}</ul>
        : parsed.constraints.length
          ? <><p className="task-detail-legacy-note" role="note">Read from the Description (legacy) — editing writes the structured field.</p><ul className="task-detail-structured-list">{parsed.constraints.map(item => <li key={item}>{item}</li>)}</ul></>
          : <EmptySection heading="No Constraints" description="No Constraints are stored." />}
    </EditableSection>,
    notes: <EditableSection id="notes" heading="Notes" value={task.notes || ''} activeEditor={activeEditor} updatedElsewhere={updatedElsewhere} locked={textLocked} lockReason={textLockReason} onBegin={setEditor} onEnd={() => setEditor(null)} onSave={notes => saveTask({ notes })}><p className="task-detail-advisory" role="note">Use Notes for task-specific operational guidance. Put hard limits in Constraints. Advisory only — accountability comes from History.</p>{task.notes ? <MarkdownHtml className="task-detail-markdown" html={renderTaskMarkdown(task.notes)} /> : <EmptySection heading="No Notes" description="No advisory Notes are stored." />}</EditableSection>,
    // E1196.1: laid out like Notes and Description. Success criteria first, as
    // a readable list; then the review state grouped as one labelled block.
    'verifier-settings': <section className="task-detail-content-section task-detail-verifier-settings" aria-labelledby="task-detail-verifier-heading"><div className="task-detail-section-heading"><h2 id="task-detail-verifier-heading">Verifier settings</h2></div>
      {task.verificationNone === true ? <p className="task-detail-advisory" role="note">Verification: none. No Verifier reviews this Task; success criteria are kept for the record.</p> : null}
      <TaskSuccessCriteria
        task={task}
        defaultCriteria={reviewControls?.criteria ? { usingDefaultCriteria: reviewControls.criteria.usingDefaultCriteria, items: reviewControls.criteria.items } : undefined}
        onSaved={refreshTask}
      />
      <div className="task-detail-verifier-block">
        <h3 className="task-detail-verifier-subheading">Review state</h3>
        <dl className="task-detail-verifier-facts">
          <div><dt>Latest decision</dt><dd>{nativeReviewsQuery.isPending ? 'Checking native verification…' : nativeReviewsQuery.isError ? 'Unavailable; native verification could not be read' : latestDecision}</dd></div>
          <div><dt>Review attempts</dt><dd>{reviewControls ? reviewAttemptsText(reviewControls.review) : `${task.attemptCount ?? 0} / ${task.maxRetries ?? 3}`}</dd></div>
          <div><dt>Run retries</dt><dd>{reviewControls ? runRetriesText(reviewControls.runRetries) : `${task.runAttemptCount ?? 0} / ${task.maxRunRetries ?? 3}`}</dd></div>
          {reviewControls?.shepherdRecovery ? <div><dt>Shepherd recovery</dt><dd>{shepherdRecoveryText(reviewControls.shepherdRecovery)}</dd></div> : null}
        </dl>
        <TaskReviewControlsPanel taskId={task.id} onChanged={refreshTask} showCounts={false} />
        <VerifyDispatchPanel taskId={task.id} subtasks={task.subtasks?.map((st: any, idx: number) => ({ id: Number(st.id ?? idx + 1), index: idx, title: String(st.text ?? st.title ?? ''), status: String(st.status ?? 'empty') }))} onChanged={refreshTask} />
        <ReviewEvidenceBreakdown reviewHistory={task.reviewHistory} taskId={supersessionControlTaskId(task)} />
        <Link replace className="task-detail-inline-link" to={{ search: '?filter=handover', hash: '#task-detail-timeline' }} onClick={onViewReviewEvents}>View review events in Timeline</Link>
      </div></section>,
    subtasks: <section className="task-detail-content-section" aria-labelledby="task-detail-subtasks-heading"><h2 id="task-detail-subtasks-heading">Subtasks</h2>{task.subtasks?.length ? <SubtaskList subtasks={task.subtasks} ownerControl={task.ownerControl} onStatusChange={transitionSubtask} onEditText={textLocked ? undefined : renameSubtask} /> : <EmptySection description="This Task has no Subtasks." />}
      <form className="task-detail-inline-add" aria-busy={savingSubtasks} onSubmit={event => { event.preventDefault(); if (!textLocked) void addSubtask(); }}><label className="sr-only" htmlFor="task-detail-subtask-add">Add a subtask</label><input className="form-input" id="task-detail-subtask-add" placeholder={textLocked ? 'Subtask text locked while claimed' : 'Add a subtask'} value={subtaskDraft} disabled={savingSubtasks || textLocked} title={textLocked ? textLockReason : undefined} onChange={event => setSubtaskDraft(event.target.value)} /><Button type="submit" variant="secondary" size="compact" disabled={savingSubtasks || textLocked || !subtaskDraft.trim()}>{savingSubtasks ? 'Adding subtask…' : 'Add subtask'}</Button></form>
      <span className="sr-only" role="status">{savingSubtasks ? 'Saving subtask changes' : ''}</span>
      {subtaskEditError ? <p className="task-detail-inline-error" role="alert">{subtaskEditError}</p> : null}</section>,
    'agent-sessions': <TaskAgentSessionsPanel task={task} />,
    'reports-handovers': <section className="task-detail-content-section" aria-labelledby="task-detail-reports-heading"><h2 id="task-detail-reports-heading">Reports &amp; handovers</h2>{canMaintainReport && !reportRecoveryBlocked ? <form onSubmit={event => { event.preventDefault(); void saveProgressReport(); }}><p>Save your progress Report while assigned to this Task. Handing the Task over freezes editing.</p><label>Continue a progress Report<Select disabled={Boolean(pendingReport) || reportSaving || reportMutationBusy || canonicalMismatch} value={reportDraft.reportId} onChange={event => { if(reportMutation.current)return; if(reportDirty){setReportError('Report switch refused: keep your draft before switching.');return;} const search=new URLSearchParams(location.search); if(event.target.value)search.set('report',event.target.value);else search.delete('report');navigateReport({search:search.toString()},{replace:true}); const row = editableReports?.find(report => report.id === event.target.value); setReportDirty(false); setReportDraft(row ? { title: row.title, content: row.content, reportId: row.id, expectedContentHash: row.content_hash } : { title: '', content: '', reportId: '', expectedContentHash: '' }); }}><option value="">New Report</option>{editableReports?.map(report => <option key={report.id} value={report.id}>{report.title}</option>)}</Select></label><label>Report title<input disabled={Boolean(pendingReport) || reportSaving || reportMutationBusy || canonicalMismatch} value={reportDraft.title} onChange={event => editReportWork("title",event.target.value)} required /></label><label>Progress<textarea disabled={Boolean(pendingReport) || reportSaving || reportMutationBusy || canonicalMismatch} value={reportDraft.content} onChange={event => editReportWork("content",event.target.value)} required /></label><Button type="submit" disabled={reportSaving || reportMutationBusy || !reportStorageKey || canonicalMismatch}>{pendingReport?'Reconcile Task Report save':'Save Task Report'}</Button>{reportDraft.reportId ? <><Link to={`/reports/${reportDraft.reportId}`}>Open saved Report</Link><Button type="button" disabled={reportSaving || reportMutationBusy || reportDirty || Boolean(pendingReport) || canonicalMismatch} onClick={() => void handOverProgressReport()}>Hand over saved Report for review</Button></> : null}</form> : task.status === 'in-progress' ? <p>Only the current claimant with Task write access can maintain progress Reports.</p> : reportPathGuidance(task) ? <p role="status">{reportPathGuidance(task)}</p> : null}{reportRestore && reportRestore.swap.scope===`relayhall-task-report:${window.location.origin}:${reportRestore.principalId}:${task.id}` ? <section aria-label="Interrupted Report restoration">
      <ReadableReportVersion name="Version being restored" draft={validateStoredReportDraft(JSON.parse(reportRestore.swap.afterDraft)).draft} />
      {[...validatePreservedReportDrafts(reportRestore.swap.beforePreserved), ...(reportRestore.swap.beforeDraft ? [validateStoredReportDraft(JSON.parse(reportRestore.swap.beforeDraft))] : [])].map((item,index)=><ReadableReportVersion key={index} name={`Version kept before restoration ${index+1}`} draft={item.draft} />)}
      <p>All versions stay preserved until restoration finishes. No Report is sent automatically.</p>
      <Button variant="secondary" disabled={reportMutationBusy || choosingRecovery || !canChooseRecovery} onClick={()=>void finishReportRestore()}>Finish interrupted restoration</Button>
    </section> : null}
    {requestedReportId && (preservedReportDrafts.length>0 || reportRestore) ? <Button variant="secondary" disabled={reportMutationBusy || choosingRecovery} onClick={()=>{if(reportMutation.current)return;const search=new URLSearchParams(location.search);search.delete("report");setRestoreNotice("");navigateReport({pathname:location.pathname,search:search.toString(),hash:location.hash},{replace:true});}}>Open Task without Report selection</Button> : null}
    {task.status === "in-progress" && reportRecoveryBlocked ? <div role="alert"><p>{restoreNotice || reportError || REPORT_STORAGE_RECOVERY}</p>{reportRecoveryConflict?.taskId === task.id ? <div><p>Report recovery conflict: there are different versions of your work. When a choice is available, choose which to continue; other drafts are kept in this browser tab and can be restored after reload. Choosing does not send a save.</p>
          <ReadableReportVersion name="Work from this page" draft={reportRecoveryConflict.live?.draft} />
          <ReadableReportVersion name="Saved draft from this tab" draft={reportRecoveryConflict.saved.draft?.draft} />
          {reportRecoveryConflict.saved.pending ? <ReadableReportVersion name="Uncertain save awaiting a check" draft={pendingReportDraft(reportRecoveryConflict.saved.pending)} /> : null}
          {reportRecoveryConflict.live?.pending && (!reportRecoveryConflict.saved.pending || JSON.stringify(reportRecoveryConflict.live.pending)!==JSON.stringify(reportRecoveryConflict.saved.pending))
            ? <p>Two different uncertain saves need help from support. Neither save can safely be replaced here. Keep this page open; do not start another save.</p>
            : reportRecoveryConflict.saved.pending
              ? <Button type="button" disabled={reportMutationBusy || choosingRecovery || !canChooseRecovery} onClick={()=>void chooseRecoveryVersion("pending")}>Continue uncertain save; keep other drafts</Button>
              : <><Button type="button" disabled={reportMutationBusy || choosingRecovery || !canChooseRecovery} onClick={()=>void chooseRecoveryVersion("memory")}>Continue work from this page; keep saved draft</Button><Button type="button" disabled={reportMutationBusy || choosingRecovery || !canChooseRecovery || !reportRecoveryConflict.saved.draft} onClick={()=>void chooseRecoveryVersion("saved")}>Continue saved draft; keep page work</Button></>}
          <Button type="button" disabled={copyingRecovery} onClick={()=>void copyRecoveryEvidence()}>Copy both versions for support</Button>
          <details><summary>Technical evidence for support</summary><label>In-memory Report recovery evidence<textarea readOnly value={reportRecoveryConflict.memory} /></label><label>Repaired Report storage evidence<textarea readOnly value={reportRecoveryConflict.repaired} /></label></details></div> : null}<Button type="button" disabled={reportMutationBusy} onClick={() => { if(reportMutation.current)return; explicitReportRecovery.current = true; setIdentityRefresh(value => value + 1); }}>Recheck preserved Report storage</Button></div> : task.status === 'in-progress' && (restoreNotice || reportError) ? <p role="alert">{restoreNotice || reportError}</p> : null}{canMaintainReport && !reportRecoveryBlocked && preservedReportDrafts.length ? <section aria-label="Preserved Report drafts"><p>Other versions are kept only in this browser tab, for this sign-in and Task. Closing the tab ends this recovery copy. Restore a version to continue it; the current draft will be preserved in its place.</p>{preservedReportDrafts.map((version,index)=><div key={index}><ReadableReportVersion name={`Preserved version ${index+1}`} draft={version.draft}/><Button type="button" disabled={reportMutationBusy || choosingRecovery || reportSaving || Boolean(pendingReport)} onClick={()=>void chooseRecoveryVersion(index)}>Restore preserved version {index+1}</Button></div>)}</section> : null}{/* E1200: one Reports section — progress Reports, linked evidence, pinned and superseded, each labelled. */}<TaskReportsUnified
        taskId={task.id}
        access={task.reportLinkAccess}
        reports={reportsQuery.data ?? []}
        loading={reportsQuery.isLoading}
        error={reportsQuery.error ? (reportsQuery.error instanceof Error ? reportsQuery.error.message : 'Reports could not be loaded.') : null}
        onRetry={() => void reportsQuery.refetch()}
        renderDetails={report => <>{report.summary ? <BoardTextQuote>{report.summary}</BoardTextQuote> : null}{report.handover ? <dl>{Object.entries(report.handover).map(([label, value]) => <div key={label}><dt>{label.replace(/_/g, ' ')}</dt><dd><HandoverBoardText value={value} /></dd></div>)}</dl> : null}</>}
        empty={<EmptySection heading="No Reports or handovers" description="No Reports or handovers are linked to this Task." />}
      /></section>,
  };
  return <>{taskDetailSectionsFor('content').map(descriptor => <div key={descriptor.id}>{descriptor.render(task, { sections })}</div>)}</>;
}

function TimelineRegion({ task }: { task: Task }) {
  const { directory } = usePrincipalDirectory();
  // E387(1): the implementation-session and native-verification panels share
  // one disclosure under the Timeline title. It is closed by default in every
  // status, Review included, so the events lead the panel; "Request native
  // verification" stays one click away inside it and every query still runs.
  const sections: Record<string, ReactNode> = { 'timeline-rail': <><details className="task-timeline-runs"><summary>Sessions and verification</summary><NativeExecutionPanel taskId={task.id}/><NativeReviewPanel taskId={task.id} verifierPrincipalId={task.verifierPrincipalId} status={task.status} /></details><TaskTimeline taskId={task.id} directory={directory} /></> };
  return <>{taskDetailSectionsFor('timeline').map(descriptor => <div key={descriptor.id}>{descriptor.render(task, { sections })}</div>)}</>;
}

// E387(3): the Timeline column can be dragged wider or narrower, or expanded
// to the full layout width. The width is a per-viewer convenience kept only in
// this browser; it is never sent to the server.
const TIMELINE_WIDTH_KEY = 'relayhall.taskDetail.timelineWidth';
const TIMELINE_MIN_WIDTH = 280;
const TIMELINE_DEFAULT_WIDTH = 384; // 24rem, the stylesheet default
const TIMELINE_READING_RESERVE = 320; // dragging never narrows Work below this
const TIMELINE_RAIL_FALLBACK = 280;
const TIMELINE_KEY_STEP = 16;

function readStoredTimelineWidth(): number | null {
  try {
    const raw = window.localStorage.getItem(TIMELINE_WIDTH_KEY);
    const value = raw === null ? Number.NaN : Number(raw);
    return Number.isFinite(value) && value >= TIMELINE_MIN_WIDTH && value <= 10000 ? Math.round(value) : null;
  } catch { return null; }
}

function storeTimelineWidth(width: number) {
  try { window.localStorage.setItem(TIMELINE_WIDTH_KEY, String(width)); } catch { /* browser storage is optional */ }
}

const NOTICE_TRIGGER_CLASS = {
  danger: 'task-detail-notices-trigger task-detail-notices-trigger--danger',
  warning: 'task-detail-notices-trigger task-detail-notices-trigger--warning',
  info: 'task-detail-notices-trigger task-detail-notices-trigger--info',
} as const;

const NOTICE_ITEM_CLASS = {
  danger: 'task-detail-notices-item task-detail-notices-item--danger',
  warning: 'task-detail-notices-item task-detail-notices-item--warning',
  info: 'task-detail-notices-item task-detail-notices-item--info',
} as const;

/**
 * Item A1: the Shepherd-override sentence lives in the header's notice popover
 * (one pill, no extra header height) instead of a paragraph under the header
 * controls. It is also announced once as a visually hidden status, so a screen
 * reader hears it without opening the popover.
 */
function shepherdOverrideNoticeText(
  task: Task,
  directory: ReturnType<typeof usePrincipalDirectory>['directory'],
  myId: string | null | undefined,
): string | null {
  if (!task.shepherdPrincipalId || task.status === 'completed' || task.status === 'archived') return null;
  if (myId && myId === task.shepherdPrincipalId) return null;
  const handle = directory?.get(task.shepherdPrincipalId)?.handle;
  return `Shepherded by ${handle || 'a Shepherd'} — changes you make are recorded as a Shepherd override on the timeline.`;
}

type HeaderNotice = { key: string; tone: 'info' | 'warning' | 'danger'; text: string };

/** The header's notices (the Shepherd override first) and the pill's tone and words. */
function useHeaderNotices(task: Task, baseNotices: HeaderNotice[]) {
  const { directory } = usePrincipalDirectory();
  const { me } = useMyPrincipal();
  const shepherdOverrideText = shepherdOverrideNoticeText(task, directory, me?.id);
  const notices: HeaderNotice[] = shepherdOverrideText
    ? [{ key: 'shepherd-override', tone: 'info', text: shepherdOverrideText }, ...baseNotices]
    : baseNotices;
  const hasDangerNotice = notices.some(notice => notice.tone === 'danger');
  const hasWarningNotice = notices.some(notice => notice.tone === 'warning');
  const tone: 'danger' | 'warning' | 'info' = hasDangerNotice ? 'danger' : hasWarningNotice ? 'warning' : 'info';
  const label = hasDangerNotice
    ? (notices.length === 1 ? '1 error' : `${notices.length} notices`)
    : (notices.length === 1 ? '1 notice' : `${notices.length} notices`);
  return { notices, tone, label, shepherdOverrideText };
}

type HeaderNotices = ReturnType<typeof useHeaderNotices>;

/**
 * E1418 step 11: folded, the pill shows its icon and the count ("2"); its name
 * stays "2 notices". It never moves into the menu: a warning stays visible.
 */
function TaskHeaderNotices({ headerNotices, folded, viewportPopover }: { headerNotices: HeaderNotices; folded: boolean; viewportPopover: boolean }) {
  const { notices, tone, label, shepherdOverrideText } = headerNotices;
  const [noticesOpen, setNoticesOpen] = useState(false);
  const noticesRef = useRef<HTMLDivElement>(null);
  const noticesPopoverRef = useRef<HTMLDivElement>(null);
  const viewportStyle = useViewportPopover(viewportPopover, noticesOpen, noticesRef, noticesPopoverRef, 'end');
  useEffect(() => {
    if (!noticesOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (noticesRef.current && !noticesRef.current.contains(event.target as Node)) {
        setNoticesOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, [noticesOpen]);

  if (notices.length === 0) return null;

  return (
    <>
      <div
        className="task-detail-notices"
        ref={noticesRef}
        onKeyDown={event => {
          if (event.key === 'Escape' && noticesOpen) {
            event.stopPropagation();
            setNoticesOpen(false);
          }
        }}
      >
        <Button
          variant="secondary"
          size="compact"
          className={`${NOTICE_TRIGGER_CLASS[tone]}${folded ? ' task-header-btn--icon-only' : ''}`}
          icon={tone === 'info' ? <Info size={16} aria-hidden="true" /> : <AlertTriangle size={16} aria-hidden="true" />}
          ariaLabel={label}
          ariaExpanded={noticesOpen}
          ariaControls="task-detail-notices-popover"
          title={notices.map(notice => notice.text).join(' • ')}
          labelTip={folded}
          onClick={() => setNoticesOpen(value => !value)}
        >
          {label}
        </Button>
        {noticesOpen ? (
          <div
            ref={noticesPopoverRef}
            id="task-detail-notices-popover"
            className={`task-detail-notices-popover${viewportPopover ? ' task-header-popover--viewport' : ''}`}
            role="region"
            aria-label="Task notices"
            style={viewportPopover ? viewportStyle : undefined}
          >
            <ul className="task-detail-notices-list">
              {notices.map(notice => (
                <li key={notice.key} className={NOTICE_ITEM_CLASS[notice.tone]}>
                  {notice.text}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>
      {shepherdOverrideText ? <p className="sr-only" role="status" data-testid="task-shepherd-override-notice">{shepherdOverrideText}</p> : null}
    </>
  );
}

interface TaskDetailHeaderControlsProps {
  task: Task;
  baseNotices: HeaderNotice[];
  armDecision?: { allowed: boolean; reason?: string | null };
  claimDecision?: { allowed: boolean; reason?: string | null };
  armReasonText: string | null;
  claimReasonText: string | null;
  stalledText: string | null;
  mutationError: string | null;
  operationFeedback: string | null;
  updatePending: boolean;
  claimPending: boolean;
  claimError: unknown;
  rearmPending: boolean;
  rearmError: unknown;
  escalatePending: boolean;
  escalateError: unknown;
  unarchivePending: boolean;
  actionsOpen: boolean;
  setActionsOpen: React.Dispatch<React.SetStateAction<boolean>>;
  onStatusChange: (status: TaskStatus) => void;
  onPriorityChange: (priority: TaskPriority) => void;
  onToggleArm: () => void;
  onRearm: () => void;
  onToggleReturnForm: () => void;
  onEscalate: () => void;
  onClaim: () => void;
  onUnarchive: () => void;
  onArchive: () => void;
  onDelete: () => void;
  onGoToTimeline: () => void;
}

/** What the row's measure decided (E1418): the fold level and the two menu-only actions. */
interface HeaderFoldState {
  level: number;
  /** The controls the plan folded over, in the order of their steps (absent and undisplayed controls are not here). */
  keys: FoldKey[];
  last: string | null;
  gap: number;
  /** Copy Task ID is a menu item whenever the heading's button is not displayed. */
  copyIdInMenu: boolean;
  /** Below 1280 px the Timeline toggle is a menu item where the row does not display it. */
  timelineInMenu: boolean;
  scroll: boolean;
  /** Option A (V-172): below 768 px Arm/Park and Claim Task may fold into the menu as the last steps. */
  phone: boolean;
}

const INITIAL_FOLD: HeaderFoldState = { level: 0, keys: [], last: null, gap: 8, copyIdInMenu: false, timelineInMenu: false, scroll: false, phone: false };

/** The live control of each fold key in the row (never a ruler copy). */
const LIVE_FOLD_SELECTORS: Record<Exclude<FoldKey, 'labels'>, string> = {
  context: '.element-context-trigger',
  accessMap: 'a.open-in-access-map-link',
  share: 'button[aria-label="Share"]',
  copyLink: 'button[aria-label="Copy link"]',
  timeline: 'button.task-detail-timeline-toggle',
  rearm: 'button[aria-label="Re-arm"]',
  markStuck: 'button[aria-label="Mark Stuck"]',
  returnFeedback: 'button[aria-label="Return with feedback"]',
  arm: 'button[aria-label="Arm"], button[aria-label="Park"]',
  claim: 'button[aria-label="Claim Task"]',
  notices: '.task-detail-notices',
  chip: '.task-header-activity',
};

const boxWidth = (el: Element | null | undefined) => (el ? el.getBoundingClientRect().width : 0);

/**
 * The hidden ruler (E1418, design section 1; Verifier condition C3): every
 * present control in its full and its icon form, drawn with the row's own
 * classes so the widths are the row's widths. It is aria-hidden, inert and
 * invisible; it carries no id, no test id and nothing focusable (buttons are
 * disabled, the link has no href), and its words are CSS-generated from
 * data-ruler-text, so they are not text in the document either.
 */
function TaskHeaderFoldRuler({ present, work, notices, armLabel, armIcon, contextLabel }: {
  present: ReadonlySet<FoldKey>;
  work: TaskWork['work'];
  notices: HeaderNotices;
  armLabel: string;
  armIcon: ReactNode;
  contextLabel: string;
}) {
  // The kit's own Button, disabled, in a measuring box (the box is the flex item, so its width is the button's).
  const ruled = (key: FoldKey, form: 'full' | 'icon', label: string, icon: ReactNode) => (
    <span key={key} className="task-header-fold-ruler-item" data-fold-key={key} data-fold-form={form}>
      <Button variant="secondary" size="compact" disabled className={form === 'icon' ? 'task-header-btn--icon-only' : undefined} icon={icon}>
        <span data-ruler-text={label} />
      </Button>
    </span>
  );
  const row = (form: 'full' | 'icon') => (
    <div key={form} className="task-header-fold-ruler-row">
      {present.has('chip') ? (
        <button type="button" disabled tabIndex={-1}
          className={`task-header-activity-trigger task-activity task-header-activity-trigger--${work.tone}${form === 'icon' ? ' task-header-activity-trigger--dot' : ''}`}
          data-fold-key="chip" data-fold-form={form}>
          {work.tone === 'attention'
            ? <AlertTriangle size={16} aria-hidden="true" className="task-header-activity-icon" />
            : <span className={`task-header-activity-dot task-header-activity-dot--${work.tone}`} />}
          <span className="task-header-activity-label" data-ruler-text={work.label} />
        </button>
      ) : null}
      {ruled('arm', form, armLabel, armIcon)}
      {present.has('rearm') ? ruled('rearm', form, 'Re-arm', <RotateCcw size={16} aria-hidden="true" />) : null}
      {present.has('returnFeedback') ? ruled('returnFeedback', form, 'Return with feedback', <Undo2 size={16} aria-hidden="true" />) : null}
      {present.has('markStuck') ? ruled('markStuck', form, 'Mark Stuck', <AlertOctagon size={16} aria-hidden="true" />) : null}
      {ruled('claim', form, 'Claim Task', <UserCheck size={16} aria-hidden="true" />)}
      {present.has('notices') ? (
        <span className="task-header-fold-ruler-item" data-fold-key="notices" data-fold-form={form}>
          <Button variant="secondary" size="compact" disabled
            className={`${NOTICE_TRIGGER_CLASS[notices.tone]}${form === 'icon' ? ' task-header-btn--icon-only' : ''}`}
            icon={notices.tone === 'info' ? <Info size={16} aria-hidden="true" /> : <AlertTriangle size={16} aria-hidden="true" />}>
            <span data-ruler-text={notices.label} />
          </Button>
        </span>
      ) : null}
      <button type="button" disabled tabIndex={-1}
        className={`task-detail-timeline-toggle${form === 'icon' ? ' task-header-btn--icon-only' : ''}`}
        data-fold-key="timeline" data-fold-form={form}>
        <PanelRight size={20} aria-hidden="true" />
        <span className="btn-text" data-ruler-text="Timeline" />
      </button>
      {ruled('copyLink', form, 'Copy link', <Copy size={16} aria-hidden="true" />)}
      {ruled('share', form, 'Share', <Share2 size={16} aria-hidden="true" />)}
      {present.has('accessMap') ? (
        <a className={`btn btn-secondary btn-compact open-in-access-map-link${form === 'icon' ? ' task-header-btn--icon-only' : ''}`}
          data-fold-key="accessMap" data-fold-form={form}>
          <GitFork size={16} aria-hidden="true" />
          <span data-ruler-text="Open in Access map" />
        </a>
      ) : null}
      {ruled('context', form, contextLabel, <FileText size={16} aria-hidden="true" />)}
    </div>
  );
  return (
    <div className="task-header-fold-ruler" aria-hidden="true" {...{ inert: '' }}>
      {row('full')}
      {row('icon')}
      <div className="task-header-fold-ruler-row">
        <span className="task-detail-labeled-control-prefix" data-fold-key="status-prefix" data-fold-form="full" data-ruler-text="Status" />
        <span className="task-detail-labeled-control-prefix" data-fold-key="priority-prefix" data-fold-form="full" data-ruler-text="Priority" />
      </div>
    </div>
  );
}

function TaskDetailHeaderControls({
  task,
  baseNotices,
  armDecision,
  claimDecision,
  armReasonText,
  claimReasonText,
  stalledText,
  mutationError,
  operationFeedback,
  updatePending,
  claimPending,
  claimError,
  rearmPending,
  rearmError,
  escalatePending,
  escalateError,
  unarchivePending,
  actionsOpen,
  setActionsOpen,
  onStatusChange,
  onPriorityChange,
  onToggleArm,
  onRearm,
  onToggleReturnForm,
  onEscalate,
  onClaim,
  onUnarchive,
  onArchive,
  onDelete,
  onGoToTimeline,
}: TaskDetailHeaderControlsProps) {
  const controlsRef = useRef<HTMLDivElement | null>(null);
  const [controlsEl, setControlsEl] = useState<HTMLDivElement | null>(null);
  const setControlsNode = useCallback((node: HTMLDivElement | null) => {
    controlsRef.current = node;
    setControlsEl(node);
  }, []);
  const actionsWrapRef = useRef<HTMLDivElement>(null);
  const moreBtnRef = useRef<HTMLButtonElement>(null);
  const actionsMenuRef = useRef<HTMLDivElement>(null);
  const [shareMenuOpen, setShareMenuOpen] = useState(false);
  const [fold, setFold] = useState<HeaderFoldState>(INITIAL_FOLD);
  const actionsMenuStyle = useViewportPopover(fold.scroll, actionsOpen, actionsWrapRef, actionsMenuRef, 'end');
  const { open: contextOpen, toggle: toggleContext } = usePreviewDisclosure();
  const canOpenAccessMap = useAccessMapLinkAllowed();
  const taskWork = useTaskWork(task);
  const effectiveNotices = taskWork.work.kind === 'working' && task.possiblyStalledReason !== 'lease_expired'
    ? baseNotices.filter((n) => n.key !== 'stalled')
    : baseNotices;
  const headerNotices = useHeaderNotices(task, effectiveNotices);

  const labelTipsBubble = useLabelTips(controlsEl);

  useEffect(() => {
    if (!actionsOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (actionsWrapRef.current && !actionsWrapRef.current.contains(event.target as Node)) {
        setActionsOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, [actionsOpen, setActionsOpen]);

  const armLabel = task.autoStart ? 'Park' : 'Arm';
  const armIcon = task.autoStart ? <PauseCircle size={16} aria-hidden="true" /> : <Zap size={16} aria-hidden="true" />;
  const contextLabel = contextOpen ? 'Hide context' : 'View context';
  const showRearm = task.status === 'todo' && !(task.assigneePrincipalId ?? task.ownerPrincipalId) && (task.runAttemptCount ?? 0) < (task.maxRunRetries ?? 3) && (!task.autoStart || Boolean(task.possiblyStalledAt));
  const isReview = task.status === 'review';

  // The controls present right now; an absent control takes no fold step.
  const presentKeys: FoldKey[] = ['context', 'share', 'copyLink', 'timeline', 'arm', 'claim', 'labels'];
  if (canOpenAccessMap) presentKeys.push('accessMap');
  if (showRearm) presentKeys.push('rearm');
  if (isReview) presentKeys.push('markStuck', 'returnFeedback');
  if (headerNotices.notices.length > 0) presentKeys.push('notices');
  if (taskWork.work.kind !== 'hidden') presentKeys.push('chip');
  const present = new Set(presentKeys);
  // What the ruler draws: a change re-measures before paint.
  const contentSignature = JSON.stringify([presentKeys.slice().sort(), task.status, task.priority, armLabel, contextLabel,
    taskWork.work.label, taskWork.work.tone, headerNotices.label, headerNotices.tone, headerNotices.notices.length]);

  const measureFold = useCallback(() => {
    const row = controlsRef.current;
    const ruler = row?.querySelector<HTMLElement>('.task-header-fold-ruler');
    if (!row || !ruler) return;
    const inRuler = (el: Element) => ruler.contains(el);
    const live = (selector: string) => Array.from(row.querySelectorAll(selector)).find(el => !inRuler(el)) ?? null;
    const ruled = (key: string, form: 'full' | 'icon') => boxWidth(ruler.querySelector(`[data-fold-key="${key}"][data-fold-form="${form}"]`));
    const style = getComputedStyle(row);
    const rowGap = parseFloat(style.columnGap) || 0;
    const utilities = live('.task-detail-header-cluster--utilities');
    const gap = utilities ? parseFloat(getComputedStyle(utilities).columnGap) || 0 : rowGap;
    const available = row.clientWidth - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0);

    // The row's content as it is drawn now: its flow children (a cluster, or
    // its children where the cluster is display: contents) and the row gaps.
    const flow: Element[] = [];
    const walk = (parent: Element) => {
      for (const child of Array.from(parent.children)) {
        const childStyle = getComputedStyle(child);
        if (childStyle.display === 'contents') { walk(child); continue; }
        if (childStyle.display === 'none' || childStyle.position === 'absolute' || childStyle.position === 'fixed') continue;
        flow.push(child);
      }
    };
    walk(row);
    // The pinned cluster's inset exists only in the scroll mode: it is not content.
    const scrollOnly = row.classList.contains('task-detail-page-header-controls--scroll') && utilities
      ? parseFloat(getComputedStyle(utilities).paddingInlineStart) || 0 : 0;
    const content = flow.reduce((sum, el) => sum + boxWidth(el), 0) + rowGap * Math.max(0, flow.length - 1) - scrollOnly;

    // Each present control's width in each form, from the ruler; the labels'
    // from the live row and the ruler's prefix copies.
    const items: FoldItem[] = [];
    let liveControls = 0;
    let liveInMenu = 0;
    const currentForms = formsAtLevel(fold.keys.map(key => ({ key, full: 0, icon: 0 })), fold.level, fold.phone);
    for (const key of present) {
      if (key === 'labels') {
        const labels = Array.from(row.querySelectorAll('label.task-detail-labeled-control')).filter(el => !inRuler(el));
        const liveWidth = labels.reduce((sum, el) => sum + boxWidth(el), 0);
        const prefixes = labels.reduce((sum, el, index) => sum + ruled(index === 0 ? 'status-prefix' : 'priority-prefix', 'full')
          + (parseFloat(getComputedStyle(el).columnGap) || 0), 0);
        const bare = currentForms.get('labels') === 'icon';
        items.push({ key, full: bare ? liveWidth + prefixes : liveWidth, icon: bare ? liveWidth : liveWidth - prefixes });
        liveControls += liveWidth;
        continue;
      }
      const full = ruled(key, 'full');
      const icon = ruled(key, 'icon');
      const liveEl = live(LIVE_FOLD_SELECTORS[key]);
      if (currentForms.get(key) === 'menu') liveInMenu += 1;
      else liveControls += boxWidth(liveEl);
      // A control the stylesheet does not display at this width (the Timeline
      // toggle outside 768-1279 px) takes no room and no step.
      if (full === 0 && icon === 0) continue;
      items.push({ key, full, icon });
    }
    // The frame: everything that never folds (gaps, separators, the menu
    // button), with a gap for every control as if none were in the menu.
    const frame = content - liveControls + gap * liveInMenu;
    items.push({ key: 'frame', full: frame, icon: frame });

    const phone = typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 767px)').matches;
    const level = planHeaderFold(available, items, gap, phone);
    // In scroll mode the utilities (Notices, the menu) stay pinned at the row's
    // end; a control scrolled into view by focus stops clear of them.
    row.style.setProperty('--task-header-pinned-width', `${Math.ceil(boxWidth(utilities))}px`);
    const heading = row.closest('.task-detail-page-header')?.querySelector('button.task-detail-id');
    const copyIdInMenu = !heading || getComputedStyle(heading).display === 'none';
    const timelineHidden = ruled('timeline', 'full') === 0 && ruled('timeline', 'icon') === 0;
    const timelineInMenu = timelineHidden && typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 1279px)').matches;
    const next: HeaderFoldState = {
      level,
      keys: items.filter(item => item.key !== 'frame').map(item => item.key as FoldKey),
      last: lastAppliedStep(items, level, phone),
      gap,
      copyIdInMenu,
      timelineInMenu,
      scroll: rowWidthAtLevel(items, level, gap, phone) > available + 0.5,
      phone,
    };
    setFold(previous => (previous.level === next.level && previous.keys.join() === next.keys.join() && previous.last === next.last && previous.gap === next.gap
      && previous.copyIdInMenu === next.copyIdInMenu && previous.timelineInMenu === next.timelineInMenu && previous.scroll === next.scroll && previous.phone === next.phone
      ? previous : next));
    // present is rebuilt every render; contentSignature names what it holds.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [contentSignature, fold.level, fold.keys, fold.phone]);

  // Measure before paint whenever the content changes: no frame shows two rows.
  useLayoutEffect(() => { measureFold(); }, [measureFold]);

  // Re-plan on the row's width; re-measure when fonts load or the theme changes.
  useEffect(() => {
    if (!controlsEl) return undefined;
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(() => measureFold());
      observer.observe(controlsEl);
    }
    window.addEventListener('resize', measureFold);
    let themeObserver: MutationObserver | null = null;
    if (typeof MutationObserver !== 'undefined') {
      themeObserver = new MutationObserver(() => measureFold());
      themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'class', 'style'] });
    }
    let live = true;
    void document.fonts?.ready?.then(() => { if (live) measureFold(); });
    return () => {
      live = false;
      observer?.disconnect();
      themeObserver?.disconnect();
      window.removeEventListener('resize', measureFold);
    };
  }, [controlsEl, measureFold]);

  const forms = formsAtLevel(fold.keys.map(key => ({ key, full: 0, icon: 0 })), fold.level, fold.phone);
  const formOf = (key: FoldKey): FoldForm => forms.get(key) ?? 'full';
  const iconOnly = (key: FoldKey) => formOf(key) === 'icon';
  const inMenu = (key: FoldKey) => formOf(key) === 'menu';
  const iconClass = (key: FoldKey) => (iconOnly(key) ? 'task-header-btn--icon-only' : undefined);
  const timelineMenu = inMenu('timeline') || fold.timelineInMenu;
  const hasFoldedItems = fold.copyIdInMenu || timelineMenu || [...MENU_FOLD_KEYS, 'arm' as const, 'claim' as const].some(key => key !== 'timeline' && present.has(key) && inMenu(key));
  const labelClass = `task-detail-labeled-control${iconOnly('labels') ? ' task-detail-labeled-control--bare' : ''}`;

  return (
    <>
      <div
        ref={setControlsNode}
        className={`task-detail-page-header-controls${fold.scroll ? ' task-detail-page-header-controls--scroll' : ''}`}
        data-header-fold={String(fold.level)}
        data-header-fold-last={fold.last ?? undefined}
        data-header-fold-gap={String(fold.gap)}
      >
        {labelTipsBubble}
        <div className="task-detail-header-cluster">
          <label className={labelClass}><span className="task-detail-labeled-control-prefix">Status</span><StatusSelect value={task.status as TaskStatus} disabled={updatePending} onChange={onStatusChange} /></label>
          <label className={labelClass}><span className="task-detail-labeled-control-prefix">Priority</span><PrioritySelect value={task.priority as TaskPriority} disabled={updatePending} onChange={onPriorityChange} /></label>
          <TaskDetailActivity taskWork={taskWork} dotOnly={iconOnly('chip')} viewportPopover={fold.scroll} />
        </div>
        <div className="task-detail-header-cluster">
          {!inMenu('arm') ? (
          <Button
            variant="secondary"
            size="compact"
            className={iconClass('arm')}
            icon={armIcon}
            ariaLabel={armLabel}
            title={armLabel}
            labelTip={iconOnly('arm')}
            disabled={updatePending || !armDecision?.allowed}
            ariaDescribedBy={armDecision?.allowed ? undefined : 'task-arm-authority'}
            onClick={onToggleArm}
          >
            {armLabel}
          </Button>
          ) : null}
          {showRearm && !inMenu('rearm') ? (
            <Button
              variant="secondary"
              size="compact"
              className={iconClass('rearm')}
              icon={<RotateCcw size={16} aria-hidden="true" />}
              ariaLabel="Re-arm"
              title="Re-arm"
              labelTip={iconOnly('rearm')}
              disabled={rearmPending}
              onClick={onRearm}
            >
              Re-arm
            </Button>
          ) : null}
          {isReview && !inMenu('returnFeedback') ? (
            <Button
              variant="secondary"
              size="compact"
              className={iconClass('returnFeedback')}
              icon={<Undo2 size={16} aria-hidden="true" />}
              ariaLabel="Return with feedback"
              title="Return with feedback"
              labelTip={iconOnly('returnFeedback')}
              disabled={updatePending}
              dataTestId="task-verifier-return-btn"
              onClick={onToggleReturnForm}
            >
              Return with feedback
            </Button>
          ) : null}
          {isReview && !inMenu('markStuck') ? (
            <Button
              variant="secondary"
              size="compact"
              className={iconClass('markStuck')}
              icon={<AlertOctagon size={16} aria-hidden="true" />}
              ariaLabel="Mark Stuck"
              title="Mark Stuck"
              labelTip={iconOnly('markStuck')}
              disabled={escalatePending}
              onClick={onEscalate}
            >
              Mark Stuck
            </Button>
          ) : null}
          {!inMenu('claim') ? (
          <Button
            variant="secondary"
            size="compact"
            className={iconClass('claim')}
            icon={<UserCheck size={16} aria-hidden="true" />}
            ariaLabel="Claim Task"
            title="Claim Task"
            labelTip={iconOnly('claim')}
            disabled={claimPending || !claimDecision?.allowed}
            ariaDescribedBy={claimDecision?.allowed ? undefined : 'task-claim-authority'}
            onClick={onClaim}
          >
            Claim Task
          </Button>
          ) : null}
        </div>
        <div className="task-detail-header-cluster task-detail-header-cluster--utilities">
          <TaskHeaderNotices headerNotices={headerNotices} folded={iconOnly('notices')} viewportPopover={fold.scroll} />
          {!timelineMenu ? (
            <button
              type="button"
              className={`task-detail-timeline-toggle${iconOnly('timeline') ? ' task-header-btn--icon-only' : ''}`}
              aria-label="Go to Timeline"
              title="Go to Timeline"
              aria-controls="task-detail-timeline"
              data-label-tip={iconOnly('timeline') ? '' : undefined}
              onClick={onGoToTimeline}
            >
              <PanelRight size={20} aria-hidden="true" />
              <span className="btn-text">Timeline</span>
            </button>
          ) : null}
          {!inMenu('copyLink') ? (
            <Button
              variant="secondary"
              size="compact"
              className={iconClass('copyLink')}
              ariaLabel="Copy link"
              title="Copy link"
              labelTip={iconOnly('copyLink')}
              icon={<Copy size={16} aria-hidden="true" />}
              onClick={() => void navigator.clipboard?.writeText(window.location.href)}
            >
              Copy link
            </Button>
          ) : null}
          <ShareButton
            objectType="task"
            objectId={task.id}
            objectTitle={task.title}
            size="compact"
            iconOnly={iconOnly('share')}
            hideTrigger={inMenu('share')}
            open={inMenu('share') ? shareMenuOpen : undefined}
            onOpenChange={inMenu('share') ? setShareMenuOpen : undefined}
            returnFocusRef={inMenu('share') ? moreBtnRef : undefined}
          />
          {!inMenu('accessMap') ? (
            <OpenInAccessMapLink nodeId={`task:${task.id}`} size="compact" iconOnly={iconOnly('accessMap')} />
          ) : null}
          {!inMenu('context') ? (
            <ContextPreviewTrigger size="compact" iconOnly={iconOnly('context')} />
          ) : null}
          <div
            ref={actionsWrapRef}
            className="task-detail-actions"
            onKeyDown={event => {
              if (event.key === 'Escape' && actionsOpen) {
                event.stopPropagation();
                setActionsOpen(false);
                moreBtnRef.current?.focus();
              }
            }}
          >
            <IconButton
              ref={moreBtnRef}
              size="compact"
              ariaLabel="More Task actions"
              ariaExpanded={actionsOpen}
              ariaHaspopup="menu"
              icon={<MoreHorizontal size={20} aria-hidden="true" />}
              onClick={() => setActionsOpen(value => !value)}
            />
            {actionsOpen ? (
              <div
                ref={actionsMenuRef}
                className={`task-detail-actions-menu${fold.scroll ? ' task-header-popover--viewport' : ''}`}
                role="menu"
                style={fold.scroll ? actionsMenuStyle : undefined}
              >
                {fold.copyIdInMenu ? (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      void navigator.clipboard?.writeText(task.id);
                      setActionsOpen(false);
                    }}
                  >
                    Copy Task ID ({task.id.slice(0, 8)})
                  </button>
                ) : null}
                {inMenu('context') ? (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={event => {
                      setActionsOpen(false);
                      toggleContext(event);
                    }}
                  >
                    {contextLabel}
                  </button>
                ) : null}
                {inMenu('accessMap') && canOpenAccessMap ? (
                  <Link
                    role="menuitem"
                    className="task-detail-actions-link"
                    to={`/access-map?node=${encodeURIComponent(`task:${task.id}`)}`}
                    onClick={() => setActionsOpen(false)}
                  >
                    Open in Access map
                  </Link>
                ) : null}
                {inMenu('share') ? (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setActionsOpen(false);
                      setShareMenuOpen(true);
                    }}
                  >
                    Share
                  </button>
                ) : null}
                {inMenu('copyLink') ? (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      void navigator.clipboard?.writeText(window.location.href);
                      setActionsOpen(false);
                    }}
                  >
                    Copy link
                  </button>
                ) : null}
                {timelineMenu ? (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      onGoToTimeline();
                      setActionsOpen(false);
                    }}
                  >
                    Go to Timeline
                  </button>
                ) : null}
                {showRearm && inMenu('rearm') ? (
                  <button type="button" role="menuitem" disabled={rearmPending} onClick={() => { onRearm(); setActionsOpen(false); }}>Re-arm</button>
                ) : null}
                {isReview && inMenu('markStuck') ? (
                  <button type="button" role="menuitem" disabled={escalatePending} onClick={() => { setActionsOpen(false); onEscalate(); }}>Mark Stuck</button>
                ) : null}
                {isReview && inMenu('returnFeedback') ? (
                  <button type="button" role="menuitem" disabled={updatePending} onClick={() => { setActionsOpen(false); onToggleReturnForm(); }}>Return with feedback</button>
                ) : null}
                {inMenu('arm') ? (
                  <button type="button" role="menuitem" disabled={updatePending || !armDecision?.allowed}
                    aria-describedby={armDecision?.allowed ? undefined : 'task-arm-authority'}
                    onClick={() => { setActionsOpen(false); onToggleArm(); }}>{armLabel}</button>
                ) : null}
                {inMenu('claim') ? (
                  <button type="button" role="menuitem" disabled={claimPending || !claimDecision?.allowed}
                    aria-describedby={claimDecision?.allowed ? undefined : 'task-claim-authority'}
                    onClick={() => { setActionsOpen(false); onClaim(); }}>Claim Task</button>
                ) : null}
                {hasFoldedItems ? <hr className="task-detail-actions-divider" /> : null}
                {task.status === 'archived'
                  ? <button type="button" role="menuitem" disabled={unarchivePending} onClick={() => { onUnarchive(); setActionsOpen(false); }}>Unarchive</button>
                  : <button type="button" role="menuitem" onClick={() => { onArchive(); setActionsOpen(false); }}>Archive</button>}
                <button type="button" role="menuitem" className="task-detail-danger" onClick={() => { onDelete(); setActionsOpen(false); }}>Delete</button>
              </div>
            ) : null}
          </div>
        </div>
        <TaskHeaderFoldRuler present={present} work={taskWork.work} notices={headerNotices} armLabel={armLabel} armIcon={armIcon} contextLabel={contextLabel} />
      </div>
      {armReasonText || claimReasonText || claimError instanceof Error || stalledText || mutationError || rearmError instanceof Error || escalateError instanceof Error || operationFeedback ? (
        <div className="task-detail-header-captions">
          {armReasonText ? <span id="task-arm-authority" role="status" className="task-detail-header-caption">{armReasonText}</span> : null}
          {claimReasonText ? <span id="task-claim-authority" role="status" className="task-detail-header-caption">{claimReasonText}</span> : null}
          {claimError instanceof Error ? <span role="alert" className="task-detail-header-caption">{claimError.message}</span> : null}
          {stalledText ? <p className="task-detail-header-caption" role="status">{stalledText}</p> : null}
          {mutationError ? <p className="task-detail-header-caption" role="alert">{mutationError}</p> : null}
          {rearmError instanceof Error ? <p className="task-detail-header-caption" role="alert">{rearmError.message}</p> : null}
          {escalateError instanceof Error ? <p className="task-detail-header-caption" role="alert">{escalateError.message}</p> : null}
          {operationFeedback ? <p className="task-detail-header-caption" role="status">{operationFeedback}</p> : null}
        </div>
      ) : null}
    </>
  );
}

export function TaskDetailPage() {
  const { taskId = '' } = useParams<{ taskId: string }>();
  const location = useLocation();
  // Resolve against this routed Task, including the router basename. Raw hash
  // links otherwise inherit the document base and return to the Dashboard.
  const route = useHref({ pathname: location.pathname, search: location.search });
  // The board-origin handoff carries the originating board URL so the return
  // control restores view + filters (986be411 s3; review f4ec788c B2).
  const boardReturnPath = getTaskBoardOriginBoardUrl(taskId) || '/tasks';
  const { config } = useRelayHallConfig();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const toast = useOptionalToast();
  const { subscribe } = useWebSocket();
  const titleRef = useRef<HTMLHeadingElement>(null);
  const timelinePanelRef = useRef<HTMLElement>(null);
  const layoutRef = useRef<HTMLDivElement>(null);
  const railRef = useRef<HTMLElement>(null);
  const timelineDragRef = useRef<{ startX: number; startWidth: number; pointerId: number } | null>(null);
  const [timelineWidth, setTimelineWidth] = useState<number | null>(() => readStoredTimelineWidth());
  const [expandedPanel, setExpandedPanel] = useState<'details' | 'work' | 'timeline' | null>(null);
  const [, setLayoutMeasure] = useState(0);
  const guardedHistoryIndexRef = useRef<number | null>(null);
  const restoringHistoryRef = useRef(false);
  const [actionsOpen, setActionsOpen] = useState(false);
  const [contentEditorOpen, setContentEditorOpen] = useState(false);
  const [railEditorOpen, setRailEditorOpen] = useState(false);
  const [titleEditing, setTitleEditing] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');
  const [updatedElsewhere, setUpdatedElsewhere] = useState(false);
  const [operationFeedback, setOperationFeedback] = useState(() => [
    dueAtAmbiguityNote(location.state?.dueAtResolution),
    location.state?.createdParkedForAdjustment === true ? CREATED_PARKED_TEXT : '',
  ].filter(Boolean).join(' '));
  const [returnFormOpen, setReturnFormOpen] = useState(false);
  const [returnTargetStatus, setReturnTargetStatus] = useState<'todo' | 'in-progress'>('todo');
  const [returnFeedbackDraft, setReturnFeedbackDraft] = useState('');
  const [completeBlockedOpen, setCompleteBlockedOpen] = useState(false);
  const [resolvingSubtaskId, setResolvingSubtaskId] = useState<string | null>(null);
  const [subtaskBlockerError, setSubtaskBlockerError] = useState('');
  const editorOpen = contentEditorOpen || railEditorOpen || titleEditing;
  const validTaskId = FULL_UUID_PATTERN.test(taskId);
  const taskQuery = useQuery({
    queryKey: ['task-detail', taskId],
    queryFn: () => fetchTaskDetail(taskId),
    enabled: validTaskId,
    retry: (failureCount, error) => !isTaskReadRefusal(error) && failureCount < 3,
  });
  // A background refetch keeps its previous data in React Query. Current read
  // authority must take precedence over that cached content and activity.
  const taskReadRefused = isTaskReadRefusal(taskQuery.error);

  const claimMutation = useMutation({
    mutationFn: async () => {
      const epoch = taskQuery.data?.lifecycleAccess?.claim.expectedAssignmentEpoch;
      const response = await authenticatedFetch(`${API_BASE_URL}/tasks/${encodeURIComponent(taskId)}/claim`, {
        method: 'POST', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(epoch ? {expectedAssignmentEpoch: epoch} : {}),
      });
      const data = await readEnvelope(response);
      if (!response.ok || !data.success) throw new TaskDetailRequestError(response.status, data.error || 'Claim was refused. Read the current assignment and try again.');
      return data as { task: Task; claim?: { outcome?: string } };
    },
    // Card 3fc32dd1: a claim is announced either way. A 200 says which way the
    // caller is the Assignee; a refusal says why, beside the inline alert.
    onSuccess: ({ task: claimed, claim }) => {
      queryClient.setQueryData<Task>(['task-detail', taskId], current => ({ ...current, ...claimed } as Task));
      if (claim?.outcome === 'already_assignee') toast?.showInfo(ALREADY_ASSIGNEE_NOTICE);
      else toast?.showSuccess(claimed?.status === 'in-progress' ? CLAIMED_NOTICE : CLAIMED_NOTICE + CLAIMED_NEXT_STEP);
    },
    onError: error => toast?.showError(`Claim refused: ${error instanceof Error ? error.message : 'read the current assignment and try again.'}`),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['task-detail', taskId] });
      void queryClient.invalidateQueries({ queryKey: ['task-timeline', taskId] });
    },
  });
  const updateMutation = useMutation({
    mutationFn: (updates: TaskWritePayload) => patchTaskDetail(taskId, updates),
    onMutate: async updates => {
      await queryClient.cancelQueries({ queryKey: ['task-detail', taskId] });
      const previous = queryClient.getQueryData<Task>(['task-detail', taskId]);
      // `dueAt` is excluded from the optimistic merge: the write form is a
      // wall clock plus a zone, and only the server can turn that into the
      // instant every reader below renders. Showing a guess would be this
      // interface deciding a timezone again.
      const { dueAt: _pendingDueAt, ...optimistic } = updates;
      if (previous) queryClient.setQueryData(['task-detail', taskId], { ...previous, ...optimistic });
      return { previous };
    },
    onError: (_error, _updates, context) => { if (context?.previous) queryClient.setQueryData(['task-detail', taskId], context.previous); },
    onSuccess: result => {
      queryClient.setQueryData<Task>(['task-detail', taskId], current => ({ ...current, ...result.task } as Task));
      setOperationFeedback(result.warning || dueAtAmbiguityNote(result.dueAtResolution));
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['task-detail', taskId] });
      void queryClient.invalidateQueries({ queryKey: ['task-content-consent', taskId] });
      void queryClient.invalidateQueries({ queryKey: ['task-timeline', taskId] });
    },
  });
  // Unarchive-to-prior-state (986be411 §4, E5): the server derives the
  // archived-from state; the inline status line announces where it went.
  const unarchiveMutation = useMutation({
    mutationFn: async () => {
      const response = await authenticatedFetch(`${API_BASE_URL}/tasks/${encodeURIComponent(taskId)}/unarchive`, { method: 'POST' });
      const data = await readEnvelope(response);
      if (!response.ok || data.success === false) throw new TaskDetailRequestError(response.status, data.error || data.message || 'The Task could not be unarchived.');
      return data as { task: Task; restoredTo: TaskStatus; derivedFrom: string };
    },
    onSuccess: result => {
      queryClient.setQueryData<Task>(['task-detail', taskId], current => ({ ...current, ...result.task } as Task));
      setOperationFeedback(`Unarchived to ${TASK_STATUS_OPTIONS.find(status => status.value === result.restoredTo)?.label ?? result.restoredTo}`);
      void queryClient.invalidateQueries({ queryKey: ['task-timeline', taskId] });
    },
  });
  const deleteMutation = useMutation({
    mutationFn: async () => {
      const response = await authenticatedFetch(`${API_BASE_URL}/tasks/${encodeURIComponent(taskId)}`, { method: 'DELETE' });
      const data = await readEnvelope(response);
      if (!response.ok || data.success === false) {
        throw new TaskDetailRequestError(
          response.status,
          data.error || data.message || 'The Task could not be deleted.',
          typeof data.details?.field === 'string' ? data.details.field : (typeof data.field === 'string' ? data.field : undefined),
          typeof data.code === 'string' ? data.code : undefined,
        );
      }
    },
    onSuccess: () => navigate('/tasks', { replace: true }),
  });
  const rearmMutation = useMutation({
    mutationFn: async () => {
      const response = await authenticatedFetch(`${API_BASE_URL}/tasks/${encodeURIComponent(taskId)}/rearm`, { method: 'POST' });
      const data = await readEnvelope(response);
      if (!response.ok || data.success === false) throw new TaskDetailRequestError(response.status, data.error || data.message || 'The Task could not be re-armed.');
      return data.task as Task;
    },
    onSuccess: nextTask => {
      queryClient.setQueryData<Task>(['task-detail', taskId], current => ({ ...current, ...nextTask } as Task));
      setOperationFeedback('Task re-armed');
      void queryClient.invalidateQueries({ queryKey: ['task-detail', taskId] });
      void queryClient.invalidateQueries({ queryKey: ['task-timeline', taskId] });
    },
  });
  const escalateMutation = useMutation({
    mutationFn: async (reason: string) => {
      const response = await authenticatedFetch(`${API_BASE_URL}/tasks/reviewer/${encodeURIComponent(taskId)}/escalate`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reason }),
      });
      const data = await readEnvelope(response);
      if (!response.ok || data.success === false) throw new TaskDetailRequestError(response.status, data.error || data.message || 'The Task could not be escalated to Stuck.');
      return data;
    },
    onSuccess: () => {
      setOperationFeedback('Task escalated to Stuck');
      void queryClient.invalidateQueries({ queryKey: ['task-detail', taskId] });
      void queryClient.invalidateQueries({ queryKey: ['task-timeline', taskId] });
    },
  });

  useEffect(() => {
    if (taskReadRefused) {
      document.title = `Task details · ${config.displayName}`;
      return;
    }
    if (!taskQuery.data) return;
    document.title = `${taskQuery.data.title} · Task details · ${config.displayName}`;
    titleRef.current?.focus();
  }, [taskQuery.data?.id, taskReadRefused, config.displayName]);



  useEffect(() => {
    if (!editorOpen) setUpdatedElsewhere(false);
  }, [editorOpen]);

  // The resize clamp reads the rendered layout: re-measure once the Task has
  // rendered and whenever the window changes size.
  useEffect(() => {
    const measure = () => {
      setLayoutMeasure(value => value + 1);
      // Expand exists only from 1280px; below it the expanded state ends, so a
      // window widened again starts from the three columns.
      if (window.matchMedia?.('(max-width: 1279px)').matches) setExpandedPanel(null);
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [taskQuery.data?.id]);

  useEffect(() => subscribe('task.updated', (message: { task?: Task }) => {
    if (message.task?.id !== taskId) return;
    if (editorOpen) setUpdatedElsewhere(true);
    void queryClient.invalidateQueries({ queryKey: ['task-detail', taskId] });
    void queryClient.invalidateQueries({ queryKey: ['task-content-consent', taskId] });
    void queryClient.invalidateQueries({ queryKey: ['task-timeline', taskId] });
  }), [subscribe, taskId, editorOpen, queryClient]);

  useEffect(() => {
    if (!editorOpen || taskReadRefused) return;
    guardedHistoryIndexRef.current = typeof window.history.state?.idx === 'number' ? window.history.state.idx : null;
    const beforeUnload = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    const guardLinks = (event: MouseEvent) => {
      const link = (event.target as Element | null)?.closest('a[href]');
      if (!link || !window.confirm('Discard unsaved changes?')) { if (link) event.preventDefault(); }
    };
    const guardHistoryTraversal = (event: PopStateEvent) => {
      if (restoringHistoryRef.current) {
        restoringHistoryRef.current = false;
        event.stopImmediatePropagation();
        return;
      }
      if (window.confirm('Discard unsaved changes?')) return;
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
  }, [editorOpen, taskReadRefused]);

  // E1295: Details, Work, and Timeline expand inline below the Task header
  // via one shared state and keyboard-restore contract.
  const workRef = useRef<HTMLDivElement>(null);
  const detailsHeaderRef = useRef<HTMLDivElement>(null);
  const workHeaderRef = useRef<HTMLDivElement>(null);
  const timelineHeaderRef = useRef<HTMLDivElement>(null);
  const detailsExpandRef = useRef<HTMLButtonElement>(null);
  const workExpandRef = useRef<HTMLButtonElement>(null);
  const timelineExpandRef = useRef<HTMLButtonElement>(null);
  const restoreExpanded = useCallback(() => setExpandedPanel(null), []);
  const toggleExpanded = useCallback((panel: 'details' | 'work' | 'timeline') => {
    setExpandedPanel(current => (current === panel ? null : panel));
  }, []);
  const panelsMounted = taskQuery.data ? `${taskId}:${expandedPanel ?? 'split'}` : null;
  const detailsSection = useCurrentSection(railRef, '.task-detail-rail-group > h3', detailsHeaderRef, panelsMounted);
  const workSection = useCurrentSection(workRef, '.task-detail-content-section h2', workHeaderRef, panelsMounted);
  const timelineSection = useCurrentSection(timelinePanelRef, '.task-timeline-day h3', timelineHeaderRef, panelsMounted);

  if (!validTaskId) return <Navigate to={`/tasks?focus=${encodeURIComponent(taskId)}`} replace />;
  if (taskQuery.isLoading) return <div className="task-detail-skeleton" role="status" aria-label="Loading Task details"><span className="sr-only">Loading Task details…</span><div aria-hidden="true" /><div aria-hidden="true" /><div aria-hidden="true" /></div>;
  if (taskReadRefused || !taskQuery.data) return <TaskDetailState error={taskQuery.error} onRetry={() => void taskQuery.refetch()} />;

  const task = taskQuery.data;
  const textLocked = Boolean(task.textLock?.locked);
  const textLockReason = task.textLock?.reason || 'This Task is being worked on. Its text cannot be changed until the run ends or the Task is released.';
  const armDecision = task.autoStart ? task.lifecycleAccess?.park : task.lifecycleAccess?.arm;
  const claimDecision = task.lifecycleAccess?.claim;
  const unarchiveError = unarchiveMutation.error instanceof Error ? unarchiveMutation.error.message : null;
  // Card 7d38a6e0. A refusal the server attributed to `dueAt` is shown on the
  // deadline control, as an alert the input points at, and NOT also in the
  // page banner: one refusal, announced once, where it happened.
  const dueRefusal = updateMutation.error instanceof TaskDetailRequestError && updateMutation.error.field === 'dueAt'
    ? updateMutation.error.message
    : null;
  const deleteRestricted =
    deleteMutation.error instanceof TaskDetailRequestError &&
    deleteMutation.error.code === 'TASK_DELETE_RESTRICTED' &&
    task.status !== 'archived';
  const mutationError = unarchiveError ?? (dueRefusal ? null : updateMutation.error instanceof Error
    ? updateMutation.error.message
    : (!deleteRestricted && deleteMutation.error instanceof Error ? deleteMutation.error.message : null));
  const saveTask = async (updates: Partial<Task>) => { await updateMutation.mutateAsync(updates); };
  const incompleteSubtasks = (task.subtasks ?? []).filter(subtask => {
    const status = subtaskStatusOf(subtask);
    return status !== 'completed' && status !== 'skipped';
  });
  // E1500: announce status updates and refusals via toast immediately, and on an
  // open-subtasks completion refusal offer direct Complete / Skip actions inline.
  const handleStatusChange = async (nextStatus: TaskStatus) => {
    setSubtaskBlockerError('');
    try {
      const result = await updateMutation.mutateAsync({ status: nextStatus });
      const resolvedStatus = result.task.status ?? nextStatus;
      const statusLabel = TASK_STATUS_OPTIONS.find(option => option.value === resolvedStatus)?.label ?? resolvedStatus;
      toast?.showSuccess(`Status saved: ${statusLabel}`);
      setCompleteBlockedOpen(false);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Status update was refused.';
      toast?.showError(`Status refused: ${message}`);
      if (nextStatus === 'completed' && (incompleteSubtasks.length > 0 || /subtask/i.test(message))) {
        setCompleteBlockedOpen(true);
      }
    }
  };
  const resolveSubtaskFromHeader = async (subtaskId: string, nextStatus: 'completed' | 'skipped') => {
    if (resolvingSubtaskId) return;
    setResolvingSubtaskId(subtaskId);
    setSubtaskBlockerError('');
    try {
      await transitionTaskSubtask(task, subtaskId, nextStatus);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['task-detail', taskId] }),
        queryClient.invalidateQueries({ queryKey: ['task-timeline', taskId] }),
      ]);
      toast?.showSuccess(nextStatus === 'completed' ? 'Subtask marked Completed' : 'Subtask skipped');
    } catch (error) {
      const message = error instanceof Error ? error.message : 'The subtask lifecycle transition was rejected.';
      setSubtaskBlockerError(message);
      toast?.showError(`Subtask refused: ${message}`);
    } finally {
      setResolvingSubtaskId(null);
    }
  };
  const layoutWidth = layoutRef.current?.getBoundingClientRect().width || window.innerWidth;
  const railWidth = railRef.current?.getBoundingClientRect().width || TIMELINE_RAIL_FALLBACK;
  // The default width is always reachable, even where the reserve would cap
  // the drag below it (a 1280px window beside the app sidebar).
  const timelineMaxWidth = Math.max(TIMELINE_DEFAULT_WIDTH, Math.round(layoutWidth - railWidth - TIMELINE_READING_RESERVE));
  const clampTimelineWidth = (value: number) => Math.min(timelineMaxWidth, Math.max(TIMELINE_MIN_WIDTH, Math.round(value)));
  const currentTimelineWidth = clampTimelineWidth(timelineWidth ?? TIMELINE_DEFAULT_WIDTH);
  const resizeTimeline = (value: number, remember: boolean) => {
    const next = clampTimelineWidth(value);
    setTimelineWidth(next);
    if (remember) storeTimelineWidth(next);
  };
  const pageStyle = timelineWidth === null ? undefined : { '--task-detail-timeline-width': `${currentTimelineWidth}px` } as CSSProperties;
  const armReasonText = !armDecision?.allowed ? (ARM_ACCESS_REASONS[armDecision?.reason ?? ''] ?? UNKNOWN_ARM_ACCESS) : null;
  const claimReasonText = !claimDecision?.allowed ? (CLAIM_ACCESS_REASONS[claimDecision?.reason ?? ''] ?? UNKNOWN_CLAIM_ACCESS) : null;
  const stalledText = task.possiblyStalledAt
    ? `Possibly stalled (${task.possiblyStalledReason === 'lease_expired' ? 'lease expired' : 'activity stale'})`
    : null;
  const baseNotices: Array<{ key: string; tone: 'info' | 'warning' | 'danger'; text: string }> = [];
  if (armReasonText) baseNotices.push({ key: 'arm', tone: 'warning', text: armReasonText });
  if (claimReasonText) baseNotices.push({ key: 'claim', tone: 'warning', text: claimReasonText });
  if (stalledText) baseNotices.push({ key: 'stalled', tone: 'warning', text: stalledText });
  if (operationFeedback) baseNotices.push({ key: 'feedback', tone: 'warning', text: operationFeedback });
  if (claimMutation.error instanceof Error) baseNotices.push({ key: 'claim-err', tone: 'danger', text: claimMutation.error.message });
  if (mutationError) baseNotices.push({ key: 'mut-err', tone: 'danger', text: mutationError });
  if (rearmMutation.error instanceof Error) baseNotices.push({ key: 'rearm-err', tone: 'danger', text: rearmMutation.error.message });
  if (escalateMutation.error instanceof Error) baseNotices.push({ key: 'esc-err', tone: 'danger', text: escalateMutation.error.message });

  return (
    <ContextPreview kind="task" elementId={task.id} elementName={task.title}>
    <div className={`task-detail-page task-detail-page--view${expandedPanel ? ` task-detail-page--${expandedPanel}-expanded` : ''}`} style={pageStyle}>
      <a className="task-detail-skip" href={`${route}#task-detail-work`}>Skip to Task work</a>
      <header className="task-detail-page-header" aria-label="Task identity and actions">
        <Link className="task-detail-back" to={boardReturnPath}><ChevronLeft size={16} aria-hidden="true" /> Tasks</Link>
        <div className="task-detail-heading">{titleEditing ? <><h1 className="sr-only">{task.title}</h1><div className="task-detail-title-editor">
          <label htmlFor="task-detail-title-input" className="sr-only">Title</label>
          <input id="task-detail-title-input" value={titleDraft} onChange={event => setTitleDraft(event.target.value)} />
          <Button variant="secondary" disabled={!titleDraft.trim() || updateMutation.isPending} onClick={() => void updateMutation.mutateAsync({ title: titleDraft.trim() }).then(() => setTitleEditing(false))}>Save title</Button>
          <Button variant="secondary" disabled={updateMutation.isPending} onClick={() => setTitleEditing(false)}>Cancel title edit</Button>
        </div></> : <EditableFrame label="title" disabled={textLocked} disabledReason={textLockReason} onEdit={() => { setTitleDraft(task.title); setTitleEditing(true); }}><h1 ref={titleRef} tabIndex={-1} title={task.title}>{task.title}</h1></EditableFrame>}
          <Button variant="secondary" size="compact" className="task-detail-id" onClick={() => void navigator.clipboard?.writeText(task.id)}>{task.id.slice(0, 8)} <Copy size={16} aria-hidden="true" /><span className="sr-only">Copy Task ID</span></Button>
        </div>
        <TaskDetailHeaderControls
          task={task}
          baseNotices={baseNotices}
          armDecision={armDecision}
          claimDecision={claimDecision}
          armReasonText={armReasonText}
          claimReasonText={claimReasonText}
          stalledText={stalledText}
          mutationError={mutationError}
          operationFeedback={operationFeedback}
          updatePending={updateMutation.isPending}
          claimPending={claimMutation.isPending}
          claimError={claimMutation.error}
          rearmPending={rearmMutation.isPending}
          rearmError={rearmMutation.error}
          escalatePending={escalateMutation.isPending}
          escalateError={escalateMutation.error}
          unarchivePending={unarchiveMutation.isPending}
          actionsOpen={actionsOpen}
          setActionsOpen={setActionsOpen}
          onStatusChange={status => { void handleStatusChange(status); }}
          onPriorityChange={priority => updateMutation.mutate({ priority })}
          onToggleArm={() => updateMutation.mutate({ autoStart: !task.autoStart })}
          onRearm={() => rearmMutation.mutate()}
          onToggleReturnForm={() => setReturnFormOpen(open => !open)}
          onEscalate={() => {
            const reason = window.prompt('Reason for escalating this Task to Stuck:')?.trim();
            if (reason) escalateMutation.mutate(reason);
          }}
          onClaim={() => claimMutation.mutate()}
          onUnarchive={() => unarchiveMutation.mutate()}
          onArchive={() => {
            if (window.confirm(`Archive “${task.title}”? The Task leaves the active board but remains in Archived.`)) {
              updateMutation.mutate({ status: 'archived' });
            }
          }}
          onDelete={() => {
            if (window.confirm(`Delete “${task.title}” permanently? This removes the Task and cannot be undone.`)) {
              deleteMutation.mutate();
            }
          }}
          onGoToTimeline={() => {
            timelinePanelRef.current?.focus();
            timelinePanelRef.current?.scrollIntoView({ block: 'nearest' });
          }}
        />
        {textLocked ? <p className="task-detail-text-lock-banner" role="status" data-testid="task-text-lock-banner"><Lock size={16} aria-hidden="true" /><span>{textLockReason}</span></p> : null}
        {task.status === 'review' && returnFormOpen ? (
          <form
            className="task-detail-verifier-return-form"
            data-testid="task-verifier-return-form"
            onSubmit={async event => {
              event.preventDefault();
              const trimmed = returnFeedbackDraft.trim();
              if (trimmed.length < RETURN_FEEDBACK_MIN_LENGTH) return;
              await updateMutation.mutateAsync({ status: returnTargetStatus, feedback: trimmed });
              setReturnFeedbackDraft('');
              setReturnFormOpen(false);
            }}
          >
            <label>
              Return status
              <Select value={returnTargetStatus} onChange={event => setReturnTargetStatus(event.target.value as 'todo' | 'in-progress')}>
                <option value="todo">To Do</option>
                <option value="in-progress">In Progress</option>
              </Select>
            </label>
            <label>
              Feedback for worker
              <textarea
                rows={3}
                value={returnFeedbackDraft}
                onChange={event => setReturnFeedbackDraft(event.target.value)}
                placeholder="Explain what needs fixing before the Task is accepted"
                aria-describedby="task-verifier-return-feedback-hint"
                required
              />
            </label>
            <p id="task-verifier-return-feedback-hint" className="task-detail-verifier-return-hint">
              {returnFeedbackDraft.trim().length >= RETURN_FEEDBACK_MIN_LENGTH
                ? 'Feedback is ready to send.'
                : `Requesting changes needs feedback of at least ${RETURN_FEEDBACK_MIN_LENGTH} characters (${returnFeedbackDraft.trim().length} so far).`}
            </p>
            <div className="task-detail-verifier-return-actions">
              <Button type="button" variant="secondary" size="compact" onClick={() => setReturnFormOpen(false)}>Cancel</Button>
              <Button type="submit" size="compact" disabled={updateMutation.isPending || returnFeedbackDraft.trim().length < RETURN_FEEDBACK_MIN_LENGTH}>Return Task</Button>
            </div>
          </form>
        ) : null}
        {completeBlockedOpen && task.status !== 'completed' ? (
          <div className="task-detail-subtask-blocker" role="alert" data-testid="task-subtask-blocker">
            <div className="task-detail-subtask-blocker-head">
              <strong>
                {incompleteSubtasks.length > 0
                  ? 'Finish or skip open subtasks before marking this Task Completed:'
                  : 'All subtasks are resolved. You can now mark this Task Completed.'}
              </strong>
              <div className="task-detail-subtask-blocker-footer">
                {incompleteSubtasks.length === 0 ? (
                  <Button size="compact" disabled={updateMutation.isPending} onClick={() => { void handleStatusChange('completed'); }}>
                    Complete Task
                  </Button>
                ) : null}
                <Button variant="secondary" size="compact" onClick={() => setCompleteBlockedOpen(false)}>
                  Dismiss
                </Button>
              </div>
            </div>
            {incompleteSubtasks.length > 0 ? (
              <ul className="task-detail-subtask-blocker-list">
                {incompleteSubtasks.map(subtask => (
                  <li key={subtask.id || subtask.text}>
                    <span>{subtask.text}</span>
                    {subtask.id ? (
                      <div className="task-detail-subtask-blocker-item-actions">
                        <Button
                          size="compact"
                          disabled={resolvingSubtaskId !== null || updateMutation.isPending}
                          onClick={() => { void resolveSubtaskFromHeader(subtask.id!, 'completed'); }}
                        >
                          Complete
                        </Button>
                        <Button
                          variant="secondary"
                          size="compact"
                          disabled={resolvingSubtaskId !== null || updateMutation.isPending}
                          onClick={() => { void resolveSubtaskFromHeader(subtask.id!, 'skipped'); }}
                        >
                          Skip
                        </Button>
                      </div>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : null}
            {subtaskBlockerError ? <p className="task-detail-subtask-blocker-error">{subtaskBlockerError}</p> : null}
          </div>
        ) : null}
      </header>
      <TaskContentHoldSection taskId={task.id} contentHold={task.contentHold} onFeedback={setOperationFeedback} />
      {deleteRestricted && deleteMutation.error instanceof Error ? (
        <div className="task-detail-delete-notice" role="alert">
          <span>{deleteMutation.error.message}</span>
          <div className="task-detail-delete-notice-actions">
            <Button
              variant="secondary"
              size="compact"
              disabled={updateMutation.isPending}
              onClick={() => updateMutation.mutate({ status: 'archived' }, { onSuccess: () => { deleteMutation.reset(); setOperationFeedback('Task archived'); } })}
            >
              Archive Task
            </Button>
            <Button variant="secondary" size="compact" onClick={() => deleteMutation.reset()}>
              Dismiss
            </Button>
          </div>
        </div>
      ) : null}
      <ContextPreviewPanel />
      <TaskRegionNavigation route={route} />
      <div ref={layoutRef} className="task-detail-layout">
        <aside ref={railRef} id="task-detail-panel-details" tabIndex={0} role="complementary" className="task-detail-left-rail" aria-labelledby="task-detail-details-heading" onKeyDown={event => handleColumnExpandEscape(event, expandedPanel === 'details', restoreExpanded, detailsExpandRef)}><TaskDetailColumnHeader headingId="task-detail-details-heading" heading="Details" current={detailsSection} expanded={expandedPanel === 'details'} onToggle={() => toggleExpanded('details')} headerRef={detailsHeaderRef} controlsId="task-detail-panel-details" buttonRef={detailsExpandRef} /><LeftRail task={task} update={(updates, onSuccess) => updateMutation.mutate(updates, { onSuccess })} onEditingChange={setRailEditorOpen} dueRefusal={dueRefusal} onDueEdited={() => { if (updateMutation.error) updateMutation.reset(); }} /></aside>
        <div ref={workRef} id="task-detail-work" tabIndex={0} role="region" className="task-detail-work" aria-labelledby="task-detail-work-heading" onKeyDown={event => handleColumnExpandEscape(event, expandedPanel === 'work', restoreExpanded, workExpandRef)}><div id="task-detail-panel-work"><TaskDetailColumnHeader headingId="task-detail-work-heading" heading="Work" headingHidden current={workSection} expanded={expandedPanel === 'work'} onToggle={() => toggleExpanded('work')} headerRef={workHeaderRef} controlsId="task-detail-work" buttonRef={workExpandRef} /><ContentRegion task={task} updatedElsewhere={updatedElsewhere} onEditingChange={setContentEditorOpen} saveTask={saveTask} refreshTask={async () => { await Promise.all([queryClient.invalidateQueries({ queryKey: ['task-detail', taskId] }), queryClient.invalidateQueries({ queryKey: ['task-timeline', taskId] })]); }} onViewReviewEvents={() => { timelinePanelRef.current?.focus(); timelinePanelRef.current?.scrollIntoView({ block: 'nearest' }); }} /></div></div>
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize Timeline"
          aria-controls="task-detail-timeline"
          aria-valuenow={currentTimelineWidth}
          aria-valuemin={TIMELINE_MIN_WIDTH}
          aria-valuemax={timelineMaxWidth}
          tabIndex={0}
          className="task-detail-timeline-resizer"
          onKeyDown={event => {
            const next = event.key === 'ArrowLeft' ? currentTimelineWidth + TIMELINE_KEY_STEP
              : event.key === 'ArrowRight' ? currentTimelineWidth - TIMELINE_KEY_STEP
                : event.key === 'Home' ? TIMELINE_MIN_WIDTH
                  : event.key === 'End' ? timelineMaxWidth : null;
            if (next === null) return;
            event.preventDefault();
            resizeTimeline(next, true);
          }}
          onPointerDown={event => {
            if (event.button !== 0) return;
            event.preventDefault();
            timelineDragRef.current = { startX: event.clientX, startWidth: currentTimelineWidth, pointerId: event.pointerId };
            event.currentTarget.setPointerCapture?.(event.pointerId);
          }}
          onPointerMove={event => {
            const drag = timelineDragRef.current;
            if (drag) resizeTimeline(drag.startWidth + (drag.startX - event.clientX), false);
          }}
          onPointerUp={event => {
            const drag = timelineDragRef.current;
            if (!drag) return;
            timelineDragRef.current = null;
            event.currentTarget.releasePointerCapture?.(drag.pointerId);
            resizeTimeline(drag.startWidth + (drag.startX - event.clientX), true);
          }}
          onPointerCancel={() => {
            if (!timelineDragRef.current) return;
            timelineDragRef.current = null;
            storeTimelineWidth(currentTimelineWidth);
          }}
        />
        <aside ref={timelinePanelRef} id="task-detail-timeline" tabIndex={0} className="task-detail-timeline" aria-labelledby="task-detail-timeline-heading" onKeyDown={event => handleColumnExpandEscape(event, expandedPanel === 'timeline', restoreExpanded, timelineExpandRef)}><div id="task-detail-panel-timeline"><TaskDetailColumnHeader headingId="task-detail-timeline-heading" heading="Timeline" current={timelineSection} expanded={expandedPanel === 'timeline'} onToggle={() => toggleExpanded('timeline')} headerRef={timelineHeaderRef} controlsId="task-detail-timeline" buttonRef={timelineExpandRef} headerClassName="task-detail-timeline-title" buttonClassName="task-detail-timeline-expand" /><TimelineRegion task={task} /></div></aside>
      </div>
    </div>
    </ContextPreview>
  );
}
