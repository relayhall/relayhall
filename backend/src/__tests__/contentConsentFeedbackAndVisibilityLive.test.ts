/**
 * CC-5 (card eca91d4c): Notes, Verifier's feedback, contentHold visibility & non-disclosing warnings
 * (§3.6, §3.7, §5, §8, §11; Q8c E1335, Q9a E1336).
 *
 * Proves against real PG16, Express REST routes, MCP HTTP endpoint, and `cli/relayhall`:
 *  1. Standalone `POST /tasks/:id/notes` and plain Verifier notes hold the Task; atomic Verifier
 *     return (`PATCH /tasks/:id { status: 'todo' | 'in-progress', feedback }`, MCP `relayhall_task_move`,
 *     CLI `move --notes`) from `review` advances `consented_fields.notes` ONLY when `notes` was
 *     previously confirmed, leaves a stranger's unconfirmed `notes` edit held, never confirms other
 *     differing fields, leaves `POST /tasks/reviewer/:id/reject` untouching `notes`, and keeps guidance unheld.
 *  2. `contentHold` on Task read gives Connector readers (`inOwnerChain` / `admin` / `root`) role,
 *     Connector, `differingFields`, `since`, and `changes[]`, while giving every non-reader an exact
 *     byte-identical `{ held: true, message: 'This Task is waiting for a confirmation.' }` (or `{ held: false }`
 *     when `enforced = false`).
 *  3. Outside-run sealed edits return generic non-disclosing `warnings: [{ code: 'TASK_CONTENT_MAY_HOLD', ... }]`
 *     across REST (`PATCH`, `POST /notes`, `POST /subtasks`, `POST /subtasks/reorder`,
 *     `PATCH /subtasks/by-id/:subtaskId/text`, `PATCH /tasks/batch`), MCP, and CLI stderr.
 *  4. Side-by-side `GET /tasks/:id/content-consent` shows kept vs current text, attribution, `since`,
 *     `POST /content-consent/discard` clears kept text without confirming, stale confirm rejects
 *     with `409 CONTENT_CHANGED_SINCE_VIEW`, and fresh `consentDigests` clears the hold.
 *
 * Refuses any non-local or non-disposable database and FAILS - never skips -
 * without RELAYHALL_TEST_DB_URL (`npm run test:content-consent-feedback`).
 */
import crypto from 'crypto';
import { execFile } from 'child_process';
import http from 'http';
import path from 'path';
import { promisify } from 'util';
import { requireLiveDatabase } from './support/liveSuiteDatabase';

const execFileAsync = promisify(execFile);

