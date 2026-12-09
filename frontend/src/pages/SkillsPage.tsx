import { authenticatedFetch } from '../utils/auth';
import React, { useState, useEffect, useCallback, useRef } from 'react';
import { Navigate, useNavigate, useSearchParams } from 'react-router-dom';
import { Plus, Search, SlidersHorizontal, GraduationCap, Globe, Tag, X } from 'lucide-react';
import { Skill } from '../types/skill';
import { skillOwnerLabel } from '../components/skills/skillOwner';
import { mayWriteSkills } from '../components/skills/skillPermissions';
import { SkillLinkButton } from '../components/skills/SkillLinkButton';
import { PageHeader } from '../components/ui/PageHeader';
import { useMyPrincipal } from '../hooks/usePrincipals';
import { RequestStatus } from '../components/RequestStatus';
import { isSkillId, skillPath, SKILL_NEW_PATH } from '../utils/skillRoutes';
import { SkillNotFound } from './SkillDetailPage';
import './SkillsPage.css';

type ViewFilter = 'all' | 'global' | 'owners';

interface SkillFacets { categories: string[]; tags: string[] }

function facetsOf(list: Skill[]): SkillFacets {
  return {
    categories: Array.from(new Set(list.map(t => t.category).filter(Boolean))) as string[],
    tags: Array.from(new Set(list.flatMap(t => t.tags || []))),
  };
}

/** The chosen value stays an option even when the registry no longer holds it. */
const withSelected = (values: string[], selected: string) => (selected && !values.includes(selected) ? [...values, selected] : values);

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || '/api';

/**
 * `/skills`: the registry list. The old pop-up link `?skill=<id>` (stored hub,
 * bell, Action Center and timeline links, card b1e3b16d) is a permanent alias
 * (design SK-S2, section 3.2): a full-UUID value replaces itself with the
 * Skill's own page before the list is read; any other value (`../x`,
 * `..%2Ftasks`, `a/b`, empty) draws "Skill not found" with no navigation and
 * no request, so it can never leave `/skills` or reach another API path.
 */
export const SkillsPage: React.FC = () => {
  const [searchParams] = useSearchParams();
  if (searchParams.has('skill')) {
    const linked = searchParams.get('skill');
    if (isSkillId(linked)) return <Navigate to={skillPath(linked)} replace />;
    return <SkillNotFound />;
  }
  return <SkillsRegistry />;
};

