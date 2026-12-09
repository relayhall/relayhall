/**
 * RH-TW1c (card `50e74c1d`) — WHAT A CALLER SEES OF THE TELEMETRY PROJECTION
 * IS WHAT ITS OWN ACCOUNT REPORTED, AND A REPLAY MOVES NOTHING.
 *
 * ── THE PROPERTY, AND ITS OUTSIDE ANCHOR ──
 *
 * Two Accounts, each with its own Connector, each pushing envelopes for its
 * own product through the PRODUCTION ingest route. Then every projection
 * surface is read by three callers — Account A, Account B, and a root session
 * — through the PRODUCTION router, with the production authentication and
 * shared-authorization chain in front of it.
 *
 * The expected set is never computed from the narrowing rule. For each caller
 * it is READ BACK FROM THE POINT ROUTE: a session appears in that caller's
 * `GET /telemetry/sessions` if and only if `GET /telemetry/sessions/:ref`
 * answers 200 for the same caller. Both sides are measured, so a test that had
 * been edited into agreement with a broken predicate would still fail — the
 * lesson of card `45e7110a`, applied to a different surface.
 *
 * Four further properties, because closing a leak can open others:
 *
 *   INDISTINGUISHABILITY — another Account's session reference and a reference
 *   that names nothing answer with the same status, code and message,
 *   byte-for-byte. A point route that distinguished them would be an existence
 *   oracle over another Account's sessions.
 *
 *   NON-VACUITY — every caller still sees its OWN rows, with real counts. A
 *   projection that returned nothing to everyone satisfies every containment
 *   assertion above and is the repair this suite must reject as firmly as the
 *   leak.
 *
 *   ROOT SEES BOTH — the A12.1 sentinel is the only arm that crosses Accounts,
 *   and it is exercised rather than assumed.
 *
 *   IDEMPOTENCY UNDER REPLAY — the whole batch is sent AGAIN through the same
 *   route, and every surface is compared to the snapshot taken before. The
 *   write path dedupes on `session_events.idempotency_key`, so a replayed
 *   envelope must insert no row and the derived projection must not move. This
 *   is the property that makes "derived, no projection table" a claim rather
 *   than a preference.
 *
 * ── WHY IT IS NOT IN THE DEFAULT JEST RUN ──
 *
 * It connects to `RELAYHALL_TEST_DB_URL` and FAILS — never skips — when the
 * variable is unset. The narrowing under test is a SQL conjunct over stored
 * rows, and the aggregates are `SUM`s PostgreSQL computes; every DB-shaped
 * suite in the default run mocks the pool, and a mocked pool can only replay
 * the rule this gate exists to measure. Excluded by `testPathIgnorePatterns`,
 * run by `npm run test:telemetry-projection` on the VM gate chain and
 * UNCONDITIONALLY in CI against the `services: postgres` block.
 *
 * ── THE DESTRUCTIVE CONTRACT, STATED ──
 *
 * This suite WRITES to principals, principal_credentials, services,
 * service_descriptor_versions, session_events and telemetry_raw_blobs. It
 * refuses any URL naming a deployment database (`relayhall_dev`,
 * `relayhall_tst`, `relayhall_prod`, `relayhall`). Bring the database up with
 * `database/init.sql` and `npm run migrate`, and throw it away afterwards.
 */

/* eslint-disable @typescript-eslint/no-var-requires */

import http from 'http';
import crypto from 'crypto';
import path from 'path';
import { spawn } from 'child_process';

// ─────────────────────────── the database contract ───────────────────────────

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error(
    'RELAYHALL_TEST_DB_URL is not set. This gate measures which telemetry rows a caller may read, and '
    + 'whether a replayed batch moves the projection, against a REAL PostgreSQL. It refuses to skip: the '
    + 'narrowing is a SQL conjunct and the rollups are SQL aggregates. Create a disposable database, load '
    + 'database/init.sql, run npm run migrate, and set RELAYHALL_TEST_DB_URL to it.',
  );
}

const parsed = new URL(TEST_DB_URL);
const TEST_DB_NAME = parsed.pathname.replace(/^\//, '');
const FORBIDDEN_DATABASES = ['relayhall_dev', 'relayhall_tst', 'relayhall_prod', 'relayhall'];
if (FORBIDDEN_DATABASES.includes(TEST_DB_NAME)) {
  throw new Error(`RELAYHALL_TEST_DB_URL names a deployment database (${TEST_DB_NAME}). This suite writes; point it at a disposable database.`);
}

process.env.DB_HOST = parsed.hostname;
process.env.DB_PORT = parsed.port || '5432';
process.env.DB_NAME = TEST_DB_NAME;
process.env.DB_USER = decodeURIComponent(parsed.username);
process.env.DB_PASSWORD = decodeURIComponent(parsed.password);
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'telemetry-projection-suite-0123456789abcdef';
process.env.RELAYHALL_SESSIONS = 'on';
// A deterministic TEST pepper, in the shape the credential keyset uses. The
// pseudonyms this produces are stable for the run, which is what lets a session
// reference be read back out of a list and handed to the point route.
process.env.RELAYHALL_TELEMETRY_PEPPERS = process.env.RELAYHALL_TELEMETRY_PEPPERS
  || JSON.stringify({ testpepper: Buffer.alloc(32, 11).toString('base64') });
process.env.RELAYHALL_TELEMETRY_ACTIVE_PEPPER = process.env.RELAYHALL_TELEMETRY_ACTIVE_PEPPER || 'testpepper';

const express = require('express');

const { pool } = require('../db/connection');
const { registerProtectedRoutes } = require('../routeRegistry');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const { apiErrorHandler } = require('../utils/apiErrors');
const { jsonBodyOptions } = require('../utils/jsonBodyTypes');
const { principalService } = require('../services/PrincipalService');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { resetTelemetryPepperCache } = require('../utils/telemetryPepper');
const { resetTelemetryRollupModeCache, resetTelemetrySeriesCache } = require('../services/TelemetryProjectionService');
const { TELEMETRY_MIN_INTERVAL_MS } = require('../services/TelemetryRateLimitService');
// The PRODUCTION builder of the MCP-derived session shape (card `35b73092`),
// so the short-session fixtures carry exactly what that path stores.
const { mcpSessionEnvelope } = require('../services/McpSessionTelemetry');
// Slice S-D2: the MCP ingress, mounted as the server mounts it, so the four
// telemetry tools are measured through the same routers as REST.
const mcpHttp = require('../mcp/httpRoute');

/** The batch interval, taken from the limiter itself and never copied. */
const TELEMETRY_BATCH_INTERVAL_MS: number = TELEMETRY_MIN_INTERVAL_MS.events_batch;

jest.setTimeout(300_000);

// ──────────────────────────────── the app ────────────────────────────────────

let server: http.Server;
let origin: string;

function buildApp(): any {
  const app = express();
  app.use(express.json(jsonBodyOptions));
  app.use(express.urlencoded({ extended: true }));
  app.use(mcpHttp.MCP_ROUTE_PATH, mcpHttp.default);
  registerProtectedRoutes((mountPath: string, ...handlers: any[]) => {
    app.use(mountPath, authMiddleware, sharedAuthorizationMiddleware, ...handlers);
  });
  app.use(apiErrorHandler);
  return app;
}

interface Answer { status: number; json: any; raw: string }

interface Caller {
  label: string;
  principalId: string;
  headers: Record<string, string>;
}

async function send(
  who: Caller, method: string, routePath: string, contentType: string, body?: string,
): Promise<Answer> {
  const response = await fetch(`${origin}${routePath}`, {
    method,
    headers: { 'Content-Type': contentType, ...who.headers },
    body,
  });
  const raw = await response.text();
  let json: any = null;
  try { json = JSON.parse(raw); } catch { json = null; }
  return { status: response.status, json, raw };
}

async function call(who: Caller, method: string, routePath: string, body?: unknown): Promise<Answer> {
  return send(who, method, routePath, 'application/json',
    body === undefined ? undefined : JSON.stringify(body));
}

// ────────────────────────────── the fixtures ─────────────────────────────────

const SYSTEM_ACTOR = { handle: 'telemetry-projection-suite', authMethod: 'system' as const };
const tag = (): string => crypto.randomBytes(6).toString('hex');

interface Tenant {
  label: string;
  product: string;
  /** The human Account at the head of the chain — and the reader. */
  reader: Caller;
  accountId: string;
  /** The Connector credential that pushes envelopes. */
  reporter: Caller;
  connectorId: string;
  /** The `correlation.session_id` values this tenant reported. */
  sessionSeeds: string[];
}

let A: Tenant;
let B: Tenant;
let ROOT: Caller;
/**
 * A SECOND Connector inside Account A, reporting A's product and re-using one
 * of A's session seeds. `session_ref` is HMAC(domain, product|seed), so it
 * lands on the SAME pseudonym as A's first reporter — which is the collision
 * the point route's key must survive.
 */
let COLLIDER: { caller: Caller; connectorId: string };
let COLLIDING_REF: string;

/**
 * A Connector that REPORTED, then MOVED — the round-2 blocker, as a fixture.
 *
 * It pushes under Account `from`, is re-parented to Account `to`, and pushes
 * again under the SAME product and the SAME session seed, so both halves land
 * on ONE advertised triple whose stored rows carry two different `account_id`
 * values. Grouping the list by the Account split that triple into two rows
 * root could not tell apart, only the newer of which the point route could
 * reach, while `stats.totals.sessions` counted the triple once.
 */
interface Migrant {
  product: string;
  connectorId: string;
  sessionRef: string;
  from: { accountId: string; reader: Caller; events: number };
  to: { accountId: string; reader: Caller; events: number };
}
let MIGRANT: Migrant;

/**
 * A Connector TWO HOPS below its Account, which is what separates the chain
 * head from `parent_principal_id`.
 *
 * Migration 096's chain-shape trigger requires a Connector's parent to be a
 * PARENTLESS Account at the moment the Connector is written, and it fires
 * `BEFORE INSERT OR UPDATE OF parent_principal_id, kind` on THAT row — so it
 * never revalidates the Connector when its parent later gains a parent of its
 * own. This fixture walks exactly that path: a parentless service Account, a
 * Connector under it, and then an Account above the pair. Write attribution
 * takes the head of the authenticated chain, so the Connector's events are
 * attributed to the TOP, while its `parent_principal_id` still names the
 * middle. The frame arm has to agree with attribution, not with one hop.
 */
interface DeepChain {
  product: string;
  connectorId: string;
  middleId: string;
  headId: string;
  reader: Caller;
}
let DEEP: DeepChain;

async function makeHuman(role: string): Promise<string> {
  const result = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role)
     VALUES ('human', $1, 'telemetry projection suite account', 'active', $2) RETURNING id`,
    [`tel-human-${tag()}`, role],
  );
  return String(result.rows[0].id);
}

async function sessionCallerFor(label: string, principalId: string): Promise<Caller> {
  const minted = await loginSessionService.mint({ principalId });
  return { label, principalId, headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` } };
}

/**
 * A Connector in the shape the ingest contract admits: parented under the
 * Account so `resolveChain` produces `Connector -> Account`, named by a
 * `kind = 'connector'` registry row (which is what
 * `connectorRegistry.isRegistryConnector` asks about), and carrying a current
 * descriptor version that DECLARES a telemetry tier and its product allowlist.
 * Every one of those is load-bearing: drop any and ingest refuses, which is
 * the D3 deny-by-default this suite depends on being satisfied honestly.
 *
 * `alsoDeclares` adds further products to the same allowlist, for a reporter
 * that reports more than one product (the short-session fixtures).
 */