const url = process.env.RELAYHALL_TEST_DB_URL;
if (!requireLiveDatabase('contentConsentFeedbackAndVisibilityLive', url, process.env)) {
  throw new Error('RELAYHALL_TEST_DB_URL is required for CC-5 live suite; it never skips');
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
  JWT_SECRET: process.env.JWT_SECRET || 'cc5-content-consent-feedback-jwt-0123456789',
  RELAYHALL_DEPLOYMENT_ID: process.env.RELAYHALL_DEPLOYMENT_ID || crypto.randomUUID(),
  TASK_STREAM_REDACTION_HMAC_KEY:
    process.env.TASK_STREAM_REDACTION_HMAC_KEY || 'cc5-stream-redaction-hmac-test-key-0123456789abcdef',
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
const { warrantService } = require('../services/WarrantService');
const { reviewDigest } = require('../utils/nativeReview');
const {
  taskContentConsentService,
  CONTENT_HOLD_GENERIC_MESSAGE,
  EDIT_MAY_HOLD_WARNING,
} = require('../services/TaskContentConsentService');
/* eslint-enable @typescript-eslint/no-var-requires */

jest.setTimeout(180_000);

const tag = (): string => crypto.randomBytes(5).toString('hex');
const CLI_PATH = path.resolve(__dirname, '../../../cli/relayhall');

interface Caller {
  id: string;
  handle: string;
  headers: Record<string, string>;
  fullKey?: string;
}

let server: http.Server;
let origin: string;

async function rest(
  who: Caller | Record<string, string>,
  method: string,
  routePath: string,
  body?: unknown,
): Promise<{ status: number; body: any; text: string }> {
  const baseHeaders: Record<string, string> =
    'id' in who && typeof (who as Caller).headers === 'object'
      ? (who as Caller).headers
      : (who as Record<string, string>);
  const headers: Record<string, string> = { ...baseHeaders };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(`${origin}${routePath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  let parsedBody: any = null;
  try {
    parsedBody = text ? JSON.parse(text) : null;
  } catch {
    parsedBody = text;
  }
  return { status: response.status, body: parsedBody, text };
}

async function mcp(
  who: Caller,
  toolName: string,
  args: Record<string, unknown>,
): Promise<{ status: number; body: any; text: string; parsedContent: any }> {
  const response = await fetch(`${origin}${MCP_ROUTE_PATH}`, {
    method: 'POST',
    headers: {
      ...who.headers,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: toolName, arguments: args },
    }),
  });
  const text = await response.text();
  let rpc: any = null;
  try {
    const line = text.split('\n').find((l) => l.startsWith('data: '));
    rpc = line ? JSON.parse(line.slice(6)) : JSON.parse(text);
  } catch {
    rpc = null;
  }
  let parsedContent: any = null;
  const txt = (rpc?.result?.content ?? []).map((c: any) => String(c.text ?? '')).join('\n');
  if (txt) {
    try {
      parsedContent = JSON.parse(txt);
    } catch {
      parsedContent = txt;
    }
  }
  return { status: response.status, body: rpc, text: txt || text, parsedContent };
}

async function cliExec(who: Caller, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const fullKey = who.fullKey;
  if (!fullKey) throw new Error('cliExec requires bearer fullKey');
  try {
    const out = await execFileAsync('python3', [CLI_PATH, '--api', origin, '--token', fullKey, ...args], {
      env: { ...process.env, RELAYHALL_API_URL: origin, RELAYHALL_TOKEN: fullKey },
      timeout: 20_000,
    });
    return { code: 0, stdout: out.stdout, stderr: out.stderr };
  } catch (err: any) {
    return {
      code: typeof err?.code === 'number' ? err.code : 1,
      stdout: String(err?.stdout ?? ''),
      stderr: String(err?.stderr ?? ''),
    };
  }
}

async function makeHuman(
  label: string,
  role: 'user' | 'operator' | 'admin' = 'user',
): Promise<Caller> {
  const handle = `cc5-${label}-${tag()}`;
  const res = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role)
     VALUES ('human', $1, $1, 'active', $2) RETURNING id`,
    [handle, role],
  );
  const id = String(res.rows[0].id);
  const minted = await loginSessionService.mint({ principalId: id });
  return {
    id,
    handle,
    headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` },
  };
}

async function makeOperatorCaller(label: string): Promise<Caller> {
  return makeHuman(`op-${label}`, 'operator');
}

async function grantTask(granteeId: string, taskId: string, grantedBy: string, verb: 'read' | 'write' | 'admin'): Promise<void> {
  await pool.query(
    `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
     VALUES ('principal', $1::uuid, 'task', $2::uuid, $3, $4::uuid)
     ON CONFLICT DO NOTHING`,
    [granteeId, taskId, verb, grantedBy],
  );
}

async function grantProject(granteeId: string, projectId: string, grantedBy: string, verb: 'read' | 'write' | 'admin'): Promise<void> {
  await pool.query(
    `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
     VALUES ('principal', $1::uuid, 'project', $2::uuid, $3, $4::uuid)
     ON CONFLICT DO NOTHING`,
    [granteeId, projectId, verb, grantedBy],
  );
}

async function makeConnector(
  label: string,
  ownerId: string,
  selectability: 'personal' | 'on_approval' = 'on_approval',
  taskLifecycleRole: 'user' | 'agent' | 'reviewer' = 'user',
): Promise<{ serviceId: string; serviceName: string; servicePrincipalId: string; bearer: Caller }> {
  const slugBase = label.toLowerCase().replace(/[^a-z0-9-]+/g, '-');
  const handle = `cc5-conn-${slugBase}-${tag()}`;
  const serviceName = `CC5 Service ${label} ${tag()}`;
  const pRes = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', $4, $2, 'cc5 connector', $3::jsonb)
     RETURNING id`,
    [handle, ownerId, JSON.stringify({ scopes: 'parent', objects: 'parent' }), taskLifecycleRole],
  );
  const servicePrincipalId = String(pRes.rows[0].id);
  const descriptor = { schemaVersion: 1, units: [{ ref: 'default', options: [] }] };
  const sRes = await pool.query(
    `INSERT INTO services (slug, name, kind, status, principal_id, current_descriptor_version, selectability, telemetry_tier)
     VALUES ($1, $2, 'connector', 'published', $3, 1, $4, 'none')
     RETURNING id`,
    [`cc5-svc-${slugBase}-${tag()}`, serviceName, servicePrincipalId, selectability],
  );
  const serviceId = String(sRes.rows[0].id);
  await pool.query(
    `INSERT INTO service_descriptor_versions (service_id, version, descriptor, content_hash)
     VALUES ($1, 1, $2::jsonb, $3)`,
    [serviceId, JSON.stringify(descriptor), reviewDigest(descriptor)],
  );
  const cred = await principalService.issueCredential({
    principalId: servicePrincipalId,
    label: `cc5-conn-cred-${label}`,
    scopes: ['tasks:read', 'tasks:write', 'tasks:claim', 'tasks:shepherd', 'tasks:verify', 'projects:read', 'projects:write', 'services:read', 'services:invoke'],
    transport: 'any',
  });
  return {
    serviceId,
    serviceName,
    servicePrincipalId,
    bearer: { id: servicePrincipalId, handle, fullKey: cred.fullKey, headers: { Authorization: `Bearer ${cred.fullKey}` } },
  };
}

async function mintVerifierAgent(
  verConn: { servicePrincipalId: string; bearer: Caller },
  boundTaskId: string,
): Promise<Caller> {
  const scopes = ['tasks:read', 'tasks:verify', 'projects:read', 'services:read'];
  const adminCreator = await makeHuman('warrant-admin', 'admin');
  const warrant = await warrantService.create(
    {
      name: `cc5-ver-warrant-${tag()}`,
      holderPrincipalId: verConn.servicePrincipalId,
      anchors: [{ anchorType: 'task', anchorId: boundTaskId }],
      ceilingRules: [
        { resourceType: 'task', selectorForm: 'exact', selectorIds: [boundTaskId], verbs: ['read', 'write'] },
      ],
      ceilingScopes: scopes,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    },
    { principalId: adminCreator.id, isRoot: true, stepUp: { tokenId: 'cc5-fixture', method: 'password' } },
    { principalId: adminCreator.id, handle: adminCreator.handle, authMethod: 'system' },
  );
  const mintRes = await rest(
    { ...verConn.bearer.headers, 'Idempotency-Key': crypto.randomUUID() },
    'POST',
    '/delegation/agent-mints',
    {
      targetTaskId: boundTaskId,
      via: 'warrant',
      warrantId: warrant.id,
      role: 'verifier',
      requestedScopes: ['tasks:read', 'tasks:verify'],
      requestedRules: [],
    },
  );
  if (mintRes.status !== 201) {
    throw new Error(`mintVerifierAgent failed ${mintRes.status}: ${mintRes.text}`);
  }
  const id = String(mintRes.body.pack.principalId);
  const secretOnce = String(mintRes.body.pack.secretOnce);
  return {
    id,
    handle: String(mintRes.body.pack.handle ?? id),
    fullKey: secretOnce,
    headers: { Authorization: `Bearer ${secretOnce}` },
  };
}

async function createProject(ownerId: string, name: string): Promise<{ id: string; name: string }> {
  const projName = `${name}-${tag()}`;
  const res = await pool.query(
    `INSERT INTO projects (name, owner_principal_id, visibility) VALUES ($1, $2::uuid, 'shared') RETURNING id`,
    [projName, ownerId],
  );
  const id = String(res.rows[0].id);
  await grantProject(ownerId, id, ownerId, 'admin');
  return { id, name: projName };
}

async function setEnforced(value: boolean): Promise<void> {
  await pool.query(
    `UPDATE connector_selectability_settings
        SET connector_selectability_enforced = $1, updated_at = NOW()
      WHERE id = TRUE`,
    [value],
  );
}

async function confirmAllForRole(actor: Caller, taskId: string, role: 'implementer' | 'shepherd' | 'verifier'): Promise<void> {
  const snap = await taskContentConsentService.readSealedTaskSnapshot(pool, taskId);
  expect(snap).not.toBeNull();
  const res = await rest(actor, 'POST', `/tasks/${taskId}/content-confirm`, {
    role,
    consentDigests: snap!.fingerprints,
  });
  expect(res.status).toBe(200);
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
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as any).port;
  origin = `http://127.0.0.1:${port}`;
  await setEnforced(true);
});

