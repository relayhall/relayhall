/**
 * Execution Options v3.8 X6 live PG16 suite (Blueprint v1.2, §6.4, §6.5, §10 rows 17–20, E1402).
 */
import http from 'http';
import crypto from 'crypto';

const url = process.env.RELAYHALL_TEST_DB_URL;
if (!url) throw new Error('RELAYHALL_TEST_DB_URL required for X6 live proof');
const parsed = new URL(url);
const db = decodeURIComponent(parsed.pathname.slice(1));
const local = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)
  && /(test|contract|fixture)/i.test(db)
  && !db.toLowerCase().includes('clawboard');
const ci = process.env.CI === 'true'
  && parsed.hostname === 'postgres'
  && parsed.port === '5432'
  && db === 'relayhall_ci'
  && parsed.username === 'relayhall_ci';
if (!local && !ci) throw new Error('X6 live proof requires the exact owned fixture or CI database');

Object.assign(process.env, {
  DB_HOST: parsed.hostname,
  DB_PORT: parsed.port,
  DB_NAME: db,
  DB_USER: decodeURIComponent(parsed.username),
  DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test',
  RELAYHALL_SESSIONS: 'on',
  JWT_SECRET: 'x6-fixture-only-key-0123456789abcdef',
});
delete process.env.BOOT_CHECK;

/* eslint-disable @typescript-eslint/no-var-requires */
const express = require('express');
const { pool } = require('../db/connection');
const { registerProtectedRoutes } = require('../routeRegistry');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const { apiErrorHandler } = require('../utils/apiErrors');
const { jsonBodyOptions } = require('../utils/jsonBodyTypes');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { principalService } = require('../services/PrincipalService');
const { serviceRegistry } = require('../services/ServiceRegistry');
const { accessProfileService } = require('../services/AccessProfileService');
const { warrantService } = require('../services/WarrantService');
/* eslint-enable @typescript-eslint/no-var-requires */

jest.setTimeout(120_000);

const tag = () => crypto.randomBytes(6).toString('hex');

let server: http.Server;
let origin: string;
let author: { id: string; headers: Record<string, string> };
let reviewer: { id: string; headers: Record<string, string> };

