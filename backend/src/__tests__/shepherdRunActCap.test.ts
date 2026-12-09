/**
 * TRM Shepherd execution delta v2 (E1190/E1194; Verifier Report 63621880, C1),
 * section 3.4 and section 7.1: the default-deny act cap of a Shepherd run.
 *
 * A Shepherd run is a shepherd-bound Agent. Its acts are capped to an exact
 * allowlist of eight (method, path, body) targets on its own bound Task, in
 * `sharedAuthorizationMiddleware`, before the route ceiling, the point stage
 * and any handler. These tests need no database:
 *
 *   - the ROUTE census reads every (method, path) mounted by every router in
 *     PROTECTED_ROUTE_REGISTRATIONS from Express's own router stacks (the
 *     same registry REST and the in-process MCP ingress mount), probes each
 *     with every allowlisted body form, and requires the admitted set to be
 *     EXACTLY the section 3.4.1 rows 1-8: a newly mounted route that a run
 *     could reach fails here;
 *   - the CLASSIFICATION census takes every mounted route whose point action
 *     or alternative action is `shepherd` and requires a run to be refused
 *     there unless the route is allowlisted (`/roles` on every method,
 *     `/recover`, `/guide` and `/release` included);
 *   - the allowlist's body rules, the refusal list of section 7.2, the
 *     middleware's own answer (403 SHEPHERD_RUN_ACT_REFUSED before any
 *     handler, whether or not the target exists), the dashboard's display
 *     hint, the narrowed bound ceiling read DIRECTLY (`boundTaskRoleAllows`,
 *     Report 63621880 leftover: the cap refuses release first, so the ceiling
 *     needs its own test) and the mint role reader.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'shepherd-run-act-cap-census-secret';

import type { Router } from 'express';
import { PROTECTED_ROUTE_REGISTRATIONS } from '../routeRegistry';
import {
  isShepherdRunGuidance, isShepherdRunLink, isShepherdRunPatch, shepherdRunActAllowed,
} from '../services/ExplicitTaskActionCaps';
import { pointAuthorizationTarget, sharedAuthorizationMiddleware, displayActDecision } from '../middleware/sharedAuthorization';
import { boundTaskRoleAllows } from '../services/AuthorizationService';
import { mintRoleIsShepherd } from '../services/AgentMintService';

const BOUND = '5e9e0000-0000-4000-8000-00000000b0d1';
const OTHER = '5e9e0000-0000-4000-8000-0000000000ff';
const RUN = { kind: 'agent', boundTaskRole: 'shepherd' as const, boundTaskId: BOUND };
const GUIDANCE = { content: 'Try the smaller fixture first.', provenance: 'authored', entryType: 'guidance', eventType: 'guidance', metadata: { kind: 'guidance' } };

/** Every body form an allowlisted row admits, and the shapes a run might try. */
const PROBES: unknown[] = [
  undefined, {}, { autoStart: true }, { autoStart: false }, { model: 'claude-opus-5' }, { thinking: 'high' },
  { model: 'claude-opus-5', thinking: 'xhigh' }, GUIDANCE, { reportId: OTHER }, { status: 'completed' },
  { shepherdPrincipalId: OTHER }, { verifierPrincipalId: OTHER }, { reason: 'stalled' },
  { executionProfile: { serviceId: OTHER } }, { roleProfiles: { shepherd: { model: 'x' } } },
];

/** The section 3.4.1 allowlist, as the census expects it (method + Express route path). */
const EXPECTED_ADMITTED = [
  'PATCH /tasks/:id',
  'POST /principals/me/brief',
  'POST /tasks/:id/arm',
  'POST /tasks/:id/brief',
  'POST /tasks/:id/park',
  'POST /tasks/:id/rearm',
  'POST /tasks/:id/stream',
  'POST /telemetry/events',
].sort();

interface Mounted { method: string; route: string }

