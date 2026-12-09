import { useEffect, useId, useRef, useState } from 'react';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronDown } from 'lucide-react';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import { authenticatedFetch } from '../../utils/auth';
import { timelineRendererFor } from './taskTimelineRendererRegistry';
import { SegmentedControl } from '../ui/SegmentedControl';
import { Button } from '../Button';
import { IconButton } from '../ui/IconButton';
import type { DirectoryPrincipal } from '../principals/principalDirectory';
import { formatDateTime, formatDayLabel } from '../../utils/dateFormat';
import { makeIdempotencyKey } from '../../utils/resources';

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || '/api';

export type TimelineSource = 'stream' | 'history' | 'review' | 'session';
export type TimelineProvenance = 'system' | 'authored' | 'reported' | 'legacy';

export type TimelineFilter = 'all' | 'handover' | 'system';

const TIMELINE_FILTERS: ReadonlyArray<{ value: TimelineFilter; label: string }> = [
  { value: 'all', label: 'All activity' },
  { value: 'handover', label: 'Handovers & reports' },
  { value: 'system', label: 'System & ownership' },
];

const MAX_ANCHOR_SEARCH_PAGES = 20;
const OWNER_ROLE_LABELS: Readonly<Record<string, string>> = {
  claimant: 'Assignee',
  shepherd: 'Shepherd',
  verifier: 'Verifier',
};

export interface TimelineEvent {
  id: string;
  at: string;
  createdAt: string;
  source: TimelineSource;
  provenance: TimelineProvenance;
  eventType: string;
  title: string;
  description: string | null;
  actor: string | null;
  actorDetail: { principalId: string | null; handle: string | null; role: string | null } | null;
  sessionKey: string | null;
  harness: string | null;
  metadata: Record<string, unknown>;
  redaction?: { mode: string; redactedAt: string } | null;
  viaGateway?: { serviceId: string; slug: string | null; provider: string | null; venueKind: string | null } | null;
}

interface TimelinePage {
  events: TimelineEvent[];
  sourcesUnavailable: TimelineSource[];
  nextCursor: string | null;
}

async function fetchTimeline(taskId: string, filter: TimelineFilter, before: string | null): Promise<TimelinePage> {
  const params = new URLSearchParams({ filter, limit: '50' });
  if (before) params.set('before', before);
  const response = await authenticatedFetch(`${API_BASE_URL}/tasks/${encodeURIComponent(taskId)}/timeline?${params.toString()}`);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || data.message || 'Timeline could not be loaded.');
  return {
    events: Array.isArray(data.events) ? data.events : [],
    sourcesUnavailable: Array.isArray(data.sourcesUnavailable) ? data.sourcesUnavailable : [],
    nextCursor: typeof data.nextCursor === 'string' ? data.nextCursor : null,
  };
}

function absoluteDate(value: string): string {
  return formatDateTime(value, value);
}

function relativeDate(value: string): string {
  const at = new Date(value).valueOf();
  if (!Number.isFinite(at)) return 'time unknown';
  const seconds = Math.round((at - Date.now()) / 1000);
  const formatter = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
  if (Math.abs(seconds) < 60) return formatter.format(seconds, 'second');
  const minutes = Math.round(seconds / 60);
  if (Math.abs(minutes) < 60) return formatter.format(minutes, 'minute');
  const hours = Math.round(minutes / 60);
  if (Math.abs(hours) < 24) return formatter.format(hours, 'hour');
  return formatter.format(Math.round(hours / 24), 'day');
}

function dayLabel(value: string): string {
  return formatDayLabel(value, 'Date unknown');
}

function shortPrincipalId(principalId: string): string {
  return principalId.length > 16 ? `${principalId.slice(0, 8)}…${principalId.slice(-4)}` : principalId;
}

