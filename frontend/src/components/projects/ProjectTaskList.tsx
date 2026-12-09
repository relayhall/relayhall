import React from 'react';
import { Link } from 'react-router-dom';
import { Button } from '../Button';
import type { Task } from '../../types/task';

/** The status dot colour of a Task row: a design token per status. */
export function taskStatusColor(status: string): string {
  switch (status) {
    case 'ideas': return 'var(--status-ideas)';
    case 'todo': return 'var(--status-todo)';
    case 'in-progress': return 'var(--status-in-progress)';
    case 'review': return 'var(--status-review)';
    case 'stuck': return 'var(--status-danger)';
    case 'completed': return 'var(--status-success)';
    case 'archived': return 'var(--status-archived)';
    default: return 'var(--text-quaternary)';
  }
}

interface ProjectTaskListProps {
  tasks: Task[];
  /** Offer the per-Task agent brief (the Project Work view does while the Project is active). */
  onGenerateBrief?: (task: Task) => void;
  /** The Task whose brief is being generated. */
  briefLoading?: string | null;
}

/**
 * The Task rows of a Project's Work view, shared with each Phase's page
 * (E797): the same rows, links and fields, over whatever list the host read.
 * The title is the row's one real link to the routed Task page (E1191
 * S-LINKS): its stretched hit area covers the row, so a plain click opens it
 * in place and middle-click, "Open link in new tab" and "Copy link" work
 * anywhere on the row.
 */
export const ProjectTaskList: React.FC<ProjectTaskListProps> = ({ tasks, onGenerateBrief, briefLoading = null }) => {
  return (
    <div className="tasks-list">
      {tasks.map(task => (
        <div key={task.id} className="task-item task-item-clickable">
          <div className="task-item-header">
            <div className="task-status-dot" style={{ backgroundColor: taskStatusColor(task.status) }} />
            <h4 className="task-item-title">
              <Link to={`/tasks/${task.id}`} className="task-item-title-link">{task.title}</Link>
            </h4>
            {onGenerateBrief && (
              <Button
                variant="secondary"
                size="compact"
                className="btn-generate-brief"
                title="Generate agent brief"
                onClick={() => onGenerateBrief(task)}
                disabled={briefLoading === task.id}
              >
                {briefLoading === task.id ? 'Generating...' : 'Brief'}
              </Button>
            )}
            <span className={`task-item-priority priority-${task.priority}`}>
              {task.priority}
            </span>
          </div>
          {task.description && (
            <p className="task-item-description">{task.description}</p>
          )}
          <div className="task-item-meta">
            <span className="task-item-status">{task.status}</span>
            {task.subtasks && task.subtasks.length > 0 && (
              <span className="task-item-subtasks">
                {task.subtasks.filter(s => s.completed).length}/{task.subtasks.length} subtasks
              </span>
            )}
            {task.tags && task.tags.length > 0 && (
              <div className="task-item-tags">
                {task.tags.map(tag => (
                  <span key={tag} className="task-tag">{tag}</span>
                ))}
              </div>
            )}
          </div>
        </div>
      ))}
    </div>
  );
};