async function makeReporter(
  accountId: string, product: string, alsoDeclares: string[] = [],
): Promise<{ caller: Caller; connectorId: string }> {
  const connector = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, 'telemetry projection suite connector', 'active', $2, $3, $4::jsonb) RETURNING id`,
    [`tel-connector-${tag()}`, accountId, 'telemetry projection suite connector',
      JSON.stringify({ scopes: 'parent', objects: 'parent' })],
  );
  const connectorId = String(connector.rows[0].id);

  const descriptor = { telemetry: { tier: 'presence', products: [product, ...alsoDeclares] } };
  const service = await pool.query(
    `INSERT INTO services (slug, name, description, kind, status, principal_id, current_descriptor_version)
     VALUES ($1, 'telemetry projection suite connector', 'telemetry projection suite', 'connector', 'published', $2, 1)
     RETURNING id`,
    [`tel-conn-${tag()}`, connectorId],
  );
  await pool.query(
    `INSERT INTO service_descriptor_versions (service_id, version, descriptor, content_hash, created_by_principal_id)
     VALUES ($1, 1, $2::jsonb, $3, NULL)`,
    [
      String(service.rows[0].id),
      JSON.stringify(descriptor),
      crypto.createHash('sha256').update(JSON.stringify(descriptor)).digest('hex'),
    ],
  );

  const issued = await principalService.issueCredential(
    { principalId: connectorId, scopes: ['telemetry:write'], transport: 'any' }, SYSTEM_ACTOR);
  return {
    connectorId,
    caller: {
      label: `reporter for ${product}`,
      principalId: connectorId,
      headers: { Authorization: `Bearer ${issued.fullKey}` },
    },
  };
}

/** One well-formed `rh.ai.telemetry/1.0` record. Tier-0 safe throughout. */
function envelope(product: string, sessionSeed: string, index: number): Record<string, unknown> {
  return {
    schema_version: 'rh.ai.telemetry/1.0',
    // A STABLE event id: the §4.3 identity key is a function of it and the
    // connector, so replaying this exact record must be a duplicate.
    event_id: `evt-${product}-${sessionSeed}-${index}`,
    occurred_at: new Date(Date.now() - (index + 1) * 1000).toISOString(),
    source: {
      product,
      adapter: `${product}-adapter`,
      adapter_version: '1.2.3',
      mechanism: 'push',
      support_level: 'tested',
    },
    correlation: { session_id: sessionSeed },
    kind: 'model_call',
    phase: index === 0 ? 'completed' : 'running',
    model: { provider: 'anthropic', resolved: 'claude-opus-5', operation: 'chat' },
    usage: {
      input_tokens: 100 + index,
      output_tokens: 20 + index,
      requests: 1,
      cost: { amount: 0.25, currency: 'USD', basis: 'estimated' },
    },
    timing: { duration_ms: 1200 + index },
    outcome: { status: 'ok' },
  };
}

async function makeTenant(label: string, product: string, sessionSeeds: string[]): Promise<Tenant> {
  const accountId = await makeHuman('user');
  const reader = await sessionCallerFor(`${label} reader`, accountId);
  const { caller: reporter, connectorId } = await makeReporter(accountId, product);
  return { label, product, reader, accountId, reporter, connectorId, sessionSeeds };
}

/**
 * The tenant's whole batch, as ONE spool upload through the PRODUCTION route.
 *
 * `POST /telemetry/events/batch` rather than four singles, because the
 * DEPLOYMENT-WIDE receiver limit (owner decision D6) admits one accepted event
 * per second per principal and one BATCH per ten — so a reporter with a spool
 * uses the spool endpoint, and a fixture that hammered the single endpoint
 * would be testing the limiter, not the projection. The limit is real product
 * behaviour and this suite conforms to it rather than disabling it.
 */
async function pushBatch(tenant: Tenant): Promise<void> {
  const lines = tenant.sessionSeeds
    .flatMap((seed) => [0, 1].map((index) => JSON.stringify(envelope(tenant.product, seed, index))))
    .join('\n');
  const answer = await send(
    tenant.reporter, 'POST', '/telemetry/events/batch', 'application/x-ndjson', lines);
  // The ingest contract is not what this suite measures, so a refusal here is
  // a broken FIXTURE, not a finding - and it must fail loudly rather than
  // leave the projection empty and every containment assertion vacuously true.
  if (answer.status !== 200 || answer.json?.refused !== 0) {
    throw new Error(`${tenant.label} ingest fixture refused: ${answer.status} ${answer.raw}`);
  }
}

/**
 * One spool upload for a caller that is not a `Tenant` — the migrant and the
 * deep chain. Same production route, same loud failure on a refused fixture.
 */
async function pushEvents(
  who: Caller, product: string, seed: string, indices: number[], label: string,
): Promise<void> {
  const lines = indices.map((index) => JSON.stringify(envelope(product, seed, index))).join('\n');
  const answer = await send(who, 'POST', '/telemetry/events/batch', 'application/x-ndjson', lines);
  if (answer.status !== 200 || answer.json?.refused !== 0) {
    throw new Error(`${label} ingest fixture refused: ${answer.status} ${answer.raw}`);
  }
}

/**
 * Pre-built records as ONE spool upload, for fixtures whose shape `envelope()`
 * does not make. Same production route, and every line must be ACCEPTED: a
 * duplicate or a refusal is a broken fixture, not a finding.
 */
async function pushLines(who: Caller, lines: string[], label: string): Promise<void> {
  const answer = await send(who, 'POST', '/telemetry/events/batch', 'application/x-ndjson', lines.join('\n'));
  if (answer.status !== 200 || answer.json?.refused !== 0 || answer.json?.accepted !== lines.length) {
    throw new Error(`${label} ingest fixture refused: ${answer.status} ${answer.raw}`);
  }
}

/** The single pseudonym a Connector's stored rows carry. */
async function soleSessionRefOf(connectorId: string): Promise<string> {
  const result = await pool.query(
    `SELECT DISTINCT session_ref FROM session_events
      WHERE schema_version IS NOT NULL AND connector_id = $1`,
    [connectorId],
  );
  if (result.rows.length !== 1) {
    throw new Error(`expected one pseudonym for ${connectorId}, found ${result.rows.length}`);
  }
  return String(result.rows[0].session_ref);
}

/** The receiver admits one BATCH per interval per principal; wait it out. */
async function waitOutTheBatchInterval(): Promise<void> {
  await new Promise((resolve) => { setTimeout(resolve, TELEMETRY_BATCH_INTERVAL_MS + 1_000); });
}

/** The same batch again. Waits out the batch interval rather than evading it. */
async function replayBatch(tenant: Tenant): Promise<Answer> {
  const lines = tenant.sessionSeeds
    .flatMap((seed) => [0, 1].map((index) => JSON.stringify(envelope(tenant.product, seed, index))))
    .join('\n');
  await new Promise((resolve) => { setTimeout(resolve, TELEMETRY_BATCH_INTERVAL_MS + 1_000); });
  return send(tenant.reporter, 'POST', '/telemetry/events/batch', 'application/x-ndjson', lines);
}

beforeAll(async () => {
  resetTelemetryPepperCache();
  const app = buildApp();
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => resolve());
  });
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  A = await makeTenant('A', `tel-a-${tag()}`, [`sess-a-${tag()}`, `sess-a-${tag()}`]);
  B = await makeTenant('B', `tel-b-${tag()}`, [`sess-b-${tag()}`]);

  const rootId = await makeHuman('admin');
  ROOT = await sessionCallerFor('root session', rootId);

  await pushBatch(A);
  await pushBatch(B);

  // The collider: same Account, same product, same seed as A's FIRST session,
  // and a different Connector. Three events rather than two, so the two groups
  // are distinguishable by their counts alone.
  COLLIDER = await makeReporter(A.accountId, A.product);
  const collidingSeed = A.sessionSeeds[0];
  const colliderLines = [0, 1, 2]
    .map((index) => JSON.stringify({
      ...envelope(A.product, collidingSeed, index),
      // A DIFFERENT event id, or the §4.3 identity would make these duplicates
      // of A's own rows rather than a second session.
      event_id: `collider-${A.product}-${collidingSeed}-${index}`,
    }))
    .join('\n');
  const colliderAnswer = await send(
    COLLIDER.caller, 'POST', '/telemetry/events/batch', 'application/x-ndjson', colliderLines);
  if (colliderAnswer.status !== 200 || colliderAnswer.json?.refused !== 0) {
    throw new Error(`collider ingest fixture refused: ${colliderAnswer.status} ${colliderAnswer.raw}`);
  }
  const collidingRow = await pool.query(
    `SELECT DISTINCT session_ref FROM session_events
      WHERE schema_version IS NOT NULL AND connector_id = $1`,
    [COLLIDER.connectorId],
  );
  COLLIDING_REF = String(collidingRow.rows[0].session_ref);
  // The fixture is only a fixture if the collision actually happened.
  const shared = await pool.query(
    `SELECT COUNT(DISTINCT connector_id)::int AS n FROM session_events
      WHERE schema_version IS NOT NULL AND session_ref = $1`,
    [COLLIDING_REF],
  );
  if (shared.rows[0].n !== 2) {
    throw new Error(`the collision fixture did not collide: ${shared.rows[0].n} connector(s) share the pseudonym`);
  }

  // ── THE MIGRANT: one Connector, one triple, two Accounts ─────────────────
  const migrantProduct = `tel-m-${tag()}`;
  const migrantSeed = `sess-m-${tag()}`;
  const movedFrom = await makeHuman('user');
  const movedTo = await makeHuman('user');
  const migrant = await makeReporter(movedFrom, migrantProduct);
  await pushEvents(migrant.caller, migrantProduct, migrantSeed, [0, 1], 'migrant (before the move)');
  // The move itself: nothing else about the Connector changes — same
  // credential, same registry row, same descriptor, same product.
  await pool.query(
    'UPDATE principals SET parent_principal_id = $1 WHERE id = $2', [movedTo, migrant.connectorId]);
  await waitOutTheBatchInterval();
  await pushEvents(migrant.caller, migrantProduct, migrantSeed, [2, 3, 4], 'migrant (after the move)');
  MIGRANT = {
    product: migrantProduct,
    connectorId: migrant.connectorId,
    sessionRef: await soleSessionRefOf(migrant.connectorId),
    from: { accountId: movedFrom, reader: await sessionCallerFor('moved-from reader', movedFrom), events: 2 },
    to: { accountId: movedTo, reader: await sessionCallerFor('moved-to reader', movedTo), events: 3 },
  };
  // The fixture is only a fixture if the move actually split the stored rows
  // across two Accounts under ONE advertised triple.
  const moved = await pool.query(
    `SELECT COUNT(DISTINCT account_id)::int AS accounts, COUNT(DISTINCT session_ref)::int AS refs
       FROM session_events WHERE schema_version IS NOT NULL AND connector_id = $1`,
    [migrant.connectorId],
  );
  if (moved.rows[0].accounts !== 2 || moved.rows[0].refs !== 1) {
    throw new Error(
      `the migrant fixture did not move: ${moved.rows[0].accounts} account(s), ${moved.rows[0].refs} pseudonym(s)`);
  }

  // ── THE DEEP CHAIN: a Connector two hops below its Account ───────────────
  const deepProduct = `tel-d-${tag()}`;
  // A parentless SERVICE Account — the shape §5.2 rule 6 admits as a
  // Connector's parent, and the one that can later gain a parent of its own
  // (a human cannot: the trigger refuses to give one a parent).
  const middle = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, purpose, own_expression)
     VALUES ('service', $1, 'telemetry projection suite service account', 'active', $2, $3::jsonb) RETURNING id`,
    [`tel-middle-${tag()}`, 'telemetry projection suite service account',
      JSON.stringify({ scopes: 'parent', objects: 'parent' })],
  );
  const middleId = String(middle.rows[0].id);
  // Written while the middle is still parentless, which is when the
  // chain-shape trigger looks at this row — and the last time it ever does.
  const deep = await makeReporter(middleId, deepProduct);
  const deepHead = await makeHuman('user');
  await pool.query(
    'UPDATE principals SET parent_principal_id = $1 WHERE id = $2', [deepHead, middleId]);
  // The middle is now a DELEGATED link, and §5.1 liveness requires every
  // delegated link to hold a live credential of its own.
  await principalService.issueCredential(
    { principalId: middleId, scopes: ['telemetry:write'], transport: 'any' }, SYSTEM_ACTOR);
  await pushEvents(deep.caller, deepProduct, `sess-d-${tag()}`, [0, 1], 'deep chain');
  const deepFrame = await call(deep.caller, 'POST', '/telemetry/frames', { kind: 'heartbeat' });
  if (deepFrame.status !== 200) {
    throw new Error(`the deep-chain frame fixture refused: ${deepFrame.status} ${deepFrame.raw}`);
  }
  DEEP = {
    product: deepProduct,
    connectorId: deep.connectorId,
    middleId,
    headId: deepHead,
    reader: await sessionCallerFor('deep chain head reader', deepHead),
  };
});

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

