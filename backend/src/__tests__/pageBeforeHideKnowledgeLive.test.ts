/**
 * Card bb88d00b, item 5: `POST /knowledge-queries` (+ MCP
 * relayhall_knowledge_source_search and the CLI `knowledge search`), CONFIRMED
 * BY A PAIRED TEST FIRST.
 *
 * Selection read the first 512 knowledge-capable Services board-wide (by
 * slug, the board pseudo-source pinned first) and only THEN asked which of
 * them this caller may see (limb b) and which a selector of its covers (limb
 * c). Past 512 sources that sort ahead of a source the caller IS covered for,
 * that source was never selected: the answer (its coverage, its groups)
 * depended on sources the caller is not admitted to.
 *
 * THE PAIR: the caller is Account A (its login session and its Connector),
 * covered for ONE source by a read grant; k = 513 sources that sort ahead of
 * it belong to nobody A can reach. The covered source's endpoint answers
 * nothing (a reserved name): what matters is whether it was SELECTED, which
 * the coverage record states either way. Answers are compared byte for byte
 * with the per-request audit reference and timings masked.
 *
 * It connects to `RELAYHALL_TEST_DB_URL` and FAILS (never skips) without it;
 * DISPOSABLE database only; it retires every Service it wrote when it ends.
 * Excluded from the default jest run; runs inside `npm run test:list-parity`.
 */

/* eslint-disable @typescript-eslint/no-var-requires */

import http from 'http';
import crypto from 'crypto';
import path from 'path';
import { execFile } from 'child_process';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required: the page-before-hide drill measures SQL over real rows, so it never skips. '
    + 'Load database/init.sql into a disposable database, run npm run migrate, and point RELAYHALL_TEST_DB_URL at it.');
}
const parsed = new URL(TEST_DB_URL);
const TEST_DB_NAME = decodeURIComponent(parsed.pathname.slice(1));
const localDisposable = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)
  && /test|contract|fixture/.test(TEST_DB_NAME);
const ciService = process.env.CI === 'true' && parsed.hostname === 'postgres' && TEST_DB_NAME === 'relayhall_ci';
if (!['postgres:', 'postgresql:'].includes(parsed.protocol)
  || ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod'].includes(TEST_DB_NAME)
  || (!localDisposable && !ciService)) {
  throw new Error('The page-before-hide drill refuses a non-disposable database target');
}

Object.assign(process.env, {
  DB_HOST: parsed.hostname, DB_PORT: parsed.port || '5432', DB_NAME: TEST_DB_NAME,
  DB_USER: decodeURIComponent(parsed.username), DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test', RELAYHALL_SESSIONS: 'on', JWT_SECRET: crypto.randomBytes(32).toString('hex'),
});

const express = require('express');
const { pool } = require('../db/connection');
const { registerProtectedRoutes } = require('../routeRegistry');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const { apiErrorHandler } = require('../utils/apiErrors');
const { jsonBodyOptions } = require('../utils/jsonBodyTypes');
const { principalService } = require('../services/PrincipalService');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { KNOWLEDGE_CANDIDATE_ROWS_MAX } = require('../services/KnowledgeDeadline');
const { KNOWLEDGE_CANDIDATE_SCAN_MAX } = require('../services/KnowledgeCandidateAdmission');
const { recordLifecycleSelection } = require('../services/KnowledgeLifecycleSelection');

jest.setTimeout(300_000);

const CLI = path.resolve(__dirname, '..', '..', '..', 'cli', 'relayhall');
const tag = (): string => crypto.randomBytes(5).toString('hex');
const RUN = tag();
const HIDDEN = KNOWLEDGE_CANDIDATE_ROWS_MAX + 1;

interface Caller { label: string; principalId: string; headers: Record<string, string>; bearer?: string }

let server: http.Server;
let origin = '';
let ACCOUNT_A = '';
let SESSION_A: Caller;
let CONNECTOR_A: Caller;
let VISIBLE_SOURCE = '';
const WRITTEN: string[] = [];

const DESCRIPTOR = JSON.stringify({ options: [], knowledgeSource: { compartments: ['docs'], classes: [{ key: 'notes', content: 'docs' }] } });

async function call(who: Caller, routePath: string, body: unknown): Promise<{ status: number; body: string }> {
  const response = await fetch(`${origin}${routePath}`, {
    method: 'POST', headers: { ...who.headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.text() };
}

async function account(role: string): Promise<string> {
  const handle = `pbk-account-${tag()}`;
  return String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', $2) RETURNING id`,
    [handle, role])).rows[0].id);
}

