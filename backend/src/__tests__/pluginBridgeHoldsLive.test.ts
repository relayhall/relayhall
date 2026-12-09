/**
 * Card 6f981219 (owner ruling E1432; Orb redesign design C3; Verifier conditions K-B and K-C): two ADDITIVE
 * members of the plugin bridge, proven over a REAL PostgreSQL through the PRODUCTION protected router, with
 * real session and bearer authentication.
 *
 *   (H) `holds`, under `usage.quotas`: whether any of the caller Account's OWN Connectors has a usage hold in
 *       force, as a COUNT only (no Connector id or name reaches a plugin); the Account's own Connectors even
 *       for an administrator session; a caller without tasks:read (the boardMetrics rule on the same route)
 *       reads `held: null`, never a value; a failed read is `held: null` and the bridge still answers 200;
 *       a plugin without `usage.quotas` receives no `holds` key.
 *   (A) `agents`, under `telemetry.sessions`: the per-state counts of the caller Account's own sessions by
 *       the Agent sessions page's default rule, so a short session (listed in `sessions`, hidden on the page)
 *       is left out of the count, and `agents.active` equals the Active rows the page itself returns.
 *
 * The plugin installation is a stub loader holding rh.plugin/1 manifests (the installation registry is not
 * under test); everything behind it is the production code path.
 *
 * DESTRUCTIVE: writes principals, credentials, sessions, holds and telemetry rows. It refuses any deployment
 * database and any non-local host, and FAILS - never skips - without a disposable one.
 */

/* eslint-disable @typescript-eslint/no-var-requires */

import http from 'http';
import crypto from 'crypto';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required: the bridge holds and agents drill measures stored hold and '
    + 'telemetry rows, so it never skips. Load database/init.sql into a disposable database, run npm run migrate, '
    + 'and point RELAYHALL_TEST_DB_URL at it.');
}
const parsed = new URL(TEST_DB_URL);
const TEST_DB_NAME = decodeURIComponent(parsed.pathname.slice(1));
const localDisposable = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)
  && /test|contract|fixture/.test(TEST_DB_NAME);
const ciService = process.env.CI === 'true' && parsed.hostname === 'postgres' && TEST_DB_NAME === 'relayhall_ci';
if (!['postgres:', 'postgresql:'].includes(parsed.protocol)
  || ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod'].includes(TEST_DB_NAME)
  || (!localDisposable && !ciService)) {
  throw new Error('The bridge holds and agents drill refuses a non-disposable database target');
}

Object.assign(process.env, {
  DB_HOST: parsed.hostname, DB_PORT: parsed.port || '5432', DB_NAME: TEST_DB_NAME,
  DB_USER: decodeURIComponent(parsed.username), DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test', RELAYHALL_SESSIONS: 'on', JWT_SECRET: crypto.randomBytes(32).toString('hex'),
});
process.env.RELAYHALL_TELEMETRY_PEPPERS = process.env.RELAYHALL_TELEMETRY_PEPPERS
  || JSON.stringify({ testpepper: Buffer.alloc(32, 31).toString('base64') });
process.env.RELAYHALL_TELEMETRY_ACTIVE_PEPPER = process.env.RELAYHALL_TELEMETRY_ACTIVE_PEPPER || 'testpepper';

const express = require('express');
const { pool } = require('../db/connection');
const { resetTelemetryRollupModeCache } = require('../services/TelemetryProjectionService');
const { registerProtectedRoutes } = require('../routeRegistry');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const { apiErrorHandler } = require('../utils/apiErrors');
const { jsonBodyOptions } = require('../utils/jsonBodyTypes');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { principalService } = require('../services/PrincipalService');
const { connectorHoldService } = require('../services/ConnectorHoldService');
const { setPluginHostLoader } = require('../routes/pluginHost');

jest.setTimeout(120_000);

