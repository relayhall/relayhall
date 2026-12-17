/**
 * Review-visible authorization mount contract. Public entries are deliberately
 * short: growing this list is a security-significant code-review event.
 */
export const PUBLIC_ROUTE_MOUNTS = [
  '/',
  '/health',
  '/livez',
  // RH-P3.C8 ops floor: a monitor must never be told 401 about the thing it
  // watches. Both shipped with C8 and were absent from this list until the C4
  // mount census made the omission visible — nothing had ever censused
  // `app.get` (REJECT 492c7d11 B2).
  '/readiness',
  '/health/functional',
  // Card 590c638a - the effective orchestration configuration of the
  // running process (the reachability check). Same audience as /health:
  // coarse policy integers, no database, no identity, no board data.
  '/health/orchestration',
  '/auth',
  '/config',
  // RH-P3.C6 — the OAuth 2.1 authorization server. PUBLIC by contract: a
  // client that holds no credential yet is exactly who this surface is for.
  // What is public is PROTOCOL, not board data — discovery metadata, the
  // authorize entry point, the token exchange and RFC 7009 revocation. The
  // two endpoints that touch a person's authority (reading a pending consent
  // and deciding it) authenticate the LOGIN SESSION in-handler, the way
  // `POST /auth/step-up` does on this same kind of mount, and refuse bearer
  // credentials outright (AZ-18). The authority a consent confers is still
  // decided by the shared predicate on every later call, never here.
  '/oauth',
  // RH-P3.C6 — the two OAuth discovery documents (RFC 8414 / RFC 9728). They
  // render constants: no database, no identity, no side effect. They sit at
  // the API root because that is where a conforming client looks for them.
  '/.well-known',
  '/appearance', // active pre-login identity asset only; admin router is protected below
  '/plugin-proxy',
  '/plugins/theme.css',
  '/connectors/client',
  // LC-L3 (E1324 §3.2): single public unauthenticated pairing-code exchange endpoint.
  '/connectors/pairing/exchange',
  // Optional HMAC-SHA256 inbound Forge alert webhook (disabled by default; fails closed unless configured with encrypted secret).
  '/forge-security-alerts/webhook',
] as const;

/**
 * RH-P3.C4 — the board's in-process MCP ingress. AUTHENTICATED, but
 * deliberately NOT a `protectedRouter` mount: that funnel installs
 * `authMiddleware`, which stamps the transport class `api`, and this ingress
 * must stamp `mcp` after transport termination (design 4d961e37 §7.5). It
 * runs the SAME credential acceptance (`acceptPrincipalKey`) and dispatches
 * every tool through the SAME routers behind the SAME shared-authorization
 * ceiling — see mcp/inProcess. This list has exactly one entry, and growing
 * it is a security-significant code-review event of the first order.
 */
export const SELF_AUTHENTICATING_ROUTE_MOUNTS = [
  '/mcp',
  // Card bedf50cc (E380, design section 9): the plugin backend's effective
  // settings read. It authenticates by the plugin assertion alone (a
  // core-issued jti for that plugin and Account) and never by a board
  // credential; it is mounted before the protected funnel, beside the proxy.
  '/plugin-host/:name/settings/effective',
] as const;

