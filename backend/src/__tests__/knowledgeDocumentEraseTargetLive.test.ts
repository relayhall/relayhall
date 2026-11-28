/**
 * THE `knowledge.document_erase` TARGET, LIVE (document door design v1.2
 * section 10, owner ruling E536; card DD-7) against a REAL PostgreSQL through
 * the production router and the MCP ingress. The pure halves are
 * `knowledgeDocumentErase.test.ts`; the note target's own live suite is
 * `knowledgeNoteEraseTargetLive.test.ts`, whose machinery this target reuses.
 *
 * It writes principals, credentials, sessions, a project and a task, services,
 * descriptor versions, access profiles, knowledge write-audit rows, approvals
 * and their audit. It refuses any database but a local disposable one whose
 * name says so (or the CI service database); `npm run test:document-erase-target`
 * runs it and the full tier runs it with RELAYHALL_LIVE_REQUIRED.
 *
 * A "document" here is what the write door writes for a committed document:
 * an INTENT row carrying the document proposal marker and its commit OUTCOME
 * row with the ref's sha256, under one audit_ref. A "note" is an outcome row
 * whose intent carries no document marker.
 */
/* eslint-disable @typescript-eslint/no-var-requires */
import crypto from 'crypto';
import http from 'http';
import { requireLiveDatabase } from './support/liveSuiteDatabase';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL || process.env.TEST_DATABASE_URL || '';
const HAS_LIVE_DB = requireLiveDatabase('knowledgeDocumentEraseTargetLive', TEST_DB_URL);
if (HAS_LIVE_DB) {
  const parsed = new URL(TEST_DB_URL);
  Object.assign(process.env, {
    DATABASE_URL: TEST_DB_URL, DB_HOST: parsed.hostname || '127.0.0.1', DB_PORT: parsed.port || '5432',
    DB_NAME: decodeURIComponent(parsed.pathname.replace(/^\//, '')),
    DB_USER: decodeURIComponent(parsed.username || 'postgres'), DB_PASSWORD: decodeURIComponent(parsed.password || 'postgres'),
  });
}
Object.assign(process.env, {
  NODE_ENV: 'test', AUTH_DEV_STUB: 'false', RELAYHALL_SESSIONS: 'on',
  JWT_SECRET: process.env.JWT_SECRET || crypto.randomBytes(32).toString('hex'),
});
process.env.RELAYHALL_APPROVAL_QUOTA_PENDING = '10000';
process.env.RELAYHALL_APPROVAL_QUOTA_DAILY = '10000';
process.env.RELAYHALL_KNOWLEDGE_ASSERTION_KEYS = JSON.stringify({
  'de-live': (crypto.generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'der' }) as Buffer).toString('base64'),
});
process.env.RELAYHALL_KNOWLEDGE_ASSERTION_ACTIVE_KEY = 'de-live';
process.env.RELAYHALL_KNOWLEDGE_HANDLE_KEYS = JSON.stringify({ 'dh-live': crypto.randomBytes(32).toString('base64') });
process.env.RELAYHALL_KNOWLEDGE_HANDLE_ACTIVE_KEY = 'dh-live';
process.env.RELAYHALL_TELEMETRY_PEPPERS = process.env.RELAYHALL_TELEMETRY_PEPPERS
  || JSON.stringify({ testpepper: Buffer.alloc(32, 21).toString('base64') });
process.env.RELAYHALL_TELEMETRY_ACTIVE_PEPPER = process.env.RELAYHALL_TELEMETRY_ACTIVE_PEPPER || 'testpepper';

const describeLive = HAS_LIVE_DB ? describe : describe.skip;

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
const { sealKnowledgeHandle } = require('../services/KnowledgeHandleSealer');
const { normalizeKnowledgeFilter } = require('../services/KnowledgeV2');
const { DOCUMENT_PROPOSAL_CREATE_MARKER, DOCUMENT_PROPOSAL_RETIRE_MARKER } = require('../services/KnowledgeWriteAuditService');
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');
const jwtLib = require('jsonwebtoken');
const { NOTE_ERASE_TARGET, pythonCanonicalJson, receiptIdOf } = require('../services/KnowledgeNoteEraseChangeTargets');
const {
  DOCUMENT_ERASE_BYTES_RETAINED, DOCUMENT_ERASE_STATEMENT, DOCUMENT_ERASE_TARGET, GOVERNOR_DOCUMENT_PROPOSALS_RESIDUAL,
} = require('../services/KnowledgeDocumentEraseChangeTargets');

jest.setTimeout(300_000);

const tag = (): string => crypto.randomBytes(5).toString('hex');
const sha256 = (value: string): string => crypto.createHash('sha256').update(value, 'utf8').digest('hex');
const parseJson = (value: unknown): any => (typeof value === 'string' ? JSON.parse(value) : value);
const SYSTEM_ACTOR = { handle: 'document-erase-suite', authMethod: 'system' as const };
const REASON = 'Document erasure drill: the document holds data that must not be kept.';
const COMPARTMENT = crypto.randomUUID();

let server: http.Server;
let origin: string;

function buildApp(): any {
  const app = express();
  app.use(express.json(jsonBodyOptions));
  app.use(MCP_ROUTE_PATH, mcpRoutes);
  registerProtectedRoutes((mountPath: string, ...handlers: any[]) => {
    app.use(mountPath, authMiddleware, sharedAuthorizationMiddleware, ...handlers);
  });
  app.use(apiErrorHandler);
  return app;
}

