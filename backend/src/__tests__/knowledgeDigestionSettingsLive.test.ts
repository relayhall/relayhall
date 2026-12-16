/**
 * ATT-B5 — Deployment-wide document digestion settings (design §6.1, §8, §10; E1259)
 * over a REAL PostgreSQL 16 database, the PRODUCTION routers/middleware, real
 * single-use StepUpService tokens, ServiceRegistry descriptor versioning, and audit_events.
 */

/* eslint-disable @typescript-eslint/no-var-requires */
import crypto from 'crypto';
import http from 'http';
import { requireLiveDatabase } from './support/liveSuiteDatabase';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL || process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || '';
const TEST_DB_NAME = (() => {
  try {
    return decodeURIComponent(new URL(TEST_DB_URL).pathname.replace(/^\/+/, ''));
  } catch {
    return '';
  }
})();
const HAS_LIVE_DB = requireLiveDatabase('knowledgeDigestionSettingsLive', TEST_DB_URL);
if (HAS_LIVE_DB) {
  const parsed = new URL(TEST_DB_URL);
  process.env.DATABASE_URL = TEST_DB_URL;
  process.env.DB_HOST = parsed.hostname || '127.0.0.1';
  process.env.DB_PORT = parsed.port || '5432';
  process.env.DB_NAME = TEST_DB_NAME;
  process.env.DB_USER = decodeURIComponent(parsed.username || 'postgres');
  process.env.DB_PASSWORD = decodeURIComponent(parsed.password || 'postgres');
}
process.env.NODE_ENV = 'test';
process.env.RELAYHALL_SESSIONS = 'on';
process.env.JWT_SECRET = process.env.JWT_SECRET || crypto.randomBytes(32).toString('hex');

const describeLive = HAS_LIVE_DB ? describe : describe.skip;

const express = require('express');
const { pool } = require('../db/connection');
const { registerProtectedRoutes } = require('../routeRegistry');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const { apiErrorHandler } = require('../utils/apiErrors');
const { jsonBodyOptions } = require('../utils/jsonBodyTypes');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { stepUpService } = require('../services/StepUpService');
const { principalService } = require('../services/PrincipalService');
const { KNOWLEDGE_DIGESTION_AUDIT_ACTION, KNOWLEDGE_DIGESTION_STEP_UP_ACTION } = require('../services/KnowledgeDigestionSettingsService');

jest.setTimeout(180_000);

interface Caller {
  label: string;
  principalId: string;
  headers: Record<string, string>;
}

const RUN = crypto.randomBytes(4).toString('hex');
let seq = 0;
const tag = () => `${RUN}-${++seq}`;

let server: http.Server;
let origin = '';

async function makeAccount(role: string, label: string): Promise<string> {
  const res = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role)
     VALUES ('human', $1, $2, 'active', $3) RETURNING id`,
    [`dig-${label}-${tag()}`, `Dig ${label}`, role],
  );
  return String(res.rows[0].id);
}

async function sessionFor(label: string, principalId: string): Promise<Caller> {
  const minted = await loginSessionService.mint({ principalId });
  return { label, principalId, headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` } };
}

async function bearerOfAccount(accountId: string, scopes: string[], label: string): Promise<Caller> {
  const carrier = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', $2, 'digestion live bearer carrier', $3::jsonb) RETURNING id`,
    [`dig-carrier-${tag()}`, accountId, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
  );
  const carrierId = String(carrier.rows[0].id);
  const issued = await principalService.issueCredential({ principalId: carrierId, scopes, label: `dig-${tag()}`, transport: 'any' });
  await pool.query('UPDATE principal_credentials SET principal_id = $2 WHERE principal_id = $1', [carrierId, accountId]);
  principalService.invalidatePrincipals([carrierId, accountId]);
  return { label, principalId: accountId, headers: { Authorization: `Bearer ${issued.fullKey}` } };
}