// ───────────────────────── helpers over the surfaces ─────────────────────────

/**
 * `query` exists for the ROOT reads only, and for one reason worth stating.
 *
 * The list carries a row cap (50 by default, 200 maximum). An assertion that a
 * root list contains EXACTLY ONE row for some identity is an assertion about
 * the cap as much as about the projection, and the mutation drill runs this
 * suite fourteen times against ONE disposable database — by the last run the
 * estate holds far more than fifty sessions, and a row cut by the cap would
 * redden a control for a reason that has nothing to do with the mutation. So
 * the root reads that count exact rows ask for the ceiling, and the ones that
 * cannot (`toBeGreaterThanOrEqual`, the biconditional over whatever root
 * lists) stay as they are.
 */
/**
 * Card 89796bca (E1432): a list read defaults to the caller's OWN Account
 * (`whose` mine), root included. Every root list read in this suite is about
 * the estate-wide arm, so it asks for `whose=all`; every other caller's read
 * is unchanged (for them mine and all are the same set).
 */
function rootWide(who: Caller, query: string): string {
  if (who !== ROOT) return query;
  return query ? `${query}&whose=all` : '?whose=all';
}

async function sessionsOf(who: Caller, query = ''): Promise<any[]> {
  const answer = await call(who, 'GET', `/telemetry/sessions${rootWide(who, query)}`);
  expect(answer.status).toBe(200);
  return answer.json.sessions as any[];
}

async function sourcesOf(who: Caller, query = ''): Promise<any[]> {
  const answer = await call(who, 'GET', `/telemetry/presence${rootWide(who, query)}`);
  expect(answer.status).toBe(200);
  return answer.json.sources as any[];
}

/** The row ceiling, so a root read that counts exact rows is not counting the cap. */
const WIDEST = '?limit=200';

/** The point route, addressed by the TRIPLE the row itself carries. */
function pointPath(row: { sessionRef: string; connectorId: string; sourceProduct: string }): string {
  const query = new URLSearchParams({
    connectorId: row.connectorId, sourceProduct: row.sourceProduct,
  });
  return `/telemetry/sessions/${encodeURIComponent(row.sessionRef)}?${query.toString()}`;
}

async function statsOf(who: Caller): Promise<any> {
  const answer = await call(who, 'GET', '/telemetry/stats');
  expect(answer.status).toBe(200);
  return answer.json;
}

// ───────────────────── the ceiling, read back from the point ─────────────────

describe('what a caller sees is what its own Account reported', () => {
  test('NON-VACUITY: each Account sees its own sources and sessions, with real counts', async () => {
    const aSources = await sourcesOf(A.reader);
    const aSessions = await sessionsOf(A.reader);
    // Two SOURCES now: A's own reporter and the collider, both on A's product,
    // and they are separate sources because a source is (connector, product).
    expect(new Set(aSources.map((s) => s.sourceProduct))).toEqual(new Set([A.product]));
    expect(aSources).toHaveLength(2);
    // Three sessions: A's two, plus the collider's — which shares a pseudonym
    // with one of them and is nonetheless its own row.
    expect(aSessions).toHaveLength(A.sessionSeeds.length + 1);
    // The numbers are the ones that were pushed, not zeroes.
    for (const session of aSessions.filter((s) => s.connectorId === A.connectorId)) {
      expect(session.eventCount).toBe(2);
      expect(session.inputTokens).toBe(201);
      expect(session.outputTokens).toBe(41);
      expect(session.models).toEqual(['claude-opus-5']);
      expect(session.sourceProduct).toBe(A.product);
    }

    const bSources = await sourcesOf(B.reader);
    const bSessions = await sessionsOf(B.reader);
    expect(bSources.map((s) => s.sourceProduct)).toEqual([B.product]);
    expect(bSessions).toHaveLength(B.sessionSeeds.length);
  });

  test('CONTAINMENT: neither Account sees a trace of the other', async () => {
    const aSessions = await sessionsOf(A.reader);
    const bSessions = await sessionsOf(B.reader);
    const aRefs = new Set(aSessions.map((s) => s.sessionRef));
    const bRefs = new Set(bSessions.map((s) => s.sessionRef));
    for (const ref of bRefs) expect(aRefs.has(ref)).toBe(false);
    for (const ref of aRefs) expect(bRefs.has(ref)).toBe(false);

    // Concealment, not merely refusal: the other Account's product name does
    // not appear anywhere in the answer, coverage view included.
    const aStats = await statsOf(A.reader);
    expect(JSON.stringify(aStats)).not.toContain(B.product);
    expect(JSON.stringify(aStats)).not.toContain(B.connectorId);
    const bStats = await statsOf(B.reader);
    expect(JSON.stringify(bStats)).not.toContain(A.product);
    expect(JSON.stringify(bStats)).not.toContain(A.connectorId);
  });

  test('THE EXPECTED SET IS READ BACK FROM THE POINT ROUTE, for every caller', async () => {
    // The universe is the SESSIONS root can see, keyed by the whole triple —
    // a pseudonym alone is not a session (round-1 review `f4c56960`), and a
    // matrix that ranged over pseudonyms would ask a question the route no
    // longer answers.
    const everySession = await sessionsOf(ROOT);
    const identity = (row: any): string => `${row.connectorId}|${row.sourceProduct}|${row.sessionRef}`;
    // If root's list were empty the biconditional below would be vacuous.
    expect(everySession.length).toBeGreaterThanOrEqual(4);

    for (const who of [A.reader, B.reader, ROOT]) {
      const listed = new Set((await sessionsOf(who)).map(identity));
      for (const row of everySession) {
        const point = await call(who, 'GET', pointPath(row));
        const allowed = point.status === 200;
        const key = identity(row);
        expect({ caller: who.label, key, listed: listed.has(key), allowed })
          .toEqual({ caller: who.label, key, listed: listed.has(key), allowed: listed.has(key) });
        if (allowed) {
          expect(point.json.session.sessionRef).toBe(row.sessionRef);
          expect(point.json.session.connectorId).toBe(row.connectorId);
          expect(Array.isArray(point.json.events)).toBe(true);
          expect(point.json.events.length).toBeGreaterThan(0);
        }
      }
    }
  });

  test('a session is the TRIPLE: one pseudonym, two Connectors, two separate sessions', async () => {
    // THE ROUND-1 SECOND BLOCKER, as a measurement. `session_ref` is
    // HMAC(domain, product|seed) — namespaced by the product but NOT by the
    // Connector — so COLLIDER reports the same product and the same source
    // session id as A's first reporter and lands on the SAME pseudonym.
    const rows = (await sessionsOf(A.reader)).filter((s) => s.sessionRef === COLLIDING_REF);
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((r) => r.connectorId)).size).toBe(2);

    // Each point route returns ITS OWN session and only its own events. Before
    // the repair the route picked one group arbitrarily and returned both
    // groups' events under it.
    for (const row of rows) {
      const point = await call(A.reader, 'GET', pointPath(row));
      expect(point.status).toBe(200);
      expect(point.json.session.connectorId).toBe(row.connectorId);
      expect(point.json.session.eventCount).toBe(row.eventCount);
      expect(point.json.events).toHaveLength(row.eventCount);
    }

    // And the estate-wide total counts them as TWO, not one: the totals
    // count the composite grain, so the page cannot contradict itself.
    const listedForA = await sessionsOf(A.reader);
    const statsForA = await statsOf(A.reader);
    expect(statsForA.totals.sessions).toBe(listedForA.length);
  });

  test('an INCOMPLETE or MALFORMED key is refused before any row is read', async () => {
    const row = (await sessionsOf(A.reader))[0];
    for (const path of [
      `/telemetry/sessions/${row.sessionRef}`,
      `/telemetry/sessions/${row.sessionRef}?connectorId=${row.connectorId}`,
      `/telemetry/sessions/${row.sessionRef}?sourceProduct=${row.sourceProduct}`,
      `/telemetry/sessions/${row.sessionRef}?connectorId=not-a-uuid&sourceProduct=${row.sourceProduct}`,
      // Review `a4a748d5` (MINOR): a product key ingest could never have
      // stored used to reach the service, while the route's own comment
      // claimed malformed keys were refused before any row was read. The
      // grammar is now the INGEST grammar, imported rather than restated.
      `/telemetry/sessions/${row.sessionRef}?connectorId=${row.connectorId}`
        + `&sourceProduct=${encodeURIComponent('not a product!')}`,
      `/telemetry/sessions/${row.sessionRef}?connectorId=${row.connectorId}`
        + `&sourceProduct=${encodeURIComponent('x'.repeat(65))}`,
    ]) {
      const answer = await call(A.reader, 'GET', path);
      expect({ path, status: answer.status, code: answer.json?.code })
        .toEqual({ path, status: 400, code: 'INCOMPLETE_SESSION_KEY' });
    }
  });

  test('a WRONG but well-formed key answers exactly as a nonexistent one', async () => {
    // Guessing the other two members of the triple discloses nothing either:
    // a right pseudonym with the wrong Connector lands on the same 404 as a
    // pseudonym that names nothing at all.
    const row = (await sessionsOf(A.reader))[0];
    const wrongConnector = await call(A.reader, 'GET', pointPath({
      ...row, connectorId: crypto.randomUUID(),
    }));
    const wrongProduct = await call(A.reader, 'GET', pointPath({
      ...row, sourceProduct: `absent-${tag()}`,
    }));
    const absent = await call(A.reader, 'GET', pointPath({
      ...row, sessionRef: `rhp_${crypto.randomBytes(24).toString('base64url').slice(0, 27)}`,
    }));
    expect(absent.status).toBe(404);
    expect(wrongConnector.raw).toBe(absent.raw);
    expect(wrongProduct.raw).toBe(absent.raw);
  });

  test('ROOT crosses Accounts — the sentinel arm is exercised, not assumed', async () => {
    const rootSources = await sourcesOf(ROOT);
    const products = rootSources.map((s) => s.sourceProduct);
    expect(products).toEqual(expect.arrayContaining([A.product, B.product]));
    const rootStats = await statsOf(ROOT);
    expect(rootStats.scope).toBe('root');
    expect(rootStats.totals.sources).toBeGreaterThanOrEqual(3);
  });

  test('INDISTINGUISHABILITY: a foreign session and a nonexistent one answer identically', async () => {
    // The foreign row is addressed with ITS OWN complete key — the strongest
    // form of the question, because the caller is not merely guessing.
    const foreign = await call(A.reader, 'GET', pointPath((await sessionsOf(B.reader))[0]));
    const absent = await call(A.reader, 'GET', pointPath({
      sessionRef: `rhp_${crypto.randomBytes(24).toString('base64url').slice(0, 27)}`,
      connectorId: crypto.randomUUID(),
      sourceProduct: `absent-${tag()}`,
    }));
    expect(foreign.status).toBe(404);
    // Byte-for-byte. Two refusals that merely LOOK alike are how they drift.
    expect(foreign.status).toBe(absent.status);
    expect(foreign.raw).toBe(absent.raw);
  });

  test('a malformed reference is refused by SHAPE, before any query', async () => {
    const answer = await call(A.reader, 'GET', '/telemetry/sessions/not-a-pseudonym');
    expect(answer.status).toBe(400);
    expect(answer.json.code).toBe('INVALID_SESSION_REF');
  });
});

