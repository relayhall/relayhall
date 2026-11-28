/**
 * CLI step-up design §9.1, slice CS-0: the Origin helper the hand-off approve
 * and deny routes (slice CS-2) mount. It takes its one origin from
 * configuration, refuses every mismatch, fails closed without a usable
 * configuration, and logs its boot line once.
 */
import fs from 'fs';
import path from 'path';
import express from 'express';
import http from 'http';
import {
  __resetHandoffOriginBootLineForTests,
  checkHandoffRequestOrigin,
  configuredHandoffOrigin,
  handoffOriginBootLine,
  handoffOriginUrl,
  logHandoffOriginOnce,
  requireHandoffOrigin,
} from '../utils/handoffOrigin';

const APP = 'https://board.example.test';
const JSON_HEADERS = { 'content-type': 'application/json' };

describe('configuredHandoffOrigin — one origin, from configuration', () => {
  it('takes the origin of RELAYHALL_PUBLIC_APP_URL first, whatever path it carries', () => {
    expect(configuredHandoffOrigin({ RELAYHALL_PUBLIC_APP_URL: `${APP}/dashboard/`, CORS_ORIGIN: 'https://other.example.test' }))
      .toEqual({ origin: APP, source: 'RELAYHALL_PUBLIC_APP_URL' });
    expect(configuredHandoffOrigin({ RELAYHALL_PUBLIC_APP_URL: 'http://localhost:8082' }))
      .toEqual({ origin: 'http://localhost:8082', source: 'RELAYHALL_PUBLIC_APP_URL' });
  });

  it('a set but unusable RELAYHALL_PUBLIC_APP_URL fails closed and never falls through to CORS_ORIGIN', () => {
    for (const bad of ['not a url', 'ftp://board.example.test', 'javascript:alert(1)', 'https://user:pw@board.example.test']) {
      expect(configuredHandoffOrigin({ RELAYHALL_PUBLIC_APP_URL: bad, CORS_ORIGIN: APP })).toBeNull();
    }
  });

  it('falls back to CORS_ORIGIN only when it names exactly one origin', () => {
    expect(configuredHandoffOrigin({ CORS_ORIGIN: APP })).toEqual({ origin: APP, source: 'CORS_ORIGIN' });
    expect(configuredHandoffOrigin({ CORS_ORIGIN: `${APP}/` })).toEqual({ origin: APP, source: 'CORS_ORIGIN' });
    for (const bad of ['*', `${APP},https://b.example.test`, `${APP} https://b.example.test`, `${APP}/dashboard`, 'board.example.test', '']) {
      expect(configuredHandoffOrigin({ CORS_ORIGIN: bad })).toBeNull();
    }
  });

  // Review round 1, B1: the WHATWG URL parser admits `*` and `,` in a host, so
  // these round-trip unchanged and would pass the exactness comparison alone.
  it.each([
    'https://*.example.test',
    'https://*',
    'https://a,b.example.test',
    'https://a.example.test,b.example.test',
    'https://exa*mple.test',
    'https://-bad.example.test',
    'https://a..example.test',
  ])('refuses the wildcard or multi-origin host %s in CORS_ORIGIN and in RELAYHALL_PUBLIC_APP_URL', (value) => {
    expect(configuredHandoffOrigin({ CORS_ORIGIN: value })).toBeNull();
    expect(configuredHandoffOrigin({ RELAYHALL_PUBLIC_APP_URL: `${value}/dashboard/` })).toBeNull();
    expect(checkHandoffRequestOrigin({ headers: { origin: value, ...JSON_HEADERS } }, { CORS_ORIGIN: value }))
      .toMatchObject({ ok: false, status: 503, code: 'HANDOFF_ORIGIN_UNCONFIGURED' });
  });

  it('the parser really does round-trip a wildcard and a comma host (why the host check exists)', () => {
    for (const value of ['https://*.example.test', 'https://a,b.example.test']) {
      expect(new URL(value).origin).toBe(value);
    }
  });

  it('keeps concrete hosts: names, IPv4, bracketed IPv6, ports, punycoded names', () => {
    for (const value of ['https://board.example.test', 'http://127.0.0.1:8082', 'http://[::1]:8082', 'https://xn--bcher-kva.example.test', 'http://localhost:3000']) {
      expect(configuredHandoffOrigin({ CORS_ORIGIN: value })).toEqual({ origin: value, source: 'CORS_ORIGIN' });
    }
  });

  it('is null with nothing configured', () => {
    expect(configuredHandoffOrigin({})).toBeNull();
  });
});