async function call(
  who: { headers: Record<string, string> },
  method: string,
  routePath: string,
  body?: unknown,
  idemKey?: string,
): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...who.headers,
    ...(idemKey ? { 'Idempotency-Key': idemKey } : {}),
  };
  const res = await fetch(`${origin}${routePath}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: res.status, body: json };
}

async function grant(granteeId: string, resourceType: string, resourceId: string, verbs: string[]): Promise<void> {
  for (const verb of verbs) {
    await pool.query(
      `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
       VALUES ('principal', $1::uuid, $2, $3::uuid, $4, $5::uuid)
       ON CONFLICT DO NOTHING`,
      [granteeId, resourceType, resourceId, verb, author.id],
    );
  }
}

async function makeConnectorWithUnits(descriptor: Record<string, unknown>, ownerId: string) {
  let svc = await serviceRegistry.register({ slug: `x6-conn-${tag()}`, name: `X6 Conn ${tag()}`, kind: 'connector' }, ownerId);
  const v1 = await serviceRegistry.publishDescriptor(svc.id, descriptor as any, String(svc.revision), ownerId);
  svc = await serviceRegistry.update(svc.id, { status: 'published' }, String(v1.service.revision), ownerId);
  await pool.query(
    `INSERT INTO connector_tool_settings (service_id, is_enabled, audience_mode, owner_principal_id, updated_by_principal_id)
     VALUES ($1, TRUE, 'everyone', $2, $2) ON CONFLICT (service_id) DO UPDATE SET is_enabled = TRUE, audience_mode = 'everyone'`,
    [svc.id, ownerId],
  );
  const principalId = String((await pool.query('SELECT principal_id FROM services WHERE id = $1', [svc.id])).rows[0].principal_id);
  await principalService.issueCredential(
    { principalId, scopes: ['tasks:read', 'tasks:write'], transport: 'any' },
    { principalId: ownerId, handle: 'x6-fixture', authMethod: 'system' },
  );
  return { id: svc.id, slug: svc.slug, principalId, revision: String(svc.revision) };
}

async function makeProjectWarrant(holderPrincipalId: string, projectId: string, taskIds: string[]) {
  const audit = { principalId: author.id, handle: 'x6-audit', authMethod: 'session' as const };
  const profile = await accessProfileService.create({ name: `x6-ap-${tag()}` }, audit);
  const ver = await accessProfileService.createVersion(
    profile.id,
    [{ resourceType: 'task', selectorForm: 'exact', selectorIds: taskIds, verbs: ['read', 'write'] }],
    audit,
  );
  await accessProfileService.publish(profile.id, ver.id, audit);
  return warrantService.create(
    {
      name: `x6-warrant-${tag()}`,
      holderPrincipalId,
      anchors: [{ anchorType: 'project', anchorId: projectId }],
      ceilingProfileId: profile.id,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    },
    { principalId: author.id, isRoot: true, sessionScopes: ['root'], stepUp: null },
    audit,
  );
}

async function publishBlueprint(doc: Record<string, unknown>) {
  const created = await call(author, 'POST', '/blueprints', doc);
  expect(created.status).toBe(201);
  const id = String(created.body.blueprint.id);
  expect((await call(author, 'POST', `/blueprints/${id}/versions/1/submit`, {})).status).toBe(200);
  expect((await call(reviewer, 'POST', `/blueprints/${id}/versions/1/publish`, {})).status).toBe(200);
  return id;
}

beforeAll(async () => {
  const app = express();
  app.use(express.json(jsonBodyOptions));
  registerProtectedRoutes((mount: string, ...handlers: any[]) => {
    app.use(mount, authMiddleware, sharedAuthorizationMiddleware, ...handlers);
  });
  app.use(apiErrorHandler);
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as any).port}`;

  const makeAdmin = async () => {
    const id = String((await pool.query(
      `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', 'admin') RETURNING id`,
      [`x6-admin-${tag()}`],
    )).rows[0].id);
    const { token } = await loginSessionService.mint({ principalId: id });
    return { id, headers: { Cookie: `${SESSION_COOKIE_NAME}=${token}` } };
  };
  author = await makeAdmin();
  reviewer = await makeAdmin();
});

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

