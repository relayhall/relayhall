/**
 * Card 9b30eb36 (ATT-B3) — Attach and link on Task, Project and Knowledge pages:
 * Full read-path census, linker authorization check, byte-identical
 * unavailability ("a file you cannot open") across unreadable/retired/erased,
 * zero core DB content-derived columns, and oracle-free sha256 resolve.
 *
 * Connects to `RELAYHALL_TEST_DB_URL` and FAILS (never skips) without it.
 */

/* eslint-disable @typescript-eslint/no-var-requires */

import http from 'http';
import crypto from 'crypto';
import os from 'os';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required: knowledgeDocumentAttachmentCensusLive requires a disposable PostgreSQL.');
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

const CHANNEL_REF = 'att-b3-stub/core';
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
    testpepper: Buffer.alloc(32, 23).toString('base64'),
  }),
  RELAYHALL_TELEMETRY_ACTIVE_PEPPER: process.env.RELAYHALL_TELEMETRY_ACTIVE_PEPPER || 'testpepper',
});

import type { StoredDocumentStatus } from './support/knowledgeWriteStubSource';
const express = require('express');
const { pool } = require('../db/connection');
const { registerProtectedRoutes } = require('../routeRegistry');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const { apiErrorHandler } = require('../utils/apiErrors');
const { jsonBodyOptions } = require('../utils/jsonBodyTypes');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { principalService } = require('../services/PrincipalService');
const { grantService } = require('../services/GrantService');
const { knowledgeAssertionJwks } = require('../services/KnowledgeAssertionSigner');
const { WebhookService } = require('../services/WebhookService');
const dialClient = require('../services/KnowledgeDialClient');
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');
const { KnowledgeWriteStubSource } = require('./support/knowledgeWriteStubSource');

jest.setTimeout(120_000);

const tag = () => 'attb3-' + crypto.randomBytes(5).toString('hex');
const sha256 = (data: Buffer | string) => crypto.createHash('sha256').update(data).digest('hex');
const SYSTEM_ACTOR = { handle: 'system-test', authMethod: 'system' as const };
const UNAVAILABLE_PHRASE = 'a file you cannot open';

function firstExternalIpv4(): string | null {
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && !entry.internal) return entry.address;
    }
  }
  return null;
}

const STUB = new KnowledgeWriteStubSource('att-b3-stub');

let server: http.Server;
let origin: string;

interface Caller {
  label: string;
  principalId: string;
  headers: Record<string, string>;
}
interface Answer { status: number; json: any; text: string }

async function call(who: Caller, method: string, routePath: string, body?: unknown): Promise<Answer> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', ...who.headers };
  if (method === 'POST') headers['Idempotency-Key'] = `b3-${crypto.randomUUID()}`;
  const response = await fetch(`${origin}${routePath}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: response.status, json, text };
}

async function mcpCall(who: Caller, name: string, args: Record<string, unknown>): Promise<any> {
  const res = await fetch(`${origin}${MCP_ROUTE_PATH}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...who.headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const text = await res.text();
  return { status: res.status, text, json: (() => { try { return JSON.parse(text); } catch { return null; } })() };
}

async function streamDocumentPropose(
  who: Caller,
  bytes: Buffer,
  meta: Record<string, unknown>,
): Promise<Answer> {
  const url = new URL(`${origin}/knowledge-writes/documents/propose`);
  const metaHeader = Buffer.from(JSON.stringify(meta), 'utf8').toString('base64url');
  return new Promise<Answer>((resolve, reject) => {
    const req = http.request(url, {
      method: 'PUT',
      headers: {
        ...who.headers,
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(bytes.length),
        'X-RH-Document-Sha256': sha256(bytes),
        'X-RH-Document-Meta': metaHeader,
      },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json: any = null;
        try { json = JSON.parse(text); } catch { json = null; }
        resolve({ status: res.statusCode ?? 0, json, text });
      });
    });
    req.on('error', reject);
    req.end(bytes);
  });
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

async function makeMcpConnector(parentPrincipalId: string, label: string, scopes: string[]): Promise<Caller> {
  const res = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', $2, $3, $4::jsonb) RETURNING id::text AS id`,
    [`${label}-${tag()}`, parentPrincipalId, `ATT-B3 MCP ${label}`, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
  );
  const principalId = String(res.rows[0].id);
  const issued = await principalService.issueCredential({ principalId, scopes, transport: 'any' }, SYSTEM_ACTOR);
  const caller: Caller = { label, principalId, headers: { Authorization: `Bearer ${issued.fullKey}` } };
  const brief = await call(caller, 'POST', '/principals/me/brief', {});
  expect(brief.status).toBe(200);
  return caller;
}