// ────────── the Account narrows a read; it never keys an identity ────────────

describe('the Account narrows a read; it never keys an identity', () => {
  const identity = (row: any): string => `${row.connectorId}|${row.sourceProduct}|${row.sessionRef}`;
  const migrantRows = (rows: any[]): any[] => rows.filter((r) => r.connectorId === MIGRANT.connectorId);

  test('a RE-PARENTED Connector is ONE row, addressable, and agrees with the totals', async () => {
    // ROUND-2 BLOCKER 2, as a measurement. Grouping the list by `account_id`
    // split this one advertised triple into an old-Account row and a
    // new-Account row. Every public identity — the row shape, the point
    // route, the react-query key, the React key, the DOM id — is the triple,
    // so root received two rows nothing could tell apart, only the newer of
    // which the point route could reach, while `stats.totals.sessions`
    // counted the triple once.
    const rootSessions = await sessionsOf(ROOT, WIDEST);
    const rootRows = migrantRows(rootSessions);
    expect(rootRows).toHaveLength(1);
    expect(rootRows[0].sessionRef).toBe(MIGRANT.sessionRef);
    expect(rootRows[0].eventCount).toBe(MIGRANT.from.events + MIGRANT.to.events);

    // No two rows in root's list share an identity — which is the defect
    // stated without reference to any count: two rows the triple cannot tell
    // apart, sharing a cache entry, a DOM id and a point lookup.
    expect(new Set(rootSessions.map(identity)).size).toBe(rootSessions.length);

    // Each Account sees its OWN half of the triple, addressable, with its own
    // counts — the narrowing doing exactly the work the group key was doing
    // wrong.
    for (const side of [MIGRANT.from, MIGRANT.to]) {
      const listed = await sessionsOf(side.reader);
      const rows = migrantRows(listed);
      expect(rows).toHaveLength(1);
      expect(rows[0].eventCount).toBe(side.events);
      const point = await call(side.reader, 'GET', pointPath(rows[0]));
      expect(point.status).toBe(200);
      expect(point.json.session.eventCount).toBe(side.events);
      expect(point.json.events).toHaveLength(side.events);
      expect((await statsOf(side.reader)).totals.sessions).toBe(listed.length);
    }

    // And root reaches the WHOLE triple through the same point route — the
    // older half is not merely listed, it is readable.
    const rootPoint = await call(ROOT, 'GET', pointPath(rootRows[0]));
    expect(rootPoint.status).toBe(200);
    expect(rootPoint.json.events).toHaveLength(MIGRANT.from.events + MIGRANT.to.events);
  });

  test('presence is ONE source per (connector, product), with the Account DERIVED', async () => {
    const rootSource = (await sourcesOf(ROOT, WIDEST)).filter((s) => s.connectorId === MIGRANT.connectorId);
    expect(rootSource).toHaveLength(1);
    // The Account reaches the caller as the NEWEST row's — an attribute of
    // the source, not a member of its key.
    expect(rootSource[0].accountId).toBe(MIGRANT.to.accountId);
    expect(rootSource[0].eventCount).toBe(MIGRANT.from.events + MIGRANT.to.events);
    expect(rootSource[0].sessionCount).toBe(1);

    for (const side of [MIGRANT.from, MIGRANT.to]) {
      const own = (await sourcesOf(side.reader)).filter((s) => s.connectorId === MIGRANT.connectorId);
      expect(own).toHaveLength(1);
      expect(own[0].accountId).toBe(side.accountId);
      expect(own[0].eventCount).toBe(side.events);
    }
  });

  test('the frame arm follows the CHAIN HEAD, not the Connector parent', async () => {
    // ROUND-2 BLOCKER 1, as a measurement, and it needs a chain deeper than
    // one hop to be measurable at all — which is why the fixture builds one.
    //
    // The fixture is only a fixture if the Connector really is two hops down,
    // so that is read from the substrate rather than assumed.
    const parent = await pool.query(
      'SELECT parent_principal_id FROM principals WHERE id = $1', [DEEP.connectorId]);
    expect(String(parent.rows[0].parent_principal_id)).toBe(DEEP.middleId);
    expect(DEEP.middleId).not.toBe(DEEP.headId);

    // Telemetry design v3 TQ4 A (E961): a legacy frame is now shown only for a
    // FRAME-ONLY picture — an ACTIVE source withholds it. So the source is first
    // seen active (no frame), and then its envelope rows are aged past the stale
    // window while the frame stays the newest observation, which is exactly the
    // state in which the frame arm's ownership decides what is shown.
    const active = (await sourcesOf(DEEP.reader)).filter((s) => s.connectorId === DEEP.connectorId);
    expect(active).toHaveLength(1);
    expect([active[0].state, active[0].connectorFrame]).toEqual(['active', null]);
    await pool.query(
      "UPDATE session_events SET observed_at = observed_at - interval '20 minutes' WHERE connector_id = $1",
      [DEEP.connectorId]);

    const rows = (await sourcesOf(DEEP.reader)).filter((s) => s.connectorId === DEEP.connectorId);
    expect(rows).toHaveLength(1);
    expect(rows[0].state).toBe('stale');
    // Write attribution took the chain HEAD, so this Account owns the rows.
    expect(rows[0].accountId).toBe(DEEP.headId);
    // And it owns the reporter's frame. Under the one-hop test this is null,
    // because `parent_principal_id` names the MIDDLE — a live reporter's frame
    // withheld from the Account its own events are attributed to.
    expect(rows[0].connectorFrame).not.toBeNull();
    expect(rows[0].connectorFrame.kind).toBe('heartbeat');

    // The other direction stays closed: an Account that owns none of this
    // reporter's rows sees no source for it, and so no frame either.
    expect((await sourcesOf(A.reader)).filter((s) => s.connectorId === DEEP.connectorId)).toHaveLength(0);
  });
});

// ─────────────────────── the projection is Tier-0 metadata ───────────────────

describe('nothing but Tier-0 metadata leaves these routes', () => {
  test('no session reference is a source identifier — it is a pseudonym', async () => {
    const sessions = await sessionsOf(A.reader);
    for (const session of sessions) {
      expect(session.sessionRef).toMatch(/^rhp_[A-Za-z0-9_-]{27}$/);
      // The seed the reporter actually sent never appears in the answer.
      for (const seed of A.sessionSeeds) expect(session.sessionRef).not.toContain(seed);
    }
    const body = JSON.stringify(sessions);
    for (const seed of A.sessionSeeds) expect(body).not.toContain(seed);
  });

  test('the timeline carries no content field of any kind', async () => {
    const point = await call(A.reader, 'GET', pointPath((await sessionsOf(A.reader))[0]));
    expect(point.status).toBe(200);
    const body = JSON.stringify(point.json);
    for (const forbidden of ['prompt', 'response', 'tool_input', 'tool_output', 'promptRef', 'responseRef']) {
      expect(body).not.toContain(forbidden);
    }
  });

  test('cost carries its BASIS, and the amount survives as a string', async () => {
    const stats = await statsOf(A.reader);
    expect(stats.cost.length).toBeGreaterThan(0);
    for (const row of stats.cost) {
      expect(['provider', 'estimated']).toContain(row.basis);
      expect(typeof row.amount).toBe('string');
      expect(row.currency).toBe('USD');
    }
    // Every fixture event carries the same 0.25, so the total is the event
    // total times that — read back from the projection rather than restated as
    // a literal, which would have to be edited every time the fixture grows.
    expect(Number(stats.cost[0].amount)).toBeCloseTo(0.25 * stats.totals.events, 6);
    expect(stats.cost[0].events).toBe(stats.totals.events);
  });
});

// ──────────────────────── idempotency under replay ───────────────────────────

describe('a replayed batch moves nothing', () => {
  test('every surface is byte-identical after the whole batch is sent again', async () => {
    /** `windowStart` is a function of the wall clock and is expected to move. */
    const normalize = (value: any): string => {
      const clone = JSON.parse(JSON.stringify(value));
      delete clone.windowStart;
      return JSON.stringify(clone);
    };

    const beforeSources = normalize(await sourcesOf(A.reader));
    const beforeSessions = normalize(await sessionsOf(A.reader));
    const beforeStats = normalize(await statsOf(A.reader));
    const beforeRoot = normalize(await statsOf(ROOT));

    // The SAME records, through the SAME production route. Every one is
    // accepted and reported as a DUPLICATE: the route does not refuse a
    // replay, it recognizes it - which is the property the projection's
    // idempotency actually rests on.
    const replay = await replayBatch(A);
    expect(replay.status).toBe(200);
    expect(replay.json.refused).toBe(0);
    expect(replay.json.accepted).toBe(0);
    expect(replay.json.duplicates).toBe(A.sessionSeeds.length * 2);

    expect(normalize(await sourcesOf(A.reader))).toBe(beforeSources);
    expect(normalize(await sessionsOf(A.reader))).toBe(beforeSessions);
    expect(normalize(await statsOf(A.reader))).toBe(beforeStats);
    // And the estate-wide view too, so a replay cannot move a total that no
    // single Account's view would have shown.
    expect(normalize(await statsOf(ROOT))).toBe(beforeRoot);
  });

  test('the replay wrote NO rows — measured at the table, not inferred from the answer', async () => {
    const countOf = async (): Promise<number> => {
      const result = await pool.query(
        `SELECT COUNT(*)::int AS n FROM session_events
          WHERE schema_version IS NOT NULL AND account_id = $1`,
        [A.accountId],
      );
      return result.rows[0].n as number;
    };
    const before = await countOf();
    // A's own reporter wrote two per seed; the collider wrote three more, all
    // under the same Account.
    expect(before).toBe(A.sessionSeeds.length * 2 + 3);
    await replayBatch(A);
    expect(await countOf()).toBe(before);
  });
});