afterEach(async () => {
  await setEnforced(true);
});

afterAll(async () => {
  try {
    await setEnforced(false).catch(() => undefined);
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  } finally {
    await pool.end();
  }
});

describe('CC-5 Notes, Verifier feedback, contentHold visibility & non-disclosing warnings', () => {
  test('CC-5 notes hold via POST /notes and plain Verifier notes, while atomic Verifier return-with-feedback advances only confirmed notes and rejects stranger notes & other fields', async () => {
    const owner = await makeHuman('notes-owner');
    const verifier = await makeHuman('notes-verifier');
    const outsider = await makeHuman('notes-outsider');
    const proj = await createProject(owner.id, 'CC5NotesProj');
    await pool.query(`UPDATE projects SET default_verifier_principal_id = $2::uuid WHERE id = $1::uuid`, [proj.id, verifier.id]);
    await grantProject(verifier.id, proj.id, owner.id, 'write');
    await grantProject(outsider.id, proj.id, owner.id, 'write');

    const implConn = await makeConnector('notes-impl', owner.id, 'on_approval', 'user');
    const verConn = await makeConnector('notes-ver', verifier.id, 'personal', 'reviewer');
    await pool.query(
      `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
       VALUES ('principal', $1::uuid, 'service', $2::uuid, 'invoke', $3::uuid)
       ON CONFLICT DO NOTHING`,
      [owner.id, implConn.serviceId, owner.id],
    );

    const created = await rest(owner, 'POST', '/tasks', {
      title: 'CC-5 Verifier Feedback Task',
      description: 'Verify notes channel',
      notes: 'Initial agreed notes',
      project: proj.name,
      subtasks: [{ text: 'Check notes' }],
      executionProfile: { serviceId: implConn.serviceId, descriptorVersion: 1 },
      verifierPrincipalId: verifier.id,
    });
    if (created.status !== 201) throw new Error(`created failed ${created.status}: ${created.text}`);
    const taskId = created.body.task.id as string;
    // Card 1f225c9f charges each Verifier return with feedback against max_retries;
    // this CC-5 fixture runs 4 sequential return/reject checks on one Task.
    await pool.query(`UPDATE tasks SET max_retries = 5 WHERE id = $1::uuid`, [taskId]);
    await grantTask(implConn.servicePrincipalId, taskId, owner.id, 'write');
    await grantTask(verifier.id, taskId, owner.id, 'write');
    await grantTask(verConn.servicePrincipalId, taskId, owner.id, 'write');
    await grantTask(outsider.id, taskId, owner.id, 'write');
    await confirmAllForRole(owner, taskId, 'implementer');

    // 1. Standalone POST /tasks/:id/notes by outsider holds the Task AND emits warning
    const outsiderPostNote = await rest(outsider, 'POST', `/tasks/${taskId}/notes`, {
      text: 'Outsider note appended',
    });
    expect(outsiderPostNote.status).toBe(200);
    expect(outsiderPostNote.body.warnings).toEqual([EDIT_MAY_HOLD_WARNING]);

    const holdAfterOutsiderNote = await rest(owner, 'GET', `/tasks/${taskId}`);
    expect(holdAfterOutsiderNote.body.task.contentHold.held).toBe(true);
    expect(holdAfterOutsiderNote.body.task.contentHold.roles[0].differingFields).toEqual(['notes']);

    // 2. Standalone POST /tasks/:id/notes by Verifier STILL HOLDS (only return-with-feedback is exempt)
    await confirmAllForRole(owner, taskId, 'implementer');
    const verifierStandaloneNote = await rest(verifier, 'POST', `/tasks/${taskId}/notes`, {
      text: 'Plain verifier note without move',
    });
    expect(verifierStandaloneNote.status).toBe(200);
    expect(verifierStandaloneNote.body.warnings).toEqual([EDIT_MAY_HOLD_WARNING]);
    const holdAfterPlainVerifier = await rest(owner, 'GET', `/tasks/${taskId}`);
    expect(holdAfterPlainVerifier.body.task.contentHold.held).toBe(true);
    expect(holdAfterPlainVerifier.body.task.contentHold.roles[0].differingFields).toEqual(['notes']);

    // Re-confirm, arm & move Task through implementer claim -> review
    await confirmAllForRole(owner, taskId, 'implementer');
    await rest(owner, 'PATCH', `/tasks/${taskId}`, { autoStart: true });
    const claimRes = await rest(implConn.bearer, 'POST', `/tasks/${taskId}/claim`, {});
    expect(claimRes.status).toBe(200);
    const toReview = await rest(implConn.bearer, 'PATCH', `/tasks/${taskId}`, { status: 'review' });
    expect(toReview.status).toBe(200);

    // 3. Atomic Verifier return-with-feedback via REST PATCH { status: 'todo', feedback }
    const verReturnRest = await rest(verifier, 'PATCH', `/tasks/${taskId}`, {
      status: 'todo',
      feedback: 'Fix missing unit check before re-review',
    });
    if (verReturnRest.status !== 200) {
      throw new Error(`verReturnRest failed ${verReturnRest.status}: ${verReturnRest.text}`);
    }
    expect(verReturnRest.body.task.status).toBe('todo');
    expect(verReturnRest.body.task.notes).toContain(verifier.handle);
    expect(verReturnRest.body.task.notes).toContain('Fix missing unit check before re-review');
    expect(verReturnRest.body.warnings).toBeUndefined();

    // Implementer hold remains FALSE (consented_fields.notes advanced!) and claim succeeds cleanly
    const ownerAfterReturn = await rest(owner, 'GET', `/tasks/${taskId}`);
    expect(ownerAfterReturn.body.task.contentHold.held).toBe(false);
    const auditNotes = await pool.query(
      `SELECT action FROM audit_events WHERE resource_id = $1 AND action = 'task.verifier_feedback'`,
      [taskId],
    );
    expect(auditNotes.rows.length).toBe(1);

    // 4. Plain PATCH { notes } by Verifier WITHOUT review -> todo|in-progress STILL HOLDS
    const verifierPlainPatch = await rest(verifier, 'PATCH', `/tasks/${taskId}`, {
      notes: 'Manual verifier edit while in todo',
    });
    expect(verifierPlainPatch.status).toBe(200);
    const holdAfterTodoVerifierPatch = await rest(owner, 'GET', `/tasks/${taskId}`);
    expect(holdAfterTodoVerifierPatch.body.task.contentHold.held).toBe(true);
    expect(holdAfterTodoVerifierPatch.body.task.contentHold.roles[0].differingFields).toEqual(['notes']);
    await confirmAllForRole(owner, taskId, 'implementer');

    // 4b. Even sending `feedback` outside review -> todo|in-progress STILL HOLDS
    const verifierFeedbackOutsideReview = await rest(verifier, 'PATCH', `/tasks/${taskId}`, {
      status: 'stuck',
      feedback: 'Non-return feedback while task is still in todo',
    });
    expect(verifierFeedbackOutsideReview.status).toBe(200);
    const holdAfterNonReturnFeedback = await rest(owner, 'GET', `/tasks/${taskId}`);
    expect(holdAfterNonReturnFeedback.body.task.contentHold.held).toBe(true);
    expect(holdAfterNonReturnFeedback.body.task.contentHold.roles[0].differingFields).toEqual(['notes']);
    await rest(owner, 'PATCH', `/tasks/${taskId}`, { status: 'todo' });
    await confirmAllForRole(owner, taskId, 'implementer');

    // 5. Switch Verifier to Connector + Verifier-bound Agent, move back to review, then outsider edits `notes` AND `title` BEFORE Verifier returns with feedback via MCP & CLI
    await pool.query(`UPDATE projects SET default_verifier_principal_id = $2::uuid WHERE id = $1::uuid`, [proj.id, verConn.servicePrincipalId]);
    await grantProject(verConn.servicePrincipalId, proj.id, owner.id, 'write');
    await grantTask(verifier.id, taskId, owner.id, 'admin');
    const roleSwitch = await rest(verifier, 'PATCH', `/tasks/${taskId}/roles`, { verifierPrincipalId: verConn.servicePrincipalId });
    if (roleSwitch.status !== 200) throw new Error(`roleSwitch failed ${roleSwitch.status}: ${roleSwitch.text}`);
    await confirmAllForRole(verifier, taskId, 'verifier');
    const verAgent = await mintVerifierAgent(verConn, taskId);
    await mcp(verAgent, 'relayhall_brief_compile', { session: true });
    await rest(owner, 'PATCH', `/tasks/${taskId}`, { autoStart: true });
    const claim2 = await rest(implConn.bearer, 'POST', `/tasks/${taskId}/claim`, {});
    if (claim2.status !== 200) throw new Error(`claim2 failed ${claim2.status}: ${claim2.text}`);
    const rev2 = await rest(implConn.bearer, 'PATCH', `/tasks/${taskId}`, { status: 'review' });
    if (rev2.status !== 200) throw new Error(`rev2 failed ${rev2.status}: ${rev2.text}`);
    await rest(outsider, 'PATCH', `/tasks/${taskId}`, {
      title: 'Stranger edited title',
      notes: 'Stranger tampered notes',
    });

    // Verifier-bound Agent returns to in-progress via MCP `relayhall_task_move`
    const verReturnMcp = await mcp(verAgent, 'relayhall_task_move', {
      task: taskId,
      status: 'in-progress',
      feedback: 'Return via bound verifier agent MCP',
      idempotencyKey: crypto.randomUUID(),
    });
    expect(verReturnMcp.status).toBe(200);
    if (verReturnMcp.body?.result?.isError) {
      throw new Error(`verReturnMcp failed: ${verReturnMcp.text}`);
    }

    // Because `notes` had a stranger's UNCONFIRMED change before the feedback, BOTH `title` AND `notes` remain held!
    const holdAfterDirtyReturn = await rest(owner, 'GET', `/tasks/${taskId}`);
    expect(holdAfterDirtyReturn.body.task.contentHold.held).toBe(true);
    expect(holdAfterDirtyReturn.body.task.notes).toContain('Return via bound verifier agent MCP');
    expect(holdAfterDirtyReturn.body.task.contentHold.roles[0].differingFields).toEqual(
      expect.arrayContaining(['title', 'notes']),
    );

    // Confirm both, move back to review, test CLI `move --notes` when clean + `POST /reviewer/:id/reject` + Guidance Q9a
    await confirmAllForRole(owner, taskId, 'implementer');
    await confirmAllForRole(verifier, taskId, 'verifier');
    await rest(owner, 'PATCH', `/tasks/${taskId}`, { autoStart: true });
    const claim3 = await rest(implConn.bearer, 'POST', `/tasks/${taskId}/claim`, {});
    if (claim3.status !== 200) throw new Error(`claim3 failed ${claim3.status}: ${claim3.text}`);
    const rev3 = await rest(implConn.bearer, 'PATCH', `/tasks/${taskId}`, { status: 'review' });
    if (rev3.status !== 200) throw new Error(`rev3 failed ${rev3.status}: ${rev3.text}`);

    const verAgentCli = await cliExec(verAgent, [
      'move',
      taskId,
      'todo',
      '--notes',
      'Atomic CLI verifier feedback',
    ]);
    if (verAgentCli.code !== 0) {
      throw new Error(`verAgentCli failed (${verAgentCli.code}): stdout=${verAgentCli.stdout} stderr=${verAgentCli.stderr}`);
    }
    const afterCliReturn = await rest(owner, 'GET', `/tasks/${taskId}`);
    if (afterCliReturn.body.task.contentHold.held) {
      throw new Error(`Expected unheld after CLI return, got: ${JSON.stringify(afterCliReturn.body.task.contentHold)}`);
    }
    expect(afterCliReturn.body.task.notes).toContain('Atomic CLI verifier feedback');

    // Reviewer reject door never touches `tasks.notes`
    const notesBeforeReject = afterCliReturn.body.task.notes;
    const subId = afterCliReturn.body.task.subtasks[0].id as string;
    await rest(owner, 'PATCH', `/tasks/${taskId}`, { autoStart: true });
    const claim4 = await rest(implConn.bearer, 'POST', `/tasks/${taskId}/claim`, {});
    if (claim4.status !== 200) throw new Error(`claim4 failed ${claim4.status}: ${claim4.text}`);
    const subRev4 = await rest(implConn.bearer, 'PATCH', `/tasks/${taskId}/subtasks/by-id/${subId}/status`, { status: 'review' });
    if (subRev4.status !== 200) throw new Error(`subRev4 failed ${subRev4.status}: ${subRev4.text}`);
    const rev4 = await rest(implConn.bearer, 'PATCH', `/tasks/${taskId}`, { status: 'review' });
    if (rev4.status !== 200) throw new Error(`rev4 failed ${rev4.status}: ${rev4.text}`);
    const rejectRes = await rest(verAgent, 'POST', `/tasks/reviewer/${taskId}/reject`, {
      reason: 'Reject without touching notes',
    });
    if (rejectRes.status !== 200) throw new Error(`rejectRes failed ${rejectRes.status}: ${rejectRes.text}`);
    const afterReject = await rest(owner, 'GET', `/tasks/${taskId}`);
    expect(afterReject.body.task.notes).toBe(notesBeforeReject);
    expect(afterReject.body.task.contentHold.held).toBe(false);

    // Guidance (Q9a) from an independent Shepherd stays unheld
    await rest(owner, 'PATCH', `/tasks/${taskId}/roles`, { shepherdPrincipalId: outsider.id });
    const guideRes = await rest(outsider, 'POST', `/tasks/${taskId}/guide`, {
      content: 'Check logs carefully',
    });
    if (![200, 201].includes(guideRes.status)) {
      throw new Error(`guideRes failed ${guideRes.status}: ${guideRes.text}`);
    }
    const afterGuide = await rest(owner, 'GET', `/tasks/${taskId}`);
    expect(afterGuide.body.task.contentHold.held).toBe(false);
  });

  test('CC-5 contentHold read projection is byte-identical for non-readers across distinct owners & Connectors, detailed for Connector readers, and respects enforced=false', async () => {
    const ownerA = await makeHuman('vis-ownerA');
    const ownerB = await makeHuman('vis-ownerB');
    const outsider = await makeHuman('vis-outsider');
    const editor1 = await makeHuman('vis-editor1');
    const editor2 = await makeHuman('vis-editor2');
    const admin = await makeHuman('vis-admin', 'admin');
    const operatorCaller = await makeOperatorCaller('vis-op');

    const projA = await createProject(ownerA.id, 'CC5VisProjA');
    const projB = await createProject(ownerB.id, 'CC5VisProjB');
    const connA = await makeConnector('vis-connA', ownerA.id, 'personal');
    const connB = await makeConnector('vis-connB', ownerB.id, 'on_approval');

    const tA = await rest(ownerA, 'POST', '/tasks', {
      title: 'Secret Owner A Task',
      description: 'Desc A',
      project: projA.name,
      executionProfile: { serviceId: connA.serviceId, descriptorVersion: 1 },
    });
    const tB = await rest(ownerB, 'POST', '/tasks', {
      title: 'Secret Owner B Task',
      description: 'Desc B',
      notes: 'Notes B',
      project: projB.name,
      executionProfile: { serviceId: connB.serviceId, descriptorVersion: 1 },
    });
    const taskA = tA.body.task.id as string;
    const taskB = tB.body.task.id as string;

    await grantTask(outsider.id, taskA, ownerA.id, 'read');
    await grantTask(outsider.id, taskB, ownerB.id, 'read');
    await grantTask(editor1.id, taskA, ownerA.id, 'write');
    await grantTask(editor2.id, taskB, ownerB.id, 'write');
    await confirmAllForRole(ownerA, taskA, 'implementer');
    await confirmAllForRole(ownerB, taskB, 'implementer');

    // Hold Task A on title, Task B on notes + description
    await rest(editor1, 'PATCH', `/tasks/${taskA}`, { title: 'Changed Title A' });
    await rest(editor2, 'PATCH', `/tasks/${taskB}`, { description: 'Changed Desc B', notes: 'Changed Notes B' });

    // Non-reader sees IDENTICAL byte-for-byte contentHold across A and B across REST, MCP, and CLI
    const outReadA = await rest(outsider, 'GET', `/tasks/${taskA}`);
    const outReadB = await rest(outsider, 'GET', `/tasks/${taskB}`);
    expect(outReadA.status).toBe(200);
    expect(outReadB.status).toBe(200);
    expect(outReadA.body.task.contentHold).toEqual({
      held: true,
      message: CONTENT_HOLD_GENERIC_MESSAGE,
    });
    expect(JSON.stringify(outReadA.body.task.contentHold)).toBe(
      JSON.stringify(outReadB.body.task.contentHold),
    );
    const rawHoldA = JSON.stringify(outReadA.body.task.contentHold);
    for (const secret of [
      ownerA.id, ownerA.handle, connA.serviceId, connA.serviceName,
      editor1.id, editor1.handle, 'title', 'implementer',
    ]) {
      expect(rawHoldA).not.toContain(secret);
    }

    const outConn = await makeConnector('vis-out-cli', outsider.id, 'personal');
    await grantTask(outConn.servicePrincipalId, taskA, ownerA.id, 'read');
    const outMcpA = await mcp(outConn.bearer, 'relayhall_task_get', { task: taskA, response_format: 'detailed' });
    if (!outMcpA.parsedContent?.task?.contentHold) {
      throw new Error(`Unexpected MCP detailed response: ${outMcpA.text}`);
    }
    expect(outMcpA.parsedContent.task.contentHold).toEqual({
      held: true,
      message: CONTENT_HOLD_GENERIC_MESSAGE,
    });
    const outMcpConciseA = await mcp(outConn.bearer, 'relayhall_task_get', { task: taskA });
    expect(outMcpConciseA.text).toContain(CONTENT_HOLD_GENERIC_MESSAGE);
    expect(outMcpConciseA.text).not.toContain(connA.serviceName);
    expect(outMcpConciseA.text).not.toContain(editor1.handle);
    const outCliA = await cliExec(outConn.bearer, ['get', taskA]);
    expect(outCliA.code).toBe(0);
    expect(outCliA.stdout).toContain(CONTENT_HOLD_GENERIC_MESSAGE);
    expect(outCliA.stdout).not.toContain(connA.serviceName);
    expect(outCliA.stdout).not.toContain(editor1.handle);

    // Owner, Admin, and Operator receive full hold details
    for (const reader of [ownerA, admin, operatorCaller]) {
      const readRes = await rest(reader, 'GET', `/tasks/${taskA}`);
      expect(readRes.body.task.contentHold.held).toBe(true);
      expect(readRes.body.task.contentHold.enforced).toBe(true);
      expect(readRes.body.task.contentHold.roles).toHaveLength(1);
      expect(readRes.body.task.contentHold.roles[0]).toMatchObject({
        role: 'implementer',
        serviceId: connA.serviceId,
        serviceName: connA.serviceName,
        ownerPrincipalId: ownerA.id,
        differingFields: ['title'],
      });
      expect(readRes.body.task.contentHold.roles[0].since).toBeTruthy();
      expect(readRes.body.task.contentHold.roles[0].changes).toEqual([
        expect.objectContaining({
          field: 'title',
          changedByPrincipalId: editor1.id,
          changedByHandle: editor1.handle,
        }),
      ]);
    }

    const ownerCliA = await cliExec(connA.bearer, ['get', taskA]);
    expect(ownerCliA.code).toBe(0);
    expect(ownerCliA.stdout).toContain(connA.serviceName);
    expect(ownerCliA.stdout).toContain(editor1.handle);
    expect(ownerCliA.stdout).toContain('title');

    // When enforced = false: non-reader sees held: false (no details); owner sees wouldHold: true, enforced: false
    await setEnforced(false);
    const outOff = await rest(outsider, 'GET', `/tasks/${taskA}`);
    expect(outOff.body.task.contentHold).toEqual({ held: false });
    const ownerOff = await rest(ownerA, 'GET', `/tasks/${taskA}`);
    expect(ownerOff.body.task.contentHold.held).toBe(false);
    expect(ownerOff.body.task.contentHold.wouldHold).toBe(true);
    expect(ownerOff.body.task.contentHold.enforced).toBe(false);
    expect(ownerOff.body.task.contentHold.roles).toHaveLength(1);
  });

  test('CC-5 outside-run edits emit generic warnings[] across REST, batch, MCP & CLI, suppressed for owner chain and enforced=false', async () => {
    const owner = await makeHuman('warn-owner');
    const outsider = await makeHuman('warn-outsider');
    const proj = await createProject(owner.id, 'CC5WarnProj');
    await grantProject(outsider.id, proj.id, owner.id, 'write');
    const conn = await makeConnector('warn-conn', owner.id, 'on_approval');

    const t1 = await rest(owner, 'POST', '/tasks', {
      title: 'Warn Task 1',
      project: proj.name,
      subtasks: [{ text: 'First subtask' }],
      executionProfile: { serviceId: conn.serviceId, descriptorVersion: 1 },
    });
    if (t1.status !== 201) throw new Error(`t1 failed ${t1.status}: ${t1.text}`);
    const t2 = await rest(owner, 'POST', '/tasks', {
      title: 'Warn Task 2 (unprotected)',
      project: proj.name,
    });
    if (t2.status !== 201) throw new Error(`t2 failed ${t2.status}: ${t2.text}`);
    const taskId = t1.body.task.id as string;
    const unprotectedId = t2.body.task.id as string;
    const firstSubtaskId = t1.body.task.subtasks[0].id as string;
    await grantTask(outsider.id, taskId, owner.id, 'write');
    await grantTask(outsider.id, unprotectedId, owner.id, 'write');
    await confirmAllForRole(owner, taskId, 'implementer');

    // REST PATCH, POST /notes, POST /subtasks, PATCH subtask text, POST reorder
    const pRes = await rest(outsider, 'PATCH', `/tasks/${taskId}`, { description: 'Outside run desc' });
    expect(pRes.status).toBe(200);
    expect(pRes.body.warnings).toEqual([EDIT_MAY_HOLD_WARNING]);

    const nRes = await rest(outsider, 'POST', `/tasks/${taskId}/notes`, { text: 'Outside note' });
    expect(nRes.status).toBe(200);
    expect(nRes.body.warnings).toEqual([EDIT_MAY_HOLD_WARNING]);

    const addSub = await rest(outsider, 'POST', `/tasks/${taskId}/subtasks`, { text: 'Second subtask' });
    expect(addSub.status).toBe(201);
    expect(addSub.body.warnings).toEqual([EDIT_MAY_HOLD_WARNING]);
    const secondSubId = addSub.body.subtaskId as string;

    const renameSub = await rest(outsider, 'PATCH', `/tasks/${taskId}/subtasks/by-id/${secondSubId}/text`, {
      text: 'Second subtask edited',
    });
    expect(renameSub.status).toBe(200);
    expect(renameSub.body.warnings).toEqual([EDIT_MAY_HOLD_WARNING]);

    const reorderSub = await rest(outsider, 'POST', `/tasks/${taskId}/subtasks/reorder`, {
      order: [secondSubId, firstSubtaskId],
    });
    expect(reorderSub.status).toBe(200);
    expect(reorderSub.body.warnings).toEqual([EDIT_MAY_HOLD_WARNING]);

    // Batch PATCH emits warnings only on protected Task with sealed edit, not on priority-only or unprotected Task
    const batchSealedRes = await rest(outsider, 'PATCH', '/tasks/batch', {
      ids: [taskId, unprotectedId],
      updates: { notes: 'Batch edited notes' },
    });
    expect(batchSealedRes.status).toBe(200);
    expect(batchSealedRes.body.results[0].warnings).toEqual([EDIT_MAY_HOLD_WARNING]);
    expect(batchSealedRes.body.results[1].warnings).toBeUndefined();

    const batchPriorityRes = await rest(outsider, 'PATCH', '/tasks/batch', {
      ids: [taskId],
      updates: { priority: 'high' },
    });
    expect(batchPriorityRes.status).toBe(200);
    expect(batchPriorityRes.body.results[0].warnings).toBeUndefined();

    const outConnWarn = await makeConnector('warn-out-cli', outsider.id, 'personal');
    await grantTask(outConnWarn.servicePrincipalId, taskId, owner.id, 'write');
    await mcp(outConnWarn.bearer, 'relayhall_brief_compile', { session: true });

    // MCP subtask & update warnings
    const mcpSubAdd = await mcp(outConnWarn.bearer, 'relayhall_subtask_create', {
      idempotencyKey: crypto.randomUUID(),
      task: taskId,
      text: 'Third subtask via MCP',
    });
    expect(mcpSubAdd.status).toBe(200);
    if (!mcpSubAdd.parsedContent?.warnings) {
      throw new Error(`mcpSubAdd unexpected: ${mcpSubAdd.text}`);
    }
    expect(mcpSubAdd.parsedContent.warnings).toEqual([EDIT_MAY_HOLD_WARNING]);

    // CLI stderr warnings
    const cliUpd = await cliExec(outConnWarn.bearer, ['update', taskId, '--title', 'CLI edited title']);
    expect(cliUpd.code).toBe(0);
    expect(cliUpd.stderr).toContain(EDIT_MAY_HOLD_WARNING.message);

    // After confirming, owner chain edit on clean field auto-confirms -> ZERO warnings
    await confirmAllForRole(owner, taskId, 'implementer');
    const ownerUpd = await rest(owner, 'PATCH', `/tasks/${taskId}`, { title: 'Owner confirms own title' });
    expect(ownerUpd.status).toBe(200);
    expect(ownerUpd.body.warnings).toBeUndefined();

    // enforced = false -> outsider edit emits ZERO warnings
    await setEnforced(false);
    const offRes = await rest(outsider, 'PATCH', `/tasks/${taskId}`, { description: 'While enforced=false' });
    expect(offRes.status).toBe(200);
    expect(offRes.body.warnings).toBeUndefined();
  });

  test('CC-5 content-consent diff shows kept vs current, attribution & since, supports discard, 409 CONTENT_CHANGED_SINCE_VIEW, and confirm', async () => {
    const owner = await makeHuman('diff-owner');
    const outsider = await makeHuman('diff-outsider');
    const proj = await createProject(owner.id, 'CC5DiffProj');
    await grantProject(outsider.id, proj.id, owner.id, 'write');
    const conn = await makeConnector('diff-conn', owner.id, 'personal');

    const created = await rest(owner, 'POST', '/tasks', {
      title: 'Agreed Title',
      notes: 'Agreed kept secret text',
      project: proj.name,
      executionProfile: { serviceId: conn.serviceId, descriptorVersion: 1 },
    });
    if (created.status !== 201) throw new Error(`diff created failed ${created.status}: ${created.text}`);
    const taskId = created.body.task.id as string;
    // Card 1f225c9f charges each Verifier return with feedback against max_retries;
    // this CC-5 fixture runs 4 sequential return/reject checks on one Task.
    await pool.query(`UPDATE tasks SET max_retries = 5 WHERE id = $1::uuid`, [taskId]);
    await grantTask(outsider.id, taskId, owner.id, 'write');
    await confirmAllForRole(owner, taskId, 'implementer');

    await rest(outsider, 'PATCH', `/tasks/${taskId}`, {
      title: 'New outsider title',
      notes: 'New outsider notes',
    });

    const diffRes = await rest(owner, 'GET', `/tasks/${taskId}/content-consent`);
    expect(diffRes.status).toBe(200);
    expect(diffRes.body.enforced).toBe(true);
    const rec = diffRes.body.records[0];
    expect(rec.differingFields).toEqual(expect.arrayContaining(['title', 'notes']));
    expect(rec.fields.title.consentedValue).toBe('Agreed Title');
    expect(rec.fields.title.currentValue).toBe('New outsider title');
    expect(rec.fields.title.changedByHandle).toBe(outsider.handle);
    expect(rec.fields.title.since).toBeTruthy();

    // CLI task content-diff renders both kept and current
    const cliDiff = await cliExec(conn.bearer, ['task', 'content-diff', taskId]);
    expect(cliDiff.code).toBe(0);
    expect(cliDiff.stdout).toContain('Agreed Title');
    expect(cliDiff.stdout).toContain('New outsider title');
    expect(cliDiff.stdout).toContain(outsider.handle);

    // Discard old kept text on notes without confirming
    const discardRes = await rest(owner, 'POST', `/tasks/${taskId}/content-consent/discard`, {
      role: 'implementer',
      field: 'notes',
    });
    expect(discardRes.status).toBe(200);
    const afterDiscardDiff = await rest(owner, 'GET', `/tasks/${taskId}/content-consent`);
    expect(afterDiscardDiff.body.records[0].fields.notes.keptTextCleared).toBe(true);
    expect(afterDiscardDiff.body.records[0].fields.notes.consentedValue).toBeNull();
    expect(afterDiscardDiff.body.records[0].fields.notes.differs).toBe(true);

    // Stale digest fails with 409 CONTENT_CHANGED_SINCE_VIEW
    const staleRes = await rest(owner, 'POST', `/tasks/${taskId}/content-confirm`, {
      role: 'implementer',
      consentDigests: {
        title: '0'.repeat(64),
        notes: afterDiscardDiff.body.records[0].fields.notes.currentSha256,
      },
    });
    expect(staleRes.status).toBe(409);
    expect(staleRes.body.code).toBe('CONTENT_CHANGED_SINCE_VIEW');

    // Fresh digests confirm cleanly and clear hold
    const freshRes = await rest(owner, 'POST', `/tasks/${taskId}/content-confirm`, {
      role: 'implementer',
      consentDigests: {
        title: afterDiscardDiff.body.records[0].fields.title.currentSha256,
        notes: afterDiscardDiff.body.records[0].fields.notes.currentSha256,
      },
    });
    expect(freshRes.status).toBe(200);
    const finalRead = await rest(owner, 'GET', `/tasks/${taskId}`);
    expect(finalRead.body.task.contentHold.held).toBe(false);
  });
});
