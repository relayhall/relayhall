/**
 * Lifecycle pin race design, slice S0 (option E0-A, owner question Q6 A).
 *
 * Publishing a knowledge source's descriptor (`PUT /services/:id/descriptor`,
 * act X14) and updating its metadata (`PATCH /services/:id`, act X15) rotate
 * the Service revision the lifecycle exporter pins. They are a person's acts:
 * every caller that is not a signed-in session is refused
 * `403 BEARER_ACT_REQUIRES_SESSION`, exactly as retire and delete of a
 * knowledge source already are. A signed-in session keeps working and the act
 * then carries an audit actor (leftover L1). Other Services are unchanged.
 *
 * The registry is a double so the refusal is measured on the real router with
 * no database; the audit row itself is measured on the real registry in
 * `knowledgeSourceRecordAudit.test.ts`.
 */
import express from 'express';
import fs from 'fs';
import http from 'http';
import path from 'path';

const KNOWLEDGE_ID = '11111111-1111-4111-8111-111111111111';
const PLAIN_ID = '22222222-2222-4222-8222-222222222222';
const REVISION = '33333333-3333-4333-8333-333333333333';

function serviceRow(id: string) {
  return { id, slug: id === KNOWLEDGE_ID ? 'knowledge-fixture' : 'plain-fixture', kind: 'service', revision: REVISION };
}

jest.mock('../services/ServiceRegistry', () => {
  const actual = jest.requireActual('../services/ServiceRegistry');
  return {
    ...actual,
    serviceRegistry: {
      getByIdOrSlug: jest.fn(async (id: string) => serviceRow(id)),
      isKnowledgeSource: jest.fn(async (service: { id: string }) => service.id === KNOWLEDGE_ID),
      update: jest.fn(async (id: string) => ({ ...serviceRow(id), name: 'Renamed' })),
      publishDescriptor: jest.fn(async (id: string) => ({
        service: serviceRow(id),
        descriptorVersion: { version: 2, contentHash: 'h', descriptor: { options: [] } },
      })),
    },
  };
});

import servicesRouter from '../routes/services';
import { serviceRegistry } from '../services/ServiceRegistry';
import {
  BEARER_ACT_REQUIRES_SESSION,
  enrichBearerRefusalBody,
  getHumanActEntry,
  validateHumanActCatalogue,
} from '../utils/humanActs';

const registry = serviceRegistry as unknown as Record<'update' | 'publishDescriptor' | 'isKnowledgeSource', jest.Mock>;

let server: http.Server;
let baseUrl: string;

beforeAll((done) => {
  const app = express();
  app.use(express.json());
  // Stands in for the auth middleware: the test names the caller's kind.
  app.use((req, _res, next) => {
    const kind = req.headers['x-test-auth-method'];
    if (typeof kind === 'string' && kind) {
      Object.assign(req, {
        authMethod: kind,
        principal: { id: '44444444-4444-4444-8444-444444444444', handle: 'fixture-caller' },
      });
    }
    next();
  });
  app.use('/services', servicesRouter);
  server = app.listen(0, () => {
    const address = server.address();
    baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
    done();
  });
});

afterAll((done) => { server.close(done); });
beforeEach(() => { jest.clearAllMocks(); });

function call(
  method: string,
  route: string,
  authMethod: string | null,
  body: unknown,
): Promise<{ status: number; json: Record<string, any> }> {
  const payload = JSON.stringify(body);
  const headers: Record<string, string | number> = {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(payload),
    'If-Match': REVISION,
  };
  if (authMethod) headers['x-test-auth-method'] = authMethod;
  return new Promise((resolve, reject) => {
    const request = http.request(`${baseUrl}${route}`, { method, headers }, (response) => {
      let text = '';
      response.on('data', (chunk) => { text += chunk; });
      response.on('end', () => resolve({ status: response.statusCode ?? 0, json: JSON.parse(text || '{}') }));
    });
    request.on('error', reject);
    request.write(payload);
    request.end();
  });
}

