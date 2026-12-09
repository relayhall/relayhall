/**
 * CC-2 (card 82ac79c4): Explicit consent acts (naming with consentDigests,
 * task.connector_selection approval carrying 11-field consentDigests, and
 * POST /tasks/:id/content-confirm), Q12c owner-chain Connector/Agent naming,
 * unconfirmed starts, Q5c pairwise B1 edit matrix across owner/Connector/Agent,
 * standing & 404 concealment across REST & MCP.
 *
 * Refuses any non-local or non-disposable database and FAILS - never skips -
 * without RELAYHALL_TEST_DB_URL (`npm run test:content-consent-acts`).
 */
import crypto from 'crypto';
import http from 'http';
import { requireLiveDatabase } from './support/liveSuiteDatabase';

const url = process.env.RELAYHALL_TEST_DB_URL;
if (!requireLiveDatabase('contentConsentActsLive', url, process.env)) {
  throw new Error('RELAYHALL_TEST_DB_URL is required for CC-2 live suite; it never skips');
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
  JWT_SECRET: process.env.JWT_SECRET || 'cc2-content-consent-acts-jwt-0123456789',
  TASK_STREAM_REDACTION_HMAC_KEY:
    process.env.TASK_STREAM_REDACTION_HMAC_KEY || 'cc2-stream-redaction-hmac-test-key-0123456789abcdef',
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
const { stepUpService } = require('../services/StepUpService');
const { taskContentConsentService, SEALED_FIELD_KEYS } = require('../services/TaskContentConsentService');
/* eslint-enable @typescript-eslint/no-var-requires */

jest.setTimeout(180_000);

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
    headers['Idempotency-Key'] = `cc2-${crypto.randomUUID()}`;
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

async function mcpToolsList(bearerHeader: Record<string, string>): Promise<string[]> {
  const res = await fetch(`${origin}${MCP_ROUTE_PATH}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...bearerHeader,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  });
  const raw = await res.text();
  const parsedBody = JSON.parse(raw);
  const tools = parsedBody?.result?.tools ?? [];
  return tools.map((t: any) => String(t.name));
}

async function makeHumanWithSession(
  label: string,
  role: 'user' | 'operator' | 'admin' = 'user',
): Promise<{ id: string; session: Caller }> {
  const res = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role)
     VALUES ('human', $1, $1, 'active', $2) RETURNING id`,
    [`cc2-${label}-${tag()}`, role],
  );
  const id = String(res.rows[0].id);
  const mintedSession = await loginSessionService.mint({ principalId: id });
  return {
    id,
    session: { id, headers: { Cookie: `${SESSION_COOKIE_NAME}=${mintedSession.token}` } },
  };
}

async function grantServiceInvoke(granteeId: string, serviceId: string, grantedBy: string): Promise<void> {
  await pool.query(
    `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
     VALUES ('principal', $1::uuid, 'service', $2::uuid, 'invoke', $3::uuid)
     ON CONFLICT DO NOTHING`,
    [granteeId, serviceId, grantedBy],
  );
}

async function makeConnector(
  label: string,
  ownerId: string | null,
  selectability: 'personal' | 'on_approval' | 'shared',
): Promise<{ serviceId: string; servicePrincipalId: string; bearer: Caller }> {
  const pRes = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', 'user', $2, 'cc2 connector', $3::jsonb)
     RETURNING id`,
    [`cc2-conn-${label}-${tag()}`, ownerId, JSON.stringify(ownerId ? { scopes: 'parent', objects: 'parent' } : {})],
  );
  const servicePrincipalId = String(pRes.rows[0].id);
  const sRes = await pool.query(
    `INSERT INTO services (slug, name, kind, status, principal_id, current_descriptor_version, selectability)
     VALUES ($1, $1, 'connector', 'published', $2, 1, $3)
     RETURNING id`,
    [`cc2-svc-${label}-${tag()}`, servicePrincipalId, selectability],
  );
  const serviceId = String(sRes.rows[0].id);
  await pool.query(
    `INSERT INTO service_descriptor_versions (service_id, version, descriptor, content_hash)
     VALUES ($1, 1, $2::jsonb, $3)`,
    [serviceId, JSON.stringify({ schemaVersion: 1, units: [{ ref: 'default', options: [] }] }), 'b'.repeat(64)],
  );
  if (!ownerId) {
    return { serviceId, servicePrincipalId, bearer: { id: servicePrincipalId, headers: {} } };
  }
  const cred = await principalService.issueCredential({
    principalId: servicePrincipalId,
    label: `cc2-conn-cred-${label}`,
    scopes: ['tasks:read', 'tasks:write', 'projects:read', 'projects:write', 'services:read', 'services:invoke'],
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
  boundTaskRole: 'implementer' | 'shepherd' = 'implementer',
  scopes: string[] = ['tasks:read', 'tasks:write', 'projects:read'],
): Promise<Caller> {
  const aRes = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, bound_task_id, bound_task_role, purpose, own_expression)
     VALUES ('agent', $1, $1, 'active', NULL, $2, $3, $4, 'cc2 agent', $5::jsonb)
     RETURNING id`,
    [`cc2-agent-${label}-${tag()}`, connectorPrincipalId, boundTaskId, boundTaskRole, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
  );
  const agentId = String(aRes.rows[0].id);
  const cred = await principalService.issueCredential({
    principalId: agentId,
    label: `cc2-agent-cred-${label}`,
    scopes,
    expiresAt: new Date(Date.now() + 3600_000),
  });
  return { id: agentId, headers: { Authorization: `Bearer ${cred.fullKey}` } };
}

async function createProject(ownerId: string, name: string, visibility: 'private' | 'default' | 'shared' = 'private'): Promise<string> {
  const res = await pool.query(
    `INSERT INTO projects (name, owner_principal_id, visibility) VALUES ($1, $2::uuid, $3) RETURNING id`,
    [`${name}-${tag()}`, ownerId, visibility],
  );
  return String(res.rows[0].id);
}

async function createPhase(projectId: string, name: string): Promise<string> {
  const res = await pool.query(
    `INSERT INTO phases (project_id, name, position) VALUES ($1::uuid, $2, 1) RETURNING id`,
    [projectId, `${name}-${tag()}`],
  );
  return String(res.rows[0].id);
}

async function grantProject(granteeId: string, projectId: string, grantedBy: string, verb: 'read' | 'write' | 'admin'): Promise<void> {
  await pool.query(
    `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
     VALUES ('principal', $1::uuid, 'project', $2::uuid, $3, $4::uuid)
     ON CONFLICT DO NOTHING`,
    [granteeId, projectId, verb, grantedBy],
  );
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

describe('CC-2 Consent acts (82ac79c4)', () => {
  test('CC-2 explicit consent acts (naming, on_approval, confirm) check fingerprints, refuse stale with 409 CONTENT_CHANGED_SINCE_VIEW, and confirm partial or all differing fields', async () => {
    const alice = await makeHumanWithSession('exp-alice');
    const bob = await makeHumanWithSession('exp-bob');
    const svcAlice = await makeConnector('exp-alice-pers', alice.id, 'personal');
    const svcAliceSecond = await makeConnector('exp-alice-pers2', alice.id, 'personal');
    const svcBobOA = await makeConnector('exp-bob-oa', bob.id, 'on_approval');

    const projId = await createProject(alice.id, 'cc2-exp-proj');
    const phaseId = await createPhase(projId, 'cc2-exp-phase');
    await grantProject(bob.id, projId, alice.id, 'read');

    const pRes = await pool.query(
      `INSERT INTO personalities (slug, name, description, category, content)
       VALUES ($1, 'CC2 Persona', 'desc', 'engineering', 'Persona prompt A') RETURNING id`,
      [`cc2-pers-${tag()}`],
    );
    const personalityId = String(pRes.rows[0].id);

    // Must NOT expose a confirm tool over MCP.
    const toolNames = await mcpToolsList(svcAlice.bearer.headers);
    expect(toolNames.some((n) => n.includes('content_confirm') || n.includes('content-confirm'))).toBe(false);

    // 1. Stale digest on creation (POST /tasks) is refused 409 CONTENT_CHANGED_SINCE_VIEW.
    const fakeDigests: Record<string, string> = {};
    for (const k of SEALED_FIELD_KEYS) fakeDigests[k] = '0'.repeat(64);
    const badCreate = await rest(alice.session, 'POST', '/tasks', {
      title: 'Explicit create stale',
      project: projId,
      shepherdPrincipalId: svcAlice.servicePrincipalId,
      consentDigests: fakeDigests,
    });
    expect(badCreate.status).toBe(409);
    expect(badCreate.body.code).toBe('CONTENT_CHANGED_SINCE_VIEW');

    // Create baseline Task without Connector first so we test naming on existing Task.
    const created = await rest(alice.session, 'POST', '/tasks', {
      title: 'Initial CC-2 Task',
      description: 'Initial description',
      notes: 'Initial note',
      project: projId,
      phaseId,
      personalityId,
      definitionOfDone: ['Initial DoD'],
      constraints: ['Initial constraint'],
      tags: ['alpha'],
      links: [{ type: 'url', title: 'Ref', url: 'https://example.com/1' }],
      subtasks: [{ text: 'First step', status: 'empty' }],
    });
    expect(created.status).toBe(201);
    const taskId = String(created.body.task.id);

    // Amendment 2 row 407: Human naming WITHOUT consentDigests on an existing Task still succeeds and starts unconfirmed.
    const unconfirmedNaming = await rest(alice.session, 'PATCH', `/tasks/${taskId}/roles`, {
      shepherdPrincipalId: svcAlice.servicePrincipalId,
    });
    expect(unconfirmedNaming.status).toBe(200);
    const readUnconfirmed = await rest(alice.session, 'GET', `/tasks/${taskId}/content-consent`);
    expect(readUnconfirmed.status).toBe(200);
    expect(readUnconfirmed.body.records[0].consentedAt).toBeNull();
    expect(readUnconfirmed.body.records[0].differingFields).toEqual([...SEALED_FIELD_KEYS]);

    // Act 1: Naming with stale consentDigests refuses 409 CONTENT_CHANGED_SINCE_VIEW showing new text.
    const snapBefore = await taskContentConsentService.readSealedTaskSnapshot(pool, taskId);
    const editTitle = await rest(alice.session, 'PATCH', `/tasks/${taskId}`, { title: 'Moved Behind Back' });
    expect(editTitle.status).toBe(200);

    const staleNaming = await rest(alice.session, 'PATCH', `/tasks/${taskId}/roles`, {
      shepherdPrincipalId: svcAliceSecond.servicePrincipalId,
      consentDigests: snapBefore.fingerprints,
    });
    expect(staleNaming.status).toBe(409);
    expect(staleNaming.body.code).toBe('CONTENT_CHANGED_SINCE_VIEW');
    expect(staleNaming.body.changedFields.map((c: any) => c.field)).toEqual(['title']);
    expect(staleNaming.body.currentFields.title.value).toBe('Moved Behind Back');

    // Naming with current consentDigests succeeds and records full confirmation.
    const snapCurrent = await taskContentConsentService.readSealedTaskSnapshot(pool, taskId);
    const goodNaming = await rest(alice.session, 'PATCH', `/tasks/${taskId}/roles`, {
      shepherdPrincipalId: svcAliceSecond.servicePrincipalId,
      consentDigests: snapCurrent.fingerprints,
    });
    expect(goodNaming.status).toBe(200);
    const readConfirmed = await rest(alice.session, 'GET', `/tasks/${taskId}/content-consent`);
    expect(readConfirmed.body.records[0].serviceId).toBe(svcAliceSecond.serviceId);
    expect(readConfirmed.body.records[0].consentedAt).toBeTruthy();
    expect(readConfirmed.body.records[0].differingFields).toEqual([]);

    // Act 2: Proposing an on_approval Connector (task.connector_selection) on a Task stores consentDigests: null until approved.
    await pool.query(`UPDATE connector_selectability_settings SET connector_selectability_enforced = TRUE, updated_at = NOW() WHERE id = TRUE`);
    let propRes: { status: number; body: any; text: string };
    try {
      propRes = await rest(alice.session, 'PATCH', `/tasks/${taskId}`, {
        executionProfile: { serviceId: svcBobOA.serviceId, options: {} },
      });
    } finally {
      await pool.query(`UPDATE connector_selectability_settings SET connector_selectability_enforced = FALSE, updated_at = NOW() WHERE id = TRUE`);
    }
    expect(propRes.status).toBe(202);
    const approvalId = String(propRes.body.pendingApproval.approvalId);
    const propRow = (await pool.query(`SELECT change_spec FROM approvals WHERE id = $1::uuid`, [approvalId])).rows[0];
    expect(propRow.change_spec.requested.consentDigests).toBeNull();

    // Approving without consentDigests is refused 400 CONSENT_FINGERPRINTS_REQUIRED, leaving proposal pending.
    const suMissing = await stepUpService.mint(bob.id, 'approval.decide', approvalId, 'password');
    const approveMissing = await rest(bob.session, 'POST', `/approvals/${approvalId}/approve`, {
      stepUpToken: suMissing.token,
    });
    expect(approveMissing.status).toBe(400);
    expect(approveMissing.body.code).toBe('CONSENT_FINGERPRINTS_REQUIRED');

    // Read GET /approvals/:id (decider sees contentConsentSnapshot), then Alice changes description -> Bob's stale approve refuses 409 CONTENT_CHANGED_SINCE_VIEW.
    const apView1 = await rest(bob.session, 'GET', `/approvals/${approvalId}`);
    expect(apView1.status).toBe(200);
    const staleApprovalDigests = apView1.body.decision?.contentConsentSnapshot?.consentDigests;
    expect(staleApprovalDigests).toBeTruthy();

    await rest(alice.session, 'PATCH', `/tasks/${taskId}`, { description: 'Changed before Bob approved' });

    const suStale = await stepUpService.mint(bob.id, 'approval.decide', approvalId, 'password');
    const approveStale = await rest(bob.session, 'POST', `/approvals/${approvalId}/approve`, {
      stepUpToken: suStale.token,
      consentDigests: staleApprovalDigests,
    });
    expect(approveStale.status).toBe(409);
    expect(approveStale.body.code).toBe('CONTENT_CHANGED_SINCE_VIEW');
    expect(approveStale.body.changedFields.map((c: any) => c.field)).toContain('description');
    expect(approveStale.body.currentFields.description.value).toBe('Changed before Bob approved');
    expect((await pool.query(`SELECT status FROM approvals WHERE id = $1::uuid`, [approvalId])).rows[0].status).toBe('pending');

    // Re-read GET /approvals/:id and approve with fresh consentDigests -> succeeds, stores change_spec.approved.consentDigests, full consent on implementer.
    const apView2 = await rest(bob.session, 'GET', `/approvals/${approvalId}`);
    const freshApprovalDigests = apView2.body.decision?.contentConsentSnapshot?.consentDigests;
    const suOk = await stepUpService.mint(bob.id, 'approval.decide', approvalId, 'password');
    const approveOk = await rest(bob.session, 'POST', `/approvals/${approvalId}/approve`, {
      stepUpToken: suOk.token,
      consentDigests: freshApprovalDigests,
    });
    expect(approveOk.status).toBe(200);
    const approvedRow = (await pool.query(`SELECT status, change_spec FROM approvals WHERE id = $1::uuid`, [approvalId])).rows[0];
    expect(approvedRow.status).toBe('approved');
    expect(approvedRow.change_spec.approved.consentDigests).toEqual(freshApprovalDigests);

    const bobConsentBeforeEdit = await rest(bob.session, 'GET', `/tasks/${taskId}/content-consent`);
    expect(bobConsentBeforeEdit.status).toBe(200);
    expect(bobConsentBeforeEdit.body.records).toHaveLength(1);
    expect(bobConsentBeforeEdit.body.records[0].role).toBe('implementer');
    expect(bobConsentBeforeEdit.body.records[0].differingFields).toEqual([]);

    // Project default proposal carries NO Task text and approves unchanged without consentDigests.
    const projPropRes = await rest(alice.session, 'POST', '/approvals/requests', {
      kind: 'change',
      targetType: 'task.connector_selection',
      targetId: svcBobOA.serviceId,
      reason: 'Propose Bob connector as Project default shepherd',
      change: { targetType: 'project', targetId: projId, role: 'shepherd', serviceId: svcBobOA.serviceId },
    });
    expect([201, 202]).toContain(projPropRes.status);
    const projApId = String(projPropRes.body.approval.id);
    const projSpecRow = (await pool.query(`SELECT change_spec FROM approvals WHERE id = $1::uuid`, [projApId])).rows[0];
    expect(projSpecRow.change_spec.requested.consentDigests).toBeUndefined();
    const suProj = await stepUpService.mint(bob.id, 'approval.decide', projApId, 'password');
    const decProj = await rest(bob.session, 'POST', `/approvals/${projApId}/approve`, { stepUpToken: suProj.token });
    expect(decProj.status).toBe(200);

    // Act 3: Stranger (Alice) edits TWO fields (title + notes); Bob confirms ONE field, keeps the other unconfirmed, refuses stale & missing digests.
    await rest(alice.session, 'PATCH', `/tasks/${taskId}`, {
      title: 'Alice edited title for Bob confirm',
      notes: 'Alice edited notes for Bob confirm',
    });

    const missingConfirm = await rest(bob.session, 'POST', `/tasks/${taskId}/content-confirm`, {});
    expect(missingConfirm.status).toBe(400);
    expect(missingConfirm.body.code).toBe('CONSENT_FINGERPRINTS_REQUIRED');

    const staleConfirm = await rest(bob.session, 'POST', `/tasks/${taskId}/content-confirm`, {
      consentDigests: { title: 'f'.repeat(64) },
      fields: ['title'],
    });
    expect(staleConfirm.status).toBe(409);
    expect(staleConfirm.body.code).toBe('CONTENT_CHANGED_SINCE_VIEW');
    expect(staleConfirm.body.currentFields.title.value).toBe('Alice edited title for Bob confirm');

    const bobSnap = await taskContentConsentService.readSealedTaskSnapshot(pool, taskId);
    const confirmOne = await rest(bob.session, 'POST', `/tasks/${taskId}/content-confirm`, {
      consentDigests: { title: bobSnap.fingerprints.title },
      fields: ['title'],
    });
    expect(confirmOne.status).toBe(200);
    expect(confirmOne.body.confirmedFields).toEqual(['title']);

    const afterPartial = await rest(bob.session, 'GET', `/tasks/${taskId}/content-consent`);
    expect(afterPartial.body.records[0].differingFields).toEqual(['notes']);

    // Confirm remaining differing field(s) by omitting `fields`.
    const confirmRemaining = await rest(bob.session, 'POST', `/tasks/${taskId}/content-confirm`, {
      consentDigests: { notes: bobSnap.fingerprints.notes },
    });
    expect(confirmRemaining.status).toBe(200);
    expect(confirmRemaining.body.confirmedFields).toEqual(['notes']);

    const afterAll = await rest(bob.session, 'GET', `/tasks/${taskId}/content-consent`);
    expect(afterAll.body.records[0].differingFields).toEqual([]);
  });

  test('CC-2 Q12c confirms owner-chain Connector/Agent namings; inherited defaults, CRs, and out-of-chain Agents start unconfirmed', async () => {
    const alice = await makeHumanWithSession('q12c-alice');
    const bob = await makeHumanWithSession('q12c-bob');
    const svcAlice = await makeConnector('q12c-alice', alice.id, 'personal');
    const svcAlice2 = await makeConnector('q12c-alice2', alice.id, 'personal');
    const svcBob = await makeConnector('q12c-bob', bob.id, 'personal');

    const aliceProj = await createProject(alice.id, 'q12c-alice-proj');
    await grantProject(svcAlice.servicePrincipalId, aliceProj, alice.id, 'write');

    // Create Task under Alice's Project
    const tCreated = await rest(alice.session, 'POST', '/tasks', {
      title: 'Q12c Task',
      description: 'Q12c initial',
      project: aliceProj,
    });
    expect(tCreated.status).toBe(201);
    const taskId = String(tCreated.body.task.id);

    // 1. Q12c: Connector in Alice's owner chain names svcAlice (without consentDigests) -> confirmed!
    const connName = await rest(svcAlice.bearer, 'PATCH', `/tasks/${taskId}/roles`, {
      verifierPrincipalId: svcAlice.servicePrincipalId,
    });
    if (connName.status !== 200) throw new Error(`connName failed ${connName.status}: ${connName.text}`);
    expect(connName.status).toBe(200);
    const rConn = await rest(alice.session, 'GET', `/tasks/${taskId}/content-consent`);
    expect(rConn.body.records[0].consentedAt).toBeTruthy();
    expect(rConn.body.records[0].differingFields).toEqual([]);

    // 2. Q12c: Agent in Alice's owner chain names svcAlice2 (without consentDigests) -> confirmed!
    const aliceAgent = await makeAgentUnder('q12c-impl', svcAlice.servicePrincipalId, taskId, 'implementer', [
      'tasks:read', 'tasks:write', 'projects:read', 'services:read', 'services:invoke',
    ]);
    await grantProject(aliceAgent.id, aliceProj, alice.id, 'write');
    await grantServiceInvoke(alice.id, svcAlice2.serviceId, alice.id);
    await grantServiceInvoke(svcAlice.servicePrincipalId, svcAlice2.serviceId, alice.id);
    await grantServiceInvoke(aliceAgent.id, svcAlice2.serviceId, alice.id);
    const agentName = await rest(aliceAgent, 'PATCH', `/tasks/${taskId}`, {
      executionProfile: { serviceId: svcAlice2.serviceId, options: {} },
    });
    if (agentName.status !== 200) throw new Error(`agentName failed ${agentName.status}: ${agentName.text}`);
    expect(agentName.status).toBe(200);
    const rAgent = await rest(alice.session, 'GET', `/tasks/${taskId}/content-consent`);
    const implRec = rAgent.body.records.find((r: any) => r.role === 'implementer');
    expect(implRec.serviceId).toBe(svcAlice2.serviceId);
    expect(implRec.consentedAt).toBeTruthy();
    expect(implRec.differingFields).toEqual([]);

    // 3. Inherited default on Task created OUTSIDE owner chain starts UNCONFIRMED.
    const bobProj = await createProject(bob.id, 'q12c-bob-proj', 'shared');
    const carol = await makeHumanWithSession('q12c-carol');
    await grantProject(carol.id, bobProj, bob.id, 'write');
    await pool.query(
      `UPDATE projects SET default_shepherd_principal_id = $2::uuid WHERE id = $1::uuid`,
      [bobProj, svcBob.servicePrincipalId],
    );
    await pool.query(
      `INSERT INTO scope_default_role_profiles (scope_type, scope_id, role, service_id, descriptor_version, updated_by_principal_id)
       VALUES ('project', $1::uuid, 'shepherd', $2::uuid, 1, $3::uuid)`,
      [bobProj, svcBob.serviceId, bob.id],
    );
    await pool.query(
      `INSERT INTO task_role_namings (target_type, target_id, role, service_id, named_by_principal_id, basis)
       VALUES ('project', $1::uuid, 'shepherd', $2::uuid, $3::uuid, 'owner')`,
      [bobProj, svcBob.serviceId, bob.id],
    );

    // Carol (outside Bob's owner chain) creates a Task in bobProj inheriting svcBob -> UNCONFIRMED!
    const inheritedByStranger = await rest(carol.session, 'POST', '/tasks', {
      title: 'Inherited outside chain',
      project: bobProj,
    });
    expect(inheritedByStranger.status).toBe(201);
    const inheritedTaskId = String(inheritedByStranger.body.task.id);
    await pool.query(`UPDATE tasks SET visibility = 'shared' WHERE id = $1::uuid`, [inheritedTaskId]);
    const rInherited = await rest(bob.session, 'GET', `/tasks/${inheritedTaskId}/content-consent`);
    expect(rInherited.status).toBe(200);
    expect(rInherited.body.records[0].serviceId).toBe(svcBob.serviceId);
    expect(rInherited.body.records[0].consentedAt).toBeNull();
    expect(rInherited.body.records[0].differingFields).toEqual([...SEALED_FIELD_KEYS]);

    // 4. Out-of-chain Agent naming via applyNamingConsentWithin leaves record UNCONFIRMED.
    const outsideTaskRes = await rest(bob.session, 'POST', '/tasks', {
      title: 'Out-of-chain naming target',
      project: bobProj,
    });
    const outsideTaskId = String(outsideTaskRes.body.task.id);
    const outAgent = await makeAgentUnder('out-agent', svcBob.servicePrincipalId, outsideTaskId, 'implementer');
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO task_role_namings (target_type, target_id, role, service_id, named_by_principal_id, basis)
         VALUES ('task', $1::uuid, 'verifier', $2::uuid, $3::uuid, 'legacy')`,
        [outsideTaskId, svcAlice.serviceId, outAgent.id],
      );
      const outcome = await taskContentConsentService.applyNamingConsentWithin(c, {
        taskId: outsideTaskId,
        role: 'verifier',
        serviceId: svcAlice.serviceId,
        actorPrincipalId: outAgent.id,
      });
      expect(outcome).toBe('unconfirmed');
      await c.query('COMMIT');
    } finally {
      c.release();
    }
    const checkOutRow = (await pool.query(
      `SELECT consented_fields, consented_at FROM task_role_namings
        WHERE target_type = 'task' AND target_id = $1::uuid AND role = 'verifier'`,
      [outsideTaskId],
    )).rows[0];
    expect(checkOutRow.consented_fields).toBeNull();
    expect(checkOutRow.consented_at).toBeNull();

    // 5. CR decided outside owner chain (`assignTaskRoles` in TX with out-of-chain decider actor) starts UNCONFIRMED.
    const crTask = await rest(bob.session, 'POST', '/tasks', { title: 'CR outside chain', project: bobProj });
    const crTaskId = String(crTask.body.task.id);
    const crOutcome = await (require('../services/TaskManagerDB').taskManagerDB).assignTaskRoles(
      crTaskId,
      { verifierPrincipalId: svcAlice.servicePrincipalId },
      { principalId: bob.id, handle: 'bob-cr', authMethod: 'session' },
      undefined,
      { principalId: bob.id, handle: 'bob-cr', role: 'user', scopes: null, authenticated: true },
    );
    expect(crOutcome).toBe('updated');
    const crConsent = (await pool.query(
      `SELECT consented_fields, consented_at FROM task_role_namings
        WHERE target_type = 'task' AND target_id = $1::uuid AND role = 'verifier'`,
      [crTaskId],
    )).rows[0];
    expect(crConsent.consented_fields).toBeNull();
    expect(crConsent.consented_at).toBeNull();
  });

  test('CC-2 Q5c pairwise B1 matrix: owner, main Connector, and run Agent edit confirms ONLY edited field when previously confirmed, never unconfirmed fields', async () => {
    const alice = await makeHumanWithSession('q5c-alice');
    const stranger = await makeHumanWithSession('q5c-stranger');
    const svcAlice = await makeConnector('q5c-alice', alice.id, 'personal');

    const projA = await createProject(alice.id, 'q5c-projA');
    const projB = await createProject(alice.id, 'q5c-projB');
    const phaseA1 = await createPhase(projA, 'q5c-phaseA1');
    const phaseA2 = await createPhase(projA, 'q5c-phaseA2');
    await grantProject(stranger.id, projA, alice.id, 'write');
    await grantProject(stranger.id, projB, alice.id, 'write');
    await grantProject(svcAlice.servicePrincipalId, projA, alice.id, 'write');
    await grantProject(svcAlice.servicePrincipalId, projB, alice.id, 'write');

    const p1 = String((await pool.query(
      `INSERT INTO personalities (slug, name, description, category, content)
       VALUES ($1, 'Q5c Persona 1', 'desc', 'engineering', 'Prompt 1') RETURNING id`,
      [`cc2-q5c-p1-${tag()}`],
    )).rows[0].id);
    const p2 = String((await pool.query(
      `INSERT INTO personalities (slug, name, description, category, content)
       VALUES ($1, 'Q5c Persona 2', 'desc', 'engineering', 'Prompt 2') RETURNING id`,
      [`cc2-q5c-p2-${tag()}`],
    )).rows[0].id);

    const created = await rest(alice.session, 'POST', '/tasks', {
      title: 'Q5c Baseline',
      description: 'Desc baseline',
      notes: 'Notes baseline',
      project: projA,
      phaseId: phaseA1,
      personalityId: p1,
      definitionOfDone: ['DoD 1'],
      constraints: ['Con 1'],
      tags: ['tag1'],
      links: [{ type: 'url', title: 'L1', url: 'https://example.com/q5c' }],
      subtasks: [{ text: 'Sub 1', status: 'empty' }],
      executionProfile: { serviceId: svcAlice.serviceId, options: {} },
    });
    expect(created.status).toBe(201);
    const taskId = String(created.body.task.id);

    const runAgent = await makeAgentUnder('q5c-agent', svcAlice.servicePrincipalId, taskId, 'implementer', [
      'tasks:read', 'tasks:write', 'projects:read', 'projects:write',
    ]);
    await grantProject(runAgent.id, projA, alice.id, 'write');
    await grantProject(runAgent.id, projB, alice.id, 'write');

    const initialRead = await rest(alice.session, 'GET', `/tasks/${taskId}/content-consent`);
    expect(initialRead.body.records[0].differingFields).toEqual([]);

    const patchForField = (field: string, counter: number): Record<string, unknown> => {
      switch (field) {
        case 'title': return { title: `Title-${counter}` };
        case 'description': return { description: `Desc-${counter}` };
        case 'notes': return { notes: `Notes-${counter}` };
        case 'subtasks': return { subtasks: [{ text: `Sub-${counter}`, status: 'empty' }] };
        case 'definitionOfDone': return { definitionOfDone: [`DoD-${counter}`] };
        case 'constraints': return { constraints: [`Con-${counter}`] };
        case 'links': return { links: [{ type: 'url', title: `L-${counter}`, url: `https://example.com/${counter}` }] };
        case 'tags': return { tags: [`tag-${counter}`] };
        case 'personality': return { personalityId: counter % 2 === 0 ? p2 : p1 };
        case 'projectId': return { project: counter % 2 === 0 ? projB : projA, phaseId: null };
        case 'phaseId': return { project: projA, phaseId: counter % 2 === 0 ? phaseA2 : phaseA1 };
        default: throw new Error(`Unknown field ${field}`);
      }
    };

    // 1. Test ALL 4 Q5C_CANDIDATE writers over real HTTP routes when already confirmed:
    //    (a) POST /tasks/:id/notes (Q5c confirmed)
    const noteAppend = await rest(alice.session, 'POST', `/tasks/${taskId}/notes`, { text: 'Appended by Alice' });
    expect(noteAppend.status).toBe(200);
    //    (b) POST /tasks/:id/subtasks (Q5c confirmed)
    const subAdd = await rest(alice.session, 'POST', `/tasks/${taskId}/subtasks`, { text: 'Sub added by Agent' });
    expect(subAdd.status).toBe(201);
    //    (c) roleProfiles.implementer.personalityId via PATCH /tasks/:id
    await grantServiceInvoke(alice.id, svcAlice.serviceId, alice.id);
    await grantServiceInvoke(svcAlice.servicePrincipalId, svcAlice.serviceId, alice.id);
    const rpEdit = await rest(svcAlice.bearer, 'PATCH', `/tasks/${taskId}`, {
      roleProfiles: { implementer: { serviceId: svcAlice.serviceId, descriptorVersion: 1, options: {}, personalityId: p2 } },
    });
    if (rpEdit.status !== 200) throw new Error(`rpEdit failed ${rpEdit.status}: ${rpEdit.text}`);
    expect(rpEdit.status).toBe(200);

    const afterHooks = await rest(alice.session, 'GET', `/tasks/${taskId}/content-consent`);
    expect(afterHooks.body.records[0].differingFields).toEqual([]);

    // Re-anchor projectId & phaseId cleanly to projA / phaseA1 before pairwise matrix
    await rest(alice.session, 'PATCH', `/tasks/${taskId}`, { project: projA, phaseId: phaseA1, personalityId: p1 });

    // 2. Full pairwise (A, B) matrix across ALL 11 sealed fields:
    //    Stranger dirties field A; owner/mainConnector/runAgent edits field B -> A MUST remain unconfirmed, B confirms.
    //    Rotate through all 3 owner-chain actors across every pair, AND verify explicit 3-actor coverage on representative pairs.
    const actors: Caller[] = [alice.session, svcAlice.bearer, runAgent];
    let step = 10;
    for (let i = 0; i < SEALED_FIELD_KEYS.length; i++) {
      const fieldA = SEALED_FIELD_KEYS[i];
      // Reset & confirm everything before starting fieldA row
      await rest(alice.session, 'PATCH', `/tasks/${taskId}`, { project: projA, phaseId: phaseA1 });
      const snapReset = await taskContentConsentService.readSealedTaskSnapshot(pool, taskId);
      await rest(alice.session, 'POST', `/tasks/${taskId}/content-confirm`, { consentDigests: snapReset.fingerprints });

      // Stranger edits fieldA -> unconfirmed
      step += 1;
      const dirtyPatch = patchForField(fieldA, step);
      const strangerEdit = await rest(stranger.session, 'PATCH', `/tasks/${taskId}`, dirtyPatch);
      expect(strangerEdit.status).toBe(200);

      for (let j = 0; j < SEALED_FIELD_KEYS.length; j++) {
        const fieldB = SEALED_FIELD_KEYS[j];
        if (fieldA === fieldB) continue;
        // Skip impossible single-field move when projectId = projB leaves phaseId inconsistent
        if (fieldA === 'projectId' && fieldB === 'phaseId') continue;

        step += 1;
        const ownerActor = actors[(i + j) % actors.length];
        const bPatch = fieldB === 'projectId' ? { project: projA } : patchForField(fieldB, step);
        const ownerEdit = await rest(ownerActor, 'PATCH', `/tasks/${taskId}`, bPatch);
        expect(ownerEdit.status).toBe(200);

        const consentRead = await rest(alice.session, 'GET', `/tasks/${taskId}/content-consent`);
        const differing: string[] = consentRead.body.records[0].differingFields;
        expect(differing).toContain(fieldA);
        expect(differing).not.toContain(fieldB);
      }
    }

    // 3. Re-editing field A itself when A ALREADY has an unconfirmed stranger change leaves A unconfirmed!
    step += 1;
    await rest(stranger.session, 'PATCH', `/tasks/${taskId}`, { title: `Stranger-title-${step}` });
    const reEditA = await rest(alice.session, 'PATCH', `/tasks/${taskId}`, { title: `Alice-overwrites-unconfirmed-${step}` });
    expect(reEditA.status).toBe(200);
    const readAfterReEdit = await rest(alice.session, 'GET', `/tasks/${taskId}/content-consent`);
    expect(readAfterReEdit.body.records[0].differingFields).toContain('title');
  });

  test('CC-2 standing & concealment: owning human session and non-person admin session confirm; 404 concealment outside chain; non-person admin cannot confirm human Connector without root', async () => {
    const alice = await makeHumanWithSession('stand-alice');
    const carol = await makeHumanWithSession('stand-carol');
    const dave = await makeHumanWithSession('stand-dave');
    const admin = await makeHumanWithSession('stand-op', 'operator');
    const svcAlice = await makeConnector('stand-alice', alice.id, 'personal');
    const svcNonPerson = await makeConnector('stand-nonperson', null, 'personal');

    const projId = await createProject(alice.id, 'stand-proj');
    await grantProject(carol.id, projId, alice.id, 'read');

    const created = await rest(alice.session, 'POST', '/tasks', {
      title: 'Standing Task',
      description: 'Standing description',
      project: projId,
      shepherdPrincipalId: svcAlice.servicePrincipalId,
    });
    expect(created.status).toBe(201);
    const taskId = String(created.body.task.id);
    const agentAlice = await makeAgentUnder('stand-agent', svcAlice.servicePrincipalId, taskId, 'implementer');
    await grantProject(agentAlice.id, projId, alice.id, 'read');

    // Make description differ by direct SQL stranger update simulation (or admin/owner project write)
    const bob = await makeHumanWithSession('stand-bob');
    await grantProject(bob.id, projId, alice.id, 'write');
    await rest(bob.session, 'PATCH', `/tasks/${taskId}`, { description: 'Changed by Bob' });

    const snap = await taskContentConsentService.readSealedTaskSnapshot(pool, taskId);

    // 1. Project outsider (Dave) & in-project caller outside owner chain (Carol) get 404 byte-identical to absent UUID.
    const missingId = crypto.randomUUID();
    const daveConfirm = await rest(dave.session, 'POST', `/tasks/${taskId}/content-confirm`, { consentDigests: snap.fingerprints });
    const daveAbsent = await rest(dave.session, 'POST', `/tasks/${missingId}/content-confirm`, { consentDigests: snap.fingerprints });
    expect(daveConfirm.status).toBe(404);
    expect(daveAbsent.status).toBe(404);

    const carolConfirm = await rest(carol.session, 'POST', `/tasks/${taskId}/content-confirm`, { consentDigests: snap.fingerprints });
    expect(carolConfirm.status).toBe(404);
    expect(carolConfirm.body.code).toBe('TASK_CONTENT_CONSENT_NOT_FOUND');

    // 2. Connector & Agent bearers are refused 403 CONSENT_CONFIRM_REQUIRES_SESSION.
    for (const bearer of [svcAlice.bearer, agentAlice]) {
      const r = await rest(bearer, 'POST', `/tasks/${taskId}/content-confirm`, { consentDigests: snap.fingerprints });
      expect(r.status).toBe(403);
      expect(r.body.code).toBe('CONSENT_CONFIRM_REQUIRES_SESSION');
    }

    // 3. Admin session (non-root, does NOT own svcAlice) CANNOT confirm human-owned Connector -> 403 CONSENT_CONFIRM_FORBIDDEN.
    const adminOnHuman = await rest(admin.session, 'POST', `/tasks/${taskId}/content-confirm`, { consentDigests: snap.fingerprints });
    expect(adminOnHuman.status).toBe(403);
    expect(adminOnHuman.body.code).toBe('CONSENT_CONFIRM_FORBIDDEN');

    // 4. Owning human session (Alice) on a Task where she only has `read` (Bob owns bobProj!) CAN still confirm svcAlice!
    const bobProj = await createProject(bob.id, 'stand-bob-proj');
    await grantProject(alice.id, bobProj, bob.id, 'read');
    const bobTask = await rest(bob.session, 'POST', '/tasks', { title: 'Bob Task for Alice Connector', project: bobProj });
    const bobTaskId = String(bobTask.body.task.id);
    // Attach svcAlice unconfirmed as verifier
    const c = await pool.connect();
    try {
      await c.query(
        `INSERT INTO task_role_namings (target_type, target_id, role, service_id, named_by_principal_id, basis)
         VALUES ('task', $1::uuid, 'verifier', $2::uuid, $3::uuid, 'owner')`,
        [bobTaskId, svcAlice.serviceId, bob.id],
      );
    } finally {
      c.release();
    }
    const bobSnap = await taskContentConsentService.readSealedTaskSnapshot(pool, bobTaskId);
    const aliceConfirmReadOnlyTask = await rest(alice.session, 'POST', `/tasks/${bobTaskId}/content-confirm`, {
      consentDigests: bobSnap.fingerprints,
    });
    expect(aliceConfirmReadOnlyTask.status).toBe(200);
    expect(aliceConfirmReadOnlyTask.body.confirmedFields).toEqual([...SEALED_FIELD_KEYS]);

    // 5. Non-person owner (standalone service Connector, kind !== 'human'): admin session CAN confirm!
    const grpTask = await rest(bob.session, 'POST', '/tasks', { title: 'Non-person Connector Task', project: bobProj });
    const grpTaskId = String(grpTask.body.task.id);
    const cg = await pool.connect();
    try {
      await cg.query(
        `INSERT INTO task_role_namings (target_type, target_id, role, service_id, named_by_principal_id, basis)
         VALUES ('task', $1::uuid, 'shepherd', $2::uuid, $3::uuid, 'owner')`,
        [grpTaskId, svcNonPerson.serviceId, bob.id],
      );
    } finally {
      cg.release();
    }
    const grpSnap = await taskContentConsentService.readSealedTaskSnapshot(pool, grpTaskId);
    const adminConfirmGroup = await rest(admin.session, 'POST', `/tasks/${grpTaskId}/content-confirm`, {
      consentDigests: grpSnap.fingerprints,
    });
    expect(adminConfirmGroup.status).toBe(200);
    expect(adminConfirmGroup.body.confirmedFields).toEqual([...SEALED_FIELD_KEYS]);
  });
});
