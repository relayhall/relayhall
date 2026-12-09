/**
 * Wave 10 F8 Messaging Gateway 4-Surface Attribution & Dual-Path Work-Plane Suite (A4, A8, CLI parity).
 * Drives all 6 write doors over REST, /mcp (Bearer rhob_), POST /gateway/execute, and MCP relayhall_gateway_execute.
 * Fails closed without RELAYHALL_TEST_DB_URL — never skips.
 */
import http from 'http';
import crypto from 'crypto';
import os from 'os';
import path from 'path';
import fs from 'fs';
import { spawn } from 'child_process';

const url = process.env.RELAYHALL_TEST_DB_URL;
if (!url) throw new Error('RELAYHALL_TEST_DB_URL is required for gatewayAttributionLive; it never skips');
const parsed = new URL(url);
const database = decodeURIComponent(parsed.pathname.slice(1));
const local = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname) && /test|contract|fixture/i.test(database);
const ci = process.env.CI === 'true' && parsed.hostname === 'postgres' && database === 'relayhall_ci';
if (!['postgres:', 'postgresql:'].includes(parsed.protocol)
  || ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod', 'clawboard', 'clawboard_dev', 'clawboard_prod'].includes(database)
  || (!local && !ci)) {
  throw new Error(`Refusing non-disposable DB ${parsed.hostname}/${database}`);
}

Object.assign(process.env, {
  DB_HOST: parsed.hostname,
  DB_PORT: parsed.port || '5432',
  DB_NAME: database,
  DB_USER: decodeURIComponent(parsed.username),
  DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test',
  RELAYHALL_SESSIONS: 'on',
  JWT_SECRET: crypto.randomBytes(32).toString('hex'),
  RELAYHALL_PUBLIC_APP_URL: 'https://app.relayhall.test',
  RELAYHALL_GATEWAY_BORDER_ENABLED: 'true',
  RELAYHALL_GATEWAY_ISOLATION_SECRET: crypto.randomBytes(32).toString('hex'),
  RELAYHALL_GATEWAY_ALLOW_ATTESTED_NONPROD: 'true',
});

/* eslint-disable @typescript-eslint/no-var-requires */
const express = require('express');
const { pool } = require('../db/connection');
const { registerProtectedRoutes } = require('../routeRegistry');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const { apiErrorHandler } = require('../utils/apiErrors');
const { jsonBodyOptions } = require('../utils/jsonBodyTypes');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { stepUpService } = require('../services/StepUpService');
const { principalService } = require('../services/PrincipalService');
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');

jest.setTimeout(180_000);

const RUN = crypto.randomBytes(4).toString('hex');
const tag = () => `gwa-${RUN}-${crypto.randomBytes(4).toString('hex')}`;
const CLI = path.resolve(__dirname, '..', '..', '..', 'cli', 'relayhall');
const cliHome = fs.mkdtempSync(path.join(os.tmpdir(), 'gwa-cli-'));

let server: http.Server;
let origin: string;
let ROOT_ID: string;
let ROOT_HEADERS: Record<string, string>;
let SUBJ_ID: string;
let SUBJ_HANDLE: string;
let SUBJ_BEARER: string;
let GW_SVC_ID: string;
let GW_REV: string;
let GW_SLUG: string;
let GW_TOKEN: string;
let GW2_TOKEN: string;
let OBO_TOKEN: string;
let P1: string;
let TASK_ID: string;
let SUBTASK_ID: number;

async function connectorBearer(ownerId: string, scopes: string[]): Promise<string> {
  const handle = `conn-${tag()}`;
  const cId = String((await pool.query(
    `INSERT INTO principals(kind,handle,display_name,status,parent_principal_id,own_expression)
     VALUES('service',$1,$1,'active',$2,$3::jsonb) RETURNING id`,
    [handle, ownerId, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
  )).rows[0].id);
  await pool.query(
    `INSERT INTO services(slug,name,kind,status,principal_id,current_descriptor_version) VALUES($1,$1,'connector','published',$2,1)`,
    [handle, cId],
  );
  return (await principalService.issueCredential(
    { principalId: cId, scopes, transport: 'any' },
    { principalId: ownerId, handle: 'owner', authMethod: 'session' },
  )).fullKey;
}

async function reqJson(headers: Record<string, string>, method: string, p: string, body?: unknown) {
  const res = await fetch(`${origin}${p}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: res.status, json, text };
}

async function mcpCall(bearer: string, toolName: string, args: Record<string, unknown>) {
  const res = await fetch(`${origin}${MCP_ROUTE_PATH}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${bearer}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: toolName, arguments: args } }),
  });
  const json: any = await res.json();
  return { status: res.status, json, isError: Boolean(json?.result?.isError), text: String(json?.result?.content?.[0]?.text ?? '') };
}