function actorLabel(event: TimelineEvent, directory?: Map<string, DirectoryPrincipal>): string {
  const resolved = event.actorDetail?.principalId ? directory?.get(event.actorDetail.principalId) : undefined;
  const identity = resolved?.displayName || resolved?.handle
    || event.actorDetail?.handle
    || (event.actorDetail?.principalId ? shortPrincipalId(event.actorDetail.principalId) : null);
  if (identity) {
    const role = event.actorDetail?.role ? OWNER_ROLE_LABELS[event.actorDetail.role] : null;
    return role ? `${identity} · ${role}` : identity;
  }
  if (event.actor === 'system' || (!event.actor && event.provenance === 'system')) return 'system';
  return event.actor ? `unattributed · ${event.actor}` : 'unattributed';
}

const REPORT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The Report an event names in its metadata (link and unlink entries, Report events), when it carries a well-formed id. */
export function timelineReportId(event: TimelineEvent): string | null {
  const value = event.metadata?.reportId;
  return typeof value === 'string' && REPORT_ID.test(value) ? value.toLowerCase() : null;
}

interface TimelineReportSummary { id: string; title: string; author: string | null }

/**
 * E1198.1: a Report entry names its Report (title and verified author) and
 * links to it. The name comes from the caller's own point read, GET
 * /reports/{id}, which conceals a Report the caller cannot read as not found:
 * such a Report is never named (the server already drops link entries for an
 * unreadable Report from the stream).
 */
function TimelineReportName({ reportId }: { reportId: string }) {
  const report = useQuery({
    queryKey: ['timeline-report-name', reportId],
    staleTime: 60_000,
    retry: false,
    queryFn: async (): Promise<TimelineReportSummary | null> => {
      const response = await authenticatedFetch(`${API_BASE_URL}/reports/${encodeURIComponent(reportId)}`);
      if (!response.ok) return null;
      const data = await response.json().catch(() => ({}));
      const read = data?.report;
      if (!read || typeof read.title !== 'string') return null;
      return { id: reportId, title: read.title, author: typeof read.author_actor_name === 'string' && read.author_actor_name ? read.author_actor_name : null };
    },
  });
  if (!report.data) return null;
  return <p className="task-timeline-report-name">
    Report: <Link className="task-timeline-report-link" to={`/reports/${report.data.id}`}>{report.data.title}</Link>
    {report.data.author ? <span> · by {report.data.author}</span> : null}
  </p>;
}

function TimelineEventItem({ event, highlighted, directory }: { event: TimelineEvent; highlighted: boolean; directory?: Map<string, DirectoryPrincipal> }) {
  const [expanded, setExpanded] = useState(false);
  const renderer = timelineRendererFor(event);
  const Icon = renderer.icon;
  const detailId = `event-${event.id}-detail`;
  const redacted = Boolean(event.redaction);
  const displayTitle = redacted ? 'History entry redacted' : event.title;
  const completion = event.source === 'history' && event.metadata.field === 'status' && event.metadata.newValue === 'completed';
  // E388: two weights. Server-generated (system) events are compact rows;
  // authored and reported events are cards that preview their own text.
  const system = event.provenance === 'system' || !event.provenance;
  const preview = !system && !redacted && !expanded && event.description ? event.description : '';
  const reportId = timelineReportId(event);
  return <li id={`event-${event.id}`} className={`task-timeline-event task-timeline-event--${renderer.className}${system ? ' task-timeline-event--system' : ''}${redacted ? ' task-timeline-event--redacted' : ''}${highlighted ? ' task-timeline-event--highlighted' : ''}`}>
    <div className="task-timeline-event-icon"><Icon size={16} aria-hidden="true" /></div>
    <div className="task-timeline-event-body">
      <div className="task-timeline-event-summary">
        <strong title={displayTitle}>{displayTitle}</strong>
        {completion && !redacted && <span>Completed by {actorLabel(event, directory)}</span>}
        {!redacted ? <IconButton
          variant="ghost"
          ariaExpanded={expanded}
          ariaControls={detailId}
          ariaLabel={`${expanded ? 'Hide' : 'Show'} details for ${event.title}`}
          icon={<ChevronDown size={16} aria-hidden="true" />}
          onClick={() => setExpanded(value => !value)}
        /> : null}
      </div>
      <div className="task-timeline-event-meta">
        <span title={event.actorDetail?.principalId ?? undefined}>{actorLabel(event, directory)}</span>
        {event.viaGateway && (
          <span className="task-timeline-gateway-badge">
            via gateway ({event.viaGateway.slug ?? 'gateway'})
          </span>
        )}
        <time dateTime={event.at} title={absoluteDate(event.at)}>{relativeDate(event.at)}<span className="sr-only">, {absoluteDate(event.at)}</span></time>
      </div>
      {reportId && !redacted ? <TimelineReportName reportId={reportId} /> : null}
      {/* Plain text, React-escaped: board text is data and never markup. */}
      {preview ? <p className="task-timeline-event-preview">{preview}</p> : null}
      {redacted && event.redaction ? <p className="task-timeline-redaction-tombstone">
        <span>{event.redaction.mode}</span> · redacted <time dateTime={event.redaction.redactedAt}>{absoluteDate(event.redaction.redactedAt)}</time>
      </p> : expanded ? <div id={detailId} className="task-timeline-event-detail">{renderer.renderDetail(event)}</div> : null}
    </div>
  </li>;
}

