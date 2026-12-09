import fs from 'fs';
import http from 'http';
import path from 'path';
import type { AddressInfo } from 'net';
import ts from 'typescript';
import express from 'express';
import accessMapRoutes from '../routes/accessMap';
import {
  ACCESS_MAP_SEMANTICS,
  KNOWLEDGE_WRITER_RULE_PRECEDENCE,
  EXPLORER_OBJECT_TYPES,
  OBJECT_PAGE_READ_SCOPE,
} from '../services/AccessMapService';
import { EXPLORER_TYPES } from '../services/AccessExplorerService';
import { RULES, scopesSatisfy } from '../utils/scopeMap';
import { routeTransportClassFor } from '../utils/transportMap';
import { buildOpenApiSpec } from '../openapi/spec';
import { PROTECTED_ROUTE_MOUNTS } from '../utils/authorizationRouteManifest';

const SRC_ROOT = path.resolve(__dirname, '..');

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__' || entry.name === 'node_modules') continue;
      out.push(...walkTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
      out.push(full);
    }
  }
  return out;
}

export interface AstOccurrence {
  relFile: string;
  enclosing: string;
  symbol: string;
  line: number;
}

function describeEnclosing(node: ts.Node, sourceFile: ts.SourceFile): string {
  const chain: string[] = [];
  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if (
      ts.isMethodDeclaration(cur)
      || ts.isFunctionDeclaration(cur)
      || ts.isFunctionExpression(cur)
      || ts.isArrowFunction(cur)
    ) {
      if (ts.isMethodDeclaration(cur) && cur.name) {
        const cls = cur.parent && ts.isClassDeclaration(cur.parent) && cur.parent.name
          ? `${cur.parent.name.text}.`
          : '';
        chain.unshift(`${cls}${cur.name.getText(sourceFile)}`);
      } else if (ts.isFunctionDeclaration(cur) && cur.name) {
        chain.unshift(cur.name.text);
      } else if (
        cur.parent
        && ts.isCallExpression(cur.parent)
        && ts.isPropertyAccessExpression(cur.parent.expression)
        && cur.parent.expression.name.text === 'get'
        && cur.parent.arguments[0]
        && ts.isStringLiteral(cur.parent.arguments[0])
      ) {
        chain.unshift(`router.get('${cur.parent.arguments[0].text}')`);
      } else if (cur.parent && ts.isVariableDeclaration(cur.parent) && ts.isIdentifier(cur.parent.name)) {
        chain.unshift(cur.parent.name.text);
      } else {
        chain.unshift('<anonymous>');
      }
    } else if (ts.isTypeAliasDeclaration(cur) || ts.isInterfaceDeclaration(cur)) {
      chain.unshift(`type:${cur.name.text}`);
    } else if (ts.isImportDeclaration(cur)) {
      return '<import>';
    }
    cur = cur.parent;
  }
  return chain[0] ?? '<module>';
}

