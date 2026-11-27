/**
 * The Task authorization predicate's PLANNER COST, against a real PostgreSQL
 * seeded at a production-like board size (card 9b761f09).
 *
 * Why this exists: the verification-mode slice (E462 S4b) added the
 * `verifier-agent` arm and the chain guard G(Task) to the Task predicate as
 * correlated recursive subqueries, and the point decision filtered its
 * candidate ids as `id::text = ANY(text[])`, which no index serves. So the
 * planner costed the whole predicate once per Task row of the board, the
 * estimate crossed PostgreSQL's default `jit_above_cost`, and every point
 * check of an Agent spent seconds compiling JIT code for a millisecond of
 * execution, growing with the board. A database that sets `jit = off` hides
 * it; the product must not depend on that setting.
 *
 * What it pins, with JIT ON at the server's default thresholds:
 *   - every point decision (`authorizedIds`, `selectorCoveredIds`,
 *     `authorizedIdsByAction`) on a Task, for a verifier Agent, an
 *     implementer Agent, a connector and an Account, for `read` and `verify`,
 *     plans under `jit_above_cost` and executes without JIT;
 *   - the estimate does not grow with the Tasks: doubling them leaves every
 *     point estimate flat; doubling the principals (the chain guard's walk is
 *     costed against that table) grows it at most linearly and keeps it under
 *     the threshold;
 *   - a board list pays the `verifier-agent` arm once, not once per Task;
 *   - the decisions are the expected ones (the verifier Agent reads and
 *     verifies its bound Task and no other), so a cheap plan cannot come from
 *     a predicate that stopped admitting anything.
 *
 * The board is seeded inside ONE transaction that is rolled back, so the
 * suite leaves no rows behind and can share a database with other suites.
 * Every test name starts `PC `. Never runs without a disposable DB URL.
 */
import crypto from 'crypto';
import fs from 'fs';

const databaseUrl = process.env.RELAYHALL_TEST_DB_URL;
if (!databaseUrl) throw new Error('RELAYHALL_TEST_DB_URL required; this planner-cost gate never skips');
const parsed = new URL(databaseUrl);
const database = decodeURIComponent(parsed.pathname.slice(1));
const local = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname) && /test|contract|fixture/.test(database);
const ci = process.env.CI === 'true' && parsed.hostname === 'postgres' && database === 'relayhall_ci';
if (!['postgres:', 'postgresql:'].includes(parsed.protocol)
  || ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod'].includes(database) || (!local && !ci)) {
  throw new Error('Refusing a non-disposable database');
}
Object.assign(process.env, {
  DB_HOST: parsed.hostname, DB_PORT: parsed.port || '5432', DB_NAME: database,
  DB_USER: decodeURIComponent(parsed.username), DB_PASSWORD: decodeURIComponent(parsed.password), NODE_ENV: 'test',
  JWT_SECRET: crypto.randomBytes(32).toString('hex'),
});
/* eslint-disable @typescript-eslint/no-var-requires */
const { pool } = require('../db/connection');
const { authorizationRepository, candidateIds } = require('../services/AuthorizationRepository');
const { delegationService } = require('../services/DelegationService');
const { actorFromRequest } = require('../middleware/sharedAuthorization');
const { scopesForRole } = require('../utils/identityScopes');
jest.setTimeout(600000);

/** A board step. Step 1 is at least a production-sized board (3304 Tasks,
 * 563 principals); step 2 adds as many Tasks again and no principal; step 3
 * adds as many principals again and no Task. The two growth axes are
 * measured apart. */
const STEP = { humans: 60, services: 140, agents: 400, tasks: 3400, projects: 60, phasesPerProject: 3, entriesPerTask: 6, grants: 300 };
const CREDENTIAL_SCOPES = ['tasks:read', 'tasks:write', 'reports:read', 'reports:write'];

type Queryable = { query: (text: string, params?: any[]) => Promise<{ rows: any[] }> };
interface Captured { text: string; params: any[] }
interface Measure { step: string; cost: number; jit: boolean; ms: number }

let client: any;
const tag = 'pc' + crypto.randomBytes(5).toString('hex');
let fixture: {
  verifierAgent: string; verifierAgentParentObjects: string; implementerAgent: string; connector: string; account: string;
  boundTask: string; otherTask: string; implementerTask: string;
};
const measures: Record<string, Measure[]> = {};
const lists: Record<string, Array<{ step: string; cost: number }>> = {};
/** Text plans, kept for the receipt only. */
const plans: Record<string, string> = {};

