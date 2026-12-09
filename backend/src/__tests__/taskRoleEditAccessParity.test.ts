/**
 * Card b3d8b1d5 (RELAYHAL-13): the dashboard's Shepherd and Verifier pickers.
 *
 * (A) The display hint `roleEditAccess` that GET /tasks/{id} carries is asked
 *     of the roles door's own checks (the shared stages through
 *     displayActDecision, then the handler's Automation Connector and
 *     owner-or-admin standing checks). For every caller in the matrix the hint
 *     says `allowed` exactly when the PRODUCTION door (sharedAuthorizationMiddleware
 *     in front of the real tasks router) admits PATCH /tasks/{id}/roles. The
 *     door is crossed over HTTP: an admitted request runs on into the handler,
 *     which answers 422 TASK_ROLE_PRINCIPAL_UNAVAILABLE because the named
 *     Principal resolves to nothing here, so no write is ever reached; a
 *     refused one is 403 or 404 before that.
 * (B) The dashboard reads the hint and never a client-side rule; the OpenAPI
 *     document describes it.
 *
 * Only the object-grant adapter, the account-control read, the automation
 * mark and the Principal lookup are doubles; the route ceiling, the role
 * ceiling, the Shepherd-only Verifier rule, the owner-or-admin standing rule
 * and the point stage's concealment run as in production.
 */
import express from 'express';
import fs from 'fs';
import http from 'http';
import path from 'path';
import type { AddressInfo } from 'net';

