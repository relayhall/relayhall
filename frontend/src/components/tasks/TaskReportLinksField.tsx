import { useEffect, useId, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { Button } from '../Button';
import { authenticatedFetch } from '../../utils/auth';
import { formatDateTime } from '../../utils/dateFormat';
import type { Task } from '../../types/task';

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || '/api';

/**
 * Card f3322b25 (owner ruling E767): link and unlink Reports from the Task
 * detail page's "Reports & handovers" section.
 *
 * Authority is the SERVER'S. The controls follow the Task read's caller-scoped
 * `reportLinkAccess`: "Link a Report" shows only when it says `link`, and each
 * row's "Unlink…" only when it says `unlink[reportId]` and the row is not a
 * server-owned native verdict Report. An absent hint renders nothing at all.
 * The hint is a display decision, never a gate: every act is the same request
 * the CLI and the MCP tools send (POST /tasks/{id}/report-links and
 * POST /tasks/{id}/report-links/{reportId}/unlink), so the door repeats every
 * check and its refusal is shown here in plain words. Unlinking always carries
 * a reason, and the "Unlinked" group shows who unlinked, when, on which basis
 * and why.
 */
export type ReportLinkAccess = NonNullable<Task['reportLinkAccess']>;

export interface LinkedReportRow {
  reportId: string;
  title: string;
  status?: string | null;
  linkedAt?: string | null;
  linkedByPrincipalId?: string | null;
  linkedByHandle?: string | null;
  handover?: boolean | null;
  serverOwned?: boolean | null;
}

export interface UnlinkedReportRow {
  referenceId: string;
  reportId: string;
  title: string;
  linkedAt?: string | null;
  unlinkedAt?: string | null;
  unlinkedByPrincipalId?: string | null;
  unlinkedByHandle?: string | null;
  basis?: string | null;
  reason?: string | null;
}

interface ReportLinkList { links: LinkedReportRow[]; unlinkedCount: number; unlinked: UnlinkedReportRow[] }
export interface ReportCandidate { id: string; title: string }

export const REPORT_UNLINK_REASON_MAX = 2000;

/** The door's refusals, in plain words. A refusal never names an identity. */
const REFUSALS: Record<string, string> = {
  REPORT_NOT_FOUND: 'The Report was not found, or you cannot read it.',
  INVALID_REPORT_ID: 'That is not a valid Report.',
  TASK_REPORT_LINK_FORBIDDEN: 'You are not allowed to change this Task’s Report links.',
  TASK_ARCHIVED: 'This Task is archived; its Report links do not change.',
  TASK_REVIEW_EVIDENCE_BUSY: 'A review is using this Task’s evidence right now. Try again in a moment.',
  FLAT_REVIEW_EVIDENCE_BUSY: 'A review is using this Report right now. Try again in a moment.',
  TASK_REPORT_UNLINK_REASON_REQUIRED: `Give a reason for unlinking, in plain text of at most ${REPORT_UNLINK_REASON_MAX} characters.`,
  TASK_REPORT_UNLINK_PROTECTED: 'This link is protected. Ask the Task’s Shepherd, its Verifier or the account owner to unlink it.',
  TASK_REPORT_LINK_NOT_FOUND: 'That Report is no longer linked to this Task.',
  TASK_REPORT_LINK_SERVER_OWNED: 'A native verdict Report is attached by the server and is never unlinked.',
  TASK_REPORT_LINK_ROUTE_REQUIRED: 'Report links change only through Link a Report and Unlink.',
};

export function reportLinkRefusalMessage(status: number, data: { code?: unknown }): string {
  const code = typeof data.code === 'string' ? data.code : '';
  if (REFUSALS[code]) return REFUSALS[code];
  if (status === 403) return REFUSALS.TASK_REPORT_LINK_FORBIDDEN;
  if (status === 404) return REFUSALS.REPORT_NOT_FOUND;
  return 'The Report link was not changed.';
}

const BASIS_LABELS: Record<string, string> = {
  linker: 'the identity that linked it',
  'task-writer': 'Task write access',
  shepherd: 'the Task’s Shepherd',
  verifier: 'the Task’s Verifier',
  'account-owner': 'the account owner',
};
export const unlinkBasisLabel = (basis?: string | null) => (basis && BASIS_LABELS[basis]) || 'not recorded';

async function readEnvelope(response: Response) {
  return response.json().catch(() => ({}));
}

function useDebounced(value: string, delayMs: number) {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(value), delayMs);
    return () => window.clearTimeout(timer);
  }, [value, delayMs]);
  return settled;
}

function When({ value }: { value?: string | null }) {
  if (!value) return <>an unrecorded time</>;
  return <time dateTime={value}>{formatDateTime(value, value)}</time>;
}

/**
 * A search over the Reports the board answers to this caller (GET /reports?q=,
 * which the server narrows to Reports the caller can read). Choosing one only
 * hands it to `onPick`; the caller decides what that does.
 */
