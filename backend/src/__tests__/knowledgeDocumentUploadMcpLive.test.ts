/**
 * Card 2ec4a12b (ATT-B11, E1262 §10/§16) — MCP small-file upload tool
 * (`relayhall_knowledge_document_upload`), 4 MiB decoded cap, 6 MiB JSON
 * envelope scoped ONLY to that tool on `/mcp` (1 MiB intact for all other
 * MCP tools and REST JSON routes), mint-only `knowledge-documents:write`
 * Agent enforcement, and zero base64 persistence in telemetry/action/audit/idempotency tables.
 *
 * Connects to `RELAYHALL_TEST_DB_URL` and FAILS (never skips) without it.
 */

/* eslint-disable @typescript-eslint/no-var-requires */

import http from 'http';
import crypto from 'crypto';
import os from 'os';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required: knowledgeDocumentUploadMcpLive requires a disposable PostgreSQL.');
}
const parsed = new URL(TEST_DB_URL);
const TEST_DB_NAME = decodeURIComponent(parsed.pathname.slice(1));
const localDisposable = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)
  && /test|contract|fixture/.test(TEST_DB_NAME);
const ciService = process.env.CI === 'true' && parsed.hostname === 'postgres' && TEST_DB_NAME === 'relayhall_ci';
if (!['postgres:', 'postgresql:'].includes(parsed.protocol)
  || ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod'].includes(TEST_DB_NAME)
  || (!localDisposable && !ciService)) {
  throw new Error('Refusing non-disposable database URL');
}

const CHANNEL_REF = 'att-b11-stub/core';
Object.assign(process.env, {
  DB_HOST: parsed.hostname,
  DB_PORT: parsed.port || '5432',
  DB_NAME: TEST_DB_NAME,
  DB_USER: decodeURIComponent(parsed.username),
  DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test',
  RELAYHALL_SESSIONS: 'on',
  JWT_SECRET: crypto.randomBytes(32).toString('hex'),
  RELAYHALL_KNOWLEDGE_ASSERTION_KEYS: process.env.RELAYHALL_KNOWLEDGE_ASSERTION_KEYS || JSON.stringify({
    'kw-run': (crypto.generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'der' }) as Buffer).toString('base64'),
  }),
  RELAYHALL_KNOWLEDGE_ASSERTION_ACTIVE_KEY: process.env.RELAYHALL_KNOWLEDGE_ASSERTION_ACTIVE_KEY || 'kw-run',
  RELAYHALL_KNOWLEDGE_HANDLE_KEYS: process.env.RELAYHALL_KNOWLEDGE_HANDLE_KEYS || JSON.stringify({
    'kh-run': crypto.randomBytes(32).toString('base64'),
  }),
  RELAYHALL_KNOWLEDGE_HANDLE_ACTIVE_KEY: process.env.RELAYHALL_KNOWLEDGE_HANDLE_ACTIVE_KEY || 'kh-run',
  RELAYHALL_TELEMETRY_PEPPERS: process.env.RELAYHALL_TELEMETRY_PEPPERS || JSON.stringify({
    testpepper: Buffer.alloc(32, 21).toString('base64'),
  }),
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
const { stepUpService } = require('../services/StepUpService');
const { knowledgeAssertionJwks } = require('../services/KnowledgeAssertionSigner');
const dialClient = require('../services/KnowledgeDialClient');
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');
const { KnowledgeWriteStubSource } = require('./support/knowledgeWriteStubSource');

jest.setTimeout(180_000);

const tag = () => 'attb11-' + crypto.randomBytes(5).toString('hex');
const sha256 = (data: Buffer | string) => crypto.createHash('sha256').update(data).digest('hex');
const SYSTEM_ACTOR = { handle: 'system-test', authMethod: 'system' as const };
const key = (prefix: string) => `${prefix}-${crypto.randomUUID()}`;

function firstExternalIpv4(): string | null {
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && !entry.internal) return entry.address;
    }
  }
  return null;
}

const STUB = new KnowledgeWriteStubSource('att-b11-stub');

let server: http.Server;
let origin: string;

interface Caller { label: string; principalId: string; headers: Record<string, string>; token?: string }
interface Answer { status: number; json: any; text: string }

