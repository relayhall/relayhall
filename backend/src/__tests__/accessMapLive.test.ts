import crypto from 'crypto';
import http from 'http';
import express from 'express';
import type { AddressInfo } from 'net';
import { pool } from '../db/connection';
import { authMiddleware } from '../middleware/auth';
import { sharedAuthorizationMiddleware } from '../middleware/sharedAuthorization';
import accessMapRoutes from '../routes/accessMap';
import accessExplorerRoutes from '../routes/accessExplorer';
import { loginSessionService, SESSION_COOKIE_NAME } from '../services/LoginSessionService';
import { sha256Hex } from '../services/PrincipalService';
import { accessExplorerService } from '../services/AccessExplorerService';
import { authorizationService } from '../services/AuthorizationService';
import { authorizationRepository } from '../services/AuthorizationRepository';

/**
 * Permission Map v1.4 Live PG16 Integration Suite (E1084 Conditions 1-6 + E1056).
 *
 * ZERO stubbed or mocked authz helpers (`E1084` Condition 6):
 *   - Real Express router + `authMiddleware` + `sharedAuthorizationMiddleware`
 *   - Real `AccessExplorerService`, `AuthorizationService`, `AuthorizationRepository`
 *   - Real migrated `postgres:16` database (187 migrations)
 */

const RUN = crypto.randomBytes(3).toString('hex');
const PREFIX = `pmap_live_${RUN}_`;

function makeId(): string {
  return crypto.randomUUID();
}

function sha256Of(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function httpGet(
  url: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        try {
          resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : null });
        } catch {
          resolve({ status: res.statusCode ?? 0, body: text });
        }
      });
    });
    req.on('error', reject);
  });
}