async function assignServiceSelector(principalId: string, serviceId: string): Promise<void> {
  const profile = await pool.query(
    'INSERT INTO access_profiles (name, description) VALUES ($1, $2) RETURNING id',
    [`attb3-src-${tag()}`, 'ATT-B3 knowledge selector'],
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

let ROOT: Caller;
let READER: Caller;
let NON_READER: Caller;
let READER_MCP: Caller;
let NON_READER_MCP: Caller;
let SOURCE_ID: string;
let PROJECT_ID: string;
let PHASE_ID: string;
let TASK_ID: string;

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

  const app = express();
  app.use(express.json(jsonBodyOptions));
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

  ROOT = await makeHumanSession('admin', 'b3-root');
  READER = await makeHumanSession('user', 'b3-reader');
  NON_READER = await makeHumanSession('user', 'b3-nonreader');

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
          maxBytes: 4 * 1024 * 1024,
          mediaTypes: ['application/pdf', 'text/plain', 'text/markdown', 'image/png'],
          digestion: { ocr: true, captions: false, layout: 'docling' },
        },
      },
    },
  };
  const service = await pool.query(
    `INSERT INTO services (slug, name, description, kind, status, runtime_mode,
                           knowledge_query_endpoint, knowledge_get_endpoint, knowledge_write_endpoint,
                           knowledge_claims_mode, knowledge_subject_mode, knowledge_allowed_networks,
                           knowledge_core_credential_ref, current_descriptor_version)
     VALUES ($1, 'ATT-B3 Doc Vault', '', 'service', 'published', 'direct',
             $2, $3, $4, 'asserted', 'pairwise', $5::text[], $6, 1)
     RETURNING id`,
    [
      `b3-doc-source-${tag()}`,
      STUB.url('/search'),
      STUB.url('/get'),
      STUB.url('/write'),
      [`${STUB.host}/32`],
      CHANNEL_REF,
    ],
  );
  SOURCE_ID = String(service.rows[0].id);
  STUB.sourceId = SOURCE_ID;
  await pool.query(
    `INSERT INTO service_descriptor_versions (service_id, version, descriptor, content_hash)
     VALUES ($1, 1, $2::jsonb, $3)`,
    [SOURCE_ID, JSON.stringify(descriptor), sha256(JSON.stringify(descriptor))],
  );

  for (const who of [ROOT, READER, NON_READER]) {
    await assignServiceSelector(who.principalId, SOURCE_ID);
  }
  const mcpScopes = ['tasks:read', 'tasks:write', 'projects:read', 'projects:write', 'knowledge-contents:read'];
  READER_MCP = await makeMcpConnector(READER.principalId, 'b3-reader-mcp', mcpScopes);
  NON_READER_MCP = await makeMcpConnector(NON_READER.principalId, 'b3-nonreader-mcp', mcpScopes);

  const p1 = await call(READER, 'POST', '/projects', { name: `ATT-B3 Proj ${tag()}` });
  expect(p1.status).toBe(201);
  PROJECT_ID = String(p1.json.project.id);

  const ph1 = await call(READER, 'POST', '/phases', { projectId: PROJECT_ID, name: `ATT-B3 Phase ${tag()}` });
  expect(ph1.status).toBe(201);
  PHASE_ID = String(ph1.json.phase.id);

  const t1 = await call(READER, 'POST', '/tasks', { title: `ATT-B3 Task ${tag()}`, status: 'todo', project: PROJECT_ID, phaseId: PHASE_ID });
  expect(t1.status).toBe(201);
  TASK_ID = String(t1.json.task.id);

  // Give NON_READER read+write on the Project and Task so they can see both and attempt linking,
  // while the document's private compartment admits ONLY READER.
  await grantService.create({ granteeId: NON_READER.principalId, resourceType: 'project', resourceId: PROJECT_ID, verb: 'read' }, SYSTEM_ACTOR);
  await grantService.create({ granteeId: NON_READER.principalId, resourceType: 'project', resourceId: PROJECT_ID, verb: 'write' }, SYSTEM_ACTOR);
  await grantService.create({ granteeId: NON_READER.principalId, resourceType: 'task', resourceId: TASK_ID, verb: 'read' }, SYSTEM_ACTOR);
  await grantService.create({ granteeId: NON_READER.principalId, resourceType: 'task', resourceId: TASK_ID, verb: 'write' }, SYSTEM_ACTOR);
});