// ───────────── short sessions, the reporter filter and paging ────────────────

/**
 * Card `0ac41d40` (owner ruling E89 (b), "Tidy the page") — THE LIST HIDES
 * SHORT SESSIONS SERVER-SIDE, BEFORE THE ROW LIMIT, AND COUNTS WHAT IT HID.
 *
 * A session is SHORT when ALL of these hold over its in-window events: at most
 * three events, last seen less than two minutes after it started, no model
 * (no `model_call` event and no event naming a model) and no tokens (input
 * and output both zero). The MCP-derived bootstrap/heartbeat/completed triple
 * is the shape this exists for: the task bridge produced ~59 of them an hour,
 * so a fifty-row page held under an hour and the reporter sessions fell off.
 *
 * THE FIXTURES, under one fresh Account X with two reporters (R1 declares
 * `mcp` and P2, R2 declares P2), each built in the shape it claims and
 * ingested through the PRODUCTION batch route. The receiver clock overwrites
 * `observed_at`, so exact durations cannot come from the route: each envelope
 * carries the intended instant as its SOURCE clock (`occurred_at`), and one
 * UPDATE copies it into `observed_at` for these reporters' rows only — then
 * the substrate is READ BACK per session (count, first, last, model, tokens)
 * before anything is asserted, so a fixture that is not what it claims fails
 * as a fixture.
 *
 *   F1  MCP, 3 events over 90 s, no model, no tokens        HIDDEN
 *   F2  3 events over 90 s, ONE model_call, no usage        shown  (model check)
 *   F3  3 events over 90 s, tokens, no model at all         shown  (tokens check)
 *   F4  FOUR events over 90 s, no model, no tokens          shown  (event-count check)
 *   F5  MCP, 3 events over EXACTLY 120 s                    shown  (the duration boundary)
 *   F6  six model_calls over 30 minutes                     shown
 *   F7  MCP, 3 events over 60 s, newer than every shown row HIDDEN
 *   F8  2 events over 10 s, newest but one                  HIDDEN
 *   F9  1 event, the newest of all                          HIDDEN
 *
 * F3 and F4 end at the same instant on the same reporter and product, so the
 * order between them is decided by the tiebreak alone; and the four hidden
 * rows include the NEWEST three, so a filter applied after `LIMIT 2` would
 * return nothing at all. That is the before-the-LIMIT proof, with a fixture
 * larger than the limit.
 *
 * THE EXPECTED ORDER is not read from the projection: it is the documented
 * order (last seen DESC, then Connector, product and session reference
 * ascending, byte-wise) applied to identities and instants read back from the
 * stored rows. Every assertion is scoped to the fresh Account or to a fresh
 * Connector, because the mutation drill reruns this suite many times against
 * ONE database and a root-wide exact count would measure the drill.
 */
