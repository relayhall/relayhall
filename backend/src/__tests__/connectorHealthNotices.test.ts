import express from 'express';
import http from 'http';

const mockQuery = jest.fn();
const mockConnect = jest.fn();
jest.mock('../db/connection', () => ({
  pool: { query: (...args: any[]) => mockQuery(...args), connect: (...args: any[]) => mockConnect(...args) },
}));

import connectorsRouter from '../routes/connectors';
import { requiredScopeFor, scopesSatisfy } from '../utils/scopeMap';
import type { AuthRequest } from '../middleware/auth';

const VIEWER_A = '11111111-1111-4111-8111-111111111111';
const VIEWER_B = '22222222-2222-4222-8222-222222222222';
const CONN_1 = 'aaaa0001-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CONN_RETIRED = 'aaaa0002-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

describe('ConnectorHealthNotice server-side dismissal persistence (1f50a257)', () => {
  let server: http.Server;
  let baseUrl = '';
  let currentReq: Partial<AuthRequest>;
  let store: Map<string, any>;
  let knownConnectors: Map<string, { status: string; ownerId: string }>;

  beforeAll((done) => {
    const app = express();
    app.use(express.json());
    app.use('/connectors', (req, res, next) => {
      const a = req as AuthRequest;
      a.principal = currentReq.principal as any;
      a.authMethod = currentReq.authMethod as any;
      a.scopes = currentReq.scopes;
      a.authorizationActor = currentReq.authorizationActor as any;
      const required = requiredScopeFor(req.method, `/connectors${req.path}`);
      if (!scopesSatisfy(a.scopes, required)) {
        res.status(403).json({ code: 'SCOPE_CEILING', required });
        return;
      }
      next();
    }, connectorsRouter);
    server = app.listen(0, () => {
      const addr = server.address();
      baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
      done();
    });
  });

  afterAll((done) => {
    server.close(done);
  });

  beforeEach(() => {
    store = new Map();
    knownConnectors = new Map([
      [CONN_1, { status: 'published', ownerId: VIEWER_A }],
      [CONN_RETIRED, { status: 'retired', ownerId: VIEWER_A }],
    ]);
    currentReq = {
      principal: { id: VIEWER_A, handle: 'viewer-a', kind: 'human', role: 'member', status: 'active' } as any,
      authMethod: 'session',
      scopes: ['services:read'],
      authorizationActor: { principalId: VIEWER_A, handle: 'viewer-a', role: 'member', scopes: ['services:read'], authenticated: true, authMethod: 'session' },
    };

    mockQuery.mockReset();
    mockQuery.mockImplementation(async (sql: string, params: any[] = []) => {
      const q = sql.replace(/\s+/g, ' ').trim();
      if (q.includes('FROM connector_health_notice_dismissals d')) {
        const viewerId = String(params[0]).toLowerCase();
        const rows = [...store.values()]
          .filter((r) => r.viewer_principal_id === viewerId)
          .filter((r) => knownConnectors.get(r.connector_principal_id)?.status !== 'retired');
        return { rows };
      }
      if (q.includes('FROM principals p LEFT JOIN services s ON s.principal_id = p.id WHERE p.id = $1::uuid')) {
        const cid = String(params[0]).toLowerCase();
        const found = knownConnectors.get(cid);
        if (!found || found.status === 'retired') return { rows: [] };
        return { rows: [{ id: cid }] };
      }
      if (q.startsWith('INSERT INTO connector_health_notice_dismissals')) {
        const [viewerId, cid, category, mode, signature, connectorName, headline] = params;
        const row = {
          viewer_principal_id: String(viewerId).toLowerCase(),
          connector_principal_id: String(cid).toLowerCase(),
          category,
          mode,
          signature,
          connector_name: connectorName,
          headline,
          updated_at: '2026-12-15T12:00:00.000Z',
        };
        store.set(`${row.viewer_principal_id}::${row.connector_principal_id}::${row.category}`, row);
        return { rows: [row] };
      }
      if (q.startsWith('DELETE FROM connector_health_notice_dismissals')) {
        const key = `${String(params[0]).toLowerCase()}::${String(params[1]).toLowerCase()}::${String(params[2])}`;
        const existed = store.delete(key);
        return { rows: existed ? [{ connector_principal_id: params[1] }] : [] };
      }
      return { rows: [] };
    });
  });

  async function call(method: string, path: string, body?: unknown) {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: (await res.json()) as any };
  }

  it('persists acknowledge & ignore dismissals per viewer, enforces scopeMap & validation, and supports restore', async () => {
    expect(requiredScopeFor('GET', '/connectors/health-notices/dismissals')).toBe('services:read');
    expect(requiredScopeFor('PUT', '/connectors/health-notices/dismissals')).toBe('authenticated');
    expect(requiredScopeFor('DELETE', `/connectors/health-notices/dismissals/${CONN_1}/version_drift`)).toBe('authenticated');

    const empty = await call('GET', '/connectors/health-notices/dismissals');
    expect(empty.status).toBe(200);
    expect(empty.json.dismissals).toEqual([]);

    const savedAck = await call('PUT', '/connectors/health-notices/dismissals', {
      connectorPrincipalId: CONN_1,
      category: 'version_drift',
      mode: 'acknowledged',
      signature: '1.0.0-beta.274->1.0.0-beta.276',
      connectorName: 'PC turbo Codex',
      headline: 'Update available',
    });
    expect(savedAck.status).toBe(200);
    expect(savedAck.json.dismissal.mode).toBe('acknowledged');
    expect(savedAck.json.dismissal.signature).toBe('1.0.0-beta.274->1.0.0-beta.276');

    const savedIgnore = await call('PUT', '/connectors/health-notices/dismissals', {
      connectorPrincipalId: CONN_1,
      category: 'manual_mode',
      mode: 'ignored',
      signature: 'anything',
      connectorName: 'PC turbo Codex',
      headline: 'Manual mode',
    });
    expect(savedIgnore.status).toBe(200);
    expect(savedIgnore.json.dismissal.signature).toBe('*');

    const listedA = await call('GET', '/connectors/health-notices/dismissals');
    expect(listedA.status).toBe(200);
    expect(listedA.json.dismissals).toHaveLength(2);

    // Different viewer sees only their own dismissal state
    currentReq = {
      principal: { id: VIEWER_B, handle: 'viewer-b', kind: 'human', role: 'member', status: 'active' } as any,
      authMethod: 'session',
      scopes: ['services:read'],
      authorizationActor: { principalId: VIEWER_B, handle: 'viewer-b', role: 'member', scopes: ['services:read'], authenticated: true, authMethod: 'session' },
    };
    const listedB = await call('GET', '/connectors/health-notices/dismissals');
    expect(listedB.status).toBe(200);
    expect(listedB.json.dismissals).toEqual([]);

    // Switch back to Viewer A and restore one category
    currentReq.principal = { id: VIEWER_A, handle: 'viewer-a', kind: 'human', role: 'member', status: 'active' } as any;
    const deleted = await call('DELETE', `/connectors/health-notices/dismissals/${CONN_1}/manual_mode`);
    expect(deleted.status).toBe(200);
    expect(deleted.json.deleted).toBe(true);

    const listedAfterDelete = await call('GET', '/connectors/health-notices/dismissals');
    expect(listedAfterDelete.json.dismissals).toHaveLength(1);
    expect(listedAfterDelete.json.dismissals[0].category).toBe('version_drift');

    // Retired/unknown connector fails with 404 and invalid category fails with 422
    const retiredRes = await call('PUT', '/connectors/health-notices/dismissals', {
      connectorPrincipalId: CONN_RETIRED,
      category: 'version_drift',
      mode: 'ignored',
      signature: '*',
    });
    expect(retiredRes.status).toBe(404);

    const badCat = await call('PUT', '/connectors/health-notices/dismissals', {
      connectorPrincipalId: CONN_1,
      category: 'bogus_category',
      mode: 'ignored',
      signature: '*',
    });
    expect(badCat.status).toBe(422);

    // Service/connector token cannot write human dismissal state
    currentReq = {
      principal: { id: CONN_1, handle: 'conn-1', kind: 'service', role: 'service', status: 'active', parentPrincipalId: VIEWER_A } as any,
      authMethod: 'principal_api_key',
      scopes: ['services:read'],
    };
    const serviceWrite = await call('PUT', '/connectors/health-notices/dismissals', {
      connectorPrincipalId: CONN_1,
      category: 'version_drift',
      mode: 'ignored',
      signature: '*',
    });
    expect(serviceWrite.status).toBe(403);
    expect(serviceWrite.json.code).toBe('HUMAN_SESSION_REQUIRED');
  });

  it('fails soft with empty dismissals if table has not migrated yet (42P01)', async () => {
    mockQuery.mockRejectedValueOnce(Object.assign(new Error('missing table'), { code: '42P01' }));
    const res = await call('GET', '/connectors/health-notices/dismissals');
    expect(res.status).toBe(200);
    expect(res.json.dismissals).toEqual([]);
  });
});