const ACTS = [
  { actId: 'X14', method: 'PUT', suffix: '/descriptor', body: { descriptor: { options: [] } }, writer: 'publishDescriptor' as const, ok: 201 },
  { actId: 'X15', method: 'PATCH', suffix: '', body: { name: 'Renamed' }, writer: 'update' as const, ok: 200 },
];

const NON_SESSION_CALLERS = ['principal_api_key', 'legacy_api_key', 'reports_read_key', null];
const SESSION_CALLERS = ['session', 'dashboard_jwt', 'cli_session'];

describe.each(ACTS)('$method /services/:id$suffix ($actId)', ({ actId, method, suffix, body, writer, ok }) => {
  it.each(NON_SESSION_CALLERS)('refuses a %s caller on a knowledge source, and writes nothing', async (authMethod) => {
    const answer = await call(method, `/services/${KNOWLEDGE_ID}${suffix}`, authMethod, body);
    expect(answer.status).toBe(403);
    expect(answer.json.code).toBe(BEARER_ACT_REQUIRES_SESSION);
    expect(String(answer.json.error)).toMatch(/knowledge source/);
    expect(String(answer.json.error)).toMatch(/signed-in dashboard session/);
    expect(registry[writer]).not.toHaveBeenCalled();
    if (authMethod) {
      // A bearer gets the standard block: the act and why it is not fileable.
      expect(answer.json.standard).toBe(BEARER_ACT_REQUIRES_SESSION);
      expect(answer.json.actId).toBe(actId);
      expect(answer.json.file).toBeUndefined();
      expect(typeof answer.json.notFileable?.reason).toBe('string');
    }
  });

  it('refuses a bearer dry run on a knowledge source too', async () => {
    const answer = await call(method, `/services/${KNOWLEDGE_ID}${suffix}?dryRun=true`, 'principal_api_key', body);
    expect(answer.status).toBe(403);
    expect(answer.json.code).toBe(BEARER_ACT_REQUIRES_SESSION);
    expect(registry[writer]).not.toHaveBeenCalled();
  });

  it.each(SESSION_CALLERS)('lets a %s caller act on a knowledge source, with an audit actor', async (authMethod) => {
    const answer = await call(method, `/services/${KNOWLEDGE_ID}${suffix}`, authMethod, body);
    expect(answer.status).toBe(ok);
    expect(registry[writer]).toHaveBeenCalledTimes(1);
    const options = registry[writer].mock.calls[0][4];
    expect(options.dryRun).toBe(false);
    expect(options.auditActor).toMatchObject({ authMethod, handle: 'fixture-caller' });
  });

  it('leaves another Service unchanged: a bearer still acts, and no audit actor is passed', async () => {
    const answer = await call(method, `/services/${PLAIN_ID}${suffix}`, 'principal_api_key', body);
    expect(answer.status).toBe(ok);
    expect(registry[writer]).toHaveBeenCalledTimes(1);
    // Card e8abb985 OL-1: a descriptor publish also names whose read authority its impact
    // count runs under; still no audit actor for a plain (non-Connector) Service.
    const options = registry[writer].mock.calls[0][4];
    expect(Object.keys(options).sort()).toEqual(writer === 'publishDescriptor' ? ['dryRun', 'impactActor'] : ['dryRun']);
    expect(options.dryRun).toBe(false);
    expect(options.auditActor).toBeUndefined();
  });

  it('asks the registry whether the Service is a knowledge source', async () => {
    await call(method, `/services/${KNOWLEDGE_ID}${suffix}`, 'principal_api_key', body);
    expect(registry.isKnowledgeSource).toHaveBeenCalledWith(expect.objectContaining({ id: KNOWLEDGE_ID }));
  });
});