function runCli(token: string, args: string[]): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn('python3', [CLI, ...args], {
      env: { PATH: process.env.PATH ?? '', HOME: cliHome, RELAYHALL_API_URL: origin, RELAYHALL_TOKEN: token, PYTHONUTF8: '1' },
    });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
    child.on('close', (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
  });
}

beforeAll(async () => {
  const app = express();
  app.use(express.json(jsonBodyOptions));
  app.use(express.urlencoded({ extended: true }));
  app.use(MCP_ROUTE_PATH, mcpRoutes);
  registerProtectedRoutes((mount: string, ...handlers: any[]) => app.use(mount, authMiddleware, sharedAuthorizationMiddleware, ...handlers));
  app.use(apiErrorHandler);
  await new Promise<void>((r) => { server = app.listen(0, '127.0.0.1', r); });
  origin = `http://127.0.0.1:${(server.address() as any).port}`;

  ROOT_ID = String((await pool.query(`INSERT INTO principals(kind,handle,display_name,status,role) VALUES('human',$1,$1,'active','admin') RETURNING id`, [`r-${tag()}`])).rows[0].id);
  ROOT_HEADERS = { Cookie: `${SESSION_COOKIE_NAME}=${(await loginSessionService.mint({ principalId: ROOT_ID })).token}` };

  SUBJ_HANDLE = `subj-${tag()}`;
  SUBJ_ID = String((await pool.query(`INSERT INTO principals(kind,handle,display_name,status,role) VALUES('human',$1,$1,'active','user') RETURNING id`, [SUBJ_HANDLE])).rows[0].id);
  SUBJ_BEARER = await connectorBearer(SUBJ_ID, ['reports:write', 'reports:read', 'audit:read']);

  const mkGw = async (slug: string) => {
    const reg = await reqJson(ROOT_HEADERS, 'POST', '/services', {
      slug, name: slug, kind: 'gateway',
      issueCredential: { scopes: ['services:invoke', 'projects:read', 'phases:read', 'tasks:read', 'tasks:write', 'reports:read', 'reports:write'], transport: 'any', label: 'gw' },
    });
    const svcId = String(reg.json.service.id);
    const tok = String(reg.json.onboarding.credential.secretOnce);
    const d = await reqJson({ ...ROOT_HEADERS, 'If-Match': reg.json.service.revision }, 'PUT', `/services/${svcId}/descriptor`, {
      descriptor: { options: [], telemetry: { tier: 'presence', products: ['slack'] } },
    });
    const pub = await reqJson({ ...ROOT_HEADERS, 'If-Match': d.json.service.revision }, 'PATCH', `/services/${svcId}`, { status: 'published' });
    return { svcId, tok, rev: String(pub.json.service.revision) };
  };

  GW_SLUG = `attr-gw-${tag()}`;
  const g1 = await mkGw(GW_SLUG);
  GW_SVC_ID = g1.svcId;
  GW_REV = g1.rev;
  GW_TOKEN = g1.tok;
  GW2_TOKEN = (await mkGw(`other-gw-${tag()}`)).tok;

  // Bootstrap gateway source credential once on MCP so rhob_ MCP path shares the bootstrapped lineage
  const boot = await mcpCall(GW_TOKEN, 'relayhall_brief_compile', { session: true });
  expect(boot.isError).toBe(false);

  const suInst = await stepUpService.mint(ROOT_ID, 'gateway.installation.bind', GW_SVC_ID, 'password');
  const inst = await reqJson(ROOT_HEADERS, 'POST', '/gateway/installations', {
    gatewayServiceId: GW_SVC_ID, platformProvider: 'slack', workspaceId: `T-${RUN}`, verificationMode: 'gateway_attested', stepUpToken: suInst.token,
  });
  expect(inst.status).toBe(201);

  const linkId = String((await pool.query(
    `INSERT INTO identity_links(account_principal_id,link_kind,state,platform_provider,workspace_id,external_user_id,promoted_at,last_seen_at,established_by)
     VALUES($1,'platform','proven','slack',$2,$3,NOW(),NOW(),$1) RETURNING id`,
    [SUBJ_ID, `T-${RUN}`, `U-${RUN}`],
  )).rows[0].id);
  void linkId;

  const ver = await reqJson({ Authorization: `Bearer ${GW_TOKEN}` }, 'POST', '/gateway/verify', {
    platformProvider: 'slack', workspaceId: `T-${RUN}`, externalUserId: `U-${RUN}`,
    venue: { venueKind: 'dm', venueExternalId: `D-${RUN}`, participantCount: 1, isPublic: false }, event: { eventId: `e-${tag()}`, timestampMs: Date.now() },
  });
  expect(ver.status).toBe(200);
  OBO_TOKEN = String(ver.json.obo.token);

  P1 = String((await pool.query(`INSERT INTO projects(name,visibility,owner_principal_id) VALUES($1,'shared',$2) RETURNING id`, [`AttrP1-${tag()}`, SUBJ_ID])).rows[0].id);
  TASK_ID = String((await pool.query(
    `INSERT INTO tasks(title,description,status,visibility,project_id,creator_principal_id,owner_principal_id,account_owner_principal_id,success_criteria)
     VALUES($1,'Attr task','in-progress','shared',$2,$3,$3,$3,'["done"]'::jsonb) RETURNING id`,
    [`AttrTask-${tag()}`, P1, SUBJ_ID],
  )).rows[0].id);
  SUBTASK_ID = Number((await pool.query(
    `INSERT INTO subtasks(task_id,index,title,status) VALUES($1,0,'initial step','empty') RETURNING id`,
    [TASK_ID],
  )).rows[0].id);
});

