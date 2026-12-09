import React, { useMemo, useState } from 'react';
import { ArchiveRestore, ChevronDown, ChevronRight, Layers } from 'lucide-react';
import { Link, useInRouterContext } from 'react-router-dom';
const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || '/api';
import { authenticatedFetch } from '../../utils/auth';
import { bulkArchiveDriftLines, bulkUnarchiveShouldRetry } from '../../utils/bulkArchiveFailure';
import { formatDateTime } from '../../utils/dateFormat';
import { Button } from '../Button';
import type { TimelineItem } from './timeline';
import './TimelinePanel.css';

export interface TimelineBatchRowProps {
  item: TimelineItem;
  boardName: string;
  compact?: boolean;
  defaultExpanded?: boolean;
  active?: boolean;
  onSelect?: (item: TimelineItem) => void;
  onRestored?: (restoredIds: string[], batchId?: string) => void;
}

function batchVerb(eventName: string): string {
  if (eventName === 'task.archived') return 'archived';
  if (eventName === 'task.unarchived') return 'restored';
  return 'updated';
}

function makeRestoreRetryKey(prefix: string): string {
  const uuid = typeof globalThis.crypto?.randomUUID === 'function'
    ? globalThis.crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  return `${prefix}-${uuid}`.slice(0, 128);
}

const SafeTaskLink: React.FC<{ id: string; title: string | null }> = ({ id, title }) => {
  const inRouter = useInRouterContext();
  const label = title?.trim() ? title : `Task ${id.slice(0, 8)}`;
  const to = `/tasks/${encodeURIComponent(id)}`;
  if (inRouter) {
    return <Link className="timeline-batch-member-link" to={to}>{label}</Link>;
  }
  return <a className="timeline-batch-member-link" href={to}>{label}</a>;
};

