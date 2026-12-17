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
const { mergeDurationIntervalsMs, usageCostAnalyticsService } = require('../services/UsageCostAnalyticsService');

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

  test('backfills historical session_events with null-binding safety and exposes recordedFrom and pendingBackfillCount', async () => {
    const suffix = tag();
    const acctId = await createAccount(`hist-acct-${suffix}`, 'viewer');
    const sess = await loginSessionService.mint({ principalId: acctId });
    const acctHeaders = { Cookie: `${SESSION_COOKIE_NAME}=${sess.token}` };
    const connId = await createConnector(acctId, `hist-conn-${suffix}`);

    const nullEvtId = crypto.randomUUID();
    const histEvtId = crypto.randomUUID();
    const nullHash = crypto.createHash('sha256').update(`null-${suffix}`).digest('hex');
    const histHash = crypto.createHash('sha256').update(`hist-${suffix}`).digest('hex');

    // Insert an unattributable event (account_id IS NULL) and an older attributable event directly into session_events
    await pool.query(
      `INSERT INTO session_events (
         event_id, attempt_id, source, source_instance, stream_generation,
         event_kind, source_occurred_at, observed_at, payload, payload_hash,
         redaction_policy_version, idempotency_key, account_id, connector_id,
         source_product, policy_tier
       ) VALUES
       ($1::uuid, NULL, 'otlp', 'inst-1', 'gen-1', 'model_call', '2026-10-01T00:00:00Z', '2026-10-01T00:00:01Z', $2::jsonb, $3, 'tier0', $4, NULL, NULL, 'claude-code', 0),
       ($5::uuid, NULL, 'otlp', 'inst-1', 'gen-1', 'model_call', '2026-10-05T08:00:00Z', '2026-10-05T08:00:01Z', $6::jsonb, $7, 'tier0', $8, $9::uuid, $10::uuid, 'claude-code', 0)`,
      [
        nullEvtId,
        JSON.stringify({ model: { provider: 'anthropic', resolved: `hist-model-${suffix}` }, usage: { input_tokens: 10, output_tokens: 5 } }),
        nullHash,
        `idem-null-${suffix}`,
        histEvtId,
        JSON.stringify({ model: { provider: 'anthropic', resolved: `hist-model-${suffix}` }, usage: { input_tokens: 200, output_tokens: 50 }, duration_ms: 900 }),
        histHash,
        `idem-hist-${suffix}`,
        acctId,
        connId,
      ],
    );

    const beforeRes = await reqJson(
      acctHeaders,
      'GET',
      '/stats/usage-cost?from=2026-09-01T00:00:00Z&to=2026-12-01T00:00:00Z&grain=month',
    );
    expect(beforeRes.status).toBe(200);
    expect(beforeRes.json.pendingBackfillCount).toBe(1);
    expect(beforeRes.json.recordedFrom).toBeNull();

    const firstSweep = await usageCostAnalyticsService.sweepBackfillBatches(1, 4);
    expect(firstSweep).toBeGreaterThanOrEqual(1);
    // Second sweep must skip the null-account row cleanly and insert 0
    const secondSweep = await usageCostAnalyticsService.sweepBackfillBatches(1, 4);
    expect(secondSweep).toBe(0);

    const afterRes = await reqJson(
      acctHeaders,
      'GET',
      '/stats/usage-cost?from=2026-09-01T00:00:00Z&to=2026-12-01T00:00:00Z&grain=month',
    );
    expect(afterRes.status).toBe(200);
    expect(afterRes.json.pendingBackfillCount).toBe(0);
    expect(afterRes.json.recordedFrom).toBe('2026-10-05T08:00:00.000Z');
    expect(afterRes.json.totals.calls).toBe(1);
  });

  test('verifies POST /stats/pricing/preview dry-run and non-admin 403, usage-cost and recalculation pagination, and cross-endpoint Work vs Usage & Cost scoping parity', async () => {
    const suffix = tag();
    const adminId = await createAccount(`prev-admin-${suffix}`, 'admin');
    const adminSess = await loginSessionService.mint({ principalId: adminId });
    const adminHeaders = { Cookie: `${SESSION_COOKIE_NAME}=${adminSess.token}` };

    const aliceId = await createAccount(`prev-alice-${suffix}`, 'user');
    const connAliceId = await createConnector(aliceId, `prev-conn-a-${suffix}`);

    const bobId = await createAccount(`prev-bob-${suffix}`, 'viewer');
    const bobSess = await loginSessionService.mint({ principalId: bobId });
    const bobHeaders = { Cookie: `${SESSION_COOKIE_NAME}=${bobSess.token}` };
    const connBobId = await createConnector(bobId, `prev-conn-b-${suffix}`);

    const grpId = await insertGroupRow(pool, { name: `PrevGrp ${suffix}`, createdByPrincipalId: adminId });
    await pool.query(
      `INSERT INTO group_members (group_id, account_principal_id, source) VALUES ($1::uuid, $2::uuid, 'local'), ($1::uuid, $3::uuid, 'local')`,
      [grpId, aliceId, bobId],
    );
    await pool.query(
      `INSERT INTO account_home_groups (account_principal_id, group_id, source) VALUES ($1::uuid, $2::uuid, 'admin'), ($3::uuid, $2::uuid, 'admin') ON CONFLICT (account_principal_id) DO NOTHING`,
      [aliceId, grpId, bobId],
    );

    const { projectId: projA, phaseId: phaseA } = await createProject(adminId, `Preview Project A ${suffix}`);
    const { projectId: projB, phaseId: phaseB } = await createProject(adminId, `Preview Project B ${suffix}`);
    await pool.query(
      `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb)
       VALUES ('principal', $1::uuid, 'project', $2::uuid, 'read')`,
      [bobId, projA],
    );

    const taskAliceA = await createTask(`Alice Task A ${suffix}`, projA, phaseA, aliceId);
    const taskBobA = await createTask(`Bob Task A ${suffix}`, projA, phaseA, bobId);
    const taskBobB = await createTask(`Bob Task B ${suffix}`, projB, phaseB, bobId);

    const nowMs = Date.now();
    const t0 = new Date(nowMs - 2 * 60 * 60 * 1000).toISOString();
    const t1 = new Date(nowMs - 90 * 60 * 1000).toISOString();
    const t2 = new Date(nowMs - 60 * 60 * 1000).toISOString();
    const t3 = new Date(nowMs - 30 * 60 * 1000).toISOString();
    const t4 = new Date(nowMs - 15 * 60 * 1000).toISOString();
    const winStartIso = new Date(nowMs - 3 * 60 * 60 * 1000).toISOString();
    const winEndIso = new Date(nowMs + 5 * 60 * 1000).toISOString();

    await pool.query(
      `UPDATE tasks SET status = 'completed', completed_at = $2::timestamptz WHERE id = $1::uuid`,
      [taskBobA, t2],
    );
    await pool.query(
      `UPDATE tasks SET status = 'completed', completed_at = $2::timestamptz WHERE id = $1::uuid`,
      [taskBobB, t3],
    );

    const previewModel = `gpt-preview-${suffix}`;
    const unpricedModel = `local-unpriced-${suffix}`;

    const entryRes = await reqJson(adminHeaders, 'POST', '/stats/pricing/entries', {
      scopeKind: 'organization',
      provider: 'openai',
      api: 'responses',
      modelPattern: previewModel,
      initialVersion: {
        effectiveFrom: winStartIso,
        currency: 'USD',
        perUnitTokens: 1_000_000,
        inputRate: '4.00',
        outputRate: '12.00',
      },
    });
    expect(entryRes.status).toBe(201);
    const entryId = String(entryRes.json.entry.id);

    const resolver = async (_binding: unknown, ids: readonly string[]) => new Set(ids);

    // Seed 1 priced call for Alice on Project A ($4.00 * 1M + $12.00 * 0.25M = $7.00000000)
    const alicePricedInput = {
      schema_version: 'rh.ai.telemetry/1.2',
      event_id: `prev-alice-1-${suffix}`,
      occurred_at: t1,
      kind: 'model_call',
      source: { product: 'codex', adapter: 'otlp' },
      correlation: { session_id: `prev-sess-a1-${suffix}`, task_ids: [taskAliceA] },
      model: { provider: 'openai', operation: 'responses', resolved: previewModel },
      usage: { input_tokens: 1_000_000, output_tokens: 250_000, requests: 1 },
      timing: { duration_ms: 4_000 },
    };
    const outAlice1 = await telemetryEnvelopeStore.store(
      { accountId: aliceId, connectorId: connAliceId, agentId: null, policyTier: 0 },
      alicePricedInput,
      { observedAt: new Date(t1), resolveAuthorizedTaskIds: resolver },
    );
    expect(outAlice1.accepted && !outAlice1.duplicate).toBe(true);

    // Replay duplicate event -> must remain single-counted everywhere
    const outAliceDup = await telemetryEnvelopeStore.store(
      { accountId: aliceId, connectorId: connAliceId, agentId: null, policyTier: 0 },
      alicePricedInput,
      { observedAt: new Date(t2), resolveAuthorizedTaskIds: resolver },
    );
    expect(outAliceDup.accepted && outAliceDup.duplicate).toBe(true);

    // Seed 1 unpriced call for Alice on Project A
    const outAlice2 = await telemetryEnvelopeStore.store(
      { accountId: aliceId, connectorId: connAliceId, agentId: null, policyTier: 0 },
      {
        schema_version: 'rh.ai.telemetry/1.2',
        event_id: `prev-alice-2-${suffix}`,
        occurred_at: t2,
        kind: 'model_call',
        source: { product: 'local-llm', adapter: 'otlp' },
        correlation: { session_id: `prev-sess-a2-${suffix}`, task_ids: [taskAliceA] },
        model: { provider: 'local', operation: 'chat', resolved: unpricedModel },
        usage: { input_tokens: 500_000, output_tokens: 500_000, requests: 1 },
        timing: { duration_ms: 2_000 },
      },
      { observedAt: new Date(t2), resolveAuthorizedTaskIds: resolver },
    );
    expect(outAlice2.accepted && !outAlice2.duplicate).toBe(true);

    // Seed 2 calls for Bob: one on readable Project A, one on unreadable Project B
    const outBobA = await telemetryEnvelopeStore.store(
      { accountId: bobId, connectorId: connBobId, agentId: null, policyTier: 0 },
      {
        ...alicePricedInput,
        event_id: `prev-bob-a-${suffix}`,
        occurred_at: t3,
        correlation: { session_id: `prev-sess-ba-${suffix}`, task_ids: [taskBobA] },
        usage: { input_tokens: 250_000, output_tokens: 0, requests: 1 },
      },
      { observedAt: new Date(t3), resolveAuthorizedTaskIds: resolver },
    );
    expect(outBobA.accepted && !outBobA.duplicate).toBe(true);

    const outBobB = await telemetryEnvelopeStore.store(
      { accountId: bobId, connectorId: connBobId, agentId: null, policyTier: 0 },
      {
        ...alicePricedInput,
        event_id: `prev-bob-b-${suffix}`,
        occurred_at: t4,
        correlation: { session_id: `prev-sess-bb-${suffix}`, task_ids: [taskBobB] },
        usage: { input_tokens: 500_000, output_tokens: 0, requests: 1 },
      },
      { observedAt: new Date(t4), resolveAuthorizedTaskIds: resolver },
    );
    expect(outBobB.accepted && !outBobB.duplicate).toBe(true);

    // 1. POST /stats/pricing/preview: non-admin receives 403; admin gets dry-run preview with 0 DB mutations
    const nonAdminPreview = await reqJson(bobHeaders, 'POST', '/stats/pricing/preview', {
      entryId,
      version: { effectiveFrom: winStartIso, currency: 'USD', inputRate: '2.00', outputRate: '6.00' },
      from: winStartIso,
      to: winEndIso,
    });
    expect(nonAdminPreview.status).toBe(403);
    expect(nonAdminPreview.json.code).toBe('FORBIDDEN');

    const countRows = async () => {
      const [verCnt, estCnt, runCnt] = await Promise.all([
        pool.query('SELECT COUNT(*)::int AS cnt FROM model_price_versions'),
        pool.query('SELECT COUNT(*)::int AS cnt FROM telemetry_event_price_estimates'),
        pool.query('SELECT COUNT(*)::int AS cnt FROM model_price_recalculation_runs'),
      ]);
      return {
        versions: Number(verCnt.rows[0].cnt),
        estimates: Number(estCnt.rows[0].cnt),
        runs: Number(runCnt.rows[0].cnt),
      };
    };
    const beforeCounts = await countRows();

    const adminPreviewExisting = await reqJson(adminHeaders, 'POST', '/stats/pricing/preview', {
      entryId,
      version: {
        effectiveFrom: t0,
        currency: 'USD',
        perUnitTokens: 1_000_000,
        inputRate: '2.00',
        outputRate: '6.00',
        closePriorOpenVersion: true,
      },
      from: winStartIso,
      to: winEndIso,
    });
    expect(adminPreviewExisting.status).toBe(200);
    expect(adminPreviewExisting.json.preview.evaluatedEvents).toBe(3);
    expect(adminPreviewExisting.json.preview.changedEvents).toBe(3);
    expect(adminPreviewExisting.json.preview.currentTotalsByCurrency).toEqual({ USD: '10.00000000' });
    expect(adminPreviewExisting.json.preview.proposedTotalsByCurrency).toEqual({ USD: '5.00000000' });
    expect(adminPreviewExisting.json.preview.samples.length).toBe(3);

    const adminPreviewNew = await reqJson(adminHeaders, 'POST', '/stats/pricing/preview', {
      provider: 'local',
      api: 'chat',
      modelPattern: unpricedModel,
      version: {
        effectiveFrom: winStartIso,
        currency: 'USD',
        perUnitTokens: 1_000_000,
        inputRate: '2.00',
        outputRate: '4.00',
      },
      from: winStartIso,
      to: winEndIso,
    });
    expect(adminPreviewNew.status).toBe(200);
    expect(adminPreviewNew.json.preview.evaluatedEvents).toBe(1);
    expect(adminPreviewNew.json.preview.newlyPricedEvents).toBe(1);
    expect(adminPreviewNew.json.preview.currentTotalsByCurrency).toEqual({});
    expect(adminPreviewNew.json.preview.proposedTotalsByCurrency).toEqual({ USD: '3.00000000' });
    expect(adminPreviewNew.json.preview.samples[0].beforeStatus).toBe('missing_rate');
    expect(adminPreviewNew.json.preview.samples[0].afterStatus).toBe('priced');

    expect(await countRows()).toEqual(beforeCounts);

    // 2. Multi-page /stats/usage-cost?page=&pageSize= & /stats/pricing/recalculations?limit=&offset=
    const page1 = await reqJson(
      adminHeaders,
      'GET',
      `/stats/usage-cost?group=${grpId}&from=${winStartIso}&to=${winEndIso}&grain=day&page=1&pageSize=2`,
    );
    const page2 = await reqJson(
      adminHeaders,
      'GET',
      `/stats/usage-cost?group=${grpId}&from=${winStartIso}&to=${winEndIso}&grain=day&page=2&pageSize=2`,
    );
    const page3 = await reqJson(
      adminHeaders,
      'GET',
      `/stats/usage-cost?group=${grpId}&from=${winStartIso}&to=${winEndIso}&grain=day&page=3&pageSize=2`,
    );
    expect([page1.status, page2.status, page3.status]).toEqual([200, 200, 200]);
    expect(page1.json.drillDown).toMatchObject({ page: 1, pageSize: 2, totalRows: 4, totalPages: 2 });
    expect(page2.json.drillDown).toMatchObject({ page: 2, pageSize: 2, totalRows: 4, totalPages: 2 });
    expect(page3.json.drillDown).toMatchObject({ page: 3, pageSize: 2, totalRows: 4, totalPages: 2, rows: [] });
    expect(page1.json.drillDown.rows).toHaveLength(2);
    expect(page2.json.drillDown.rows).toHaveLength(2);
    const p1Events = page1.json.drillDown.rows.map((r: any) => r.eventId);
    const p2Events = page2.json.drillDown.rows.map((r: any) => r.eventId);
    expect(new Set([...p1Events, ...p2Events]).size).toBe(4);
    expect(page1.json.totals.calls).toBe(4);
    expect(page2.json.totals.calls).toBe(4);

    const badPage = await reqJson(adminHeaders, 'GET', `/stats/usage-cost?page=0&pageSize=2`);
    expect(badPage.status).toBe(400);

    // Recalculations list pagination (limit/offset) + non-admin 403
    const recalcOne = await reqJson(adminHeaders, 'POST', '/stats/pricing/recalculate', {
      reason: `Preview pagination alpha ${suffix}`,
      from: winStartIso,
      to: winEndIso,
      model: previewModel,
    });
    const recalcTwo = await reqJson(adminHeaders, 'POST', '/stats/pricing/recalculate', {
      reason: `Preview pagination beta ${suffix}`,
      from: winStartIso,
      to: winEndIso,
      model: unpricedModel,
    });
    expect([recalcOne.status, recalcTwo.status]).toEqual([200, 200]);

    const nonAdminRecalcList = await reqJson(bobHeaders, 'GET', '/stats/pricing/recalculations?limit=1&offset=0');
    expect(nonAdminRecalcList.status).toBe(403);

    const recPage0 = await reqJson(adminHeaders, 'GET', '/stats/pricing/recalculations?limit=1&offset=0');
    const recPage1 = await reqJson(adminHeaders, 'GET', '/stats/pricing/recalculations?limit=1&offset=1');
    const recBoth = await reqJson(adminHeaders, 'GET', '/stats/pricing/recalculations?limit=2&offset=0');
    expect([recPage0.status, recPage1.status, recBoth.status]).toEqual([200, 200, 200]);
    expect(recPage0.json.runs).toHaveLength(1);
    expect(recPage1.json.runs).toHaveLength(1);
    expect(recPage0.json.runs[0].id).not.toBe(recPage1.json.runs[0].id);
    expect(recBoth.json.runs.map((r: any) => r.id)).toEqual([recPage0.json.runs[0].id, recPage1.json.runs[0].id]);

    const totalRunRows = Number((await pool.query('SELECT COUNT(*)::int AS cnt FROM model_price_recalculation_runs')).rows[0].cnt);
    const recPastEnd = await reqJson(adminHeaders, 'GET', `/stats/pricing/recalculations?limit=10&offset=${totalRunRows}`);
    expect(recPastEnd.status).toBe(200);
    expect(recPastEnd.json.runs).toEqual([]);

    // 3. Cross-endpoint Work & Compare vs Usage & Cost scoping and single-counting parity
    const [usageAliceAdmin, usageBobAdmin, compareRes, usageBobOwn, workBobOwn, workBobByAcc] = await Promise.all([
      reqJson(adminHeaders, 'GET', `/stats/usage-cost?account=${aliceId}&from=${winStartIso}&to=${winEndIso}&grain=day`),
      reqJson(adminHeaders, 'GET', `/stats/usage-cost?account=${bobId}&from=${winStartIso}&to=${winEndIso}&grain=day`),
      reqJson(adminHeaders, 'GET', `/stats/compare?range=7d&subject=account:${aliceId}&subject=account:${bobId}`),
      reqJson(bobHeaders, 'GET', `/stats/usage-cost?from=${winStartIso}&to=${winEndIso}&grain=day`),
      reqJson(bobHeaders, 'GET', `/stats/work?range=7d&by=project`),
      reqJson(bobHeaders, 'GET', `/stats/work?range=7d&by=account`),
    ]);

    expect(compareRes.status).toBe(200);
    const cmpAlice = compareRes.json.subjects.find((s: any) => s.id === aliceId);
    const cmpBob = compareRes.json.subjects.find((s: any) => s.id === bobId);
    expect(usageAliceAdmin.json.totals.calls).toBe(2); // replay duplicate was single-counted
    expect(cmpAlice.ai.requests).toBe(usageAliceAdmin.json.totals.calls);
    expect(cmpAlice.ai.inputTokens).toBe(usageAliceAdmin.json.totals.tokens.inputTokens);
    expect(cmpAlice.ai.outputTokens).toBe(usageAliceAdmin.json.totals.tokens.outputTokens);

    expect(usageBobAdmin.json.totals.calls).toBe(2);
    expect(cmpBob.ai.requests).toBe(usageBobAdmin.json.totals.calls);
    expect(cmpBob.ai.inputTokens).toBe(usageBobAdmin.json.totals.tokens.inputTokens);
    expect(cmpBob.ai.outputTokens).toBe(usageBobAdmin.json.totals.tokens.outputTokens);

    // Restricted viewer Bob sees ONLY Project A on /stats/usage-cost & masked 'Other project' on /stats/work
    expect(usageBobOwn.status).toBe(200);
    expect(usageBobOwn.json.audience).toBe('own');
    expect(usageBobOwn.json.totals.calls).toBe(1);
    expect(usageBobOwn.json.reconciliation.reconciled).toBe(true);
    expect(usageBobOwn.json.projectRollups.map((p: any) => p.projectId)).toEqual([projA]);
    expect(usageBobOwn.text).not.toContain(`Preview Project B ${suffix}`);

    expect(workBobOwn.status).toBe(200);
    expect(workBobOwn.json.audience).toBe('own');
    expect(workBobOwn.json.totals.tasksCompleted).toBe(2); // Bob's own Account tasks only (excludes Alice)
    expect(workBobOwn.json.projects.find((p: any) => p.projectId === projA)?.name).toBe(`Preview Project A ${suffix}`);
    expect(workBobOwn.json.projects.find((p: any) => p.projectId === projB)?.name).toBe('Other project');
    expect(workBobOwn.text).not.toContain(`Preview Project B ${suffix}`);
    expect(workBobByAcc.status).toBe(403);
  });

  test('SQL rollups, window interval merge wallClockDurationMs, explicit FX, multi-page drillDown, and bounded pool rows match JS oracle', async () => {
    const suffix = tag();
    const adminId = await createAccount(`sql-admin-${suffix}`, 'admin');
    const adminSess = await loginSessionService.mint({ principalId: adminId });
    const adminHeaders = { Cookie: `${SESSION_COOKIE_NAME}=${adminSess.token}` };
    const connId = await createConnector(adminId, `sql-conn-${suffix}`);
    const grpId = await insertGroupRow(pool, { name: `SQL Group ${suffix}`, createdByPrincipalId: adminId });
    await pool.query(
      `INSERT INTO group_members (group_id, account_principal_id, source) VALUES ($1::uuid, $2::uuid, 'local')`,
      [grpId, adminId],
    );
    await pool.query(
      `INSERT INTO account_home_groups (account_principal_id, group_id, source) VALUES ($1::uuid, $2::uuid, 'admin') ON CONFLICT (account_principal_id) DO NOTHING`,
      [adminId, grpId],
    );
    const { projectId, phaseId } = await createProject(adminId, `SQL Project ${suffix}`);
    const taskId = await createTask(`SQL Task ${suffix}`, projectId, phaseId, adminId);

    const modelA = `gpt-sql-${suffix}`;
    const modelB = `claude-sql-${suffix}`;

    await reqJson(adminHeaders, 'POST', '/stats/pricing/entries', {
      scopeKind: 'organization',
      provider: 'openai',
      api: 'responses',
      modelPattern: modelA,
      initialVersion: {
        effectiveFrom: '2026-08-01T00:00:00Z',
        currency: 'USD',
        perUnitTokens: 1_000_000,
        inputRate: '2.00',
        outputRate: '8.00',
      },
    });
    await reqJson(adminHeaders, 'POST', '/stats/pricing/entries', {
      scopeKind: 'organization',
      provider: 'anthropic',
      api: 'chat',
      modelPattern: modelB,
      initialVersion: {
        effectiveFrom: '2026-08-01T00:00:00Z',
        currency: 'EUR',
        perUnitTokens: 1_000_000,
        inputRate: '3.00',
        outputRate: '9.00',
        cachedReadsIncludedInInput: false,
      },
    });
    await pool.query(
      `INSERT INTO model_fx_rates (from_currency, to_currency, rate, effective_from, source)
       VALUES ('EUR', 'USD', 1.25000000, '2026-08-01T00:00:00Z', 'live-parity-test')
       ON CONFLICT DO NOTHING`,
    );

    const resolver = async (_binding: unknown, ids: readonly string[]) => new Set(ids);
    const insertedIntervals: Array<{ occurredAt: Date; durationMs: number | null; model: string }> = [];

    const baseMs = Date.parse('2026-08-10T10:00:00.000Z');
    const fixedDurations: Array<{ offsetMs: number; durationMs: number | null; model: string; provider: string; api: string }> = [
      { offsetMs: 12_000, durationMs: 12_000, model: modelA, provider: 'openai', api: 'responses' },
      { offsetMs: 15_000, durationMs: 10_000, model: modelA, provider: 'openai', api: 'responses' },
      { offsetMs: 22_000, durationMs: 7_000, model: modelA, provider: 'openai', api: 'responses' },
      { offsetMs: 6_000, durationMs: 4_000, model: modelB, provider: 'anthropic', api: 'chat' },
      { offsetMs: 40_000, durationMs: 0, model: modelB, provider: 'anthropic', api: 'chat' },
      { offsetMs: 45_000, durationMs: null, model: modelB, provider: 'anthropic', api: 'chat' },
    ];

    const totalEvents = 65;
    for (let i = 0; i < totalEvents; i += 1) {
      const spec = i < fixedDurations.length
        ? fixedDurations[i]
        : {
          offsetMs: 86_400_000 + i * 2_500,
          durationMs: i % 5 === 0 ? null : (i % 3 === 0 ? 4_000 : 1_500),
          model: i % 2 === 0 ? modelA : modelB,
          provider: i % 2 === 0 ? 'openai' : 'anthropic',
          api: i % 2 === 0 ? 'responses' : 'chat',
        };
      const occurredAtIso = new Date(baseMs + spec.offsetMs).toISOString();
      insertedIntervals.push({ occurredAt: new Date(occurredAtIso), durationMs: spec.durationMs, model: spec.model });
      const stored = await telemetryEnvelopeStore.store(
        { accountId: adminId, connectorId: connId, agentId: null, policyTier: 0 },
        {
          schema_version: 'rh.ai.telemetry/1.2',
          event_id: `sql-evt-${i}-${suffix}`,
          occurred_at: occurredAtIso,
          kind: 'model_call',
          source: { product: 'codex', adapter: 'otlp' },
          correlation: { session_id: `sess-sql-${suffix}`, task_ids: [taskId] },
          model: { provider: spec.provider, operation: spec.api, resolved: spec.model },
          usage: { input_tokens: 100_000, output_tokens: 25_000, requests: 1 },
          ...(spec.durationMs !== null ? { timing: { duration_ms: spec.durationMs } } : {}),
        },
        { observedAt: new Date(occurredAtIso), resolveAuthorizedTaskIds: resolver },
      );
      if (!stored.accepted || stored.duplicate) throw new Error(JSON.stringify(stored));
    }

    const origQuery = pool.query.bind(pool);
    let maxRowsReturned = 0;
    const querySpy = jest.spyOn(pool, 'query').mockImplementation(async (...args: unknown[]) => {
      const res = await origQuery(...args);
      if (Array.isArray(res?.rows)) {
        maxRowsReturned = Math.max(maxRowsReturned, res.rows.length);
      }
      return res;
    });

    try {
      const page1 = await reqJson(
        adminHeaders,
        'GET',
        `/stats/usage-cost?from=2026-08-09T00:00:00Z&to=2026-08-13T00:00:00Z&grain=day&timezone=UTC&projectId=${projectId}&currencyConversion=explicit_dated_fx&targetCurrency=USD&page=1&pageSize=25`,
      );
      expect(page1.status).toBe(200);
      expect(maxRowsReturned).toBeLessThanOrEqual(25);
      expect(page1.json.totals.calls).toBe(totalEvents);
      expect(page1.json.reconciliation.reconciled).toBe(true);
      expect(page1.json.reconciliation.callsDeltaGroup).toBe(0);
      expect(page1.json.reconciliation.callsDeltaProject).toBe(0);

      expect(page1.json.totals.duration.wallClockDurationMs).toBe(mergeDurationIntervalsMs(insertedIntervals));
      const mARow = page1.json.modelBreakdown.find((m: any) => m.model === modelA);
      const mBRow = page1.json.modelBreakdown.find((m: any) => m.model === modelB);
      expect(mARow.duration.wallClockDurationMs).toBe(
        mergeDurationIntervalsMs(insertedIntervals.filter((x) => x.model === modelA)),
      );
      expect(mBRow.duration.wallClockDurationMs).toBe(
        mergeDurationIntervalsMs(insertedIntervals.filter((x) => x.model === modelB)),
      );

      expect(page1.json.totals.convertedEstimate.targetCurrency).toBe('USD');
      expect(page1.json.totals.convertedEstimate.convertedCalls).toBe(totalEvents);
      expect(page1.json.totals.convertedEstimate.unconvertedCalls).toBe(0);

      expect(page1.json.drillDown.totalRows).toBe(totalEvents);
      expect(page1.json.drillDown.totalPages).toBe(3);
      expect(page1.json.drillDown.rows).toHaveLength(25);

      const page2 = await reqJson(
        adminHeaders,
        'GET',
        `/stats/usage-cost?from=2026-08-09T00:00:00Z&to=2026-08-13T00:00:00Z&grain=day&timezone=UTC&projectId=${projectId}&page=2&pageSize=25`,
      );
      const page3 = await reqJson(
        adminHeaders,
        'GET',
        `/stats/usage-cost?from=2026-08-09T00:00:00Z&to=2026-08-13T00:00:00Z&grain=day&timezone=UTC&projectId=${projectId}&page=3&pageSize=25`,
      );
      const page4 = await reqJson(
        adminHeaders,
        'GET',
        `/stats/usage-cost?from=2026-08-09T00:00:00Z&to=2026-08-13T00:00:00Z&grain=day&timezone=UTC&projectId=${projectId}&page=4&pageSize=25`,
      );
      expect(page2.json.drillDown.rows).toHaveLength(25);
      expect(page3.json.drillDown.rows).toHaveLength(15);
      expect(page4.json.drillDown.rows).toHaveLength(0);

      const allPagedIds = [
        ...page1.json.drillDown.rows,
        ...page2.json.drillDown.rows,
        ...page3.json.drillDown.rows,
      ].map((r: any) => r.eventId);
      expect(new Set(allPagedIds).size).toBe(totalEvents);
    } finally {
      querySpy.mockRestore();
    }
  });

  test('connectorRollups & accountRollups reconcile 1:1 across dimensions, support unattributed filters, and isolate own viewers', async () => {
    const suffix = tag();
    const adminId = await createAccount(`rc-admin-${suffix}`, 'admin');
    const aliceId = await createAccount(`rc-alice-${suffix}`, 'user');
    const bobId = await createAccount(`rc-bob-${suffix}`, 'viewer');
    const [adminSess, aliceSess, bobSess] = await Promise.all([
      loginSessionService.mint({ principalId: adminId }),
      loginSessionService.mint({ principalId: aliceId }),
      loginSessionService.mint({ principalId: bobId }),
    ]);
    const adminHeaders = { Cookie: `${SESSION_COOKIE_NAME}=${adminSess.token}` };
    const aliceHeaders = { Cookie: `${SESSION_COOKIE_NAME}=${aliceSess.token}` };
    const bobHeaders = { Cookie: `${SESSION_COOKIE_NAME}=${bobSess.token}` };

    const connAlice = await createConnector(aliceId, `rc-conn-a-${suffix}`);
    const connBob = await createConnector(bobId, `rc-conn-b-${suffix}`);
    const extConnId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO principals (id, kind, handle, display_name, status, purpose)
       VALUES ($1::uuid, 'service', $2, $3, 'active', 'external connector fixture')`,
      [extConnId, `rc-ext-${suffix}`, `External Relay ${suffix}`],
    );

    const grpAlice = await insertGroupRow(pool, { name: `RC Group A ${suffix}`, createdByPrincipalId: adminId });
    await pool.query(
      `INSERT INTO group_members (group_id, account_principal_id, source) VALUES ($1::uuid, $2::uuid, 'local')`,
      [grpAlice, aliceId],
    );
    await pool.query(
      `INSERT INTO account_home_groups (account_principal_id, group_id, source) VALUES ($1::uuid, $2::uuid, 'admin') ON CONFLICT (account_principal_id) DO NOTHING`,
      [aliceId, grpAlice],
    );

    const { projectId: projAlice, phaseId: phaseAlice } = await createProject(aliceId, `RC Proj Alice ${suffix}`);
    const { projectId: projBob, phaseId: phaseBob } = await createProject(bobId, `RC Proj Bob ${suffix}`);
    const taskAlice = await createTask(`RC Task A ${suffix}`, projAlice, phaseAlice, aliceId);
    const taskBob = await createTask(`RC Task B ${suffix}`, projBob, phaseBob, bobId);

    const model = `gpt-rollup-${suffix}`;
    await reqJson(adminHeaders, 'POST', '/stats/pricing/entries', {
      scopeKind: 'organization',
      provider: 'openai',
      api: 'responses',
      modelPattern: model,
      initialVersion: {
        effectiveFrom: '2026-09-01T00:00:00Z',
        currency: 'USD',
        perUnitTokens: 1_000_000,
        inputRate: '2.00',
        outputRate: '10.00',
      },
    });

    const resolver = async (_binding: unknown, ids: readonly string[]) => new Set(ids);
    const winStart = '2026-09-10T00:00:00.000Z';
    const winEnd = '2026-09-11T00:00:00.000Z';

    const makePayload = (
      eventId: string,
      occurredAt: string,
      inputTokens: number,
      outputTokens: number,
      durationMs: number,
      correlation: { session_id: string; task_ids?: string[] },
    ) => ({
      schema_version: 'rh.ai.telemetry/1.2',
      event_id: eventId,
      occurred_at: occurredAt,
      kind: 'model_call',
      source: { product: 'codex', adapter: 'otlp' },
      correlation,
      model: { provider: 'openai', operation: 'responses', resolved: model },
      usage: { input_tokens: inputTokens, output_tokens: outputTokens, requests: 1 },
      timing: { duration_ms: durationMs },
    });

    // 1) Alice attributed event ($0.20)
    const out1 = await telemetryEnvelopeStore.store(
      { accountId: aliceId, connectorId: connAlice, agentId: null, policyTier: 0 },
      makePayload(`rc-alice-1-${suffix}`, '2026-09-10T02:00:00.000Z', 50_000, 10_000, 1000, {
        session_id: `rc-sa-${suffix}`,
        task_ids: [taskAlice],
      }),
      { observedAt: new Date('2026-09-10T02:00:01.000Z'), resolveAuthorizedTaskIds: resolver },
    );
    expect(out1.accepted && !out1.duplicate).toBe(true);
    const insertHistoricalAndRecord = async (opts: {
      eventKey: string;
      occurredAt: string;
      observedAt: string;
      accountId: string | null;
      connectorId: string | null;
      inputTokens: number;
      outputTokens: number;
      durationMs: number;
      sessionId: string;
    }) => {
      const eventId = crypto.randomUUID();
      const idempotencyKey = `idem-${opts.eventKey}`;
      const payload = {
        model: { provider: 'openai', operation: 'responses', resolved: model },
        usage: { input_tokens: opts.inputTokens, output_tokens: opts.outputTokens, requests: 1 },
        duration_ms: opts.durationMs,
      };
      const payloadHash = crypto.createHash('sha256').update(`${opts.eventKey}-${JSON.stringify(payload)}`).digest('hex');
      await pool.query(
        `INSERT INTO session_events (
           event_id, attempt_id, source, source_instance, stream_generation,
           event_kind, source_occurred_at, observed_at, payload, payload_hash,
           redaction_policy_version, idempotency_key, account_id, connector_id,
           source_product, policy_tier
         ) VALUES (
           $1::uuid, NULL, 'otlp', 'inst-rc', 'gen-1',
           'model_call', $2::timestamptz, $3::timestamptz, $4::jsonb, $5,
           'tier0', $6, $7::uuid, $8::uuid, 'codex', 0
         )`,
        [
          eventId,
          opts.occurredAt,
          opts.observedAt,
          JSON.stringify(payload),
          payloadHash,
          idempotencyKey,
          opts.accountId,
          opts.connectorId,
        ],
      );
      await usageCostAnalyticsService.recordEnvelope({
        eventId,
        idempotencyKey,
        binding: { accountId: opts.accountId, connectorId: opts.connectorId, agentId: null, policyTier: 0 },
        record: {
          schema_version: 'rh.ai.telemetry/1.2',
          event_id: opts.eventKey,
          occurred_at: opts.occurredAt,
          kind: 'model_call',
          source: { product: 'codex', adapter: 'otlp' },
          correlation: { session_id: opts.sessionId },
          model: { provider: 'openai', operation: 'responses', resolved: model },
          usage: { input_tokens: opts.inputTokens, output_tokens: opts.outputTokens, requests: 1 },
          timing: { duration_ms: opts.durationMs },
        },
        sessionRef: opts.sessionId,
        observedAt: new Date(opts.observedAt),
      });
    };

    // 2) Alice unattributed-project + null-connector event ($0.30)
    await insertHistoricalAndRecord({
      eventKey: `rc-alice-2-${suffix}`,
      occurredAt: '2026-09-10T04:00:00.000Z',
      observedAt: '2026-09-10T04:00:01.000Z',
      accountId: aliceId,
      connectorId: null,
      inputTokens: 100_000,
      outputTokens: 10_000,
      durationMs: 1500,
      sessionId: `rc-sa2-${suffix}`,
    });
    // 3) Bob attributed event (no group -> Unattributed Group, $0.60)
    const out3 = await telemetryEnvelopeStore.store(
      { accountId: bobId, connectorId: connBob, agentId: null, policyTier: 0 },
      makePayload(`rc-bob-1-${suffix}`, '2026-09-10T06:00:00.000Z', 50_000, 50_000, 2000, {
        session_id: `rc-sb-${suffix}`,
        task_ids: [taskBob],
      }),
      { observedAt: new Date('2026-09-10T06:00:01.000Z'), resolveAuthorizedTaskIds: resolver },
    );
    expect(out3.accepted && !out3.duplicate).toBe(true);
    // 4) External connector event with NULL account (Unattributed Account, $0.14)
    await insertHistoricalAndRecord({
      eventKey: `rc-ext-1-${suffix}`,
      occurredAt: '2026-09-10T08:00:00.000Z',
      observedAt: '2026-09-10T08:00:01.000Z',
      accountId: null,
      connectorId: extConnId,
      inputTokens: 20_000,
      outputTokens: 10_000,
      durationMs: 500,
      sessionId: `rc-se-${suffix}`,
    });

    const estateRes = await reqJson(
      adminHeaders,
      'GET',
      `/stats/usage-cost?from=${winStart}&to=${winEnd}&grain=day&timezone=UTC`,
    );
    expect(estateRes.status).toBe(200);
    expect(estateRes.json.totals.calls).toBe(4);
    expect(estateRes.json.reconciliation.reconciled).toBe(true);
    expect(estateRes.json.reconciliation.callsDeltaGroup).toBe(0);
    expect(estateRes.json.reconciliation.callsDeltaProject).toBe(0);
    expect(estateRes.json.reconciliation.callsDeltaConnector).toBe(0);
    expect(estateRes.json.reconciliation.callsDeltaAccount).toBe(0);

    // 1:1 token & USD cost parity across all 4 rollup dimensions
    const sumTokens = (rows: any[]) => rows.reduce((s, r) => s + Number(r.tokens?.totalTokens ?? 0), 0);
    const sumUsd = (rows: any[]) => rows.reduce((s, r) => {
      const usd = (r.estimatedCharges ?? []).find((c: any) => c.currency === 'USD');
      return s + (usd ? Number(usd.amount) : 0);
    }, 0);
    expect(sumTokens(estateRes.json.projectRollups)).toBe(estateRes.json.totals.tokens.totalTokens);
    expect(sumTokens(estateRes.json.connectorRollups)).toBe(estateRes.json.totals.tokens.totalTokens);
    expect(sumTokens(estateRes.json.accountRollups)).toBe(estateRes.json.totals.tokens.totalTokens);
    expect(sumTokens(estateRes.json.groupRollups)).toBe(estateRes.json.totals.tokens.totalTokens);
    expect(sumUsd(estateRes.json.connectorRollups)).toBeCloseTo(1.24, 6);
    expect(sumUsd(estateRes.json.accountRollups)).toBeCloseTo(1.24, 6);

    const unattrConn = estateRes.json.connectorRollups.find((c: any) => c.connectorId === null);
    expect(unattrConn).toMatchObject({ connectorId: null, connectorName: 'Unattributed Connector', calls: 1 });
    const extConnRow = estateRes.json.connectorRollups.find((c: any) => c.connectorId === extConnId);
    expect(extConnRow).toMatchObject({ connectorId: extConnId, connectorName: `External Relay ${suffix}`, calls: 1 });
    const unattrAcct = estateRes.json.accountRollups.find((a: any) => a.accountId === null);
    expect(unattrAcct).toMatchObject({ accountId: null, accountName: 'Unattributed Account', accountHandle: null, calls: 1 });
    const aliceAcctRow = estateRes.json.accountRollups.find((a: any) => a.accountId === aliceId);
    expect(aliceAcctRow).toMatchObject({
      accountId: aliceId,
      accountName: `rc-alice-${suffix}`,
      accountHandle: `rc-alice-${suffix}`,
      calls: 2,
    });

    // Entity + unattributed drill-down filters (sentinel and boolean forms)
    const [byExtConn, byUnattrConn, byUnattrProj, byUnattrGroup, byUnattrAcct] = await Promise.all([
      reqJson(adminHeaders, 'GET', `/stats/usage-cost?from=${winStart}&to=${winEnd}&connector=${extConnId}`),
      reqJson(adminHeaders, 'GET', `/stats/usage-cost?from=${winStart}&to=${winEnd}&connector=__unattributed__`),
      reqJson(adminHeaders, 'GET', `/stats/usage-cost?from=${winStart}&to=${winEnd}&unattributedProject=true`),
      reqJson(adminHeaders, 'GET', `/stats/usage-cost?from=${winStart}&to=${winEnd}&group=__unattributed__`),
      reqJson(adminHeaders, 'GET', `/stats/usage-cost?from=${winStart}&to=${winEnd}&unattributedAccount=true`),
    ]);
    expect(byExtConn.status).toBe(200);
    expect(byExtConn.json.totals.calls).toBe(1);
    expect(byExtConn.json.drillDown.rows[0].connectorId).toBe(extConnId);

    expect(byUnattrConn.status).toBe(200);
    expect(byUnattrConn.json.totals.calls).toBe(1);
    expect(byUnattrConn.json.drillDown.rows[0].connectorId).toBeNull();

    expect(byUnattrProj.status).toBe(200);
    expect(byUnattrProj.json.totals.calls).toBe(2); // rc-alice-2 + rc-ext-1

    expect(byUnattrGroup.status).toBe(200);
    expect(byUnattrGroup.json.totals.calls).toBe(2); // rc-bob-1 + rc-ext-1

    expect(byUnattrAcct.status).toBe(200);
    expect(byUnattrAcct.json.totals.calls).toBe(1);
    expect(byUnattrAcct.json.drillDown.rows[0].accountId).toBeNull();

    // Own viewer strict isolation: sees only their own account, connectors, and readable projects
    const [aliceOwn, bobOwn, aliceUnattrProj, bobUnattrAcct, aliceAcctFilter] = await Promise.all([
      reqJson(aliceHeaders, 'GET', `/stats/usage-cost?from=${winStart}&to=${winEnd}&grain=day`),
      reqJson(bobHeaders, 'GET', `/stats/usage-cost?from=${winStart}&to=${winEnd}&grain=day`),
      reqJson(aliceHeaders, 'GET', `/stats/usage-cost?from=${winStart}&to=${winEnd}&project=__unattributed__`),
      reqJson(bobHeaders, 'GET', `/stats/usage-cost?from=${winStart}&to=${winEnd}&account=__unattributed__`),
      reqJson(aliceHeaders, 'GET', `/stats/usage-cost?from=${winStart}&to=${winEnd}&unattributedAccount=true`),
    ]);

    expect(aliceOwn.status).toBe(200);
    expect(aliceOwn.json.audience).toBe('own');
    expect(aliceOwn.json.totals.calls).toBe(2);
    expect(aliceOwn.json.accountRollups.map((a: any) => a.accountId)).toEqual([aliceId]);
    expect(aliceOwn.json.connectorRollups.map((c: any) => c.connectorId)).toEqual([connAlice, null]);
    expect(aliceOwn.json.reconciliation.reconciled).toBe(true);
    expect(aliceOwn.text).not.toContain(`RC Proj Bob ${suffix}`);
    expect(aliceOwn.text).not.toContain(`rc-bob-${suffix}`);
    expect(aliceOwn.text).not.toContain(`External Relay ${suffix}`);

    expect(bobOwn.status).toBe(200);
    expect(bobOwn.json.audience).toBe('own');
    expect(bobOwn.json.totals.calls).toBe(1);
    expect(bobOwn.json.accountRollups.map((a: any) => a.accountId)).toEqual([bobId]);
    expect(bobOwn.json.connectorRollups.map((c: any) => c.connectorId)).toEqual([connBob]);
    expect(bobOwn.text).not.toContain(`RC Proj Alice ${suffix}`);

    // Own viewer can drill into own unattributed project slice without seeing external/Bob events
    expect(aliceUnattrProj.status).toBe(200);
    expect(aliceUnattrProj.json.totals.calls).toBe(1);
    expect(aliceUnattrProj.json.drillDown.rows[0].accountId).toBe(aliceId);
    expect(aliceUnattrProj.json.drillDown.rows[0].projectId).toBeNull();

    // Own viewer requesting unattributedAccount gets 404 SUBJECT_NOT_FOUND
    expect(bobUnattrAcct.status).toBe(404);
    expect(aliceAcctFilter.status).toBe(404);
  });
});
