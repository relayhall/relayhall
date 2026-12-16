/**
 * Access map v2 (E1325, AM2-1 Part I §4.1 & §7) — list = point parity suite per object kind:
 *   Project, Phase, Report, Skill, Blueprint, Personality, Service, and Tool.
 *
 * Verifies BOTH:
 *   1. Real HTTP list route === real HTTP point route under the production guard chain
 *      (`registerProtectedRoutes`: `authMiddleware` + `sharedAuthorizationMiddleware`), and
 *   2. Real SQL list admission (`authorizationRepository.listScope`) === real point evaluation
 *      (`authorizationRepository.authorizePoint`) across every fixture and caller class
 *      (root session, plain session, Group steward/member session, Connector bearer, and
 *       `blueprints:use`-only bearer).
 */
import * as http from 'http';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { AddressInfo } from 'net';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('listPointParityObjectsLive requires RELAYHALL_TEST_DB_URL.');
}

const parsed = new URL(TEST_DB_URL);
const TEST_DB_NAME = parsed.pathname.replace(/^\//, '');
const FORBIDDEN_DATABASES = ['relayhall_dev', 'relayhall_tst', 'relayhall_prod', 'relayhall'];
if (FORBIDDEN_DATABASES.includes(TEST_DB_NAME)) {
  throw new Error(`Refusing deployment database ${TEST_DB_NAME}`);
}

process.env.DB_HOST = parsed.hostname;
process.env.DB_PORT = parsed.port || '5432';
process.env.DB_NAME = TEST_DB_NAME;
process.env.DB_USER = decodeURIComponent(parsed.username);
process.env.DB_PASSWORD = decodeURIComponent(parsed.password);
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'object-parity-suite-secret-0123456789abcdef';
process.env.RELAYHALL_SESSIONS = 'on';

const express = require('express');
const { pool } = require('../db/connection');
const { registerProtectedRoutes } = require('../routeRegistry');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const { apiErrorHandler } = require('../utils/apiErrors');
const { jsonBodyOptions } = require('../utils/jsonBodyTypes');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { authorizationRepository } = require('../services/AuthorizationRepository');
const { accessExplorerService } = require('../services/AccessExplorerService');
const { principalService } = require('../services/PrincipalService');
import type { GrantResourceType } from '../services/GrantService';
import type { AuthorizationAction } from '../services/AuthorizationService';

jest.setTimeout(180_000);

let server: http.Server;
let origin: string;

function buildApp(): any {
  const app = express();
  app.use(express.json(jsonBodyOptions));
  app.use(express.urlencoded({ extended: true }));
  registerProtectedRoutes((mountPath: string, ...handlers: any[]) => {
    app.use(mountPath, authMiddleware, sharedAuthorizationMiddleware, ...handlers);
  });
  app.use(apiErrorHandler);
  return app;
}

interface Caller {
  label: string;
  principalId: string;
  headers: Record<string, string>;
}

interface Answer {
  status: number;
  json: any;
}

async function call(who: Caller, method: string, routePath: string): Promise<Answer> {
  const response = await fetch(`${origin}${routePath}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...who.headers },
  });
  const text = await response.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: response.status, json };
}

const makeId = (): string => crypto.randomUUID();
const sha256Hex = (s: string): string => crypto.createHash('sha256').update(s).digest('hex');
const tag = (): string => crypto.randomBytes(5).toString('hex');
const RUN = tag();
const PREFIX = `objparity_${RUN}_`;

const ALL_OBJECT_SCOPES = [
  'projects:read',
  'phases:read',
  'reports:read',
  'skills:read',
  'blueprints:read',
  'personalities:read',
  'services:read',
  'tasks:read',
];

const ids = {
  rootAdmin: makeId(),
  plainUser: makeId(),
  stewardUser: makeId(),
  plainConnector: makeId(),
  bpUseConnector: makeId(),
  gSteward: makeId(),

  projShared: makeId(),
  projGroupOwned: makeId(),
  projGrantedPlain: makeId(),
  projHiddenRoot: makeId(),

  phaseOpen: makeId(),
  phaseRestrictedRole: makeId(),
  phaseRestrictedPrivate: makeId(),

  taskHiddenRoot: makeId(),
  taskBobClaimant: makeId(),

  repShared: makeId(),
  repOwnedPlain: makeId(),
  repAutoPromotedHidden: makeId(),
  repOutpostAssignedBob: makeId(),
  repPrivateRoot: makeId(),

  skillAuthor: makeId(),
  skillReviewer: makeId(),
  skillPublished: makeId(),
  skillPublishedVer: makeId(),
  skillDraftPlain: makeId(),
  skillDraftPlainVer: makeId(),
  skillDraftRoot: makeId(),
  skillDraftRootVer: makeId(),

  bpPublished: makeId(),
  bpPublishedVer: makeId(),
  bpDraftPlain: makeId(),
  bpDraftPlainVer: makeId(),
  bpDraftRoot: makeId(),
  bpDraftRootVer: makeId(),

  persActive1: makeId(),
  persActive2: makeId(),
  persRetired: makeId(),

  svcPublic: makeId(),
  svcConnectorUnres: makeId(),
  svcPrivateAssignedOnly: makeId(),

  toolEveryone: makeId(),
  toolSharedPlain: makeId(),
  toolPrivateRoot: makeId(),
};

let ROOT: Caller;
let PLAIN_SESSION: Caller;
let STEWARD_SESSION: Caller;
let CONNECTOR_BEARER: Caller;
let BP_USE_BEARER: Caller;

const createdGroups: string[] = [];

async function makeHuman(id: string, handle: string, role: string | null): Promise<void> {
  await pool.query(
    `INSERT INTO principals (id, kind, handle, display_name, status, role, legacy_identity)
     VALUES ($1, 'human', $2, $3, 'active', $4, FALSE)`,
    [id, handle, handle, role],
  );
}

async function mintConnector(id: string, parentAccountId: string, scopes: string[]): Promise<string> {
  const handle = `${PREFIX}conn_${tag()}`;
  const expr = { scopes: 'parent', objects: 'parent' };
  await pool.query(
    `INSERT INTO principals (id, kind, handle, display_name, status, parent_principal_id, purpose, own_expression, legacy_identity)
     VALUES ($1, 'service', $2, $2, 'active', $3, 'list-point object parity', $4::jsonb, FALSE)`,
    [id, handle, parentAccountId, JSON.stringify(expr)],
  );
  const minted = await principalService.issueCredential(
    { principalId: id, label: 'parity-key', scopes, transport: 'any' },
    { principalId: ids.rootAdmin, handle: 'system', authMethod: 'system' },
  );
  return `Bearer ${minted.fullKey}`;
}

async function createPublishedSkill(skillId: string, verId: string, name: string, ownerId: string | null): Promise<void> {
  await pool.query(`INSERT INTO skills (id, name, owner_principal_id) VALUES ($1, $2, $3)`, [skillId, name, ownerId]);
  await pool.query(
    `INSERT INTO skill_versions (id, skill_id, version, skill_md, description, provenance, created_by_principal_id)
     VALUES ($1, $2, 1, '# Skill doc', 'Object parity fixture skill', 'human-authored', $3)`,
    [verId, skillId, ids.skillAuthor],
  );
  for (const status of ['draft', 'review', 'published']) {
    await pool.query(
      `INSERT INTO skill_version_events (skill_version_id, status, actor_principal_id) VALUES ($1, $2, $3)`,
      [verId, status, status === 'published' ? ids.skillReviewer : ids.skillAuthor],
    );
  }
  await pool.query(`UPDATE skills SET current_published_version_id = $1 WHERE id = $2`, [verId, skillId]);
}

async function createDraftSkill(skillId: string, verId: string, name: string, ownerId: string, creatorId: string): Promise<void> {
  await pool.query(`INSERT INTO skills (id, name, owner_principal_id) VALUES ($1, $2, $3)`, [skillId, name, ownerId]);
  await pool.query(
    `INSERT INTO skill_versions (id, skill_id, version, skill_md, description, provenance, created_by_principal_id)
     VALUES ($1, $2, 1, '# Draft skill', 'Object parity draft skill', 'human-authored', $3)`,
    [verId, skillId, creatorId],
  );
  await pool.query(
    `INSERT INTO skill_version_events (skill_version_id, status, actor_principal_id) VALUES ($1, 'draft', $2)`,
    [verId, creatorId],
  );
}

beforeAll(async () => {
  await makeHuman(ids.rootAdmin, `${PREFIX}root`, 'admin');
  await makeHuman(ids.plainUser, `${PREFIX}plain`, 'user');
  await makeHuman(ids.stewardUser, `${PREFIX}steward`, 'user');
  await makeHuman(ids.skillAuthor, `${PREFIX}sk_author`, 'user');
  await makeHuman(ids.skillReviewer, `${PREFIX}sk_reviewer`, 'user');

  await pool.query(
    `INSERT INTO principals (id, kind, handle, display_name, status, legacy_identity)
     VALUES ($1, 'group', $2, 'Steward Group', 'active', FALSE)`,
    [ids.gSteward, `group:${PREFIX}g_steward`],
  );
  await pool.query(`INSERT INTO groups (id, name) VALUES ($1, $2)`, [ids.gSteward, `${PREFIX}StewardGroup`]);
  createdGroups.push(ids.gSteward);
  await pool.query(
    `INSERT INTO group_members (group_id, account_principal_id, source) VALUES ($1, $2, 'local')`,
    [ids.gSteward, ids.stewardUser],
  );
  await pool.query(
    `INSERT INTO group_stewards (group_id, account_principal_id, role, appointed_by_principal_id) VALUES ($1, $2, 'owner', $3)`,
    [ids.gSteward, ids.stewardUser, ids.rootAdmin],
  );

  // Projects
  await pool.query(
    `INSERT INTO projects (id, name, status, visibility, owner_principal_id) VALUES
       ($1, '${PREFIX}ProjShared', 'active', 'shared', $5),
       ($2, '${PREFIX}ProjGroup', 'active', 'private', $6),
       ($3, '${PREFIX}ProjGranted', 'active', 'private', $5),
       ($4, '${PREFIX}ProjHidden', 'active', 'private', $5)`,
    [ids.projShared, ids.projGroupOwned, ids.projGrantedPlain, ids.projHiddenRoot, ids.rootAdmin, ids.gSteward],
  );
  await pool.query(
    `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb)
     VALUES ('principal', $1, 'project', $2, 'read')`,
    [ids.plainUser, ids.projGrantedPlain],
  );

  // Phases (under projShared)
  await pool.query(
    `INSERT INTO phases (id, project_id, name, position, status, restricted_access) VALUES
       ($1, $4, '${PREFIX}PhaseOpen', 1, 'todo', FALSE),
       ($2, $4, '${PREFIX}PhaseRole', 2, 'todo', TRUE),
       ($3, $4, '${PREFIX}PhasePriv', 3, 'todo', TRUE)`,
    [ids.phaseOpen, ids.phaseRestrictedRole, ids.phaseRestrictedPrivate, ids.projShared],
  );
  await pool.query(
    `INSERT INTO object_role_grants (object_type, object_id, subject_type, subject_id, role, granted_by_principal_id)
     VALUES ('phase', $1, 'account', $2, 'user', $3)`,
    [ids.phaseRestrictedRole, ids.plainUser, ids.rootAdmin],
  );

  // Tasks backing Report promotion narrowings
  await pool.query(
    `INSERT INTO tasks (id, title, status, visibility, project_id, restricted_access) VALUES
       ($1, '${PREFIX}TaskHiddenRoot', 'todo', 'private', $3, TRUE),
       ($2, '${PREFIX}TaskBobClaim', 'in-progress', 'shared', $4, FALSE)`,
    [ids.taskHiddenRoot, ids.taskBobClaimant, ids.projHiddenRoot, ids.projShared],
  );
  await pool.query(
    `INSERT INTO task_assignments (task_id, claimant_principal_id) VALUES ($1, $2) ON CONFLICT (task_id) DO UPDATE SET claimant_principal_id = EXCLUDED.claimant_principal_id`,
    [ids.taskBobClaimant, ids.stewardUser],
  );

  // Reports
  await pool.query(
    `INSERT INTO reports (id, title, content, status, visibility, project_id, author_principal_id, account_owner_principal_id, auto_promoted, source_task_id, source_outpost_visibility_tier) VALUES
       ($1, '${PREFIX}RepShared', 'Shared report', 'active', 'shared', $6, $7, $7, FALSE, NULL, NULL),
       ($2, '${PREFIX}RepOwnedPlain', 'Plain owned report', 'active', 'private', $6, $8, $8, FALSE, NULL, NULL),
       ($3, '${PREFIX}RepPromotedHidden', 'Promoted from hidden task', 'active', 'shared', $6, $7, $7, TRUE, $9, NULL),
       ($4, '${PREFIX}RepOutpostBob', 'Assigned-only outpost report', 'active', 'shared', $6, $7, $7, TRUE, $10, 'assigned-only'),
       ($5, '${PREFIX}RepPrivateRoot', 'Root private report', 'active', 'private', $11, $7, $7, FALSE, NULL, NULL)`,
    [
      ids.repShared,
      ids.repOwnedPlain,
      ids.repAutoPromotedHidden,
      ids.repOutpostAssignedBob,
      ids.repPrivateRoot,
      ids.projShared,
      ids.rootAdmin,
      ids.plainUser,
      ids.taskHiddenRoot,
      ids.taskBobClaimant,
      ids.projHiddenRoot,
    ],
  );

  // Skills
  await createPublishedSkill(ids.skillPublished, ids.skillPublishedVer, `${PREFIX}SkillPub`, ids.rootAdmin);
  await createDraftSkill(ids.skillDraftPlain, ids.skillDraftPlainVer, `${PREFIX}SkillDraftPlain`, ids.plainUser, ids.plainUser);
  await createDraftSkill(ids.skillDraftRoot, ids.skillDraftRootVer, `${PREFIX}SkillDraftRoot`, ids.rootAdmin, ids.rootAdmin);

  // Blueprints
  await pool.query(
    `INSERT INTO blueprints (id, key, created_by_principal_id, owner_principal_id) VALUES
       ($1, 'op-${RUN}-pub', $4, $4),
       ($2, 'op-${RUN}-draft-plain', $5, $5),
       ($3, 'op-${RUN}-draft-root', $4, $4)`,
    [ids.bpPublished, ids.bpDraftPlain, ids.bpDraftRoot, ids.rootAdmin, ids.plainUser],
  );
  const canonicalBpDoc = (key: string, name: string) => JSON.stringify({
    schemaVersion: 'rh.blueprint/1.0',
    blueprint: { key, name, version: 1, summary: 's', description: '', tags: [], provenance: 'human-authored' },
    parameters: [],
    target: { mode: 'new-project', project: { name } },
    phases: [{ key: 'prepare', name: 'Prepare', position: 0 }],
    tasks: [{ key: 'first', title: 'First', phase: 'prepare' }],
    dependencies: [],
    references: [],
    humanGates: [],
    reports: [],
  });
  await pool.query(
    `INSERT INTO blueprint_versions (id, blueprint_id, version, status, document, content_sha256, identity_sha256, author_principal_id) VALUES
       ($1, $4, 1, 'published', $10::jsonb, $7, $7, $8),
       ($2, $5, 1, 'draft', $11::jsonb, $7, $7, $9),
       ($3, $6, 1, 'draft', $12::jsonb, $7, $7, $8)`,
    [
      ids.bpPublishedVer, ids.bpDraftPlainVer, ids.bpDraftRootVer,
      ids.bpPublished, ids.bpDraftPlain, ids.bpDraftRoot,
      sha256Hex('bp'), ids.rootAdmin, ids.plainUser,
      canonicalBpDoc(`op-${RUN}-pub`, 'Pub'),
      canonicalBpDoc(`op-${RUN}-draft-plain`, 'DP'),
      canonicalBpDoc(`op-${RUN}-draft-root`, 'DR'),
    ],
  );
  await pool.query(`UPDATE blueprints SET published_version_id = $1 WHERE id = $2`, [ids.bpPublishedVer, ids.bpPublished]);
  await pool.query(
    `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb)
     VALUES ('principal', $1, 'blueprint', $2, 'use')`,
    [ids.plainUser, ids.bpPublished],
  );

  // Personalities
  await pool.query(
    `INSERT INTO personalities (id, slug, name, description, category, is_custom, source) VALUES
       ($1, 'op-${RUN}-p1', '${PREFIX}Pers1', 'Active p1', 'engineering', FALSE, 'legacy-db'),
       ($2, 'op-${RUN}-p2', '${PREFIX}Pers2', 'Active p2', 'engineering', TRUE, 'legacy-db'),
       ($3, 'op-${RUN}-p3', '${PREFIX}Pers3', 'Retired p3', 'engineering', FALSE, 'legacy-db')`,
    [ids.persActive1, ids.persActive2, ids.persRetired],
  );
  await pool.query(`UPDATE personalities SET retired_at = NOW(), retired_reason = 'parity fixture' WHERE id = $1`, [ids.persRetired]);

  // Connector services require an active service principal (`services_connector_principal_required`).
  const connPrins = [makeId(), makeId(), makeId(), makeId()];
  for (const [i, cpid] of connPrins.entries()) {
    await pool.query(
      `INSERT INTO principals (id, kind, handle, display_name, status, purpose, legacy_identity)
       VALUES ($1, 'service', $2, $2, 'active', 'connector fixture', FALSE)`,
      [cpid, `${PREFIX}cp_${i}`],
    );
  }

  // Services
  await pool.query(
    `INSERT INTO services (id, slug, name, kind, status, visibility_tier, principal_id) VALUES
       ($1, 'op-${RUN}-svc-pub', '${PREFIX}SvcPub', 'service', 'published', 'unrestricted', NULL),
       ($2, 'op-${RUN}-svc-conn', '${PREFIX}SvcConn', 'connector', 'published', 'assigned-only', $4),
       ($3, 'op-${RUN}-svc-draft', '${PREFIX}SvcDraft', 'service', 'draft', 'assigned-only', NULL)`,
    [ids.svcPublic, ids.svcConnectorUnres, ids.svcPrivateAssignedOnly, connPrins[0]],
  );

  // Tools (connector services + settings + descriptors + shares)
  await pool.query(
    `INSERT INTO services (id, slug, name, kind, status, visibility_tier, principal_id) VALUES
       ($1, 'op-${RUN}-tool-ev', '${PREFIX}ToolEveryone', 'connector', 'published', 'unrestricted', $4),
       ($2, 'op-${RUN}-tool-sh', '${PREFIX}ToolSharedPlain', 'connector', 'published', 'assigned-only', $5),
       ($3, 'op-${RUN}-tool-pr', '${PREFIX}ToolPrivateRoot', 'connector', 'published', 'assigned-only', $6)`,
    [ids.toolEveryone, ids.toolSharedPlain, ids.toolPrivateRoot, connPrins[1], connPrins[2], connPrins[3]],
  );
  await pool.query(
    `INSERT INTO connector_tool_settings (service_id, is_enabled, audience_mode, owner_principal_id, updated_by_principal_id) VALUES
       ($1, TRUE, 'everyone', $4, $4),
       ($2, TRUE, 'restricted', $4, $4),
       ($3, TRUE, 'restricted', $4, $4)`,
    [ids.toolEveryone, ids.toolSharedPlain, ids.toolPrivateRoot, ids.rootAdmin],
  );
  for (const [sid, unit] of [[ids.toolEveryone, 'ping'], [ids.toolSharedPlain, 'run'], [ids.toolPrivateRoot, 'secret']] as const) {
    const desc = { units: [{ unitRef: unit, title: `${unit} unit`, area: 'rest', effect: 'read' }] };
    await pool.query(
      `INSERT INTO service_descriptor_versions (service_id, version, descriptor, content_hash, created_by_principal_id)
       VALUES ($1, 1, $2::jsonb, $3, $4)`,
      [sid, JSON.stringify(desc), sha256Hex(JSON.stringify(desc)), ids.rootAdmin],
    );
    await pool.query(`UPDATE services SET current_descriptor_version = 1 WHERE id = $1`, [sid]);
  }
  await pool.query(
    `INSERT INTO connector_tool_shares (service_id, subject_type, subject_id, granted_by_principal_id)
     VALUES ($1, 'account', $2, $3)`,
    [ids.toolSharedPlain, ids.plainUser, ids.rootAdmin],
  );
  await pool.query(
    `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb) VALUES
       ('principal', $1, 'tool', $2, 'read'),
       ('principal', $1, 'service', $2, 'read')`,
    [ids.plainUser, ids.toolSharedPlain],
  );

  const app = buildApp();
  server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const rootSess = await loginSessionService.mint({ principalId: ids.rootAdmin });
  const plainSess = await loginSessionService.mint({ principalId: ids.plainUser });
  const stewSess = await loginSessionService.mint({ principalId: ids.stewardUser });
  ROOT = { label: 'root-session', principalId: ids.rootAdmin, headers: { Cookie: `${SESSION_COOKIE_NAME}=${rootSess.token}` } };
  PLAIN_SESSION = { label: 'plain-session', principalId: ids.plainUser, headers: { Cookie: `${SESSION_COOKIE_NAME}=${plainSess.token}` } };
  STEWARD_SESSION = { label: 'steward-session', principalId: ids.stewardUser, headers: { Cookie: `${SESSION_COOKIE_NAME}=${stewSess.token}` } };

  CONNECTOR_BEARER = {
    label: 'connector-bearer',
    principalId: ids.plainConnector,
    headers: { Authorization: await mintConnector(ids.plainConnector, ids.plainUser, ALL_OBJECT_SCOPES) },
  };
  BP_USE_BEARER = {
    label: 'blueprints-use-bearer',
    principalId: ids.bpUseConnector,
    headers: { Authorization: await mintConnector(ids.bpUseConnector, ids.plainUser, ['blueprints:use']) },
  };
});

afterAll(async () => {
  await pool.query(`DELETE FROM grants WHERE resource_id = ANY($1::uuid[]) OR grantee_id = ANY($2::uuid[])`, [
    [ids.projGrantedPlain, ids.toolSharedPlain, ids.bpPublished],
    [ids.plainUser, ids.stewardUser, ids.gSteward],
  ]);
  await pool.query(`DELETE FROM object_role_grants WHERE object_id = $1`, [ids.phaseRestrictedRole]);
  await pool.query(`DELETE FROM connector_tool_shares WHERE service_id = $1`, [ids.toolSharedPlain]);
  await pool.query(`DELETE FROM reports WHERE id = ANY($1::uuid[])`, [[ids.repShared, ids.repOwnedPlain, ids.repAutoPromotedHidden, ids.repOutpostAssignedBob, ids.repPrivateRoot]]);
  await pool.query(`DELETE FROM task_assignments WHERE task_id = $1`, [ids.taskBobClaimant]);
  await pool.query(`DELETE FROM tasks WHERE id = ANY($1::uuid[])`, [[ids.taskHiddenRoot, ids.taskBobClaimant]]);
  await pool.query(`DELETE FROM phases WHERE id = ANY($1::uuid[])`, [[ids.phaseOpen, ids.phaseRestrictedRole, ids.phaseRestrictedPrivate]]);
  await pool.query(`DELETE FROM projects WHERE id = ANY($1::uuid[])`, [[ids.projShared, ids.projGroupOwned, ids.projGrantedPlain, ids.projHiddenRoot]]);
  await pool.query(`DELETE FROM group_stewards WHERE group_id = ANY($1::uuid[])`, [createdGroups]);
  await pool.query(`DELETE FROM group_members WHERE group_id = ANY($1::uuid[])`, [createdGroups]);
  // Append-only skill/blueprint/service fixtures are kept on disposable test DB with RUN-unique prefix.
  if (server) await new Promise<void>((resolve) => { server.close(() => resolve()); });
  await pool.end();
});

async function assertSqlListEqualsPoint(
  who: Caller,
  type: GrantResourceType,
  tableExpr: string,
  fixtureIds: string[],
  action: AuthorizationAction = 'read',
): Promise<string[]> {
  const actor = await accessExplorerService.actorFor(who.principalId);
  expect(actor).not.toBeNull();
  const scope = authorizationRepository.listScope(actor!, type, action);
  const cond = scope.render(2);
  const res = await pool.query(
    `SELECT cand.id::text AS id
       FROM ${tableExpr} cand
      WHERE cand.id = ANY($1::uuid[])
        AND cand.id IN (SELECT ${scope.id} FROM ${scope.from} WHERE ${cond.sql})
      ORDER BY cand.id`,
    [fixtureIds, ...cond.params],
  );
  const sqlIds = res.rows.map((r: any) => String(r.id)).sort();
  const pointIds: string[] = [];
  for (const id of fixtureIds) {
    const pt = await authorizationRepository.authorizePoint(actor!, type, id, action);
    if (pt.allowed) pointIds.push(id);
  }
  pointIds.sort();
  expect(`${who.label}:${type}:${action}:sql=${sqlIds.join(',')}`).toBe(
    `${who.label}:${type}:${action}:sql=${pointIds.join(',')}`,
  );
  return sqlIds;
}

async function assertHttpListEqualsPoint(
  who: Caller,
  listPath: string,
  extractListIds: (json: any) => string[],
  pointPath: (id: string) => string,
  fixtureIds: string[],
): Promise<string[]> {
  const listRes = await call(who, 'GET', listPath);
  expect(listRes.status).toBe(200);
  const fixtureSet = new Set(fixtureIds);
  const listed = extractListIds(listRes.json).filter((id) => fixtureSet.has(id)).sort();

  const pointAllowed: string[] = [];
  for (const id of fixtureIds) {
    const pt = await call(who, 'GET', pointPath(id));
    if (pt.status === 200) {
      pointAllowed.push(id);
    } else {
      expect([403, 404]).toContain(pt.status);
    }
  }
  pointAllowed.sort();
  expect(`${who.label}:${listPath}:list=${listed.join(',')}`).toBe(
    `${who.label}:${listPath}:list=${pointAllowed.join(',')}`,
  );
  return listed;
}

describe('AM2-1 list = point parity across all non-Task object kinds (SQL + real HTTP routes)', () => {
  it('mounts the exact production guard chain from server.ts', () => {
    const serverSource = fs.readFileSync(path.join(__dirname, '..', 'server.ts'), 'utf8');
    expect(serverSource).toContain('authMiddleware');
    expect(serverSource).toContain('sharedAuthorizationMiddleware');
    expect(serverSource).toContain('registerProtectedRoutes');
  });

  it('Project: HTTP list === point AND listScope === authorizePoint for every caller class', async () => {
    const fixtures = [ids.projShared, ids.projGroupOwned, ids.projGrantedPlain, ids.projHiddenRoot];
    for (const who of [ROOT, PLAIN_SESSION, STEWARD_SESSION, CONNECTOR_BEARER]) {
      await assertSqlListEqualsPoint(who, 'project', 'projects', fixtures, 'read');
      const listed = await assertHttpListEqualsPoint(
        who,
        '/projects',
        (j) => (j.projects as any[]).map((p) => p.id),
        (id) => `/projects/${id}`,
        fixtures,
      );
      if (who === ROOT) expect(listed).toEqual([...fixtures].sort());
      if (who === PLAIN_SESSION || who === CONNECTOR_BEARER) {
        expect(listed).toEqual([ids.projShared, ids.projGrantedPlain].sort());
      }
      if (who === STEWARD_SESSION) {
        expect(listed).toEqual([ids.projShared, ids.projGroupOwned].sort());
      }
    }
  });

  it('Phase: HTTP list === point AND listScope === authorizePoint across restricted Phases', async () => {
    const fixtures = [ids.phaseOpen, ids.phaseRestrictedRole, ids.phaseRestrictedPrivate];
    for (const who of [ROOT, PLAIN_SESSION, STEWARD_SESSION, CONNECTOR_BEARER]) {
      await assertSqlListEqualsPoint(who, 'phase', 'phases', fixtures, 'read');
      const listed = await assertHttpListEqualsPoint(
        who,
        `/phases?projectId=${ids.projShared}`,
        (j) => (j.phases as any[]).map((p) => p.id),
        (id) => `/phases/${id}`,
        fixtures,
      );
      if (who === ROOT) expect(listed).toEqual([...fixtures].sort());
      if (who === PLAIN_SESSION || who === CONNECTOR_BEARER) {
        expect(listed).toEqual([ids.phaseOpen, ids.phaseRestrictedRole].sort());
      }
      if (who === STEWARD_SESSION) {
        expect(listed).toEqual([ids.phaseOpen]);
      }
    }
  });

  it('Report: HTTP list === point (incl. promoted & outpost narrowings) AND listScope === authorizePoint', async () => {
    const fixtures = [ids.repShared, ids.repOwnedPlain, ids.repAutoPromotedHidden, ids.repOutpostAssignedBob, ids.repPrivateRoot];
    for (const who of [ROOT, PLAIN_SESSION, STEWARD_SESSION, CONNECTOR_BEARER]) {
      await assertSqlListEqualsPoint(who, 'report', 'reports', fixtures, 'read');
      const listed = await assertHttpListEqualsPoint(
        who,
        `/reports?project_id=${ids.projShared}&limit=50`,
        (j) => (j.reports as any[]).map((r) => r.id),
        (id) => `/reports/${id}`,
        [ids.repShared, ids.repOwnedPlain, ids.repAutoPromotedHidden, ids.repOutpostAssignedBob],
      );
      // Root reads all; Plain/Connector never see promoted hidden task or Bob's assigned-only outpost report; Bob sees his outpost report.
      if (who === ROOT) {
        expect(listed).toEqual([ids.repShared, ids.repOwnedPlain, ids.repAutoPromotedHidden, ids.repOutpostAssignedBob].sort());
      }
      if (who === PLAIN_SESSION || who === CONNECTOR_BEARER) {
        expect(listed).toEqual([ids.repShared, ids.repOwnedPlain].sort());
      }
      if (who === STEWARD_SESSION) {
        expect(listed).toEqual([ids.repShared, ids.repOutpostAssignedBob].sort());
      }
      // Private root report is concealed across both endpoints
      const privPt = await call(who, 'GET', `/reports/${ids.repPrivateRoot}`);
      expect(privPt.status).toBe(who === ROOT ? 200 : 404);
    }
  });

  it('Skill: HTTP list === point (published + owner draft rule) AND listScope === authorizePoint', async () => {
    const fixtures = [ids.skillPublished, ids.skillDraftPlain, ids.skillDraftRoot];
    for (const who of [ROOT, PLAIN_SESSION, STEWARD_SESSION, CONNECTOR_BEARER]) {
      await assertSqlListEqualsPoint(who, 'skill', 'skills', fixtures, 'read');
      const listed = await assertHttpListEqualsPoint(
        who,
        who === ROOT ? '/skills?owner=all' : '/skills',
        (j) => (j.skills as any[]).map((s) => s.id),
        (id) => `/skills/${id}`,
        fixtures,
      );
      if (who === ROOT) {
        expect(listed).toEqual([...fixtures].sort());
      }
      if (who === PLAIN_SESSION) {
        expect(listed).toEqual([ids.skillPublished, ids.skillDraftPlain].sort());
      }
      if (who === STEWARD_SESSION || who === CONNECTOR_BEARER) {
        expect(listed).toEqual([ids.skillPublished]);
      }
    }
  });

  it('Blueprint: HTTP list === point (read vs blueprints:use published gate) AND listScope === authorizePoint', async () => {
    const fixtures = [ids.bpPublished, ids.bpDraftPlain, ids.bpDraftRoot];
    for (const who of [ROOT, PLAIN_SESSION, STEWARD_SESSION, CONNECTOR_BEARER]) {
      await assertSqlListEqualsPoint(who, 'blueprint', 'blueprints', fixtures, 'read');
      const listed = await assertHttpListEqualsPoint(
        who,
        '/blueprints',
        (j) => (j.blueprints as any[]).map((b) => b.id),
        (id) => (id === ids.bpDraftPlain || id === ids.bpDraftRoot ? `/blueprints/${id}?version=1` : `/blueprints/${id}`),
        fixtures,
      );
      if (who === ROOT) {
        expect(listed).toEqual([...fixtures].sort());
      } else if (who === PLAIN_SESSION) {
        expect(listed).toEqual([ids.bpPublished, ids.bpDraftPlain].sort());
      } else {
        expect(listed).toEqual([ids.bpPublished]);
      }
    }
    // blueprints:use-only bearer: list & point both admit only published blueprints
    await assertSqlListEqualsPoint(BP_USE_BEARER, 'blueprint', 'blueprints', fixtures, 'use');
    const useListed = await assertHttpListEqualsPoint(
      BP_USE_BEARER,
      '/blueprints',
      (j) => (j.blueprints as any[]).map((b) => b.id),
      (id) => `/blueprints/${id}`,
      fixtures,
    );
    expect(useListed).toEqual([ids.bpPublished]);
  });

  it('Personality: HTTP list === point AND listScope === authorizePoint (incl. active vs retired)', async () => {
    const allFixtures = [ids.persActive1, ids.persActive2, ids.persRetired];
    for (const who of [ROOT, PLAIN_SESSION, STEWARD_SESSION, CONNECTOR_BEARER]) {
      await assertSqlListEqualsPoint(who, 'personality', 'personalities', allFixtures, 'read');
      const listed = await assertHttpListEqualsPoint(
        who,
        '/personalities?includeRetired=true',
        (j) => (j.personalities as any[]).map((p) => p.id),
        (id) => `/personalities/${id}`,
        allFixtures,
      );
      expect(listed).toEqual([...allFixtures].sort());
    }
  });

  it('Service: HTTP list === point AND listScope === authorizePoint across callers', async () => {
    const fixtures = [ids.svcPublic, ids.svcConnectorUnres, ids.svcPrivateAssignedOnly];
    for (const who of [ROOT, PLAIN_SESSION, STEWARD_SESSION, CONNECTOR_BEARER]) {
      await assertSqlListEqualsPoint(who, 'service', 'services', fixtures, 'read');
      const listed = await assertHttpListEqualsPoint(
        who,
        '/services',
        (j) => (j.services as any[]).map((s) => s.id),
        (id) => `/services/${id}`,
        fixtures,
      );
      expect(listed).toEqual([...fixtures].sort());
    }
  });

  it('Tool: HTTP list === point AND listScope === authorizePoint across restricted/everyone/shared connectors', async () => {
    const fixtures = [ids.toolEveryone, ids.toolSharedPlain, ids.toolPrivateRoot];
    for (const who of [ROOT, PLAIN_SESSION, STEWARD_SESSION, CONNECTOR_BEARER]) {
      await assertSqlListEqualsPoint(who, 'tool', 'services', fixtures, 'read');
      const listed = await assertHttpListEqualsPoint(
        who,
        '/tools?origin=connector_unit',
        (j) => (j.connectors as any[]).map((c) => c.serviceId),
        (id) => `/tools/${id}`,
        fixtures,
      );
      if (who === ROOT) expect(listed).toEqual([...fixtures].sort());
      if (who === PLAIN_SESSION || who === CONNECTOR_BEARER) {
        expect(listed).toEqual([ids.toolEveryone, ids.toolSharedPlain].sort());
      }
      if (who === STEWARD_SESSION) {
        expect(listed).toEqual([ids.toolEveryone]);
      }
    }
  });
});
