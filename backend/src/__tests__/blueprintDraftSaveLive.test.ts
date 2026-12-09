/** Real PostgreSQL contract: NEVER uses inherited deployment DB settings.
 * S-BP-SAVE (E1191, card 724cc222): every Visual Builder save failed because the
 * dashboard wrapped the draft as `{document}` and the strict document contract
 * refused the extra key, while MCP `relayhall_blueprint_draft_edit` sent the bare
 * document and worked. The dashboard's request is built by one import-free
 * frontend module; this suite imports THAT module and sends its output to the
 * production router and auth stack, then reads the stored document through
 * independent SQL. Neither side of the seam is a stand-in.
 *
 * It lives in its own file (run by `npm run test:blueprints`) because the
 * Blueprint drills copy only `backend/` and `cli/` and pin the inventory of
 * `blueprintLiveContract.test.ts`.
 */
import http from 'http';
import crypto from 'crypto';
const url = process.env.RELAYHALL_TEST_DB_URL;
if (!url) throw new Error('RELAYHALL_TEST_DB_URL is required for the Blueprint draft-save contract');
const parsed = new URL(url);
const database = decodeURIComponent(parsed.pathname.slice(1));
if (!['127.0.0.1','localhost','[::1]','postgres'].includes(parsed.hostname)
  || ['relayhall','relayhall_dev','relayhall_tst','relayhall_prod','clawboard','clawboard_dev','clawboard_prod'].includes(database)
  || (!/(test|contract|fixture)/i.test(database) && !(parsed.hostname === 'postgres' && database === 'relayhall_ci'))) throw new Error('Blueprint draft-save contract requires an explicitly disposable local test database');
Object.assign(process.env, { DB_HOST: parsed.hostname, DB_PORT: parsed.port || '5432', DB_NAME: database,
  DB_USER: decodeURIComponent(parsed.username), DB_PASSWORD: decodeURIComponent(parsed.password), NODE_ENV: 'test',
  RELAYHALL_SESSIONS: 'on', JWT_SECRET: 'blueprint-draft-save-live-only-jwt-key-0123456789' });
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
const { toolByName } = require('../mcp/registry');
const { blueprintDigests, stableBlueprintJson } = require('../utils/blueprintDocument');
const { blueprintDraftSaveRequest } = require('../../../frontend/src/components/blueprints/draftSaveRequest');

interface Caller { id: string; headers: Record<string, string>; accountId?: string }
interface Answer { status: number; body: any }
let server: http.Server; let origin: string; let author: Caller;
const tag = () => crypto.randomBytes(8).toString('hex');

async function account(): Promise<Caller> {
  const id = (await pool.query("INSERT INTO principals(kind,handle,display_name,status,role) VALUES('human',$1,$1,'active','admin') RETURNING id", [`bp-save-${tag()}`])).rows[0].id;
  const { token } = await loginSessionService.mint({ principalId: id });
  return { id, headers: { Cookie: `${SESSION_COOKIE_NAME}=${token}` } };
}
async function connector(scopes: string[]): Promise<Caller> {
  const accountId = (await pool.query("INSERT INTO principals(kind,handle,display_name,status,role,purpose) VALUES('service',$1,$1,'active','user','Blueprint save fixture') RETURNING id", [`bp-save-account-${tag()}`])).rows[0].id;
  const id = (await pool.query("INSERT INTO principals(kind,handle,display_name,status,parent_principal_id,purpose,own_expression,role) VALUES('service',$1,$1,'active',$2,'Blueprint save connector fixture',$3::jsonb,'user') RETURNING id", [`bp-save-connector-${tag()}`, accountId, JSON.stringify({ scopes: 'parent', objects: 'parent' })])).rows[0].id;
  const key = await principalService.issueCredential({ principalId: id, scopes, transport: 'any' }, { principalId: author.id, handle: 'bp-save-live', authMethod: 'system' });
  return { id, accountId, headers: { Authorization: `Bearer ${key.fullKey}` } };
}
async function grant(who: Caller, id: string, verbs: string[]) {
  for (const principal of [who.id, ...(who.accountId ? [who.accountId] : [])]) for (const verb of verbs) {
    await pool.query("INSERT INTO grants(grantee_type,grantee_id,resource_type,resource_id,verb,granted_by_principal_id) VALUES('principal',$1,'blueprint',$2,$3,$4)", [principal, id, verb, author.id]);
  }
}
async function answer(response: Response): Promise<Answer> {
  const text = await response.text(); let body: any; try { body = JSON.parse(text); } catch { body = text; }
  return { status: response.status, body };
}
async function call(who: Caller, method: string, route: string, body: unknown): Promise<Answer> {
  return answer(await fetch(origin + route, { method, headers: { 'Content-Type': 'application/json', ...who.headers }, body: JSON.stringify(body) }));
}
/** Exactly the request the Visual Builder sends; only the caller's credential is added. */
async function dashboardSave(who: Caller, id: string, doc: unknown): Promise<Answer> {
  const request = blueprintDraftSaveRequest(id, '1', doc);
  return answer(await fetch(origin + request.path, { method: request.method, headers: { ...request.headers, ...who.headers }, body: request.body }));
}
async function mcp(who: Caller, verb: string, args: any) {
  const name = 'relayhall_blueprint_' + verb;
  return JSON.parse(await toolByName(name).handler({ ...args, response_format: 'detailed' }, { authorization: who.headers.Authorization, toolName: name }));
}
function ok(result: Answer, status = 200) { expect({ status: result.status, ...(result.status === status ? {} : { body: result.body }) }).toEqual({ status }); return result.body; }
function document(): any {
  return { schemaVersion: 'rh.blueprint/1.0', blueprint: { key: `save-${tag()}`, name: 'Draft save contract', version: 1, summary: '', description: '', tags: [], provenance: 'human-authored' },
    parameters: [], target: { mode: 'new-project', project: { name: `Project ${tag()}` } },
    phases: [{ key: 'prepare', name: 'Prepare', position: 0 }], tasks: [{ key: 'first', title: 'First', phase: 'prepare' }, { key: 'second', title: 'Second', phase: 'prepare' }],
    dependencies: [{ task: 'second', dependsOn: 'first' }], references: [], humanGates: [], reports: [{ key: 'record', title: 'Record', content: 'Ordinary record', tasks: ['first', 'second'] }] };
}
async function draft(doc: any) { return ok(await call(author, 'POST', '/blueprints', doc), 201).blueprint.id as string; }
const stored = async (id: string) => (await pool.query('SELECT document FROM blueprint_versions WHERE blueprint_id=$1 AND version=1', [id])).rows[0].document;

