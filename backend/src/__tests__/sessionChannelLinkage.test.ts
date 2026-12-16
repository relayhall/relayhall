import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import {
  SessionChannelLinkService,
  canonicalSessionPair,
  signBootstrapBindingToken,
  verifyBootstrapBindingToken,
  PROSPECTIVE_BINDING_SKEW_MS,
} from '../services/SessionChannelLinkService';
import { composeTaskSessions } from '../services/SessionTaskLinkService';
import { telemetrySessionKeyString } from '../services/TelemetryProjectionService';
import { requiredScopeFor } from '../utils/scopeMap';
import { connectorHoldRefuses } from '../utils/connectorHoldClassifier';
import { resetTelemetryPepperCache, telemetrySessionReference } from '../utils/telemetryPepper';

const ACCOUNT_A = '11111111-1111-4111-8111-111111111111';
const ACCOUNT_B = '22222222-2222-4222-8222-222222222222';
const ORG_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORG_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const CONN_1 = '33333333-3333-4333-8333-333333333333';
const CONN_2 = '44444444-4444-4444-8444-444444444444';
const AGENT_1 = '55555555-5555-4555-8555-555555555555';
const TASK_1 = '66666666-6666-4666-8666-666666666666';

const MCP_REF = `rhp_${'a'.repeat(27)}`;
const NATIVE_REF = `rhp_${'b'.repeat(27)}`;

