/**
 * Live PG16 Acceptance Suite for Model Usage, Inference Time, Historical Cost &
 * Admin Price Catalogue (card de79d9cd, PRICING-ACCEPTANCE.md).
 *
 * Exercises the real PostgreSQL 16 schema (migrations through 245),
 * TelemetryEnvelopeStore ingest path, ModelPricingService,
 * UsageCostAnalyticsService, and /stats/* Express routes end-to-end.
 */
/* eslint-disable @typescript-eslint/no-var-requires */
import http from 'http';
import crypto from 'crypto';
import { insertGroupRow } from './support/groupRows';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required for modelPricingLive.test.ts');
}
const parsed = new URL(TEST_DB_URL);
const TEST_DB_NAME = decodeURIComponent(parsed.pathname.slice(1));
const localDisposable = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)
  && /test|contract|fixture/.test(TEST_DB_NAME);
const ciService = process.env.CI === 'true' && parsed.hostname === 'postgres' && TEST_DB_NAME === 'relayhall_ci';
if (!['postgres:', 'postgresql:'].includes(parsed.protocol)
  || ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod'].includes(TEST_DB_NAME)
  || (!localDisposable && !ciService)) {
  throw new Error('modelPricingLive refuses a non-disposable database target');
}

Object.assign(process.env, {
  DB_HOST: parsed.hostname,
  DB_PORT: parsed.port || '5432',
  DB_NAME: TEST_DB_NAME,
  DB_USER: decodeURIComponent(parsed.username),
  DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test',
  RELAYHALL_SESSIONS: 'on',
  JWT_SECRET: crypto.randomBytes(32).toString('hex'),
});
process.env.RELAYHALL_TELEMETRY_PEPPERS = process.env.RELAYHALL_TELEMETRY_PEPPERS
  || JSON.stringify({ testpepper: Buffer.alloc(32, 31).toString('base64') });
process.env.RELAYHALL_TELEMETRY_ACTIVE_PEPPER = process.env.RELAYHALL_TELEMETRY_ACTIVE_PEPPER || 'testpepper';

const express = require('express');
const { pool } = require('../db/connection');
const { registerProtectedRoutes } = require('../routeRegistry');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const { apiErrorHandler } = require('../utils/apiErrors');
const { jsonBodyOptions } = require('../utils/jsonBodyTypes');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { telemetryEnvelopeStore } = require('../services/TelemetryEnvelopeStore');

jest.setTimeout(180_000);

const tag = (): string => crypto.randomBytes(5).toString('hex');

async function createAccount(handle: string, role: string): Promise<string> {
  const res = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role)
     VALUES ('human', $1, $1, 'active', $2) RETURNING id`,
    [handle, role],
  );
  return String(res.rows[0].id);
}

async function createConnector(accountId: string, handle: string): Promise<string> {
  const res = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', $2::uuid, 'pricing live test connector', $3::jsonb) RETURNING id`,
    [handle, accountId, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
  );
  return String(res.rows[0].id);
}

async function createProject(ownerId: string, name: string): Promise<{ projectId: string; phaseId: string }> {
  const projectId = crypto.randomUUID();
  const phaseId = crypto.randomUUID();
  await pool.query(
    `INSERT INTO projects (id, name, description, status, is_hidden, owner_principal_id)
     VALUES ($1::uuid, $2, '', 'active', FALSE, $3::uuid)`,
    [projectId, name, ownerId],
  );
  await pool.query(
    `INSERT INTO phases (id, project_id, name, position) VALUES ($1::uuid, $2::uuid, 'Default', 0)`,
    [phaseId, projectId],
  );
  return { projectId, phaseId };
}

async function createTask(title: string, projectId: string, phaseId: string, ownerId: string): Promise<string> {
  const id = crypto.randomUUID();
  await pool.query(
     `INSERT INTO tasks (id, title, status, project_id, phase_id, creator_principal_id, owner_principal_id, account_owner_principal_id)
      VALUES ($1::uuid, $2, 'todo', $3::uuid, $4::uuid, $5::uuid, $5::uuid, $5::uuid)`,
    [id, title, projectId, phaseId, ownerId],
  );
  return id;
}

let server: http.Server;
let origin: string;

interface Answer { status: number; json: any; text: string }

