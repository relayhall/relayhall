/**
 * Card a5ff4546 (owner ruling E766): the dashboard's Dependency controls.
 *
 * (A) The display hint `dependencyAccess` that GET /tasks/{id} carries is
 *     asked of the same stages the two write routes pass. For every caller in
 *     the matrix, the hint says `allowed` exactly when the PRODUCTION door
 *     (sharedAuthorizationMiddleware in front of the real tasks router) admits
 *     the act, and a concealed Task is a denied hint and a 404 at the door.
 *     The question the card asks a reviewer - could the dashboard let anyone
 *     do an act the REST door would refuse? - is answered by the dashboard
 *     sending the REST request itself; this proves the hint never OFFERS a
 *     control the door refuses, and never hides one it admits, on this matrix.
 * (B) Four planes, one route pair (owner ruling E537): the dashboard, the CLI
 *     and the MCP tools all send POST /tasks/{id}/dependencies and DELETE
 *     /tasks/{id}/dependencies/{depTaskId}, and the MCP tools declare the scope
 *     the route ceiling enforces. The behaviour of each plane is proven in its
 *     own suite (TaskDependenciesField.test.tsx, cli/test_task_dependencies.py,
 *     and dependencyPlanningLive.test.ts against real PostgreSQL).
 * (C) The Connector hold (the beta.145 merge review): the hint never reads
 *     Connector holds, so a Task read stays free of hold reads (the hold's own
 *     contract, connectorHoldsLive). A held Connector may therefore be shown a
 *     control; the door answers 423 USAGE_HOLD and the store is never reached.
 *     That is the one documented difference between hint and door.
 *
 * Only the object-grant adapter, the account-control read and the store are
 * doubles; the route ceiling, the role ceiling, the verifier-Agent cap and the
 * point stage's concealment run as in production.
 */
import express from 'express';
import fs from 'fs';
import http from 'http';
import path from 'path';
import type { AddressInfo } from 'net';

const TASK = 'a5ff4546-3f51-411b-be1d-ad3ad8721d63';
const DEP = '11111111-1111-4111-8111-111111111111';

jest.mock('../db/connection', () => ({
  pool: { query: jest.fn(async () => ({ rows: [] })), connect: jest.fn(async () => ({ query: jest.fn(async () => ({ rows: [] })), release: jest.fn() })) },
}));

/** principal id -> the Task verbs its grants carry on TASK (and read on DEP). */
const grants = new Map<string, Set<string>>();
const verbsOf = (actor: any) => grants.get(String(actor?.principalId)) ?? new Set<string>();
jest.mock('../services/AuthorizationRepository', () => ({
  authorizationRepository: {
    authorizePoint: jest.fn(async (actor: unknown, _type: string, _id: string, action: string) => {
      const verbs = verbsOf(actor);
      return { exists: true, concealed: !verbs.has('read'), allowed: verbs.has(action), resourceId: TASK };
    }),
    authorizedIds: jest.fn(async (actor: unknown, _type: string, ids: string[], action: string) =>
      new Set(verbsOf(actor).has(action) ? ids : [])),
  },
}));

const accountControlled = new Set<string>();
jest.mock('../services/AccountControlService', () => ({
  ...(jest.requireActual('../services/AccountControlService') as Record<string, unknown>),
  resourceAccountControl: jest.fn(async (_client: unknown, _type: string, _id: string, actor: any) =>
    (accountControlled.has(String(actor?.principalId)) ? 'account' : null)),
}));

