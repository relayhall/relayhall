/**
 * LENSES-c c2 (F2 subtask 2085756) - the steward grant arm (AZ-A8, ratified
 * E483) as properties of SOURCE and of its pure parts. The live suite
 * (stewardGrantArmLive.test.ts) measures rows over a real PostgreSQL; this one
 * keeps the tree on the shape they were measured on:
 *
 *   ROUTES    the two scope rules, their position before the /groups rules,
 *             every /grants method still `root`, both handlers mounted and
 *             calling the service.
 *   ORDER     SA-1's predicate in order (standing, type, wildcard, verb,
 *             ceiling, value, read, cap and its point decision, horizon,
 *             duplicate, step-up, write)
 *             and SA-4's (standing, projection, origin, step-up, delete).
 *   PURE      the manager ceiling, the covering horizon, the source verbs,
 *             the projection change over the seams' own text, and (probe Q7)
 *             where a share needs an exact source, which sources back it and
 *             that they are held.
 *   WRITER    the one writer of origin `steward`.
 */
import fs from 'fs';
import path from 'path';

import { requiredScopeFor } from '../utils/scopeMap';
import { AUTHORIZATION_ACTIONS, grantAllows, inheritedProjectGrantAllows } from '../services/AuthorizationService';
import { grantService, GRANT_VERBS, type GrantVerb } from '../services/GrantService';
import { accessProfileService } from '../services/AccessProfileService';
import {
  STEWARD_GRANT_RESOURCE_TYPES, STEWARD_GRANT_VERBS, STEWARD_GRANT_ACT, STEWARD_REVOKE_ACT,
  coveringHorizon, coversTaskReach, exactSourcesFor, shareNeedsExactSource, sourceVerbsFor, sourcesFromSeam,
  stewardGrantVerbsFor, withinHorizon, type CapSource,
} from '../services/StewardGrantService';

const SRC = path.join(__dirname, '..');
const read = (file: string): string => fs.readFileSync(path.join(SRC, file), 'utf8');
const G = '0b7a5ff6-3c1d-4c21-9a4f-1f1f1f1f1f1f';
const X = '7c0e4a3e-1f2b-4c3d-8e9f-0a1b2c3d4e5f';

function bodyOf(source: string, signature: string, close = '\n  }\n'): string {
  const start = source.indexOf(signature);
  if (start < 0) throw new Error(`signature not found: ${signature}`);
  return source.slice(start, source.indexOf(close, start));
}

/** Positions of `needles` in `text`, each required present. */
function positions(text: string, needles: string[]): number[] {
  return needles.map((needle) => {
    const index = text.indexOf(needle);
    expect({ needle, present: index > -1 }).toEqual({ needle, present: true });
    return index;
  });
}

const ascending = (values: number[]): boolean => values.every((value, index) => index === 0 || value > values[index - 1]);

// ─────────────────────────── ROUTES ───────────────────────────

const ROUTES: Array<[string, string, string]> = [
  ['POST', `/groups/${G}/grants`, 'authenticated'],
  ['DELETE', `/groups/${G}/grants/${X}`, 'authenticated'],
  // SR-2 is unchanged, and no other method on the Group grant paths is opened.
  ['GET', `/groups/${G}/grants`, 'principals:read'],
  ['PUT', `/groups/${G}/grants`, 'root'],
  ['PATCH', `/groups/${G}/grants/${X}`, 'root'],
  ['DELETE', `/groups/${G}/grants`, 'root'],
  // Clause 12's reading: /grants keeps `root` on every method.
  ['GET', '/grants', 'root'],
  ['POST', '/grants', 'root'],
  ['PATCH', `/grants/${X}`, 'root'],
  ['DELETE', `/grants/${X}`, 'root'],
  ['POST', '/grants/bulk-revoke', 'root'],
];

