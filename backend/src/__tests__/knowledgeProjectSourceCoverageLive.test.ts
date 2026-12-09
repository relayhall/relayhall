/**
 * Real PostgreSQL 16 live contract: Core `K2` Project auto-source-coverage
 * (PAK M `Q3 B` / `E1155`). NEVER skips without a disposable database.
 */

/* eslint-disable @typescript-eslint/no-var-requires */
import http from 'http';
import https from 'https';
import crypto from 'crypto';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import fs from 'fs';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required for K2 Project source coverage live suite');
}
const parsed = new URL(TEST_DB_URL);
const TEST_DB_NAME = decodeURIComponent(parsed.pathname.slice(1));
const localDisposable = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)
  && /test|contract|fixture/i.test(TEST_DB_NAME);
const ciService = parsed.hostname === 'postgres' && TEST_DB_NAME === 'relayhall_ci';
if (!['postgres:', 'postgresql:'].includes(parsed.protocol)
  || ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod', 'clawboard', 'clawboard_dev', 'clawboard_prod'].includes(TEST_DB_NAME)
  || (!localDisposable && !ciService)) {
  throw new Error('K2 Project source coverage suite refuses a non-disposable database target');
}

Object.assign(process.env, {
  DB_HOST: parsed.hostname,
  DB_PORT: parsed.port || '5432',
  DB_NAME: TEST_DB_NAME,
  DB_USER: decodeURIComponent(parsed.username),
  DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test',
  RELAYHALL_SESSIONS: 'on',
  RELAYHALL_OBJECT_ROLE_SHARING: 'on',
  JWT_SECRET: crypto.randomBytes(32).toString('hex'),
  RELAYHALL_KNOWLEDGE_ASSERTION_KEYS: JSON.stringify({
    'k2-run': (crypto.generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'der' }) as Buffer).toString('base64'),
  }),
  RELAYHALL_KNOWLEDGE_ASSERTION_ACTIVE_KEY: 'k2-run',
  RELAYHALL_KNOWLEDGE_HANDLE_KEYS: JSON.stringify({
    'k2-hkey': crypto.randomBytes(32).toString('base64'),
  }),
  RELAYHALL_KNOWLEDGE_HANDLE_ACTIVE_KEY: 'k2-hkey',
  RELAYHALL_TELEMETRY_PEPPERS: process.env.RELAYHALL_TELEMETRY_PEPPERS
    || JSON.stringify({ testpepper: Buffer.alloc(32, 31).toString('base64') }),
  RELAYHALL_TELEMETRY_ACTIVE_PEPPER: process.env.RELAYHALL_TELEMETRY_ACTIVE_PEPPER || 'testpepper',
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
const { recordLifecycleSelection } = require('../services/KnowledgeLifecycleExporter');
const { sealKnowledgeHandle } = require('../services/KnowledgeHandleSealer');
const { grantEffectService } = require('../services/GrantEffectService');
const { changeRequestService } = require('../services/ChangeRequestService');
const { authorizationRepository } = require('../services/AuthorizationRepository');
const dialClient = require('../services/KnowledgeDialClient');
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');
const { generateSelfSignedCertificate } = require('./support/selfSignedCertificate');
const { insertGroupRow } = require('./support/groupRows');

jest.setTimeout(240_000);

const CLI_PATH = path.resolve(__dirname, '../../../cli/relayhall');
const tag = (): string => crypto.randomBytes(5).toString('hex');
const sha256 = (value: Buffer | string): string => crypto.createHash('sha256').update(value).digest('hex');
const SYSTEM_ACTOR = { handle: 'k2-live-suite', authMethod: 'system' as const };

function buildApp(): any {
  const app = express();
  app.use(express.json(jsonBodyOptions));
  app.use(express.urlencoded({ extended: true }));
  app.use(MCP_ROUTE_PATH, mcpRoutes);
  registerProtectedRoutes((mountPath: string, ...handlers: any[]) => {
    app.use(mountPath, authMiddleware, sharedAuthorizationMiddleware, ...handlers);
  });
  app.use(apiErrorHandler);
  return app;
}

interface Caller {
  label: string;
  accountId: string;
  principalId: string;
  headers: Record<string, string>;
  token?: string;
}

interface Answer { status: number; json: any; text: string }

interface StubRecorded {
  path: string;
  body: Record<string, unknown>;
}

const STUB_BEARER = crypto.randomBytes(24).toString('base64url');
const CHANNEL_REF = `k2-stub-${tag()}/core`;
const COMP_PROJECT = crypto.randomUUID();
const COMP_PRIVATE = crypto.randomUUID();
const COMP_HIDDEN = crypto.randomUUID();
const COMP_SHARED = crypto.randomUUID();
const COMP_SOURCES = crypto.randomUUID();
const COMP_PUBLIC = crypto.randomUUID();
const NOTE_PROJ_REF = 'note:project-architecture';
const NOTE_PRIV_REF = 'note:personal-diary';
const NOTE_LINK_REF = 'note:project-runbook';

/**
 * S0a (card 029705b4): one released item per compartment kind the relay can
 * name. `placementMode` says whether the stub sends S0b's `compartment.kind`
 * and `compartment.project` (present) or today's wire (absent).
 */