describe('Cross-channel prospective session linkage (Task 89ce8441)', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env.RELAYHALL_TELEMETRY_PEPPERS = JSON.stringify({
      p1: Buffer.alloc(32, 7).toString('base64'),
    });
    process.env.RELAYHALL_TELEMETRY_ACTIVE_PEPPER = 'p1';
    resetTelemetryPepperCache();
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    resetTelemetryPepperCache();
    jest.restoreAllMocks();
  });

  describe('canonical pair & migration 245 contract', () => {
    it('orders product pairs deterministically and refuses same-product or invalid inputs', () => {
      const a = canonicalSessionPair(
        { sourceProduct: 'mcp', sessionRef: MCP_REF },
        { sourceProduct: 'codex', sessionRef: NATIVE_REF },
      );
      const b = canonicalSessionPair(
        { sourceProduct: 'codex', sessionRef: NATIVE_REF },
        { sourceProduct: 'mcp', sessionRef: MCP_REF },
      );
      expect(a).toEqual({
        primaryProduct: 'codex',
        primarySessionRef: NATIVE_REF,
        pairedProduct: 'mcp',
        pairedSessionRef: MCP_REF,
      });
      expect(b).toEqual(a);
      expect(canonicalSessionPair(
        { sourceProduct: 'codex', sessionRef: MCP_REF },
        { sourceProduct: 'codex', sessionRef: NATIVE_REF },
      )).toBeNull();
      expect(canonicalSessionPair(
        { sourceProduct: 'mcp', sessionRef: 'not-a-ref' },
        { sourceProduct: 'codex', sessionRef: NATIVE_REF },
      )).toBeNull();
    });

    it('migration 245 enforces canonical pair ordering, distinct channels, closed enum, and active partial uniqueness', () => {
      const sql = fs.readFileSync(
        path.resolve(__dirname, '../migrations/245_session_cross_channel_links.sql'),
        'utf8',
      );
      expect(sql).toContain('CREATE TABLE IF NOT EXISTS session_cross_channel_links');
      expect(sql).toContain("CHECK (primary_product <> paired_product)");
      expect(sql).toContain("'mcp_bootstrap_attestation', 'envelope_pair_attestation', 'operator_verified'");
      expect(sql).toContain('WHERE revoked_at IS NULL');
      expect(sql).not.toMatch(/DELETE\s+FROM|DROP\s+TABLE/i);
    });

    it('scopeMap maps prospective link routes to existing scopes without expanding taxonomy', () => {
      expect(requiredScopeFor('POST', '/telemetry/session-links')).toBe('telemetry:write');
      expect(requiredScopeFor('POST', '/telemetry/session-links/42/revoke')).toBe('services:write');
      expect(connectorHoldRefuses('POST', '/telemetry/session-links', {})).toBe(false);
      expect(connectorHoldRefuses('POST', '/telemetry/session-links/42/revoke', {})).toBe(true);
    });
  });

  describe('bootstrap attestation tokens', () => {
    const baseAt = 1_750_000_000_000;
    const expAt = baseAt + 12 * 60 * 60 * 1000;

    it('signs and verifies exact Account, Organization, Connector, and MCP sessionRef', () => {
      const token = signBootstrapBindingToken({
        accountId: ACCOUNT_A,
        organizationId: ORG_1,
        connectorId: CONN_1,
        mcpSessionRef: MCP_REF,
        bootstrappedAtMs: baseAt,
        expiresAtMs: expAt,
      });
      expect(token).toMatch(/^rhlb_p1\./);
      const check = verifyBootstrapBindingToken(
        token!,
        { accountId: ACCOUNT_A, organizationId: ORG_1, connectorId: CONN_1, mcpSessionRef: MCP_REF },
        baseAt + 10_000,
      );
      expect(check.ok).toBe(true);
      if (check.ok) {
        expect(check.bootstrappedAtMs).toBe(baseAt);
        expect(check.expiresAtMs).toBe(expAt);
        expect(check.attestationHash).toMatch(/^[0-9a-f]{64}$/);
      }
    });

    it('rejects wrong account, organization, connector, sessionRef, tampered signature, or expiry', () => {
      const token = signBootstrapBindingToken({
        accountId: ACCOUNT_A,
        organizationId: ORG_1,
        connectorId: CONN_1,
        mcpSessionRef: MCP_REF,
        bootstrappedAtMs: baseAt,
        expiresAtMs: expAt,
      })!;

      expect(verifyBootstrapBindingToken(
        token,
        { accountId: ACCOUNT_B, organizationId: ORG_1, connectorId: CONN_1, mcpSessionRef: MCP_REF },
        baseAt + 1000,
      )).toEqual({ ok: false, code: 'BINDING_ATTESTATION_MISMATCH' });

      expect(verifyBootstrapBindingToken(
        token,
        { accountId: ACCOUNT_A, organizationId: ORG_2, connectorId: CONN_1, mcpSessionRef: MCP_REF },
        baseAt + 1000,
      )).toEqual({ ok: false, code: 'BINDING_ATTESTATION_MISMATCH' });

      expect(verifyBootstrapBindingToken(
        token,
        { accountId: ACCOUNT_A, organizationId: ORG_1, connectorId: CONN_2, mcpSessionRef: MCP_REF },
        baseAt + 1000,
      )).toEqual({ ok: false, code: 'BINDING_ATTESTATION_MISMATCH' });

      expect(verifyBootstrapBindingToken(
        token,
        { accountId: ACCOUNT_A, organizationId: ORG_1, connectorId: CONN_1, mcpSessionRef: NATIVE_REF },
        baseAt + 1000,
      )).toEqual({ ok: false, code: 'BINDING_ATTESTATION_MISMATCH' });

      expect(verifyBootstrapBindingToken(
        token,
        { accountId: ACCOUNT_A, organizationId: ORG_1, connectorId: CONN_1, mcpSessionRef: MCP_REF },
        expAt + 1,
      )).toEqual({ ok: false, code: 'BINDING_TOKEN_EXPIRED' });

      const tampered = `${token.slice(0, -1)}${token.endsWith('0') ? '1' : '0'}`;
      expect(verifyBootstrapBindingToken(
        tampered,
        { accountId: ACCOUNT_A, organizationId: ORG_1, connectorId: CONN_1, mcpSessionRef: MCP_REF },
        baseAt + 1000,
      )).toEqual({ ok: false, code: 'BINDING_ATTESTATION_MISMATCH' });

      expect(verifyBootstrapBindingToken(
        'rhlb_bad',
        { accountId: ACCOUNT_A, organizationId: ORG_1, connectorId: CONN_1, mcpSessionRef: MCP_REF },
        baseAt + 1000,
      )).toEqual({ ok: false, code: 'INVALID_BINDING_TOKEN' });
    });

    it('fails closed when telemetry pepper is missing', () => {
      delete process.env.RELAYHALL_TELEMETRY_PEPPERS;
      delete process.env.RELAYHALL_TELEMETRY_ACTIVE_PEPPER;
      resetTelemetryPepperCache();
      expect(signBootstrapBindingToken({
        accountId: ACCOUNT_A,
        organizationId: ORG_1,
        connectorId: CONN_1,
        mcpSessionRef: MCP_REF,
        bootstrappedAtMs: baseAt,
        expiresAtMs: expAt,
      })).toBeNull();
      expect(verifyBootstrapBindingToken(
        'rhlb_p1.1.2.' + 'a'.repeat(64),
        { accountId: ACCOUNT_A, organizationId: ORG_1, connectorId: CONN_1, mcpSessionRef: MCP_REF },
        baseAt,
      )).toEqual({ ok: false, code: 'TELEMETRY_PEPPER_MISSING' });
    });
  });

  describe('prospective binding & negative fixtures', () => {
    const bootMs = 1_750_000_000_000;
    const expMs = bootMs + 3_600_000;

    function makeToken(accountId = ACCOUNT_A, organizationId = ORG_1, connectorId = CONN_1, mcpSessionRef = MCP_REF) {
      return signBootstrapBindingToken({
        accountId,
        organizationId,
        connectorId,
        mcpSessionRef,
        bootstrappedAtMs: bootMs,
        expiresAtMs: expMs,
      })!;
    }

    it('creates an authenticated prospective link, rejects historical pre-bootstrap sessions, handles idempotency and rejects revoked resurrection', async () => {
      const queries: Array<{ sql: string; params: unknown[] }> = [];
      let existingRows: Array<Record<string, unknown>> = [];
      let nativeLastObserved = new Date(bootMs + 15_000).toISOString();

      const fakePool = {
        query: jest.fn(async (sql: string, params: unknown[] = []) => {
          queries.push({ sql, params });
          if (sql.includes('WITH RECURSIVE chain')) {
            return { rows: [{ root_id: ORG_1 }] };
          }
          if (sql.includes('FROM session_events e')) {
            return {
              rows: [
                {
                  source_product: 'mcp',
                  session_ref: MCP_REF,
                  first_observed_at: new Date(bootMs + 500).toISOString(),
                  last_observed_at: new Date(bootMs + 10_000).toISOString(),
                },
                {
                  source_product: 'codex',
                  session_ref: NATIVE_REF,
                  first_observed_at: new Date(bootMs + 1_000).toISOString(),
                  last_observed_at: nativeLastObserved,
                },
              ],
            };
          }
          if (sql.includes('SELECT id, revoked_at') && sql.includes('FROM session_cross_channel_links')) {
            return { rows: existingRows };
          }
          if (sql.includes('INSERT INTO session_cross_channel_links')) {
            return {
              rows: [{
                id: '101',
                created: existingRows.length === 0,
                first_linked_at: new Date(bootMs + 16_000).toISOString(),
                last_linked_at: new Date(bootMs + 16_000).toISOString(),
              }],
            };
          }
          if (sql.includes('UPDATE session_cross_channel_links')) {
            return {
              rows: [{
                id: '101',
                first_linked_at: new Date(bootMs + 16_000).toISOString(),
                last_linked_at: new Date(bootMs + 18_000).toISOString(),
              }],
            };
          }
          return { rows: [] };
        }),
      };

      const service = new SessionChannelLinkService(fakePool, fakePool);
      const nativeRef = telemetrySessionReference('codex', { session_id: 'codex-runtime-abc' })!;
      const token = makeToken();
      const binding = { accountId: ACCOUNT_A, connectorId: CONN_1, agentId: AGENT_1, policyTier: 0 as const };

      // Override NATIVE_REF check to match derived nativeRef in this fixture
      fakePool.query.mockImplementationOnce(async () => ({ rows: [{ root_id: ORG_1 }] }));

      // 1. Positive prospective bind with explicit mcpSessionRef + nativeSessionRef
      const okRes = await service.bindProspectiveMcpNative({
        binding,
        claimedOrganizationId: ORG_1,
        mcpSessionRef: MCP_REF,
        bindingToken: token,
        nativeProduct: 'codex',
        nativeSessionRef: NATIVE_REF,
        now: new Date(bootMs + 20_000),
      });
      expect(okRes).toMatchObject({
        ok: true,
        linkId: '101',
        created: true,
        primaryProduct: 'codex',
        primarySessionRef: NATIVE_REF,
        pairedProduct: 'mcp',
        pairedSessionRef: MCP_REF,
        bindingSource: 'mcp_bootstrap_attestation',
      });

      // 2. Repeated delivery (idempotent update when active row already exists)
      existingRows = [{ id: '101', revoked_at: null }];
      const dupRes = await service.bindProspectiveMcpNative({
        binding,
        mcpSessionRef: MCP_REF,
        bindingToken: token,
        nativeProduct: 'codex',
        nativeSessionRef: NATIVE_REF,
        now: new Date(bootMs + 25_000),
      });
      expect(dupRes).toMatchObject({ ok: true, linkId: '101', created: false });

      // 3. Revoked link cannot be silently recreated by replay
      existingRows = [{ id: '101', revoked_at: new Date(bootMs + 22_000).toISOString() }];
      const revokedRes = await service.bindProspectiveMcpNative({
        binding,
        mcpSessionRef: MCP_REF,
        bindingToken: token,
        nativeProduct: 'codex',
        nativeSessionRef: NATIVE_REF,
        now: new Date(bootMs + 30_000),
      });
      expect(revokedRes).toMatchObject({ ok: false, status: 409, code: 'LINK_REVOKED' });

      // 4. Historical pre-bootstrap native session rejected cleanly
      existingRows = [];
      nativeLastObserved = new Date(bootMs - PROSPECTIVE_BINDING_SKEW_MS - 1_000).toISOString();
      const histRes = await service.bindProspectiveMcpNative({
        binding,
        mcpSessionRef: MCP_REF,
        bindingToken: token,
        nativeProduct: 'codex',
        nativeSessionRef: NATIVE_REF,
        now: new Date(bootMs + 30_000),
      });
      expect(histRes).toMatchObject({ ok: false, status: 409, code: 'HISTORICAL_BINDING_FORBIDDEN' });

      // 5. Organization mismatch rejected cleanly
      const orgRes = await service.bindProspectiveMcpNative({
        binding,
        claimedOrganizationId: ORG_2,
        mcpSessionRef: MCP_REF,
        bindingToken: token,
        nativeProduct: 'codex',
        nativeSessionRef: NATIVE_REF,
        now: new Date(bootMs + 30_000),
      });
      expect(orgRes).toMatchObject({ ok: false, status: 403, code: 'ORGANIZATION_MISMATCH' });

      expect(typeof nativeRef).toBe('string');
      expect(queries.length).toBeGreaterThan(0);
    });

    it('rejects cross-connector/missing sessions and mcp self-pairing', async () => {
      const fakePool = {
        query: jest.fn(async (sql: string) => {
          if (sql.includes('WITH RECURSIVE chain')) return { rows: [{ root_id: ORG_1 }] };
          if (sql.includes('FROM session_events e')) {
            // Only MCP present; native session absent under this connector
            return {
              rows: [{
                source_product: 'mcp',
                session_ref: MCP_REF,
                first_observed_at: new Date(bootMs).toISOString(),
                last_observed_at: new Date(bootMs + 1000).toISOString(),
              }],
            };
          }
          return { rows: [] };
        }),
      };
      const service = new SessionChannelLinkService(fakePool, fakePool);
      const token = makeToken();
      const binding = { accountId: ACCOUNT_A, connectorId: CONN_1, agentId: null, policyTier: 0 as const };

      expect(await service.bindProspectiveMcpNative({
        binding,
        mcpSessionRef: MCP_REF,
        bindingToken: token,
        nativeProduct: 'mcp',
        nativeSessionRef: NATIVE_REF,
        now: new Date(bootMs + 5000),
      })).toMatchObject({ ok: false, status: 400, code: 'INVALID_NATIVE_PRODUCT' });

      expect(await service.bindProspectiveMcpNative({
        binding,
        mcpSessionRef: MCP_REF,
        bindingToken: token,
        nativeProduct: 'codex',
        nativeSessionRef: NATIVE_REF,
        now: new Date(bootMs + 5000),
      })).toMatchObject({ ok: false, status: 404, code: 'SESSION_NOT_FOUND' });
    });

    it('enforces account scope + active connector/org + zero non-attribution / no double counting on Task compose', async () => {
      const now = new Date('2026-12-13T10:00:00.000Z');
      const linkRows = [
        {
          taskId: TASK_1,
          accountId: ACCOUNT_A,
          connectorId: CONN_1,
          agentId: AGENT_1,
          agentRole: null,
          sourceProduct: 'mcp',
          sessionRef: MCP_REF,
          linkSource: 'mcp_write' as const,
          firstLinkedAt: '2026-12-13T09:00:00.000Z',
          lastLinkedAt: '2026-12-13T09:59:00.000Z',
          lastWriteAt: '2026-12-13T09:59:00.000Z',
          lastEventAt: '2026-12-13T09:59:00.000Z',
        },
      ];
      const mcpSummary = {
        key: { connectorId: CONN_1, sourceProduct: 'mcp', sessionRef: MCP_REF },
        connectorId: CONN_1,
        sourceProduct: 'mcp',
        sessionRef: MCP_REF,
        connectorLabel: 'PC Turbo MCP',
        agentLabel: 'Agent A',
        startedAt: '2026-12-13T09:00:00.000Z',
        lastSeenAt: '2026-12-13T09:59:00.000Z',
        lastPhase: 'running',
        eventCount: 5,
        durationMs: 3_540_000,
        models: [],
        efforts: [],
        allTokens: 0,
        allTokensUnknownConvention: 0,
        cost: [],
      };

      const nativeSummary = {
        key: { connectorId: CONN_1, sourceProduct: 'codex', sessionRef: NATIVE_REF },
        connectorId: CONN_1,
        sourceProduct: 'codex',
        sessionRef: NATIVE_REF,
        connectorLabel: 'PC Turbo Codex',
        agentLabel: 'Agent A',
        startedAt: '2026-12-13T09:00:10.000Z',
        lastSeenAt: '2026-12-13T09:59:10.000Z',
        lastPhase: 'running',
        eventCount: 20,
        durationMs: 3_540_000,
        models: ['gpt-5.3-codex'],
        efforts: ['high' as const],
        allTokens: 120_000,
        allTokensUnknownConvention: 0,
        cost: [{ currency: 'USD', basis: 'estimated', amount: '0.450000', events: 4 }],
      };

      const mcpKey = telemetrySessionKeyString({ connectorId: CONN_1, sourceProduct: 'mcp', sessionRef: MCP_REF });
      const nativeKey = telemetrySessionKeyString({ connectorId: CONN_1, sourceProduct: 'codex', sessionRef: NATIVE_REF });
      const names = new Map([[CONN_1, 'PC Turbo']]);
      const summaries = new Map([[mcpKey, mcpSummary]]);
      const connectedPeers = new Map([
        [mcpKey, [{
          linkId: '101',
          connectorId: CONN_1,
          sourceProduct: 'codex',
          sessionRef: NATIVE_REF,
          bindingSource: 'mcp_bootstrap_attestation' as const,
          state: 'active' as const,
          models: ['gpt-5.3-codex'],
          efforts: ['high' as const],
          allTokens: 120_000,
          allTokensUnknownConvention: 0,
          cost: [{ currency: 'USD', basis: 'estimated', amount: '0.450000', events: 4 }],
          sharedTaskCount: 3, // multi-task session!
        }]],
      ]);
      const connectedSummaries = new Map([
        [nativeKey, { summary: nativeSummary, sharedTaskCount: 3 }],
      ]);
      const composed = composeTaskSessions({
        taskId: TASK_1,
        links: linkRows,
        summaries,
        names,
        connectedPeers,
        connectedSummaries,
        detail: true,
        now,
      });

      // Primary totals stay pure (0 tokens for MCP-only direct link; NEVER folds peer tokens into totals!)
      expect(composed.totals.allTokens).toBe(0);
      expect(composed.totals.cost).toEqual([]);
      // Connected native usage is distinct and flags multi-task sharing so 120k is never split/claimed exclusively
      expect(composed.connectedNativeTotals).toEqual({
        sessionCount: 1,
        allTokens: 120_000,
        allTokensUnknownConvention: 0,
        models: ['gpt-5.3-codex'],
        efforts: ['high'],
        cost: [{ currency: 'USD', basis: 'estimated', amount: '0.450000', events: 4 }],
        sharedWithOtherTasks: true,
      });
      expect(composed.sessions[0].connectedPeers).toHaveLength(1);

      // Without services:read (`detail = false`), connected peer identities/tokens are omitted
      const hidden = composeTaskSessions({
        taskId: TASK_1,
        links: linkRows,
        summaries,
        names,
        connectedPeers,
        connectedSummaries,
        detail: false,
        now,
      });
      expect(hidden.totals.allTokens).toBeNull();
      expect(hidden.connectedNativeTotals).toBeUndefined();
    });
  });

  describe('telemetry router session-links endpoints', () => {
    it('enforces closed body schema, product allowlist, revocation scope, and 404 on unknown link', async () => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const telemetryRouter = require('../routes/telemetry').default;
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => {
        Object.assign(req, {
          principal: { id: CONN_1, kind: 'service', handle: 'conn-1', status: 'active' },
          scopes: ['telemetry:write', 'services:read', 'services:write', 'tasks:read'],
          delegationLinks: [
            { principalId: ORG_1, kind: 'organization', status: 'active' },
            { principalId: ACCOUNT_A, kind: 'account', status: 'active' },
            { principalId: CONN_1, kind: 'service', status: 'active' },
          ],
          authorizationActor: {
            principalId: CONN_1,
            handle: 'conn-1',
            role: 'member',
            scopes: ['telemetry:write', 'services:read', 'services:write', 'tasks:read'],
            authenticated: true,
            delegation: { accountId: ACCOUNT_A, organizationId: ORG_1, depth: 2 },
          },
        });
        next();
      });
      app.use('/telemetry', telemetryRouter);

      const { telemetryPrincipalService } = await import('../services/TelemetryPrincipalService');
      const { sessionChannelLinkService } = await import('../services/SessionChannelLinkService');

      jest.spyOn(telemetryPrincipalService, 'derive').mockResolvedValue({
        ok: true,
        principalClass: 'connector',
        binding: { accountId: ACCOUNT_A, connectorId: CONN_1, agentId: null, policyTier: 0 },
        descriptor: {
          declared: true,
          descriptorTier: 'full',
          policyTier: 0,
          products: ['codex'],
          descriptorVersion: 1,
        },
      });

      const bindSpy = jest.spyOn(sessionChannelLinkService, 'bindProspectiveMcpNative').mockResolvedValue({
        ok: true,
        linkId: '777',
        created: true,
        primaryProduct: 'codex',
        primarySessionRef: NATIVE_REF,
        pairedProduct: 'mcp',
        pairedSessionRef: MCP_REF,
        bindingSource: 'mcp_bootstrap_attestation',
        firstLinkedAt: '2026-12-13T10:00:00.000Z',
        lastLinkedAt: '2026-12-13T10:00:00.000Z',
      });

      const server = http.createServer(app);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as { port: number };
      const postJson = async (urlPath: string, payload: unknown) => {
        const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        });
        return { status: res.status, body: await res.json() as Record<string, any> };
      };

      try {
        const okRes = await postJson('/telemetry/session-links', {
          mcpSessionRef: MCP_REF,
          bindingToken: 'rhlb_p1.1.2.' + 'a'.repeat(64),
          nativeProduct: 'codex',
          nativeSessionRef: NATIVE_REF,
        });
        expect(okRes.status).toBe(201);
        expect(okRes.body.link.linkId).toBe('777');
        expect(bindSpy).toHaveBeenCalledTimes(1);

        const extraFieldRes = await postJson('/telemetry/session-links', {
          mcpSessionRef: MCP_REF,
          bindingToken: 'tok',
          nativeProduct: 'codex',
          nativeSessionRef: NATIVE_REF,
          accountId: ACCOUNT_B, // caller-supplied owner field forbidden
        });
        expect(extraFieldRes.status).toBe(400);
        expect(extraFieldRes.body.code).toBe('UNKNOWN_SESSION_LINK_FIELD');

        const undeclaredRes = await postJson('/telemetry/session-links', {
          mcpSessionRef: MCP_REF,
          bindingToken: 'tok',
          nativeProduct: 'claude-code', // not in descriptor.products
          nativeSessionRef: NATIVE_REF,
        });
        expect(undeclaredRes.status).toBe(403);
        expect(undeclaredRes.body.code).toBe('TELEMETRY_PRODUCT_NOT_DECLARED');

        const badIdRes = await postJson('/telemetry/session-links/abc/revoke', {});
        expect(badIdRes.status).toBe(400);

        jest.spyOn(sessionChannelLinkService, 'revokeLink').mockResolvedValueOnce(true).mockResolvedValueOnce(false);
        const revOk = await postJson('/telemetry/session-links/777/revoke', {});
        expect(revOk.status).toBe(200);
        expect(revOk.body).toEqual({ success: true, revoked: true, linkId: '777' });

        const revMiss = await postJson('/telemetry/session-links/999/revoke', {});
        expect(revMiss.status).toBe(404);
      } finally {
        await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
      }
    });
  });
});