/** The stream's own entry limit (TASK_STREAM_ENTRY_LIMIT); a longer note would be auto-promoted to a Report. */
export const TASK_NOTE_LIMIT = 8192;

/** The append door's refusals, in plain words. */
export function taskNoteRefusalMessage(status: number, data: { code?: unknown; error?: unknown }): string {
  const code = typeof data.code === 'string' ? data.code : '';
  if (code === 'SCOPE_CEILING' || status === 403) return 'You are not allowed to add notes to this Task.';
  if (status === 404) return 'This Task was not found, or you cannot read it.';
  if (code === 'INVALID_STREAM_CONTENT') return 'Write the note first.';
  if (code === 'TASK_REVIEW_EVIDENCE_BUSY') return 'A review is using this Task right now. Try again in a moment.';
  if (status === 429) return 'Too many requests. Try again in a moment.';
  return 'The note was not added.';
}

/**
 * E1191 S-TASK-COMMENT: the dashboard's writer for the Task stream. It sends
 * exactly what the CLI's `task-append` and the MCP tool
 * `relayhall_task_stream_append` send: POST /tasks/{id}/stream with the note
 * as `content`, the server's default entry type (handover.note, which the
 * "Handovers & reports" filter shows) and a fresh Idempotency-Key per note,
 * reused on a retry of the same text. The server decides who may write
 * (tasks:write); a refusal is shown in plain words.
 */