describe('ROUTES - the steward grant route register', () => {
  it.each(ROUTES)('c2 route ceiling: %s %s resolves to %s', (method, route, scope) => {
    expect(requiredScopeFor(method, route)).toBe(scope);
  });

  it('the two steward grant rules are listed BEFORE the /groups rules (first match wins)', () => {
    const map = read('utils/scopeMap.ts');
    const [post, del, sync, get, family] = positions(map, [
      "{ pattern: /^\\/groups\\/[^/]+\\/grants$/, methods: ['POST'], scope: 'authenticated' },",
      "{ pattern: /^\\/groups\\/[^/]+\\/grants\\/[^/]+$/, methods: ['DELETE'], scope: 'authenticated' },",
      "{ pattern: /^\\/groups\\/directory-sync$/, scope: 'root' },",
      "{ pattern: /^\\/groups(\\/|$)/, methods: ['GET'], scope: 'principals:read' },",
      "{ pattern: /^\\/groups(\\/|$)/, scope: 'root' },",
    ]);
    expect(ascending([post, del, sync, get, family])).toBe(true);
  });

  it('both routes are mounted on the Group router and call the service with the server-derived caller', () => {
    const routes = read('routes/groups.ts');
    const create = bodyOf(routes, "router.post('/:id/grants',", '\n});\n');
    const revoke = bodyOf(routes, "router.delete('/:id/grants/:grantId',", '\n});\n');
    expect(create).toContain('stewardGrantService.create(');
    expect(create).toContain("{ authMethod: req.authMethod, principalId: req.principal?.id ?? null, chainLength: req.delegationLinks?.length ?? 0 },");
    expect(create).toContain('req.authorizationActor ?? actorFromRequest(req),');
    expect(revoke).toContain('stewardGrantService.revoke(');
    expect(revoke).toContain('req.params.grantId,');
  });

  it("the create body admits no grantee key: the grantee is the route's Group", () => {
    const routes = read('routes/groups.ts');
    expect(routes).toContain("const STEWARD_GRANT_FIELDS = ['resourceType', 'resourceId', 'verb', 'expiresAt', 'stepUpToken'];");
    const service = read('services/StewardGrantService.ts');
    expect(bodyOf(service, '  async create(')).toContain("{ granteeType: 'group', granteeId: id, resourceType, resourceId, verb, expiresAt },");
  });
});

// ─────────────────────────── ORDER ───────────────────────────

