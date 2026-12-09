import React, { useState, useEffect, useCallback, useId, useMemo, useRef } from 'react';
import { useNavigate, useSearchParams, Link } from 'react-router-dom';
import { Check, ChevronDown, ClipboardList, Filter, Folder, Inbox, Pin, Plus, Search, X } from 'lucide-react';
import { Button } from '../components/Button';
import { IconButton } from '../components/ui/IconButton';
import { PageHeader } from '../components/ui/PageHeader';
import { authenticatedFetch } from '../utils/auth';
import './ReportsPage.css';
import { isIntentionalAbort } from '../utils/fetchAbort';
import { formatDate } from '../utils/dateFormat';
import { projectPath } from '../utils/projectRoutes';
import { ReportVisibilityBadge } from '../components/reports/ReportVisibilityBadge';

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || '/api';

interface Report {
  id: string;
  title: string;
  /** Absent: the index asks for `fields=summary` (E1191); the reader fetches the body. */
  content?: string;
  summary: string | null;
  tags: string[];
  project_id: string | null;
  project_name?: string | null;
  task_ids: string[];
  /** Free-form label the CALLER supplied. Unverified and spoofable - never the
   * attribution (card 91599cd2). */
  author: string | null;
  /** The verified attribution: the identity the server resolved when the
   * Report was filed. Null means the Report has none. */
  author_actor_name: string | null;
  handover: ReportHandover | null;
  visibility?: string;
  pinned: boolean;
  deleted_at?: string | null;
  created_at: string;
  updated_at: string;
  via_gateway_service_id?: string | null;
  via_gateway_slug?: string | null;
  last_updated_via_gateway_service_id?: string | null;
  last_updated_via_gateway_slug?: string | null;
}

interface ReportHandover {
  schema_version: 1;
  decisions: string[];
  assumptions: string[];
  alternatives_rejected: string[];
  unresolved_questions: string[];
}

interface Project {
  id: string;
  name: string;
}

const timeAgo = (dateStr: string): string => {
  const d = new Date(dateStr);
  const now = new Date();
  const diffMs = now.getTime() - d.getTime();
  const mins = Math.floor(diffMs / 60000);
  const hours = Math.floor(mins / 60);
  const days = Math.floor(hours / 24);
  if (days > 0) return `${days}d ago`;
  if (hours > 0) return `${hours}h ago`;
  if (mins > 0) return `${mins}m ago`;
  return 'Just now';
};