describe('short sessions are hidden before the LIMIT and counted; the filter and paging are exact', () => {
  type Shape = 'mcp' | 'model' | 'tokens' | 'plain' | 'long';
  interface Fixture {
    name: string;
    reporter: 'R1' | 'R2';
    product: 'mcp' | 'P2';
    shape: Shape;
    /** Offsets of each event from the fixture base, in milliseconds. */
    offsets: number[];
    short: boolean;
    seed: string;
    /** Read back from the stored rows. */
    sessionRef: string;
    connectorId: string;
    sourceProduct: string;
    lastSeenMs: number;
  }

  const MINUTE = 60_000;
  const plan: Array<Pick<Fixture, 'name' | 'reporter' | 'product' | 'shape' | 'offsets' | 'short'>> = [
    { name: 'F1', reporter: 'R1', product: 'mcp', shape: 'mcp', offsets: [50 * MINUTE, 50 * MINUTE + 30_000, 50 * MINUTE + 90_000], short: true },
    { name: 'F2', reporter: 'R1', product: 'P2', shape: 'model', offsets: [60 * MINUTE, 60 * MINUTE + 30_000, 60 * MINUTE + 90_000], short: false },
    { name: 'F3', reporter: 'R2', product: 'P2', shape: 'tokens', offsets: [70 * MINUTE, 70 * MINUTE + 30_000, 70 * MINUTE + 90_000], short: false },
    { name: 'F4', reporter: 'R2', product: 'P2', shape: 'plain', offsets: [70 * MINUTE, 70 * MINUTE + 20_000, 70 * MINUTE + 40_000, 70 * MINUTE + 90_000], short: false },
    { name: 'F5', reporter: 'R1', product: 'mcp', shape: 'mcp', offsets: [40 * MINUTE, 40 * MINUTE + 60_000, 40 * MINUTE + 120_000], short: false },
    { name: 'F6', reporter: 'R2', product: 'P2', shape: 'long', offsets: [0, 6, 12, 18, 24, 30].map((m) => m * MINUTE), short: false },
    { name: 'F7', reporter: 'R1', product: 'mcp', shape: 'mcp', offsets: [80 * MINUTE, 80 * MINUTE + 30_000, 80 * MINUTE + 60_000], short: true },
    { name: 'F8', reporter: 'R1', product: 'P2', shape: 'plain', offsets: [85 * MINUTE, 85 * MINUTE + 10_000], short: true },
    { name: 'F9', reporter: 'R2', product: 'P2', shape: 'plain', offsets: [90 * MINUTE], short: true },
  ];

  let X: { accountId: string; reader: Caller };
  let Y: { accountId: string; reader: Caller; connectorId: string; product: string };
  let R1: { caller: Caller; connectorId: string };
  let R2: { caller: Caller; connectorId: string };
  let P2: string;
  let fixtures: Fixture[];

  const key = (row: { connectorId: string; sourceProduct: string; sessionRef: string }): string =>
    `${row.connectorId}|${row.sourceProduct}|${row.sessionRef}`;
  const named = (...names: string[]): Fixture[] => names.map((name) => fixtures.find((f) => f.name === name)!);
  /** The documented order: last seen DESC, then the identity ascending, byte-wise. */
  const inListOrder = (rows: Fixture[]): string[] => [...rows]
    .sort((a, b) => (b.lastSeenMs - a.lastSeenMs)
      || (a.connectorId < b.connectorId ? -1 : a.connectorId > b.connectorId ? 1 : 0)
      || (a.sourceProduct < b.sourceProduct ? -1 : a.sourceProduct > b.sourceProduct ? 1 : 0)
      || (a.sessionRef < b.sessionRef ? -1 : a.sessionRef > b.sessionRef ? 1 : 0))
    .map(key);
  const where = (predicate: (f: Fixture) => boolean): Fixture[] => fixtures.filter(predicate);

  async function listOf(who: Caller, query = ''): Promise<any> {
    const answer = await call(who, 'GET', `/telemetry/sessions${rootWide(who, query)}`);
    expect({ query, status: answer.status }).toEqual({ query, status: 200 });
    return answer.json;
  }

  /** One fixture's events, each carrying its intended instant as the SOURCE clock. */
  function linesFor(f: Pick<Fixture, 'name' | 'shape' | 'offsets' | 'seed'>, product: string, base: number): string[] {
    return f.offsets.map((offset, index) => {
      const at = new Date(base + offset);
      const last = index === f.offsets.length - 1;
      const phase = index === 0 ? 'started' : last ? 'completed' : 'running';
      if (f.shape === 'mcp') {
        // The PRODUCTION builder: kind `session`, product `mcp`, adapter
        // `relayhall-mcp`, no model block and no usage block.
        return JSON.stringify(mcpSessionEnvelope(f.seed, `${f.seed}-ref`, phase, at));
      }
      const common = {
        schema_version: 'rh.ai.telemetry/1.0',
        event_id: `short-${f.seed}-${index}`,
        occurred_at: at.toISOString(),
        source: { product, adapter: 'suite-adapter', adapter_version: '1.0.0', mechanism: 'push', support_level: 'tested' },
        correlation: { session_id: f.seed },
      };
      if (f.shape === 'long') {
        return JSON.stringify({
          ...common, kind: 'model_call', phase: last ? 'completed' : 'running',
          model: { provider: 'anthropic', resolved: 'claude-opus-5', operation: 'chat' },
          usage: { input_tokens: 10, output_tokens: 2, requests: 1 },
        });
      }
      if (f.shape === 'model' && index === 1) {
        // A model and NOTHING ELSE: no usage block, so its tokens are zero and
        // only the model check can keep the session listed.
        return JSON.stringify({
          ...common, kind: 'model_call', phase: 'running',
          model: { provider: 'anthropic', resolved: 'claude-opus-5', operation: 'chat' },
        });
      }
      if (f.shape === 'tokens' && index === 1) {
        // Tokens and NOTHING ELSE: no model block and not a model_call, so
        // only the tokens check can keep the session listed.
        return JSON.stringify({
          ...common, kind: 'turn', phase: 'running',
          usage: { input_tokens: 40, output_tokens: 8 },
        });
      }
      return JSON.stringify({ ...common, kind: 'session', phase });
    });
  }

  beforeAll(async () => {
    const xAccount = await makeHuman('user');
    X = { accountId: xAccount, reader: await sessionCallerFor('short-session Account X reader', xAccount) };
    P2 = `tel-s-${tag()}`;
    R1 = await makeReporter(X.accountId, 'mcp', [P2]);
    R2 = await makeReporter(X.accountId, P2);

    const yAccount = await makeHuman('user');
    const yProduct = `tel-y-${tag()}`;
    const yReporter = await makeReporter(yAccount, yProduct);
    Y = {
      accountId: yAccount,
      reader: await sessionCallerFor('short-session Account Y reader', yAccount),
      connectorId: yReporter.connectorId,
      product: yProduct,
    };

    // Three hours back, so every instant is inside the default window and in
    // the past; whole minutes, so the instants are exact to the millisecond.
    const base = Math.floor((Date.now() - 3 * 60 * MINUTE) / MINUTE) * MINUTE;
    const seeded = plan.map((p) => ({ ...p, seed: `short-${p.name.toLowerCase()}-${tag()}` }));
    const productOf = (p: { product: 'mcp' | 'P2' }): string => (p.product === 'mcp' ? 'mcp' : P2);
    for (const [label, reporter] of [['R1', R1], ['R2', R2]] as const) {
      await pushLines(reporter.caller,
        seeded.filter((p) => p.reporter === label).flatMap((p) => linesFor(p, productOf(p), base)),
        `short-session reporter ${label}`);
    }
    await pushLines(yReporter.caller, linesFor(
      { name: 'FY', shape: 'long', offsets: [0, 5 * MINUTE], seed: `short-fy-${tag()}` }, yProduct, base),
    'short-session reporter Y');

    // The receiver clock, set to the source clock — for THESE reporters' rows only.
    const reporters = [R1.connectorId, R2.connectorId, yReporter.connectorId];
    await pool.query(
      `UPDATE session_events SET observed_at = source_occurred_at
        WHERE schema_version IS NOT NULL AND connector_id = ANY($1::uuid[])`,
      [reporters],
    );

    // READ BACK: identity, count, first, last, model and tokens per fixture,
    // from the stored rows. The first event of every fixture carries an
    // event id the fixture chose, which is how a stored session is tied back
    // to the plan without trusting the projection under test.
    fixtures = [];
    for (const p of seeded) {
      const firstEventId = p.shape === 'mcp' ? `mcp.start.${p.seed}-ref` : `short-${p.seed}-0`;
      const reporter = p.reporter === 'R1' ? R1 : R2;
      const identity = await pool.query(
        `SELECT session_ref, source_product FROM session_events
          WHERE schema_version IS NOT NULL AND connector_id = $1 AND source_event_id = $2`,
        [reporter.connectorId, firstEventId],
      );
      if (identity.rows.length !== 1) throw new Error(`${p.name}: no stored first event`);
      const sessionRef = String(identity.rows[0].session_ref);
      const sourceProduct = String(identity.rows[0].source_product);
      const stored = await pool.query(
        `SELECT COUNT(*)::int AS events,
                (EXTRACT(EPOCH FROM MIN(observed_at)) * 1000)::bigint AS first_ms,
                (EXTRACT(EPOCH FROM MAX(observed_at)) * 1000)::bigint AS last_ms,
                BOOL_OR(event_kind = 'model_call' OR payload->'model'->>'resolved' IS NOT NULL) AS model,
                COALESCE(SUM((payload->'usage'->>'input_tokens')::numeric), 0)::int AS input_tokens,
                COALESCE(SUM((payload->'usage'->>'output_tokens')::numeric), 0)::int AS output_tokens
           FROM session_events
          WHERE schema_version IS NOT NULL AND connector_id = $1 AND source_product = $2 AND session_ref = $3`,
        [reporter.connectorId, sourceProduct, sessionRef],
      );
      const row = stored.rows[0];
      const expected = {
        name: p.name,
        product: productOf(p),
        events: p.offsets.length,
        first: base + p.offsets[0],
        last: base + p.offsets[p.offsets.length - 1],
        model: p.shape === 'model' || p.shape === 'long',
        tokens: p.shape === 'tokens' || p.shape === 'long',
      };
      const actual = {
        name: p.name,
        product: sourceProduct,
        events: row.events,
        first: Number(row.first_ms),
        last: Number(row.last_ms),
        model: row.model === true,
        tokens: Number(row.input_tokens) > 0 && Number(row.output_tokens) > 0,
      };
      if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        throw new Error(`fixture ${p.name} is not what it claims: ${JSON.stringify({ expected, actual })}`);
      }
      fixtures.push({
        ...p, sessionRef, connectorId: reporter.connectorId, sourceProduct, lastSeenMs: expected.last,
      });
    }
  });

  test('HIDDEN BY DEFAULT: exactly the short sessions are withheld, and hiddenCount is exact', async () => {
    const list = await listOf(X.reader);
    expect({
      rows: (list.sessions as any[]).map(key),
      hiddenCount: list.hiddenCount,
      shortCount: list.shortCount,
      total: list.total,
      nextOffset: list.nextOffset,
    }).toEqual({
      rows: inListOrder(where((f) => !f.short)),
      hiddenCount: 4,
      shortCount: 4,
      total: 5,
      nextOffset: null,
    });
    // The definition travels with the answer, so the page states it from the
    // server's values instead of from a second copy.
    expect(list.shortSession).toEqual({ maxEvents: 3, minDurationMs: 120_000 });
  });

  test('BOUNDARIES: a model, tokens, a fourth event or exactly two minutes each keep a session listed', async () => {
    const listed = new Set(((await listOf(X.reader)).sessions as any[]).map(key));
    for (const fixture of named('F2', 'F3', 'F4', 'F5', 'F6')) {
      expect({ fixture: fixture.name, listed: listed.has(key(fixture)) })
        .toEqual({ fixture: fixture.name, listed: true });
    }
    for (const fixture of named('F1', 'F7', 'F8', 'F9')) {
      expect({ fixture: fixture.name, listed: listed.has(key(fixture)) })
        .toEqual({ fixture: fixture.name, listed: false });
    }
  });

  test('BEFORE THE LIMIT: a page smaller than the hidden rows still returns the newest SHOWN rows', async () => {
    // The three newest sessions are hidden ones. A filter applied after
    // `LIMIT 2` would leave this page empty.
    const page = await listOf(X.reader, '?limit=2');
    expect({
      rows: (page.sessions as any[]).map(key),
      hiddenCount: page.hiddenCount,
      total: page.total,
      nextOffset: page.nextOffset,
    }).toEqual({
      rows: inListOrder(where((f) => !f.short)).slice(0, 2),
      hiddenCount: 4,
      total: 5,
      nextOffset: 2,
    });
  });

  test('includeShort=true lists every session, in the same order, and hides nothing', async () => {
    const list = await listOf(X.reader, '?includeShort=true');
    expect({
      rows: (list.sessions as any[]).map(key),
      hiddenCount: list.hiddenCount,
      shortCount: list.shortCount,
      total: list.total,
      includeShort: list.includeShort,
    }).toEqual({
      rows: inListOrder(fixtures),
      hiddenCount: 0,
      shortCount: 4,
      total: 9,
      includeShort: true,
    });
    // Only the exact word turns it on.
    const notQuite = await listOf(X.reader, '?includeShort=yes');
    expect({ hiddenCount: notQuite.hiddenCount, includeShort: notQuite.includeShort })
      .toEqual({ hiddenCount: 4, includeShort: false });
  });

  test('the REPORTER and PRODUCT filter narrow the rows and the counts exactly', async () => {
    const cases: Array<{ query: string; rows: Fixture[]; hidden: number }> = [
      { query: `connectorId=${R1.connectorId}`, rows: where((f) => f.reporter === 'R1' && !f.short), hidden: 3 },
      { query: `connectorId=${R2.connectorId}`, rows: where((f) => f.reporter === 'R2' && !f.short), hidden: 1 },
      { query: 'sourceProduct=mcp', rows: where((f) => f.product === 'mcp' && !f.short), hidden: 2 },
      { query: `sourceProduct=${P2}`, rows: where((f) => f.product === 'P2' && !f.short), hidden: 2 },
      { query: `connectorId=${R1.connectorId}&sourceProduct=${P2}`, rows: named('F2'), hidden: 1 },
      { query: `connectorId=${R2.connectorId}&sourceProduct=mcp`, rows: [], hidden: 0 },
      {
        query: `connectorId=${R1.connectorId}&includeShort=true`,
        rows: where((f) => f.reporter === 'R1'),
        hidden: 0,
      },
    ];
    for (const { query, rows, hidden } of cases) {
      const list = await listOf(X.reader, `?${query}`);
      expect({ query, rows: (list.sessions as any[]).map(key), hiddenCount: list.hiddenCount, total: list.total })
        .toEqual({ query, rows: inListOrder(rows), hiddenCount: hidden, total: rows.length });
    }
  });

  test('PAGING: limit and offset walk the list with no duplicate, no gap and a final null', async () => {
    const whole = inListOrder(where((f) => !f.short));
    const walked: string[] = [];
    const offsets: Array<number | null> = [];
    let offset: number | null = 0;
    while (offset !== null) {
      const page = await listOf(X.reader, `?limit=2&offset=${offset}`);
      expect({ offset, hiddenCount: page.hiddenCount, shortCount: page.shortCount, total: page.total, echoed: page.offset })
        .toEqual(
          offset === 0
            ? { offset: 0, hiddenCount: 4, shortCount: 4, total: 5, echoed: 0 }
            : { offset, hiddenCount: null, shortCount: null, total: null, echoed: offset },
        );
      walked.push(...(page.sessions as any[]).map(key));
      offset = page.nextOffset;
      offsets.push(offset);
      if (walked.length > 10) break;
    }
    expect({ walked, offsets }).toEqual({ walked, offsets: [2, 4, null] });
    expect(walked).toEqual(whole);
    // The filter and the toggle compose with the offset.
    const mixed = await listOf(X.reader, '?includeShort=true&limit=4&offset=4');
    expect((mixed.sessions as any[]).map(key)).toEqual(inListOrder(fixtures).slice(4, 8));
    expect(mixed.nextOffset).toBe(8);
    // A malformed offset is the first page, never an error or a wider read.
    const malformed = await listOf(X.reader, '?limit=2&offset=-3');
    expect((malformed.sessions as any[]).map(key)).toEqual(whole.slice(0, 2));
  });

  test('a HIDDEN session is still readable by its deep link', async () => {
    const [hidden] = named('F1');
    const point = await call(X.reader, 'GET', pointPath(hidden));
    expect(point.status).toBe(200);
    expect({ ref: point.json.session.sessionRef, events: point.json.events.length })
      .toEqual({ ref: hidden.sessionRef, events: 3 });
  });

  test('CONCEALMENT is unchanged: a filter naming another Account\'s Connector answers like one naming nothing', async () => {
    // Y sees its own session and nothing of X's.
    const yList = await listOf(Y.reader);
    expect((yList.sessions as any[]).map((row) => row.connectorId)).toEqual([Y.connectorId]);
    expect(yList.hiddenCount).toBe(0);

    const normalize = (body: any): string => {
      const clone = JSON.parse(JSON.stringify(body));
      delete clone.windowStart;
      return JSON.stringify(clone);
    };
    for (const query of [`connectorId=${R1.connectorId}`, `connectorId=${R1.connectorId}&includeShort=true`]) {
      const foreign = await listOf(Y.reader, `?${query}`);
      const nothing = await listOf(Y.reader, `?${query.replace(R1.connectorId, crypto.randomUUID())}`);
      expect(foreign.sessions).toEqual([]);
      expect(foreign.hiddenCount).toBe(0);
      expect(normalize(foreign)).toBe(normalize(nothing));
    }
    // And X, filtering by Y's reporter, sees nothing of it either.
    const reverse = await listOf(X.reader, `?connectorId=${Y.connectorId}&includeShort=true`);
    expect({ rows: reverse.sessions, total: reverse.total, shortCount: reverse.shortCount })
      .toEqual({ rows: [], total: 0, shortCount: 0 });
    // The deep link to a hidden session of X is a 404 for Y, like any other.
    const [hidden] = named('F1');
    expect((await call(Y.reader, 'GET', pointPath(hidden))).status).toBe(404);
  });

  test('ROOT sees the fresh reporter\'s rows under the same rule', async () => {
    // Root is estate-wide, so its exact assertions are narrowed to a
    // Connector this run created.
    const shown = await listOf(ROOT, `?connectorId=${R1.connectorId}`);
    expect({ rows: (shown.sessions as any[]).map(key), hiddenCount: shown.hiddenCount })
      .toEqual({ rows: inListOrder(where((f) => f.reporter === 'R1' && !f.short)), hiddenCount: 3 });
    const every = await listOf(ROOT, `?connectorId=${R1.connectorId}&includeShort=true`);
    expect((every.sessions as any[]).map(key)).toEqual(inListOrder(where((f) => f.reporter === 'R1')));
  });

  test('a malformed filter is refused before any row is read', async () => {
    for (const query of [
      'connectorId=not-a-uuid',
      `sourceProduct=${encodeURIComponent('not a product!')}`,
      `sourceProduct=${'x'.repeat(65)}`,
    ]) {
      const answer = await call(X.reader, 'GET', `/telemetry/sessions?${query}`);
      expect({ query, status: answer.status, code: answer.json?.code })
        .toEqual({ query, status: 400, code: 'INVALID_SESSION_FILTER' });
    }
  });

  test('STATS count every session and say how many of them are short', async () => {
    const stats = await statsOf(X.reader);
    const every = await listOf(X.reader, '?includeShort=true');
    const shortEvents = where((f) => f.short).reduce((sum, f) => sum + f.offsets.length, 0);
    expect({
      sessions: stats.totals.sessions,
      events: stats.totals.events,
      shortSessions: stats.totals.shortSessions,
      shortSessionEvents: stats.totals.shortSessionEvents,
    }).toEqual({
      sessions: every.total,
      events: fixtures.reduce((sum, f) => sum + f.offsets.length, 0),
      shortSessions: every.shortCount,
      shortSessionEvents: shortEvents,
    });
    expect({ sessions: every.total, short: every.shortCount, shortEvents }).toEqual({ sessions: 9, short: 4, shortEvents: 9 });
  });
});

