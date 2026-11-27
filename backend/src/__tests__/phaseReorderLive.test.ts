/**
 * Card c3853d59 (owner ruling E832) — the atomic Phase reorder of one Project,
 * measured against a REAL PostgreSQL through the PRODUCTION router, the
 * PRODUCTION MCP route and the real CLI as a separate process:
 * `POST /projects/:id/phases/reorder`, `relayhall_phase_reorder` and
 * `relayhall phase reorder`.
 *
 * WHAT IS MEASURED:
 *  (a) PARITY: for every case - success, a mismatched set, a stale or foreign
 *      id, a duplicate id, a forbidden caller, an unreadable Project and an
 *      archived Project - REST, MCP and the CLI answer the same status and the
 *      same stable code, and a refusal moves nothing;
 *  (b) the act: positions become 0..n-1 in the given order, archived Phases
 *      are not part of the set and keep their position, only the Phases whose
 *      position changed get a new revision, and one project.updated feed event
 *      and one phase.reorder audit row are written per moving act (none for a
 *      reorder that moves nothing);
 *  (c) the retry contract: an exact retry with the same key returns the
 *      original receipt and writes one record; a different request under that
 *      key is refused IDEMPOTENCY_KEY_REUSED; the MCP tool requires the key;
 *  (d) the server hint GET /projects/:id/phases -> viewer.canReorder agrees
 *      with the act for each caller; (d2) a failed authority read for that
 *      hint answers the list with canReorder false, never a 500;
 *  (e) ATOMICITY under concurrency: concurrent reorders leave exactly one of
 *      the requested orders (never a mix); a reorder racing a revision-bound
 *      PATCH of a moved Phase leaves positions 0..n-1 in the reorder's order,
 *      and the PATCH either committed first or is refused REVISION_MISMATCH;
 *      a reorder racing a Phase create is serialized on the Project row.
 *
 * NEVER SKIPS. Without RELAYHALL_TEST_DB_URL it throws, and it refuses a
 * deployment database: this suite writes. Bring the database up with
 * `database/init.sql` and `npm run migrate`, and throw it away afterwards.
 */

/* eslint-disable @typescript-eslint/no-var-requires */

import http from 'http';
import crypto from 'crypto';
import path from 'path';
import { spawn } from 'child_process';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required: the Phase reorder writes stored rows through the production '
    + 'router, so this suite never skips. Load database/init.sql into a disposable database, run npm run migrate, '
    + 'and point RELAYHALL_TEST_DB_URL at it.');
}
const parsed = new URL(TEST_DB_URL);
const TEST_DB_NAME = decodeURIComponent(parsed.pathname.slice(1));
const localDisposable = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)
  && /test|contract|fixture/.test(TEST_DB_NAME);
const ciService = process.env.CI === 'true' && parsed.hostname === 'postgres' && TEST_DB_NAME === 'relayhall_ci';
if (!['postgres:', 'postgresql:'].includes(parsed.protocol)
  || ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod'].includes(TEST_DB_NAME)
  || (!localDisposable && !ciService)) {
  throw new Error('The Phase reorder suite refuses a non-disposable database target');
}

Object.assign(process.env, {
  DB_HOST: parsed.hostname, DB_PORT: parsed.port || '5432', DB_NAME: TEST_DB_NAME,
  DB_USER: decodeURIComponent(parsed.username), DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test', RELAYHALL_SESSIONS: 'on', JWT_SECRET: crypto.randomBytes(32).toString('hex'),
});

const express = require('express');
const { pool } = require('../db/connection');
const { registerProtectedRoutes } = require('../routeRegistry');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const { apiErrorHandler } = require('../utils/apiErrors');
const { jsonBodyOptions } = require('../utils/jsonBodyTypes');
const { principalService } = require('../services/PrincipalService');
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');

jest.setTimeout(300_000);

const CLI_PATH = path.resolve(__dirname, '../../../cli/relayhall');
const SYSTEM_ACTOR = { handle: 'phase-reorder-suite', authMethod: 'system' as const };
const SCOPES = ['tasks:read', 'projects:read', 'phases:read', 'phases:write'];

