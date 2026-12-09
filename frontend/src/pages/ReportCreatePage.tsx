import React, { useEffect, useId, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { ChevronLeft } from 'lucide-react';
import { authenticatedFetch } from '../utils/auth';
import { Button } from '../components/Button';
import { Select } from '../components/ui/Select';
import { SegmentedControl } from '../components/ui/SegmentedControl';
import { MarkdownHtml } from '../components/markdown/MarkdownHtml';
import { renderMarkdownSafe } from '../utils/renderMarkdown';
import { makeIdempotencyKey } from '../utils/resources';
import { reportLinkRefusalMessage } from '../components/tasks/TaskReportLinksField';
import { TASK_SEARCH_STATUSES, taskRowsFromBoard, taskSearchUrl } from '../components/pickers/objectPickerData';
import './ReportsPage.css';

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || '/api';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The reports table's varchar widths (REPORT_TEXT_LIMITS on the server). */
export const REPORT_TITLE_MAX = 500;
export const REPORT_SUMMARY_MAX = 500;

export type ReportCreateVisibility = 'private' | 'shared';

export const REPORT_VISIBILITY_OPTIONS: ReadonlyArray<{ value: ReportCreateVisibility; label: string; help: string }> = [
  { value: 'private', label: 'Private', help: 'Only you, and anyone the board grants access to this Report, can read it.' },
  { value: 'shared', label: 'Shared', help: 'Everyone who can read its Project can read it; with no Project, everyone signed in to this board.' },
];

interface ProjectOption { id: string; name: string }
interface TaskOption { id: string; title: string }

/** The body POST /reports takes; the same fields the CLI and relayhall_report_create send. */
export interface ReportCreateBody {
  title: string;
  content: string;
  summary?: string;
  tags?: string[];
  project_id?: string;
  visibility: ReportCreateVisibility;
}

export function reportCreateBody(input: {
  title: string; content: string; summary: string; tags: string; projectId: string; visibility: ReportCreateVisibility;
}): ReportCreateBody {
  const tags = input.tags.split(',').map(tag => tag.trim()).filter(Boolean);
  return {
    title: input.title.trim(),
    content: input.content,
    ...(input.summary.trim() ? { summary: input.summary.trim() } : {}),
    ...(tags.length ? { tags: [...new Set(tags)] } : {}),
    ...(input.projectId ? { project_id: input.projectId } : {}),
    visibility: input.visibility,
  };
}

function useDebounced(value: string, delayMs: number) {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(value), delayMs);
    return () => window.clearTimeout(timer);
  }, [value, delayMs]);
  return settled;
}

/**
 * E1191 S-REPORT-CREATE: `/reports/new`. Files a standalone Report through
 * POST /reports (the route the CLI and `relayhall_report_create` use),
 * PRIVATE by default, with a Markdown body previewed by the shared
 * MarkdownHtml renderer (E1185; never a second renderer). An optional Task
 * link goes through the existing link door, POST /tasks/{id}/report-links,
 * after the Report exists, so it is decided exactly as "Link a Report" on the
 * Task page decides it. `?task=<uuid>` preselects that Task.
 */
