/**
 * Card 3a4dbcbb (ATT-B1) — Dashboard upload, login-session Task context vouching,
 * destination targets/audiences, `target_mismatch`, and `documents.accounts` hold.
 *
 * Connects to `RELAYHALL_TEST_DB_URL` and FAILS (never skips) without it.
 */

/* eslint-disable @typescript-eslint/no-var-requires */

import http from 'http';
import crypto from 'crypto';
import os from 'os';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required: knowledgeDocumentUploadLive requires a disposable PostgreSQL.');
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

const CHANNEL_REF = 'att-b1-stub/core';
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
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { grantService } = require('../services/GrantService');
const { stepUpService } = require('../services/StepUpService');
const { knowledgeAssertionJwks } = require('../services/KnowledgeAssertionSigner');
const dialClient = require('../services/KnowledgeDialClient');
const { KnowledgeWriteStubSource } = require('./support/knowledgeWriteStubSource');

jest.setTimeout(120_000);

const tag = () => 'attb1-' + crypto.randomBytes(5).toString('hex');
const sha256 = (data: Buffer | string) => crypto.createHash('sha256').update(data).digest('hex');
const SYSTEM_ACTOR = { handle: 'system-test', authMethod: 'system' as const };

function firstExternalIpv4(): string | null {
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && !entry.internal) return entry.address;
    }
  }
  return null;
}

const STUB = new KnowledgeWriteStubSource('att-b1-stub');

let server: http.Server;
let origin: string;

interface Caller { label: string; principalId: string; headers: Record<string, string> }
interface Answer { status: number; json: any; text: string }

async function call(who: Caller, method: string, routePath: string, body?: unknown): Promise<Answer> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', ...who.headers };
  if (method === 'POST') headers['Idempotency-Key'] = `b1-${crypto.randomUUID()}`;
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