type Placement = { kind: 'project'; project: () => string } | { kind: 'personal' | 'base' | 'group' };
interface StubItem { ref: string; title: string; category: string; comp: string; label: string; place: Placement }
const STUB_ITEMS: StubItem[] = [
  { ref: NOTE_PROJ_REF, title: 'Project Architecture Note', category: 'kf:project', comp: COMP_PROJECT, label: 'Project Alpha', place: { kind: 'project', project: () => P_GRANTED } },
  { ref: 'attachment:project-file', title: 'Project Attachment', category: 'kf:attachment', comp: COMP_PROJECT, label: 'Project Alpha', place: { kind: 'project', project: () => P_GRANTED } },
  { ref: 'note:hidden-project', title: 'Unmatched Project Note', category: 'kf:project', comp: COMP_HIDDEN, label: 'Project Hidden', place: { kind: 'project', project: () => P_HIDDEN } },
  { ref: NOTE_PRIV_REF, title: 'Secret Personal Note', category: 'kf:private', comp: COMP_PRIVATE, label: 'Personal', place: { kind: 'personal' } },
  { ref: 'note:shared-area', title: 'Shared Area Note', category: 'kf:shared', comp: COMP_SHARED, label: 'Shared', place: { kind: 'base' } },
  { ref: 'attachment:shared-area-file', title: 'Shared Area Attachment', category: 'kf:attachment', comp: COMP_SHARED, label: 'Shared', place: { kind: 'base' } },
  { ref: 'note:source-snapshot', title: 'Source Snapshot', category: 'kf:source', comp: COMP_SOURCES, label: 'Sources', place: { kind: 'base' } },
  { ref: 'note:public-page', title: 'Public Page', category: 'kf:public', comp: COMP_PUBLIC, label: 'Public', place: { kind: 'base' } },
  { ref: 'note:group-space', title: 'Group Space Note', category: 'relaybrain:note', comp: COMP_SHARED, label: 'Group', place: { kind: 'group' } },
];
const MATCHED_TITLES = ['Project Architecture Note', 'Project Attachment'];
let placementMode: 'absent' | 'present' = 'absent';
function stubCompartment(item: { comp: string; label: string; place: Placement }): Record<string, unknown> {
  if (placementMode === 'absent') return { id: item.comp, label: item.label };
  return item.place.kind === 'project'
    ? { id: item.comp, label: item.label, kind: 'project', project: item.place.project() }
    : { id: item.comp, label: item.label, kind: item.place.kind };
}
const itemByRef = (ref: unknown): StubItem => STUB_ITEMS.find((item) => item.ref === ref) ?? STUB_ITEMS[0];
const RUNBOOK: StubItem = { ref: NOTE_LINK_REF, title: 'Project Runbook', category: 'relaybrain:note', comp: COMP_PROJECT, label: 'Project Alpha', place: { kind: 'project', project: () => P_GRANTED } };

let server: http.Server;
let origin: string;
let stubServer: https.Server;
let stubPort: number;
let stubHost: string;
let stubRequests: StubRecorded[] = [];
let cliHome: string;

let S_EXPORTED: string;
let S_UNEXPORTED: string;
let P_GRANTED: string;
let P_OWNED: string;
let P_GROUP_GRANT: string;
let P_GROUP_OWN: string;
let P_ROLE: string;
let P_HIDDEN: string;
let P_UNEXPORTED: string;
let P_OWNED_UNEXPORTED: string;
let SERVICE_READER: Caller;
let BOARD_ID: string;
let REPORT_READABLE: string;
let REPORT_UNREADABLE: string;
const BOARD_PROBE = `s0aboardprobe${tag()}`;

let MEMBER: Caller;
let OWNER: Caller;
let GROUP_MEMBER: Caller;
let ROLE_MEMBER: Caller;
let OUTSIDER: Caller;
let EXPIRED_MEMBER: Caller;
let USE_ONLY_MEMBER: Caller;
let UNEXPORTED_PROJECT_MEMBER: Caller;
let CONNECTOR_SCOPED: Caller;
let CONNECTOR_NO_SERVICE: Caller;
let AGENT_WITH_SCOPE: Caller;
let AGENT_NO_SCOPE: Caller;
let P_GRANTED_GRANT_ID: string;

function firstExternalIpv4(): string {
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && !entry.internal) return entry.address;
    }
  }
  return '127.0.0.1';
}

