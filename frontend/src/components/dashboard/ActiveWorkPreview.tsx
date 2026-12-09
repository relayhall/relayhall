import { authenticatedFetch } from '../../utils/auth';
import { formatDateTime } from '../../utils/dateFormat';
import React, { useState, useEffect, useId, useMemo } from 'react';
import { Link } from 'react-router-dom';
import { CheckCircle2, ChevronRight, Circle, Clock, RefreshCw, RotateCw } from 'lucide-react';
import { Task, Subtask } from '../../types/task';
import './ActiveWorkPreview.css';
import { isIntentionalAbort } from '../../utils/fetchAbort';
import { createVisibilityAwareInterval } from '../../utils/visibilityPolling';
import { Button } from '../Button';
import { useMyPrincipal } from '../../hooks/usePrincipals';
import { agentWriteAge, useTaskAgentWrites, type TaskAgentWrite } from '../../hooks/useTaskAgentWrites';
import { TaskAgentWriteLine } from '../tasks/TaskAgentWriteLine';

/** Tasks listed before "Show N more" (E828): 31 in progress made the home page very long. */
export const ACTIVE_WORK_VISIBLE = 8;

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || '/api';

const timeAgo = (dateStr: string): string => {
  const updated = new Date(dateStr);
  const now = new Date();
  const diffMs = now.getTime() - updated.getTime();
  const diffMins = Math.floor(diffMs / 60000);
  const diffHours = Math.floor(diffMins / 60);
  const diffDays = Math.floor(diffHours / 24);

  if (diffDays > 0) return `${diffDays}d ago`;
  if (diffHours > 0) return `${diffHours}h ago`;
  if (diffMins > 0) return `${diffMins}m ago`;
  return 'Just now';
};

// This chip is TINTED (--bg-elevated), not filled like the board's priority
// square, so its ink comes from the text tier of each status hue rather than
// from the raw palette scale. The palette scale does not vary by Theme, which
// is why relay-light measured 2.76:1 here (walkthrough item R7).
const getPriorityColor = (priority: string): string => {
  switch (priority) {
    case 'urgent': return 'var(--text-error)';
    case 'high': return 'var(--text-warning)';
    case 'normal': return 'var(--text-info)';
    case 'low': return 'var(--text-tertiary)';
    default: return 'var(--text-info)';
  }
};

/** The divider between the Tasks an agent wrote to in the last nine minutes and the rest. */
export const AGENT_WRITE_DIVIDER = 'No agent write in the last 9 minutes';

/**
 * Freshest agent write first (contract v2). A Task whose newest write is
 * under nine minutes old leads, newest first; then the rest of what the read
 * answered (older writes newest first, then none recorded); then any Task the
 * read said nothing about, in the server's order. `dividerAt` is where the
 * nine-minute divider goes: before the first Task the read answered that is
 * not fresh, and nowhere when the read answered nothing.
 */
export function orderByAgentWrite(tasks: Task[], writes: Map<string, TaskAgentWrite>, now = performance.now()): { ordered: Task[]; dividerAt: number | null } {
  const rank = (write: TaskAgentWrite | undefined) => (!write ? 3 : write.state === 'active' ? 0 : write.state === 'stale' ? 1 : 2);
  const ordered = tasks.map((task, index) => ({ task, index, write: writes.get(task.id.toLowerCase()) }))
    .sort((a, b) => rank(a.write) - rank(b.write)
      || ((a.write ? agentWriteAge(a.write, now) : null) ?? 0) - ((b.write ? agentWriteAge(b.write, now) : null) ?? 0)
      || a.index - b.index);
  const answered = ordered.filter(row => row.write).length;
  const firstQuiet = ordered.findIndex(row => row.write && row.write.state !== 'active');
  return { ordered: ordered.map(row => row.task), dividerAt: answered > 0 && firstQuiet >= 0 ? firstQuiet : null };
}

const getSubtaskProgress = (subtasks: Subtask[]): { completed: number; total: number } => {
  if (!subtasks || subtasks.length === 0) return { completed: 0, total: 0 };
  const completed = subtasks.filter(s => s.status === 'completed' || s.completed).length;
  return { completed, total: subtasks.length };
};