async function call(who: Caller, method: string, routePath: string, body?: unknown, extra: Record<string, string> = {}): Promise<Answer> {
  const response = await fetch(`${origin}${routePath}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...who.headers, ...extra },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: response.status, json, text };
}

async function mcpRaw(token: string, payload: unknown): Promise<{ status: number; json: any; text: string; isError: boolean }> {
  const response = await fetch(`${origin}${MCP_ROUTE_PATH}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(payload),
  });
  const raw = await response.text();
  let json: any = null;
  try { json = JSON.parse(raw); } catch { json = null; }
  const text = String(json?.result?.content?.[0]?.text ?? JSON.stringify(json?.error ?? json ?? raw));
  return {
    status: response.status,
    json,
    text,
    isError: Boolean(json?.result?.isError) || Boolean(json?.error) || response.status >= 400,
  };
}

async function mcp(token: string, name: string, args: Record<string, unknown> = {}) {
  return mcpRaw(token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
}

function parseToolFenceJson(text: string): any {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end < start) throw new Error(`No JSON object in fenced tool output: ${text}`);
  return JSON.parse(text.slice(start, end + 1));
}

async function makeHumanSession(role: 'admin' | 'user', label: string): Promise<Caller> {
  const handle = `${label}-${tag()}`;
  const res = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role)
     VALUES ('human', $1, $1, 'active', $2) RETURNING id::text AS id`,
    [handle, role],
  );
  const principalId = String(res.rows[0].id);
  const minted = await loginSessionService.mint({ principalId });
  return { label, principalId, headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` } };
}

async function assignServiceSelector(principalId: string, serviceId: string): Promise<void> {
  const profile = await pool.query(
    'INSERT INTO access_profiles (name, description) VALUES ($1, $2) RETURNING id',
    [`attb11-src-${tag()}`, 'ATT-B11 knowledge selector'],
  );
  const profileId = String(profile.rows[0].id);
  const version = await pool.query(
    'INSERT INTO access_profile_versions (profile_id, version_number) VALUES ($1, 1) RETURNING id',
    [profileId],
  );
  const versionId = String(version.rows[0].id);
  await pool.query(
    `INSERT INTO access_profile_rules (version_id, resource_type, selector_form, selector_ids, verbs)
     VALUES ($1, 'service', 'exact', $2::uuid[], ARRAY['read'])`,
    [versionId, [serviceId]],
  );
  await pool.query('UPDATE access_profiles SET published_version_id = $1 WHERE id = $2', [versionId, profileId]);
  await pool.query(
    `INSERT INTO access_profile_assignments (profile_id, assignee_type, assignee_id) VALUES ($1, 'principal', $2)`,
    [profileId, principalId],
  );
}

let OWNER: Caller;
let CONNECTOR_DOC: Caller;
let CONNECTOR_NOTE_ONLY: Caller;
let SOURCE_ID: string;
let PROJECT_ID: string;
let TASK_ID: string;

async function makeConnector(label: string, scopes: string[]): Promise<Caller> {
  const principal = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', $2, $3, $4::jsonb) RETURNING id`,
    [`b11-${label}-${tag()}`, OWNER.principalId, `ATT-B11 connector ${label}`, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
  );
  const principalId = String(principal.rows[0].id);
  const issued = await principalService.issueCredential({ principalId, scopes, transport: 'any' }, SYSTEM_ACTOR);
  const caller: Caller = {
    label,
    principalId,
    token: issued.fullKey,
    headers: { Authorization: `Bearer ${issued.fullKey}` },
  };
  const brief = await call(caller, 'POST', '/principals/me/brief', {});
  expect(brief.status).toBe(200);
  return caller;
}

async function mintAgent(requester: Caller, scopes: string[]): Promise<{ principalId: string; token: string; scopes: string[] }> {
  const requested = await call(
    requester,
    'POST',
    '/delegation/agent-mints',
    {
      targetTaskId: TASK_ID,
      requestedScopes: scopes,
      via: 'approval',
      requestedRules: [{ resourceType: 'service', selectorForm: 'exact', selectorIds: [SOURCE_ID], verbs: ['read'] }],
    },
    { 'Idempotency-Key': key('b11-req') },
  );
  expect(requested.status).toBe(202);
  const approvalId = String(requested.json.approval.id);
  const stepUp = await stepUpService.mint(OWNER.principalId, 'approval.decide', approvalId, 'password');
  const approved = await call(OWNER, 'POST', `/approvals/${approvalId}/approve`, { stepUpToken: stepUp.token });
  expect(approved.status).toBe(200);
  const collected = await call(
    requester,
    'POST',
    `/delegation/agent-mints/${approvalId}/collect`,
    {},
    { 'Idempotency-Key': key('b11-col') },
  );
  expect(collected.status).toBe(201);
  const pack = collected.json.pack;
  const brief = await call(
    { label: 'agent-brief', principalId: String(pack.principalId ?? ''), headers: { Authorization: `Bearer ${pack.secretOnce}` } },
    'POST',
    '/principals/me/brief',
    {},
  );
  expect(brief.status).toBe(200);
  return { principalId: String(pack.principalId ?? ''), token: String(pack.secretOnce), scopes };
}