let server: http.Server;
let origin: string;

function buildApp(): any {
  const app = express();
  app.use(express.json(jsonBodyOptions));
  app.use(express.urlencoded({ extended: true }));
  app.use(MCP_ROUTE_PATH, mcpRoutes);
  registerProtectedRoutes((mountPath: string, ...handlers: any[]) => {
    app.use(mountPath, authMiddleware, sharedAuthorizationMiddleware, ...handlers);
  });
  app.use(apiErrorHandler);
  return app;
}

const tag = (): string => crypto.randomBytes(5).toString('hex');
const key = (): string => `phase-reorder-${crypto.randomUUID()}`;

async function rpc(token: string, method: string, params: Record<string, unknown>): Promise<any> {
  const response = await fetch(`${origin}${MCP_ROUTE_PATH}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  return JSON.parse(await response.text());
}

async function mcp(token: string, name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  const json = await rpc(token, 'tools/call', { name, arguments: args });
  return {
    text: String(json?.result?.content?.[0]?.text ?? JSON.stringify(json?.error ?? json)),
    isError: Boolean(json?.result?.isError) || Boolean(json?.error),
  };
}

async function rest(token: string, method: string, url: string, body?: unknown, idempotencyKey?: string): Promise<{ status: number; json: any }> {
  const response = await fetch(`${origin}${url}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  return { status: response.status, json };
}

function cli(token: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('python3', [CLI_PATH, '--api', origin, ...args],
      { env: { ...process.env, RELAYHALL_TOKEN: token, HOME: '/tmp' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

interface Caller { label: string; principalId: string; accountId: string; token: string; restToken: string }

async function connector(label: string, scopes: string[] = SCOPES): Promise<Caller> {
  const account = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', 'user') RETURNING id`,
    [`prl-${label}-account-${tag()}`],
  );
  const accountId = String(account.rows[0].id);
  const row = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $2, 'active', $3, 'Phase reorder suite connector', $4::jsonb) RETURNING id`,
    [`prl-${label}-${tag()}`, `Phase reorder suite ${label}`, accountId, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
  );
  const principalId = String(row.rows[0].id);
  const issued = await principalService.issueCredential({ principalId, scopes, transport: 'mcp' }, SYSTEM_ACTOR);
  const restIssued = await principalService.issueCredential({ principalId, scopes, transport: 'any' }, SYSTEM_ACTOR);
  const caller = { label, principalId, accountId, token: issued.fullKey, restToken: restIssued.fullKey };
  const brief = await mcp(caller.token, 'relayhall_brief_compile', { session: true });
  expect([label, brief.isError]).toEqual([label, false]);
  return caller;
}

/**
 * Project grants for `caller` (its Account and its Connector). `write` also
 * grants read and write on EVERY Phase the Project has now: a Project grant
 * reaches no Phase (Phase shapes acquire no inherited arm), and the reorder
 * asks the Phase edit's authority, write on each Phase, exactly as
 * PATCH /phases/{id} asks it of one.
 */
async function grant(caller: Caller, projectId: string, verb: 'read' | 'write'): Promise<void> {
  const phaseIds = verb === 'write'
    ? (await pool.query('SELECT id::text AS id FROM phases WHERE project_id = $1', [projectId])).rows.map((row: any) => String(row.id))
    : [];
  for (const grantee of [caller.accountId, caller.principalId]) {
    for (const v of verb === 'write' ? ['read', 'write'] : ['read']) {
      await pool.query(
        `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb)
         VALUES ('principal', $1, 'project', $2, $3) ON CONFLICT DO NOTHING`,
        [grantee, projectId, v],
      );
      for (const phaseId of phaseIds) await phaseGrant(grantee, phaseId, v);
    }
  }
}

async function phaseGrant(grantee: string, phaseId: string, verb: string): Promise<void> {
  await pool.query(
    `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb)
     VALUES ('principal', $1, 'phase', $2, $3) ON CONFLICT DO NOTHING`,
    [grantee, phaseId, verb],
  );
}

/** A private Project with `names.length` active Phases at positions 0..n-1 (plus optional archived ones). */
async function projectWith(names: string[], archived: string[] = []): Promise<{ projectId: string; ids: string[]; archivedIds: string[] }> {
  const projectId = String((await pool.query(
    `INSERT INTO projects (name, status, visibility) VALUES ($1, 'active', 'private') RETURNING id`, [`prl-${tag()}`],
  )).rows[0].id);
  const ids: string[] = [];
  for (let index = 0; index < names.length; index += 1) {
    ids.push(String((await pool.query(
      `INSERT INTO phases (project_id, name, status, position) VALUES ($1, $2, 'todo', $3) RETURNING id`,
      [projectId, names[index], index],
    )).rows[0].id));
  }
  const archivedIds: string[] = [];
  for (const name of archived) {
    archivedIds.push(String((await pool.query(
      `INSERT INTO phases (project_id, name, status, position) VALUES ($1, $2, 'archived', 7) RETURNING id`, [projectId, name],
    )).rows[0].id));
  }
  return { projectId, ids, archivedIds };
}

async function state(projectId: string): Promise<Array<{ id: string; position: number; revision: string; status: string }>> {
  return (await pool.query(
    `SELECT id::text AS id, position, revision::text AS revision, status FROM phases WHERE project_id = $1 ORDER BY position, created_at, id`,
    [projectId],
  )).rows.map((row: any) => ({ id: row.id, position: Number(row.position), revision: row.revision, status: row.status }));
}

async function counts(projectId: string): Promise<{ feed: number; audit: number }> {
  const feed = await pool.query(
    `SELECT count(*)::int AS n FROM feed_events WHERE name = 'project.updated' AND object_id = $1 AND payload->'fields' ? 'phaseOrder'`, [projectId]);
  const audit = await pool.query(`SELECT count(*)::int AS n FROM audit_events WHERE action = 'phase.reorder' AND resource_id = $1`, [projectId]);
  return { feed: Number(feed.rows[0].n), audit: Number(audit.rows[0].n) };
}

type Plane = 'rest' | 'mcp' | 'cli';
const PLANES: Plane[] = ['rest', 'mcp', 'cli'];

/** One reorder on one plane, normalized to { status, code, order }. */
async function reorderOn(plane: Plane, caller: Caller, projectId: string, order: string[]): Promise<{ status: number; code: string | null; order: string[] | null }> {
  if (plane === 'rest') {
    const answer = await rest(caller.restToken, 'POST', `/projects/${projectId}/phases/reorder`, { order }, key());
    return { status: answer.status, code: answer.json?.code ?? null, order: answer.json?.order ?? null };
  }
  if (plane === 'mcp') {
    const answer = await mcp(caller.token, 'relayhall_phase_reorder', { idempotencyKey: key(), projectId, order });
    if (!answer.isError) return { status: 200, code: null, order: JSON.parse(answer.text).order };
    const status = /\(HTTP (\d{3})\)/.exec(answer.text);
    const code = /\[([A-Z_]+)\]/.exec(answer.text);
    return { status: status ? Number(status[1]) : -1, code: code ? code[1] : null, order: null };
  }
  const run = await cli(caller.restToken, ['phase', 'reorder', projectId, ...order, '--idempotency-key', key(), '--json']);
  let body: any = null;
  try { body = JSON.parse(run.stdout); } catch { body = null; }
  const statusByExit: Record<number, number> = { 0: 200, 3: 403, 4: 404, 5: 409, 6: 400 };
  return { status: statusByExit[run.code] ?? run.code, code: body?.code ?? null, order: body?.order ?? null };
}

let writer: Caller;
let reader: Caller;
let stranger: Caller;
let unscoped: Caller;

beforeAll(async () => {
  server = buildApp().listen(0);
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  origin = `http://127.0.0.1:${(server.address() as any).port}`;
  writer = await connector('writer');
  reader = await connector('reader');
  stranger = await connector('stranger');
  unscoped = await connector('unscoped', ['tasks:read', 'projects:read', 'phases:read']);
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

describe('Phase reorder over REST, MCP and the CLI (card c3853d59, E832)', () => {
  it('(a) parity: every case answers the same on all three planes, and a refusal moves nothing', async () => {
    for (const plane of PLANES) {
      const { projectId, ids, archivedIds } = await projectWith(['A', 'B', 'C'], ['Z']);
      await grant(writer, projectId, 'write');
      await grant(reader, projectId, 'read');
      await grant(unscoped, projectId, 'write');
      const foreign = (await projectWith(['F'])).ids[0];
      const before = await state(projectId);
      const cases: Array<{ name: string; caller: Caller; order: string[]; expect: { status: number; code: string | null } }> = [
        { name: 'mismatched set (one missing)', caller: writer, order: [ids[1], ids[0]], expect: { status: 409, code: 'PHASE_ORDER_MISMATCH' } },
        { name: 'stale id (an archived Phase)', caller: writer, order: [ids[2], ids[1], ids[0], archivedIds[0]], expect: { status: 409, code: 'PHASE_ORDER_MISMATCH' } },
        { name: 'foreign id (another Project)', caller: writer, order: [ids[2], ids[1], foreign], expect: { status: 409, code: 'PHASE_ORDER_MISMATCH' } },
        { name: 'duplicate id', caller: writer, order: [ids[0], ids[0], ids[1], ids[2]], expect: { status: 400, code: 'INVALID_PHASE_ORDER' } },
        { name: 'forbidden caller (Project read only)', caller: reader, order: [ids[2], ids[1], ids[0]], expect: { status: 403, code: 'PHASE_REORDER_FORBIDDEN' } },
        { name: 'forbidden caller (no phases:write)', caller: unscoped, order: [ids[2], ids[1], ids[0]], expect: { status: 403, code: null } },
        { name: 'unreadable Project', caller: stranger, order: [ids[2], ids[1], ids[0]], expect: { status: 404, code: 'RESOURCE_NOT_FOUND' } },
      ];
      for (const entry of cases) {
        const answer = await reorderOn(plane, entry.caller, projectId, entry.order);
        const code = entry.expect.code === null ? null : answer.code;
        expect({ plane, case: entry.name, status: answer.status, code })
          .toEqual({ plane, case: entry.name, ...entry.expect });
        expect({ plane, case: entry.name, state: await state(projectId) }).toEqual({ plane, case: entry.name, state: before });
      }
      expect(await counts(projectId)).toEqual({ feed: 0, audit: 0 });

      const done = await reorderOn(plane, writer, projectId, [ids[2], ids[0], ids[1]]);
      expect({ plane, status: done.status, order: done.order }).toEqual({ plane, status: 200, order: [ids[2], ids[0], ids[1]] });
      const after = await state(projectId);
      expect(after.filter((row) => row.status !== 'archived').map((row) => [row.id, row.position]))
        .toEqual([[ids[2], 0], [ids[0], 1], [ids[1], 2]]);
      // The archived Phase is not part of the order and keeps its position.
      expect(after.find((row) => row.id === archivedIds[0])).toEqual(before.find((row) => row.id === archivedIds[0]));
      // Every Phase here moved, so every active revision rotated.
      for (const id of ids) {
        expect(after.find((row) => row.id === id)!.revision).not.toBe(before.find((row) => row.id === id)!.revision);
      }
      expect(await counts(projectId)).toEqual({ feed: 1, audit: 1 });
    }
  });

  it('(a2) an archived Project refuses the reorder on every plane', async () => {
    const { projectId, ids } = await projectWith(['A', 'B']);
    await grant(writer, projectId, 'write');
    await pool.query(`UPDATE projects SET status = 'archived' WHERE id = $1`, [projectId]);
    for (const plane of PLANES) {
      const answer = await reorderOn(plane, writer, projectId, [ids[1], ids[0]]);
      expect({ plane, status: answer.status, code: answer.code }).toEqual({ plane, status: 409, code: 'PROJECT_ARCHIVED' });
    }
    expect((await state(projectId)).map((row) => row.id)).toEqual(ids);
  });

  it('(b) only a Phase whose position changed gets a new revision; a no-move reorder writes no event', async () => {
    const { projectId, ids } = await projectWith(['A', 'B', 'C', 'D']);
    await grant(writer, projectId, 'write');
    const before = await state(projectId);
    const swapped = await rest(writer.restToken, 'POST', `/projects/${projectId}/phases/reorder`, { order: [ids[0], ids[2], ids[1], ids[3]] });
    expect([swapped.status, swapped.json.moved]).toEqual([200, [ids[2], ids[1]]]);
    expect(swapped.json.phases.map((phase: any) => [phase.id, phase.position])).toEqual([[ids[0], 0], [ids[2], 1], [ids[1], 2], [ids[3], 3]]);
    const after = await state(projectId);
    const revision = (rows: typeof before, id: string) => rows.find((row) => row.id === id)!.revision;
    expect(revision(after, ids[0])).toBe(revision(before, ids[0]));
    expect(revision(after, ids[3])).toBe(revision(before, ids[3]));
    expect(revision(after, ids[1])).not.toBe(revision(before, ids[1]));
    expect(revision(after, ids[2])).not.toBe(revision(before, ids[2]));
    expect(await counts(projectId)).toEqual({ feed: 1, audit: 1 });
    const same = await rest(writer.restToken, 'POST', `/projects/${projectId}/phases/reorder`, { order: [ids[0], ids[2], ids[1], ids[3]] });
    expect([same.status, same.json.moved]).toEqual([200, []]);
    expect(await state(projectId)).toEqual(after);
    expect(await counts(projectId)).toEqual({ feed: 1, audit: 1 });
    // The feed row names the acting principal and carries no values.
    const feed = await pool.query(
      `SELECT actor_principal_id::text AS actor, payload FROM feed_events WHERE name = 'project.updated' AND object_id = $1`, [projectId]);
    expect(feed.rows[0]).toEqual({ actor: writer.principalId, payload: { fields: ['phaseOrder'] } });
  });

  it('(b2) a malformed body is refused by name before anything is read', async () => {
    const { projectId, ids } = await projectWith(['A', 'B']);
    await grant(writer, projectId, 'write');
    const url = `/projects/${projectId}/phases/reorder`;
    expect((await rest(writer.restToken, 'POST', url, { order: [] })).json.code).toBe('INVALID_PHASE_ORDER');
    expect((await rest(writer.restToken, 'POST', url, { order: ['not-a-uuid'] })).json.code).toBe('INVALID_PHASE_ORDER');
    expect((await rest(writer.restToken, 'POST', url, { order: ids, extra: 1 })).json.code).toBe('UNKNOWN_FIELD');
    expect((await rest(writer.restToken, 'POST', '/projects/not-a-uuid/phases/reorder', { order: ids })).status).toBe(400);
    expect((await state(projectId)).map((row) => row.id)).toEqual(ids);
  });

  it('(c) an exact retry returns the original receipt and writes one record; a changed request under the key is refused', async () => {
    const { projectId, ids } = await projectWith(['A', 'B', 'C']);
    await grant(writer, projectId, 'write');
    const token = key();
    const args = { idempotencyKey: token, projectId, order: [ids[2], ids[1], ids[0]] };
    const first = await mcp(writer.token, 'relayhall_phase_reorder', args);
    const second = await mcp(writer.token, 'relayhall_phase_reorder', args);
    expect(first.isError).toBe(false);
    expect(second.text).toBe(first.text);
    const records = await pool.query(
      `SELECT count(*)::int AS n FROM operation_idempotency_records WHERE operation = 'phase.reorder' AND idempotency_key = $1`, [token]);
    expect(records.rows[0].n).toBe(1);
    expect(await counts(projectId)).toEqual({ feed: 1, audit: 1 });
    const changed = await mcp(writer.token, 'relayhall_phase_reorder', { ...args, order: [ids[0], ids[1], ids[2]] });
    expect([changed.isError, changed.text]).toEqual([true, expect.stringContaining('IDEMPOTENCY_KEY_REUSED')]);
    expect((await state(projectId)).map((row) => row.id)).toEqual([ids[2], ids[1], ids[0]]);
    const unkeyed = await mcp(writer.token, 'relayhall_phase_reorder', { projectId, order: ids });
    expect([unkeyed.isError, unkeyed.text]).toEqual([true, expect.stringContaining('idempotencyKey')]);
    const listed = await rpc(writer.token, 'tools/list', {});
    const tool = (listed?.result?.tools ?? []).find((entry: any) => entry.name === 'relayhall_phase_reorder');
    expect(tool?.inputSchema?.required).toEqual(['projectId', 'order', 'idempotencyKey']);
  });

  it('(d) the server hint agrees with the act for each caller', async () => {
    const { projectId, ids } = await projectWith(['A', 'B']);
    await grant(writer, projectId, 'write');
    await grant(reader, projectId, 'read');
    await grant(unscoped, projectId, 'write');
    const hint = async (caller: Caller) => (await rest(caller.restToken, 'GET', `/projects/${projectId}/phases`)).json?.viewer?.canReorder;
    expect(await hint(writer)).toBe(true);
    expect(await hint(reader)).toBe(false);
    expect(await hint(unscoped)).toBe(false);
    expect((await rest(stranger.restToken, 'GET', `/projects/${projectId}/phases`)).status).toBe(404);
    // One Phase the writer may no longer write turns the hint off, and the act
    // agrees - refused on authority before the set is even compared (the order
    // here also misses a Phase, which alone would be PHASE_ORDER_MISMATCH).
    await pool.query(`DELETE FROM grants WHERE resource_type = 'phase' AND resource_id = $1 AND verb = 'write'
      AND grantee_id = ANY($2::uuid[])`, [ids[1], [writer.accountId, writer.principalId]]);
    expect(await hint(writer)).toBe(false);
    const refused = await rest(writer.restToken, 'POST', `/projects/${projectId}/phases/reorder`, { order: [ids[0]] });
    expect([refused.status, refused.json.code]).toEqual([403, 'PHASE_REORDER_FORBIDDEN']);
    // Written back, both agree again.
    for (const grantee of [writer.accountId, writer.principalId]) await phaseGrant(grantee, ids[1], 'write');
    expect(await hint(writer)).toBe(true);
    expect((await rest(writer.restToken, 'POST', `/projects/${projectId}/phases/reorder`, { order: [ids[1], ids[0]] })).status).toBe(200);
  });

  it('(d2) a failed authority read for the hint never fails the list: the hint falls back to false', async () => {
    const { projectId, ids } = await projectWith(['A', 'B']);
    await grant(writer, projectId, 'write');
    const { authorizationRepository } = require('../services/AuthorizationRepository');
    const original = authorizationRepository.authorizedIds.bind(authorizationRepository);
    // Only the hint's question - write on the Project's Phases - fails; the
    // list's own read decisions still answer.
    const spy = jest.spyOn(authorizationRepository, 'authorizedIds').mockImplementation(
      async (...args: any[]) => {
        if (args[1] === 'phase' && args[3] === 'write') throw new Error('authority store unavailable');
        return original(...args);
      },
    );
    try {
      const listed = await rest(writer.restToken, 'GET', `/projects/${projectId}/phases`);
      expect(listed.status).toBe(200);
      expect(listed.json.success).toBe(true);
      expect(listed.json.phases.map((phase: any) => phase.id)).toEqual(ids);
      expect(listed.json.viewer).toEqual({ canReorder: false, canReorderErrorId: expect.stringMatching(/^[0-9a-f-]{36}$/) });
      expect(spy.mock.calls.some((call: any[]) => call[1] === 'phase' && call[3] === 'write')).toBe(true);
    } finally {
      spy.mockRestore();
    }
    expect((await rest(writer.restToken, 'GET', `/projects/${projectId}/phases`)).json.viewer).toEqual({ canReorder: true });
  });

  it('(e1) concurrent reorders leave exactly one of the requested orders, never a mix', async () => {
    for (let round = 0; round < 8; round += 1) {
      const { projectId, ids } = await projectWith(['A', 'B', 'C', 'D', 'E']);
      await grant(writer, projectId, 'write');
      const one = [ids[4], ids[3], ids[2], ids[1], ids[0]];
      const two = [ids[1], ids[0], ids[3], ids[2], ids[4]];
      const answers = await Promise.all([one, two].map((order) =>
        rest(writer.restToken, 'POST', `/projects/${projectId}/phases/reorder`, { order })));
      expect(answers.map((answer) => answer.status)).toEqual([200, 200]);
      const final = await state(projectId);
      expect(final.map((row) => row.position)).toEqual([0, 1, 2, 3, 4]);
      expect([JSON.stringify(one), JSON.stringify(two)]).toContain(JSON.stringify(final.map((row) => row.id)));
    }
  });

  it('(e2) a reorder racing a revision-bound PATCH of a moved Phase stays consistent', async () => {
    for (let round = 0; round < 8; round += 1) {
      const { projectId, ids } = await projectWith(['A', 'B', 'C']);
      await grant(writer, projectId, 'write');
      const revision = (await state(projectId)).find((row) => row.id === ids[0])!.revision;
      const order = [ids[2], ids[1], ids[0]];
      const [reordered, patched] = await Promise.all([
        rest(writer.restToken, 'POST', `/projects/${projectId}/phases/reorder`, { order }),
        rest(writer.restToken, 'PATCH', `/phases/${ids[0]}`, { revision, position: 50, name: `renamed ${round}` }),
      ]);
      expect(reordered.status).toBe(200);
      expect([200, 409]).toContain(patched.status);
      if (patched.status === 409) expect(patched.json.code).toBe('REVISION_MISMATCH');
      const final = await state(projectId);
      // Whichever committed first, the reorder's positions stand: a PATCH that
      // won the race was overwritten by the later reorder; one that lost was refused.
      expect(final.map((row) => [row.id, row.position])).toEqual([[ids[2], 0], [ids[1], 1], [ids[0], 2]]);
      const name = (await pool.query('SELECT name FROM phases WHERE id = $1', [ids[0]])).rows[0].name;
      expect(name).toBe(patched.status === 200 ? `renamed ${round}` : 'A');
    }
  });

  it('(e3) a reorder racing a Phase create is serialized on the Project row', async () => {
    for (let round = 0; round < 6; round += 1) {
      const { projectId, ids } = await projectWith(['A', 'B']);
      await grant(writer, projectId, 'write');
      // The writer's Account OWNS this Project, so the Phase the create adds is
      // writable to it too: when the create commits first, the reorder is
      // refused on the SET (the two ids no longer name it), not on authority.
      await pool.query('UPDATE projects SET owner_principal_id = $2 WHERE id = $1', [projectId, writer.accountId]);
      const [reordered, created] = await Promise.all([
        rest(writer.restToken, 'POST', `/projects/${projectId}/phases/reorder`, { order: [ids[1], ids[0]] }),
        rest(writer.restToken, 'POST', '/phases', { projectId, name: `late ${round}`, position: 9 }, key()),
      ]);
      expect(created.status).toBe(201);
      const final = await state(projectId);
      if (reordered.status === 200) {
        // The reorder committed first; the create landed after it at its own position.
        expect(final.map((row) => [row.id, row.position])).toEqual([[ids[1], 0], [ids[0], 1], [created.json.phase.id, 9]]);
      } else {
        // The create committed first, so the two-id order no longer names the set.
        expect([reordered.status, reordered.json.code]).toEqual([409, 'PHASE_ORDER_MISMATCH']);
        expect(final.map((row) => row.id)).toEqual([ids[0], ids[1], created.json.phase.id]);
      }
    }
  });
});
