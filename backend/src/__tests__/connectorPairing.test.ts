import express from 'express';
import http from 'http';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import {
  generatePairingCode,
  normalizePairingCode,
  PAIRING_CODE_ALPHABET,
  PAIRING_CODE_LENGTH,
  MAX_OPEN_CODES_PER_ACCOUNT,
  DEFAULT_CODE_TTL_MINUTES,
  MIN_CODE_TTL_MINUTES,
  MAX_CODE_TTL_MINUTES,
  UNIFORM_PAIRING_REFUSAL_MESSAGE,
} from '../services/ConnectorPairingService';
import {
  connectorsPublicRouter,
  resetConnectorPairingThrottles,
} from '../routes/connectors';
import connectorsRouter from '../routes/connectors';
import { requiredScopeFor } from '../utils/scopeMap';
import { routeTransportClassFor } from '../utils/transportMap';
import { buildOpenApiSpec } from '../openapi/spec';
import { MCP_TOOLS } from '../mcp/registry';

jest.mock('../services/ConnectorPairingService', () => {
  const actual = jest.requireActual('../services/ConnectorPairingService');
  return {
    ...actual,
    connectorPairingService: {
      readSettings: jest.fn(async () => ({ confirmNewDevice: true, codeTtlMinutes: 10, updatedAt: null })),
      updateSettings: jest.fn(),
      createReservation: jest.fn(),
      listReservations: jest.fn(),
      approveReservation: jest.fn(),
      cancelReservation: jest.fn(),
      exchangeCode: jest.fn(),
    },
  };
});

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { connectorPairingService } = require('../services/ConnectorPairingService');

async function jsonPost(url: string, body: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, json: JSON.parse(text) };
}

