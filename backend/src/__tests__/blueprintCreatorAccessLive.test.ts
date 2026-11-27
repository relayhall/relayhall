/** Real PostgreSQL contract: NEVER uses inherited deployment DB settings.
 * Owner ruling E679 restored the creator's read and write pair on a Project the
 * Blueprint channel creates. This suite drives the production router and auth
 * stack and measures stored effects through independent SQL:
 *
 *   - a plain caller's preview and instantiate agree, and the instantiate succeeds;
 *   - the actual authenticated creating principal holds exactly the pair, or a held
 *     audit row when the engine already admits it (E407 item 2), with the owner
 *     recorded as ordinary creation records it (AZ-A12 clause 10(a));
 *   - a failed plan leaves nothing, and revocation holds across reads and replay;
 *   - the principal row locks of the creator act meet asynchronous last-seen
 *     telemetry in the same transaction without a serialization refusal, and still
 *     stop a real policy change. Each race is forced by holding a real row lock on a
 *     second connection, so it is a concurrent proof and no retry can hide it.
 */
import http from 'http';
import crypto from 'crypto';
import { spawn } from 'child_process';
import path from 'path';
const url = process.env.RELAYHALL_TEST_DB_URL;
if (!url) throw new Error('RELAYHALL_TEST_DB_URL is required for the Blueprint creator access contract');
const parsed = new URL(url);
const database = decodeURIComponent(parsed.pathname.slice(1));
if (!['127.0.0.1','localhost','[::1]','postgres'].includes(parsed.hostname)
  || ['relayhall','relayhall_dev','relayhall_tst','relayhall_prod','clawboard','clawboard_dev','clawboard_prod'].includes(database)
  || (!/(test|contract|fixture)/i.test(database) && !(parsed.hostname === 'postgres' && database === 'relayhall_ci'))) throw new Error('Blueprint creator access contract requires an explicitly disposable local test database');
Object.assign(process.env, { DB_HOST: parsed.hostname, DB_PORT: parsed.port || '5432', DB_NAME: database,
  DB_USER: decodeURIComponent(parsed.username), DB_PASSWORD: decodeURIComponent(parsed.password), NODE_ENV: 'test',
  RELAYHALL_SESSIONS: 'on', JWT_SECRET: 'blueprint-creator-live-only-jwt-key-0123456789' });
delete process.env.BOOT_CHECK;
const express = require('express');
const { pool } = require('../db/connection');
const { registerProtectedRoutes } = require('../routeRegistry');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const { apiErrorHandler } = require('../utils/apiErrors');
const { jsonBodyOptions } = require('../utils/jsonBodyTypes');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { principalService } = require('../services/PrincipalService');
const { reportManager } = require('../services/ReportManager');
const { toolByName } = require('../mcp/registry');

interface Caller { id: string; headers: Record<string, string>; accountId?: string }
interface Answer { status: number; body: any }
let server: http.Server; let origin: string; let author: Caller; let reviewer: Caller;
const tag = () => crypto.randomBytes(8).toString('hex');
const SCOPES = ['blueprints:use', 'blueprints:read', 'projects:read', 'projects:write', 'phases:write', 'tasks:read', 'tasks:write', 'reports:read', 'reports:write'];

