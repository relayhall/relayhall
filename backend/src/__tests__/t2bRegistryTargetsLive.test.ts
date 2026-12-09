/**
 * Live verification for slice F2 · MAIN T2b targets: registry
 * (card 2994beef-acd4-472a-8d7d-0b766ca6a649; MAIN-DERIVES-REFOLD-DRAFT-2026-11-04-v5.md).
 *
 * Covers:
 *   - Migration 183 (`183_main_t2b_registry_targets.sql`): idempotence, 51-type
 *     vocabulary in `approvals_target_type_check` (49 from 182 + 2 T2b targets),
 *     and upgrade from 182.
 *   - Drill d22:
 *     1. `skill.owner` (`PUT /skills/:id/owner`, X5): bearer refusal enrichment
 *        with `file.targetType = 'skill.owner'`, `file.targetId`, and `file.change`;
 *        standing check (`403 REQUEST_STANDING_NONE`); validation refusals;
 *        person-to-person and person-to-Group ownership transfer via filed change
 *        request; self-decision refusal (`403 SELF_DECISION_REFUSED`);
 *        stale check (`409 EDIT_STALE` / `TARGET_CHANGED`); and `skill.owner.change`
 *        audit row carrying `decisionLedger` and clause 9(f) Group fields.
 *     2. `knowledge.forge_declaration` (`RP3`, `RP4`, `RP5`, `RP6`): bearer refusal
 *        enrichment on `POST /knowledge-repositories/forge-hosts`,
 *        `PATCH /knowledge-repositories/forge-hosts/:id`,
 *        `POST /knowledge-repositories/forge-credentials`, and
 *        `PATCH /knowledge-repositories/forge-credentials/:id`; standing check
 *        (`403 REQUEST_STANDING_NONE`); filing and deciding host declare, host
 *        change, credential declare, and credential change; stale check
 *        (`409 EDIT_STALE` / `TARGET_CHANGED`); and audit rows carrying `stepUp`
 *        and `decisionLedger`.
 */

import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import path from 'path';
import express from 'express';
import { Pool } from 'pg';
import { replayInRolledBackTransaction, setAsideRowsOnlyLaterMigrationsAdmit } from './support/migrationReplay';
import { requireLiveDatabase } from './support/liveSuiteDatabase';
import { insertGroupRow } from './support/groupRows';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL || process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || '';
const TEST_DB_NAME = (() => {
  try { return new URL(TEST_DB_URL).pathname.replace(/^\//, ''); } catch { return ''; }
})();
const HAS_LIVE_DB = requireLiveDatabase('t2bRegistryTargetsLive', TEST_DB_URL);
if (HAS_LIVE_DB) {
  const parsedUrl = new URL(TEST_DB_URL);
  process.env.DATABASE_URL = TEST_DB_URL;
  process.env.DB_HOST = parsedUrl.hostname || '127.0.0.1';
  process.env.DB_PORT = parsedUrl.port || '5432';
  process.env.DB_NAME = TEST_DB_NAME;
  process.env.DB_USER = decodeURIComponent(parsedUrl.username || 'postgres');
  process.env.DB_PASSWORD = decodeURIComponent(parsedUrl.password || 'postgres');
}
process.env.AUTH_DEV_STUB = 'false';
process.env.RELAYHALL_SESSIONS = 'on';
const describeLive = HAS_LIVE_DB ? describe : describe.skip;

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { pool }: { pool: Pool } = require('../db/connection');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { registerProtectedRoutes } = require('../routeRegistry');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { authMiddleware } = require('../middleware/auth');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { apiErrorHandler } = require('../utils/apiErrors');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { jsonBodyOptions } = require('../utils/jsonBodyTypes');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { stepUpService } = require('../services/StepUpService');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { principalService } = require('../services/PrincipalService');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { CHANGE_TARGET_TYPES, T2B_REGISTRY_TARGET_TYPES } = require('../utils/changeTargets');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const mcpRoutes = require('../mcp/httpRoute').default;
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');

jest.setTimeout(300_000);

const MIGRATIONS = path.join(__dirname, '..', 'migrations');
const FILE_182 = path.join(MIGRATIONS, '182_main_t2a_task_targets.sql');
const FILE_183 = path.join(MIGRATIONS, '183_main_t2b_registry_targets.sql');
const FILE_187 = path.join(MIGRATIONS, '187_main_t3d_e716_targets.sql');
const FILE_189 = path.join(MIGRATIONS, '189_knowledge_note_erase_target.sql');
// DD-7 (card 7caff884): 190 restates 189's vocabulary plus knowledge.document_erase; it is now the newest.
const FILE_190 = path.join(MIGRATIONS, '190_knowledge_document_erase_target.sql');
const FILE_198 = path.join(MIGRATIONS, '198_connector_object_cap_target.sql');
const FILE_200 = path.join(MIGRATIONS, '200_gateway_change_targets.sql');
// CodeMap v2 RM-1b (E961(b)): 202 restates 200's vocabulary plus knowledge.repository_rebuild; it is now the newest.
const FILE_202 = path.join(MIGRATIONS, '202_codemap_cq2_cq3_contract.sql');
// F9 Tool Registry Slice 1 (E1053): 207 restates 202's 78 targets plus 4 tool.* targets.
const FILE_207 = path.join(MIGRATIONS, '207_tool_registry.sql');
const FILE_215 = path.join(MIGRATIONS, '215_f8_messaging_gateway_completion.sql');
const FILE_216 = path.join(MIGRATIONS, '216_rc_approvals_target_type_union.sql');
const FILE_219 = path.join(MIGRATIONS, '219_connector_selectability.sql');
const FILE_228 = path.join(MIGRATIONS, '228_execution_setting_change_requests.sql');
// F7-QUOTA S2 (card 5908f92c) - reserved slot 232 (230-231 held in RESERVED): principal.quota appended.
const FILE_232 = path.join(MIGRATIONS, '232_principal_quota_overrides.sql');
// Runner identity S1 (card 7ad3f3f0) - reserved slot 234 (233 held in RESERVED): connector.invoker_disclosure appended.
const FILE_234 = path.join(MIGRATIONS, '234_invoker_provenance_and_disclosure.sql');
const REASON = 'F2-MAIN T2b drill d22: filing registry human act for review and decision.';
const SYSTEM_ACTOR = { handle: 't2b-suite', authMethod: 'system' as const };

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

interface Caller {
  label: string;
  accountId: string;
  principalId: string;
  headers: Record<string, string>;
}

interface Answer {
  status: number;
  json: any;
}

const tag = (): string => `${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;

async function call(
  who: Caller,
  method: string,
  route: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<Answer> {
  const headers: Record<string, string> = {
    'Idempotency-Key': `t2b-idem-${tag()}-${crypto.randomUUID()}`,
    ...who.headers,
    ...extraHeaders,
  };
  let payload: string | undefined;
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(`${origin}${route}`, { method, headers, body: payload });
  const text = await res.text();
  let json: any = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text }; }
  return { status: res.status, json };
}

async function person(label: string, role: 'admin' | 'operator' | 'editor' | 'user'): Promise<Caller> {
  const handle = role === 'admin' && label === 'root' ? 'root' : `t2b-${label}-${tag()}`;
  const upserted = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, role, status)
     VALUES ('human', $1, $2, $3, 'active')
     ON CONFLICT (handle) DO UPDATE SET role = EXCLUDED.role, status = 'active', legacy_identity = FALSE
     RETURNING id`,
    [handle, handle, role],
  );
  const id = String(upserted.rows[0].id);
  const session = await loginSessionService.mint({ principalId: id });
  return {
    label,
    accountId: id,
    principalId: id,
    headers: {
      Cookie: `${SESSION_COOKIE_NAME}=${session.token}`,
    },
  };
}