describe('ORDER - each act runs its predicate in order, in one transaction', () => {
  const service = read('services/StewardGrantService.ts');

  it('SA-1 runs the standing, clause 3, the ceiling, clause 4, the cap, the horizon and the duplicate, then the ONE step-up, then the write', () => {
    const act = bodyOf(service, '  async create(');
    const order = positions(act, [
      "await client.query('BEGIN');",
      'this.requireStewardStanding(client, id, caller,',
      "'STEWARD_GRANT_TYPE_REFUSED'",
      "'STEWARD_GRANT_WILDCARD_REFUSED'",
      "'STEWARD_GRANT_VERB_REFUSED'",
      "'STEWARD_GRANT_CEILING_EXCEEDED'",
      'grantService.validateGrantFields(',
      "authorizationRepository.authorizedIds(authorization, resourceType, [resourceId], 'read', client)",
      'capSources(client, steward.principalId, resourceType, resourceId, verb)',
      'authorizationRepository.authorizedIds(authorization, resourceType, [resourceId], verb, client)',
      'shareNeedsExactSource(resourceType, verb)',
      'await lockExactSources(client, steward.principalId, resourceType, resourceId, verb, exactSourcesFor(verb, sources))',
      "'content_cap_exact'",
      'coveringHorizon(backing)',
      'withinHorizon(expiresAt, horizon)',
      "'GRANT_EXISTS'",
      'stepUpService.consume(client, {',
      'grantService.create(',
      "await client.query('COMMIT');",
    ]);
    expect(ascending(order)).toBe(true);
    expect(act).toMatch(/action: STEWARD_GRANT_ACT,\s+targetId: id,/);
    expect(act.split('stepUpService.consume(').length - 1).toBe(1);
  });

  it('SA-4 runs the standing, the projection, the origin test, then the ONE step-up, then the delete', () => {
    const act = bodyOf(service, '  async revoke(');
    const order = positions(act, [
      "await client.query('BEGIN');",
      'this.requireStewardStanding(client, id, caller,',
      "AND grantee_type = 'group' AND grantee_id = $2 FOR UPDATE",
      "'STEWARD_GRANT_NOT_FOUND'",
      "row.rows[0].origin !== 'steward'",
      'stepUpService.consume(client, {',
      'grantService.remove(target, actor, client as PoolClient, {',
      "await client.query('COMMIT');",
    ]);
    expect(ascending(order)).toBe(true);
    expect(act).toMatch(/action: STEWARD_REVOKE_ACT,\s+targetId: id,/);
  });

  it('the standing asks the login-session seam first, then the person, then a LIVE owner or manager row with its locks', () => {
    const standing = bodyOf(service, '  async requireStewardStanding(');
    const order = positions(standing, [
      'if (!isLoginSessionKind(caller.authMethod)) {',
      'caller.chainLength > 1',
      "person.kind !== 'human'",
      "'SELECT 1 FROM groups WHERE id = $1 FOR SHARE'",
      "liveStewardRows({ group: '$1', account: '$2', roles: \"ARRAY['owner', 'manager']::text[]\", lock: true }),",
    ]);
    expect(ascending(order)).toBe(true);
  });

  it('the step-up acts are distinct and Group-bound, and neither is any other act', () => {
    expect(STEWARD_GRANT_ACT).toBe('group.steward_grant');
    expect(STEWARD_REVOKE_ACT).toBe('group.steward_revoke');
  });

  it('no part of the arm evaluates the admin verb or asks a *:admin scope', () => {
    expect(service).not.toMatch(/['"][a-z-]+:admin['"]/);
    expect(STEWARD_GRANT_VERBS).not.toContain('admin');
  });
});

// ─────────────────────────── PURE ───────────────────────────

describe('PURE - the ceiling, the horizon and the cap seam', () => {
  it('clause 3: the three types and the four verbs, exactly', () => {
    expect([...STEWARD_GRANT_RESOURCE_TYPES]).toEqual(['project', 'skill', 'service', 'tool']);
    expect([...STEWARD_GRANT_VERBS]).toEqual(['read', 'write', 'use', 'invoke']);
  });

  it('the manager ceiling: an owner keeps the four, a manager only what the ceiling admits', () => {
    expect(stewardGrantVerbsFor('owner')).toEqual(['read', 'write', 'use', 'invoke']);
    expect(stewardGrantVerbsFor('manager')).toEqual(['read', 'write', 'use', 'invoke']);
    expect(stewardGrantVerbsFor('owner', ['read'])).toEqual(['read', 'write', 'use', 'invoke']);
    expect(stewardGrantVerbsFor('manager', ['read'])).toEqual(['read']);
    expect(stewardGrantVerbsFor('manager', [])).toEqual([]);
  });

  it('the covering horizon is the LATEST source, infinity when any source is unexpiring, undefined with none', () => {
    const early = '2031-01-01T00:00:00.000Z';
    const late = '2031-06-01T00:00:00.000Z';
    expect(coveringHorizon([])).toBeUndefined();
    expect(coveringHorizon([{ kind: 'grant', id: 'a', expiresAt: early }, { kind: 'grant', id: 'b', expiresAt: late }])).toBe(late);
    expect(coveringHorizon([{ kind: 'grant', id: 'b', expiresAt: late }, { kind: 'grant', id: 'a', expiresAt: early }])).toBe(late);
    expect(coveringHorizon([{ kind: 'grant', id: 'a', expiresAt: early }, { kind: 'profile', id: 'p', expiresAt: null }])).toBeNull();
  });

  it('within the horizon: NULL only under infinity, and never past it', () => {
    const horizon = '2031-06-01T00:00:00.000Z';
    expect(withinHorizon(null, null)).toBe(true);
    expect(withinHorizon('2040-01-01T00:00:00.000Z', null)).toBe(true);
    expect(withinHorizon(null, horizon)).toBe(false);
    expect(withinHorizon(horizon, horizon)).toBe(true);
    expect(withinHorizon('2031-06-01T00:00:00.001Z', horizon)).toBe(false);
    expect(withinHorizon('2031-05-31T23:59:59.999Z', horizon)).toBe(true);
  });

  it('the source verbs are the ones the request path admits for the action', () => {
    expect(sourceVerbsFor('read')).toEqual(['read', 'write', 'admin']);
    expect(sourceVerbsFor('write')).toEqual(['write', 'admin']);
    expect(sourceVerbsFor('use')).toEqual(['use', 'admin']);
    expect(sourceVerbsFor('invoke')).toEqual(['invoke', 'admin']);
    for (const verb of STEWARD_GRANT_VERBS) {
      expect(sourceVerbsFor(verb)).toEqual(GRANT_VERBS.filter((source) => grantAllows(source, verb)));
    }
  });

  it('Q7: a share needs an exact source exactly where the exact-only Project-to-Task arm carries its verb, by that arm\'s own function', () => {
    const reaches = (verb: GrantVerb): boolean => AUTHORIZATION_ACTIONS.some((action) => inheritedProjectGrantAllows(verb, action));
    for (const type of STEWARD_GRANT_RESOURCE_TYPES) {
      for (const verb of STEWARD_GRANT_VERBS) {
        expect({ type, verb, needs: shareNeedsExactSource(type, verb) })
          .toEqual({ type, verb, needs: type === 'project' && reaches(verb) });
      }
    }
    // Not vacuous: with today's arm, a Project's read and write need one; use, invoke and the other types do not.
    expect(STEWARD_GRANT_VERBS.filter((verb) => shareNeedsExactSource('project', verb))).toEqual(['read', 'write']);
    expect(STEWARD_GRANT_VERBS.some((verb) => shareNeedsExactSource('skill', verb) || shareNeedsExactSource('service', verb))).toBe(false);
  });

  it('Q7: a profile rule or a wildcard grant is never an exact source', () => {
    expect(exactSourcesFor('read', [
      { kind: 'grant', id: 'wildcard', expiresAt: null, verb: 'read', exact: false },
      { kind: 'profile', id: 'rule', expiresAt: null, verb: 'read', exact: false },
    ])).toEqual([]);
  });

  it('Q7: an exact source backs a share only when its own Task reach covers the share\'s', () => {
    const exact = (verb: GrantVerb): CapSource => ({ kind: 'grant', id: verb, expiresAt: null, verb, exact: true });
    expect(exactSourcesFor('read', ['read', 'write', 'admin'].map((v) => exact(v as GrantVerb))).map((s) => s.verb))
      .toEqual(['read', 'write', 'admin']);
    expect(exactSourcesFor('write', ['read', 'write', 'admin'].map((v) => exact(v as GrantVerb))).map((s) => s.verb))
      .toEqual(['write', 'admin']);
    for (const source of GRANT_VERBS) {
      for (const verb of STEWARD_GRANT_VERBS) {
        const covers = AUTHORIZATION_ACTIONS.every((action) => !inheritedProjectGrantAllows(verb, action)
          || inheritedProjectGrantAllows(source, action));
        expect({ source, verb, covers: coversTaskReach(source, verb) }).toEqual({ source, verb, covers });
      }
    }
  });

  it('Q7: the exact sources are held for the act: each grant row and the membership carrying a Group grant, FOR SHARE', () => {
    const lock = bodyOf(read('services/StewardGrantService.ts'), 'export async function lockExactSources(', '\n}\n');
    expect(lock).toContain('FOR SHARE OF g`,');
    expect(lock).toContain('FOR SHARE OF gm`,');
  });

  it('Q7: the held rows are found again through the cap\'s own seam, restricted to them, then the coverage rule', () => {
    const lock = bodyOf(read('services/StewardGrantService.ts'), 'export async function lockExactSources(', '\n}\n');
    // The held rows are found again through the cap's OWN seam (exact coordinate, excludeVehicleRole),
    // restricted to the held ids, never re-checked column by column; then the cap's coverage rule.
    expect(lock).toContain('grantService.activeGrantCondition(params.length + 1, { exactOnly: true, excludeVehicleRole: true })');
    expect(lock).toContain("+ ' AND g.id = ANY($2::uuid[])'");
    expect(lock).toContain('for (const source of sourceVerbsFor(verb)) {');
    expect(lock).toContain('return exactSourcesFor(verb, fresh);');
    expect(lock).not.toMatch(/row\.resource_(type|id)/);
  });

  it('B-L6a: the projection change keeps each seam body byte for byte, and refuses a seam of another shape', () => {
    for (const seam of [grantService.activeGrantCondition(2, { excludeVehicleRole: true }), accessProfileService.activeProfileCondition(5)]) {
      const sources = sourcesFromSeam(seam.sql, 'x AS y');
      expect(sources.startsWith('SELECT x AS y ')).toBe(true);
      expect(sources.slice('SELECT x AS y '.length)).toBe(seam.sql.slice('EXISTS (SELECT 1 '.length, -1));
      expect(seam.sql.startsWith('EXISTS (SELECT 1 FROM ')).toBe(true);
    }
    expect(() => sourcesFromSeam('SELECT 1 FROM grants', 'x')).toThrow(/EXISTS/);
    expect(() => sourcesFromSeam('EXISTS (SELECT 1 FROM grants', 'x')).toThrow(/EXISTS/);
  });

  it('capSources composes exactly the two seams the request path composes, with excludeVehicleRole, rendered by the shared renderer', () => {
    const service = read('services/StewardGrantService.ts');
    const cap = bodyOf(service, 'export async function capSources(', '\n}\n');
    expect(cap).toContain('authorizationRepository.sqlResource(resourceType)');
    expect(cap).toContain('grantService.activeGrantCondition(params.length + 1, { excludeVehicleRole: true })');
    expect(cap).toContain('accessProfileService.activeProfileCondition(params.length + 1)');
    expect(cap.split('renderAuthoritySeam(').length - 1).toBe(2);
    expect(cap).toContain('for (const source of sourceVerbsFor(verb)) {');
    expect(cap).toContain('WHERE ${resource.id} = $1::uuid');
    const evaluator = read('services/AuthorizationService.ts');
    expect(evaluator).toContain('grantService.activeGrantCondition(paramOffset + params.length, { excludeVehicleRole: true })');
    expect(evaluator).toContain('accessProfileService.activeProfileCondition(paramOffset + params.length)');
  });
});

// ─────────────────────────── WRITER ───────────────────────────

function walk(dir: string, found: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) { if (entry.name !== '__tests__') walk(full, found); } else if (entry.name.endsWith('.ts')) found.push(full);
  }
  return found;
}

