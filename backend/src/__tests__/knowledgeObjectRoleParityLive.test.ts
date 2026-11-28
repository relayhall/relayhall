/**
 * Real PostgreSQL live contract: Knowledge Compartment Auto-Export &
 * Access Tab Exact Parity with Unified Object Role Grants (`T-B6` / `S2`).
 * NEVER skips without a disposable database.
 */

/* eslint-disable @typescript-eslint/no-var-requires */
import http from 'http';
import crypto from 'crypto';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required for Knowledge / ObjectRole parity contract');
}
const parsed = new URL(TEST_DB_URL);
const TEST_DB_NAME = decodeURIComponent(parsed.pathname.slice(1));
const localDisposable = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)
  && /test|contract|fixture/i.test(TEST_DB_NAME);
const ciService = parsed.hostname === 'postgres' && TEST_DB_NAME === 'relayhall_ci';
if (!['postgres:', 'postgresql:'].includes(parsed.protocol)
  || ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod', 'clawboard', 'clawboard_dev', 'clawboard_prod'].includes(TEST_DB_NAME)
  || (!localDisposable && !ciService)) {
  throw new Error('Knowledge ObjectRole parity contract refuses a non-disposable database target');
}

Object.assign(process.env, {
  DB_HOST: parsed.hostname,
  DB_PORT: parsed.port || '5432',
  DB_NAME: TEST_DB_NAME,
  DB_USER: decodeURIComponent(parsed.username),
  DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test',
  RELAYHALL_SESSIONS: 'on',
  JWT_SECRET: crypto.randomBytes(32).toString('hex'),
  RELAYHALL_KNOWLEDGE_ASSERTION_KEYS: JSON.stringify({
    'kp-test': (crypto.generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'der' }) as Buffer).toString('base64'),
  }),
  RELAYHALL_KNOWLEDGE_ASSERTION_ACTIVE_KEY: 'kp-test',
});

const express = require('express');
const { pool } = require('../db/connection');
const { registerProtectedRoutes } = require('../routeRegistry');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const { apiErrorHandler } = require('../utils/apiErrors');
const { jsonBodyOptions } = require('../utils/jsonBodyTypes');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { prepareLifecycleGeneration, commitLifecycleGeneration, recordLifecycleSelection, validateLifecycleConfig } = require('../services/KnowledgeLifecycleExporter');
const { insertGroupRow } = require('./support/groupRows');

jest.setTimeout(240_000);

const tag = (): string => crypto.randomBytes(5).toString('hex');
const sha256 = (v: string): string => crypto.createHash('sha256').update(v).digest('hex');

let server: http.Server;
let origin: string;

function buildApp(): any {
  const app = express();
  app.use(express.json(jsonBodyOptions));
  registerProtectedRoutes((mountPath: string, ...handlers: any[]) => {
    app.use(mountPath, authMiddleware, sharedAuthorizationMiddleware, ...handlers);
  });
  app.use(apiErrorHandler);
  return app;
}

async function human(label: string): Promise<{ id: string; displayName: string; headers: Record<string, string> }> {
  const handle = `kp-${label}-${tag()}`;
  const res = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', 'user') RETURNING id`,
    [handle],
  );
  const id = String(res.rows[0].id);
  const { token } = await loginSessionService.mint({ principalId: id });
  return { id, displayName: handle, headers: { Cookie: `${SESSION_COOKIE_NAME}=${token}` } };
}

async function assignServiceSelector(accountId: string, serviceId: string): Promise<void> {
  const profile = await pool.query(
    'INSERT INTO access_profiles (name, description) VALUES ($1, $2) RETURNING id',
    [`kp-svc-${tag()}`, 'kp parity service selector'],
  );
  const profileId = String(profile.rows[0].id);
  const version = await pool.query(
    'INSERT INTO access_profile_versions (profile_id, version_number) VALUES ($1, 1) RETURNING id',
    [profileId],
  );
  const versionId = String(version.rows[0].id);
  await pool.query(
    `INSERT INTO access_profile_rules (version_id, resource_type, selector_form, selector_ids, verbs)
     VALUES ($1, 'service', 'exact', $2::uuid[], ARRAY['read']::text[])`,
    [versionId, [serviceId]],
  );
  await pool.query('UPDATE access_profiles SET published_version_id = $1 WHERE id = $2', [versionId, profileId]);
  await pool.query(
    `INSERT INTO access_profile_assignments (profile_id, assignee_type, assignee_id) VALUES ($1, 'principal', $2)`,
    [profileId, accountId],
  );
}