async function makeHumanSession(role: 'admin' | 'user' | 'viewer', label: string): Promise<Caller> {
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
    [`attb1-src-${tag()}`, 'ATT-B1 knowledge selector'],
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
let WRITER_USER: Caller;
let SHARED_USER: Caller;
let READ_ONLY_TASK_USER: Caller;
let PROJECT_ONLY_WRITER: Caller;
let SOURCE_ID: string;
let PROJECT_ID: string;
let OTHER_PROJECT_ID: string;
let PROJECT_TASK_ID: string;
let RESTRICTED_TASK_ID: string;
let LOOSE_TASK_ID: string;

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
  registerProtectedRoutes((mountPath: string, ...handlers: any[]) => {
    app.use(mountPath, authMiddleware, sharedAuthorizationMiddleware, ...handlers);
  });
  app.use(apiErrorHandler);
  server = http.createServer(app);
  server.keepAliveTimeout = 0;
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as any).port}`;

  ROOT = await makeHumanSession('admin', 'b1-root');
  WRITER_USER = await makeHumanSession('user', 'b1-writer');
  SHARED_USER = await makeHumanSession('user', 'b1-shared');
  READ_ONLY_TASK_USER = await makeHumanSession('user', 'b1-ro-task');
  PROJECT_ONLY_WRITER = await makeHumanSession('user', 'b1-proj-only');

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
     VALUES ($1, 'ATT-B1 Doc Vault', '', 'service', 'published', 'direct',
             $2, $3, $4, 'asserted', 'pairwise', $5::text[], $6, 1)
     RETURNING id`,
    [
      `b1-doc-source-${tag()}`,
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

  for (const who of [WRITER_USER, SHARED_USER, READ_ONLY_TASK_USER, PROJECT_ONLY_WRITER]) {
    await assignServiceSelector(who.principalId, SOURCE_ID);
  }

  const p1 = await call(WRITER_USER, 'POST', '/projects', { name: `ATT-B1 Proj ${tag()}` });
  expect(p1.status).toBe(201);
  PROJECT_ID = String(p1.json.project.id);

  const p2 = await call(WRITER_USER, 'POST', '/projects', { name: `ATT-B1 Other ${tag()}` });
  expect(p2.status).toBe(201);
  OTHER_PROJECT_ID = String(p2.json.project.id);

  const t1 = await call(WRITER_USER, 'POST', '/tasks', { title: `ATT-B1 Proj Task ${tag()}`, status: 'todo', project: PROJECT_ID });
  expect(t1.status).toBe(201);
  PROJECT_TASK_ID = String(t1.json.task.id);

  const tRestricted = await call(WRITER_USER, 'POST', '/tasks', { title: `ATT-B1 Restricted Task ${tag()}`, status: 'todo', project: PROJECT_ID });
  expect(tRestricted.status).toBe(201);
  RESTRICTED_TASK_ID = String(tRestricted.json.task.id);
  const restrictRes = await call(WRITER_USER, 'PATCH', `/tasks/${RESTRICTED_TASK_ID}/access`, {
    restricted: true,
    reason: 'ATT-B1 read-only Task isolation inside writable Project',
  });
  expect(restrictRes.status).toBe(200);

  const tLoose = await call(WRITER_USER, 'POST', '/tasks', { title: `ATT-B1 Loose Task ${tag()}`, status: 'todo' });
  expect(tLoose.status).toBe(201);
  LOOSE_TASK_ID = String(tLoose.json.task.id);

  // READ_ONLY_TASK_USER has read-only access on PROJECT_TASK_ID and LOOSE_TASK_ID (no write!)
  await grantService.create({ granteeId: READ_ONLY_TASK_USER.principalId, resourceType: 'task', resourceId: PROJECT_TASK_ID, verb: 'read' }, SYSTEM_ACTOR);
  await grantService.create({ granteeId: READ_ONLY_TASK_USER.principalId, resourceType: 'task', resourceId: LOOSE_TASK_ID, verb: 'read' }, SYSTEM_ACTOR);
  await grantService.create({ granteeId: READ_ONLY_TASK_USER.principalId, resourceType: 'project', resourceId: PROJECT_ID, verb: 'read' }, SYSTEM_ACTOR);

  // PROJECT_ONLY_WRITER may write PROJECT_ID, and may read (but NOT write) RESTRICTED_TASK_ID
  await grantService.create({ granteeId: PROJECT_ONLY_WRITER.principalId, resourceType: 'project', resourceId: PROJECT_ID, verb: 'write' }, SYSTEM_ACTOR);
  await grantService.create({ granteeId: PROJECT_ONLY_WRITER.principalId, resourceType: 'task', resourceId: RESTRICTED_TASK_ID, verb: 'read' }, SYSTEM_ACTOR);

  const addStepUp = await stepUpService.mint(ROOT.principalId, 'knowledge.shared-writer.add', SHARED_USER.principalId, 'password');
  const addSw = await call(ROOT, 'POST', '/knowledge-shared-writers', {
    accountId: SHARED_USER.principalId,
    reason: 'Listed shared writer for ATT-B1 upload tests.',
    source: SOURCE_ID,
    stepUpToken: addStepUp.token,
  });
  expect(addSw.status).toBe(200);
});

