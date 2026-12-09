import { useCallback, useRef, useState, type ReactElement } from 'react';
import { Route, useLocation, useNavigate, useParams } from 'react-router-dom';
import { Globe, Pencil } from 'lucide-react';
import type { Skill } from '../types/skill';
import { authenticatedFetch } from '../utils/auth';
import { useMyPrincipal } from '../hooks/usePrincipals';
import {
  isSkillId, parseVersionNumber, skillDraftPath, skillPath, skillRouteFromPath, skillVersionPath,
  SKILL_CHILD_PAGE_SECTION, SKILL_CONCEALED_STATUSES, SKILL_SECTIONS, SKILLS_PATH,
  type SkillPageRoute, type SkillSectionKey,
} from '../utils/skillRoutes';
import { ObjectPageShell, ObjectPageState } from '../components/objectPage/ObjectPageShell';
import { useObjectPageLoader } from '../components/objectPage/useObjectPageLoader';
import { ContextPreviewTrigger } from '../components/BriefContextPreview';
import { ShareButton } from '../components/access/ShareButton';
import { OpenInAccessMapLink } from '../components/accessMap/OpenInAccessMapLink';
import { RequestChangeDrawerButton } from '../components/approvals/RequestChangeDrawer';
import { SkillLinkButton } from '../components/skills/SkillLinkButton';
import { mayWriteSkills } from '../components/skills/skillPermissions';
import '../components/skills/SkillPage.css';
import { SkillOverview } from './skill/SkillOverview';
import { SkillVersions } from './skill/SkillVersions';
import { SkillVersionPage } from './skill/SkillVersionPage';
import { SkillDraftPage } from './skill/SkillDraftPage';
import { SkillAccess } from './skill/SkillAccess';
import { API_BASE_URL, parseSkill, skillApiPath } from './skill/skillReads';

/** "Skill not found": every concealed answer, every malformed address, the `?skill=` alias's bad values. */
export function SkillNotFound() {
  return <ObjectPageState kind="not-found" noun="Skill" backTo={SKILLS_PATH} backLabel="Back to Skills" />;
}

/**
 * A SKILL AS A FULL PAGE (design SK-S2): `/skills/:id` is the Skill's own
 * link, each section (Versions, Access & sharing), each Version and the
 * New-draft editor is a child address under it. The id is checked before any
 * request (rule 3.1.3): a value that is not a full UUID is "Skill not found"
 * with no request. The page gate is the server's point read; a concealed
 * answer (400, 403, 404) draws the same "Skill not found".
 */
export function SkillDetailPage() {
  const { id = '' } = useParams<{ id: string }>();
  const location = useLocation();
  const route: SkillPageRoute = skillRouteFromPath(location.pathname) ?? { page: 'section', section: 'overview' };
  const valid = isSkillId(id);
  const { state, reload, markUnavailable } = useObjectPageLoader<Skill>(
    `${API_BASE_URL}/skills/${encodeURIComponent(id)}`,
    { noun: 'Skill', parse: parseSkill, valid, concealedStatuses: SKILL_CONCEALED_STATUSES },
  );

  if (state.kind === 'loading') {
    return <div className="page-loading" role="status"><span>Loading skill...</span></div>;
  }
  if (state.kind === 'not-found') return <SkillNotFound />;
  if (state.kind === 'error') {
    return (
      <ObjectPageState kind="error" noun="Skill" message={state.message} onRetry={() => { void reload(); }}
        backTo={SKILLS_PATH} backLabel="Back to Skills" />
    );
  }
  return <SkillPageView key={state.value.id} skill={state.value} route={route} onUnavailable={markUnavailable} />;
}