async function makeSource(): Promise<{ id: string; revision: string }> {
  const slug = `kp-src-${tag()}`;
  const res = await pool.query(
    `INSERT INTO services (slug, name, description, kind, status, runtime_mode,
                           knowledge_query_endpoint, knowledge_get_endpoint, knowledge_claims_mode,
                           knowledge_subject_mode, knowledge_allowed_networks, knowledge_relevant_groups,
                           knowledge_core_credential_ref, current_descriptor_version)
     VALUES ($1, $1, 'parity source', 'service', 'published', 'direct', $2, $3, 'asserted', 'pairwise',
             '{}'::text[], '{}'::text[], $4, 1)
     RETURNING id, updated_at`,
    [slug, `https://${slug}.example.org/search`, `https://${slug}.example.org/get`, `knowledge-source/${slug}`],
  );
  const id = String(res.rows[0].id);
  const descriptor = {
    options: [],
    knowledgeSource: {
      classes: [{ key: 'notes', content: 'docs' }], compartments: [], protocol_version: 2,
      compartment_mode: 'dynamic-opaque', categories: ['relaybrain:note'],
    },
  };
  await pool.query(
    `INSERT INTO service_descriptor_versions (service_id, version, descriptor, content_hash) VALUES ($1, 1, $2::jsonb, $3)`,
    [id, JSON.stringify(descriptor), sha256(JSON.stringify(descriptor))],
  );
  const full = await pool.query('SELECT revision FROM services WHERE id = $1', [id]);
  const revision = String(full.rows[0].revision);
  return { id, revision };
}