/** Both capabilities, as the activity widget declares them (design section 6). */
const ORB = 'holds-orb-probe';
/** usage.quotas only. */
const QUOTAS = 'holds-quotas-probe';
/** telemetry.sessions only: no `holds` key. */
const SESSIONS = 'holds-sessions-probe';
const PRODUCT = 'claude-code';
let server: http.Server;
let origin: string;
const accounts: string[] = [];

interface Caller { principalId: string; headers: Record<string, string> }
interface Answer { status: number; json: any }
const tag = (): string => crypto.randomBytes(5).toString('hex');

async function call(who: Caller, method: string, routePath: string): Promise<Answer> {
  const response = await fetch(`${origin}${routePath}`, { method, headers: { 'Content-Type': 'application/json', ...who.headers } });
  const text = await response.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: response.status, json };
}
async function bridge(who: Caller, plugin = ORB): Promise<any> {
  const answer = await call(who, 'GET', `/plugin-host/${plugin}/bridge`);
  expect(answer.status).toBe(200);
  return answer.json;
}

async function person(label: string, role = 'user'): Promise<Caller> {
  const row = await pool.query(`INSERT INTO principals (kind, handle, display_name, status, role)
    VALUES ('human', $1, $1, 'active', $2) RETURNING id`, [`bh-${label}-${tag()}`, role]);
  const principalId = String(row.rows[0].id);
  accounts.push(principalId);
  const minted = await loginSessionService.mint({ principalId });
  return { principalId, headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` } };
}
const BRIDGE_AND_TASKS = ['services:read', 'tasks:read'];
/** A Connector of `owner`; with `scopes` it also gets a bearer credential to call as. */
async function connector(owner: string, objects: 'parent' | unknown[] = 'parent', scopes: string[] = BRIDGE_AND_TASKS)
  : Promise<Caller & { handle: string }> {
  const handle = `bh-connector-${tag()}`;
  const row = await pool.query(`INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
    VALUES ('service', $1, $1, 'active', $2, 'Disposable bridge holds proof', $3) RETURNING id`,
  [handle, owner, JSON.stringify({ scopes: 'parent', objects })]);
  const principalId = String(row.rows[0].id);
  const credential = await principalService.issueCredential({ principalId, scopes, transport: 'api',
    expiresAt: new Date(Date.now() + 3600_000) }, { handle: 'disposable-bridge-holds-fixture', authMethod: 'system' });
  return { principalId, handle, headers: { Authorization: `Bearer ${credential.fullKey}` } };
}
/** One open hold on `connectorId`, opened by `holder` (an administrator here). Returns the hold id. */
async function hold(connectorId: string, accountId: string, holder: string,
  extra: { closed?: boolean; expired?: boolean } = {}): Promise<string> {
  const row = await pool.query(`INSERT INTO connector_holds (connector_id, account_id, holder_principal_id, holder_kind,
      reason_code, reason_text, opened_at, expires_at, closed_at, closed_how)
    VALUES ($1, $2, $3, 'administrator', 'budget', 'Held for the bridge holds proof', now() - interval '1 hour',
      ${extra.expired ? "now() - interval '1 minute'" : 'NULL'}, ${extra.closed ? 'now()' : 'NULL'},
      ${extra.closed ? "'released'" : 'NULL'}) RETURNING id`,
  [connectorId, accountId, holder]);
  return String(row.rows[0].id);
}

function pseudonym(): string {
  return `rhp_${crypto.randomBytes(27).toString('base64url').slice(0, 27)}`;
}
/**
 * One telemetry event, written straight into session_events (the migration-210 trigger writes the rollups,
 * exactly as ingest does). `working` is a model call with tokens; otherwise a bare lifecycle event, which
 * alone is a SHORT session (at most three events, under two minutes, no model, no tokens).
 */
async function event(accountId: string, connectorId: string, sessionRef: string, working: boolean): Promise<void> {
  const eventId = crypto.randomUUID();
  const source = { adapter: `${PRODUCT}-adapter`, adapter_version: '1.0.0', mechanism: 'push', support_level: 'tested', last_verified: '2026-12-01' };
  const payload = working
    ? { source, model: { provider: 'anthropic', resolved: 'claude-opus-5' },
      usage: { input_tokens: 100, output_tokens: 10, cost: { amount: 0.5, currency: 'USD', basis: 'estimated' } } }
    : { source };
  const text = JSON.stringify(payload);
  const observedAt = new Date(Date.now() - 30_000).toISOString();
  await pool.query(
    `INSERT INTO session_events (
       event_id, idempotency_key, schema_version, policy_tier,
       source, source_instance, stream_generation, payload_hash, redaction_policy_version,
       account_id, connector_id, agent_id, source_product, session_ref,
       event_kind, observed_at, source_occurred_at, source_event_id, payload
     ) VALUES (
       $1::uuid, $2, 'rh.ai.telemetry/1.1', 0,
       $5, 'inst-1', 'gen-1', $9, 'tier0-v1',
       $3, $4, NULL, $5, $6, $10, $7::timestamptz, $7::timestamptz, $1::text, $8::jsonb
     )`,
    [eventId, `${connectorId}:${eventId}`, accountId, connectorId, PRODUCT, sessionRef, observedAt, text,
      crypto.createHash('sha256').update(text).digest('hex'), working ? 'model_call' : 'lifecycle'],
  );
}

beforeAll(async () => {
  const probe = await pool.query('SELECT current_database() AS db');
  expect(String(probe.rows[0].db)).toBe(TEST_DB_NAME);
  const app = express();
  app.use(express.json(jsonBodyOptions));
  registerProtectedRoutes((mountPath: string, ...handlers: any[]) => {
    app.use(mountPath, authMiddleware, sharedAuthorizationMiddleware, ...handlers);
  });
  app.use(apiErrorHandler);
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  // Every Account this suite creates holds the installation's view grant.
  const accessAccounts = new Proxy({}, {
    get: (_t, key) => (typeof key === 'string' && accounts.includes(key) ? ['view'] : undefined),
  });
  const stub = (name: string, capabilities: string[]) => ({
    manifest: { name, schema_version: 'rh.plugin/1', relayhall: { api_version: 1, trust: 'installed', capabilities } },
    config: { name, enabled: true, access: { accounts: accessAccounts } },
  });
  const plugins: Record<string, unknown> = {
    [ORB]: stub(ORB, ['telemetry.sessions', 'usage.quotas']),
    [QUOTAS]: stub(QUOTAS, ['usage.quotas']),
    [SESSIONS]: stub(SESSIONS, ['telemetry.sessions']),
  };
  setPluginHostLoader({ getPlugin: (name: string) => plugins[name] } as any);
});

afterAll(async () => {
  jest.restoreAllMocks();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

const HOLDS_KEYS = ['connections', 'held', 'observedAt', 'schemaVersion'];

describe('(H) holds: the caller Account\'s own held Connectors, as a count', () => {
  it('an Account with a held Connector reads held true and the number of held Connectors, each counted once', async () => {
    const admin = await person('h1-admin', 'admin');
    const p = await person('h1-owner');
    expect((await bridge(p)).holds).toMatchObject({ schemaVersion: 'rh.plugin.holds/1', held: false, connections: 0 });
    const c1 = await connector(p.principalId), c2 = await connector(p.principalId);
    await hold(c1.principalId, p.principalId, admin.principalId);
    // A second holder on the same Connector: still ONE held connection.
    await pool.query(`INSERT INTO connector_holds (connector_id, account_id, holder_principal_id, holder_kind, reason_code, reason_text)
      VALUES ($1, $2, $2, 'account', 'budget', 'second holder')`, [c1.principalId, p.principalId]);
    expect((await bridge(p)).holds).toMatchObject({ held: true, connections: 1 });
    await hold(c2.principalId, p.principalId, admin.principalId);
    const both = (await bridge(p)).holds;
    expect(both).toMatchObject({ schemaVersion: 'rh.plugin.holds/1', held: true, connections: 2 });
    expect(Date.parse(both.observedAt)).toBeGreaterThan(Date.now() - 60_000);
    // The same member under usage.quotas alone.
    expect((await bridge(p, QUOTAS)).holds).toMatchObject({ held: true, connections: 2 });
  });

  it('a closed or expired hold is not in force and is not counted', async () => {
    const admin = await person('h2-admin', 'admin');
    const p = await person('h2-owner');
    const c1 = await connector(p.principalId), c2 = await connector(p.principalId);
    await hold(c1.principalId, p.principalId, admin.principalId, { closed: true });
    await hold(c2.principalId, p.principalId, admin.principalId, { expired: true });
    expect((await bridge(p)).holds).toMatchObject({ held: false, connections: 0 });
  });

  it('another Account\'s hold is invisible, and a hold row naming the Account itself is not a Connector of it', async () => {
    const admin = await person('h3-admin', 'admin');
    const p = await person('h3-reader'), q = await person('h3-other');
    const cq = await connector(q.principalId);
    await connector(p.principalId);
    await hold(cq.principalId, q.principalId, admin.principalId);
    // An adversarial row: an open hold whose "connector" is P's own Account principal, stamped with P's account.
    await pool.query(`INSERT INTO connector_holds (connector_id, account_id, holder_principal_id, holder_kind, reason_code, reason_text)
      VALUES ($1, $1, $2, 'administrator', 'self', 'held account')`, [p.principalId, admin.principalId]);
    // A row stamped with P's account but naming Q's Connector: the Connector is Q's, so P does not count it.
    await pool.query(`INSERT INTO connector_holds (connector_id, account_id, holder_principal_id, holder_kind, reason_code, reason_text)
      VALUES ($1, $2, $3, 'administrator', 'cross', 'cross-stamped')`, [cq.principalId, p.principalId, (await person('h3-admin2', 'admin')).principalId]);
    expect((await bridge(p)).holds).toMatchObject({ held: false, connections: 0 });
    expect((await bridge(q)).holds).toMatchObject({ held: true, connections: 1 });
  });

  it('an administrator session counts its OWN Account\'s Connectors only, never the estate', async () => {
    const admin = await person('h4-admin', 'admin');
    const other = await person('h4-user');
    const mine = await connector(admin.principalId);
    const theirs1 = await connector(other.principalId), theirs2 = await connector(other.principalId);
    await hold(theirs1.principalId, other.principalId, admin.principalId);
    await hold(theirs2.principalId, other.principalId, admin.principalId);
    // The administrator can read both holds on the estate-wide list ...
    const listed = await call(admin, 'GET', '/connector-holds');
    expect(listed.status).toBe(200);
    expect(listed.json.holds.map((h: any) => h.connectorId)).toEqual(expect.arrayContaining([theirs1.principalId, theirs2.principalId]));
    // ... but the bridge counts the administrator's own Connectors: none held.
    expect((await bridge(admin)).holds).toMatchObject({ held: false, connections: 0 });
    await hold(mine.principalId, admin.principalId, admin.principalId);
    expect((await bridge(admin)).holds).toMatchObject({ held: true, connections: 1 });
    expect((await bridge(other)).holds).toMatchObject({ held: true, connections: 2 });
  });

  it('no Connector id, name or hold detail reaches a plugin: the member is exactly a flag, a count and a time', async () => {
    const admin = await person('h5-admin', 'admin');
    const p = await person('h5-owner');
    const c = await connector(p.principalId);
    const holdId = await hold(c.principalId, p.principalId, admin.principalId);
    const holds = (await bridge(p)).holds;
    expect(Object.keys(holds).sort()).toEqual(HOLDS_KEYS);
    expect(holds.connections).toBe(1);
    const text = JSON.stringify(holds);
    for (const secret of [c.principalId, c.handle, holdId, admin.principalId, 'Held for the bridge holds proof', 'budget']) {
      expect(text).not.toContain(secret);
    }
  });

  it('a caller without tasks:read, or with reach narrower than its Account, reads held null; full reach reads the count', async () => {
    const admin = await person('h6-admin', 'admin');
    const p = await person('h6-owner');
    const held = await connector(p.principalId);
    await hold(held.principalId, p.principalId, admin.principalId);
    const bridgeOnly = await connector(p.principalId, 'parent', ['services:read']);
    const narrow = await connector(p.principalId, []);
    const full = await connector(p.principalId, 'parent');
    for (const caller of [bridgeOnly, narrow]) {
      const holds = (await bridge(caller)).holds;
      expect(holds).toEqual({ schemaVersion: 'rh.plugin.holds/1', held: null, connections: null, observedAt: null, reason: 'caller-reach' });
    }
    expect((await bridge(full)).holds).toMatchObject({ held: true, connections: 1 });
    // The same rule as boardMetrics on the same route, read side by side.
    const answer = await bridge(bridgeOnly);
    expect(answer.boardMetrics.queue).toMatchObject({ status: 'unknown', reason: 'caller-reach' });
  });

  it('a plugin without usage.quotas receives no holds key', async () => {
    const p = await person('h7-owner');
    const answer = await bridge(p, SESSIONS);
    expect(answer).not.toHaveProperty('holds');
    expect(answer).not.toHaveProperty('quotas');
  });

  it('a hold read that fails is held null, never false, and the bridge still answers 200', async () => {
    const p = await person('h8-owner');
    const spy = jest.spyOn(connectorHoldService, 'accountHeldConnections').mockRejectedValueOnce(new Error('unreachable'));
    try {
      const answer = await bridge(p);
      expect(answer.holds).toEqual({ schemaVersion: 'rh.plugin.holds/1', held: null, connections: null, observedAt: null, reason: 'unavailable' });
      expect(Array.isArray(answer.sessions)).toBe(true);
    } finally {
      spy.mockRestore();
    }
    expect((await bridge(p)).holds).toMatchObject({ held: false, connections: 0 });
  });
});

describe('(A) agents: the count a widget shows is the Agent sessions page\'s set', () => {
  it('a short active session is listed in sessions but left out of agents, and agents.active equals the page\'s Active rows', async () => {
    const p = await person('a1-owner');
    const c = await connector(p.principalId);
    const working = pseudonym(), short = pseudonym();
    await event(p.principalId, c.principalId, working, true);
    await event(p.principalId, c.principalId, working, true);
    await event(p.principalId, c.principalId, short, false);
    const answer = await bridge(p);
    // The contract's array is unchanged: both sessions, both active.
    const listed = answer.sessions.map((row: any) => [row.sessionRef, row.state]).sort();
    expect(listed).toEqual([[working, 'active'], [short, 'active']].sort());
    expect(answer.agents).toMatchObject({ schemaVersion: 'rh.plugin.agents/1', whose: 'mine', shortSessions: 'excluded',
      active: 1, idle: 0, stale: 0, finished: 0, capped: false });
    // The Agent sessions page's own default read (whose=mine, short sessions hidden) shows the same Active set.
    const page = await call(p, 'GET', '/telemetry/sessions');
    expect(page.status).toBe(200);
    expect(page.json.hiddenCount).toBe(1);
    const pageActive = page.json.sessions.filter((row: any) => row.state === 'active');
    expect(pageActive.map((row: any) => row.sessionRef)).toEqual([working]);
    expect(answer.agents.active).toBe(pageActive.length);
  });

  it('an administrator\'s count is its own Account\'s agents, as "My agents" is', async () => {
    const admin = await person('a2-admin', 'admin');
    const other = await person('a2-user');
    const mine = await connector(admin.principalId), theirs = await connector(other.principalId);
    await event(other.principalId, theirs.principalId, pseudonym(), true);
    await event(other.principalId, theirs.principalId, pseudonym(), true);
    expect((await bridge(admin)).agents).toMatchObject({ active: 0 });
    await event(admin.principalId, mine.principalId, pseudonym(), true);
    expect((await bridge(admin)).agents).toMatchObject({ active: 1 });
    expect((await bridge(other)).agents).toMatchObject({ active: 2 });
  });

  it('a plugin without telemetry.sessions receives no agents key', async () => {
    const p = await person('a3-owner');
    expect(await bridge(p, QUOTAS)).not.toHaveProperty('agents');
  });

  const cleanupOwnerTelemetry = async (accountId: string, connectorId: string) => {
    await pool.query('DELETE FROM session_events WHERE account_id = $1', [accountId]);
    await pool.query('DELETE FROM telemetry_session_account_hourly_buckets WHERE account_id = $1', [accountId]);
    await pool.query('DELETE FROM telemetry_usage_rollups_hourly WHERE account_id = $1', [accountId]);
    await pool.query('DELETE FROM telemetry_usage_rollups_daily WHERE account_id = $1', [accountId]);
    await pool.query('DELETE FROM telemetry_model_session_hourly WHERE account_id = $1', [accountId]);
    await pool.query('DELETE FROM telemetry_session_days WHERE account_id = $1', [accountId]);
    await pool.query('DELETE FROM principals WHERE id = ANY($1::uuid[])', [[connectorId, accountId]]);
  };

  it('2087646: 201 newer finished sessions do not mask active count or falsely set capped=true', async () => {
    const owner = await person('a4-owner');
    const conn = await connector(owner.principalId);
    const savedMode = process.env.RELAYHALL_TELEMETRY_ROLLUPS;
    try {
      // Two active non-short sessions at -30s (older than the 201 finished sessions below)
      await event(owner.principalId, conn.principalId, pseudonym(), true);
      await event(owner.principalId, conn.principalId, pseudonym(), true);
      // One short lifecycle-only session at -30s (must stay excluded from `active`)
      await event(owner.principalId, conn.principalId, pseudonym(), false);

      // 201 newer finished non-short sessions at -5s (`model_call` + `session` phase=completed)
      const finishedSrc = JSON.stringify({
        source: { adapter: `${PRODUCT}-adapter`, adapter_version: '1.0.0', mechanism: 'push', support_level: 'tested', last_verified: '2026-12-01' },
        model: { provider: 'anthropic', resolved: 'claude-opus-5' },
        usage: { input_tokens: 10, output_tokens: 5, cost: { amount: 0.01, currency: 'USD', basis: 'estimated' } },
      });
      const completedPayload = JSON.stringify({
        source: { adapter: `${PRODUCT}-adapter`, adapter_version: '1.0.0', mechanism: 'push', support_level: 'tested', last_verified: '2026-12-01' },
        phase: 'completed',
      });
      await pool.query(
        `INSERT INTO session_events (
           event_id, idempotency_key, schema_version, policy_tier,
           source, source_instance, stream_generation, payload_hash, redaction_policy_version,
           account_id, connector_id, agent_id, source_product, session_ref,
           event_kind, observed_at, source_occurred_at, source_event_id, payload
         )
         SELECT
           gen_random_uuid(),
           $9 || ':fin:' || n || ':' || k,
           'rh.ai.telemetry/1.1', 0,
           $3, 'inst-1', 'gen-1',
           CASE WHEN k = 0 THEN $4 ELSE $5 END,
           'tier0-v1',
           $1::uuid, $2::uuid, NULL, $3, 'fin-' || n || '-' || $6,
           CASE WHEN k = 0 THEN 'model_call' ELSE 'session' END,
           NOW() - INTERVAL '5 seconds' + (k * INTERVAL '1 millisecond'),
           NOW() - INTERVAL '5 seconds' + (k * INTERVAL '1 millisecond'),
           gen_random_uuid()::text,
           CASE WHEN k = 0 THEN $7::jsonb ELSE $8::jsonb END
         FROM generate_series(1, 201) AS n
         CROSS JOIN (VALUES (0), (1)) AS step(k)`,
        [
          owner.principalId,
          conn.principalId,
          PRODUCT,
          crypto.createHash('sha256').update(finishedSrc).digest('hex'),
          crypto.createHash('sha256').update(completedPayload).digest('hex'),
          pseudonym(),
          finishedSrc,
          completedPayload,
          conn.principalId,
        ],
      );

      for (const mode of ['off', 'on'] as const) {
        process.env.RELAYHALL_TELEMETRY_ROLLUPS = mode;
        resetTelemetryRollupModeCache();

        const b = await bridge(owner);
        expect(b.agents).toMatchObject({
          schemaVersion: 'rh.plugin.agents/1',
          whose: 'mine',
          shortSessions: 'excluded',
          active: 2,
          capped: false,
        });

        const allRows: any[] = [];
        let cursor: string | null = null;
        do {
          const qs = cursor ? `/telemetry/sessions?limit=200&cursor=${encodeURIComponent(cursor)}` : '/telemetry/sessions?limit=200';
          const page = await call(owner, 'GET', qs);
          expect(page.status).toBe(200);
          const rows = Array.isArray(page.json?.sessions) ? page.json.sessions : [];
          allRows.push(...rows);
          cursor = typeof page.json?.nextCursor === 'string' && page.json.nextCursor ? page.json.nextCursor : null;
        } while (cursor);
        const pageActive = allRows.filter((r: any) => r.state === 'active').length;
        expect(pageActive).toBe(2);
      }
    } finally {
      if (savedMode === undefined) delete process.env.RELAYHALL_TELEMETRY_ROLLUPS;
      else process.env.RELAYHALL_TELEMETRY_ROLLUPS = savedMode;
      resetTelemetryRollupModeCache();
      await cleanupOwnerTelemetry(owner.principalId, conn.principalId);
    }
  });

  it('2087646: 200 active non-short sessions sets active=200 and capped=true', async () => {
    const owner = await person('a5-owner');
    const conn = await connector(owner.principalId);
    const savedMode = process.env.RELAYHALL_TELEMETRY_ROLLUPS;
    try {
      const payload = JSON.stringify({
        source: { adapter: `${PRODUCT}-adapter`, adapter_version: '1.0.0', mechanism: 'push', support_level: 'tested', last_verified: '2026-12-01' },
        model: { provider: 'anthropic', resolved: 'claude-opus-5' },
        usage: { input_tokens: 100, output_tokens: 10, cost: { amount: 0.5, currency: 'USD', basis: 'estimated' } },
      });
      await pool.query(
        `INSERT INTO session_events (
           event_id, idempotency_key, schema_version, policy_tier,
           source, source_instance, stream_generation, payload_hash, redaction_policy_version,
           account_id, connector_id, agent_id, source_product, session_ref,
           event_kind, observed_at, source_occurred_at, source_event_id, payload
         )
         SELECT
           gen_random_uuid(),
           $7 || ':act:' || n,
           'rh.ai.telemetry/1.1', 0,
           $3, 'inst-1', 'gen-1', $4, 'tier0-v1',
           $1::uuid, $2::uuid, NULL, $3, 'act-' || n || '-' || $5,
           'model_call', NOW() - INTERVAL '30 seconds', NOW() - INTERVAL '30 seconds',
           gen_random_uuid()::text, $6::jsonb
         FROM generate_series(1, 200) AS n`,
        [
          owner.principalId,
          conn.principalId,
          PRODUCT,
          crypto.createHash('sha256').update(payload).digest('hex'),
          pseudonym(),
          payload,
          conn.principalId,
        ],
      );

      for (const mode of ['off', 'on'] as const) {
        process.env.RELAYHALL_TELEMETRY_ROLLUPS = mode;
        resetTelemetryRollupModeCache();

        const b = await bridge(owner);
        expect(b.agents).toMatchObject({
          active: 200,
          capped: true,
        });
      }
    } finally {
      if (savedMode === undefined) delete process.env.RELAYHALL_TELEMETRY_ROLLUPS;
      else process.env.RELAYHALL_TELEMETRY_ROLLUPS = savedMode;
      resetTelemetryRollupModeCache();
      await cleanupOwnerTelemetry(owner.principalId, conn.principalId);
    }
  });
});