const addSpy = jest.fn(async () => undefined);
const removeSpy = jest.fn(async () => undefined);
jest.mock('../services/TaskManagerDB', () => ({
  ...(jest.requireActual('../services/TaskManagerDB') as Record<string, unknown>),
  taskManagerDB: {
    getTask: jest.fn(async (id: string) => ({ id, title: `Task ${id.slice(0, 8)}`, status: 'todo' })),
    addDependency: (...args: unknown[]) => (addSpy as any)(...args),
    removeDependency: (...args: unknown[]) => (removeSpy as any)(...args),
    getTaskDependencies: jest.fn(async () => ({ dependsOn: [], blockedBy: [] })),
    isTaskBlocked: jest.fn(async () => false),
  },
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const tasksModule = require('../routes/tasks');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { requiredScopeFor } = require('../utils/scopeMap');

interface Caller {
  label: string; id: string; role: string; scopes: string[]; verbs: string[];
  accountControl?: boolean; links?: unknown[];
  expect: { add: boolean; remove: boolean; concealed?: boolean };
}
const caller = (n: number) => `0000000${n}-0000-4000-8000-00000000000${n}`;
const CALLERS: Caller[] = [
  { label: 'a Task writer adds but cannot remove (removal is the admin act)', id: caller(1), role: 'user',
    scopes: ['tasks:read', 'tasks:write'], verbs: ['read', 'write'], expect: { add: true, remove: false } },
  { label: 'a Task administrator adds and removes', id: caller(2), role: 'user',
    scopes: ['tasks:read', 'tasks:write'], verbs: ['read', 'write', 'admin'], expect: { add: true, remove: true } },
  { label: 'a read-only credential is refused at the route ceiling even with write and admin grants', id: caller(3), role: 'user',
    scopes: ['tasks:read'], verbs: ['read', 'write', 'admin'], expect: { add: false, remove: false } },
  { label: 'a reader may neither add nor remove', id: caller(4), role: 'user',
    scopes: ['tasks:read', 'tasks:write'], verbs: ['read'], expect: { add: false, remove: false } },
  { label: 'a caller who cannot read the Task is concealed', id: caller(5), role: 'user',
    scopes: ['tasks:read', 'tasks:write'], verbs: [], expect: { add: false, remove: false, concealed: true } },
  { label: 'the account-control arm admits removal for the controlling Account', id: caller(6), role: 'user',
    scopes: ['tasks:read', 'tasks:write'], verbs: ['read'], accountControl: true, expect: { add: false, remove: true } },
  { label: 'a verifier Agent is capped to its verify act', id: caller(7), role: 'user',
    scopes: ['tasks:read', 'tasks:write'], verbs: ['read', 'write', 'admin'],
    links: [{ principalId: caller(7), kind: 'agent', boundTaskRole: 'verifier', boundTaskId: TASK, parentPrincipalId: caller(8) }],
    expect: { add: false, remove: false } },
  // E766 review leftover 1: the account-control arm reads only for a credential
  // carrying the family's write scope, so a read-only credential of the
  // controlling Account is refused removal at the route ceiling.
  { label: 'an account-controlled caller holding only tasks:read is refused removal (the arm needs tasks:write)', id: caller(9), role: 'user',
    scopes: ['tasks:read'], verbs: ['read'], accountControl: true, expect: { add: false, remove: false } },
];

let current: Caller;
let server: http.Server;
let base: string;

beforeAll(() => {
  const app = express();
  app.use(express.json());
  // Stand-in for authMiddleware's identity effect only.
  app.use((req, _res, next) => {
    Object.assign(req as any, {
      userId: `caller-${current.id.slice(0, 8)}`, authMethod: 'principal_api_key',
      principal: { id: current.id, role: current.role, kind: 'service', handle: `caller-${current.id.slice(0, 8)}` },
      scopes: current.scopes, delegationLinks: current.links,
    });
    next();
  });
  // The hint as GET /tasks/{id} computes it, behind the same middleware (a GET).
  app.get('/hint/:id', async (req, res) => { res.json(await tasksModule.taskDependencyAccess(req, req.params.id)); });
  app.use('/tasks', sharedAuthorizationMiddleware, tasksModule.default);
  server = app.listen(0);
  // A slow step between requests (the cold MCP-registry load in (B) blocks the
  // event loop for several seconds) must never let the server's default 5 s
  // keep-alive timer close a socket the next request is about to reuse
  // (ECONNRESET, review B3). Belt: a generous idle timeout. Braces: send()
  // below closes every connection, so no test depends on a kept-alive socket.
  server.keepAliveTimeout = 120_000;
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>(resolve => server.close(() => resolve())));
beforeEach(() => { grants.clear(); accountControlled.clear(); addSpy.mockClear(); removeSpy.mockClear(); });

async function send(method: string, route: string, body?: unknown) {
  // `Connection: close`: one fresh socket per request, never a reused idle one.
  const response = await fetch(`${base}${route}`, {
    method, headers: { 'Content-Type': 'application/json', Connection: 'close' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, json: await response.json().catch(() => ({})) as any };
}

describe('(A) the dashboard hint answers what the REST door does', () => {
  test.each(CALLERS.map(c => [c.label, c]))('%s', async (_label, c) => {
    current = c;
    grants.set(c.id, new Set(c.verbs));
    if (c.accountControl) accountControlled.add(c.id);
    const hint = (await send('GET', `/hint/${TASK}`)).json;
    const add = await send('POST', `/tasks/${TASK}/dependencies`, { dependsOn: DEP });
    const remove = await send('DELETE', `/tasks/${TASK}/dependencies/${DEP}`);

    // The hint and the door agree, act by act.
    expect({ add: hint.add.allowed, remove: hint.remove.allowed })
      .toEqual({ add: add.status === 201, remove: remove.status === 200 });
    expect({ add: hint.add.allowed, remove: hint.remove.allowed }).toEqual({ add: c.expect.add, remove: c.expect.remove });
    // A refused act never reached the store.
    expect(addSpy).toHaveBeenCalledTimes(c.expect.add ? 1 : 0);
    expect(removeSpy).toHaveBeenCalledTimes(c.expect.remove ? 1 : 0);
    for (const [decision, answer] of [[hint.add, add], [hint.remove, remove]] as const) {
      if (decision.allowed) { expect(decision.reason).toBeNull(); continue; }
      expect([403, 404]).toContain(answer.status);
      // Concealment is one answer on both planes: a Task the caller cannot read.
      expect(decision.reason === 'RESOURCE_NOT_FOUND').toBe(answer.status === 404);
      if (c.expect.concealed) expect(answer.json.code).toBe('RESOURCE_NOT_FOUND');
    }
  });

  test('a store failure in the account-control read denies the hint instead of throwing', async () => {
    current = CALLERS[0];
    grants.set(current.id, new Set(['read', 'write']));
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { resourceAccountControl } = require('../services/AccountControlService');
    (resourceAccountControl as jest.Mock).mockRejectedValueOnce(new Error('store down'));
    const hint = (await send('GET', `/hint/${TASK}`)).json;
    expect(hint.remove).toEqual({ allowed: false, reason: 'AUTHORIZATION_UNAVAILABLE' });
  });
});

describe('(B) four planes send the same two requests (owner ruling E537)', () => {
  const root = path.join(__dirname, '..', '..', '..');
  const read = (relative: string) => fs.readFileSync(path.join(root, relative), 'utf8');

  test('MCP: the two tools compose exactly these routes and declare the scope the route ceiling enforces', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { MCP_TOOLS } = require('../mcp/registry');
    const tool = (name: string) => MCP_TOOLS.find((candidate: { name: string }) => candidate.name === name);
    expect(tool('relayhall_task_dependency_add').scope).toBe(requiredScopeFor('POST', `/tasks/${TASK}/dependencies`));
    expect(tool('relayhall_task_dependency_remove').scope).toBe(requiredScopeFor('DELETE', `/tasks/${TASK}/dependencies/${DEP}`));
    const registry = read('backend/src/mcp/registry.ts');
    expect(registry).toContain("method: 'POST', path: `/tasks/${encodeURIComponent(taskId)}/dependencies`,");
    expect(registry).toContain("path: `/tasks/${encodeURIComponent(taskId)}/dependencies/${encodeURIComponent(dependsOnTaskId)}`,");
  });

  test('CLI: add-dep and remove-dep send the same routes', () => {
    const cli = read('cli/relayhall');
    expect(cli).toContain('api("POST", f"/tasks/{task_id}/dependencies", {');
    expect(cli).toContain('api("DELETE", f"/tasks/{task_id}/dependencies/{depends_on_id}")');
  });

  test('dashboard: the Relations field sends the same routes and reads the hint, never a client-side rule', () => {
    const field = read('frontend/src/components/tasks/TaskDependenciesField.tsx');
    expect(field).toContain("send('POST', `/tasks/${encodeURIComponent(taskId)}/dependencies`,");
    expect(field).toContain('`/tasks/${encodeURIComponent(taskId)}/dependencies/${encodeURIComponent(dependency.id)}`');
    expect(field).toContain('const canAdd = access?.add?.allowed === true;');
    expect(field).toContain('const canRemove = access?.remove?.allowed === true;');
    // No role, scope or grant is read on the client to decide.
    expect(field).not.toMatch(/scopes|grants|useMyPrincipal|ownerPrincipalId|shepherdPrincipalId|verifierPrincipalId/);
  });

  test('REST: GET /tasks/{id} carries the hint and the OpenAPI document describes it', () => {
    const routes = read('backend/src/routes/tasks.ts');
    expect(routes).toContain('dependencyAccess: await taskDependencyAccess(req as AuthRequest, task.id),');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { buildOpenApiSpec } = require('../openapi/spec');
    const shape = buildOpenApiSpec().components.schemas.TaskReadShape.properties.dependencyAccess;
    expect(shape.required).toEqual(['add', 'remove']);
    expect(shape.readOnly).toBe(true);
  });
});

describe('(C) the Connector hold: the hint reads no holds; the door still answers 423', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { connectorHoldService } = require('../services/ConnectorHoldService');
  const CONNECTOR = '0000000a-0000-4000-8000-00000000000a';
  const ACCOUNT = '0000000b-0000-4000-8000-00000000000b';
  const connectorCaller: Caller = {
    label: 'a Connector of an Account', id: CONNECTOR, role: 'user', scopes: ['tasks:read', 'tasks:write'],
    verbs: ['read', 'write', 'admin'], links: [{ principalId: CONNECTOR, kind: 'service', parentPrincipalId: ACCOUNT }],
    expect: { add: true, remove: true },
  };
  const hold = { id: 'b0000000-0000-4000-8000-000000000001', connectorId: CONNECTOR, agentsOnly: false,
    reasonCode: 'budget', reasonText: 'Budget reached', expiresAt: null };

  test.each([
    ['not held: hint and door agree, and the hint reads no hold', [] as unknown[]],
    ['held: the hint still reads no hold and shows the control; the door answers 423 USAGE_HOLD', [hold]],
  ])('%s', async (_label, holds) => {
    current = connectorCaller;
    grants.set(CONNECTOR, new Set(connectorCaller.verbs));
    const reads = jest.spyOn(connectorHoldService, 'holdsInForceForConnector').mockResolvedValue(holds);
    try {
      const hint = (await send('GET', `/hint/${TASK}`)).json;
      // The hint is computed on a Task READ: no hold read (0), held or not.
      expect(reads).toHaveBeenCalledTimes(0);
      expect(hint).toEqual({ add: { allowed: true, reason: null }, remove: { allowed: true, reason: null } });
      const add = await send('POST', `/tasks/${TASK}/dependencies`, { dependsOn: DEP });
      const remove = await send('DELETE', `/tasks/${TASK}/dependencies/${DEP}`);
      // Each write is gated by the hold: one hold read per request.
      expect(reads).toHaveBeenCalledTimes(2);
      if (holds.length === 0) {
        expect([add.status, remove.status]).toEqual([201, 200]);
        expect(addSpy).toHaveBeenCalledTimes(1);
        expect(removeSpy).toHaveBeenCalledTimes(1);
      } else {
        expect([add.status, add.json.code, remove.status, remove.json.code]).toEqual([423, 'USAGE_HOLD', 423, 'USAGE_HOLD']);
        expect(addSpy).not.toHaveBeenCalled();
        expect(removeSpy).not.toHaveBeenCalled();
      }
    } finally {
      reads.mockRestore();
    }
  });
});