interface Caller { label: string; principalId: string; accountId: string; headers: Record<string, string>; token?: string }
interface Answer { status: number; json: any; text: string }

async function call(who: Caller, method: string, route: string, body?: unknown): Promise<Answer> {
  const headers: Record<string, string> = { ...who.headers };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${origin}${route}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json: any = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text }; }
  return { status: res.status, json, text };
}

async function mcp(who: Caller, name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  const response = await fetch(`${origin}${MCP_ROUTE_PATH}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${who.token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const json: any = JSON.parse(await response.text());
  return { text: String(json?.result?.content?.[0]?.text ?? JSON.stringify(json?.error ?? json)), isError: Boolean(json?.result?.isError) || Boolean(json?.error) };
}

async function person(label: string, role: string): Promise<Caller> {
  const handle = label === 'root' ? 'root' : `de-${label}-${tag()}`;
  const id = String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, role, status) VALUES ('human', $1, $1, $2, 'active')
     ON CONFLICT (handle) DO UPDATE SET role = EXCLUDED.role, status = 'active', legacy_identity = FALSE RETURNING id`,
    [handle, role])).rows[0].id);
  const session = await loginSessionService.mint({ principalId: id });
  return { label, principalId: id, accountId: id, headers: { Cookie: `${SESSION_COOKIE_NAME}=${session.token}` } };
}