const TASK = 'b3d8b1d5-5120-465a-9372-8eb331074790';
const PROJECT = '22222222-2222-4222-8222-222222222222';
const NAMED = '11111111-1111-4111-8111-111111111111';
const caller = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-00000000000${n}`;
const SHEPHERD_OF_TASK = caller(3);
const PROJECT_OWNER = caller(11);

jest.mock('../db/connection', () => {
  const query = jest.fn(async (sql: string) => {
    if (/shepherd_principal_id/.test(String(sql))) {
      return { rows: [{ shepherd: '00000003-0000-4000-8000-000000000003' }] };
    }
    if (/project_owner_id/.test(String(sql))) {
      return { rows: [{ project_id: PROJECT, project_owner_id: PROJECT_OWNER }] };
    }
    return { rows: [] };
  });
  return { pool: { query, connect: jest.fn(async () => ({ query, release: jest.fn() })) } };
});

/** principal id -> the Task verbs its grants carry on TASK. */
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
  taskAccountControl: jest.fn(async (_client: unknown, _id: string, actor: any) =>
    (accountControlled.has(String(actor?.principalId)) ? 'account' : null)),
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const tasksModule = require('../routes/tasks');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { serviceRegistry } = require('../services/ServiceRegistry');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { principalService } = require('../services/PrincipalService');

interface Caller {
  label: string; id: string; kind: 'human' | 'service'; scopes: string[]; verbs: string[];
  authMethod?: 'principal_api_key' | 'session'; principalRole?: string; sessionRole?: string;
  accountControl?: boolean; automation?: boolean;
  links?: Array<{ principalId: string; kind: 'service' | 'agent'; parentPrincipalId?: string | null }>;
  expect: { shepherd: boolean; verifier: boolean };
}
const WRITER = ['tasks:read', 'tasks:write'];
const CALLERS: Caller[] = [
  { label: 'the Account Owner changes the Shepherd and the Verifier', id: caller(1), kind: 'human',
    scopes: WRITER, verbs: ['read', 'write', 'shepherd', 'admin'], accountControl: true,
    expect: { shepherd: true, verifier: true } },
  { label: 'an administrator changes the Shepherd and the Verifier', id: caller(2), kind: 'human',
    scopes: ['root'], verbs: ['read', 'write', 'shepherd', 'admin'],
    expect: { shepherd: true, verifier: true } },
  { label: 'the Shepherd sets the Verifier but cannot change the Shepherd', id: SHEPHERD_OF_TASK, kind: 'human',
    scopes: WRITER, verbs: ['read', 'write', 'shepherd'],
    expect: { shepherd: false, verifier: true } },
  { label: 'the creator who is not the owner or Shepherd may change neither (the RELAYHAL-13 case)', id: caller(4), kind: 'human',
    scopes: WRITER, verbs: ['read', 'write'],
    expect: { shepherd: false, verifier: false } },
  { label: 'the assignee who is not the owner or Shepherd may change neither', id: caller(5), kind: 'human',
    scopes: WRITER, verbs: ['read', 'write', 'claim', 'finish'],
    expect: { shepherd: false, verifier: false } },
  { label: 'a read-only credential of the Account Owner is refused at the route ceiling', id: caller(6), kind: 'human',
    scopes: ['tasks:read'], verbs: ['read', 'write', 'shepherd', 'admin'], accountControl: true,
    expect: { shepherd: false, verifier: false } },
  { label: 'a caller who cannot read the Task is concealed', id: caller(7), kind: 'human',
    scopes: WRITER, verbs: [], expect: { shepherd: false, verifier: false } },
  { label: 'an Automation Connector of the owning Account may change neither', id: caller(8), kind: 'service',
    scopes: WRITER, verbs: ['read', 'write', 'shepherd', 'admin'], accountControl: true, automation: true,
    expect: { shepherd: false, verifier: false } },
  { label: 'a Shepherd-only credential of the current Shepherd sets the Verifier only', id: SHEPHERD_OF_TASK, kind: 'human',
    scopes: ['tasks:read', 'tasks:shepherd'], verbs: ['read', 'shepherd'],
    expect: { shepherd: false, verifier: true } },
  { label: 'a Shepherd-only credential of someone who is not the Shepherd may change neither', id: caller(9), kind: 'human',
    scopes: ['tasks:read', 'tasks:shepherd'], verbs: ['read', 'shepherd'],
    expect: { shepherd: false, verifier: false } },
  { label: 'an administrator login session (without root scope) changes the Shepherd and the Verifier', id: caller(10), kind: 'human',
    authMethod: 'session', principalRole: 'admin', sessionRole: 'admin',
    scopes: WRITER, verbs: ['read', 'write', 'shepherd', 'admin'],
    expect: { shepherd: true, verifier: true } },
  { label: 'the Project Owner of the Task\'s Project changes the Shepherd and the Verifier', id: PROJECT_OWNER, kind: 'human',
    authMethod: 'session', principalRole: 'user',
    scopes: WRITER, verbs: ['read', 'write', 'shepherd'],
    expect: { shepherd: true, verifier: true } },
];

let current: Caller;
let server: http.Server;
let base: string;

beforeAll(() => {
  jest.spyOn(serviceRegistry, 'isPrincipalAutomationMarked')
    .mockImplementation(async (id: unknown) => Boolean(current?.automation && id === current.id));
  // The named Principal resolves to nothing: an admitted request stops at 422
  // TASK_ROLE_PRINCIPAL_UNAVAILABLE, before any write.
  jest.spyOn(principalService, 'getPrincipalById').mockResolvedValue(undefined);
  const app = express();
  app.use(express.json());
  // Stand-in for authMiddleware's identity effect only.
  app.use((req, _res, next) => {
    Object.assign(req as any, {
      userId: `caller-${current.id.slice(0, 8)}`, authMethod: current.authMethod ?? 'principal_api_key',
      sessionRole: current.sessionRole,
      principal: { id: current.id, role: current.principalRole ?? 'user', kind: current.kind, handle: `caller-${current.id.slice(0, 8)}` },
      scopes: current.scopes, isAutomationConnector: undefined,
      ...(current.links ? { delegationLinks: current.links } : {}),
    });
    next();
  });
  // The hint as GET /tasks/{id} computes it.
  app.get('/hint/:id', async (req, res) => { res.json(await tasksModule.taskRoleEditAccess(req, req.params.id)); });
  app.use('/tasks', sharedAuthorizationMiddleware, tasksModule.default);
  server = app.listen(0);
  server.keepAliveTimeout = 120_000;
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>(resolve => server.close(() => resolve())));
beforeEach(() => { grants.clear(); accountControlled.clear(); });

async function send(method: string, route: string, body?: unknown) {
  const response = await fetch(`${base}${route}`, {
    method, headers: { 'Content-Type': 'application/json', Connection: 'close' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, json: await response.json().catch(() => ({})) as any };
}

const admitted = (answer: { status: number; json: any }) => {
  if (answer.status === 422 && answer.json.code === 'TASK_ROLE_PRINCIPAL_UNAVAILABLE') return true;
  // Anything else must be a refusal at the door; an unexpected status fails loudly.
  expect([403, 404]).toContain(answer.status);
  return false;
};

describe('(A) the dashboard hint answers what the roles door does', () => {
  test.each(CALLERS.map(c => [c.label, c]))('%s', async (_label, c) => {
    current = c;
    grants.set(c.id, new Set(c.verbs));
    if (c.accountControl) accountControlled.add(c.id);
    const hint = (await send('GET', `/hint/${TASK}`)).json;
    const shepherd = await send('PATCH', `/tasks/${TASK}/roles`, { shepherdPrincipalId: NAMED });
    const verifier = await send('PATCH', `/tasks/${TASK}/roles`, { verifierPrincipalId: NAMED });

    // The hint and the door agree, act by act, and both equal the matrix.
    expect({ shepherd: hint.shepherd.allowed, verifier: hint.verifier.allowed })
      .toEqual({ shepherd: admitted(shepherd), verifier: admitted(verifier) });
    expect({ shepherd: hint.shepherd.allowed, verifier: hint.verifier.allowed }).toEqual(c.expect);
    for (const [decision, answer] of [[hint.shepherd, shepherd], [hint.verifier, verifier]] as const) {
      if (decision.allowed) { expect(decision.reason).toBeNull(); continue; }
      expect(typeof decision.reason).toBe('string');
      // Concealment is one answer on both planes.
      expect(decision.reason === 'RESOURCE_NOT_FOUND').toBe(answer.status === 404);
    }
  });

  test('clearing the Verifier needs the Shepherd change standing, which the shepherd hint answers', async () => {
    for (const c of CALLERS) {
      current = c;
      grants.clear(); accountControlled.clear();
      grants.set(c.id, new Set(c.verbs));
      if (c.accountControl) accountControlled.add(c.id);
      const hint = (await send('GET', `/hint/${TASK}`)).json;
      const clear = await send('PATCH', `/tasks/${TASK}/roles`, { verifierPrincipalId: null });
      // An admitted clear has nothing left to refuse here: the write path is reached.
      const clearAdmitted = ![403, 404].includes(clear.status);
      expect([c.label, hint.shepherd.allowed]).toEqual([c.label, clearAdmitted]);
    }
  });

  test('a store failure in a standing read denies the hint instead of throwing', async () => {
    current = CALLERS[0];
    grants.set(current.id, new Set(current.verbs));
    accountControlled.add(current.id);
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { taskAccountControl } = require('../services/AccountControlService');
    (taskAccountControl as jest.Mock).mockRejectedValueOnce(new Error('store down'));
    const hint = (await send('GET', `/hint/${TASK}`)).json;
    expect(hint.shepherd).toEqual({ allowed: false, reason: 'AUTHORIZATION_UNAVAILABLE' });
  });
});

describe('(B) one rule, read by the dashboard and described by OpenAPI', () => {
  const root = path.join(__dirname, '..', '..', '..');
  const read = (relative: string) => fs.readFileSync(path.join(root, relative), 'utf8');

  test('REST: GET /tasks/{id} carries the hint and the OpenAPI document describes it', () => {
    const routes = read('backend/src/routes/tasks.ts');
    expect(routes).toContain('roleEditAccess: await taskRoleEditAccess(req as AuthRequest, task.id),');
    // The handler's standing check and the hint's are the same call.
    expect(routes).toContain('hasTaskOwnerOrAdminStanding(req as AuthRequest, req.params.id, ROLE_EDIT_SHEPHERD_DESCRIPTION)');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { buildOpenApiSpec } = require('../openapi/spec');
    const shape = buildOpenApiSpec().components.schemas.TaskReadShape.properties.roleEditAccess;
    expect(shape.required).toEqual(['shepherd', 'verifier']);
    expect(shape.readOnly).toBe(true);
  });

  test('dashboard: the role pickers read the hint, never a client-side rule', () => {
    const page = read('frontend/src/pages/TaskDetailPage.tsx');
    expect(page).toContain('const canEditShepherd = task.roleEditAccess?.shepherd?.allowed === true;');
    expect(page).toContain('const canAssignRoles = task.roleEditAccess?.verifier?.allowed === true;');
    expect(page).not.toMatch(/isOwnerOrAdmin|sameId\(me\.id, task\.(creatorPrincipalId|assigneePrincipalId)/);
  });
});

describe('(C) Connector holds across the display hints: displayActDecision reads no holds; the write door answers 423', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { connectorHoldService } = require('../services/ConnectorHoldService');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { displayActDecision } = require('../middleware/sharedAuthorization');
  const CONNECTOR = '00000012-0000-4000-8000-000000000012';
  const ACCOUNT = caller(1);
  const REPORT = '33333333-3333-4333-8333-333333333333';
  const connectorCaller: Caller = {
    label: 'non-automation Connector of Account Owner',
    id: CONNECTOR,
    kind: 'service',
    scopes: ['tasks:read', 'tasks:write', 'reports:write'],
    verbs: ['read', 'write', 'shepherd', 'admin'],
    accountControl: true,
    links: [{ principalId: CONNECTOR, kind: 'service', parentPrincipalId: ACCOUNT }],
    expect: { shepherd: true, verifier: true },
  };
  const hold = {
    id: 'b0000000-0000-4000-8000-000000000002',
    connectorId: CONNECTOR,
    agentsOnly: false,
    reasonCode: 'budget',
    reasonText: 'Budget reached',
    expiresAt: null,
  };

  test.each([
    ['unheld Connector: hints agree with the door and read zero holds', [] as unknown[]],
    ['held Connector: hints read zero holds across all four families while the write door answers 423 USAGE_HOLD', [hold]],
  ])('%s', async (_label, holds) => {
    current = connectorCaller;
    grants.set(CONNECTOR, new Set(connectorCaller.verbs));
    accountControlled.add(CONNECTOR);
    const reads = jest.spyOn(connectorHoldService, 'holdsInForceForConnector').mockResolvedValue(holds);
    try {
      const hint = (await send('GET', `/hint/${TASK}`)).json;
      // Cover the remaining displayActDecision hint paths directly (dependency, report-link, report canDelete).
      const reqStub = {
        userId: `caller-${CONNECTOR.slice(0, 8)}`,
        authMethod: 'principal_api_key',
        principal: { id: CONNECTOR, role: 'user', kind: 'service', handle: `caller-${CONNECTOR.slice(0, 8)}` },
        scopes: connectorCaller.scopes,
        delegationLinks: connectorCaller.links,
      } as any;
      const [depHint, reportLinkHint, canDeleteHint] = await Promise.all([
        displayActDecision(reqStub, 'POST', `/tasks/${TASK}/dependencies`, { dependsOn: NAMED }),
        displayActDecision(reqStub, 'POST', `/tasks/${TASK}/report-links`, { reportId: REPORT }),
        displayActDecision(reqStub, 'DELETE', `/reports/${REPORT}`),
      ]);
      expect(reads).toHaveBeenCalledTimes(0);
      expect({ shepherd: hint.shepherd.allowed, verifier: hint.verifier.allowed }).toEqual({ shepherd: true, verifier: true });
      expect([depHint.allowed, reportLinkHint.allowed, canDeleteHint.allowed]).toEqual([true, true, true]);

      const shepherdWrite = await send('PATCH', `/tasks/${TASK}/roles`, { shepherdPrincipalId: NAMED });
      const verifierWrite = await send('PATCH', `/tasks/${TASK}/roles`, { verifierPrincipalId: NAMED });
      expect(reads).toHaveBeenCalledTimes(2);
      if (holds.length === 0) {
        expect([shepherdWrite.status, verifierWrite.status]).toEqual([422, 422]);
      } else {
        expect([shepherdWrite.status, shepherdWrite.json.code, verifierWrite.status, verifierWrite.json.code])
          .toEqual([423, 'USAGE_HOLD', 423, 'USAGE_HOLD']);
      }
    } finally {
      reads.mockRestore();
    }
  });
});