async function account(role = 'user'): Promise<Caller> {
  const id = (await pool.query("INSERT INTO principals(kind,handle,display_name,status,role) VALUES('human',$1,$1,'active',$2) RETURNING id", [`bp-creator-${tag()}`, role])).rows[0].id;
  const { token } = await loginSessionService.mint({ principalId: id });
  return { id, headers: { Cookie: `${SESSION_COOKIE_NAME}=${token}` } };
}
async function connector(parent: Caller, own: unknown = { scopes: 'parent', objects: 'parent' }): Promise<Caller> {
  const id = (await pool.query("INSERT INTO principals(kind,handle,display_name,status,parent_principal_id,purpose,own_expression) VALUES('service',$1,$1,'active',$2,'Blueprint creator fixture',$3::jsonb) RETURNING id", [`bp-creator-connector-${tag()}`, parent.id, JSON.stringify(own)])).rows[0].id;
  const key = await principalService.issueCredential({ principalId: id, scopes: SCOPES, transport: 'any' }, { principalId: author.id, handle: 'bp-creator', authMethod: 'system' });
  return { id, accountId: parent.id, headers: { Authorization: `Bearer ${key.fullKey}` } };
}
async function call(who: Caller, method: string, route: string, body?: unknown, key?: string): Promise<Answer> {
  const response = await fetch(origin + route, { method, headers: { 'Content-Type': 'application/json', ...who.headers, ...(key ? { 'Idempotency-Key': key } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text(); let value: any; try { value = JSON.parse(text); } catch { value = text; }
  return { status: response.status, body: value };
}
async function cli(who: Caller, args: string[]): Promise<{ code: number; body: any; stderr: string }> {
  const token = who.headers.Authorization.replace(/^Bearer /, '');
  return new Promise((resolve, reject) => {
    const child = spawn('python3', [path.resolve(__dirname, '../../../cli/relayhall'), '--api', origin, 'blueprint', ...args], { env: { ...process.env, RELAYHALL_TOKEN: token }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; }); child.stderr.on('data', chunk => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', code => { let body; try { body = JSON.parse(stdout); } catch { body = undefined; } resolve({ code: code ?? -1, body, stderr }); });
  });
}
async function mcp(who: Caller, verb: string, args: any): Promise<any> {
  const name = 'relayhall_blueprint_' + verb;
  return JSON.parse(await toolByName(name).handler({ ...args, response_format: 'detailed' }, { authorization: who.headers.Authorization, toolName: name }));
}
function ok(answer: Answer, status = 200): any {
  expect({ status: answer.status, ...(answer.status === status ? {} : { body: answer.body }) }).toEqual({ status });
  return answer.body;
}
function document(): any {
  return { schemaVersion: 'rh.blueprint/1.0', blueprint: { key: `creator-${tag()}`, name: 'Creator contract', version: 1, summary: '', description: '', tags: [], provenance: 'human-authored' },
    parameters: [{ key: 'name', label: 'Name', promptText: 'Which name?', type: 'string', required: true }],
    target: { mode: 'new-project', project: { name: '{{name}}' } },
    phases: [{ key: 'prepare', name: 'Prepare', position: 0 }],
    tasks: [{ key: 'first', title: 'First', phase: 'prepare', subtasks: [{ text: 'Check' }] }, { key: 'second', title: 'Second', phase: 'prepare' }],
    dependencies: [{ task: 'second', dependsOn: 'first' }], references: [], humanGates: [],
    reports: [{ key: 'record', title: 'Record', content: 'Ordinary record', tasks: ['first', 'second'] }] };
}
async function publish(doc: any): Promise<string> {
  const id = ok(await call(author, 'POST', '/blueprints', doc), 201).blueprint.id;
  ok(await call(author, 'POST', `/blueprints/${id}/versions/1/submit`, {}));
  ok(await call(reviewer, 'POST', `/blueprints/${id}/versions/1/publish`, {}));
  return id;
}
async function useGrant(who: Caller, blueprintId: string): Promise<void> {
  for (const principal of [who.id, ...(who.accountId ? [who.accountId] : [])]) for (const verb of ['use', 'read']) {
    await pool.query("INSERT INTO grants(grantee_type,grantee_id,resource_type,resource_id,verb,granted_by_principal_id) VALUES('principal',$1,'blueprint',$2,$3,$4)", [principal, blueprintId, verb, author.id]);
  }
}
const body = () => ({ target: { mode: 'new-project' }, parameterValues: { name: `Creator ${tag()}` } });
const projectGrants = async (id: string) => (await pool.query("SELECT grantee_type,grantee_id,verb,expires_at,provenance FROM grants WHERE resource_type='project' AND resource_id=$1 ORDER BY grantee_id,verb", [id])).rows;
const pairOf = (principalId: string) => ['read', 'write'].map(verb => ({ grantee_type: 'principal', grantee_id: principalId, verb, expires_at: null, provenance: null }));
const ownerOf = async (id: string) => (await pool.query('SELECT owner_principal_id FROM projects WHERE id=$1', [id])).rows[0].owner_principal_id;
const policyAudits = async (id: string) => (await pool.query("SELECT action,actor_principal_id,metadata FROM audit_events WHERE resource_type='project' AND resource_id=$1 AND action IN ('project.creator_access','project.account_ownership','project.access_default_skip','project.access_default_apply') ORDER BY action,metadata->>'verb'", [id])).rows;
const creationOf = (plan: any, operation: string) => plan.authority.find((item: any) => item.operation === operation)?.allowed;
const population = async () => Object.fromEntries(await Promise.all(['projects', 'phases', 'tasks', 'reports', 'blueprint_instantiations', 'blueprint_instantiation_requests', 'grants', 'audit_events', 'feed_events'].map(async table => [table, Number((await pool.query(`SELECT count(*) AS n FROM ${table}`)).rows[0].n)])));
/** A second backend blocked on a real row lock, read from PostgreSQL itself. */
async function blockedOn(pattern: string): Promise<void> {
  const deadline = Date.now() + 8000;
  for (;;) {
    const rows = (await pool.query("SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query ILIKE $1", [pattern])).rows;
    if (rows.length > 0) return;
    // An assertion, not a helper error: a removed lock is exactly what this reports.
    if (Date.now() > deadline) { expect(`no backend blocked on ${pattern}`).toBe('a backend blocked on the row lock'); return; }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}
/** Runs `work` while a held transaction keeps `lock`, then commits once blocked. */
async function whileHeld<T>(lock: (client: any) => Promise<unknown>, pattern: string, work: () => Promise<T>, beforeCommit?: () => Promise<unknown>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN'); await lock(client);
    const pending = work();
    try { await blockedOn(pattern); if (beforeCommit) await beforeCommit(); } finally { await client.query('COMMIT'); }
    return await pending;
  } finally { client.release(); }
}
const PRINCIPAL_SHARE_LOCK = '%FROM principals%FOR SHARE%';

beforeAll(async () => {
  const app = express(); app.use(express.json(jsonBodyOptions));
  registerProtectedRoutes((mount: string, ...handlers: any[]) => app.use(mount, authMiddleware, sharedAuthorizationMiddleware, ...handlers));
  app.use(apiErrorHandler);
  await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as any).port}`;
  author = await account('admin'); reviewer = await account('admin');
});
afterEach(() => jest.restoreAllMocks());
afterAll(async () => { if (server) await new Promise<void>(resolve => server.close(() => resolve())); await pool.end(); });
jest.setTimeout(90000);

describe('E679 the creator pair on a Blueprint-created Project', () => {
  test('a plain Account: preview and instantiate agree, exactly the pair, the owner, its audits and every created object readable', async () => {
    const id = await publish(document()); const user = await account(); await useGrant(user, id); const input = body();
    const preview = ok(await call(user, 'POST', `/blueprints/${id}/instantiations/preview`, input));
    expect(creationOf(preview.plan, 'project.create')).toBe(true); expect(creationOf(preview.plan, 'project.read')).toBe(true);
    const grantsBefore = new Set((await pool.query('SELECT id FROM grants')).rows.map((row: any) => row.id));
    const created = ok(await call(user, 'POST', `/blueprints/${id}/instantiations`, input, tag()), 201);
    expect(await projectGrants(created.projectId)).toEqual(pairOf(user.id));
    // Nothing else on a Project: no wildcard, no Group row, no management verb, no other grantee.
    const added = (await pool.query('SELECT id,resource_type,resource_id,verb,provenance FROM grants')).rows.filter((row: any) => !grantsBefore.has(row.id));
    expect(added.filter((row: any) => row.provenance === null).map((row: any) => [row.resource_type, row.resource_id, row.verb]).sort()).toEqual([['project', created.projectId, 'read'], ['project', created.projectId, 'write']]);
    // What else this instantiation wrote is the ordinary assignment vehicle of the Tasks it created: read only, never on the Project.
    expect(added.filter((row: any) => row.provenance !== null).every((row: any) => row.provenance === 'assignment:grant' && row.verb === 'read' && row.resource_type !== 'project')).toBe(true);
    expect(await ownerOf(created.projectId)).toBe(user.id);
    const audits = await policyAudits(created.projectId);
    expect(audits.map((row: any) => [row.action, row.metadata.policy, row.metadata.verb, row.metadata.granteePrincipalId])).toEqual([
      ['project.account_ownership', undefined, undefined, undefined],
      ['project.creator_access', 'project-creator-read-write', 'read', user.id],
      ['project.creator_access', 'project-creator-read-write', 'write', user.id]]);
    expect(audits.every((row: any) => row.actor_principal_id === user.id)).toBe(true);
    // The home-group act stays off this channel; it does not even audit a skip.
    expect(audits.some((row: any) => row.action.startsWith('project.access_default'))).toBe(false);
    ok(await call(user, 'GET', `/projects/${created.projectId}`));
    ok(await call(user, 'GET', `/tasks/${created.tasks.first}`));
    ok(await call(user, 'GET', `/reports/${created.reports.record}`));
    // The ordinary door for the same caller lands in the same shape.
    const ordinary = ok(await call(user, 'POST', '/projects', { name: `Ordinary ${tag()}` }), 201).project;
    expect(await projectGrants(ordinary.id)).toEqual(pairOf(user.id)); expect(await ownerOf(ordinary.id)).toBe(user.id);
  });

  test('an administrator session: the engine already admits it, so no row and a held audit, with the owner recorded', async () => {
    const id = await publish(document()); const admin = await account('admin');
    const created = ok(await call(admin, 'POST', `/blueprints/${id}/instantiations`, body(), tag()), 201);
    expect(await projectGrants(created.projectId)).toEqual([]);
    expect(await ownerOf(created.projectId)).toBe(admin.id);
    const audits = (await policyAudits(created.projectId)).filter((row: any) => row.action === 'project.creator_access');
    expect(audits.map((row: any) => [row.metadata.verb, row.metadata.grantId, row.metadata.written, row.metadata.alreadyHeld])).toEqual([['read', null, false, true], ['write', null, false, true]]);
  });

  test('a Connector of a plain Account: the pair goes to the owning Account alone and the owner to its Account', async () => {
    const id = await publish(document()); const user = await account(); const worker = await connector(user); await useGrant(worker, id); const input = body();
    const preview = ok(await call(worker, 'POST', `/blueprints/${id}/instantiations/preview`, input));
    expect(creationOf(preview.plan, 'project.read')).toBe(true);
    const created = ok(await call(worker, 'POST', `/blueprints/${id}/instantiations`, input, tag()), 201);
    expect(await projectGrants(created.projectId)).toEqual(pairOf(user.id));
    expect(await ownerOf(created.projectId)).toBe(user.id);
    ok(await call(worker, 'GET', `/tasks/${created.tasks.first}`));
  });

  test('delegation caps apply: own() narrowed away from Projects refuses in preview and instantiate alike and writes nothing', async () => {
    const id = await publish(document()); const user = await account();
    const capped = await connector(user, { scopes: 'parent', objects: [{ resourceType: 'blueprint', selectorForm: 'exact', selectorIds: [id], verbs: ['use', 'read'] }] }); await useGrant(capped, id);
    const input = body(); const before = await population();
    const preview = ok(await call(capped, 'POST', `/blueprints/${id}/instantiations/preview`, input));
    expect(creationOf(preview.plan, 'project.read')).toBe(false);
    expect(await call(capped, 'POST', `/blueprints/${id}/instantiations`, input, tag())).toMatchObject({ status: 403, body: { code: 'BLUEPRINT_AUTHORITY_REQUIRED' } });
    const after = await population(); expect({ ...after, audit_events: 0 }).toEqual({ ...before, audit_events: 0 });
  });

  test('a creator chain the writer refuses is refused by preview too, as the ordinary door refuses it', async () => {
    const id = await publish(document()); const legacy = await account(); await useGrant(legacy, id);
    await pool.query('UPDATE principals SET legacy_identity=true WHERE id=$1', [legacy.id]);
    const input = body(); const before = await population();
    const preview = ok(await call(legacy, 'POST', `/blueprints/${id}/instantiations/preview`, input));
    expect(creationOf(preview.plan, 'project.create')).toBe(false);
    expect(await call(legacy, 'POST', `/blueprints/${id}/instantiations`, input, tag())).toMatchObject({ status: 403, body: { code: 'BLUEPRINT_AUTHORITY_REQUIRED' } });
    expect(await call(legacy, 'POST', '/projects', { name: `Legacy ${tag()}` })).toMatchObject({ status: 409, body: { code: 'PROJECT_CREATOR_UNAVAILABLE' } });
    const after = await population(); expect({ ...after, audit_events: 0 }).toEqual({ ...before, audit_events: 0 });
  });

  test('a later failure rolls back the pair, the owner, the policy audits and the Project', async () => {
    const id = await publish(document()); const user = await account(); await useGrant(user, id); const before = await population();
    const original = reportManager.create.bind(reportManager);
    jest.spyOn(reportManager, 'create').mockImplementation(async (...args: any[]) => { await (original as any)(...args); throw new Error('Injected late canonical failure'); });
    const input = body();
    expect((await call(user, 'POST', `/blueprints/${id}/instantiations`, input, tag())).status).toBe(503);
    expect(await population()).toEqual(before);
    expect((await pool.query('SELECT id FROM projects WHERE name=$1', [input.parameterValues.name])).rows).toEqual([]);
  });

  test('revocation holds: neither a read nor a replay writes a revoked pair back', async () => {
    const id = await publish(document()); const user = await account(); const worker = await connector(user); await useGrant(worker, id);
    const input = body(); const key = tag();
    const created = ok(await call(worker, 'POST', `/blueprints/${id}/instantiations`, input, key), 201);
    expect(await projectGrants(created.projectId)).toHaveLength(2);
    await pool.query("DELETE FROM grants WHERE resource_type='project' AND resource_id=$1", [created.projectId]);
    ok(await call(worker, 'GET', `/projects/${created.projectId}`));
    expect(await call(worker, 'POST', `/blueprints/${id}/instantiations`, input, key)).toEqual({ status: 201, body: created });
    expect(await projectGrants(created.projectId)).toEqual([]);
    expect((await policyAudits(created.projectId)).filter((row: any) => row.action === 'project.creator_access')).toHaveLength(2);
  });

  test('REST, the CLI and MCP instantiate alike: each writes the pair and the owner for its own creating Connector', async () => {
    const id = await publish(document()); const user = await account(); const worker = await connector(user); await useGrant(worker, id);
    const viaRest = ok(await call(worker, 'POST', `/blueprints/${id}/instantiations`, body(), tag()), 201);
    const cliInput = body().parameterValues.name;
    const viaCli = await cli(worker, ['instantiate', id, '--param', `name=${cliInput}`, '--idempotency-key', tag()]);
    expect({ code: viaCli.code, stderr: viaCli.code === 0 ? '' : viaCli.stderr }).toEqual({ code: 0, stderr: '' });
    const viaMcp = await mcp(worker, 'instantiate', { blueprintId: id, ...body(), idempotencyKey: tag() });
    for (const projectId of [viaRest.projectId, viaCli.body.projectId, viaMcp.projectId]) {
      expect(await projectGrants(projectId)).toEqual(pairOf(user.id));
      expect(await ownerOf(projectId)).toBe(user.id);
    }
    expect(Object.keys(viaCli.body).sort()).toEqual(Object.keys(viaRest).sort());
    expect(Object.keys(viaMcp).filter(field => !field.startsWith('__')).sort()).toEqual(Object.keys(viaRest).sort());
  });
});

describe('E679 the race the channel used to avoid: FOR SHARE against last-seen telemetry', () => {
  test('a last-seen write in flight on the whole creator chain delays the instantiation and never refuses it', async () => {
    const id = await publish(document()); const user = await account(); const worker = await connector(user); await useGrant(worker, id);
    const created = ok(await whileHeld(
      client => client.query('UPDATE principals SET last_seen_at=now() WHERE id=ANY($1::uuid[])', [[worker.id, user.id]]),
      PRINCIPAL_SHARE_LOCK,
      () => call(worker, 'POST', `/blueprints/${id}/instantiations`, body(), tag())), 201);
    expect(await projectGrants(created.projectId)).toEqual(pairOf(user.id));
  });

  test('a last-seen write committed after the transaction first read is no refusal either', async () => {
    const id = await publish(document()); const user = await account(); const worker = await connector(user); await useGrant(worker, id);
    // The Blueprint row lock parks the instantiation after its first read and before the
    // creator act, the exact window a request's own fire-and-forget telemetry lands in.
    const created = ok(await whileHeld(
      client => client.query('SELECT id FROM blueprints WHERE id=$1 FOR UPDATE', [id]),
      '%SELECT b.* FROM%',
      () => call(worker, 'POST', `/blueprints/${id}/instantiations`, body(), tag()),
      () => pool.query('UPDATE principals SET last_seen_at=now() WHERE id=ANY($1::uuid[])', [[worker.id, user.id]])), 201);
    expect(await projectGrants(created.projectId)).toEqual(pairOf(user.id));
  });

  test('concurrent instantiations under a storm of last-seen writes all succeed with exactly their pairs', async () => {
    const id = await publish(document()); const user = await account(); const worker = await connector(user); await useGrant(worker, id);
    let running = true;
    // Shaped as the real writer is: one statement per row. A single statement over both rows would hold
    // one while waiting for the other and is a deadlock against any ordered lock, which last-seen never does.
    const storm = Promise.all([worker.id, user.id].map(async principalId => { while (running) await pool.query('UPDATE principals SET last_seen_at=now() WHERE id=$1', [principalId]); }));
    let answers: Answer[];
    try { answers = await Promise.all(Array.from({ length: 6 }, () => call(worker, 'POST', `/blueprints/${id}/instantiations`, body(), tag()))); }
    finally { running = false; await storm; }
    expect(answers.map(answer => answer.status)).toEqual(Array(6).fill(201));
    for (const answer of answers) expect(await projectGrants(answer.body.projectId)).toEqual(pairOf(user.id));
  });

  test('the lock still means something: a disable in flight is waited for, then refuses and leaves nothing', async () => {
    const id = await publish(document()); const user = await account(); const worker = await connector(user); await useGrant(worker, id);
    const before = await population();
    const refused = await whileHeld(
      client => client.query("UPDATE principals SET status='disabled' WHERE id=$1", [user.id]),
      PRINCIPAL_SHARE_LOCK,
      () => call(worker, 'POST', `/blueprints/${id}/instantiations`, body(), tag()));
    expect(refused).toMatchObject({ status: 409, body: { code: 'PROJECT_CREATOR_UNAVAILABLE' } });
    const after = await population(); expect({ ...after, audit_events: 0 }).toEqual({ ...before, audit_events: 0 });
  });
});