async function delegated(label: string, parent: Caller, scopes: string[], objects: unknown): Promise<Caller> {
  const id = String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, own_expression)
     VALUES ('service', $1, $1, 'active', $2, $3::jsonb) RETURNING id`,
    [`de-${label}-${tag()}`, parent.principalId, JSON.stringify({ scopes: 'parent', objects })])).rows[0].id);
  const issued = await principalService.issueCredential({ principalId: id, scopes, label: `de-${tag()}`, transport: 'any' }, SYSTEM_ACTOR);
  return { label, principalId: id, accountId: parent.accountId, token: issued.fullKey, headers: { Authorization: `Bearer ${issued.fullKey}` } };
}

/** A v2 dynamic-opaque knowledge source; `kinds` is its declared native erasure. */
async function makeSource(label: string, kinds: string[] | null): Promise<string> {
  const id = String((await pool.query(
    `INSERT INTO services (slug, name, description, kind, status, runtime_mode, knowledge_query_endpoint, knowledge_get_endpoint,
                           knowledge_claims_mode, knowledge_subject_mode, knowledge_core_credential_ref, current_descriptor_version)
     VALUES ($1, $1, '', 'service', 'published', 'direct', $2, $2, 'asserted', 'pairwise', 'de-source/core', 1) RETURNING id`,
    [`de-${label}-${tag()}`, 'https://source.invalid/search'])).rows[0].id);
  const descriptor = {
    options: [],
    knowledgeSource: {
      classes: [{ key: 'notes', content: 'docs' }], compartments: [], protocol_version: 2, compartment_mode: 'dynamic-opaque',
      categories: ['notes:note'], write: { protocol_version: 1, kinds: ['note'] },
      ...(kinds ? { erasure: { protocol_version: 1, kinds } } : {}),
    },
  };
  await pool.query(
    'INSERT INTO service_descriptor_versions (service_id, version, descriptor, content_hash) VALUES ($1, 1, $2::jsonb, $3)',
    [id, JSON.stringify(descriptor), sha256(JSON.stringify(descriptor))]);
  return id;
}

async function readSources(principalId: string, ids: string[]): Promise<void> {
  const profileId = String((await pool.query('INSERT INTO access_profiles (name, description) VALUES ($1, $2) RETURNING id',
    [`de-sources-${tag()}`, 'document erase suite'])).rows[0].id);
  const versionId = String((await pool.query(
    'INSERT INTO access_profile_versions (profile_id, version_number) VALUES ($1, 1) RETURNING id', [profileId])).rows[0].id);
  await pool.query(
    `INSERT INTO access_profile_rules (version_id, resource_type, selector_form, selector_ids, verbs) VALUES ($1, 'service', 'exact', $2::uuid[], ARRAY['read'])`,
    [versionId, ids]);
  await pool.query('UPDATE access_profiles SET published_version_id = $1 WHERE id = $2', [versionId, profileId]);
  await pool.query(`INSERT INTO access_profile_assignments (profile_id, assignee_type, assignee_id) VALUES ($1, 'principal', $2)`, [profileId, principalId]);
}

/**
 * One committed write in the core's write audit, as the write door records it:
 * the intent row (a document act's carries its proposal marker in ref_sha256)
 * and the commit outcome row with the ref's sha256, under one audit_ref.
 */
async function commit(kind: 'document' | 'note', accountId: string, sourceId: string, ref: string,
  marker: string = DOCUMENT_PROPOSAL_CREATE_MARKER): Promise<string> {
  const auditRef = `ka_${crypto.randomBytes(16).toString('hex')}`;
  await pool.query(
    `INSERT INTO knowledge_write_audit (audit_ref, phase, op, outcome, acting_principal_id, account_principal_id, source_id, ref_sha256)
     VALUES ($1, 'intent', 'commit', 'dialing', $2, $2, $3, $4)`,
    [auditRef, accountId, sourceId, kind === 'document' ? marker : null]);
  await pool.query(
    `INSERT INTO knowledge_write_audit (audit_ref, phase, op, outcome, acting_principal_id, account_principal_id, source_id, compartment, ref_sha256, content_sha256)
     VALUES ($1, 'outcome', 'commit', 'committed', $2, $2, $3, $4, $5, $6)`,
    [auditRef, accountId, sourceId, COMPARTMENT, sha256(ref), sha256(`${ref}:content`)]);
  return sha256(ref);
}

const newDoc = (): string => `doc/${crypto.randomBytes(16).toString('hex')}`;
const newNote = (): string => `note/${crypto.randomBytes(16).toString('hex')}`;

async function fileSession(who: Caller, sourceId: string, change: Record<string, unknown>, targetType = DOCUMENT_ERASE_TARGET): Promise<Answer> {
  return call(who, 'POST', '/approvals/requests', { kind: 'change', reason: REASON, targetType, targetId: sourceId, change });
}
async function fileBearer(who: Caller, sourceId: string, change: Record<string, unknown>): Promise<Answer> {
  return call(who, 'POST', '/delegation/access-requests', { kind: 'change', reason: REASON, targetType: DOCUMENT_ERASE_TARGET, targetId: sourceId, change });
}
async function filed(answer: Answer): Promise<string> {
  expect({ status: answer.status, code: answer.json?.code ?? null }).toEqual({ status: 202, code: null });
  return String(answer.json.approval.id);
}
async function decide(who: Caller, approvalId: string): Promise<Answer> {
  const stepUpToken = (await stepUpService.mint(who.principalId, 'approval.decide', approvalId, 'password')).token;
  return call(who, 'POST', `/approvals/${approvalId}/approve`, { stepUpToken });
}
async function approvalRow(id: string): Promise<any> {
  return (await pool.query('SELECT * FROM approvals WHERE id = $1', [id])).rows[0];
}
async function auditActions(approvalId: string): Promise<string[]> {
  return (await pool.query(`SELECT action FROM audit_events WHERE metadata->>'approvalId' = $1 ORDER BY occurred_at`, [approvalId])).rows
    .map((row: any) => String(row.action));
}
/** RelayBrain 66c91455 erasure.py:824: what a clean run's post-erasure check prints. */
const VERIFIED = { status: 'verified', basis: 'before-erasure', failures: [] as string[] };

const keysOf = (value: unknown): string[] => (value && typeof value === 'object'
  ? Object.entries(value as Record<string, unknown>).flatMap(([key, inner]) => [key, ...keysOf(inner)]) : []);

let ROOT: Caller; let ADMIN: Caller; let ADMIN_TWO: Caller; let OWNER: Caller; let OTHER: Caller; let VIEWER_OWNER: Caller;
let OWNER_CONN: Caller; let ADMIN_CONN: Caller;
let SOURCE: string; let NOTES_ONLY: string;

beforeAll(async () => {
  if (!HAS_LIVE_DB) return;
  await new Promise<void>((resolve) => { server = buildApp().listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  ROOT = await person('root', 'admin');
  ADMIN = await person('admin', 'operator');
  ADMIN_TWO = await person('admin-two', 'operator');
  OWNER = await person('owner', 'editor');
  OTHER = await person('other', 'editor');
  VIEWER_OWNER = await person('viewer-owner', 'viewer');
  SOURCE = await makeSource('source', ['note', 'document']);
  NOTES_ONLY = await makeSource('notes-only', ['note']);
  for (const who of [OWNER, OTHER, VIEWER_OWNER]) await readSources(who.principalId, [SOURCE, NOTES_ONLY]);
  OWNER_CONN = await delegated('owner-conn', OWNER, ['knowledge-contents:read', 'tasks:read'], 'parent');
  ADMIN_CONN = await delegated('admin-conn', ADMIN, ['services:admin', 'knowledge-contents:read', 'tasks:read'],
    [{ resourceType: 'service', selectorForm: 'exact', selectorIds: [SOURCE], verbs: ['admin'] }]);
  for (const who of [OWNER_CONN, ADMIN_CONN]) {
    const brief = await call(who, 'POST', '/principals/me/brief', {});
    expect({ who: who.label, status: brief.status }).toEqual({ who: who.label, status: 200 });
  }
});

afterAll(async () => {
  if (!HAS_LIVE_DB) return;
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

describeLive('DD-7 filing: an original document of a source that declares document erasure', () => {
  it('the owner (session and Connector) and an administrator with reach file; the filing is audited as a document request', async () => {
    for (const who of [OWNER, OWNER_CONN, ADMIN_CONN]) {
      const sha = await commit('document', OWNER.accountId, SOURCE, newDoc());
      const id = await filed(who === OWNER ? await fileSession(who, SOURCE, { refSha256: sha }) : await fileBearer(who, SOURCE, { refSha256: sha }));
      const row = await approvalRow(id);
      const spec = parseJson(row.change_spec);
      expect({ who: who.label, type: row.target_type, arm: spec.before.filingArm, requested: spec.requested })
        .toEqual({ who: who.label, type: DOCUMENT_ERASE_TARGET, arm: who === ADMIN_CONN ? 'administrator' : 'owner', requested: { erase: true, refSha256: sha } });
      expect(await auditActions(id)).toContain('knowledge.document.erasure.request');
    }
  });

  it('a retire commit proves the owner too (any document act marker)', async () => {
    const sha = await commit('document', OWNER.accountId, SOURCE, newDoc(), DOCUMENT_PROPOSAL_RETIRE_MARKER);
    await filed(await fileSession(OWNER, SOURCE, { refSha256: sha }));
  });

  it('the kinds never cross: a NOTE commit is 404 as a document and a DOCUMENT commit is 404 as a note, byte-identical to an absent ref', async () => {
    const absent = await fileSession(OWNER, SOURCE, { refSha256: sha256(`absent-${tag()}`) });
    expect([absent.status, absent.json.code]).toEqual([404, 'TARGET_NOT_FOUND']);
    const noteSha = await commit('note', OWNER.accountId, SOURCE, newNote());
    const noteAsDocument = await fileSession(OWNER, SOURCE, { refSha256: noteSha });
    expect(noteAsDocument.text).toBe(absent.text);
    const docSha = await commit('document', OWNER.accountId, SOURCE, newDoc());
    const documentAsNote = await fileSession(OWNER, SOURCE, { refSha256: docSha }, NOTE_ERASE_TARGET);
    expect([documentAsNote.status, documentAsNote.json.code]).toEqual([404, 'TARGET_NOT_FOUND']);
    // ...and by handle: a note erase naming a document handle is refused by name (review N3).
    const docRef = newDoc();
    await commit('document', OWNER.accountId, SOURCE, docRef);
    const handleAsNote = await fileSession(OWNER, SOURCE,
      { handle: sealKnowledgeHandle({ s: SOURCE, dv: 1, c: COMPARTMENT, r: docRef, f: normalizeKnowledgeFilter(['docs']) }) }, NOTE_ERASE_TARGET);
    expect([handleAsNote.status, handleAsNote.json.code]).toEqual([422, 'NOTE_HANDLE_IS_DOCUMENT']);
    // ...and each kind still files under its own target.
    await filed(await fileSession(OWNER, SOURCE, { refSha256: noteSha }, NOTE_ERASE_TARGET));
    await filed(await fileSession(OWNER, SOURCE, { refSha256: docSha }));
  });

  it('another Account is the same 404', async () => {
    const sha = await commit('document', OWNER.accountId, SOURCE, newDoc());
    const absent = await fileSession(OTHER, SOURCE, { refSha256: sha256(`absent-${tag()}`) });
    const notYours = await fileSession(OTHER, SOURCE, { refSha256: sha });
    expect([notYours.status, notYours.json.code]).toEqual([404, 'TARGET_NOT_FOUND']);
    expect(notYours.text).toBe(absent.text);
  });

  it("a source declaring note erasure only is unsupported_on_target; a derived-text handle is refused; a handle is never stored", async () => {
    const sha = await commit('document', OWNER.accountId, NOTES_ONLY, newDoc());
    const unsupported = await fileSession(OWNER, NOTES_ONLY, { refSha256: sha });
    expect([unsupported.status, unsupported.json.code]).toEqual([422, 'unsupported_on_target']);
    const ref = newDoc();
    await commit('document', OWNER.accountId, SOURCE, ref);
    const seal = (r: string) => sealKnowledgeHandle({ s: SOURCE, dv: 1, c: COMPARTMENT, r, f: normalizeKnowledgeFilter(['docs']) });
    const derived = await fileSession(OWNER, SOURCE, { handle: seal(`${ref}.text`) });
    expect([derived.status, derived.json.code]).toEqual([422, 'DOCUMENT_HANDLE_DERIVED']);
    const handle = seal(ref);
    const id = await filed(await fileSession(OWNER, SOURCE, { handle }));
    const stored = JSON.stringify(await approvalRow(id));
    expect(parseJson((await approvalRow(id)).change_spec).requested).toEqual({ erase: true, refSha256: sha256(ref) });
    expect(stored).not.toContain(handle);
    expect(stored).not.toContain(ref);
  });

  it('one open request per document (409 DOCUMENT_ERASE_PENDING)', async () => {
    const sha = await commit('document', OWNER.accountId, SOURCE, newDoc());
    await filed(await fileSession(ADMIN, SOURCE, { refSha256: sha }));
    const again = await fileBearer(OWNER_CONN, SOURCE, { refSha256: sha });
    expect([again.status, again.json?.code]).toEqual([409, 'DOCUMENT_ERASE_PENDING']);
  });
});

describeLive('DD-7 deciding: the owner Account alone, with knowledge-documents:write', () => {
  it('root and an administrator are refused; an owner without knowledge-documents:write is refused DECIDER_CEILING_EXCEEDED', async () => {
    const id = await filed(await fileSession(ADMIN, SOURCE, { refSha256: await commit('document', OWNER.accountId, SOURCE, newDoc()) }));
    for (const who of [ROOT, ADMIN]) {
      const answer = await decide(who, id);
      expect({ who: who.label, status: answer.status, code: answer.json?.code }).toEqual({ who: who.label, status: 403, code: 'APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR' });
    }
    const viewerId = await filed(await fileSession(ADMIN, SOURCE, { refSha256: await commit('document', VIEWER_OWNER.accountId, SOURCE, newDoc()) }));
    const ceiling = await decide(VIEWER_OWNER, viewerId);
    expect([ceiling.status, ceiling.json?.code, ceiling.json?.scope]).toEqual([403, 'DECIDER_CEILING_EXCEEDED', 'knowledge-documents:write']);
    expect((await approvalRow(viewerId)).status).toBe('pending');
  });
});

describeLive('DD-7 the order, the receipt and what each reader sees', () => {
  let id: string; let ref: string; let order: any;

  const envelope = (over: Record<string, unknown> = {}) => {
    const receipt = {
      version: 1, deployment: 'de-deployment', request: id, ref, closed_at: '2026-11-10T10:05:00+00:00',
      retained_shared: { cas: 1, objects: 0 }, backups: { retention_days: 30, deadline: '2026-12-10T10:05:00+00:00' },
    };
    const receiptSha = sha256(pythonCanonicalJson(receipt));
    return {
      ok: true, receipt_id: receiptIdOf('de-deployment', id, receiptSha), receipt_sha256: receiptSha, request_id: id, source: SOURCE,
      ref_sha256: sha256(ref), receipt, order_kid: order.kid, order_jti: order.jti,
      additional_residuals: ['governor_proposal_titles', GOVERNOR_DOCUMENT_PROPOSALS_RESIDUAL],
      document_verification: VERIFIED, ...over,
    };
  };
  const post = async (who: Caller, body: Record<string, unknown>) => call(who, 'POST', `/approvals/${id}/erasure-receipt`, {
    stepUpToken: (await stepUpService.mint(who.principalId, 'knowledge.note.erasure.receipt', id, 'password')).token, ...body,
  });

  it('the owner decides an administrator Connector\'s request and the decide signs one order under the document audit action', async () => {
    ref = newDoc();
    id = await filed(await fileBearer(ADMIN_CONN, SOURCE, { refSha256: await commit('document', OWNER.accountId, SOURCE, ref) }));
    const answer = await decide(OWNER, id);
    expect([answer.status, answer.json?.approval?.status]).toEqual([200, 'approved']);
    order = parseJson((await approvalRow(id)).applied_effect).order;
    const claims = JSON.parse(Buffer.from(String(order.signedOrder).split('.')[1], 'base64url').toString());
    expect(claims).toMatchObject({ aud: SOURCE, src: SOURCE, rid: id, rsh: sha256(ref) });
    expect(await auditActions(id)).toEqual(expect.arrayContaining(['knowledge.document.erasure.request', 'knowledge.document.erasure.order']));
    expect(await auditActions(id)).not.toContain('knowledge.note.erasure.order');
    const point = await call(OWNER, 'GET', `/approvals/${id}`);
    expect(point.json.decision.documentErase).toMatchObject({ kind: 'document', orderState: 'ordered', statement: DOCUMENT_ERASE_STATEMENT, mayHandleOrder: true });
    expect(point.json.decision.documentErase.residuals.map((r: any) => r.key)).toContain(GOVERNOR_DOCUMENT_PROPOSALS_RESIDUAL);
    expect(point.json.decision).not.toHaveProperty('noteErase');
  });

  it('the run\'s document refusal literal is recordable; the note literal and a note-only envelope are refused', async () => {
    expect(typeof order?.jti).toBe('string');
    const noteLiteral = await post(OWNER, { refusal: { request_id: id, refused: 'erasure needs a tombstoned head: retire the live note first' } });
    expect([noteLiteral.status, noteLiteral.json?.code]).toEqual([422, 'RECEIPT_REFUSAL_CODE']);
    const docLiteral = await post(OWNER, { refusal: { request_id: id, refused: 'erasure needs a tombstoned head: retire the live document first' } });
    expect([docLiteral.status, docLiteral.json?.orderState]).toEqual([200, 'refused']);
    const noteResiduals = await post(OWNER, { envelope: envelope({ additional_residuals: ['governor_proposal_titles'] }) });
    expect([noteResiduals.status, noteResiduals.json?.code]).toEqual([422, 'RECEIPT_RESIDUAL_MISSING']);
    // B1 (RelayBrain 66c91455): a document envelope without the run's document_verification is refused by name;
    // the post-erasure check is no longer a recordable refusal code.
    const noVerification = await post(OWNER, { envelope: envelope({ document_verification: undefined }) });
    expect([noVerification.status, noVerification.json?.code, noVerification.json?.field])
      .toEqual([422, 'RECEIPT_DOCUMENT_VERIFICATION_MISSING', 'document_verification']);
    const oldCode = await post(OWNER, { refusal: { request_id: id, refused: 'document commitment verification failed: document row missing' } });
    expect([oldCode.status, oldCode.json?.code]).toEqual([422, 'RECEIPT_REFUSAL_CODE']);
    expect(parseJson((await approvalRow(id)).applied_effect).receipt).toBeUndefined();
  });

  it('a good envelope is recorded; the owner (decider) and the requester never read whether the bytes stay; root and an administrator do', async () => {
    expect(typeof order?.jti).toBe('string');
    const recorded = await post(OWNER, { envelope: envelope() });
    expect([recorded.status, recorded.json?.orderState]).toEqual([200, 'erased']);
    expect(JSON.stringify(recorded.json)).not.toContain('retainedShared');
    expect(await auditActions(id)).toContain('knowledge.document.erasure.receipt');
    const stored = parseJson((await approvalRow(id)).applied_effect).receipt;
    expect(stored).toMatchObject({ retainedShared: true, additionalResiduals: ['governor_proposal_titles', GOVERNOR_DOCUMENT_PROPOSALS_RESIDUAL],
      documentVerification: VERIFIED });
    // The deciding owner's session point read, list and hub: the receipt, never the flag or the bytes line.
    const ownerPoint = await call(OWNER, 'GET', `/approvals/${id}`);
    expect([ownerPoint.status, ownerPoint.json.decision.view, ownerPoint.json.decision.documentErase.orderState]).toEqual([200, 'decider', 'erased']);
    expect(ownerPoint.json.approval.change.appliedEffect.receipt.receiptId).toBe(stored.receiptId);
    expect({ plane: 'owner point', flag: keysOf(ownerPoint.json).includes('retainedShared'), bytes: ownerPoint.text.includes(DOCUMENT_ERASE_BYTES_RETAINED) })
      .toEqual({ plane: 'owner point', flag: false, bytes: false });
    const ownerList = await call(OWNER, 'GET', '/approvals?status=approved');
    expect({ plane: 'owner list', status: ownerList.status, flag: keysOf(ownerList.json).includes('retainedShared') })
      .toEqual({ plane: 'owner list', status: 200, flag: false });
    const ownerHub = await call(OWNER, 'GET', '/approvals?view=hub&status=decided');
    expect({ plane: 'owner hub', status: ownerHub.status, flag: keysOf(ownerHub.json).includes('retainedShared') })
      .toEqual({ plane: 'owner hub', status: 200, flag: false });
    // The requester (an administrator's Connector) on REST and MCP: the statement, never the flag.
    const rest = await call(ADMIN_CONN, 'GET', `/delegation/access-requests/${id}`);
    expect(rest.status).toBe(200);
    expect(rest.text).toContain(DOCUMENT_ERASE_STATEMENT);
    expect({ plane: 'rest', flag: keysOf(rest.json).includes('retainedShared'), bytes: rest.text.includes(DOCUMENT_ERASE_BYTES_RETAINED) })
      .toEqual({ plane: 'rest', flag: false, bytes: false });
    const viaMcp = await mcp(ADMIN_CONN, 'relayhall_access_request', { action: 'status', approvalId: id });
    expect(viaMcp.isError).toBe(false);
    expect({ plane: 'mcp', flag: viaMcp.text.includes('retainedShared'), bytes: viaMcp.text.includes(DOCUMENT_ERASE_BYTES_RETAINED) })
      .toEqual({ plane: 'mcp', flag: false, bytes: false });
    // Root and an administrator session (not the filer's Account) read the order view with the bytes line.
    for (const who of [ROOT, ADMIN_TWO]) {
      const read = await call(who, 'GET', `/approvals/${id}`);
      expect({ who: who.label, status: read.status, bytes: read.json?.decision?.documentErase?.bytesStatus,
        flag: read.json?.approval?.change?.appliedEffect?.receipt?.retainedShared })
        .toEqual({ who: who.label, status: 200, bytes: DOCUMENT_ERASE_BYTES_RETAINED, flag: true });
    }
  });
});

describeLive('DD-7 B1: a run whose post-erasure check FAILED (RelayBrain exit 4) is recorded and never reads as plain erased', () => {
  it('the failed document_verification is stored, audited and shown on every plane that reads the order state', async () => {
    const ref = newDoc();
    const id = await filed(await fileBearer(ADMIN_CONN, SOURCE, { refSha256: await commit('document', OWNER.accountId, SOURCE, ref) }));
    expect((await decide(OWNER, id)).status).toBe(200);
    const order = parseJson((await approvalRow(id)).applied_effect).order;
    const receipt = {
      version: 1, deployment: 'de-deployment', request: id, ref, closed_at: '2026-11-11T10:05:00+00:00',
      retained_shared: { objects: 0 }, backups: { retention_days: 30, deadline: '2026-12-11T10:05:00+00:00' },
    };
    const receiptSha = sha256(pythonCanonicalJson(receipt));
    const failed = { status: 'failed', basis: 'before-erasure', failures: ['byte_length changed', 'digestion_state changed'] };
    const envelope = {
      ok: true, receipt_id: receiptIdOf('de-deployment', id, receiptSha), receipt_sha256: receiptSha, request_id: id, source: SOURCE,
      ref_sha256: sha256(ref), receipt, order_kid: order.kid, order_jti: order.jti,
      additional_residuals: ['governor_proposal_titles', GOVERNOR_DOCUMENT_PROPOSALS_RESIDUAL], document_verification: failed,
    };
    const recorded = await call(OWNER, 'POST', `/approvals/${id}/erasure-receipt`, {
      stepUpToken: (await stepUpService.mint(OWNER.principalId, 'knowledge.note.erasure.receipt', id, 'password')).token, envelope,
    });
    expect([recorded.status, recorded.json?.orderState, recorded.json?.receipt?.documentVerification])
      .toEqual([200, 'erased_verification_failed', failed]);
    expect(parseJson((await approvalRow(id)).applied_effect).receipt.documentVerification).toEqual(failed);
    const audit = (await pool.query(`SELECT metadata FROM audit_events WHERE action = 'knowledge.document.erasure.receipt' AND metadata->>'approvalId' = $1`, [id])).rows;
    expect(audit.map((row: any) => parseJson(row.metadata).documentVerification)).toEqual([failed]);
    for (const who of [OWNER, ROOT, ADMIN_TWO]) {
      const read = await call(who, 'GET', `/approvals/${id}`);
      expect({ who: who.label, state: read.json?.decision?.documentErase?.orderState, verification: read.json?.decision?.documentErase?.receipt?.documentVerification })
        .toEqual({ who: who.label, state: 'erased_verification_failed', verification: failed });
    }
    const rest = await call(ADMIN_CONN, 'GET', `/delegation/access-requests/${id}`);
    expect([rest.status, rest.text.includes('erased_verification_failed'), rest.text.includes('digestion_state changed')]).toEqual([200, true, true]);
    const viaMcp = await mcp(ADMIN_CONN, 'relayhall_access_request', { action: 'status', approvalId: id });
    expect([viaMcp.isError, viaMcp.text.includes('erased_verification_failed')]).toEqual([false, true]);
    // A second receipt is refused: the failed run is recorded once, as it ran.
    const again = await call(OWNER, 'POST', `/approvals/${id}/erasure-receipt`, {
      stepUpToken: (await stepUpService.mint(OWNER.principalId, 'knowledge.note.erasure.receipt', id, 'password')).token,
      envelope: { ...envelope, document_verification: VERIFIED },
    });
    expect([again.status, again.json?.code]).toEqual([409, 'NOTE_ERASE_RECEIPT_RECORDED']);
  });
});

// ───────────── review round 1 N1 (reviewer X1-X8): the deciding and filing gates, live ─────────────

/** An Agent bound to a Task under a Connector, with its own credential. */
async function agentUnder(label: string, parent: Caller, scopes: string[], objects: unknown, taskId: string): Promise<Caller> {
  const id = String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, bound_task_id, own_expression)
     VALUES ('agent', $1, $1, 'active', $2, $3, $4::jsonb) RETURNING id`,
    [`de-${label}-${tag()}`, parent.principalId, taskId, JSON.stringify({ scopes: 'parent', objects })])).rows[0].id);
  const issued = await principalService.issueCredential({ principalId: id, scopes, label: `de-${tag()}`, transport: 'any' }, SYSTEM_ACTOR);
  return { label, principalId: id, accountId: parent.accountId, token: issued.fullKey, headers: { Authorization: `Bearer ${issued.fullKey}` } };
}

