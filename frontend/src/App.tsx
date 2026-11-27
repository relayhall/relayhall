import { Suspense, lazy, memo, useEffect, useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { BrowserRouter as Router, Routes, Route, Navigate, useLocation } from 'react-router-dom';
import './App.css';
import { Sidebar } from './components/Sidebar';
import { useWebSocket } from './hooks/useWebSocket';
import { DashboardPage } from './pages/DashboardPage';
import { TasksPage } from './pages/TasksPage';
import { TaskDetailPage } from './pages/TaskDetailPage';
import { TaskCreatePage } from './pages/TaskCreatePage';
import { ProjectsPage } from './pages/ProjectsPage';
import { projectDetailRoute } from './pages/ProjectDetailPage';
import { routeTransitionKey } from './utils/projectRoutes';
import { AuditPage } from './pages/AuditPage';
import { StatsPage } from './pages/StatsPage';
import { SkillsPage } from './pages/SkillsPage';
import { skillDetailRoute } from './pages/SkillDetailPage';
import { SkillCreatePage } from './pages/SkillCreatePage';
import { BlueprintsPage } from './pages/BlueprintsPage';
import { BlueprintBuilderPage } from './pages/BlueprintBuilderPage';
import { ToolsPage } from './pages/ToolsPage';
import { PersonalitiesPage } from './pages/PersonalitiesPage';
import { PersonalityDetailPage } from './pages/PersonalityDetailPage';
import { PrincipalsPage } from './pages/PrincipalsPage';
import { KnowledgePage } from './pages/KnowledgePage';
// The full-page knowledge reader (card d1063d31, slice S1) loads on first visit, off the main chunk.
const KnowledgeReadPage = lazy(() => import('./pages/KnowledgeReadPage'));
// Seeded local knowledge graph (slice G5, design v1 §3.7) loads on first visit, off the main chunk.
const KnowledgeGraphPage = lazy(() => import('./pages/KnowledgeGraphPage'));
import { ReportsPage } from './pages/ReportsPage';
import { ReportDetailPage } from './pages/ReportDetailPage';
import { LoginPage } from './pages/LoginPage';
import { BreakGlassBanner } from './components/BreakGlassBanner';
import { PreferencesPage } from './pages/PreferencesPage';
import { AppearancePage } from './pages/AppearancePage';
import { ServicesPage } from './pages/ServicesPage';
import { SettingsPage } from './pages/SettingsPage';
import { GrantsPage } from './pages/GrantsPage';
import { AgentsAndWarrantsPage } from './pages/AccessManagerPage';
import { AccessReviewPage } from './pages/AccessReviewPage';
import { AccessMapPage } from './pages/AccessMapPage';
import { AdminPluginsPage } from './pages/AdminPluginsPage';
import { MyConnectionsPage } from './pages/MyConnectionsPage';
import { AboutPage } from './pages/AboutPage';
import { OAuthConsentPage } from './pages/OAuthConsentPage';
import { CliHandoffPage, CLI_HANDOFF_ROUTE } from './pages/CliHandoffPage';
import { GatewayVerifyPage, GATEWAY_VERIFY_ROUTE } from './pages/GatewayVerifyPage';
import { ApprovalsBatchReviewPage, APPROVALS_BATCH_REVIEW_ROUTE } from './pages/ApprovalsBatchReviewPage';
import { ApprovalsPage } from './pages/ApprovalsPage';
import { ActionCenterAlias, NotificationsPage } from './pages/NotificationsPage';
import { DirectoryPage } from './pages/DirectoryPage';
import { GroupsPage } from './pages/GroupsPage';
import { TeamPage } from './pages/TeamPage';
import { ToastProvider } from './contexts/ToastContext';
import { RelayHallConfigProvider, useRelayHallConfig } from './contexts/RelayHallConfigContext';
import { PluginProvider, usePlugins } from './contexts/PluginContext';
import { ThemeProvider } from './contexts/ThemeContext';
import { PluginSettingsPage } from './pages/PluginSettingsPage';
import { PluginFrame } from './components/PluginFrame';
import { RouteUnavailablePage } from './pages/RouteUnavailablePage';
import { auth } from './utils/auth';
import { SettingsIndexRedirect, SettingsRouteAlias } from './pages/SettingsPage';
import { SETTINGS_ROUTE_ALIASES } from './config/settingsRouteAliases';
import { settingsChildRoutes } from './config/settingsRoutes';
import type { SettingsNavEntryId } from './config/settingsNavigation';
import { AdminOverview, AdminShell } from './pages/AdminPage';
import { AdminUnavailable, adminChildRoutes } from './config/adminRoutes';
import type { AdminPageId } from './config/adminNavigation';
import type { ReactNode } from 'react';

/**
 * THE PAGE BEHIND EACH SETTINGS ENTRY — the only per-entry thing App.tsx still
 * says about the settings space.
 *
 * ROUND-2 REVIEW P1. The mount path and the concealment guard are NOT here:
 * `settingsChildRoutes` generates one guarded `<Route>` per navigation entry,
 * so a child cannot be mounted that the navigation does not name and a child
 * cannot be mounted unguarded — there is no syntax for it. What remains is
 * this map, and its `Record` over the entry-id union means a missing page or a
 * page for a removed entry does not compile.
 */
const SETTINGS_PAGES: Record<SettingsNavEntryId, ReactNode> = {
  preferences: <PreferencesPage />,
  plugins: <PluginSettingsPage />,
  connections: <MyConnectionsPage />,
  // Card 94e78d19 (slice ADM-S3): the personal half of the old Access manager
  // (AZ-S4, design 4d961e37 A17.9) — Mint an agent, the Warrant registry and
  // Credential reveals. Its approvals queue is the hub; its stored deep links
  // (?approval=...) land there through the alias and carry no authority — the
  // login wall and the per-act step-up still gate every decision.
  agents: <AgentsAndWarrantsPage />,
};

/**
 * THE PAGE BEHIND EACH ADMINISTRATION ENTRY (card 5f1e5cdb, slice ADM-S1).
 * Built like `SETTINGS_PAGES`: a `Record` over the ids mounted under `/admin`,
 * so a moved page without an element does not compile. Each page reads only
 * through routes that keep their own ceilings; the guard in front of it is
 * the union of its panels' gates (design 5.1), and every old path remains as
 * an alias in `config/settingsRouteAliases`.
 */
const ADMIN_PAGES: Record<AdminPageId, ReactNode> = {
  // Card 94e78d19 (slice ADM-S2): the identity directory, with its
  // `?identity=<id>` detail view, behind the one Identities gate it had in
  // Settings.
  identities: <PrincipalsPage />,
  groups: <GroupsPage />,
  directory: <DirectoryPage />,
  'access-grants': <GrantsPage />,
  // Card 94e78d19 (slice ADM-S3): the inventory and remediation queues from
  // the Access manager.
  'access-review': <AccessReviewPage />,
  'access-map': <AccessMapPage />,
  // Card 08792425 (member N6): knowledge source registration.
  services: <ServicesPage />,
  // Card 94e78d19 (slice ADM-S4): plugin administration and, for a session at
  // the floor, the deployment plugin settings (design Q-C option A).
  plugins: <AdminPluginsPage />,
  appearance: <AppearancePage />,
};

function App() {
  const [isAuthenticated, setIsAuthenticated] = useState(auth.isAuthenticated());

  // ef35d960: an SSO return carries only the httpOnly cookie, which no code on
  // this side can see. When the app boots signed out it asks once whether a
  // live login session exists; a 200 arms the marker and flips straight to
  // the board, a 401 leaves the login page exactly as it was. Deliberately not a render gate: first
  // paint stays synchronous, and the one-round-trip flash on an SSO return is
  // the cost of never blocking a genuinely signed-out visitor's login page.
  useEffect(() => {
    if (isAuthenticated) return;
    let cancelled = false;
    void auth.ensureSessionMarker().then((live) => {
      if (live && !cancelled) setIsAuthenticated(true);
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- mount-only probe
  }, []);

  const handleLoginSuccess = () => {
    setIsAuthenticated(true);
  };

  // Wrap everything with RelayHallConfigProvider.
  // ThemeProvider sits INSIDE it and OUTSIDE the authentication branch: the
  // login page is themed too, and a principal who set relay-light should not
  // meet a dark login screen on their next visit (RH-DESIGN.6 §5.5).
  return (
    <RelayHallConfigProvider>
      <ConfiguredApp authenticated={isAuthenticated} onLoginSuccess={handleLoginSuccess} />
    </RelayHallConfigProvider>
  );
}

function ConfiguredApp({ authenticated, onLoginSuccess }: {
  authenticated: boolean;
  onLoginSuccess: () => void;
}) {
  const { config } = useRelayHallConfig();
  return (
    <ThemeProvider
      authenticated={authenticated}
      deploymentTheme={config.defaultTheme}
      deploymentFavicon={config.assets.favicon}
    >
      {!authenticated ? <LoginPage onLoginSuccess={onLoginSuccess} /> : <AuthenticatedApp />}
    </ThemeProvider>
  );
}

function AuthenticatedApp() {
  const { config } = useRelayHallConfig();
  const { connected: wsConnected } = useWebSocket();
  const [queryClient] = useState(() => new QueryClient({
    defaultOptions: { queries: { staleTime: 15_000, retry: 1 } },
  }));

  const basename = import.meta.env.BASE_URL || '/dashboard/';

  return (
    <Router basename={basename}>
      <QueryClientProvider client={queryClient}>
      <PluginProvider>
      <ToastProvider>
      <div className="app-container">
        <a className="skip-link" href="#main-content">Skip to main content</a>
        <Sidebar connected={wsConnected} />

        <div className="app">
          {/* Above the routed content and outside it: the announcement is
              about the SESSION, not about whatever page it is on. */}
          <BreakGlassBanner />
          <main id="main-content" className="main-content">
            <RouteTransition>
              <MemoizedAppRoutes config={config} />
            </RouteTransition>
          </main>

        </div>
      </div>
      </ToastProvider>
      </PluginProvider>
      </QueryClientProvider>
    </Router>
  );
}

/**
 * CSS-only route transition — re-triggers fadeIn on path change. The sub-views
 * of one Project share a key (utils/projectRoutes), so moving between them keeps
 * the Project page mounted.
 */
function RouteTransition({ children }: { children: React.ReactNode }) {
  const location = useLocation();
  return (
    <div className="route-transition" key={routeTransitionKey(location.pathname)}>
      {children}
    </div>
  );
}

/**
 * App routes component that includes both static and plugin routes
 */
function AppRoutes({ config }: { config: ReturnType<typeof useRelayHallConfig>['config'] }) {
  const { pluginRoutes, loading: pluginsLoading } = usePlugins();
  const API_BASE = import.meta.env.VITE_API_BASE_URL || '/api';

  return (
    <Routes>
      {/* Core routes */}
      <Route path="/" element={<DashboardPage />} />
      {config.features.taskBoard && <Route path="/tasks" element={<TasksPage />} />}
      {/* Create mode registers BEFORE the :taskId matcher (986be411 §7, E6). */}
      {config.features.taskBoard && <Route path="/tasks/new" element={<TaskCreatePage />} />}
      {config.features.taskBoard && <Route path="/tasks/:taskId" element={<TaskDetailPage />} />}
      {config.features.projects && <Route path="/projects" element={<ProjectsPage />} />}
      {/* E792: a Project is a full page at its own link; Charter, Phases and
          the other sub-views are children under it (utils/projectRoutes). */}
      {config.features.projects && projectDetailRoute()}
      {/* Owner ruling E453: Agent sessions is a tab of the Action Center now;
          the old path replaces itself with that tab, keeping a session link. */}
      <Route path="/sessions" element={<ActionCenterAlias from="sessions" />} />
      {config.features.auditLog && <Route path="/audit" element={<AuditPage />} />}
      <Route path="/knowledge" element={<KnowledgePage />} />
      {/* Card d1063d31 (design v5 S1, Q2 A, Q11 A): a note at its own link; the link carries the sealed handle. */}
      <Route path="/knowledge/read" element={<Suspense fallback={null}><KnowledgeReadPage /></Suspense>} />
      <Route path="/knowledge/graph" element={<Suspense fallback={null}><KnowledgeGraphPage /></Suspense>} />
      <Route path="/reports" element={<ReportsPage />} />
      <Route path="/reports/:id" element={<ReportDetailPage />} />
      {config.features.skills && <Route path="/skills" element={<SkillsPage />} />}
      {/* Design SK-S2: create registers BEFORE the :id matcher; a Skill is a
          full page at its own link, sections and Versions under it (utils/skillRoutes). */}
      {config.features.skills && <Route path="/skills/new" element={<SkillCreatePage />} />}
      {config.features.skills && skillDetailRoute()}
      <Route path="/blueprints" element={<BlueprintsPage />} />
      <Route path="/blueprints/:id/versions/:n/build" element={<BlueprintBuilderPage />} />
      <Route path="/blueprints/:id/versions/:n/build/tasks/:key" element={<BlueprintBuilderPage />} />
      <Route path="/blueprints/:id/versions/:n/build/gates/:key" element={<BlueprintBuilderPage />} />
      <Route path="/blueprints/:id/versions/:n/build/settings" element={<BlueprintBuilderPage />} />
      <Route path="/tools" element={<ToolsPage />} />
      <Route path="/personalities" element={<PersonalitiesPage />} />
      <Route path="/personalities/:id" element={<PersonalityDetailPage />} />
      <Route path="/stats" element={<StatsPage />} />
      <Route path="/about" element={<AboutPage />} />
      {/* RH-P3.C6 — where a person decides an OAuth 2.1 authorization. The
          board's /oauth/authorize sends the browser here; signing in first is
          the app's own gate, and the request survives it because the URL
          does. */}
      <Route path="/oauth/consent" element={<OAuthConsentPage />} />
      {/* CLI step-up design section 4.2 (owner ruling E560, slice CS-3): where a
          person confirms one exact act her terminal asked for. LINK-ONLY: the
          CLI prints the URL; signing in first is the app's own gate, and the
          request survives it because the URL does. nginx serves this path with
          frame-ancestors 'none' and X-Frame-Options DENY (section 9.2).
          The route is case-sensitive: only the spelling nginx serves with
          DENY renders the page. */}
      <Route {...CLI_HANDOFF_ROUTE} element={<CliHandoffPage />} />
      <Route {...GATEWAY_VERIFY_ROUTE} element={<GatewayVerifyPage />} />
      {/* W95 (E988, design section 4.2): every request of an "Approve selected"
          batch in full before one sign-in. LINK-ONLY: the hub's "Review N
          selected" navigates here. nginx serves this path with
          frame-ancestors 'none' and X-Frame-Options DENY, like the hand-off. */}
      <Route {...APPROVALS_BATCH_REVIEW_ROUTE} element={<ApprovalsBatchReviewPage />} />
      {/* Card b1e3b16d, lane L1 (design B.1): the approvals hub and the
          notification centre. LINK-ONLY, like the routes above: the sidebar
          bell, the dashboard's decision notice and the Access manager panel
          reach them, and neither is a `navigationItems` entry or a Settings
          child — the left menu stays as it is (E16). Each page guards itself
          on a resolved principal, as the Access manager does. The hub is
          also the notification centre's Approvals tab (owner E84, card
          e2dd52b8), where the bell and the decision notice now lead; the
          Access manager's link still leads here. */}
      <Route path="/approvals" element={<ApprovalsPage />} />
      {/* Owner ruling E453: the notification centre is the ACTION CENTER, and
          the left menu's "Action Center" entry opens it. `/notifications`
          keeps working: it replaces itself with the Action Center, carrying
          the query and the fragment (`?tab=approvals&approval=<id>` and every
          other deep link the board has published). */}
      <Route path="/action-center" element={<NotificationsPage />} />
      <Route path="/notifications" element={<ActionCenterAlias from="notifications" />} />
      {/* RH-LENSES-d (card 4e159741): Directory and Groups moved into the
          Administration shell below (card 5f1e5cdb, slice ADM-S1); their old
          paths are aliases. My team stays where it is. */}
      <Route path="/team" element={<TeamPage />} />
      {/* RH-UI.SETTINGS.2 (card d0f030a9, contract 8dbc0b81) — ONE Settings
          shell. Every account-facing and administration surface is a child of
          it, and `config/settingsNavigation` is the single place their order,
          grouping and Access-surface key are written down.

          THE CHILD PATHS ARE UNCHANGED except for Preferences, which moves in
          from `/preferences`. Keeping `access-manager` and `connections`
          exactly where they were means every published deep link —
          `?approval=…` above all — resolves without a hop, and the alias
          table below is the short list of what actually moved rather than a
          rewrite of the whole space. Access grants, Identities, Appearance
          and Services moved on to the Administration shell (card 94e78d19,
          slice ADM-S2); their old paths are aliases. The Access manager was
          split in slice ADM-S3: `/settings/access-manager` is an alias that
          sends a stored `?approval=` link to the hub and any other visit to
          Agents and warrants (`/settings/agents`). Slice ADM-S4 left Settings
          with personal pages only: plugin administration is on
          Administration -> Plugins, and Plugin settings sends a deployment
          setting there, in place, for a session that sees it.

          THE CHILDREN ARE GENERATED (round-2 review P1). `settingsChildRoutes`
          mounts one guarded route per navigation entry, so "every mounted child
          is a navigation entry" and "every child is concealment-guarded" are
          facts about the code rather than things a census has to keep checking.
          `settingsRouteCensus.test.ts` still reads THIS FILE, and now asserts
          the generated form and the exhaustive page map instead of comparing
          two hand-kept lists. */}
      <Route path="/settings" element={<SettingsPage />}>
        <Route index element={<SettingsIndexRedirect />} />
        {settingsChildRoutes((entry) => SETTINGS_PAGES[entry.id])}
      </Route>

      {/* Card 5f1e5cdb, slice ADM-S1 (design "One Administration area" v3,
          ratified E988, Q-A option C) — ONE Administration shell. Built like
          the Settings shell above: the children are GENERATED from
          `config/adminNavigation` and each is wrapped in its guard, so none
          can be mounted unguarded. The in-shell catch-all is the concealment
          for a made-up `/admin/x`: it renders the unknown-path page, the same
          output as a hidden page and as `/admin` with nothing visible
          (design 5.3). Identities, Groups, Directory, Access grants, Access
          review, Services and Appearance live here; Plugins still links to
          its page's current path. */}
      <Route path="/admin" element={<AdminShell />}>
        <Route index element={<AdminOverview />} />
        {adminChildRoutes((entry) => ADMIN_PAGES[entry.id])}
        <Route path="*" element={<AdminUnavailable />} />
      </Route>
      <Route path="/access-map" element={<AccessMapAlias />} />

      {/* The compatibility aliases, from `config/settingsRouteAliases`. Each
          replaces itself in history and carries the query string and the
          fragment across. The bare, string-target navigations these replaced
          dropped both, which silently emptied an approval deep link. */}
      {SETTINGS_ROUTE_ALIASES.map((alias) => (
        <Route key={alias.from} path={alias.from} element={<SettingsRouteAlias alias={alias} />} />
      ))}

      {/* Plugin routes - dynamically registered */}
      {!pluginsLoading && pluginRoutes.map(route => (
        <Route
          key={`${route.pluginName}-${route.path}`}
          path={`${route.path}/*`}
          element={
            <PluginFrame
              surface="route"
              pluginName={route.pluginName}
              proxyPath={route.proxy_to}
              apiBase={API_BASE}
            />
          }
        />
      ))}

      {/* The catch-all. Plugin routes above are registered FROM the per-Account
          filtered registry, so a path this Account may not see matches nothing
          and used to render an empty main area — indistinguishable from a
          broken release. This renders the same generic state for a path that
          never existed, a plugin that does not exist, and a plugin this Account
          may not see, so it cannot be used to test whether a name is real.
          It stays LAST: every real route must win over it. */}
      <Route path="*" element={<RouteUnavailablePage pluginsLoading={pluginsLoading} />} />
    </Routes>
  );
}

function AccessMapAlias() {
  const location = useLocation();
  return <Navigate to={`/admin/access-map${location.search}${location.hash}`} replace />;
}

const MemoizedAppRoutes = memo(AppRoutes);

export default App;