/** Knowledge-capable Services; `none` claims mode, so nothing is signed. */
async function sources(prefix: string, count: number): Promise<string[]> {
  const rows = (await pool.query(
    `WITH s AS (
       INSERT INTO services (slug, name, description, kind, status, runtime_mode, knowledge_query_endpoint,
                             knowledge_claims_mode, knowledge_core_credential_ref, current_descriptor_version)
       SELECT $1 || lpad(g::text, 4, '0'), $1 || lpad(g::text, 4, '0'), 'page-before-hide source', 'service', 'published', 'direct',
              'https://' || $1 || lpad(g::text, 4, '0') || '.invalid/knowledge/search', 'none', 'PBK_UNSET_REFERENCE', 1
         FROM generate_series(1, $2::int) g
       RETURNING id)
     INSERT INTO service_descriptor_versions (service_id, version, descriptor, content_hash)
     SELECT s.id, 1, $3::jsonb, $4 FROM s RETURNING service_id`,
    [prefix, count, DESCRIPTOR, crypto.createHash('sha256').update(DESCRIPTOR).digest('hex')])).rows;
  const ids = rows.map((row: any) => String(row.service_id));
  WRITTEN.push(...ids);
  return ids;
}

function buildApp(): any {
  const app = express();
  app.use(express.json(jsonBodyOptions));
  registerProtectedRoutes((mountPath: string, ...handlers: any[]) => {
    app.use(mountPath, authMiddleware, sharedAuthorizationMiddleware, ...handlers);
  });
  app.use(apiErrorHandler);
  return app;
}

async function mcp(tool: string, args: Record<string, unknown>, who: Caller = CONNECTOR_A): Promise<string> {
  const { toolByName } = require('../mcp/registry');
  try {
    return await toolByName(tool).handler(args, { authorization: who.headers.Authorization, toolName: tool });
  } catch (error: any) {
    return `error ${error?.code ?? ''} ${error?.message ?? String(error)}`;
  }
}

function cli(args: string[]): Promise<string> {
  return new Promise((resolve) => {
    execFile('python3', [CLI, ...args], {
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: `/tmp/pbk-cli-home-${RUN}`,
        RELAYHALL_API_URL: origin, RELAYHALL_TOKEN: CONNECTOR_A.bearer as string, PYTHONIOENCODING: 'utf-8',
      },
      timeout: 60_000,
    }, (error, stdout, stderr) => {
      resolve(`exit=${error ? (error as any).code ?? 'error' : 0}\n--stdout--\n${stdout}\n--stderr--\n${stderr}`);
    });
  });
}

/** The per-request audit reference and timings are not answers about rows. */
const masked = (text: string): string => text
  .replace(/("auditRef"\s*:\s*")[^"]*"/g, '$1<ref>"')
  .replace(/(auditRef[=: ]+)[A-Za-z0-9_-]+/g, '$1<ref>')
  .replace(/(audit reference: )[A-Za-z0-9_-]+/g, '$1<ref>')
  .replace(/("(elapsedMs|latencyMs|durationMs|ms)"\s*:\s*)\d+/g, '$1<ms>');

type Snapshot = Map<string, string>;
const QUERY = `pbk ${RUN}`;

async function snapshot(): Promise<Snapshot> {
  const out: Snapshot = new Map();
  for (const who of [SESSION_A, CONNECTOR_A]) {
    const answer = await call(who, '/knowledge-queries', { protocol_version: 2, q: QUERY });
    out.set(`rest ${who.label}`, `${answer.status} ${masked(answer.body)}`);
  }
  out.set('mcp connector relayhall_knowledge_source_search', masked(await mcp('relayhall_knowledge_source_search', { q: QUERY })));
  out.set('cli connector knowledge search', masked(await cli(['knowledge', 'search', QUERY])));
  return out;
}

let BEFORE: Snapshot;
let AFTER: Snapshot;

beforeAll(async () => {
  server = http.createServer(buildApp());
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as any).port}`;

  ACCOUNT_A = await account('user');
  SESSION_A = { label: 'account A session', principalId: ACCOUNT_A,
    headers: { Cookie: `${SESSION_COOKIE_NAME}=${(await loginSessionService.mint({ principalId: ACCOUNT_A })).token}` } };
  const connector = String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', $2, 'page-before-hide connector', $3::jsonb) RETURNING id`,
    [`pbk-connector-${tag()}`, ACCOUNT_A, JSON.stringify({ scopes: 'parent', objects: 'parent' })])).rows[0].id);
  const issued = await principalService.issueCredential(
    { principalId: connector, scopes: ['knowledge-contents:read', 'services:read'], transport: 'any' },
    { handle: 'page-before-hide-knowledge', authMethod: 'system' });
  CONNECTOR_A = { label: 'account A connector', principalId: connector, headers: { Authorization: `Bearer ${issued.fullKey}` }, bearer: issued.fullKey };

  // The ONE source A is covered for: a read grant, a slug that sorts last.
  [VISIBLE_SOURCE] = await sources(`zzz-pbk-${RUN}-`, 1);
  await pool.query(
    `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb) VALUES ('principal', $1, 'service', $2, 'read')`,
    [ACCOUNT_A, VISIBLE_SOURCE]);
  BEFORE = await snapshot();
  // k = 513 sources nobody A can reach, sorting ahead of it.
  await sources(`aaa-pbk-${RUN}-`, HIDDEN);
  AFTER = await snapshot();
});