export interface ReportSearchPickerProps {
  excludeIds: Set<string>;
  busy?: boolean;
  onPick: (report: ReportCandidate) => void;
  onDone: () => void;
  doneLabel?: string;
  /** Props-only mode (BP-FORM): supply search state & results without fetching here. */
  searchTerm?: string;
  onSearchTermChange?: (term: string) => void;
  searchResults?: ReportCandidate[];
  searching?: boolean;
  searchError?: boolean;
}

export function ReportSearchPickerView({
  excludeIds,
  busy = false,
  onPick,
  onDone,
  doneLabel = 'Done linking Reports',
  searchTerm = '',
  onSearchTermChange,
  searchResults = [],
  searching = false,
  searchError = false,
}: ReportSearchPickerProps) {
  const searchId = useId();
  const term = searchTerm.trim();
  const offered = searchResults.filter(candidate => !excludeIds.has(String(candidate.id).toLowerCase()));
  return <div className="task-detail-field-editor">
    <label htmlFor={searchId}>Find a Report to link</label>
    <input id={searchId} type="search" value={searchTerm} autoComplete="off" onChange={event => onSearchTermChange?.(event.target.value)} />
    {term.length < 2 ? <p className="task-detail-empty-line">Type at least two characters of a Report title.</p>
      : searching ? <p className="task-detail-empty-line" role="status">Searching…</p>
        : searchError ? <p className="task-detail-inline-error" role="alert">Reports could not be searched.</p>
          : offered.length ? <ul className="task-detail-links-editor-list" aria-label="Matching Reports">{offered.map(candidate => <li key={candidate.id}>
            <span>{candidate.title} <code>{String(candidate.id).slice(0, 8)}</code></span>
            <Button variant="secondary" size="compact" disabled={busy} ariaLabel={`Link ${candidate.title}`} onClick={() => onPick(candidate)}>Link</Button>
          </li>)}</ul>
            : <p className="task-detail-empty-line" role="status">No matching Reports you can read.</p>}
    <div className="task-detail-editor-actions"><Button variant="secondary" size="compact" onClick={() => { onSearchTermChange?.(''); onDone(); }}>{doneLabel}</Button></div>
  </div>;
}

function ConnectedReportSearchPicker({ excludeIds, busy = false, onPick, onDone, doneLabel = 'Done linking Reports' }: ReportSearchPickerProps) {
  const [search, setSearch] = useState('');
  const term = useDebounced(search.trim(), 250);
  const candidates = useQuery({
    queryKey: ['report-link-candidates', term],
    enabled: term.length >= 2,
    queryFn: async () => {
      const query = new URLSearchParams({ q: term, limit: '20', offset: '0' });
      const response = await authenticatedFetch(`${API_BASE_URL}/reports?${query.toString()}`);
      const data = await readEnvelope(response);
      if (!response.ok || data.success === false) throw new Error('Reports could not be searched.');
      return (Array.isArray(data.reports) ? data.reports : []) as ReportCandidate[];
    },
  });
  return (
    <ReportSearchPickerView
      excludeIds={excludeIds}
      busy={busy}
      onPick={onPick}
      onDone={onDone}
      doneLabel={doneLabel}
      searchTerm={search}
      onSearchTermChange={setSearch}
      searchResults={candidates.data || []}
      searching={candidates.isLoading}
      searchError={candidates.isError}
    />
  );
}

export function ReportSearchPicker(props: ReportSearchPickerProps) {
  if (props.searchResults !== undefined || props.onSearchTermChange !== undefined) {
    return <ReportSearchPickerView {...props} />;
  }
  return <ConnectedReportSearchPicker {...props} />;
}

