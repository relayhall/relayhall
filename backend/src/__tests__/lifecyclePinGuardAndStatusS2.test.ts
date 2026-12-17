/**
 * Lifecycle pin race design, slice PIN S2 (Option E #3, §4, owner questions
 * Q0–Q7 starred, owner ruling E901; four-plane surface parity E537):
 *
 *   1. Write refusal guard on descriptor publish, owner-plane update, and
 *      their registration / change-request callers:
 *      - Zero-config invariance when RELAYHALL_KNOWLEDGE_LIFECYCLE_CONFIG is unset;
 *      - Fail-closed 503 LIFECYCLE_STATE_UNKNOWN across guarded knowledge sources
 *        when config is set and snapshot is missing, invalid, or > 30 s old;
 *      - 409 LIFECYCLE_STATE_NOT_ACCEPTED naming the would-be sha256:<64 hex>
 *        digest when acceptedServiceStates is active and does not contain the
 *        resulting digest, recording lastRefusalReason / lastRefusalAt;
 *      - Transition invariance (E901 §4 / Q5 A): legacy expectedServiceRevision
 *        mode (pinMode === 'revision') stays completely unaffected.
 *   2. Deliberate-stop override (Q2 A):
 *      - Refused 403 BEARER_ACT_REQUIRES_SESSION from bearer credentials,
 *        Connectors, Agents, legacy API keys, and CLI handoff sessions;
 *      - Requires fresh single-use step-up bound to
 *        (knowledge.source.lifecycle_deliberate_stop, serviceId) in a signed-in
 *        human dashboard session, recording override + step-up audit metadata;
 *      - Absent from every MCP tool inputSchema.
 *   3. ?dryRun=true digest preview:
 *      - Computes and returns lifecycleStateDigest + lifecycleStateAccepted
 *        without mutating DB, without refusing 409, and without recording a
 *        refusal on the pin status.
 *   4. REST + MCP lifecycle pin status exposure (E537) and MODEL_FACING_TEXT_DIGEST
 *      single-sentence reversibility.
 */
import { execFileSync } from 'child_process';
import { preQ3cOptionCDescription } from './support/q3cOptionCSentences';
import crypto from 'crypto';
import express from 'express';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';

const executedSql: string[] = [];
let currentHead: Record<string, any> = {};
let currentDescriptor: Record<string, unknown> = {};
let currentContentHash = '';
let registeredRowPresent = false;

const fakeClient = {
  query: jest.fn(async (text: string, params?: unknown[]) => {
    const trimmed = text.trim();
    executedSql.push(trimmed.split(/\s+/).slice(0, 4).join(' '));
    if (/FROM services WHERE id = \$1 FOR UPDATE/i.test(trimmed)) {
      return { rows: currentHead.id ? [{ ...currentHead }] : [] };
    }
    if (/FROM knowledge_source_registrations WHERE service_id = \$1/i.test(trimmed)) {
      return { rows: registeredRowPresent ? [{ '?column?': 1 }] : [] };
    }
    if (/COALESCE\(MAX\(version\), 0\) \+ 1/i.test(trimmed)) {
      return { rows: [{ next: (Number(currentHead.current_descriptor_version ?? 0) || 0) + 1 }] };
    }
    if (/SELECT descriptor FROM service_descriptor_versions/i.test(trimmed)) {
      return { rows: [{ descriptor: currentDescriptor }] };
    }
    if (/SELECT content_hash FROM service_descriptor_versions/i.test(trimmed)) {
      return { rows: [{ content_hash: currentContentHash }] };
    }
    if (/^INSERT INTO service_descriptor_versions/i.test(trimmed)) {
      return {
        rows: [{
          version: params?.[1] ?? 2,
          content_hash: params?.[3] ?? 'h',
          created_by_principal_id: params?.[4] ?? null,
          created_at: '2026-11-15T00:00:00.000Z',
          retired_at: null,
        }],
      };
    }
    if (/^UPDATE services/i.test(trimmed)) {
      return {
        rows: [{
          ...currentHead,
          revision: '99999999-9999-4999-8999-999999999999',
        }],
      };
    }
    return { rows: [] };
  }),
  release: jest.fn(),
};

jest.mock('../db/connection', () => ({
  pool: {
    connect: jest.fn(async () => fakeClient),
    query: jest.fn(async (text: string, params?: unknown[]) => {
      if (/SELECT \* FROM services WHERE id = \$1/i.test(text)) {
        const requestedId = String(params?.[0] ?? '');
        if (requestedId === currentHead.id) {
          return { rows: [{ ...currentHead }] };
        }
        return { rows: [] };
      }
      return { rows: [] };
    }),
  },
}));

jest.mock('../services/AuditService', () => ({
  auditService: { record: jest.fn(async () => ({})) },
}));

jest.mock('../services/LifecyclePolicyService', () => {
  const actual = jest.requireActual('../services/LifecyclePolicyService');
  return {
    ...actual,
    lifecyclePolicyService: { evaluate: jest.fn(async () => undefined) },
  };
});

jest.mock('../services/StepUpService', () => {
  const actual = jest.requireActual('../services/StepUpService');
  return {
    ...actual,
    stepUpChallengeFor: jest.fn(async (principalId: string, action: string, targetId: string) => ({
      action,
      targetId,
      principalId,
      methods: ['totp'],
    })),
    stepUpService: {
      consume: jest.fn(),
    },
  };
});

jest.mock('../mcp/rest', () => ({
  ...jest.requireActual('../mcp/rest'),
  board: jest.fn(),
}));

import { board } from '../mcp/rest';
import { MCP_TOOLS, toolByName } from '../mcp/registry';
import { INSTRUCTIONS } from '../mcp/server';
import servicesRouter, { LIFECYCLE_DELIBERATE_STOP_STEP_UP_ACTION } from '../routes/services';
import { auditService } from '../services/AuditService';
import {
  LIFECYCLE_PIN_STATUS_MAX_AGE_MS,
  type LifecycleExportConfig,
  computeDescriptorContentHash,
  computeLifecycleStateDigest,
  evaluateLifecycleWriteGuard,
  readLifecyclePinStatusView,
  recordLifecyclePinRefusal,
  recordLifecyclePinRenewal,
  recordLifecyclePinValidation,
  resetLifecyclePinStatusForTests,
} from '../services/KnowledgeLifecycleExporter';
import { applyConfigurationTarget } from '../services/KnowledgeSourceChangeTargets';
import { readSourceStatus } from '../services/KnowledgeSourceStatus';
import { StepUpError, stepUpService } from '../services/StepUpService';

const auditRecord = auditService.record as unknown as jest.Mock;
const stepUpConsume = stepUpService.consume as unknown as jest.Mock;
const boardMock = board as unknown as jest.Mock;

