/**
 * Live PostgreSQL 16 regression suite for TaskShepherdRecoveryService.verifyReportOnTask
 * (`task_references` schema cleanup).
 *
 * Verifies against real PostgreSQL 16 (specifically catching column-name drift such as
 * `task_references.kind` / `target_id` / `unlinked_at` and `reports.deleted_at IS NULL`) that:
 *  - `POST /tasks/:id/shepherd-recovery/attempts` (`actionKind: 'factual_answer'` with `evidenceRefs`)
 *    and `POST /tasks/:id/shepherd-recovery/progress` (`progressKind: 'report_saved'`)
 *    both accept a Report linked solely via live `task_references` (`kind = 'report'`, `unlinked_at IS NULL`),
 *  - and both refuse unlinked (`unlinked_at IS NOT NULL`) and soft-deleted (`deleted_at IS NOT NULL`) Reports.
 */
import http from 'http';
import crypto from 'crypto';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required for shepherdRecoveryTaskRefLive');
}
const parsed = new URL(TEST_DB_URL);
const database = decodeURIComponent(parsed.pathname.slice(1));
if (!['postgres:', 'postgresql:'].includes(parsed.protocol)
  || !(['localhost', '127.0.0.1'].includes(parsed.hostname) || (process.env.CI === 'true' && parsed.hostname === 'postgres'))) {
  throw new Error('Disposable local PostgreSQL URL required');
}
Object.assign(process.env, {
  DB_HOST: parsed.hostname,
  DB_PORT: parsed.port || '5432',
  DB_NAME: database,
  DB_USER: decodeURIComponent(parsed.username),
  DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test',
  RELAYHALL_SESSIONS: 'on',
  JWT_SECRET: process.env.JWT_SECRET || 'shepherd-recovery-task-ref-jwt-secret-01234',
  RELAYHALL_TELEMETRY_PEPPERS: process.env.RELAYHALL_TELEMETRY_PEPPERS || JSON.stringify({ test: crypto.randomBytes(32).toString('base64') }),
  RELAYHALL_TELEMETRY_ACTIVE_PEPPER: process.env.RELAYHALL_TELEMETRY_ACTIVE_PEPPER || 'test',
});
delete process.env.BOOT_CHECK;

/* eslint-disable @typescript-eslint/no-var-requires */
const express = require('express');
const { pool } = require('../db/connection');
const { registerProtectedRoutes } = require('../routeRegistry');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const { apiErrorHandler } = require('../utils/apiErrors');
const { jsonBodyOptions } = require('../utils/jsonBodyTypes');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { principalService } = require('../services/PrincipalService');
const { TaskShepherdRecoveryService } = require('../services/TaskShepherdRecoveryService');

jest.setTimeout(120_000);

interface Caller {
  id: string;
  handle: string;
  headers: Record<string, string>;
}

const tag = () => `sr-${crypto.randomBytes(5).toString('hex')}`;
const key = () => `sk-${crypto.randomUUID()}`;

let server: http.Server;
let origin: string;

async function call(who: Caller, method: string, path: string, body?: unknown) {
  const res = await fetch(`${origin}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...who.headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: res.status, body: json, text };
}

async function makeHuman(label: string, role: 'user' | 'admin' = 'user'): Promise<Caller> {
  const handle = `${label}-${tag()}`;
  const id = String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role)
     VALUES ('human', $1, $1, 'active', $2) RETURNING id`,
    [handle, role],
  )).rows[0].id);
  const sess = await loginSessionService.mint({ principalId: id });
  return { id, handle, headers: { Cookie: `${SESSION_COOKIE_NAME}=${sess.token}` } };
}