describe('checkHandoffRequestOrigin — refusals by name', () => {
  const env = { RELAYHALL_PUBLIC_APP_URL: APP };

  it('admits exactly the configured origin with a JSON body', () => {
    expect(checkHandoffRequestOrigin({ headers: { origin: APP, ...JSON_HEADERS } }, env)).toEqual({ ok: true, origin: APP });
    expect(checkHandoffRequestOrigin({ headers: { origin: APP, 'content-type': 'application/json; charset=utf-8' } }, env).ok).toBe(true);
  });

  it.each([
    ['a missing Origin', undefined],
    ['the literal null origin', 'null'],
    ['a same-site sibling', 'https://evil.board.example.test'],
    ['a prefix extension', `${APP}.evil.test`],
    ['another scheme', 'http://board.example.test'],
    ['another port', `${APP}:8443`],
    ['a trailing slash', `${APP}/`],
    ['two joined headers', `${APP}, https://evil.example.test`],
    ['a different case', 'https://BOARD.example.test'],
  ])('refuses %s with 403 HANDOFF_ORIGIN_MISMATCH', (_label, origin) => {
    const headers: Record<string, string> = { ...JSON_HEADERS };
    if (origin !== undefined) headers.origin = origin;
    expect(checkHandoffRequestOrigin({ headers }, env))
      .toMatchObject({ ok: false, status: 403, code: 'HANDOFF_ORIGIN_MISMATCH' });
  });

  it.each([
    ['a form post', 'application/x-www-form-urlencoded'],
    ['multipart', 'multipart/form-data; boundary=x'],
    ['text', 'text/plain'],
    ['a JSON lookalike', 'application/jsonp'],
    ['SCIM JSON', 'application/scim+json'],
    ['no content type', undefined],
  ])('refuses %s with 415 HANDOFF_JSON_REQUIRED', (_label, contentType) => {
    const headers: Record<string, string> = { origin: APP };
    if (contentType !== undefined) headers['content-type'] = contentType;
    expect(checkHandoffRequestOrigin({ headers }, env))
      .toMatchObject({ ok: false, status: 415, code: 'HANDOFF_JSON_REQUIRED' });
  });

  it('fails closed with 503 HANDOFF_ORIGIN_UNCONFIGURED before reading the request', () => {
    expect(checkHandoffRequestOrigin({ headers: { origin: APP, ...JSON_HEADERS } }, {}))
      .toMatchObject({ ok: false, status: 503, code: 'HANDOFF_ORIGIN_UNCONFIGURED' });
    expect(checkHandoffRequestOrigin({ headers: { origin: APP, ...JSON_HEADERS } }, { CORS_ORIGIN: '*' }))
      .toMatchObject({ ok: false, status: 503, code: 'HANDOFF_ORIGIN_UNCONFIGURED' });
  });

  it('never takes the anchor from the request: Host and X-Forwarded-Host are ignored', () => {
    const headers = { origin: 'https://evil.example.test', host: 'evil.example.test', 'x-forwarded-host': 'evil.example.test', ...JSON_HEADERS };
    expect(checkHandoffRequestOrigin({ headers }, env)).toMatchObject({ code: 'HANDOFF_ORIGIN_MISMATCH' });
    expect(checkHandoffRequestOrigin({ headers }, {})).toMatchObject({ code: 'HANDOFF_ORIGIN_UNCONFIGURED' });
  });
});

describe('requireHandoffOrigin — the Express guard', () => {
  let server: http.Server;
  let base = '';
  const saved = { app: process.env.RELAYHALL_PUBLIC_APP_URL, cors: process.env.CORS_ORIGIN };

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.post('/guarded', requireHandoffOrigin, (_req, res) => { res.json({ reached: true }); });
    await new Promise<void>((resolve) => { server = app.listen(0, resolve); });
    const address = server.address();
    base = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  });
  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  afterEach(() => {
    if (saved.app === undefined) delete process.env.RELAYHALL_PUBLIC_APP_URL; else process.env.RELAYHALL_PUBLIC_APP_URL = saved.app;
    if (saved.cors === undefined) delete process.env.CORS_ORIGIN; else process.env.CORS_ORIGIN = saved.cors;
  });

  function post(headers: Record<string, string>, body = '{}'): Promise<{ status: number; body: any }> {
    return new Promise((resolve, reject) => {
      const request = http.request(`${base}/guarded`, { method: 'POST', headers: { 'Content-Length': Buffer.byteLength(body), ...headers } }, (response) => {
        let text = '';
        response.on('data', (chunk) => { text += chunk; });
        response.on('end', () => resolve({ status: response.statusCode ?? 0, body: text ? JSON.parse(text) : undefined }));
      });
      request.on('error', reject);
      request.write(body);
      request.end();
    });
  }

  it('reaches the handler only from the configured origin, and names every refusal', async () => {
    process.env.RELAYHALL_PUBLIC_APP_URL = APP;
    expect(await post({ Origin: APP, 'Content-Type': 'application/json' })).toEqual({ status: 200, body: { reached: true } });
    expect(await post({ Origin: 'https://evil.example.test', 'Content-Type': 'application/json' }))
      .toMatchObject({ status: 403, body: { code: 'HANDOFF_ORIGIN_MISMATCH' } });
    expect(await post({ Origin: APP, 'Content-Type': 'application/x-www-form-urlencoded' }, 'a=1'))
      .toMatchObject({ status: 415, body: { code: 'HANDOFF_JSON_REQUIRED' } });
    delete process.env.RELAYHALL_PUBLIC_APP_URL;
    delete process.env.CORS_ORIGIN;
    expect(await post({ Origin: APP, 'Content-Type': 'application/json' }))
      .toMatchObject({ status: 503, body: { code: 'HANDOFF_ORIGIN_UNCONFIGURED' } });
  });
});

