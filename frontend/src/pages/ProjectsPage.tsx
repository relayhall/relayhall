import { authenticatedFetch } from '../utils/auth';
import React, { useState, useEffect, useCallback, useRef } from 'react';
import { AlertTriangle, Folder, Lock, Plus, Search } from 'lucide-react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Project, CreateProjectInput, OwnerGroupChoice } from '../types/project';
import { useMyPrincipal } from '../hooks/usePrincipals';
import { mayChangeRoles } from '../utils/administratorSession';
import { useStepUpRetry } from '../components/access/useStepUpRetry';
import { sendWithStepUpRetry } from '../utils/stepUpChallenge';
import { ProjectCard } from '../components/projects/ProjectCard';
import { CreateProjectModal } from '../components/projects/CreateProjectModal';
import { projectPath } from '../utils/projectRoutes';
import { Button } from '../components/Button';
import { PageHeader } from '../components/ui/PageHeader';
import { useWebSocket } from '../hooks/useWebSocket';
import './ProjectsPage.css';
import { isIntentionalAbort } from '../utils/fetchAbort';

type SortOption = 'name' | 'progress' | 'activity';

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || '/api';

export const ProjectsPage: React.FC = () => {
  const [projects, setProjects] = useState<Project[]>([]);
  const [filteredProjects, setFilteredProjects] = useState<Project[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [showCreateModal, setShowCreateModal] = useState(false);
  // AZ-A12 clauses 10(b) and 12: the create form's Group owner selector, for
  // root and administrator sessions only (the deciders of a Group transfer).
  const { me, scopes } = useMyPrincipal();
  const mayChooseGroupOwner = mayChangeRoles(me?.role ?? null, scopes);
  const [ownerGroups, setOwnerGroups] = useState<OwnerGroupChoice[]>([]);
  const [createError, setCreateError] = useState<string | null>(null);
  const { askForToken: askForOwnerToken, retryDialog: ownerStepUpDialog } = useStepUpRetry(
    'Confirm it is you to create this Project owned by the selected Group.');
  const { askForToken: askForRetryToken, retryDialog: retryStepUpDialog } = useStepUpRetry();
  const fetchGeneration = useRef(0);
  const [searchQuery, setSearchQuery] = useState('');
  const [sortBy, setSortBy] = useState<SortOption>('activity');
  const [showFilters, setShowFilters] = useState(false);
  const [statusFilter, setStatusFilter] = useState<string[]>(['active']);
  const [showSecretProjects, setShowSecretProjects] = useState(false);
  const { subscribe, connected } = useWebSocket();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  
  // Real-time project updates via WebSocket
  const handleProjectCreated = useCallback((msg: { project: Project }) => {
    setProjects(prev => {
      if (prev.some(p => p.id === msg.project.id)) return prev;
      return [...prev, msg.project];
    });
  }, []);
  
  const handleProjectUpdated = useCallback((msg: { project: Project }) => {
    setProjects(prev => prev.map(p => p.id === msg.project.id ? msg.project : p));
  }, []);
  
  const handleProjectRemoved = useCallback((msg: { id: string }) => {
    setProjects(prev => prev.filter(p => p.id !== msg.id));
  }, []);
  
  useEffect(() => {
    const unsubs = [
      subscribe('project.created', handleProjectCreated),
      subscribe('project.updated', handleProjectUpdated),
      subscribe('project.archived', handleProjectRemoved),
    ];
    return () => unsubs.forEach(fn => fn());
  }, [subscribe, handleProjectCreated, handleProjectUpdated, handleProjectRemoved]);
  
  // Load projects from API
  useEffect(() => {
    fetchProjects();
  }, []);
  
  // The retired `?open=<id or name>` address (old bookmarks, and links that
  // only know a Project's name) now REDIRECTS to the Project's own page,
  // replacing this history entry so Back skips the list. A value that names
  // no Project this reader can see leaves the list in place, as before.
  useEffect(() => {
    const openProject = searchParams.get('open');
    if (!openProject || loading) return;
    const match = projects.find(p => p.name === openProject || p.id === openProject);
    if (match) {
      navigate(projectPath(match.id), { replace: true });
    } else {
      searchParams.delete('open');
      setSearchParams(searchParams, { replace: true });
    }
  }, [projects, searchParams, loading, navigate, setSearchParams]);
  
  const fetchProjects = useCallback(async () => {
    const generation = ++fetchGeneration.current;
    try {
      // includeArchived: the API's default listing excludes archived projects,
      // but this page has an "archived" status filter that must show them.
      const response = await authenticatedFetch(`${API_BASE_URL}/projects?includeStats=true&includeHidden=true&includeArchived=true`);
      const data = await response.json();
      if (generation !== fetchGeneration.current) return;
      if (data.success && Array.isArray(data.projects)) {
        setProjects(data.projects);
        setError(null);
      } else {
        setProjects([]);
        setError(data.error || 'Failed to load projects');
      }
    } catch (err) {
      if (generation !== fetchGeneration.current) return;
      if (!isIntentionalAbort(err)) console.error('Failed to fetch projects:', err);
      setProjects([]);
      setError('Failed to connect to server');
    } finally {
      if (generation === fetchGeneration.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    const unsubscribe = subscribe('project.authority_changed', () => { void fetchProjects(); });
    const onFocus = () => { void fetchProjects(); };
    if (typeof window === 'undefined') return;
    window.addEventListener('focus', onFocus);
    return () => { unsubscribe(); window.removeEventListener('focus', onFocus); };
  }, [subscribe, fetchProjects]);
  useEffect(() => { if (connected) void fetchProjects(); }, [connected, fetchProjects]);
  
  // Filter and sort projects
  useEffect(() => {
    // Include hidden projects only when Show Secret toggle is on
    let filtered = projects.filter(p => showSecretProjects ? true : !p.is_hidden);
    
    // Status filter
    if (statusFilter.length > 0) {
      filtered = filtered.filter(p => statusFilter.includes(p.status));
    }
    
    // Search filter
    if (searchQuery.trim()) {
      const query = searchQuery.toLowerCase();
      filtered = filtered.filter(p => 
        p.name.toLowerCase().includes(query) ||
        p.description?.toLowerCase().includes(query)
      );
    }
    
    // Sort
    filtered = [...filtered].sort((a, b) => {
      switch (sortBy) {
        case 'name':
          return a.name.localeCompare(b.name);
        
        case 'progress': {
          const progressA = a.stats && a.stats.total_tasks > 0
            ? a.stats.completed_tasks / a.stats.total_tasks
            : 0;
          const progressB = b.stats && b.stats.total_tasks > 0
            ? b.stats.completed_tasks / b.stats.total_tasks
            : 0;
          return progressB - progressA;
        }
        
        case 'activity': {
          const dateA = a.stats?.last_activity || a.updated_at;
          const dateB = b.stats?.last_activity || b.updated_at;
          return new Date(dateB).getTime() - new Date(dateA).getTime();
        }
        
        default:
          return 0;
      }
    });
    
    setFilteredProjects(filtered);
  }, [projects, searchQuery, sortBy, statusFilter, showSecretProjects]);
  
  useEffect(() => {
    if (!showCreateModal || !mayChooseGroupOwner) { setOwnerGroups([]); return; }
    let active = true;
    (async () => {
      try {
        const response = await authenticatedFetch(`${API_BASE_URL}/groups`);
        const data = await response.json().catch(() => null);
        if (!active || !response.ok || !Array.isArray(data?.groups)) return;
        const enabled = (data.groups as Array<{ id: string; name: string; featured?: boolean; ownershipStatus?: string | null }>)
          .filter(group => group.ownershipStatus === 'active')
          .map(group => ({ id: group.id, name: group.name, featured: Boolean(group.featured) }))
          .sort((a, b) => Number(b.featured) - Number(a.featured) || a.name.localeCompare(b.name));
        setOwnerGroups(enabled);
      } catch {
        if (active) setOwnerGroups([]);
      }
    })();
    return () => { active = false; };
  }, [showCreateModal, mayChooseGroupOwner]);

  const handleCreateProject = async (projectData: CreateProjectInput) => {
    setCreateError(null);
    try {
      const { ownerGroupId, ...fields } = projectData;
      let data: any;
      if (ownerGroupId) {
        // AZ-A12 clause 10(b): create + transfer in one transaction, with a
        // step-up bound to (ownership.transfer, the id allocated here).
        const projectId = crypto.randomUUID();
        const binding = { action: 'ownership.transfer', targetId: projectId };
        const token = await askForOwnerToken(binding);
        if (!token) return;
        const send = (stepUpToken: string) => authenticatedFetch(`${API_BASE_URL}/projects`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...fields, ownerPrincipalId: ownerGroupId, projectId, stepUpToken }),
        });
        data = (await sendWithStepUpRetry(send, token, binding, askForRetryToken)).body;
      } else {
        const response = await authenticatedFetch(`${API_BASE_URL}/projects`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(fields)
        });
        data = await response.json();
      }
      if (data?.success) {
        setProjects([...projects, data.project]);
        setShowCreateModal(false);
      } else if (ownerGroupId) {
        setCreateError(typeof data?.message === 'string' ? data.message : 'The Project could not be created.');
      }
    } catch (error) {
      console.error('Failed to create project:', error);
    }
  };
  
  // A Project opens as its own page (E792), never a window over this list.
  const handleProjectClick = (projectId: string) => {
    navigate(projectPath(projectId));
  };
  
  const handleViewTasks = (projectName: string) => {
    // Navigate to tasks page with project filter
    navigate(`/tasks?project=${encodeURIComponent(projectName)}`);
  };
  
  const toggleStatusFilter = (status: string) => {
    setStatusFilter(prev => 
      prev.includes(status)
        ? prev.filter(s => s !== status)
        : [...prev, status]
    );
  };
  
  if (loading) {
    return (
      <div className="page-loading">
        <div className="loading-spinner projects-page-loading-spinner" />
        <span>Loading projects...</span>
      </div>
    );
  }
  
  if (error) {
    return (
      <div className="projects-page-loading">
        <div className="error-message"><AlertTriangle size={16} aria-hidden="true" /> {error}</div>
        <button className="retry-btn projects-page-retry-btn" onClick={() => { setLoading(true); setError(null); fetchProjects(); }}>
          Retry
        </button>
      </div>
    );
  }
  
  return (
    <div className="projects-page fade-in">
      <PageHeader
        chromeClearance
        icon={<Folder size={16} aria-hidden="true" />}
        title="Projects"
        meta={
          <>
            {filteredProjects.length} project{filteredProjects.length !== 1 ? 's' : ''}
            {searchQuery && ` matching "${searchQuery}"`}
          </>
        }
        className="projects-page-header"
        titleClassName="projects-page-header-title"
        actionsClassName="projects-page-header-actions"
        filters={{
          open: showFilters,
          onToggle: () => setShowFilters((prev) => !prev),
          panelId: 'projects-filters-drawer',
          activeCount:
            (searchQuery ? 1 : 0) +
            (sortBy !== 'activity' ? 1 : 0) +
            (statusFilter.length !== 1 || statusFilter[0] !== 'active' ? 1 : 0) +
            (showSecretProjects ? 1 : 0),
          activeChips: [
            ...(searchQuery ? [{ id: 'search', label: `Search: ${searchQuery}`, onRemove: () => setSearchQuery('') }] : []),
            ...(statusFilter.includes('archived') ? [{ id: 'archived', label: 'Status: archived', onRemove: () => toggleStatusFilter('archived') }] : []),
            ...(showSecretProjects ? [{ id: 'secret', label: 'Secret projects', onRemove: () => setShowSecretProjects(false) }] : []),
          ],
          onClearAll: () => {
            setSearchQuery('');
            setSortBy('activity');
            setStatusFilter(['active']);
            setShowSecretProjects(false);
          },
          children: (
            <>
              <div className="projects-page-controls">
                <div className="projects-search projects-page-projects-search">
                  <Search size={16} className="search-icon" />
                  <input
                    type="text"
                    aria-label="Search projects"
                    placeholder="Search projects..."
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    className="search-input"
                  />
                </div>
                <div className="projects-sort projects-page-projects-sort">
                  <label htmlFor="sort-select">Sort by:</label>
                  <select
                    id="sort-select"
                    value={sortBy}
                    onChange={(e) => setSortBy(e.target.value as SortOption)}
                    className="sort-select"
                  >
                    <option value="activity">Last activity</option>
                    <option value="name">Name</option>
                    <option value="progress">Progress</option>
                  </select>
                </div>
              </div>
              <div className="projects-filters">
                <div className="filter-group">
                  <label>Status:</label>
                  <div className="filter-options">
                    {['active', 'archived'].map(status => (
                      <button
                        key={status}
                        type="button"
                        className={`filter-option projects-page-filter-option ${statusFilter.includes(status) ? 'filter-option--active' : ''}`}
                        onClick={() => toggleStatusFilter(status)}
                      >
                        {status}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="filter-group">
                  <label>Secret:</label>
                  <div className="filter-options">
                    <button
                      type="button"
                      className={`filter-option projects-page-filter-option filter-secret ${showSecretProjects ? 'filter-option--active' : ''}`}
                      onClick={() => setShowSecretProjects(!showSecretProjects)}
                    >
                      <Lock size={16} aria-hidden="true" /> Show Secret
                    </button>
                  </div>
                </div>
              </div>
            </>
          ),
        }}
        primaryAction={
          <Button
            onClick={() => setShowCreateModal(true)}
            variant="primary"
            icon={<Plus size={16} />}
          >
            New Project
          </Button>
        }
      />
      
      {/* Projects Grid */}
      {filteredProjects.length === 0 ? (
        <div className="projects-empty">
          <p>No projects found</p>
          {searchQuery && <p className="empty-hint">Try adjusting your search or filters</p>}
          {!searchQuery && projects.length === 0 && (
            <Button
              onClick={() => setShowCreateModal(true)}
              variant="primary"
              icon={<Plus size={16} />}
            >
              Create Your First Project
            </Button>
          )}
        </div>
      ) : (
        <div className="projects-grid projects-page-projects-grid">
          {filteredProjects.map(project => (
            <ProjectCard
              key={project.id}
              project={project}
              to={projectPath(project.id)}
              onClick={() => handleProjectClick(project.id)}
              onViewTasks={handleViewTasks}
            />
          ))}
        </div>
      )}
      
      {/* Create Modal */}
      {showCreateModal && (
        <CreateProjectModal
          onClose={() => { setShowCreateModal(false); setCreateError(null); }}
          onCreate={handleCreateProject}
          ownerGroups={ownerGroups}
          submitError={createError}
        />
      )}
      {ownerStepUpDialog}
      {retryStepUpDialog}
    </div>
  );
};