afterAll(async () => {
  await pool.query(`UPDATE services SET status = 'retired', retired_at = NOW() WHERE id = ANY($1::uuid[])`, [WRITTEN]);
  await new Promise<void>((resolve) => { server.close(() => resolve()); });
  await pool.end();
});

describe('item 5: knowledge source selection admits before its candidate cap', () => {
  it('the fixture is real: the covered source is selected before the hidden ones exist, and more than the cap sort ahead of it', async () => {
    const before = BEFORE.get('rest account A session') as string;
    expect(before.startsWith('200 ')).toBe(true);
    expect(before).toContain(VISIBLE_SOURCE);
    expect(BEFORE.get('mcp connector relayhall_knowledge_source_search')).toContain(VISIBLE_SOURCE);
    expect((BEFORE.get('cli connector knowledge search') as string).startsWith('exit=')).toBe(true);
    const ahead = (await pool.query(
      `SELECT count(*)::int AS n FROM services WHERE retired_at IS NULL AND status <> 'retired'
          AND knowledge_query_endpoint IS NOT NULL AND slug < $1`, [`zzz-pbk-${RUN}-`])).rows[0].n;
    expect(ahead).toBeGreaterThan(KNOWLEDGE_CANDIDATE_ROWS_MAX);
  });

  for (const plane of ['rest account A session', 'rest account A connector', 'mcp connector', 'cli connector']) {
    it(`${plane}: byte-identical with 0 and with k sources ahead of the cap`, () => {
      const keys = [...BEFORE.keys()].filter((key) => key.startsWith(plane));
      expect(keys.length).toBeGreaterThan(0);
      for (const key of keys) expect(`${key}\n${AFTER.get(key)}`).toBe(`${key}\n${BEFORE.get(key)}`);
    });
  }
});


describe('V-85 [2087407]: selection survives > KNOWLEDGE_CANDIDATE_SCAN_MAX uncovered sources and covers Project K2 arm', () => {
  const BEYOND_SCAN = KNOWLEDGE_CANDIDATE_SCAN_MAX + 100;
  let K2_PROJECT = '';
  let K2_SOURCE = '';

  beforeAll(async () => {
    K2_PROJECT = String((await pool.query(
      `INSERT INTO projects (name, status, visibility, owner_principal_id) VALUES ($1, 'active', 'shared', $2) RETURNING id`,
      [`pbk-k2-${RUN}`, ACCOUNT_A],
    )).rows[0].id);

    const [k2Id] = await sources(`zzz-pbk-k2-${RUN}-`, 1);
    K2_SOURCE = k2Id;
    recordLifecycleSelection({
      enabled: true,
      sourceId: K2_SOURCE,
      sourceConfigVersion: 'v1',
      issuer: 'https://issuer.example.test',
      actorRef: 'system',
      accountSelection: 'all-human',
      projectSelection: 'explicit',
      accountIds: [],
      projectIds: [K2_PROJECT],
      projectGrants: [],
      personalConsents: [],
      keyRef: 'k1',
      kid: 'kid-1',
      outputPath: '/tmp/out',
      generationPath: '/tmp/gen',
    });

    // Insert >4,096 uncovered knowledge-capable sources sorting ahead of BOTH
    // VISIBLE_SOURCE and K2_SOURCE. Without SQL admission before LIMIT/scanMax,
    // KNOWLEDGE_CANDIDATE_SCAN_MAX (4096) exhausts before reaching either source.
    await sources(`aa0-pbk-${RUN}-`, BEYOND_SCAN);
  });

  afterAll(async () => {
    if (K2_PROJECT) {
      await pool.query(`UPDATE projects SET status = 'archived' WHERE id = $1`, [K2_PROJECT]);
    }
  });

  it('finds BOTH selector-granted and K2 project-covered sources past 4,196 uncovered sources without leaking uncovered ones', async () => {
    const restSession = await call(SESSION_A, '/knowledge-queries', { protocol_version: 2, q: QUERY });
    expect(restSession.status).toBe(200);
    expect(restSession.body).toContain(VISIBLE_SOURCE);
    expect(restSession.body).toContain(K2_SOURCE);
    expect(restSession.body).not.toContain(`aa0-pbk-${RUN}-`);

    const restConnector = await call(CONNECTOR_A, '/knowledge-queries', { protocol_version: 2, q: QUERY });
    expect(restConnector.status).toBe(200);
    expect(restConnector.body).toContain(VISIBLE_SOURCE);
    expect(restConnector.body).toContain(K2_SOURCE);
    expect(restConnector.body).not.toContain(`aa0-pbk-${RUN}-`);

    const mcpRes = await mcp('relayhall_knowledge_source_search', { q: QUERY });
    expect(mcpRes).toContain(VISIBLE_SOURCE);
    expect(mcpRes).toContain(K2_SOURCE);
    expect(mcpRes).not.toContain(`aa0-pbk-${RUN}-`);
  });
});