async function taskOf(who: Caller): Promise<string> {
  const project = await call(who, 'POST', '/projects', { name: `de-project-${tag()}` });
  const task = await call(who, 'POST', '/tasks', { title: `de-task-${tag()}`, status: 'todo', project: project.json.project.id });
  return String(task.json.task.id);
}

describeLive('DD-7 the gates around deciding and filing (review round 1 N1)', () => {
  let OWNER_AGENT: Caller; let ADMIN_AGENT: Caller; let ADMIN_CONN_NO_REACH: Caller; let agentAdminIssue = '';
  const adminRule = (serviceId: string) => [{ resourceType: 'service', selectorForm: 'exact', selectorIds: [serviceId], verbs: ['admin'] }];

  beforeAll(async () => {
    OWNER_AGENT = await agentUnder('owner-agent', OWNER_CONN, ['knowledge-contents:read'], 'parent', await taskOf(OWNER));
    const adminTask = await taskOf(ADMIN);
    ADMIN_AGENT = await agentUnder('admin-agent', ADMIN_CONN, ['knowledge-contents:read'], adminRule(SOURCE), adminTask);
    try {
      await agentUnder('admin-agent-scoped', ADMIN_CONN, ['services:admin', 'knowledge-contents:read'], adminRule(SOURCE), adminTask);
      agentAdminIssue = 'ISSUED';
    } catch (e: any) { agentAdminIssue = String(e?.code ?? e?.message ?? e); }
    ADMIN_CONN_NO_REACH = await delegated('admin-no-reach', ADMIN, ['services:admin', 'knowledge-contents:read'], adminRule(NOTES_ONLY));
    for (const who of [OWNER_AGENT, ADMIN_AGENT, ADMIN_CONN_NO_REACH]) {
      const brief = await call(who, 'POST', '/principals/me/brief', {});
      expect({ who: who.label, status: brief.status }).toEqual({ who: who.label, status: 200 });
    }
  });

  it('the owner files its OWN document request on its session and decides it with step-up (self-decision lift, case A)', async () => {
    const id = await filed(await fileSession(OWNER, SOURCE, { refSha256: await commit('document', OWNER.accountId, SOURCE, newDoc()) }));
    const answer = await decide(OWNER, id);
    expect([answer.status, answer.json?.approval?.status, answer.json?.code ?? null]).toEqual([200, 'approved', null]);
  });

  it("the owner's Connector and Agent are refused SESSION_ONLY on decide", async () => {
    const id = await filed(await fileSession(ADMIN, SOURCE, { refSha256: await commit('document', OWNER.accountId, SOURCE, newDoc()) }));
    for (const who of [OWNER_CONN, OWNER_AGENT]) {
      const a = await call(who, 'POST', `/approvals/${id}/approve`, {});
      expect({ who: who.label, status: a.status, code: a.json?.code }).toEqual({ who: who.label, status: 403, code: 'SESSION_ONLY' });
    }
    expect((await approvalRow(id)).status).toBe('pending');
  });

  it('the owner without a step-up is refused STEP_UP_REQUIRED', async () => {
    const id = await filed(await fileSession(ADMIN, SOURCE, { refSha256: await commit('document', OWNER.accountId, SOURCE, newDoc()) }));
    const a = await call(OWNER, 'POST', `/approvals/${id}/approve`, {});
    expect([a.status, a.json?.code]).toEqual([403, 'STEP_UP_REQUIRED']);
    expect((await approvalRow(id)).status).toBe('pending');
  });

  it('the owner on a dashboard JWT (no stored login session) is refused DECIDER_SESSION_KIND', async () => {
    const id = await filed(await fileSession(ADMIN, SOURCE, { refSha256: await commit('document', OWNER.accountId, SOURCE, newDoc()) }));
    const handle = String((await pool.query('SELECT handle FROM principals WHERE id = $1', [OWNER.principalId])).rows[0].handle);
    const token = jwtLib.sign({ v: 2, sub: OWNER.principalId, handle, kind: 'human' }, process.env.JWT_SECRET, { expiresIn: '10m' });
    const viaJwt: Caller = { ...OWNER, label: 'owner-jwt', headers: { Authorization: `Bearer ${token}` } };
    const stepUpToken = (await stepUpService.mint(OWNER.principalId, 'approval.decide', id, 'password')).token;
    const a = await call(viaJwt, 'POST', `/approvals/${id}/approve`, { stepUpToken });
    expect([a.status, a.json?.code]).toEqual([403, 'DECIDER_SESSION_KIND']);
    expect((await approvalRow(id)).status).toBe('pending');
  });

  it('an Agent under an administrator Connector with admin reach never files: 404 byte-identical to an absent document', async () => {
    // services:admin never reaches an Agent, so the Agent guard on the administrator arm is defence in depth.
    expect(agentAdminIssue).toBe('ADMIN_NOT_AGENT_DELEGABLE');
    const sha = await commit('document', OWNER.accountId, SOURCE, newDoc());
    const absent = await fileBearer(ADMIN_AGENT, SOURCE, { refSha256: sha256(`absent-${tag()}`) });
    const a = await fileBearer(ADMIN_AGENT, SOURCE, { refSha256: sha });
    expect([a.status, a.json?.code]).toEqual([404, 'TARGET_NOT_FOUND']);
    expect(a.text).toBe(absent.text);
  });

  it("the owner's own Agent files on the owner arm (filedBy owner_agent)", async () => {
    const id = await filed(await fileBearer(OWNER_AGENT, SOURCE, { refSha256: await commit('document', OWNER.accountId, SOURCE, newDoc()) }));
    const spec = parseJson((await approvalRow(id)).change_spec);
    expect([spec.before.filingArm, spec.facts?.filedBy]).toEqual(['owner', 'owner_agent']);
  });

  it('an administrator Connector with services:admin but reach on ANOTHER source is the same 404', async () => {
    const sha = await commit('document', OWNER.accountId, SOURCE, newDoc());
    const absent = await fileBearer(ADMIN_CONN_NO_REACH, SOURCE, { refSha256: sha256(`absent-${tag()}`) });
    const a = await fileBearer(ADMIN_CONN_NO_REACH, SOURCE, { refSha256: sha });
    expect([a.status, a.json?.code]).toEqual([404, 'TARGET_NOT_FOUND']);
    expect(a.text).toBe(absent.text);
  });

  it('owner self-filed and self-decided, bytes retained: the owner reads no flag and no bytes line on any read; root does', async () => {
    const ref = newDoc();
    const id = await filed(await fileSession(OWNER, SOURCE, { refSha256: await commit('document', OWNER.accountId, SOURCE, ref) }));
    expect((await decide(OWNER, id)).status).toBe(200);
    const order = parseJson((await approvalRow(id)).applied_effect).order;
    const receipt = {
      version: 1, deployment: 'de-deployment', request: id, ref, closed_at: '2026-11-10T10:05:00+00:00',
      retained_shared: { cas: 2 }, backups: { retention_days: 30, deadline: '2026-12-10T10:05:00+00:00' },
    };
    const receiptSha = sha256(pythonCanonicalJson(receipt));
    const envelope = {
      ok: true, receipt_id: receiptIdOf('de-deployment', id, receiptSha), receipt_sha256: receiptSha, request_id: id, source: SOURCE,
      ref_sha256: sha256(ref), receipt, order_kid: order.kid, order_jti: order.jti,
      additional_residuals: ['governor_proposal_titles', GOVERNOR_DOCUMENT_PROPOSALS_RESIDUAL], document_verification: VERIFIED,
    };
    const recorded = await call(OWNER, 'POST', `/approvals/${id}/erasure-receipt`, {
      stepUpToken: (await stepUpService.mint(OWNER.principalId, 'knowledge.note.erasure.receipt', id, 'password')).token, envelope,
    });
    expect([recorded.status, recorded.json?.orderState]).toEqual([200, 'erased']);
    expect(recorded.text).not.toContain('retainedShared');
    expect(parseJson((await approvalRow(id)).applied_effect).receipt.retainedShared).toBe(true);
    for (const route of [`/approvals/${id}`, '/approvals?status=approved', '/approvals?view=hub&status=decided', '/approvals?view=hub']) {
      const r = await call(OWNER, 'GET', route);
      expect({ route, status: r.status, flag: keysOf(r.json).includes('retainedShared'), bytes: r.text.includes(DOCUMENT_ERASE_BYTES_RETAINED) })
        .toEqual({ route, status: 200, flag: false, bytes: false });
    }
    const viaMcp = await mcp(OWNER_CONN, 'relayhall_access_request', { action: 'status', approvalId: id });
    expect({ flag: viaMcp.text.includes('retainedShared'), bytes: viaMcp.text.includes(DOCUMENT_ERASE_BYTES_RETAINED) }).toEqual({ flag: false, bytes: false });
    const rootRead = await call(ROOT, 'GET', `/approvals/${id}`);
    expect(rootRead.json?.decision?.documentErase?.bytesStatus).toBe(DOCUMENT_ERASE_BYTES_RETAINED);
  });
});