async function call(who: Caller, method: string, routePath: string, body?: unknown): Promise<Answer> {
  const response = await fetch(`${origin}${routePath}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...who.headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: response.status, json, text };
}

async function mcpCall(token: string, name: string, args: Record<string, unknown> = {}): Promise<{ text: string; isError: boolean }> {
  const response = await fetch(`${origin}${MCP_ROUTE_PATH}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const json: any = JSON.parse(await response.text());
  return {
    text: String(json?.result?.content?.[0]?.text ?? JSON.stringify(json?.error ?? json)),
    isError: Boolean(json?.result?.isError) || Boolean(json?.error),
  };
}

function cli(token: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('python3', [CLI_PATH, '--api', origin, ...args], {
      env: { ...process.env, RELAYHALL_TOKEN: token, HOME: cliHome },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.once('error', reject);
    child.once('close', (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

async function makeHuman(label: string): Promise<string> {
  const res = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role)
     VALUES ('human', $1, $1, 'active', 'user') RETURNING id`,
    [`k2-${label}-${tag()}`],
  );
  return String(res.rows[0].id);
}

async function sessionFor(label: string, accountId: string): Promise<Caller> {
  const minted = await loginSessionService.mint({ principalId: accountId });
  return { label, accountId, principalId: accountId, headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` } };
}

async function connectorOf(
  label: string,
  accountId: string,
  ownObjects: unknown,
  scopes: string[],
): Promise<Caller> {
  const res = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', $2, 'k2 live suite connector', $3::jsonb) RETURNING id`,
    [`k2-${label}-${tag()}`, accountId, JSON.stringify({ scopes: 'parent', objects: ownObjects })],
  );
  const principalId = String(res.rows[0].id);
  const issued = await principalService.issueCredential({ principalId, scopes, transport: 'any' }, SYSTEM_ACTOR);
  return {
    label,
    accountId,
    principalId,
    token: issued.fullKey,
    headers: { Authorization: `Bearer ${issued.fullKey}` },
  };
}

async function agentOf(label: string, connector: Caller, scopes: string[]): Promise<Caller> {
  const taskRes = await pool.query(`INSERT INTO tasks (title, status) VALUES ($1, 'todo') RETURNING id`, [`k2-agent-task-${tag()}`]);
  const res = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, bound_task_id, own_expression)
     VALUES ('agent', $1, $1, 'active', $2, $3, $4::jsonb) RETURNING id`,
    [`k2-${label}-${tag()}`, connector.principalId, String(taskRes.rows[0].id), JSON.stringify({ scopes: 'parent', objects: 'parent' })],
  );
  const principalId = String(res.rows[0].id);
  const issued = await principalService.issueCredential({ principalId, scopes, transport: 'any' }, SYSTEM_ACTOR);
  return {
    label,
    accountId: connector.accountId,
    principalId,
    token: issued.fullKey,
    headers: { Authorization: `Bearer ${issued.fullKey}` },
  };
}

async function makeProject(name: string, ownerId: string | null): Promise<string> {
  const res = await pool.query(
    `INSERT INTO projects (name, status, visibility, owner_principal_id) VALUES ($1, 'active', 'private', $2) RETURNING id`,
    [`${name}-${tag()}`, ownerId],
  );
  return String(res.rows[0].id);
}

async function makeSource(slug: string): Promise<string> {
  const base = `https://${stubHost}:${stubPort}/${slug}`;
  const res = await pool.query(
    `INSERT INTO services (slug, name, description, kind, status, runtime_mode,
                           knowledge_query_endpoint, knowledge_get_endpoint, knowledge_write_endpoint,
                           knowledge_claims_mode, knowledge_subject_mode, knowledge_allowed_networks,
                           knowledge_relevant_groups, knowledge_core_credential_ref, current_descriptor_version)
     VALUES ($1, $1, 'k2 live source', 'service', 'published', 'direct',
             $2, $3, $4, 'asserted', 'pairwise', $5::text[], '{}'::text[], $6, 1)
     RETURNING id`,
    [slug, `${base}/knowledge/search`, `${base}/knowledge/get`, `${base}/knowledge/write`, [`${stubHost}/32`], CHANNEL_REF],
  );
  const id = String(res.rows[0].id);
  const descriptor = {
    options: [],
    knowledgeSource: {
      protocol_version: 2,
      compartment_mode: 'dynamic-opaque',
      classes: [{ key: 'notes', content: 'docs' }],
      compartments: [],
      categories: ['kf:project', 'kf:private', 'kf:shared', 'kf:attachment', 'kf:source', 'kf:public', 'relaybrain:note', 'relaybrain:document'],
      notes: { list: true, neighbourhood: true, links: true, backlinks: true, edges: true },
      write: { protocol_version: 1, kinds: ['note'], door_revision: 2 },
    },
  };
  await pool.query(
    `INSERT INTO service_descriptor_versions (service_id, version, descriptor, content_hash) VALUES ($1, 1, $2::jsonb, $3)`,
    [id, JSON.stringify(descriptor), sha256(JSON.stringify(descriptor))],
  );
  return id;
}

function startStub(): Promise<void> {
  const cert = generateSelfSignedCertificate({
    commonName: 'k2-live-stub',
    dnsNames: ['k2-live-stub.invalid'],
    ipAddresses: [...new Set(['127.0.0.1', stubHost])],
  });
  return new Promise((resolve) => {
    stubServer = https.createServer({ cert: cert.cert, key: cert.key }, (req, res) => {
      if (req.headers.authorization !== `Bearer ${STUB_BEARER}`) {
        req.resume();
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end('{"refused":"channel"}');
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        const body = raw ? JSON.parse(raw) : {};
        const urlPath = (req.url || '').split('?')[0];
        stubRequests.push({ path: urlPath, body });

        const send = (status: number, payload: unknown) => {
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(payload));
        };

        if (urlPath.endsWith('/knowledge/search')) {
          return send(200, {
            protocol_version: 2,
            results: STUB_ITEMS.map((item, i) => ({
              title: item.title,
              snippet: `${item.title} snippet.`,
              contentKind: 'docs',
              compartment: stubCompartment(item),
              ref: item.ref,
              category: item.category,
              score: 0.99 - i * 0.01,
            })),
            truncated: false,
            retrieval: { status: 'complete', reasons: [] },
          });
        }

        if (urlPath.endsWith('/knowledge/notes/list')) {
          return send(200, {
            protocol_version: 2,
            status: 'list',
            notes: STUB_ITEMS.filter((item) => item.ref.startsWith('note:')).map((item) => ({
              ref: item.ref, title: item.title, contentKind: 'docs', compartment: stubCompartment(item), category: item.category,
            })),
            truncated: false,
            retrieval: { status: 'complete', reasons: [] },
          });
        }

        if (urlPath.endsWith('/knowledge/notes/links')) {
          const start = itemByRef(body.ref);
          return send(200, {
            protocol_version: 2,
            status: 'links',
            start: { ref: start.ref, title: start.title, contentKind: 'docs', compartment: stubCompartment(start), category: start.category },
            links: [RUNBOOK, itemByRef(NOTE_PRIV_REF), itemByRef('note:shared-area')]
              .filter((item) => item.ref !== start.ref)
              .map((item) => ({ ref: item.ref, title: item.title, contentKind: 'docs', compartment: stubCompartment(item), category: item.category, raw: `[[${item.title}]]` })),
            truncated: false,
            retrieval: { status: 'complete', reasons: [] },
          });
        }

        if (urlPath.endsWith('/knowledge/get')) {
          const item = itemByRef(body.ref);
          const bytes = Buffer.from(`body of ${item.ref}`, 'utf8');
          return send(200, {
            protocol_version: 2,
            status: 'content',
            content_base64: bytes.toString('base64'),
            sha256: sha256(bytes),
            offset: 0,
            byteLength: bytes.length,
            totalBytes: bytes.length,
            truncated: false,
            contentKind: 'docs',
            compartment: stubCompartment(item),
            category: item.category,
            retrieval: { status: 'complete', reasons: [] },
          });
        }

        if (urlPath.includes('/knowledge/write')) {
          const op = String(body.op || (urlPath.endsWith('/propose') ? 'propose' : 'preview'));
          const pid = String(body.proposal_id || crypto.randomUUID());
          if (op === 'propose') {
            const bytes = Buffer.from('Project-scoped content.', 'utf8');
            // The governor resolves the named Project (S0a write allow-list probe); default P_OWNED.
            const named = body.target && typeof body.target === 'object' && (body.target as any).kind === 'project'
              ? String((body.target as any).id) : P_OWNED;
            const comp = { id: named, label: 'Project Owned', kind: 'project' };
            return send(200, {
              protocol_version: 1,
              status: 'proposed',
              proposal_id: pid,
              preview_digest: sha256(bytes),
              expires_at: new Date(Date.now() + 540_000).toISOString(),
              content_base64: bytes.toString('base64'),
              content_sha256: sha256(bytes),
              byte_length: bytes.length,
              target: { compartment: comp },
              resolved_target: { kind: 'project', stable_id: named },
              audience: {
                rule: 'intersection',
                relayhall: { compartment: comp, readers: { accounts: ['fixture account'], groups: 0 }, owner_only: false },
                knowledge_fabric: { class: 'project:fixture', sentence: 'fixture audience sentence' },
                basis: { implicit: 'Project Owned', declared: 0, resolved: 0, unresolved: 0 },
                writers: 'fixture governor',
              },
              expected_revision: 'absent',
              snapshot: { generation: 7 },
            });
          }
        }

        return send(404, { error: 'not_found' });
      });
    });
    stubServer.listen(0, '0.0.0.0', () => {
      stubPort = (stubServer.address() as { port: number }).port;
      const realDial = dialClient.dialKnowledgeSource;
      jest.spyOn(dialClient, 'dialKnowledgeSource').mockImplementation(async (opts: any) => {
        try {
          return await realDial({ ...opts, trustAnchors: [cert.cert] });
        } catch (err) {
          console.error('SPY_DIAL_ERR', err);
          throw err;
        }
      });
      resolve();
    });
  });
}