const REPO_ROOT = path.resolve(__dirname, '../../..');
const DIGEST_SCRIPT_PATH = path.join(REPO_ROOT, 'scripts/lifecycle-state-digest.py');

const KNOWLEDGE_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_KS_ID = '22222222-2222-4222-8222-222222222222';
const PLAIN_ID = '33333333-3333-4333-8333-333333333333';
const CALLER_ID = '44444444-4444-4444-8444-444444444444';
const REV_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function makeDescriptor(label = 'Shared notes') {
  return {
    options: [],
    knowledgeSource: {
      protocol_version: 2,
      compartment_mode: 'dynamic-opaque',
      classes: [{ key: 'notes', label, content: 'docs' }],
      categories: ['knowledge:note'],
    },
  };
}

function defaultOwnerPlane() {
  return {
    knowledgeQueryEndpoint: 'https://100.64.0.10:8443/knowledge/search',
    knowledgeGetEndpoint: null,
    knowledgeWriteEndpoint: null,
    knowledgeCoreCredentialRef: 'knowledge-source/team-notes',
    knowledgeClaimsMode: 'asserted' as const,
    knowledgeSubjectMode: 'pairwise' as const,
    knowledgeRelevantGroups: [] as string[],
    knowledgeAllowedNetworks: ['100.64.0.0/24'],
  };
}

function makeServiceDbRow(id = KNOWLEDGE_ID, overrides: Record<string, unknown> = {}) {
  const owner = defaultOwnerPlane();
  return {
    id,
    slug: id === PLAIN_ID ? 'plain-connector' : 'team-notes',
    name: id === PLAIN_ID ? 'Plain Connector' : 'Team Notes',
    description: '',
    kind: id === PLAIN_ID ? 'connector' : 'service',
    runtime_mode: 'direct',
    status: 'published',
    visibility_tier: 'assigned-only',
    delivery_mode: 'none',
    delivery_endpoint: null,
    delivery_secret: null,
    delivery_poll_interval_seconds: null,
    telemetry_tier: 'none',
    knowledge_query_endpoint: id === PLAIN_ID ? null : owner.knowledgeQueryEndpoint,
    knowledge_get_endpoint: owner.knowledgeGetEndpoint,
    knowledge_write_endpoint: owner.knowledgeWriteEndpoint,
    knowledge_core_credential_ref: id === PLAIN_ID ? null : owner.knowledgeCoreCredentialRef,
    knowledge_claims_mode: owner.knowledgeClaimsMode,
    knowledge_subject_mode: owner.knowledgeSubjectMode,
    knowledge_relevant_groups: owner.knowledgeRelevantGroups,
    knowledge_allowed_networks: id === PLAIN_ID ? [] : owner.knowledgeAllowedNetworks,
    current_descriptor_version: 1,
    revision: REV_1,
    created_by_principal_id: CALLER_ID,
    updated_by_principal_id: CALLER_ID,
    created_at: '2026-11-15T00:00:00.000Z',
    updated_at: '2026-11-15T00:00:00.000Z',
    retired_at: null,
    ...overrides,
  };
}

const DESC_V1 = makeDescriptor('Shared notes v1');
const DESC_V2 = makeDescriptor('Shared notes v2');
const HASH_V1 = computeDescriptorContentHash(DESC_V1);
const HASH_V2 = computeDescriptorContentHash(DESC_V2);
const DIGEST_V1 = computeLifecycleStateDigest({
  serviceId: KNOWLEDGE_ID,
  descriptorContentHash: HASH_V1,
  ownerPlane: defaultOwnerPlane(),
});
const DIGEST_V2 = computeLifecycleStateDigest({
  serviceId: KNOWLEDGE_ID,
  descriptorContentHash: HASH_V2,
  ownerPlane: defaultOwnerPlane(),
});
const GROUP_NORM_LOWER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const GROUP_NORM_UPPER = GROUP_NORM_LOWER.toUpperCase();
const DIGEST_OWNER_ROTATED = computeLifecycleStateDigest({
  serviceId: KNOWLEDGE_ID,
  descriptorContentHash: HASH_V1,
  ownerPlane: {
    ...defaultOwnerPlane(),
    knowledgeCoreCredentialRef: 'knowledge-source/team-notes-rotated',
    knowledgeRelevantGroups: [GROUP_NORM_LOWER],
  },
});

let server: http.Server;
let baseUrl: string;
const originalEnvConfig = process.env.RELAYHALL_KNOWLEDGE_LIFECYCLE_CONFIG;

beforeAll((done) => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const kind = req.headers['x-test-auth-method'];
    const scopesHeader = req.headers['x-test-scopes'];
    const scopes = typeof scopesHeader === 'string' && scopesHeader.length > 0
      ? scopesHeader.split(',')
      : ['root', 'services:write', 'services:admin'];
    if (typeof kind === 'string' && kind.length > 0) {
      Object.assign(req, {
        authMethod: kind,
        scopes,
        userId: 'fixture-caller',
        sessionRole: 'admin',
        principal: { id: CALLER_ID, handle: 'fixture-caller', role: 'admin', kind: 'human' },
      });
    }
    next();
  });
  app.use('/services', servicesRouter);
  server = app.listen(0, () => {
    const address = server.address();
    baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
    done();
  });
});

afterAll((done) => {
  if (originalEnvConfig === undefined) {
    delete process.env.RELAYHALL_KNOWLEDGE_LIFECYCLE_CONFIG;
  } else {
    process.env.RELAYHALL_KNOWLEDGE_LIFECYCLE_CONFIG = originalEnvConfig;
  }
  resetLifecyclePinStatusForTests();
  server.close(done);
});

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.RELAYHALL_KNOWLEDGE_LIFECYCLE_CONFIG;
  resetLifecyclePinStatusForTests();
  executedSql.length = 0;
  registeredRowPresent = true;
  currentDescriptor = DESC_V1;
  currentContentHash = HASH_V1;
  currentHead = makeServiceDbRow(KNOWLEDGE_ID);
  stepUpConsume.mockResolvedValue({ tokenId: 'su-token-1', method: 'totp' });
});

function httpCall(
  method: string,
  route: string,
  authMethod: string | null,
  body: unknown,
  ifMatch: string | null = REV_1,
): Promise<{ status: number; json: Record<string, any> }> {
  const payload = JSON.stringify(body);
  const headers: Record<string, string | number> = {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(payload),
  };
  if (ifMatch) headers['If-Match'] = ifMatch;
  if (authMethod) headers['x-test-auth-method'] = authMethod;
  return new Promise((resolve, reject) => {
    const request = http.request(`${baseUrl}${route}`, { method, headers }, (response) => {
      let text = '';
      response.on('data', (chunk) => { text += chunk; });
      response.on('end', () => resolve({ status: response.statusCode ?? 0, json: JSON.parse(text || '{}') }));
    });
    request.on('error', reject);
    request.write(payload);
    request.end();
  });
}