/**
 * Seed one board step under the prefix `s`. `people` names the step whose
 * Accounts and connectors the new Tasks use; `tasksOf` the step whose Tasks
 * the new Agents bind to. Every handle and title carries the run's tag.
 */
async function seedStep(s: string, opts: { principals: boolean; tasks: boolean; people: string; tasksOf: string }): Promise<void> {
  const q = (text: string, params: any[] = []) => client.query(text, params);
  if (opts.principals) {
    await q(`INSERT INTO principals(kind,handle,display_name,status,role)
      SELECT 'human', $1 || '-h' || g, 'h' || g, 'active', 'user' FROM generate_series(1,$2::int) g`, [s, STEP.humans]);
    await q(`INSERT INTO principals(kind,handle,display_name,status,role,parent_principal_id,purpose,own_expression)
      SELECT 'service', $1 || '-c' || g, 'c' || g, 'active', 'user',
        (SELECT id FROM principals WHERE handle = $1 || '-h' || (1 + g % $3::int)), 'planner cost fixture',
        '{"scopes":"parent","objects":"parent"}'::jsonb FROM generate_series(1,$2::int) g`, [s, STEP.services, STEP.humans]);
    // A Warrant held by every connector.
    await q(`WITH profile AS (INSERT INTO access_profiles(name) VALUES ($1 || '-ap') RETURNING id),
              version AS (INSERT INTO access_profile_versions(profile_id,version_number) SELECT id, 1 FROM profile RETURNING id)
      INSERT INTO warrants(name,holder_principal_id,ceiling_profile_version_id,created_by_principal_id)
      SELECT $1 || '-w-' || c.handle, c.id, version.id, c.id FROM principals c, version WHERE c.handle LIKE $1 || '-c%'`, [s]);
  }
  if (opts.tasks) {
    const p = opts.people;
    await q(`INSERT INTO projects(name,status,visibility,owner_principal_id)
      SELECT $1 || '-p' || g, 'active', 'private', (SELECT id FROM principals WHERE handle = $4 || '-h' || (1 + g % $3::int))
        FROM generate_series(1,$2::int) g`, [s, STEP.projects, STEP.humans, p]);
    await q(`INSERT INTO phases(project_id,name)
      SELECT p.id, p.name || '-ph' || g FROM projects p CROSS JOIN generate_series(1,$2::int) g WHERE p.name LIKE $1 || '-p%'`,
    [s, STEP.phasesPerProject]);
    // Tasks: a connector claimant (none on every fourth) and a different
    // connector Verifier, an Account shepherd and creator, a Project and a Phase.
    await q(`WITH ph AS (SELECT ph.id, ph.project_id, row_number() OVER (ORDER BY ph.id) n FROM phases ph
                         JOIN projects p ON p.id = ph.project_id WHERE p.name LIKE $1 || '-p%'),
              c AS (SELECT id, row_number() OVER (ORDER BY handle) n FROM principals WHERE handle LIKE $7 || '-c%'),
              h AS (SELECT id, row_number() OVER (ORDER BY handle) n FROM principals WHERE handle LIKE $7 || '-h%')
      INSERT INTO tasks(title,status,visibility,creator_principal_id,owner_principal_id,verifier_principal_id,
                        shepherd_principal_id,account_owner_principal_id,project_id,phase_id)
      SELECT $1 || '-t' || g, (ARRAY['todo','in-progress','review','completed','ideas'])[1 + g % 5], 'private',
        h.id, CASE WHEN g % 4 = 0 THEN NULL ELSE c1.id END, c2.id, h.id, h.id, ph.project_id, ph.id
        FROM generate_series(1,$2::int) g
        JOIN h ON h.n = 1 + g % $3::int
        JOIN c c1 ON c1.n = 1 + g % $4::int
        JOIN c c2 ON c2.n = 1 + (g + 7) % $4::int
        JOIN ph ON ph.n = 1 + g % ($5::int * $6::int)`,
    [s, STEP.tasks, STEP.humans, STEP.services, STEP.projects, STEP.phasesPerProject, p]);
    // The Task stream: the claims and finishes the chain guard reads, and notes.
    await q(`INSERT INTO task_stream_entries(task_id,provenance,event_type,content,metadata,author_principal_id)
      SELECT t.id, 'system', (ARRAY['task.claimed','handover.finish','note','note','note','note'])[1 + g % $2::int],
        'planner cost fixture', jsonb_build_object('assigneePrincipalId', t.owner_principal_id::text),
        CASE WHEN g % $2::int = 1 THEN t.owner_principal_id END
        FROM tasks t CROSS JOIN generate_series(1,$2::int) g WHERE t.title LIKE $1 || '-t%'`, [s, STEP.entriesPerTask]);
    await q(`WITH t AS (SELECT id, row_number() OVER (ORDER BY title) n FROM tasks WHERE title LIKE $1 || '-t%'),
              c AS (SELECT id, row_number() OVER (ORDER BY handle) n FROM principals WHERE handle LIKE $5 || '-c%')
      INSERT INTO grants(grantee_type,grantee_id,resource_type,resource_id,verb,granted_by_principal_id)
      SELECT 'principal', c.id, 'task', t.id, (ARRAY['read','write'])[1 + g % 2], c.id
        FROM generate_series(1,$2::int) g JOIN t ON t.n = 1 + (g * 11) % $3::int JOIN c ON c.n = 1 + g % $4::int`,
    [s, STEP.grants, STEP.tasks, STEP.services, p]);
  }
  if (opts.principals) {
    // Agents bound to Tasks under the Task's Verifier or claimant connector,
    // minted under a Warrant that connector holds.
    await q(`WITH t AS (SELECT id, COALESCE(owner_principal_id, verifier_principal_id) AS claimant, verifier_principal_id,
                               row_number() OVER (ORDER BY title) n FROM tasks WHERE title LIKE $4 || '-t%'),
              a AS (SELECT g, t.id AS task_id, CASE WHEN g % 2 = 0 THEN t.verifier_principal_id ELSE t.claimant END AS parent
                      FROM generate_series(1,$2::int) g JOIN t ON t.n = 1 + (g * 7) % $3::int)
      INSERT INTO principals(kind,handle,display_name,status,parent_principal_id,bound_task_id,bound_task_role,
                             minted_under_warrant_id,purpose,own_expression)
      SELECT 'agent', $1 || '-a' || a.g, 'a' || a.g, 'active', a.parent, a.task_id,
        CASE WHEN a.g % 2 = 0 THEN 'verifier' ELSE 'implementer' END,
        (SELECT w.id FROM warrants w WHERE w.holder_principal_id = a.parent LIMIT 1),
        'planner cost fixture agent', '{"scopes":"parent","objects":"parent"}'::jsonb FROM a`, [s, STEP.agents, STEP.tasks, opts.tasksOf]);
  }
  for (const table of ['principals', 'tasks', 'task_stream_entries', 'grants', 'warrants', 'projects', 'phases', 'services']) {
    await q(`ANALYZE ${table}`);
  }
}