export function ReportCreatePage() {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const requestedTask = searchParams.get('task') || '';
  const ids = { title: useId(), summary: useId(), content: useId(), project: useId(), tags: useId(), visibility: useId(), task: useId(), panel: useId() };
  const titleRef = useRef<HTMLInputElement | null>(null);
  const [title, setTitle] = useState('');
  const [summary, setSummary] = useState('');
  const [content, setContent] = useState('');
  const [projectId, setProjectId] = useState('');
  const [tags, setTags] = useState('');
  const [visibility, setVisibility] = useState<ReportCreateVisibility>('private');
  const [mode, setMode] = useState<'write' | 'preview'>('write');
  const [task, setTask] = useState<TaskOption | null>(null);
  const [taskSearch, setTaskSearch] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [linkRefusal, setLinkRefusal] = useState<{ reportId: string; message: string } | null>(null);
  // One key per filing attempt: a retry after a lost answer files nothing twice.
  const attempt = useRef<{ body: string; key: string } | null>(null);

  const projects = useQuery({
    queryKey: ['report-create-projects'],
    queryFn: async (): Promise<ProjectOption[]> => {
      const response = await authenticatedFetch(`${API_BASE_URL}/projects`);
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.success) throw new Error('Projects could not be loaded.');
      return Array.isArray(data.projects) ? data.projects : [];
    },
  });

  // A preselected Task (from "Write a Report" on a Task page) is read once so
  // the form can name it; an unreadable one is simply not preselected.
  useEffect(() => {
    if (!UUID.test(requestedTask)) return;
    let live = true;
    authenticatedFetch(`${API_BASE_URL}/tasks/${encodeURIComponent(requestedTask)}`)
      .then(response => response.ok ? response.json() : null)
      .then(data => {
        const read = data?.task;
        if (live && read?.id && typeof read.title === 'string') setTask({ id: read.id, title: read.title });
      })
      .catch(() => {});
    return () => { live = false; };
  }, [requestedTask]);

  const term = useDebounced(taskSearch.trim(), 250);
  const taskCandidates = useQuery({
    queryKey: ['report-create-task-candidates', term],
    enabled: !task && term.length >= 2,
    queryFn: async (): Promise<TaskOption[]> => {
      // E1237: the board's admitted-before-limit search (GET /tasks?q=&limit= limits first).
      const response = await authenticatedFetch(taskSearchUrl(term));
      const data = await response.json().catch(() => ({}));
      const rows = response.ok && data.success !== false ? taskRowsFromBoard(data, TASK_SEARCH_STATUSES) : null;
      if (!rows) throw new Error('Tasks could not be searched.');
      return rows;
    },
  });

  const create = async () => {
    if (saving) return;
    if (!title.trim()) { setError('Give the Report a title.'); titleRef.current?.focus(); return; }
    if (!content.trim()) { setError('Write the Report body.'); setMode('write'); return; }
    const body = reportCreateBody({ title, content, summary, tags, projectId, visibility });
    const serialized = JSON.stringify(body);
    if (attempt.current?.body !== serialized) attempt.current = { body: serialized, key: makeIdempotencyKey() };
    setSaving(true); setError('');
    try {
      const response = await authenticatedFetch(`${API_BASE_URL}/reports`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': attempt.current.key, 'X-RelayHall-Origin': 'dashboard' },
        body: serialized,
      });
      const data = await response.json().catch(() => ({}));
      const reportId = data?.report?.id;
      if (!response.ok || data.success === false || typeof reportId !== 'string') {
        setError(response.status === 403 ? 'You are not allowed to file Reports here.'
          : typeof data.error === 'string' && data.error ? data.error : 'The Report was not filed.');
        return;
      }
      attempt.current = null;
      if (task) {
        try {
          const linked = await authenticatedFetch(`${API_BASE_URL}/tasks/${encodeURIComponent(task.id)}/report-links`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reportId }),
          });
          const answer = await linked.json().catch(() => ({}));
          if (!linked.ok || answer.success === false) {
            setLinkRefusal({ reportId, message: reportLinkRefusalMessage(linked.status, answer) });
            return;
          }
        } catch {
          setLinkRefusal({ reportId, message: 'The Task link could not be sent.' });
          return;
        }
      }
      navigate(`/reports/${reportId}`);
    } catch {
      setError('The Report could not be sent. Check your connection and try again.');
    } finally {
      setSaving(false);
    }
  };

  const dirty = Boolean(title || summary || content || tags || projectId);
  const cancel = () => {
    if (dirty && !window.confirm('Discard this unsaved Report?')) return;
    navigate('/reports');
  };

  if (linkRefusal) {
    return <div className="reports-page report-create-page">
      <h1>Report filed</h1>
      <p role="alert" className="report-create-error">The Report was filed, but it was not linked to {task?.title ?? 'the Task'}: {linkRefusal.message}</p>
      <div className="report-create-actions">
        <Button variant="primary" onClick={() => navigate(`/reports/${linkRefusal.reportId}`)}>Open the Report</Button>
        {task ? <Button variant="secondary" onClick={() => navigate(`/tasks/${task.id}`)}>Open the Task</Button> : null}
      </div>
    </div>;
  }

  const visibilityHelp = REPORT_VISIBILITY_OPTIONS.find(option => option.value === visibility)?.help;
  const offered = (taskCandidates.data || []).slice(0, 20);
  return (
    <div className="reports-page report-create-page">
      <Link className="report-create-back" to="/reports"><ChevronLeft size={16} aria-hidden="true" /> Reports</Link>
      <h1>New Report</h1>
      <form className="report-create-form" aria-label="New Report" noValidate onSubmit={(event: React.FormEvent) => { event.preventDefault(); void create(); }}>
        <div className="form-group">
          <label htmlFor={ids.title}>Title</label>
          <input id={ids.title} ref={titleRef} className="form-input" value={title} maxLength={REPORT_TITLE_MAX} required aria-required="true" onChange={event => setTitle(event.target.value)} />
        </div>
        <div className="form-group">
          <label htmlFor={ids.summary}>Summary (optional)</label>
          <input id={ids.summary} className="form-input" value={summary} maxLength={REPORT_SUMMARY_MAX} onChange={event => setSummary(event.target.value)} />
        </div>
        <div className="form-group">
          <span className="report-create-label" id={`${ids.content}-label`}>Body (Markdown)</span>
          <SegmentedControl
            ariaLabel="Body view"
            value={mode}
            onChange={setMode}
            options={[{ value: 'write', label: 'Write' }, { value: 'preview', label: 'Preview' }]}
          />
          {mode === 'write'
            ? <textarea id={ids.content} aria-labelledby={`${ids.content}-label`} className="form-textarea form-textarea-lg report-create-body" value={content} required aria-required="true" onChange={event => setContent(event.target.value)} />
            : <div id={ids.panel} className="report-create-preview" aria-label="Body preview">
              {content.trim() ? <MarkdownHtml className="report-markdown" html={renderMarkdownSafe(content)} /> : <p className="report-create-hint">Nothing to preview yet.</p>}
            </div>}
        </div>
        <div className="report-create-row">
          <div className="form-group">
            <label htmlFor={ids.project}>Project (optional)</label>
            <Select id={ids.project} value={projectId} onChange={event => setProjectId(event.target.value)} disabled={projects.isLoading}>
              <option value="">No Project</option>
              {(projects.data || []).map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
            </Select>
            {projects.isError ? <p className="report-create-hint" role="alert">Projects could not be loaded; the Report can still be filed without one.</p> : null}
          </div>
          <div className="form-group">
            <label htmlFor={ids.visibility}>Visibility</label>
            <Select id={ids.visibility} value={visibility} aria-describedby={`${ids.visibility}-help`} onChange={event => setVisibility(event.target.value as ReportCreateVisibility)}>
              {REPORT_VISIBILITY_OPTIONS.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
            </Select>
            <p id={`${ids.visibility}-help`} className="report-create-hint">{visibilityHelp}</p>
          </div>
        </div>
        <div className="form-group">
          <label htmlFor={ids.tags}>Tags (optional, comma separated)</label>
          <input id={ids.tags} className="form-input" value={tags} onChange={event => setTags(event.target.value)} />
        </div>
        <fieldset className="report-create-task">
          <legend>Link to a Task (optional)</legend>
          {task ? <p className="report-create-chosen">
            <span>Will be linked to <Link className="report-create-inline-link" to={`/tasks/${task.id}`}>{task.title}</Link></span>
            <Button variant="secondary" size="compact" ariaLabel={`Do not link ${task.title}`} onClick={() => { setTask(null); setTaskSearch(''); }}>Remove</Button>
          </p> : <>
            <label htmlFor={ids.task}>Find a Task</label>
            <input id={ids.task} type="search" className="form-input" autoComplete="off" value={taskSearch} onChange={event => setTaskSearch(event.target.value)} />
            {term.length < 2 ? <p className="report-create-hint">Type at least two characters of a title or id. The link is checked by the Task's own rules when the Report is filed.</p>
              : taskCandidates.isLoading ? <p className="report-create-hint" role="status">Searching…</p>
                : taskCandidates.isError ? <p className="report-create-hint" role="alert">Tasks could not be searched.</p>
                  : offered.length ? <ul className="report-create-task-list" aria-label="Matching Tasks">{offered.map(candidate => <li key={candidate.id}>
                    <span>{candidate.title} <code>{String(candidate.id).slice(0, 8)}</code></span>
                    <Button variant="secondary" size="compact" ariaLabel={`Choose ${candidate.title}`} onClick={() => setTask({ id: candidate.id, title: candidate.title })}>Choose</Button>
                  </li>)}</ul>
                    : <p className="report-create-hint" role="status">No matching Tasks you can read.</p>}
          </>}
        </fieldset>
        {error ? <p className="report-create-error" role="alert">{error}</p> : null}
        <div className="report-create-actions">
          <Button type="submit" variant="primary" disabled={saving}>{saving ? 'Filing…' : 'File Report'}</Button>
          <Button variant="secondary" disabled={saving} onClick={cancel}>Cancel</Button>
        </div>
      </form>
    </div>
  );
}

export default ReportCreatePage;
