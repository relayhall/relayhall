/**
 * The core hold switch per connector (owner ruling E492, Budgets design
 * section 3.1, choice C2; slice H1): the ONE classifier
 * `connectorHoldRefuses`, and its CENSUS over the real route registry.
 *
 * The census walks PROTECTED_ROUTE_REGISTRATIONS (every mounted router and
 * method, nested routers included) and asks the classifier about every route.
 * Every MUTATING route it ALLOWS while held must be on the reviewed literal
 * table below (method, template and the reason it is allowed), and every
 * entry of the table must still be a real route the classifier allows: a new
 * mutating route that the classifier would let a held Connector make fails
 * here until a reviewer adds it, and widening the allowed set is a reviewed
 * edit of this file. The table is a literal, never derived from the function
 * or from the scope map it reads. Every read is allowed except
 * `GET /tasks/next`, and the anchors the design names (claims, creates, the
 * verify act, Agent mints and collects) are pinned by name.
 */
import { PROTECTED_ROUTE_REGISTRATIONS } from '../routeRegistry';
import { normalizePathForScope } from '../utils/scopeMap';
import {
  actingIsAgent, connectorHoldRefuses, heldConnectorOf, holdsApplying, isParkingTaskPatch,
} from '../utils/connectorHoldClassifier';

const ID = '0f6c1a52-7a54-4c38-9d2b-1f8d8b1e1c11';

interface StackRoute { method: string; template: string }

function nestedMount(layer: any): string {
  const match = /^\^((?:\\\/[A-Za-z0-9_-]+)+)\\\/\?\(\?=\\\/\|\$\)/.exec(String(layer.regexp?.source ?? ''));
  if (!match) throw new Error(`a nested router whose mount path this census cannot read: ${layer.regexp}`);
  return match[1].replace(/\\\//g, '/');
}

function stackRoutes(router: any, mount: string): StackRoute[] {
  const out: StackRoute[] = [];
  for (const layer of router.stack ?? []) {
    if (layer.route && typeof layer.route.path === 'string') {
      for (const method of Object.keys(layer.route.methods).filter((name) => name !== '_all')) {
        out.push({ method: method.toUpperCase(), template: `${mount}${layer.route.path}` });
      }
    } else if (layer.name === 'router' && layer.handle?.stack) {
      out.push(...stackRoutes(layer.handle, `${mount}${nestedMount(layer)}`));
    }
  }
  return out;
}

const concrete = (template: string): string => normalizePathForScope(template.replace(/:[A-Za-z0-9_]+(\([^)]*\))?\??/g, ID));
const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const routes = (): StackRoute[] => PROTECTED_ROUTE_REGISTRATIONS.flatMap((registration) => stackRoutes(registration.router, registration.path));

/** A parking body for the two Task PATCH routes, and a progressing one. */
const parking = (template: string): unknown => (template === '/tasks/batch'
  ? { ids: [ID], updates: { status: 'todo', autoStart: false } } : { status: 'stuck', blockedReason: 'on hold' });
const progressing = (template: string): unknown => (template === '/tasks/batch'
  ? { ids: [ID], updates: { status: 'in_progress' } } : { status: 'in_progress' });
const PARKING_ROUTES = new Set(['PATCH /tasks/batch', 'PATCH /tasks/:id']);

/**
 * THE REVIEWED TABLE: every mutating route a held Connector (or its Agent) may
 * still make with an ordinary body, by method and template. Each line is a
 * decision a reviewer made against the ratified rule (design 3.1, C2: reads,
 * finishing work, telemetry and Report writes; refused: claims, creates,
 * GET /tasks/next, verify, Agent mints and collects). `PATCH /tasks/:id` and
 * `PATCH /tasks/batch` are allowed only for a parking body and are pinned
 * separately.
 */