describe('the catalogue rows X14 and X15', () => {
  it('are valid, not fileable, and match only their own refusal code', () => {
    for (const actId of ['X14', 'X15']) {
      const entry = getHumanActEntry(actId);
      expect(entry).toBeDefined();
      expect(validateHumanActCatalogue([entry!]).errors).toEqual([]);
      expect(entry).toMatchObject({ path: 'not_proposed', conditional: 'code_only', matchCodes: [BEARER_ACT_REQUIRES_SESSION], status: 403 });
      expect(entry!.targetType).toBeUndefined();
    }
    expect([getHumanActEntry('X14')!.method, getHumanActEntry('X14')!.route]).toEqual(['PUT', '/services/:id/descriptor']);
    expect([getHumanActEntry('X15')!.method, getHumanActEntry('X15')!.route]).toEqual(['PATCH', '/services/:id']);
  });

  it('do not relabel another 403 on the same routes (a scope refusal stays as it is)', () => {
    const bearer = (m: string, p: string): any => ({
      method: m, baseUrl: '/api/services', path: p, originalUrl: `/api/services${p}`,
      authMethod: 'principal_api_key', body: {}, query: {},
    });
    const scopeRefusal = () => ({ success: false, error: 'Forbidden', code: 'FORBIDDEN' });
    const put = enrichBearerRefusalBody(bearer('PUT', `/${PLAIN_ID}/descriptor`), 403, scopeRefusal());
    expect([put.standard, put.actId]).toEqual([undefined, undefined]);
    const patch = enrichBearerRefusalBody(bearer('PATCH', `/${PLAIN_ID}`), 403, scopeRefusal());
    expect([patch.standard, patch.actId]).toEqual([undefined, undefined]);
    // DELETE /services/:id keeps its own row.
    const del = enrichBearerRefusalBody(bearer('DELETE', `/${PLAIN_ID}`), 403, scopeRefusal());
    expect(del.actId).toBe('X10');
  });
});

describe('MCP stays without these two acts', () => {
  // The in-process MCP ingress dispatches through the same routers, so the
  // refusal above holds there too; the design keeps descriptor publish (and
  // the metadata update) absent from MCP altogether. This reads every board
  // call the MCP layer makes and fails if one writes a Service record.
  const mcpDir = path.join(__dirname, '..', 'mcp');
  const calls: Array<{ method: string; route: string; file: string }> = [];
  for (const name of fs.readdirSync(mcpDir).filter((f) => f.endsWith('.ts'))) {
    const text = fs.readFileSync(path.join(mcpDir, name), 'utf8');
    const pattern = /method\s*:\s*'([A-Z]+)'\s*,\s*path\s*:\s*[`'"]([^`'"]*)/g;
    for (let m = pattern.exec(text); m; m = pattern.exec(text)) calls.push({ method: m[1], route: m[2], file: name });
  }

  it('reads Service records over MCP (the census is not empty)', () => {
    expect(calls.some((c) => c.method === 'GET' && c.route.startsWith('/services'))).toBe(true);
    expect(calls.some((c) => c.method !== 'GET')).toBe(true);
  });

  it('never publishes a descriptor or updates a Service over MCP', () => {
    // Card e8abb985 OL-4, exempt by name: the remap PREVIEW posts with dryRun=true and writes nothing
    // (c4McpSurface pins that it is the only /drift/remap call and is dry-run only); it is not a Service write.
    const REMAP_PREVIEW = { method: 'POST', route: '/services/${encodeURIComponent(args.serviceId)}/drift/remap', file: 'registry.ts' };
    const writes = calls.filter((c) => c.method !== 'GET' && /^\/services(\/|$)/.test(c.route));
    expect(writes.filter((c) => !(c.method === REMAP_PREVIEW.method && c.route === REMAP_PREVIEW.route && c.file === REMAP_PREVIEW.file))).toEqual([]);
    expect(writes.filter((c) => c.route === REMAP_PREVIEW.route)).toEqual([REMAP_PREVIEW]);
  });
});