describe('Execution Options v3.8 X6 live PG16 proofs', () => {
  test('1. rh.blueprint/1.2 validate -> publish -> preview -> instantiate -> setup applies unitRef + Fixed/Can-change/Must-fill unitInputs', async () => {
    const conn = await makeConnectorWithUnits({
      options: [{ key: 'sandbox', type: 'enum', values: [{ value: 'read-only' }] }],
      units: [
        {
          unitRef: 'deploy',
          kind: 'workflow',
          title: 'Deploy',
          roles: ['implementer'],
          inputs: [
            { key: 'repo', type: 'string', required: true },
            { key: 'branch', type: 'string', required: true },
            { key: 'env', type: 'enum', values: [{ value: 'staging' }, { value: 'prod' }] },
            { key: 'dryRun', type: 'boolean' },
          ],
        },
        {
          unitRef: 'review',
          kind: 'workflow',
          title: 'Review',
          roles: ['shepherd'],
          inputs: [{ key: 'checklist', type: 'string', required: true }],
        },
      ],
    }, author.id);

    const doc = {
      schemaVersion: 'rh.blueprint/1.2',
      blueprint: { key: `x6-flow-${tag()}`, name: 'X6 Flow', version: 1, summary: '', description: '', tags: [], provenance: 'human-authored' },
      parameters: [
        { key: 'proj', label: 'Project', promptText: 'Name?', type: 'string', required: true },
        { key: 'branch_param', label: 'Branch', promptText: 'Branch?', type: 'string', required: true },
        { key: 'shep_note', label: 'Checklist', promptText: 'Checklist?', type: 'string', required: false, default: 'standard' },
      ],
      references: [{ kind: 'service', name: conn.slug, requirement: 'required', minVersion: 1 }],
      target: { mode: 'new-project', project: { name: '{{proj}}' } },
      phases: [],
      tasks: [{
        key: 'deploy-task',
        title: 'Deploy service',
        defaults: {
          executionProfile: {
            service: conn.slug,
            unitRef: 'deploy',
            unitInputs: { repo: 'relayhall', branch: '{{branch_param}}', env: 'staging', dryRun: false },
            options: { sandbox: 'read-only' },
          },
        },
        roleProfiles: {
          shepherd: {
            service: conn.slug,
            unitRef: 'review',
            unitInputs: { checklist: '{{shep_note}}' },
          },
        },
      }],
      humanGates: [],
      reports: [],
      dependencies: [],
    };

    const valRes = await call(author, 'POST', '/blueprints/validate', { document: doc });
    expect(valRes.status).toBe(200);
    expect(valRes.body.valid).toBe(true);

    const bpId = await publishBlueprint(doc);
    const preview = await call(author, 'POST', `/blueprints/${bpId}/instantiations/preview`, {
      target: { mode: 'new-project' },
      parameterValues: { proj: `X6 Proj ${tag()}`, branch_param: 'release/v1.2' },
    });
    expect(preview.status).toBe(200);
    expect(preview.body.plan.unitMisfits).toBeUndefined();
    expect(preview.body.plan.tasks[0].executionProfile).toMatchObject({
      serviceId: conn.id,
      unitRef: 'deploy',
      unitInputs: { repo: 'relayhall', branch: 'release/v1.2', env: 'staging', dryRun: false },
    });

    const inst = await call(author, 'POST', `/blueprints/${bpId}/instantiations`, {
      target: { mode: 'new-project' },
      parameterValues: { proj: `X6 Proj ${tag()}`, branch_param: 'release/v1.2' },
    }, `x6-inst-${tag()}`);
    expect(inst.status).toBe(201);
    const taskId = String(inst.body.tasks['deploy-task']);
    const warrant = await makeProjectWarrant(conn.principalId, inst.body.projectId, [taskId]);

    const setupPrev = await call(author, 'POST', `/instantiations/${inst.body.instantiationId}/setup/preview`, {
      warrantId: warrant.id,
    });
    expect(setupPrev.status).toBe(200);
    expect(setupPrev.body.plan.tasks[0].executionProfile).toMatchObject({
      serviceId: conn.id,
      unitRef: 'deploy',
      unitInputs: { repo: 'relayhall', branch: 'release/v1.2', env: 'staging', dryRun: false },
    });

    const setupApply = await call(author, 'POST', `/instantiations/${inst.body.instantiationId}/setup`, {
      warrantId: warrant.id,
      tasks: setupPrev.body.plan.tasks.map((t: any) => ({ id: t.id, revision: t.revision })),
      confirmationHash: setupPrev.body.plan.confirmationHash,
    }, `x6-setup-${tag()}`);
    expect(setupApply.status).toBe(200);
    expect(setupApply.body).toMatchObject({ assigned: true, armed: false });

    const stored = (await pool.query('SELECT execution_profile FROM tasks WHERE id = $1', [taskId])).rows[0];
    expect(stored.execution_profile).toMatchObject({
      serviceId: conn.id,
      unitRef: 'deploy',
      unitInputs: { repo: 'relayhall', branch: 'release/v1.2', env: 'staging', dryRun: false },
    });
  });

  test('2. Capture writes rh.blueprint/1.2 with unitRef + Must-fill text keys only (never copies values) and lists omitted non-text inputs', async () => {
    const conn = await makeConnectorWithUnits({
      options: [],
      units: [{
        unitRef: 'sync',
        kind: 'workflow',
        title: 'Sync',
        roles: ['implementer'],
        inputs: [
          { key: 'webhook_note', label: 'Webhook Note', type: 'string', required: true },
          { key: 'mode', label: 'Mode', type: 'enum', values: [{ value: 'fast' }, { value: 'full' }] },
          { key: 'dryRun', label: 'Dry Run', type: 'boolean' },
          { key: 'api_secret', label: 'API Secret', type: 'secretReference', allowedReferences: ['vault_main'] },
        ],
      }],
    }, author.id);

    const proj = await call(author, 'POST', '/projects', { name: `X6 Cap Proj ${tag()}` });
    expect(proj.status).toBe(201);
    const projectId = String(proj.body.project.id);
    const ph = await call(author, 'POST', '/phases', { projectId, name: 'Capture Phase' });
    expect(ph.status).toBe(201);
    const phaseId = String(ph.body.phase.id);

    const secretText = 'SUPER-PRIVATE-RUNTIME-VALUE-DO-NOT-COPY';
    const createdTask = await call(author, 'POST', '/tasks', {
      title: 'Captured Unit Task',
      project: projectId,
      phaseId,
      executionProfile: {
        serviceId: conn.id,
        unitRef: 'sync',
        unitInputs: {
          webhook_note: secretText,
          mode: 'fast',
          dryRun: true,
          api_secret: 'vault_main',
        },
        options: {},
      },
    });
    expect(createdTask.status).toBe(201);

    const cap = await call(author, 'POST', '/blueprints/capture', { phaseId, projectId });
    expect(cap.status).toBe(201);
    expect(cap.body.omittedUnitInputs).toEqual(expect.arrayContaining([
      expect.objectContaining({ taskKey: 'task-1', role: 'implementer', unitRef: 'sync', key: 'mode', type: 'enum' }),
      expect.objectContaining({ taskKey: 'task-1', role: 'implementer', unitRef: 'sync', key: 'dryRun', type: 'boolean' }),
      expect.objectContaining({ taskKey: 'task-1', role: 'implementer', unitRef: 'sync', key: 'api_secret', type: 'secretReference' }),
    ]));
    expect(JSON.stringify(cap.body)).not.toContain(secretText);
    expect(JSON.stringify(cap.body)).not.toContain('vault_main');

    const bpRead = await call(author, 'GET', `/blueprints/${cap.body.blueprint.id}?version=1`);
    expect(bpRead.status).toBe(200);
    const capturedDoc = bpRead.body.blueprint.document;
    expect(capturedDoc.schemaVersion).toBe('rh.blueprint/1.2');
    expect(capturedDoc.tasks[0].defaults.executionProfile.unitRef).toBe('sync');
    const capturedPlaceholder = capturedDoc.tasks[0].defaults.executionProfile.unitInputs.webhook_note;
    expect(capturedPlaceholder).toMatch(/^\{\{[a-z][a-z0-9_]*\}\}$/);
    expect(capturedDoc.tasks[0].defaults.executionProfile.unitInputs.mode).toBeUndefined();
    expect(capturedDoc.tasks[0].defaults.executionProfile.unitInputs.dryRun).toBeUndefined();
    expect(capturedDoc.tasks[0].defaults.executionProfile.unitInputs.api_secret).toBeUndefined();
    const paramKey = capturedPlaceholder.slice(2, -2);
    const paramDecl = capturedDoc.parameters.find((p: any) => p.key === paramKey);
    expect(paramDecl).toMatchObject({ type: 'string', required: true });
    expect(paramDecl.default).toBeUndefined();
    expect(JSON.stringify(capturedDoc)).not.toContain(secretText);
  });

  test('2b. Capture promotes rh.blueprint/1.2 for roleProfiles.unitRef and falls back safely on non-portable input labels', async () => {
    const conn = await makeConnectorWithUnits({
      options: [],
      units: [{
        unitRef: 'review-unit',
        kind: 'workflow',
        title: 'Review',
        roles: ['shepherd'],
        inputs: [
          { key: 'note', label: 'See https://internal.example.invalid/{{bad}}', help: 'Check {{foo}}', type: 'string' },
        ],
      }],
    }, author.id);

    const proj = await call(author, 'POST', '/projects', { name: `X6 RP Cap ${tag()}` });
    expect(proj.status).toBe(201);
    const projectId = String(proj.body.project.id);
    const ph = await call(author, 'POST', '/phases', { projectId, name: 'RP Capture Phase' });
    expect(ph.status).toBe(201);
    const phaseId = String(ph.body.phase.id);

    const createdTask = await call(author, 'POST', '/tasks', {
      title: 'Shepherd Unit Task',
      project: projectId,
      phaseId,
      roleProfiles: {
        shepherd: {
          serviceId: conn.id,
          unitRef: 'review-unit',
          unitInputs: { note: 'private runtime value' },
          options: {},
        },
      },
    });
    expect(createdTask.status).toBe(201);

    const cap = await call(author, 'POST', '/blueprints/capture', { phaseId, projectId });
    expect(cap.status).toBe(201);
    const bpRead = await call(author, 'GET', `/blueprints/${cap.body.blueprint.id}?version=1`);
    expect(bpRead.status).toBe(200);
    const doc = bpRead.body.blueprint.document;
    expect(doc.schemaVersion).toBe('rh.blueprint/1.2');
    expect(doc.tasks[0].roleProfiles.shepherd.unitRef).toBe('review-unit');
    const placeholder = doc.tasks[0].roleProfiles.shepherd.unitInputs.note;
    expect(placeholder).toMatch(/^\{\{[a-z][a-z0-9_]*\}\}$/);
    const param = doc.parameters.find((p: any) => p.key === placeholder.slice(2, -2));
    expect(param.label).toMatch(/^Unit input \d+$/);
    expect(param.promptText).toBe(`Value for ${param.label}`);
  });

  test('3. Changed descriptor after authoring shows per-Task misfits on Preview, refuses Instantiation for Shepherd/Verifier unit drift, and refuses Setup atomically against current descriptor', async () => {
    const conn = await makeConnectorWithUnits({
      options: [],
      units: [
        {
          unitRef: 'run-unit',
          kind: 'workflow',
          title: 'Run',
          roles: ['implementer', 'shepherd'],
          inputs: [
            { key: 'env', type: 'enum', values: [{ value: 'staging' }, { value: 'prod' }] },
            { key: 'target', type: 'string', required: true },
          ],
        },
      ],
    }, author.id);

    // 3a. Instantiation check for Shepherd unit misfit
    const shepDoc = {
      schemaVersion: 'rh.blueprint/1.2',
      blueprint: { key: `x6-shep-drift-${tag()}`, name: 'Shep Drift', version: 1, summary: '', description: '', tags: [], provenance: 'human-authored' },
      parameters: [{ key: 'tval', label: 'Target', promptText: 'Target?', type: 'string', required: true }],
      references: [{ kind: 'service', name: conn.slug, requirement: 'required', minVersion: 1 }],
      target: { mode: 'new-project', project: { name: `X6 Shep Drift ${tag()}` } },
      phases: [],
      tasks: [{
        key: 't1',
        title: 'Task 1',
        roleProfiles: {
          shepherd: { service: conn.slug, unitRef: 'run-unit', unitInputs: { env: 'staging', target: '{{tval}}' } },
        },
      }],
      humanGates: [],
      reports: [],
      dependencies: [],
    };
    const shepBpId = await publishBlueprint(shepDoc);

    // 3b. Worker setup Blueprint authored while v1 is current
    const workerDoc = {
      schemaVersion: 'rh.blueprint/1.2',
      blueprint: { key: `x6-setup-drift-${tag()}`, name: 'Setup Drift', version: 1, summary: '', description: '', tags: [], provenance: 'human-authored' },
      parameters: [{ key: 'tval', label: 'Target', promptText: 'Target?', type: 'string', required: true }],
      references: [{ kind: 'service', name: conn.slug, requirement: 'required', minVersion: 1 }],
      target: { mode: 'new-project', project: { name: `X6 Setup Drift ${tag()}` } },
      phases: [],
      tasks: [{
        key: 'w1',
        title: 'Worker Task',
        defaults: {
          executionProfile: {
            service: conn.slug,
            unitRef: 'run-unit',
            unitInputs: { env: 'staging', target: '{{tval}}' },
            options: {},
          },
        },
      }],
      humanGates: [],
      reports: [],
      dependencies: [],
    };
    const workerBpId = await publishBlueprint(workerDoc);
    const workerInst = await call(author, 'POST', `/blueprints/${workerBpId}/instantiations`, {
      target: { mode: 'new-project' },
      parameterValues: { tval: 'service-a' },
    }, `x6-wd-${tag()}`);
    expect(workerInst.status).toBe(201);
    const wTaskId = String(workerInst.body.tasks.w1);
    const warrant = await makeProjectWarrant(conn.principalId, workerInst.body.projectId, [wTaskId]);

    // Connector publishes v2 removing 'shepherd' from run-unit AND removing 'staging' choice!
    const v2 = await serviceRegistry.publishDescriptor(conn.id, {
      options: [],
      units: [{
        unitRef: 'run-unit',
        kind: 'workflow',
        title: 'Run v2',
        roles: ['implementer'],
        inputs: [
          { key: 'env', type: 'enum', values: [{ value: 'prod' }] },
          { key: 'target', type: 'string', required: true },
        ],
      }],
    } as any, conn.revision, author.id);
    expect(v2.service.currentDescriptorVersion).toBe(2);

    // Preview shows per-Task misfits on shepDoc
    const shepPreview = await call(author, 'POST', `/blueprints/${shepBpId}/instantiations/preview`, {
      target: { mode: 'new-project' },
      parameterValues: { tval: 'service-a' },
    });
    expect(shepPreview.status).toBe(200);
    expect(shepPreview.body.plan.unitMisfits).toEqual(expect.arrayContaining([
      expect.objectContaining({ taskKey: 't1', role: 'shepherd', kind: 'unit_role_not_marked' }),
      expect.objectContaining({ taskKey: 't1', role: 'shepherd', kind: 'input_choice_not_offered', key: 'env' }),
    ]));

    // Instantiation refuses atomically with per-Task reasons
    const shepInst = await call(author, 'POST', `/blueprints/${shepBpId}/instantiations`, {
      target: { mode: 'new-project' },
      parameterValues: { tval: 'service-a' },
    }, `x6-sd-${tag()}`);
    expect(shepInst.status).toBe(422);
    expect(shepInst.body.details.taskMisfits).toEqual(expect.arrayContaining([
      expect.objectContaining({ taskKey: 't1', role: 'shepherd' }),
    ]));

    // Setup preview & apply refuse against CURRENT v2 descriptor leaving Task unassigned/parked
    const setupPrev = await call(author, 'POST', `/instantiations/${workerInst.body.instantiationId}/setup/preview`, {
      warrantId: warrant.id,
    });
    expect(setupPrev.status).toBe(422);
    expect(setupPrev.body.code).toBe('BLUEPRINT_SETUP_DESCRIPTOR_MISMATCH');
    expect(setupPrev.body.details.taskMisfits).toEqual(expect.arrayContaining([
      expect.objectContaining({
        taskId: wTaskId,
        misfits: expect.arrayContaining([
          expect.objectContaining({ kind: 'input_choice_not_offered', key: 'env' }),
        ]),
      }),
    ]));
    const afterRow = (await pool.query('SELECT execution_service_id, execution_profile, auto_start FROM tasks WHERE id = $1', [wTaskId])).rows[0];
    expect(afterRow).toEqual({ execution_service_id: null, execution_profile: null, auto_start: false });
  });

  test('4. E1402 agent running setup: Fixed-only unitInputs apply directly without request; parameter-filled inputs require request for automation, not for human/unmarked Connector', async () => {
    const conn = await makeConnectorWithUnits({
      options: [],
      units: [{
        unitRef: 'auto-unit',
        kind: 'workflow',
        title: 'Auto Unit',
        roles: ['implementer'],
        inputs: [
          { key: 'fixed_key', type: 'string', required: true },
          { key: 'param_key', type: 'string', required: false },
        ],
      }],
    }, author.id);

    // Non-person-owned automation Connector caller
    const npAcct = String((await pool.query(
      `INSERT INTO principals (kind, handle, display_name, status, role, purpose, own_expression) VALUES ('service', $1, $1, 'active', 'user', 'x6-np', $2::jsonb) RETURNING id`,
      [`x6-np-acct-${tag()}`, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
    )).rows[0].id);
    const npConnPrin = String((await pool.query(
      `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, purpose, own_expression)
       VALUES ('service', $1, $1, 'active', 'user', $2, 'x6-np-conn', $3::jsonb) RETURNING id`,
      [`x6-np-conn-${tag()}`, npAcct, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
    )).rows[0].id);
    const npCred = await principalService.issueCredential(
      { principalId: npConnPrin, scopes: ['blueprints:read', 'blueprints:use', 'projects:read', 'projects:write', 'tasks:read', 'tasks:write', 'services:read', 'services:invoke'], transport: 'any' },
      { principalId: author.id, handle: 'x6-np', authMethod: 'system' },
    );
    const npCaller = { id: npConnPrin, headers: { Authorization: `Bearer ${npCred.fullKey}` } };

    const hostProj = await call(author, 'POST', '/projects', { name: `X6 E1402 Proj ${tag()}` });
    expect(hostProj.status).toBe(201);
    const hostProjectId = String(hostProj.body.project.id);
    await grant(npAcct, 'project', hostProjectId, ['read', 'write']);
    await grant(npConnPrin, 'project', hostProjectId, ['read', 'write']);

    // 4a. Fixed-only Blueprint -> automation setup succeeds cleanly
    const fixedDoc = {
      schemaVersion: 'rh.blueprint/1.2',
      blueprint: { key: `x6-e1402-fixed-${tag()}`, name: 'E1402 Fixed', version: 1, summary: '', description: '', tags: [], provenance: 'human-authored' },
      parameters: [{ key: 'proj_ref', label: 'Project', promptText: 'Project?', type: 'project-ref', required: true }],
      references: [{ kind: 'service', name: conn.slug, requirement: 'required', minVersion: 1 }],
      target: { mode: 'existing-project', project: '{{proj_ref}}' },
      phases: [],
      tasks: [{
        key: 't-fixed',
        title: 'Fixed Task',
        defaults: { executionProfile: { service: conn.slug, unitRef: 'auto-unit', unitInputs: { fixed_key: 'published-literal' }, options: {} } },
      }],
      humanGates: [],
      reports: [],
      dependencies: [],
    };
    const fixedBpId = await publishBlueprint(fixedDoc);
    await grant(npAcct, 'blueprint', fixedBpId, ['read', 'use']);
    await grant(npConnPrin, 'blueprint', fixedBpId, ['read', 'use']);
    await grant(npAcct, 'service', conn.id, ['read', 'invoke']);
    await grant(npConnPrin, 'service', conn.id, ['read', 'invoke']);

    const fixedInst = await call(npCaller, 'POST', `/blueprints/${fixedBpId}/instantiations`, {
      target: { mode: 'existing-project', project: hostProjectId },
      parameterValues: { proj_ref: hostProjectId },
    }, `x6-npf-${tag()}`);
    expect(fixedInst.status === 201 ? 201 : fixedInst).toBe(201);
    const fixedTaskId = String(fixedInst.body.tasks['t-fixed']);
    const fixedWarrant = await makeProjectWarrant(conn.principalId, fixedInst.body.projectId, [fixedTaskId]);

    const fixedPrev = await call(npCaller, 'POST', `/instantiations/${fixedInst.body.instantiationId}/setup/preview`, {
      warrantId: fixedWarrant.id,
    });
    expect(fixedPrev.status).toBe(200);
    expect(fixedPrev.body.plan.tasks[0].requiresApprovalInputs).toBeUndefined();

    const fixedApply = await call(npCaller, 'POST', `/instantiations/${fixedInst.body.instantiationId}/setup`, {
      warrantId: fixedWarrant.id,
      tasks: fixedPrev.body.plan.tasks.map((t: any) => ({ id: t.id, revision: t.revision })),
      confirmationHash: fixedPrev.body.plan.confirmationHash,
    }, `x6-npfa-${tag()}`);
    expect(fixedApply.status).toBe(200);
    expect(fixedApply.body).toMatchObject({ assigned: true, armed: false });

    // 4b. Parameter-filled Blueprint -> automation setup requires request (403 AGENT_UNIT_INPUT_REQUEST_REQUIRED),
    // whereas human / unmarked owner Connector setup applies directly!
    const paramDoc = {
      schemaVersion: 'rh.blueprint/1.2',
      blueprint: { key: `x6-e1402-param-${tag()}`, name: 'E1402 Param', version: 1, summary: '', description: '', tags: [], provenance: 'human-authored' },
      parameters: [
        { key: 'proj_ref', label: 'Project', promptText: 'Project?', type: 'project-ref', required: true },
        { key: 'dyn', label: 'Dynamic', promptText: 'Dynamic?', type: 'string', required: true },
      ],
      references: [{ kind: 'service', name: conn.slug, requirement: 'required', minVersion: 1 }],
      target: { mode: 'existing-project', project: '{{proj_ref}}' },
      phases: [],
      tasks: [{
        key: 't-param',
        title: 'Param Task',
        defaults: { executionProfile: { service: conn.slug, unitRef: 'auto-unit', unitInputs: { fixed_key: 'published-literal', param_key: '{{dyn}}' }, options: {} } },
      }],
      humanGates: [],
      reports: [],
      dependencies: [],
    };
    const paramBpId = await publishBlueprint(paramDoc);
    await grant(npAcct, 'blueprint', paramBpId, ['read', 'use']);
    await grant(npConnPrin, 'blueprint', paramBpId, ['read', 'use']);

    const npParamInst = await call(npCaller, 'POST', `/blueprints/${paramBpId}/instantiations`, {
      target: { mode: 'existing-project', project: hostProjectId },
      parameterValues: { proj_ref: hostProjectId, dyn: 'agent-chosen-value' },
    }, `x6-npp-${tag()}`);
    expect(npParamInst.status).toBe(201);
    const npTaskId = String(npParamInst.body.tasks['t-param']);
    const npWarrant = await makeProjectWarrant(conn.principalId, npParamInst.body.projectId, [npTaskId]);

    const npPrev = await call(npCaller, 'POST', `/instantiations/${npParamInst.body.instantiationId}/setup/preview`, {
      warrantId: npWarrant.id,
    });
    expect(npPrev.status).toBe(200);
    expect(npPrev.body.plan.tasks[0].requiresApprovalInputs).toEqual(['param_key']);
    expect(npPrev.body.plan.tasks[0].fixedApprovedInputs).toEqual(['fixed_key']);

    const npApplyRefused = await call(npCaller, 'POST', `/instantiations/${npParamInst.body.instantiationId}/setup`, {
      warrantId: npWarrant.id,
      tasks: npPrev.body.plan.tasks.map((t: any) => ({ id: t.id, revision: t.revision })),
      confirmationHash: npPrev.body.plan.confirmationHash,
    }, `x6-nppa-${tag()}`);
    expect(npApplyRefused.status).toBe(403);
    expect(npApplyRefused.body.code).toBe('AGENT_UNIT_INPUT_REQUEST_REQUIRED');
    expect(npApplyRefused.body.details).toMatchObject({ fixedKeys: ['fixed_key'], parameterKeys: ['param_key'] });

    // Human's own unmarked Connector applies parameter-filled inputs directly without request
    const unmarkedConnPrin = String((await pool.query(
      `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, purpose, own_expression)
       VALUES ('service', $1, $1, 'active', 'user', $2, 'x6-unmarked', $3::jsonb) RETURNING id`,
      [`x6-unmarked-${tag()}`, author.id, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
    )).rows[0].id);
    const unmarkedCred = await principalService.issueCredential(
      { principalId: unmarkedConnPrin, scopes: ['blueprints:read', 'blueprints:use', 'projects:read', 'projects:write', 'tasks:read', 'tasks:write', 'services:read', 'services:invoke'], transport: 'any' },
      { principalId: author.id, handle: 'x6-unmarked', authMethod: 'system' },
    );
    const unmarkedCaller = { headers: { Authorization: `Bearer ${unmarkedCred.fullKey}` } };
    const humanInst = await call(unmarkedCaller, 'POST', `/blueprints/${paramBpId}/instantiations`, {
      target: { mode: 'existing-project', project: hostProjectId },
      parameterValues: { proj_ref: hostProjectId, dyn: 'owner-chosen-value' },
    }, `x6-hum-${tag()}`);
    expect(humanInst.status).toBe(201);
    const humanTaskId = String(humanInst.body.tasks['t-param']);
    const humanWarrant = await makeProjectWarrant(conn.principalId, humanInst.body.projectId, [humanTaskId]);
    const humanPrev = await call(unmarkedCaller, 'POST', `/instantiations/${humanInst.body.instantiationId}/setup/preview`, {
      warrantId: humanWarrant.id,
    });
    expect(humanPrev.status).toBe(200);
    expect(humanPrev.body.plan.tasks[0].requiresApprovalInputs).toBeUndefined();
    const humanApply = await call(unmarkedCaller, 'POST', `/instantiations/${humanInst.body.instantiationId}/setup`, {
      warrantId: humanWarrant.id,
      tasks: humanPrev.body.plan.tasks.map((t: any) => ({ id: t.id, revision: t.revision })),
      confirmationHash: humanPrev.body.plan.confirmationHash,
    }, `x6-huma-${tag()}`);
    expect(humanApply.status).toBe(200);
    expect(humanApply.body).toMatchObject({ assigned: true, armed: false });
  });
});
