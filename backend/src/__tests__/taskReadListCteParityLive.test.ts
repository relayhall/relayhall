/**
 * Live PostgreSQL 16 exact-parity & paired-concealment gate for CTE-backed Task
 * list reads (`AuthorizationService.taskReadListWithCtes`,
 * `AuthorizationRepository.listScope`, and `TaskManagerDB`).
 *
 * Connects to `RELAYHALL_TEST_DB_URL` and refuses to run or skip without it.
 * Excluded from the plain unit run; executed in full-tier CI by
 * `npm run test:list-parity`.
 */

/* eslint-disable @typescript-eslint/no-var-requires */

import crypto from 'crypto';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error(
    'RELAYHALL_TEST_DB_URL is required for taskReadListCteParityLive: it compares SQL CTE reads against the base SQL predicate over real PG16.',
  );
}

const parsed = new URL(TEST_DB_URL);
const TEST_DB_NAME = decodeURIComponent(parsed.pathname.slice(1));
const localDisposable = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)
  && /test|contract|fixture/.test(TEST_DB_NAME);
const ciService = process.env.CI === 'true' && parsed.hostname === 'postgres' && TEST_DB_NAME === 'relayhall_ci';
if (
  !['postgres:', 'postgresql:'].includes(parsed.protocol)
  || ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod'].includes(TEST_DB_NAME)
  || (!localDisposable && !ciService)
) {
  throw new Error(`taskReadListCteParityLive refuses non-disposable database target: ${TEST_DB_NAME}`);
}

Object.assign(process.env, {
  DB_HOST: parsed.hostname,
  DB_PORT: parsed.port || '5432',
  DB_NAME: TEST_DB_NAME,
  DB_USER: decodeURIComponent(parsed.username),
  DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test',
});

const { pool } = require('../db/connection');
const { authorizationRepository } = require('../services/AuthorizationRepository');
const { TaskManagerDB } = require('../services/TaskManagerDB');
const { insertGroupRow } = require('./support/groupRows');

jest.setTimeout(180_000);

const tag = () => crypto.randomBytes(5).toString('hex');
const RUN_TAG = `cte_par_${tag()}`;

interface FixtureActor {
  label: string;
  actor: any;
  minExpected: number;
  maxExpected?: number;
}