export const TimelineBatchRow: React.FC<TimelineBatchRowProps> = ({
  item,
  boardName,
  compact = false,
  defaultExpanded = false,
  active = false,
  onSelect,
  onRestored,
}) => {
  const batch = item.batch;
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [restoredIds, setRestoredIds] = useState<Set<string>>(() => new Set());
  const [busyAll, setBusyAll] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [driftMessages, setDriftMessages] = useState<string[]>([]);

  const members = batch?.items ?? [];
  const restorableIds = useMemo(
    () => members
      .filter((member) => member.status === 'archived' && !restoredIds.has(member.id))
      .map((member) => member.id),
    [members, restoredIds],
  );

  if (!batch) return null;

  const actor = item.actor.handle ?? boardName;
  const count = batch.count;
  const verb = batchVerb(batch.eventName);
  const summary = `${actor} ${verb} ${count} ${count === 1 ? 'task' : 'tasks'}`;
  const isArchivedBatch = batch.eventName === 'task.archived';

  const handleRestoreAll = async () => {
    if (busyAll || restorableIds.length === 0) return;
    setBusyAll(true);
    setStatusMessage(null);
    setDriftMessages([]);
    const idempotencyKey = makeRestoreRetryKey('ui-bulk-unarchive');
    const send = async () => {
      const reply = await authenticatedFetch(`${API_BASE_URL}/tasks/bulk-unarchive`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': idempotencyKey,
        },
        body: JSON.stringify({ taskIds: restorableIds }),
      });
      return { response: reply, data: await reply.json().catch(() => ({})) };
    };
    try {
      let answer: { response: Response; data: any };
      try {
        answer = await send();
        if (answer.response.status >= 500
          || (answer.response.ok && answer.data?.success !== false && bulkUnarchiveShouldRetry(answer.data))) {
          answer = await send();
        }
      } catch {
        answer = await send();
      }
      const { response, data } = answer;
      const driftLines = bulkArchiveDriftLines(data);
      if (driftLines.length > 0) setDriftMessages(driftLines);
      if (!response.ok || data.success === false) {
        setStatusMessage(typeof data.error === 'string' ? data.error : 'Could not restore tasks');
        return;
      }
      const results = Array.isArray(data.results) ? data.results : [];
      const succeeded = results
        .filter((row: unknown) => row && typeof row === 'object' && (row as { restored?: unknown }).restored === true)
        .map((row: { id: string }) => row.id);
      const failedCount = results.filter((row: unknown) => !row || typeof row !== 'object' || (row as { restored?: unknown }).restored !== true).length;
      if (succeeded.length > 0) {
        setRestoredIds((prev) => {
          const next = new Set(prev);
          for (const id of succeeded) next.add(id);
          return next;
        });
        const baseMsg = `Restored ${succeeded.length} ${succeeded.length === 1 ? 'task' : 'tasks'}`;
        setStatusMessage(failedCount > 0 ? `${baseMsg}; ${failedCount} could not be restored` : baseMsg);
        onRestored?.(succeeded, batch.batchId);
      } else {
        setStatusMessage('No archived tasks were restored');
      }
    } catch {
      setStatusMessage('Could not restore tasks');
    } finally {
      setBusyAll(false);
    }
  };

  const handleRestoreOne = async (taskId: string) => {
    if (busyId || busyAll) return;
    setBusyId(taskId);
    setStatusMessage(null);
    try {
      const response = await authenticatedFetch(`${API_BASE_URL}/tasks/${encodeURIComponent(taskId)}/unarchive`, {
        method: 'POST',
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || data.success === false) {
        setStatusMessage(typeof data.error === 'string' ? data.error : 'Could not restore task');
        return;
      }
      setRestoredIds((prev) => {
        const next = new Set(prev);
        next.add(taskId);
        return next;
      });
      setStatusMessage('Restored 1 task');
      onRestored?.([taskId], batch.batchId);
    } catch {
      setStatusMessage('Could not restore task');
    } finally {
      setBusyId(null);
    }
  };

  const rowClasses = [
    'timeline-panel-item',
    'timeline-batch-row',
    compact ? 'timeline-batch-row--compact' : '',
    active ? 'timeline-batch-row--active' : '',
  ].filter(Boolean).join(' ');

  return (
    <li className={rowClasses}>
      <div className="timeline-batch-head">
        <div className="timeline-batch-title">
          <Layers size={16} aria-hidden="true" className="timeline-batch-icon" />
          <strong>{summary}</strong>
        </div>
        <div className="timeline-batch-meta">
          {item.project?.name && <span className="timeline-batch-project">{item.project.name}</span>}
          <time className="timeline-batch-time" dateTime={item.at}>{formatDateTime(item.at, item.at)}</time>
        </div>
      </div>

      <div className="timeline-batch-actions">
        <Button
          variant="secondary"
          size="compact"
          icon={expanded ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
          ariaExpanded={expanded}
          onClick={() => setExpanded((was) => !was)}
        >
          {expanded ? 'Hide tasks' : `Show ${count} ${count === 1 ? 'task' : 'tasks'}`}
        </Button>

        {onSelect && (
          <Button
            variant="secondary"
            size="compact"
            ariaPressed={active}
            onClick={() => onSelect(item)}
          >
            {active ? 'Highlighted' : 'Highlight'}
          </Button>
        )}

        {isArchivedBatch && restorableIds.length > 0 && (
          <Button
            variant="secondary"
            size="compact"
            icon={<ArchiveRestore size={16} />}
            disabled={busyAll}
            onClick={() => { void handleRestoreAll(); }}
          >
            {busyAll ? 'Restoring…' : 'Restore all'}
          </Button>
        )}
      </div>

      {statusMessage && (
        <p className="timeline-batch-status" role="status">{statusMessage}</p>
      )}

      {driftMessages.length > 0 && (
        <div className="timeline-batch-drift" role="alert">
          <p className="timeline-batch-drift-title">
            Read-back found {driftMessages.length} {driftMessages.length === 1 ? 'difference' : 'differences'} between the answer and the board:
          </p>
          <ul className="timeline-batch-drift-list">
            {driftMessages.map((line, index) => (
              <li key={`${index}-${line}`}>{line}</li>
            ))}
          </ul>
        </div>
      )}

      {expanded && (
        <ul className="timeline-batch-members" aria-label="Tasks in batch">
          {members.map((member) => {
            const wasRestored = restoredIds.has(member.id);
            const isArchived = member.status === 'archived' && !wasRestored;
            const liveStatus = wasRestored ? 'restored' : (member.status ?? 'archived');
            return (
              <li key={member.id} className="timeline-batch-member">
                <SafeTaskLink id={member.id} title={member.title} />
                <span className="timeline-batch-member-meta">
                  <span className="timeline-batch-member-status">{liveStatus}</span>
                  {isArchived && (
                    <Button
                      variant="secondary"
                      size="compact"
                      disabled={busyId === member.id || busyAll}
                      onClick={() => { void handleRestoreOne(member.id); }}
                    >
                      {busyId === member.id ? 'Restoring…' : 'Restore'}
                    </Button>
                  )}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </li>
  );
};