const ALLOWED_WHILE_HELD: readonly string[] = [
  // finishing work: stop, keep alive, record, hand back
  "POST /tasks/:id/brief",
  "POST /tasks/:id/finish",
  "POST /tasks/:id/invoker-assertion",
  "POST /tasks/:id/namings/:role/revoke",
  "POST /tasks/:id/native-executions/:executionId/cancel",
  "POST /tasks/:id/native-executions/:executionId/close",
  "POST /tasks/:id/native-executions/:executionId/heartbeat",
  "POST /tasks/:id/native-reviews/:reviewId/cancel",
  "POST /tasks/:id/notes",
  "POST /tasks/:id/references",
  "POST /tasks/:id/release",
  "POST /tasks/:id/reports",
  "POST /tasks/:id/stream",
  "POST /tasks/orchestration/:id/lease/:leaseId/heartbeat",
  "POST /tasks/orchestration/:id/lease/:leaseId/release",
  // Report writes
  "DELETE /reports/:id",
  "DELETE /tools/builtins/:builtinName/skills/:skillId",
  "DELETE /tools/connectors/:serviceId/units/:unitRef/skills/:skillId",
  "PATCH /reports/:id",
  "POST /reports/",
  "POST /reports/:id/archive",
  "POST /reports/:id/restore",
  "POST /reports/:id/unarchive",
  "POST /services/:id/selectability/share-request",
  // Card e8abb985 OL-4: the bulk remap. A credential (a held Connector or its Agent) can only PREVIEW it
  // (a dry run that writes nothing, ceiling services:read); the apply is refused SESSION_ONLY to any bearer.
  "POST /services/:id/drift/remap",
  // telemetry ingest
  "POST /telemetry/events",
  "POST /telemetry/events/batch",
  "POST /telemetry/frames",
  "POST /telemetry/otlp/:version/:signal",
  "POST /telemetry/otlp/v1/logs",
  "POST /telemetry/otlp/v1/metrics",
  "POST /telemetry/otlp/v1/traces",
  "POST /telemetry/quotas",
  "POST /telemetry/service-metrics",
  "POST /telemetry/session-links",
  "POST /tools/builtins/:builtinName/skills/:skillId",
  "POST /tools/connectors",
  "POST /tools/connectors/:serviceId/disable",
  "POST /tools/connectors/:serviceId/enable",
  "POST /tools/connectors/:serviceId/units/:unitRef/skills/:skillId",
  // the authenticated sentinel or a read scope (the handler decides; most are login-session acts a bearer is refused)
  // LC-L3 (E1324 §3.2): login-session acts (administrator or owning human Account session); a held bearer is refused in-handler
  "DELETE /connectors/:id/pairing",
  "DELETE /connectors/:id/pairing/:reservationId",
  // Task 1f50a257: connector health notice dismissals require an owning human login session (held bearers are refused HUMAN_SESSION_REQUIRED)
  "DELETE /connectors/health-notices/dismissals/:connectorPrincipalId/:category",
  "POST /connectors/:id/pairing",
  "POST /connectors/:id/pairing/:reservationId/approve",
  "POST /connectors/:id/pairing/:reservationId/deny",
  // Task e40a192e: verified connector device bindings — login-session-only via requireOwnerStoredSession (a held bearer is refused in-handler)
  "PATCH /connectors/:id/device-bindings/:bindingId/alias",
  "POST /connectors/:id/device-bindings/:bindingId/confirm",
  "POST /connectors/:id/device-bindings/:bindingId/lost",
  "POST /connectors/:id/device-bindings/:bindingId/move",
  "POST /connectors/:id/device-bindings/:bindingId/repair",
  "POST /connectors/:id/device-bindings/:bindingId/retire",
  "POST /connectors/:id/device-bindings/:bindingId/rotate",
  "POST /connectors/:id/device-bindings/pair",
  "POST /connectors/:id/device-bindings/test-event",
  // Task 778bb8e5: administrator login-session-only + step-up deployment config (a held caller is a bearer, refused there).
  "PUT /board-publication/deployments/:deploymentId",
  // Task 1f50a257: connector health notice dismissals require an owning human login session (held bearers are refused HUMAN_SESSION_REQUIRED)
  "PUT /connectors/health-notices/dismissals",
  "PUT /connectors/pairing/policy",
  "DELETE /groups/:id/grants/:grantId",
  "DELETE /groups/:id/knowledge-writers/:accountId",
  "DELETE /groups/:id/managers/:principalId",
  "DELETE /identity-links/platform/me/:id",
  // unified object-role sharing (fce79f19): scope is `authenticated` and ObjectRoleService refuses every bearer token (OBJECT_SHARE_SESSION_ONLY)
  "DELETE /object-access/:objectType/:objectId/grants/:grantId",
  // F7-QUOTA S2 (card 5908f92c): scope is `authenticated` and the route refuses every bearer SESSION_ONLY (V-F7Q-1)
  "DELETE /principals/:id/quotas/:quota",
  "DELETE /principals/me/home-group",
  "PATCH /credentials/:id",
  "PATCH /object-access/:objectType/:objectId/grants/:grantId",
  "PATCH /principals/me/connectors/:id",
  // RELAYHAL-44: scope is `authenticated` and the handler refuses every bearer OWNER_SESSION_REQUIRED
  "PATCH /principals/me/connectors/:id/device",
  // F6 Alerts (card 125fbef7): scope is `authenticated` and the handler refuses every bearer OWNER_SESSION_REQUIRED
  "PATCH /principals/me/connectors/:id/alerts",
  "PATCH /warrants/:id",
  "POST /approvals/:id/approve",
  "POST /approvals/:id/deny",
  // note erase design v1.4 section 4.3: recording an erasure receipt is a login-session act with a step-up (a held caller is a bearer, refused there)
  "POST /approvals/:id/erasure-receipt",
  "POST /approvals/:id/revoke",
  "POST /approvals/:id/withdraw",
  "POST /approvals/requests",
  "POST /approvals/requests/bulk",
  "POST /approvals/requests/preview-bulk",
  // Runner identity S2 (A-3): read-only signature and live-status verification for an existing pull statement.
  "POST /assertions/invoker/introspect",
  // Task 778bb8e5: Board publication pilot reconcile/ack (services:read) and broker point get (knowledge-contents:read); signed capability-gated.
  "POST /board-publication/acks",
  "POST /board-publication/broker/get",
  // Task 778bb8e5: Board publication capability & point decision (services:read; POST for V-32 BREACH safety, signed token answers).
  "POST /board-publication/contract",
  "POST /board-publication/decisions/:kind/:id",
  // Task 778bb8e5: administrator login-session-only + step-up rollback (a held caller is a bearer, refused there).
  "POST /board-publication/deployments/:deploymentId/rollback",
  "POST /board-publication/reconcile",
  "POST /connector-holds/:id/release",
  "POST /connector-holds/batch-clear",
  "POST /connector-holds/batch-set",
  // slice H2: enrolling and leaving are login-session acts with a step-up (a held caller is a bearer, refused there)
  "POST /connector-holds/enrolment",
  "POST /connector-holds/enrolment/leave",
  // CLI step-up CS-2: setting the hand-off requester flag is a login-session act with a step-up (a held caller is a bearer, refused there)
  "POST /credentials/:id/cli-handoff-requester",
  "POST /credentials/:id/reveal",
  "POST /credentials/:id/revoke",
  "POST /delegation/access-requests",
  "POST /delegation/access-requests/bulk",
  "POST /delegation/access-requests/preview-bulk",
  "POST /delegation/access-requests/:approvalId/collect",
  "POST /delegation/access-requests/:approvalId/withdraw",
  "POST /gateway/access-check",
  "POST /gateway/verifications/:id/approve-browser",
  "POST /gateway/verifications/:id/inspect",
  "POST /groups/:id/grants",
  "POST /groups/:id/knowledge-writers",
  "POST /groups/:id/managers",
  // backlinks and graph design v1 (slice G3): the edges read among held notes (knowledge-contents:read; the handles ride in the body)
  "POST /knowledge-contents/edges",
  // ATT-B5 (E1259): administrator login-session-only preview (a held caller is a bearer, refused there)
  "POST /knowledge-digestion-settings/:id/preview",
  "POST /knowledge-queries/",
  // ATT-B3: the document sha256 resolve read (knowledge-contents:read; { sha256 } rides in the body)
  "POST /knowledge-sources/:id/documents/resolve",
  // DD-5: the document status read (knowledge-contents:read; the sealed handle rides in the body)
  "POST /knowledge-sources/:id/documents/status",
  "POST /knowledge-shared-writers/",
  "POST /knowledge-shared-writers/remove",
  "POST /knowledge-source-registrations/",
  "POST /knowledge-source-registrations/:id/endpoint-certificate",
  "POST /notifications/actions/seen",
  "POST /notifications/timeline/seen",
  "POST /object-access/:objectType/:objectId/grants",
  "POST /object-access/:objectType/:objectId/preview",
  "POST /phases/:id/brief",
  "POST /plugin-admin/:name/settings/cleanup",
  "POST /principals/:id/owner-control",
  "POST /principals/:id/owner-control/oauth-transition",
  "POST /principals/me/brief",
  "POST /principals/me/connectors/:id/credentials",
  "POST /principals/me/connectors/:id/retire",
  "POST /projects/:id/brief",
  "POST /warrants/",
  "POST /warrants/:id/resume",
  "POST /warrants/:id/revoke",
  // ATT-B5 (E1259): administrator login-session-only + step-up write (a held caller is a bearer, refused there)
  "PUT /knowledge-digestion-settings/:id",
  "PUT /phases/:id/default-role-profiles/:role",
  "PUT /phases/:id/default-shepherd",
  "PUT /phases/:id/default-verifier",
  "PUT /phases/:id/default-worker",
  "PUT /plugin-admin/:name/policy",
  "PUT /plugin-admin/:name/settings",
  "PUT /plugin-host/:name/choice",
  "PUT /plugin-host/:name/settings/account",
  "PUT /preferences/",
  // F7-QUOTA S2 (card 5908f92c): scope is `authenticated` and the route refuses every bearer SESSION_ONLY (V-F7Q-1)
  "PUT /principals/:id/quotas/:quota",
  "PUT /principals/me/home-group",
  "PUT /projects/:id/default-role-profiles/:role",
  "PUT /projects/:id/default-shepherd",
  "PUT /projects/:id/default-verifier",
  "PUT /projects/:id/default-worker",
  "PUT /services/:id/automation-mark",
  // Runner identity A-7 (subtask 2087613): scope `authenticated`; the route refuses every bearer (X16).
  "PUT /services/:id/invoker-disclosure",
  "PUT /services/:id/selectability",
  "PUT /services/execution-choices/settings",
  "PUT /services/selectability/settings",
  "PUT /tools/areas/:area/audience",
  "PUT /tools/connectors/:serviceId/owner",
  "PUT /tools/connectors/:serviceId/shares",
  "PUT /tools/settings/manager-group",
];

