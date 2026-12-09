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
  });
});