function SkillPageView({ skill, route, onUnavailable }: {
  skill: Skill;
  route: SkillPageRoute;
  onUnavailable: () => void;
}) {
  const navigate = useNavigate();
  const { scopes } = useMyPrincipal();
  const [current, setCurrent] = useState<Skill>(skill);
  const [refreshKey, setRefreshKey] = useState(0);
  const generation = useRef(0);
  const draftPage = route.page === 'draft';

  // After a write or a share change the page stays and re-reads the Skill; a
  // concealed answer switches to "Skill not found" (section 4, 6.3).
  const refreshSkill = useCallback(async () => {
    const turn = ++generation.current;
    try {
      const response = await authenticatedFetch(skillApiPath(current));
      const data = await response.json().catch(() => null);
      if (turn !== generation.current) return;
      const fresh = response.ok ? parseSkill(data) : null;
      if (fresh) {
        setCurrent(fresh);
        setRefreshKey(value => value + 1);
      } else if (SKILL_CONCEALED_STATUSES.includes(response.status)) {
        onUnavailable();
      }
    } catch {
      // The page keeps what it shows; the next visit reads the Skill again.
    }
  }, [current, onUnavailable]);

  const published = current.published_version;
  const versionNumber = route.page === 'version' ? parseVersionNumber(route.versionText) : null;
  const titleFor = (label: string) => {
    if (route.page === 'version') return `${current.name} · ${versionNumber === null ? 'Version not found' : `v${versionNumber}`} · Skill`;
    if (route.page === 'draft') return `${current.name} · New draft · Skill`;
    return `${current.name} · ${label} · Skill`;
  };

  let body: ReactElement;
  if (route.page === 'version') {
    body = <SkillVersionPage key={route.versionText} skill={current} versionText={route.versionText} refreshKey={refreshKey} onChanged={() => { void refreshSkill(); }} />;
  } else if (route.page === 'draft') {
    body = (
      <SkillDraftPage
        skill={current}
        onSaved={saved => {
          setCurrent(saved);
          setRefreshKey(value => value + 1);
          navigate(saved.current_version ? skillVersionPath(saved.id, saved.current_version.version) : skillPath(saved.id, 'versions'));
        }}
        onCancel={() => navigate(skillPath(current.id, 'versions'))}
      />
    );
  } else if (route.section === 'versions') {
    body = <SkillVersions skill={current} refreshKey={refreshKey} onChanged={() => { void refreshSkill(); }} onUnavailable={onUnavailable} />;
  } else if (route.section === 'access') {
    body = <SkillAccess skill={current} onChanged={() => { void refreshSkill(); }} />;
  } else {
    body = <SkillOverview skill={current} refreshKey={refreshKey} />;
  }

  return (
    <ObjectPageShell<SkillSectionKey>
      noun="Skill"
      header={{
        backTo: SKILLS_PATH,
        backLabel: 'Skills',
        title: current.name,
        badges: (
          <div className="skill-page-badges">
            {current.is_global && <span className="skill-page-badge"><Globe size={16} aria-hidden="true" /> Global</span>}
            {published && <span className="skill-page-badge">v{published.version} · {published.status}</span>}
          </div>
        ),
        actions: (
          <>
            {!draftPage && <ContextPreviewTrigger />}
            <ShareButton objectType="skill" objectId={current.id} objectTitle={current.name} onChanged={() => { void refreshSkill(); }} />
            <OpenInAccessMapLink nodeId={`skill:${current.id}`} />
            <RequestChangeDrawerButton target={{ kind: 'skill', skillId: current.id, skillName: current.name }} />
            {mayWriteSkills(scopes) && !draftPage && <SkillLinkButton to={skillDraftPath(current.id)} icon={<Pencil size={16} />}>New draft</SkillLinkButton>}
          </>
        ),
      }}
      sections={SKILL_SECTIONS}
      pathFor={key => skillPath(current.id, key)}
      activeSection={route.section}
      childPage={route.page !== 'section'}
      childPageSection={SKILL_CHILD_PAGE_SECTION}
      titleFor={titleFor}
      sectionHeading={route.page === 'section' && route.section !== 'access'}
      contextPreview={draftPage ? undefined : { kind: 'skill', id: current.id, name: current.name }}
    >
      {body}
    </ObjectPageShell>
  );
}

/**
 * The Skill page's routes (design SK-S2, section 3.1 rule 1): the page at
 * `/skills/:id`, one child per section, each Version's page and the New-draft
 * editor. Any other address under a Skill matches nothing here and falls to
 * the app's not-found route. `/skills/new` is registered before this in App.tsx.
 */
export function skillDetailRoute(): ReactElement {
  return (
    <Route path="/skills/:id" element={<SkillDetailPage />}>
      {SKILL_SECTIONS.map(section => section.path === ''
        ? <Route key={section.key} index element={null} />
        : <Route key={section.key} path={section.path} element={null} />)}
      <Route key="version" path="versions/:versionNumber" element={null} />
      <Route key="draft" path="draft" element={null} />
    </Route>
  );
}

export default SkillDetailPage;