afterAll(async () => {
  jest.restoreAllMocks();
  await STUB.stop();
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

function assertZeroLeaks(haystack: string, secrets: string[]): void {
  for (const secret of secrets) {
    expect(haystack).not.toContain(secret);
  }
}

describe('ATT-B3 (9b30eb36): attachment linking, read-path census, unavailable byte-identity & sha256 resolve', () => {
  it('enforces linker read check before DB write, stores zero content columns, separates reader vs non-reader across EVERY census path, keeps unreadable/retired/erased byte-identical, and resolves sha256 without an oracle', async () => {
    const secretFilename = 'confidential-roadmap-9b30.pdf';
    const docBytes = Buffer.from(`%PDF-1.4\nSecret Roadmap Payload ${tag()}`, 'utf8');
    const docSha = sha256(docBytes);

    // 1. Upload & commit secret document as READER
    const prop = await streamDocumentPropose(READER, docBytes, {
      media_type: 'application/pdf',
      original_filename: secretFilename,
      target: 'default',
      source: SOURCE_ID,
    });
    expect(prop.status).toBe(200);
    const prev = await call(READER, 'POST', '/knowledge-writes/preview', {
      proposalId: prop.json.result.proposal_id,
      source: SOURCE_ID,
      kind: 'document',
    });
    expect(prev.status).toBe(200);
    const comm = await call(READER, 'POST', '/knowledge-writes/commit', {
      proposalId: prop.json.result.proposal_id,
      previewDigest: prev.json.result.preview_digest,
      expectedRevision: 'absent',
      source: SOURCE_ID,
      kind: 'document',
    });
    expect(comm.status).toBe(200);
    const docHandle = String(comm.json.result.handle);
    expect(docHandle.length).toBeGreaterThan(20);

    // Read status once as READER to bind allowedSubjects strictly to READER's pairwise sub
    const st = await call(READER, 'POST', `/knowledge-sources/${SOURCE_ID}/documents/status`, { handle: docHandle });
    expect(st.status).toBe(200);
    expect(st.json.original_filename).toBe(secretFilename);
    const readerSub = String(STUB.requests.at(-1)!.claims!.sub);
    const docRecord = (Array.from(STUB.documents.values()) as StoredDocumentStatus[]).find((d) => d.sha256 === docSha)!;
    expect(docRecord).toBeDefined();
    docRecord.allowedSubjects = [readerSub];

    const secretStrings = [secretFilename, docSha, docRecord.ref, 'application/pdf'];

    // 2. Linker authorization gate BEFORE any DB write (MUTATION #2 kills here)
    const badTaskLink = await call(NON_READER, 'POST', `/tasks/${TASK_ID}/references`, {
      kind: 'knowledge-document',
      handle: docHandle,
    });
    expect(badTaskLink.status).toBe(404);
    assertZeroLeaks(badTaskLink.text, secretStrings);

    const badProjLink = await call(NON_READER, 'POST', `/projects/${PROJECT_ID}/resources`, {
      kind: 'document',
      details: { handle: docHandle },
    });
    expect(badProjLink.status).toBe(404);
    assertZeroLeaks(badProjLink.text, secretStrings);

    const badMcpTaskLink = await mcpCall(NON_READER_MCP, 'relayhall_task_reference_create', {
      task: TASK_ID,
      kind: 'knowledge-document',
      handle: docHandle,
      idempotencyKey: `b3-mcp-${crypto.randomUUID()}`,
    });
    expect(badMcpTaskLink.status).toBe(200);
    expect(badMcpTaskLink.text).not.toContain('Added Reference');
    assertZeroLeaks(badMcpTaskLink.text, secretStrings);

    const beforeTaskRows = await pool.query('SELECT count(*)::int AS c FROM task_references WHERE task_id = $1', [TASK_ID]);
    const beforeProjRows = await pool.query('SELECT count(*)::int AS c FROM project_resources WHERE project_id = $1', [PROJECT_ID]);
    expect(beforeTaskRows.rows[0].c).toBe(0);
    expect(beforeProjRows.rows[0].c).toBe(0);

    // 3. READER links the document to Task Reference AND Project Resource (available to agents)
    const linkTask = await call(READER, 'POST', `/tasks/${TASK_ID}/references`, {
      kind: 'knowledge-document',
      handle: docHandle,
    });
    expect(linkTask.status).toBe(201);
    expect(linkTask.json.reference.label).toBe(secretFilename);
    expect(linkTask.json.reference.document.status).toBe('readable');
    const taskRefId = String(linkTask.json.reference.id);

    const linkProj = await call(READER, 'POST', `/projects/${PROJECT_ID}/resources`, {
      kind: 'document',
      agentVisibility: 'available',
      details: { handle: docHandle },
    });
    expect(linkProj.status).toBe(201);
    expect(linkProj.json.resource.name).toBe(secretFilename);
    expect(linkProj.json.resource.details.status).toBe('readable');
    expect(linkProj.json.resource.exportPolicy).toBe('installation-only');
    const projResId = String(linkProj.json.resource.id);

    // 4. DB zero-content check
    const rawTaskRow = (await pool.query('SELECT * FROM task_references WHERE id = $1', [taskRefId])).rows[0];
    expect(rawTaskRow.label).toBe('');
    expect(rawTaskRow.target_id).toBeNull();
    expect(rawTaskRow.target_uri).toBeNull();
    expect(rawTaskRow.metadata).toEqual({});
    expect(rawTaskRow.document_source_id).toBe(SOURCE_ID);
    expect(rawTaskRow.document_ref).toBe(docRecord.ref);

    const rawProjRow = (await pool.query('SELECT * FROM project_resources WHERE id = $1', [projResId])).rows[0];
    expect(rawProjRow.name).toBe(`document:${projResId}`);
    expect(rawProjRow.description).toBeNull();
    expect(rawProjRow.details).toEqual({});
    expect(rawProjRow.export_policy).toBe('installation-only');
    expect(rawProjRow.document_source_id).toBe(SOURCE_ID);
    expect(rawProjRow.document_ref).toBe(docRecord.ref);

    // 5. READ-PATH CENSUS (reader vs non-reader across all required doors)
    // 5a. Task read
    const taskReadReader = await call(READER, 'GET', `/tasks/${TASK_ID}`);
    const taskReadNon = await call(NON_READER, 'GET', `/tasks/${TASK_ID}`);
    expect(taskReadReader.status).toBe(200);
    expect(taskReadNon.status).toBe(200);
    assertZeroLeaks(taskReadNon.text, secretStrings);

    // 5b. Reference list (MUTATION #1 kills here)
    const refListReader = await call(READER, 'GET', `/tasks/${TASK_ID}/references`);
    const refListNon = await call(NON_READER, 'GET', `/tasks/${TASK_ID}/references`);
    expect(refListReader.status).toBe(200);
    expect(refListNon.status).toBe(200);
    expect(refListReader.json.references[0].label).toBe(secretFilename);
    expect(refListReader.json.references[0].document.status).toBe('readable');
    expect(refListReader.json.references[0].document.handle).not.toBe(docHandle);
    expect(refListReader.json.references[0].document_ref).toBeUndefined();
    expect(refListNon.json.references[0].label).toBe(UNAVAILABLE_PHRASE);
    expect(refListNon.json.references[0].document).toEqual({ status: 'unavailable', message: UNAVAILABLE_PHRASE });
    assertZeroLeaks(refListNon.text, [...secretStrings, docHandle]);

    // 5c. Task timeline
    const timelineReader = await call(READER, 'GET', `/tasks/${TASK_ID}/timeline`);
    const timelineNon = await call(NON_READER, 'GET', `/tasks/${TASK_ID}/timeline`);
    expect(timelineReader.status).toBe(200);
    expect(timelineNon.status).toBe(200);
    assertZeroLeaks(timelineNon.text, [...secretStrings, docHandle]);

    // 5d. Task Brief
    const taskBriefReader = await call(READER, 'POST', `/tasks/${TASK_ID}/brief`, {});
    const taskBriefNon = await call(NON_READER, 'POST', `/tasks/${TASK_ID}/brief`, {});
    expect(taskBriefReader.status).toBe(200);
    expect(taskBriefNon.status).toBe(200);
    expect(taskBriefReader.text).toContain(secretFilename);
    expect(taskBriefNon.text).toContain(UNAVAILABLE_PHRASE);
    assertZeroLeaks(taskBriefNon.text, [...secretStrings, docHandle]);

    // 5e. Project Brief / Project Awareness
    const projBriefReader = await call(READER, 'POST', `/projects/${PROJECT_ID}/brief`, {});
    const projBriefNon = await call(NON_READER, 'POST', `/projects/${PROJECT_ID}/brief`, {});
    expect(projBriefReader.status).toBe(200);
    expect(projBriefNon.status).toBe(200);
    expect(projBriefReader.text).toContain(secretFilename);
    expect(projBriefNon.text).toContain(UNAVAILABLE_PHRASE);
    assertZeroLeaks(projBriefNon.text, [...secretStrings, docHandle]);

    // 5f. Project context
    const ctxReader = await call(READER, 'GET', `/projects/${PROJECT_ID}/context`);
    const ctxNon = await call(NON_READER, 'GET', `/projects/${PROJECT_ID}/context`);
    expect(ctxReader.status).toBe(200);
    expect(ctxNon.status).toBe(200);
    expect(ctxReader.json.context.resources[0].name).toBe(secretFilename);
    expect(ctxReader.json.context.resources[0].details.status).toBe('readable');
    expect(ctxNon.json.context.resources[0].name).toBe(UNAVAILABLE_PHRASE);
    expect(ctxNon.json.context.resources[0].details).toEqual({ status: 'unavailable', message: UNAVAILABLE_PHRASE });
    assertZeroLeaks(ctxNon.text, [...secretStrings, docHandle]);

    // 5g. Project resource list & single resource get
    const resListReader = await call(READER, 'GET', `/projects/${PROJECT_ID}/resources`);
    const resListNon = await call(NON_READER, 'GET', `/projects/${PROJECT_ID}/resources`);
    const resGetReader = await call(READER, 'GET', `/projects/${PROJECT_ID}/resources/${projResId}`);
    const resGetNon = await call(NON_READER, 'GET', `/projects/${PROJECT_ID}/resources/${projResId}`);
    expect(resListReader.status).toBe(200);
    expect(resListNon.status).toBe(200);
    expect(resGetReader.status).toBe(200);
    expect(resGetNon.status).toBe(200);
    expect(resListReader.json.resources[0].name).toBe(secretFilename);
    expect(resGetReader.json.resource.name).toBe(secretFilename);
    expect(resGetReader.json.resource.document_ref).toBeUndefined();
    expect(resListNon.json.resources[0].name).toBe(UNAVAILABLE_PHRASE);
    expect(resGetNon.json.resource.name).toBe(UNAVAILABLE_PHRASE);
    assertZeroLeaks(resListNon.text, [...secretStrings, docHandle]);
    assertZeroLeaks(resGetNon.text, [...secretStrings, docHandle]);

    // 5h. Event feed & audit & webhooks contain ZERO content-derived document data
    const eventsRoot = await call(ROOT, 'GET', '/events?limit=50');
    expect(eventsRoot.status).toBe(200);
    assertZeroLeaks(eventsRoot.text, [...secretStrings, docHandle]);

    const auditRoot = await call(ROOT, 'GET', '/audit?limit=50');
    expect(auditRoot.status).toBe(200);
    assertZeroLeaks(auditRoot.text, [...secretStrings, docHandle]);

    const webhookSvc = new WebhookService();
    const webhookPayload = webhookSvc.buildPayload(
      { plane: 'external', channelId: 'attb3-wh' },
      [
        {
          cursor: '1',
          name: 'task.reference_added',
          objectType: 'task',
          objectId: TASK_ID,
          occurredAt: new Date().toISOString(),
        },
        {
          cursor: '2',
          name: 'project.resource_created',
          objectType: 'project',
          objectId: PROJECT_ID,
          occurredAt: new Date().toISOString(),
        },
      ],
      new Date().toISOString(),
    );
    assertZeroLeaks(webhookPayload, [...secretStrings, docHandle]);

    const feedAndAuditRows = await pool.query(
      `SELECT (SELECT string_agg(row_to_json(f)::text, ' ') FROM feed_events f) AS feeds,
              (SELECT string_agg(row_to_json(a)::text, ' ') FROM audit_events a) AS audits`,
    );
    assertZeroLeaks(String(feedAndAuditRows.rows[0].feeds ?? ''), [...secretStrings, docHandle]);
    assertZeroLeaks(String(feedAndAuditRows.rows[0].audits ?? ''), [...secretStrings, docHandle]);

    // 5i. Blueprint capture & export skip knowledge-document references and document resources
    const bpCap = await call(READER, 'POST', '/blueprints/capture', {
      phaseId: PHASE_ID,
      projectId: PROJECT_ID,
      name: `ATT-B3 Cap ${tag()}`,
      key: `attb3-${crypto.randomBytes(4).toString('hex')}`,
    });
    expect(bpCap.status).toBe(201);
    const bpId = String(bpCap.json.blueprint.id);
    const bpDraft = await call(READER, 'GET', `/blueprints/${bpId}?version=1`);
    expect(bpDraft.status).toBe(200);
    assertZeroLeaks(bpDraft.text, [...secretStrings, docHandle]);

    const bpSub = await call(READER, 'POST', `/blueprints/${bpId}/versions/1/submit`, {});
    expect(bpSub.status).toBe(200);
    const bpPub = await call(ROOT, 'POST', `/blueprints/${bpId}/versions/1/publish`, {});
    expect(bpPub.status).toBe(200);

    const bpExp = await call(READER, 'GET', `/blueprints/${bpId}/versions/1/export`);
    expect(bpExp.status).toBe(200);
    assertZeroLeaks(bpExp.text, [...secretStrings, docHandle]);

    // 6. Byte-identical unavailability across unreadable, retired, and erased
    const unreadableRefBody = refListNon.text;
    const unreadableResBody = resGetNon.text;

    docRecord.retired = true;
    const retiredRefBody = (await call(READER, 'GET', `/tasks/${TASK_ID}/references`)).text;
    const retiredResBody = (await call(READER, 'GET', `/projects/${PROJECT_ID}/resources/${projResId}`)).text;
    expect(retiredRefBody).toBe(unreadableRefBody);
    expect(retiredResBody).toBe(unreadableResBody);

    docRecord.retired = false;
    docRecord.erased = true;
    const erasedRefBody = (await call(READER, 'GET', `/tasks/${TASK_ID}/references`)).text;
    const erasedResBody = (await call(READER, 'GET', `/projects/${PROJECT_ID}/resources/${projResId}`)).text;
    expect(erasedRefBody).toBe(unreadableRefBody);
    expect(erasedResBody).toBe(unreadableResBody);

    // 7. POST /knowledge-sources/:id/documents/resolve — live readable vs uniform oracle-free 404
    docRecord.erased = false;
    docRecord.retired = false;

    const resolvedExplicit = await call(READER, 'POST', `/knowledge-sources/${SOURCE_ID}/documents/resolve`, { sha256: docSha });
    expect(resolvedExplicit.status).toBe(200);
    expect(resolvedExplicit.json.status).toBe('resolved');
    expect(resolvedExplicit.json.sha256).toBe(docSha);
    expect(resolvedExplicit.json.original_filename).toBe(secretFilename);
    expect(resolvedExplicit.json.handle).not.toBe(docHandle);

    const resolvedByHash = await call(READER, 'POST', '/knowledge-sources/by-hash/documents/resolve', { sha256: docSha });
    expect(resolvedByHash.status).toBe(200);
    expect(resolvedByHash.json.original_filename).toBe(secretFilename);

    const mcpResolved = await mcpCall(READER_MCP, 'relayhall_knowledge_document_resolve', { sha256: `sha256:${docSha}` });
    expect(mcpResolved.status).toBe(200);
    expect(mcpResolved.text).toContain(secretFilename);

    const stripAudit = (r: Answer) => {
      const clone = { ...r.json };
      delete clone.auditRef;
      return { status: r.status, body: clone };
    };
    const absentRes = stripAudit(await call(READER, 'POST', `/knowledge-sources/${SOURCE_ID}/documents/resolve`, { sha256: 'd'.repeat(64) }));
    const unreadableRes = stripAudit(await call(NON_READER, 'POST', `/knowledge-sources/${SOURCE_ID}/documents/resolve`, { sha256: docSha }));
    docRecord.status = 'paused';
    const pausedRes = stripAudit(await call(NON_READER, 'POST', `/knowledge-sources/${SOURCE_ID}/documents/resolve`, { sha256: docSha }));
    docRecord.status = 'published';
    docRecord.retired = true;
    const retiredRes = stripAudit(await call(READER, 'POST', `/knowledge-sources/${SOURCE_ID}/documents/resolve`, { sha256: docSha }));
    docRecord.retired = false;
    docRecord.erased = true;
    const erasedRes = stripAudit(await call(READER, 'POST', `/knowledge-sources/${SOURCE_ID}/documents/resolve`, { sha256: docSha }));

    expect(absentRes.status).toBe(404);
    expect(absentRes.body.code).toBe('not_found');
    expect(unreadableRes).toEqual(absentRes);
    expect(pausedRes).toEqual(absentRes);
    expect(retiredRes).toEqual(absentRes);
    expect(erasedRes).toEqual(absentRes);
  });
});