// ───── slice S-D2 (card 0edd72e4): effort, All tokens, and the four planes ─────

/**
 * Design E888 section 3.3 (slice S-D2) and owner rule E537: the reads carry
 * the stated reasoning effort and the derived All tokens figure, and the MCP
 * tools and the CLI verbs return the SAME rows and the SAME refusals as REST
 * to the same credential, because they ride the same routes. Measured here,
 * against the stored rows, for an Account's own bearer, one of its
 * Connectors with services:read, a stranger Account's Connector with
 * services:read (it may see nothing) and the reporter itself (telemetry:write
 * only: refused). The dashboard is the login session (`E.reader`), which reads
 * REST with its cookie.
 */
describe('S-D2 / S-D3: efforts, effortMix and allTokens by translation and provider, with REST/MCP/CLI parity', () => {
  interface Bearer extends Caller { token: string }
  let E: { accountId: string; reader: Caller; reporter: Caller; connectorId: string; product: string };
  let ACCOUNT_BEARER: Bearer;
  let CONNECTOR_READER: Bearer;
  let STRANGER_READER: Bearer;
  let REPORTER_ONLY: Bearer;
  const seeds = {
    anthropic: `sd2-a-${tag()}`,
    genaiAnthropic: `sd3-ga-${tag()}`,
    openinferenceAnthropic: `sd3-oa-${tag()}`,
    genaiOther: `sd3-gx-${tag()}`,
    openai: `sd2-o-${tag()}`,
    other: `sd2-x-${tag()}`,
  };

  async function bearer(label: string, principalId: string, scopes: string[]): Promise<Bearer> {
    const issued = await principalService.issueCredential({ principalId, scopes, transport: 'any' }, SYSTEM_ACTOR);
    return { label, principalId, token: issued.fullKey, headers: { Authorization: `Bearer ${issued.fullKey}` } };
  }

  /** An rh_ credential that resolves to the Account itself (issued on a carrier, then moved, as connectorHoldsLive does). */
  async function accountBearer(accountId: string): Promise<Bearer> {
    const carrier = await pool.query(
      `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
       VALUES ('service', $1, $1, 'active', $2, 'carrier', $3::jsonb) RETURNING id`,
      [`tel-carrier-${tag()}`, accountId, JSON.stringify({ scopes: 'parent', objects: 'parent' })]);
    const carrierId = String(carrier.rows[0].id);
    const minted = await bearer('account bearer', carrierId, ['services:read']);
    await pool.query('UPDATE principal_credentials SET principal_id = $2 WHERE principal_id = $1', [carrierId, accountId]);
    principalService.invalidatePrincipals([carrierId, accountId]);
    return { ...minted, principalId: accountId };
  }

  function line(seed: string, index: number, body: Record<string, unknown>, effort?: string, adapter?: string): string {
    const model = body.model as Record<string, unknown> | undefined;
    return JSON.stringify({
      schema_version: effort ? 'rh.ai.telemetry/1.1' : 'rh.ai.telemetry/1.0',
      event_id: `sd2-${seed}-${index}`,
      occurred_at: new Date(Date.now() - (index + 1) * 1000).toISOString(),
      source: { product: E.product, adapter: adapter ?? `${E.product}-adapter`, adapter_version: '1.2.3', mechanism: 'push', support_level: 'tested' },
      correlation: { session_id: seed },
      outcome: { status: 'ok' },
      ...body,
      ...(model ? { model: { ...model, ...(effort ? { reasoning_effort: effort } : {}) } } : {}),
    });
  }

  beforeAll(async () => {
    const accountId = await makeHuman('user');
    const product = `tel-sd2-${tag()}`;
    const reporter = await makeReporter(accountId, product);
    E = { accountId, reader: await sessionCallerFor('S-D2 reader', accountId), reporter: reporter.caller, connectorId: reporter.connectorId, product };
    await pushLines(E.reporter, [
      // Claude Code + connector-ring anthropic: cache traffic is IN ADDITION to input (120 + 80 = 200).
      line(seeds.anthropic, 0, { kind: 'usage', phase: 'completed', model: { provider: 'anthropic', resolved: 'claude-opus-5' },
        usage: { input_tokens: 60, output_tokens: 10, cached_read_tokens: 30, cached_write_tokens: 20, requests: 1 } }, 'high', 'otlp.claude-code'),
      line(seeds.anthropic, 1, { kind: 'usage', phase: 'completed', model: { provider: 'anthropic', resolved: 'claude-opus-5' },
        usage: { input_tokens: 40, output_tokens: 10, cached_read_tokens: 20, cached_write_tokens: 10, requests: 1 } }, 'high', 'relayhall-connector-ring'),
      line(seeds.anthropic, 2, { kind: 'session', phase: 'started' }, undefined, 'otlp.claude-code'),
      // S-D3 (Q-D = A): otlp.genai with provider anthropic counts input + output = 85 (cache inside input), unknown = 0.
      line(seeds.genaiAnthropic, 0, { kind: 'model_call', phase: 'completed', model: { provider: 'anthropic', resolved: 'claude-sonnet-5' },
        usage: { input_tokens: 70, output_tokens: 15, cached_read_tokens: 45, cached_write_tokens: 25, requests: 1 } }, 'medium', 'otlp.genai'),
      // S-D3 (Q-D = A): otlp.openinference with provider anthropic counts input + output = 35, unknown = 0.
      line(seeds.openinferenceAnthropic, 0, { kind: 'model_call', phase: 'completed', model: { provider: 'anthropic', resolved: 'claude-haiku-5' },
        usage: { input_tokens: 30, output_tokens: 5, cached_read_tokens: 20, cached_write_tokens: 10, requests: 1 } }, undefined, 'otlp.openinference'),
      // S-D3 (Q-D = A): otlp.genai with non-anthropic/non-openai provider counts input + output = 25, unknown = 0.
      line(seeds.genaiOther, 0, { kind: 'model_call', phase: 'completed', model: { provider: 'vertexai', resolved: 'gemini-3' },
        usage: { input_tokens: 20, output_tokens: 5, cached_read_tokens: 10, requests: 1 } }, undefined, 'otlp.genai'),
      // openai: cached input is INSIDE input, so All tokens = 100 + 10 = 110.
      line(seeds.openai, 0, { kind: 'usage', phase: 'completed', model: { provider: 'openai', resolved: 'gpt-6' },
        usage: { input_tokens: 100, output_tokens: 10, cached_read_tokens: 40, requests: 1 } }, 'low', 'relayhall-connector-ring'),
      // non-GenAI / non-OpenInference unknown provider: input + output = 10, all of unknown convention; no effort stated.
      line(seeds.other, 0, { kind: 'usage', phase: 'completed', model: { provider: 'acme', resolved: 'acme-1' },
        usage: { input_tokens: 5, output_tokens: 5, requests: 1 } }),
    ], 'S-D2/S-D3 tenant');
    // A second credential on the reporting Connector, carrying the read ceiling.
    CONNECTOR_READER = await bearer('connector reader', E.connectorId, ['services:read']);
    ACCOUNT_BEARER = await accountBearer(accountId);
    REPORTER_ONLY = await bearer('reporter only', E.connectorId, ['telemetry:write']);
    const strangerAccount = await makeHuman('user');
    const stranger = await makeReporter(strangerAccount, `tel-sd2-s-${tag()}`);
    STRANGER_READER = await bearer('stranger connector reader', stranger.connectorId, ['services:read']);
  });

  const summary = (rows: any[]) => rows
    .map((row) => [row.efforts, row.allTokens, row.allTokensUnknownConvention])
    .sort((a, b) => Number(b[1]) - Number(a[1]));

  test('the dashboard session reads the stated efforts, All tokens by translation and provider, and the effort mix', async () => {
    const sessions = (await call(E.reader, 'GET', '/telemetry/sessions?includeShort=true')).json.sessions;
    expect(summary(sessions)).toEqual([
      [['high'], 200, 0],
      [['low'], 110, 0],
      [['medium'], 85, 0],
      [[], 35, 0],
      [[], 25, 0],
      [[], 10, 10],
    ]);
    const anthropic = sessions.find((row: any) => row.allTokens === 200);
    const detail = (await call(E.reader, 'GET', pointPath(anthropic))).json;
    expect(detail.session.efforts).toEqual(['high']);
    expect(detail.events
      .map((event: any) => [event.kind, event.reasoningEffort, event.allTokens, event.allTokensUnknownConvention])
      .sort((a: any[], b: any[]) => String(a[0]).localeCompare(String(b[0])) || (Number(a[2] ?? -1) - Number(b[2] ?? -1))))
      .toEqual([['session', null, null, null], ['usage', 'high', 80, 0], ['usage', 'high', 120, 0]]);
    const stats = (await call(E.reader, 'GET', '/telemetry/stats')).json;
    expect(stats.effortMix).toEqual([
      { effort: 'low', sessions: 1 },
      { effort: 'medium', sessions: 1 },
      { effort: 'high', sessions: 1 },
      { effort: null, sessions: 3 },
    ]);
    expect([stats.totals.allTokens, stats.totals.allTokensUnknownConvention]).toEqual([465, 10]);
    // The reported figures keep their meaning: total is still input + output.
    expect(stats.totals.totalTokens).toBe(385);
    expect(stats.modelMix
      .map((row: any) => [row.provider, row.model, row.allTokens, row.allTokensUnknownConvention])
      .sort((a: any[], b: any[]) => String(a[0]).localeCompare(String(b[0])) || String(a[1]).localeCompare(String(b[1]))))
      .toEqual([
        ['acme', 'acme-1', 10, 10],
        ['anthropic', 'claude-haiku-5', 35, 0],
        ['anthropic', 'claude-opus-5', 200, 0],
        ['anthropic', 'claude-sonnet-5', 85, 0],
        ['openai', 'gpt-6', 110, 0],
        ['vertexai', 'gemini-3', 25, 0],
      ]);
    expect(stats.modelMixByHarness
      .map((row: any) => [row.sourceProduct, row.provider, row.model, row.allTokens, row.allTokensUnknownConvention])
      .sort((a: any[], b: any[]) => String(a[0]).localeCompare(String(b[0])) || String(a[1]).localeCompare(String(b[1])) || String(a[2]).localeCompare(String(b[2]))))
      .toEqual([
        [E.product, 'acme', 'acme-1', 10, 10],
        [E.product, 'anthropic', 'claude-haiku-5', 35, 0],
        [E.product, 'anthropic', 'claude-opus-5', 200, 0],
        [E.product, 'anthropic', 'claude-sonnet-5', 85, 0],
        [E.product, 'openai', 'gpt-6', 110, 0],
        [E.product, 'vertexai', 'gemini-3', 25, 0],
      ]);
  });

  /** Drop the clock readings (windowStart) and the MCP marker; everything else must be equal. */
  function comparable(value: any): any {
    if (Array.isArray(value)) return value.map(comparable);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value)
        .filter(([key]) => key !== 'windowStart' && key !== '__relayhall_untrusted_fields')
        .map(([key, inner]) => [key, comparable(inner)]));
    }
    return value;
  }

  async function viaMcp(who: Bearer, name: string, args: Record<string, unknown>): Promise<{ isError: boolean; text: string }> {
    const response = await fetch(`${origin}${mcpHttp.MCP_ROUTE_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${who.token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { ...args, response_format: 'detailed' } } }),
    });
    const raw = await response.text();
    let parsedBody: any = null;
    try { parsedBody = JSON.parse(raw); } catch { parsedBody = null; }
    return { isError: Boolean(parsedBody?.result?.isError || parsedBody?.error), text: String(parsedBody?.result?.content?.[0]?.text ?? raw) };
  }

  function viaCli(who: Bearer, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      const env: Record<string, string | undefined> = { ...process.env, RELAYHALL_TOKEN: who.token, RELAYHALL_API_URL: origin };
      const child = spawn('python3', [path.resolve(__dirname, '../../../cli/relayhall'), '--api', origin, ...args],
        { env, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = ''; let stderr = '';
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      child.once('error', reject);
      child.once('close', (code) => resolve({ code: code ?? -1, stdout, stderr }));
    });
  }

  test('REST, MCP and the CLI give the same rows and the same refusals to the same credential', async () => {
    resetTelemetryRollupModeCache();
    resetTelemetrySeriesCache();
    const anthropic = (await call(E.reader, 'GET', '/telemetry/sessions?includeShort=true')).json.sessions
      .find((row: any) => row.allTokens === 200);
    const reads: Array<[string, string, string, Record<string, unknown>, string[]]> = [
      ['presence', '/telemetry/presence', 'relayhall_telemetry_presence_list', {}, ['telemetry', 'presence']],
      ['sessions', '/telemetry/sessions?includeShort=true', 'relayhall_telemetry_sessions_list', { includeShort: true },
        ['telemetry', 'sessions', '--include-short']],
      ['sessions of one connector', `/telemetry/sessions?connectorId=${E.connectorId}`, 'relayhall_telemetry_sessions_list',
        { connectorId: E.connectorId }, ['telemetry', 'sessions', '--connector', E.connectorId]],
      ['one session', pointPath(anthropic), 'relayhall_telemetry_session_get',
        { sessionRef: anthropic.sessionRef, connectorId: anthropic.connectorId, sourceProduct: anthropic.sourceProduct },
        ['telemetry', 'session', anthropic.sessionRef, '--connector', anthropic.connectorId, '--product', anthropic.sourceProduct]],
      ['stats', '/telemetry/stats', 'relayhall_telemetry_stats_get', {}, ['telemetry', 'stats']],
      ['series', '/telemetry/stats/series?range=24h&by=connector', 'relayhall_telemetry_series_get',
        { range: '24h', by: 'connector' }, ['telemetry', 'series', '--range', '24h', '--by', 'connector']],
    ];
    const seen: Record<string, Record<string, number>> = {};
    for (const who of [ACCOUNT_BEARER, CONNECTOR_READER, STRANGER_READER, REPORTER_ONLY]) {
      seen[who.label] = {};
      for (const [label, restPath, tool, args, cliArgs] of reads) {
        const rest = await call(who, 'GET', restPath);
        const mcpAnswer = await viaMcp(who, tool, args);
        const cliAnswer = await viaCli(who, [...cliArgs, '--json']);
        seen[who.label][label] = rest.status;
        const at = `${who.label} / ${label}`;
        if (rest.status === 200) {
          expect([at, mcpAnswer.isError]).toEqual([at, false]);
          expect([at, comparable(JSON.parse(mcpAnswer.text))]).toEqual([at, comparable(rest.json)]);
          expect([at, cliAnswer.code]).toEqual([at, 0]);
          expect([at, comparable(JSON.parse(cliAnswer.stdout))]).toEqual([at, comparable(rest.json)]);
        } else {
          expect([at, mcpAnswer.isError, mcpAnswer.text.includes(`(HTTP ${rest.status})`)]).toEqual([at, true, true]);
          if (rest.json?.code) expect([at, mcpAnswer.text.includes(`[${rest.json.code}]`)]).toEqual([at, true]);
          expect([at, cliAnswer.code === 0]).toEqual([at, false]);
          expect([at, comparable(JSON.parse(cliAnswer.stdout))]).toEqual([at, comparable(rest.json)]);
        }
      }
    }
    // Who sees what is the route's: the Account's own bearer and its Connector see the Account's three
    // sessions; a stranger's Connector reads nothing (and the foreign session is not found); the
    // reporter, without services:read, is refused on every read.
    expect(seen).toEqual({
      'account bearer': { presence: 200, sessions: 200, 'sessions of one connector': 200, 'one session': 200, stats: 200, series: 200 },
      'connector reader': { presence: 200, sessions: 200, 'sessions of one connector': 200, 'one session': 200, stats: 200, series: 200 },
      'stranger connector reader': { presence: 200, sessions: 200, 'sessions of one connector': 200, 'one session': 404, stats: 200, series: 200 },
      'reporter only': { presence: 403, sessions: 403, 'sessions of one connector': 403, 'one session': 403, stats: 403, series: 403 },
    });
    for (const who of [ACCOUNT_BEARER, CONNECTOR_READER]) {
      expect(summary((await call(who, 'GET', '/telemetry/sessions?includeShort=true')).json.sessions))
        .toEqual([
          [['high'], 200, 0],
          [['low'], 110, 0],
          [['medium'], 85, 0],
          [[], 35, 0],
          [[], 25, 0],
          [[], 10, 10],
        ]);
    }
    const strangerSessions = await call(STRANGER_READER, 'GET', '/telemetry/sessions?includeShort=true');
    expect(strangerSessions.json.sessions).toEqual([]);
    expect((await call(STRANGER_READER, 'GET', `/telemetry/sessions?connectorId=${E.connectorId}`)).json.sessions).toEqual([]);
    const strangerStats = (await call(STRANGER_READER, 'GET', '/telemetry/stats')).json;
    expect(strangerStats.effortMix).toEqual([{ effort: null, sessions: 0 }]);
    expect(strangerStats.modelMixByHarness).toEqual([]);
    const strangerSeries = (await call(STRANGER_READER, 'GET', '/telemetry/stats/series?range=24h&by=connector')).json;
    expect(strangerSeries.series).toEqual([]);
    expect(JSON.stringify(strangerSeries)).not.toContain(E.connectorId);

    const readerStats = (await call(CONNECTOR_READER, 'GET', '/telemetry/stats')).json;
    const readerSeries = (await call(CONNECTOR_READER, 'GET', '/telemetry/stats/series?range=24h&by=connector')).json;
    const sumField = (field: string) => readerSeries.series
      .flatMap((line: any) => line.points)
      .reduce((acc: number, pt: any) => acc + Number(pt[field] ?? 0), 0);
    expect(sumField('events')).toBe(readerStats.totals.events);
    expect(sumField('allTokens')).toBe(readerStats.totals.allTokens);
    expect(sumField('allTokensUnknownConvention')).toBe(readerStats.totals.allTokensUnknownConvention);
  });

  test('series enforces 400 INVALID_SERIES_PARAMETER and 503 TELEMETRY_ROLLUPS_NOT_READY identically across REST, MCP and CLI', async () => {
    const restBad = await call(CONNECTOR_READER, 'GET', '/telemetry/stats/series?range=bad&by=harness');
    const mcpBad = await viaMcp(CONNECTOR_READER, 'relayhall_telemetry_series_get', { range: 'bad', by: 'harness' });
    const cliBad = await viaCli(CONNECTOR_READER, ['telemetry', 'series', '--range', 'bad', '--by', 'harness', '--json']);
    expect(restBad.status).toBe(400);
    expect(restBad.json.code).toBe('INVALID_SERIES_PARAMETER');
    expect([mcpBad.isError, mcpBad.text.includes('(HTTP 400)'), mcpBad.text.includes('[INVALID_SERIES_PARAMETER]')]).toEqual([true, true, true]);
    expect(cliBad.code).toBe(6);
    expect(comparable(JSON.parse(cliBad.stdout))).toEqual(comparable(restBad.json));

    const prevRollup = (await pool.query('SELECT mode, backfill_status FROM telemetry_rollup_state WHERE id = 1')).rows[0];
    await pool.query(`UPDATE telemetry_rollup_state SET mode = 'off', backfill_status = 'pending' WHERE id = 1`);
    resetTelemetryRollupModeCache();
    resetTelemetrySeriesCache();
    try {
      const rest503 = await call(CONNECTOR_READER, 'GET', '/telemetry/stats/series?range=24h&by=harness');
      const mcp503 = await viaMcp(CONNECTOR_READER, 'relayhall_telemetry_series_get', { range: '24h', by: 'harness' });
      const cli503 = await viaCli(CONNECTOR_READER, ['telemetry', 'series', '--range', '24h', '--by', 'harness', '--json']);
      expect(rest503.status).toBe(503);
      expect(rest503.json.code).toBe('TELEMETRY_ROLLUPS_NOT_READY');
      expect([mcp503.isError, mcp503.text.includes('(HTTP 503)'), mcp503.text.includes('[TELEMETRY_ROLLUPS_NOT_READY]')]).toEqual([true, true, true]);
      expect(cli503.code).toBe(7);
      expect(comparable(JSON.parse(cli503.stdout))).toEqual(comparable(rest503.json));
    } finally {
      await pool.query(
        'UPDATE telemetry_rollup_state SET mode = $1, backfill_status = $2 WHERE id = 1',
        [prevRollup?.mode ?? 'on', prevRollup?.backfill_status ?? 'not_needed'],
      );
      resetTelemetryRollupModeCache();
      resetTelemetrySeriesCache();
    }
  });

  test('a foreign session and a missing one answer identically on all three bearer planes', async () => {
    const anthropic = (await call(E.reader, 'GET', '/telemetry/sessions?includeShort=true')).json.sessions
      .find((row: any) => row.allTokens === 200);
    const missingRef = `${anthropic.sessionRef.slice(0, -1)}${anthropic.sessionRef.endsWith('A') ? 'B' : 'A'}`;
    const answers = [];
    for (const ref of [anthropic.sessionRef, missingRef]) {
      const key = { sessionRef: ref, connectorId: anthropic.connectorId, sourceProduct: anthropic.sourceProduct };
      answers.push({
        rest: (await call(STRANGER_READER, 'GET', pointPath(key))).raw,
        mcp: (await viaMcp(STRANGER_READER, 'relayhall_telemetry_session_get', key)).text,
        cli: await viaCli(STRANGER_READER, ['telemetry', 'session', ref, '--connector', key.connectorId, '--product', key.sourceProduct])
          .then((answer) => [answer.code, answer.stdout, answer.stderr]),
      });
    }
    expect(answers[0]).toEqual(answers[1]);
    expect(JSON.parse(answers[0].rest).code).toBe('TELEMETRY_SESSION_NOT_FOUND');
  });
});