async function connectorOf(
  label: string,
  accountId: string,
  scopes: string[],
  accountControl = false,
): Promise<Caller> {
  const handle = `t2b-conn-${label}-${tag()}`;
  const created = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, owner_control_account_id, own_expression)
     VALUES ('service', $1, $1, 'active', $2, $3, $4::jsonb) RETURNING id`,
    [
      handle,
      accountId,
      accountControl ? accountId : null,
      JSON.stringify({ scopes: 'parent', objects: 'parent' }),
    ],
  );
  const principalId = String(created.rows[0].id);
  const issued = await principalService.issueCredential(
    { principalId, scopes, label: `t2b-${tag()}`, transport: 'any' },
    SYSTEM_ACTOR,
  );
  return {
    label,
    accountId,
    principalId,
    headers: { Authorization: `Bearer ${issued.fullKey}` },
  };
}

async function stepUp(who: Caller, action: string, targetId: string): Promise<string> {
  return (await stepUpService.mint(who.principalId, action, targetId, 'password')).token;
}

async function fileBearer(who: Caller, fileBlock: Record<string, unknown>): Promise<Answer> {
  return call(who, 'POST', '/delegation/access-requests', {
    kind: 'change',
    reason: REASON,
    targetType: fileBlock.targetType,
    ...(fileBlock.targetId !== undefined ? { targetId: fileBlock.targetId } : {}),
    ...(fileBlock.granteePrincipalId !== undefined ? { granteePrincipalId: fileBlock.granteePrincipalId } : {}),
    ...(fileBlock.change !== undefined ? { change: fileBlock.change } : {}),
  });
}

async function decide(decider: Caller, approvalId: string, decision: 'approve' | 'deny' = 'approve'): Promise<Answer> {
  const token = await stepUp(decider, 'approval.decide', approvalId);
  return call(decider, 'POST', `/approvals/${approvalId}/${decision}`, { stepUpToken: token });
}

function vocabularyOf(file: string): string[] {
  const text = fs.readFileSync(file, 'utf8');
  const start = text.indexOf('ADD CONSTRAINT approvals_target_type_check');
  if (start < 0) throw new Error(`approvals_target_type_check is not in ${path.basename(file)}`);
  return [...text.slice(start, text.indexOf('));', start)).matchAll(/'([a-z_.]+)'/g)].map((m) => m[1]);
}

let ROOT: Caller;
let OPERATOR: Caller;
let AUTHOR: Caller;
let REVIEWER: Caller;
let OUTSIDER: Caller;
let sharedProjectId: string;
let teamGroupId: string;
let authorBearer: Caller;
let outsiderBearer: Caller;
let operatorBearer: Caller;
let operatorAdminBearer: Caller;

beforeAll(async () => {
  if (!HAS_LIVE_DB) return;
  await new Promise<void>((resolve) => { server = buildApp().listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  ROOT = await person('root', 'admin');
  OPERATOR = await person('operator', 'operator');
  AUTHOR = await person('author', 'editor');
  REVIEWER = await person('reviewer', 'editor');
  OUTSIDER = await person('outsider', 'user');

  const proj = await call(AUTHOR, 'POST', '/projects', { name: `t2b-proj-${tag()}` });
  expect(proj.status).toBe(201);
  sharedProjectId = String(proj.json.project.id);

  // Create an active Group with AUTHOR as a member & owner steward.
  const grpId = await insertGroupRow(pool, { name: `t2b group ${tag()}` });
  await pool.query(
    `INSERT INTO group_members (group_id, account_principal_id, source) VALUES ($1, $2, 'local')`,
    [grpId, AUTHOR.accountId],
  );
  await pool.query(
    `INSERT INTO group_stewards (group_id, account_principal_id, role, appointed_by_principal_id) VALUES ($1, $2, 'owner', $3)`,
    [grpId, AUTHOR.accountId, ROOT.accountId],
  );
  teamGroupId = grpId;

  authorBearer = await connectorOf(
    'author',
    AUTHOR.accountId,
    ['skills:read', 'skills:write', 'projects:read'],
    false,
  );
  outsiderBearer = await connectorOf(
    'outsider',
    OUTSIDER.accountId,
    ['skills:read', 'projects:read'],
    false,
  );
  operatorBearer = await connectorOf(
    'operator',
    OPERATOR.accountId,
    ['skills:read', 'skills:write', 'knowledge-repositories:read', 'knowledge-repositories:write'],
    false,
  );
  operatorAdminBearer = await connectorOf(
    'operator-admin',
    OPERATOR.accountId,
    ['skills:read', 'skills:write', 'skills:admin', 'knowledge-repositories:read', 'knowledge-repositories:write', 'knowledge-repositories:admin'],
    false,
  );
});

afterAll(async () => {
  if (!HAS_LIVE_DB) return;
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

describe('(M-static) migration 183 static vocabulary', () => {
  it("lists all 51 CHANGE_TARGET_TYPES in 182's order plus the 2 T2b targets", () => {
    const t2b = ['skill.owner', 'knowledge.forge_declaration'];
    expect([...T2B_REGISTRY_TARGET_TYPES]).toEqual(t2b);
    expect(vocabularyOf(FILE_183)).toEqual([...vocabularyOf(FILE_182), ...t2b]);
    expect(vocabularyOf(FILE_198)).toEqual([...vocabularyOf(FILE_190), 'connector.object_cap']);
    expect(vocabularyOf(FILE_234)).toEqual([...CHANGE_TARGET_TYPES]);
    expect(vocabularyOf(FILE_228)).toEqual([...vocabularyOf(FILE_219), 'task.execution_settings']);
    expect(vocabularyOf(FILE_232)).toEqual([...vocabularyOf(FILE_228), 'principal.quota']);
    expect(vocabularyOf(FILE_234)).toEqual([...vocabularyOf(FILE_232), 'connector.invoker_disclosure']);
    expect(vocabularyOf(FILE_216)).toEqual([...vocabularyOf(FILE_207), 'gateway.broker_audience', 'gateway.watchdog_override']);
    expect(vocabularyOf(FILE_219)).toEqual([...vocabularyOf(FILE_216), 'task.connector_selection', 'service.selectability_share']);
    expect(vocabularyOf(FILE_207)).toEqual([...vocabularyOf(FILE_202), 'tool.connector.enable', 'tool.connector.disable', 'tool.connector.owner', 'tool.manager_group.set']);
    expect(vocabularyOf(FILE_215)).toEqual([...vocabularyOf(FILE_202), 'gateway.broker_audience', 'gateway.watchdog_override']);
    expect(vocabularyOf(FILE_202)).toEqual([...vocabularyOf(FILE_200), 'knowledge.repository_rebuild']);
    expect(vocabularyOf(FILE_200)).toEqual([...vocabularyOf(FILE_198), 'gateway.installation_bind', 'gateway.venue_override', 'gateway.venue_bind', 'identity.platform_link_revoke']);
    expect(vocabularyOf(FILE_190)).toEqual([...vocabularyOf(FILE_189), 'knowledge.document_erase']);
    expect(vocabularyOf(FILE_189)).toEqual([...vocabularyOf(FILE_187), 'knowledge.note_erase']);
    expect(vocabularyOf(FILE_183)).toHaveLength(51);
  });
});

// ═════════════════════════════ (M) migration 183 ═════════════════════════════

describeLive('(M) migration 183 (183_main_t2b_registry_targets.sql)', () => {
  const T2B_TARGETS = ['skill.owner', 'knowledge.forge_declaration'];

  it('M183-1: re-applies twice in a rolled-back transaction and changes nothing', async () => {
    const sql = fs.readFileSync(FILE_183, 'utf8');
    await replayInRolledBackTransaction(pool, 'the replay of migration 183', async (client) => {
      await setAsideRowsOnlyLaterMigrationsAdmit(client, path.basename(FILE_183));
      await client.query(sql);
      await client.query(sql);
    });
  });

  it("M183-2: its CHECK is 182's, in 182's order, with the 2 T2b targets appended (51 total), matching CHANGE_TARGET_TYPES", async () => {
    expect(vocabularyOf(FILE_183)).toEqual([...vocabularyOf(FILE_182), ...T2B_TARGETS]);
    expect(vocabularyOf(FILE_183)).toHaveLength(51);
    const def = String((await pool.query(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'approvals_target_type_check' AND conrelid = 'approvals'::regclass`,
    )).rows[0].def);
    const live = [...def.matchAll(/'([a-z_.]+)'::text/g)].map((m) => m[1]);
    expect(live).toEqual([...CHANGE_TARGET_TYPES]);
    expect(vocabularyOf(FILE_198)).toEqual([...vocabularyOf(FILE_190), 'connector.object_cap']);
    expect(live).toEqual(vocabularyOf(FILE_234));
    expect(vocabularyOf(FILE_228)).toEqual([...vocabularyOf(FILE_219), 'task.execution_settings']);
    expect(vocabularyOf(FILE_232)).toEqual([...vocabularyOf(FILE_228), 'principal.quota']);
    expect(vocabularyOf(FILE_234)).toEqual([...vocabularyOf(FILE_232), 'connector.invoker_disclosure']);
    expect(vocabularyOf(FILE_219)).toEqual([...vocabularyOf(FILE_216), 'task.connector_selection', 'service.selectability_share']);
    expect(vocabularyOf(FILE_216)).toEqual([...vocabularyOf(FILE_207), 'gateway.broker_audience', 'gateway.watchdog_override']);
    expect(vocabularyOf(FILE_219)).toEqual([...vocabularyOf(FILE_216), 'task.connector_selection', 'service.selectability_share']);
    expect(vocabularyOf(FILE_207)).toEqual([...vocabularyOf(FILE_202), 'tool.connector.enable', 'tool.connector.disable', 'tool.connector.owner', 'tool.manager_group.set']);
    expect(vocabularyOf(FILE_215)).toEqual([...vocabularyOf(FILE_202), 'gateway.broker_audience', 'gateway.watchdog_override']);
    expect(vocabularyOf(FILE_202)).toEqual([...vocabularyOf(FILE_200), 'knowledge.repository_rebuild']);
    expect(vocabularyOf(FILE_200)).toEqual([...vocabularyOf(FILE_198), 'gateway.installation_bind', 'gateway.venue_override', 'gateway.venue_bind', 'identity.platform_link_revoke']);
  });

  it("M183-3: the upgrade from 182's vocabulary refuses the 2 new types before 183 and admits them after", async () => {
    const probe = async (client: any, targetType: string): Promise<string | null> => {
      await client.query('SAVEPOINT probe');
      try {
        await client.query(
          `INSERT INTO approvals (kind, status, requester_principal_id, session_evidence, requested_scopes, pending_expires_at,
             target_type, target_id, change_spec, reason)
           VALUES ('change', 'pending', $1, '{}'::jsonb, '[]'::jsonb, NOW() + INTERVAL '1 day', $2, 'probe', '{}'::jsonb, $3)`,
          [AUTHOR.principalId, targetType, REASON],
        );
        await client.query('SET CONSTRAINTS ALL DEFERRED');
        return null;
      } catch (e: any) {
        return String(e?.code);
      } finally {
        await client.query('ROLLBACK TO SAVEPOINT probe');
      }
    };
    await replayInRolledBackTransaction(pool, 'the upgrade from 182 to 183', async (client) => {
      await setAsideRowsOnlyLaterMigrationsAdmit(client, path.basename(FILE_182));
      await client.query(fs.readFileSync(FILE_182, 'utf8'));
      for (const target of T2B_TARGETS) expect(await probe(client, target)).toBe('23514');
      expect(await probe(client, 'task.archive')).toBeNull();
      await client.query(fs.readFileSync(FILE_183, 'utf8'));
      for (const target of T2B_TARGETS) expect(await probe(client, target)).toBeNull();
    });
  });
});