export const ActiveWorkPreview: React.FC = () => {
  const [inProgressTasks, setInProgressTasks] = useState<Task[]>([]);
  const [loading, setLoading] = useState(true);
  const [expanded, setExpanded] = useState(false);
  const listId = useId();
  const { me } = useMyPrincipal();
  const writes = useTaskAgentWrites(inProgressTasks.map(task => task.id), me?.id ?? null);
  const { ordered, dividerAt } = useMemo(() => orderByAgentWrite(inProgressTasks, writes), [inProgressTasks, writes]);

  useEffect(() => {
    fetchInProgressTasks();
    return createVisibilityAwareInterval(fetchInProgressTasks, 15000);
  }, []);

  const fetchInProgressTasks = async () => {
    try {
      // Try new endpoint first
      let response = await authenticatedFetch(`${API_BASE_URL}/dashboard/active`);
      if (response.ok) {
        const data = await response.json();
        if (data.success && data.tasks) {
          setInProgressTasks(data.tasks);
          setLoading(false);
          return;
        }
      }
    } catch {
      // Fall through to fallback
    }

    try {
      // Fallback: fetch all tasks and filter
      const response = await authenticatedFetch(`${API_BASE_URL}/tasks`);
      if (response.ok) {
        const data = await response.json();
        if (data.success) {
          const active = data.tasks.filter((t: Task) => t.status === 'in-progress');
          setInProgressTasks(active);
        }
      }
    } catch (err) {
      if (!isIntentionalAbort(err)) console.error('Failed to fetch in-progress tasks:', err);
    } finally {
      setLoading(false);
    }
  };

  if (loading) {
    return (
      <div className="active-work-preview">
        <div className="active-work-preview-header">
          <h2 className="active-work-preview-title"><RefreshCw size={16} aria-hidden="true" /> Currently working on</h2>
        </div>
        <div className="active-work-preview-loading">
          <p>Loading...</p>
        </div>
      </div>
    );
  }

  if (inProgressTasks.length === 0) {
    return (
      <div className="active-work-preview active-work-preview-idle">
        <div className="active-work-preview-header">
          <h2 className="active-work-preview-title"><RefreshCw size={16} aria-hidden="true" /> Currently working on</h2>
        </div>

        <div className="active-work-preview-empty">
          <p className="active-work-preview-empty-text">All caught up!</p>
          <p className="active-work-preview-empty-hint">Nothing in progress right now</p>
        </div>

        <Link to="/tasks" className="active-work-preview-cta">
          View all Tasks
          <ChevronRight size={16} />
        </Link>
      </div>
    );
  }

  const hiddenCount = Math.max(0, inProgressTasks.length - ACTIVE_WORK_VISIBLE);

  return (
    <div className="active-work-preview active-work-preview-active">
      <div className="active-work-preview-gradient" />

      <div className="active-work-preview-header">
        <h2 className="active-work-preview-title">
          <RefreshCw size={16} aria-hidden="true" /> Currently working on ({inProgressTasks.length})
        </h2>
      </div>

      <div className="active-work-preview-content">
        <div className="active-work-task-list" id={listId}>
          {(expanded ? ordered : ordered.slice(0, ACTIVE_WORK_VISIBLE)).map((task, position) => {
            const progress = getSubtaskProgress(task.subtasks);
            const progressPct = progress.total > 0
              ? Math.round((progress.completed / progress.total) * 100)
              : 0;

            return (
              <React.Fragment key={task.id}>
              {position === dividerAt ? (
                <div className="active-work-agent-divider" role="separator" aria-label={AGENT_WRITE_DIVIDER}>
                  <span aria-hidden="true">{AGENT_WRITE_DIVIDER}</span>
                </div>
              ) : null}
              <div className="active-work-task-item">
                <div className="active-work-task-item-header">
                  <h3 className="active-work-task-item-title">
                    <Link className="active-work-task-link" to={`/tasks/${task.id}`}>{task.title}</Link>
                  </h3>
                  <span
                    className="active-work-preview-priority"
                    style={{ color: getPriorityColor(task.priority) }}
                  >
                    {task.priority}
                  </span>
                </div>

                <TaskAgentWriteLine write={writes.get(task.id.toLowerCase())} focusableTime />

                <div className="active-work-task-item-meta">
                  {task.project && (
                    <span className="active-work-project-badge">{task.project}</span>
                  )}

                  {progress.total > 0 && (
                    <div className="active-work-subtask-progress">
                      <div className="active-work-progress-bar">
                        <div
                          className="active-work-progress-fill"
                          style={{ width: `${progressPct}%` }}
                        />
                      </div>
                      <span className="active-work-progress-text">
                        {progress.completed}/{progress.total}
                      </span>
                    </div>
                  )}

                  <span className="active-work-preview-meta-item">
                    <Clock size={16} aria-hidden="true" />
                    <time
                      dateTime={task.updated}
                      title={formatDateTime(task.updated, task.updated)}
                      aria-label={`${timeAgo(task.updated)}, ${formatDateTime(task.updated, task.updated)}`}
                    >
                      {timeAgo(task.updated)}
                    </time>
                  </span>
                </div>

                {task.subtasks && task.subtasks.length > 0 && (
                  <div className="active-work-subtask-list">
                    {task.subtasks.slice(0, 4).map((st, idx) => (
                      <div key={idx} className="active-work-subtask-item">
                        {st.status === 'completed' || st.completed ? (
                          <CheckCircle2 size={16} className="subtask-icon-done" />
                        ) : st.status === 'review' ? (
                          <RotateCw size={16} className="subtask-icon-review" />
                        ) : (
                          <Circle size={16} className="subtask-icon-new" />
                        )}
                        <span className={st.status === 'completed' || st.completed ? 'subtask-text-done' : ''}>
                          {st.text}
                        </span>
                      </div>
                    ))}
                    {task.subtasks.length > 4 && (
                      <span className="active-work-subtask-more">
                        +{task.subtasks.length - 4} more
                      </span>
                    )}
                  </div>
                )}
              </div>
              </React.Fragment>
            );
          })}
        </div>
        {hiddenCount > 0 && (
          <Button
            variant="secondary"
            size="compact"
            className="active-work-show-toggle"
            onClick={() => setExpanded(open => !open)}
            ariaExpanded={expanded}
            ariaControls={listId}
          >
            {expanded ? 'Show fewer' : `Show ${hiddenCount} more`}
          </Button>
        )}
      </div>

      <Link to="/tasks" className="active-work-preview-cta">
        View all Tasks
        <ChevronRight size={16} />
      </Link>
    </div>
  );
};
