import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import path from 'path';
import ts from 'typescript';
import { spawn } from 'child_process';
import express from 'express';
import type { AddressInfo } from 'net';
import { DatabaseError } from 'pg';
import { pool } from '../db/connection';
import { authMiddleware } from '../middleware/auth';
import { sharedAuthorizationMiddleware } from '../middleware/sharedAuthorization';
import accessMapRoutes from '../routes/accessMap';
import accessExplorerRoutes from '../routes/accessExplorer';
import { loginSessionService, SESSION_COOKIE_NAME } from '../services/LoginSessionService';
import { sha256Hex } from '../services/PrincipalService';
import { accessExplorerService } from '../services/AccessExplorerService';
import { accessMapService, EDGE_KINDS, NODE_KINDS } from '../services/AccessMapService';
import { TOOL_AREAS } from '../utils/toolAreas';
import { authorizationService } from '../services/AuthorizationService';
import { authorizationRepository } from '../services/AuthorizationRepository';
import { toolByName } from '../mcp/registry';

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
    // E1233 (card ca493b75): one Account owning one of EVERY owned object kind, a Skill included.
    skillOwnedByAlice: makeId(),
    skillVerAlice: makeId(),
    taskOwnedByAlice: makeId(),
    toolOwnedByAlice: makeId(),
    skillAuthor: makeId(),
    skillReviewer: makeId(),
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

    // E1233: Alice (a person Account) owns a published Skill attached to her Project, a Task and a
    // connector Tool, beside the Project, Report and Blueprints above. A Skill node load reads
    // skills.current_published_version_id; the Account seed reaches it through the owns edge.
    // Skill Versions and their events are immutable and need a creator and a different publisher, so
    // the Skill keeps its own two fixtures that outlive the run (as in the other Skill live suites) and
    // are disabled at the end.
    await pool.query(
      `INSERT INTO principals (id, kind, handle, display_name, status, role, legacy_identity)
       VALUES ($1, 'human', '${PREFIX}skill_author', 'Skill Author', 'active', 'user', FALSE),
              ($2, 'human', '${PREFIX}skill_reviewer', 'Skill Reviewer', 'active', 'user', FALSE)`,
      [ids.skillAuthor, ids.skillReviewer],
    );
    await pool.query(
      `INSERT INTO skills (id, name, owner_principal_id) VALUES ($1, '${PREFIX}SkillAlice', $2)`,
      [ids.skillOwnedByAlice, ids.alice],
    );
    await pool.query(
      `INSERT INTO skill_versions (id, skill_id, version, skill_md, description, provenance, created_by_principal_id)
       VALUES ($1, $2, 1, '# Alice skill', 'Access map fixture Skill', 'human-authored', $3)`,
      [ids.skillVerAlice, ids.skillOwnedByAlice, ids.skillAuthor],
    );
    for (const status of ['draft', 'review', 'published']) {
      await pool.query(
        `INSERT INTO skill_version_events (skill_version_id, status, actor_principal_id) VALUES ($1, $2, $3)`,
        [ids.skillVerAlice, status, status === 'published' ? ids.skillReviewer : ids.skillAuthor],
      );
    }
    await pool.query(`UPDATE skills SET current_published_version_id = $1 WHERE id = $2`, [ids.skillVerAlice, ids.skillOwnedByAlice]);
    await pool.query(
      `INSERT INTO project_skills (project_id, skill_id, skill_version_id) VALUES ($1, $2, $3)`,
      [ids.projOwnedAlice, ids.skillOwnedByAlice, ids.skillVerAlice],
    );
    await pool.query(
      `INSERT INTO tasks (id, title, status, visibility, project_id, restricted_access, account_owner_principal_id)
       VALUES ($1, '${PREFIX}TaskOwnedAlice', 'todo', 'private', $2, FALSE, $3)`,
      [ids.taskOwnedByAlice, ids.projOwnedAlice, ids.alice],
    );
    await pool.query(
      `INSERT INTO services (id, slug, name, kind, status, principal_id) VALUES ($1, 'pmap-live-${RUN}-tool', '${PREFIX}Tool', 'connector', 'published', $2)`,
      [ids.toolOwnedByAlice, ids.aliceConnector],
    );
    await pool.query(
      `INSERT INTO connector_tool_settings (service_id, is_enabled, owner_principal_id, updated_by_principal_id)
       VALUES ($1, TRUE, $2, $2)`,
      [ids.toolOwnedByAlice, ids.alice],
    );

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
    await pool.query(`DELETE FROM project_skills WHERE skill_id = $1`, [ids.skillOwnedByAlice]);
    // Skill Versions are immutable (as in the other Skill live suites): the Skill row stays, detached from Alice.
    await pool.query(`UPDATE skills SET owner_principal_id = NULL WHERE id = $1`, [ids.skillOwnedByAlice]);
    await pool.query(`UPDATE principals SET status = 'disabled' WHERE id = ANY($1::uuid[])`, [[ids.skillAuthor, ids.skillReviewer]]);
    await pool.query(`DELETE FROM services WHERE id = $1`, [ids.toolOwnedByAlice]);
    await pool.query(`DELETE FROM reports WHERE id = $1`, [ids.reportPriv]);
    await pool.query(`DELETE FROM principals WHERE id = $1`, [ids.aliceBoundAgent]);
    await pool.query(`DELETE FROM tasks WHERE id = ANY($1::uuid[])`, [[ids.taskDirectG1, ids.taskInPrivPhase, ids.taskPublic, ids.taskHiddenToAlice, ids.taskSimRole, ids.taskSimProfile, ids.taskSimProject, ids.taskOwnedByAlice, ...ids.extraTasksForPaging]]);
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

  it('E1233: an Account seed owning one of every object kind, a Skill included, answers 200 on every page', async () => {
    // Read every page of the Account seed as the root login session (the owner's case) and as
    // Alice herself (self projection). Before the fix the Skill node load selected a column that
    // does not exist and the whole read failed closed with 503 ACCESS_MAP_FAILED.
    for (const cookie of [rootCookie, aliceCookie]) {
      const owned = new Set<string>();
      let cursor: string | null = null;
      for (let page = 0; page < 20; page += 1) {
        const qs: string = cursor ? `&cursor=${encodeURIComponent(cursor)}` : '';
        const res = await httpGet(`${baseUrl}/access-map/neighbours?node=account:${ids.alice}${qs}`, { cookie });
        expect({ status: res.status, code: res.body?.code }).toEqual({ status: 200, code: undefined });
        for (const e of res.body.edges as Array<{ kind: string; to: string }>) {
          if (e.kind === 'owns') owned.add(e.to);
        }
        cursor = res.body.nextCursor;
        if (!cursor) break;
      }
      expect(cursor).toBeNull();
      for (const target of [
        `project:${ids.projOwnedAlice}`,
        `task:${ids.taskOwnedByAlice}`,
        `report:${ids.reportPriv}`,
        `skill:${ids.skillOwnedByAlice}`,
        `blueprint:${ids.bpPublished}`,
        `tool:${ids.toolOwnedByAlice}`,
      ]) {
        expect(owned).toContain(target);
      }
    }

    // The Skill node itself, its Project attachment, and the Project seed's skill-attached edge.
    const skillSeed = await httpGet(`${baseUrl}/access-map/neighbours?node=skill:${ids.skillOwnedByAlice}`, { cookie: rootCookie });
    expect(skillSeed.status).toBe(200);
    expect(skillSeed.body.node.attrs.publishedVersionId).toBe(ids.skillVerAlice);
    expect((skillSeed.body.edges as Array<{ kind: string }>).map((e) => e.kind)).toContain('skill-attached');
    const projSeed = await httpGet(`${baseUrl}/access-map/neighbours?node=project:${ids.projOwnedAlice}&edges=skill-attached`, { cookie: rootCookie });
    expect(projSeed.status).toBe(200);
    expect((projSeed.body.edges as Array<{ to: string }>).map((e) => e.to)).toContain(`skill:${ids.skillOwnedByAlice}`);
  });

  describe('E1233: bounded first page and truthful timeout', () => {
    const BULK_REPORTS = 3000;
    const bulkOwner = makeId();
    let bulkCookie = '';

    beforeAll(async () => {
      await pool.query(
        `INSERT INTO principals (id, kind, handle, display_name, status, role, legacy_identity)
         VALUES ($1, 'human', '${PREFIX}bulk_owner', 'Bulk Owner', 'active', 'user', FALSE)`,
        [bulkOwner],
      );
      // A production-shaped owner: thousands of owned Reports, each one an owns edge to admit.
      await pool.query(
        `INSERT INTO reports (title, content, status, visibility, account_owner_principal_id)
         SELECT '${PREFIX}Bulk_' || lpad(g::text, 4, '0'), 'bulk', 'active', 'private', $1
           FROM generate_series(1, $2::int) AS g`,
        [bulkOwner, BULK_REPORTS],
      );
      bulkCookie = `${SESSION_COOKIE_NAME}=${(await loginSessionService.mint({ principalId: bulkOwner })).token}`;
    });

    afterAll(async () => {
      jest.restoreAllMocks();
      await pool.query(`DELETE FROM auth_sessions WHERE principal_id = $1`, [bulkOwner]);
      await pool.query(`DELETE FROM reports WHERE account_owner_principal_id = $1`, [bulkOwner]);
      await pool.query(`DELETE FROM principals WHERE id = $1`, [bulkOwner]);
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('an Account owning 3,000 Reports answers a full first page of 24 with a cursor, within a time bound', async () => {
      for (const cookie of [rootCookie, bulkCookie]) {
        const started = Date.now();
        const res = await httpGet(`${baseUrl}/access-map/neighbours?node=account:${bulkOwner}&edges=owns`, { cookie });
        const elapsed = Date.now() - started;
        expect(res.status).toBe(200);
        expect(res.body.edges).toHaveLength(24);
        expect(res.body.nodes).toHaveLength(24);
        expect(typeof res.body.nextCursor).toBe('string');
        // Before E1233 every one of the 3,000 peers was admitted before the page was cut.
        expect(elapsed).toBeLessThan(5_000);
      }
    });

    it('following the cursor walks every edge exactly once; tight budget fails uniformly with 504 (R4, no partial page)', async () => {
      const readAll = async (): Promise<string[]> => {
        const edgeIds: string[] = [];
        let cursor: string | null = null;
        for (let page = 0; page < 400; page += 1) {
          const qs: string = cursor ? `&cursor=${encodeURIComponent(cursor)}` : '';
          const res = await httpGet(`${baseUrl}/access-map/neighbours?node=account:${ids.alice}&limit=12${qs}`, { cookie: rootCookie });
          expect(res.status).toBe(200);
          const pageIds = (res.body.edges as Array<{ id: string }>).map((e) => e.id);
          edgeIds.push(...pageIds);
          cursor = res.body.nextCursor;
          if (!cursor) break;
        }
        expect(cursor).toBeNull();
        return edgeIds;
      };
      const unbudgeted = await readAll();
      expect(new Set(unbudgeted).size).toBe(unbudgeted.length);
      expect(unbudgeted.length).toBeGreaterThan(12);

      // R4: soft-budget partial pages are removed; expiring any budget must answer uniform 504 with no partial page/cursor.
      const original = accessMapService.neighbours.bind(accessMapService);
      const originalLoad = accessMapService.loadAdmittedNode.bind(accessMapService);
      jest.spyOn(accessMapService, 'neighbours').mockImplementation((ctx, q) => original(ctx, q, { budgetMs: 1 }));
      jest.spyOn(accessMapService, 'loadAdmittedNode').mockImplementation(async (...args) => {
        await new Promise((resolve) => setTimeout(resolve, 40));
        return originalLoad(...args);
      });
      try {
        const res = await httpGet(`${baseUrl}/access-map/neighbours?node=account:${ids.alice}&limit=12`, { cookie: rootCookie });
        expect(res.status).toBe(504);
        expect(res.body.code).toBe('ACCESS_MAP_TIMEOUT');
        expect(res.body.edges).toBeUndefined();
        expect(res.body.nextCursor).toBeUndefined();
      } finally {
        jest.restoreAllMocks();
      }
    });

    it('concealed rows never enter cursor or page order, and budget expiry fails uniformly 504 (R3/R4)', async () => {
      const concealedTasks = Array.from({ length: 16 }, () => makeId());
      for (const [i, id] of concealedTasks.entries()) {
        await pool.query(
          `INSERT INTO tasks (id, title, status, visibility, project_id, restricted_access) VALUES ($1, $2, 'todo', 'private', $3, TRUE)`,
          [id, `${PREFIX}Concealed_${i}`, ids.projPublic],
        );
      }
      const decode = (cursor: string): string => JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')).after;
      const keyOf = (e: { kind: string; from: string; to: string; id: string }): string => `${e.kind}|${e.from}|${e.to}|${e.id}`;
      const walk = async (cookie = aliceCookie): Promise<{ edges: string[]; pages: number }> => {
        const edges: string[] = [];
        let cursor: string | null = null;
        let pages = 0;
        for (; pages < 200; pages += 1) {
          const qs: string = cursor ? `&cursor=${encodeURIComponent(cursor)}` : '';
          const res = await httpGet(`${baseUrl}/access-map/neighbours?node=project:${ids.projPublic}&edges=contains&limit=12${qs}`, { cookie });
          expect(res.status).toBe(200);
          const page = res.body.edges as Array<{ kind: string; from: string; to: string; id: string }>;
          edges.push(...page.map((e) => e.id));
          cursor = res.body.nextCursor;
          if (!cursor) break;
          expect(page.length).toBeGreaterThan(0);
          expect(decode(cursor)).toBe(keyOf(page[page.length - 1]));
        }
        return { edges, pages: pages + 1 };
      };
      try {
        const rootView = await walk(rootCookie);
        const shown = await walk();
        for (const id of concealedTasks) {
          expect(rootView.edges.some((edgeId) => edgeId.includes(`task:${id}`))).toBe(true);
          expect(shown.edges.some((edgeId) => edgeId.includes(`task:${id}`))).toBe(false);
        }
      } finally {
        jest.restoreAllMocks();
        await pool.query(`DELETE FROM tasks WHERE id = ANY($1::uuid[])`, [concealedTasks]);
      }
    });

    it('a read with no page inside its budget answers 504 ACCESS_MAP_TIMEOUT, not the fail-closed 503', async () => {
      const original = accessMapService.neighbours.bind(accessMapService);
      jest.spyOn(accessMapService, 'neighbours').mockImplementation((ctx, q) => original(ctx, q, { budgetMs: -1, hardBudgetMs: -1 }));
      const res = await httpGet(`${baseUrl}/access-map/neighbours?node=account:${bulkOwner}`, { cookie: rootCookie });
      expect(res.status).toBe(504);
      expect(res.body.code).toBe('ACCESS_MAP_TIMEOUT');
      expect(res.body.message).toMatch(/not a refusal/);
    });

    it('a PostgreSQL statement timeout (57014) answers 504 on every route; any other failure stays 503', async () => {
      const statementTimeout = Object.assign(new DatabaseError('canceling statement due to statement timeout', 0, 'error'), { code: '57014' });
      const undefinedColumn = Object.assign(new DatabaseError('column does not exist', 0, 'error'), { code: '42703' });
      const routes: Array<['neighbours' | 'why' | 'simulate', string]> = [
        ['neighbours', `/access-map/neighbours?node=account:${ids.alice}`],
        ['why', `/access-map/why?principal=${ids.alice}&object=task:${ids.taskDirectG1}`],
        ['simulate', `/access-map/simulate?groupId=${ids.g3OwnerSim}`],
      ];
      for (const [method, path] of routes) {
        const spy = jest.spyOn(accessMapService, method).mockRejectedValueOnce(statementTimeout);
        const timedOut = await httpGet(`${baseUrl}${path}`, { cookie: rootCookie });
        expect({ method, status: timedOut.status, code: timedOut.body?.code }).toEqual({ method, status: 504, code: 'ACCESS_MAP_TIMEOUT' });
        expect(typeof timedOut.body.details?.errorId).toBe('string');
        spy.mockRejectedValueOnce(undefinedColumn);
        const failed = await httpGet(`${baseUrl}${path}`, { cookie: rootCookie });
        expect({ method, status: failed.status, code: failed.body?.code }).toEqual({ method, status: 503, code: 'ACCESS_MAP_FAILED' });
        spy.mockRestore();
      }
    });
  });

  describe('E1233: exposure sweep against the migrated schema', () => {
    // Steering asked for the sweep BY EXECUTION. Two controls: every static SQL statement in the
    // access-map services and their siblings is PREPAREd by this PostgreSQL (parse + analyse, so a
    // missing column or table fails whichever code path reaches it), and every reachable node kind
    // is read with every edge kind through the real routes, so the dynamic statements run too.
    const SQL_FILES = [
      'services/AccessMapService.ts',
      'services/AccessExplorerService.ts',
      'services/AccessProfileService.ts',
      'services/AccessSurfaceService.ts',
      'services/AccessVehicleService.ts',
      'services/ToolRegistryService.ts',
      'services/DirectoryCarriageService.ts',
      'services/KnowledgeSourceAccess.ts',
      'utils/objectPageScope.ts',
    ];
    const SQL_START = /^\s*\(?\s*(SELECT|WITH|INSERT|UPDATE|DELETE)\b/i;

    function staticSqlLiterals(rel: string): Array<{ where: string; text: string }> {
      const file = path.join(__dirname, '..', rel);
      const sf = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.ES2020, true);
      const out: Array<{ where: string; text: string }> = [];
      const visit = (node: ts.Node): void => {
        if ((ts.isNoSubstitutionTemplateLiteral(node) || ts.isStringLiteral(node))
          && SQL_START.test(node.text) && /\b(FROM|INTO|SET|VALUES)\b/i.test(node.text)) {
          const parent = node.parent;
          const fragment = parent && ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.PlusToken;
          if (!fragment) {
            out.push({ where: `${rel}:${sf.getLineAndCharacterOfPosition(node.getStart()).line + 1}`, text: node.text });
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
      return out;
    }

    it('every static SQL statement in the access-map services prepares against the migrated schema', async () => {
      const failures: string[] = [];
      let prepared = 0;
      const client = await pool.connect();
      try {
        for (const rel of SQL_FILES) {
          for (const lit of staticSqlLiterals(rel)) {
            await client.query('BEGIN');
            try {
              await client.query(`PREPARE e1233_sweep AS ${lit.text}`);
              await client.query(`DEALLOCATE e1233_sweep`);
              prepared += 1;
            } catch (e) {
              const err = e as { code?: string; message?: string };
              failures.push(`${lit.where} ${err.code} ${err.message}`);
            } finally {
              await client.query('ROLLBACK');
            }
          }
        }
      } finally {
        client.release();
      }
      expect(failures).toEqual([]);
      // AccessMapService alone holds more than a hundred; a collapsed census must not pass quietly.
      expect(prepared).toBeGreaterThan(250);
    });

    it('every reachable node kind answers every edge kind without a server error', async () => {
      const personalityId = makeId();
      await pool.query(
        `INSERT INTO personalities (id, slug, name, description, content) VALUES ($1, $2, $2, 'sweep', 'fixture')`,
        [personalityId, `pmap-live-${RUN}-persona`],
      );
      try {
        const seeds = [
          `account:${ids.alice}`, `account:${ids.rootAdmin}`, `connector:${ids.aliceConnector}`, `agent:${ids.aliceBoundAgent}`,
          `group:${ids.g1Stewarded}`, `group:${ids.g3OwnerSim}`, `identity-provider:${ids.idp1}`,
          `directory-group-ref:${ids.dgr1Stewarded}`, `personality:${personalityId}`, `service:${ids.ksSource}`,
          `knowledge-source:${ids.ksSource}`, `knowledge-compartment:${ids.projOwnedAlice}`,
          'class:root', 'class:admin', 'class:authenticated',
          ...TOOL_AREAS.map((area) => `tool-area:${area}`),
        ];
        const queue = [...seeds];
        const visited = new Set<string>();
        const kindsAnswered = new Set<string>();
        const edgeKindsSeen = new Set<string>();
        const serverErrors: string[] = [];
        const read = async (url: string, cookie: string): Promise<{ status: number; body: any }> => {
          const res = await httpGet(`${baseUrl}${url}`, { cookie });
          if (res.status >= 500) serverErrors.push(`${res.status} ${res.body?.code} ${url}`);
          return res;
        };
        while (queue.length > 0 && visited.size < 300) {
          const nodeId = queue.shift()!;
          if (visited.has(nodeId)) continue;
          visited.add(nodeId);
          const enc = encodeURIComponent(nodeId);
          let cursor: string | null = null;
          for (let page = 0; page < 10; page += 1) {
            const qs: string = cursor ? `&cursor=${encodeURIComponent(cursor)}` : '';
            const res = await read(`/access-map/neighbours?node=${enc}${qs}`, rootCookie);
            if (res.status !== 200) break;
            kindsAnswered.add(res.body.node.kind);
            for (const e of res.body.edges as Array<{ kind: string; from: string; to: string }>) {
              edgeKindsSeen.add(e.kind);
              for (const end of [e.from, e.to]) if (!visited.has(end) && !end.startsWith('label:')) queue.push(end);
            }
            cursor = res.body.nextCursor;
            if (!cursor) break;
          }
          for (const edgeKind of EDGE_KINDS) {
            await read(`/access-map/neighbours?node=${enc}&edges=${edgeKind}`, rootCookie);
          }
          await read(`/access-map/neighbours?node=${enc}`, aliceCookie);
          await read(`/access-map/neighbours?node=${enc}`, operatorCookie);
          const [kind, rawId] = [nodeId.slice(0, nodeId.indexOf(':')), nodeId.slice(nodeId.indexOf(':') + 1)];
          if (['project', 'phase', 'task', 'report', 'skill', 'blueprint', 'personality', 'service', 'tool'].includes(kind)) {
            await read(`/access-map/why?principal=${ids.alice}&object=${kind}:${rawId}`, rootCookie);
            await read(`/access-map/why?principal=${ids.alice}&object=${kind}:${rawId}`, aliceCookie);
          }
        }
        await read(`/access-map/simulate?groupId=${ids.g1Stewarded}&tier=edit&candidateId=${ids.bob}`, rootCookie);
        for (const cookie of [rootCookie, aliceCookie, operatorCookie]) {
          await read(`/access-map/search?q=${encodeURIComponent(PREFIX)}`, cookie);
        }
        expect(serverErrors).toEqual([]);
        // Every node kind the map can draw was read at least once (none silently skipped).
        expect([...NODE_KINDS].filter((k) => !kindsAnswered.has(k))).toEqual([]);
        expect(edgeKindsSeen.size).toBeGreaterThan(10);
      } finally {
        // Personality versions are kept by the store; the fixture is retired instead of deleted.
        await pool.query(`UPDATE personalities SET retired_at = NOW() WHERE id = $1`, [personalityId]);
      }
    }, 240_000);
  });

  // Card b5a1428d (E1169, E1238): `/access-map/why` must answer a non-root viewer
  // BYTE-IDENTICALLY whether a route behind a basis is hidden or absent. The
  // hidden routes here are a Group Grant and a Group object role held through a
  // Group Alice belongs to but does not steward (its authority edges are clipped
  // for her); the root login session still sees them.
  describe('card b5a1428d: why never reveals that a hidden route exists', () => {
    const pair = {
      gHidden: makeId(),
      taskOwned: makeId(),
      taskOpen: makeId(),
      grantOwnedRead: makeId(),
      grantOpenWrite: makeId(),
      roleOwned: makeId(),
      grantToolRead: makeId(),
      // V-63 B1: one Task per kind with a visible row of Alice's own, plus hidden Group rows of the same kind.
      taskGrant: makeId(),
      taskRole: makeId(),
      taskProfile: makeId(),
      taskConnector: makeId(),
      profVisible: makeId(),
      profVisibleVer: makeId(),
      profHiddenRead: makeId(),
      profHiddenReadVer: makeId(),
      profHiddenWrite: makeId(),
      profHiddenWriteVer: makeId(),
    };
    let aliceWhyBearer = '';
    const cliPath = path.resolve(__dirname, '../../../cli/relayhall');

    // lastSeenAt is presence, not authority: every rh_ bearer call may bump it once per
    // PRESENCE_THROTTLE_MS (boundedPresenceWrites.ts:211), so a paired before/after read that
    // straddles a window boundary differs only there. Mask it like evaluatedAt (as in 8e49c761).
    const stamp = (text: string): string => text
      .replace(/"evaluatedAt":\s*"[^"]*"/g, '"evaluatedAt":"<t>"')
      .replace(/"lastSeenAt":\s*(?:"[^"]*"|null)/g, '"lastSeenAt":"<t>"');

    async function restWhy(object: string, auth: Record<string, string>, action?: string, principal: string = ids.alice): Promise<{ status: number; text: string; body: any }> {
      const qs = `principal=${principal}&object=${object}${action ? `&action=${action}` : ''}`;
      const res = await httpGet(`${baseUrl}/access-map/why?${qs}`, auth);
      return { status: res.status, text: stamp(JSON.stringify(res.body)), body: res.body };
    }

    async function mcpWhy(object: string, action?: string, principal: string = ids.alice): Promise<string> {
      const tool = toolByName('relayhall_access_map_why');
      if (!tool) throw new Error('relayhall_access_map_why is not registered');
      const out = await tool.handler(
        { principal, object, ...(action ? { action } : {}) },
        { authorization: aliceWhyBearer, toolName: 'relayhall_access_map_why' } as any,
      );
      return stamp(typeof out === 'string' ? out : JSON.stringify(out));
    }

    function cliWhy(object: string, action?: string, principal: string = ids.alice): Promise<{ code: number; text: string; stderr: string }> {
      const args = [cliPath, '--api', baseUrl, 'access', 'why', '--principal', principal, '--object', object, ...(action ? ['--action', action] : [])];
      return new Promise((resolve, reject) => {
        const child = spawn('python3', args, {
          env: { ...process.env, RELAYHALL_TOKEN: aliceWhyBearer.replace(/^Bearer /, '') },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (c) => { stdout += c; });
        child.stderr.on('data', (c) => { stderr += c; });
        child.once('error', reject);
        child.once('close', (code) => {
          let text = stdout;
          try { text = stamp(JSON.stringify(JSON.parse(stdout))); } catch { /* the raw text fails the equality below */ }
          resolve({ code: code ?? -1, text, stderr });
        });
      });
    }

    async function everySurface(object: string, action?: string, principal: string = ids.alice): Promise<Record<string, string>> {
      const cookie = await restWhy(object, { cookie: aliceCookie }, action, principal);
      const bearer = await restWhy(object, { authorization: aliceWhyBearer }, action, principal);
      expect({ cookie: cookie.status, bearer: bearer.status }).toEqual({ cookie: 200, bearer: 200 });
      const cli = await cliWhy(object, action, principal);
      expect({ code: cli.code, stderr: cli.stderr }).toEqual({ code: 0, stderr: '' });
      return { cookie: cookie.text, bearer: bearer.text, mcp: await mcpWhy(object, action, principal), cli: cli.text };
    }

    async function everyBearerSurface(object: string, action?: string, principal: string = ids.alice): Promise<Record<string, string>> {
      const bearer = await restWhy(object, { authorization: aliceWhyBearer }, action, principal);
      expect(bearer.status).toBe(200);
      const cli = await cliWhy(object, action, principal);
      expect({ code: cli.code, stderr: cli.stderr }).toEqual({ code: 0, stderr: '' });
      return { bearer: bearer.text, mcp: await mcpWhy(object, action, principal), cli: cli.text };
    }

    // Every plane's answer as it stands, refusals included (a bearer may not ask about her Connector).
    async function everyAnswer(object: string, principal: string): Promise<Record<string, string>> {
      const cookie = await restWhy(object, { cookie: aliceCookie }, undefined, principal);
      const bearer = await restWhy(object, { authorization: aliceWhyBearer }, undefined, principal);
      const cli = await cliWhy(object, undefined, principal);
      const mcp = await mcpWhy(object, undefined, principal).catch((error: unknown) => `error: ${String(error)}`);
      return {
        cookie: `${cookie.status} ${cookie.text}`,
        bearer: `${bearer.status} ${bearer.text}`,
        mcp,
        cli: `${cli.code} ${cli.text} ${cli.stderr}`,
      };
    }

    async function hideRoutes(rows: Array<'ownedRead' | 'ownedRole' | 'openWrite' | 'toolRead'>): Promise<void> {
      for (const row of rows) {
        if (row === 'ownedRead') {
          await pool.query(
            `INSERT INTO grants (id, grantee_type, grantee_id, resource_type, resource_id, verb) VALUES ($1, 'group', $2, 'task', $3, 'read')`,
            [pair.grantOwnedRead, pair.gHidden, pair.taskOwned],
          );
        } else if (row === 'ownedRole') {
          await pool.query(
            `INSERT INTO object_role_grants (id, object_type, object_id, subject_type, subject_id, role, granted_by_principal_id)
             VALUES ($1, 'task', $2, 'group', $3, 'user', $4)`,
            [pair.roleOwned, pair.taskOwned, pair.gHidden, ids.rootAdmin],
          );
        } else if (row === 'toolRead') {
          await pool.query(
            `INSERT INTO grants (id, grantee_type, grantee_id, resource_type, resource_id, verb) VALUES ($1, 'group', $2, 'tool', $3, 'read')`,
            [pair.grantToolRead, pair.gHidden, ids.toolOwnedByAlice],
          );
        } else {
          await pool.query(
            `INSERT INTO grants (id, grantee_type, grantee_id, resource_type, resource_id, verb) VALUES ($1, 'group', $2, 'task', $3, 'write')`,
            [pair.grantOpenWrite, pair.gHidden, pair.taskOpen],
          );
        }
      }
    }

    async function unhideRoutes(): Promise<void> {
      await pool.query(`DELETE FROM grants WHERE id = ANY($1::uuid[])`, [[pair.grantOwnedRead, pair.grantOpenWrite, pair.grantToolRead]]);
      await pool.query(`DELETE FROM object_role_grants WHERE id = $1`, [pair.roleOwned]);
    }

    beforeAll(async () => {
      aliceWhyBearer = await issueApiKeyHeader(ids.alice, ['principals:read', 'tasks:read', 'services:read'], 'aw');
      await pool.query(
        `INSERT INTO principals (id, kind, handle, display_name, status, role, legacy_identity)
         VALUES ($1, 'group', 'group:${PREFIX}ghidden', 'Unstewarded Group', 'active', NULL, FALSE)`,
        [pair.gHidden],
      );
      await pool.query(
        `INSERT INTO groups (id, name, identity_provider_id, external_group_ref, created_by_principal_id) VALUES ($1, '${PREFIX}GroupHidden', NULL, NULL, $2)`,
        [pair.gHidden, ids.rootAdmin],
      );
      // Alice is a plain member: no steward row, so the Group's authority is concealed from her.
      await pool.query(`INSERT INTO group_members (group_id, account_principal_id, source) VALUES ($1, $2, 'local')`, [pair.gHidden, ids.alice]);
      await pool.query(
        `INSERT INTO tasks (id, title, status, visibility, restricted_access, account_owner_principal_id)
         VALUES ($1, '${PREFIX}PairOwned', 'todo', 'private', FALSE, $3),
                ($2, '${PREFIX}PairOpen', 'todo', 'public', FALSE, NULL)`,
        [pair.taskOwned, pair.taskOpen, ids.alice],
      );
    });

    const mixedProfiles: Array<[string, string, string]> = [
      [pair.profVisible, pair.profVisibleVer, 'read'],
      [pair.profHiddenRead, pair.profHiddenReadVer, 'read'],
      [pair.profHiddenWrite, pair.profHiddenWriteVer, 'write'],
    ];

    beforeAll(async () => {
      await pool.query(
        `INSERT INTO tasks (id, title, status, visibility, restricted_access)
         VALUES ($1, '${PREFIX}MixGrant', 'todo', 'private', FALSE), ($2, '${PREFIX}MixRole', 'todo', 'private', FALSE),
                ($3, '${PREFIX}MixProfile', 'todo', 'private', FALSE), ($4, '${PREFIX}MixConnector', 'todo', 'private', FALSE)`,
        [pair.taskGrant, pair.taskRole, pair.taskProfile, pair.taskConnector],
      );
      // Alice's own, visible rows: a read Grant, a user object role, a read Profile.
      await pool.query(
        `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb)
         VALUES ('principal', $1, 'task', $2, 'read'), ('principal', $1, 'task', $3, 'read')`,
        [ids.alice, pair.taskGrant, pair.taskConnector],
      );
      await pool.query(
        `INSERT INTO object_role_grants (object_type, object_id, subject_type, subject_id, role, granted_by_principal_id)
         VALUES ('task', $1, 'account', $2, 'user', $3)`,
        [pair.taskRole, ids.alice, ids.rootAdmin],
      );
      for (const [profileId, versionId, verb] of mixedProfiles) {
        await pool.query(`INSERT INTO access_profiles (id, name, created_by_principal_id) VALUES ($1, $2, NULL)`, [profileId, `${PREFIX}Mix_${profileId.slice(0, 8)}`]);
        await pool.query(`INSERT INTO access_profile_versions (id, profile_id, version_number, created_by_principal_id) VALUES ($1, $2, 1, NULL)`, [versionId, profileId]);
        await pool.query(
          `INSERT INTO access_profile_rules (version_id, resource_type, selector_form, selector_ids, verbs) VALUES ($1, 'task', 'exact', ARRAY[$2::uuid], ARRAY[$3])`,
          [versionId, pair.taskProfile, verb],
        );
        await pool.query(`UPDATE access_profiles SET published_version_id = $1 WHERE id = $2`, [versionId, profileId]);
      }
      await pool.query(`INSERT INTO access_profile_assignments (profile_id, assignee_type, assignee_id) VALUES ($1, 'principal', $2)`, [pair.profVisible, ids.alice]);
    });

    afterAll(async () => {
      const profileIds = mixedProfiles.map(([id]) => id);
      await pool.query(`DELETE FROM access_profile_assignments WHERE profile_id = ANY($1::uuid[])`, [profileIds]);
      await pool.query(`UPDATE access_profiles SET published_version_id = NULL WHERE id = ANY($1::uuid[])`, [profileIds]);
      await pool.query(`DELETE FROM access_profile_rules WHERE version_id = ANY($1::uuid[])`, [mixedProfiles.map(([, v]) => v)]).catch(() => {});
      await pool.query(`DELETE FROM access_profile_versions WHERE profile_id = ANY($1::uuid[])`, [profileIds]).catch(() => {});
      await pool.query(`DELETE FROM access_profiles WHERE id = ANY($1::uuid[])`, [profileIds]).catch(() => {});
      await pool.query(`DELETE FROM object_role_grants WHERE object_id = $1`, [pair.taskRole]);
      await pool.query(`DELETE FROM grants WHERE resource_id = ANY($1::uuid[])`, [[pair.taskGrant, pair.taskConnector]]);
      await pool.query(`DELETE FROM tasks WHERE id = ANY($1::uuid[])`, [[pair.taskGrant, pair.taskRole, pair.taskProfile, pair.taskConnector]]);
    });

    afterAll(async () => {
      await unhideRoutes();
      await pool.query(`DELETE FROM tasks WHERE id = ANY($1::uuid[])`, [[pair.taskOwned, pair.taskOpen]]);
      await pool.query(`DELETE FROM group_members WHERE group_id = $1`, [pair.gHidden]);
      await pool.query(`DELETE FROM groups WHERE id = $1`, [pair.gHidden]);
      await pool.query(`DELETE FROM principals WHERE id = $1`, [pair.gHidden]);
    });

    afterEach(async () => {
      await unhideRoutes();
    });

    it('(a) a visible route alone and a visible route beside hidden ones answer byte-identically on REST bearer, MCP and the CLI (AM2-1b member cookie sees own-Group edges)', async () => {
      const object = `task:${pair.taskOwned}`;
      const visibleOnly = await everyBearerSurface(object);
      const visibleOnlyRead = await everyBearerSurface(object, 'read');

      await hideRoutes(['ownedRead', 'ownedRole']);
      // The hidden routes are real: the root login session sees both bases and both Group edges.
      const root = await restWhy(object, { cookie: rootCookie }, 'read');
      expect(root.status).toBe(200);
      expect(root.body.verdicts[0].bases).toEqual(expect.arrayContaining(['grant', 'object-role']));
      expect(JSON.stringify(root.body.verdicts[0].nominatedBy)).toContain(`group:${pair.gHidden}`);

      // AM2-1b E1271: non-delegated live member login session sees her own Group's readable grant/role edges
      const cookieRes = await restWhy(object, { cookie: aliceCookie }, 'read');
      expect(cookieRes.status).toBe(200);
      expect(JSON.stringify(cookieRes.body.verdicts[0].nominatedBy)).toContain(`group:${pair.gHidden}`);

      expect(await everyBearerSurface(object)).toEqual(visibleOnly);
      expect(await everyBearerSurface(object, 'read')).toEqual(visibleOnlyRead);
      for (const text of Object.values(await everyBearerSurface(object))) {
        expect(text).not.toContain(pair.gHidden);
        expect(text).not.toContain(pair.grantOwnedRead);
        expect(text).not.toContain('"grant"');
        expect(text).not.toContain('"object-role"');
      }
    });

    it('(a) a hidden basis is never kept alive by a visible edge that only DISPLAYS under every basis (Tool owner)', async () => {
      // The Tool owner person-sharing edge is listed under any basis; on bearer surfaces it must
      // not keep a clipped Group Grant basis in the answer (AM2-1b cookie discloses own-Group edge).
      const object = `tool:${ids.toolOwnedByAlice}`;
      const visibleOnly = await everyBearerSurface(object);
      expect(JSON.parse(visibleOnly.bearer).verdicts.length).toBeGreaterThan(0);

      await hideRoutes(['toolRead']);
      const root = await restWhy(object, { cookie: rootCookie }, 'read');
      expect(root.status).toBe(200);
      expect(root.body.verdicts[0].bases).toContain('grant');

      expect(await everyBearerSurface(object)).toEqual(visibleOnly);
    });

    it('(b) no route and a hidden route only answer byte-identically on REST bearer, MCP and the CLI', async () => {
      const object = `task:${pair.taskOpen}`;
      const noRoute = await everyBearerSurface(object);
      const noRouteWrite = await everyBearerSurface(object, 'write');
      expect(JSON.parse(noRouteWrite.bearer).verdicts).toEqual([]);

      await hideRoutes(['openWrite']);
      const root = await restWhy(object, { cookie: rootCookie }, 'write');
      expect(root.status).toBe(200);
      expect(root.body.verdicts).toHaveLength(1);
      expect(root.body.verdicts[0].bases).toContain('grant');

      expect(await everyBearerSurface(object, 'write')).toEqual(noRouteWrite);
      expect(await everyBearerSurface(object)).toEqual(noRoute);
    });

    // V-63 B1: on bearer surfaces Group authority stays clipped so hidden Group rows never leak.
    async function mixedPair(object: string, insertHidden: () => Promise<unknown>, removeHidden: () => Promise<unknown>, rootExpect: (body: any) => void): Promise<void> {
      const before = await everyBearerSurface(object);
      expect(JSON.parse(before.bearer).verdicts.length).toBeGreaterThan(0);
      await insertHidden();
      try {
        const root = await restWhy(object, { cookie: rootCookie });
        expect(root.status).toBe(200);
        rootExpect(root.body);
        expect(await everyBearerSurface(object)).toEqual(before);
      } finally {
        await removeHidden();
      }
    }
    const rootHas = (action: string, basis: string, edgeFrom: string) => (body: any): void => {
      const verdict = body.verdicts.find((v: any) => v.action === action);
      expect(verdict?.bases).toContain(basis);
      expect(JSON.stringify(verdict?.nominatedBy)).toContain(edgeFrom);
    };

    it('(mixed, grant) her read Grant beside a hidden Group Grant: same action and a different action', async () => {
      const object = `task:${pair.taskGrant}`;
      for (const verb of ['read', 'write']) {
        const hidden = makeId();
        await mixedPair(
          object,
          () => pool.query(`INSERT INTO grants (id, grantee_type, grantee_id, resource_type, resource_id, verb) VALUES ($1, 'group', $2, 'task', $3, $4)`, [hidden, pair.gHidden, pair.taskGrant, verb]),
          () => pool.query(`DELETE FROM grants WHERE id = $1`, [hidden]),
          rootHas(verb, 'grant', `group:${pair.gHidden}`),
        );
      }
    });

    it('(mixed, object role) her user role beside a hidden Group role: same action and a different action', async () => {
      const object = `task:${pair.taskRole}`;
      for (const [role, action] of [['user', 'read'], ['admin', 'write']]) {
        const hidden = makeId();
        await mixedPair(
          object,
          () => pool.query(
            `INSERT INTO object_role_grants (id, object_type, object_id, subject_type, subject_id, role, granted_by_principal_id) VALUES ($1, 'task', $2, 'group', $3, $4, $5)`,
            [hidden, pair.taskRole, pair.gHidden, role, ids.rootAdmin],
          ),
          () => pool.query(`DELETE FROM object_role_grants WHERE id = $1`, [hidden]),
          rootHas(action, 'object-role', `group:${pair.gHidden}`),
        );
      }
    });

    it('(mixed, profile) her read Profile beside a hidden Group-assigned Profile: same action and a different action', async () => {
      const object = `task:${pair.taskProfile}`;
      for (const [profileId, action] of [[pair.profHiddenRead, 'read'], [pair.profHiddenWrite, 'write']]) {
        await mixedPair(
          object,
          () => pool.query(`INSERT INTO access_profile_assignments (profile_id, assignee_type, assignee_id) VALUES ($1, 'group', $2)`, [profileId, pair.gHidden]),
          () => pool.query(`DELETE FROM access_profile_assignments WHERE profile_id = $1 AND assignee_type = 'group'`, [profileId]),
          rootHas(action, 'profile', `group:${pair.gHidden}`),
        );
      }
    });

    it('(connector) the Connector\'s own Grant rows never keep its Account\'s hidden Grant basis alive', async () => {
      // Alice (a login session) asks about her own Connector. The Connector holds its own write and read
      // Grants on the Task; the hidden row is a Group write Grant reaching Alice, its Account.
      const object = `task:${pair.taskConnector}`;
      const own = [makeId(), makeId()];
      await pool.query(
        `INSERT INTO grants (id, grantee_type, grantee_id, resource_type, resource_id, verb) VALUES ($1, 'principal', $3, 'task', $4, 'write'), ($2, 'principal', $3, 'task', $4, 'read')`,
        [own[0], own[1], ids.aliceConnector, pair.taskConnector],
      );
      const hidden = makeId();
      // The Connector takes its Account's object authority (objects: parent), so the Account's rows reach it.
      const priorOwn = (await pool.query(`SELECT own_expression FROM principals WHERE id = $1`, [ids.aliceConnector])).rows[0].own_expression;
      await pool.query(`UPDATE principals SET own_expression = $2::jsonb WHERE id = $1`, [ids.aliceConnector, JSON.stringify({ scopes: 'parent', objects: 'parent' })]);
      // A delegated chain is live only while its Connector holds a live credential.
      await issueApiKeyHeader(ids.aliceConnector, ['tasks:read', 'tasks:write'], 'cw');
      try {
        const before = await restWhy(object, { cookie: aliceCookie }, undefined, ids.aliceConnector);
        expect(before.status).toBe(200);
        await pool.query(`INSERT INTO grants (id, grantee_type, grantee_id, resource_type, resource_id, verb) VALUES ($1, 'group', $2, 'task', $3, 'write')`, [hidden, pair.gHidden, pair.taskConnector]);
        const root = await restWhy(object, { cookie: rootCookie }, undefined, ids.aliceConnector);
        expect(root.status).toBe(200);
        // The hidden route is real: the Connector now writes through its Account's hidden Grant.
        expect(root.body.verdicts.find((v: any) => v.action === 'write')?.bases).toEqual(expect.arrayContaining(['delegation-chain', 'grant']));
        const after = await restWhy(object, { cookie: aliceCookie }, undefined, ids.aliceConnector);
        expect(after.status).toBe(200);
        expect(after.text).toEqual(before.text);
      } finally {
        await pool.query(`DELETE FROM grants WHERE id = ANY($1::uuid[])`, [[...own, hidden]]);
        await pool.query(`UPDATE principals SET own_expression = $2 WHERE id = $1`, [ids.aliceConnector, priorOwn]);
        await pool.query(`DELETE FROM principal_credentials WHERE principal_id = $1`, [ids.aliceConnector]);
      }
    });

    it('the root login session still sees every basis, unchanged', async () => {
      await hideRoutes(['ownedRead', 'ownedRole', 'openWrite']);
      const owned = await restWhy(`task:${pair.taskOwned}`, { cookie: rootCookie });
      const ownedRead = owned.body.verdicts.find((v: any) => v.action === 'read');
      const actor = (await accessExplorerService.actorFor(ids.alice))!;
      const raw = await accessExplorerService.verdict(actor, 'task', pair.taskOwned);
      expect(owned.body.verdicts.map((v: any) => ({ action: v.action, sources: v.bases }))).toEqual(raw);
      expect(ownedRead.bases).toEqual(expect.arrayContaining(['grant', 'object-role']));
      const open = await restWhy(`task:${pair.taskOpen}`, { cookie: rootCookie }, 'write');
      expect(open.body.verdicts.map((v: any) => v.bases)).toEqual([['grant']]);
    });
    // Card a82bd9df: `role-grant` and `project-report-read` rest on rows of OTHER objects (a role
    // Task's link to a Grant; the Report's Project). Each is listed for a non-root viewer only when
    // that row is visible to her, so a hidden role Task or a hidden route to the Project changes nothing.
    describe('card a82bd9df: role-grant and project-report-read never reveal a hidden object', () => {
      const rg = {
        taskTarget: makeId(),
        taskVehicle: makeId(),
        taskVerbs: makeId(),
        grantVerbsRead: makeId(),
        grantVerbsWrite: makeId(),
        roleTaskHidden: makeId(),
        roleTaskVisible: makeId(),
        grantWrite: makeId(),
        grantVehicle: makeId(),
        projHidden: makeId(),
        reportInHidden: makeId(),
        reportInOwned: makeId(),
        // V-87 B1: a PUBLIC Project of someone else, holding her private Report.
        projPublicOther: makeId(),
        reportInPublic: makeId(),
        // V-87 F1: Bob's Tasks naming her Connector as Verifier; Bob authored her Report.
        taskEvidenceHidden: makeId(),
        taskEvidenceVisible: makeId(),
        reportEvidence: makeId(),
        // V-91 C1: evidence route 1 (a task-report whose source Task names her Connector), with a native
        // execution on the Report so the evaluator's route 2 (the reference role chain) is excluded.
        reportRoute1Hidden: makeId(),
        reportRoute1Visible: makeId(),
      };
      let savedBearer = '';
      const savedFlag = process.env.RELAYHALL_REPORTS_PROJECT_ACCESS;

      async function roleLink(roleTask: string, grantId: string, createdByVehicle: boolean): Promise<void> {
        await pool.query(
          `INSERT INTO access_vehicle_links (task_id, assignee_principal_id, landed_on_principal_id, vehicle_kind, role,
             target_kind, target_id, created_by_vehicle)
           VALUES ($1, $2, $2, 'role', 'implementer', 'grant', $3, $4)`,
          [roleTask, ids.alice, grantId, createdByVehicle],
        );
      }
      const dropLinks = (grantId: string) => pool.query(`DELETE FROM access_vehicle_links WHERE target_kind = 'grant' AND target_id = $1`, [grantId]);

      beforeAll(async () => {
        savedBearer = aliceWhyBearer;
        aliceWhyBearer = await issueApiKeyHeader(ids.alice, ['principals:read', 'tasks:read', 'services:read', 'projects:read', 'reports:read'], 'ar');
        await pool.query(
          `INSERT INTO tasks (id, title, status, visibility, restricted_access, account_owner_principal_id)
           VALUES ($1, '${PREFIX}RgTarget', 'todo', 'private', FALSE, NULL),
                  ($2, '${PREFIX}RgVehicle', 'todo', 'private', FALSE, NULL),
                  ($3, '${PREFIX}RgRoleHidden', 'todo', 'private', FALSE, NULL),
                  ($4, '${PREFIX}RgRoleVisible', 'todo', 'private', FALSE, $5),
                  ($6, '${PREFIX}RgVerbs', 'todo', 'private', FALSE, NULL)`,
          [rg.taskTarget, rg.taskVehicle, rg.roleTaskHidden, rg.roleTaskVisible, ids.alice, rg.taskVerbs],
        );
        // Her read and write Grants on one Task; the read one is role-linked from a Task she may read.
        await pool.query(
          `INSERT INTO grants (id, grantee_type, grantee_id, resource_type, resource_id, verb)
           VALUES ($1, 'principal', $3, 'task', $4, 'read'), ($2, 'principal', $3, 'task', $4, 'write')`,
          [rg.grantVerbsRead, rg.grantVerbsWrite, ids.alice, rg.taskVerbs],
        );
        await roleLink(rg.roleTaskVisible, rg.grantVerbsRead, false);
        // Her own write Grant on the target (an ordinary `grant` source), and a Grant a Task role
        // created on the vehicle Task (counted only as `role-grant`, never as `grant`).
        await pool.query(
          `INSERT INTO grants (id, grantee_type, grantee_id, resource_type, resource_id, verb) VALUES ($1, 'principal', $2, 'task', $3, 'write')`,
          [rg.grantWrite, ids.alice, rg.taskTarget],
        );
        await pool.query(
          `INSERT INTO grants (id, grantee_type, grantee_id, resource_type, resource_id, verb, provenance) VALUES ($1, 'principal', $2, 'task', $3, 'read', 'assignment:grant')`,
          [rg.grantVehicle, ids.alice, rg.taskVehicle],
        );
        await roleLink(rg.roleTaskVisible, rg.grantVehicle, true);
        await pool.query(
          `INSERT INTO projects (id, name, status, visibility, owner_principal_id) VALUES ($1, '${PREFIX}RprHidden', 'active', 'private', $2)`,
          [rg.projHidden, ids.hiddenUser],
        );
        await pool.query(
          `INSERT INTO reports (id, title, content, status, visibility, project_id, account_owner_principal_id)
           VALUES ($1, '${PREFIX}RprHiddenProj', 'body', 'active', 'private', $2, $4),
                  ($3, '${PREFIX}RprOwnedProj', 'body', 'active', 'private', $5, NULL)`,
          [rg.reportInHidden, rg.projHidden, rg.reportInOwned, ids.alice, ids.projOwnedAlice],
        );
        await pool.query(
          `INSERT INTO projects (id, name, status, visibility, owner_principal_id) VALUES ($1, '${PREFIX}RprPublic', 'active', 'public', $2)`,
          [rg.projPublicOther, ids.hiddenUser],
        );
        await pool.query(
          `INSERT INTO reports (id, title, content, status, visibility, project_id, account_owner_principal_id)
           VALUES ($1, '${PREFIX}RprPublicProj', 'body', 'active', 'private', $2, $3)`,
          [rg.reportInPublic, rg.projPublicOther, ids.alice],
        );
        // Bob's private Task (hidden from Alice) and one Alice may read (she owns it); both name her Connector as Verifier.
        await pool.query(
          `INSERT INTO tasks (id, title, status, visibility, restricted_access, creator_principal_id, account_owner_principal_id, verifier_principal_id)
           VALUES ($1, '${PREFIX}EvHidden', 'todo', 'private', FALSE, $3, $3, $5),
                  ($2, '${PREFIX}EvVisible', 'todo', 'private', FALSE, $3, $4, $5)`,
          [rg.taskEvidenceHidden, rg.taskEvidenceVisible, ids.bob, ids.alice, ids.aliceConnector],
        );
        await pool.query(
          `INSERT INTO reports (id, title, content, author, author_principal_id, account_owner_principal_id, status, visibility)
           VALUES ($1, '${PREFIX}EvReport', 'body', 'fixture', $2, $3, 'active', 'private')`,
          [rg.reportEvidence, ids.bob, ids.alice],
        );
        await pool.query(
          `INSERT INTO reports (id, title, content, author, author_principal_id, account_owner_principal_id, status, visibility, origin, source_task_id)
           VALUES ($1, '${PREFIX}EvRoute1Hidden', 'body', 'fixture', $3, $4, 'active', 'private', 'task-report', $5),
                  ($2, '${PREFIX}EvRoute1Visible', 'body', 'fixture', $3, $4, 'active', 'private', 'task-report', $6)`,
          [rg.reportRoute1Hidden, rg.reportRoute1Visible, ids.bob, ids.alice, rg.taskEvidenceHidden, rg.taskEvidenceVisible],
        );
        for (const [i, reportId] of [rg.reportRoute1Hidden, rg.reportRoute1Visible].entries()) {
          await pool.query(
            `INSERT INTO task_native_executions (task_id, assignment_epoch, actor_principal_id, connector_id, account_id,
               service_id, descriptor_version, source_product, dispatch_key, request_digest, run_ordinal, state, lease_hash,
               lease_expires_at, hard_deadline, report_id)
             VALUES ($1, 1, $2, $2, $3, $4, 1, 'why-route1-fixture', gen_random_uuid(), $5, $6, 'closed', $7,
               NOW() + interval '1 hour', NOW() + interval '2 hours', $8)`,
            [rg.taskEvidenceVisible, ids.aliceConnector, ids.alice, ids.ksSource, sha256Of(`req-${i}`), 100 + i, sha256Of(`lease-${i}`), reportId],
          );
        }
      });

      afterAll(async () => {
        aliceWhyBearer = savedBearer;
        if (savedFlag === undefined) delete process.env.RELAYHALL_REPORTS_PROJECT_ACCESS;
        else process.env.RELAYHALL_REPORTS_PROJECT_ACCESS = savedFlag;
        await pool.query(`DELETE FROM access_vehicle_links WHERE target_kind = 'grant' AND target_id = ANY($1::uuid[])`, [[rg.grantWrite, rg.grantVehicle, rg.grantVerbsRead, rg.grantVerbsWrite]]);
        await pool.query(`DELETE FROM grants WHERE resource_id = ANY($1::uuid[])`, [[rg.taskTarget, rg.taskVehicle, rg.taskVerbs, rg.projHidden]]);
        await pool.query(`DELETE FROM task_references WHERE target_id = ANY($1::uuid[])`, [[rg.reportEvidence, rg.reportRoute1Hidden, rg.reportRoute1Visible]]);
        await pool.query(`DELETE FROM task_native_executions WHERE report_id = ANY($1::uuid[])`, [[rg.reportRoute1Hidden, rg.reportRoute1Visible]]);
        await pool.query(`DELETE FROM reports WHERE id = ANY($1::uuid[])`, [[rg.reportInHidden, rg.reportInOwned, rg.reportInPublic, rg.reportEvidence, rg.reportRoute1Hidden, rg.reportRoute1Visible]]);
        await pool.query(`DELETE FROM projects WHERE id = ANY($1::uuid[])`, [[rg.projHidden, rg.projPublicOther]]);
        await pool.query(`DELETE FROM tasks WHERE id = ANY($1::uuid[])`, [[rg.taskEvidenceHidden, rg.taskEvidenceVisible]]);
        await pool.query(`DELETE FROM tasks WHERE id = ANY($1::uuid[])`, [[rg.taskTarget, rg.taskVehicle, rg.taskVerbs, rg.roleTaskHidden, rg.roleTaskVisible]]);
      });

      afterEach(() => {
        delete process.env.RELAYHALL_REPORTS_PROJECT_ACCESS;
      });

      it('(role-grant) a role link from a Task hidden from her: present vs absent answer byte-identically on REST, MCP and the CLI', async () => {
        const object = `task:${rg.taskTarget}`;
        const absent = await everySurface(object);
        const absentWrite = await everySurface(object, 'write');
        expect(JSON.parse(absent.cookie).verdicts.find((v: any) => v.action === 'write')?.bases).toEqual(['grant']);
        await roleLink(rg.roleTaskHidden, rg.grantWrite, false);
        try {
          // The hidden route is real: the root login session sees `role-grant` beside `grant`.
          const root = await restWhy(object, { cookie: rootCookie }, 'write');
          expect(root.status).toBe(200);
          expect(root.body.verdicts[0].bases).toEqual(['grant', 'role-grant']);
          expect(await everySurface(object)).toEqual(absent);
          expect(await everySurface(object, 'write')).toEqual(absentWrite);
          for (const text of Object.values(await everySurface(object))) {
            expect(text).not.toContain('role-grant');
            expect(text).not.toContain(rg.roleTaskHidden);
          }
        } finally {
          await dropLinks(rg.grantWrite);
        }
      });

      it('(role-grant) the same link from a Task she may read is listed, backed by her Grant for its own verb', async () => {
        const object = `task:${rg.taskTarget}`;
        await roleLink(rg.roleTaskVisible, rg.grantWrite, false);
        try {
          const surfaces = await everySurface(object);
          for (const text of Object.values(surfaces)) expect(text).toContain('role-grant');
          const body = JSON.parse(surfaces.cookie);
          const write = body.verdicts.find((v: any) => v.action === 'write');
          expect(write.bases).toEqual(['grant', 'role-grant']);
          expect(write.nominatedBy.map((e: any) => e.source)).toEqual(['grant', 'role-grant']);
          expect(JSON.stringify(write.nominatedBy)).toContain(`grant:${rg.grantWrite}`);
          expect(surfaces.cookie).not.toContain(rg.roleTaskVisible);
        } finally {
          await dropLinks(rg.grantWrite);
        }
      });

      it('(role-grant) a visible role link on her read Grant never keeps a hidden role link\'s write alive', async () => {
        const object = `task:${rg.taskVerbs}`;
        const before = await everySurface(object);
        const beforeBody = JSON.parse(before.cookie);
        expect(beforeBody.verdicts.find((v: any) => v.action === 'read')?.bases).toEqual(['grant', 'role-grant']);
        expect(beforeBody.verdicts.find((v: any) => v.action === 'write')?.bases).toEqual(['grant']);
        await roleLink(rg.roleTaskHidden, rg.grantVerbsWrite, false);
        try {
          const root = await restWhy(object, { cookie: rootCookie }, 'write');
          expect(root.body.verdicts[0].bases).toEqual(['grant', 'role-grant']);
          expect(await everySurface(object)).toEqual(before);
        } finally {
          await dropLinks(rg.grantVerbsWrite);
        }
      });

      it('(role-grant, V-69) her Task-role Grant never keeps a hidden Group Grant\'s `grant` basis alive on bearer surfaces', async () => {
        const object = `task:${rg.taskVehicle}`;
        const before = await everyBearerSurface(object);
        const read = JSON.parse(before.bearer).verdicts.find((v: any) => v.action === 'read');
        expect(read.bases).toEqual(['role-grant']);
        const hidden = makeId();
        await pool.query(`INSERT INTO grants (id, grantee_type, grantee_id, resource_type, resource_id, verb) VALUES ($1, 'group', $2, 'task', $3, 'read')`, [hidden, pair.gHidden, rg.taskVehicle]);
        try {
          const root = await restWhy(object, { cookie: rootCookie }, 'read');
          expect(root.body.verdicts[0].bases).toEqual(['grant', 'role-grant']);
          expect(await everyBearerSurface(object)).toEqual(before);
        } finally {
          await pool.query(`DELETE FROM grants WHERE id = $1`, [hidden]);
        }
      });

      it('(project-report-read) flag on: a hidden Group route to her Report\'s Project answers byte-identically on REST bearer, MCP and the CLI', async () => {
        process.env.RELAYHALL_REPORTS_PROJECT_ACCESS = 'on';
        const object = `report:${rg.reportInHidden}`;
        const absent = await everyBearerSurface(object);
        const absentRead = await everyBearerSurface(object, 'read');
        expect(JSON.parse(absent.bearer).verdicts.find((v: any) => v.action === 'read')?.bases.length).toBeGreaterThan(0);
        const hidden = makeId();
        await pool.query(`INSERT INTO grants (id, grantee_type, grantee_id, resource_type, resource_id, verb) VALUES ($1, 'group', $2, 'project', $3, 'read')`, [hidden, pair.gHidden, rg.projHidden]);
        try {
          const root = await restWhy(object, { cookie: rootCookie }, 'read');
          expect(root.status).toBe(200);
          expect(root.body.verdicts[0].bases).toContain('project-report-read');
          expect(await everyBearerSurface(object)).toEqual(absent);
          expect(await everyBearerSurface(object, 'read')).toEqual(absentRead);
          for (const text of Object.values(await everyBearerSurface(object))) {
            expect(text).not.toContain('project-report-read');
          }
        } finally {
          await pool.query(`DELETE FROM grants WHERE id = $1`, [hidden]);
        }
      });

      it('(project-report-read) flag on: a Report of a Project she may read is listed with that Project edge', async () => {
        process.env.RELAYHALL_REPORTS_PROJECT_ACCESS = 'on';
        const surfaces = await everySurface(`report:${rg.reportInOwned}`, 'read');
        for (const text of Object.values(surfaces)) expect(text).toContain('project-report-read');
        const read = JSON.parse(surfaces.cookie).verdicts[0];
        expect(read.bases).toEqual(['project-report-read']);
        expect(read.nominatedBy).toEqual([expect.objectContaining({
          source: 'project-report-read',
          fromNodeId: `project:${ids.projOwnedAlice}`,
          toNodeId: `report:${rg.reportInOwned}`,
        })]);
      });

      it('(project-report-read) flag on: a viewer not admitted to the Project (no projects:read) does not see the basis', async () => {
        process.env.RELAYHALL_REPORTS_PROJECT_ACCESS = 'on';
        const reportsOnly = await issueApiKeyHeader(ids.alice, ['principals:read', 'reports:read'], 'ao');
        const object = `report:${rg.reportInOwned}`;
        const res = await restWhy(object, { authorization: reportsOnly }, 'read');
        expect(res.status).toBe(200);
        expect(res.body.verdicts).toEqual([]);
        // The basis is real: the same principal through a viewer admitted to the Project sees it.
        const admitted = await restWhy(object, { cookie: aliceCookie }, 'read');
        expect(admitted.body.verdicts[0].bases).toEqual(['project-report-read']);
      });

      it('(project-report-read, V-87 B1) flag on: a hidden Group route to a PUBLIC Project holding her Report answers byte-identically on bearer surfaces', async () => {
        process.env.RELAYHALL_REPORTS_PROJECT_ACCESS = 'on';
        const object = `report:${rg.reportInPublic}`;
        const absent = await everyBearerSurface(object);
        const absentRead = await everyBearerSurface(object, 'read');
        expect(JSON.parse(absent.bearer).verdicts.find((v: any) => v.action === 'read')?.bases).toEqual(['owner']);
        const hidden = makeId();
        await pool.query(`INSERT INTO grants (id, grantee_type, grantee_id, resource_type, resource_id, verb) VALUES ($1, 'group', $2, 'project', $3, 'read')`, [hidden, pair.gHidden, rg.projPublicOther]);
        try {
          const root = await restWhy(object, { cookie: rootCookie }, 'read');
          expect(root.body.verdicts[0].bases).toEqual(['owner', 'project-report-read']);
          expect(await everyBearerSurface(object)).toEqual(absent);
          expect(await everyBearerSurface(object, 'read')).toEqual(absentRead);
        } finally {
          await pool.query(`DELETE FROM grants WHERE id = $1`, [hidden]);
        }
      });

      // V-87 F1: her Connector is Verifier of Bob's Task; Bob links the Task to her Report.
      async function evidenceLink(taskId: string): Promise<void> {
        await pool.query(
          `INSERT INTO task_references (task_id, kind, target_id, label, created_by_principal_id) VALUES ($1, 'report', $2, 'evidence', $3)`,
          [taskId, rg.reportEvidence, ids.bob],
        );
      }
      const dropEvidence = () => pool.query(`DELETE FROM task_references WHERE target_id = $1`, [rg.reportEvidence]);
      async function withLiveConnector<T>(body: () => Promise<T>): Promise<T> {
        // The role chain counts her Connector only while it holds a live credential.
        await issueApiKeyHeader(ids.aliceConnector, ['tasks:read', 'reports:read'], 'ec');
        try {
          return await body();
        } finally {
          await pool.query(`DELETE FROM principal_credentials WHERE principal_id = $1`, [ids.aliceConnector]);
        }
      }

      for (const [label, subject] of [['herself', 'alice'], ['her Connector', 'aliceConnector']] as const) {
        it(`(task-evidence-reader, V-87 F1) asking about ${label}: a link from a Task hidden from her, present vs absent, answers byte-identically on REST, MCP and the CLI`, async () => {
          const principal = ids[subject];
          const object = `report:${rg.reportEvidence}`;
          await withLiveConnector(async () => {
            const absent = await everyAnswer(object, principal);
            expect(absent.cookie.startsWith('200 ')).toBe(true);
            await evidenceLink(rg.taskEvidenceHidden);
            try {
              const root = await restWhy(object, { cookie: rootCookie }, 'read', principal);
              expect(root.status).toBe(200);
              expect(root.body.verdicts[0].bases).toContain('task-evidence-reader');
              const present = await everyAnswer(object, principal);
              expect(present).toEqual(absent);
              for (const text of Object.values(present)) {
                expect(text).not.toContain('task-evidence-reader');
                expect(text).not.toContain(rg.taskEvidenceHidden);
              }
            } finally {
              await dropEvidence();
            }
          });
        });
      }

      it('(task-evidence-reader) the same link from a Task she may read is listed, and that Task id never appears', async () => {
        const object = `report:${rg.reportEvidence}`;
        await withLiveConnector(async () => {
          await evidenceLink(rg.taskEvidenceVisible);
          try {
            const surfaces = await everySurface(object, 'read');
            for (const text of Object.values(surfaces)) {
              expect(text).toContain('task-evidence-reader');
              expect(text).not.toContain(rg.taskEvidenceVisible);
            }
            expect(JSON.parse(surfaces.cookie).verdicts[0].bases).toEqual(expect.arrayContaining(['task-evidence-reader']));
          } finally {
            await dropEvidence();
          }
        });
      });

      // V-91 C1: route 1 alone. Bob links his evidence Task to the task-report; route 2 is excluded by the native execution.
      async function route1Link(reportId: string, taskId: string): Promise<void> {
        await pool.query(
          `INSERT INTO task_references (task_id, kind, target_id, label, created_by_principal_id) VALUES ($1, 'report', $2, 'evidence', $3)`,
          [taskId, reportId, ids.bob],
        );
      }
      const dropRoute1 = (reportId: string) => pool.query(`DELETE FROM task_references WHERE target_id = $1`, [reportId]);

      it('(task-evidence-reader, V-91 C1 route 1) her Connector, Verifier of a source Task hidden from her: present vs absent answers byte-identically on every plane', async () => {
        const object = `report:${rg.reportRoute1Hidden}`;
        await withLiveConnector(async () => {
          const absent = await everyAnswer(object, ids.aliceConnector);
          expect(absent.cookie.startsWith('200 ')).toBe(true);
          await route1Link(rg.reportRoute1Hidden, rg.taskEvidenceHidden);
          try {
            // The route is real, and it is route 1 alone: root sees the basis on this Report.
            const root = await restWhy(object, { cookie: rootCookie }, 'read', ids.aliceConnector);
            expect(root.status).toBe(200);
            expect(root.body.verdicts[0].bases).toContain('task-evidence-reader');
            const present = await everyAnswer(object, ids.aliceConnector);
            expect(present).toEqual(absent);
            for (const text of Object.values(present)) {
              expect(text).not.toContain('task-evidence-reader');
              expect(text).not.toContain(rg.taskEvidenceHidden);
            }
          } finally {
            await dropRoute1(rg.reportRoute1Hidden);
          }
        });
      });

      it('(task-evidence-reader, V-91 C1 route 1) the same with a source Task she may read is listed, and that Task id never appears', async () => {
        const object = `report:${rg.reportRoute1Visible}`;
        await withLiveConnector(async () => {
          await route1Link(rg.reportRoute1Visible, rg.taskEvidenceVisible);
          try {
            const res = await restWhy(object, { cookie: aliceCookie }, 'read', ids.aliceConnector);
            expect(res.status).toBe(200);
            expect(res.body.verdicts[0].bases).toEqual(['task-evidence-reader']);
            expect(res.text).not.toContain(rg.taskEvidenceVisible);
          } finally {
            await dropRoute1(rg.reportRoute1Visible);
          }
        });
      });

      it('(task-evidence-reader, P-4145) taskEvidenceReaderBacking SQL matches AuthorizationRepository.sqlResource("report") across Route 1, Route 2, Q9-unlink and exclusions', async () => {
        const createdReports: string[] = [];
        const createdTasks: string[] = [];
        const createdExecutions: string[] = [];
        const createdReviews: string[] = [];

        const evalHasEvidence = async (subjectId: string, reportId: string): Promise<boolean> => {
          const actor = await accessExplorerService.actorFor(subjectId);
          expect(actor).not.toBeNull();
          const verdicts = await accessExplorerService.verdict(actor!, 'report', reportId);
          return Boolean(verdicts.find((v) => v.action === 'read')?.sources.includes('task-evidence-reader'));
        };

        const whyVisibleViewerHasEvidence = async (
          subjectId: string,
          reportId: string,
          viewerHeaders: Record<string, string>,
        ): Promise<boolean> => {
          const res = await restWhy(`report:${reportId}`, viewerHeaders, 'read', subjectId);
          expect(res.status).toBe(200);
          return Boolean(res.body.verdicts[0]?.bases.includes('task-evidence-reader'));
        };

        await withLiveConnector(async () => {
          try {
            // Visible Task owned by Alice where Alice's Connector is Verifier, plus a creator-only Task where Bob is Verifier and Alice is creator.
            const tRoute2Verifier = makeId();
            const tCreatorOnly = makeId();
            createdTasks.push(tRoute2Verifier, tCreatorOnly);
            await pool.query(
              `INSERT INTO tasks (id, title, status, visibility, restricted_access, creator_principal_id, account_owner_principal_id, verifier_principal_id)
               VALUES ($1, '${PREFIX}P4145_T_Verif', 'todo', 'private', FALSE, $3, $4, $5),
                      ($2, '${PREFIX}P4145_T_Creator', 'todo', 'private', FALSE, $4, $4, $3)`,
              [tRoute2Verifier, tCreatorOnly, ids.bob, ids.alice, ids.aliceConnector],
            );

            const rRoute2Pos = makeId();
            const rRoute2ManualNeg = makeId();
            const rRoute2CreatorNeg = makeId();
            const rRoute1Unlinked = makeId();
            const rRoute1NativeReviewNeg = makeId();
            const rHiddenTask = makeId();
            createdReports.push(
              rRoute2Pos,
              rRoute2ManualNeg,
              rRoute2CreatorNeg,
              rRoute1Unlinked,
              rRoute1NativeReviewNeg,
              rHiddenTask,
            );

            await pool.query(
              `INSERT INTO reports (id, title, content, author, author_principal_id, account_owner_principal_id, status, visibility, origin, source_task_id)
               VALUES ($1, '${PREFIX}P4145_R2Pos', 'body', 'fixture', $7, $8, 'active', 'private', 'task-report', $9),
                      ($2, '${PREFIX}P4145_R2Man', 'body', 'fixture', $7, $8, 'active', 'private', 'manual', $9),
                      ($3, '${PREFIX}P4145_R2Cre', 'body', 'fixture', $7, $8, 'active', 'private', 'task-report', $10),
                      ($4, '${PREFIX}P4145_R1Unl', 'body', 'fixture', $7, $8, 'active', 'private', 'manual', NULL),
                      ($5, '${PREFIX}P4145_R1Rev', 'body', 'fixture', $7, $8, 'active', 'private', 'manual', NULL),
                      ($6, '${PREFIX}P4145_RHid', 'body', 'fixture', $7, $8, 'active', 'private', 'task-report', $11)`,
              [
                rRoute2Pos, rRoute2ManualNeg, rRoute2CreatorNeg, rRoute1Unlinked, rRoute1NativeReviewNeg, rHiddenTask,
                ids.bob, ids.alice, tRoute2Verifier, tCreatorOnly, rg.taskEvidenceHidden,
              ],
            );

            // Links authored by r.author_principal_id (Bob): Route 1 unlinked (E767 Q9) + active links
            await pool.query(
              `INSERT INTO task_references (task_id, kind, target_id, label, created_by_principal_id, unlinked_at, unlinked_by_principal_id, unlink_basis, unlink_reason)
               VALUES ($1, 'report', $4, 'evidence', $7, NULL, NULL, NULL, NULL),
                      ($1, 'report', $5, 'evidence', $7, NULL, NULL, NULL, NULL),
                      ($2, 'report', $6, 'evidence', $7, NULL, NULL, NULL, NULL),
                      ($1, 'report', $8, 'evidence', $7, NOW(), $7, 'linker', 'Q9 parity fixture unlink'),
                      ($1, 'report', $9, 'evidence', $7, NULL, NULL, NULL, NULL),
                      ($3, 'report', $10, 'evidence', $7, NULL, NULL, NULL, NULL)`,
              [tRoute2Verifier, tCreatorOnly, rg.taskEvidenceHidden, rRoute2Pos, rRoute2ManualNeg, rRoute2CreatorNeg, ids.bob, rRoute1Unlinked, rRoute1NativeReviewNeg, rHiddenTask],
            );

            // Suppress Route 1 via task_native_executions on rRoute2Pos, rRoute2ManualNeg, rRoute2CreatorNeg so Route 2 alone is tested cleanly.
            for (const [i, repId] of [rRoute2Pos, rRoute2ManualNeg, rRoute2CreatorNeg].entries()) {
              const exId = makeId();
              createdExecutions.push(exId);
              await pool.query(
                `INSERT INTO task_native_executions (id, task_id, assignment_epoch, actor_principal_id, connector_id, account_id,
                   service_id, descriptor_version, source_product, dispatch_key, request_digest, run_ordinal, state, lease_hash,
                   lease_expires_at, hard_deadline, report_id)
                 VALUES ($1, $2, 1, $3, $3, $4, $5, 1, 'p4145-parity', $1, $6, $7, 'closed', $8,
                   NOW() + interval '1 hour', NOW() + interval '2 hours', $9)`,
                [exId, tRoute2Verifier, ids.aliceConnector, ids.alice, ids.ksSource, sha256Of(`p4145-req-${i}`), 200 + i, sha256Of(`p4145-lease-${i}`), repId],
              );
            }

            // Suppress Route 1 on rRoute1NativeReviewNeg via task_native_reviews matching verdict->>'reportId'
            const revId = makeId();
            createdReviews.push(revId);
            await pool.query(
              `INSERT INTO task_native_reviews (id, task_id, service_id, descriptor_version, verifier_principal_id, requested_by_principal_id,
                 request_key, state, input_digest, review_scope, criteria, report_ids, verdict)
               VALUES ($1, $2, $3, 1, $4, $5, $1, 'passed', $6, '{}'::jsonb, '[]'::jsonb, ARRAY[$7::uuid], jsonb_build_object('reportId', $7::text))`,
              [revId, tRoute2Verifier, ids.ksSource, ids.aliceConnector, ids.alice, sha256Of('p4145-rev'), rRoute1NativeReviewNeg],
            );

            // Parity matrix when viewer (aliceCookie) CAN read the evidence Task:
            const matrix: Array<[string, string, boolean]> = [
              [ids.aliceConnector, rRoute2Pos, true],          // Route 2 positive (origin task-report + verifier)
              [ids.aliceConnector, rRoute2ManualNeg, false],   // Route 2 negative (origin manual + native execution suppresses Route 1)
              [ids.alice, rRoute2CreatorNeg, false],           // Route 2 negative (creator not in owner/shepherd/verifier + Route 1 suppressed)
              [ids.aliceConnector, rRoute1Unlinked, true],     // Route 1 positive (E767 Q9: unlinked link retains read)
              [ids.alice, rRoute1Unlinked, true],              // Route 1 human ancestor positive via Connector chain (E767 Q9)
              [ids.aliceConnector, rRoute1NativeReviewNeg, false], // Route 1 negative (excluded by task_native_reviews)
              [ids.alice, rRoute1NativeReviewNeg, false],      // Route 1 ancestor negative when Connector excluded by review
            ];

            for (const [subjectId, reportId, expected] of matrix) {
              const ev = await evalHasEvidence(subjectId, reportId);
              const whyAlice = await whyVisibleViewerHasEvidence(subjectId, reportId, { cookie: aliceCookie });
              const whyRoot = await whyVisibleViewerHasEvidence(subjectId, reportId, { cookie: rootCookie });
              expect([subjectId, reportId, ev, whyAlice, whyRoot]).toEqual([subjectId, reportId, expected, expected, expected]);
            }

            // Hidden evidence Task: evaluator + root see true, non-root Alice sees false (`why <= map`)
            expect(await evalHasEvidence(ids.aliceConnector, rHiddenTask)).toBe(true);
            expect(await whyVisibleViewerHasEvidence(ids.aliceConnector, rHiddenTask, { cookie: rootCookie })).toBe(true);
            expect(await whyVisibleViewerHasEvidence(ids.aliceConnector, rHiddenTask, { cookie: aliceCookie })).toBe(false);

            // Revoked Connector credential drops BOTH Route 1 evaluator & taskEvidenceReaderBacking for Alice + Connector!
            await pool.query(`UPDATE principal_credentials SET revoked_at = NOW() WHERE principal_id = $1`, [ids.aliceConnector]);
            const revEval = await evalHasEvidence(ids.alice, rRoute1Unlinked);
            const revWhy = await whyVisibleViewerHasEvidence(ids.alice, rRoute1Unlinked, { cookie: aliceCookie });
            expect([revEval, revWhy]).toEqual([false, false]);
          } finally {
            if (createdReviews.length) await pool.query(`DELETE FROM task_native_reviews WHERE id = ANY($1::uuid[])`, [createdReviews]);
            if (createdExecutions.length) await pool.query(`DELETE FROM task_native_executions WHERE id = ANY($1::uuid[])`, [createdExecutions]);
            if (createdReports.length) await pool.query(`DELETE FROM task_references WHERE target_id = ANY($1::uuid[])`, [createdReports]);
            if (createdReports.length) await pool.query(`DELETE FROM reports WHERE id = ANY($1::uuid[])`, [createdReports]);
            if (createdTasks.length) await pool.query(`DELETE FROM tasks WHERE id = ANY($1::uuid[])`, [createdTasks]);
          }
        });
      });

      it('the root login session still sees role-grant and project-report-read in full', async () => {
        await roleLink(rg.roleTaskHidden, rg.grantWrite, false);
        const hidden = makeId();
        await pool.query(`INSERT INTO grants (id, grantee_type, grantee_id, resource_type, resource_id, verb) VALUES ($1, 'group', $2, 'project', $3, 'read')`, [hidden, pair.gHidden, rg.projHidden]);
        process.env.RELAYHALL_REPORTS_PROJECT_ACCESS = 'on';
        try {
          const actor = (await accessExplorerService.actorFor(ids.alice))!;
          for (const [type, id] of [['task', rg.taskTarget], ['report', rg.reportInHidden]] as const) {
            const root = await restWhy(`${type}:${id}`, { cookie: rootCookie });
            expect(root.status).toBe(200);
            const raw = await accessExplorerService.verdict(actor, type, id);
            expect(root.body.verdicts.map((v: any) => ({ action: v.action, sources: v.bases }))).toEqual(raw);
          }
        } finally {
          await dropLinks(rg.grantWrite);
          await pool.query(`DELETE FROM grants WHERE id = $1`, [hidden]);
        }
      });
    });

    // Card b5a1428d leftovers (rows 2087330, 2087356): every edge-evidenced basis the evaluator can
    // return has a paired test. For each kind, X is a Task she reads through her own read Grant (a
    // visible route of another kind) and Y a Task where she holds a visible route OF the kind. A hidden
    // route of the kind is added to each, once for the same action and once for a wider one: every
    // plane answers byte-identically, while the root login session sees the hidden basis. On X the
    // wider action is "no route" before and "a hidden route only" after. Y is the positive control.
    describe('card b5a1428d leftovers: a paired test for every edge-evidenced basis', () => {
      const lo = {
        projIpgX: makeId(), projIpgY: makeId(), taskIpgX: makeId(), taskIpgY: makeId(), grantIpgY: makeId(),
        projIprX: makeId(), projIprY: makeId(), taskIprX: makeId(), taskIprY: makeId(), roleIprY: makeId(),
        projPh: makeId(), phaseX: makeId(), phaseY: makeId(), taskPhX: makeId(), taskPhY: makeId(), rolePhY: makeId(),
        taskProfX: makeId(), taskProfY: makeId(),
        profVis: makeId(), profVisVer: makeId(), profHidRead: makeId(), profHidReadVer: makeId(), profHidWrite: makeId(), profHidWriteVer: makeId(),
        projBtc: makeId(), projBtcOther: makeId(), taskBtc: makeId(), agentBtc: makeId(),
        projGpo: makeId(), taskGpo: makeId(),
      };
      let savedBearer = '';
      const xTasks = [lo.taskIpgX, lo.taskIprX, lo.taskPhX, lo.taskProfX, lo.taskGpo];
      const loProfiles: Array<[string, string, string, string[]]> = [
        [lo.profVis, lo.profVisVer, 'read', [lo.taskProfY]],
        [lo.profHidRead, lo.profHidReadVer, 'read', [lo.taskProfX, lo.taskProfY]],
        [lo.profHidWrite, lo.profHidWriteVer, 'write', [lo.taskProfX, lo.taskProfY]],
      ];

      beforeAll(async () => {
        savedBearer = aliceWhyBearer;
        aliceWhyBearer = await issueApiKeyHeader(ids.alice, ['principals:read', 'tasks:read', 'services:read', 'projects:read', 'phases:read'], 'al');
        await pool.query(
          `INSERT INTO projects (id, name, status, visibility, owner_principal_id)
           VALUES ($1, '${PREFIX}LoIpgX', 'active', 'private', $9), ($2, '${PREFIX}LoIpgY', 'active', 'private', $9),
                  ($3, '${PREFIX}LoIprX', 'active', 'private', $9), ($4, '${PREFIX}LoIprY', 'active', 'private', $9),
                  ($5, '${PREFIX}LoPhase', 'active', 'private', $9), ($6, '${PREFIX}LoBtc', 'active', 'private', $9),
                  ($7, '${PREFIX}LoBtcOther', 'active', 'private', $9), ($8, '${PREFIX}LoGpo', 'active', 'private', $9)`,
          [lo.projIpgX, lo.projIpgY, lo.projIprX, lo.projIprY, lo.projPh, lo.projBtc, lo.projBtcOther, lo.projGpo, ids.rootAdmin],
        );
        // Two Confidential Phases: a Task in one inherits a role held on it.
        await pool.query(
          `INSERT INTO phases (id, project_id, name, position, status, restricted_access)
           VALUES ($1, $3, '${PREFIX}LoPhaseX', 1, 'todo', TRUE), ($2, $3, '${PREFIX}LoPhaseY', 2, 'todo', TRUE)`,
          [lo.phaseX, lo.phaseY, lo.projPh],
        );
        await pool.query(
          `INSERT INTO tasks (id, title, status, visibility, project_id, phase_id, restricted_access)
           VALUES ($1, '${PREFIX}LoIpgX', 'todo', 'private', $10, NULL, FALSE), ($2, '${PREFIX}LoIpgY', 'todo', 'private', $11, NULL, FALSE),
                  ($3, '${PREFIX}LoIprX', 'todo', 'private', $12, NULL, FALSE), ($4, '${PREFIX}LoIprY', 'todo', 'private', $13, NULL, FALSE),
                  ($5, '${PREFIX}LoPhX', 'todo', 'private', $14, $15, FALSE), ($6, '${PREFIX}LoPhY', 'todo', 'private', $14, $16, FALSE),
                  ($7, '${PREFIX}LoProfX', 'todo', 'private', NULL, NULL, FALSE), ($8, '${PREFIX}LoProfY', 'todo', 'private', NULL, NULL, FALSE),
                  ($9, '${PREFIX}LoGpo', 'todo', 'private', $17, NULL, FALSE)`,
          [lo.taskIpgX, lo.taskIpgY, lo.taskIprX, lo.taskIprY, lo.taskPhX, lo.taskPhY, lo.taskProfX, lo.taskProfY, lo.taskGpo,
            lo.projIpgX, lo.projIpgY, lo.projIprX, lo.projIprY, lo.projPh, lo.phaseX, lo.phaseY, lo.projGpo],
        );
        // X: her own read Grant on each X Task (a visible `grant` route of another kind).
        for (const taskId of xTasks) {
          await pool.query(`INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb) VALUES ('principal', $1, 'task', $2, 'read')`, [ids.alice, taskId]);
        }
        // Y: her own visible route of each kind.
        await pool.query(
          `INSERT INTO grants (id, grantee_type, grantee_id, resource_type, resource_id, verb) VALUES ($1, 'principal', $2, 'project', $3, 'read')`,
          [lo.grantIpgY, ids.alice, lo.projIpgY],
        );
        await pool.query(
          `INSERT INTO object_role_grants (id, object_type, object_id, subject_type, subject_id, role, granted_by_principal_id)
           VALUES ($1, 'project', $2, 'account', $5, 'user', $6), ($3, 'phase', $4, 'account', $5, 'user', $6)`,
          [lo.roleIprY, lo.projIprY, lo.rolePhY, lo.phaseY, ids.alice, ids.rootAdmin],
        );
        for (const [profileId, versionId, verb, targets] of loProfiles) {
          await pool.query(`INSERT INTO access_profiles (id, name, created_by_principal_id) VALUES ($1, $2, NULL)`, [profileId, `${PREFIX}Lo_${profileId.slice(0, 8)}`]);
          await pool.query(`INSERT INTO access_profile_versions (id, profile_id, version_number, created_by_principal_id) VALUES ($1, $2, 1, NULL)`, [versionId, profileId]);
          await pool.query(
            `INSERT INTO access_profile_rules (version_id, resource_type, selector_form, selector_ids, verbs) VALUES ($1, 'task', 'exact', $2::uuid[], ARRAY[$3])`,
            [versionId, targets, verb],
          );
          await pool.query(`UPDATE access_profiles SET published_version_id = $1 WHERE id = $2`, [versionId, profileId]);
        }
        await pool.query(`INSERT INTO access_profile_assignments (profile_id, assignee_type, assignee_id) VALUES ($1, 'principal', $2)`, [lo.profVis, ids.alice]);
        // bound-task-context: an Agent of her Connector bound to a private, restricted Task she may not
        // read; she reads the Project through her own exact Project Grant (restricted: nothing inherits).
        await pool.query(
          `INSERT INTO tasks (id, title, status, visibility, project_id, restricted_access) VALUES ($1, '${PREFIX}LoBtcTask', 'todo', 'private', $2, TRUE)`,
          [lo.taskBtc, lo.projBtcOther],
        );
        await pool.query(`INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb) VALUES ('principal', $1, 'project', $2, 'read')`, [ids.alice, lo.projBtc]);
        // She reads Phase X through her own Grant, so a hidden role on it changes no node she is shown.
        await pool.query(`INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb) VALUES ('principal', $1, 'phase', $2, 'read')`, [ids.alice, lo.phaseX]);
        // The Project-owner Task has an Account owner, so a Group owning its Project is group-project-owner alone.
        await pool.query(`UPDATE tasks SET account_owner_principal_id = $2 WHERE id = $1`, [lo.taskGpo, ids.rootAdmin]);
        await pool.query(
          `INSERT INTO principals (id, kind, handle, display_name, status, role, parent_principal_id, bound_task_id, bound_task_role, legacy_identity)
           VALUES ($1, 'agent', '${PREFIX}lo_agent', 'Leftovers Bound Agent', 'active', 'agent', $2, $3, 'implementer', FALSE)`,
          [lo.agentBtc, ids.aliceConnector, lo.taskBtc],
        );
      });

      afterAll(async () => {
        aliceWhyBearer = savedBearer;
        const profileIds = loProfiles.map(([id]) => id);
        await pool.query(`DELETE FROM access_profile_assignments WHERE profile_id = ANY($1::uuid[])`, [profileIds]);
        await pool.query(`UPDATE access_profiles SET published_version_id = NULL WHERE id = ANY($1::uuid[])`, [profileIds]);
        await pool.query(`DELETE FROM access_profile_rules WHERE version_id = ANY($1::uuid[])`, [loProfiles.map(([, v]) => v)]).catch(() => {});
        await pool.query(`DELETE FROM access_profile_versions WHERE profile_id = ANY($1::uuid[])`, [profileIds]).catch(() => {});
        await pool.query(`DELETE FROM access_profiles WHERE id = ANY($1::uuid[])`, [profileIds]).catch(() => {});
        await pool.query(`DELETE FROM principal_credentials WHERE principal_id = $1`, [lo.agentBtc]);
        await pool.query(`DELETE FROM principals WHERE id = $1`, [lo.agentBtc]);
        await pool.query(`DELETE FROM object_role_grants WHERE object_id = ANY($1::uuid[])`, [[lo.projIprX, lo.projIprY, lo.phaseX, lo.phaseY]]);
        await pool.query(`DELETE FROM grants WHERE resource_id = ANY($1::uuid[])`, [[...xTasks, lo.taskBtc, lo.projIpgX, lo.projIpgY, lo.projBtc, lo.phaseX]]);
        await pool.query(`DELETE FROM tasks WHERE id = ANY($1::uuid[])`, [[...xTasks, lo.taskIpgY, lo.taskIprY, lo.taskPhY, lo.taskProfY, lo.taskBtc]]);
        await pool.query(`DELETE FROM phases WHERE id = ANY($1::uuid[])`, [[lo.phaseX, lo.phaseY]]);
        await pool.query(`DELETE FROM projects WHERE id = ANY($1::uuid[])`, [[lo.projIpgX, lo.projIpgY, lo.projIprX, lo.projIprY, lo.projPh, lo.projBtc, lo.projBtcOther, lo.projGpo]]);
      });

      type Hide = (taskId: string, wide: boolean) => Promise<() => Promise<unknown>>;
      // A hidden route through the Group whose authority is concealed from her (she is a plain member).
      const hideGrant = (projectOf: Record<string, string>): Hide => async (taskId, wide) => {
        const id = makeId();
        await pool.query(`INSERT INTO grants (id, grantee_type, grantee_id, resource_type, resource_id, verb) VALUES ($1, 'group', $2, 'project', $3, $4)`, [id, pair.gHidden, projectOf[taskId], wide ? 'write' : 'read']);
        return () => pool.query(`DELETE FROM grants WHERE id = $1`, [id]);
      };
      const hideRole = (objectType: 'project' | 'phase', objectOf: Record<string, string>): Hide => async (taskId, wide) => {
        const id = makeId();
        await pool.query(
          `INSERT INTO object_role_grants (id, object_type, object_id, subject_type, subject_id, role, granted_by_principal_id) VALUES ($1, $2, $3, 'group', $4, $5, $6)`,
          [id, objectType, objectOf[taskId], pair.gHidden, wide ? 'admin' : 'user', ids.rootAdmin],
        );
        return () => pool.query(`DELETE FROM object_role_grants WHERE id = $1`, [id]);
      };
      const hideProfile: Hide = async (_taskId, wide) => {
        const profileId = wide ? lo.profHidWrite : lo.profHidRead;
        await pool.query(`INSERT INTO access_profile_assignments (profile_id, assignee_type, assignee_id) VALUES ($1, 'group', $2)`, [profileId, pair.gHidden]);
        return () => pool.query(`DELETE FROM access_profile_assignments WHERE profile_id = $1 AND assignee_type = 'group'`, [profileId]);
      };

      const kinds: Array<{ basis: string; x: string; y: string; hide: Hide; positiveEdge: () => string }> = [
        {
          basis: 'inherited-project-grant', x: lo.taskIpgX, y: lo.taskIpgY,
          hide: hideGrant({ [lo.taskIpgX]: lo.projIpgX, [lo.taskIpgY]: lo.projIpgY }),
          positiveEdge: () => `holds-grant:grant:${lo.grantIpgY}->task:${lo.taskIpgY}`,
        },
        {
          basis: 'inherited-project-role', x: lo.taskIprX, y: lo.taskIprY,
          hide: hideRole('project', { [lo.taskIprX]: lo.projIprX, [lo.taskIprY]: lo.projIprY }),
          positiveEdge: () => `object-role:account:${ids.alice}->project:${lo.projIprY}:${lo.roleIprY}`,
        },
        {
          basis: 'inherited-phase-role', x: lo.taskPhX, y: lo.taskPhY,
          hide: hideRole('phase', { [lo.taskPhX]: lo.phaseX, [lo.taskPhY]: lo.phaseY }),
          positiveEdge: () => `object-role:account:${ids.alice}->phase:${lo.phaseY}:${lo.rolePhY}`,
        },
        {
          basis: 'profile', x: lo.taskProfX, y: lo.taskProfY,
          hide: hideProfile,
          positiveEdge: () => `profile-assignee:account:${ids.alice}->access-profile:${lo.profVis}`,
        },
      ];

      for (const k of kinds) {
        it(`(${k.basis}) positive control: her visible route is listed with its edge on REST, MCP and the CLI`, async () => {
          const answers = await everySurface(`task:${k.y}`);
          for (const text of Object.values(answers)) {
            const read = JSON.parse(text).verdicts.find((v: any) => v.action === 'read');
            expect(read?.bases).toContain(k.basis);
            expect(read?.nominatedBy.map((e: any) => e.edgeId)).toContain(k.positiveEdge());
          }
        });

        for (const [label, objectOf] of [['beside her other visible route (X)', () => k.x], ['beside her visible route of the same kind (Y)', () => k.y]] as const) {
          it(`(${k.basis}) ${label}: a hidden Group route for the same and a wider action answers byte-identically on REST bearer, MCP and the CLI; root sees it`, async () => {
            const taskId = objectOf();
            const object = `task:${taskId}`;
            for (const wide of [false, true]) {
              const action = wide ? 'write' : 'read';
              const before = await everyBearerSurface(object);
              const beforeAction = await everyBearerSurface(object, action);
              if (taskId === k.x && wide) expect(JSON.parse(beforeAction.bearer).verdicts).toEqual([]);
              const remove = await k.hide(taskId, wide);
              try {
                const root = await restWhy(object, { cookie: rootCookie });
                expect(root.status).toBe(200);
                const rootVerdict = root.body.verdicts.find((v: any) => v.action === action);
                expect(rootVerdict?.bases).toContain(k.basis);
                expect(JSON.stringify(rootVerdict?.nominatedBy)).toContain(`group:${pair.gHidden}`);
                expect(await everyBearerSurface(object)).toEqual(before);
                expect(await everyBearerSurface(object, action)).toEqual(beforeAction);
              } finally {
                await remove();
              }
            }
          });
        }
      }

      // bound-task-context: only a login session may ask about her Agent (a bearer is refused on every
      // plane, identically). Her Agent's bound Task is hidden from her; moving it into a Project she reads
      // is the hidden route, and making the Task readable is the positive control.
      describe('bound-task-context', () => {
        let issued = false;
        beforeAll(async () => {
          // A delegated chain is live only while each delegated link holds a live credential.
          await issueApiKeyHeader(ids.aliceConnector, ['tasks:read', 'projects:read'], 'lc');
          await issueApiKeyHeader(lo.agentBtc, ['tasks:read', 'projects:read'], 'la');
          issued = true;
        });
        afterAll(async () => {
          if (issued) await pool.query(`DELETE FROM principal_credentials WHERE principal_id = ANY($1::uuid[])`, [[ids.aliceConnector, lo.agentBtc]]);
          await pool.query(`UPDATE tasks SET project_id = $2 WHERE id = $1`, [lo.taskBtc, lo.projBtcOther]);
        });

        it('(bound-task-context) no route vs a hidden route only (her Agent\'s bound Task, hidden from her, moved into a Project she reads) answers byte-identically; root sees it', async () => {
          const object = `project:${lo.projBtc}`;
          const before = await everyAnswer(object, lo.agentBtc);
          expect(before.cookie.startsWith('200 ')).toBe(true);
          await pool.query(`UPDATE tasks SET project_id = $2 WHERE id = $1`, [lo.taskBtc, lo.projBtc]);
          try {
            const root = await restWhy(object, { cookie: rootCookie }, undefined, lo.agentBtc);
            expect(root.status).toBe(200);
            expect(root.body.verdicts.find((v: any) => v.action === 'read')?.bases).toContain('bound-task-context');
            const after = await everyAnswer(object, lo.agentBtc);
            expect(after).toEqual(before);
            expect(after.cookie).not.toContain(lo.taskBtc);
          } finally {
            await pool.query(`UPDATE tasks SET project_id = $2 WHERE id = $1`, [lo.taskBtc, lo.projBtcOther]);
          }
        });

        it('(bound-task-context) positive control: with the bound Task readable to her, the basis is listed with its edge', async () => {
          const object = `project:${lo.projBtc}`;
          const grantId = makeId();
          await pool.query(`UPDATE tasks SET project_id = $2 WHERE id = $1`, [lo.taskBtc, lo.projBtc]);
          await pool.query(`INSERT INTO grants (id, grantee_type, grantee_id, resource_type, resource_id, verb) VALUES ($1, 'principal', $2, 'task', $3, 'read')`, [grantId, ids.alice, lo.taskBtc]);
          try {
            const res = await restWhy(object, { cookie: aliceCookie }, 'read', lo.agentBtc);
            expect(res.status).toBe(200);
            expect(res.body.verdicts[0]?.bases).toContain('bound-task-context');
            expect(res.body.verdicts[0]?.nominatedBy.map((e: any) => e.edgeId)).toContain(`inherits:agent:${lo.agentBtc}->task:${lo.taskBtc}`);
          } finally {
            await pool.query(`DELETE FROM grants WHERE id = $1`, [grantId]);
            await pool.query(`UPDATE tasks SET project_id = $2 WHERE id = $1`, [lo.taskBtc, lo.projBtcOther]);
          }
        });
      });

      // account-group-project-owner: the Account-side form for her Connector. A non-root viewer is never
      // shown an Account-side basis for a Connector (docs/api.md), so the pair holds and root alone sees it.
      it('(account-group-project-owner) her Connector: a hidden Group owning the Project answers byte-identically; root sees it', async () => {
        const object = `task:${lo.taskGpo}`;
        const priorOwn = (await pool.query(`SELECT own_expression FROM principals WHERE id = $1`, [ids.aliceConnector])).rows[0].own_expression;
        await pool.query(`UPDATE principals SET own_expression = $2::jsonb WHERE id = $1`, [ids.aliceConnector, JSON.stringify({ scopes: 'parent', objects: 'parent' })]);
        await issueApiKeyHeader(ids.aliceConnector, ['tasks:read'], 'lg');
        try {
          const before = await everyAnswer(object, ids.aliceConnector);
          expect(before.cookie.startsWith('200 ')).toBe(true);
          await pool.query(`UPDATE projects SET owner_principal_id = $2 WHERE id = $1`, [lo.projGpo, pair.gHidden]);
          const root = await restWhy(object, { cookie: rootCookie }, undefined, ids.aliceConnector);
          expect(root.status).toBe(200);
          expect(root.body.verdicts.find((v: any) => v.action === 'read')?.bases).toContain('account-group-project-owner');
          expect(await everyAnswer(object, ids.aliceConnector)).toEqual(before);
        } finally {
          await pool.query(`UPDATE projects SET owner_principal_id = $2 WHERE id = $1`, [lo.projGpo, ids.rootAdmin]);
          await pool.query(`UPDATE principals SET own_expression = $2 WHERE id = $1`, [ids.aliceConnector, priorOwn]);
          await pool.query(`DELETE FROM principal_credentials WHERE principal_id = $1`, [ids.aliceConnector]);
        }
      });
    });
  });

  describe('E1233: seed search by friendly name', () => {
    const search = async (q: string, auth: Record<string, string>, extra = ''): Promise<{ status: number; body: any }> =>
      httpGet(`${baseUrl}/access-map/search?q=${encodeURIComponent(q)}${extra}`, auth);

    it('finds nodes of the non-principal kinds by name for the root login session', async () => {
      const res = await search(PREFIX, { cookie: rootCookie }, '&limit=24');
      expect(res.status).toBe(200);
      const ids24 = (res.body.nodes as Array<{ id: string }>).map((n) => n.id);
      expect(res.body.nodes.length).toBeLessThanOrEqual(24);
      for (const kind of ['group', 'project', 'phase', 'task']) {
        expect(ids24.some((id) => id.startsWith(`${kind}:`))).toBe(true);
      }
      const bySkill = await search(`${PREFIX}SkillAlice`, { cookie: rootCookie });
      expect(bySkill.body.nodes.map((n: { id: string }) => n.id)).toEqual([`skill:${ids.skillOwnedByAlice}`]);
      const byReport = await search(`${PREFIX}ReportPriv`, { cookie: rootCookie }, '&kinds=report');
      expect(byReport.body.nodes.map((n: { id: string }) => n.id)).toEqual([`report:${ids.reportPriv}`]);
      const byArea = await search('tasks', { cookie: rootCookie }, '&kinds=tool-area');
      expect(byArea.body.nodes.map((n: { id: string }) => n.id)).toContain('tool-area:tasks');
    });

    it('never names a node the viewer cannot read', async () => {
      // Root reads the hidden Project; Alice and a principals-only bearer get nothing for it.
      const rootHidden = await search(`${PREFIX}HiddenProj`, { cookie: rootCookie }, '&kinds=project');
      expect(rootHidden.body.nodes.map((n: { id: string }) => n.id)).toEqual([`project:${ids.projPrivateHidden}`]);
      const aliceHidden = await search(`${PREFIX}HiddenProj`, { cookie: aliceCookie }, '&kinds=project');
      expect(aliceHidden.status).toBe(200);
      expect(aliceHidden.body.nodes).toEqual([]);
      const aliceTasks = await search(`${PREFIX}TaskHidden`, { cookie: aliceCookie }, '&kinds=task');
      expect(aliceTasks.body.nodes).toEqual([]);
      const scopeless = await search(PREFIX, { authorization: alicePrincipalsOnlyBearer });
      expect(scopeless.status).toBe(200);
      const objectKinds = ['project', 'phase', 'task', 'report', 'skill', 'blueprint', 'personality', 'service', 'tool'];
      expect((scopeless.body.nodes as Array<{ kind: string }>).filter((n) => objectKinds.includes(n.kind))).toEqual([]);
    });

    it('concealed matches sorting ahead of a visible one never push it out or change truncated (V-49 B1)', async () => {
      // 12 restricted private Tasks Alice cannot read (more than one keyset batch of 8) sort BEFORE
      // the one public Task she can read. A row cap applied before hiding would answer [] here.
      const hiddenIds = Array.from({ length: 12 }, () => makeId());
      const visibleId = makeId();
      try {
        for (const [i, id] of hiddenIds.entries()) {
          await pool.query(
            `INSERT INTO tasks (id, title, status, visibility, project_id, restricted_access) VALUES ($1, $2, 'todo', 'private', $3, TRUE)`,
            [id, `${PREFIX}Needle_A_${String(i).padStart(2, '0')}`, ids.projPublic],
          );
        }
        await pool.query(
          `INSERT INTO tasks (id, title, status, visibility, project_id, restricted_access) VALUES ($1, $2, 'todo', 'public', $3, FALSE)`,
          [visibleId, `${PREFIX}Needle_Z`, ids.projPublic],
        );
        const alice = await search(`${PREFIX}Needle`, { cookie: aliceCookie }, '&kinds=task');
        expect(alice.status).toBe(200);
        expect(alice.body.nodes.map((n: { id: string }) => n.id)).toEqual([`task:${visibleId}`]);
        expect(alice.body.truncated).toBe(false);
        // Root reads all 13: the per-kind cap of 5 leaves matches unexamined, and truncated says so.
        const root = await search(`${PREFIX}Needle`, { cookie: rootCookie }, '&kinds=task');
        expect(root.body.nodes).toHaveLength(5);
        expect(root.body.truncated).toBe(true);
        const rootTight = await search(`${PREFIX}Needle_Z`, { cookie: rootCookie }, '&kinds=task');
        expect(rootTight.body.nodes.map((n: { id: string }) => n.id)).toEqual([`task:${visibleId}`]);
        expect(rootTight.body.truncated).toBe(false);
      } finally {
        await pool.query(`DELETE FROM tasks WHERE id = ANY($1::uuid[])`, [[...hiddenIds, visibleId]]);
      }
    });

    it('paired V-56 check: hidden rows after a full kind or limit=1 never flip truncated', async () => {
      const visIds = Array.from({ length: 6 }, () => makeId());
      const hidIds = Array.from({ length: 2 }, () => makeId());
      const pairPrefix = `${PREFIX}V56_${makeId().slice(0, 6)}_`;
      const limPrefix = `${PREFIX}Lim1_${makeId().slice(0, 6)}_`;
      try {
        for (let i = 0; i < 5; i++) {
          await pool.query(
            `INSERT INTO tasks (id, title, status, visibility, project_id, restricted_access) VALUES ($1, $2, 'todo', 'public', $3, FALSE)`,
            [visIds[i], `${pairPrefix}0_${i}`, ids.projPublic],
          );
        }
        const fiveOnly = await search(pairPrefix, { cookie: aliceCookie }, '&kinds=task');
        expect(fiveOnly.status).toBe(200);
        expect(fiveOnly.body.nodes).toHaveLength(5);
        expect(fiveOnly.body.truncated).toBe(false);

        await pool.query(`UPDATE tasks SET title = $2 WHERE id = $1`, [visIds[0], `${limPrefix}0`]);
        const limBefore = await search(limPrefix, { cookie: aliceCookie }, '&kinds=task&limit=1');
        expect(limBefore.body.nodes).toHaveLength(1);
        expect(limBefore.body.truncated).toBe(false);

        for (let i = 0; i < hidIds.length; i++) {
          await pool.query(
            `INSERT INTO tasks (id, title, status, visibility, project_id, restricted_access) VALUES ($1, $2, 'todo', 'private', $3, TRUE)`,
            [hidIds[i], `${pairPrefix}1_hid_${i}`, ids.projPublic],
          );
        }
        await pool.query(`UPDATE tasks SET title = $2 WHERE id = $1`, [hidIds[0], `${limPrefix}1_hidden`]);
        const limAfter = await search(limPrefix, { cookie: aliceCookie }, '&kinds=task&limit=1');
        expect(limAfter.body).toEqual(limBefore.body);

        await pool.query(`UPDATE tasks SET title = $2 WHERE id = $1`, [visIds[0], `${pairPrefix}0_0`]);
        const fivePlusHidden = await search(pairPrefix, { cookie: aliceCookie }, '&kinds=task');
        expect(fivePlusHidden.body).toEqual(fiveOnly.body);

        await pool.query(
          `INSERT INTO tasks (id, title, status, visibility, project_id, restricted_access) VALUES ($1, $2, 'todo', 'public', $3, FALSE)`,
          [visIds[5], `${pairPrefix}2_visible_6`, ids.projPublic],
        );
        const sixVisible = await search(pairPrefix, { cookie: aliceCookie }, '&kinds=task');
        expect(sixVisible.body.nodes).toHaveLength(5);
        expect(sixVisible.body.truncated).toBe(true);
      } finally {
        await pool.query(`DELETE FROM tasks WHERE id = ANY($1::uuid[])`, [[...visIds, ...hidIds]]);
      }
    });

    it('removes the deadline-sets-truncated shortcut and fails closed with 504 ACCESS_MAP_TIMEOUT on budget expiry', async () => {
      const original = accessMapService.search.bind(accessMapService);
      jest.spyOn(accessMapService, 'search').mockImplementation((ctx, q) => original(ctx, q, { hardBudgetMs: -1 }));
      try {
        const res = await search(PREFIX, { cookie: rootCookie }, '&kinds=task');
        expect(res.status).toBe(504);
        expect(res.body.code).toBe('ACCESS_MAP_TIMEOUT');
      } finally {
        jest.restoreAllMocks();
      }
    });

    it('MCP relayhall_access_map_search and CLI relayhall access search invoke GET /access-map/search with the same admission', async () => {
      const tool = toolByName('relayhall_access_map_search');
      if (!tool) throw new Error('relayhall_access_map_search is not registered');
      const out = await tool.handler(
        { q: `${PREFIX}HiddenProj`, kinds: 'project' },
        { authorization: alicePrincipalsOnlyBearer, toolName: 'relayhall_access_map_search' } as any,
      );
      const payload = JSON.parse(typeof out === 'string' ? out : JSON.stringify(out));
      expect(payload.nodes).toEqual([]);
      expect(payload.truncated).toBe(false);

      const cliBin = path.resolve(__dirname, '../../../cli/relayhall');
      const cliOut = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
        const child = spawn('python3', [cliBin, '--api', baseUrl, 'access', 'search', `${PREFIX}HiddenProj`, '--kinds', 'project', '--json'], {
          env: { ...process.env, RELAYHALL_TOKEN: alicePrincipalsOnlyBearer.replace(/^Bearer /, '') },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (c) => { stdout += c; });
        child.stderr.on('data', (c) => { stderr += c; });
        child.on('error', reject);
        child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
      });
      expect(cliOut.code).toBe(0);
      expect(JSON.parse(cliOut.stdout)).toMatchObject({ nodes: [], truncated: false });
    });

    it('refuses malformed queries and treats LIKE wildcards as text', async () => {
      expect((await search('a', { cookie: rootCookie })).status).toBe(400);
      expect((await search('x'.repeat(101), { cookie: rootCookie })).status).toBe(400);
      expect((await search(PREFIX, { cookie: rootCookie }, '&kinds=account')).body.code).toBe('INVALID_ACCESS_MAP_QUERY');
      expect((await search(PREFIX, { cookie: rootCookie }, '&extra=1')).status).toBe(400);
      const wildcard = await search('%_', { cookie: rootCookie }, '&kinds=project,task,report');
      expect(wildcard.status).toBe(200);
      expect(wildcard.body.nodes).toEqual([]);
    });
  });

  describe('Access Map Redesign (#250-B): branches, directional neighbours, and path hops', () => {
    it('categories emits additive branches[] with multi-relationship labels, semantic classification, and concealment', async () => {
      const rootGroupCats = await httpGet(
        `${baseUrl}/access-map/categories?node=${encodeURIComponent(`group:${ids.g1Stewarded}`)}`,
        { cookie: rootCookie },
      );
      expect(rootGroupCats.status).toBe(200);
      expect(Array.isArray(rootGroupCats.body.categories)).toBe(true);
      expect(Array.isArray(rootGroupCats.body.branches)).toBe(true);

      const branches = rootGroupCats.body.branches as Array<{
        key: string;
        direction: string;
        edgeKind: string;
        targetKind: string;
        label: string;
        description: string;
        count: number;
        truncatedCount: boolean;
        accessSemantic: string;
      }>;
      expect(branches.every((b) => b.count > 0)).toBe(true);
      const memberBranch = branches.find((b) => b.edgeKind === 'member-of' && b.direction === 'in' && b.targetKind === 'account');
      const stewardBranch = branches.find((b) => b.edgeKind === 'steward-of' && b.direction === 'in' && b.targetKind === 'account');
      expect(memberBranch).toMatchObject({
        key: `group:${ids.g1Stewarded}:in:member-of:account`,
        label: 'Members',
        accessSemantic: 'access',
      });
      expect(stewardBranch).toMatchObject({
        key: `group:${ids.g1Stewarded}:in:steward-of:account`,
        label: 'Stewards',
        accessSemantic: 'access',
      });

      // Multi-target `owns` branch on Alice splits owned Projects/Tasks/Skills/Tools cleanly,
      // while bearer scope omission conceals object branches Alice cannot read.
      const aliceCookieCats = await httpGet(
        `${baseUrl}/access-map/categories?node=${encodeURIComponent(`account:${ids.alice}`)}`,
        { cookie: aliceCookie },
      );
      expect(aliceCookieCats.status).toBe(200);
      const aliceCookieBranches = aliceCookieCats.body.branches as typeof branches;
      expect(aliceCookieBranches.some((b) => b.edgeKind === 'owns' && b.direction === 'out' && b.targetKind === 'project')).toBe(true);
      expect(aliceCookieBranches.some((b) => b.edgeKind === 'owns' && b.direction === 'out' && b.targetKind === 'task')).toBe(true);
      expect(aliceCookieBranches.some((b) => b.edgeKind === 'owns' && b.direction === 'out' && b.targetKind === 'skill')).toBe(true);
      expect(aliceCookieBranches.some((b) => b.edgeKind === 'owns' && b.direction === 'out' && b.targetKind === 'tool')).toBe(true);

      const aliceScopedCats = await httpGet(
        `${baseUrl}/access-map/categories?node=${encodeURIComponent(`account:${ids.alice}`)}`,
        { authorization: alicePrincipalsOnlyBearer },
      );
      expect(aliceScopedCats.status).toBe(200);
      const aliceScopedBranches = aliceScopedCats.body.branches as typeof branches;
      expect(aliceScopedBranches.some((b) => b.edgeKind === 'owns')).toBe(false);

      // Context vs access semantics on project:public branches
      const projCats = await httpGet(
        `${baseUrl}/access-map/categories?node=${encodeURIComponent(`project:${ids.projPublic}`)}`,
        { cookie: rootCookie },
      );
      expect(projCats.status).toBe(200);
      const containsBranch = (projCats.body.branches as typeof branches).find(
        (b) => b.edgeKind === 'contains' && b.direction === 'out' && b.targetKind === 'task',
      );
      expect(containsBranch).toMatchObject({ accessSemantic: 'context', label: 'Tasks' });
    });

    it('neighbours filters by direction and targetKind before paging and supports cursor walks', async () => {
      const badDir = await httpGet(
        `${baseUrl}/access-map/neighbours?node=${encodeURIComponent(`account:${ids.alice}`)}&direction=sideways`,
        { cookie: rootCookie },
      );
      expect(badDir.status).toBe(400);
      expect(badDir.body.code).toBe('INVALID_ACCESS_MAP_QUERY');

      const badTarget = await httpGet(
        `${baseUrl}/access-map/neighbours?node=${encodeURIComponent(`account:${ids.alice}`)}&targetKind=bogus`,
        { cookie: rootCookie },
      );
      expect(badTarget.status).toBe(400);
      expect(badTarget.body.code).toBe('INVALID_ACCESS_MAP_QUERY');

      // Directional + targetKind filter on owns (only Task owned by Alice, never Project/Skill/Tool)
      const ownsTask = await httpGet(
        `${baseUrl}/access-map/neighbours?node=${encodeURIComponent(`account:${ids.alice}`)}&edges=owns&direction=out&targetKind=task&limit=10`,
        { cookie: aliceCookie },
      );
      expect(ownsTask.status).toBe(200);
      expect(ownsTask.body.edges.length).toBeGreaterThanOrEqual(1);
      expect(
        (ownsTask.body.edges as Array<{ kind: string; from: string; to: string }>).every(
          (e) => e.kind === 'owns' && e.from === `account:${ids.alice}` && e.to.startsWith('task:'),
        ),
      ).toBe(true);

      // Same-seed direction separation: group members vs group holds-grant vs steward-of
      const groupMembersPage = await httpGet(
        `${baseUrl}/access-map/neighbours?node=${encodeURIComponent(`group:${ids.g1Stewarded}`)}&edges=member-of&direction=in&targetKind=account&limit=10`,
        { cookie: aliceCookie },
      );
      expect(groupMembersPage.status).toBe(200);
      expect(groupMembersPage.body.edges.length).toBeGreaterThanOrEqual(1);
      expect(
        (groupMembersPage.body.edges as Array<{ kind: string; from: string; to: string }>).every(
          (e) => e.kind === 'member-of' && e.to === `group:${ids.g1Stewarded}` && e.from.startsWith('account:'),
        ),
      ).toBe(true);

      // Filtered cursor paging on class:authenticated board-wide tasks (targetKind='task', limit=10)
      const firstPage = await httpGet(
        `${baseUrl}/access-map/neighbours?node=class:authenticated&edges=board-wide&direction=out&targetKind=task&limit=10`,
        { cookie: aliceCookie },
      );
      expect(firstPage.status).toBe(200);
      expect(firstPage.body.edges).toHaveLength(10);
      expect(firstPage.body.nextCursor).toBeTruthy();
      expect(
        (firstPage.body.edges as Array<{ kind: string; from: string; to: string }>).every(
          (e) => e.kind === 'board-wide' && e.from === 'class:authenticated' && e.to.startsWith('task:'),
        ),
      ).toBe(true);

      const secondPage = await httpGet(
        `${baseUrl}/access-map/neighbours?node=class:authenticated&edges=board-wide&direction=out&targetKind=task&limit=10&cursor=${encodeURIComponent(firstPage.body.nextCursor)}`,
        { cookie: aliceCookie },
      );
      expect(secondPage.status).toBe(200);
      expect(secondPage.body.edges.length).toBeGreaterThanOrEqual(1);
      const firstIds = new Set((firstPage.body.edges as Array<{ id: string }>).map((e) => e.id));
      for (const e of secondPage.body.edges as Array<{ id: string; to: string }>) {
        expect(firstIds.has(e.id)).toBe(false);
        expect(e.to.startsWith('task:')).toBe(true);
      }
    });

    it('path populates additive hops[] metadata and preserves empty-path concealment', async () => {
      const accessPath = await httpGet(
        `${baseUrl}/access-map/path?from=${encodeURIComponent(`account:${ids.alice}`)}&to=${encodeURIComponent(`task:${ids.taskDirectG1}`)}&mode=access`,
        { cookie: aliceCookie },
      );
      expect(accessPath.status).toBe(200);
      expect(accessPath.body.paths.length).toBeGreaterThanOrEqual(1);
      const firstPath = accessPath.body.paths[0] as {
        edges: Array<{ id: string; kind: string; from: string; to: string }>;
        hops: Array<{
          edgeId: string;
          fromNodeId: string;
          toNodeId: string;
          edgeKind: string;
          accessSemantic: 'access' | 'context';
          label: string;
          description: string;
        }>;
      };
      expect(firstPath.hops).toHaveLength(firstPath.edges.length);
      firstPath.hops.forEach((hop, idx) => {
        expect(hop.edgeId).toBe(firstPath.edges[idx]!.id);
        expect(hop.edgeKind).toBe(firstPath.edges[idx]!.kind);
        expect(hop.fromNodeId).toBe(firstPath.edges[idx]!.from);
        expect(hop.toNodeId).toBe(firstPath.edges[idx]!.to);
        expect(hop.accessSemantic).toBe('access');
        expect(hop.label.length).toBeGreaterThan(0);
        expect(hop.description.length).toBeGreaterThan(0);
      });

      const contextPath = await httpGet(
        `${baseUrl}/access-map/path?from=${encodeURIComponent(`project:${ids.projPublic}`)}&to=${encodeURIComponent(`task:${ids.taskPublic}`)}&mode=relation`,
        { cookie: aliceCookie },
      );
      expect(contextPath.status).toBe(200);
      const relationHops = (contextPath.body.paths[0]?.hops ?? []) as Array<{ edgeKind: string; accessSemantic: string }>;
      expect(relationHops.some((h) => h.edgeKind === 'contains' && h.accessSemantic === 'context')).toBe(true);

      // No visible connection preserves standard empty response without leaking "bases"
      const hiddenPath = await httpGet(
        `${baseUrl}/access-map/path?from=${encodeURIComponent(`account:${ids.bob}`)}&to=${encodeURIComponent(`task:${ids.taskHiddenToAlice}`)}&mode=relation`,
        { cookie: aliceCookie },
      );
      expect(hiddenPath.status).toBe(404);
    });
  });
});