// ═════════════════════════════ (d22-1) skill.owner ═══════════════════════════

describeLive('(d22-1) skill.owner (X5)', () => {
  async function createPublishedSkill(ownerCaller: Caller): Promise<{ id: string; revision: string; name: string }> {
    const name = `t2b-skill-${tag()}`;
    const created = await call(ownerCaller, 'POST', '/skills', {
      name,
      description: 'T2b skill ownership drill',
      usage_instructions: 'v1',
    });
    expect(created.status).toBe(201);
    const id = String(created.json.skill.id);
    const rev1 = String((await pool.query('SELECT revision::text AS r FROM skills WHERE id = $1', [id])).rows[0].r);
    const sub = await call(
      ownerCaller,
      'POST',
      `/skills/${id}/versions/1/submit-review`,
      {},
      { 'If-Match': rev1 },
    );
    expect(sub.status).toBe(200);
    const rev2 = String((await pool.query('SELECT revision::text AS r FROM skills WHERE id = $1', [id])).rows[0].r);
    const pub = await call(
      ROOT,
      'POST',
      `/skills/${id}/versions/1/publish`,
      {},
      { 'If-Match': rev2 },
    );
    expect(pub.status).toBe(200);
    const rev3 = String((await pool.query('SELECT revision::text AS r FROM skills WHERE id = $1', [id])).rows[0].r);
    return {
      id,
      revision: rev3,
      name,
    };
  }

  it('refuses bearer PUT /skills/:id/owner (X5) with file block, enforces standing & validation, and transfers ownership to a person and to a Group with decisionLedger', async () => {
    const skill = await createPublishedSkill(AUTHOR);

    // 1. Bearer without skills:admin is refused 403 FORBIDDEN with X5 file block
    const refusedBearer = await call(
      authorBearer,
      'PUT',
      `/skills/${skill.id}/owner`,
      { ownerPrincipalId: REVIEWER.accountId, reason: 'Hand over skill' },
      { 'If-Match': `"${skill.revision}"` },
    );
    expect(refusedBearer.status).toBe(403);
    expect(refusedBearer.json.standard).toBe('BEARER_ACT_REQUIRES_SESSION');
    expect(refusedBearer.json.actId).toBe('X5');
    expect(refusedBearer.json.file).toMatchObject({
      targetType: 'skill.owner',
      targetId: skill.id,
      change: {
        ownerPrincipalId: REVIEWER.accountId,
        expectedRevision: skill.revision,
        reason: 'Hand over skill',
      },
    });

    // 2. Bearer with skills:admin transferring to a Group is refused 403 GROUP_OWNER_SESSION_ONLY with X5 file block
    const refusedGroupBearer = await call(
      operatorAdminBearer,
      'PUT',
      `/skills/${skill.id}/owner`,
      { ownerPrincipalId: teamGroupId, reason: 'Move skill to group' },
      { 'If-Match': `"${skill.revision}"` },
    );
    expect(refusedGroupBearer.status).toBe(403);
    expect(refusedGroupBearer.json.code).toBe('GROUP_OWNER_SESSION_ONLY');
    expect(refusedGroupBearer.json.standard).toBe('BEARER_ACT_REQUIRES_SESSION');
    expect(refusedGroupBearer.json.actId).toBe('X5');
    expect(refusedGroupBearer.json.file?.targetType).toBe('skill.owner');

    // 3. Outsider bearer has no standing to file skill.owner
    const refusedStanding = await fileBearer(outsiderBearer, {
      targetType: 'skill.owner',
      targetId: skill.id,
      change: {
        ownerPrincipalId: REVIEWER.accountId,
        expectedRevision: skill.revision,
        reason: 'Outsider attempt',
      },
    });
    expect(refusedStanding.status).toBe(403);
    expect(refusedStanding.json.code).toBe('REQUEST_STANDING_NONE');

    // 4. Validation refusals: ALREADY_HELD and REVISION_CONFLICT
    const sameOwner = await fileBearer(authorBearer, {
      targetType: 'skill.owner',
      targetId: skill.id,
      change: {
        ownerPrincipalId: AUTHOR.accountId,
        expectedRevision: skill.revision,
        reason: 'Already owner',
      },
    });
    expect(sameOwner.status).toBe(409);
    expect(sameOwner.json.code).toBe('ALREADY_HELD');

    const badRev = await fileBearer(authorBearer, {
      targetType: 'skill.owner',
      targetId: skill.id,
      change: {
        ownerPrincipalId: REVIEWER.accountId,
        expectedRevision: crypto.randomUUID(),
        reason: 'Wrong revision',
      },
    });
    expect(badRev.status).toBe(409);
    expect(badRev.json.code).toBe('REVISION_CONFLICT');

    // 5. Person-to-person transfer: filed by AUTHOR's bearer from the refusal file block, decided by OPERATOR
    const filedPerson = await fileBearer(authorBearer, refusedBearer.json.file);
    expect(filedPerson.status).toBe(202);
    const approvalId1 = String(filedPerson.json.approval.id);

    // Self-decision guard: AUTHOR (requester) cannot decide
    const selfDecide = await decide(AUTHOR, approvalId1, 'approve');
    expect(selfDecide.status).toBe(403);
    expect(selfDecide.json.code).toBe('SELF_DECISION_REFUSED');

    const decidedPerson = await decide(OPERATOR, approvalId1, 'approve');
    expect(decidedPerson.status).toBe(200);
    expect(decidedPerson.json.approval.status).toBe('approved');

    const afterPersonRow = (
      await pool.query('SELECT owner_principal_id::text AS owner, revision::text AS revision FROM skills WHERE id = $1', [skill.id])
    ).rows[0];
    expect(afterPersonRow.owner).toBe(REVIEWER.accountId);
    const revAfterPerson = String(afterPersonRow.revision);

    const auditPerson = await pool.query(
      `SELECT metadata FROM audit_events WHERE action = 'skill.owner.change' AND resource_id = $1 AND outcome = 'success' ORDER BY occurred_at DESC LIMIT 1`,
      [skill.id],
    );
    expect(auditPerson.rows).toHaveLength(1);
    expect(auditPerson.rows[0].metadata).toMatchObject({
      oldOwnerPrincipalId: AUTHOR.accountId,
      newOwnerPrincipalId: REVIEWER.accountId,
      reason: 'Hand over skill',
      decisionLedger: expect.objectContaining({
        approvalId: approvalId1,
        targetType: 'skill.owner',
        deciderStanding: 'administrator',
      }),
    });

    // 6. Person-to-Group transfer: filed by OPERATOR's bearer, decided by ROOT with one step-up
    const filedGroup = await fileBearer(operatorBearer, {
      targetType: 'skill.owner',
      targetId: skill.id,
      change: {
        ownerPrincipalId: teamGroupId,
        expectedRevision: revAfterPerson,
        reason: 'Transfer skill ownership to team group',
      },
    });
    expect(filedGroup.status).toBe(202);
    const approvalId2 = String(filedGroup.json.approval.id);

    // AUTHOR (non-administrator) cannot see or decide a skill.owner request
    const grpMemberSelf = await decide(AUTHOR, approvalId2, 'approve');
    expect(grpMemberSelf.status).toBe(404);
    expect(grpMemberSelf.json.code).toBe('APPROVAL_NOT_FOUND');

    const decidedGroup = await decide(ROOT, approvalId2, 'approve');
    expect(decidedGroup.status).toBe(200);
    expect(decidedGroup.json.approval.status).toBe('approved');

    const afterGroupRow = (
      await pool.query('SELECT owner_principal_id::text AS owner, revision::text AS revision FROM skills WHERE id = $1', [skill.id])
    ).rows[0];
    expect(afterGroupRow.owner).toBe(teamGroupId);

    const auditGroup = await pool.query(
      `SELECT metadata FROM audit_events WHERE action = 'skill.owner.change' AND resource_id = $1 AND outcome = 'success' ORDER BY occurred_at DESC LIMIT 1`,
      [skill.id],
    );
    expect(auditGroup.rows).toHaveLength(1);
    expect(auditGroup.rows[0].metadata).toMatchObject({
      oldOwnerPrincipalId: REVIEWER.accountId,
      newOwnerPrincipalId: teamGroupId,
      oldOwnerKind: 'human',
      newOwnerKind: 'group',
      groupMemberCountAtTransfer: 1,
      deciderStanding: 'root',
      decisionLedger: expect.objectContaining({
        approvalId: approvalId2,
        targetType: 'skill.owner',
        deciderStanding: 'root',
      }),
    });
  });

  it('lapses a pending skill.owner request TARGET_CHANGED (409 EDIT_STALE) when the Skill revision changes before decision', async () => {
    const skill = await createPublishedSkill(AUTHOR);
    const filed = await fileBearer(authorBearer, {
      targetType: 'skill.owner',
      targetId: skill.id,
      change: {
        ownerPrincipalId: REVIEWER.accountId,
        expectedRevision: skill.revision,
        reason: 'Will become stale',
      },
    });
    expect(filed.status).toBe(202);
    const approvalId = String(filed.json.approval.id);

    // Mutate the skill's revision before decision
    await pool.query('UPDATE skills SET revision = gen_random_uuid() WHERE id = $1', [skill.id]);

    const staleDecision = await decide(ROOT, approvalId, 'approve');
    expect(staleDecision.status).toBe(409);
    expect(staleDecision.json.code).toBe('EDIT_STALE');
    const staleRow = (await pool.query('SELECT status, lapse_reason FROM approvals WHERE id = $1', [approvalId])).rows[0];
    expect(staleRow).toEqual({ status: 'lapsed', lapse_reason: 'TARGET_CHANGED' });
  });
});

