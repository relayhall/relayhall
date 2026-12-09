import crypto from 'crypto';
import http from 'http';
import express, { type NextFunction, type Response } from 'express';

jest.mock('../db/connection', () => ({
  pool: {
    query: jest.fn(),
    connect: jest.fn(),
  },
}));

import {
  GATEWAY_WORK_PLANE_SCOPES,
  GatewayError,
  OBO_TOKEN_PATTERN,
  TYPED_CONFIRM_CODE_PATTERN,
  URL_SECRET_PATTERN,
  assertGatewayBorderEnabled,
  clampOboTtlSeconds,
  deriveGatewayIsolationKeys,
  equalHex,
  gatewayClearanceRefusedBody,
  gatewaySourceAuthority,
  generateCrockfordConfirmCode,
  generateOboToken,
  generateUrlSecret,
  intersectGatewayScopes,
  isGatewayBorderEnabled,
  normalizeProjectFilterIds,
  normalizeVenueClearanceScopes,
  normalizeVerifyConfigJson,
  redactVerifyConfigJson,
  sha256Hex,
  verifyPlatformEventSignature,
} from '../services/gateway/GatewaySecurity';
import {
  authorizationService,
  type AuthorizationActor,
  type DelegationActorLink,
} from '../services/AuthorizationService';
import { explicitTaskActionCaps } from '../services/ExplicitTaskActionCaps';
import {
  applyGatewayFeedPayload,
  applyGatewayStreamMetadata,
  currentGatewayOboContext,
  gatewayViaSummary,
  runInGatewayOboContext,
  type GatewayOboContext,
} from '../utils/gatewayOboContext';
import {
  acceptPrincipalKey,
  isGatewayControlRestAllowed,
  type AuthRequest,
} from '../middleware/auth';
import fs from 'fs';
import path from 'path';
import {
  actorFromRequest,
  allowGatewayOboDoor,
  isGatewayOboRestPathAllowed,
} from '../middleware/sharedAuthorization';
import {
  GATEWAY_CONTROL_MCP_TOOLS,
  GATEWAY_OBO_MCP_TOOLS,
  dispatchMcpToolCall,
} from '../mcp/server';
import { executeGatewayMcpTool } from '../mcp/gatewayExecute';
import { gatewayOboService } from '../services/gateway/GatewayOboService';
import * as McpBootstrapService from '../services/McpBootstrapService';
import { principalService } from '../services/PrincipalService';
import gatewayRouter from '../routes/gateway';
import { gatewayVerificationService } from '../services/gateway/GatewayVerificationService';
import { feedEventService } from '../services/FeedEventService';

const P1 = '11111111-1111-4111-8111-111111111111';
const P2 = '22222222-2222-4222-8222-222222222222';
const GW_P = '33333333-3333-4333-8333-333333333333';
const GW_S = '44444444-4444-4444-8444-444444444444';
const SUBJ = '55555555-5555-4555-8555-555555555555';
const TASK_1 = '66666666-6666-4666-8666-666666666666';
const TASK_2 = '77777777-7777-4777-8777-777777777777';
const RPT_1 = '88888888-8888-4888-8888-888888888888';

function makeOboActor(opts: {
  role?: string;
  scopes?: string[];
  projectFilterIds?: string[] | null;
  suppressAdministratorArm?: boolean;
} = {}): AuthorizationActor {
  const scopes = opts.scopes ?? ['projects:read', 'tasks:read', 'tasks:write', 'reports:read', 'reports:write'];
  const objects = opts.projectFilterIds
    ? opts.projectFilterIds.flatMap((pid) => ([
        { resourceType: 'project' as const, selectorForm: 'exact' as const, selectorIds: [pid], verbs: ['read' as const, 'write' as const] },
        { resourceType: 'phase' as const, selectorForm: 'all-in-project' as const, selectorIds: [pid], verbs: ['read' as const, 'write' as const] },
        { resourceType: 'task' as const, selectorForm: 'all-in-project' as const, selectorIds: [pid], verbs: ['read' as const, 'write' as const] },
        { resourceType: 'report' as const, selectorForm: 'all-in-project' as const, selectorIds: [pid], verbs: ['read' as const, 'write' as const] },
      ]))
    : ('parent' as const);
  const links: DelegationActorLink[] = [
    {
      principalId: GW_P,
      kind: 'service',
      role: null,
      parentPrincipalId: SUBJ,
      boundTaskId: null,
      legacyIdentity: false,
      ownExpression: { scopes, objects },
      syntheticOboLink: true,
      venueProjectFilterIds: opts.projectFilterIds ?? null,
    },
    {
      principalId: SUBJ,
      kind: 'human',
      role: opts.role ?? 'admin',
      parentPrincipalId: null,
      boundTaskId: null,
      legacyIdentity: false,
      ownExpression: null,
    },
  ];
  return {
    principalId: SUBJ,
    handle: 'alice',
    role: 'agent',
    scopes,
    authenticated: true,
    suppressAdministratorArm: opts.suppressAdministratorArm ?? true,
    delegation: { links },
  };
}