function prefixOf(layer: any): string | null {
  // Express 4 nested router: `layer.regexp` like /^\/sso\/?(?=\/|$)/i. Only plain literal prefixes are read;
  // anything else makes the census fail rather than skip routes.
  const source = String(layer?.regexp?.source ?? '');
  const match = /^\^((?:\\\/[A-Za-z0-9_.-]+)+)\\\/\?\(\?=\\\/\|\$\)$/.exec(source);
  return match ? match[1].replace(/\\\//g, '/') : null;
}

function routesOf(router: Router, prefix: string, out: Mounted[]): void {
  for (const layer of (router as any).stack as any[]) {
    if (layer?.route?.path !== undefined) {
      const paths = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
      for (const path of paths) {
        if (typeof path !== 'string') throw new Error(`a non-string route path under ${prefix}`);
        for (const [method, enabled] of Object.entries(layer.route.methods ?? {})) {
          if (enabled && method !== '_all') out.push({ method: method.toUpperCase(), route: `${prefix}${path === '/' ? '' : path}` });
          if (enabled && method === '_all') out.push({ method: 'ALL', route: `${prefix}${path}` });
        }
      }
    } else if (layer?.name === 'router' && layer.handle?.stack) {
      const nested = prefixOf(layer);
      if (nested === null) throw new Error(`a nested router under ${prefix} with an unreadable prefix: ${layer.regexp}`);
      routesOf(layer.handle, `${prefix}${nested}`, out);
    }
  }
}

function mountedRoutes(): Mounted[] {
  const out: Mounted[] = [];
  for (const registration of PROTECTED_ROUTE_REGISTRATIONS) routesOf(registration.router, registration.path, out);
  return out;
}

/** A concrete path: a Task route's id parameter is the run's own bound Task; any other parameter a random id. */
function concrete(route: string): string {
  return route.split('/').map((segment, index, all) => {
    if (!segment.startsWith(':')) return segment;
    return all[1] === 'tasks' && index === 2 ? BOUND : OTHER;
  }).join('/').replace(/\(.*?\)|\?/g, '');
}

const WRITE_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE'];

describe('Shepherd run act cap: route census (delta v2 section 7.1)', () => {
  const mounted = mountedRoutes();

  test('the census reads real routes (non-vacuous)', () => {
    expect(mounted.length).toBeGreaterThan(200);
    expect(mounted.map((m) => `${m.method} ${m.route}`)).toEqual(expect.arrayContaining(EXPECTED_ADMITTED));
  });

  test('over every mounted non-read route, a Shepherd run is admitted at EXACTLY the eight allowlisted targets', () => {
    const admitted = new Set<string>();
    for (const { method, route } of mounted) {
      for (const verb of method === 'ALL' ? WRITE_METHODS : [method]) {
        if (verb === 'GET' || verb === 'HEAD' || verb === 'OPTIONS') continue;
        if (PROBES.some((body) => shepherdRunActAllowed(RUN, { method: verb, path: concrete(route), body }))) {
          admitted.add(`${verb} ${route}`);
        }
      }
    }
    expect([...admitted].sort()).toEqual(EXPECTED_ADMITTED);
  });

  test('every allowlisted Task target is refused on ANOTHER Task', () => {
    for (const { method, route } of mounted) {
      if (!route.startsWith('/tasks/:')) continue;
      const elsewhere = route.replace(/^\/tasks\/:[^/]+/, `/tasks/${OTHER}`);
      if (!WRITE_METHODS.includes(method)) continue;
      for (const body of PROBES) expect(shepherdRunActAllowed(RUN, { method, path: elsewhere, body })).toBe(false);
    }
  });

  test('the census goes red on a stowaway route (the red proof, run here)', () => {
    const stowaway = { method: 'POST', route: '/tasks/:id/arm-and-claim' };
    const admittedWithStowaway = [...EXPECTED_ADMITTED];
    if (PROBES.some((body) => shepherdRunActAllowed(RUN, { method: stowaway.method, path: concrete(stowaway.route), body }))) {
      admittedWithStowaway.push(`${stowaway.method} ${stowaway.route}`);
    }
    expect(admittedWithStowaway.sort()).toEqual(EXPECTED_ADMITTED);
    // And a reader that admitted everything would be caught by the exact comparison above.
    expect([...EXPECTED_ADMITTED, 'POST /tasks/:id/claim'].sort()).not.toEqual(EXPECTED_ADMITTED);
  });
});

describe('Shepherd run act cap: classification census (delta v2 section 7.1)', () => {
  const mounted = mountedRoutes();
  const bodies: unknown[] = [undefined, {}, { autoStart: true }, { thinking: 'high' }, GUIDANCE,
    { content: 'x', eventType: 'guidance' }, { roleProfiles: {} }, { executionProfile: {} }];

  test('every route the point stage classifies as a Shepherd act refuses a run unless it is allowlisted', () => {
    const seen = new Set<string>();
    for (const { method, route } of mounted) {
      for (const verb of method === 'ALL' ? WRITE_METHODS : [method]) {
        if (verb === 'GET' || verb === 'HEAD' || verb === 'OPTIONS') continue;
        const path = concrete(route);
        for (const body of bodies) {
          const target = pointAuthorizationTarget(verb, path, body);
          if (!target || (target.action !== 'shepherd' && target.alternativeAction !== 'shepherd')) continue;
          seen.add(`${verb} ${route}`);
          const allowed = shepherdRunActAllowed(RUN, { method: verb, path, body });
          expect({ route: `${verb} ${route}`, body, allowed }).toEqual({
            route: `${verb} ${route}`, body, allowed: EXPECTED_ADMITTED.includes(`${verb} ${route}`) && allowed,
          });
          if (!EXPECTED_ADMITTED.includes(`${verb} ${route}`)) expect(allowed).toBe(false);
        }
      }
    }
    // The census covers the Shepherd routes the delta names: /roles on every method, /recover, /guide, /release.
    for (const required of ['PATCH /tasks/:id/roles', 'POST /tasks/:id/recover', 'POST /tasks/:id/guide', 'POST /tasks/:id/rearm',
      'POST /tasks/:id/arm', 'POST /tasks/:id/park', 'POST /tasks/:id/stream', 'PATCH /tasks/:id']) {
      expect(seen).toContain(required);
    }
    for (const { method, route } of mounted.filter((m) => /^\/tasks\/:[^/]+\/roles$/.test(m.route))) {
      for (const body of PROBES) expect(shepherdRunActAllowed(RUN, { method, path: concrete(route), body })).toBe(false);
    }
    expect(mounted.some((m) => m.route === '/tasks/:id/release')).toBe(true);
    for (const body of PROBES) expect(shepherdRunActAllowed(RUN, { method: 'POST', path: `/tasks/${BOUND}/release`, body })).toBe(false);
  });
});

describe('Shepherd run act cap: the allowlist (delta v2 section 3.4.1, 7.2)', () => {
  const allow = (method: string, path: string, body?: unknown) => shepherdRunActAllowed(RUN, { method, path, body });

  test('arm, park and rearm in both forms, model/thinking PATCH and the exact guidance body pass', () => {
    for (const act of ['arm', 'park', 'rearm']) {
      expect(allow('POST', `/tasks/${BOUND}/${act}`, {})).toBe(true);
      expect(allow('POST', `/tasks/${BOUND}/${act}`, undefined)).toBe(true);
      expect(allow('POST', `/TASKS/${BOUND.toUpperCase()}/${act.toUpperCase()}/`, {})).toBe(true);
    }
    expect(allow('PATCH', `/tasks/${BOUND}`, { autoStart: true })).toBe(true);
    expect(allow('PATCH', `/tasks/${BOUND}`, { autoStart: false })).toBe(true);
    expect(allow('PATCH', `/tasks/${BOUND}`, { model: 'claude-opus-5', thinking: 'max' })).toBe(true);
    for (const effort of ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']) {
      expect(allow('PATCH', `/tasks/${BOUND}`, { thinking: effort })).toBe(true);
    }
    expect(allow('POST', `/tasks/${BOUND}/stream`, GUIDANCE)).toBe(true);
    expect(allow('POST', '/principals/me/brief', {})).toBe(true);
    expect(allow('POST', `/tasks/${BOUND}/brief`, {})).toBe(true);
    expect(allow('POST', '/telemetry/events', { schema_version: 'rh.ai.telemetry/1.2' })).toBe(true);
  });

  test.each([
    ['PATCH roleProfiles', 'PATCH', '', { roleProfiles: { shepherd: { model: 'x' } } }],
    // The S2 B3 shape (card 2686b928): a run raises effort through top-level `thinking`, never roleProfiles.
    ['PATCH roleProfiles.implementer effort (the S2 B3 shape)', 'PATCH', '', { roleProfiles: { implementer: { effort: 'xhigh' } } }],
    ['PATCH roleProfiles.implementer model and effort', 'PATCH', '', { roleProfiles: { implementer: { model: 'm', effort: 'max' } } }],
    ['PATCH effort', 'PATCH', '', { effort: 'high' }],
    ['PATCH executionProfile', 'PATCH', '', { executionProfile: { serviceId: OTHER } }],
    ['PATCH status', 'PATCH', '', { status: 'stuck' }],
    ['PATCH autoStart and status', 'PATCH', '', { autoStart: true, status: 'completed' }],
    ['PATCH empty', 'PATCH', '', {}],
    ['PATCH a thinking outside the list', 'PATCH', '', { thinking: 'ultra' }],
    ['PATCH an empty model', 'PATCH', '', { model: ' ' }],
    ['PATCH a string autoStart', 'PATCH', '', { autoStart: 'true' }],
    ['PATCH executionWarrantId', 'PATCH', '', { executionWarrantId: OTHER }],
    ['PATCH roleGrantExpiresAt', 'PATCH', '', { roleGrantExpiresAt: '2030-01-01T00:00:00Z' }],
    ['stream note', 'POST', '/stream', { ...GUIDANCE, eventType: 'note' }],
    ['stream with an extra key', 'POST', '/stream', { ...GUIDANCE, reportId: OTHER }],
    ['stream with system provenance', 'POST', '/stream', { ...GUIDANCE, provenance: 'system' }],
    ['stream with loose guidance (the old isGuidanceStreamBody shape)', 'POST', '/stream', { content: 'x', eventType: 'guidance' }],
    ['stream with metadata carrying more', 'POST', '/stream', { ...GUIDANCE, metadata: { kind: 'guidance', reportId: OTHER } }],
    ['stream with empty content', 'POST', '/stream', { ...GUIDANCE, content: '  ' }],
    ['roles naming its own Connector as Verifier (the B1 scenario)', 'PATCH', '/roles', { verifierPrincipalId: OTHER }],
    ['roles naming a Shepherd', 'PATCH', '/roles', { shepherdPrincipalId: OTHER }],
    ['recover', 'POST', '/recover', { executionProfile: { serviceId: OTHER } }],
    ['release', 'POST', '/release', {}],
    ['guide', 'POST', '/guide', { content: 'x' }],
    ['claim', 'POST', '/claim', {}],
    ['finish', 'POST', '/finish', { report: { title: 'x', content: 'y' } }],
    ['arm with a body', 'POST', '/arm', { autoStart: true }],
    ['rearm with a body', 'POST', '/rearm', { force: true }],
    ['subtask', 'POST', '/subtasks', { text: 'x' }],
    ['report link', 'POST', '/report-links', { reportId: OTHER }],
    ['report save', 'POST', '/reports', { title: 'x', content: 'y' }],
    ['escalate', 'POST', '/escalate', { reason: 'x' }],
    ['success criteria', 'PATCH', '/success-criteria', { successCriteria: ['x'] }],
    ['dependency', 'POST', '/dependencies', { dependsOnTaskId: OTHER }],
    ['archive', 'DELETE', '', undefined],
    ['account owner', 'PUT', '/account-owner', {}],
  ])('refused: %s', (_label, method, tail, body) => {
    expect(allow(method as string, `/tasks/${BOUND}${tail}`, body)).toBe(false);
  });

  test('every allowlisted act is refused on another Task, and Agent minting, Reports, grants and access are refused', () => {
    expect(allow('POST', `/tasks/${OTHER}/arm`, {})).toBe(false);
    expect(allow('PATCH', `/tasks/${OTHER}`, { autoStart: true })).toBe(false);
    expect(allow('POST', `/tasks/${OTHER}/stream`, GUIDANCE)).toBe(false);
    expect(allow('POST', `/tasks/${OTHER}/brief`, {})).toBe(false);
    for (const [method, path] of [['POST', '/delegation/agent-mints'], ['POST', '/reports'], ['POST', '/grants'],
      ['POST', '/tasks'], ['POST', '/access-requests'], ['POST', `/credentials/${OTHER}/revoke`], ['PUT', '/projects/x/owner'],
      ['POST', '/principals/me/brief/extra'], ['POST', `/principals/${OTHER}/brief`]]) {
      expect(allow(method, path, {})).toBe(false);
    }
  });

  test('reads are not acts; other links are not capped', () => {
    expect(allow('GET', `/tasks/${OTHER}`)).toBe(true);
    expect(allow('HEAD', `/tasks/${BOUND}`)).toBe(true);
    expect(allow('OPTIONS', `/tasks/${BOUND}/roles`)).toBe(true);
    for (const link of [undefined, null, { kind: 'agent', boundTaskRole: 'implementer' as const, boundTaskId: BOUND },
      { kind: 'agent', boundTaskRole: 'verifier' as const, boundTaskId: BOUND }, { kind: 'service', boundTaskRole: null, boundTaskId: null },
      { kind: 'human', boundTaskRole: null, boundTaskId: null }]) {
      expect(shepherdRunActAllowed(link as never, { method: 'POST', path: `/tasks/${BOUND}/roles`, body: {} })).toBe(true);
    }
    expect(isShepherdRunLink(RUN)).toBe(true);
    expect(shepherdRunActAllowed({ ...RUN, boundTaskId: null }, { method: 'POST', path: `/tasks/${BOUND}/arm`, body: {} })).toBe(false);
  });

  test('the body readers are exact', () => {
    expect(isShepherdRunPatch({ autoStart: true, model: 'm', thinking: 'low' })).toBe(true);
    expect(isShepherdRunPatch([])).toBe(false);
    expect(isShepherdRunPatch(Object.create({ autoStart: true }))).toBe(false);
    expect(isShepherdRunGuidance(GUIDANCE)).toBe(true);
    expect(isShepherdRunGuidance({ ...GUIDANCE, entryType: 'note' })).toBe(false);
  });
});

describe('Shepherd run act cap: the middleware answers before any handler (delta v2 section 3.4.4)', () => {
  function call(method: string, path: string, body: unknown) {
    let status = 0;
    let payload: any = null;
    let nexted = false;
    const req: any = {
      method, baseUrl: '', path, body, headers: {}, authMethod: 'bearer',
      delegationLinks: [{ principalId: OTHER, kind: 'agent', role: 'user', parentPrincipalId: BOUND, boundTaskId: BOUND,
        boundTaskRole: 'shepherd', legacyIdentity: false, ownExpression: null }],
    };
    const res: any = {
      status(code: number) { status = code; return res; },
      json(value: unknown) { payload = value; return res; },
      setHeader() { return res; }, getHeader() { return undefined; }, on() { return res; }, once() { return res; },
      locals: {},
    };
    return sharedAuthorizationMiddleware(req, res, () => { nexted = true; }).then(() => ({ status, payload, nexted }));
  }

  test.each([
    ['the Verifier set to its own Connector', 'PATCH', `/tasks/${BOUND}/roles`, { verifierPrincipalId: OTHER }],
    ['a Task that does not exist', 'POST', `/tasks/${OTHER}/claim`, {}],
    ['release', 'POST', `/tasks/${BOUND}/release`, {}],
    ['finish', 'POST', `/tasks/${BOUND}/finish`, {}],
    ['verify', 'PATCH', `/tasks/${BOUND}`, { status: 'completed' }],
    ['approve', 'POST', `/tasks/${BOUND}/subtasks/by-id/s1/approve`, {}],
    ['a grant', 'POST', '/grants', { granteeId: OTHER }],
  ])('%s: 403 SHEPHERD_RUN_ACT_REFUSED, the handler never runs', async (_label, method, path, body) => {
    const answer = await call(method as string, path as string, body);
    expect(answer.nexted).toBe(false);
    expect(answer.status).toBe(403);
    expect(answer.payload?.code).toBe('SHEPHERD_RUN_ACT_REFUSED');
  });

  test('the dashboard display hint asks the same cap first', async () => {
    const req: any = { delegationLinks: [{ ...RUN, principalId: OTHER, role: 'user', parentPrincipalId: BOUND, legacyIdentity: false, ownExpression: null }], headers: {} };
    for (const [method, path, body] of [['POST', `/tasks/${BOUND}/release`, {}], ['PATCH', `/tasks/${BOUND}/roles`, { verifierPrincipalId: OTHER }],
      ['POST', `/tasks/${BOUND}/claim`, {}], ['POST', `/tasks/${BOUND}/finish`, {}]] as const) {
      expect(await displayActDecision(req, method, path, body)).toEqual({ allowed: false, reason: 'SHEPHERD_RUN_ACT_REFUSED' });
    }
  });
});

describe('the narrowed bound ceiling, read directly (delta v2 section 3.4.3; Report 63621880 leftover)', () => {
  test('a shepherd-bound Agent: read and shepherd only, never release', () => {
    const actions = ['read', 'write', 'claim', 'finish', 'release', 'shepherd', 'verify', 'admin'] as const;
    expect(actions.filter((action) => boundTaskRoleAllows('shepherd', action as never))).toEqual(['read', 'shepherd']);
    // The other roles are unchanged.
    expect(actions.filter((action) => boundTaskRoleAllows('verifier', action as never))).toEqual(['read', 'verify']);
    expect(actions.filter((action) => boundTaskRoleAllows('implementer', action as never))).toEqual(['read', 'write', 'claim', 'finish', 'release']);
  });
});

describe('the mint role reader (delta v2 section 3.2; Report 63621880 leftover: the role normalizeMintRole derives)', () => {
  test('named or derived shepherd', () => {
    expect(mintRoleIsShepherd('shepherd', [])).toBe(true);
    expect(mintRoleIsShepherd(undefined, ['tasks:read', 'tasks:shepherd'])).toBe(true);
    expect(mintRoleIsShepherd(null, ['tasks:shepherd', 'tasks:write'])).toBe(true);
    expect(mintRoleIsShepherd(undefined, ['tasks:verify', 'tasks:shepherd'])).toBe(false);
    expect(mintRoleIsShepherd('implementer', ['tasks:shepherd'])).toBe(false);
    expect(mintRoleIsShepherd(undefined, ['tasks:write'])).toBe(false);
    expect(mintRoleIsShepherd(undefined, 'tasks:shepherd')).toBe(false);
  });
});