describe('connector hold classifier census (E492, design 3.1, C2)', () => {
  test('every mutating route the classifier allows while held is on the reviewed literal table, and nothing else is', () => {
    const all = routes();
    const mutating = all.filter((route) => MUTATING.has(route.method));
    expect(mutating.length).toBeGreaterThan(150);
    const allowed = mutating
      .filter((route) => !PARKING_ROUTES.has(`${route.method} ${route.template}`))
      .filter((route) => !connectorHoldRefuses(route.method, concrete(route.template), {}))
      .map((route) => `${route.method} ${route.template}`);
    const unique = [...new Set(allowed)].sort();
    expect(unique).toEqual([...ALLOWED_WHILE_HELD].sort());
  });

  test('the two Task PATCH routes are allowed for a parking body only', () => {
    const all = routes().map((route) => `${route.method} ${route.template}`);
    for (const key of PARKING_ROUTES) {
      expect(all).toContain(key);
      const [method, template] = key.split(' ');
      expect([key, connectorHoldRefuses(method, concrete(template), parking(template))]).toEqual([key, false]);
      expect([key, connectorHoldRefuses(method, concrete(template), progressing(template))]).toEqual([key, true]);
      expect([key, connectorHoldRefuses(method, concrete(template), {})]).toEqual([key, true]);
    }
  });

  test('every read is allowed while held, except GET /tasks/next, which hands out work', () => {
    const reads = routes().filter((route) => route.method === 'GET' || route.method === 'HEAD');
    expect(reads.length).toBeGreaterThan(100);
    const refused = reads.filter((route) => connectorHoldRefuses(route.method, concrete(route.template), undefined))
      .map((route) => `${route.method} ${route.template}`);
    expect([...new Set(refused)]).toEqual(['GET /tasks/next']);
  });

  test('the anchors the design names, by route', () => {
    const refuses = (method: string, path: string, body: unknown = {}) => connectorHoldRefuses(method, normalizePathForScope(path), body);
    // Refused: claims, creates, the next Task, the verify act, native starts, a blueprint instantiation, Agent mints and collects.
    expect(refuses('POST', `/tasks/orchestration/${ID}/claim`)).toBe(true);
    expect(refuses('POST', `/tasks/${ID}/claim`)).toBe(true);
    expect(refuses('GET', '/tasks/next')).toBe(true);
    expect(refuses('GET', '/tasks/next/')).toBe(true);
    expect(refuses('POST', '/tasks', { title: 'x' })).toBe(true);
    expect(refuses('PATCH', `/tasks/${ID}`, { status: 'completed' })).toBe(true);
    expect(refuses('PATCH', `/tasks/${ID}`, { status: 'todo', priority: 'high' })).toBe(true);
    expect(refuses('PATCH', `/tasks/${ID}`, { autoStart: true })).toBe(true);
    expect(refuses('POST', `/tasks/${ID}/native-executions`)).toBe(true);
    expect(refuses('POST', `/tasks/${ID}/native-reviews`)).toBe(true);
    expect(refuses('POST', `/blueprints/${ID}/instantiate`)).toBe(true);
    expect(refuses('DELETE', `/blueprints/${ID}`)).toBe(true);
    expect(refuses('POST', '/delegation/agent-mints')).toBe(true);
    expect(refuses('POST', '/delegation/agent-mints/')).toBe(true);
    expect(refuses('POST', `/delegation/agent-mints/${ID}/collect`)).toBe(true);
    // Allowed: reads, the bootstrap, a knowledge query, keeping alive and stopping what runs, the handback.
    expect(refuses('GET', `/tasks/${ID}`)).toBe(false);
    expect(refuses('GET', `/delegation/agent-mints/${ID}`)).toBe(false);
    expect(refuses('HEAD', '/tasks')).toBe(false);
    expect(refuses('POST', '/principals/me/brief')).toBe(false);
    expect(refuses('POST', '/knowledge-queries')).toBe(false);
    expect(refuses('POST', `/tasks/${ID}/finish`)).toBe(false);
    expect(refuses('POST', `/tasks/${ID}/stream`)).toBe(false);
    expect(refuses('POST', `/tasks/${ID}/release`)).toBe(false);
    expect(refuses('POST', `/tasks/orchestration/${ID}/lease/${ID}/heartbeat`)).toBe(false);
    expect(refuses('POST', `/tasks/${ID}/native-executions/${ID}/heartbeat`)).toBe(false);
    expect(refuses('POST', `/tasks/${ID}/native-reviews/${ID}/cancel`)).toBe(false);
    expect(refuses('POST', '/telemetry/quotas')).toBe(false);
    expect(refuses('POST', '/reports')).toBe(false);
    expect(refuses('GET', '/connector-holds/self')).toBe(false);
    // Slice S-D2: the four telemetry reads, on REST and through the MCP tools that dispatch to them, are reads while held.
    for (const read of ['/telemetry/presence', '/telemetry/sessions', `/telemetry/sessions/${ID}`, '/telemetry/stats', '/telemetry/stats/series']) {
      expect([read, refuses('GET', read)]).toEqual([read, false]);
    }
    expect(refuses('PATCH', `/tasks/${ID}`, { status: 'stuck', blockedReason: 'on hold', notes: 'stopped here' })).toBe(false);
    expect(refuses('PATCH', '/tasks/batch', { ids: [ID], updates: { autoStart: false } })).toBe(false);
    expect(refuses('PATCH', '/tasks/batch', { ids: [ID], updates: { status: 'review' } })).toBe(true);
  });

  test('a parking body is status ideas/todo/stuck, autoStart false, blockedReason or notes, and nothing else', () => {
    expect(isParkingTaskPatch({ status: 'ideas' })).toBe(true);
    expect(isParkingTaskPatch({ autoStart: false, notes: 'x' })).toBe(true);
    expect(isParkingTaskPatch({})).toBe(false);
    expect(isParkingTaskPatch(null)).toBe(false);
    expect(isParkingTaskPatch([])).toBe(false);
    expect(isParkingTaskPatch({ status: 'in_progress' })).toBe(false);
    expect(isParkingTaskPatch({ autoStart: 'false' })).toBe(false);
    expect(isParkingTaskPatch({ notes: 'x', assignee: 'someone' })).toBe(false);
  });
});