afterAll(async () => {
  if (server) await new Promise<void>((r) => server.close(() => r()));
  await pool.end();
  fs.rmSync(cliHome, { recursive: true, force: true });
});

describe('F8 4-Surface Attribution & Dual-Path Work-Plane Suite (A4, A8, CLI)', () => {
  it('A4/A8: drives all 6 write doors via REST, /mcp rhob_, POST /gateway/execute & MCP relayhall_gateway_execute + stamps 4 surfaces', async () => {
    // 1. POST /tasks/:id/stream (REST) + spoofed metadata stripped
    const sRest = await reqJson({ Authorization: `Bearer ${OBO_TOKEN}` }, 'POST', `/tasks/${TASK_ID}/stream`, {
      eventType: 'handover.note', content: 'hello via rest', metadata: { viaGateway: { serviceId: 'forged' }, note: 'keep' },
    });
    expect([200, 201]).toContain(sRest.status);
    const sMcp = await mcpCall(OBO_TOKEN, 'relayhall_task_stream_append', {
      idempotencyKey: `k-${tag()}`, task: TASK_ID, eventType: 'handover.note', content: 'hello via mcp',
    });
    expect(sMcp.isError).toBe(false);

    // 2. PATCH /tasks/:id/subtasks/by-id/:subtaskId/text (Direct /mcp rhob_)
    const tMcp = await mcpCall(OBO_TOKEN, 'relayhall_subtask_update_text', {
      idempotencyKey: `k-${tag()}`, task: TASK_ID, subtaskId: String(SUBTASK_ID), text: 'updated via mcp',
    });
    expect(tMcp.isError).toBe(false);

    // 3. PATCH /tasks/:id/subtasks/by-id/:subtaskId/status (POST /gateway/execute)
    const stExec = await reqJson({ Authorization: `Bearer ${GW_TOKEN}` }, 'POST', '/gateway/execute', {
      oboToken: OBO_TOKEN, toolName: 'relayhall_subtask_set', arguments: { task: TASK_ID, subtaskId: String(SUBTASK_ID), status: 'in-progress' },
    });
    expect(stExec.status).toBe(200);

    // Execute guardrails: wrong gateway refused 403; non-work tool refused 403 GATEWAY_CLEARANCE_REFUSED
    expect((await reqJson({ Authorization: `Bearer ${GW2_TOKEN}` }, 'POST', '/gateway/execute', {
      oboToken: OBO_TOKEN, toolName: 'relayhall_task_get', arguments: { task: TASK_ID },
    })).status).toBe(403);
    const badTool = await reqJson({ Authorization: `Bearer ${GW_TOKEN}` }, 'POST', '/gateway/execute', {
      oboToken: OBO_TOKEN, toolName: 'relayhall_task_create', arguments: { idempotencyKey: `k-${tag()}`, title: 'blocked' },
    });
    expect(badTool.status).toBe(403);
    expect(badTool.json.error.code).toBe('GATEWAY_CLEARANCE_REFUSED');

    // 4. POST /tasks/:id/reports (keeps origin='task-report' + stamps via_gateway_service_id; edit stamps last_updated_via_gateway_service_id)
    const trCreate = await mcpCall(GW_TOKEN, 'relayhall_gateway_execute', {
      oboToken: OBO_TOKEN, toolName: 'relayhall_task_report_save',
      arguments: { idempotencyKey: `k-${tag()}`, task: TASK_ID, title: 'Task Evidence R1', content: 'Initial evidence body' },
    });
    expect(trCreate.isError).toBe(false);
    const trRow = (await pool.query('SELECT id, origin, content_hash, via_gateway_service_id FROM reports WHERE source_task_id = $1 ORDER BY created_at DESC LIMIT 1', [TASK_ID])).rows[0];
    expect(trRow.origin).toBe('task-report');
    expect(String(trRow.via_gateway_service_id)).toBe(GW_SVC_ID);

    const trEdit = await reqJson({ Authorization: `Bearer ${OBO_TOKEN}`, 'Idempotency-Key': `k-${tag()}` }, 'POST', `/tasks/${TASK_ID}/reports`, {
      reportId: trRow.id, title: 'Task Evidence R1', content: 'Edited evidence body', expectedContentHash: trRow.content_hash,
    });
    expect([200, 201]).toContain(trEdit.status);
    const trEdited = (await pool.query('SELECT origin, last_updated_via_gateway_service_id FROM reports WHERE id = $1', [trRow.id])).rows[0];
    expect(trEdited.origin).toBe('task-report');
    expect(String(trEdited.last_updated_via_gateway_service_id)).toBe(GW_SVC_ID);

    // 5. POST /reports (forces origin='gateway' disregarding forged origin/headers, creationSponsor=null => 0 sponsor grants)
    const rCreate = await reqJson({ Authorization: `Bearer ${OBO_TOKEN}`, 'X-RelayHall-Origin': 'api' }, 'POST', '/reports', {
      title: `GW Report ${tag()}`, content: 'Created via gateway', project_id: P1, origin: 'api',
    });
    expect(rCreate.status).toBe(201);
    const rId = String(rCreate.json.report.id);
    const rRow = (await pool.query('SELECT origin, via_gateway_service_id, last_updated_via_gateway_service_id FROM reports WHERE id = $1', [rId])).rows[0];
    expect(rRow.origin).toBe('gateway');
    expect(String(rRow.via_gateway_service_id)).toBe(GW_SVC_ID);
    expect(rRow.last_updated_via_gateway_service_id).toBeNull();
    expect((await pool.query("SELECT 1 FROM grants WHERE resource_type='report' AND resource_id=$1 AND grantee_id <> $2", [rId, SUBJ_ID])).rows).toHaveLength(0);

    // Non-gateway bearer claiming X-RelayHall-Origin: gateway refused 400 REPORT_ORIGIN_ROUTE_REQUIRED
    const spoofRpt = await reqJson({ Authorization: `Bearer ${SUBJ_BEARER}`, 'X-RelayHall-Origin': 'gateway' }, 'POST', '/reports', {
      title: 'spoof', content: 'spoof', origin: 'gateway',
    });
    expect(spoofRpt.status).toBe(400);
    expect(spoofRpt.json.code).toBe('REPORT_ORIGIN_ROUTE_REQUIRED');

    // 6. PATCH /reports/:id stamps last_updated_via_gateway_service_id; TASK_REPORT_ROUTE_REQUIRED normalized to 403 GATEWAY_CLEARANCE_REFUSED
    const rPatch = await reqJson({ Authorization: `Bearer ${OBO_TOKEN}` }, 'PATCH', `/reports/${rId}`, { content: 'Updated via gateway' });
    expect(rPatch.status).toBe(200);
    const rPatched = (await pool.query('SELECT via_gateway_service_id, last_updated_via_gateway_service_id FROM reports WHERE id = $1', [rId])).rows[0];
    expect(String(rPatched.via_gateway_service_id)).toBe(GW_SVC_ID);
    expect(String(rPatched.last_updated_via_gateway_service_id)).toBe(GW_SVC_ID);

    const trPatchBlocked = await reqJson({ Authorization: `Bearer ${OBO_TOKEN}` }, 'PATCH', `/reports/${trRow.id}`, { content: 'wrong door' });
    expect(trPatchBlocked.status).toBe(403);
    expect(trPatchBlocked.json.error.code).toBe('GATEWAY_CLEARANCE_REFUSED');

    // Verify all 4 DB attribution surfaces + immutability / CHECK constraints:
    const streamRows = (await pool.query(`SELECT id, via_gateway_service_id, metadata FROM task_stream_entries WHERE task_id = $1 AND via_gateway_service_id IS NOT NULL`, [TASK_ID])).rows;
    expect(streamRows.length).toBeGreaterThanOrEqual(2);
    expect(String(streamRows[0].via_gateway_service_id)).toBe(GW_SVC_ID);
    expect(streamRows[0].metadata?.viaGateway?.gatewayServiceId).toBe(GW_SVC_ID);
    expect(streamRows[0].metadata?.viaGateway?.gatewaySlug).toBe(GW_SLUG);
    const redactClient = await pool.connect();
    try {
      await redactClient.query('BEGIN');
      await redactClient.query("SELECT set_config('relayhall.stream_redaction_actor', $1, true)", [ROOT_ID]);
      await redactClient.query("SELECT set_config('relayhall.stream_redaction_mode', 'span', true)");
      await redactClient.query("SELECT set_config('relayhall.stream_redaction_reason', 'secret-hygiene', true)");
      await redactClient.query("SELECT set_config('relayhall.stream_redaction_hmac', $1, true)", ['a'.repeat(64)]);
      await expect(redactClient.query('UPDATE task_stream_entries SET via_gateway_service_id = NULL WHERE id = $1', [streamRows[0].id])).rejects.toThrow(/Redaction may change content\/author display only/);
    } finally {
      await redactClient.query('ROLLBACK').catch(() => undefined);
      redactClient.release();
    }
    await expect(pool.query(
      `INSERT INTO audit_events(action,outcome,actor_principal_id,actor_handle,auth_method,resource_type)
       VALUES('task.stream.append','success',$1,'alice','gateway_obo','task')`,
      [SUBJ_ID],
    )).rejects.toThrow(/audit_events_gateway_obo_shape/);

    const feedRows = (await pool.query(`SELECT payload FROM feed_events WHERE object_type = 'task' AND object_id = $1 AND payload->'viaGateway' IS NOT NULL`, [TASK_ID])).rows;
    expect(feedRows.length).toBeGreaterThanOrEqual(1);
    expect(feedRows[0].payload.viaGateway.slug).toBe(GW_SLUG);

    const streamAudit = await pool.query(
      `SELECT action, auth_method, via_gateway_service_id, gateway_obo_credential_id, gateway_venue_ref
         FROM audit_events
        WHERE via_gateway_service_id = $1 AND action = 'task.stream.append' AND auth_method = 'gateway_obo'`,
      [GW_SVC_ID],
    );
    expect(streamAudit.rows.length).toBeGreaterThanOrEqual(2);

    const adminBearer = await connectorBearer(ROOT_ID, ['audit:read']);
    const auditBySlug = await reqJson(ROOT_HEADERS, 'GET', `/audit?viaGateway=${encodeURIComponent(GW_SLUG)}&limit=2`);
    expect(auditBySlug.status).toBe(200);
    expect(auditBySlug.json.events.length).toBeGreaterThanOrEqual(2);
    expect(auditBySlug.json.events[0].viaGatewaySlug).toBe(GW_SLUG);

    // Cursor pagination with viaGateway filter proves AuditService SQL alias correctness
    const nextCursor = auditBySlug.json.nextCursor;
    expect(nextCursor).toBeTruthy();
    const auditPage2 = await reqJson(ROOT_HEADERS, 'GET', `/audit?viaGateway=${GW_SVC_ID}&before=${nextCursor}&limit=10`);
    expect(auditPage2.status).toBe(200);
    expect(auditPage2.json.events.length).toBeGreaterThanOrEqual(1);

    // Immutable history blocks DELETE /services/:id with 409 GATEWAY_HAS_IMMUTABLE_HISTORY
    const delSvc = await reqJson({ ...ROOT_HEADERS, 'If-Match': GW_REV }, 'DELETE', `/services/${GW_SVC_ID}`);
    expect(delSvc.status).toBe(409);
    expect(delSvc.json.code).toBe('GATEWAY_HAS_IMMUTABLE_HISTORY');

    // CLI parity: `relayhall audit list --gateway <slug>`
    const cliOut = await runCli(adminBearer, ['audit', 'list', '--gateway', GW_SLUG, '--limit', '5']);
    expect(cliOut.status).toBe(0);
    expect(cliOut.stdout).toContain(`[via gateway ${GW_SLUG}]`);
  });
});