describe('WRITER - origin steward has one writer, and only the arm hands it a steward context', () => {
  it('the one statement that writes the steward origin is GrantService.create, behind its steward context', () => {
    const writers: string[] = [];
    for (const file of walk(SRC)) {
      fs.readFileSync(file, 'utf8').split('\n').forEach((line) => {
        if (/['"]steward['"]/.test(line) && /(INSERT|UPDATE|VALUES|SET\s+origin)/i.test(line)) {
          writers.push(`${path.relative(SRC, file).split(path.sep).join('/')}: ${line.trim()}`);
        }
      });
    }
    expect(writers).toEqual(["services/GrantService.ts: VALUES ($1, $2, $3, $4, $5, $6, $7, 'steward')"]);
    const create = bodyOf(read('services/GrantService.ts'), '  async create(');
    expect(create).toContain('const result = steward\n        ? await client.query(');
  });

  it('only routes/groups.ts and the GrantService type import name the steward service', () => {
    const importers = walk(SRC)
      .filter((file) => /from '\.{1,2}\/(services\/)?StewardGrantService'/.test(fs.readFileSync(file, 'utf8')))
      .map((file) => path.relative(SRC, file).split(path.sep).join('/'))
      .sort();
    expect(importers).toEqual(['routes/groups.ts', 'services/GrantService.ts']);
    expect(read('services/GrantService.ts')).toContain("import type { StewardGrantContext } from './StewardGrantService';");
  });

  it('MCP reaches no Group route', () => {
    const registry = read('mcp/registry.ts');
    expect(registry).not.toMatch(/['`]\/groups/);
    expect(registry).not.toMatch(/steward_grant|stewardGrant/);
  });
});