function seedStateDigestPin(states: string[], validatedAt = new Date()) {
  const cfg = {
    sourceId: KNOWLEDGE_ID,
    outputPath: '/var/lib/relayhall-lifecycle/state.json',
    signingKeyPem: 'unused-in-status-seed',
    issuer: 'https://relayhall.example.test',
    acceptedServiceStates: states,
  };
  process.env.RELAYHALL_KNOWLEDGE_LIFECYCLE_CONFIG = JSON.stringify(cfg);
  recordLifecyclePinValidation(cfg as unknown as LifecycleExportConfig, validatedAt);
  recordLifecyclePinRenewal(KNOWLEDGE_ID, { currentServiceState: DIGEST_V1, at: validatedAt });
}

function seedLegacyRevisionPin(expectedRevision = REV_1, validatedAt = new Date()) {
  const cfg = {
    sourceId: KNOWLEDGE_ID,
    outputPath: '/var/lib/relayhall-lifecycle/state.json',
    signingKeyPem: 'unused-in-status-seed',
    issuer: 'https://relayhall.example.test',
    expectedServiceRevision: expectedRevision,
  };
  process.env.RELAYHALL_KNOWLEDGE_LIFECYCLE_CONFIG = JSON.stringify(cfg);
  recordLifecyclePinValidation(cfg as unknown as LifecycleExportConfig, validatedAt);
}

describe('PIN S2 — evaluateLifecycleWriteGuard & freshness boundaries', () => {
  it('enforces the 30_000 ms (two 15 s ticks) freshness constant and zero-config invariance', () => {
    expect(LIFECYCLE_PIN_STATUS_MAX_AGE_MS).toBe(30_000);
    const decision = evaluateLifecycleWriteGuard({
      serviceId: KNOWLEDGE_ID,
      isKnowledgeSource: true,
      resultingStateDigest: DIGEST_V2,
    });
    expect(decision).toEqual({
      ok: true,
      guarded: false,
      lifecycleStateDigest: DIGEST_V2,
      lifecycleStateAccepted: null,
      deliberateStopUsed: false,
    });
    expect(readLifecyclePinStatusView(KNOWLEDGE_ID)).toEqual({
      configured: false,
      pinMode: null,
      currentServiceState: null,
      acceptedServiceStates: [],
      acceptedStateCount: 0,
      lastGoodRenewalAt: null,
      lastRefusalReason: null,
      lastRefusalAt: null,
      staleSinceAt: null,
    });
  });

  it('fails closed with 503 LIFECYCLE_STATE_UNKNOWN when config is set and snapshot is missing, invalid, or > 30 s old, while boundary 30_000 ms stays fresh', () => {
    const t0 = new Date('2026-11-15T03:00:00.000Z');
    process.env.RELAYHALL_KNOWLEDGE_LIFECYCLE_CONFIG = '{"broken-json"';

    // Missing/unvalidated snapshot -> 503 on knowledge sources, unguarded on plain services
    const missingKs = evaluateLifecycleWriteGuard({
      serviceId: KNOWLEDGE_ID,
      isKnowledgeSource: true,
      resultingStateDigest: DIGEST_V2,
      now: t0,
    });
    expect(missingKs).toEqual({
      ok: false,
      status: 503,
      code: 'LIFECYCLE_STATE_UNKNOWN',
      message: 'Lifecycle state unknown, try again in 15 seconds',
      lifecycleStateDigest: DIGEST_V2,
    });

    const plainOk = evaluateLifecycleWriteGuard({
      serviceId: PLAIN_ID,
      isKnowledgeSource: false,
      resultingStateDigest: DIGEST_V2,
      now: t0,
    });
    expect(plainOk.ok).toBe(true);

    // Seed valid snapshot at t0
    seedStateDigestPin([DIGEST_V1, DIGEST_V2], t0);

    // Exact 30_000 ms boundary -> still fresh and accepted
    const atBoundary = evaluateLifecycleWriteGuard({
      serviceId: KNOWLEDGE_ID,
      isKnowledgeSource: true,
      resultingStateDigest: DIGEST_V2,
      now: new Date(t0.getTime() + 30_000),
    });
    expect(atBoundary).toEqual({
      ok: true,
      guarded: true,
      lifecycleStateDigest: DIGEST_V2,
      lifecycleStateAccepted: true,
      deliberateStopUsed: false,
    });

    // 30_001 ms -> stale -> 503 LIFECYCLE_STATE_UNKNOWN across guarded knowledge sources
    const pastBoundary = evaluateLifecycleWriteGuard({
      serviceId: KNOWLEDGE_ID,
      isKnowledgeSource: true,
      resultingStateDigest: DIGEST_V2,
      now: new Date(t0.getTime() + 30_001),
    });
    expect(pastBoundary).toMatchObject({
      ok: false,
      status: 503,
      code: 'LIFECYCLE_STATE_UNKNOWN',
    });

    const otherKsWhenStale = evaluateLifecycleWriteGuard({
      serviceId: OTHER_KS_ID,
      isKnowledgeSource: true,
      resultingStateDigest: DIGEST_V2,
      now: new Date(t0.getTime() + 30_001),
    });
    expect(otherKsWhenStale).toMatchObject({
      ok: false,
      status: 503,
      code: 'LIFECYCLE_STATE_UNKNOWN',
    });

    // Invalid config refusal recorded -> configValid === false -> 503 even at t0
    recordLifecyclePinRefusal('config_invalid', { sourceId: KNOWLEDGE_ID, configValid: false, at: t0 });
    const invalidCfg = evaluateLifecycleWriteGuard({
      serviceId: OTHER_KS_ID,
      isKnowledgeSource: true,
      resultingStateDigest: DIGEST_V2,
      now: t0,
    });
    expect(invalidCfg).toMatchObject({
      ok: false,
      status: 503,
      code: 'LIFECYCLE_STATE_UNKNOWN',
    });
  });

  it('leaves another unconfigured knowledge source unguarded when the configured source is valid and fresh', () => {
    const t0 = new Date('2026-11-15T03:00:00.000Z');
    seedStateDigestPin([DIGEST_V1], t0);
    const otherKs = evaluateLifecycleWriteGuard({
      serviceId: OTHER_KS_ID,
      isKnowledgeSource: true,
      resultingStateDigest: DIGEST_V2,
      now: new Date(t0.getTime() + 5_000),
    });
    expect(otherKs).toEqual({
      ok: true,
      guarded: false,
      lifecycleStateDigest: DIGEST_V2,
      lifecycleStateAccepted: null,
      deliberateStopUsed: false,
    });
  });
});

