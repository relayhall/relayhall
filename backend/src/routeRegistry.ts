/**
 * routeRegistry — the ONE ordered list of protected route registrations.
 *
 * RH-P3.C4 (run packet 3e6ec75a, owner decision D1; AUTHZ design 4d961e37
 * §7.5; MCP spec de73f9f8 §1.3).
 *
 * ── Why this module exists ──
 *
 * C4 mounts a SECOND ingress in front of the same routers: the board's
 * in-process MCP endpoint handler. §7.5 makes the two ingresses differ in
 * exactly one respect — the transport class each stamps after transport
 * termination (`api` for REST, `mcp` for MCP) — and in NOTHING else.
 *
 * Two hand-maintained mount lists would have made that promise a convention.
 * The list lives here instead, and both ingresses iterate it, so a router
 * reachable over REST is reachable over MCP by construction and a router
 * added to one is added to both. This is the same "one source, every path"
 * doctrine `utils/credentialAcceptance` was extracted for.
 *
 * ORDER IS SIGNIFICANT: `/tasks` batch routes must match before `/tasks/:id`.
 * Keep entries in the order the server has always mounted them.
 */
import type { RequestHandler, Router } from 'express';

import tasksRoutes from './routes/tasks';
import { nativeTaskReviewsRouter, nativeServiceReviewsRouter } from './routes/nativeReviews';
import { nativeExecutionsRouter } from './routes/nativeExecutions';
import tasksBatchRoutes from './routes/tasksBatch';
import projectsRoutes from './routes/projects';
import principalsRoutes from './routes/principals';
import preferencesRoutes from './routes/preferences';
import credentialsRoutes from './routes/credentials';
import identityProvidersRoutes from './routes/identityProviders';
import scimRoutes from './routes/scim';
import notificationEndpointsRoutes from './routes/notificationEndpoints';
import forgeSecurityAlertsRoutes from './routes/forgeSecurityAlerts';
import notificationsRoutes from './routes/notifications';
import driftRoutes from './routes/drift';
import eventsRoutes from './routes/events';
import appearanceAdminRoutes from './routes/appearanceAdmin';
import reporterHealthRoutes from './routes/reporterHealth';
import telemetryRoutes from './routes/telemetry';
import metricsRoutes from './routes/metrics';
import skillsRoutes from './routes/skills';
import blueprintsRoutes, { instantiationsRouter } from './routes/blueprints';
import personalitiesRoutes from './routes/personalities';
import servicesRoutes from './routes/services';
import grantsRoutes from './routes/grants';
import groupsRoutes from './routes/groups';
import directoryGroupReferencesRoutes from './routes/directoryGroupReferences';
import accessProfilesRoutes from './routes/accessProfiles';
import accessExplorerRoutes from './routes/accessExplorer';
import accessMapRoutes from './routes/accessMap';
import objectAccessRoutes from './routes/objectAccess';
import warrantsRoutes from './routes/warrants';
import approvalsRoutes from './routes/approvals';
import delegationRoutes from './routes/delegation';
import auditRoutes from './routes/audit';
import phasesRoutes from './routes/phases';
import dashboardRoutes from './routes/dashboard';
import modelsRoutes from './routes/models';
import pluginsRoutes from './routes/plugins';
import pluginHostRoutes from './routes/pluginHost';
import pluginAdminRoutes from './routes/pluginAdmin';
import knowledgeRoutes, {
  knowledgeContentsRouter, knowledgeQueriesRouter, knowledgeWritesRouter, knowledgeNotesRouter,
} from './routes/knowledge';
import { knowledgeSharedWritersRouter } from './routes/knowledgeSharedWriters';
import { knowledgeSourceRegistrationsRouter } from './routes/knowledgeSourceRegistrations';
import {
  knowledgeSourceAccessRouter, knowledgeSourceAdministrationRouter, knowledgeSourceStatusRouter,
} from './routes/knowledgeSourcePages';
import { knowledgeStatisticsRouter } from './routes/knowledgeStatistics';
import { statsRouter } from './routes/stats';
import { knowledgeContentStatisticsRouter } from './routes/knowledgeContentStatistics';
import knowledgeDigestionRouter from './routes/knowledgeDigestion';
import { knowledgeRepositoriesRouter } from './routes/knowledgeRepositories';
import { codeMapRouter } from './routes/codeMap';
import { boardPublicationRouter } from './routes/boardPublication';