export function scanAstSymbols(
  files: Array<{ relFile: string; content: string }>,
  symbols: readonly string[],
): AstOccurrence[] {
  const wanted = new Set(symbols);
  const hits: AstOccurrence[] = [];

  for (const { relFile, content } of files) {
    const sf = ts.createSourceFile(relFile, content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const visit = (node: ts.Node) => {
      if (ts.isIdentifier(node) && wanted.has(node.text)) {
        const enclosing = describeEnclosing(node, sf);
        if (enclosing !== '<import>') {
          const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
          hits.push({ relFile, enclosing, symbol: node.text, line: line + 1 });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return hits;
}

const ALLOWED_ASSUME_MEMBERSHIP_ENCLOSING = new Set<string>([
  'services/AccessMapService.ts::AccessMapService.simulate',
  'services/AccessExplorerService.ts::AccessExplorerService.verdictWithAssumedMembership',
  'services/AuthorizationService.ts::AuthorizationService.sqlCondition',
  'services/AuthorizationService.ts::AuthorizationService.sqlConditionInner',
  'services/GrantService.ts::GrantService.activeGrantCondition',
  'services/AccessProfileService.ts::AccessProfileService.activeProfileCondition',
  'utils/objectRoleCondition.ts::activeObjectRoleTargetsCondition',
  'utils/objectRoleCondition.ts::activeObjectRoleCondition',
  'utils/objectRoleCondition.ts::type:ObjectRoleTargetInput',
  'utils/objectRoleCondition.ts::type:ObjectRoleConditionInput',
  'utils/groupOwnerCondition.ts::groupOwnerCondition',
  'utils/groupOwnerCondition.ts::type:GroupOwnerConditionInput',
  'utils/groupOwnerCondition.ts::type:GroupOwnerInput',
  'utils/liveStewardCondition.ts::liveStewardRows',
  'utils/liveStewardCondition.ts::liveStewardCondition',
  'utils/liveStewardCondition.ts::type:LiveStewardConditionInput',
  'utils/liveStewardCondition.ts::type:LiveStewardInput',
]);

// E1299 closed, named list: 4 Group seams + 1 named place each for objectRole, grant, toolAudience, phaseRole + 2 simulation consumers.
const ALLOWED_ASSUME_SIMULATION_ENCLOSING = new Set<string>([
  'services/AccessMapService.ts::AccessMapService.prepareSimulationExecution',
  'services/AccessMapService.ts::AccessMapService.simulateSummary',
  'services/AccessMapService.ts::AccessMapService.parseAndExecuteItemsInTx',
  'services/AccessExplorerService.ts::AccessExplorerService.buildAssumptionFilterSql',
  'services/AccessExplorerService.ts::AccessExplorerService.countWithAssumption',
  'services/AccessExplorerService.ts::AccessExplorerService.pageWithAssumption',
  'services/AuthorizationService.ts::AuthorizationService.sqlCondition',
  'services/AuthorizationService.ts::AuthorizationService.sqlConditionInner',
  'services/GrantService.ts::GrantService.activeGrantCondition',
  'services/AccessProfileService.ts::AccessProfileService.activeProfileCondition',
  'utils/objectRoleCondition.ts::assumedObjectRoleClause',
  'utils/objectRoleCondition.ts::assumedPhaseRoleClause',
  'utils/objectRoleCondition.ts::activeObjectRoleTargetsCondition',
  'utils/objectRoleCondition.ts::activeObjectRoleCondition',
  'utils/toolAudienceCondition.ts::toolAudienceAllowedWithAssumption',
  'utils/simulationAssumption.ts::type:SimulationAssumption',
]);

const ALLOWED_VERDICT_WITH_ASSUMED_CALLERS = new Set<string>([
  'services/AccessMapService.ts::AccessMapService.simulate',
  'services/AccessExplorerService.ts::AccessExplorerService.verdictWithAssumedMembership',
]);

const ALLOWED_COUNT_WITH_ASSUMPTION_CALLERS = new Set<string>([
  'services/AccessMapService.ts::AccessMapService.simulateSummary',
  'services/AccessExplorerService.ts::AccessExplorerService.countWithAssumption',
]);

const ALLOWED_PAGE_WITH_ASSUMPTION_CALLERS = new Set<string>([
  'services/AccessMapService.ts::AccessMapService.parseAndExecuteItemsInTx',
  'services/AccessExplorerService.ts::AccessExplorerService.pageWithAssumption',
]);

const ALLOWED_SIMULATE_ROUTE_AND_SERVICE = new Set<string>([
  "routes/accessMap.ts::router.get('/simulate')",
  "routes/accessMap.ts::router.get('/simulate/summary')",
  "routes/accessMap.ts::router.get('/simulate/items')",
  'services/AccessMapService.ts::AccessMapService.simulate',
  'services/AccessMapService.ts::AccessMapService.simulateSummary',
  'services/AccessMapService.ts::AccessMapService.simulateItems',
]);

const ASSUMPTION_SYMBOLS = [
  'assumeMembership',
  'assumeSimulation',
  'assumeGrant',
  'assumeObjectRole',
  'assumePhaseRole',
  'verdictWithAssumedMembership',
  'countWithAssumption',
  'pageWithAssumption',
  'toolAudienceAllowedWithAssumption',
  'simulate',
  'simulateSummary',
  'simulateItems',
] as const;

function checkCensusViolations(files: Array<{ relFile: string; content: string }>): string[] {
  const occurrences = scanAstSymbols(files, ASSUMPTION_SYMBOLS);
  const errors: string[] = [];
  for (const hit of occurrences) {
    const key = `${hit.relFile}::${hit.enclosing}`;
    if (hit.symbol === 'assumeMembership' && !ALLOWED_ASSUME_MEMBERSHIP_ENCLOSING.has(key)) {
      errors.push(`Disallowed reference to assumeMembership in ${key} (line ${hit.line})`);
    }
    if (
      (hit.symbol === 'assumeSimulation' || hit.symbol === 'assumeGrant' || hit.symbol === 'assumeObjectRole'
        || hit.symbol === 'assumePhaseRole' || hit.symbol === 'toolAudienceAllowedWithAssumption')
      && !ALLOWED_ASSUME_SIMULATION_ENCLOSING.has(key)
    ) {
      errors.push(`Disallowed reference to ${hit.symbol} in ${key} (line ${hit.line})`);
    }
    if (hit.symbol === 'verdictWithAssumedMembership' && !ALLOWED_VERDICT_WITH_ASSUMED_CALLERS.has(key)) {
      errors.push(`Disallowed reference to verdictWithAssumedMembership in ${key} (line ${hit.line})`);
    }
    if (hit.symbol === 'countWithAssumption' && !ALLOWED_COUNT_WITH_ASSUMPTION_CALLERS.has(key)) {
      errors.push(`Disallowed reference to countWithAssumption in ${key} (line ${hit.line})`);
    }
    if (hit.symbol === 'pageWithAssumption' && !ALLOWED_PAGE_WITH_ASSUMPTION_CALLERS.has(key)) {
      errors.push(`Disallowed reference to pageWithAssumption in ${key} (line ${hit.line})`);
    }
    if (
      (hit.symbol === 'simulate' || hit.symbol === 'simulateSummary' || hit.symbol === 'simulateItems')
      && (hit.relFile === 'routes/accessMap.ts' || hit.relFile === 'services/AccessMapService.ts')
    ) {
      if (!ALLOWED_SIMULATE_ROUTE_AND_SERVICE.has(key)) {
        errors.push(`Disallowed reference to ${hit.symbol} in ${key} (line ${hit.line})`);
      }
    }
  }
  return errors;
}

function httpGetJson(url: string, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : null });
      });
    });
    req.on('error', reject);
  });
}