describe('Task read list CTE parity (PG16)', () => {
  const db = new TaskManagerDB();
  const fixtureTaskIds: string[] = [];
  const cleanupPrincipals: string[] = [];
  const cleanupGroups: string[] = [];
  const cleanupProjects: string[] = [];
  let actors: FixtureActor[] = [];
  let ownerB = '';
  let hiddenProj = '';

  async function mkHuman(name: string, role = 'user'): Promise<string> {
    const res = await pool.query(
      `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', $2) RETURNING id`,
      [`${RUN_TAG}_${name}_${tag()}`, role],
    );
    const id = String(res.rows[0].id);
    cleanupPrincipals.push(id);
    return id;
  }

  async function mkProject(name: string, visibility: 'private' | 'shared' | 'public', status: 'active' | 'archived', owner: string): Promise<string> {
    const res = await pool.query(
      `INSERT INTO projects (name, status, visibility, owner_principal_id) VALUES ($1, $2, $3, $4) RETURNING id`,
      [`${RUN_TAG} ${name}`, status, visibility, owner],
    );
    const id = String(res.rows[0].id);
    cleanupProjects.push(id);
    return id;
  }

  async function mkPhase(projectId: string, restricted: boolean): Promise<string> {
    const res = await pool.query(
      `INSERT INTO phases (project_id, name, restricted_access) VALUES ($1, $2, $3) RETURNING id`,
      [projectId, `${RUN_TAG} ph ${tag()}`, restricted],
    );
    return String(res.rows[0].id);
  }

  async function mkTask(opts: {
    title: string;
    visibility?: 'private' | 'shared' | 'public';
    status?: string;
    projectId?: string | null;
    phaseId?: string | null;
    restricted?: boolean;
    owner?: string | null;
    intendedAssignee?: string | null;
    accountOwner?: string | null;
    shepherd?: string | null;
    verifier?: string | null;
    creator?: string | null;
    verificationNone?: boolean;
  }): Promise<string> {
    const res = await pool.query(
      `INSERT INTO tasks (
         title, description, status, visibility, project_id, phase_id, restricted_access,
         owner_principal_id, intended_assignee_principal_id, account_owner_principal_id,
         shepherd_principal_id, verifier_principal_id, creator_principal_id, verification_none
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) RETURNING id`,
      [
        `${RUN_TAG} ${opts.title}`,
        'cte parity fixture',
        opts.status ?? 'todo',
        opts.visibility ?? 'private',
        opts.projectId ?? null,
        opts.phaseId ?? null,
        opts.restricted ?? false,
        opts.owner ?? null,
        opts.intendedAssignee ?? null,
        opts.accountOwner ?? null,
        opts.shepherd ?? null,
        opts.verifier ?? null,
        opts.creator ?? null,
        opts.verificationNone ?? false,
      ],
    );
    const id = String(res.rows[0].id);
    fixtureTaskIds.push(id);
    return id;
  }

  beforeAll(async () => {
    const uA = await mkHuman('uA');
    const uB = await mkHuman('uB');
    ownerB = uB;
    const uSteward = await mkHuman('uSteward');
    const uMember = await mkHuman('uMember');
    const uProfile = await mkHuman('uProfile');
    const uObjRole = await mkHuman('uObjRole');
    const uEmpty = await mkHuman('uEmpty');
    const uAdmin = await mkHuman('uAdmin', 'admin');

    const grp = await insertGroupRow(pool, { name: `${RUN_TAG}_grp`, createdByPrincipalId: uSteward });
    cleanupGroups.push(grp);
    await pool.query(`INSERT INTO group_members (group_id, account_principal_id) VALUES ($1, $2), ($1, $3)`, [grp, uSteward, uMember]);
    await pool.query(`INSERT INTO group_stewards (group_id, account_principal_id, role) VALUES ($1, $2, 'owner')`, [grp, uSteward]);

    const pPrivB = await mkProject('privB', 'private', 'active', uB);
    hiddenProj = pPrivB;
    const pSharedB = await mkProject('sharedB', 'shared', 'active', uB);
    const pArchivedSharedB = await mkProject('archSharedB', 'shared', 'archived', uB);
    const pGroupPriv = await mkProject('grpPriv', 'private', 'active', grp);
    const pProfileProj = await mkProject('profProj', 'private', 'active', uB);
    const pGrantProj = await mkProject('projGrantP', 'private', 'active', uB);

    const phSharedOpen = await mkPhase(pSharedB, false);
    const phSharedRestr = await mkPhase(pSharedB, true);
    const phGrpRestr = await mkPhase(pGroupPriv, true);

    // 1. Standalone private vs shared tasks + direct roles for uA
    const tPrivB = await mkTask({ title: 'privB', creator: uB });
    await mkTask({ title: 'pubStandalone', visibility: 'public', creator: uB });
    await mkTask({ title: 'claimedA', projectId: pPrivB, owner: uA, creator: uB });
    await mkTask({ title: 'intendedA', projectId: pPrivB, intendedAssignee: uA, creator: uB });
    await mkTask({ title: 'intendedClaimedB', projectId: pPrivB, intendedAssignee: uA, owner: uB, creator: uB });
    await mkTask({ title: 'shepherdA', projectId: pPrivB, shepherd: uA, creator: uB });
    await mkTask({ title: 'verifierA', projectId: pPrivB, verifier: uA, creator: uB });
    await mkTask({ title: 'directAccA', projectId: pPrivB, accountOwner: uA, creator: uB });

    // 2. Shared / Archived project inheritance & restricted phases/tasks
    await mkTask({ title: 'sharedOpen', projectId: pSharedB, phaseId: phSharedOpen, creator: uB });
    await mkTask({ title: 'sharedTaskRestr', projectId: pSharedB, restricted: true, creator: uB });
    await mkTask({ title: 'sharedPhRestr', projectId: pSharedB, phaseId: phSharedRestr, creator: uB });
    await mkTask({ title: 'archShared', projectId: pArchivedSharedB, creator: uB });

    // 3. Group-owned Project & direct Group accountOwner on Task (steward vs plain member)
    await mkTask({ title: 'grpInh', projectId: pGroupPriv, creator: uB });
    await mkTask({ title: 'grpRestrPh', projectId: pGroupPriv, phaseId: phGrpRestr, creator: uB });
    await mkTask({ title: 'grpDirAccRestr', projectId: pPrivB, accountOwner: grp, restricted: true, creator: uB });

    // 4. Grants (exact task, project, group grant)
    const tExactGrantA = await mkTask({ title: 'exactGrantA', projectId: pPrivB, creator: uB });
    await pool.query(
      `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
       VALUES ('principal', $1, 'task', $2, 'read', $3),
              ('principal', $1, 'project', $4, 'read', $3)`,
      [uA, tExactGrantA, uB, pGrantProj],
    );
    const tProjGrantA = await mkTask({ title: 'projGrantTarget', projectId: pPrivB, creator: uB });
    await mkTask({ title: 'inGrantProj', projectId: pGrantProj, creator: uB });

    // 5. Access profile (exact + all-in-project + all-except) for uProfile
    const tProfExact = await mkTask({ title: 'profExact', projectId: pPrivB, creator: uB });
    await mkTask({ title: 'profProj', projectId: pProfileProj, creator: uB });
    const profRes = await pool.query(
      `INSERT INTO access_profiles (name, created_by_principal_id) VALUES ($1, $2) RETURNING id`,
      [`${RUN_TAG}_prof`, uB],
    );
    const profId = String(profRes.rows[0].id);
    const verRes = await pool.query(
      `INSERT INTO access_profile_versions (profile_id, version_number, created_by_principal_id) VALUES ($1, 1, $2) RETURNING id`,
      [profId, uB],
    );
    const verId = String(verRes.rows[0].id);
    await pool.query(`UPDATE access_profiles SET published_version_id = $1 WHERE id = $2`, [verId, profId]);
    await pool.query(
      `INSERT INTO access_profile_rules (version_id, resource_type, selector_form, selector_ids, verbs)
       VALUES ($1, 'task', 'exact', ARRAY[$2]::uuid[], ARRAY['read']::text[]),
              ($1, 'task', 'all-in-project', ARRAY[$3]::uuid[], ARRAY['read']::text[])`,
      [verId, tProfExact, pProfileProj],
    );
    await pool.query(
      `INSERT INTO access_profile_assignments (profile_id, assignee_type, assignee_id, assigned_by_principal_id)
       VALUES ($1, 'principal', $2, $3)`,
      [profId, uProfile, uB],
    );

    // 6. Object-role sharing (task + restricted phase + group) for uObjRole & grp
    const tObjDirect = await mkTask({ title: 'objDirect', projectId: pPrivB, creator: uB });
    const tObjViaGrp = await mkTask({ title: 'objViaGrp', projectId: pPrivB, creator: uB });
    await pool.query(
      `INSERT INTO object_role_grants (object_type, object_id, subject_type, subject_id, role, granted_by_principal_id)
       VALUES ('task', $1, 'account', $2, 'user', $3),
              ('phase', $4, 'account', $2, 'user', $3),
              ('task', $5, 'group', $6, 'user', $3)`,
      [tObjDirect, uObjRole, uB, phSharedRestr, tObjViaGrp, grp],
    );

    // 7. Connector + bound Agent (with role_link vehicle grant on boundTask)
    const connRes = await pool.query(
      `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, own_expression)
       VALUES ('service', $1, $1, 'active', 'user', $2, $3::jsonb) RETURNING id`,
      [
        `${RUN_TAG}_conn`,
        uA,
        JSON.stringify({ scopes: 'parent', objects: [{ resourceType: 'task', selectorForm: 'exact', selectorIds: [tExactGrantA, tProjGrantA], verbs: ['read'] }] }),
      ],
    );
    const connId = String(connRes.rows[0].id);
    cleanupPrincipals.push(connId);

    const boundTask = await mkTask({ title: 'boundTarget', projectId: pPrivB, shepherd: connId, creator: uB });
    const agentRes = await pool.query(
      `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, bound_task_id, own_expression)
       VALUES ('agent', $1, $1, 'active', 'user', $2, $3, $4::jsonb) RETURNING id`,
      [`${RUN_TAG}_agent`, connId, boundTask, JSON.stringify({ scopes: 'parent', objects: [] })],
    );
    const agentId = String(agentRes.rows[0].id);
    cleanupPrincipals.push(agentId);

    const roleGrantRes = await pool.query(
      `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
       VALUES ('principal', $1, 'task', $2, 'read', $3) RETURNING id`,
      [agentId, tPrivB, uB],
    );
    await pool.query(
      `INSERT INTO access_vehicle_links (
         task_id, assignee_principal_id, landed_on_principal_id, vehicle_kind,
         target_kind, target_id, created_by_vehicle, created_by_principal_id, role
       ) VALUES ($1, $2, $2, 'role', 'grant', $3, TRUE, $4, 'shepherd')`,
      [boundTask, agentId, String(roleGrantRes.rows[0].id), uB],
    );

    const baseActor = (id: string, role = 'user') => ({
      principalId: id,
      handle: `h_${id.slice(0, 8)}`,
      role,
      scopes: null,
      authenticated: true,
    });

    actors = [
      { label: 'uA', actor: baseActor(uA), minExpected: 8 },
      { label: 'uB (owner)', actor: baseActor(uB), minExpected: 10 },
      { label: 'uSteward', actor: baseActor(uSteward), minExpected: 4 },
      { label: 'uMember', actor: baseActor(uMember), minExpected: 3 },
      { label: 'uProfile', actor: baseActor(uProfile), minExpected: 3 },
      { label: 'uObjRole', actor: baseActor(uObjRole), minExpected: 3 },
      { label: 'uEmpty', actor: baseActor(uEmpty), minExpected: 1 },
      { label: 'uAdmin', actor: baseActor(uAdmin, 'admin'), minExpected: fixtureTaskIds.length },
      { label: 'unauth', actor: { principalId: null, handle: 'anon', role: 'user', scopes: null, authenticated: false }, minExpected: 0, maxExpected: 0 },
      {
        label: 'connector exact',
        actor: {
          principalId: connId,
          handle: 'conn',
          role: 'agent',
          scopes: null,
          authenticated: true,
          delegation: {
            links: [
              {
                principalId: connId,
                parentPrincipalId: uA,
                role: 'service',
                kind: 'service',
                boundTaskId: null,
                legacyIdentity: false,
                ownExpression: {
                  scopes: 'parent',
                  objects: [{ resourceType: 'task', selectorForm: 'exact', selectorIds: [tExactGrantA, tProjGrantA], verbs: ['read'] }],
                },
              },
              {
                principalId: uA,
                parentPrincipalId: null,
                role: 'user',
                kind: 'human',
                boundTaskId: null,
                legacyIdentity: false,
                ownExpression: { scopes: 'parent', objects: 'parent' },
              },
            ],
          },
        },
        minExpected: 1,
      },
      {
        label: 'bound shepherd-agent empty own + role_link',
        actor: {
          principalId: agentId,
          handle: 'agent',
          role: 'agent',
          scopes: null,
          authenticated: true,
          delegation: {
            links: [
              {
                principalId: agentId,
                parentPrincipalId: connId,
                role: 'agent',
                kind: 'agent',
                boundTaskId: boundTask,
                boundTaskRole: 'shepherd',
                legacyIdentity: false,
                ownExpression: { scopes: 'parent', objects: [] },
              },
              {
                principalId: connId,
                parentPrincipalId: uA,
                role: 'service',
                kind: 'service',
                boundTaskId: null,
                legacyIdentity: false,
                ownExpression: { scopes: 'parent', objects: 'parent' },
              },
              {
                principalId: uA,
                parentPrincipalId: null,
                role: 'user',
                kind: 'human',
                boundTaskId: null,
                legacyIdentity: false,
                ownExpression: { scopes: 'parent', objects: 'parent' },
              },
            ],
          },
        },
        minExpected: 2,
      },
      {
        label: 'syntheticOboLink bounded project',
        actor: {
          principalId: connId,
          handle: 'obo-conn',
          role: 'agent',
          scopes: null,
          authenticated: true,
          delegation: {
            links: [
              {
                principalId: connId,
                parentPrincipalId: uA,
                role: 'service',
                kind: 'service',
                boundTaskId: null,
                legacyIdentity: false,
                syntheticOboLink: true,
                venueProjectFilterIds: [pGrantProj],
                ownExpression: { scopes: 'parent', objects: 'parent' },
              },
              {
                principalId: uA,
                parentPrincipalId: null,
                role: 'user',
                kind: 'human',
                boundTaskId: null,
                legacyIdentity: false,
                ownExpression: { scopes: 'parent', objects: 'parent' },
              },
            ],
          },
        },
        minExpected: 1,
        maxExpected: 1,
      },
    ];
  });

  afterAll(async () => {
    if (fixtureTaskIds.length > 0) {
      await pool.query('DELETE FROM access_vehicle_links WHERE task_id = ANY($1::uuid[])', [fixtureTaskIds]);
      await pool.query('DELETE FROM grants WHERE grantee_id IN (SELECT id FROM principals WHERE bound_task_id = ANY($1::uuid[])) OR granted_by_principal_id = ANY($2::uuid[])', [fixtureTaskIds, cleanupPrincipals]);
      await pool.query('DELETE FROM principals WHERE bound_task_id = ANY($1::uuid[])', [fixtureTaskIds]);
      await pool.query('DELETE FROM tasks WHERE id = ANY($1::uuid[])', [fixtureTaskIds]);
    }
    if (cleanupProjects.length > 0) {
      await pool.query('DELETE FROM projects WHERE id = ANY($1::uuid[])', [cleanupProjects]);
    }
    if (cleanupGroups.length > 0) {
      await pool.query('DELETE FROM object_role_grants WHERE subject_id = ANY($1::uuid[])', [cleanupGroups]);
      await pool.query('DELETE FROM group_stewards WHERE group_id = ANY($1::uuid[])', [cleanupGroups]);
      await pool.query('DELETE FROM group_members WHERE group_id = ANY($1::uuid[])', [cleanupGroups]);
    }
    if (cleanupPrincipals.length > 0) {
      await pool.query('DELETE FROM object_role_grants WHERE subject_id = ANY($1::uuid[])', [cleanupPrincipals]);
      await pool.query('DELETE FROM access_profile_assignments WHERE assignee_id = ANY($1::uuid[])', [cleanupPrincipals]);
      await pool.query('DELETE FROM grants WHERE grantee_id = ANY($1::uuid[]) OR granted_by_principal_id = ANY($1::uuid[])', [cleanupPrincipals]);
    }
    await pool.end();
  });

  it('matches the legacy sqlCondition ID set 100% across every actor, projection, search filter, and board column', async () => {
    for (const entry of actors) {
      const scope = authorizationRepository.listScope(entry.actor, 'task', 'read');
      const legacy = scope.render(2);
      const legacyRows = (await pool.query(
        `SELECT t.id FROM ${scope.from} WHERE t.id = ANY($1::uuid[]) AND (${legacy.sql}) ORDER BY t.id`,
        [fixtureTaskIds, ...legacy.params],
      )).rows.map((r: any) => String(r.id));

      const cte = scope.renderWithCtes!(2);
      const ctePrefix = cte.ctes.length > 0 ? `WITH ${cte.ctes.join(',\n')}\n` : '';
      const cteRows = (await pool.query(
        `${ctePrefix}SELECT t.id FROM ${cte.from} WHERE t.id = ANY($1::uuid[]) AND (${cte.sql}) ORDER BY t.id`,
        [fixtureTaskIds, ...cte.params],
      )).rows.map((r: any) => String(r.id));

      expect({ actor: entry.label, ids: cteRows }).toEqual({ actor: entry.label, ids: legacyRows });
      expect(cteRows.length).toBeGreaterThanOrEqual(entry.minExpected);
      if (entry.maxExpected !== undefined) {
        expect(cteRows.length).toBeLessThanOrEqual(entry.maxExpected);
      }

      const noQTasks = await db.queryReadableTasks({ limit: 200, includeArchived: true }, scope);
      const noQIds = noQTasks.filter((t: any) => fixtureTaskIds.includes(t.id)).map((t: any) => t.id).sort();
      expect({ actor: `${entry.label} list`, ids: noQIds }).toEqual({ actor: `${entry.label} list`, ids: legacyRows });

      const qTasks = await db.queryReadableTasks({ q: RUN_TAG, limit: 100, includeArchived: true }, scope);
      const qIds = qTasks.filter((t: any) => fixtureTaskIds.includes(t.id)).map((t: any) => t.id).sort();
      expect({ actor: `${entry.label} q`, ids: qIds }).toEqual({ actor: `${entry.label} q`, ids: legacyRows });
    }
  });

  it('paired concealment: adding k hidden matching tasks keeps visible pages, board totals, and dashboard summary identical', async () => {
    const emptyActor = actors.find((a) => a.label === 'uEmpty')!.actor;
    const scope = authorizationRepository.listScope(emptyActor, 'task', 'read');
    const searchTerm = `${RUN_TAG} grpInh`;
    const uSteward = actors.find((a) => a.label === 'uSteward')!.actor;
    const stewardScope = authorizationRepository.listScope(uSteward, 'task', 'read');

    const beforeList = await db.queryReadableTasks({ q: RUN_TAG, limit: 5 }, stewardScope);
    const beforeBoard = await db.queryBoardColumns(['todo'], { q: RUN_TAG }, 5, {}, stewardScope);
    const beforeDash = await db.getDashboardSummary(stewardScope);
    expect(beforeList.length).toBeGreaterThan(0);

    const hiddenIds: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      const id = await mkTask({ title: `hidden_conceal_${i} ${searchTerm}`, projectId: hiddenProj, creator: ownerB });
      hiddenIds.push(id);
    }

    try {
      const afterList = await db.queryReadableTasks({ q: RUN_TAG, limit: 5 }, stewardScope);
      const afterBoard = await db.queryBoardColumns(['todo'], { q: RUN_TAG }, 5, {}, stewardScope);
      const afterDash = await db.getDashboardSummary(stewardScope);

      expect(afterList.map((r: any) => r.id)).toEqual(beforeList.map((r: any) => r.id));
      expect(afterBoard.columns.todo.total).toBe(beforeBoard.columns.todo.total);
      expect(afterDash).toEqual(beforeDash);

      const emptyAfter = await db.queryReadableTasks({ q: 'hidden_conceal', limit: 20 }, scope);
      expect(emptyAfter).toEqual([]);
    } finally {
      if (hiddenIds.length > 0) {
        await pool.query('DELETE FROM tasks WHERE id = ANY($1::uuid[])', [hiddenIds]);
        for (const id of hiddenIds) {
          const idx = fixtureTaskIds.indexOf(id);
          if (idx >= 0) fixtureTaskIds.splice(idx, 1);
        }
      }
    }
  });

  it('a45ca1dc: enforces Connector selectability parity across plain shepherd=P / verifier=P, Agent arms, and role-grant vehicles when enabled', async () => {
    const prevSetting = (await pool.query(
      `SELECT connector_selectability_enforced FROM connector_selectability_settings WHERE id = TRUE`,
    )).rows[0]?.connector_selectability_enforced ?? false;

    const createdTasks: string[] = [];
    const createdPrincipals: string[] = [];
    const createdServices: string[] = [];
    const createdWarrants: string[] = [];
    const createdProfiles: string[] = [];
    const createdGrants: string[] = [];

    const mkServiceConn = async (ownerId: string, label: string, selectability: 'shared' | 'personal') => {
      const handle = `${RUN_TAG}_sel_${label}_${tag()}`;
      const pRes = await pool.query(
        `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, own_expression)
         VALUES ('service', $1, $1, 'active', 'user', $2, '{"scopes":"parent","objects":"parent"}'::jsonb)
         RETURNING id::text AS id`,
        [handle, ownerId],
      );
      const principalId = String(pRes.rows[0].id);
      createdPrincipals.push(principalId);
      const slug = handle.toLowerCase().replace(/[^a-z0-9-]+/g, '-');
      const sRes = await pool.query(
        `INSERT INTO services (slug, name, kind, status, selectability, principal_id)
         VALUES ($1, $2, 'connector', 'published', $3, $4::uuid)
         RETURNING id::text AS id`,
        [slug, handle, selectability, principalId],
      );
      const serviceId = String(sRes.rows[0].id);
      createdServices.push(serviceId);
      return { principalId, serviceId };
    };

    const mkWarrant = async (holderId: string, scopes: string[]) => {
      const name = `${RUN_TAG}_war_${tag()}`;
      const prof = await pool.query(`INSERT INTO access_profiles (name) VALUES ($1) RETURNING id::text AS id`, [name]);
      const profId = String(prof.rows[0].id);
      createdProfiles.push(profId);
      const ver = await pool.query(
        `INSERT INTO access_profile_versions (profile_id, version_number) VALUES ($1::uuid, 1) RETURNING id::text AS id`,
        [profId],
      );
      const wRes = await pool.query(
        `INSERT INTO warrants (name, holder_principal_id, ceiling_profile_version_id, created_by_principal_id, ceiling_scopes)
         VALUES ($1, $2::uuid, $3::uuid, $2::uuid, $4::jsonb)
         RETURNING id::text AS id`,
        [name, holderId, String(ver.rows[0].id), JSON.stringify(scopes)],
      );
      const warrantId = String(wRes.rows[0].id);
      createdWarrants.push(warrantId);
      return warrantId;
    };

    const mkSelTask = async (opts: { title: string; shepherd?: string | null; verifier?: string | null; verificationNone?: boolean }) => {
      const id = String((await pool.query(
        `INSERT INTO tasks (
           title, description, status, visibility, project_id,
           shepherd_principal_id, verifier_principal_id, creator_principal_id, account_owner_principal_id,
           verification_none, started_at
         ) VALUES ($1, 'a45ca1dc parity', 'review', 'private', $2::uuid, $3, $4, $5::uuid, $5::uuid, $6, NOW())
         RETURNING id::text AS id`,
        [`${RUN_TAG}_${opts.title}`, hiddenProj, opts.shepherd ?? null, opts.verifier ?? null, ownerB, opts.verificationNone ?? false],
      )).rows[0].id);
      createdTasks.push(id);
      return id;
    };

    try {
      const alice = await mkHuman('sel_alice');
      createdPrincipals.push(alice);
      const connShep = await mkServiceConn(alice, 'shep', 'shared');
      const connVer = await mkServiceConn(alice, 'ver', 'shared');
      const warrantS = await mkWarrant(connShep.principalId, ['tasks:read', 'tasks:shepherd']);
      const warrantV = await mkWarrant(connVer.principalId, ['tasks:read', 'tasks:verify']);

      const tShep = await mkSelTask({ title: 'sel_shep', shepherd: connShep.principalId });
      const tVer = await mkSelTask({ title: 'sel_ver', verifier: connVer.principalId, verificationNone: false });
      const tLinked = await mkSelTask({ title: 'sel_linked' });

      await pool.query(
        `INSERT INTO task_role_namings (target_type, target_id, role, service_id, named_by_principal_id, basis)
         VALUES ('task', $1::uuid, 'shepherd', $2::uuid, $3::uuid, 'shared'),
                ('task', $4::uuid, 'verifier', $5::uuid, $3::uuid, 'shared')`,
        [tShep, connShep.serviceId, alice, tVer, connVer.serviceId],
      );

      const mkAgent = async (parentId: string, boundTaskId: string, boundTaskRole: 'shepherd' | 'verifier', warrantId: string) => {
        const res = await pool.query(
          `INSERT INTO principals (
             kind, handle, display_name, status, role, parent_principal_id,
             bound_task_id, bound_task_role, minted_under_warrant_id, own_expression
           ) VALUES ('agent', $1, $1, 'active', 'user', $2::uuid, $3::uuid, $4, $5::uuid, '{"scopes":"parent","objects":[]}'::jsonb)
           RETURNING id::text AS id`,
          [`${RUN_TAG}_ag_${boundTaskRole}_${tag()}`, parentId, boundTaskId, boundTaskRole, warrantId],
        );
        const id = String(res.rows[0].id);
        createdPrincipals.push(id);
        return id;
      };

      const agShep = await mkAgent(connShep.principalId, tShep, 'shepherd', warrantS);
      const agVer = await mkAgent(connVer.principalId, tVer, 'verifier', warrantV);

      // Role-linked vehicle grants from tShep (shepherd) and tVer (verifier) to tLinked.
      for (const [taskId, agentId, role] of [[tShep, agShep, 'shepherd'], [tVer, agVer, 'verifier']] as const) {
        const gRes = await pool.query(
          `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
           VALUES ('principal', $1::uuid, 'task', $2::uuid, 'read', $3::uuid)
           RETURNING id::text AS id`,
          [agentId, tLinked, ownerB],
        );
        const grantId = String(gRes.rows[0].id);
        createdGrants.push(grantId);
        await pool.query(
          `INSERT INTO access_vehicle_links (
             task_id, assignee_principal_id, landed_on_principal_id, vehicle_kind,
             target_kind, target_id, created_by_vehicle, created_by_principal_id, role
           ) VALUES ($1::uuid, $2::uuid, $2::uuid, 'role', 'grant', $3::uuid, TRUE, $4::uuid, $5)`,
          [taskId, agentId, grantId, ownerB, role],
        );
      }

      const connActor = (connId: string) => ({
        principalId: connId,
        handle: `conn_${connId.slice(0, 6)}`,
        role: 'agent',
        scopes: null,
        authenticated: true,
        delegation: {
          links: [
            { principalId: connId, parentPrincipalId: alice, role: 'service', kind: 'service', boundTaskId: null, legacyIdentity: false, ownExpression: { scopes: 'parent', objects: 'parent' } },
            { principalId: alice, parentPrincipalId: null, role: 'user', kind: 'human', boundTaskId: null, legacyIdentity: false, ownExpression: { scopes: 'parent', objects: 'parent' } },
          ],
        },
      });

      const agentActor = (agentId: string, connId: string, boundTaskId: string | null, boundTaskRole: 'shepherd' | 'verifier') => ({
        principalId: agentId,
        handle: `ag_${agentId.slice(0, 6)}`,
        role: 'agent',
        scopes: null,
        authenticated: true,
        delegation: {
          links: [
            { principalId: agentId, parentPrincipalId: connId, role: 'agent', kind: 'agent', boundTaskId, boundTaskRole, legacyIdentity: false, ownExpression: { scopes: 'parent', objects: [] } },
            { principalId: connId, parentPrincipalId: alice, role: 'service', kind: 'service', boundTaskId: null, legacyIdentity: false, ownExpression: { scopes: 'parent', objects: 'parent' } },
            { principalId: alice, parentPrincipalId: null, role: 'user', kind: 'human', boundTaskId: null, legacyIdentity: false, ownExpression: { scopes: 'parent', objects: 'parent' } },
          ],
        },
      });

      const checkParity = async (label: string, actor: any, probeIds: string[], expected: string[]) => {
        const scope = authorizationRepository.listScope(actor, 'task', 'read');
        const point = [...await authorizationRepository.authorizedIds(actor, 'task', probeIds, 'read', pool)].map(String).sort();
        const legacy = scope.render(2);
        const legacyRows = (await pool.query(
          `SELECT t.id::text AS id FROM ${scope.from} WHERE t.id = ANY($1::uuid[]) AND (${legacy.sql}) ORDER BY t.id`,
          [probeIds, ...legacy.params],
        )).rows.map((r: any) => String(r.id));
        const cte = scope.renderWithCtes!(2);
        const ctePrefix = cte.ctes.length > 0 ? `WITH ${cte.ctes.join(',\n')}\n` : '';
        const cteRows = (await pool.query(
          `${ctePrefix}SELECT t.id::text AS id FROM ${cte.from} WHERE t.id = ANY($1::uuid[]) AND (${cte.sql}) ORDER BY t.id`,
          [probeIds, ...cte.params],
        )).rows.map((r: any) => String(r.id));
        const listTasks = await db.queryReadableTasks({ limit: 200, includeArchived: true }, scope);
        const listIds = listTasks.filter((t: any) => probeIds.includes(t.id)).map((t: any) => String(t.id)).sort();

        expect({ label, kind: 'point', ids: point }).toEqual({ label, kind: 'point', ids: expected });
        expect({ label, kind: 'legacy', ids: legacyRows }).toEqual({ label, kind: 'legacy', ids: expected });
        expect({ label, kind: 'cte', ids: cteRows }).toEqual({ label, kind: 'cte', ids: expected });
        expect({ label, kind: 'dbList', ids: listIds }).toEqual({ label, kind: 'dbList', ids: expected });
      };

      const probeIds = [tShep, tVer, tLinked].sort();

      await pool.query(
        `UPDATE connector_selectability_settings SET connector_selectability_enforced = TRUE, updated_at = NOW() WHERE id = TRUE`,
      );

      // 1. Both Connectors shared -> all arms admit their respective tasks.
      await checkParity('shep-conn valid', connActor(connShep.principalId), probeIds, [tShep]);
      await checkParity('ver-conn valid', connActor(connVer.principalId), probeIds, [tVer]);
      await checkParity('shep-agent valid (with role_link)', agentActor(agShep, connShep.principalId, tShep, 'shepherd'), probeIds, [tShep, tLinked].sort());
      await checkParity('ver-agent valid (with role_link)', agentActor(agVer, connVer.principalId, tVer, 'verifier'), probeIds, [tVer, tLinked].sort());
      // Isolate shepherd-agent / verifier-agent arms directly without bound-task-context masking boundTaskId:
      await checkParity('shep-agent arm direct valid', agentActor(agShep, connShep.principalId, null, 'shepherd'), probeIds, [tShep]);
      await checkParity('ver-agent arm direct valid', agentActor(agVer, connVer.principalId, null, 'verifier'), probeIds, [tVer]);

      // 2. Downgrade connShep to personal -> connShep loses tShep; agShep loses shepherd-agent arm & role_link tLinked;
      //    connVer & agVer stay admitted.
      await pool.query(`UPDATE services SET selectability = 'personal' WHERE id = $1::uuid`, [connShep.serviceId]);
      await checkParity('shep-conn downgraded', connActor(connShep.principalId), probeIds, []);
      await checkParity('shep-agent downgraded (role_link dropped, bound-task-context only)', agentActor(agShep, connShep.principalId, tShep, 'shepherd'), probeIds, [tShep]);
      await checkParity('shep-agent arm direct downgraded', agentActor(agShep, connShep.principalId, null, 'shepherd'), probeIds, []);
      await checkParity('ver-conn unaffected', connActor(connVer.principalId), probeIds, [tVer]);
      await checkParity('ver-agent arm direct unaffected', agentActor(agVer, connVer.principalId, null, 'verifier'), probeIds, [tVer]);

      // 3. Downgrade connVer to personal -> connVer loses tVer; agVer loses verifier-agent arm & role_link tLinked.
      await pool.query(`UPDATE services SET selectability = 'personal' WHERE id = $1::uuid`, [connVer.serviceId]);
      await checkParity('ver-conn downgraded', connActor(connVer.principalId), probeIds, []);
      await checkParity('ver-agent downgraded (role_link dropped, bound-task-context only)', agentActor(agVer, connVer.principalId, tVer, 'verifier'), probeIds, [tVer]);
      await checkParity('ver-agent arm direct downgraded', agentActor(agVer, connVer.principalId, null, 'verifier'), probeIds, []);

      // 4. Enforcement OFF -> all arms admit again.
      await pool.query(
        `UPDATE connector_selectability_settings SET connector_selectability_enforced = FALSE, updated_at = NOW() WHERE id = TRUE`,
      );
      await checkParity('shep-conn enforcement off', connActor(connShep.principalId), probeIds, [tShep]);
      await checkParity('ver-conn enforcement off', connActor(connVer.principalId), probeIds, [tVer]);
      await checkParity('shep-agent arm direct enforcement off', agentActor(agShep, connShep.principalId, null, 'shepherd'), probeIds, [tShep]);
      await checkParity('ver-agent arm direct enforcement off', agentActor(agVer, connVer.principalId, null, 'verifier'), probeIds, [tVer]);
    } finally {
      await pool.query(
        `UPDATE connector_selectability_settings SET connector_selectability_enforced = $1, updated_at = NOW() WHERE id = TRUE`,
        [prevSetting],
      ).catch(() => undefined);
      if (createdTasks.length > 0) {
        await pool.query(`DELETE FROM access_vehicle_links WHERE task_id = ANY($1::uuid[])`, [createdTasks]).catch(() => undefined);
        await pool.query(`DELETE FROM task_role_namings WHERE target_type = 'task' AND target_id = ANY($1::uuid[])`, [createdTasks]).catch(() => undefined);
      }
      if (createdGrants.length > 0) {
        await pool.query(`DELETE FROM grants WHERE id = ANY($1::uuid[])`, [createdGrants]).catch(() => undefined);
      }
      if (createdPrincipals.length > 0) {
        await pool.query(`DELETE FROM principals WHERE bound_task_id = ANY($1::uuid[])`, [createdTasks]).catch(() => undefined);
      }
      if (createdTasks.length > 0) {
        await pool.query(`DELETE FROM tasks WHERE id = ANY($1::uuid[])`, [createdTasks]).catch(() => undefined);
      }
      if (createdWarrants.length > 0) {
        await pool.query(`DELETE FROM warrants WHERE id = ANY($1::uuid[])`, [createdWarrants]).catch(() => undefined);
      }
      if (createdProfiles.length > 0) {
        await pool.query(`DELETE FROM access_profiles WHERE id = ANY($1::uuid[])`, [createdProfiles]).catch(() => undefined);
      }
      if (createdServices.length > 0) {
        await pool.query(`DELETE FROM services WHERE id = ANY($1::uuid[])`, [createdServices]).catch(() => undefined);
      }
      if (createdPrincipals.length > 0) {
        await pool.query(`DELETE FROM principals WHERE id = ANY($1::uuid[])`, [createdPrincipals]).catch(() => undefined);
      }
    }
  });
});