beforeAll(async () => {
  const app = express(); app.use(express.json(jsonBodyOptions));
  registerProtectedRoutes((mount: string, ...handlers: any[]) => app.use(mount, authMiddleware, sharedAuthorizationMiddleware, ...handlers));
  app.use(apiErrorHandler);
  await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as any).port}`;
  author = await account();
});
afterAll(async () => { if (server) await new Promise<void>(resolve => server.close(() => resolve())); await pool.end(); });
jest.setTimeout(90000);

describe('S-BP-SAVE dashboard draft save crosses the real PATCH route; MCP stays byte-compatible', () => {
  test('the dashboard request saves the edited draft; a wrapped or widened document is still refused and stores nothing', async () => {
    const doc = document(); const id = await draft(doc);
    const edited = { ...doc, tasks: [doc.tasks[0]], dependencies: [], reports: [{ ...doc.reports[0], tasks: ['first'] }],
      blueprint: { ...doc.blueprint, summary: 'Saved from the Visual Builder' } };
    const saved = ok(await dashboardSave(author, id, edited));
    expect(saved.blueprint).toMatchObject({ id, version: 1, status: 'draft', contentSha256: blueprintDigests(edited).contentSha256 });
    expect(await stored(id)).toEqual(edited);

    expect(await call(author, 'PATCH', `/blueprints/${id}/versions/1`, { document: doc }))
      .toMatchObject({ status: 422, body: { code: 'BLUEPRINT_DOCUMENT_REFUSED', field: 'document.document', error: 'Unknown field' } });
    expect(await dashboardSave(author, id, { ...doc, extra: true }))
      .toMatchObject({ status: 422, body: { code: 'BLUEPRINT_DOCUMENT_REFUSED', field: 'document.extra' } });
    expect(await dashboardSave(author, id, { ...doc, blueprint: { ...doc.blueprint, extra: true } }))
      .toMatchObject({ status: 422, body: { code: 'BLUEPRINT_DOCUMENT_REFUSED', field: 'blueprint.extra' } });
    expect(await stored(id)).toEqual(edited);
  });

  test('MCP draft_edit and the dashboard request store byte-identical documents for the same edit by the same caller', async () => {
    const writer = await connector(['blueprints:write', 'blueprints:read']);
    const doc = document(); const id = await draft(doc);
    await grant(writer, id, ['write', 'read']);
    const edited = { ...doc, blueprint: { ...doc.blueprint, summary: 'Same edit, two planes' } };

    const viaMcp = await mcp(writer, 'draft_edit', { blueprintId: id, version: 1, document: edited });
    expect(viaMcp.blueprint).toMatchObject({ id, version: 1, status: 'draft' });
    const afterMcp = stableBlueprintJson(await stored(id));
    expect(JSON.parse(afterMcp).blueprint.summary).toBe('Same edit, two planes');

    ok(await dashboardSave(author, id, doc));
    expect(stableBlueprintJson(await stored(id))).toBe(stableBlueprintJson(doc));
    ok(await dashboardSave(writer, id, edited));
    expect(stableBlueprintJson(await stored(id))).toBe(afterMcp);
  });
});