async function makeClaudeShepherd(ownerId: string): Promise<Caller> {
  const handle = `claude-shepherd-${tag()}`;
  const id = String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, purpose, own_expression, metadata)
     VALUES ('service', $1, $1, 'active', 'user', $2, 'claude shepherd', $3::jsonb, $4::jsonb) RETURNING id`,
    [handle, ownerId, JSON.stringify({ scopes: 'parent', objects: 'parent' }), JSON.stringify({ harness: 'claude-code' })],
  )).rows[0].id);
  const serviceId = crypto.randomUUID();
  await pool.query(
    `INSERT INTO services (id, slug, name, kind, status, principal_id, telemetry_tier, current_descriptor_version)
     VALUES ($1, $2, $2, 'connector', 'published', $3, 'presence', 1)`,
    [serviceId, handle, id],
  );
  await pool.query(
    `INSERT INTO service_descriptor_versions (service_id, version, descriptor, content_hash)
     VALUES ($1, 1, $2::jsonb, $3)`,
    [serviceId, JSON.stringify({ runtime: { harness: 'claude_code' }, options: [] }), crypto.createHash('sha256').update(handle).digest('hex')],
  );
  const cred = await principalService.issueCredential(
    { principalId: id, scopes: ['tasks:read', 'tasks:shepherd', 'reports:read'], transport: 'any' },
    { principalId: ownerId, handle: 'fixture', authMethod: 'system' },
  );
  await pool.query(
    `INSERT INTO telemetry_frames (principal_id, kind, status, payload, received_at)
     VALUES ($1, 'heartbeat', NULL, '{}'::jsonb, NOW())`,
    [id],
  );
  return { id, handle, headers: { Authorization: `Bearer ${cred.fullKey}` } };
}

beforeAll(async () => {
  const app = express();
  app.use(express.json(jsonBodyOptions));
  registerProtectedRoutes((mountPath: string, ...handlers: any[]) => {
    app.use(mountPath, authMiddleware, sharedAuthorizationMiddleware, ...handlers);
  });
  app.use(apiErrorHandler);
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as any;
  origin = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

describe('TaskShepherdRecoveryService live PostgreSQL task_references verification', () => {
  test('verifies factual_answer and report_saved progress via live task_references while refusing unlinked and deleted reports', async () => {
    const owner = await makeHuman('sr-owner');
    const worker = await makeHuman('sr-worker');
    const shepherd = await makeClaudeShepherd(owner.id);

    const projectId = String((await pool.query(
      `INSERT INTO projects (name, status, owner_principal_id) VALUES ($1, 'active', $2) RETURNING id`,
      [`Shepherd-Refs-${tag()}`, owner.id],
    )).rows[0].id);

    const taskId = String((await pool.query(
      `INSERT INTO tasks (
         title, description, status, visibility, project_id,
         creator_principal_id, owner_principal_id, intended_assignee_principal_id,
         account_owner_principal_id, shepherd_principal_id,
         possibly_stalled_at, possibly_stalled_reason, auto_start
       )
       VALUES ($1, 'Stalled task awaiting Shepherd recovery', 'in-progress', 'shared', $2,
               $3, $4, $4, $3, $5, NOW() - INTERVAL '30 minutes', 'activity_stale', TRUE)
       RETURNING id`,
      [`Shepherd-Task-${tag()}`, projectId, owner.id, worker.id, shepherd.id],
    )).rows[0].id);

    // Insert 3 Reports with NO source_task_id and NO task_ids[] so verification relies solely on task_references / deleted_at.
    const liveRefReportId = String((await pool.query(
      `INSERT INTO reports (title, content, content_hash, summary, author_principal_id, author_actor_id, origin, visibility)
       VALUES ($1, 'Live task_references report', $2, 'Live evidence', $3::uuid, $3::text, 'api', 'shared') RETURNING id`,
      [`Live-Ref-${tag()}`, crypto.createHash('sha256').update('Live task_references report').digest('hex'), worker.id],
    )).rows[0].id);

    const unlinkedRefReportId = String((await pool.query(
      `INSERT INTO reports (title, content, content_hash, summary, author_principal_id, author_actor_id, origin, visibility)
       VALUES ($1, 'Unlinked task_references report', $2, 'Unlinked evidence', $3::uuid, $3::text, 'api', 'shared') RETURNING id`,
      [`Unlinked-Ref-${tag()}`, crypto.createHash('sha256').update('Unlinked task_references report').digest('hex'), worker.id],
    )).rows[0].id);

    const deletedRefReportId = String((await pool.query(
      `INSERT INTO reports (title, content, content_hash, summary, deleted_at, author_principal_id, author_actor_id, origin, visibility)
       VALUES ($1, 'Deleted task_references report', $2, 'Deleted evidence', NOW(), $3::uuid, $3::text, 'api', 'shared') RETURNING id`,
      [`Deleted-Ref-${tag()}`, crypto.createHash('sha256').update('Deleted task_references report').digest('hex'), worker.id],
    )).rows[0].id);

    await pool.query(
      `INSERT INTO task_references (task_id, kind, target_id, label, created_by_principal_id)
       VALUES ($1, 'report', $2, 'Live report link', $3),
              ($1, 'report', $4, 'Deleted report link', $3)`,
      [taskId, liveRefReportId, worker.id, deletedRefReportId],
    );
    await pool.query(
      `INSERT INTO task_references (task_id, kind, target_id, label, created_by_principal_id, unlinked_at, unlinked_by_principal_id, unlink_basis, unlink_reason)
       VALUES ($1, 'report', $2, 'Unlinked report link', $3, NOW(), $3, 'linker', 'superseded')`,
      [taskId, unlinkedRefReportId, worker.id],
    );

    // 1. factual_answer refuses unlinked & deleted reports cleanly (409), never hitting PG 42703 / 500
    const badUnlinkedAttempt = await call(shepherd, 'POST', `/tasks/${taskId}/shepherd-recovery/attempts`, {
      actionKind: 'factual_answer',
      evidenceRefs: [{ type: 'report', id: unlinkedRefReportId }],
      summary: 'Try unlinked report',
      requestKey: key(),
    });
    expect(badUnlinkedAttempt.status).toBe(409);
    expect(badUnlinkedAttempt.body.code).toBe('EVIDENCE_NOT_FOUND');

    const badDeletedAttempt = await call(shepherd, 'POST', `/tasks/${taskId}/shepherd-recovery/attempts`, {
      actionKind: 'factual_answer',
      evidenceRefs: [{ type: 'report', id: deletedRefReportId }],
      summary: 'Try deleted report',
      requestKey: key(),
    });
    expect(badDeletedAttempt.status).toBe(409);
    expect(badDeletedAttempt.body.code).toBe('EVIDENCE_NOT_FOUND');

    // 2. factual_answer succeeds via live task_references link and opens episode (attemptsUsed=1)
    const goodAttempt = await call(shepherd, 'POST', `/tasks/${taskId}/shepherd-recovery/attempts`, {
      actionKind: 'factual_answer',
      evidenceRefs: [{ type: 'report', id: liveRefReportId }],
      summary: 'Provided factual evidence via linked report',
      requestKey: key(),
    });
    expect(goodAttempt.status).toBe(201);
    expect(goodAttempt.body.attempt.attemptNo).toBe(1);
    expect(goodAttempt.body.recovery.activeEpisode.attemptsUsed).toBe(1);

    // Ensure the live report timestamp is >= episode opened_at for report_saved since check
    await pool.query(`UPDATE reports SET updated_at = NOW() WHERE id = $1::uuid`, [liveRefReportId]);

    // 3. report_saved progress refuses unlinked & deleted reports, then closes episode on live task_references report
    const badUnlinkedProgress = await call(shepherd, 'POST', `/tasks/${taskId}/shepherd-recovery/progress`, {
      progressKind: 'report_saved',
      progressRef: unlinkedRefReportId,
      requestKey: key(),
    });
    expect(badUnlinkedProgress.status).toBe(409);
    expect(badUnlinkedProgress.body.code).toBe('UNVERIFIED_PROGRESS_REF');

    const badDeletedProgress = await call(shepherd, 'POST', `/tasks/${taskId}/shepherd-recovery/progress`, {
      progressKind: 'report_saved',
      progressRef: deletedRefReportId,
      requestKey: key(),
    });
    expect(badDeletedProgress.status).toBe(409);
    expect(badDeletedProgress.body.code).toBe('UNVERIFIED_PROGRESS_REF');

    const goodProgress = await call(shepherd, 'POST', `/tasks/${taskId}/shepherd-recovery/progress`, {
      progressKind: 'report_saved',
      progressRef: liveRefReportId,
      note: 'Verified linked report progress via task_references',
      requestKey: key(),
    });
    expect(goodProgress.status).toBe(200);
    expect(goodProgress.body.closed).toBe(true);
    expect(goodProgress.body.recovery.activeEpisode).toBeNull();
  });

  async function setupStalledFixture() {
    const owner = await makeHuman('sr-owner');
    const worker = await makeHuman('sr-worker');
    const shepherd = await makeClaudeShepherd(owner.id);
    const projectId = String((await pool.query(
      `INSERT INTO projects (name, status, owner_principal_id) VALUES ($1, 'active', $2) RETURNING id`,
      [`Shepherd-Live-${tag()}`, owner.id],
    )).rows[0].id);
    const taskId = String((await pool.query(
      `INSERT INTO tasks (
         title, description, status, visibility, project_id,
         creator_principal_id, owner_principal_id, intended_assignee_principal_id,
         account_owner_principal_id, shepherd_principal_id,
         possibly_stalled_at, possibly_stalled_reason, auto_start,
         attempt_count, max_retries, run_attempt_count, max_run_retries
       )
       VALUES ($1, 'Live PostgreSQL Shepherd recovery fixture', 'in-progress', 'shared', $2,
               $3, $4, $4, $3, $5, NOW() - INTERVAL '30 minutes', 'activity_stale', TRUE,
               1, 3, 2, 4)
       RETURNING id`,
      [`Shepherd-Task-${tag()}`, projectId, owner.id, worker.id, shepherd.id],
    )).rows[0].id);
    return { owner, worker, shepherd, projectId, taskId };
  }

  test('protects active lease, allows recovery on lease and cooldown expiry, and deduplicates across service restart without extra attempt counts', async () => {
    const { shepherd, taskId } = await setupStalledFixture();

    // Active unexpired lease blocks Shepherd takeover without consuming any attempt
    const leaseId = String((await pool.query(
      `INSERT INTO task_execution_leases
         (task_id, resource_key, harness, session_key, status, claimed_task_updated_at, expires_at)
       VALUES ($1, $2, 'hermes', 'sess-live-01', 'active', NOW(), NOW() + INTERVAL '10 minutes')
       RETURNING id`,
      [taskId, `task:${taskId}:${tag()}`],
    )).rows[0].id);

    const activeInspect = await call(shepherd, 'GET', `/tasks/${taskId}/shepherd-recovery`);
    expect(activeInspect.status).toBe(200);
    expect(activeInspect.body.recovery.condition).toBe('active_session');
    expect(activeInspect.body.recovery.preflight.livenessState).toBe('active');
    expect(activeInspect.body.recovery.eligibleForAttempt).toBe(false);
    expect(activeInspect.body.recovery.attemptsUsed).toBe(0);

    const blockedActive = await call(shepherd, 'POST', `/tasks/${taskId}/shepherd-recovery/attempts`, {
      actionKind: 'diagnostic_nudge',
      summary: 'Stale nudge while lease active',
      requestKey: key(),
    });
    expect(blockedActive.status).toBe(409);
    expect(blockedActive.body.code).toBe('ACTIVE_SESSION_PROTECTED');

    // Lease expiry transitions task from active_session -> inactivity_in_progress (stale)
    await pool.query(
      `UPDATE task_execution_leases SET expires_at = NOW() - INTERVAL '2 minutes' WHERE id = $1::uuid`,
      [leaseId],
    );

    const ackBefore = await call(shepherd, 'POST', `/tasks/${taskId}/shepherd-recovery/ack`, {
      note: 'Checking expired lease before attempt 1',
    });
    expect(ackBefore.status).toBe(200);
    expect(ackBefore.body.attemptsUsed).toBe(0);

    // Attempt 1 with cooldown & notificationKey
    const att1Key = key();
    const notifKey = `notif-${tag()}`;
    const att1 = await call(shepherd, 'POST', `/tasks/${taskId}/shepherd-recovery/attempts`, {
      actionKind: 'diagnostic_nudge',
      outcome: 'no_progress',
      summary: 'Attempt 1 after lease expiry',
      remainingBlocker: 'Worker process stopped responding after test shard 2',
      nextEligibleAction: 'Wait out cooldown then retry or check linked report',
      cooldownSeconds: 180,
      requestKey: att1Key,
      notificationKey: notifKey,
    });
    expect(att1.status).toBe(201);
    expect(att1.body.replayed).toBe(false);
    expect(att1.body.attempt.attemptNo).toBe(1);
    expect(att1.body.attempt.outcome).toBe('no_progress');
    expect(att1.body.recovery.attemptsUsed).toBe(1);
    expect(att1.body.recovery.inCooldown).toBe(true);

    // During cooldown, new attempt is rejected with 409 RECOVERY_COOLDOWN_ACTIVE and count stays 1
    const duringCooldown = await call(shepherd, 'POST', `/tasks/${taskId}/shepherd-recovery/attempts`, {
      actionKind: 'diagnostic_nudge',
      summary: 'Too early during cooldown',
      requestKey: key(),
    });
    expect(duringCooldown.status).toBe(409);
    expect(duringCooldown.body.code).toBe('RECOVERY_COOLDOWN_ACTIVE');
    expect((await call(shepherd, 'GET', `/tasks/${taskId}/shepherd-recovery`)).body.recovery.attemptsUsed).toBe(1);

    // Simulated process restart: fresh TaskShepherdRecoveryService(pool) + HTTP duplicate requestKey & notificationKey
    const restartedSvc = new TaskShepherdRecoveryService(pool);
    const restartedActor = {
      principalId: shepherd.id,
      handle: shepherd.handle,
      isHuman: false,
      isAdmin: false,
      isAccountOwner: false,
      scopes: ['tasks:read', 'tasks:shepherd'],
    };
    const replayByReq = await restartedSvc.recordAttempt(taskId, restartedActor, {
      actionKind: 'diagnostic_nudge',
      outcome: 'no_progress',
      summary: 'Duplicate requestKey after restart',
      requestKey: att1Key,
    });
    expect(replayByReq.replayed).toBe(true);
    expect(replayByReq.attempt.attemptNo).toBe(1);
    expect(replayByReq.recovery.attemptsUsed).toBe(1);

    const replayByNotifHttp = await call(shepherd, 'POST', `/tasks/${taskId}/shepherd-recovery/attempts`, {
      actionKind: 'diagnostic_nudge',
      outcome: 'no_progress',
      summary: 'Duplicate notificationKey delivery after restart',
      requestKey: key(),
      notificationKey: notifKey,
    });
    expect(replayByNotifHttp.status).toBe(200);
    expect(replayByNotifHttp.body.replayed).toBe(true);
    expect(replayByNotifHttp.body.attempt.attemptNo).toBe(1);
    expect(replayByNotifHttp.body.recovery.attemptsUsed).toBe(1);

    // Cooldown expiry unlocks Attempt 2 cleanly
    await pool.query(
      `UPDATE task_shepherd_recovery_episodes
          SET cooldown_until = NOW() - INTERVAL '10 seconds'
        WHERE task_id = $1::uuid AND status = 'open'`,
      [taskId],
    );
    const att2 = await call(shepherd, 'POST', `/tasks/${taskId}/shepherd-recovery/attempts`, {
      actionKind: 'diagnostic_nudge',
      outcome: 'progressed',
      summary: 'Attempt 2 after cooldown expiry observed partial log output',
      remainingBlocker: 'Build still finishing final link step',
      nextEligibleAction: 'Confirm completion or escalate on silence',
      requestKey: key(),
    });
    expect(att2.status).toBe(201);
    expect(att2.body.attempt.attemptNo).toBe(2);
    expect(att2.body.attempt.outcome).toBe('progressed');
    expect(att2.body.recovery.attemptsUsed).toBe(2);
    expect(att2.body.recovery.inCooldown).toBe(false);
  });

  test('prevents stale actions when progress arrives during intervention and records successful recovery outcomes cleanly', async () => {
    // Part A: Progress arrives via new active lease during open intervention -> stale attempt blocked, count preserved, lease_acquired closes episode
    const f1 = await setupStalledFixture();
    const att1 = await call(f1.shepherd, 'POST', `/tasks/${f1.taskId}/shepherd-recovery/attempts`, {
      actionKind: 'diagnostic_nudge',
      outcome: 'no_progress',
      summary: 'Attempt 1 nudged silent worker',
      remainingBlocker: 'No worker heartbeat',
      nextEligibleAction: 'Await worker lease or escalate',
      requestKey: key(),
    });
    expect(att1.status).toBe(201);
    expect(att1.body.recovery.attemptsUsed).toBe(1);

    const newLeaseId = String((await pool.query(
      `INSERT INTO task_execution_leases
         (task_id, resource_key, harness, session_key, status, claimed_task_updated_at, expires_at)
       VALUES ($1, $2, 'hermes', 'sess-resumed-01', 'active', NOW(), NOW() + INTERVAL '15 minutes')
       RETURNING id`,
      [f1.taskId, `task:${f1.taskId}:${tag()}`],
    )).rows[0].id);

    const staleDuringProgress = await call(f1.shepherd, 'POST', `/tasks/${f1.taskId}/shepherd-recovery/attempts`, {
      actionKind: 'diagnostic_nudge',
      summary: 'Stale attempt after worker resumed lease',
      requestKey: key(),
    });
    expect(staleDuringProgress.status).toBe(409);
    expect(staleDuringProgress.body.code).toBe('ACTIVE_SESSION_PROTECTED');
    expect((await call(f1.shepherd, 'GET', `/tasks/${f1.taskId}/shepherd-recovery`)).body.recovery.attemptsUsed).toBe(1);

    const closeViaLease = await call(f1.shepherd, 'POST', `/tasks/${f1.taskId}/shepherd-recovery/progress`, {
      progressKind: 'lease_acquired',
      progressRef: newLeaseId,
      note: 'Worker resumed active execution lease during intervention',
      requestKey: key(),
    });
    expect(closeViaLease.status).toBe(200);
    expect(closeViaLease.body.closed).toBe(true);
    expect(closeViaLease.body.recovery.activeEpisode).toBeNull();
    expect(closeViaLease.body.recovery.attemptsUsed).toBe(0);
    expect(closeViaLease.body.recovery.latestEpisode).toMatchObject({
      status: 'recovered',
      attemptsUsed: 1,
      verifiedProgressKind: 'lease_acquired',
      verifiedProgressRef: newLeaseId,
    });

    // Part B: Direct successful recovery outcome (`outcome: 'recovered'`) after prior `progressed` attempt, plus terminal_or_review stale protection
    const f2 = await setupStalledFixture();
    const a1 = await call(f2.shepherd, 'POST', `/tasks/${f2.taskId}/shepherd-recovery/attempts`, {
      actionKind: 'diagnostic_nudge',
      outcome: 'progressed',
      summary: 'Attempt 1 unblocked test setup',
      remainingBlocker: 'Waiting for review handoff',
      nextEligibleAction: 'Verify report and close recovery',
      requestKey: key(),
    });
    expect(a1.status).toBe(201);
    expect(a1.body.recovery.attemptsUsed).toBe(1);

    const a2 = await call(f2.shepherd, 'POST', `/tasks/${f2.taskId}/shepherd-recovery/attempts`, {
      actionKind: 'diagnostic_nudge',
      outcome: 'recovered',
      summary: 'Worker resumed cleanly and handoff is ready',
      remainingBlocker: 'None',
      nextEligibleAction: 'Monitor review handoff',
      requestKey: key(),
    });
    expect(a2.status).toBe(201);
    expect(a2.body.attempt.attemptNo).toBe(2);
    expect(a2.body.attempt.outcome).toBe('recovered');
    expect(a2.body.recovery.activeEpisode).toBeNull();
    expect(a2.body.recovery.attemptsUsed).toBe(0);
    expect(a2.body.recovery.latestEpisode).toMatchObject({
      status: 'recovered',
      attemptsUsed: 2,
      verifiedProgressKind: 'shepherd_recovery',
    });

    await pool.query(`UPDATE tasks SET status = 'review', updated_at = NOW() WHERE id = $1::uuid`, [f2.taskId]);
    const staleAfterReview = await call(f2.shepherd, 'POST', `/tasks/${f2.taskId}/shepherd-recovery/attempts`, {
      actionKind: 'diagnostic_nudge',
      summary: 'Stale nudge after moving to review',
      requestKey: key(),
    });
    expect(staleAfterReview.status).toBe(409);
    expect(staleAfterReview.body.code).toBe('RECOVERY_NOT_ELIGIBLE');
  });

  test('escalates on 3rd unsuccessful attempt with precise question and evidence, blocks stale actions while pending human decision, routes unseen notification to owner, and resets after resume', async () => {
    const { owner, worker, shepherd, taskId } = await setupStalledFixture();

    const evidenceReportId = String((await pool.query(
      `INSERT INTO reports (title, content, content_hash, summary, author_principal_id, author_actor_id, origin, visibility)
       VALUES ($1, 'Build host log: port 5439 connection refused', $2, 'Host failure log', $3::uuid, $3::text, 'api', 'shared')
       RETURNING id`,
      [`Silence-Evidence-${tag()}`, crypto.createHash('sha256').update(`ev-${tag()}`).digest('hex'), worker.id],
    )).rows[0].id);
    await pool.query(
      `INSERT INTO task_references (task_id, kind, target_id, label, created_by_principal_id)
       VALUES ($1, 'report', $2, 'Host failure log', $3)`,
      [taskId, evidenceReportId, worker.id],
    );

    // Repeated silence across attempts 1 & 2, then 3rd unsuccessful attempt triggers escalation
    const r1 = await call(shepherd, 'POST', `/tasks/${taskId}/shepherd-recovery/attempts`, {
      actionKind: 'diagnostic_nudge',
      outcome: 'no_progress',
      summary: 'Attempt 1: worker remained silent after nudge',
      remainingBlocker: 'Worker unresponsive after test step',
      nextEligibleAction: 'Inspect host logs or repeat check',
      requestKey: key(),
    });
    expect(r1.status).toBe(201);
    expect(r1.body.recovery.attemptsUsed).toBe(1);

    const r2 = await call(shepherd, 'POST', `/tasks/${taskId}/shepherd-recovery/attempts`, {
      actionKind: 'diagnostic_nudge',
      outcome: 'no_progress',
      summary: 'Attempt 2: still silent with port 5439 error',
      remainingBlocker: 'Port 5439 still closed on runner host',
      nextEligibleAction: 'Final factual check before human escalation',
      requestKey: key(),
    });
    expect(r2.status).toBe(201);
    expect(r2.body.recovery.attemptsUsed).toBe(2);

    const preciseQuestion = 'Runner host refused port 5439 across 3 checks; should we restart runner service or switch targets?';
    const r3Key = key();
    const r3 = await call(shepherd, 'POST', `/tasks/${taskId}/shepherd-recovery/attempts`, {
      actionKind: 'factual_answer',
      outcome: 'no_progress',
      summary: 'Attempt 3: third unsuccessful check with runner failure log',
      question: preciseQuestion,
      remainingBlocker: 'Runner host unresponsive after 3 checks',
      nextEligibleAction: 'Human response and resume required',
      blockerCategory: 'external_blocker',
      evidenceRefs: [{ type: 'report', id: evidenceReportId, label: 'Host failure log' }],
      requestKey: r3Key,
    });
    expect(r3.status).toBe(201);
    expect(r3.body.attempt.attemptNo).toBe(3);
    expect(r3.body.attempt.outcome).toBe('escalated');
    expect(r3.body.escalationId).toBeTruthy();
    expect(r3.body.recovery.attemptsUsed).toBe(3);
    expect(r3.body.recovery.attemptsRemaining).toBe(0);
    expect(r3.body.recovery.condition).toBe('human_decision_pending');
    expect(r3.body.recovery.eligibleForAttempt).toBe(false);
    expect(r3.body.controls.stuck.origin).toBe('shepherd_recovery_exhausted');
    expect(r3.body.controls.escalations[0]).toMatchObject({
      id: r3.body.escalationId,
      origin: 'shepherd_recovery_exhausted',
      question: preciseQuestion,
    });
    expect(r3.body.controls.escalations[0].evidence).toContain(`report:${evidenceReportId}`);
    expect(r3.body.controls.escalations[0].evidence).toContain('Host failure log');

    // Review attempts & run retries remain untouched in PostgreSQL (1/3 and 2/4)
    const taskRow = (await pool.query(
      `SELECT status, blocked_reason, attempt_count, run_attempt_count FROM tasks WHERE id = $1::uuid`,
      [taskId],
    )).rows[0];
    expect(taskRow.status).toBe('stuck');
    expect(Number(taskRow.attempt_count)).toBe(1);
    expect(Number(taskRow.run_attempt_count)).toBe(2);

    // Duplicate delivery of attempt 3 requestKey replays cleanly without opening duplicate escalation
    const r3Replay = await call(shepherd, 'POST', `/tasks/${taskId}/shepherd-recovery/attempts`, {
      actionKind: 'factual_answer',
      outcome: 'no_progress',
      summary: 'Replay attempt 3',
      question: preciseQuestion,
      evidenceRefs: [{ type: 'report', id: evidenceReportId }],
      requestKey: r3Key,
    });
    expect(r3Replay.status).toBe(200);
    expect(r3Replay.body.replayed).toBe(true);
    expect(r3Replay.body.escalationId).toBe(r3.body.escalationId);
    const escCount = Number((await pool.query(
      `SELECT COUNT(*)::int AS cnt FROM task_stuck_escalations WHERE task_id = $1::uuid`,
      [taskId],
    )).rows[0].cnt);
    expect(escCount).toBe(1);

    // Stale 4th attempt and premature verified-progress reset are both prevented; count stays 3
    const r4 = await call(shepherd, 'POST', `/tasks/${taskId}/shepherd-recovery/attempts`, {
      actionKind: 'diagnostic_nudge',
      summary: 'Stale 4th attempt must be blocked',
      requestKey: key(),
    });
    expect(r4.status).toBe(409);
    expect(r4.body.code).toBe('RECOVERY_ATTEMPTS_EXHAUSTED');

    const resetWhileStuck = await call(shepherd, 'POST', `/tasks/${taskId}/shepherd-recovery/progress`, {
      progressKind: 'report_saved',
      progressRef: evidenceReportId,
      requestKey: key(),
    });
    expect(resetWhileStuck.status).toBe(409);
    expect(resetWhileStuck.body.code).toBe('TASK_STILL_STUCK');
    expect((await call(shepherd, 'GET', `/tasks/${taskId}/shepherd-recovery`)).body.recovery.attemptsUsed).toBe(3);

    // Live NotificationActionsService (GET /notifications/actions): older seen timestamp does not suppress newer escalation;
    // human owner sees unseen stuck escalation (3/3 + question), while Shepherd does not receive the human queue item.
    const olderSeenAt = new Date(Date.now() - 3600_000).toISOString();
    await pool.query(
      `INSERT INTO notification_action_seen (principal_id, item_key, since, seen_at)
       VALUES ($1::uuid, $2, $3::timestamptz, $3::timestamptz)
       ON CONFLICT (principal_id, item_key) DO UPDATE SET since = EXCLUDED.since, seen_at = EXCLUDED.seen_at`,
      [owner.id, `stuck:${taskId}`, olderSeenAt],
    );
    const ownerQueue = await call(owner, 'GET', '/notifications/actions');
    expect(ownerQueue.status).toBe(200);
    const stuckItem = ownerQueue.body.items.find((item: any) => item.key === `stuck:${taskId}`);
    expect(stuckItem).toBeTruthy();
    expect(stuckItem.seen).toBe(false);
    expect(stuckItem.detail).toMatchObject({
      origin: 'shepherd_recovery_exhausted',
      shepherdAttemptsUsed: 3,
      question: preciseQuestion,
    });

    // Pending-decision check on a separate task via early escalation (1/3 preserved, blocks subsequent stale attempt)
    const fEarly = await setupStalledFixture();
    const earlyRes = await call(fEarly.shepherd, 'POST', `/tasks/${fEarly.taskId}/shepherd-recovery/attempts`, {
      actionKind: 'early_escalation',
      blockerCategory: 'access_missing',
      summary: 'Requires owner vault token before running deploy',
      question: 'Can you authorize staging-deploy vault token?',
      requiredAuthorityHint: 'staging-deploy-vault',
      requestKey: key(),
    });
    expect(earlyRes.status).toBe(201);
    expect(earlyRes.body.attempt.outcome).toBe('escalated');
    expect(earlyRes.body.recovery.attemptsUsed).toBe(1);
    expect(earlyRes.body.recovery.condition).toBe('human_decision_pending');
    expect(earlyRes.body.recovery.nextEligibleAction).toBe('Human response and resume required');

    const staleOnPendingDecision = await call(fEarly.shepherd, 'POST', `/tasks/${fEarly.taskId}/shepherd-recovery/attempts`, {
      actionKind: 'diagnostic_nudge',
      summary: 'Stale attempt while early escalation awaits human decision',
      requestKey: key(),
    });
    expect(staleOnPendingDecision.status).toBe(409);
    expect(staleOnPendingDecision.body.code).toBe('RECOVERY_ATTEMPTS_EXHAUSTED');
    expect((await call(fEarly.shepherd, 'GET', `/tasks/${fEarly.taskId}/shepherd-recovery`)).body.recovery.attemptsUsed).toBe(1);

    // Direct worker Stuck escalation (no prior Shepherd episode): pending human decision blocks Shepherd recovery with HUMAN_DECISION_PENDING (0/3 preserved)
    const fDirect = await setupStalledFixture();
    const directEsc = await call(fDirect.worker, 'POST', `/tasks/${fDirect.taskId}/stuck-escalations`, {
      reason: 'Missing staging token',
      question: 'Who can grant staging access?',
      evidence: '401 Unauthorized from staging API',
      safeNextStep: 'Await owner grant before resuming',
      blockerCategory: 'access_missing',
      requestKey: key(),
    });
    expect(directEsc.status).toBe(201);
    const directInspect = await call(fDirect.shepherd, 'GET', `/tasks/${fDirect.taskId}/shepherd-recovery`);
    expect(directInspect.status).toBe(200);
    expect(directInspect.body.recovery.condition).toBe('human_decision_pending');
    expect(directInspect.body.recovery.attemptsUsed).toBe(0);
    const staleOnDirect = await call(fDirect.shepherd, 'POST', `/tasks/${fDirect.taskId}/shepherd-recovery/attempts`, {
      actionKind: 'diagnostic_nudge',
      summary: 'Stale Shepherd attempt during open direct human escalation',
      requestKey: key(),
    });
    expect(staleOnDirect.status).toBe(409);
    expect(staleOnDirect.body.code).toBe('HUMAN_DECISION_PENDING');
    expect((await call(fDirect.shepherd, 'GET', `/tasks/${fDirect.taskId}/shepherd-recovery`)).body.recovery.attemptsUsed).toBe(0);

    // Human answers & resumes exhausted escalation -> closes episode cleanly & resets active counter to 0/3
    const escId = r3.body.escalationId as string;
    const respondRes = await call(owner, 'POST', `/tasks/${taskId}/stuck-escalations/${escId}/response`, {
      response: 'Runner restarted on port 5439; safe to resume',
      requestKey: key(),
    });
    expect(respondRes.status).toBe(200);

    const resumeRes = await call(owner, 'POST', `/tasks/${taskId}/resume`, {
      guidance: 'Port 5439 verified healthy; resume from failed step',
      requestKey: key(),
    });
    expect(resumeRes.status).toBe(200);
    expect(resumeRes.body.controls.status).toBe('todo');
    expect(resumeRes.body.controls.shepherdRecovery.attemptsUsed).toBe(0);
    expect(resumeRes.body.controls.shepherdRecovery.activeEpisode).toBeNull();
    expect(resumeRes.body.controls.shepherdRecovery.latestEpisode).toMatchObject({
      status: 'recovered',
      attemptsUsed: 3,
      verifiedProgressKind: 'human_resumed',
    });
  });
});