// ═════════════════════ (d22-2) knowledge.forge_declaration ═══════════════════

describeLive('(d22-2) knowledge.forge_declaration (RP3, RP4, RP5, RP6)', () => {
  it('enriches bearer 403 refusals on RP3-RP6, enforces administrator standing, and applies host & credential declare/change with decisionLedger', async () => {
    const hostName = `forge-${tag()}.example.org`;
    const credName = `forge/cred-${tag()}`.slice(0, 48);

    // 1. RP3 bearer refusal on POST /knowledge-repositories/forge-hosts
    const refusedRp3 = await call(operatorAdminBearer, 'POST', '/knowledge-repositories/forge-hosts', {
      host: hostName,
      schemes: ['https'],
      allowPrivateAddress: false,
      requireCredential: false,
    });
    expect(refusedRp3.status).toBe(403);
    expect(refusedRp3.json.standard).toBe('BEARER_ACT_REQUIRES_SESSION');
    expect(refusedRp3.json.actId).toBe('RP3');
    expect(refusedRp3.json.file).toMatchObject({
      targetType: 'knowledge.forge_declaration',
      change: {
        kind: 'host',
        operation: 'declare',
        host: hostName,
        schemes: ['https'],
        allowPrivateAddress: false,
        requireCredential: false,
      },
    });

    // 2. Non-administrator bearer (authorBearer) is refused 403 REQUEST_STANDING_NONE
    const refusedStanding = await fileBearer(authorBearer, refusedRp3.json.file);
    expect(refusedStanding.status).toBe(403);
    expect(refusedStanding.json.code).toBe('REQUEST_STANDING_NONE');

    // 3. Administrator bearer (operatorBearer) files RP3 host declare; ROOT decides with step-up
    const filedHostDeclare = await fileBearer(operatorBearer, refusedRp3.json.file);
    expect(filedHostDeclare.status).toBe(202);
    const hostDeclareApprovalId = String(filedHostDeclare.json.approval.id);

    // Non-administrator (AUTHOR) cannot see or decide a forge_declaration request
    const nonAdminHostDecide = await decide(AUTHOR, hostDeclareApprovalId, 'approve');
    expect(nonAdminHostDecide.status).toBe(404);
    expect(nonAdminHostDecide.json.code).toBe('APPROVAL_NOT_FOUND');

    const decidedHostDeclare = await decide(ROOT, hostDeclareApprovalId, 'approve');
    expect(decidedHostDeclare.status).toBe(200);
    expect(decidedHostDeclare.json.approval.status).toBe('approved');
    const hostId = String(decidedHostDeclare.json.approval.change.appliedEffect.forgeHost.id);
    expect(hostId).toMatch(/^[0-9a-f-]{36}$/i);

    const auditHostDeclare = await pool.query(
      `SELECT metadata FROM audit_events WHERE action = 'knowledge.forge.host.declare' AND resource_id = $1 AND outcome = 'success' ORDER BY occurred_at DESC LIMIT 1`,
      [hostId],
    );
    expect(auditHostDeclare.rows).toHaveLength(1);
    expect(auditHostDeclare.rows[0].metadata).toMatchObject({
      host: hostName,
      requireCredential: false,
      stepUp: expect.objectContaining({ method: 'password' }),
      decisionLedger: expect.objectContaining({
        approvalId: hostDeclareApprovalId,
        targetType: 'knowledge.forge_declaration',
        deciderStanding: 'root',
      }),
    });

    // 4. RP4 bearer refusal on PATCH /knowledge-repositories/forge-hosts/:id, then file & decide
    const refusedRp4 = await call(operatorAdminBearer, 'PATCH', `/knowledge-repositories/forge-hosts/${hostId}`, {
      requireCredential: true,
    });
    expect(refusedRp4.status).toBe(403);
    expect(refusedRp4.json.standard).toBe('BEARER_ACT_REQUIRES_SESSION');
    expect(refusedRp4.json.actId).toBe('RP4');
    expect(refusedRp4.json.file).toMatchObject({
      targetType: 'knowledge.forge_declaration',
      targetId: hostId,
      change: {
        kind: 'host',
        operation: 'change',
        requireCredential: true,
      },
    });

    const filedHostChange = await fileBearer(operatorBearer, refusedRp4.json.file);
    expect(filedHostChange.status).toBe(202);
    const hostChangeApprovalId = String(filedHostChange.json.approval.id);

    const decidedHostChange = await decide(ROOT, hostChangeApprovalId, 'approve');
    expect(decidedHostChange.status).toBe(200);
    expect(decidedHostChange.json.approval.change.appliedEffect.forgeHost.requireCredential).toBe(true);

    const auditHostChange = await pool.query(
      `SELECT metadata FROM audit_events WHERE action = 'knowledge.forge.host.change' AND resource_id = $1 AND outcome = 'success' ORDER BY occurred_at DESC LIMIT 1`,
      [hostId],
    );
    expect(auditHostChange.rows).toHaveLength(1);
    expect(auditHostChange.rows[0].metadata).toMatchObject({
      before: expect.objectContaining({ requireCredential: false }),
      after: expect.objectContaining({ requireCredential: true }),
      decisionLedger: expect.objectContaining({
        approvalId: hostChangeApprovalId,
        targetType: 'knowledge.forge_declaration',
      }),
    });

    // 5. RP5 bearer refusal on POST /knowledge-repositories/forge-credentials, then file & decide
    const refusedRp5 = await call(operatorAdminBearer, 'POST', '/knowledge-repositories/forge-credentials', {
      name: credName,
      host: hostId,
      allowedUrlPrefixes: [`https://${hostName}/org/`],
      usableBy: [teamGroupId],
      audienceCeiling: {
        groups: [teamGroupId],
        projects: [],
      },
    });
    expect(refusedRp5.status).toBe(403);
    expect(refusedRp5.json.standard).toBe('BEARER_ACT_REQUIRES_SESSION');
    expect(refusedRp5.json.actId).toBe('RP5');
    expect(refusedRp5.json.file).toMatchObject({
      targetType: 'knowledge.forge_declaration',
      change: {
        kind: 'credential',
        operation: 'declare',
        name: credName,
        host: hostId,
      },
    });

    const filedCredDeclare = await fileBearer(operatorBearer, refusedRp5.json.file);
    expect(filedCredDeclare.status).toBe(202);
    const credDeclareApprovalId = String(filedCredDeclare.json.approval.id);

    const decidedCredDeclare = await decide(ROOT, credDeclareApprovalId, 'approve');
    expect(decidedCredDeclare.status).toBe(200);
    const credId = String(decidedCredDeclare.json.approval.change.appliedEffect.forgeCredential.id);
    expect(credId).toMatch(/^[0-9a-f-]{36}$/i);

    const auditCredDeclare = await pool.query(
      `SELECT metadata FROM audit_events WHERE action = 'knowledge.forge.credential.declare' AND resource_id = $1 AND outcome = 'success' ORDER BY occurred_at DESC LIMIT 1`,
      [credId],
    );
    expect(auditCredDeclare.rows).toHaveLength(1);
    expect(auditCredDeclare.rows[0].metadata).toMatchObject({
      name: credName,
      hostId,
      decisionLedger: expect.objectContaining({
        approvalId: credDeclareApprovalId,
        targetType: 'knowledge.forge_declaration',
      }),
    });

    // 6. RP6 bearer refusal on PATCH /knowledge-repositories/forge-credentials/:id, then file & decide
    const refusedRp6 = await call(operatorAdminBearer, 'PATCH', `/knowledge-repositories/forge-credentials/${credId}`, {
      audienceCeiling: {
        groups: [teamGroupId],
        projects: [sharedProjectId],
      },
    });
    expect(refusedRp6.status).toBe(403);
    expect(refusedRp6.json.standard).toBe('BEARER_ACT_REQUIRES_SESSION');
    expect(refusedRp6.json.actId).toBe('RP6');
    expect(refusedRp6.json.file).toMatchObject({
      targetType: 'knowledge.forge_declaration',
      targetId: credId,
      change: {
        kind: 'credential',
        operation: 'change',
        audienceCeiling: {
          groups: [teamGroupId],
          projects: [sharedProjectId],
        },
      },
    });

    const filedCredChange = await fileBearer(operatorBearer, refusedRp6.json.file);
    expect(filedCredChange.status).toBe(202);
    const credChangeApprovalId = String(filedCredChange.json.approval.id);

    const decidedCredChange = await decide(ROOT, credChangeApprovalId, 'approve');
    expect(decidedCredChange.status).toBe(200);
    expect(decidedCredChange.json.approval.change.appliedEffect.forgeCredential.audienceCeiling).toEqual({
      groups: [teamGroupId],
      projects: [sharedProjectId],
    });

    const auditCredChange = await pool.query(
      `SELECT metadata FROM audit_events WHERE action = 'knowledge.forge.credential.change' AND resource_id = $1 AND outcome = 'success' ORDER BY occurred_at DESC LIMIT 1`,
      [credId],
    );
    expect(auditCredChange.rows).toHaveLength(1);
    expect(auditCredChange.rows[0].metadata).toMatchObject({
      ceilingWidened: true,
      widened: {
        groups: [],
        projects: [sharedProjectId],
      },
      decisionLedger: expect.objectContaining({
        approvalId: credChangeApprovalId,
        targetType: 'knowledge.forge_declaration',
      }),
    });

    // 7. Stale check on host change: mutate require_credential on the row before decision
    const filedStaleHost = await fileBearer(operatorBearer, {
      targetType: 'knowledge.forge_declaration',
      targetId: hostId,
      change: {
        kind: 'host',
        operation: 'change',
        allowPrivateAddress: true,
      },
    });
    expect(filedStaleHost.status).toBe(202);
    const staleHostApprovalId = String(filedStaleHost.json.approval.id);

    await pool.query('UPDATE knowledge_forge_hosts SET require_credential = FALSE WHERE id = $1', [hostId]);

    const staleHostDecision = await decide(ROOT, staleHostApprovalId, 'approve');
    expect(staleHostDecision.status).toBe(409);
    expect(staleHostDecision.json.code).toBe('EDIT_STALE');
    const staleHostRow = (await pool.query('SELECT status, lapse_reason FROM approvals WHERE id = $1', [staleHostApprovalId])).rows[0];
    expect(staleHostRow).toEqual({ status: 'lapsed', lapse_reason: 'TARGET_CHANGED' });
  });
});