beforeAll(async () => {
  await new Promise<void>((resolve) => { server = buildApp().listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as any).port}`;
});

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

describe('Knowledge compartment auto-export + Access tab parity with ObjectRoleGrants (T-B6)', () => {
  it('derives read/write operations from object_role_grants (admin/manager->write, user->read), exact grants (excluding use/invoke/wildcards), and owning Group members; matches Access tab', async () => {
    const owner = await human('owner');
    const roleAdmin = await human('r-admin');
    const roleManager = await human('r-manager');
    const roleUser = await human('r-user');
    const grantUseOnly = await human('g-use');
    const groupMember = await human('grp-member');
    const outsider = await human('outsider');

    const grp = await insertGroupRow(pool, { name: `KP Share Group ${tag()}`, createdByPrincipalId: owner.id });
    await pool.query(
      `INSERT INTO group_members (group_id, account_principal_id, source) VALUES ($1, $2, 'local')`,
      [grp, groupMember.id],
    );

    const project = (await pool.query(
      `INSERT INTO projects (name, status, visibility, owner_principal_id) VALUES ($1, 'active', 'private', $2) RETURNING id`,
      [`KP Project ${tag()}`, owner.id],
    )).rows[0];
    const projectId = String(project.id);

    await pool.query(
      `INSERT INTO object_role_grants (object_type, object_id, subject_type, subject_id, role, granted_by_principal_id)
       VALUES
         ('project', $1, 'account', $2, 'admin', $6),
         ('project', $1, 'account', $3, 'manager', $6),
         ('project', $1, 'account', $4, 'user', $6),
         ('project', $1, 'group', $5, 'user', $6)`,
      [projectId, roleAdmin.id, roleManager.id, roleUser.id, grp, owner.id],
    );
    // Exact `use` and typed wildcard MUST NEVER become exported Knowledge project access (`T-B6`)
    await pool.query(
      `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, origin, granted_by_principal_id)
       VALUES
         ('principal', $1, 'project', $2, 'use', 'manual', $3),
         ('principal', $1, 'project', NULL, 'read', 'manual', $3)`,
      [grantUseOnly.id, projectId, owner.id],
    );

    const source = await makeSource();
    await assignServiceSelector(owner.id, source.id);
    const config = validateLifecycleConfig({
      enabled: true,
      sourceId: source.id,
      sourceConfigVersion: 'kp-v1',
      expectedServiceRevision: source.revision,
      issuer: 'relayhall-core',
      actorRef: 'kp-parity',
      accountIds: [owner.id, roleAdmin.id, roleManager.id, roleUser.id, grantUseOnly.id, groupMember.id, outsider.id],
      projectIds: [projectId],
      projectGrants: [],
      personalConsents: [],
      keyRef: 'file:/nonexistent/key',
      kid: 'kp',
      outputPath: '/nonexistent/out',
      generationPath: '/nonexistent/gen',
    });

    const client = await pool.connect();
    let prepared: any;
    try {
      prepared = await prepareLifecycleGeneration(client, config, 1, Math.floor(Date.now() / 1000));
      await commitLifecycleGeneration(client, config, 1, prepared);
    } finally {
      client.release();
    }
    recordLifecycleSelection({
      enabled: true, sourceId: source.id, sourceConfigVersion: 'kp-v1', expectedServiceRevision: source.revision,
      issuer: 'relayhall-core', actorRef: 'kp-parity',
      accountIds: [owner.id, roleAdmin.id, roleManager.id, roleUser.id, grantUseOnly.id, groupMember.id, outsider.id],
      projectIds: [projectId], projectGrants: [], personalConsents: [],
      keyRef: 'file:/nonexistent/key', kid: 'kp', outputPath: '/nonexistent/out', generationPath: '/nonexistent/gen',
    });

    const exportedProject = prepared.payload.projects.find((p: any) => p.id === projectId);
    expect(exportedProject).toBeDefined();
    const opsBySubject = new Map<string, string>();
    for (const g of exportedProject.grants) {
      opsBySubject.set(`${g.subject_type}:${g.subject_id}`, g.operation);
    }
    expect(opsBySubject.get(`user:${owner.id}`)).toBe('write');
    expect(opsBySubject.get(`user:${roleAdmin.id}`)).toBe('write');
    expect(opsBySubject.get(`user:${roleManager.id}`)).toBe('write');
    expect(opsBySubject.get(`user:${roleUser.id}`)).toBe('read');
    expect(opsBySubject.get(`user:${groupMember.id}`)).toBe('read');
    expect(opsBySubject.has(`user:${grantUseOnly.id}`)).toBe(false);
    expect(opsBySubject.has(`user:${outsider.id}`)).toBe(false);

    // Owner view on Knowledge Access tab reflects derived operations consistently
    const accessRes = await fetch(`${origin}/knowledge-source-access/${source.id}`, { headers: owner.headers });
    expect(accessRes.status).toBe(200);
    const accessJson: any = await accessRes.json();
    const kProject = accessJson.projects.find((p: any) => p.id === projectId);
    expect(kProject).toBeDefined();
    const kOps = new Map<string, string>();
    for (const g of kProject.grants ?? []) kOps.set(`${g.subject?.type}:${g.subject?.label}`, g.operation);
    expect(kOps.get(`account:${roleAdmin.displayName}`)).toBe('write');
    expect(kOps.get(`account:${roleManager.displayName}`)).toBe('write');
    expect(kOps.get(`account:${roleUser.displayName}`)).toBe('read');
    expect(kOps.get(`account:${groupMember.displayName}`)).toBe('read');
    expect(kOps.has(`account:${grantUseOnly.displayName}`)).toBe(false);

    // Kill switch removes object_role_grants contribution immediately on next generation
    process.env.RELAYHALL_OBJECT_ROLE_SHARING = 'off';
    const client2 = await pool.connect();
    let preparedOff: any;
    try {
      preparedOff = await prepareLifecycleGeneration(client2, config, 2, Math.floor(Date.now() / 1000) + 1);
    } finally {
      delete process.env.RELAYHALL_OBJECT_ROLE_SHARING;
      client2.release();
    }
    const offProj = preparedOff.payload.projects.find((p: any) => p.id === projectId);
    const offSubjects = new Set((offProj?.grants ?? []).map((g: any) => `${g.subject_type}:${g.subject_id}`));
    expect(offSubjects.has(`user:${roleAdmin.id}`)).toBe(false);
    expect(offSubjects.has(`user:${roleUser.id}`)).toBe(false);
  });
});
