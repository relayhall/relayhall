/**
 * `holds:write` — the vocabulary amendment A-n of the Budgets design (owner
 * ruling E492, section 3.2, C4; slice H2) — at the seams that decide it,
 * without a database:
 *
 *   1. it is ratified vocabulary and mintable (it entered ALL_SCOPES and
 *      MINTABLE_SCOPES in the commit that lands its consuming surface);
 *   2. it is required by EXACTLY the five hold Connector reads, GET only, and
 *      by no other route of the protected registry (census over every mounted
 *      route, as with `directory-provisioning:write`), so a second family
 *      quietly acquiring it is a census failure, not a silent widening;
 *   3. a credential carrying only it reaches no route whose requirement is a
 *      real scope other than itself;
 *   4. it never reaches an Agent (AGENT_EXCLUDED_SCOPES, the mint seam's code);
 *   5. no MCP tool reaches the hold Connector family, enrolment or the
 *      Account reads: MCP keeps its one hold read (stated omission, E553).
 */
import { PROTECTED_ROUTE_REGISTRATIONS } from '../routeRegistry';
import { ALL_SCOPES, MINTABLE_SCOPES, normalizePathForScope, requiredScopeFor } from '../utils/scopeMap';
import { AGENT_EXCLUDED_SCOPES, validateRequestedScopes } from '../services/AgentMintService';
import { AuthorizationService } from '../services/AuthorizationService';
import { MCP_TOOLS } from '../mcp/registry';
import { delegableScopes } from '../utils/identityScopes';

const ID = '0f6c1a52-7a54-4c38-9d2b-1f8d8b1e1c11';
const SCOPE = 'holds:write';
const HOLDER_READS = ['connectors', 'observations', 'rollups', 'release-windows', 'readings'];
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];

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

/** Every mounted route as concrete paths: `:read` takes each holder read name, every other parameter a UUID. */
function concretePaths(): Array<{ method: string; path: string }> {
  const out: Array<{ method: string; path: string }> = [];
  for (const registration of PROTECTED_ROUTE_REGISTRATIONS) {
    for (const route of stackRoutes(registration.router, registration.path)) {
      const fills = route.template.includes(':read') ? [...HOLDER_READS, 'unknown-read'] : [ID];
      for (const fill of fills) {
        const path = normalizePathForScope(route.template.replace(/:read\b/g, fill).replace(/:[A-Za-z0-9_]+(\([^)]*\))?\??/g, ID));
        out.push({ method: route.method, path });
      }
    }
  }
  return out;
}

const authorization = new AuthorizationService();
const ACCOUNT = '5b0d7a3e-1c2f-4e6a-9b8d-7c6e5f4a3b2c';
/** The hold Connector as the route gate sees it: a Connector link under its Account, scopes exactly holds:write. */
const holderActor = {
  principalId: ID, handle: '', role: null, scopes: [SCOPE], authenticated: true,
  delegation: { links: [
    { principalId: ID, kind: 'service', role: null, parentPrincipalId: ACCOUNT, boundTaskId: null, legacyIdentity: false },
    { principalId: ACCOUNT, kind: 'human', role: 'editor', parentPrincipalId: null, boundTaskId: null, legacyIdentity: false },
  ] },
} as any;

describe('holds:write vocabulary (Budgets design A-n, E492)', () => {
  test('is ratified and mintable', () => {
    expect(ALL_SCOPES).toContain(SCOPE);
    expect(MINTABLE_SCOPES).toContain(SCOPE);
    // Issued by a Budgets enrolment only: never on the delegable menu, for any session or root.
    for (const held of [['root'], [...MINTABLE_SCOPES], [SCOPE, 'tasks:read']]) {
      expect(delegableScopes(held)).not.toContain(SCOPE);
    }
    expect(delegableScopes(['tasks:read'])).toEqual(['tasks:read']);
  });

  test('is required by exactly the five hold Connector reads, GET only, and nothing else in the registry', () => {
    const requiring = concretePaths().filter(({ method, path }) => requiredScopeFor(method, path) === SCOPE)
      .map(({ method, path }) => `${method} ${path}`);
    expect([...new Set(requiring)].sort()).toEqual(HOLDER_READS.map((read) => `GET /connector-holds/holder/${read}`).sort());
    // The same paths under any other method are not holds:write.
    for (const read of HOLDER_READS) {
      for (const method of METHODS.filter((m) => m !== 'GET')) {
        expect([method, read, requiredScopeFor(method, `/connector-holds/holder/${read}`)]).not.toEqual([method, read, SCOPE]);
      }
    }
    // An unlisted holder read is unmapped and fails closed to root.
    expect(requiredScopeFor('GET', '/connector-holds/holder/unknown-read')).toBe('root');
  });

  test('a credential carrying only holds:write reaches no route that requires another real scope', () => {
    const reachable = concretePaths().filter(({ method, path }) => {
      const required = requiredScopeFor(method, path);
      return required !== SCOPE && required !== 'authenticated' && authorization.authorizeRoute(holderActor, required).allowed;
    });
    expect(reachable).toEqual([]);
    // The control: the five reads are reached.
    for (const read of HOLDER_READS) {
      expect(authorization.authorizeRoute(holderActor, requiredScopeFor('GET', `/connector-holds/holder/${read}`)).allowed).toBe(true);
    }
  });

  test('never reaches an Agent: excluded at the mint seam with its own code', () => {
    expect(AGENT_EXCLUDED_SCOPES.has(SCOPE)).toBe(true);
    for (const requested of [[SCOPE], ['tasks:read', SCOPE]]) {
      let code: string | null = null;
      try { validateRequestedScopes(requested); } catch (err: any) { code = err.code; }
      expect([requested.join(','), code]).toEqual([requested.join(','), 'AGENT_EXCLUDED_SCOPE']);
    }
    expect(validateRequestedScopes(['tasks:read'])).toEqual(['tasks:read']);
  });

  test('no MCP tool reaches the hold Connector family, enrolment or the Account reads (E553: one MCP hold read)', () => {
    const text = JSON.stringify(MCP_TOOLS, (_key, value) => (value instanceof RegExp ? String(value) : typeof value === 'function' ? String(value) : value));
    for (const forbidden of ['/connector-holds/holder', '/connector-holds/account', '/connector-holds/enrolment', '/connector-holds/batch']) {
      expect([forbidden, text.includes(forbidden)]).toEqual([forbidden, false]);
    }
    expect(text).toContain('/connector-holds/self');
  });
});