describe('PIN S2 — HTTP routes, ServiceRegistry, callers, dryRun, and deliberate-stop override', () => {
  it('permits descriptor publish and owner-plane updates when RELAYHALL_KNOWLEDGE_LIFECYCLE_CONFIG is unset', async () => {
    const pub = await httpCall('PUT', `/services/${KNOWLEDGE_ID}/descriptor`, 'session', { descriptor: DESC_V2 });
    expect(pub.status).toBe(201);
    expect(executedSql[executedSql.length - 1]).toBe('COMMIT');

    executedSql.length = 0;
    const own = await httpCall('PATCH', `/services/${KNOWLEDGE_ID}/owner-plane`, 'session', {
      knowledgeCoreCredentialRef: 'knowledge-source/team-notes-rotated',
    });
    expect(own.status).toBe(200);
    expect(executedSql[executedSql.length - 1]).toBe('COMMIT');
  });

  it('fails closed with 503 LIFECYCLE_STATE_UNKNOWN on descriptor publish, owner-plane update, and change-request apply when config is set without a fresh snapshot', async () => {
    process.env.RELAYHALL_KNOWLEDGE_LIFECYCLE_CONFIG = JSON.stringify({
      sourceId: KNOWLEDGE_ID,
      outputPath: '/var/lib/relayhall-lifecycle/state.json',
      signingKeyPem: 'unused',
      issuer: 'https://relayhall.example.test',
      acceptedServiceStates: [DIGEST_V1],
    });
    // No exporter tick yet -> validatedAt is null -> 503 across knowledge sources

    const pub = await httpCall('PUT', `/services/${KNOWLEDGE_ID}/descriptor`, 'session', { descriptor: DESC_V2 });
    expect(pub.status).toBe(503);
    expect(pub.json.code).toBe('LIFECYCLE_STATE_UNKNOWN');
    expect(executedSql).toContain('ROLLBACK');
    expect(executedSql.some((q) => q.startsWith('INSERT INTO'))).toBe(false);

    executedSql.length = 0;
    const own = await httpCall('PATCH', `/services/${KNOWLEDGE_ID}/owner-plane`, 'session', {
      knowledgeCoreCredentialRef: 'knowledge-source/team-notes-rotated',
    });
    expect(own.status).toBe(503);
    expect(own.json.code).toBe('LIFECYCLE_STATE_UNKNOWN');
    expect(executedSql).toContain('ROLLBACK');

    // Change-request caller (applyConfigurationTarget) also fails closed with 503
    await expect(
      applyConfigurationTarget(fakeClient as any, {
        targetId: KNOWLEDGE_ID,
        approved: { knowledgeCoreCredentialRef: 'knowledge-source/team-notes-rotated' },
        deciderPrincipalId: CALLER_ID,
        deciderScopes: ['root'],
        actor: { principalId: CALLER_ID, handle: 'fixture-caller', authMethod: 'session' },
        evidence: { tokenId: 'tok-1', method: 'totp', approvalId: 'app-1' },
      }),
    ).rejects.toMatchObject({
      status: 503,
      code: 'LIFECYCLE_STATE_UNKNOWN',
    });

    // Non-knowledge Connector service remains completely unguarded
    currentHead = makeServiceDbRow(PLAIN_ID);
    registeredRowPresent = false;
    const plainPub = await httpCall('PUT', `/services/${PLAIN_ID}/descriptor`, 'principal_api_key', {
      descriptor: { options: [] },
    });
    expect(plainPub.status).toBe(201);
  });

  it('refuses unaccepted resulting digests with 409 LIFECYCLE_STATE_NOT_ACCEPTED naming the sha256 digest and records refusal on pin status', async () => {
    const renewalTime = new Date(Date.now() - 2_000);
    seedStateDigestPin([DIGEST_V1], renewalTime);

    const pub = await httpCall('PUT', `/services/${KNOWLEDGE_ID}/descriptor`, 'session', { descriptor: DESC_V2 });
    expect(pub.status).toBe(409);
    expect(pub.json.code).toBe('LIFECYCLE_STATE_NOT_ACCEPTED');
    expect(pub.json.lifecycleStateDigest).toBe(DIGEST_V2);
    expect(pub.json.details?.lifecycleStateDigest).toBe(DIGEST_V2);
    expect(pub.json.message).toContain(DIGEST_V2);
    expect(executedSql).toContain('ROLLBACK');
    expect(executedSql.some((q) => q.startsWith('INSERT INTO'))).toBe(false);

    const pinAfterDescriptorRefusal = readLifecyclePinStatusView(KNOWLEDGE_ID);
    expect(pinAfterDescriptorRefusal.lastRefusalReason).toBe('service_state_not_accepted');
    expect(pinAfterDescriptorRefusal.lastRefusalAt).not.toBeNull();
    expect(pinAfterDescriptorRefusal.currentServiceState).toBe(DIGEST_V1);
    expect(pinAfterDescriptorRefusal.lastGoodRenewalAt).toBe(renewalTime.toISOString());

    // Owner-plane update with uppercase group UUID computes digest over normalized lowercase value and refuses 409 naming DIGEST_OWNER_ROTATED
    executedSql.length = 0;
    const own = await httpCall('PATCH', `/services/${KNOWLEDGE_ID}/owner-plane`, 'session', {
      knowledgeCoreCredentialRef: 'knowledge-source/team-notes-rotated',
      knowledgeRelevantGroups: [GROUP_NORM_UPPER],
    });
    expect(own.status).toBe(409);
    expect(own.json.code).toBe('LIFECYCLE_STATE_NOT_ACCEPTED');
    expect(own.json.lifecycleStateDigest).toBe(DIGEST_OWNER_ROTATED);
    expect(own.json.details?.lifecycleStateDigest).toBe(DIGEST_OWNER_ROTATED);
    expect(executedSql).toContain('ROLLBACK');

    // Change-request caller forwards lifecycleStateDigest in details
    await expect(
      applyConfigurationTarget(fakeClient as any, {
        targetId: KNOWLEDGE_ID,
        approved: {
          knowledgeCoreCredentialRef: 'knowledge-source/team-notes-rotated',
          knowledgeRelevantGroups: [GROUP_NORM_LOWER],
        },
        deciderPrincipalId: CALLER_ID,
        deciderScopes: ['root'],
        actor: { principalId: CALLER_ID, handle: 'fixture-caller', authMethod: 'session' },
        evidence: { tokenId: 'tok-1', method: 'totp', approvalId: 'app-1' },
      }),
    ).rejects.toMatchObject({
      status: 409,
      code: 'LIFECYCLE_STATE_NOT_ACCEPTED',
      refusal: expect.objectContaining({ lifecycleStateDigest: DIGEST_OWNER_ROTATED }),
    });

    // Once staged in acceptedServiceStates (2-state overlap), both writes succeed!
    seedStateDigestPin([DIGEST_V1, DIGEST_V2]);
    const stagedPub = await httpCall('PUT', `/services/${KNOWLEDGE_ID}/descriptor`, 'session', { descriptor: DESC_V2 });
    expect(stagedPub.status).toBe(201);

    seedStateDigestPin([DIGEST_V1, DIGEST_OWNER_ROTATED]);
    const stagedOwn = await httpCall('PATCH', `/services/${KNOWLEDGE_ID}/owner-plane`, 'session', {
      knowledgeCoreCredentialRef: 'knowledge-source/team-notes-rotated',
      knowledgeRelevantGroups: [GROUP_NORM_UPPER],
    });
    expect(stagedOwn.status).toBe(200);
  });

  it('preserves transition invariance (E901 §4 / Q5 A): legacy expectedServiceRevision mode is never blocked by acceptedServiceStates', async () => {
    seedLegacyRevisionPin(REV_1);
    expect(readLifecyclePinStatusView(KNOWLEDGE_ID).pinMode).toBe('revision');

    const pub = await httpCall('PUT', `/services/${KNOWLEDGE_ID}/descriptor`, 'session', { descriptor: DESC_V2 });
    expect(pub.status).toBe(201);

    const own = await httpCall('PATCH', `/services/${KNOWLEDGE_ID}/owner-plane`, 'session', {
      knowledgeCoreCredentialRef: 'knowledge-source/team-notes-rotated',
    });
    expect(own.status).toBe(200);
    expect(readLifecyclePinStatusView(KNOWLEDGE_ID).lastRefusalReason).toBeNull();
  });

  it('supports ?dryRun=true digest preview matching scripts/lifecycle-state-digest.py without mutating DB or refusing 409', async () => {
    // Verify offline CLI helper computes identical digest
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pin-s2-digest-'));
    try {
      const descPath = path.join(tmpDir, 'descriptor.json');
      const ownerPath = path.join(tmpDir, 'owner-plane.json');
      fs.writeFileSync(descPath, JSON.stringify(DESC_V2), 'utf8');
      fs.writeFileSync(ownerPath, JSON.stringify(defaultOwnerPlane()), 'utf8');
      const cliStdout = execFileSync(
        'python3',
        [
          DIGEST_SCRIPT_PATH,
          '--service-id',
          KNOWLEDGE_ID,
          '--descriptor',
          descPath,
          '--owner-plane',
          ownerPath,
        ],
        { encoding: 'utf8' },
      ).trim();
      expect(cliStdout).toBe(DIGEST_V2);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    seedStateDigestPin([DIGEST_V1]);

    // Unaccepted descriptor dry-run -> 201 with dryRun: true, lifecycleStateAccepted: false, ROLLBACK, no refusal recorded
    const dryPub = await httpCall(
      'PUT',
      `/services/${KNOWLEDGE_ID}/descriptor?dryRun=true`,
      'session',
      { descriptor: DESC_V2 },
    );
    expect(dryPub.status).toBe(201);
    expect(dryPub.json).toMatchObject({
      success: true,
      dryRun: true,
      lifecycleStateDigest: DIGEST_V2,
      lifecycleStateAccepted: false,
    });
    expect(executedSql[executedSql.length - 1]).toBe('ROLLBACK');
    expect(readLifecyclePinStatusView(KNOWLEDGE_ID).lastRefusalReason).toBeNull();

    // Unaccepted owner-plane dry-run -> 200 with dryRun: true, lifecycleStateAccepted: false, ROLLBACK
    executedSql.length = 0;
    const dryOwn = await httpCall(
      'PATCH',
      `/services/${KNOWLEDGE_ID}/owner-plane?dryRun=true`,
      'session',
      {
        knowledgeCoreCredentialRef: 'knowledge-source/team-notes-rotated',
        knowledgeRelevantGroups: [GROUP_NORM_UPPER],
      },
    );
    expect(dryOwn.status).toBe(200);
    expect(dryOwn.json).toMatchObject({
      success: true,
      dryRun: true,
      lifecycleStateDigest: DIGEST_OWNER_ROTATED,
      lifecycleStateAccepted: false,
    });
    expect(executedSql[executedSql.length - 1]).toBe('ROLLBACK');
    expect(readLifecyclePinStatusView(KNOWLEDGE_ID).lastRefusalReason).toBeNull();

    // Accepted dry-run -> lifecycleStateAccepted: true
    seedStateDigestPin([DIGEST_V1, DIGEST_V2]);
    const dryAccepted = await httpCall(
      'PUT',
      `/services/${KNOWLEDGE_ID}/descriptor?dryRun=true`,
      'session',
      { descriptor: DESC_V2 },
    );
    expect(dryAccepted.status).toBe(201);
    expect(dryAccepted.json.lifecycleStateAccepted).toBe(true);
  });

  it('enforces deliberate-stop override (Q2 A): refuses bearer/CLI callers 403, requires fresh single-use step-up on human sessions, and records audit metadata', async () => {
    seedStateDigestPin([DIGEST_V1]);

    // Every bearer credential + CLI handoff session is refused 403 BEARER_ACT_REQUIRES_SESSION on BOTH routes
    for (const caller of ['principal_api_key', 'legacy_api_key', 'reports_read_key', 'cli_session']) {
      const pubBearer = await httpCall('PUT', `/services/${KNOWLEDGE_ID}/descriptor`, caller, {
        descriptor: DESC_V2,
        allowUnacceptedLifecycleState: true,
        stepUpToken: 'rhsu_any',
      });
      expect(pubBearer.status).toBe(403);
      expect(pubBearer.json.code).toBe('BEARER_ACT_REQUIRES_SESSION');

      const ownBearer = await httpCall('PATCH', `/services/${KNOWLEDGE_ID}/owner-plane`, caller, {
        knowledgeCoreCredentialRef: 'knowledge-source/team-notes-rotated',
        allowUnacceptedLifecycleState: true,
        stepUpToken: 'rhsu_any',
      });
      expect(ownBearer.status).toBe(403);
      expect(ownBearer.json.code).toBe('BEARER_ACT_REQUIRES_SESSION');
    }
    expect(stepUpConsume).not.toHaveBeenCalled();

    // Human login session with allowUnacceptedLifecycleState: true but NO stepUpToken -> 403 STEP_UP_REQUIRED + challenge
    const noTokenPub = await httpCall('PUT', `/services/${KNOWLEDGE_ID}/descriptor`, 'session', {
      descriptor: DESC_V2,
      allowUnacceptedLifecycleState: true,
    });
    expect(noTokenPub.status).toBe(403);
    expect(noTokenPub.json.code).toBe('STEP_UP_REQUIRED');
    expect(noTokenPub.json.stepUp).toMatchObject({
      action: LIFECYCLE_DELIBERATE_STOP_STEP_UP_ACTION,
      targetId: KNOWLEDGE_ID,
    });

    // stepUpToken without allowUnacceptedLifecycleState: true -> 400 INVALID_SERVICE_VALUE
    const tokenAlone = await httpCall('PATCH', `/services/${KNOWLEDGE_ID}/owner-plane`, 'session', {
      knowledgeCoreCredentialRef: 'knowledge-source/team-notes-rotated',
      stepUpToken: 'rhsu_valid',
    });
    expect(tokenAlone.status).toBe(400);
    expect(tokenAlone.json.code).toBe('INVALID_SERVICE_VALUE');

    // Stale revision (412) fails BEFORE consuming single-use step-up token!
    const staleRev = await httpCall(
      'PUT',
      `/services/${KNOWLEDGE_ID}/descriptor`,
      'session',
      {
        descriptor: DESC_V2,
        allowUnacceptedLifecycleState: true,
        stepUpToken: 'rhsu_valid',
      },
      'deadbeef-dead-4ead-8ead-deadbeefdead',
    );
    expect(staleRev.status).toBe(412);
    expect(stepUpConsume).not.toHaveBeenCalled();

    // Invalid/replayed stepUpToken rejected by stepUpService.consume -> 403 STEP_UP_INVALID and ROLLBACK
    stepUpConsume.mockRejectedValueOnce(new StepUpError(403, 'STEP_UP_INVALID', 'Step-up token already consumed'));
    const badToken = await httpCall('PUT', `/services/${KNOWLEDGE_ID}/descriptor`, 'session', {
      descriptor: DESC_V2,
      allowUnacceptedLifecycleState: true,
      stepUpToken: 'rhsu_replayed',
    });
    expect(badToken.status).toBe(403);
    expect(badToken.json.code).toBe('STEP_UP_INVALID');
    expect(executedSql[executedSql.length - 1]).toBe('ROLLBACK');

    // Valid human session + stepUpToken on descriptor publish -> 201 + audit metadata recorded
    auditRecord.mockClear();
    stepUpConsume.mockResolvedValueOnce({ tokenId: 'su-desc-1', method: 'totp' });
    const okPub = await httpCall('PUT', `/services/${KNOWLEDGE_ID}/descriptor`, 'session', {
      descriptor: DESC_V2,
      allowUnacceptedLifecycleState: true,
      stepUpToken: 'rhsu_fresh_1',
    });
    expect(okPub.status).toBe(201);
    expect(stepUpConsume).toHaveBeenCalledWith(fakeClient, {
      token: 'rhsu_fresh_1',
      principalId: CALLER_ID,
      action: LIFECYCLE_DELIBERATE_STOP_STEP_UP_ACTION,
      targetId: KNOWLEDGE_ID,
    });
    expect(auditRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'service.descriptor_publish',
        resourceId: KNOWLEDGE_ID,
        metadata: expect.objectContaining({
          allowUnacceptedLifecycleState: true,
          deliberateLifecycleStop: true,
          resultingLifecycleState: DIGEST_V2,
          stepUpTokenId: 'su-desc-1',
          stepUpMethod: 'totp',
        }),
      }),
      fakeClient,
    );

    // Valid dashboard_jwt human session + stepUpToken on owner-plane update -> 200 + audit metadata recorded
    auditRecord.mockClear();
    stepUpConsume.mockResolvedValueOnce({ tokenId: 'su-owner-2', method: 'webauthn' });
    const okOwn = await httpCall('PATCH', `/services/${KNOWLEDGE_ID}/owner-plane`, 'dashboard_jwt', {
      knowledgeCoreCredentialRef: 'knowledge-source/team-notes-rotated',
      knowledgeRelevantGroups: [GROUP_NORM_UPPER],
      allowUnacceptedLifecycleState: true,
      stepUpToken: 'rhsu_fresh_2',
    });
    expect(okOwn.status).toBe(200);
    expect(auditRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'subscription.configuration.update',
        resourceId: KNOWLEDGE_ID,
        metadata: expect.objectContaining({
          allowUnacceptedLifecycleState: true,
          deliberateLifecycleStop: true,
          resultingLifecycleState: DIGEST_OWNER_ROTATED,
          stepUpTokenId: 'su-owner-2',
          stepUpMethod: 'webauthn',
        }),
      }),
      fakeClient,
    );
  });
});