describe('F8 GatewaySecurity primitives, crypto & scope intersections', () => {
  const origEnv = { ...process.env };
  afterEach(() => {
    process.env = { ...origEnv };
  });

  it('enforces RELAYHALL_GATEWAY_BORDER_ENABLED fail-closed OFF by default and 503 unless true', () => {
    delete process.env.RELAYHALL_GATEWAY_BORDER_ENABLED;
    expect(isGatewayBorderEnabled()).toBe(false);
    expect(() => assertGatewayBorderEnabled()).toThrow(GatewayError);
    try {
      assertGatewayBorderEnabled();
    } catch (e: any) {
      expect(e.status).toBe(503);
      expect(e.code).toBe('GATEWAY_BORDER_DISABLED');
    }
    process.env.RELAYHALL_GATEWAY_BORDER_ENABLED = 'true';
    expect(isGatewayBorderEnabled()).toBe(true);
    expect(() => assertGatewayBorderEnabled()).not.toThrow();
    process.env.RELAYHALL_GATEWAY_BORDER_ENABLED = 'false';
    expect(isGatewayBorderEnabled()).toBe(false);
    expect(() => assertGatewayBorderEnabled()).toThrow(GatewayError);
    try {
      assertGatewayBorderEnabled();
    } catch (e: any) {
      expect(e.status).toBe(503);
      expect(e.code).toBe('GATEWAY_BORDER_DISABLED');
    }
  });

  it('generates well-formed tokens/secrets/Crockford codes and clamps OBO TTL to [30, 900]', () => {
    for (let i = 0; i < 10; i++) {
      expect(generateOboToken()).toMatch(OBO_TOKEN_PATTERN);
      expect(generateUrlSecret()).toMatch(URL_SECRET_PATTERN);
      const code = generateCrockfordConfirmCode();
      expect(code).toMatch(TYPED_CONFIRM_CODE_PATTERN);
      expect(code).not.toMatch(/[ILOU]/);
    }
    expect(clampOboTtlSeconds(undefined)).toBe(300);
    expect(clampOboTtlSeconds('bad')).toBe(300);
    expect(clampOboTtlSeconds(5)).toBe(30);
    expect(clampOboTtlSeconds(7200)).toBe(900);
    expect(clampOboTtlSeconds(120.9)).toBe(120);
  });

  it('validates equalHex timing-safe comparisons and sha256Hex', () => {
    const h = sha256Hex('hello');
    expect(equalHex(h, h)).toBe(true);
    expect(equalHex(h, h.slice(0, -1) + (h.endsWith('0') ? '1' : '0'))).toBe(false);
    expect(equalHex(h, h + '00')).toBe(false);
    expect(equalHex('', '')).toBe(false);
    expect(equalHex(h, null)).toBe(false);
  });

  it('derives deterministic HMAC isolation keys varying on epoch/user/venue and fails closed in prod without secret', () => {
    process.env.RELAYHALL_GATEWAY_ISOLATION_SECRET = ['test', 'isolation', 'key', 'fixture', 'material'].join('-');
    const base = {
      provider: 'discord',
      workspaceId: 'guild-1',
      subjectAccountId: SUBJ,
      identityLinkId: P1,
      venueKind: 'channel',
      venueExternalId: 'c-1',
      clearanceEpoch: 3,
    };
    const k1 = deriveGatewayIsolationKeys(base);
    const k2 = deriveGatewayIsolationKeys(base);
    expect(k1).toEqual(k2);
    expect(k1.userSessionKey).toMatch(/^gw_usr_[0-9a-f]{64}$/);
    expect(k1.venueSessionKey).toMatch(/^gw_ven_[0-9a-f]{64}$/);
    expect(k1.sessionIsolationKey).toMatch(/^gw_iso_[0-9a-f]{64}$/);

    const bumped = deriveGatewayIsolationKeys({ ...base, clearanceEpoch: 4 });
    expect(bumped.userSessionKey).toBe(k1.userSessionKey);
    expect(bumped.venueSessionKey).not.toBe(k1.venueSessionKey);
    expect(bumped.sessionIsolationKey).not.toBe(k1.sessionIsolationKey);

    delete process.env.RELAYHALL_GATEWAY_ISOLATION_SECRET;
    delete process.env.RELAYHALL_CREDENTIAL_KEYS;
    delete process.env.JWT_SECRET;
    process.env.NODE_ENV = 'production';
    expect(() => deriveGatewayIsolationKeys(base)).toThrow(/GATEWAY_ISOLATION_SECRET|secret/i);
  });

  it('verifies gateway_attested, discord_ed25519, and slack_hmac_sha256 signatures and rejects skew/tampering', () => {
    const now = Date.now();
    expect(() => verifyPlatformEventSignature({
      verificationMode: 'gateway_attested',
      verifyConfig: {},
      event: { timestampMs: now },
    })).not.toThrow();

    expect(() => verifyPlatformEventSignature({
      verificationMode: 'gateway_attested',
      verifyConfig: {},
      event: { timestampMs: now - 305_000 },
    })).toThrow(GatewayError);

    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const pubDer = publicKey.export({ format: 'der', type: 'spki' });
    const rawHex = pubDer.subarray(pubDer.length - 32).toString('hex');
    const sigTs = String(Math.floor(now / 1000));
    const rawBody = JSON.stringify({ type: 2, user: 'u1' });
    const sigHex = crypto.sign(null, Buffer.from(`${sigTs}${rawBody}`, 'utf8'), privateKey).toString('hex');

    expect(() => verifyPlatformEventSignature({
      verificationMode: 'discord_ed25519',
      verifyConfig: { publicKeyHex: rawHex },
      event: { timestampMs: now, signature: sigHex, signatureTimestamp: sigTs, rawBody },
    })).not.toThrow();

    expect(() => verifyPlatformEventSignature({
      verificationMode: 'discord_ed25519',
      verifyConfig: { publicKeyHex: rawHex },
      event: { timestampMs: now, signature: sigHex, signatureTimestamp: sigTs, rawBody: rawBody + ' ' },
    })).toThrow(/signature verification failed/i);

    const secret = ['slack', 'fixture', 'hmac', 'key', 'material'].join('_');
    process.env.TEST_F8_SLACK_SECRET = secret;
    try {
      const slackSig = 'v0=' + crypto.createHmac('sha256', secret).update(`v0:${sigTs}:${rawBody}`, 'utf8').digest('hex');
      expect(() => verifyPlatformEventSignature({
        verificationMode: 'slack_hmac_sha256',
        verifyConfig: { signingSecretEnv: 'TEST_F8_SLACK_SECRET' },
        event: { timestampMs: now, signature: slackSig, signatureTimestamp: sigTs, rawBody },
      })).not.toThrow();

      expect(() => verifyPlatformEventSignature({
        verificationMode: 'slack_hmac_sha256',
        verifyConfig: { signingSecret: secret },
        event: { timestampMs: now, signature: slackSig, signatureTimestamp: sigTs, rawBody },
      })).toThrow(/not configured/i);

      // The tamper always changes the value: the last hex digit is flipped to a DIFFERENT one (a fixed
      // replacement digit was a no-op whenever the signature already ended in it, about 1 run in 16).
      const lastDigit = slackSig.slice(-1);
      const tamperedSlackSig = slackSig.slice(0, -1) + (lastDigit === '0' ? '1' : '0');
      expect(tamperedSlackSig).not.toBe(slackSig);
      expect(tamperedSlackSig).toHaveLength(slackSig.length);
      expect(() => verifyPlatformEventSignature({
        verificationMode: 'slack_hmac_sha256',
        verifyConfig: { signingSecretEnv: 'TEST_F8_SLACK_SECRET' },
        event: { timestampMs: now, signature: tamperedSlackSig, signatureTimestamp: sigTs, rawBody },
      })).toThrow(/signature verification failed/i);
    } finally {
      delete process.env.TEST_F8_SLACK_SECRET;
    }

    expect(() => normalizeVerifyConfigJson({ signingSecret: 'inline' })).toThrow(/signingSecretEnv/i);
    expect(normalizeVerifyConfigJson({ signingSecretEnv: 'SLACK_SECRET', publicKeyHex: 'ab'.repeat(32) }))
      .toEqual({ signingSecretEnv: 'SLACK_SECRET', publicKeyHex: 'ab'.repeat(32) });
    expect(redactVerifyConfigJson({ signingSecret: 'raw', signingSecretEnv: 'SLACK_SECRET' }))
      .toEqual({ signingSecret: '[REDACTED]', signingSecretEnv: 'SLACK_SECRET' });
  });

  it('normalizes venue clearances and project filters while refusing root/admin/escalation scopes', () => {
    expect(GATEWAY_WORK_PLANE_SCOPES).toHaveLength(7);
    expect(normalizeVenueClearanceScopes(['tasks:read', 'tasks:read', 'reports:write'])).toEqual(['tasks:read', 'reports:write']);
    for (const forbidden of ['root', 'tasks:admin', 'services:admin', 'grants:write', 'principals:admin', 'bogus']) {
      expect(() => normalizeVenueClearanceScopes([forbidden])).toThrow(/scope/i);
    }
    expect(normalizeProjectFilterIds([P1.toUpperCase(), P1, P2])).toEqual([P1, P2]);
    expect(normalizeProjectFilterIds(null)).toBeNull();
    expect(normalizeProjectFilterIds([])).toEqual([]);
    expect(() => normalizeProjectFilterIds('not-an-array')).toThrow(/projectFilterIds must be null/i);
    expect(() => normalizeProjectFilterIds(['not-a-uuid'])).toThrow(/valid project UUID/i);
  });

  it('intersects venue, delegable subject, gateway source, and requested token scopes fail-closed', () => {
    // W129 gap 4: a root source credential passes NO work-plane scope; root is never delegable and the
    // source must name each scope it lends.
    expect(intersectGatewayScopes({
      venueScopes: ['tasks:read', 'tasks:write', 'reports:write'],
      subjectScopes: ['projects:read', 'tasks:read', 'reports:read'],
      sourceGatewayScopes: ['root'],
    })).toEqual([]);
    expect(intersectGatewayScopes({
      venueScopes: [...GATEWAY_WORK_PLANE_SCOPES],
      subjectScopes: ['root'],
      sourceGatewayScopes: ['root', 'services:invoke', 'tasks:admin', 'reports:admin'],
    })).toEqual([]);
    expect(intersectGatewayScopes({
      venueScopes: ['tasks:read', 'tasks:write', 'reports:write'],
      subjectScopes: ['projects:read', 'tasks:read', 'reports:read'],
      sourceGatewayScopes: ['root', 'tasks:read'],
    })).toEqual(['tasks:read']);

    expect(intersectGatewayScopes({
      venueScopes: ['tasks:read', 'tasks:write', 'reports:read'],
      subjectScopes: ['tasks:read', 'tasks:write', 'reports:read', 'tasks:admin'],
      sourceGatewayScopes: ['tasks:read', 'tasks:write', 'root'],
      tokenScopes: ['tasks:read'],
    })).toEqual(['tasks:read']);
  });

  it('W129 gap 4: the source authority is the credential ∩ own ∩ owning Account, never root or *:admin', () => {
    const cred = ['services:invoke', 'projects:read', 'tasks:read', 'tasks:write', 'reports:read'];
    // A root owning Account is the superset sentinel: the credential alone bounds it, minus root.
    expect(gatewaySourceAuthority({ credentialScopes: [...cred, 'root'], narrowedScopes: [], ownScopes: 'parent', ownerAccountScopes: ['root'] }).sort())
      .toEqual([...cred].sort());
    // A viewer owner bounds the gateway to reads.
    expect(gatewaySourceAuthority({
      credentialScopes: cred, narrowedScopes: [], ownScopes: 'parent',
      ownerAccountScopes: ['projects:read', 'tasks:read', 'reports:read', 'services:read'],
    }).sort()).toEqual(['projects:read', 'reports:read', 'tasks:read']);
    // Narrowed scopes and an explicit own expression both cut.
    expect(gatewaySourceAuthority({ credentialScopes: cred, narrowedScopes: ['tasks:write'], ownScopes: ['tasks:read', 'tasks:write'], ownerAccountScopes: ['root'] }))
      .toEqual(['tasks:read']);
    // No own expression or no live owner: no authority (inheritance is never implicit).
    expect(gatewaySourceAuthority({ credentialScopes: cred, narrowedScopes: [], ownScopes: null, ownerAccountScopes: ['root'] })).toEqual([]);
    expect(gatewaySourceAuthority({ credentialScopes: cred, narrowedScopes: [], ownScopes: 'parent', ownerAccountScopes: null })).toEqual([]);
    // root and *:admin never survive.
    expect(gatewaySourceAuthority({ credentialScopes: ['root', 'tasks:admin', 'tasks:read'], narrowedScopes: [], ownScopes: 'parent', ownerAccountScopes: ['root'] }))
      .toEqual(['tasks:read']);
  });
});

