/**
 * CC-1 (card 430db0a2): Content-change channel consent record (migration 220),
 * sealed 11-field set (excluding Subtask status), per-run claim fingerprints,
 * server-written caller-refusal, owner-chain/admin 404 concealment across REST & MCP,
 * Task delete / stream redaction clearing kept copies in the same TX, and
 * "Discard the old text" clearing kept old text without confirming.
 *
 * Refuses any non-local or non-disposable database and FAILS - never skips -
 * without RELAYHALL_TEST_DB_URL (`npm run test:content-consent`).
 */
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { requireLiveDatabase } from './support/liveSuiteDatabase';
import { replayInRolledBackTransaction } from './support/migrationReplay';

const url = process.env.RELAYHALL_TEST_DB_URL;
if (!requireLiveDatabase('contentConsentRecordLive', url, process.env)) {
  throw new Error('RELAYHALL_TEST_DB_URL is required for CC-1 live suite; it never skips');
}
const parsed = new URL(url!);
Object.assign(process.env, {
  DB_HOST: parsed.hostname,
  DB_PORT: parsed.port || '5432',
  DB_NAME: decodeURIComponent(parsed.pathname.replace(/^\/+/, '')),
  DB_USER: decodeURIComponent(parsed.username),
  DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test',
  RELAYHALL_SESSIONS: 'on',
  JWT_SECRET: process.env.JWT_SECRET || 'cc1-content-consent-live-jwt-0123456789',
  TASK_STREAM_REDACTION_HMAC_KEY:
    process.env.TASK_STREAM_REDACTION_HMAC_KEY || 'cc1-stream-redaction-hmac-test-key-0123456789abcdef',
  RELAYHALL_TELEMETRY_PEPPERS:
    process.env.RELAYHALL_TELEMETRY_PEPPERS || JSON.stringify({ test: crypto.randomBytes(32).toString('base64') }),
  RELAYHALL_TELEMETRY_ACTIVE_PEPPER: process.env.RELAYHALL_TELEMETRY_ACTIVE_PEPPER || 'test',
});
delete process.env.BOOT_CHECK;

/* eslint-disable @typescript-eslint/no-var-requires */
const express = require('express');
const { pool } = require('../db/connection');
const { registerProtectedRoutes } = require('../routeRegistry');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const { ingressTransportMiddleware } = require('../utils/auditTransportContext');
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');
const { apiErrorHandler } = require('../utils/apiErrors');
const { jsonBodyOptions } = require('../utils/jsonBodyTypes');
const { principalService } = require('../services/PrincipalService');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { taskContentConsentService, SEALED_FIELD_KEYS } = require('../services/TaskContentConsentService');
/* eslint-enable @typescript-eslint/no-var-requires */

jest.setTimeout(180_000);

const REPO = path.resolve(__dirname, '..', '..', '..');
const MIGRATION_PATH = path.join(REPO, 'backend', 'src', 'migrations', '220_content_consent_records.sql');
const RESERVED_PATH = path.join(REPO, 'backend', 'src', 'migrations', 'RESERVED');
const MIGRATION_SQL = fs.readFileSync(MIGRATION_PATH, 'utf8');
const RESERVED_TEXT = fs.readFileSync(RESERVED_PATH, 'utf8');
const tag = (): string => crypto.randomBytes(5).toString('hex');

interface Caller {
  id: string;
  headers: Record<string, string>;
}

let server: http.Server;
let origin: string;