export const ReportsPage: React.FC = () => {
  const [reports, setReports] = useState<Report[]>([]);
  const [total, setTotal] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [projects, setProjects] = useState<Project[]>([]);
  const [allTags, setAllTags] = useState<string[]>([]);

  const [searchParams, setSearchParams] = useSearchParams();
  const [searchQuery, setSearchQuery] = useState(searchParams.get('q') || '');
  const [activeTag, setActiveTag] = useState(searchParams.get('tag') || '');
  const [activeProject, setActiveProject] = useState(searchParams.get('project') || '');
  const [includeDeleted, setIncludeDeleted] = useState(searchParams.get('include_deleted') === 'true');
  const [projectMenuOpen, setProjectMenuOpen] = useState(false);
  const [projectSearchQuery, setProjectSearchQuery] = useState('');
  const [projectActiveIndex, setProjectActiveIndex] = useState(0);

  const projectFilterRef = useRef<HTMLDivElement>(null);
  const projectTriggerRef = useRef<HTMLButtonElement>(null);
  const projectSearchInputRef = useRef<HTMLInputElement>(null);
  const projectListRef = useRef<HTMLUListElement>(null);
  const projectListboxId = useId();

  const navigate = useNavigate();

  // Fetch projects for the filter dropdown. Reports outlive project
  // archival, so archived projects must stay filterable here — the API's
  // default listing excludes them.
  useEffect(() => {
    authenticatedFetch(`${API_BASE_URL}/projects?includeArchived=true`)
      .then(res => res.ok ? res.json() : null)
      .then(data => {
        if (data?.success && data.projects) {
          setProjects(data.projects);
        }
      })
      .catch(() => {});
  }, []);

  const fetchReports = useCallback(async (offset = 0, append = false) => {
    if (append) setLoadingMore(true);
    else setLoading(true);

    try {
      const params = new URLSearchParams();
      params.set('limit', '10');
      params.set('offset', String(offset));
      // E1191 (S-PERF-REPORTS): the cards show the title and the summary, never the body.
      params.set('fields', 'summary');
      if (searchQuery) params.set('q', searchQuery);
      if (activeTag) params.set('tags', activeTag);
      if (activeProject) params.set('project_id', activeProject);
      if (includeDeleted) params.set('include_deleted', 'true');

      const response = await authenticatedFetch(`${API_BASE_URL}/reports?${params.toString()}`);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json();

      if (data.reports) {
        // Collect all unique tags from loaded reports
        const newReports = append ? [...reports, ...data.reports] : data.reports;
        setReports(newReports);
        setTotal(data.total || 0);
        setHasMore(data.hasMore || false);

        // Build tag list from all loaded reports
        const tags = new Set<string>();
        newReports.forEach((r: Report) => r.tags?.forEach((t: string) => tags.add(t)));
        setAllTags(Array.from(tags).sort());
      }
    } catch (err) {
      if (!isIntentionalAbort(err)) console.error('Failed to fetch reports:', err);
    } finally {
      setLoading(false);
      setLoadingMore(false);
    }
  }, [searchQuery, activeTag, activeProject, includeDeleted, reports]);

  // Initial load and when filters change
  useEffect(() => {
    fetchReports(0, false);
    // Update URL params
    const params = new URLSearchParams();
    if (searchQuery) params.set('q', searchQuery);
    if (activeTag) params.set('tag', activeTag);
    if (activeProject) params.set('project', activeProject);
    if (includeDeleted) params.set('include_deleted', 'true');
    setSearchParams(params, { replace: true });
  }, [searchQuery, activeTag, activeProject, includeDeleted]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleSearch = (e: React.FormEvent) => {
    e.preventDefault();
    // searchQuery state change triggers useEffect above
  };

  const handleTagClick = (tag: string) => {
    setActiveTag(activeTag === tag ? '' : tag);
  };

  const selectedProject = useMemo(
    () => projects.find((p) => p.id === activeProject) ?? null,
    [projects, activeProject],
  );

  const projectOptions = useMemo(() => {
    const needle = projectSearchQuery.trim().toLowerCase();
    const matching = projects
      .filter((p) => !needle || p.name.toLowerCase().includes(needle))
      .map((p) => ({ id: p.id, name: p.name }));
    return needle ? matching : [{ id: '', name: 'All projects' }, ...matching];
  }, [projects, projectSearchQuery]);

  const activeProjectOptionId =
    projectMenuOpen && projectActiveIndex >= 0 && projectOptions[projectActiveIndex]
      ? `${projectListboxId}-opt-${projectActiveIndex}`
      : undefined;

  useEffect(() => {
    if (!projectMenuOpen) {
      setProjectSearchQuery('');
      return undefined;
    }
    const timer = window.setTimeout(() => {
      projectSearchInputRef.current?.focus();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [projectMenuOpen]);

  useEffect(() => {
    if (!projectMenuOpen) return undefined;
    const handlePointerDown = (event: MouseEvent | PointerEvent) => {
      if (projectFilterRef.current && !projectFilterRef.current.contains(event.target as Node)) {
        setProjectMenuOpen(false);
      }
    };
    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('mousedown', handlePointerDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('mousedown', handlePointerDown);
    };
  }, [projectMenuOpen]);

  useEffect(() => {
    if (!projectMenuOpen || projectActiveIndex < 0) return;
    const activeEl = document.getElementById(`${projectListboxId}-opt-${projectActiveIndex}`);
    activeEl?.scrollIntoView?.({ block: 'nearest' });
  }, [projectMenuOpen, projectActiveIndex, projectListboxId]);

  const openProjectMenu = (preferLast = false) => {
    setProjectSearchQuery('');
    const baseOptions = [{ id: '', name: 'All projects' }, ...projects];
    if (preferLast) {
      setProjectActiveIndex(baseOptions.length - 1);
    } else {
      const selectedIdx = baseOptions.findIndex((opt) => opt.id === activeProject);
      setProjectActiveIndex(selectedIdx >= 0 ? selectedIdx : 0);
    }
    setProjectMenuOpen(true);
  };

  const toggleProjectMenu = () => {
    if (projectMenuOpen) {
      setProjectMenuOpen(false);
    } else {
      openProjectMenu(false);
    }
  };

  const selectProject = (projectId: string) => {
    setActiveProject(projectId);
    setProjectMenuOpen(false);
    setProjectSearchQuery('');
    projectTriggerRef.current?.focus();
  };

  const clearProjectFilter = () => {
    setActiveProject('');
    setProjectMenuOpen(false);
    setProjectSearchQuery('');
    projectTriggerRef.current?.focus();
  };

  const handleProjectSearchChange = (nextQuery: string) => {
    setProjectSearchQuery(nextQuery);
    const needle = nextQuery.trim().toLowerCase();
    const matching = projects.filter((p) => !needle || p.name.toLowerCase().includes(needle));
    const nextOptions = needle ? matching : [{ id: '', name: 'All projects' }, ...matching];
    if (nextOptions.length === 0) {
      setProjectActiveIndex(-1);
    } else if (!needle && activeProject) {
      const selectedIdx = nextOptions.findIndex((opt) => opt.id === activeProject);
      setProjectActiveIndex(selectedIdx >= 0 ? selectedIdx : 0);
    } else {
      setProjectActiveIndex(0);
    }
  };

  const handleProjectTriggerKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (!projectMenuOpen) openProjectMenu(false);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (!projectMenuOpen) openProjectMenu(true);
    } else if (event.key === 'Escape' && projectMenuOpen) {
      event.preventDefault();
      event.stopPropagation();
      setProjectMenuOpen(false);
    }
  };

  const handleProjectMenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setProjectMenuOpen(false);
      projectTriggerRef.current?.focus();
      return;
    }
    if (event.key === 'Tab') {
      setProjectMenuOpen(false);
      return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (projectOptions.length === 0) return;
      setProjectActiveIndex((prev) => (prev < 0 ? 0 : Math.min(projectOptions.length - 1, prev + 1)));
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (projectOptions.length === 0) return;
      setProjectActiveIndex((prev) => (prev < 0 ? projectOptions.length - 1 : Math.max(0, prev - 1)));
      return;
    }
    if (event.key === 'Home') {
      event.preventDefault();
      if (projectOptions.length > 0) setProjectActiveIndex(0);
      return;
    }
    if (event.key === 'End') {
      event.preventDefault();
      if (projectOptions.length > 0) setProjectActiveIndex(projectOptions.length - 1);
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      event.stopPropagation();
      const target = projectActiveIndex >= 0 ? projectOptions[projectActiveIndex] : undefined;
      if (target) {
        selectProject(target.id);
      }
    }
  };

  const clearFilters = () => {
    setSearchQuery('');
    setActiveTag('');
    setActiveProject('');
    setProjectMenuOpen(false);
    setProjectSearchQuery('');
    setIncludeDeleted(false);
  };

  const hasActiveFilters = Boolean(searchQuery || activeTag || activeProject || includeDeleted);

  return (
    <div className="reports-page fade-in">
      <PageHeader
        icon={<ClipboardList size={24} aria-hidden="true" />}
        title="Reports"
        meta={<span className="reports-page-count">{total} report{total !== 1 ? 's' : ''}</span>}
        className="reports-page-header"
        actionsClassName="reports-page-actions"
        primaryAction={
          <Button
            variant="primary"
            size="compact"
            icon={<Plus size={16} />}
            onClick={() => navigate('/reports/new')}
          >
            New Report
          </Button>
        }
      />

      {/* Search & Filters */}
      <div className="reports-filters">
        <form className="reports-search-form" onSubmit={handleSearch}>
          <div className="reports-search-wrapper">
            <Search size={16} className="reports-search-icon" />
            <input
              type="text"
              className="reports-search-input"
              placeholder="Search reports..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
            {searchQuery && (
              <button
                type="button"
                className="reports-search-clear"
                onClick={() => setSearchQuery('')}
              >
                <X size={16} />
              </button>
            )}
          </div>
        </form>

        <div className="reports-filter-row">
          {/* Project filter */}
          <div className="reports-project-filter" ref={projectFilterRef}>
            <button
              ref={projectTriggerRef}
              type="button"
              className={`reports-project-filter-trigger${activeProject ? ' reports-project-filter-trigger--active reports-project-filter-trigger--clearable' : ''}`}
              aria-label="Filter by project"
              aria-expanded={projectMenuOpen}
              aria-haspopup="listbox"
              aria-controls={projectMenuOpen ? projectListboxId : undefined}
              onClick={toggleProjectMenu}
              onKeyDown={handleProjectTriggerKeyDown}
            >
              <Filter size={16} aria-hidden="true" />
              <span className="reports-project-filter-label">
                {selectedProject ? selectedProject.name : (activeProject ? 'Selected project' : 'All projects')}
              </span>
              <ChevronDown size={16} className="reports-project-filter-chevron" aria-hidden="true" />
            </button>
            {activeProject && (
              <IconButton
                className="reports-project-filter-clear"
                variant="secondary"
                ariaLabel="Clear project filter"
                icon={<X size={16} aria-hidden="true" />}
                onClick={clearProjectFilter}
              />
            )}
            {projectMenuOpen && (
              <div className="reports-project-filter-menu" onKeyDown={handleProjectMenuKeyDown}>
                <div className="reports-project-filter-search">
                  <Search size={16} className="reports-project-filter-search-icon" aria-hidden="true" />
                  <input
                    ref={projectSearchInputRef}
                    type="text"
                    className="reports-project-filter-search-input"
                    placeholder="Search projects..."
                    aria-label="Search projects"
                    aria-controls={projectListboxId}
                    aria-activedescendant={activeProjectOptionId}
                    value={projectSearchQuery}
                    onChange={(e) => handleProjectSearchChange(e.target.value)}
                    onClick={(e) => e.stopPropagation()}
                  />
                  {projectSearchQuery && (
                    <IconButton
                      className="reports-project-filter-search-clear"
                      variant="ghost"
                      ariaLabel="Clear project search"
                      icon={<X size={16} aria-hidden="true" />}
                      onClick={(e) => {
                        e.stopPropagation();
                        handleProjectSearchChange('');
                        projectSearchInputRef.current?.focus();
                      }}
                    />
                  )}
                </div>
                <ul
                  id={projectListboxId}
                  ref={projectListRef}
                  role="listbox"
                  aria-label="Projects"
                  className="reports-project-filter-list"
                >
                  {projectOptions.length === 0 ? (
                    <li className="reports-project-filter-empty">No matching projects</li>
                  ) : (
                    projectOptions.map((option, index) => {
                      const isSelected = option.id === activeProject;
                      const isActive = index === projectActiveIndex;
                      return (
                        <li
                          key={option.id || '__all__'}
                          id={`${projectListboxId}-opt-${index}`}
                          role="option"
                          aria-selected={isSelected}
                          className={`reports-project-filter-option${isSelected ? ' reports-project-filter-option--selected' : ''}${isActive ? ' reports-project-filter-option--active' : ''}`}
                          onMouseDown={(e) => e.preventDefault()}
                          onMouseEnter={() => setProjectActiveIndex(index)}
                          onClick={() => selectProject(option.id)}
                        >
                          <span className="reports-project-filter-option-label">{option.name}</span>
                          {isSelected && (
                            <Check size={16} className="reports-project-filter-option-check" aria-hidden="true" />
                          )}
                        </li>
                      );
                    })
                  )}
                </ul>
              </div>
            )}
          </div>

          <label className="reports-deleted-toggle">
            <input
              type="checkbox"
              checked={includeDeleted}
              onChange={(e) => setIncludeDeleted(e.target.checked)}
            />
            <span>Include deleted</span>
          </label>

          {/* Tag pills */}
          {allTags.length > 0 && (
            <div className="reports-tag-filters">
              {allTags.map((tag) => (
                <button
                  key={tag}
                  className={`reports-tag-pill ${activeTag === tag ? 'reports-tag-pill--active' : ''}`}
                  onClick={() => handleTagClick(tag)}
                >
                  {tag}
                </button>
              ))}
            </div>
          )}

          {hasActiveFilters && (
            <button className="reports-clear-filters" onClick={clearFilters}>
              <X size={16} />
              Clear filters
            </button>
          )}
        </div>
      </div>

      {/* Reports List */}
      {loading ? (
        <div className="reports-loading">
          <div className="reports-spinner" />
          <p>Loading reports...</p>
        </div>
      ) : reports.length === 0 ? (
        <div className="reports-empty">
          <span className="reports-empty-icon"><Inbox size={16} aria-hidden="true" /></span>
          <p>{hasActiveFilters ? 'No reports match your filters' : 'No reports yet'}</p>
          {hasActiveFilters && (
            <button className="reports-clear-btn" onClick={clearFilters}>Clear filters</button>
          )}
        </div>
      ) : (
        <div className="reports-list">
          {reports.map((report) => (
            <article
              key={report.id}
              className={`report-card ${report.pinned ? 'report-card-pinned' : ''}`}
            >
              <div className="report-card-header">
                <div className="report-card-title-row">
                  {report.pinned && <span className="report-pin-icon"><Pin size={16} aria-hidden="true" /></span>}
                  {/* E1191 S-LINKS: the title is the card's one real link; its
                      stretched hit area covers the card, so middle-click, new
                      tab and copy link work anywhere on it. */}
                  <h2 className="report-card-title">
                    <Link
                      className="report-card-link"
                      to={report.deleted_at ? `/reports/${report.id}?include_deleted=true` : `/reports/${report.id}`}
                    >
                      {report.title}
                    </Link>
                  </h2>
                </div>
                {report.deleted_at && (
                  <span className="report-card-deleted-badge">Deleted</span>
                )}
              </div>

              {report.summary && (
                <p className="report-card-summary">{report.summary}</p>
              )}

              {report.handover && (
                <div className="report-handover-badge">Structured handover</div>
              )}

              <div className="report-card-footer">
                <div className="report-card-tags">
                  {report.tags?.map((tag) => (
                    <span key={tag} className="report-card-tag">{tag}</span>
                  ))}
                </div>
                <div className="report-card-meta">
                  <ReportVisibilityBadge visibility={report.visibility} projectId={report.project_id} />
                  {report.project_name && (
                    <Link
                      to={report.project_id ? projectPath(report.project_id) : `/projects?open=${encodeURIComponent(report.project_name)}`}
                      className="report-card-project report-card-project-link"
                      onClick={(e) => e.stopPropagation()}
                      title={`View project: ${report.project_name}`}
                    >
                      <Folder size={16} aria-hidden="true" /> {report.project_name}
                    </Link>
                  )}
                  <span className="report-card-author">
                    {report.author_actor_name ?? 'Unattributed'}
                  </span>
                  {report.via_gateway_service_id && (
                    <span className="report-via-gateway-badge">
                      via gateway ({report.via_gateway_slug ?? 'gateway'})
                    </span>
                  )}
                  {report.last_updated_via_gateway_service_id && (
                    !report.via_gateway_service_id
                    || report.last_updated_via_gateway_service_id !== report.via_gateway_service_id
                    || report.updated_at !== report.created_at
                  ) && (
                    <span className="report-via-gateway-badge">
                      Edited via gateway ({report.last_updated_via_gateway_slug ?? 'gateway'})
                    </span>
                  )}
                  <time
                    className="report-card-time"
                    dateTime={report.created_at}
                    title={formatDate(report.created_at)}
                  >
                    {timeAgo(report.created_at)}
                    <span className="sr-only">, {formatDate(report.created_at)}</span>
                  </time>
                </div>
              </div>
            </article>
          ))}
        </div>
      )}

      {/* Load More */}
      {hasMore && !loading && (
        <div className="reports-load-more">
          <button
            className="reports-load-more-btn"
            onClick={() => fetchReports(reports.length, true)}
            disabled={loadingMore}
          >
            {loadingMore ? (
              <>
                <div className="reports-btn-spinner" />
                Loading...
              </>
            ) : (
              'Load More'
            )}
          </button>
        </div>
      )}
    </div>
  );
};