afterAll(async () => {
  jest.restoreAllMocks();
  await STUB.stop();
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

describe('ATT-B1 (3a4dbcbb): Dashboard upload & login-session Task context vouching', () => {
  it('GET /knowledge-sources advertises document write capabilities without leaking owner-plane fields', async () => {
    const res = await call(WRITER_USER, 'GET', '/knowledge-sources');
    expect(res.status).toBe(200);
    const entry = (res.json.sources ?? []).find((s: any) => s.id === SOURCE_ID);
    expect(entry).toBeDefined();
    expect(entry.documents).toEqual({
      maxBytes: 4 * 1024 * 1024,
      mediaTypes: ['application/pdf', 'text/plain', 'text/markdown', 'image/png'],
      digestion: { ocr: true, captions: false, layout: 'docling' },
    });
    expect(entry.knowledge_write_endpoint).toBeUndefined();
    expect(entry.knowledge_core_credential_ref).toBeUndefined();
  });

  it('enforces target & audience per destination and restricts Documentation (shared) to listed shared writers', async () => {
    const bytes = Buffer.from('Personal and shared doc fixture payload', 'utf8');

    const personalProp = await streamDocumentPropose(WRITER_USER, bytes, {
      media_type: 'text/plain',
      target: 'default',
      original_filename: 'personal.txt',
      source: SOURCE_ID,
    });
    expect(personalProp.status).toBe(200);
    expect(personalProp.json.result.target.compartment.kind).toBe('personal');
    const lastClaim1 = STUB.requests[STUB.requests.length - 1] as any;
    expect(lastClaim1.claims).toMatchObject({ via: 'session', knd: 'document' });
    expect(typeof lastClaim1.claims?.sub).toBe('string');
    expect(lastClaim1.claims.sub.length).toBeGreaterThan(8);
    expect(lastClaim1.claims.sub).not.toBe(WRITER_USER.principalId);
    expect(lastClaim1.claims?.tsk).toBeUndefined();

    const preview1 = await call(WRITER_USER, 'POST', '/knowledge-writes/preview', {
      kind: 'document',
      proposalId: personalProp.json.result.proposal_id,
      source: SOURCE_ID,
    });
    expect(preview1.status).toBe(200);
    const badDigest = await call(WRITER_USER, 'POST', '/knowledge-writes/commit', {
      kind: 'document',
      proposalId: personalProp.json.result.proposal_id,
      previewDigest: '0'.repeat(64),
      expectedRevision: 'absent',
      source: SOURCE_ID,
    });
    expect([badDigest.status, badDigest.json?.code]).toEqual([409, 'preview_mismatch']);

    const commit1 = await call(WRITER_USER, 'POST', '/knowledge-writes/commit', {
      kind: 'document',
      proposalId: personalProp.json.result.proposal_id,
      previewDigest: preview1.json.result.preview_digest,
      expectedRevision: 'absent',
      source: SOURCE_ID,
    });
    expect(commit1.status).toBe(200);
    expect(typeof commit1.json.result.handle).toBe('string');

    const swStatusUnlisted = await call(WRITER_USER, 'GET', `/knowledge-shared-writers?source=${SOURCE_ID}`);
    expect(swStatusUnlisted.status).toBe(200);
    expect(swStatusUnlisted.json.youCanWrite).toBe(false);

    const swStatusListed = await call(SHARED_USER, 'GET', `/knowledge-shared-writers?source=${SOURCE_ID}`);
    expect(swStatusListed.status).toBe(200);
    expect(swStatusListed.json.youCanWrite).toBe(true);

    const dialsBeforeRefusal = STUB.requests.length;
    const sharedDenied = await streamDocumentPropose(WRITER_USER, bytes, {
      media_type: 'text/plain',
      target: 'shared',
      original_filename: 'docs.txt',
      source: SOURCE_ID,
    });
    expect([sharedDenied.status, sharedDenied.json?.code, sharedDenied.json?.refusedBy]).toEqual([403, 'refused', 'core']);
    expect(STUB.requests.length).toBe(dialsBeforeRefusal);

    const sharedOk = await streamDocumentPropose(SHARED_USER, bytes, {
      media_type: 'text/plain',
      target: 'shared',
      original_filename: 'docs.txt',
      source: SOURCE_ID,
    });
    expect(sharedOk.status).toBe(200);
    expect(sharedOk.json.result.target.compartment.kind).toBe('base');

    const projectOk = await streamDocumentPropose(WRITER_USER, bytes, {
      media_type: 'text/plain',
      target: { projectId: PROJECT_ID },
      original_filename: 'project.txt',
      source: SOURCE_ID,
    });
    expect(projectOk.status).toBe(200);
    expect(projectOk.json.result.target.compartment.kind).toBe('project');
  });

  it('vouches Task context for login session when readable+writable, falls back to personal when Task has no Project, refuses read-only Task session, and enforces target_mismatch + documents.accounts hold', async () => {
    const bytes = Buffer.from('%PDF-1.7 task upload fixture', 'utf8');

    const taskProp = await streamDocumentPropose(WRITER_USER, bytes, {
      media_type: 'application/pdf',
      target: 'default',
      taskId: PROJECT_TASK_ID,
      original_filename: 'task-spec.pdf',
      source: SOURCE_ID,
    });
    expect(taskProp.status).toBe(200);
    expect(taskProp.json.result.target.compartment.kind).toBe('project');
    const lastClaim = STUB.requests[STUB.requests.length - 1] as any;
    expect(lastClaim.claims).toMatchObject({
      via: 'session',
      knd: 'document',
      tsk: PROJECT_TASK_ID,
      prj: PROJECT_ID,
    });

    const looseProp = await streamDocumentPropose(WRITER_USER, bytes, {
      media_type: 'application/pdf',
      target: 'default',
      taskId: LOOSE_TASK_ID,
      original_filename: 'loose-spec.pdf',
      source: SOURCE_ID,
    });
    expect(looseProp.status).toBe(200);
    expect(looseProp.json.result.target.compartment.kind).toBe('personal');
    const looseClaim = STUB.requests[STUB.requests.length - 1] as any;
    expect(looseClaim.claims?.tsk).toBeUndefined();
    expect(looseClaim.claims?.prj).toBeUndefined();

    const beforeReadOnly = STUB.requests.length;
    const roAttempt = await streamDocumentPropose(READ_ONLY_TASK_USER, bytes, {
      media_type: 'application/pdf',
      target: 'default',
      taskId: PROJECT_TASK_ID,
      original_filename: 'ro-forbidden.pdf',
      source: SOURCE_ID,
    });
    expect([roAttempt.status, roAttempt.json?.code, roAttempt.json?.refusedBy]).toEqual([403, 'refused', 'core']);
    const roLoose = await streamDocumentPropose(READ_ONLY_TASK_USER, bytes, {
      media_type: 'application/pdf',
      target: 'default',
      taskId: LOOSE_TASK_ID,
      original_filename: 'ro-loose-forbidden.pdf',
      source: SOURCE_ID,
    });
    expect([roLoose.status, roLoose.json?.code, roLoose.json?.refusedBy]).toEqual([403, 'refused', 'core']);
    const roRestricted = await streamDocumentPropose(PROJECT_ONLY_WRITER, bytes, {
      media_type: 'application/pdf',
      target: 'default',
      taskId: RESTRICTED_TASK_ID,
      original_filename: 'ro-restricted-forbidden.pdf',
      source: SOURCE_ID,
    });
    expect([roRestricted.status, roRestricted.json?.code, roRestricted.json?.refusedBy]).toEqual([403, 'refused', 'core']);
    expect(STUB.requests.length).toBe(beforeReadOnly);

    const beforeMismatch = STUB.requests.length;
    const mismatchOtherProj = await streamDocumentPropose(WRITER_USER, bytes, {
      media_type: 'application/pdf',
      target: { projectId: OTHER_PROJECT_ID },
      taskId: PROJECT_TASK_ID,
      original_filename: 'mismatch-other.pdf',
      source: SOURCE_ID,
    });
    expect([mismatchOtherProj.status, mismatchOtherProj.json?.code, mismatchOtherProj.json?.field]).toEqual([
      400,
      'target_mismatch',
      'target',
    ]);
    const mismatchPersonal = await streamDocumentPropose(WRITER_USER, bytes, {
      media_type: 'application/pdf',
      target: 'personal',
      taskId: PROJECT_TASK_ID,
      original_filename: 'mismatch-personal.pdf',
      source: SOURCE_ID,
    });
    expect([mismatchPersonal.status, mismatchPersonal.json?.code]).toEqual([400, 'target_mismatch']);
    expect(STUB.requests.length).toBe(beforeMismatch);

    STUB.override = {
      status: 403,
      body: JSON.stringify({ protocol_version: 1, status: 'refused', code: 'target_not_writable' }),
    };
    try {
      const acctBlocked = await streamDocumentPropose(WRITER_USER, bytes, {
        media_type: 'application/pdf',
        target: 'default',
        source: SOURCE_ID,
      });
      expect([acctBlocked.status, acctBlocked.json?.code, acctBlocked.json?.refusedBy]).toEqual([
        403,
        'target_not_writable',
        'source',
      ]);
    } finally {
      STUB.override = null;
    }
  });
});