describe('F8 Perimeter allowlists, anti-oracle refusal & AuthorizationService intersection', () => {
  it('enforces the exact 30-door gateway_obo REST allowlist and integer/UUID syntax', () => {
    const allowed: Array<[string, string]> = [
      ['GET', '/principals/me'],
      ['GET', '/principals/me/effective-access'],
      ['GET', '/notifications/actions/owner'],
      ['GET', '/projects'],
      ['GET', `/projects/${P1}`],
      ['GET', `/projects/${P1}/context`],
      ['GET', `/projects/${P1}/resources`],
      ['GET', `/projects/${P1}/resources/${P2}`],
      ['GET', '/phases'],
      ['GET', `/phases/${P1}`],
      ['GET', '/tasks'],
      ['GET', '/tasks/graph'],
      ['GET', `/tasks/${TASK_1}`],
      ['GET', `/tasks/${TASK_1}/timeline`],
      ['GET', `/tasks/${TASK_1}/stream`],
      ['GET', `/tasks/${TASK_1}/reports`],
      ['GET', `/tasks/${TASK_1}/reports/${RPT_1}`],
      ['GET', `/tasks/${TASK_1}/references`],
      ['GET', '/reports'],
      ['GET', `/reports/${RPT_1}`],
      ['GET', '/knowledge-sources'],
      ['GET', '/knowledge-contents'],
      ['GET', '/knowledge-notes'],
      ['POST', '/knowledge-queries'],
      ['POST', `/tasks/${TASK_1}/stream`],
      ['PATCH', `/tasks/${TASK_1}/subtasks/by-id/0/text`],
      ['PATCH', `/tasks/${TASK_1}/subtasks/by-id/12/status`],
      ['POST', `/tasks/${TASK_1}/reports`],
      ['POST', '/reports'],
      ['PATCH', `/reports/${RPT_1}`],
    ];
    for (const [m, p] of allowed) {
      expect(isGatewayOboRestPathAllowed(m, p)).toBe(true);
    }

    const denied: Array<[string, string]> = [
      ['GET', '/audit'],
      ['GET', '/grants'],
      ['GET', '/approvals'],
      ['GET', '/services'],
      ['GET', '/principals'],
      ['GET', '/reports/access-dry-run'],
      ['GET', '/reports/access-preview'],
      ['POST', '/tasks'],
      ['PATCH', `/tasks/${TASK_1}`],
      ['DELETE', `/tasks/${TASK_1}`],
      ['POST', `/tasks/${TASK_1}/finish`],
      ['POST', `/tasks/${TASK_1}/claim`],
      ['PATCH', `/tasks/${TASK_1}/subtasks/by-id/bad-id/status`],
      ['PATCH', `/tasks/${TASK_1}/subtasks/by-id/0/delete`],
      ['GET', '/tasks/not-a-uuid'],
      ['GET', '/projects/%ZZ'],
      ['POST', '/gateway/installations'],
    ];
    for (const [m, p] of denied) {
      expect(isGatewayOboRestPathAllowed(m, p)).toBe(false);
    }
  });

  it('enforces control-only allowlist for kind=gateway bearer keys', () => {
    expect(isGatewayControlRestAllowed('POST', '/gateway/verify')).toBe(true);
    expect(isGatewayControlRestAllowed('POST', '/gateway/verifications/confirm')).toBe(true);
    expect(isGatewayControlRestAllowed('GET', `/gateway/verifications/${P1}/status`)).toBe(true);
    expect(isGatewayControlRestAllowed('POST', '/gateway/access-check')).toBe(true);
    expect(isGatewayControlRestAllowed('POST', '/gateway/execute')).toBe(true);
    expect(isGatewayControlRestAllowed('POST', '/oauth/token')).toBe(true);
    expect(isGatewayControlRestAllowed('POST', '/principals/me/brief')).toBe(true);
    expect(isGatewayControlRestAllowed('GET', '/principals/me')).toBe(true);

    expect(isGatewayControlRestAllowed('GET', '/tasks')).toBe(false);
    expect(isGatewayControlRestAllowed('GET', '/reports')).toBe(false);
    expect(isGatewayControlRestAllowed('POST', '/gateway/installations')).toBe(false);
    expect(isGatewayControlRestAllowed('POST', '/gateway/venues')).toBe(false);
  });

  it('normalizes 403/404 and TASK_REPORT_ROUTE_REQUIRED responses to byte-identical 403 GATEWAY_CLEARANCE_REFUSED', () => {
    const payloads: any[] = [];
    const res: any = {
      statusCode: 404,
      status(code: number) { this.statusCode = code; return this; },
      json(body: any) { payloads.push({ status: this.statusCode, body }); return this; },
    };
    const next = jest.fn() as unknown as NextFunction;
    allowGatewayOboDoor({
      authMethod: 'gateway_obo',
      method: 'GET',
      baseUrl: '',
      path: `/tasks/${TASK_1}`,
    } as AuthRequest, res as Response, next);
    expect(next).toHaveBeenCalled();

    res.status(404).json({ error: 'Task not found' });
    res.status(403).json({ code: 'TASK_REPORT_ROUTE_REQUIRED', error: 'use task report route' });
    expect(payloads).toHaveLength(2);
    expect(payloads[0]).toEqual({ status: 403, body: gatewayClearanceRefusedBody() });
    expect(JSON.stringify(payloads[0])).toBe(JSON.stringify(payloads[1]));

    const nonOboNext = jest.fn() as unknown as NextFunction;
    allowGatewayOboDoor({
      authMethod: 'gateway_obo',
      method: 'GET',
      baseUrl: '',
      path: '/audit',
    } as AuthRequest, res as Response, nonOboNext);
    expect(nonOboNext).not.toHaveBeenCalled();
    expect(payloads[2]).toEqual({ status: 403, body: gatewayClearanceRefusedBody() });
  });

  it('suppressAdministratorArm + agent role cap prevent admin/operator subjects from reading foreign private Tasks', () => {
    const fakeReq = {
      authMethod: 'gateway_obo',
      userId: 'alice',
      principal: { id: SUBJ, role: 'admin', kind: 'human', status: 'active' },
      scopes: ['tasks:read'],
      delegationLinks: makeOboActor({ role: 'admin' }).delegation?.links,
    } as unknown as AuthRequest;
    const actor = actorFromRequest(fakeReq);
    expect(actor.role).toBe('agent');
    expect(actor.suppressAdministratorArm).toBe(true);

    const foreignPrivateTask = {
      type: 'task' as const,
      id: TASK_2,
      visibility: 'private' as const,
      projectId: P1,
      assigneeId: P2,
    };
    expect(authorizationService.authorizeResource(actor, 'read', foreignPrivateTask, []).allowed).toBe(false);

    const sqlRes = authorizationService.sqlCondition(actor, 'read', {
      type: 'task',
      id: 't.id',
      project: 't.project_id',
      visibility: 't.visibility',
      claimant: 't.claimed_by_principal_id',
      owner: 't.owner_principal_id',
      accountOwner: 't.account_owner_principal_id',
      creator: 't.created_by_principal_id',
    });
    expect(sqlRes.sql).not.toBe('TRUE');
    expect(sqlRes.params.every((_, idx) => sqlRes.sql.includes(`$${idx + 1}`))).toBe(true);
  });

  it('enforces venueProjectFilterIds pre-role and outer SQL AND perimeter with balanced parameter bindings (R6-N1)', () => {
    const filteredActor = makeOboActor({ projectFilterIds: [P1], role: 'admin' });
    const inP2Task = {
      type: 'task' as const,
      id: TASK_2,
      projectId: P2,
      visibility: 'shared' as const,
      claimantPrincipalId: SUBJ,
      createdByPrincipalId: SUBJ,
      shepherdPrincipalId: SUBJ,
      verifierPrincipalId: SUBJ,
    };
    expect(authorizationService.authorizeResource(filteredActor, 'read', inP2Task, [
      { resourceType: 'task', resourceId: TASK_2, verb: 'write' },
    ]).allowed).toBe(false);

    const inP1Task = { ...inP2Task, id: TASK_1, projectId: P1 };
    expect(authorizationService.authorizeResource(filteredActor, 'read', inP1Task, []).allowed).toBe(true);

    const rptInP2 = {
      type: 'report' as const,
      id: RPT_1,
      projectId: P2,
      createdByPrincipalId: SUBJ,
      visibility: 'public' as const,
    };
    expect(authorizationService.authorizeResource(filteredActor, 'read', rptInP2, []).allowed).toBe(false);

    const sqlDecision = authorizationService.sqlCondition(filteredActor, 'read', {
      type: 'task',
      id: 't.id',
      project: 't.project_id',
      visibility: 't.visibility',
      claimant: 't.claimed_by_principal_id',
      creator: 't.created_by_principal_id',
    }, 3, { includeSources: true });
    expect(sqlDecision.sql).toContain('ANY($');
    for (let i = 0; i < sqlDecision.params.length; i++) {
      expect(sqlDecision.sql).toContain(`$${3 + i}`);
    }
    expect(sqlDecision.sources?.every((s) => s.sql.includes('ANY($'))).toBe(true);
  });

  it('permits 2-link syntheticOboLink through explicitTaskActionCaps and protects gatewayOboContext metadata', () => {
    const oboActor = makeOboActor({ projectFilterIds: null });
    expect(explicitTaskActionCaps(oboActor, { type: 'task', id: TASK_1, projectId: P1 }, 'write')).toBe(true);

    expect(applyGatewayStreamMetadata({
      msg: 'ok',
      viaGateway: { forged: true },
      via_gateway: 'fake',
      viaGatewayServiceId: GW_S,
      via_gateway_service_id: GW_S,
    })).toEqual({ msg: 'ok' });

    const ctx: GatewayOboContext = {
      gatewayServiceId: GW_S,
      gatewaySlug: 'discord-gw',
      gatewayPrincipalId: GW_P,
      subjectAccountId: SUBJ,
      subjectHandle: 'alice',
      credentialId: P1,
      sourceCredentialId: P2,
      installationId: TASK_1,
      identityLinkId: TASK_2,
      venueBindingId: null,
      platformProvider: 'discord',
      workspaceId: 'guild-1',
      venueKind: 'dm',
      venueExternalId: 'dm-1',
      venueRef: 'discord:guild-1:dm:dm-1',
      projectFilterIds: null,
      scopesInForce: ['tasks:write'],
      transport: 'api',
    };
    runInGatewayOboContext(ctx, () => {
      expect(currentGatewayOboContext()).toEqual(ctx);
      expect(gatewayViaSummary()).toEqual({
        serviceId: GW_S,
        slug: 'discord-gw',
        provider: 'discord',
        venueKind: 'dm',
      });
      expect(applyGatewayStreamMetadata({ note: 'hi', viaGateway: 'spoof' })).toEqual({
        note: 'hi',
        viaGateway: { gatewayServiceId: GW_S, gatewaySlug: 'discord-gw', provider: 'discord', venueKind: 'dm' },
      });
      expect(applyGatewayFeedPayload({ note: 'hi', via_gateway: 'spoof' })).toEqual({
        note: 'hi',
        viaGateway: { serviceId: GW_S, slug: 'discord-gw', provider: 'discord', venueKind: 'dm' },
      });
    });
  });

  it('keeps .acl_changed and .deleted feed events content-free under gateway_obo (091_feed_events CHECK)', async () => {
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    const mockClient = {
      query: jest.fn(async (sql: string, params: unknown[] = []) => {
        queries.push({ sql, params });
        return { rows: [] };
      }),
    };
    await runInGatewayOboContext({
      gatewayServiceId: GW_S,
      gatewaySlug: 'discord-gw',
      gatewayPrincipalId: GW_P,
      subjectAccountId: SUBJ,
      subjectHandle: 'alice',
      credentialId: P1,
      sourceCredentialId: P2,
      installationId: TASK_1,
      identityLinkId: TASK_2,
      venueBindingId: null,
      platformProvider: 'discord',
      workspaceId: 'g1',
      venueKind: 'dm',
      venueExternalId: 'dm1',
      venueRef: 'discord:g1:dm:dm1',
      projectFilterIds: null,
      scopesInForce: ['reports:write'],
      transport: 'api',
    }, async () => {
      await feedEventService.emit(mockClient, {
        name: 'report.acl_changed',
        objectType: 'report',
        objectId: TASK_1,
        payload: {},
      });
      await feedEventService.emit(mockClient, {
        name: 'report.deleted',
        objectType: 'report',
        objectId: TASK_1,
        payload: {},
      });
      await feedEventService.emit(mockClient, {
        name: 'report.created',
        objectType: 'report',
        objectId: TASK_1,
        payload: { viaGateway: 'spoof' },
      });
    });
    const inserts = queries.filter((q) => q.sql.includes('INSERT INTO feed_events'));
    expect(inserts).toHaveLength(3);
    expect(JSON.parse(String(inserts[0].params[8]))).toEqual({});
    expect(JSON.parse(String(inserts[1].params[8]))).toEqual({});
    expect(JSON.parse(String(inserts[2].params[8]))).toEqual({
      viaGateway: { serviceId: GW_S, slug: 'discord-gw', provider: 'discord', venueKind: 'dm' },
    });
  });

  it('closes MCP work-plane/control-plane boundaries for rhob_ and gateway control credentials', async () => {
    expect(GATEWAY_OBO_MCP_TOOLS).toHaveLength(29);
    expect(GATEWAY_CONTROL_MCP_TOOLS).toHaveLength(6);
    for (const forbidden of [
      'relayhall_task_create',
      'relayhall_task_delete',
      'relayhall_task_finish',
      'relayhall_subtask_create',
      'relayhall_access_request',
      'relayhall_credential_mint',
      'relayhall_gateway_execute',
    ]) {
      expect(GATEWAY_OBO_MCP_TOOLS).not.toContain(forbidden);
    }

    const bootSpy = jest.spyOn(McpBootstrapService, 'isBootstrapLive').mockResolvedValue(true);
    const oboSpy = jest.spyOn(gatewayOboService, 'acceptGatewayOboCredential').mockResolvedValue({
      credentialId: P1,
      keyId: 'obo_1',
      subjectPrincipal: {
        id: SUBJ, handle: 'alice', displayName: 'Alice', kind: 'human', role: 'user',
        status: 'active', parentPrincipalId: null, legacyIdentity: false,
      },
      subjectAccountRole: 'admin',
      scopesInForce: ['tasks:read', 'tasks:write'],
      delegationLinks: makeOboActor().delegation!.links,
      oboContext: {
        gatewayServiceId: GW_S, gatewaySlug: 'discord-gw', gatewayPrincipalId: GW_P,
        subjectAccountId: SUBJ, subjectHandle: 'alice', credentialId: P1, sourceCredentialId: P2,
        installationId: TASK_1, identityLinkId: TASK_2, venueBindingId: null,
        platformProvider: 'discord', workspaceId: 'g1', venueKind: 'dm', venueExternalId: 'dm1',
        venueRef: 'discord:g1:dm:dm1', projectFilterIds: null, scopesInForce: ['tasks:read', 'tasks:write'],
        transport: 'mcp',
      },
      gatewayPrincipalId: GW_P,
      gatewayServiceId: GW_S,
      sourceCredentialId: P2,
      expiresAt: null,
    });
    const authSpy = jest.spyOn(principalService, 'authenticatePrincipalKey').mockResolvedValue({
      principal: { id: GW_P, handle: 'gw-bot', displayName: 'GW', kind: 'service', role: 'service', status: 'active', parentPrincipalId: null, legacyIdentity: false } as any,
      credential: {
        id: P2, principalId: GW_P, credentialType: 'api_key', keyId: 'abcdef12',
        scopes: ['services:invoke'], narrowedScopes: [], expiresAt: null, revokedAt: null,
        transport: 'any', graceUntil: null, metadata: {},
      },
      gatewayService: { id: GW_S, status: 'published', retiredAt: null },
    });
    try {
      const res = await dispatchMcpToolCall('relayhall_task_create', { title: 'forbidden' }, {
        authorization: 'Bearer ' + 'rhob_' + 'A'.repeat(43),
        toolName: 'relayhall_task_create',
      });
      expect(res.isError).toBe(true);
      expect(JSON.stringify(res.content)).toContain('GATEWAY_CLEARANCE_REFUSED');

      const gwWork = await dispatchMcpToolCall('relayhall_task_list', {}, {
        authorization: 'Bearer rh_live_abcdef12.secret0123456789abcdefghij',
        toolName: 'relayhall_task_list',
      });
      expect(gwWork.isError).toBe(true);
      expect(JSON.stringify(gwWork.content)).toContain('GATEWAY_OBO_CREDENTIAL_REQUIRED');

      await expect(executeGatewayMcpTool({
        accepted: {} as any,
        oboToken: 'rhob_' + 'A'.repeat(43),
        toolName: 'relayhall_task_create',
        args: {},
      })).rejects.toMatchObject({ code: 'GATEWAY_CLEARANCE_REFUSED', status: 403 });
    } finally {
      bootSpy.mockRestore();
      oboSpy.mockRestore();
      authSpy.mockRestore();
    }
  });

  it('M-F8-8: refuses cli_session on /verifications/:id/approve-browser while allowing browser session', async () => {
    const prevAppUrl = process.env.RELAYHALL_PUBLIC_APP_URL;
    const prevBorder = process.env.RELAYHALL_GATEWAY_BORDER_ENABLED;
    process.env.RELAYHALL_PUBLIC_APP_URL = 'https://app.relayhall.test';
    process.env.RELAYHALL_GATEWAY_BORDER_ENABLED = 'true';
    const approveSpy = jest
      .spyOn(gatewayVerificationService, 'approveBrowser')
      .mockResolvedValue({ verification: { id: TASK_1, state: 'approved' } } as any);
    const inspectSpy = jest
      .spyOn(gatewayVerificationService, 'inspectChallenge')
      .mockResolvedValue({ id: TASK_1, state: 'pending' } as any);

    let currentAuth: Record<string, unknown> = {
      authMethod: 'cli_session',
      principal: { id: SUBJ, handle: 'alice', role: 'user', kind: 'human', status: 'active' },
      sessionId: 'sess-cli-1',
    };
    const app = express();
    app.use(express.json());
    app.use((req: any, _res, next) => {
      Object.assign(req, currentAuth);
      next();
    });
    app.use('/gateway', gatewayRouter);

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    try {
      const cliApprove = await fetch(`${baseUrl}/gateway/verifications/${TASK_1}/approve-browser`, {
        method: 'POST',
        headers: {
          Origin: 'https://app.relayhall.test',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ urlSecret: 'u_secret' }),
      });
      expect(cliApprove.status).toBe(403);
      const cliApproveJson = (await cliApprove.json()) as any;
      expect(cliApproveJson.code).toBe('BROWSER_SESSION_REQUIRED');
      expect(approveSpy).not.toHaveBeenCalled();

      const cliInspect = await fetch(`${baseUrl}/gateway/verifications/${TASK_1}/inspect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ urlSecret: 'u_secret' }),
      });
      expect(cliInspect.status).toBe(403);
      expect(((await cliInspect.json()) as any).code).toBe('BROWSER_SESSION_REQUIRED');
      expect(inspectSpy).not.toHaveBeenCalled();

      currentAuth = {
        authMethod: 'session',
        principal: { id: SUBJ, handle: 'alice', role: 'user', kind: 'human', status: 'active' },
        sessionId: 'sess-browser-1',
      };
      const browserApprove = await fetch(`${baseUrl}/gateway/verifications/${TASK_1}/approve-browser`, {
        method: 'POST',
        headers: {
          Origin: 'https://app.relayhall.test',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ urlSecret: 'u_secret' }),
      });
      expect(browserApprove.status).toBe(200);
      expect(approveSpy).toHaveBeenCalledTimes(1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      approveSpy.mockRestore();
      inspectSpy.mockRestore();
      if (prevAppUrl === undefined) delete process.env.RELAYHALL_PUBLIC_APP_URL;
      else process.env.RELAYHALL_PUBLIC_APP_URL = prevAppUrl;
      if (prevBorder === undefined) delete process.env.RELAYHALL_GATEWAY_BORDER_ENABLED;
      else process.env.RELAYHALL_GATEWAY_BORDER_ENABLED = prevBorder;
    }
  });
});

describe('R2 B1: the gateway rh_ refusal lives in acceptPrincipalKey, so every door inherits it', () => {
  /**
   * Every caller of the ONE rh_ acceptance path, by file, with the door it serves. A new caller makes this
   * census red until it is listed here — and, because the refusal is inside acceptPrincipalKey, it is
   * already refused there; the census only forces the door to be named.
   */
  const CALLERS: Record<string, string> = {
    'middleware/auth.ts': 'REST authMiddleware (every protected router)',
    'mcp/provenance.ts': 'MCP dispatched board route (mcpAuthMiddleware)',
    'mcp/httpRoute.ts': 'MCP envelope POST /mcp',
    'mcp/bootstrapGate.ts': 'MCP caller resolution for the tool gate',
    'routes/oauth.ts': 'POST /oauth/token (token-exchange, a control endpoint)',
    'routes/cliHandoffs.ts': 'CLI hand-off requester',
    'services/otlp/OtlpGrpcIngress.ts': 'OTLP/gRPC telemetry ingress',
    'services/ConnectorNotificationService.ts': '/events/ws feed socket',
  };
  const SRC = path.resolve(__dirname, '..');

  function sourceFiles(dir: string): string[] {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return entry.name === '__tests__' ? [] : sourceFiles(full);
      return /\.ts$/.test(entry.name) && !/\.d\.ts$/.test(entry.name) ? [full] : [];
    });
  }
  const stripComments = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

  it('census: every call of acceptPrincipalKey in src is a listed door', () => {
    const found = sourceFiles(SRC)
      .filter((file) => /\bacceptPrincipalKey\s*\(/.test(stripComments(fs.readFileSync(file, 'utf8')).replace(/export async function acceptPrincipalKey\s*\(/, '')))
      .map((file) => path.relative(SRC, file).split(path.sep).join('/'))
      .sort();
    expect(found).toEqual(Object.keys(CALLERS).sort());
  });

  it('the envelope path the acceptance admits is the MCP route itself', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const auth = require('../middleware/auth');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { MCP_ROUTE_PATH } = require('../mcp/provenance');
    expect(auth.GATEWAY_MCP_ENVELOPE_PATH).toBe(MCP_ROUTE_PATH);
  });

  const GATEWAY_KEY = 'Bearer rh_dev_gwkey00000001.abcdefghijklmnopqrstuvwxyz';
  function stubGatewayKey(): void {
    jest.spyOn(principalService, 'authenticatePrincipalKey').mockResolvedValue({
      principal: { id: GW_P, handle: 'gw', kind: 'service', status: 'active', role: 'user', parentPrincipalId: null, legacyIdentity: false } as any,
      credential: { id: 'cred-gw', scopes: ['services:invoke', 'tasks:read'], transport: 'any', narrowedScopes: [] } as any,
      gatewayService: { id: GW_S, status: 'published', retiredAt: null },
    } as any);
    jest.spyOn(principalService, 'bumpLastSeen').mockImplementation(() => undefined as any);
  }
  afterEach(() => jest.restoreAllMocks());

  const REFUSED_DOORS: Array<[string, string, string, 'api' | 'mcp']> = [
    ['/events/ws feed', 'GET', '/events', 'api'],
    ['CLI hand-off requester', 'POST', '/auth/cli-handoffs', 'api'],
    ['OTLP/gRPC ingress', 'POST', '/telemetry/otlp/v1/metrics', 'api'],
    ['REST board route', 'GET', '/tasks', 'api'],
    ['MCP dispatched board route', 'GET', '/tasks', 'mcp'],
    ['the MCP envelope path on the REST stamp', 'POST', '/mcp', 'api'],
    ['a gateway governance route', 'POST', '/gateway/installations', 'api'],
  ];
  it.each(REFUSED_DOORS)('refuses the gateway key on %s with the REST code and body', async (_door, method, mountedPath, stamp) => {
    stubGatewayKey();
    const req = { method, headers: {} } as unknown as AuthRequest;
    const outcome = await acceptPrincipalKey(req, GATEWAY_KEY, mountedPath, stamp);
    expect(outcome).toEqual({
      kind: 'denied',
      status: 403,
      body: {
        error: 'Forbidden',
        code: 'GATEWAY_OBO_CREDENTIAL_REQUIRED',
        message: 'A gateway service credential may only call gateway control endpoints; present a verified user rhob_ OBO credential for board operations.',
      },
    });
  });

  const ADMITTED_DOORS: Array<[string, string | undefined, string, 'api' | 'mcp']> = [
    ['POST /gateway/verify', 'POST', '/gateway/verify', 'api'],
    ['POST /oauth/token', 'POST', '/oauth/token', 'api'],
    ['the MCP envelope (tool gate applies after)', undefined, '/mcp', 'mcp'],
    ['an MCP-dispatched control route', 'POST', '/gateway/access-check', 'mcp'],
  ];
  it.each(ADMITTED_DOORS)('admits the gateway key on %s and marks it', async (_door, method, mountedPath, stamp) => {
    stubGatewayKey();
    const req = { ...(method ? { method } : {}), headers: {} } as unknown as AuthRequest;
    expect(await acceptPrincipalKey(req, GATEWAY_KEY, mountedPath, stamp)).toEqual({ kind: 'ok' });
    expect(req.isGatewayService).toBe(true);
    expect(req.gatewayServiceId).toBe(GW_S);
  });
});