export function TaskTimelineComposer({ taskId }: { taskId: string }) {
  const queryClient = useQueryClient();
  const fieldId = useId();
  const hintId = useId();
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState('');
  const [notice, setNotice] = useState('');
  // One key per note text: a retry after a lost answer is the same request.
  const attempt = useRef<{ text: string; key: string } | null>(null);
  const trimmed = note.trim();
  const submit = async () => {
    if (busy || !trimmed) return;
    if (attempt.current?.text !== note) attempt.current = { text: note, key: makeIdempotencyKey() };
    setBusy(true); setRefusal(''); setNotice('');
    try {
      const response = await authenticatedFetch(`${API_BASE_URL}/tasks/${encodeURIComponent(taskId)}/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': attempt.current.key },
        body: JSON.stringify({ content: note }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || data.success === false) { setRefusal(taskNoteRefusalMessage(response.status, data)); return; }
      attempt.current = null;
      setNote('');
      setNotice('Note added.');
      await queryClient.invalidateQueries({ queryKey: ['task-timeline', taskId] });
    } catch {
      setRefusal('The note could not be sent. Check your connection and try again.');
    } finally { setBusy(false); }
  };
  return <form className="task-detail-section-editor task-timeline-composer" aria-label="Note composer" onSubmit={event => { event.preventDefault(); void submit(); }}>
    <label htmlFor={fieldId}>Add a note</label>
    <textarea
      id={fieldId}
      value={note}
      rows={3}
      maxLength={TASK_NOTE_LIMIT}
      aria-describedby={hintId}
      disabled={busy}
      onChange={event => { setNote(event.target.value); setNotice(''); }}
      onKeyDown={event => { if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); void submit(); } }}
    />
    <p id={hintId} className="task-timeline-composer-hint">Plain text, added to this Task's activity. {note.length} of {TASK_NOTE_LIMIT} characters. Ctrl+Enter posts.</p>
    <div className="task-detail-editor-actions">
      <Button type="submit" variant="primary" size="compact" disabled={busy || !trimmed}>{busy ? 'Posting…' : 'Post note'}</Button>
      {note ? <Button variant="secondary" size="compact" disabled={busy} onClick={() => { setNote(''); setRefusal(''); }}>Clear</Button> : null}
    </div>
    {refusal ? <p className="task-detail-inline-error" role="alert">{refusal}</p> : null}
    {notice ? <p className="task-detail-empty-line" role="status">{notice}</p> : null}
  </form>;
}

export function TaskTimeline({ taskId, directory }: { taskId: string; directory?: Map<string, DirectoryPrincipal> }) {
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const requestedFilter = searchParams.get('filter');
  const filter: TimelineFilter = TIMELINE_FILTERS.some(item => item.value === requestedFilter)
    ? requestedFilter as TimelineFilter : 'all';
  useEffect(() => {
    if (requestedFilter === filter) return;
    const next = new URLSearchParams(searchParams);
    next.set('filter', filter);
    setSearchParams(next, { replace: true });
  }, [requestedFilter, filter, searchParams, setSearchParams]);
  const timelineQuery = useInfiniteQuery({
    queryKey: ['task-timeline', taskId, filter],
    queryFn: ({ pageParam }) => fetchTimeline(taskId, filter, pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: lastPage => lastPage.nextCursor || undefined,
  });
  const seen = new Set<string>();
  const events = (timelineQuery.data?.pages || []).flatMap(page => page.events).filter(event => {
    if (seen.has(event.id)) return false;
    seen.add(event.id);
    return true;
  });
  const sourcesUnavailable = Array.from(new Set((timelineQuery.data?.pages || []).flatMap(page => page.sourcesUnavailable)));
  const groups = events.reduce<Array<{ day: string; events: TimelineEvent[] }>>((result, event) => {
    const day = dayLabel(event.at);
    const group = result[result.length - 1];
    if (group?.day === day) group.events.push(event);
    else result.push({ day, events: [event] });
    return result;
  }, []);
  let anchoredElementId = location.hash.startsWith('#event-') ? location.hash.slice(1) : '';
  try { anchoredElementId = decodeURIComponent(anchoredElementId); } catch { anchoredElementId = ''; }
  const anchoredEventId = anchoredElementId.startsWith('event-') ? anchoredElementId.slice('event-'.length) : '';
  const anchorFound = Boolean(anchoredEventId && events.some(event => event.id === anchoredEventId));
  const loadedPageCount = timelineQuery.data?.pages.length || 0;
  const nextAnchorCursor = timelineQuery.data?.pages[loadedPageCount - 1]?.nextCursor || null;
  const anchorSearchKey = `${taskId}|${filter}|${anchoredEventId}`;
  const anchorSearchRef = useRef<{ key: string; requestedCursor: string | null }>({ key: '', requestedCursor: null });
  useEffect(() => {
    if (anchorSearchRef.current.key !== anchorSearchKey) {
      anchorSearchRef.current = { key: anchorSearchKey, requestedCursor: null };
    }
    if (!anchoredElementId || !anchoredEventId || !timelineQuery.isSuccess) return;
    if (!anchorFound) {
      if (!timelineQuery.hasNextPage || timelineQuery.isFetchingNextPage
        || loadedPageCount >= MAX_ANCHOR_SEARCH_PAGES || !nextAnchorCursor
        || anchorSearchRef.current.requestedCursor === nextAnchorCursor) return;
      anchorSearchRef.current.requestedCursor = nextAnchorCursor;
      void timelineQuery.fetchNextPage();
      return;
    }
    const target = document.getElementById(anchoredElementId);
    if (!target) return;
    const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
    target.scrollIntoView?.({ block: 'start', behavior: reducedMotion ? 'auto' : 'smooth' });
  }, [anchorFound, anchoredElementId, anchoredEventId, anchorSearchKey, loadedPageCount,
    nextAnchorCursor, timelineQuery.fetchNextPage, timelineQuery.hasNextPage,
    timelineQuery.isFetchingNextPage, timelineQuery.isSuccess]);
  const anchorSearchExhausted = Boolean(anchoredEventId && timelineQuery.isSuccess && !anchorFound
    && !timelineQuery.isFetchingNextPage
    && (!timelineQuery.hasNextPage || loadedPageCount >= MAX_ANCHOR_SEARCH_PAGES));

  const selectFilter = (nextFilter: TimelineFilter) => {
    const next = new URLSearchParams(searchParams);
    next.set('filter', nextFilter);
    setSearchParams(next, { replace: true });
  };
  return <section className="task-timeline" aria-label="Task activity">
    {/* The kit SegmentedControl (RH-UI.20 §7): one segmented recipe
        estate-wide; this filter had drifted to a third variant. */}
    <SegmentedControl
      ariaLabel="Timeline filter"
      className="task-timeline-filters"
      value={filter}
      onChange={selectFilter}
      options={TIMELINE_FILTERS.map(item => ({ value: item.value, label: item.label }))}
    />
    <TaskTimelineComposer taskId={taskId} />
    {sourcesUnavailable.length ? <p className="task-timeline-partial-error" role="alert">
      Some history could not be loaded — <Button variant="secondary" size="compact" onClick={() => void timelineQuery.refetch()}>Retry</Button>
      <span className="sr-only"> Unavailable sources: {sourcesUnavailable.join(', ')}.</span>
    </p> : null}
    {timelineQuery.isLoading ? <p role="status">Loading Timeline…</p>
      : timelineQuery.error ? <div role="alert">{timelineQuery.error instanceof Error ? timelineQuery.error.message : 'Timeline could not be loaded.'} <Button variant="secondary" size="compact" onClick={() => void timelineQuery.refetch()}>Retry</Button></div>
        : groups.length ? groups.map(group => <section key={group.day} className="task-timeline-day" aria-label={group.day}>
          <h3>{group.day}</h3>
          <ol>{group.events.map(item => <TimelineEventItem key={item.id} event={item} highlighted={item.id === anchoredEventId} directory={directory} />)}</ol>
        </section>) : <p>No History has been recorded for this Task.</p>}
    {anchorSearchExhausted ? <p role="status">Event not found in loaded history.</p> : null}
    {timelineQuery.hasNextPage ? <Button
      variant="secondary"
      size="compact"
      className="task-timeline-older"
      disabled={timelineQuery.isFetchingNextPage}
      onClick={() => void timelineQuery.fetchNextPage()}
    >{timelineQuery.isFetchingNextPage ? 'Loading older activity…' : 'Show older activity'}</Button> : null}
    {/* E388: the audit caption is a footnote after the events, not a block
        between the filter and the first event. */}
    <p className="task-timeline-audit-caption" role="note">The ledger-grade stream is durable. Best-effort task History is an audit trail, not a ledger; gaps are possible.</p>
  </section>;
}