async function rest(
  who: Caller | Record<string, string>,
  method: string,
  routePath: string,
  body?: unknown,
  extraHeaders?: Record<string, string>,
): Promise<{ status: number; body: any; text: string }> {
  const auth = 'headers' in who ? (who as Caller).headers : (who as Record<string, string>);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...auth,
    ...(extraHeaders ?? {}),
  };
  if (method !== 'GET' && !headers['Idempotency-Key']) {
    headers['Idempotency-Key'] = `cc1-${crypto.randomUUID()}`;
  }
  const res = await fetch(`${origin}${routePath}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, body: json, text };
}

async function mcpCall(
  bearerHeader: Record<string, string>,
  toolName: string,
  args: Record<string, unknown>,
): Promise<{ httpStatus: number; result: any; isError: boolean; text: string }> {
  const res = await fetch(`${origin}${MCP_ROUTE_PATH}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...bearerHeader,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: toolName, arguments: args },
    }),
  });
  const raw = await res.text();
  let parsedBody: any = null;
  try {
    parsedBody = JSON.parse(raw);
  } catch {
    const dataLine = raw.split('\n').find((line) => line.startsWith('data: '));
    if (dataLine) parsedBody = JSON.parse(dataLine.slice(6));
  }
  const result = parsedBody?.result ?? parsedBody?.error ?? parsedBody;
  const contentText = Array.isArray(result?.content) ? result.content.map((c: any) => c.text ?? '').join('\n') : raw;
  return {
    httpStatus: res.status,
    result,
    isError: Boolean(result?.isError || parsedBody?.error),
    text: contentText,
  };
}

async function makeHumanWithSessionAndBearer(
  label: string,
  role: 'user' | 'admin' = 'user',
  _scopes?: string[],
): Promise<{ id: string; session: Caller }> {
  const res = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role)
     VALUES ('human', $1, $1, 'active', $2) RETURNING id`,
    [`cc1-${label}-${tag()}`, role],
  );
  const id = String(res.rows[0].id);
  const mintedSession = await loginSessionService.mint({ principalId: id });
  return {
    id,
    session: { id, headers: { Cookie: `${SESSION_COOKIE_NAME}=${mintedSession.token}` } },
  };
}

async function makeConnector(
  label: string,
  ownerId: string,
  selectability: 'personal' | 'on_approval' | 'shared',
): Promise<{ serviceId: string; servicePrincipalId: string; bearer: Caller }> {
  const pRes = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', 'user', $2, 'cc1 connector', $3::jsonb)
     RETURNING id`,
    [`cc1-conn-${label}-${tag()}`, ownerId, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
  );
  const servicePrincipalId = String(pRes.rows[0].id);
  const sRes = await pool.query(
    `INSERT INTO services (slug, name, kind, status, principal_id, current_descriptor_version, selectability)
     VALUES ($1, $1, 'connector', 'published', $2, 1, $3)
     RETURNING id`,
    [`cc1-svc-${label}-${tag()}`, servicePrincipalId, selectability],
  );
  const serviceId = String(sRes.rows[0].id);
  await pool.query(
    `INSERT INTO service_descriptor_versions (service_id, version, descriptor, content_hash)
     VALUES ($1, 1, $2::jsonb, $3)`,
    [serviceId, JSON.stringify({ schemaVersion: 1, units: [{ ref: 'default', options: [] }] }), 'b'.repeat(64)],
  );
  const cred = await principalService.issueCredential({
    principalId: servicePrincipalId,
    label: `cc1-conn-cred-${label}`,
    scopes: ['tasks:read', 'tasks:write', 'projects:read', 'services:read', 'services:invoke'],
  });
  return {
    serviceId,
    servicePrincipalId,
    bearer: { id: servicePrincipalId, headers: { Authorization: `Bearer ${cred.fullKey}` } },
  };
}

async function makeAgentUnder(
  label: string,
  connectorPrincipalId: string,
  boundTaskId: string,
  scopes: string[] = ['tasks:read', 'tasks:write', 'projects:read'],
): Promise<Caller> {
  const aRes = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, bound_task_id, bound_task_role, purpose, own_expression)
     VALUES ('agent', $1, $1, 'active', NULL, $2, $3, 'shepherd', 'cc1 agent', $4::jsonb)
     RETURNING id`,
    [`cc1-agent-${label}-${tag()}`, connectorPrincipalId, boundTaskId, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
  );
  const agentId = String(aRes.rows[0].id);
  const cred = await principalService.issueCredential({
    principalId: agentId,
    label: `cc1-agent-cred-${label}`,
    scopes,
    expiresAt: new Date(Date.now() + 3600_000),
  });
  return { id: agentId, headers: { Authorization: `Bearer ${cred.fullKey}` } };
}

beforeAll(async () => {
  const app = express();
  app.use(express.json(jsonBodyOptions));
  app.use(ingressTransportMiddleware('api'));
  registerProtectedRoutes((mountPath: string, ...handlers: any[]) => {
    app.use(mountPath, authMiddleware, sharedAuthorizationMiddleware, ...handlers);
  });
  app.use(MCP_ROUTE_PATH, mcpRoutes);
  app.use(apiErrorHandler);
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  origin = `http://127.0.0.1:${(server.address() as any).port}`;
});