describe('Permission Map v1.4 AST & Contract Census (E1084 Conditions 1-6)', () => {
  const allFiles = walkTsFiles(SRC_ROOT)
    .map((abs) => ({
      relFile: path.relative(SRC_ROOT, abs).replace(/\\/g, '/'),
      content: fs.readFileSync(abs, 'utf8'),
    }))
    .sort((a, b) => a.relFile.localeCompare(b.relFile));

  it('Condition 4: function-level TypeScript AST census isolates assumeMembership to the exact 4 Group seams + verdictWithAssumedMembership + simulate', () => {
    expect(allFiles.length).toBeGreaterThan(20);
    const errors = checkCensusViolations(allFiles);
    expect(errors).toEqual([]);

    const hits = scanAstSymbols(allFiles, ['assumeMembership', 'verdictWithAssumedMembership', 'simulate']);
    const hitKeys = new Set(hits.map((h) => `${h.relFile}::${h.enclosing}`));
    expect(hitKeys.has("routes/accessMap.ts::router.get('/simulate')")).toBe(true);
    expect(hitKeys.has('services/AccessMapService.ts::AccessMapService.simulate')).toBe(true);
    expect(hitKeys.has('services/AccessExplorerService.ts::AccessExplorerService.verdictWithAssumedMembership')).toBe(true);
    expect(hitKeys.has('services/AuthorizationService.ts::AuthorizationService.sqlCondition')).toBe(true);
    expect(hitKeys.has('services/AuthorizationService.ts::AuthorizationService.sqlConditionInner')).toBe(true);
    expect(hitKeys.has('services/GrantService.ts::GrantService.activeGrantCondition')).toBe(true);
    expect(hitKeys.has('services/AccessProfileService.ts::AccessProfileService.activeProfileCondition')).toBe(true);
    expect(hitKeys.has('utils/objectRoleCondition.ts::activeObjectRoleTargetsCondition')).toBe(true);
    expect(hitKeys.has('utils/groupOwnerCondition.ts::groupOwnerCondition')).toBe(true);
    expect(hitKeys.has('utils/liveStewardCondition.ts::liveStewardRows')).toBe(true);

    expect(hitKeys.has('services/AccessExplorerService.ts::AccessExplorerService.verdict')).toBe(false);
    expect(hitKeys.has('services/AccessMapService.ts::AccessMapService.neighbours')).toBe(false);
    expect(hitKeys.has('services/AccessMapService.ts::AccessMapService.why')).toBe(false);
    expect(hitKeys.has('services/AuthorizationService.ts::AuthorizationService.authorizeResource')).toBe(false);
    expect(hitKeys.has('services/AuthorizationService.ts::AuthorizationService.authorizePoint')).toBe(false);
  });

  it('Condition 4 negative control: AST census catches unauthorized functions touching assumeMembership or verdictWithAssumedMembership', () => {
    const mutatedExplorer = allFiles.map((f) =>
      f.relFile === 'services/AccessExplorerService.ts'
        ? { ...f, content: f.content.replace('async verdict(', 'async verdict(assumeMembership?: unknown, ') }
        : f,
    );
    expect(checkCensusViolations(mutatedExplorer).join('\n')).toContain(
      'services/AccessExplorerService.ts::AccessExplorerService.verdict',
    );

    const mutatedMap = allFiles.map((f) =>
      f.relFile === 'services/AccessMapService.ts'
        ? { ...f, content: f.content.replace('async neighbours(', 'async neighbours(assumeMembership?: unknown, ') }
        : f,
    );
    expect(checkCensusViolations(mutatedMap).join('\n')).toContain(
      'services/AccessMapService.ts::AccessMapService.neighbours',
    );

    const mutatedRoute = allFiles.map((f) =>
      f.relFile === 'routes/accessMap.ts'
        ? {
            ...f,
            content: f.content.replace(
              "router.get('/why', async (req: AuthRequest, res: Response): Promise<void> => {",
              "router.get('/why', async (req: AuthRequest, res: Response): Promise<void> => { const _leak = req.query.assumeMembership;",
            ),
          }
        : f,
    );
    expect(checkCensusViolations(mutatedRoute).join('\n')).toContain(
      "routes/accessMap.ts::router.get('/why')",
    );
  });

  it('E1299 negative control: AST census catches assumeSimulation / countWithAssumption reaching neighbours, why, or writes', () => {
    const mutatedNeighbours = allFiles.map((f) =>
      f.relFile === 'services/AccessMapService.ts'
        ? { ...f, content: f.content.replace('async neighbours(', 'async neighbours(assumeSimulation?: unknown, ') }
        : f,
    );
    expect(checkCensusViolations(mutatedNeighbours).join('\n')).toContain(
      'services/AccessMapService.ts::AccessMapService.neighbours',
    );

    const mutatedWrite = allFiles.map((f) =>
      f.relFile === 'services/GrantService.ts'
        ? { ...f, content: f.content.replace('async create(', 'async create(assumeSimulation?: unknown, ') }
        : f,
    );
    expect(checkCensusViolations(mutatedWrite).join('\n')).toContain(
      'services/GrantService.ts::GrantService.create',
    );
  });

  it('PM-VERDICT-BUDGET A: AccessMapService.neighbours never calls AccessExplorerService.verdict()', () => {
    const amContent = fs.readFileSync(path.join(SRC_ROOT, 'services/AccessMapService.ts'), 'utf8');
    const hits = scanAstSymbols([{ relFile: 'services/AccessMapService.ts', content: amContent }], ['verdict']);
    const nonWhyNonSimulate = hits.filter((h) => !['AccessMapService.why', 'AccessMapService.path', 'AccessMapService.simulate', 'AccessMapService.requirements'].includes(h.enclosing));
    expect(nonWhyNonSimulate).toEqual([]);
  });

  it('Conditions 2 & 3: blueprint is in EXPLORER_TYPES and OBJECT_PAGE_READ_SCOPE is enforced', () => {
    expect([...EXPLORER_TYPES]).toContain('blueprint');
    expect([...EXPLORER_OBJECT_TYPES]).toEqual([...EXPLORER_TYPES]);
    expect(OBJECT_PAGE_READ_SCOPE.blueprint).toEqual(['blueprints:read', 'blueprints:use']);
    expect(OBJECT_PAGE_READ_SCOPE.project).toEqual(['projects:read']);
    expect(OBJECT_PAGE_READ_SCOPE.phase).toEqual(['phases:read']);
    expect(OBJECT_PAGE_READ_SCOPE.task).toEqual(['tasks:read']);
    expect(OBJECT_PAGE_READ_SCOPE.report).toEqual(['reports:read']);
    expect(OBJECT_PAGE_READ_SCOPE.skill).toEqual(['skills:read']);
    expect(OBJECT_PAGE_READ_SCOPE.personality).toEqual(['personalities:read']);
    expect(OBJECT_PAGE_READ_SCOPE.service).toEqual(['services:read']);
    expect(OBJECT_PAGE_READ_SCOPE.tool).toEqual(['services:read']);

    expect(scopesSatisfy(['principals:read', 'blueprints:use'], 'blueprints:use')).toBe(true);
    const amSrc = fs.readFileSync(path.join(SRC_ROOT, 'services/AccessMapService.ts'), 'utf8');
    expect(amSrc).toContain('hasObjectPageReadScope');
    expect(amSrc).toContain('canReadObjectForPage');
    const aeSrc = fs.readFileSync(path.join(SRC_ROOT, 'services/AccessExplorerService.ts'), 'utf8');
    expect(aeSrc).toContain('canReadObjectForPage');
  });

  it('Condition 5: knowledge-writer rule precedence is explicitly documented and exported', () => {
    expect(KNOWLEDGE_WRITER_RULE_PRECEDENCE).toEqual([
      '1:root-login-session:full',
      '2:owner-login-session:compartment-label-only-no-provenance',
      '2b:group-member-or-steward:group-writers-no-provenance',
      '3:non-root-admin-or-bearer-without-ownership-or-membership:concealed',
    ]);
    expect(ACCESS_MAP_SEMANTICS).toContain('OBJECT_PAGE_READ_SCOPE');
  });

  it('Condition 1 & Route/Transport/OpenAPI/Docs parity for /access-map', () => {
    expect(PROTECTED_ROUTE_MOUNTS).toContain('/access-map');
    const rule = RULES.find((r) => r.pattern.source.includes('access-map'));
    expect(rule).toBeDefined();
    expect(rule?.methods).toEqual(['GET']);
    expect(rule?.scope).toBe('principals:read');
    expect(routeTransportClassFor('/access-map/categories')).toBe('any');
    expect(routeTransportClassFor('/access-map/neighbours')).toBe('any');
    expect(routeTransportClassFor('/access-map/search')).toBe('any');
    expect(routeTransportClassFor('/access-map/path')).toBe('any');
    expect(routeTransportClassFor('/access-map/requirements')).toBe('any');
    expect(routeTransportClassFor('/access-map/simulate')).toBe('any');

    const paths = (buildOpenApiSpec() as { paths: Record<string, unknown> }).paths;
    expect(paths['/access-map/categories']).toBeDefined();
    expect(paths['/access-map/neighbours']).toBeDefined();
    expect(paths['/access-map/search']).toBeDefined();
    expect(paths['/access-map/why']).toBeDefined();
    expect(paths['/access-map/path']).toBeDefined();
    expect(paths['/access-map/requirements']).toBeDefined();
    expect(paths['/access-map/simulate']).toBeDefined();
    expect(paths['/access-map/simulate/summary']).toBeDefined();
    expect(paths['/access-map/simulate/items']).toBeDefined();

    const apiDoc = fs.readFileSync(path.resolve(SRC_ROOT, '../../docs/api.md'), 'utf8');
    expect(apiDoc).toContain('/access-map/categories');
    expect(apiDoc).toContain('/access-map/neighbours');
    expect(apiDoc).toContain('/access-map/search');
    expect(apiDoc).toContain('/access-map/why');
    expect(apiDoc).toContain('/access-map/path');
    expect(apiDoc).toContain('/access-map/requirements');
    expect(apiDoc).toContain('/access-map/simulate');
    expect(apiDoc).toContain('/access-map/simulate/summary');
    expect(apiDoc).toContain('/access-map/simulate/items');
  });

  it('Runtime query guards: /access-map/neighbours & /why reject activeOnly=false and assumeMembership; /simulate rejects bearers', async () => {
    const app = express();
    app.use('/access-map', (req, _res, next) => {
      (req as any).principal = { id: '11111111-1111-4111-8111-111111111111', handle: 'u', role: 'admin', status: 'active' };
      (req as any).principalScopes = ['principals:read', 'root'];
      (req as any).authTransport = (req.headers['x-test-transport'] as string) ?? 'session';
      next();
    }, accessMapRoutes);

    const server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const r1 = await httpGetJson(`${base}/access-map/neighbours?node=account:11111111-1111-4111-8111-111111111111&activeOnly=false`);
      expect(r1.status).toBe(400);
      expect(r1.body.code).toBe('INVALID_ACCESS_MAP_QUERY');

      const r2 = await httpGetJson(`${base}/access-map/neighbours?node=account:11111111-1111-4111-8111-111111111111&assumeMembership=foo`);
      expect(r2.status).toBe(400);

      const r3 = await httpGetJson(`${base}/access-map/why?principal=11111111-1111-4111-8111-111111111111&object=task:22222222-2222-4222-8222-222222222222&assumeMembership=foo`);
      expect(r3.status).toBe(400);

      const rPathAssume = await httpGetJson(`${base}/access-map/path?from=account:11111111-1111-4111-8111-111111111111&to=task:22222222-2222-4222-8222-222222222222&assumeMembership=foo`);
      expect(rPathAssume.status).toBe(400);
      expect(rPathAssume.body.code).toBe('INVALID_ACCESS_MAP_QUERY');

      const rReqActiveOnly = await httpGetJson(`${base}/access-map/requirements?principal=11111111-1111-4111-8111-111111111111&object=project:22222222-2222-4222-8222-222222222222&activeOnly=false`);
      expect(rReqActiveOnly.status).toBe(400);
      expect(rReqActiveOnly.body.code).toBe('INVALID_ACCESS_MAP_QUERY');

      const rReqAssume = await httpGetJson(`${base}/access-map/requirements?principal=11111111-1111-4111-8111-111111111111&object=project:22222222-2222-4222-8222-222222222222&assumeMembership=foo`);
      expect(rReqAssume.status).toBe(400);
      expect(rReqAssume.body.code).toBe('INVALID_ACCESS_MAP_QUERY');

      const rBearerSim = await httpGetJson(
        `${base}/access-map/simulate?groupId=11111111-1111-4111-8111-111111111111`,
        { 'x-test-transport': 'principal_api_key' },
      );
      expect(rBearerSim.status).toBe(403);
      expect(rBearerSim.body.code).toBe('LOGIN_SESSION_REQUIRED');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