describe('handoffOriginUrl — the url is built from configuration, never from Host', () => {
  it('joins the configured origin and an absolute path', () => {
    expect(handoffOriginUrl('/dashboard/cli-handoff/abc', { RELAYHALL_PUBLIC_APP_URL: `${APP}/x/` }))
      .toBe(`${APP}/dashboard/cli-handoff/abc`);
  });
  it('refuses a relative or protocol-relative path and an unconfigured install', () => {
    expect(handoffOriginUrl('dashboard', { RELAYHALL_PUBLIC_APP_URL: APP })).toBeNull();
    expect(handoffOriginUrl('//evil.example.test/x', { RELAYHALL_PUBLIC_APP_URL: APP })).toBeNull();
    expect(handoffOriginUrl('/dashboard/cli-handoff/abc', {})).toBeNull();
  });
});

describe('the boot-log line', () => {
  beforeEach(() => __resetHandoffOriginBootLineForTests());
  afterAll(() => __resetHandoffOriginBootLineForTests());

  it('is logged once per process, however often it is asked for', () => {
    const sink = { log: jest.fn(), warn: jest.fn() };
    expect(logHandoffOriginOnce(sink, { RELAYHALL_PUBLIC_APP_URL: APP })).toBe(true);
    expect(logHandoffOriginOnce(sink, { RELAYHALL_PUBLIC_APP_URL: APP })).toBe(false);
    expect(logHandoffOriginOnce(sink, {})).toBe(false);
    expect(sink.log).toHaveBeenCalledTimes(1);
    expect(sink.warn).not.toHaveBeenCalled();
    expect(sink.log.mock.calls[0][0]).toContain(`${APP} (from RELAYHALL_PUBLIC_APP_URL)`);
  });

  it('warns, naming the variable, when hand-off approval will fail closed', () => {
    const sink = { log: jest.fn(), warn: jest.fn() };
    logHandoffOriginOnce(sink, { CORS_ORIGIN: '*' });
    expect(sink.log).not.toHaveBeenCalled();
    expect(sink.warn).toHaveBeenCalledTimes(1);
    expect(sink.warn.mock.calls[0][0]).toContain('RELAYHALL_PUBLIC_APP_URL');
    expect(sink.warn.mock.calls[0][0]).toContain('HANDOFF_ORIGIN_UNCONFIGURED');
  });

  it.each(['https://*.example.test', 'https://a,b.example.test'])(
    'warns, naming RELAYHALL_PUBLIC_APP_URL, when CORS_ORIGIN is the multi-origin %s',
    (value) => {
      const sink = { log: jest.fn(), warn: jest.fn() };
      logHandoffOriginOnce(sink, { CORS_ORIGIN: value });
      expect(sink.log).not.toHaveBeenCalled();
      expect(sink.warn).toHaveBeenCalledTimes(1);
      expect(sink.warn.mock.calls[0][0]).toContain('RELAYHALL_PUBLIC_APP_URL');
      expect(sink.warn.mock.calls[0][0]).toContain('HANDOFF_ORIGIN_UNCONFIGURED');
      expect(sink.warn.mock.calls[0][0]).not.toContain(value);
    },
  );

  it('never prints an unusable configured value', () => {
    const line = handoffOriginBootLine({ RELAYHALL_PUBLIC_APP_URL: 'https://user:secretish@board.example.test' });
    expect(line.level).toBe('warn');
    expect(line.line).not.toContain('secretish');
  });

  it('is wired into the server boot exactly once', () => {
    const server = fs.readFileSync(path.join(__dirname, '../server.ts'), 'utf8');
    expect(server.match(/logHandoffOriginOnce\(\)/g)).toHaveLength(1);
  });
});