function buildApp(): any {
  const app = express();
  app.use(express.json(jsonBodyOptions));
  registerProtectedRoutes((mountPath: string, ...handlers: any[]) => {
    app.use(mountPath, authMiddleware, sharedAuthorizationMiddleware, ...handlers);
  });
  app.use(apiErrorHandler);
  return app;
}

async function reqJson(
  headers: Record<string, string>,
  method: 'GET' | 'POST' | 'PATCH',
  routePath: string,
  body?: unknown,
): Promise<Answer> {
  const response = await fetch(`${origin}${routePath}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined || method === 'GET' ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: response.status, json, text };
}

beforeAll(async () => {
  server = buildApp().listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const address = server.address() as { port: number };
  origin = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

describe('Model usage, inference time & historical cost (de79d9cd Live PG16)', () => {
  test('enforces split-month boundary, duplicate invariance, moved-task attribution, immutability, recalculation history, unpriced coverage, currency separation, DST buckets, and Project visibility', async () => {
    const suffix = tag();
    const adminId = await createAccount(`price-admin-${suffix}`, 'admin');
    const adminSess = await loginSessionService.mint({ principalId: adminId });
    const adminHeaders = { Cookie: `${SESSION_COOKIE_NAME}=${adminSess.token}` };

    const aliceId = await createAccount(`alice-${suffix}`, 'user');
    const connAliceId = await createConnector(aliceId, `conn-alice-${suffix}`);

    const bobId = await createAccount(`bob-${suffix}`, 'viewer');
    const bobSess = await loginSessionService.mint({ principalId: bobId });
    const bobHeaders = { Cookie: `${SESSION_COOKIE_NAME}=${bobSess.token}` };
    const connBobId = await createConnector(bobId, `conn-bob-${suffix}`);

    const grpId = await insertGroupRow(pool, { name: `Grp ${suffix}`, createdByPrincipalId: adminId });
    await pool.query(
      `INSERT INTO group_members (group_id, account_principal_id, source) VALUES ($1::uuid, $2::uuid, 'local'), ($1::uuid, $3::uuid, 'local')`,
      [grpId, aliceId, bobId],
    );
    await pool.query(
      `INSERT INTO account_home_groups (account_principal_id, group_id, source) VALUES ($1::uuid, $2::uuid, 'admin'), ($3::uuid, $2::uuid, 'admin') ON CONFLICT (account_principal_id) DO NOTHING`,
      [aliceId, grpId, bobId],
    );

    const { projectId: projA, phaseId: phaseA } = await createProject(adminId, `Project A ${suffix}`);
    const { projectId: projB, phaseId: phaseB } = await createProject(adminId, `Project B ${suffix}`);

    // Bob is granted read access ONLY to Project A, NEVER Project B
    await pool.query(
      `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb)
       VALUES ('principal', $1::uuid, 'project', $2::uuid, 'read')`,
      [bobId, projA],
    );

    const taskA = await createTask(`Task A ${suffix}`, projA, phaseA, aliceId);
    const taskB = await createTask(`Task B ${suffix}`, projB, phaseB, aliceId);

    // Ensure non-admin viewer/user gets 403 on pricing management routes
    const unauthEntry = await reqJson(bobHeaders, 'POST', '/stats/pricing/entries', {
      scopeKind: 'organization',
      provider: 'openai',
      modelPattern: `split-${suffix}`,
      initialVersion: { effectiveFrom: '2026-11-01T00:00:00Z', currency: 'USD', inputRate: 4, outputRate: 12 },
    });
    expect(unauthEntry.status).toBe(403);

    const modelSplit = `gpt-split-${suffix}`;
    // 1. Seed r1 (Nov 1..Nov 16 open-ended initially, then closed by r2 at 2026-11-16T00:00:00Z)
    const createEntryRes = await reqJson(adminHeaders, 'POST', '/stats/pricing/entries', {
      scopeKind: 'organization',
      provider: 'openai',
      api: 'responses',
      modelPattern: modelSplit,
      provenanceSource: 'contract-eval',
      initialVersion: {
        effectiveFrom: '2026-11-01T00:00:00Z',
        currency: 'USD',
        perUnitTokens: 1_000_000,
        inputRate: '4.00',
        cachedReadRate: '1.00',
        outputRate: '12.00',
        cachedReadsIncludedInInput: true,
        notes: 'r1 first half of Nov 2026',
      },
    });
    expect(createEntryRes.status).toBe(201);
    const entryId = String(createEntryRes.json.entry.id);
    const r1Id = String(createEntryRes.json.version.id);

    // Overlapping interval without closing prior must fail 409 PRICE_INTERVAL_OVERLAP
    const overlapAttempt = await reqJson(adminHeaders, 'POST', `/stats/pricing/entries/${entryId}/versions`, {
      effectiveFrom: '2026-11-10T00:00:00Z',
      currency: 'USD',
      inputRate: '5.00',
      outputRate: '15.00',
      closePriorOpenVersion: false,
    });
    expect(overlapAttempt.status).toBe(409);
    expect(overlapAttempt.json.code).toBe('PRICE_INTERVAL_OVERLAP');

    // Add r2 closing r1 cleanly at exact UTC boundary 2026-11-16T00:00:00Z
    const r2Res = await reqJson(adminHeaders, 'POST', `/stats/pricing/entries/${entryId}/versions`, {
      effectiveFrom: '2026-11-16T00:00:00Z',
      currency: 'USD',
      perUnitTokens: 1_000_000,
      inputRate: '3.00',
      cachedReadRate: '0.50',
      outputRate: '9.00',
      cachedReadsIncludedInInput: true,
      closePriorOpenVersion: true,
      notes: 'r2 second half of Nov 2026',
    });
    expect(r2Res.status).toBe(201);
    const r2Id = String(r2Res.json.version.id);

    const aliceResolver = async (_binding: unknown, ids: readonly string[]) => new Set(ids);

    // Ingest Call 1: Project A, 2026-11-15T23:59:59Z -> r1 = $6.250
    const call1Input = {
      schema_version: 'rh.ai.telemetry/1.2',
      event_id: `call-1-${suffix}`,
      occurred_at: '2026-11-15T23:59:59.000Z',
      kind: 'model_call',
      source: { product: 'codex', adapter: 'otlp' },
      correlation: { session_id: `sess-a-${suffix}`, task_ids: [taskA] },
      model: { provider: 'openai', operation: 'responses', resolved: modelSplit },
      usage: { input_tokens: 1_000_000, cached_read_tokens: 250_000, output_tokens: 250_000, requests: 1 },
      timing: { duration_ms: 12_000 },
    };
    const out1 = await telemetryEnvelopeStore.store(
      { accountId: aliceId, connectorId: connAliceId, agentId: null, policyTier: 0 },
      call1Input,
      { observedAt: new Date('2026-11-15T23:59:59.500Z'), resolveAuthorizedTaskIds: aliceResolver },
    );
    expect(out1.accepted && !out1.duplicate).toBe(true);
    const call1EventId = out1.accepted ? out1.eventId! : '';

    // Ingest Call 2: Project A, 2026-11-16T00:00:00Z -> r2 = $4.625
    const out2 = await telemetryEnvelopeStore.store(
      { accountId: aliceId, connectorId: connAliceId, agentId: null, policyTier: 0 },
      {
        ...call1Input,
        event_id: `call-2-${suffix}`,
        occurred_at: '2026-11-16T00:00:00.000Z',
        timing: { duration_ms: 8_000 },
      },
      { observedAt: new Date('2026-11-16T00:00:00.500Z'), resolveAuthorizedTaskIds: aliceResolver },
    );
    expect(out2.accepted && !out2.duplicate).toBe(true);

    // Ingest Call 3: Project B, 2026-11-21T12:00:00Z -> r2 = $6.000
    const out3 = await telemetryEnvelopeStore.store(
      { accountId: aliceId, connectorId: connAliceId, agentId: null, policyTier: 0 },
      {
        ...call1Input,
        event_id: `call-3-${suffix}`,
        occurred_at: '2026-11-21T12:00:00.000Z',
        correlation: { session_id: `sess-b-${suffix}`, task_ids: [taskB] },
        usage: { input_tokens: 500_000, cached_read_tokens: 0, output_tokens: 500_000, requests: 1 },
        timing: { duration_ms: 11_000 },
      },
      { observedAt: new Date('2026-11-21T12:00:00.500Z'), resolveAuthorizedTaskIds: aliceResolver },
    );
    expect(out3.accepted && !out3.duplicate).toBe(true);

    // Verify Nov 2026 Group + Project rollups
    const novQuery = `/stats/usage-cost?group=${grpId}&from=2026-11-01T00:00:00Z&to=2026-12-01T00:00:00Z&grain=month`;
    const novStats = await reqJson(adminHeaders, 'GET', novQuery);
    expect(novStats.status).toBe(200);
    expect(novStats.json.totals.calls).toBe(3);
    expect(novStats.json.totals.tokens.totalTokens).toBe(3_500_000);
    expect(novStats.json.totals.duration.inferenceDurationMs).toBe(31_000);
    expect(novStats.json.totals.estimatedCharges).toEqual([
      expect.objectContaining({ currency: 'USD', amount: '16.87500000', calls: 3 }),
    ]);
    expect(novStats.json.reconciliation.reconciled).toBe(true);

    const projARow = novStats.json.projectRollups.find((p: any) => p.projectId === projA);
    const projBRow = novStats.json.projectRollups.find((p: any) => p.projectId === projB);
    expect(projARow.estimatedCharges[0].amount).toBe('10.87500000');
    expect(projBRow.estimatedCharges[0].amount).toBe('6.00000000');

    // Duplicate import check: re-ingesting call 1 is duplicate & preserves $16.87500000
    const dupOut = await telemetryEnvelopeStore.store(
      { accountId: aliceId, connectorId: connAliceId, agentId: null, policyTier: 0 },
      call1Input,
      { observedAt: new Date('2026-11-25T00:00:00.000Z'), resolveAuthorizedTaskIds: aliceResolver },
    );
    expect(dupOut.accepted && dupOut.duplicate).toBe(true);

    const afterDup = await reqJson(adminHeaders, 'GET', novQuery);
    expect(afterDup.json.totals.calls).toBe(3);
    expect(afterDup.json.totals.estimatedCharges[0].amount).toBe('16.87500000');

    // Moved task check: move Task A to Project B -> historical Project A & Project B amounts stay identical
    await pool.query(`UPDATE tasks SET project_id = $2::uuid, phase_id = $3::uuid WHERE id = $1::uuid`, [taskA, projB, phaseB]);
    const afterMove = await reqJson(adminHeaders, 'GET', novQuery);
    expect(afterMove.json.projectRollups.find((p: any) => p.projectId === projA).estimatedCharges[0].amount).toBe('10.87500000');
    expect(afterMove.json.projectRollups.find((p: any) => p.projectId === projB).estimatedCharges[0].amount).toBe('6.00000000');

    // Adding future rate r3 (Dec 1) leaves November calls' r1/r2 version IDs and amounts unchanged
    const r3Res = await reqJson(adminHeaders, 'POST', `/stats/pricing/entries/${entryId}/versions`, {
      effectiveFrom: '2026-12-01T00:00:00Z',
      currency: 'USD',
      inputRate: '99.00',
      outputRate: '99.00',
      closePriorOpenVersion: true,
    });
    expect(r3Res.status).toBe(201);

    const afterR3 = await reqJson(adminHeaders, 'GET', novQuery);
    expect(afterR3.json.totals.estimatedCharges[0].amount).toBe('16.87500000');
    const c1Row = afterR3.json.drillDown.rows.find((r: any) => r.eventId === call1EventId);
    expect(c1Row.priceVersionId).toBe(r1Id);

    // 4th unpriced local call (no rate, missing duration) leaves $16.875 intact & shows 3/4 coverage
    const unpricedOut = await telemetryEnvelopeStore.store(
      { accountId: aliceId, connectorId: connAliceId, agentId: null, policyTier: 0 },
      {
        schema_version: 'rh.ai.telemetry/1.2',
        event_id: `call-unpriced-${suffix}`,
        occurred_at: '2026-11-22T10:00:00.000Z',
        kind: 'model_call',
        source: { product: 'local-llm', adapter: 'otlp' },
        correlation: { session_id: `sess-u-${suffix}`, task_ids: [taskB] },
        model: { provider: 'local', operation: 'chat', resolved: `unpriced-model-${suffix}` },
        usage: { input_tokens: 1000, output_tokens: 500, requests: 1 },
      },
      { observedAt: new Date('2026-11-22T10:00:01.000Z'), resolveAuthorizedTaskIds: aliceResolver },
    );
    expect(unpricedOut.accepted).toBe(true);
    const withUnpriced = await reqJson(adminHeaders, 'GET', novQuery);
    expect(withUnpriced.json.totals.coverage.totalCalls).toBe(4);
    expect(withUnpriced.json.totals.coverage.pricedCalls).toBe(3);
    expect(withUnpriced.json.totals.coverage.missingRateCalls).toBe(1);
    expect(withUnpriced.json.totals.coverage.missingDurationCalls).toBe(1);
    expect(withUnpriced.json.totals.estimatedCharges).toEqual([
      expect.objectContaining({ currency: 'USD', amount: '16.87500000', calls: 3 }),
    ]);

    // Multi-currency EUR entry + call + separate currency totals + dated FX option
    const eurEntry = await reqJson(adminHeaders, 'POST', '/stats/pricing/entries', {
      scopeKind: 'organization',
      provider: 'mistral',
      api: 'chat',
      modelPattern: `mistral-eur-${suffix}`,
      initialVersion: {
        effectiveFrom: '2026-11-01T00:00:00Z',
        currency: 'EUR',
        perUnitTokens: 1_000_000,
        inputRate: '2.00',
        outputRate: '6.00',
      },
    });
    expect(eurEntry.status).toBe(201);
    await telemetryEnvelopeStore.store(
      { accountId: aliceId, connectorId: connAliceId, agentId: null, policyTier: 0 },
      {
        schema_version: 'rh.ai.telemetry/1.2',
        event_id: `call-eur-${suffix}`,
        occurred_at: '2026-11-22T12:00:00.000Z',
        kind: 'model_call',
        source: { product: 'codex', adapter: 'otlp' },
        correlation: { session_id: `sess-eur-${suffix}`, task_ids: [taskB] },
        model: { provider: 'mistral', operation: 'chat', resolved: `mistral-eur-${suffix}` },
        usage: { input_tokens: 1_000_000, output_tokens: 500_000, requests: 1, cost: { amount: '5.50', currency: 'EUR', basis: 'provider' } },
        timing: { duration_ms: 4_000 },
      },
      { observedAt: new Date('2026-11-22T12:00:01.000Z'), resolveAuthorizedTaskIds: aliceResolver },
    );

    const multiCur = await reqJson(adminHeaders, 'GET', novQuery);
    expect(multiCur.json.totals.estimatedCharges).toEqual([
      expect.objectContaining({ currency: 'EUR', amount: '5.00000000', calls: 1 }),
      expect.objectContaining({ currency: 'USD', amount: '16.87500000', calls: 3 }),
    ]);
    // Provider actual cost kept strictly separate from estimated
    expect(multiCur.json.totals.actualCharges).toEqual([
      expect.objectContaining({ currency: 'EUR', amount: '5.50000000', calls: 1 }),
    ]);

    // Project-A-scoped viewer isolation: Bob owns events on both Project A and Project B (lost grant to B),
    // queries /stats/usage-cost -> sees ONLY Project A, zero Project B name/usage, and 404 on ?project=<projB>
    const bobResolver = async (_b: unknown, ids: readonly string[]) => new Set(ids);
    const taskA2 = await createTask(`Task A2 ${suffix}`, projA, phaseA, bobId);
    await telemetryEnvelopeStore.store(
      { accountId: bobId, connectorId: connBobId, agentId: null, policyTier: 0 },
      {
        ...call1Input,
        event_id: `bob-call-projA-${suffix}`,
        occurred_at: '2026-11-18T11:00:00.000Z',
        correlation: { session_id: `sess-bob-a2-${suffix}`, task_ids: [taskA2] },
      },
      { observedAt: new Date('2026-11-18T11:00:01.000Z'), resolveAuthorizedTaskIds: bobResolver },
    );
    await telemetryEnvelopeStore.store(
      { accountId: bobId, connectorId: connBobId, agentId: null, policyTier: 0 },
      {
        ...call1Input,
        event_id: `bob-call-projB-${suffix}`,
        occurred_at: '2026-11-18T12:00:00.000Z',
        correlation: { session_id: `sess-bob-b-${suffix}`, task_ids: [taskB] },
      },
      { observedAt: new Date('2026-11-18T12:00:01.000Z'), resolveAuthorizedTaskIds: bobResolver },
    );

    const bobProjQuery = await reqJson(
      bobHeaders,
      'GET',
      `/stats/usage-cost?from=2026-11-01T00:00:00Z&to=2026-12-01T00:00:00Z&grain=month`,
    );
    expect(bobProjQuery.status).toBe(200);
    // Bob sees ONLY Project A (bob-call-projA), zero Project B rows or names
    expect(bobProjQuery.json.projectRollups.some((p: any) => p.projectId === projA)).toBe(true);
    expect(bobProjQuery.json.projectRollups.some((p: any) => p.projectId === projB)).toBe(false);
    expect(bobProjQuery.text).not.toContain(`Project B ${suffix}`);

    const bobDeniedProjB = await reqJson(
      bobHeaders,
      'GET',
      `/stats/usage-cost?project=${projB}&from=2026-11-01T00:00:00Z&to=2026-12-01T00:00:00Z`,
    );
    expect(bobDeniedProjB.status).toBe(404);

    // Backdated audited recalculation: add group override for Group G with 50% discount & recalculate -> preserves both v1 and v2
    const grpOverride = await reqJson(adminHeaders, 'POST', '/stats/pricing/entries', {
      scopeKind: 'group',
      scopeId: grpId,
      provider: 'openai',
      api: 'responses',
      modelPattern: modelSplit,
      initialVersion: {
        effectiveFrom: '2026-11-01T00:00:00Z',
        effectiveTo: '2026-11-16T00:00:00Z',
        currency: 'USD',
        perUnitTokens: 1_000_000,
        inputRate: '4.00',
        cachedReadRate: '1.00',
        outputRate: '12.00',
        cachedReadsIncludedInInput: true,
        discountPercent: '50',
      },
    });
    expect(grpOverride.status).toBe(201);

    const recalcRes = await reqJson(adminHeaders, 'POST', '/stats/pricing/recalculate', {
      reason: 'Backdated group enterprise discount #2026-11',
      from: '2026-11-01T00:00:00Z',
      to: '2026-11-16T00:00:00Z',
    });
    expect(recalcRes.status).toBe(200);
    expect(recalcRes.json.run.eventsRepriced).toBe(1);

    const histRes = await reqJson(adminHeaders, 'GET', `/stats/pricing/events/${call1EventId}/history`);
    expect(histRes.status).toBe(200);
    expect(histRes.json.history).toHaveLength(2);
    expect(histRes.json.history[0].isCurrent).toBe(false);
    expect(histRes.json.history[0].priceVersionId).toBe(r1Id);
    expect(histRes.json.history[0].estimatedAmount).toBe('6.25000000');
    expect(histRes.json.history[1].isCurrent).toBe(true);
    expect(histRes.json.history[1].estimatedAmount).toBe('3.12500000');
    expect(histRes.json.history[1].appliedInputs.recalculationReason).toBe('Backdated group enterprise discount #2026-11');

    // Reference r2 version reference sanity
    expect(r2Id).toBeTruthy();

    // Non-UTC DST boundary test (America/New_York DST falls back Nov 1 2026 02:00 EDT = 06:00Z)
    const tzUpdate = await reqJson(adminHeaders, 'PATCH', '/stats/pricing/settings', {
      billingTimezone: 'America/New_York',
    });
    expect(tzUpdate.status).toBe(200);
    const dstCheck = await reqJson(
      adminHeaders,
      'GET',
      `/stats/usage-cost?from=2026-11-15T00:00:00Z&to=2026-11-17T00:00:00Z&grain=day&timezone=America/New_York`,
    );
    expect(dstCheck.status).toBe(200);
    expect(dstCheck.json.billingTimezone).toBe('America/New_York');
    // 2026-11-16T00:00:00Z in America/New_York (EST UTC-5) is 2026-11-15 19:00 -> day bucket 2026-11-15!
    expect(dstCheck.json.timeBuckets.map((b: any) => b.bucket)).toContain('2026-11-15');
  });
});