afterAll(async () => {
  if (server) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  await pool.end();
});

describe('CC-1 (430db0a2): Content-change channel consent record, fingerprints, concealment & erasure', () => {
  test('CC-1 migration 220 extends task_role_namings, creates task_run_content_fingerprints, and replays 3x idempotently', async () => {
    expect(RESERVED_TEXT).toMatch(/^220\s+ag-cc-1-430db0a2-20261202\s+430db0a2/m);

    const applied = await pool.query(
      `SELECT name FROM schema_migrations WHERE name = '220_content_consent_records.sql'`,
    );
    expect(applied.rows).toHaveLength(1);

    const cols = await pool.query(
      `SELECT column_name
         FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'task_role_namings'
        ORDER BY ordinal_position`,
    );
    expect(cols.rows.map((r: any) => r.column_name)).toEqual([
      'target_type',
      'target_id',
      'role',
      'service_id',
      'named_by_principal_id',
      'basis',
      'approval_id',
      'named_at',
      'consented_fields',
      'consented_by_principal_id',
      'consented_at',
    ]);

    const fpCols = await pool.query(
      `SELECT column_name
         FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'task_run_content_fingerprints'
        ORDER BY ordinal_position`,
    );
    expect(fpCols.rows.map((r: any) => r.column_name)).toEqual([
      'id',
      'task_id',
      'role',
      'service_id',
      'claimant_principal_id',
      'lease_id',
      'sealed_fingerprints',
      'sealed_digest',
      'claimed_at',
      'ended_at',
    ]);

    const replayAlice = await makeHumanWithSessionAndBearer('replay');
    const replayConn = await makeConnector('replay', replayAlice.id, 'personal');
    await replayInRolledBackTransaction(pool, 'migration-220-3x-replay', async (client) => {
      await client.query(MIGRATION_SQL);
      await client.query(MIGRATION_SQL);
      await client.query(MIGRATION_SQL);

      // task_role_namings_consented_task_only_check rejects non-task consented_fields
      const conn = replayConn;
      const projId = crypto.randomUUID();
      await expect(client.query(
        `INSERT INTO task_role_namings (target_type, target_id, role, service_id, basis, consented_fields)
         VALUES ('project', $1, 'shepherd', $2, 'owner', '{}'::jsonb)`,
        [projId, conn.serviceId],
      )).rejects.toMatchObject({ code: '23514' });
    });
  });

  test('CC-1 sealed set covers all 11 fields (incl. Personality id+text hash) and EXCLUDES Subtask status', async () => {
    const alice = await makeHumanWithSessionAndBearer('sealed');
    const admin = await makeHumanWithSessionAndBearer('sealed-admin', 'admin', ['root', 'tasks:read', 'tasks:write', 'services:read', 'projects:read', 'projects:write', 'phases:read', 'phases:write']);
    const svcPersonal = await makeConnector('sealed-personal', alice.id, 'personal');
    const svcShared = await makeConnector('sealed-shared', alice.id, 'shared');

    const personalityRes = await pool.query(
      `INSERT INTO personalities (slug, name, description, category, content)
       VALUES ($1, 'Sealed Persona', 'desc', 'engineering', 'Initial personality prompt v1')
       RETURNING id`,
      [`cc1-persona-${tag()}`],
    );
    const personalityId = String(personalityRes.rows[0].id);

    const projRes = await pool.query(
      `INSERT INTO projects (name, owner_principal_id) VALUES ($1, $2) RETURNING id`,
      [`cc1-proj-${tag()}`, alice.id],
    );
    const projectId = String(projRes.rows[0].id);
    const phaseRes = await pool.query(
      `INSERT INTO phases (project_id, name) VALUES ($1, $2) RETURNING id`,
      [projectId, `cc1-phase-${tag()}`],
    );
    const phaseId = String(phaseRes.rows[0].id);

    const created = await rest(alice.session, 'POST', '/tasks', {
      title: 'CC1 sealed task',
      description: 'Initial sealed description',
      notes: 'Initial operational note',
      project: projectId,
      phaseId,
      personalityId,
      definitionOfDone: ['Criterion A', 'Criterion B'],
      constraints: ['Constraint X'],
      tags: ['beta', 'alpha'],
      links: [{ type: 'doc', title: 'Spec', url: 'https://example.invalid/spec' }],
      subtasks: [{ text: 'Step one' }, { text: 'Step two' }],
    });
    expect(created.status).toBe(201);
    const taskId = String(created.body.task.id);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO task_role_namings (target_type, target_id, role, service_id, named_by_principal_id, basis)
         VALUES ('task', $1, 'implementer', $2, $3, 'owner'),
                ('task', $1, 'verifier', $4, $3, 'shared')`,
        [taskId, svcPersonal.serviceId, alice.id, svcShared.serviceId],
      );
      const okPersonal = await taskContentConsentService.recordFullConsentWithin(client, {
        taskId,
        role: 'implementer',
        serviceId: svcPersonal.serviceId,
        consentedByPrincipalId: alice.id,
      });
      const okShared = await taskContentConsentService.recordFullConsentWithin(client, {
        taskId,
        role: 'verifier',
        serviceId: svcShared.serviceId,
        consentedByPrincipalId: alice.id,
      });
      await client.query('COMMIT');
      expect(okPersonal).toBe(true);
      expect(okShared).toBe(false);
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }

    const read1 = await rest(alice.session, 'GET', `/tasks/${taskId}/content-consent`);
    expect(read1.status).toBe(200);
    expect(read1.body.records).toHaveLength(1);
    const rec = read1.body.records[0];
    expect(Object.keys(rec.fields).sort()).toEqual([...SEALED_FIELD_KEYS].sort());
    expect(rec.differingFields).toEqual([]);
    expect(rec.fields.personality.currentValue).toEqual({
      id: personalityId,
      contentSha256: crypto.createHash('sha256').update('Initial personality prompt v1', 'utf8').digest('hex'),
    });

    // Subtask status change MUST NOT trigger a content diff
    const subId = created.body.task.subtasks[0].id;
    const subStatus = await rest(admin.session, 'PATCH', `/tasks/${taskId}/subtasks/by-id/${subId}/status`, {
      status: 'in-progress',
    });
    expect(subStatus.status).toBe(200);
    const readAfterSubStatus = await rest(alice.session, 'GET', `/tasks/${taskId}/content-consent`);
    expect(readAfterSubStatus.body.records[0].differingFields).toEqual([]);

    // Subtask text edit by non-owner-chain & Personality content edit DO appear in differingFields
    const subRename = await rest(admin.session, 'PATCH', `/tasks/${taskId}/subtasks/by-id/${subId}/text`, {
      text: 'Step one edited',
    });
    expect(subRename.status).toBe(200);
    await pool.query(`UPDATE personalities SET content = 'Changed personality prompt v2' WHERE id = $1`, [personalityId]);

    const readAfterEdits = await rest(alice.session, 'GET', `/tasks/${taskId}/content-consent`);
    expect(readAfterEdits.body.records[0].differingFields.sort()).toEqual(['personality', 'subtasks']);

    // Partial B1 replacement: replacing ONLY 'subtasks' leaves 'personality' differing with original snapshot
    const c2 = await pool.connect();
    try {
      await c2.query('BEGIN');
      await taskContentConsentService.replaceFieldsConsentWithin(c2, {
        taskId,
        role: 'implementer',
        serviceId: svcPersonal.serviceId,
        fields: ['subtasks'],
        consentedByPrincipalId: alice.id,
      });
      await c2.query('COMMIT');
    } catch (err) {
      await c2.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      c2.release();
    }
    const readAfterB1 = await rest(alice.session, 'GET', `/tasks/${taskId}/content-consent`);
    expect(readAfterB1.body.records[0].differingFields).toEqual(['personality']);
  });

  test('CC-1 consent records are NEVER writable by callers across Task and default-role endpoints', async () => {
    const alice = await makeHumanWithSessionAndBearer('nowrite', 'admin', ['root', 'tasks:read', 'tasks:write', 'projects:read', 'projects:write']);
    const projRes = await pool.query(
      `INSERT INTO projects (name, owner_principal_id) VALUES ($1, $2) RETURNING id, revision`,
      [`cc1-nw-proj-${tag()}`, alice.id],
    );
    const projectId = String(projRes.rows[0].id);
    const projRev = String(projRes.rows[0].revision);

    const created = await rest(alice.session, 'POST', '/tasks', { title: 'Clean task', project: projectId });
    expect(created.status).toBe(201);
    const taskId = String(created.body.task.id);

    for (const key of ['consentedFields', 'consented_fields', 'consentedByPrincipalId', 'consentedAt', 'consentRecord', 'sealedFingerprints']) {
      const postBad = await rest(alice.session, 'POST', '/tasks', { title: 'Injected', [key]: { injected: true } });
      expect(postBad.status).toBe(400);
      expect(postBad.body.code).toBe('SERVER_WRITTEN_FIELD');
      expect(postBad.body.details?.field).toBe(key);

      const patchBad = await rest(alice.session, 'PATCH', `/tasks/${taskId}`, { title: 'Edited', [key]: { injected: true } });
      expect(patchBad.status).toBe(400);
      expect(patchBad.body.code).toBe('SERVER_WRITTEN_FIELD');
      expect(patchBad.body.details?.field).toBe(key);

      const rolesBad = await rest(alice.session, 'PATCH', `/tasks/${taskId}/roles`, { [key]: { injected: true } });
      expect(rolesBad.status).toBe(400);
      expect(rolesBad.body.code).toBe('SERVER_WRITTEN_FIELD');
      expect(rolesBad.body.details?.field).toBe(key);

      const defBad = await rest(
        alice.session,
        'PUT',
        `/projects/${projectId}/default-role-profiles/shepherd`,
        { [key]: { injected: true } },
        { 'If-Match': projRev },
      );
      expect(defBad.status).toBe(400);
      expect(defBad.body.code).toBe('SERVER_WRITTEN_FIELD');
    }

    const rowCount = await pool.query(
      `SELECT COUNT(*)::int AS cnt FROM task_role_namings WHERE target_type = 'task' AND target_id = $1`,
      [taskId],
    );
    expect(rowCount.rows[0].cnt).toBe(0);
  });

  test('CC-1 reader gate & 404 concealment across REST and real MCP: owner chain & admin only, never outside readers, never on GET /tasks/:id', async () => {
    const alice = await makeHumanWithSessionAndBearer('chain-alice');
    const bob = await makeHumanWithSessionAndBearer('chain-bob');
    const carol = await makeHumanWithSessionAndBearer('chain-carol');
    const admin = await makeHumanWithSessionAndBearer('chain-admin', 'admin', ['root', 'tasks:read', 'tasks:write', 'services:read']);

    const svcAlice = await makeConnector('chain-alice', alice.id, 'on_approval');
    const svcBob = await makeConnector('chain-bob', bob.id, 'personal');
    const svcCarol = await makeConnector('chain-carol', carol.id, 'personal');

    const projRes = await pool.query(
      `INSERT INTO projects (name, owner_principal_id) VALUES ($1, $2) RETURNING id`,
      [`cc1-chain-proj-${tag()}`, alice.id],
    );
    const projectId = String(projRes.rows[0].id);

    // Grant Carol read on project AND read on svcAlice — Carol is STILL outside Alice's owner chain!
    await pool.query(
      `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb)
       VALUES ('principal', $1, 'project', $2, 'read'),
              ('principal', $1, 'service', $3, 'read')`,
      [carol.id, projectId, svcAlice.serviceId],
    );
    await pool.query(
      `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb)
       VALUES ('principal', $1, 'project', $2, 'read')`,
      [bob.id, projectId],
    );

    const created = await rest(alice.session, 'POST', '/tasks', {
      title: 'Private consented title',
      description: 'Sensitive owner chain description',
      project: projectId,
    });
    expect(created.status).toBe(201);
    const taskId = String(created.body.task.id);
    const agentAlice = await makeAgentUnder('chain-alice-agent', svcAlice.servicePrincipalId, taskId);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO task_role_namings (target_type, target_id, role, service_id, named_by_principal_id, basis)
         VALUES ('task', $1, 'shepherd', $2, $3, 'owner'),
                ('task', $1, 'verifier', $4, $5, 'owner')`,
        [taskId, svcAlice.serviceId, alice.id, svcBob.serviceId, bob.id],
      );
      await taskContentConsentService.recordFullConsentWithin(client, {
        taskId,
        role: 'shepherd',
        serviceId: svcAlice.serviceId,
        consentedByPrincipalId: alice.id,
      });
      await taskContentConsentService.recordFullConsentWithin(client, {
        taskId,
        role: 'verifier',
        serviceId: svcBob.serviceId,
        consentedByPrincipalId: bob.id,
      });
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }

    // GET /tasks/:id NEVER leaks consent records
    const getTaskAlice = await rest(alice.session, 'GET', `/tasks/${taskId}`);
    expect(getTaskAlice.status).toBe(200);
    expect(getTaskAlice.body.task.consentedFields).toBeUndefined();
    expect(getTaskAlice.body.task.consented_fields).toBeUndefined();

    // 1. A project outsider (Dave, no project grant) gets byte-identical 404 to an absent Task UUID.
    const dave = await makeHumanWithSessionAndBearer('chain-dave');
    const missingId = crypto.randomUUID();
    const daveTask = await rest(dave.session, 'GET', `/tasks/${taskId}/content-consent`);
    const daveAbsent = await rest(dave.session, 'GET', `/tasks/${missingId}/content-consent`);
    expect(daveTask.status).toBe(404);
    expect(daveAbsent.status).toBe(404);
    expect(daveTask.body).toEqual(daveAbsent.body);

    // 2. Carol (holding project:read + service:read, outside owner chain) gets 404 TASK_CONTENT_CONSENT_NOT_FOUND
    // byte-identical to a Task in the same project with zero consent records.
    const emptyCreated = await rest(alice.session, 'POST', '/tasks', {
      title: 'Empty no-consent task',
      project: projectId,
    });
    expect(emptyCreated.status).toBe(201);
    const emptyTaskId = String(emptyCreated.body.task.id);
    const carolTask = await rest(carol.session, 'GET', `/tasks/${taskId}/content-consent`);
    const carolEmpty = await rest(carol.session, 'GET', `/tasks/${emptyTaskId}/content-consent`);
    expect(carolTask.status).toBe(404);
    expect(carolTask.body.code).toBe('TASK_CONTENT_CONSENT_NOT_FOUND');
    expect(carolEmpty.status).toBe(404);
    expect(carolTask.body).toEqual(carolEmpty.body);
    expect(carolTask.text).not.toContain('alice');
    expect(carolTask.text).not.toContain(svcAlice.serviceId);

    // Carol over real MCP gets error / concealment too
    const carolMcp = await mcpCall(svcCarol.bearer.headers, 'relayhall_task_content_consent_get', { task: taskId, response_format: 'detailed' });
    expect(carolMcp.isError).toBe(true);
    expect(carolMcp.text).toContain('TASK_CONTENT_CONSENT_NOT_FOUND');

    // Bob sees ONLY Bob's verifier record, NEVER Alice's shepherd record
    const bobRead = await rest(bob.session, 'GET', `/tasks/${taskId}/content-consent`);
    expect(bobRead.status).toBe(200);
    expect(bobRead.body.records).toHaveLength(1);
    expect(bobRead.body.records[0].serviceId).toBe(svcBob.serviceId);

    // Alice's chain (Alice, svcAlice Connector, agentAlice) all read Alice's shepherd record over REST & MCP
    for (const reader of [alice.session, svcAlice.bearer, agentAlice]) {
      const r = await rest(reader, 'GET', `/tasks/${taskId}/content-consent`);
      expect(r.status).toBe(200);
      expect(r.body.records).toHaveLength(1);
      expect(r.body.records[0].serviceId).toBe(svcAlice.serviceId);
      expect(r.body.records[0].fields.description.consentedValue).toBe('Sensitive owner chain description');
    }
    const aliceMcp = await mcpCall(agentAlice.headers, 'relayhall_task_content_consent_get', { task: taskId, response_format: 'detailed' });
    expect(aliceMcp.isError).toBe(false);
    expect(aliceMcp.text).toContain(svcAlice.serviceId);

    // Administrator sees both protected records
    const adminRead = await rest(admin.session, 'GET', `/tasks/${taskId}/content-consent`);
    expect(adminRead.status).toBe(200);
    expect(adminRead.body.records).toHaveLength(2);
  });

  test('CC-1 per-run claim fingerprints record on claim without CC-3 hold, end on release/finish, and clear on delete/redaction/discard', async () => {
    const alice = await makeHumanWithSessionAndBearer('erase');
    const admin = await makeHumanWithSessionAndBearer('erase-admin', 'admin', ['root', 'tasks:read', 'tasks:write', 'tasks:admin', 'services:read']);
    const svcAlice = await makeConnector('erase-conn', alice.id, 'personal');

    const projRes = await pool.query(
      `INSERT INTO projects (name, owner_principal_id) VALUES ($1, $2) RETURNING id`,
      [`cc1-erase-proj-${tag()}`, alice.id],
    );
    const projectId = String(projRes.rows[0].id);

    const created = await rest(alice.session, 'POST', '/tasks', {
      title: 'Secret title SECRET_MARK_1',
      description: 'OLD_SECRET_DESC to discard later',
      notes: 'Note containing SECRET_MARK_1',
      project: projectId,
      status: 'todo',
      autoStart: true,
    });
    expect(created.status).toBe(201);
    const taskId = String(created.body.task.id);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO task_role_namings (target_type, target_id, role, service_id, named_by_principal_id, basis)
         VALUES ('task', $1, 'implementer', $2, $3, 'owner')`,
        [taskId, svcAlice.serviceId, alice.id],
      );
      await taskContentConsentService.recordFullConsentWithin(client, {
        taskId,
        role: 'implementer',
        serviceId: svcAlice.serviceId,
        consentedByPrincipalId: alice.id,
      });
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }

    // Modify task text (outside owner chain under Q5c) so it differs from consent record, then claim -> CC-1 must NOT refuse/hold (CC-3)!
    const editResp = await rest(admin.session, 'PATCH', `/tasks/${taskId}`, {
      description: 'Updated non-secret description',
    });
    expect(editResp.status).toBe(200);

    const claimResp = await rest(svcAlice.bearer, 'POST', `/tasks/${taskId}/claim`, {});
    expect(claimResp.status).toBe(200);

    const fpActive = await pool.query(
      `SELECT id, sealed_fingerprints::text AS fp_text, ended_at FROM task_run_content_fingerprints WHERE task_id = $1`,
      [taskId],
    );
    expect(fpActive.rows).toHaveLength(1);
    expect(fpActive.rows[0].ended_at).toBeNull();
    expect(fpActive.rows[0].fp_text).not.toContain('Updated non-secret description');

    const releaseResp = await rest(svcAlice.bearer, 'POST', `/tasks/${taskId}/release`, {});
    expect(releaseResp.status).toBe(200);
    const fpEnded = await pool.query(
      `SELECT ended_at FROM task_run_content_fingerprints WHERE id = $1`,
      [fpActive.rows[0].id],
    );
    expect(fpEnded.rows[0].ended_at).not.toBeNull();

    // Stream span redaction clears kept copies containing SECRET_MARK_1 in the same TX!
    const streamAdd = await rest(alice.session, 'POST', `/tasks/${taskId}/stream`, {
      content: 'Leaked SECRET_MARK_1 in stream',
    });
    expect(streamAdd.status).toBe(201);
    const entryId = String(streamAdd.body.entry.id);

    const redactResp = await rest(admin.session, 'POST', `/tasks/${taskId}/stream/${entryId}/redact`, {
      mode: 'span',
      reason: 'secret-hygiene',
      target: 'SECRET_MARK_1',
    });
    expect(redactResp.status).toBe(200);

    const rawAfterRedact = await pool.query(
      `SELECT consented_fields FROM task_role_namings WHERE target_type = 'task' AND target_id = $1 AND role = 'implementer'`,
      [taskId],
    );
    const cf = rawAfterRedact.rows[0].consented_fields;
    expect(JSON.stringify(cf)).not.toContain('SECRET_MARK_1');
    expect(cf.title.value).toBeNull();
    expect(cf.title.keptTextCleared).toBe(true);
    expect(cf.title.keptTextClearedReason).toBe('redaction');
    expect(cf.notes.value).toBeNull();
    expect(cf.notes.keptTextCleared).toBe(true);

    // "Discard the old text": non-chain gets 404 concealment; bearer gets 403 SESSION_REQUIRED;
    // Alice session clears OLD_SECRET_DESC WITHOUT confirming description!
    const bob = await makeHumanWithSessionAndBearer('discard-bob');
    const bobDiscard = await rest(bob.session, 'POST', `/tasks/${taskId}/content-consent/discard`, {});
    expect(bobDiscard.status).toBe(404);

    const bearerDiscard = await rest(svcAlice.bearer, 'POST', `/tasks/${taskId}/content-consent/discard`, { field: 'description' });
    expect(bearerDiscard.status).toBe(403);
    expect(bearerDiscard.body.code).toBe('CONSENT_DISCARD_REQUIRES_SESSION');

    const aliceDiscard = await rest(alice.session, 'POST', `/tasks/${taskId}/content-consent/discard`, { field: 'description' });
    expect(aliceDiscard.status).toBe(200);
    expect(aliceDiscard.body.discardedFields).toBe(1);

    const afterDiscard = await rest(alice.session, 'GET', `/tasks/${taskId}/content-consent`);
    expect(afterDiscard.status).toBe(200);
    expect(afterDiscard.body.records[0].fields.description.consentedValue).toBeNull();
    expect(afterDiscard.body.records[0].fields.description.keptTextCleared).toBe(true);
    expect(afterDiscard.body.records[0].fields.description.keptTextClearedReason).toBe('discard');
    // Still NOT confirmed to 'Updated non-secret description'!
    expect(afterDiscard.body.records[0].differingFields).toContain('description');

    const dbRawDiscard = await pool.query(
      `SELECT consented_fields::text AS txt FROM task_role_namings WHERE target_type = 'task' AND target_id = $1`,
      [taskId],
    );
    expect(dbRawDiscard.rows[0].txt).not.toContain('OLD_SECRET_DESC');

    // Deleting an unstarted consented Task clears task_role_namings & task_run_content_fingerprints in the same TX
    const delCreated = await rest(alice.session, 'POST', '/tasks', {
      title: 'Deletable consented task',
      description: 'Will be deleted cleanly',
      project: projectId,
      status: 'todo',
    });
    expect(delCreated.status).toBe(201);
    const delTaskId = String(delCreated.body.task.id);
    const delClient = await pool.connect();
    try {
      await delClient.query('BEGIN');
      await delClient.query(
        `INSERT INTO task_role_namings (target_type, target_id, role, service_id, named_by_principal_id, basis)
         VALUES ('task', $1, 'implementer', $2, $3, 'owner')`,
        [delTaskId, svcAlice.serviceId, alice.id],
      );
      await taskContentConsentService.recordFullConsentWithin(delClient, {
        taskId: delTaskId,
        role: 'implementer',
        serviceId: svcAlice.serviceId,
        consentedByPrincipalId: alice.id,
      });
      await taskContentConsentService.recordClaimFingerprintsWithin(delClient, {
        taskId: delTaskId,
        claimantPrincipalId: svcAlice.servicePrincipalId,
        leaseId: null,
      });
      await delClient.query('COMMIT');
    } catch (err) {
      await delClient.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      delClient.release();
    }

    const delResp = await rest(admin.session, 'DELETE', `/tasks/${delTaskId}`);
    expect(delResp.status).toBe(200);
    const leftNamings = await pool.query(
      `SELECT COUNT(*)::int AS cnt FROM task_role_namings WHERE target_type = 'task' AND target_id = $1`,
      [delTaskId],
    );
    const leftFp = await pool.query(
      `SELECT COUNT(*)::int AS cnt FROM task_run_content_fingerprints WHERE task_id = $1`,
      [delTaskId],
    );
    expect(leftNamings.rows[0].cnt).toBe(0);
    expect(leftFp.rows[0].cnt).toBe(0);
  });
});