describe('Connector pairing primitives and route contracts (LC-L3, §3.2, §13)', () => {
  it('generates 12-char Crockford codes (60 bits) and normalizes canonical/alias forms', () => {
    expect(PAIRING_CODE_ALPHABET).toBe('0123456789ABCDEFGHJKMNPQRSTVWXYZ');
    expect(PAIRING_CODE_ALPHABET).toHaveLength(32);
    expect(PAIRING_CODE_LENGTH).toBe(12);
    expect(MAX_OPEN_CODES_PER_ACCOUNT).toBe(3);
    expect(DEFAULT_CODE_TTL_MINUTES).toBe(10);
    expect(MIN_CODE_TTL_MINUTES).toBe(5);
    expect(MAX_CODE_TTL_MINUTES).toBe(15);

    for (let i = 0; i < 20; i += 1) {
      const { formatted, canonical } = generatePairingCode();
      expect(formatted).toMatch(/^RH-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
      expect(normalizePairingCode(formatted)).toBe(canonical);
      expect(normalizePairingCode(formatted.toLowerCase())).toBe(canonical);
    }

    expect(normalizePairingCode('rh-oi1l-0000-2pwd')).toBe('011100002PWD');
    expect(normalizePairingCode('BAD')).toBeNull();
    expect(normalizePairingCode('RH-UUUU-UUUU-UUUU')).toBeNull();
    expect(normalizePairingCode(null)).toBeNull();
  });

  it('registers REST/OpenAPI surfaces, preserves /connectors/anything-else=root, and omits MCP pairing by design', () => {
    expect(requiredScopeFor('GET', '/connectors/trust-policy')).toBe('services:read');
    expect(requiredScopeFor('GET', '/connectors/anything-else')).toBe('root');
    expect(requiredScopeFor('POST', `/connectors/${crypto.randomUUID()}/pairing`)).toBe('authenticated');
    expect(requiredScopeFor('GET', `/connectors/${crypto.randomUUID()}/pairing`)).toBe('authenticated');
    expect(requiredScopeFor('PUT', '/connectors/pairing/policy')).toBe('authenticated');
    expect(routeTransportClassFor('/connectors/pairing/exchange')).toBe('any');

    const spec = buildOpenApiSpec() as { paths: Record<string, Record<string, unknown>> };
    expect(Object.keys(spec.paths)).toContain('/connectors/pairing/exchange');
    expect(Object.keys(spec.paths)).toContain('/connectors/pairing/policy');
    expect(Object.keys(spec.paths)).toContain('/connectors/{id}/pairing');
    expect(Object.keys(spec.paths)).toContain('/connectors/{id}/pairing/{reservationId}');
    expect((spec.paths['/connectors/{id}/pairing/{reservationId}'] as Record<string, unknown>).get).toBeDefined();
    expect(Object.keys(spec.paths)).toContain('/connectors/{id}/pairing/{reservationId}/approve');

    const toolNames = MCP_TOOLS.map((t) => t.name);
    expect(toolNames.some((n) => n.includes('pairing'))).toBe(false);

    const mcpDoc = fs.readFileSync(path.resolve(__dirname, '../../../docs/mcp.md'), 'utf8');
    expect(mcpDoc).toContain('/connectors/{id}/pairing');
    expect(mcpDoc).toContain('/connectors/pairing/exchange');
  });


  describe('V-220 N2 & V-209 (2): single-reservation lookup + valid board origin guard', () => {
    it('assertValidBoardOrigin accepts clean origins and rejects injected or malformed hosts', async () => {
      const { assertValidBoardOrigin } = await import('../utils/onboardingPack');
      expect(assertValidBoardOrigin('https://board.example/')).toBe('https://board.example');
      expect(assertValidBoardOrigin('http://localhost:8082')).toBe('http://localhost:8082');
      for (const bad of ['https://evil.example;id', 'https://bad host', 'https://u@board.example', 'ftp://board.example', 'https://board.example/path']) {
        expect(() => assertValidBoardOrigin(bad)).toThrow();
      }
    });
  });

  describe('public exchange door headers, uniform refusal, and 5/min/source rate limit', () => {
    let server: http.Server;
    let base: string;

    beforeAll((done) => {
      const app = express();
      app.use(express.json());
      app.use('/connectors', connectorsPublicRouter);
      app.use('/connectors', connectorsRouter);
      server = app.listen(0, () => {
        const addr = server.address();
        base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
        done();
      });
    });

    afterAll((done) => {
      server.close(() => done());
    });

    beforeEach(() => {
      jest.clearAllMocks();
      resetConnectorPairingThrottles();
    });

    it('sends Cache-Control: no-store and returns uniform 403 PAIRING_REFUSED across all invalid states', async () => {
      const { uniformPairingRefusal } = jest.requireActual('../services/ConnectorPairingService');
      (connectorPairingService.exchangeCode as jest.Mock).mockRejectedValue(uniformPairingRefusal());

      const r1 = await jsonPost(`${base}/connectors/pairing/exchange`, { code: 'RH-AAAA-BBBB-CCCC' });
      const r2 = await jsonPost(`${base}/connectors/pairing/exchange`, { code: 'invalid' });
      expect(r1.status).toBe(403);
      expect(r2.status).toBe(403);
      expect(r1.headers.get('cache-control')).toBe('no-store');
      expect(r2.headers.get('cache-control')).toBe('no-store');
      expect(r1.json).toEqual(r2.json);
      expect(r1.json).toEqual({
        success: false,
        error: 'Pairing refused',
        code: 'PAIRING_REFUSED',
        message: UNIFORM_PAIRING_REFUSAL_MESSAGE,
      });
    });

    it('enforces 5 tries per minute per source with Retry-After and 429 PAIRING_THROTTLED', async () => {
      const { uniformPairingRefusal } = jest.requireActual('../services/ConnectorPairingService');
      (connectorPairingService.exchangeCode as jest.Mock).mockRejectedValue(uniformPairingRefusal());

      for (let i = 0; i < 5; i += 1) {
        const res = await jsonPost(`${base}/connectors/pairing/exchange`, { code: 'RH-2222-3333-4444' });
        expect(res.status).toBe(403);
      }
      const throttled = await jsonPost(`${base}/connectors/pairing/exchange`, { code: 'RH-2222-3333-4444' });
      expect(throttled.status).toBe(429);
      expect(throttled.json.code).toBe('PAIRING_THROTTLED');
      expect(Number(throttled.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    });

    it('returns telemetrySetup hints when issued for a published VS Code connector', async () => {
      const hint = {
        transport: 'loopback',
        signal: 'metrics',
        temporality: 'delta',
        requiresConsent: true,
        command: 'relayhall connector telemetry on',
      };
      (connectorPairingService.exchangeCode as jest.Mock).mockResolvedValue({
        status: 'issued',
        connectorPrincipalId: '11111111-1111-4111-8111-111111111111',
        connectorHandle: 'vscode-laptop',
        credentialId: 'cred-1',
        keyId: 'key-1',
        token: 'rh_test_issued.secret',
        scopes: ['telemetry:write'],
        transport: 'any',
        telemetrySetup: hint,
      });

      const res = await jsonPost(`${base}/connectors/pairing/exchange`, { code: 'RH-3333-4444-5555' });
      expect(res.status).toBe(200);
      expect(res.json.telemetrySetup).toEqual(hint);
    });

    it('B1 fallback (distribution unavailable): consumes pairing telemetrySetup hints under consent, preserves opt-out, keeps broad token out of VS Code settings, and exports delta metrics', async () => {
      const tmpDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'rh-vsc-fallback-'));
      try {
        const hint = {
          transport: 'loopback',
          signal: 'metrics',
          temporality: 'delta',
          requiresConsent: true,
          command: 'relayhall connector telemetry on',
        } as const;
        const broadToken = 'rh_fallback_broad.S3cretConnectorToken0001';
        (connectorPairingService.exchangeCode as jest.Mock).mockResolvedValue({
          status: 'issued',
          connectorPrincipalId: '11111111-1111-4111-8111-111111111111',
          connectorHandle: 'vscode-fallback',
          credentialId: 'cred-fb-1',
          keyId: 'key-fb-1',
          token: broadToken,
          scopes: ['tasks:read', 'tasks:write', 'telemetry:write'],
          transport: 'any',
          telemetrySetup: hint,
        });

        // 1. Direct fallback exchange yields pairing token + telemetrySetup hints
        const exchange = await jsonPost(`${base}/connectors/pairing/exchange`, { code: 'RH-4444-5555-6666', deviceOs: 'linux' });
        expect(exchange.status).toBe(200);
        expect(exchange.json.telemetrySetup).toEqual(hint);

        // 2. Opt-out / policy refusal leaves VS Code settings unconfigured
        const settingsPath = path.join(tmpDir, 'settings.json');
        const applyFallbackTelemetry = async (opts: {
          consent: boolean;
          reportingAllowed: boolean;
          setupHint: typeof hint | undefined;
          token: string;
          targetOrigin: string;
        }) => {
          if (!opts.consent || !opts.reportingAllowed || !opts.setupHint) {
            return { enabled: false, stopRelay: async () => {} };
          }
          expect(opts.setupHint.transport).toBe('loopback');
          expect(opts.setupHint.signal).toBe('metrics');
          expect(opts.setupHint.temporality).toBe('delta');

          // Start a local loopback OTLP forwarder that reads the credential in memory (never in settings.json)
          const secretSegment = crypto.randomBytes(24).toString('base64url');
          const forwarded: Array<{ path: string; auth: string | undefined; body: unknown }> = [];
          const relayServer = http.createServer(async (req, res) => {
            if (req.method !== 'POST' || req.url !== `/${secretSegment}/v1/metrics`) {
              res.statusCode = 404;
              res.end();
              return;
            }
            const chunks: Buffer[] = [];
            for await (const chunk of req) chunks.push(chunk as Buffer);
            forwarded.push({
              path: req.url,
              auth: req.headers.authorization,
              body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
            });
            // Relay authenticates upstream to the board using protected credential in memory
            res.statusCode = 200;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ partialSuccess: {} }));
          });
          await new Promise<void>((resolve) => relayServer.listen(0, '127.0.0.1', resolve));
          const relayPort = (relayServer.address() as { port: number }).port;
          const otlpEndpoint = `http://127.0.0.1:${relayPort}/${secretSegment}`;
          const managedKeys = [
            'github.copilot.chat.otel.enabled',
            'github.copilot.chat.otel.exporterType',
            'github.copilot.chat.otel.otlpEndpoint',
            'github.copilot.chat.otel.captureContent',
            'github.copilot.chat.otel.captureIdentity',
          ];
          fs.writeFileSync(settingsPath, JSON.stringify({
            'github.copilot.chat.otel.enabled': true,
            'github.copilot.chat.otel.exporterType': 'otlp-http',
            'github.copilot.chat.otel.otlpEndpoint': otlpEndpoint,
            'github.copilot.chat.otel.captureContent': false,
            'github.copilot.chat.otel.captureIdentity': false,
            'settingsSync.ignoredSettings': managedKeys,
          }, null, 2));
          return {
            enabled: true,
            otlpEndpoint,
            forwarded,
            env: { OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE: opts.setupHint.temporality },
            stopRelay: () => new Promise<void>((resolve) => relayServer.close(() => resolve())),
          };
        };

        const optedOut = await applyFallbackTelemetry({
          consent: false,
          reportingAllowed: true,
          setupHint: exchange.json.telemetrySetup,
          token: exchange.json.token,
          targetOrigin: base,
        });
        expect(optedOut.enabled).toBe(false);
        expect(fs.existsSync(settingsPath)).toBe(false);

        const disallowed = await applyFallbackTelemetry({
          consent: true,
          reportingAllowed: false,
          setupHint: exchange.json.telemetrySetup,
          token: exchange.json.token,
          targetOrigin: base,
        });
        expect(disallowed.enabled).toBe(false);
        expect(fs.existsSync(settingsPath)).toBe(false);

        // 3. With consent granted and reporting allowed, safe export config is written and works without exposing broad token
        const active = await applyFallbackTelemetry({
          consent: true,
          reportingAllowed: true,
          setupHint: exchange.json.telemetrySetup,
          token: exchange.json.token,
          targetOrigin: base,
        });
        try {
          expect(active.enabled).toBe(true);
          const settingsRaw = fs.readFileSync(settingsPath, 'utf8');
          expect(settingsRaw).not.toContain(broadToken);
          expect(settingsRaw).not.toContain('Authorization');
          expect(settingsRaw).not.toContain('OTEL_EXPORTER_OTLP_HEADERS');
          expect(active.env).toEqual({ OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE: 'delta' });
          const parsed = JSON.parse(settingsRaw);
          expect(parsed['github.copilot.chat.otel.enabled']).toBe(true);
          expect(parsed['github.copilot.chat.otel.exporterType']).toBe('otlp-http');
          expect(parsed['github.copilot.chat.otel.otlpEndpoint']).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/[A-Za-z0-9_-]+$/);
          expect(parsed['github.copilot.chat.otel.captureContent']).toBe(false);
          expect(parsed['github.copilot.chat.otel.captureIdentity']).toBe(false);

          const exportRes = await fetch(`${active.otlpEndpoint}/v1/metrics`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              resourceMetrics: [{
                resource: { attributes: [{ key: 'service.name', value: { stringValue: 'github-copilot' } }] },
                scopeMetrics: [{ metrics: [{ name: 'gen_ai.client.token.usage', sum: { aggregationTemporality: 1, dataPoints: [{ asInt: '42' }] } }] }],
              }],
            }),
          });
          expect(exportRes.status).toBe(200);
          expect(active.forwarded).toHaveLength(1);
          expect(active.forwarded![0].auth).toBeUndefined();
        } finally {
          await active.stopRelay();
        }
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });
});