beforeAll(async () => {
  const address = firstExternalIpv4();
  expect(address).not.toBeNull();
  await STUB.start(address as string);
  STUB.bearer = crypto.randomBytes(24).toString('base64url');
  STUB.jwks = knowledgeAssertionJwks().keys;
  process.env.RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS = JSON.stringify({ [CHANNEL_REF]: { bearer: STUB.bearer } });

  const realDial = dialClient.dialKnowledgeSource;
  jest.spyOn(dialClient, 'dialKnowledgeSource').mockImplementation(async (options: any) =>
    realDial({ ...options, trustAnchors: [STUB.certificate.cert] }),
  );
  const realStreamDial = dialClient.dialKnowledgeSourceStream;
  jest.spyOn(dialClient, 'dialKnowledgeSourceStream').mockImplementation(async (options: any) =>
    realStreamDial({ ...options, trustAnchors: [STUB.certificate.cert] }),
  );

  // Match server.ts exact JSON parser split: 1 MiB everywhere, /mcp delegates to mcpRoutes (6 MiB upload + 1 MiB per-tool cap).
  const app = express();
  const standardJsonParser = express.json(jsonBodyOptions);
  app.use((req: any, res: any, next: any) => {
    if (req.path === MCP_ROUTE_PATH || req.path.startsWith(`${MCP_ROUTE_PATH}/`)) {
      next();
      return;
    }
    standardJsonParser(req, res, next);
  });
  app.use(express.urlencoded({ extended: true }));
  app.use(MCP_ROUTE_PATH, mcpRoutes);
  registerProtectedRoutes((mountPath: string, ...handlers: any[]) => {
    app.use(mountPath, authMiddleware, sharedAuthorizationMiddleware, ...handlers);
  });
  app.use(apiErrorHandler);
  server = http.createServer(app);
  server.keepAliveTimeout = 0;
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as any).port}`;

  OWNER = await makeHumanSession('user', 'b11-owner');
  const service = await pool.query(
    `INSERT INTO services (slug, name, description, kind, status, runtime_mode,
                           knowledge_query_endpoint, knowledge_get_endpoint, knowledge_write_endpoint,
                           knowledge_claims_mode, knowledge_subject_mode, knowledge_allowed_networks,
                           knowledge_core_credential_ref, current_descriptor_version)
     VALUES ($1, 'ATT-B11 MCP Doc Vault', '', 'service', 'published', 'direct',
             $2, $3, $4, 'asserted', 'pairwise', $5::text[], $6, 1)
     RETURNING id`,
    [`b11-doc-source-${tag()}`, STUB.url('/search'), STUB.url('/get'), STUB.url('/write'), [`${STUB.host}/32`], CHANNEL_REF],
  );
  SOURCE_ID = String(service.rows[0].id);
  STUB.sourceId = SOURCE_ID;
  const descriptor = {
    options: [],
    knowledgeSource: {
      protocol_version: 2,
      compartment_mode: 'dynamic-opaque',
      categories: ['relaybrain:note-note', 'relaybrain:document', 'relaybrain:document-text'],
      classes: [{ key: 'docs', content: 'docs' }],
      compartments: [],
      notes: { protocol_version: 1, neighbourhood: true, links: true, list: true },
      write: {
        protocol_version: 1,
        kinds: ['note', 'document'],
        door_revision: 2,
        document: {
          maxBytes: 16 * 1024 * 1024,
          mediaTypes: ['application/pdf', 'text/plain', 'text/markdown', 'image/png'],
          digestion: { ocr: true, captions: false, layout: 'docling' },
        },
      },
    },
  };
  await pool.query(
    `INSERT INTO service_descriptor_versions (service_id, version, descriptor, content_hash) VALUES ($1, 1, $2::jsonb, $3)`,
    [SOURCE_ID, JSON.stringify(descriptor), sha256(JSON.stringify(descriptor))],
  );
  await assignServiceSelector(OWNER.principalId, SOURCE_ID);

  const proj = await call(OWNER, 'POST', '/projects', { name: `ATT-B11 Proj ${tag()}` });
  expect(proj.status).toBe(201);
  PROJECT_ID = String(proj.json.project.id);

  const task = await call(OWNER, 'POST', '/tasks', { title: `ATT-B11 Task ${tag()}`, status: 'todo', project: PROJECT_ID });
  expect(task.status).toBe(201);
  TASK_ID = String(task.json.task.id);

  CONNECTOR_DOC = await makeConnector('doc-writer', [
    'tasks:read',
    'projects:read',
    'knowledge-contents:read',
    'knowledge-contents:write',
    'knowledge-documents:write',
  ]);
  CONNECTOR_NOTE_ONLY = await makeConnector('note-only', [
    'tasks:read',
    'knowledge-contents:read',
    'knowledge-contents:write',
  ]);
});

afterAll(async () => {
  jest.restoreAllMocks();
  await STUB.stop();
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

describe('ATT-B11 (2ec4a12b): MCP small-file upload tool & 4 MiB / 6 MiB boundaries', () => {
  it('uploads >1 MiB..4 MiB base64 via relayhall_knowledge_document_upload -> preview -> separate commit, leaving zero base64 in persistence tables', async () => {
    const marker = `B11_UNIQUE_MARKER_${crypto.randomBytes(8).toString('hex')}`;
    const rawBytes = Buffer.concat([
      Buffer.from(`${marker} `, 'utf8'),
      Buffer.alloc(2 * 1024 * 1024 - marker.length - 1, 0x42),
    ]);
    const b64 = rawBytes.toString('base64');
    const b64Snippet = b64.slice(0, 64);

    const agent = await mintAgent(CONNECTOR_DOC, ['tasks:read', 'knowledge-documents:write']);

    // Propose via MCP (payload JSON is ~2.79 MB > 1 MiB!)
    const proposeRes = await mcp(agent.token, 'relayhall_knowledge_document_upload', {
      filename: 'small-spec.txt',
      mediaType: 'text/plain',
      sha256: sha256(rawBytes),
      contentBase64: b64,
      source: SOURCE_ID,
    });
    expect({ isError: proposeRes.isError, text: proposeRes.isError ? proposeRes.text : '' }).toEqual({ isError: false, text: '' });
    const propJson = parseToolFenceJson(proposeRes.text);
    expect(propJson.result.byte_length).toBe(rawBytes.byteLength);
    expect(propJson.result.sha256).toBe(sha256(rawBytes));
    expect(propJson.result.target.compartment.kind).toBe('project');

    const proposalId = String(propJson.result.proposal_id);
    const previewDigest = String(propJson.result.preview_digest);
    expect(typeof propJson.result.handle).toBe('undefined');

    // Separate preview + separate commit
    const previewRes = await mcp(agent.token, 'relayhall_knowledge_document_preview', { proposalId, source: SOURCE_ID });
    expect(previewRes.isError).toBe(false);

    const commitRes = await mcp(agent.token, 'relayhall_knowledge_document_commit', {
      proposalId,
      previewDigest,
      expectedRevision: 'absent',
      source: SOURCE_ID,
      idempotencyKey: key('b11-mcp-commit'),
    });
    expect(commitRes.isError).toBe(false);
    const commitJson = parseToolFenceJson(commitRes.text);
    expect(typeof commitJson.result.handle).toBe('string');

    // Exact 4 MiB (4,194,304 bytes -> ~5.59 MiB JSON) also succeeds
    const exact4M = Buffer.alloc(4 * 1024 * 1024, 0x43);
    const exact4MRes = await mcp(CONNECTOR_DOC.token!, 'relayhall_knowledge_document_upload', {
      target: 'personal',
      filename: 'exact-4m.txt',
      mediaType: 'text/plain',
      sha256: sha256(exact4M),
      contentBase64: exact4M.toString('base64'),
      source: SOURCE_ID,
    });
    expect({ isError: exact4MRes.isError, text: exact4MRes.isError ? exact4MRes.text : '' }).toEqual({ isError: false, text: '' });

    // Census check (§16): zero base64 or marker bytes persisted in action log, idempotency, telemetry, or audit tables.
    const tables: Array<[string, string]> = [
      ['mcp_action_log', "SELECT row_to_json(t)::text AS row_txt FROM mcp_action_log t"],
      ['operation_idempotency_records', "SELECT row_to_json(t)::text AS row_txt FROM operation_idempotency_records t"],
      ['knowledge_write_audit', "SELECT row_to_json(t)::text AS row_txt FROM knowledge_write_audit t"],
      ['telemetry_raw_blobs', "SELECT row_to_json(t)::text AS row_txt FROM telemetry_raw_blobs t"],
      ['session_events', "SELECT row_to_json(t)::text AS row_txt FROM session_events t"],
    ];
    for (const [tableName, sql] of tables) {
      const q = await pool.query(sql);
      const leaked = q.rows.filter((r: any) => String(r.row_txt).includes(b64Snippet) || String(r.row_txt).includes(marker));
      expect({ tableName, leakedCount: leaked.length }).toEqual({ tableName, leakedCount: 0 });
    }
  });

  it('refuses >4 MiB decoded with CLI/REST guidance, keeps all other MCP tools & REST routes at 1 MiB, and enforces mint-only scope', async () => {
    const beforeDials = STUB.requests.length;

    // 1. 4 MiB + 1 byte decoded refused BEFORE dialing, pointing to CLI & REST streaming door
    const over4M = Buffer.alloc(4 * 1024 * 1024 + 1, 0x44);
    const tooLargeMcp = await mcp(CONNECTOR_DOC.token!, 'relayhall_knowledge_document_upload', {
      target: 'personal',
      filename: 'too-big.txt',
      mediaType: 'text/plain',
      sha256: sha256(over4M),
      contentBase64: over4M.toString('base64'),
      source: SOURCE_ID,
    });
    expect(tooLargeMcp.isError).toBe(true);
    expect(tooLargeMcp.text).toMatch(/4 MiB/);
    expect(tooLargeMcp.text).toMatch(/relayhall knowledge upload/);
    expect(tooLargeMcp.text).toMatch(/PUT \/knowledge-writes\/documents\/propose/);

    // 2. Another MCP tool over /mcp > 1 MiB is rejected with HTTP 413 PAYLOAD_TOO_LARGE
    const otherMcpOver1M = await mcp(CONNECTOR_DOC.token!, 'relayhall_knowledge_note_propose', {
      title: 'Oversize note attempt',
      content: 'x'.repeat(1_200_000),
      source: SOURCE_ID,
    });
    expect(otherMcpOver1M.status).toBe(413);
    expect(otherMcpOver1M.json?.code).toBe('PAYLOAD_TOO_LARGE');

    // 3. Ordinary REST JSON route > 1 MiB still rejected by standardJsonParser before reaching /tasks
    const restOver1M = await call(OWNER, 'POST', '/tasks', {
      title: 'x'.repeat(1_200_000),
      status: 'todo',
    });
    expect([413, 500]).toContain(restOver1M.status);
    expect(restOver1M.json?.success).toBe(false);
    const createdOversize = await pool.query("SELECT COUNT(*)::int AS cnt FROM tasks WHERE title LIKE 'xxxxxxxxxx%'");
    expect(createdOversize.rows[0].cnt).toBe(0);

    // 4. Scope ceiling: note-only Connector (no knowledge-documents:write) refused before dialing
    const small = Buffer.from('small scope test', 'utf8');
    const noScopeRes = await mcp(CONNECTOR_NOTE_ONLY.token!, 'relayhall_knowledge_document_upload', {
      target: 'personal',
      filename: 'scope-fail.txt',
      mediaType: 'text/plain',
      sha256: sha256(small),
      contentBase64: small.toString('base64'),
      source: SOURCE_ID,
    });
    expect(noScopeRes.isError).toBe(true);
    expect(noScopeRes.text).toContain('knowledge-documents:write');

    // 5. Mint-only: Agent without minted knowledge-documents:write refused even when parent holds it
    const agentNoDocMint = await mintAgent(CONNECTOR_DOC, ['tasks:read', 'knowledge-contents:write']);
    const agentDenied = await mcp(agentNoDocMint.token, 'relayhall_knowledge_document_upload', {
      filename: 'agent-no-mint.txt',
      mediaType: 'text/plain',
      sha256: sha256(small),
      contentBase64: small.toString('base64'),
      source: SOURCE_ID,
    });
    expect(agentDenied.isError).toBe(true);
    expect(agentDenied.text).toContain('knowledge-documents:write');

    expect(STUB.requests.length).toBe(beforeDials);
  });
});