/** The actor the production auth middleware builds for this principal. */
async function actorFor(principalId: string): Promise<any> {
  const row = (await client.query('SELECT handle, role, parent_principal_id FROM principals WHERE id = $1', [principalId])).rows[0];
  if (!row.parent_principal_id) {
    return actorFromRequest({ principal: { id: principalId, role: row.role }, userId: row.handle, scopes: scopesForRole(row.role) } as any);
  }
  const chain = await delegationService.resolveChain(principalId, client);
  expect(chain.alive).toBe(true);
  const account = chain.links[chain.links.length - 1];
  return actorFromRequest({
    principal: { id: principalId, role: row.role }, userId: row.handle,
    scopes: delegationService.effectiveScopes(chain, CREDENTIAL_SCOPES, scopesForRole(account.role)),
    delegationLinks: chain.links.map((link: any) => ({
      principalId: link.principalId, kind: link.kind, role: link.role, parentPrincipalId: link.parentPrincipalId,
      boundTaskId: link.boundTaskId, boundTaskRole: link.boundTaskRole, legacyIdentity: link.legacyIdentity,
      ownExpression: link.ownExpression,
    })),
  } as any);
}

/** Runs the decision on the open transaction, capturing the exact statement. */
function capturing(into: Captured[]): Queryable {
  return { query: (text: string, params: any[] = []) => { into.push({ text, params }); return client.query(text, params); } };
}