export function TaskReportLinksField({ taskId, access }: { taskId: string; access?: Task['reportLinkAccess'] | null }) {
  const queryClient = useQueryClient();
  const canLink = access?.link === true;
  const mayUnlink = (row: LinkedReportRow) => row.serverOwned !== true && access?.unlink?.[row.reportId] === true;
  const [adding, setAdding] = useState(false);
  const [unlinking, setUnlinking] = useState<LinkedReportRow | null>(null);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState('');
  const [notice, setNotice] = useState('');
  const reasonId = useId();
  const headingId = useId();

  const linksQuery = useQuery({
    queryKey: ['task-report-links', taskId],
    enabled: Boolean(access),
    queryFn: async (): Promise<ReportLinkList> => {
      const response = await authenticatedFetch(`${API_BASE_URL}/tasks/${encodeURIComponent(taskId)}/report-links?include=unlinked`);
      const data = await readEnvelope(response);
      if (!response.ok || !data.success) throw new Error('Report links could not be loaded.');
      const unlinked = Array.isArray(data.unlinked) ? data.unlinked as UnlinkedReportRow[] : [];
      return {
        links: Array.isArray(data.links) ? data.links as LinkedReportRow[] : [],
        unlinked,
        unlinkedCount: typeof data.unlinkedCount === 'number' ? data.unlinkedCount : unlinked.length,
      };
    },
  });
  const links = linksQuery.data?.links || [];
  const linked = new Set(links.map(row => row.reportId.toLowerCase()));

  if (!access) return null;

  const refresh = () => Promise.all([
    queryClient.invalidateQueries({ queryKey: ['task-report-links', taskId] }),
    queryClient.invalidateQueries({ queryKey: ['task-reports', taskId] }),
    queryClient.invalidateQueries({ queryKey: ['task-detail'] }),
  ]);

  const send = async (path: string, body: unknown, done: (data: Record<string, unknown>) => string): Promise<boolean> => {
    if (busy) return false;
    setBusy(true); setRefusal(''); setNotice('');
    try {
      const response = await authenticatedFetch(`${API_BASE_URL}${path}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      const data = await readEnvelope(response);
      if (!response.ok || data.success === false) { setRefusal(reportLinkRefusalMessage(response.status, data)); return false; }
      setNotice(done(data));
      await refresh();
      return true;
    } catch {
      setRefusal('The Report link change could not be sent.');
      return false;
    } finally { setBusy(false); }
  };

  const link = (candidate: ReportCandidate) => send(`/tasks/${encodeURIComponent(taskId)}/report-links`, { reportId: candidate.id },
    data => data.alreadyLinked === true ? `${candidate.title} was already linked to this Task.` : `Linked ${candidate.title} to this Task.`);
  const unlink = async (row: LinkedReportRow) => {
    const trimmed = reason.trim();
    if (!trimmed) return;
    const sent = await send(`/tasks/${encodeURIComponent(taskId)}/report-links/${encodeURIComponent(row.reportId)}/unlink`,
      { reason: trimmed }, () => `Unlinked ${row.title} from this Task.`);
    if (sent) { setUnlinking(null); setReason(''); }
  };
  const closeUnlink = () => { setUnlinking(null); setReason(''); setRefusal(''); };

  const unlinkedCount = linksQuery.data?.unlinkedCount ?? 0;
  const unlinked = linksQuery.data?.unlinked || [];

  return <section className="task-detail-field-editor" aria-labelledby={headingId}>
    <h3 id={headingId}>Linked Reports</h3>
    {linksQuery.isLoading ? <p className="task-detail-empty-line" role="status">Loading Report links…</p>
      : linksQuery.isError ? <p className="task-detail-inline-error" role="alert">Report links could not be loaded.</p>
        : links.length ? <ul className="task-detail-links-editor-list" aria-label="Linked Reports">{links.map(row => <li key={row.reportId}>
          <span><Link className="task-detail-inline-link" to={`/reports/${row.reportId}`}>{row.title}</Link>
            {' · '}{row.serverOwned ? 'attached by the server' : <>linked by {row.linkedByHandle || 'an identity'}</>} on <When value={row.linkedAt} />
            {row.handover ? ' · handover' : null}</span>
          {mayUnlink(row) && unlinking?.reportId !== row.reportId
            ? <Button variant="secondary" size="compact" disabled={busy} ariaLabel={`Unlink ${row.title}…`} onClick={() => { setUnlinking(row); setReason(''); setRefusal(''); setNotice(''); }}>Unlink…</Button>
            : null}
        </li>)}</ul>
          : <p className="task-detail-empty-line">No Reports are linked to this Task.</p>}
    {unlinking && mayUnlink(unlinking) ? <form className="task-detail-field-editor" aria-label={`Unlink ${unlinking.title}`} onSubmit={event => { event.preventDefault(); void unlink(unlinking); }}>
      <label htmlFor={reasonId}>Reason for unlinking {unlinking.title}</label>
      <textarea id={reasonId} value={reason} maxLength={REPORT_UNLINK_REASON_MAX} required onChange={event => setReason(event.target.value)} />
      <div className="task-detail-editor-actions">
        <Button type="submit" variant="secondary" size="compact" disabled={busy || !reason.trim()}>Confirm unlink</Button>
        <Button variant="secondary" size="compact" onClick={closeUnlink}>Cancel unlink</Button>
      </div>
    </form> : null}
    {canLink && !linksQuery.isLoading && !linksQuery.isError ? (adding
      ? <ReportSearchPicker excludeIds={linked} busy={busy} onPick={candidate => { void link(candidate); }} onDone={() => { setAdding(false); setRefusal(''); }} />
      : <div className="task-detail-editor-actions"><Button variant="secondary" size="compact" onClick={() => { setAdding(true); setNotice(''); }}>Link a Report</Button></div>) : null}
    {refusal ? <p className="task-detail-inline-error" role="alert">{refusal}</p> : null}
    {notice ? <p className="task-detail-empty-line" role="status">{notice}</p> : null}
    {unlinkedCount > 0 ? <details>
      <summary>Unlinked ({unlinkedCount})</summary>
      {unlinked.length ? <ul className="task-detail-links-editor-list" aria-label="Unlinked Reports">{unlinked.map(row => <li key={row.referenceId}>
        <span><Link className="task-detail-inline-link" to={`/reports/${row.reportId}`}>{row.title}</Link>
          {' · '}unlinked by {row.unlinkedByHandle || 'an identity'} on <When value={row.unlinkedAt} />
          {' as '}{unlinkBasisLabel(row.basis)}{' · reason: '}{row.reason || 'none recorded'}</span>
      </li>)}</ul> : <p className="task-detail-empty-line">The unlinked Reports are not readable to you.</p>}
    </details> : null}
  </section>;
}