const SkillsRegistry: React.FC = () => {
  const navigate = useNavigate();
  const { scopes } = useMyPrincipal();
  const [skills, setSkills] = useState<Skill[]>([]);
  const [loading, setLoading] = useState(true);
  const requestSequence = useRef(0);
  const [error, setError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [categoryFilter, setCategoryFilter] = useState<string>('');
  const [tagFilter, setTagFilter] = useState<string>('');
  const [viewFilter, setViewFilter] = useState<ViewFilter>('all');
  const [showFilters, setShowFilters] = useState(false);
  // Card d67e6990: the registry lists published Skills, this Account's own
  // drafts and, for an administrator, the review queue; an administrator may
  // also ask for every owner's drafts (owner=all). The list answer says
  // whether this session administers the registry.
  const [administrator, setAdministrator] = useState(false);
  const allOwners = administrator && viewFilter === 'owners';
  // Triage row 8a: the category and tag choices come from the last UNFILTERED
  // list for this owner view, not from the server-filtered answer, so picking
  // one category no longer removes every other category from the menu.
  const [facets, setFacets] = useState<(SkillFacets & { allOwners: boolean }) | null>(null);

  const fetchSkills = useCallback(async () => {
    const request = ++requestSequence.current;
    try {
      setLoading(true);
      setError(null);
      const params = new URLSearchParams();
      if (searchQuery) params.set('search', searchQuery);
      if (categoryFilter) params.set('category', categoryFilter);
      if (tagFilter) params.set('tag', tagFilter);
      if (allOwners) params.set('owner', 'all');
      const query = params.toString();
      const response = await authenticatedFetch(`${API_BASE_URL}/skills${query ? `?${query}` : ''}`);
      const data = await response.json();
      if (request !== requestSequence.current) return;
      if (response.ok && data.success) {
        const list: Skill[] = data.skills || [];
        setSkills(list);
        if (!searchQuery && !categoryFilter && !tagFilter) setFacets({ allOwners, ...facetsOf(list) });
        setAdministrator(data.viewer?.administrator === true);
      } else {
        setError(data.error || 'Failed to fetch skills');
      }
    } catch (err) {
      if (request === requestSequence.current) setError('Failed to connect to API');
    } finally {
      if (request === requestSequence.current) setLoading(false);
    }
  }, [searchQuery, categoryFilter, tagFilter, allOwners]);

  useEffect(() => {
    void fetchSkills();
    return () => { requestSequence.current += 1; };
  }, [fetchSkills]);

  // Until an unfiltered list for this owner view has been read, the current list stands in.
  const known = facets && facets.allOwners === allOwners ? facets : facetsOf(skills);
  const categories = withSelected(known.categories, categoryFilter);
  const allTags = withSelected(known.tags, tagFilter);

  // Client-side filter for view toggle (global vs all)
  const displayedSkills = viewFilter === 'global' ? skills.filter(t => t.is_global) : skills;

  // A card opens the Skill's own page (design SK-S2); Back returns to this list.
  const openSkill = useCallback((skill: Skill) => navigate(skillPath(skill.id)), [navigate]);

  return (
    <div className="skills-page">
      {/* Header */}
      <PageHeader
        icon={<GraduationCap size={24} aria-hidden="true" />}
        title="Skills registry"
        subtitle="Manage skills available to agents and projects"
        className="skills-page-header"
        titleClassName="skills-page-header-title"
        actionsClassName="skills-page-header-actions"
        primaryAction={mayWriteSkills(scopes) ? (
          <SkillLinkButton to={SKILL_NEW_PATH} variant="primary" compact={false} icon={<Plus size={16} />}>New Skill</SkillLinkButton>
        ) : undefined}
      />

      {/* View Toggle */}
      <div className="skills-view-toggle">
        <button
          className={`view-toggle-btn ${viewFilter === 'all' ? 'view-toggle-btn--active' : ''}`}
          onClick={() => setViewFilter('all')}
        >
          All Skills ({skills.length})
        </button>
        <button
          className={`view-toggle-btn ${viewFilter === 'global' ? 'view-toggle-btn--active' : ''}`}
          onClick={() => setViewFilter('global')}
        >
          <Globe size={16} />
          Global Skills ({skills.filter(t => t.is_global).length})
        </button>
        {administrator && (
          <button
            className={`view-toggle-btn ${viewFilter === 'owners' ? 'view-toggle-btn--active' : ''}`}
            onClick={() => setViewFilter('owners')}
          >
            Every owner&apos;s drafts
          </button>
        )}
      </div>

      {/* Controls */}
      <div className="skills-page-controls">
        <div className="skills-search">
          <Search size={16} className="search-icon" />
          <input
            type="text"
            placeholder="Search skills..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="search-input"
          />
          {searchQuery && (
            <button className="search-clear" onClick={() => setSearchQuery('')}>
              <X size={16} />
            </button>
          )}
        </div>

        <div className="skills-category-filter">
          <select
            value={categoryFilter}
            onChange={(e) => setCategoryFilter(e.target.value)}
            className="sort-select"
            aria-label="Filter by category"
          >
            <option value="">All categories</option>
            {categories.map(cat => (
              <option key={cat} value={cat}>{cat}</option>
            ))}
          </select>
        </div>

        <button
          className={`filter-toggle ${showFilters ? 'filter-toggle--active' : ''}`}
          onClick={() => setShowFilters(!showFilters)}
        >
          <SlidersHorizontal size={16} />
          Filters
        </button>
      </div>

      {/* Tag Filters */}
      {showFilters && (
        <div className="skills-filters">
          <div className="filter-group">
            <label><Tag size={16} /> Tags</label>
            <div className="filter-options">
              <button
                className={`filter-option ${tagFilter === '' ? 'filter-option--active' : ''}`}
                onClick={() => setTagFilter('')}
              >
                All
              </button>
              {allTags.map(tag => (
                <button
                  key={tag}
                  className={`filter-option ${tagFilter === tag ? 'filter-option--active' : ''}`}
                  onClick={() => setTagFilter(tagFilter === tag ? '' : tag)}
                >
                  {tag}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* Content */}
      <RequestStatus loading={loading} label={skills.length ? 'Updating skills…' : 'Loading skills…'} error={error} onRetry={() => void fetchSkills()} />
      {!loading && !error && displayedSkills.length === 0 ? (
        <div className="skills-empty">
          <GraduationCap size={40} />
          <p>No skills found</p>
          <p className="empty-hint">
            {searchQuery || categoryFilter || tagFilter
              ? 'Try adjusting your search or filters'
              : 'Create your first skill to get started'}
          </p>
        </div>
      ) : (
        <div className="skills-grid" role="region" aria-label="Skills" aria-busy={loading} tabIndex={0}>
          {/* The grid is the page's scroll container, so it is a focus stop
              with a name rather than content only a mouse can reach
              (axe scrollable-region-focusable, walkthrough item R14). */}
          {displayedSkills.map(skill => (
            <div
              key={skill.id}
              className="skill-card"
              role="button"
              tabIndex={0}
              onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); openSkill(skill); } }}
              onClick={() => openSkill(skill)}
            >
              <div className="skill-card-header">
                <div className="skill-card-name">
                  <GraduationCap size={16} />
                  <h2>{skill.name}</h2>
                </div>
                <div className="skill-card-badges">
                  {skill.is_global && (
                    <span className="skill-badge skill-badge-global">
                      <Globe size={16} /> Global
                    </span>
                  )}
                  {skill.version !== null && (
                    <span className="skill-badge skill-badge-version">v{skill.version} · {skill.status}</span>
                  )}
                </div>
              </div>

              {skill.category && (
                <div className="skill-card-category">{skill.category}</div>
              )}

              {skill.description && (
                <p className="skill-card-description">{skill.description}</p>
              )}

              {skill.provenance && (
                <div className="skill-card-category">{skill.provenance}</div>
              )}

              {skill.owner_principal_id && (
                <div className="skill-card-category">Owner: {skillOwnerLabel(skill)}</div>
              )}

              {skill.tags && skill.tags.length > 0 && (
                <div className="skill-card-tags">
                  {skill.tags.map(tag => (
                    <span key={tag} className="skill-tag">{tag}</span>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      )}

    </div>
  );
};