beforeAll(async () => {
  const probe = await pool.query('SELECT current_database() AS db');
  expect(String(probe.rows[0].db)).toBe(TEST_DB_NAME);
  cliHome = fs.mkdtempSync(path.join(os.tmpdir(), 'k2-cli-home-'));
  stubHost = firstExternalIpv4();
  await startStub();
  process.env.RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS = JSON.stringify({ [CHANNEL_REF]: { bearer: STUB_BEARER } });

  await new Promise<void>((resolve) => { server = buildApp().listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  const memberId = await makeHuman('member');
  const ownerId = await makeHuman('owner');
  const groupMemberId = await makeHuman('group-member');
  const roleMemberId = await makeHuman('role-member');
  const outsiderId = await makeHuman('outsider');
  const expiredMemberId = await makeHuman('expired-member');
  const useOnlyMemberId = await makeHuman('use-only-member');
  const unexpProjMemberId = await makeHuman('unexp-proj-member');
  const adminOwnerId = await makeHuman('hidden-owner');

  P_GRANTED = await makeProject('k2-granted', adminOwnerId);
  P_OWNED = await makeProject('k2-owned', ownerId);
  P_GROUP_GRANT = await makeProject('k2-group-grant', adminOwnerId);
  const gShare = await insertGroupRow(pool, { name: `k2-share-group-${tag()}` });
  const gOwn = await insertGroupRow(pool, { name: `k2-own-group-${tag()}` });
  P_GROUP_OWN = await makeProject('k2-group-own', gOwn);
  P_ROLE = await makeProject('k2-role', adminOwnerId);
  P_HIDDEN = await makeProject('k2-hidden', adminOwnerId);
  P_UNEXPORTED = await makeProject('k2-unexported', unexpProjMemberId);
  P_OWNED_UNEXPORTED = await makeProject('k2-owned-unexported', ownerId);

  const gGrantRow = await pool.query(
    `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, expires_at)
     VALUES ('principal', $1, 'project', $2, 'read', now() + interval '30 days') RETURNING id`,
    [memberId, P_GRANTED],
  );
  P_GRANTED_GRANT_ID = String(gGrantRow.rows[0].id);

  await pool.query(`INSERT INTO group_members (group_id, account_principal_id, source) VALUES ($1, $2, 'local')`, [gShare, groupMemberId]);
  await pool.query(`INSERT INTO group_members (group_id, account_principal_id, source) VALUES ($1, $2, 'local')`, [gOwn, groupMemberId]);
  await pool.query(
    `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, expires_at)
     VALUES ('group', $1, 'project', $2, 'read', now() + interval '30 days')`,
    [gShare, P_GROUP_GRANT],
  );

  await pool.query(
    `INSERT INTO object_role_grants (object_type, object_id, subject_type, subject_id, role, granted_by_principal_id)
     VALUES ('project', $1, 'account', $2, 'user', $3)`,
    [P_ROLE, roleMemberId, adminOwnerId],
  );

  // Expired grant & use-only grant must NOT confer K2 coverage
  await pool.query(
    `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, expires_at)
     VALUES ('principal', $1, 'project', $2, 'read', now() - interval '1 day')`,
    [expiredMemberId, P_GRANTED],
  );
  await pool.query(
    `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, expires_at)
     VALUES ('principal', $1, 'project', $2, 'use', now() + interval '30 days')`,
    [useOnlyMemberId, P_GRANTED],
  );

  S_EXPORTED = await makeSource(`k2-exported-${tag()}`);
  S_UNEXPORTED = await makeSource(`k2-unexported-${tag()}`);

  recordLifecycleSelection({
    enabled: true,
    sourceId: S_EXPORTED,
    sourceConfigVersion: 'v1',
    expectedServiceRevision: 'rev-1',
    issuer: 'core',
    actorRef: 'core',
    accountIds: [memberId, ownerId, groupMemberId, roleMemberId, expiredMemberId, useOnlyMemberId, unexpProjMemberId],
    projectIds: [P_GRANTED, P_OWNED, P_GROUP_GRANT, P_GROUP_OWN, P_ROLE, P_HIDDEN],
    projectGrants: [],
    personalConsents: [],
    keyRef: 'file:/nonexistent',
    kid: 'k',
    outputPath: '/nonexistent/a',
    generationPath: '/nonexistent/b',
  });

  // S0a controls: a service-covered reader (direct read grant on the source) and the board probe Reports.
  const serviceReaderId = await makeHuman('service-reader');
  await pool.query(
    `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, expires_at)
     VALUES ('principal', $1, 'service', $2, 'read', now() + interval '30 days')`,
    [serviceReaderId, S_EXPORTED],
  );
  SERVICE_READER = await sessionFor('service-reader', serviceReaderId);
  BOARD_ID = String((await pool.query(`SELECT id FROM services WHERE slug = 'board'`)).rows[0].id);
  REPORT_READABLE = String((await pool.query(
    `INSERT INTO reports (title, content, author, author_principal_id, project_id, visibility, status)
     VALUES ($1, 'S0a board probe: a Report its author can read.', 'member', $2, $3, 'private', 'active') RETURNING id`,
    [`${BOARD_PROBE} readable`, memberId, P_GRANTED],
  )).rows[0].id);
  REPORT_UNREADABLE = String((await pool.query(
    `INSERT INTO reports (title, content, author, author_principal_id, project_id, visibility, status)
     VALUES ($1, 'S0a board probe: a Report the member cannot read.', 'hidden-owner', $2, $3, 'private', 'active') RETURNING id`,
    [`${BOARD_PROBE} unreadable`, adminOwnerId, P_HIDDEN],
  )).rows[0].id);

  MEMBER = await sessionFor('member', memberId);
  OWNER = await sessionFor('owner', ownerId);
  GROUP_MEMBER = await sessionFor('group-member', groupMemberId);
  ROLE_MEMBER = await sessionFor('role-member', roleMemberId);
  OUTSIDER = await sessionFor('outsider', outsiderId);
  EXPIRED_MEMBER = await sessionFor('expired-member', expiredMemberId);
  USE_ONLY_MEMBER = await sessionFor('use-only-member', useOnlyMemberId);
  UNEXPORTED_PROJECT_MEMBER = await sessionFor('unexp-proj-member', unexpProjMemberId);

  CONNECTOR_SCOPED = await connectorOf(
    'conn-scoped',
    memberId,
    [
      { resourceType: 'service', selectorForm: 'exact', selectorIds: [S_EXPORTED], verbs: ['read'] },
      { resourceType: 'project', selectorForm: 'exact', selectorIds: [P_GRANTED], verbs: ['read'] },
    ],
    ['knowledge-sources:read', 'knowledge-contents:read', 'projects:read', 'tasks:read', 'services:read'],
  );
  CONNECTOR_NO_SERVICE = await connectorOf(
    'conn-no-service',
    memberId,
    [{ resourceType: 'project', selectorForm: 'exact', selectorIds: [P_GRANTED], verbs: ['read'] }],
    ['knowledge-sources:read', 'knowledge-contents:read', 'projects:read', 'services:read'],
  );

  const memberConnectorParent = await connectorOf(
    'conn-parent',
    memberId,
    'parent',
    ['knowledge-sources:read', 'knowledge-contents:read', 'knowledge-contents:write', 'projects:read', 'tasks:read', 'services:read'],
  );
  AGENT_WITH_SCOPE = await agentOf('agent-with-scope', memberConnectorParent, ['knowledge-contents:read', 'knowledge-contents:write']);
  AGENT_NO_SCOPE = await agentOf('agent-no-scope', memberConnectorParent, ['tasks:read']);
});

afterAll(async () => {
  jest.restoreAllMocks();
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  if (stubServer) await new Promise<void>((resolve) => stubServer.close(() => resolve()));
  await pool.end();
  if (cliHome) fs.rmSync(cliHome, { recursive: true, force: true });
});

describe('PAK M K2 live PG16 Project-derived source coverage', () => {
  it('exposes S_EXPORTED with basis=project to human/group/role Project readers & scoped Connector without manual service:read grant', async () => {
    for (const caller of [MEMBER, OWNER, GROUP_MEMBER, ROLE_MEMBER, CONNECTOR_SCOPED]) {
      const res = await call(caller, 'GET', '/knowledge-sources');
      expect({ who: caller.label, status: res.status }).toEqual({ who: caller.label, status: 200 });
      const ids = (res.json.sources as any[]).map((s) => s.id);
      expect(ids).toContain(S_EXPORTED);
      expect(ids).not.toContain(S_UNEXPORTED);
      expect(res.text).not.toContain(P_HIDDEN); expect(res.text).not.toContain(P_UNEXPORTED);
      const entry = (res.json.sources as any[]).find((s) => s.id === S_EXPORTED);
      expect(entry.usableBecause.some((r: any) => r.basis === 'project')).toBe(true);
    }

    // Group member sees both group-granted and group-owned Projects
    const grpRes = await call(GROUP_MEMBER, 'GET', '/knowledge-sources');
    const grpEntry = (grpRes.json.sources as any[]).find((s) => s.id === S_EXPORTED);
    const grpProjIds = grpEntry.usableBecause.filter((r: any) => r.basis === 'project').map((r: any) => r.projectId);
    expect(grpProjIds).toEqual(expect.arrayContaining([P_GROUP_GRANT, P_GROUP_OWN]));

    // Denied principals NEVER receive K2 coverage
    for (const denied of [OUTSIDER, EXPIRED_MEMBER, USE_ONLY_MEMBER, UNEXPORTED_PROJECT_MEMBER, CONNECTOR_NO_SERVICE]) {
      const res = await call(denied, 'GET', '/knowledge-sources');
      expect(res.status).toBe(200);
      const ids = (res.json.sources as any[]).map((s) => s.id);
      expect(ids).not.toContain(S_EXPORTED);
      expect(ids).not.toContain(S_UNEXPORTED);
    }
  });

  it('refuses Project-derived coverage for Agents (both with and without knowledge-contents:read scope)', async () => {
    for (const agent of [AGENT_WITH_SCOPE, AGENT_NO_SCOPE]) {
      const search = await call(agent, 'POST', '/knowledge-queries', {
        protocol_version: 2,
        q: 'architecture',
        sources: [S_EXPORTED],
      });
      if (agent.label === 'agent-no-scope') {
        expect(search.status).toBe(403);
      } else {
        expect(search.status).toBe(200);
        expect(search.json.coverage.consulted).toEqual([]);
        expect(search.json.groups).toEqual([]);
      }

      const mcpRes = await mcpCall(agent.token!, 'relayhall_knowledge_access_get', {});
      expect(mcpRes.text).not.toContain(S_EXPORTED);
    }
  });

  const searchTitles = (answer: Answer, sourceId: string): string[] =>
    ((answer.json?.groups ?? []) as any[]).filter((g) => g.sourceId === sourceId).flatMap((g) => g.results.map((r: any) => r.title));
  const handleFor = (item: StubItem): string => sealKnowledgeHandle({
    s: S_EXPORTED, dv: 1, c: item.comp, r: item.ref, f: { version: 2, kinds: ['docs'] },
  });
  const ALL_TITLES = STUB_ITEMS.map((item) => item.title);

  it('S0a before S0b (no placement on the wire): a Project-only caller gets NOTHING from the relayed source; a service-covered caller is unaffected', async () => {
    placementMode = 'absent';
    // Control: the stub really releases every item, the shared-area attachment included.
    const control = await call(SERVICE_READER, 'POST', '/knowledge-queries', { protocol_version: 2, limitPerSource: 20, q: 'architecture', sources: [S_EXPORTED] });
    expect(control.status).toBe(200);
    expect(searchTitles(control, S_EXPORTED).sort()).toEqual([...ALL_TITLES].sort());

    for (const caller of [MEMBER, CONNECTOR_SCOPED]) {
      const search = await call(caller, 'POST', '/knowledge-queries', { protocol_version: 2, limitPerSource: 20, q: 'architecture', sources: [S_EXPORTED] });
      expect({ who: caller.label, status: search.status, titles: searchTitles(search, S_EXPORTED) }).toEqual({ who: caller.label, status: 200, titles: [] });
    }
    // The TST probe's first half: the shared-area attachment is not returned, and its sealed handle is concealed.
    for (const item of STUB_ITEMS) {
      const got = await call(MEMBER, 'GET', `/knowledge-contents?handle=${encodeURIComponent(handleFor(item))}`);
      expect({ ref: item.ref, concealed: [403, 404].includes(got.status) }).toEqual({ ref: item.ref, concealed: true });
      expect(got.text).not.toContain(`body of ${item.ref}`);
    }
    const listed = await call(MEMBER, 'GET', `/knowledge-notes?sourceId=${S_EXPORTED}`);
    expect(listed.status).toBe(200);
    expect(listed.json.notes).toEqual([]);
    const links = await call(MEMBER, 'GET', `/knowledge-contents/links?handle=${encodeURIComponent(handleFor(STUB_ITEMS[0]))}`);
    expect([403, 404]).toContain(links.status);
    // Same answers through MCP for the Project-only Connector.
    await mcpCall(CONNECTOR_SCOPED.token!, 'relayhall_brief_compile', { session: true });
    const mcpSearch = await mcpCall(CONNECTOR_SCOPED.token!, 'relayhall_knowledge_source_search', { q: 'architecture', sources: [S_EXPORTED] });
    expect({ isError: mcpSearch.isError, text: mcpSearch.isError ? mcpSearch.text : 'ok' }).toEqual({ isError: false, text: 'ok' });
    for (const title of ALL_TITLES) expect(mcpSearch.text).not.toContain(title);
  });

  it('S0a with S0b placement: a Project-only caller gets only its matched Project items (REST, MCP), every other compartment refused', async () => {
    placementMode = 'present';
    try {
      const control = await call(SERVICE_READER, 'POST', '/knowledge-queries', { protocol_version: 2, limitPerSource: 20, q: 'architecture', sources: [S_EXPORTED] });
      expect(searchTitles(control, S_EXPORTED).sort()).toEqual([...ALL_TITLES].sort());
      // The placement keys are read, never forwarded.
      expect(control.text).not.toContain('"kind":"project"');

      const search = await call(MEMBER, 'POST', '/knowledge-queries', { protocol_version: 2, limitPerSource: 20, q: 'architecture', sources: [S_EXPORTED] });
      expect(search.status).toBe(200);
      expect(searchTitles(search, S_EXPORTED)).toEqual(MATCHED_TITLES);
      expect(search.text).not.toContain(P_GRANTED);

      // Asking for a refused category by name does not reopen it.
      for (const category of ['kf:private', 'kf:shared', 'kf:source', 'kf:public']) {
        const named = await call(MEMBER, 'POST', '/knowledge-queries', { protocol_version: 2, limitPerSource: 20, q: 'x', sources: [S_EXPORTED], categories: [category] });
        expect({ category, titles: searchTitles(named, S_EXPORTED) }).toEqual({ category, titles: [] });
      }
      // kf:attachment passes only by compartment: the matched Project's attachment, never the shared-area one.
      const attachments = await call(MEMBER, 'POST', '/knowledge-queries', { protocol_version: 2, limitPerSource: 20, q: 'file', sources: [S_EXPORTED], categories: ['kf:attachment'] });
      expect(searchTitles(attachments, S_EXPORTED)).toEqual(['Project Attachment']);

      // GET: one row per compartment kind.
      for (const item of STUB_ITEMS) {
        const got = await call(MEMBER, 'GET', `/knowledge-contents?handle=${encodeURIComponent(handleFor(item))}`);
        const admitted = MATCHED_TITLES.includes(item.title);
        expect({ ref: item.ref, admitted: got.status === 200 }).toEqual({ ref: item.ref, admitted });
        if (!admitted) expect(got.text).not.toContain(`body of ${item.ref}`);
      }

      const listed = await call(MEMBER, 'GET', `/knowledge-notes?sourceId=${S_EXPORTED}`);
      expect(listed.status).toBe(200);
      expect(listed.json.notes.map((n: any) => n.title)).toEqual(['Project Architecture Note']);

      const links = await call(MEMBER, 'GET', `/knowledge-contents/links?handle=${encodeURIComponent(handleFor(STUB_ITEMS[0]))}`);
      expect(links.status).toBe(200);
      expect(links.json.links.map((l: any) => l.title)).toEqual(['Project Runbook']);
      const personalLinks = await call(MEMBER, 'GET', `/knowledge-contents/links?handle=${encodeURIComponent(handleFor(itemByRef(NOTE_PRIV_REF)))}`);
      expect([403, 404]).toContain(personalLinks.status);
      expect(personalLinks.text).not.toContain('Secret Personal Note');

      await mcpCall(CONNECTOR_SCOPED.token!, 'relayhall_brief_compile', { session: true });
      const mcpSearch = await mcpCall(CONNECTOR_SCOPED.token!, 'relayhall_knowledge_source_search', { q: 'architecture', sources: [S_EXPORTED] });
      expect({ isError: mcpSearch.isError, text: mcpSearch.isError ? mcpSearch.text : 'ok' }).toEqual({ isError: false, text: 'ok' });
      for (const title of MATCHED_TITLES) expect(mcpSearch.text).toContain(title);
      for (const title of ALL_TITLES.filter((t) => !MATCHED_TITLES.includes(t))) expect(mcpSearch.text).not.toContain(title);
      const mcpGet = await mcpCall(CONNECTOR_SCOPED.token!, 'relayhall_knowledge_source_get', { handle: handleFor(itemByRef('attachment:shared-area-file')) });
      expect(mcpGet.text).not.toContain('body of attachment:shared-area-file');
    } finally {
      placementMode = 'absent';
    }
  });

  it('the board source is not narrowed: a Project-only caller finds a Report it can read through the board, and not one it cannot', async () => {
    const sources = await call(MEMBER, 'GET', '/knowledge-sources');
    const board = (sources.json.sources as any[]).find((s) => s.id === BOARD_ID);
    expect(board).toBeDefined();
    expect(board.usableBecause.map((r: any) => r.basis)).toEqual(expect.arrayContaining(['project']));
    expect(board.usableBecause.some((r: any) => r.basis !== 'project')).toBe(false);

    const search = await call(MEMBER, 'POST', '/knowledge-queries', { protocol_version: 2, limitPerSource: 20, q: BOARD_PROBE, sources: [BOARD_ID], kinds: ['docs'] });
    expect(search.status).toBe(200);
    const titles = searchTitles(search, BOARD_ID);
    expect(titles).toContain(`${BOARD_PROBE} readable`);
    expect(titles).not.toContain(`${BOARD_PROBE} unreadable`);
    expect(search.text).not.toContain(REPORT_UNREADABLE);
    const hit = (search.json.groups as any[]).find((g) => g.sourceId === BOARD_ID).results.find((r: any) => r.title === `${BOARD_PROBE} readable`);
    const got = await call(MEMBER, 'GET', `/knowledge-contents?handle=${encodeURIComponent(hit.handle)}`);
    expect(got.status).toBe(200);
    expect(REPORT_READABLE).toBeTruthy();
  });

  it('the write door admits a Project-only propose only into a matched Project', async () => {
    // OWNER reaches S_EXPORTED through P_OWNED; P_OWNED_UNEXPORTED is OWNER's own Project but not in the export.
    const outside = await call(OWNER, 'POST', '/knowledge-writes/propose', {
      source: S_EXPORTED, title: 'Outside Note', content: 'Should fail.', tags: [], target: { projectId: P_OWNED_UNEXPORTED },
    });
    expect(outside.status).toBe(403);
    const inside = await call(OWNER, 'POST', '/knowledge-writes/propose', {
      source: S_EXPORTED, title: 'Inside Note', content: 'Project-scoped content.', tags: [], target: { projectId: P_OWNED },
    });
    expect(inside.status).toBe(200);
  });

  it('allows Project-targeted write propose for Project owner without service grant while refusing read-only/personal/shared/public/agent writes', async () => {
    const projectPropose = await call(OWNER, 'POST', '/knowledge-writes/propose', {
      source: S_EXPORTED,
      title: 'Project Write Note',
      content: 'Project-scoped content.',
      tags: [],
      target: { projectId: P_OWNED },
    });
    expect(projectPropose.status).toBe(200);
    expect(projectPropose.json.result?.status).toBe('proposed');

    // Read-only project grantee still fails closed on Project writes (K3)
    const readOnlyWrite = await call(MEMBER, 'POST', '/knowledge-writes/propose', {
      source: S_EXPORTED,
      title: 'Read-only Blocked Note',
      content: 'Should fail.',
      tags: [],
      target: { projectId: P_GRANTED },
    });
    expect(readOnlyWrite.status).toBe(403);

    for (const forbiddenTarget of [
      'personal',
      'shared',
      'public',
      'default',
    ]) {
      const denied = await call(OWNER, 'POST', '/knowledge-writes/propose', {
        source: S_EXPORTED,
        title: 'Blocked Note',
        content: 'Should fail.',
        tags: [],
        target: forbiddenTarget,
      });
      expect(denied.status).toBe(403);
    }

    const agentWrite = await call(AGENT_WITH_SCOPE, 'POST', '/knowledge-writes/propose', {
      source: S_EXPORTED,
      title: 'Agent Blocked Write',
      content: 'Agents need explicit service grant.',
      tags: [],
      target: { projectId: P_GRANTED },
    });
    expect(agentWrite.status).toBe(403);
  });

  it('preserves ChangeRequestService.knowledgeSetHolds=false, protects Project grant in GrantEffectService, and matches MCP/CLI/AccessMap', async () => {
    // 1. ChangeRequestService.knowledgeSetHolds keeps projectArm=false so Project-only user can still request durable service:read
    const holds = await changeRequestService.knowledgeSetHolds(MEMBER.accountId, S_EXPORTED);
    expect(holds).toBe(false);
    const defaultSel = await authorizationRepository.selectorCoveredIds(
      {
        principalId: MEMBER.accountId,
        handle: MEMBER.label,
        role: 'user',
        scopes: ['knowledge-sources:read'],
        authenticated: true,
      },
      'service',
      [S_EXPORTED],
    );
    expect(defaultSel.has(S_EXPORTED)).toBe(false);

    // 2. GrantEffectService marks P_GRANTED read grant as effective because removing it drops S_EXPORTED coverage
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const effect = await grantEffectService.checkExisting(
        {
          id: P_GRANTED_GRANT_ID,
          granteeType: 'principal',
          granteeId: MEMBER.accountId,
          resourceType: 'project',
          resourceId: P_GRANTED,
          verb: 'read',
        },
        client,
      );
      expect(effect.verdict).toBe('effective');
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }

    // 3. CLI & MCP match REST for CONNECTOR_SCOPED
    const cliOut = await cli(CONNECTOR_SCOPED.token!, ['knowledge-access', '--json']);
    expect(cliOut.code).toBe(0);
    expect(cliOut.stdout).toContain(S_EXPORTED);
    const mcpOut = await mcpCall(CONNECTOR_SCOPED.token!, 'relayhall_knowledge_access_get', {});
    expect(mcpOut.isError).toBe(false);
    expect(mcpOut.text).toContain(S_EXPORTED);
  });
});