describe('who is held (E492, design 3.1, C1 and C12)', () => {
  const account = { kind: 'human', parentPrincipalId: null, principalId: 'account' };
  const connector = { kind: 'service', parentPrincipalId: 'account', principalId: 'connector' };
  const agent = { kind: 'agent', parentPrincipalId: 'connector', principalId: 'agent' };

  test('the connector predicate: a service link with a parent; an Account, its own bearer and a login session have none', () => {
    expect(heldConnectorOf([connector, account])).toBe('connector');
    expect(heldConnectorOf([agent, connector, account])).toBe('connector');
    expect(heldConnectorOf([account])).toBeNull();
    expect(heldConnectorOf([{ kind: 'service', parentPrincipalId: null, principalId: 'parentless-service' }])).toBeNull();
    expect(heldConnectorOf([{ kind: 'agent', parentPrincipalId: 'account', principalId: 'account-agent' }, account])).toBeNull();
    expect(heldConnectorOf(null)).toBeNull();
    expect(heldConnectorOf([])).toBeNull();
  });

  test('agents-only holds apply to the Agents only; every other hold to the Connector and its Agents', () => {
    expect(actingIsAgent([agent, connector, account])).toBe(true);
    expect(actingIsAgent([connector, account])).toBe(false);
    expect(actingIsAgent(null)).toBe(false);
    const holds = [{ id: 'all', agentsOnly: false }, { id: 'agents', agentsOnly: true }];
    expect(holdsApplying(holds, true).map((hold) => hold.id)).toEqual(['all', 'agents']);
    expect(holdsApplying(holds, false).map((hold) => hold.id)).toEqual(['all']);
    expect(holdsApplying([{ id: 'agents', agentsOnly: true }], false)).toEqual([]);
  });
});