export const PROTECTED_ROUTE_MOUNTS = [
  '/appearance',
  '/plugins',
  '/plugin-host',
  // Card bedf50cc (E380): plugin availability and deployment settings.
  // `authenticated` in the scope map with the administrator login-session
  // gate (admin or operator, a step-up per write) in the handler.
  '/plugin-admin',
  '/audit',
  // RH-P3.C1: the cursor event feed — read-only, tasks:read ceiling,
  // per-event grant scoping in the handler.
  '/events',
  // Card 5854f0d6 (E394): Needs your action and the Timeline -- tasks:read
  // ceiling, every object arm narrowed IN the query by its own ceiling and
  // list scope (the shared predicate in correlated form), never a post-filter.
  // Not ROW_AUTHORIZED: it owns no rows; it lists other families' rows through
  // their own list scopes.
  '/notifications',
  // Card e8abb985 OL-3 (design v0.2 section 5): the "Affected assignments"
  // queue -- tasks:read ceiling; every holder (Task, Project, Phase, Blueprint)
  // admitted through filterAuthorizedResources before it is judged or counted,
  // Connector detail only where canReadConnectorService admits it. Not
  // ROW_AUTHORIZED: it owns no rows; it lists other families' rows.
  '/drift',
  '/telemetry',
  // Connector holds (owner ruling E492): the caller's own hold read under
  // tasks:read, the narrowed list and point reads under services:read, and
  // the login-session set, clear and release (`authenticated` in the scope
  // map, decided in the handler). Not ROW_AUTHORIZED: it owns no grantable rows.
  '/connector-holds',
  // E208 metrics is a read-only task/project projection. Its service composes
  // the same live object predicates, not a separately grantable metrics row.
  '/metrics',
  '/notification-endpoints',
  '/forge-security-alerts',
  '/assertions',
  '/gateway',
  '/identity-links',
  // RH-P5.SSO.W2: the Identity provider owner-plane surface — root in the
  // scope map, audited by its service, and never returning a client secret.
  '/identity-providers',
  // RH-P5.SSO.W4: the inbound SCIM 2.0 provisioning surface — the ONE
  // family requiring `directory-provisioning:write` (A24). PROTECTED and
  // not public: RFC 7644 §2 would permit an unauthenticated
  // ServiceProviderConfig, and growing PUBLIC_ROUTE_MOUNTS for it is not
  // worth a discovery document a provisioning client can fetch
  // authenticated anyway.
  '/scim',
  // RH-KW1 (KNOWLEDGE-DESIGN `94747de9` §5.5): the caller's queryable set
  // of knowledge sources. PROTECTED, `knowledge-contents:read` in the
  // scope map, and row-authorized in the handler — it composes the SAME
  // shared predicate over `service` rows that `GET /services` composes,
  // never a copy of it. It is NOT in ROW_AUTHORIZED_ROUTE_MOUNTS because
  // that list classifies families whose OWN rows carry object authority;
  // this family serves a projection of `/services` rows, whose mount is
  // already listed there.
  '/knowledge-sources',
  // RH-KW1 candidate B: the §8.2 drill-down. Same ceiling and the same
  // shared predicate as its sibling; the handle carries the source, so
  // this family addresses `service` rows exactly as `/knowledge-sources`
  // does and is likewise not a ROW_AUTHORIZED family of its own.
  '/knowledge-contents',
  // Knowledge views slice S4: a source's note list. Same ceiling and the same
  // shared predicate as its siblings; it addresses `service` rows by the
  // source id the caller names and owns no rows, so it is not ROW_AUTHORIZED.
  '/knowledge-notes',
  // RH-KW1 candidate C: §7's search. Same ceiling, same shared predicate, and
  // the same reason it is not a ROW_AUTHORIZED family — the rows it returns
  // are `service` projections plus, for the board pseudo-source, rows the
  // board adapter draws through the shipped predicate IN-QUERY.
  '/knowledge-queries',
  // RB-11 Governor v0 (card b796067e, D-8): the three write verbs. PROTECTED,
  // `knowledge-contents:write` in the scope map for exactly those three POSTs
  // and `root` for anything else under the mount. Not ROW_AUTHORIZED for the
  // same reason as its three siblings: it addresses `service` rows through
  // the same shared predicate and owns no rows of its own.
  '/knowledge-writes',
  // Card 549cc51f (E298, E299, E310): the shared-area writer list. PROTECTED,
  // `services:read` for the list and `authenticated` for the two changes in the
  // scope map, with the root-or-administrator login-session gate in the
  // handler. Not ROW_AUTHORIZED: its rows are a property of a `service` row,
  // read through the same shared predicate as its knowledge siblings.
  '/knowledge-shared-writers',
  // Card 08792425 (member N6): knowledge source registration. PROTECTED,
  // `authenticated` in the scope map with the root-or-administrator
  // login-session gate in the handler and a step-up on the act. Not
  // ROW_AUTHORIZED: its rows are a property of a `service` row it creates.
  '/knowledge-source-registrations',
  // F14-3a (E497): the Knowledge page's Sources tab reads. PROTECTED,
  // `authenticated` in the scope map with the login-session gate in the
  // handler (root or an administrator for the list; the status read narrows a
  // non-administrator session to its own rows). Not ROW_AUTHORIZED: they own no
  // rows, and the source set is the `service` projection of its siblings.
  '/knowledge-source-administration',
  '/knowledge-digestion-settings',
  '/knowledge-source-status',
  // F14-3b (E497, choice C4): the Access tab read. PROTECTED, `authenticated`
  // in the scope map with the session-or-bearer gate and the viewer decision in
  // the handler (administrator, change-request owner tier, or empty rows). Not
  // ROW_AUTHORIZED: its rows are projections of grant, Project and writer rows
  // the handler narrows itself.
  '/knowledge-source-access',
  // F14-3c (E497 sections 3.1 and 3.4): the status panel's recorded figures.
  // PROTECTED, services:read in the scope map, the audience decided
  // in the handler (the estate for an administrator login session, its own
  // rows for every other caller). Not ROW_AUTHORIZED: its rows are aggregates
  // over the caller's own source list, which the handler reads itself.
  '/knowledge-source-statistics',
  // KV-S8: Second Brain content and digestion statistics per source. PROTECTED,
  // services:read in the scope map; audience and source concealment enforced in the handler.
  '/knowledge-source-content-statistics',
  // Stats & Analytics v2 S1/S4 (card 529a9c61): GET /stats/subjects, /stats/work,
  // and /stats/compare. PROTECTED, services:read in the scope map; the audience
  // (estate or own) and subject concealment are decided in the handler. Not
  // ROW_AUTHORIZED: its rows are aggregate/directory projections the handler narrows.
  '/stats',
  // Repository map, slice RM-1 (repository map design, E538, section 3.2): the
  // knowledge repository records, their attachments and the forge host and
  // credential declarations. PROTECTED, `knowledge-repositories:read|write|admin`
  // in the scope map; the handler adds the record and target authority, the
  // login-session and step-up rules and the 404 concealment. Not ROW_AUTHORIZED:
  // a record is not a grant object; its readers are its attachments.
  '/knowledge-repositories',
  // CodeMap v2, slice RM-1b (E961(b), sections 4.3 and 5.6): the CodeMap reads
  // of one repository record. PROTECTED, `knowledge-repositories:read`; the
  // handler applies the record family's 404 concealment first. Not
  // ROW_AUTHORIZED, for the same reason as the records.
  '/code-map',
  // Task 778bb8e5 (BOARD-ADMISSION-DESIGN-v2.md): pilot v2 Board publication
  // contract, signed decisions, broker point-get, and admin processing route.
  // PROTECTED, explicit scopeMap rules; per-object/deployment authorization
  // enforced in BoardPublicationService; inactive by default.
  '/board-publication',
  '/tasks',
  '/webhooks',
  '/openapi.json',
  '/tools',
  '/tool-catalogue',
  '/projects',
  '/principals',
  '/preferences',
  '/credentials',
  '/skills',
  '/blueprints',
  // Ledger rows derive authority from the Blueprint and root Project; they
  // are protected projections, not a new independently grantable resource.
  '/instantiations',
  '/personalities',
  '/services',
  '/grants',
  // RH-P3.AZ-S2: Access profiles — mutation owner-plane (root), listings
  // principals:read, what-if/events root, per the scope map.
  '/access-profiles',
  '/access-explorer',
  '/access-map',
  '/object-access',
  // RH-P3.AZ-S4: Warrants + Approvals — session-only human surfaces with
  // the §6.1 self-scope step-up arm in the handlers; /delegation carries
  // the one mint route dispatched by authentication kind (§9.2).
  '/warrants',
  '/approvals',
  '/delegation',
  // RH-P3.AZ-S1: Group administration — mutation owner-plane (root),
  // listings principals:read, per the scope map.
  '/groups',
  '/phases',
  '/dashboard',
  // RH-LENSES-a (card 74e02a05): the remote-group catalog. It is protected
  // like every other mount -- authentication, then the shared predicate,
  // then the in-handler s5.3 projection, which narrows further and is not
  // the ceiling.
  '/directory-group-references',
  '/models',
  '/litellm',
  // E462 slice S3: GET /connectors/trust-policy, the narrow-only override of
  // the connector trust policy. A route ceiling and no row authority: it
  // serves no board object.
  '/connectors',
  '/sessions',
  '/reports',
] as const;

/** Families whose rows carry object authority or are grantable resources.
 * Their handlers must call the point/list adapter in addition to the route
 * ceiling. The structural test pins this classification. */
export const ROW_AUTHORIZED_ROUTE_MOUNTS = [
  '/tasks',
  '/projects',
  '/phases',
  '/reports',
  '/skills',
  '/blueprints',
  '/personalities',
  '/services',
] as const;

/** Blueprint published declarations select read/use projection in their
 * handler before applying the same canonical SQL row predicate. A generic
 * GET-to-read point gate would discard the ratified use-only audience. */
export const HANDLER_ROW_AUTHORIZED_ROUTE_MOUNTS = ['/blueprints'] as const;

/** Route-ceiling only until its target-shape object arrives. Plugin registry
 * ids are manifest names today while grants.resource_id is UUID, so claiming
 * object authorization here would be fictional. Phase 4 owns that conversion. */
export const ROUTE_ONLY_RESOURCE_MOUNTS = ['/plugins'] as const;