import reportsRoutes from './routes/reports';
import litellmAdminRoutes from './routes/litellmAdmin';
import webhooksRoutes from './routes/webhooks';
import toolCatalogueRoutes from './routes/toolCatalogue';
import toolsRoutes from './routes/tools';
import connectorsRoutes from './routes/connectors';
import connectorHoldsRoutes from './routes/connectorHolds';
import assertionsRoutes from './routes/assertions';
import gatewayRoutes from './routes/gateway';
import identityLinksRoutes from './routes/identityLinks';

export interface ProtectedRouteRegistration {
  /** Mount path, exactly as the server has always mounted it. */
  path: string;
  /** The router mounted there. */
  router: Router;
  /** Review-visible note, carried from the original server.ts comment. */
  note?: string;
}

/**
 * Every `app.use`-mounted protected router, in mount order.
 *
 * `/openapi.json` is deliberately absent: it is an `app.get` single handler,
 * not a router, and no MCP tool composes it. It keeps its own registration in
 * server.ts and its own `any` transport class.
 */
export const PROTECTED_ROUTE_REGISTRATIONS: ProtectedRouteRegistration[] = [
  { path: '/tools', router: toolsRoutes, note: 'F9 Tool Registry Slice 1: unified tool reads, skill-to-tool links, and session+step-up connector tool governance' },
  { path: '/tool-catalogue', router: toolCatalogueRoutes, note: 'built-in MCP metadata only, no invocation or service records' },
  { path: '/plugin-host', router: pluginHostRoutes },
  {
    path: '/plugin-admin',
    router: pluginAdminRoutes,
    note: 'card bedf50cc (E380): plugin availability and deployment settings; an admin or operator login session in the handler',
  },
  { path: '/plugins', router: pluginsRoutes, note: 'the registry itself still needs auth' },
  {
    path: '/appearance',
    router: appearanceAdminRoutes,
    note: 'public asset reads have their own two-route router mounted earlier',
  },
  { path: '/tasks', router: tasksBatchRoutes, note: '/tasks/batch must match before /tasks/:id' },
  { path: '/tasks', router: nativeTaskReviewsRouter },
  { path: '/tasks', router: nativeExecutionsRouter },
  { path: '/tasks', router: tasksRoutes },
  { path: '/webhooks', router: webhooksRoutes },
  { path: '/projects', router: projectsRoutes },
  { path: '/principals', router: principalsRoutes },
  { path: '/preferences', router: preferencesRoutes, note: "the caller's OWN preferences; no identifier in the path" },
  { path: '/credentials', router: credentialsRoutes },
  { path: '/skills', router: skillsRoutes },
  { path: '/blueprints', router: blueprintsRoutes },
  { path: '/instantiations', router: instantiationsRouter },
  { path: '/personalities', router: personalitiesRoutes },
  { path: '/services', router: nativeServiceReviewsRouter },
  { path: '/services', router: servicesRoutes },
  { path: '/grants', router: grantsRoutes },
  { path: '/groups', router: groupsRoutes },
  {
    path: '/directory-group-references',
    router: directoryGroupReferencesRoutes,
    note: 'RH-LENSES-a: the remote-group catalog. Mounted AFTER /groups, as design 07764243 §5.1 '
      + 'specifies: the two families share no path prefix, and keeping the order the design names '
      + 'keeps the review-visible list and the record in step.',
  },
  { path: '/access-profiles', router: accessProfilesRoutes },
  {
    path: '/access-explorer',
    router: accessExplorerRoutes,
    note: 'AZ-A12 build 6 (card 1e56dbef): the Access Explorer read model; read-only, principals:read, narrowed in the handlers',
  },
  {
    path: '/access-map',
    router: accessMapRoutes,
    note: 'Permission Map v1.4 (E1084): read-only, principals:read, active-only map, why <= map, and root-login-session-only simulate',
  },
  {
    path: '/object-access',
    router: objectAccessRoutes,
    note: 'Card fce79f19: unified object-scoped role delegation and access attribution (project, phase, task, report, skill, blueprint)',
  },
  {
    path: '/warrants',
    router: warrantsRoutes,
    note: 'RH-P3.AZ-S4: login-session-only human surfaces with the §9.1 self-scope arm in the handlers',
  },
  { path: '/approvals', router: approvalsRoutes },
  { path: '/delegation', router: delegationRoutes, note: 'the one mint route, dispatched by authentication kind (§9.2)' },
  { path: '/audit', router: auditRoutes },
  { path: '/events', router: eventsRoutes, note: 'RH-P3.C1 cursor event feed: read-only, grant-scoped in the handler' },
  {
    path: '/notifications',
    router: notificationsRoutes,
    note: 'Card 5854f0d6 (E394, choice C3): Needs your action and the Timeline, tasks:read; every arm narrowed IN the query by its own ceiling and list scope. One MCP tool, read only (E467: relayhall_action_items_list over GET /notifications/actions/owner). Shares no prefix with /notification-endpoints',
  },
  { path: '/phases', router: phasesRoutes },
  {
    path: '/drift',
    router: driftRoutes,
    note: 'Card e8abb985 slice OL-3 (design v0.2 section 5): the "Affected assignments" queue over every Connector, tasks:read; each holder admitted by the own read authority of the caller (filterAuthorizedResources) before it is judged or counted, descriptor detail only for a reader of the Connector (C2). Read only; one MCP tool (relayhall_connector_drift_list). The one-Connector form is GET /services/:id/drift',
  },
  { path: '/dashboard', router: dashboardRoutes },
  { path: '/models', router: modelsRoutes },
  { path: '/litellm', router: litellmAdminRoutes },
  { path: '/sessions', router: reporterHealthRoutes, note: 'reporter-ingest health seed (A18) — the only surviving /sessions route' },
  { path: '/telemetry', router: telemetryRoutes },
  {
    path: '/connector-holds',
    router: connectorHoldsRoutes,
    note: 'The core hold switch per connector (owner ruling E492, Budgets design 3.1/3.2, slice H1): GET /connector-holds/self reads the caller own chain under tasks:read (the one MCP read); the list and point reads are services:read, narrowed in the handler; set and release are login-session acts (release with step-up), decided in the handler, absent from MCP. Slice H2: enrolment (session + step-up), the hold Connector (holds:write) sets and clears its own Account holds and reads /connector-holds/holder/*, the Account reads /connector-holds/account/* under services:read; none on MCP.',
  },
  {
    path: '/connectors',
    router: connectorsRoutes,
    note: 'E462 slice S3: what the local connector reads. GET /connectors/trust-policy is the board\'s NARROW-ONLY override of the connector release\'s trust policy (design 4.3, B3), services:read; no board object, nothing about the caller.',
  },
  { path: '/metrics', router: metricsRoutes, note: 'Account-bound dedicated read-only collector; handler applies live object narrowing' },
  {
    path: '/knowledge-sources',
    router: knowledgeRoutes,
    note: 'RH-KW1: the caller\'s queryable set of knowledge sources (design 94747de9 §5.5). Owner decision D8 puts the three knowledge paths on the SAME module as they land.',
  },
  {
    path: '/knowledge-contents',
    router: knowledgeContentsRouter,
    note: 'RH-KW1 candidate B: §8.2 drill-down. The handle is the only source selector.',
  },
  {
    path: '/knowledge-notes',
    router: knowledgeNotesRouter,
    note: 'Knowledge views slice S4 (design v5 sections 2.3 and 12, amendment v6 items a, d, e, g): a source\'s note list, one page of at most 24 notes the source releases to the caller, by title or path. knowledge-contents:read like the links read; the core never lists a note itself, and the cursor is sealed and bound to the source, the list and the caller. On the same knowledge module (decision D8).',
  },
  {
    path: '/knowledge-queries',
    router: knowledgeQueriesRouter,
    note: 'RH-KW1 candidate C: §7 search. The third and last of decision D8\'s pinned paths; the fan-out set is §5.5 (a)-(e) and the response leads with the coverage record.',
  },
  {
    path: '/knowledge-writes',
    router: knowledgeWritesRouter,
    note: 'RB-11 Governor v0 (b796067e): propose / preview / commit, door relays to the source write surface (design C.12, answer E1) on the same knowledge module. The core stores no note content.',
  },
  {
    path: '/knowledge-shared-writers',
    router: knowledgeSharedWritersRouter,
    note: 'Card 549cc51f (E298, E299, E310): the shared-area writer list of a knowledge source, in its own route module. GET is services:read; the add and remove POSTs are root or administrator login-session acts with step-up, decided in the handler.',
  },
  {
    path: '/knowledge-source-registrations',
    router: knowledgeSourceRegistrationsRouter,
    note: 'Card 08792425 (member N6, the default-store design C7): two-way registration of a knowledge source from an installer bundle, its state and its return bundle. Root or an administrator login session in the handler, a step-up on the act; bearers are refused.',
  },
  {
    path: '/knowledge-source-administration',
    router: knowledgeSourceAdministrationRouter,
    note: 'F14-3a (E497): the administrator list of knowledge sources with their owner-plane settings (reference names and booleans, never a secret) and registration state, for the Knowledge page Sources tab. Root or an administrator login session in the handler; every bearer is refused. Not on MCP.',
  },
  {
    path: '/knowledge-source-status',
    router: knowledgeSourceStatusRouter,
    note: 'F14-3a (E497): the reachability of a source from the core audit of its own searches and gets, aggregates only. Login sessions only (bearers refused): root or an administrator reads the estate, any other session reads the rows of its own Account for a source in its own queryable set; a source outside it answers the same 404 as an unknown id. Not on MCP.',
  },
  {
    path: '/knowledge-source-access',
    router: knowledgeSourceAccessRouter,
    note: 'F14-3b (E497, choice C4, a new read authority; E548 carries it to MCP and the CLI): who may use a knowledge source, for the Knowledge page Access tab and relayhall_knowledge_access_get: the export selection, compartment grants, shared writers and the consent count. services:read; a login session or an rh_ bearer (at most the owner view, through its own authority): root or an administrator session reads every row; a Project owner on the change-request owner tier reads its own Projects with limited fields; anyone else reads empty rows; a source outside the viewer set answers the same 404 as an unknown id.',
  },
  {
    path: '/knowledge-source-statistics',
    router: knowledgeStatisticsRouter,
    note: 'F14-3c (E497 sections 3.1 and 3.4; E537): the status panel recorded figures, queries per UTC day and the share each source answered, aggregates of the core audit of searches and gets over seven days. services:read; root or an administrator login session reads the estate, every other login session and every rh_ bearer only the rows of its own principal for the sources of its own queryable set.',
  },
  {
    path: '/stats',
    router: statsRouter,
    note: 'Stats & Analytics v2 S1/S4 (card 529a9c61, E1415, design v0.2 sections 2.3, 5 and 7): GET /stats/subjects, GET /stats/work (W1-W12), and GET /stats/compare (2-6 subjects, estate only). services:read; the audience is decided in the handler (StatsAudience.statsAudienceFor): root, an administrator login session or an administrator bearer (E612) gets estate aggregates, everyone else only its own Account (compare answers 404 STATS_SUBJECT_NOT_FOUND for any foreign or group subject). Aggregates only; the session and presence reads keep owner ruling 623632b0.',
  },
  {
    path: '/knowledge-source-content-statistics',
    router: knowledgeContentStatisticsRouter,
    note: 'KV-S8: Second Brain content and document digestion statistics per source (GET /knowledge-source-content-statistics/:id). services:read; root, administrator login session or administrator bearer reads the estate view, every other caller reads strictly its own readable figures.',
  },
  {
    path: '/knowledge-digestion-settings',
    router: knowledgeDigestionRouter,
    note: 'ATT-B5 (design §6.1, §8, §10; E1259): deployment-wide digestion settings (embeddings, OCR, transcription). GET is services:read (root, administrator login session, or administrator bearer); POST /:id/preview and PUT /:id require an administrator login session + single-use step-up + explicit egress/secretRef for external providers.',
  },
  {
    path: '/knowledge-repositories',
    router: knowledgeRepositoriesRouter,
    note: 'Repository map, slice RM-1 (design REPO-MAP v1.3, E538, sections 3.2-3.5): the knowledge repository records, their attachments to Groups and Projects and the forge host and credential declarations. knowledge-repositories:read|write|admin in the scope map; reads list only records whose map the caller reads, its own, or all for :admin, and conceal the rest as not found; a direct attach needs both authorities on a login session with a step-up, unregister a login session with a step-up, declarations an administrator login session with a step-up. Attach, unregister and erase are also change requests on the universal doors. MCP tools come in RM-5.',
  },
  {
    path: '/code-map',
    router: codeMapRouter,
    note: 'CodeMap v2, slice RM-1b (E961(b), sections 4.3 and 5.6): the CodeMap reads (status, search, neighborhood, path, file) of one repository record. knowledge-repositories:read in the scope map; a record the caller cannot read answers 404 exactly as an unknown id; a readable one is carried to its knowledge Service Guardian, a channel slice RM-5 builds: until then every read answers 503 CODEMAP_EXTENSION_NOT_ENABLED. MCP tools, the dashboard and the CLI come in RM-6.',
  },
  {
    path: '/board-publication',
    router: boardPublicationRouter,
    note: 'Task 778bb8e5 (BOARD-ADMISSION-DESIGN-v2.md / Report 21e3ecbe): Board-to-RelayBrain v2 publication capability, signed point decisions, bounded reconciliation, current-reader broker point-get with final egress gate, and administrator item-level processing view; off by default.',
  },
  { path: '/identity-providers', router: identityProvidersRoutes },
  {
    path: '/scim',
    router: scimRoutes,
    note: 'RH-P5.SSO.W4: inbound SCIM 2.0 — directory-provisioning:write (A24), Identity provider resolved from the credential',
  },
  { path: '/notification-endpoints', router: notificationEndpointsRoutes },
  { path: '/forge-security-alerts', router: forgeSecurityAlertsRoutes, note: 'Automatic Forge/GitHub security & dependency alert intake configuration and tracked alerts; owner-plane root sentinel.' },
  {
    path: '/assertions',
    router: assertionsRoutes,
    note: 'Runner identity S2 (A-3): POST /assertions/invoker/introspect, audience Connector credential checked in handler',
  },
  { path: '/gateway', router: gatewayRoutes, note: 'F8 (E743, E944): messaging gateway control, verification, root-only installation/clearance governance' },
  { path: '/identity-links', router: identityLinksRoutes, note: 'F8 (E743, E944): external chat platform identity link inspection and revocation' },
  { path: '/reports', router: reportsRoutes },
];

/**
 * Mount every registration through `mount`, which supplies the ingress's own
 * authentication (and therefore its own server-derived transport stamp).
 */
export function registerProtectedRoutes(
  mount: (path: string, ...handlers: Array<RequestHandler | Router>) => void,
): void {
  for (const registration of PROTECTED_ROUTE_REGISTRATIONS) {
    mount(registration.path, registration.router);
  }
}