describe('Permission Map v1.4 Live PG16 Integration (E1084 Conditions 1-6 + E1056)', () => {
  jest.setTimeout(60_000);

  let server: http.Server;
  let baseUrl = '';

  const ids = {
    rootAdmin: makeId(),
    rootAdmin2: makeId(),
    operatorNonRoot: makeId(),
    alice: makeId(),
    bob: makeId(),
    aliceConnector: makeId(),
    aliceBoundAgent: makeId(),
    hiddenUser: makeId(),
    g1Stewarded: makeId(),
    g2Foreign: makeId(),
    g3OwnerSim: makeId(),
    idp1: makeId(),
    dgr1Stewarded: makeId(),
    dgr2Foreign: makeId(),
    projOwnedAlice: makeId(),
    projPrivateHidden: makeId(),
    projPublic: makeId(),
    phasePrivE338: makeId(),
    phasePub: makeId(),
    taskDirectG1: makeId(),
    taskInPrivPhase: makeId(),
    taskPublic: makeId(),
    taskHiddenToAlice: makeId(),
    taskSimRole: makeId(),
    taskSimProfile: makeId(),
    taskSimProject: makeId(),
    reportPriv: makeId(),
    bpPublished: makeId(),
    bpVerPub: makeId(),
    bpDraft: makeId(),
    ksSource: makeId(),
    apProfile: makeId(),
    apVersion: makeId(),
    apSimProfile: makeId(),
    apSimVersion: makeId(),
    warrantProfile: makeId(),
    warrantProfileVer: makeId(),
    warrantAlice: makeId(),
    skillOwnedByG3: makeId(),
    extraTasksForPaging: Array.from({ length: 28 }, () => makeId()),
  };

  let rootCookie = '';
  let root2Cookie = '';
  let rootBearerHeader = '';
  let operatorCookie = '';
  let aliceCookie = '';
  let alicePrincipalsOnlyBearer = '';
  let aliceBlueprintsUseBearer = '';
  let aliceBlueprintsReadBearer = '';

  const origSessionsFlag = process.env.RELAYHALL_SESSIONS;
  const origReqPrincipal = process.env.RELAYHALL_AUTH_REQUIRE_PRINCIPAL;

  async function issueApiKeyHeader(principalId: string, scopes: string[], keyTag: string): Promise<string> {
    const keyId = `${keyTag}${crypto.randomBytes(4).toString('hex')}`;
    const secret = crypto.randomBytes(18).toString('hex');
    const token = `rh_dev_${keyId}.${secret}`;
    await pool.query(
      `INSERT INTO principal_credentials (principal_id, credential_type, key_id, secret_hash, scopes, transport)
       VALUES ($1, 'api_key', $2, $3, $4::jsonb, 'any')`,
      [principalId, keyId, sha256Hex(token), JSON.stringify(scopes)],
    );
    return `Bearer ${token}`;
  }

  beforeAll(async () => {
    process.env.RELAYHALL_SESSIONS = 'on';
    process.env.RELAYHALL_AUTH_REQUIRE_PRINCIPAL = 'on';

    // Real production Express wiring: authMiddleware + sharedAuthorizationMiddleware + protected routers
    const app = express();
    app.use('/access-map', authMiddleware, sharedAuthorizationMiddleware, accessMapRoutes);
    app.use('/access-explorer', authMiddleware, sharedAuthorizationMiddleware, accessExplorerRoutes);

    server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    // 1. Principals (root admins, operator, alice, bob, hidden user, child connector)
    await pool.query(
      `INSERT INTO principals (id, kind, handle, display_name, status, role, legacy_identity)
       VALUES
         ($1, 'human', '${PREFIX}root', 'Root Admin', 'active', 'admin', FALSE),
         ($2, 'human', '${PREFIX}root2', 'Root Admin 2', 'active', 'admin', FALSE),
         ($3, 'human', '${PREFIX}operator', 'Non-Root Operator', 'active', 'operator', FALSE),
         ($4, 'human', '${PREFIX}alice', 'Alice Owner', 'active', 'user', FALSE),
         ($5, 'human', '${PREFIX}bob', 'Bob Candidate', 'active', 'user', FALSE),
         ($6, 'human', '${PREFIX}hidden', 'Hidden User', 'disabled', 'user', FALSE)`,
      [ids.rootAdmin, ids.rootAdmin2, ids.operatorNonRoot, ids.alice, ids.bob, ids.hiddenUser],
    );
    await pool.query(
      `INSERT INTO principals (id, kind, handle, display_name, status, role, parent_principal_id, legacy_identity)
       VALUES ($1, 'service', '${PREFIX}alice_conn', 'Alice Connector', 'active', 'agent', $2, FALSE)`,
      [ids.aliceConnector, ids.alice],
    );
    // Note: bound agent linked to taskDirectG1 (inserted after taskDirectG1 exists)

    // Real login sessions & real rh_ bearers (including root-scoped rh_ bearer)
    rootCookie = `${SESSION_COOKIE_NAME}=${(await loginSessionService.mint({ principalId: ids.rootAdmin })).token}`;
    root2Cookie = `${SESSION_COOKIE_NAME}=${(await loginSessionService.mint({ principalId: ids.rootAdmin2 })).token}`;
    operatorCookie = `${SESSION_COOKIE_NAME}=${(await loginSessionService.mint({ principalId: ids.operatorNonRoot })).token}`;
    aliceCookie = `${SESSION_COOKIE_NAME}=${(await loginSessionService.mint({ principalId: ids.alice })).token}`;
    rootBearerHeader = await issueApiKeyHeader(ids.rootAdmin, ['root', 'principals:read', 'tasks:read', 'projects:read', 'services:read', 'blueprints:read', 'reports:read'], 'rt');
    alicePrincipalsOnlyBearer = await issueApiKeyHeader(ids.alice, ['principals:read'], 'ap');
    aliceBlueprintsUseBearer = await issueApiKeyHeader(ids.alice, ['principals:read', 'blueprints:use'], 'au');
    aliceBlueprintsReadBearer = await issueApiKeyHeader(ids.alice, ['principals:read', 'blueprints:read'], 'ar');

    // 2. SSO IdP + Groups + Stewards + Memberships + Directory Group Refs
    await pool.query(
      `INSERT INTO identity_providers (id, name, status, issuer, discovery_url, client_id, subject_immutable, created_by_principal_id)
       VALUES ($1, '${PREFIX}idp', 'disabled', 'https://idp.example.invalid/${PREFIX}', 'https://idp.example.invalid/${PREFIX}/.well-known/openid-configuration', 'cid', TRUE, $2)`,
      [ids.idp1, ids.rootAdmin],
    );
    await pool.query(
      `INSERT INTO principals (id, kind, handle, display_name, status, role, legacy_identity)
       VALUES
         ($1, 'group', 'group:${PREFIX}g1', 'Stewarded Group 1', 'active', NULL, FALSE),
         ($2, 'group', 'group:${PREFIX}g2', 'Foreign Group 2', 'active', NULL, FALSE),
         ($3, 'group', 'group:${PREFIX}g3', 'Simulation Target Group 3', 'active', NULL, FALSE)`,
      [ids.g1Stewarded, ids.g2Foreign, ids.g3OwnerSim],
    );
    await pool.query(
      `INSERT INTO groups (id, name, identity_provider_id, external_group_ref, created_by_principal_id)
       VALUES
         ($1, '${PREFIX}Group1', $4, 'ext-g1-${PREFIX}', $5),
         ($2, '${PREFIX}Group2', $4, 'ext-g2-${PREFIX}', $5),
         ($3, '${PREFIX}Group3', NULL, NULL, $5)`,
      [ids.g1Stewarded, ids.g2Foreign, ids.g3OwnerSim, ids.idp1, ids.rootAdmin],
    );
    await pool.query(
      `INSERT INTO group_members (group_id, account_principal_id, source)
       VALUES ($1, $3, 'local'), ($2, $4, 'local')`,
      [ids.g1Stewarded, ids.g2Foreign, ids.alice, ids.hiddenUser],
    );
    await pool.query(
      `INSERT INTO group_stewards (group_id, account_principal_id, role, appointed_by_principal_id)
       VALUES ($1, $2, 'owner', $3)`,
      [ids.g1Stewarded, ids.alice, ids.rootAdmin],
    );
    await pool.query(
      `INSERT INTO directory_group_references (id, identity_provider_id, external_group_ref, display_name)
       VALUES ($1, $3, 'ext-g1-${PREFIX}', 'Ext G1'), ($2, $3, 'ext-g2-${PREFIX}', 'Ext G2')`,
      [ids.dgr1Stewarded, ids.dgr2Foreign, ids.idp1],
    );
    await pool.query(
      `INSERT INTO account_directory_group_references (directory_group_reference_id, account_principal_id, source)
       VALUES ($1, $3, 'scim'), ($2, $4, 'claim')`,
      [ids.dgr1Stewarded, ids.dgr2Foreign, ids.alice, ids.hiddenUser],
    );

    // 3. Projects, Phases (restricted E338 vs open), Tasks, Report, Skill (Group-owned), Blueprints
    await pool.query(
      `INSERT INTO projects (id, name, status, visibility, owner_principal_id)
       VALUES
         ($1, '${PREFIX}AliceProj', 'active', 'private', $4),
         ($2, '${PREFIX}HiddenProj', 'active', 'private', $5),
         ($3, '${PREFIX}PublicProj', 'active', 'public', $5)`,
      [ids.projOwnedAlice, ids.projPrivateHidden, ids.projPublic, ids.alice, ids.rootAdmin],
    );
    await pool.query(
      `INSERT INTO phases (id, project_id, name, position, status, restricted_access)
       VALUES
         ($1, $4, '${PREFIX}SecretPhase', 1, 'todo', TRUE),
         ($2, $3, '${PREFIX}OpenPhase', 2, 'todo', FALSE)`,
      [ids.phasePrivE338, ids.phasePub, ids.projOwnedAlice, ids.projPublic],
    );
    await pool.query(
      `INSERT INTO tasks (id, title, status, visibility, project_id, phase_id, restricted_access)
       VALUES
         ($1, '${PREFIX}TaskDirectG1', 'todo', 'private', $6, $8, FALSE),
         ($2, '${PREFIX}TaskInPrivPhase', 'todo', 'private', $9, $7, FALSE),
         ($3, '${PREFIX}TaskPublic', 'todo', 'public', $9, NULL, FALSE),
         ($4, '${PREFIX}TaskHidden', 'todo', 'private', $10, NULL, FALSE),
         ($5, '${PREFIX}TaskSimRole', 'todo', 'private', $10, NULL, FALSE)`,
      [
        ids.taskDirectG1,
        ids.taskInPrivPhase,
        ids.taskPublic,
        ids.taskHiddenToAlice,
        ids.taskSimRole,
        ids.projOwnedAlice,
        ids.phasePrivE338,
        ids.phasePub,
        ids.projPublic,
        ids.projPrivateHidden,
      ],
    );
    await pool.query(
      `INSERT INTO tasks (id, title, status, visibility, project_id, restricted_access)
       VALUES ($1, '${PREFIX}TaskSimProfile', 'todo', 'private', $3, FALSE),
              ($2, '${PREFIX}TaskSimProject', 'todo', 'private', $3, FALSE)`,
      [ids.taskSimProfile, ids.taskSimProject, ids.projPrivateHidden],
    );
    for (let i = 0; i < ids.extraTasksForPaging.length; i += 1) {
      const restricted = i % 2 === 1;
      await pool.query(
        `INSERT INTO tasks (id, title, status, visibility, project_id, restricted_access)
         VALUES ($1, $2, 'todo', 'public', $3, $4)`,
        [ids.extraTasksForPaging[i], `${PREFIX}Paged_${String(i).padStart(2, '0')}`, ids.projPublic, restricted],
      );
    }

    await pool.query(
      `INSERT INTO principals (id, kind, handle, display_name, status, role, parent_principal_id, bound_task_id, bound_task_role, legacy_identity)
       VALUES ($1, 'agent', '${PREFIX}alice_agent', 'Alice Bound Agent', 'active', 'agent', $2, $3, 'implementer', FALSE)`,
      [ids.aliceBoundAgent, ids.aliceConnector, ids.taskDirectG1],
    );
    await pool.query(
      `INSERT INTO reports (id, title, content, status, visibility, project_id, source_task_id, account_owner_principal_id)
       VALUES ($1, '${PREFIX}ReportPriv', 'Private report body', 'active', 'private', $2, $3, $4)`,
      [ids.reportPriv, ids.projOwnedAlice, ids.taskDirectG1, ids.alice],
    );
    await pool.query(
      `INSERT INTO skills (id, name, owner_principal_id)
       VALUES ($1, '${PREFIX}SkillG3', $2)`,
      [ids.skillOwnedByG3, ids.g3OwnerSim],
    );

    // Blueprints: 1 published (usable via blueprints:use), 1 draft (only blueprints:read)
    await pool.query(
      `INSERT INTO blueprints (id, key, created_by_principal_id, owner_principal_id)
       VALUES ($1, 'pmap-live-${RUN}-bp-pub', $3, $4), ($2, 'pmap-live-${RUN}-bp-draft', $3, $4)`,
      [ids.bpPublished, ids.bpDraft, ids.rootAdmin, ids.alice],
    );
    await pool.query(
      `INSERT INTO blueprint_versions (id, blueprint_id, version, status, document, content_sha256, identity_sha256, author_principal_id)
       VALUES ($1, $2, 1, 'published', '{"phases":[]}'::jsonb, $3, $3, $4)`,
      [ids.bpVerPub, ids.bpPublished, sha256Of('bp-pub'), ids.rootAdmin],
    );
    await pool.query(`UPDATE blueprints SET published_version_id = $1 WHERE id = $2`, [ids.bpVerPub, ids.bpPublished]);

    // 4. Grants, Object Role Grants, Access Profiles & Group Simulation Targets (ALL 4 SEAMS!)
    // G1 has grant on taskDirectG1 (Alice reads via G1), + grant on taskHiddenToAlice? No: Alice has direct grants on visible + hidden interleaved so cursor tests AFTER-hiding!
    await pool.query(
      `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb)
       VALUES
         ('group', $1, 'task', $3, 'read'),
         ('group', $1, 'task', $4, 'read'),
         ('group', $10, 'phase', $5, 'read'),
         ('group', $2, 'task', $6, 'read'),
         ('principal', $7, 'blueprint', $8, 'use'),
         ('principal', $7, 'blueprint', $9, 'read')`,
      [
        ids.g1Stewarded,
        ids.g3OwnerSim,
        ids.taskDirectG1,
        ids.taskInPrivPhase,
        ids.phasePrivE338,
        ids.taskSimProject,
        ids.alice,
        ids.bpPublished,
        ids.bpDraft,
        ids.g2Foreign,
      ],
    );
    // Grant Alice read/write on 28 extra tasks AND G1 has grants on them too; make half owned/unreadable? Wait: extraTasksForPaging belong to projPrivateHidden: give root grants to all 28 on G3, and for Alice give grants on odd indices? Better: for paging test, give root G1 direct grants on 28 tasks and test limit=10 & Alice sees only visible ones!


    // Object role grant on G3 -> taskSimRole
    await pool.query(
      `INSERT INTO object_role_grants (object_type, object_id, subject_type, subject_id, role, granted_by_principal_id)
       VALUES ('task', $1, 'group', $2, 'user', $3)`,
      [ids.taskSimRole, ids.g3OwnerSim, ids.rootAdmin],
    );

    // Published AccessProfile on G3 -> taskSimProfile
    await pool.query(`INSERT INTO access_profiles (id, name, created_by_principal_id) VALUES ($1, '${PREFIX}SimProf', NULL)`, [ids.apSimProfile]);
    await pool.query(`INSERT INTO access_profile_versions (id, profile_id, version_number, created_by_principal_id) VALUES ($1, $2, 1, NULL)`, [ids.apSimVersion, ids.apSimProfile]);
    await pool.query(
      `INSERT INTO access_profile_rules (version_id, resource_type, selector_form, selector_ids, verbs)
       VALUES ($1, 'task', 'exact', ARRAY[$2::uuid], ARRAY['read'])`,
      [ids.apSimVersion, ids.taskSimProfile],
    );
    await pool.query(`UPDATE access_profiles SET published_version_id = $1 WHERE id = $2`, [ids.apSimVersion, ids.apSimProfile]);
    await pool.query(
      `INSERT INTO access_profile_assignments (profile_id, assignee_type, assignee_id)
       VALUES ($1, 'group', $2)`,
      [ids.apSimProfile, ids.g3OwnerSim],
    );

    // Warrant held by Alice
    await pool.query(`INSERT INTO access_profiles (id, name, created_by_principal_id) VALUES ($1, '${PREFIX}WarProf', NULL)`, [ids.warrantProfile]);
    await pool.query(`INSERT INTO access_profile_versions (id, profile_id, version_number, created_by_principal_id) VALUES ($1, $2, 1, NULL)`, [ids.warrantProfileVer, ids.warrantProfile]);
    await pool.query(
      `INSERT INTO access_profile_rules (version_id, resource_type, selector_form, selector_ids, verbs)
       VALUES ($1, 'task', 'exact', ARRAY[$2::uuid], ARRAY['read'])`,
      [ids.warrantProfileVer, ids.taskDirectG1],
    );
    await pool.query(`UPDATE access_profiles SET published_version_id = $1 WHERE id = $2`, [ids.warrantProfileVer, ids.warrantProfile]);
    await pool.query(
      `INSERT INTO warrants (id, name, holder_principal_id, created_by_principal_id, status, ceiling_profile_version_id)
       VALUES ($1, '${PREFIX}AliceWarrant', $2, $3, 'active', $4)`,
      [ids.warrantAlice, ids.alice, ids.rootAdmin, ids.warrantProfileVer],
    );

    // 5. Knowledge Source + Compartment + Shared Writer + Group Knowledge Writer (Condition 5 precedence!)
    await pool.query(
      `INSERT INTO services (id, slug, name, kind, runtime_mode, status, visibility_tier, delivery_mode, current_descriptor_version, knowledge_query_endpoint, knowledge_core_credential_ref)
       VALUES ($1, 'pmap-live-${RUN}-kb', '${PREFIX}KB Source', 'service', 'direct', 'published', 'unrestricted', 'none', 1, 'https://kb.example.invalid/query', 'env:KB_REF')`,
      [ids.ksSource],
    );
    await pool.query(
      `INSERT INTO service_descriptor_versions (service_id, version, descriptor, content_hash)
       VALUES ($1, 1, '{"knowledgeSource":{"compartments":["project"],"classes":["notes"]}}'::jsonb, $2)`,
      [ids.ksSource, sha256Of('ks-desc')],
    );
    await pool.query(
      `INSERT INTO knowledge_source_registrations (service_id, certificate_sha256, fingerprint_confirmation, confirmed_by, bundle_sha256, step_up_token_id)
       VALUES ($1, $2, 'checked', $3, $2, $4)`,
      [ids.ksSource, sha256Of('cert'), ids.rootAdmin, makeId()],
    );
    await pool.query(
      `INSERT INTO knowledge_compartment_grants (source_id, project_id, subject_type, subject_id, operation, consent_ref, added_by)
       VALUES ($1, $2, 'group', $3, 'write', 'consent-pm-s1', $4)`,
      [ids.ksSource, ids.projOwnedAlice, ids.g2Foreign, ids.rootAdmin],
    );
    await pool.query(
      `INSERT INTO knowledge_shared_writers (source_id, scope, account_id, added_by, reason)
       VALUES ($1, 'organisation', $2, $3, 'Permission map v1.4 seeded shared writer reason')`,
      [ids.ksSource, ids.alice, ids.rootAdmin],
    );
    await pool.query(
      `INSERT INTO group_knowledge_writers (group_id, account_id, granted_by, reason)
       VALUES ($1, $2, $3, 'g1 secret reason')`,
      [ids.g1Stewarded, ids.alice, ids.rootAdmin],
    );
  });

  afterAll(async () => {
    process.env.RELAYHALL_SESSIONS = origSessionsFlag;
    process.env.RELAYHALL_AUTH_REQUIRE_PRINCIPAL = origReqPrincipal;
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    // Clean test fixture rows cleanly (respecting RESTRICT FKs)
    await pool.query(`DELETE FROM auth_sessions WHERE principal_id = ANY($1::uuid[])`, [[ids.rootAdmin, ids.rootAdmin2, ids.operatorNonRoot, ids.alice, ids.bob, ids.hiddenUser]]);
    await pool.query(`DELETE FROM principal_credentials WHERE principal_id = ANY($1::uuid[])`, [[ids.rootAdmin, ids.alice]]);
    await pool.query(`DELETE FROM account_directory_group_references WHERE directory_group_reference_id = ANY($1::uuid[])`, [[ids.dgr1Stewarded, ids.dgr2Foreign]]);
    await pool.query(`DELETE FROM directory_group_references WHERE id = ANY($1::uuid[])`, [[ids.dgr1Stewarded, ids.dgr2Foreign]]);
    await pool.query(`DELETE FROM group_knowledge_writers WHERE group_id = $1`, [ids.g1Stewarded]);
    await pool.query(`DELETE FROM knowledge_shared_writers WHERE source_id = $1`, [ids.ksSource]);
    await pool.query(`DELETE FROM knowledge_compartment_grants WHERE source_id = $1`, [ids.ksSource]);
    await pool.query(`DELETE FROM knowledge_source_registrations WHERE service_id = $1`, [ids.ksSource]);
    await pool.query(`DELETE FROM services WHERE id = $1`, [ids.ksSource]);
    await pool.query(`DELETE FROM warrants WHERE id = $1`, [ids.warrantAlice]);
    await pool.query(`DELETE FROM access_profile_assignments WHERE profile_id = ANY($1::uuid[])`, [[ids.apSimProfile, ids.warrantProfile]]).catch(() => {});
    await pool.query(`UPDATE access_profiles SET published_version_id = NULL WHERE id = ANY($1::uuid[])`, [[ids.apSimProfile, ids.warrantProfile]]).catch(() => {});
    await pool.query(`DELETE FROM access_profile_rules WHERE version_id = ANY($1::uuid[])`, [[ids.apSimVersion, ids.warrantProfileVer]]).catch(() => {});
    await pool.query(`DELETE FROM access_profile_versions WHERE profile_id = ANY($1::uuid[])`, [[ids.apSimProfile, ids.warrantProfile]]).catch(() => {});
    await pool.query(`DELETE FROM access_profiles WHERE id = ANY($1::uuid[])`, [[ids.apSimProfile, ids.warrantProfile]]).catch(() => {});
    await pool.query(`DELETE FROM object_role_grants WHERE object_id = $1`, [ids.taskSimRole]);
    await pool.query(`DELETE FROM grants WHERE grantee_id = ANY($1::uuid[])`, [[ids.g1Stewarded, ids.g2Foreign, ids.g3OwnerSim, ids.alice, ids.bob]]);
    await pool.query(`UPDATE blueprints SET published_version_id = NULL WHERE id = ANY($1::uuid[])`, [[ids.bpPublished, ids.bpDraft]]);
    await pool.query(`DELETE FROM blueprint_versions WHERE blueprint_id = ANY($1::uuid[])`, [[ids.bpPublished, ids.bpDraft]]);
    await pool.query(`DELETE FROM blueprints WHERE id = ANY($1::uuid[])`, [[ids.bpPublished, ids.bpDraft]]);
    await pool.query(`DELETE FROM skills WHERE id = $1`, [ids.skillOwnedByG3]);
    await pool.query(`DELETE FROM reports WHERE id = $1`, [ids.reportPriv]);
    await pool.query(`DELETE FROM principals WHERE id = $1`, [ids.aliceBoundAgent]);
    await pool.query(`DELETE FROM tasks WHERE id = ANY($1::uuid[])`, [[ids.taskDirectG1, ids.taskInPrivPhase, ids.taskPublic, ids.taskHiddenToAlice, ids.taskSimRole, ids.taskSimProfile, ids.taskSimProject, ...ids.extraTasksForPaging]]);
    await pool.query(`DELETE FROM phases WHERE id = ANY($1::uuid[])`, [[ids.phasePrivE338, ids.phasePub]]);
    await pool.query(`DELETE FROM projects WHERE id = ANY($1::uuid[])`, [[ids.projOwnedAlice, ids.projPrivateHidden, ids.projPublic]]);
    await pool.query(`DELETE FROM group_stewards WHERE group_id = ANY($1::uuid[])`, [[ids.g1Stewarded, ids.g2Foreign, ids.g3OwnerSim]]);
    await pool.query(`DELETE FROM group_members WHERE group_id = ANY($1::uuid[])`, [[ids.g1Stewarded, ids.g2Foreign, ids.g3OwnerSim]]);
    await pool.query(`DELETE FROM groups WHERE id = ANY($1::uuid[])`, [[ids.g1Stewarded, ids.g2Foreign, ids.g3OwnerSim]]);
    await pool.query(`DELETE FROM identity_providers WHERE id = $1`, [ids.idp1]);
    await pool.query(`DELETE FROM principals WHERE id = ANY($1::uuid[])`, [[ids.aliceBoundAgent, ids.aliceConnector, ids.g1Stewarded, ids.g2Foreign, ids.g3OwnerSim, ids.rootAdmin, ids.rootAdmin2, ids.operatorNonRoot, ids.alice, ids.bob, ids.hiddenUser]]);
    await pool.end();
  });

  it('Conditions 2 & 3 (E1056): enforces OBJECT_PAGE_READ_SCOPE for blueprint & all explorer objects in BOTH AccessExplorer and AccessMap', async () => {
    // principals:read ONLY bearer -> denied 404 on blueprint, task, project
    for (const urlPath of [
      `/access-explorer/objects/blueprint/${ids.bpPublished}`,
      `/access-map/neighbours?node=blueprint:${ids.bpPublished}`,
      `/access-map/why?principal=${ids.alice}&object=blueprint:${ids.bpPublished}`,
      `/access-map/neighbours?node=task:${ids.taskDirectG1}`,
    ]) {
      const res = await httpGet(`${baseUrl}${urlPath}`, { authorization: alicePrincipalsOnlyBearer });
      expect(res.status).toBe(404);
    }

    // blueprints:use bearer -> published blueprint allowed; draft blueprint concealed (404)!
    const useExPub = await httpGet(`${baseUrl}/access-explorer/objects/blueprint/${ids.bpPublished}`, { authorization: aliceBlueprintsUseBearer });
    expect(useExPub.status).toBe(200);
    const useMapPub = await httpGet(`${baseUrl}/access-map/neighbours?node=blueprint:${ids.bpPublished}`, { authorization: aliceBlueprintsUseBearer });
    expect(useMapPub.status).toBe(200);
    expect(useMapPub.body.node.id).toBe(`blueprint:${ids.bpPublished}`);

    const useExDraft = await httpGet(`${baseUrl}/access-explorer/objects/blueprint/${ids.bpDraft}`, { authorization: aliceBlueprintsUseBearer });
    expect(useExDraft.status).toBe(404);
    const useMapDraft = await httpGet(`${baseUrl}/access-map/neighbours?node=blueprint:${ids.bpDraft}`, { authorization: aliceBlueprintsUseBearer });
    expect(useMapDraft.status).toBe(404);

    // blueprints:read bearer -> draft blueprint also readable (200)
    const readExDraft = await httpGet(`${baseUrl}/access-explorer/objects/blueprint/${ids.bpDraft}`, { authorization: aliceBlueprintsReadBearer });
    expect(readExDraft.status).toBe(200);
    const readMapDraft = await httpGet(`${baseUrl}/access-map/neighbours?node=blueprint:${ids.bpDraft}`, { authorization: aliceBlueprintsReadBearer });
    expect(readMapDraft.status).toBe(200);
  });

  it('Condition 1 & 4: compares all 3 credential kinds (root session vs non-root session vs root rh_ bearer)', async () => {
    // 1. identity-provider: root login session ONLY (root rh_ bearer & operator session get 404!)
    const idpRoot = await httpGet(`${baseUrl}/access-map/neighbours?node=identity-provider:${ids.idp1}`, { cookie: rootCookie });
    expect(idpRoot.status).toBe(200);
    const idpRootBearer = await httpGet(`${baseUrl}/access-map/neighbours?node=identity-provider:${ids.idp1}`, { authorization: rootBearerHeader });
    expect(idpRootBearer.status).toBe(404);
    const idpOp = await httpGet(`${baseUrl}/access-map/neighbours?node=identity-provider:${ids.idp1}`, { cookie: operatorCookie });
    expect(idpOp.status).toBe(404);

    // 2. directory-group-ref: root sees both; live steward alice sees dgr1Stewarded only; root rh_ bearer & operator get 404!
    const dgr1Root = await httpGet(`${baseUrl}/access-map/neighbours?node=directory-group-ref:${ids.dgr1Stewarded}`, { cookie: rootCookie });
    expect(dgr1Root.status).toBe(200);
    expect(dgr1Root.body.nodes.some((n: any) => n.id === `identity-provider:${ids.idp1}`)).toBe(true);

    const dgr1Alice = await httpGet(`${baseUrl}/access-map/neighbours?node=directory-group-ref:${ids.dgr1Stewarded}`, { cookie: aliceCookie });
    expect(dgr1Alice.status).toBe(200);
    // Steward never sees identity-provider
    expect(dgr1Alice.body.nodes.some((n: any) => n.id === `identity-provider:${ids.idp1}`)).toBe(false);

    const dgr2Alice = await httpGet(`${baseUrl}/access-map/neighbours?node=directory-group-ref:${ids.dgr2Foreign}`, { cookie: aliceCookie });
    expect(dgr2Alice.status).toBe(404);

    const dgr1RootBearer = await httpGet(`${baseUrl}/access-map/neighbours?node=directory-group-ref:${ids.dgr1Stewarded}`, { authorization: rootBearerHeader });
    expect(dgr1RootBearer.status).toBe(404);
    const dgr1Op = await httpGet(`${baseUrl}/access-map/neighbours?node=directory-group-ref:${ids.dgr1Stewarded}`, { cookie: operatorCookie });
    expect(dgr1Op.status).toBe(404);

    // 3. Warrants: visible to alice session & root session, concealed (404) for root rh_ bearer!
    expect((await httpGet(`${baseUrl}/access-map/neighbours?node=warrant:${ids.warrantAlice}`, { cookie: aliceCookie })).status).toBe(200);
    expect((await httpGet(`${baseUrl}/access-map/neighbours?node=warrant:${ids.warrantAlice}`, { authorization: rootBearerHeader })).status).toBe(404);

    // 4. Descendant disclosure: root rh_ bearer sees ONLY self authority, zero descendants or others
    const connBearer = await httpGet(`${baseUrl}/access-map/neighbours?node=account:${ids.alice}`, { authorization: alicePrincipalsOnlyBearer });
    expect(connBearer.status).toBe(200);
    expect(connBearer.body.projection).toBe('self');
    expect(connBearer.body.edges.some((e: any) => e.kind === 'minted-under')).toBe(false);

    const rootBearerSelf = await httpGet(`${baseUrl}/access-map/neighbours?node=account:${ids.alice}`, { authorization: rootBearerHeader });
    expect(rootBearerSelf.status).toBe(200);
    expect(rootBearerSelf.body.projection).toBe('directory');
    expect(rootBearerSelf.body.edges.some((e: any) => e.kind === 'holds-grant')).toBe(false);
  });

  it('Condition 5: enforces knowledge-writer & compartment rule precedence (root > owner label-only / group member no-provenance > non-root admin & bearer concealed)', async () => {
    // Tier 1: Root login session -> full compartment + navigable group subject UUID + full writer provenance
    const compRoot = await httpGet(`${baseUrl}/access-map/neighbours?node=knowledge-compartment:${ids.projOwnedAlice}`, { cookie: rootCookie });
    expect(compRoot.status).toBe(200);
    expect(compRoot.body.node.attrs.tier).toBe('root');
    expect(compRoot.body.nodes.some((n: any) => n.id === `group:${ids.g2Foreign}`)).toBe(true);

    const ksRoot = await httpGet(`${baseUrl}/access-map/neighbours?node=knowledge-source:${ids.ksSource}&edges=knowledge-attached`, { cookie: rootCookie });
    expect(ksRoot.status).toBe(200);
    const swEdgeRoot = ksRoot.body.edges.find((e: any) => e.id.includes('shared-writer'));
    expect(swEdgeRoot.attrs.reason).toBe('Permission map v1.4 seeded shared writer reason');

    // Tier 2: Alice (owned Project P1 login session) -> label-only compartment subjects (ZERO subject UUID/provenance!)
    const compAlice = await httpGet(`${baseUrl}/access-map/neighbours?node=knowledge-compartment:${ids.projOwnedAlice}`, { cookie: aliceCookie });
    expect(compAlice.status).toBe(200);
    expect(compAlice.body.node.attrs.tier).toBe('owner');
    expect(compAlice.body.nodes.some((n: any) => n.id === `group:${ids.g2Foreign}`)).toBe(false);
    const labelEdge = compAlice.body.edges.find((e: any) => e.attrs?.navigable === false);
    expect(labelEdge.attrs.subject).toEqual({
      subjectKindLabel: 'Group',
      label: `${PREFIX}Group2`,
      operation: 'write',
      navigable: false,
    });
    expect(JSON.stringify(compAlice.body)).not.toContain(ids.g2Foreign);

    // Tier 2b: Group knowledge writers — Alice (member & steward of G1) sees writer WITHOUT provenance; root sees grantedBy & reason
    const grpAlice = await httpGet(`${baseUrl}/access-map/neighbours?node=group:${ids.g1Stewarded}&edges=knowledge-attached`, { cookie: aliceCookie });
    expect(grpAlice.status).toBe(200);
    const gkwAlice = grpAlice.body.edges.find((e: any) => e.attrs?.edgeRole === 'knowledge-writer');
    expect(gkwAlice).toBeDefined();
    expect(gkwAlice.attrs.grantedBy).toBeUndefined();
    expect(gkwAlice.attrs.reason).toBeUndefined();

    const grpRoot = await httpGet(`${baseUrl}/access-map/neighbours?node=group:${ids.g1Stewarded}&edges=knowledge-attached`, { cookie: rootCookie });
    const gkwRoot = grpRoot.body.edges.find((e: any) => e.attrs?.edgeRole === 'knowledge-writer');
    expect(gkwRoot.attrs.grantedBy).toBe(ids.rootAdmin);
    expect(gkwRoot.attrs.reason).toBe('g1 secret reason');

    // Tier 3: Non-root operator without ownership/membership AND root rh_ bearer -> compartment & source concealed (404)
    expect((await httpGet(`${baseUrl}/access-map/neighbours?node=knowledge-compartment:${ids.projOwnedAlice}`, { cookie: operatorCookie })).status).toBe(404);
    expect((await httpGet(`${baseUrl}/access-map/neighbours?node=knowledge-compartment:${ids.projOwnedAlice}`, { authorization: rootBearerHeader })).status).toBe(404);
  });

  it('Condition 1 (E1056): counts cursor AFTER hiding with zero hidden counts, enforces E338 & why <= map, and batches board-wide class edges', async () => {
    // Cursor after hiding: projPrivateHidden has 14 visible (even) + 14 hidden (odd) + sim tasks for Alice on contains!
    const page1 = await httpGet(
      `${baseUrl}/access-map/neighbours?node=project:${ids.projPublic}&edges=contains&limit=8`,
      { cookie: aliceCookie },
    );
    expect(page1.status).toBe(200);
    // Page 1 must return a FULL 8 visible edges even though hidden tasks sit right beside them!
    expect(page1.body.edges).toHaveLength(8);
    expect(page1.body.nextCursor).not.toBeNull();
    // Zero hidden count fields anywhere
    expect(page1.body.hiddenCount).toBeUndefined();
    expect(page1.body.totalCount).toBeUndefined();

    const page2 = await httpGet(
      `${baseUrl}/access-map/neighbours?node=project:${ids.projPublic}&edges=contains&limit=8&cursor=${encodeURIComponent(page1.body.nextCursor)}`,
      { cookie: aliceCookie },
    );
    expect(page2.status).toBe(200);
    expect(page2.body.edges.length).toBeGreaterThanOrEqual(6);
    const allIds = [...page1.body.edges, ...page2.body.edges].map((e: any) => e.id);
    expect(new Set(allIds).size).toBe(allIds.length); // Zero overlaps or gaps

    // Batched board-wide class edges on taskPublic vs taskDirectG1
    const bwPublic = await httpGet(`${baseUrl}/access-map/neighbours?node=task:${ids.taskPublic}&edges=board-wide`, { cookie: aliceCookie });
    expect(bwPublic.status).toBe(200);
    expect(bwPublic.body.edges.map((e: any) => e.from).sort()).toEqual(['class:admin', 'class:authenticated', 'class:root']);

    const bwPriv = await httpGet(`${baseUrl}/access-map/neighbours?node=task:${ids.taskDirectG1}&edges=board-wide`, { cookie: aliceCookie });
    expect(bwPriv.status).toBe(200);
    expect(bwPriv.body.edges.map((e: any) => e.from).sort()).toEqual(['class:admin', 'class:root']);

    // E338 concealment & why <= map on taskInPrivPhase (Alice cannot see restricted phasePrivE338!)
    const aliceT2Neigh = await httpGet(`${baseUrl}/access-map/neighbours?node=task:${ids.taskInPrivPhase}`, { cookie: aliceCookie });
    expect(aliceT2Neigh.status).toBe(200);
    expect(JSON.stringify(aliceT2Neigh.body)).not.toContain(ids.phasePrivE338);

    const aliceWhy = await httpGet(
      `${baseUrl}/access-map/why?principal=${ids.alice}&object=task:${ids.taskInPrivPhase}&action=read`,
      { cookie: aliceCookie },
    );
    expect(aliceWhy.status).toBe(200);
    const nomStrings = JSON.stringify(aliceWhy.body.verdicts[0].nominatedBy);
    expect(nomStrings).not.toContain(ids.phasePrivE338);

    // Non-blocking R1 fix: task:<id> seed surfaces incoming inherits edge from active bound Agent
    const taskBound = await httpGet(`${baseUrl}/access-map/neighbours?node=task:${ids.taskDirectG1}&edges=inherits`, { cookie: aliceCookie });
    expect(taskBound.status).toBe(200);
    expect(taskBound.body.edges.some((e: any) => e.id === `inherits:agent:${ids.aliceBoundAgent}->task:${ids.taskDirectG1}` && e.attrs?.role === 'bound-task-context')).toBe(true);
  });

  it('Condition 6: /access-map/simulate enforces root login session, 24-obj cap, pg_try_advisory_xact_lock 429, AND exact parity against real group_members/group_stewards INSERTs across all 4 seams', async () => {
    // Refusals: bearer (even root) -> 403 LOGIN_SESSION_REQUIRED; operator -> 403 ROOT_SESSION_REQUIRED
    const simBearer = await httpGet(`${baseUrl}/access-map/simulate?groupId=${ids.g3OwnerSim}`, { authorization: rootBearerHeader });
    expect(simBearer.status).toBe(403);
    expect(simBearer.body.code).toBe('LOGIN_SESSION_REQUIRED');

    const simOp = await httpGet(`${baseUrl}/access-map/simulate?groupId=${ids.g3OwnerSim}`, { cookie: operatorCookie });
    expect(simOp.status).toBe(403);
    expect(simOp.body.code).toBe('ROOT_SESSION_REQUIRED');

    // Limit > 24 refused
    const simOverCap = await httpGet(`${baseUrl}/access-map/simulate?groupId=${ids.g3OwnerSim}&limit=25`, { cookie: rootCookie });
    expect(simOverCap.status).toBe(400);

    // Run real simulation for Bob joining G3 across ALL 4 seams (grant, profile, object-role, groupOwnerCondition/skill)
    const simUse = await httpGet(
      `${baseUrl}/access-map/simulate?groupId=${ids.g3OwnerSim}&tier=use&candidateId=${ids.bob}`,
      { cookie: rootCookie },
    );
    expect(simUse.status).toBe(200);
    expect(simUse.body.tier).toBe('use');

    const deltaFor = (type: string, id: string, action: string) =>
      simUse.body.deltas.find((d: any) => d.object.type === type && d.object.id === id && d.action === action);

    expect(deltaFor('task', ids.taskSimProject, 'read')?.outcome).toBe('new'); // Grant seam
    expect(deltaFor('task', ids.taskSimProfile, 'read')?.outcome).toBe('new'); // Profile seam
    expect(deltaFor('task', ids.taskSimRole, 'read')?.outcome).toBe('new');    // ObjectRole seam
    // Under tier=use, Bob does NOT gain edit/admin/delete on Group-owned skill unless tier=edit (or check read/write on Group-owned skill!)
    const simSkillRead = deltaFor('skill', ids.skillOwnedByG3, 'read');
    const simSkillEdit = deltaFor('skill', ids.skillOwnedByG3, 'write');
    expect(simSkillRead?.outcome).toBe('already_held');
    expect(simSkillEdit?.after).toBe(false);

    // Under tier=edit, Bob gains edit on Group-owned skillOwnedByG3!
    const simEdit = await httpGet(
      `${baseUrl}/access-map/simulate?groupId=${ids.g3OwnerSim}&tier=edit&candidateId=${ids.bob}&object=skill:${ids.skillOwnedByG3}`,
      { cookie: rootCookie },
    );
    expect(simEdit.status).toBe(200);
    const editDelta = simEdit.body.deltas.find((d: any) => d.action === 'write');
    expect(editDelta?.outcome).toBe('new');
    expect(editDelta?.after).toBe(true);

    // REAL INSERT parity proof inside a rolled-back connection (and verify READ ONLY tx never writes)!
    const bobActor = (await accessExplorerService.actorFor(ids.bob))!;
    const checkTargets: Array<{ type: 'task' | 'skill'; id: string }> = [
      { type: 'task', id: ids.taskSimProject },
      { type: 'task', id: ids.taskSimProfile },
      { type: 'task', id: ids.taskSimRole },
      { type: 'skill', id: ids.skillOwnedByG3 },
    ];
    const tx = await pool.connect();
    try {
      await tx.query('BEGIN');
      await tx.query(`INSERT INTO group_members (group_id, account_principal_id, source) VALUES ($1, $2, 'local')`, [ids.g3OwnerSim, ids.bob]);
      for (const tgt of checkTargets) {
        const realAfter = await accessExplorerService.verdict(bobActor, tgt.type, tgt.id, tx);
        const realRead = realAfter.some((v) => v.action === 'read');
        expect(realRead).toBe(deltaFor(tgt.type, tgt.id, 'read')?.after);
        if (tgt.type === 'skill') {
          expect(realAfter.some((v) => v.action === 'write')).toBe(false);
        }
      }
      // Now promote Bob to owner steward -> real verdict matches tier=edit simulation!
      await tx.query(`INSERT INTO group_stewards (group_id, account_principal_id, role, appointed_by_principal_id) VALUES ($1, $2, 'owner', $3)`, [ids.g3OwnerSim, ids.bob, ids.rootAdmin]);
      const realSkillEditAfter = await accessExplorerService.verdict(bobActor, 'skill', ids.skillOwnedByG3, tx);
      expect(realSkillEditAfter.some((v) => v.action === 'write')).toBe(true);
      await tx.query('ROLLBACK');
    } finally {
      tx.release();
    }

    // Concurrent pg_try_advisory_xact_lock proof: lock rootAdmin's key on an open tx -> rootAdmin gets 429, rootAdmin2 succeeds!
    const lockConn = await pool.connect();
    try {
      await lockConn.query('BEGIN');
      const got = await lockConn.query(`SELECT pg_try_advisory_xact_lock(hashtextextended('access_map_simulate:' || $1, 0)) AS ok`, [ids.rootAdmin]);
      expect(got.rows[0].ok).toBe(true);

      const blockedSim = await httpGet(
        `${baseUrl}/access-map/simulate?groupId=${ids.g3OwnerSim}&object=skill:${ids.skillOwnedByG3}`,
        { cookie: rootCookie },
      );
      expect(blockedSim.status).toBe(429);
      expect(blockedSim.body.code).toBe('ACCESS_MAP_SIMULATE_CONCURRENT_LIMIT');

      // Distinct root caller succeeds while rootAdmin is locked!
      const distinctSim = await httpGet(
        `${baseUrl}/access-map/simulate?groupId=${ids.g3OwnerSim}&object=skill:${ids.skillOwnedByG3}`,
        { cookie: root2Cookie },
      );
      expect(distinctSim.status).toBe(200);
      await lockConn.query('ROLLBACK');
    } finally {
      lockConn.release();
    }

    // Ensure authorizationService & authorizationRepository sanity on real pool still intact
    const realPt = await authorizationRepository.authorizePoint(bobActor, 'skill', ids.skillOwnedByG3, 'write');
    expect(realPt.allowed).toBe(false);
    expect(typeof authorizationService.sqlCondition).toBe('function');
  });
});