describe('PIN S2 — MCP schema exclusion, REST + MCP pin status parity (E537), and digest reversibility', () => {
  it('excludes allowUnacceptedLifecycleState from every MCP tool schema and proves single-clause MODEL_FACING_TEXT_DIGEST reversibility', () => {
    for (const tool of MCP_TOOLS) {
      const serialized = JSON.stringify(tool.inputSchema ?? {});
      expect(serialized).not.toContain('allowUnacceptedLifecycleState');
    }

    const PRE_S2_DIGEST = 'sha256-a995bcd9e3c022b56854e88ca5a89d0a871a963a2b67037ba0ef5ec5757f6695';
    const ADDED_CLAUSE =
      ', plus lifecyclePin (currentServiceState, acceptedServiceStates, acceptedStateCount, lastGoodRenewalAt, lastRefusalReason, lastRefusalAt, staleSinceAt)';

    const statusTool = MCP_TOOLS.find((t) => t.name === 'relayhall_knowledge_source_status_get');
    expect(statusTool).toBeDefined();
    expect(statusTool!.description).toContain(ADDED_CLAUSE);

    const SR_S1_S2_CLAUSE = ' A group may carry reading (kinds, rules, optional hint and reranker); a hit may carry match (words share, optional meaning, strength, wordScoreRaw and rules), and a non-empty group with no strong hit states No strong match.';
    const revertedManifest = [
      `INSTRUCTIONS\n${INSTRUCTIONS.replace('\n\nShepherd: arm, park, re-arm (within run retries), change the implementer model or effort, or post guidance without implementing or approving.', '')}`,
      ...MCP_TOOLS.filter((t) => ![
        'relayhall_reports_access_dry_run',
        'relayhall_knowledge_content_statistics_get',
        'relayhall_access_object_get',
        'relayhall_gateway_verify_identity',
        'relayhall_gateway_confirm_link',
        'relayhall_gateway_access_check',
        'relayhall_gateway_execute',
        'relayhall_identity_links_list',
        // Card 430db0a2 (CC-1): read-only content-consent inspector.
        'relayhall_task_content_consent_get',
        // CodeMap RM-5 (e0a8eec2): repository governance & structural graph reads.
        'relayhall_knowledge_repository_list', 'relayhall_knowledge_repository_get',
        'relayhall_knowledge_forge_list', 'relayhall_knowledge_forge_discover',
        'relayhall_knowledge_repository_register', 'relayhall_knowledge_repository_update',
        'relayhall_knowledge_repository_attach', 'relayhall_knowledge_repository_detach',
        'relayhall_knowledge_repository_rebuild', 'relayhall_knowledge_repository_unregister',
        'relayhall_knowledge_repository_erase', 'relayhall_codemap_status',
        'relayhall_codemap_search', 'relayhall_codemap_neighborhood',
        'relayhall_codemap_path', 'relayhall_codemap_file',
        // Cards dac2ca71 / 5854f0d6 (E961): the two Task-session reads.
        'relayhall_task_session_activity_list',
        'relayhall_task_sessions_get',
        'relayhall_blueprint_validate',
        'relayhall_blueprint_create',
        'relayhall_blueprint_version_create',
        'relayhall_blueprint_draft_edit',
        'relayhall_blueprint_capture',
        'relayhall_blueprint_import',
        'relayhall_blueprint_export',
        'relayhall_blueprint_submit',
        'relayhall_blueprint_withdraw',
        'relayhall_blueprint_ledger',
        'relayhall_access_map_categories',
        'relayhall_access_map_neighbours',
        'relayhall_access_map_why',
        'relayhall_access_map_path',
  'relayhall_access_map_requirements',
        'relayhall_access_map_simulate',
        'relayhall_access_map_search',
        // F9 Tool Registry Slice 1 (E1053): read-only tool introspection.
        'relayhall_tool_list',
        'relayhall_tool_get',
        'relayhall_connector_client_get',
        'relayhall_review_escalate',
        'relayhall_subtask_escalate',
        'relayhall_task_roles_set',
        'relayhall_task_rearm',
        'relayhall_task_guide',
        'relayhall_report_restore',
        'relayhall_knowledge_document_upload',
        // SD-C3 (178f9aa3) & X3: read-only settings status tools added after PIN S2.
        'relayhall_service_selectability_settings_get',
        // X2 (E1370): Connector capability descriptor introspection added after PIN S2.
        'relayhall_service_descriptor_get',
        // Card e8abb985 OL-1: option history and version diff reads added after PIN S2.
        'relayhall_service_descriptor_history',
        'relayhall_service_descriptor_diff',
        // Card e8abb985 OL-3: the Affected assignments queue read added after PIN S2.
        'relayhall_connector_drift_list',
        // Card e8abb985 OL-4: the bulk remap's dry run added after PIN S2.
        'relayhall_connector_drift_remap_preview',
        'relayhall_service_execution_choices_settings_get',
        'relayhall_knowledge_document_resolve',
        'relayhall_telemetry_series_get',
        // Stats & Analytics v2 S1/S4 (card 529a9c61): added after PIN S2.
        'relayhall_stats_subjects_list',
        'relayhall_stats_work_get',
        'relayhall_stats_compare_get',
        // F7-QUOTA S1 (card 5908f92c): the two usage-quota tools, added after PIN S2.
        'relayhall_usage_quota_report',
        'relayhall_usage_quota_list',
        // F7-QUOTA S2 (card 5908f92c): the limits read, added after PIN S2.
        'relayhall_quota_get',
        // Runner identity S2 (cards 94da35d1 / 7ad3f3f0): invoker statement pull & disclosure settings read, added after PIN S2.
        'relayhall_task_invoker_assertion_get',
        'relayhall_service_invoker_disclosure_get',
        // E1514 (card 423a35d2): attached file read added after PIN S2.
        'relayhall_skill_file_get',
        // Card 2bc7b303 Gap C: bulk unarchive MCP tool added after PIN S2.
        'relayhall_task_unarchive_bulk',
        // Card 1f225c9f: Task review & Stuck control MCP tools added after PIN S2.
        'relayhall_task_review_controls_get',
        'relayhall_task_stuck_raise',
        'relayhall_task_stuck_respond',
        'relayhall_task_review_allowance_extend',
        'relayhall_task_resume',
      ].includes(t.name)).map((t) => {
        let desc = t.name === 'relayhall_task_stream_append' ? 'Append an attributed Task stream entry. Oversized entries auto-promote without failing. Reported provenance requires Service authority.' : t.description;
        // Q3c option C (E1417) reworded three completion sentences later; PIN S2 predates it.
        desc = preQ3cOptionCDescription(t.name, desc);
        if (t.name === 'relayhall_knowledge_source_search') desc = desc.replace(SR_S1_S2_CLAUSE, '');
        if (t.name === 'relayhall_knowledge_source_status_get') desc = desc.replace(ADDED_CLAUSE, '');
        // Card e8abb985 OL-3 named the adjust kind in relayhall_action_items_list later; PIN S2 predates it.
        if (t.name === 'relayhall_action_items_list') desc = desc.replace('(Decisions, Verify, Stuck, Skill reviews and Connectors whose drifted options need adjustment)', '(Decisions, Verify, Stuck and Skill reviews)');
        // ATT-B3 (9b30eb36) widened relayhall_task_reference_create for knowledge-document later; PIN S2 predates it.
        if (t.name === 'relayhall_task_reference_create') desc = 'Add a typed Task Reference. Unknown plugin kinds are preserved as inert namespaced rows.';
        // Card 53e5e0ce (E1236) corrected relayhall_knowledge_document_retire's byte sentence later; PIN S2 predates it.
        if (t.name === 'relayhall_knowledge_document_commit') {
          desc = desc.replace(
            'created via CLI, REST streaming upload, relayhall_knowledge_document_upload, or by relayhall_knowledge_document_retire',
            'created via CLI or REST streaming upload, or by relayhall_knowledge_document_retire',
          );
        }
        if (t.name === 'relayhall_knowledge_document_retire') desc = 'Propose retiring a document you authored from its sealed handle (action "retire" on kind "document"). Returns a retire proposal and previewDigest; nothing is retired until you commit that proposal with relayhall_knowledge_document_commit. Bytes never travel over MCP, and review-release of a paused document is an owner login-session step-up act not offered over MCP.';
        // Bulk v1.3 Slice 2 added a bulk clause to relayhall_access_request; PIN S2 predates it.
        if (t.name === 'relayhall_access_request') desc = desc.replace(" For multi-object bulk changes (task.roles, task.access, phase.access, task.account_owner): action 'preview_bulk' previews and writes nothing, and action 'file_bulk' files ONE bulk request over up to 500 explicit targetIds or a typed selector matching up to 5,000 objects (task.roles excludes completed and archived Tasks and enforces G(Task) per Task; already-at-target items skip at filing; onIneligible defaults to skip for selector and reject for targetIds). On a bulk request, action 'status' returns summary counts and bulkRun progress without dumping all IDs, and action 'bulk_items' pages items filtered by your live read access.", '');
        // My requests S4 (card aa3f2a58) added the scope 'subtree' sentence to relayhall_access_request later; PIN S2 predates it.
        if (t.name === 'relayhall_access_request') desc = desc.replace(" With scope 'subtree' (default 'own') it lists your own requests and those of the Agents under you, newest 200, each as one row (who filed it, what it asks, for whom, its state and reason, when it lapses, the collect deadline, whether you may withdraw it), never a sibling Connector's or your Account's own.", '');
        // Card 419b1909 moved this description later (the board pages the list); PIN S2 predates it.
        if (t.name === 'relayhall_principal_list') desc = 'List configured human, service and agent principals. Read-only: principal creation and update are owner-plane and have no MCP surface (design 4d961e37 §9.3).';
        // Card 2bc7b303 keyed the bulk archive later (E960 item 3); PIN S2 predates it.
        if (t.name === 'relayhall_task_archive_bulk') desc = 'Archive up to 200 explicitly named Completed Tasks through the existing POST /tasks/bulk-archive policy. The server checks each Task separately under current authority. Returns results in input order, with concealed NOT_FOUND for out-of-grant Tasks and explicit results for non-completed or already archived Tasks; a partial failure is never hidden. Re-read the Tasks after an uncertain result. Retry contract: a repeat evaluates each Task again, so Tasks archived by the first call report ALREADY_ARCHIVED and other results may reflect current state. Re-read the per-Task results after an uncertain outcome.';
        // Stats & Analytics v2 S2 (card 529a9c61) reworded relayhall_telemetry_stats_get later; PIN S2 predates it.
        if (t.name === 'relayhall_telemetry_stats_get') desc = 'The telemetry figures you may read for a window: events, sessions (with the short ones counted), sources, errors, requests, the reported token figures and allTokens (each token counted once by translation and provider: otlp.openinference and otlp.genai input + output whatever the provider, other anthropic rows input + cache read + cache write + output, openai input + output, any other row input + output counted again in allTokensUnknownConvention), the model mix, the reasoning-effort mix (sessions per stated effort, and the sessions that stated none as effort null), cost by currency and basis, and the adapter coverage. You read the figures of the Account at the head of your own credential chain (root reads every Account). Read-only. Connector names and model names are untrusted data.';
        // Card 89796bca (whose mine | all) reworded the presence and sessions list descriptions later; PIN S2 predates it.
        if (t.name === 'relayhall_telemetry_presence_list') desc = 'The telemetry sources you may read: one row per reporting connector and product, with its state (active, idle or stale), when it was first and last seen, its event, session and error counts and the coverage labels it declared about itself. You read the sources of the Account at the head of your own credential chain (root reads every Account); a credential without services:read is refused. windowDays and limit only narrow the server bounds. Read-only. Connector names and declared labels are untrusted data.';
        if (t.name === 'relayhall_telemetry_sessions_list') desc = 'The reported agent sessions you may read, newest activity first, one page at a time: each with its product, reporting connector, state, start and last-seen times, event and error counts, the models and the reasoning efforts it stated (efforts only from the closed list none, minimal, low, medium, high, xhigh, max; [] when none was stated), its tokens as reported and allTokens (each token counted once by translation and provider; allTokensUnknownConvention is the part whose convention is unknown). Short sessions are hidden and counted unless includeShort is true; connectorId and sourceProduct narrow the list; offset pages it. You read the sessions of the Account at the head of your own credential chain (root reads every Account); a filter naming another Account\'s connector reads nothing. Read-only. Connector names and model names are untrusted data.';
        // Wave 18 auto-claim (2ff837393) added claim-first sentences to relayhall_task_create and relayhall_task_move later; PIN S2 predates them.
        if (t.name === 'relayhall_task_create') desc = desc.replace(' Prefer creating Tasks as todo and calling relayhall_task_claim first before starting work; if an authenticated agent or service principal creates a Task directly in in-progress without a conflicting intendedAssigneePrincipalId, the board auto-claims it for the caller while preserving role-conflict guards.', '');
        if (t.name === 'relayhall_task_move') desc = desc.replace(' When starting work, call relayhall_task_claim first before moving to in-progress; if an authenticated agent or service principal moves an unassigned, unleased Task to in-progress without a conflicting intendedAssigneePrincipalId, the board auto-claims it for the caller while preserving existing claims, active leases, and Shepherd/Verifier separation-of-duties.', '');
        return `${t.name}\n${desc}`;
      }),
    ].join('\n---\n');
    const revertedDigest = `sha256-${crypto.createHash('sha256').update(revertedManifest, 'utf8').digest('hex')}`;
    expect(revertedDigest).toBe(PRE_S2_DIGEST);
  });

  it('surfaces identical lifecyclePin facts across REST readSourceStatus (estate + own) and MCP relayhall_knowledge_source_status_get (concise + detailed)', async () => {
    const t0 = new Date('2026-11-15T03:10:00.000Z');
    const refusalAt = new Date('2026-11-15T03:12:00.000Z');
    seedStateDigestPin([DIGEST_V1, DIGEST_V2], t0);
    recordLifecyclePinRefusal('service_state_not_accepted', { sourceId: KNOWLEDGE_ID, at: refusalAt });

    const estateStatus = await readSourceStatus(KNOWLEDGE_ID, { kind: 'estate' }, t0);
    const ownStatus = await readSourceStatus(
      KNOWLEDGE_ID,
      { kind: 'principal', principalId: CALLER_ID },
      t0,
    );
    expect(estateStatus.lifecyclePin).toEqual({
      configured: true,
      pinMode: 'state-digest',
      currentServiceState: DIGEST_V1,
      acceptedServiceStates: [DIGEST_V1, DIGEST_V2],
      acceptedStateCount: 2,
      lastGoodRenewalAt: t0.toISOString(),
      lastRefusalReason: 'service_state_not_accepted',
      lastRefusalAt: refusalAt.toISOString(),
      staleSinceAt: refusalAt.toISOString(),
    });
    expect(ownStatus.lifecyclePin).toEqual(estateStatus.lifecyclePin);

    boardMock.mockResolvedValue({ success: true, ...estateStatus });
    const statusTool = toolByName('relayhall_knowledge_source_status_get')!;

    const conciseText = await statusTool.handler(
      { source: KNOWLEDGE_ID, response_format: 'concise' },
      { authorization: 'Bearer rh_test', toolName: 'relayhall_knowledge_source_status_get' },
    );
    expect(conciseText).toContain('lifecyclePin: mode=state-digest');
    expect(conciseText).toContain(`current=${DIGEST_V1}`);
    expect(conciseText).toContain(`accepted=2 (${DIGEST_V1}, ${DIGEST_V2})`);
    expect(conciseText).toContain(`lastRenewal=${t0.toISOString()}`);
    expect(conciseText).toContain(`lastRefusal=service_state_not_accepted at ${refusalAt.toISOString()}`);
    expect(conciseText).toContain(`staleSince=${refusalAt.toISOString()}`);

    const detailedText = await statusTool.handler(
      { source: KNOWLEDGE_ID, response_format: 'detailed' },
      { authorization: 'Bearer rh_test', toolName: 'relayhall_knowledge_source_status_get' },
    );
    const detailedJson = JSON.parse(detailedText);
    expect(detailedJson.lifecyclePin).toEqual(estateStatus.lifecyclePin);
  });
});