async function makeDocumentSource(slugPrefix: string, _ownerAccountId: string): Promise<{ id: string; slug: string; revision: string }> {
  const slug = `${slugPrefix}-${tag()}`;
  const svc = await pool.query(
    `INSERT INTO services (slug, name, description, kind, status, runtime_mode, telemetry_tier,
                           knowledge_query_endpoint, knowledge_write_endpoint, knowledge_claims_mode,
                           knowledge_subject_mode, knowledge_allowed_networks, knowledge_core_credential_ref,
                           current_descriptor_version)
     VALUES ($1, $2, 'Digestion settings live source', 'service', 'published', 'direct', 'none',
             'https://198.51.100.10:8443/knowledge/query', 'https://198.51.100.10:8443/knowledge/write',
             'asserted', 'pairwise', '{}'::text[], $3, 1)
     RETURNING id, revision`,
    [slug, `Source ${slug}`, `knowledge-source/${slug}`],
  );
  const id = String(svc.rows[0].id);
  const descriptor = {
    options: [],
    units: [],
    knowledgeSource: {
      protocol_version: 2,
      compartment_mode: 'dynamic-opaque',
      classes: [{ key: 'documents', content: 'mixed' }],
      compartments: [],
      categories: ['kb:public'],
      write: {
        protocol_version: 1,
        kinds: ['note', 'document'],
        door_revision: 2,
        document: {
          maxBytes: 16 * 1024 * 1024,
          mediaTypes: ['application/pdf', 'text/plain'],
          digestion: {
            ocr: true,
            ocrLanguages: ['eng', 'pol'],
            captions: false,
            layout: 'docling',
            embeddings: 'text',
            embeddingsExternal: false,
            embeddingsProvider: 'local',
            transcription: 'off',
            transcriptionExternal: false,
            transcriptionMaxMinutesPerFile: 60,
            transcriptionMaxMinutesPerDay: 240,
          },
        },
      },
    },
  };
  await pool.query(
    `INSERT INTO service_descriptor_versions (service_id, version, descriptor, content_hash)
     VALUES ($1, 1, $2::jsonb, $3)`,
    [id, JSON.stringify(descriptor), crypto.createHash('sha256').update(JSON.stringify(descriptor)).digest('hex')],
  );
  await pool.query('UPDATE services SET current_descriptor_version = 1 WHERE id = $1', [id]);
  const updated = await pool.query('SELECT revision FROM services WHERE id = $1', [id]);
  return { id, slug, revision: String(updated.rows[0].revision) };
}

async function call(who: Caller, method: string, reqPath: string, body?: Record<string, unknown>): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = { ...who.headers };
  let payload: string | undefined;
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const resp = await fetch(`${origin}${reqPath}`, { method, headers, body: payload });
  const text = await resp.text();
  let parsed: any = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = text;
  }
  return { status: resp.status, json: parsed };
}