async function plan(statement: Captured): Promise<{ cost: number; jit: boolean; ms: number }> {
  const estimate = (await client.query(`EXPLAIN (FORMAT JSON) ${statement.text}`, statement.params)).rows[0]['QUERY PLAN'][0];
  const started = Date.now();
  const analysed = (await client.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${statement.text}`, statement.params)).rows[0]['QUERY PLAN'][0];
  return { cost: Number(estimate.Plan['Total Cost']), jit: Boolean(analysed.JIT), ms: Date.now() - started };
}

/** Every point decision `who` can make on `taskId`, measured under `step`. */
async function measureActor(step: string, who: string, principalId: string, taskId: string): Promise<Record<string, string[]>> {
  const actor = await actorFor(principalId);
  const decisions: Record<string, string[]> = {};
  const record = async (name: string, run: (queryable: Queryable) => Promise<any>) => {
    const captured: Captured[] = [];
    const result = await run(capturing(captured));
    expect(captured).toHaveLength(1);
    const measured = await plan(captured[0]);
    if (process.env.RELAYHALL_PLANNER_COST_RECEIPT) {
      plans[`${who} ${name} [${step}]`] = (await client.query(`EXPLAIN ${captured[0].text}`, captured[0].params))
        .rows.map((row: any) => row['QUERY PLAN']).join('\n');
    }
    (measures[`${who} ${name}`] ??= []).push({ step, ...measured });
    return result;
  };
  for (const action of ['read', 'verify'] as const) {
    decisions[action] = [...await record(`authorizedIds ${action}`,
      (queryable) => authorizationRepository.authorizedIds(actor, 'task', [taskId], action, queryable))];
    decisions[`selector ${action}`] = [...await record(`selectorCoveredIds ${action}`,
      (queryable) => authorizationRepository.selectorCoveredIds(actor, 'task', [taskId], action, queryable))];
  }
  const byAction = await record('authorizedIdsByAction',
    (queryable) => authorizationRepository.authorizedIdsByAction(actor, 'task', [taskId], ['read', 'write', 'verify'], queryable));
  for (const [action, ids] of byAction) decisions[`byAction ${action}`] = [...ids];
  // The board list this actor reads through (`listScope`): reported, not bounded
  // here, since a list over the whole board grows with the board by nature.
  const scope = authorizationRepository.listScope(actor, 'task', 'read');
  const rendered = scope.render(1);
  const listPlan = (await client.query(`EXPLAIN (FORMAT JSON) SELECT ${scope.id} FROM ${scope.from} WHERE ${rendered.sql}`, rendered.params))
    .rows[0]['QUERY PLAN'][0];
  (lists[who] ??= []).push({ step, cost: Number(listPlan.Plan['Total Cost']) });
  if (process.env.RELAYHALL_PLANNER_COST_RECEIPT) {
    plans[`${who} list [${step}]`] = (await client.query(`EXPLAIN SELECT ${scope.id} FROM ${scope.from} WHERE ${rendered.sql}`, rendered.params))
      .rows.map((row: any) => row['QUERY PLAN']).join('\n');
  }
  return decisions;
}

type Decisions = Record<string, Record<string, string[]>>;
async function measureAll(step: string): Promise<Decisions> {
  return {
    verifierBound: await measureActor(step, 'verifier-agent/bound', fixture.verifierAgent, fixture.boundTask),
    verifierOther: await measureActor(step, 'verifier-agent/other', fixture.verifierAgent, fixture.otherTask),
    verifierParentObjects: await measureActor(step, 'verifier-agent-parent-objects/bound', fixture.verifierAgentParentObjects, fixture.boundTask),
    verifierParentObjectsOther: await measureActor(step, 'verifier-agent-parent-objects/other', fixture.verifierAgentParentObjects, fixture.otherTask),
    implementer: await measureActor(step, 'implementer-agent', fixture.implementerAgent, fixture.implementerTask),
    connector: await measureActor(step, 'connector', fixture.connector, fixture.boundTask),
    account: await measureActor(step, 'account', fixture.account, fixture.boundTask),
  };
}

let jitAboveCost = 0;
const decided: Decisions[] = [];
const boardSize: Array<{ step: string; tasks: number; principals: number; principalScan: number }> = [];

async function countBoard(step: string): Promise<void> {
  const row = (await client.query('SELECT (SELECT count(*) FROM tasks)::int AS tasks, (SELECT count(*) FROM principals)::int AS principals')).rows[0];
  // The planner's estimate of ONE full scan of the principals table, on this
  // step's statistics: the unit the list test's backstop is counted in.
  const scan = (await client.query('EXPLAIN (FORMAT JSON) SELECT id FROM principals')).rows[0]['QUERY PLAN'][0];
  boardSize.push({ step, ...row, principalScan: Number(scan.Plan['Total Cost']) });
}

beforeAll(async () => {
  client = await pool.connect();
  await client.query('BEGIN');
  // The server's DEFAULT JIT posture, whatever this database was configured with.
  await client.query('SET LOCAL jit = on');
  await client.query('SET LOCAL jit_above_cost = DEFAULT');
  await client.query('SET LOCAL jit_inline_above_cost = DEFAULT');
  await client.query('SET LOCAL jit_optimize_above_cost = DEFAULT');
  jitAboveCost = Number((await client.query("SELECT setting FROM pg_settings WHERE name = 'jit_above_cost'")).rows[0].setting);
  await seedStep(`${tag}s1`, { principals: true, tasks: true, people: `${tag}s1`, tasksOf: `${tag}s1` });
  // The fixture: a verifier Agent of a not-none Task's connector Verifier,
  // minted under a live Warrant the Verifier holds, outside G(Task), so the
  // `verifier-agent` arm admits it on that Task alone.
  const idOf = async (handle: string) => (await client.query('SELECT id FROM principals WHERE handle = $1', [handle])).rows[0].id;
  const verifier = await idOf(`${tag}s1-c3`);
  const claimant = await idOf(`${tag}s1-c9`);
  const account = await idOf(`${tag}s1-h2`);
  const project = (await client.query('SELECT id FROM projects WHERE name = $1', [`${tag}s1-p2`])).rows[0].id;
  const task = async () => (await client.query(
    `INSERT INTO tasks(title,status,visibility,creator_principal_id,owner_principal_id,verifier_principal_id,shepherd_principal_id,
       account_owner_principal_id,project_id,started_at)
     VALUES($1,'review','private',$2,$3,$4,$2,$2,$5,now()) RETURNING id`,
    [`${tag}-fixture-${crypto.randomBytes(3).toString('hex')}`, account, claimant, verifier, project])).rows[0].id;
  const boundTask = await task();
  const otherTask = await task();
  const implementerTask = await task();
  const warrantOf = async (holder: string) => (await client.query('SELECT id FROM warrants WHERE holder_principal_id = $1 LIMIT 1', [holder])).rows[0].id;
  // As the mint writes them: explicit scopes and ONE exact rule on the bound
  // Task; one verifier Agent also with the parent's objects, as a seeded row.
  const minted = (taskId: string) => ({ scopes: CREDENTIAL_SCOPES,
    objects: [{ resourceType: 'task', selectorForm: 'exact', selectorIds: [taskId], verbs: ['read', 'write'] }] });
  const agent = async (parent: string, taskId: string, role: string, own: unknown) => (await client.query(
    `INSERT INTO principals(kind,handle,display_name,status,parent_principal_id,bound_task_id,bound_task_role,minted_under_warrant_id,purpose,own_expression)
     VALUES('agent',$1,$1,'active',$2,$3,$4,$5,'planner cost fixture agent',$6::jsonb) RETURNING id`,
    [`${tag}-fx-${role}-${crypto.randomBytes(3).toString('hex')}`, parent, taskId, role, await warrantOf(parent), JSON.stringify(own)])).rows[0].id;
  const verifierAgent = await agent(verifier, boundTask, 'verifier', minted(boundTask));
  const verifierAgentParentObjects = await agent(verifier, boundTask, 'verifier', { scopes: 'parent', objects: 'parent' });
  const implementerAgent = await agent(claimant, implementerTask, 'implementer', minted(implementerTask));
  // Every delegated link holds a live credential, so each chain is alive.
  for (const principalId of [verifier, claimant, verifierAgent, verifierAgentParentObjects, implementerAgent]) {
    await client.query(`INSERT INTO principal_credentials(principal_id,credential_type,key_id,secret_hash,label,scopes,transport)
      VALUES($1,'api_key',$2,$3,'planner cost fixture',$4,'api')`,
    [principalId, `pc${crypto.randomBytes(8).toString('hex')}`, crypto.randomBytes(32).toString('hex'), JSON.stringify(CREDENTIAL_SCOPES)]);
  }
  fixture = { verifierAgent, verifierAgentParentObjects, implementerAgent, connector: claimant, account, boundTask, otherTask, implementerTask };
  await countBoard('step 1');
  decided.push(await measureAll('step 1'));
  // Step 2: as many Tasks again (their stream and grants), no principal.
  await seedStep(`${tag}s2`, { principals: false, tasks: true, people: `${tag}s1`, tasksOf: `${tag}s2` });
  await countBoard('step 2');
  decided.push(await measureAll('step 2'));
  // Step 3: as many principals again (Accounts, connectors, Agents), no Task.
  await seedStep(`${tag}s3`, { principals: true, tasks: false, people: `${tag}s3`, tasksOf: `${tag}s1` });
  await countBoard('step 3');
  decided.push(await measureAll('step 3'));
});

afterAll(async () => {
  if (process.env.RELAYHALL_PLANNER_COST_RECEIPT) {
    fs.writeFileSync(process.env.RELAYHALL_PLANNER_COST_RECEIPT, JSON.stringify({ jitAboveCost, boardSize, measures, lists, decided, fixture, plans }, null, 2));
  }
  if (client) {
    await client.query('ROLLBACK').catch(() => undefined);
    client.release();
  }
  await pool.end();
});

describe('Task authorization predicate planner cost (9b761f09)', () => {
  it('PC the board is production-sized at step 1, Tasks double at step 2, principals double at step 3', () => {
    expect(boardSize.map((size) => size.step)).toEqual(['step 1', 'step 2', 'step 3']);
    expect(boardSize[0].tasks).toBeGreaterThanOrEqual(3304);
    expect(boardSize[0].principals).toBeGreaterThanOrEqual(563);
    expect(boardSize[1].tasks).toBeGreaterThanOrEqual(boardSize[0].tasks + 3304);
    expect(boardSize[1].principals).toBe(boardSize[0].principals);
    expect(boardSize[2].tasks).toBe(boardSize[1].tasks);
    expect(boardSize[2].principals).toBeGreaterThanOrEqual(boardSize[1].principals + 563);
  });

  it('PC the fixture decisions are the expected ones (the arm still admits, and only on its own Task)', () => {
    expect(decided).toHaveLength(3);
    for (const step of decided) {
      expect(step.verifierBound.read).toEqual([fixture.boundTask]);
      expect(step.verifierBound.verify).toEqual([fixture.boundTask]);
      expect(step.verifierBound['byAction verify']).toEqual([fixture.boundTask]);
      expect(step.verifierBound['byAction write']).toEqual([]);
      expect(step.verifierOther.read).toEqual([]);
      expect(step.verifierOther.verify).toEqual([]);
      expect(step.verifierParentObjects.read).toEqual([fixture.boundTask]);
      expect(step.verifierParentObjects.verify).toEqual([fixture.boundTask]);
      expect(step.verifierParentObjectsOther.read).toEqual([]);
      expect(step.verifierParentObjectsOther.verify).toEqual([]);
      expect(step.implementer.read).toEqual([fixture.implementerTask]);
      expect(step.implementer.verify).toEqual([]);
      expect(step.connector.read).toEqual([fixture.boundTask]);
      expect(step.account.read).toEqual([fixture.boundTask]);
    }
  });

  it('PC the uuid candidate filter matches exactly the rows the text comparison matched', async () => {
    const id = fixture.boundTask;
    const spellings = [id, id.toUpperCase(), `{${id}}`, id.replace(/-/g, ''), ` ${id}`, `${id} `, 'not-a-uuid', '', id.slice(0, 35)];
    for (const spelling of spellings) {
      const before = (await client.query('SELECT t.id::text AS id FROM tasks t WHERE t.id::text = ANY($1::text[])', [[spelling]])).rows;
      const kept = candidateIds([spelling]);
      const after = kept.length === 0 ? [] : (await client.query('SELECT t.id::text AS id FROM tasks t WHERE t.id = ANY($1::uuid[])', [kept])).rows;
      expect({ spelling, ids: after.map((row: any) => row.id) }).toEqual({ spelling, ids: before.map((row: any) => row.id) });
    }
    expect(candidateIds([id, id, id.toUpperCase()])).toEqual([id]);
  });

  it('PC every point decision plans under jit_above_cost with JIT on', () => {
    expect(jitAboveCost).toBeGreaterThan(0);
    expect(Object.keys(measures).length).toBeGreaterThanOrEqual(25);
    const over = Object.entries(measures).flatMap(([name, list]) => list
      .filter((m) => m.cost >= jitAboveCost).map((m) => `${name} [${m.step}] cost=${m.cost}`));
    expect(over).toEqual([]);
  });

  it('PC no point decision executes with JIT', () => {
    const jitted = Object.entries(measures).flatMap(([name, list]) => list
      .filter((m) => m.jit).map((m) => `${name} [${m.step}]`));
    expect(jitted).toEqual([]);
  });

  it('PC the point estimate does not grow with the Tasks on the board', () => {
    const grown = Object.entries(measures).flatMap(([name, list]) => {
      expect(list.map((m) => m.step)).toEqual(['step 1', 'step 2', 'step 3']);
      const [before, after] = list;
      return after.cost > before.cost * 1.1 + 50 ? [`${name}: ${before.cost} -> ${after.cost}`] : [];
    });
    expect(grown).toEqual([]);
  });

  it('PC the verifier-agent arm adds a one-time cost to a board list, not a cost per Task', () => {
    // The same Agent shape as the connector it is minted under, but with the
    // arm: the list it reads through must cost the arm ONCE. The overhead is a
    // planner estimate, so runner load cannot move it, but one evaluation of
    // the arm is costed against every principal already on the database, so
    // its size depends on what else that database holds: a CI database shared
    // with earlier drills holds thousands more principals than a fresh one,
    // and a fixed ceiling read that as a regression. So the bound is a control
    // taken in the same run, on the same statistics: the same Agent's point
    // read on its bound Task (one arm evaluation plus the point predicate),
    // and the list overhead may exceed it by no more than the tolerance the
    // flat test uses (x1.1 + 50). Measured on a fresh database: overhead 1594,
    // point read 1612; with the arm correlated with each Task row: overhead
    // 30132 on a fresh database and 124877 to 366681 on shared ones, point
    // read 18 to 22.
    // That control moves with the arm, so a one-time cost that grew would pass
    // it. The backstop counts the overhead in full scans of the principals
    // table (the table the arm walks), estimated on the same step's
    // statistics, so it holds on a fresh database and on a shared one alike:
    // at most 200 scans, three times the highest ratio measured (67 on a
    // fresh database, 37 to 39 on shared and on bloated ones). The old fixed
    // 10000 was about 420 scans on a fresh database. A one-time count over the
    // principals x2000 in the arm measured 820 scans fresh.
    const agent = lists['verifier-agent-parent-objects/bound'];
    const connector = lists.connector;
    const point = measures['verifier-agent-parent-objects/bound authorizedIds read'];
    expect(agent).toHaveLength(3);
    expect(point.map((m) => m.step)).toEqual(agent.map((entry) => entry.step));
    expect(boardSize.map((size) => size.step)).toEqual(agent.map((entry) => entry.step));
    const perTask = agent.flatMap((entry, index) => {
      const overhead = Math.round(entry.cost - connector[index].cost);
      const once = point[index].cost;
      const scan = boardSize[index].principalScan;
      expect(once).toBeGreaterThan(0);
      expect(scan).toBeGreaterThan(0);
      return [
        ...(overhead > once * 1.1 + 50
          ? [`${entry.step}: list overhead ${overhead} > the Agent's point read (one arm evaluation plus the point predicate) ${once} x1.1 + 50`] : []),
        ...(overhead > scan * 200
          ? [`${entry.step}: list overhead ${overhead} > 200 full scans of principals (${scan} each)`] : []),
      ];
    });
    expect(perTask).toEqual([]);
  });

  it('PC doubling the principals grows a point estimate at most linearly and keeps it under jit_above_cost', () => {
    // The chain guard's recursive walk is costed against the principals
    // table, so this axis grows (about 3.7 per principal for an Agent's
    // check, measured): never faster than the principals, never past the
    // threshold at twice a production-sized board.
    const grown = Object.entries(measures).flatMap(([name, list]) => {
      const [, before, after] = list;
      return after.cost > before.cost * 2 || after.cost >= jitAboveCost
        ? [`${name}: ${before.cost} -> ${after.cost}`] : [];
    });
    expect(grown).toEqual([]);
  });
});