describeLive('ATT-B5 deployment digestion settings live (PostgreSQL 16 + routers + step-up + audit)', () => {
  let adminSession: Caller;
  let adminBearer: Caller;
  let memberSession: Caller;
  let memberBearer: Caller;
  let source: { id: string; slug: string; revision: string };

  beforeAll(async () => {
    const app = express();
    app.use(express.json(jsonBodyOptions));
    registerProtectedRoutes((mountPath: string, ...handlers: any[]) => {
      app.use(mountPath, authMiddleware, sharedAuthorizationMiddleware, ...handlers);
    });
    app.use(apiErrorHandler);

    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const addr = server.address() as { port: number };
        origin = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });

    const adminId = await makeAccount('admin', 'admin');
    const memberId = await makeAccount('editor', 'member');
    adminSession = await sessionFor('admin-session', adminId);
    adminBearer = await bearerOfAccount(adminId, ['services:read', 'services:admin', 'knowledge-contents:read'], 'admin-bearer');
    memberSession = await sessionFor('member-session', memberId);
    memberBearer = await bearerOfAccount(memberId, ['services:read', 'knowledge-contents:read'], 'member-bearer');
    source = await makeDocumentSource('rb-dig', adminId);

    // Assign member read selector over the source via published access profile
    const profile = await pool.query(
      'INSERT INTO access_profiles (name, description) VALUES ($1, $2) RETURNING id',
      [`kds-read-${tag()}`, 'digestion settings live suite'],
    );
    const profileId = String(profile.rows[0].id);
    const profileVer = await pool.query(
      'INSERT INTO access_profile_versions (profile_id, version_number) VALUES ($1, 1) RETURNING id',
      [profileId],
    );
    const versionId = String(profileVer.rows[0].id);
    await pool.query(
      `INSERT INTO access_profile_rules (version_id, resource_type, selector_form, selector_ids, verbs)
       VALUES ($1, 'service', 'exact', $2::uuid[], ARRAY['read'])`,
      [versionId, [source.id]],
    );
    await pool.query('UPDATE access_profiles SET published_version_id = $1 WHERE id = $2', [versionId, profileId]);
    await pool.query(
      `INSERT INTO access_profile_assignments (profile_id, assignee_type, assignee_id) VALUES ($1, 'principal', $2)`,
      [profileId, memberId],
    );
  });

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await pool.end();
  });

  it('(R) defaults report local embeddings/OCR on and transcription off across admin & queryable reads', async () => {
    const adminRead = await call(adminSession, 'GET', '/knowledge-digestion-settings');
    expect(adminRead.status).toBe(200);
    const entry = adminRead.json.sources.find((s: any) => s.id === source.id);
    expect(entry).toBeDefined();
    expect(entry.settings.embeddings.mode).toBe('text');
    expect(entry.settings.embeddings.provider).toBe('local');
    expect(entry.settings.ocr.enabled).toBe(true);
    expect(entry.settings.transcription.enabled).toBe(false);
    expect(entry.settings.transcription.provider).toBe('off');
    expect(entry.badges).toEqual(['text search (local)', 'not transcribed (off)']);

    const adminBearerRead = await call(adminBearer, 'GET', '/knowledge-digestion-settings');
    expect(adminBearerRead.status).toBe(200);

    const memberRead = await call(memberSession, 'GET', '/knowledge-digestion-settings');
    expect(memberRead.status).toBe(403);
    expect(memberRead.json.code).toBe('KNOWLEDGE_DIGESTION_REQUIRES_ADMINISTRATOR');

    const memberBearerRead = await call(memberBearer, 'GET', '/knowledge-digestion-settings');
    expect(memberBearerRead.status).toBe(403);
    expect(memberBearerRead.json.code).toBe('KNOWLEDGE_DIGESTION_REQUIRES_SESSION');

    const sourcesList = await call(adminSession, 'GET', '/knowledge-sources');
    expect(sourcesList.status).toBe(200);
    const listed = sourcesList.json.sources.find((s: any) => s.id === source.id);
    expect(listed?.documents?.digestion?.embeddings).toBe('text');
    expect(listed?.documents?.digestion?.transcription).toBe('off');
  });

  it('(G) enforces administrator login session, single-use step-up, and E1259 external acts before commit', async () => {
    const payload = {
      embeddings: {
        mode: 'multimodal',
        provider: 'external',
        providerName: 'gemini-embedding-2',
        endpoint: 'https://generativelanguage.googleapis.com/',
        egressRule: 'relaybrain-prod-kf-egress',
        secretRef: 'secret-ref:prod/gemini',
      },
    };

    // Bearer credentials refused on preview and commit even for administrator bearer holding services:admin
    const bearerPreview = await call(adminBearer, 'POST', `/knowledge-digestion-settings/${source.id}/preview`, payload);
    expect(bearerPreview.status).toBe(403);
    expect(bearerPreview.json.code).toBe('KNOWLEDGE_DIGESTION_REQUIRES_SESSION');
    expect(bearerPreview.json.standard).toBe('BEARER_ACT_REQUIRES_SESSION');
    expect(bearerPreview.json.actId).toBe('KD1');

    const bearerPut = await call(adminBearer, 'PUT', `/knowledge-digestion-settings/${source.id}`, payload);
    expect(bearerPut.status).toBe(403);
    expect(bearerPut.json.code).toBe('KNOWLEDGE_DIGESTION_REQUIRES_SESSION');
    expect(bearerPut.json.actId).toBe('KD1');

    // Non-administrator login session refused
    const nonAdminPut = await call(memberSession, 'PUT', `/knowledge-digestion-settings/${source.id}`, payload);
    expect(nonAdminPut.status).toBe(403);
    expect(nonAdminPut.json.code).toBe('KNOWLEDGE_DIGESTION_REQUIRES_ADMINISTRATOR');

    // Missing step-up token returns 403 STEP_UP_REQUIRED with challenge
    const noStepUp = await call(adminSession, 'PUT', `/knowledge-digestion-settings/${source.id}`, payload);
    expect(noStepUp.status).toBe(403);
    expect(noStepUp.json.code).toBe('STEP_UP_REQUIRED');
    expect(noStepUp.json.stepUp?.action).toBe(KNOWLEDGE_DIGESTION_STEP_UP_ACTION);
    expect(noStepUp.json.stepUp?.targetId).toBe(source.id.toLowerCase());

    // Inline secret rejected BEFORE consuming a valid step-up
    const stepUp = await stepUpService.mint(adminSession.principalId, KNOWLEDGE_DIGESTION_STEP_UP_ACTION, source.id.toLowerCase(), 'password');
    const inlineSecret = await call(adminSession, 'PUT', `/knowledge-digestion-settings/${source.id}`, {
      embeddings: { ...payload.embeddings, apiKey: 'AIza-forbidden' },
      stepUpToken: stepUp.token,
    });
    expect(inlineSecret.status).toBe(422);
    expect(inlineSecret.json.code).toBe('DIGESTION_SECRET_VALUE_FORBIDDEN');

    // Missing egressRule rejected E1259 BEFORE consuming step-up
    const missingEgress = await call(adminSession, 'PUT', `/knowledge-digestion-settings/${source.id}`, {
      embeddings: { mode: 'text', provider: 'external', providerName: 'gemini-embedding-2', endpoint: 'https://generativelanguage.googleapis.com/', secretRef: 'secret-ref:prod/gemini' },
      stepUpToken: stepUp.token,
    });
    expect(missingEgress.status).toBe(422);
    expect(missingEgress.json.code).toBe('DIGESTION_EXTERNAL_ACT_INCOMPLETE');

    // Verify step-up token remained unconsumed across those 422 refusals
    const tokenRow = await pool.query('SELECT consumed_at FROM step_up_tokens WHERE id = $1', [stepUp.tokenId]);
    expect(tokenRow.rows[0].consumed_at).toBeNull();
  });

  it('(A) preview warns before commit, PUT publishes new descriptor + audit row, and step-up cannot replay', async () => {
    const extPayload = {
      embeddings: {
        mode: 'multimodal',
        provider: 'external',
        providerName: 'gemini-embedding-2',
        endpoint: 'https://generativelanguage.googleapis.com/',
        egressRule: 'relaybrain-prod-kf-egress',
        secretRef: 'secret-ref:prod/gemini',
      },
      ocr: { enabled: true, languages: ['eng', 'pol'] },
      transcription: { enabled: false, provider: 'off', maxMinutesPerFile: 60, maxMinutesPerDay: 240 },
    };

    const preview = await call(adminSession, 'POST', `/knowledge-digestion-settings/${source.id}/preview`, extPayload);
    expect(preview.status).toBe(200);
    expect(preview.json.badges).toEqual(['sent to gemini-embedding-2', 'not transcribed (off)']);
    expect(preview.json.warnings.some((w: string) => w.includes('sent to gemini-embedding-2') && w.includes('cannot erase'))).toBe(true);
    expect(preview.json.externalProviders).toEqual({ embeddings: true, ocr: false, vision: false, transcription: false });

    const stepUp = await stepUpService.mint(adminSession.principalId, KNOWLEDGE_DIGESTION_STEP_UP_ACTION, source.id.toLowerCase(), 'password');
    const updated = await call(adminSession, 'PUT', `/knowledge-digestion-settings/${source.id}`, {
      ...extPayload,
      stepUpToken: stepUp.token,
    });
    expect(updated.status).toBe(200);
    expect(updated.json.descriptorVersion.version).toBe(2);
    expect(updated.json.badges).toEqual(['sent to gemini-embedding-2', 'not transcribed (off)']);
    expect(updated.json.auditId).toBeTruthy();

    // Replay with the same spent stepUpToken fails even after changing settings back to local word search only
    const replay = await call(adminSession, 'PUT', `/knowledge-digestion-settings/${source.id}`, {
      embeddings: { mode: 'off', provider: 'local' },
      stepUpToken: stepUp.token,
    });
    expect(replay.status).toBe(403);
    expect(replay.json.code).toBe('STEP_UP_REQUIRED');

    // Check audit_events row contains stepUpTokenId + egressRule + secretRef (never secret value)
    const auditRes = await pool.query(
      'SELECT action, outcome, metadata FROM audit_events WHERE id = $1',
      [updated.json.auditId],
    );
    expect(auditRes.rows[0].action).toBe(KNOWLEDGE_DIGESTION_AUDIT_ACTION);
    expect(auditRes.rows[0].outcome).toBe('success');
    expect(auditRes.rows[0].metadata.stepUpTokenId).toBe(stepUp.tokenId);
    expect(auditRes.rows[0].metadata.externalProviders.embeddingsEgressRule).toBe('relaybrain-prod-kf-egress');
    expect(auditRes.rows[0].metadata.externalProviders.embeddingsSecretRef).toBe('secret-ref:prod/gemini');

    // Public/queryable sources list sees safe descriptor flags & badges without endpoint/egress/secretRef
    const afterSources = await call(adminSession, 'GET', '/knowledge-sources');
    const listed = afterSources.json.sources.find((s: any) => s.id === source.id);
    expect(listed.documents.digestion.embeddings).toBe('multimodal');
    expect(listed.documents.digestion.embeddingsExternal).toBe(true);
    expect(listed.documents.digestion.embeddingsProvider).toBe('gemini-embedding-2');
    expect(listed.documents.digestion.transcription).toBe('off');
    expect(JSON.stringify(listed)).not.toContain('secret-ref:');
    expect(JSON.stringify(listed)).not.toContain('generativelanguage.googleapis.com');
  });
});
