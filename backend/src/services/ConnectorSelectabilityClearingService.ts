/**
 * ConnectorSelectabilityClearingService — SD-C2b (card 664044f6, Amendment 1 E1381,
 * owner words E1337 & E1338).
 *
 * Provides:
 *   1. `clearTaskConnectorNamingsOnReopen`: called inside `TaskManagerDB.updateTask`
 *      whenever a closed Task (`completed` / `archived`) transitions back to an open
 *      status so old Connector namings do not come back to life.
 *   2. `preflightConnectorClearing` & `executeConnectorClearing`: the explicit,
 *      operator-invoked one-time clearing step (dry-run preflight, open Tasks +
 *      Project/Phase defaults, run-in-progress skip list, closed Tasks preserved,
 *      person roles & model/effort/personality preserved). NEVER invoked
 *      automatically on migration, server startup, or deployment.
 */
import type { PoolClient, QueryResult } from 'pg';
import { auditService, type AuditActor } from './AuditService';
import { accessVehicleService } from './AccessVehicleService';
import { connectorSelectabilityService } from './ConnectorSelectabilityService';

export interface Queryable {
  query: (text: string, values?: unknown[]) => Promise<QueryResult<any>>;
}

export const SD_C2B_CONFIRM_TOKEN = 'CLEAR_CONNECTOR_NAMINGS_ON_OWNER_WORD_E1337_E1338' as const;

export const SD_C2B_CLEARED_FIELDS_CENSUS = {
  tasks: [
    'execution_service_id',
    'execution_profile',
    'execution_descriptor_version',
    'execution_warrant_id',
    'shepherd_principal_id',
    'shepherd_source',
    'verifier_principal_id',
    'verifier_source',
  ],
  task_role_profiles: ['service_id', 'descriptor_version', 'unit_ref', 'unit_inputs', 'options', 'parameters', 'warrant_id'],
  projects: ['default_shepherd_principal_id', 'default_verifier_principal_id'],
  phases: ['default_shepherd_principal_id', 'default_verifier_principal_id'],
  scope_default_role_profiles: ['service_id', 'descriptor_version', 'unit_ref', 'unit_inputs', 'options', 'parameters'],
  task_role_namings: ['task', 'project', 'phase'],
} as const;

export const SD_C2B_PRESERVED_FIELDS_CENSUS = {
  tasks: ['model', 'thinking_budget', 'personality_id', 'owner_principal_id', 'intended_assignee_principal_id'],
  task_role_profiles: ['model', 'effort', 'personality_id'],
  scope_default_role_profiles: ['model', 'effort', 'personality_id'],
} as const;

export interface ClearingCounts {
  openTasksWithConnectorShepherd: number;
  openTasksWithConnectorVerifier: number;
  openTasksWithConnectorWorker: number;
  openTaskRoleProfilesWithConnector: number;
  projectsWithConnectorDefaultShepherd: number;
  projectsWithConnectorDefaultVerifier: number;
  phasesWithConnectorDefaultShepherd: number;
  phasesWithConnectorDefaultVerifier: number;
  scopeDefaultRoleProfilesWithConnector: number;
  openTaskNamingRows: number;
  defaultNamingRows: number;
  closedTasksWithConnectorShepherd: number;
  closedTasksWithConnectorVerifier: number;
  closedTasksWithConnectorWorker: number;
  closedTaskNamingRows: number;
  clearableOpenTasksCount: number;
  runInProgressCount: number;
}

export interface RunningTaskRef {
  id: string;
  title: string;
  status: string;
  reason: string;
}

export interface ClearingPreflightReport {
  counts: ClearingCounts;
  tasksWithRunInProgress: RunningTaskRef[];
  clearableOpenTaskIds: string[];
}

export interface TaskReopenClearResult {
  implementerCleared: boolean;
  shepherdCleared: boolean;
  verifierCleared: boolean;
  profilesCleared: number;
  namingsDeleted: number;
}

const OPEN_TASK_PREDICATE = `t.status NOT IN ('completed', 'archived') AND t.archived_at IS NULL`;
const CLOSED_TASK_PREDICATE = `(t.status IN ('completed', 'archived') OR t.archived_at IS NOT NULL)`;

const TASK_HAS_CONNECTOR_PREDICATE = `
  (
    EXISTS (SELECT 1 FROM services ws WHERE ws.id = t.execution_service_id AND ws.kind IN ('connector', 'gateway'))
    OR EXISTS (SELECT 1 FROM services ss WHERE ss.principal_id = t.shepherd_principal_id AND ss.kind IN ('connector', 'gateway'))
    OR EXISTS (SELECT 1 FROM services vs WHERE vs.principal_id = t.verifier_principal_id AND vs.kind IN ('connector', 'gateway'))
    OR EXISTS (
      SELECT 1
        FROM task_role_profiles trp
        JOIN services rps ON rps.id = trp.service_id
       WHERE trp.task_id = t.id AND rps.kind IN ('connector', 'gateway')
    )
    OR EXISTS (
      SELECT 1 FROM task_role_namings trn
       WHERE trn.target_type = 'task' AND trn.target_id = t.id
    )
  )
`;

const RUN_IN_PROGRESS_PREDICATE = `
  (
    (t.status = 'in-progress' AND t.owner_principal_id IS NOT NULL)
    OR (
      t.status IN ('ideas', 'todo', 'in-progress')
      AND t.owner_principal_id IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM principals cp
         WHERE cp.id = t.owner_principal_id
           AND cp.kind = 'agent'
           AND cp.bound_task_id = t.id
      )
    )
    OR EXISTS (
      SELECT 1 FROM task_execution_leases tel
       WHERE tel.task_id = t.id AND tel.status = 'active'
    )
    OR EXISTS (
      SELECT 1 FROM task_native_executions tne
       WHERE tne.task_id = t.id
         AND tne.state IN ('opened', 'launch_authorized', 'running', 'uncertain', 'ownership_lost')
    )
  )
`;

async function queryCount(q: Queryable, sql: string, params: unknown[] = []): Promise<number> {
  const res = await q.query(sql, params);
  return Number(res.rows[0]?.c ?? 0);
}

async function clearConnectorRolesOnTaskTx(
  client: PoolClient,
  taskId: string,
  profileRoles: readonly ('implementer' | 'shepherd' | 'verifier')[],
  namingRoles: readonly ('implementer' | 'shepherd' | 'verifier')[],
  options: {
    actor: AuditActor;
    reason: string;
    auditAction?: string | null;
  },
): Promise<TaskReopenClearResult> {
  if (namingRoles.length === 0 && profileRoles.length === 0) {
    return { implementerCleared: false, shepherdCleared: false, verifierCleared: false, profilesCleared: 0, namingsDeleted: 0 };
  }
  const wantImpl = namingRoles.includes('implementer');
  const wantShep = namingRoles.includes('shepherd');
  const wantVer = namingRoles.includes('verifier');

  const rowRes = await client.query(
    `SELECT t.id,
            t.execution_warrant_id,
            EXISTS (SELECT 1 FROM services ws WHERE ws.id = t.execution_service_id AND ws.kind IN ('connector', 'gateway')) AS impl_is_conn,
            EXISTS (SELECT 1 FROM services ss WHERE ss.principal_id = t.shepherd_principal_id AND ss.kind IN ('connector', 'gateway')) AS shep_is_conn,
            EXISTS (SELECT 1 FROM services vs WHERE vs.principal_id = t.verifier_principal_id AND vs.kind IN ('connector', 'gateway')) AS ver_is_conn,
            EXISTS (SELECT 1 FROM task_role_namings n WHERE n.target_type = 'task' AND n.target_id = t.id AND n.role = 'implementer') AS impl_naming,
            EXISTS (SELECT 1 FROM task_role_namings n WHERE n.target_type = 'task' AND n.target_id = t.id AND n.role = 'shepherd') AS shep_naming,
            EXISTS (SELECT 1 FROM task_role_namings n WHERE n.target_type = 'task' AND n.target_id = t.id AND n.role = 'verifier') AS ver_naming
       FROM tasks t
      WHERE t.id = $1::uuid
      FOR UPDATE`,
    [taskId],
  );
  const t = rowRes.rows[0];
  if (!t) {
    return { implementerCleared: false, shepherdCleared: false, verifierCleared: false, profilesCleared: 0, namingsDeleted: 0 };
  }

  const clearImpl = wantImpl && (Boolean(t.impl_is_conn) || Boolean(t.impl_naming));
  const clearShep = wantShep && Boolean(t.shep_is_conn);
  const clearVer = wantVer && Boolean(t.ver_is_conn);

  let implementerCleared = false;
  let shepherdCleared = false;
  let verifierCleared = false;

  if (clearImpl && (Boolean(t.impl_is_conn) || t.execution_warrant_id !== null)) {
    await accessVehicleService.detach(client, taskId, options.actor, options.reason);
    await client.query(
      `UPDATE tasks
          SET execution_service_id = NULL,
              execution_profile = NULL,
              execution_descriptor_version = NULL,
              execution_warrant_id = NULL
        WHERE id = $1::uuid`,
      [taskId],
    );
    implementerCleared = true;
  }

  if (clearShep) {
    await accessVehicleService.detachRole(client, taskId, 'shepherd', options.actor, options.reason);
    await client.query(
      `UPDATE tasks
          SET shepherd_principal_id = NULL,
              shepherd_source = NULL
        WHERE id = $1::uuid`,
      [taskId],
    );
    shepherdCleared = true;
  }

  if (clearVer) {
    await accessVehicleService.detachRole(client, taskId, 'verifier', options.actor, options.reason);
    await client.query(
      `UPDATE tasks
          SET verifier_principal_id = NULL,
              verifier_source = NULL
        WHERE id = $1::uuid`,
      [taskId],
    );
    verifierCleared = true;
  }

  // Preserve model, effort, personality_id; clear only Connector, unit, options, parameters.
  let profilesCleared = 0;
  if (profileRoles.length > 0) {
    const profRes = await client.query(
      `UPDATE task_role_profiles trp
          SET service_id = NULL,
              descriptor_version = NULL,
              unit_ref = NULL,
              unit_inputs = '{}'::jsonb,
              options = '{}'::jsonb,
              parameters = '{}'::jsonb,
              -- card ad038133 round 2 (B4): the Warrant goes with the Connector it was held by.
              warrant_id = NULL,
              set_by_principal_id = $3::uuid,
              revision = gen_random_uuid(),
              updated_at = NOW()
        WHERE trp.task_id = $1::uuid
          AND trp.role = ANY($2::text[])
          AND (
            EXISTS (SELECT 1 FROM services s WHERE s.id = trp.service_id AND s.kind IN ('connector', 'gateway'))
            OR (trp.role = 'shepherd' AND $4::boolean)
            OR (trp.role = 'verifier' AND $5::boolean)
            OR (trp.role = 'implementer' AND $6::boolean)
          )
          AND (
            trp.service_id IS NOT NULL
            OR trp.descriptor_version IS NOT NULL
            OR trp.unit_ref IS NOT NULL
            OR trp.unit_inputs <> '{}'::jsonb
            OR trp.options <> '{}'::jsonb
            OR trp.parameters <> '{}'::jsonb
            OR trp.warrant_id IS NOT NULL
          )
       RETURNING trp.role`,
      [taskId, [...profileRoles], options.actor.principalId ?? null, clearShep, clearVer, clearImpl],
    );
    profilesCleared = profRes.rowCount ?? 0;
  }

  const delNamingRes = await client.query(
    `DELETE FROM task_role_namings
      WHERE target_type = 'task'
        AND target_id = $1::uuid
        AND role = ANY($2::text[])`,
    [taskId, [...namingRoles]],
  );
  const namingsDeleted = delNamingRes.rowCount ?? 0;

  for (const role of namingRoles) {
    await connectorSelectabilityService.supersedePendingProposals(client, {
      targetType: 'task',
      targetId: taskId,
      role,
      actor: options.actor,
    });
  }

  if (
    options.auditAction
    && (implementerCleared || shepherdCleared || verifierCleared || profilesCleared > 0 || namingsDeleted > 0)
  ) {
    await auditService.record(
      {
        action: options.auditAction,
        actor: options.actor,
        resourceType: 'task',
        resourceId: taskId,
        metadata: {
          implementerCleared,
          shepherdCleared,
          verifierCleared,
          profilesCleared,
          namingsDeleted,
          reason: options.reason,
        },
      },
      client,
    );
  }

  return { implementerCleared, shepherdCleared, verifierCleared, profilesCleared, namingsDeleted };
}

/**
 * Clears Connector/Gateway namings, execution profile, pinned descriptor version,
 * attached Warrant/vehicle links, and role-profile Connector fields for one Task
 * inside an active transaction, while preserving person roles and model/effort/personality.
 */
async function clearConnectorNamingsForTaskTx(
  client: PoolClient,
  taskId: string,
  options: {
    actor: AuditActor;
    reason: string;
    preserveImplementer?: boolean;
    preserveImplementerProfile?: boolean;
    auditAction?: string | null;
  },
): Promise<TaskReopenClearResult> {
  const preserveImpl = Boolean(options.preserveImplementer);
  const profileRoles: Array<'implementer' | 'shepherd' | 'verifier'> = ['shepherd', 'verifier'];
  if (!options.preserveImplementerProfile && !preserveImpl) profileRoles.push('implementer');
  const namingRoles: Array<'implementer' | 'shepherd' | 'verifier'> = ['shepherd', 'verifier'];
  if (!preserveImpl) namingRoles.push('implementer');
  return clearConnectorRolesOnTaskTx(client, taskId, profileRoles, namingRoles, {
    actor: options.actor,
    reason: options.reason,
    auditAction: options.auditAction,
  });
}

/**
 * Clears one failing Connector role naming (column/warrant/role profile/naming row/pending proposals)
 * on an open Task inside an active transaction (used by SD-C3 enforcement switch-on).
 */
export async function clearConnectorNamingForTaskRoleTx(
  client: PoolClient,
  taskId: string,
  role: 'implementer' | 'shepherd' | 'verifier',
  options: {
    actor: AuditActor;
    reason: string;
  },
): Promise<TaskReopenClearResult> {
  return clearConnectorRolesOnTaskTx(client, taskId, [role], [role], {
    actor: options.actor,
    reason: options.reason,
    auditAction: null,
  });
}

const CLEAR_DEFAULT_COL_SQL = {
  'project:shepherd': `UPDATE projects o SET default_shepherd_principal_id = NULL, revision = gen_random_uuid() FROM services s WHERE o.id = $1::uuid AND s.principal_id = o.default_shepherd_principal_id AND s.kind IN ('connector', 'gateway')`,
  'project:verifier': `UPDATE projects o SET default_verifier_principal_id = NULL, revision = gen_random_uuid() FROM services s WHERE o.id = $1::uuid AND s.principal_id = o.default_verifier_principal_id AND s.kind IN ('connector', 'gateway')`,
  'phase:shepherd': `UPDATE phases o SET default_shepherd_principal_id = NULL, revision = gen_random_uuid() FROM services s WHERE o.id = $1::uuid AND s.principal_id = o.default_shepherd_principal_id AND s.kind IN ('connector', 'gateway')`,
  'phase:verifier': `UPDATE phases o SET default_verifier_principal_id = NULL, revision = gen_random_uuid() FROM services s WHERE o.id = $1::uuid AND s.principal_id = o.default_verifier_principal_id AND s.kind IN ('connector', 'gateway')`,
} as const;

/**
 * Clears one failing Connector role default on a Project or Phase inside an active
 * transaction (preserving model/effort/personality in `scope_default_role_profiles`).
 */
export async function clearDefaultConnectorRoleTx(
  client: PoolClient,
  targetType: 'project' | 'phase',
  targetId: string,
  role: 'implementer' | 'shepherd' | 'verifier',
  actor: AuditActor,
): Promise<void> {
  if (role === 'shepherd' || role === 'verifier') {
    const key = `${targetType}:${role}` as keyof typeof CLEAR_DEFAULT_COL_SQL;
    await client.query(CLEAR_DEFAULT_COL_SQL[key], [targetId]);
  }
  await client.query(
    `UPDATE scope_default_role_profiles sdp
        SET service_id = NULL,
            descriptor_version = NULL,
            unit_ref = NULL,
            unit_inputs = '{}'::jsonb,
            options = '{}'::jsonb,
            parameters = '{}'::jsonb,
            updated_by_principal_id = $4::uuid,
            updated_at = NOW()
      WHERE sdp.scope_type = $1
        AND sdp.scope_id = $2::uuid
        AND sdp.role = $3
        AND (
          EXISTS (SELECT 1 FROM services s WHERE s.id = sdp.service_id AND s.kind IN ('connector', 'gateway'))
          OR sdp.service_id IS NOT NULL
        )`,
    [targetType, targetId, role, actor.principalId ?? null],
  );
  await client.query(
    `DELETE FROM task_role_namings
      WHERE target_type = $1 AND target_id = $2::uuid AND role = $3`,
    [targetType, targetId, role],
  );
  await connectorSelectabilityService.supersedePendingProposals(client, {
    targetType,
    targetId,
    role,
    actor,
  });
}

export class ConnectorSelectabilityClearingService {
  /**
   * Amendment 1 §1 reopen rule: when a closed Task (`completed` or `archived`)
   * transitions back to an open status, clear all old Connector namings on that
   * Task while preserving person roles and model/effort/personality values.
   */
  async clearTaskConnectorNamingsOnReopen(
    client: PoolClient,
    taskId: string,
    options: {
      actor: AuditActor;
      preserveImplementer?: boolean;
      preserveImplementerProfile?: boolean;
    },
  ): Promise<TaskReopenClearResult> {
    return clearConnectorNamingsForTaskTx(client, taskId, {
      actor: options.actor,
      reason: 'SD-C2b (Amendment 1): cleared old Connector namings on Task reopen',
      preserveImplementer: options.preserveImplementer,
      preserveImplementerProfile: options.preserveImplementerProfile,
      auditAction: 'task.connector_namings_cleared_on_reopen',
    });
  }

  /**
   * Read-only preflight counts and run-in-progress list for SD-C2b clearing.
   */
  async preflightConnectorClearing(q: Queryable): Promise<ClearingPreflightReport> {
    const [
      openTasksWithConnectorShepherd,
      openTasksWithConnectorVerifier,
      openTasksWithConnectorWorker,
      openTaskRoleProfilesWithConnector,
      projectsWithConnectorDefaultShepherd,
      projectsWithConnectorDefaultVerifier,
      phasesWithConnectorDefaultShepherd,
      phasesWithConnectorDefaultVerifier,
      scopeDefaultRoleProfilesWithConnector,
      openTaskNamingRows,
      defaultNamingRows,
      closedTasksWithConnectorShepherd,
      closedTasksWithConnectorVerifier,
      closedTasksWithConnectorWorker,
      closedTaskNamingRows,
    ] = await Promise.all([
      queryCount(
        q,
        `SELECT COUNT(*)::int AS c FROM tasks t
           JOIN services s ON s.principal_id = t.shepherd_principal_id AND s.kind IN ('connector', 'gateway')
          WHERE ${OPEN_TASK_PREDICATE}`,
      ),
      queryCount(
        q,
        `SELECT COUNT(*)::int AS c FROM tasks t
           JOIN services s ON s.principal_id = t.verifier_principal_id AND s.kind IN ('connector', 'gateway')
          WHERE ${OPEN_TASK_PREDICATE}`,
      ),
      queryCount(
        q,
        `SELECT COUNT(*)::int AS c FROM tasks t
           JOIN services s ON s.id = t.execution_service_id AND s.kind IN ('connector', 'gateway')
          WHERE ${OPEN_TASK_PREDICATE}`,
      ),
      queryCount(
        q,
        `SELECT COUNT(*)::int AS c FROM task_role_profiles trp
           JOIN tasks t ON t.id = trp.task_id
           JOIN services s ON s.id = trp.service_id AND s.kind IN ('connector', 'gateway')
          WHERE ${OPEN_TASK_PREDICATE}`,
      ),
      queryCount(
        q,
        `SELECT COUNT(*)::int AS c FROM projects p
           JOIN services s ON s.principal_id = p.default_shepherd_principal_id AND s.kind IN ('connector', 'gateway')`,
      ),
      queryCount(
        q,
        `SELECT COUNT(*)::int AS c FROM projects p
           JOIN services s ON s.principal_id = p.default_verifier_principal_id AND s.kind IN ('connector', 'gateway')`,
      ),
      queryCount(
        q,
        `SELECT COUNT(*)::int AS c FROM phases ph
           JOIN services s ON s.principal_id = ph.default_shepherd_principal_id AND s.kind IN ('connector', 'gateway')`,
      ),
      queryCount(
        q,
        `SELECT COUNT(*)::int AS c FROM phases ph
           JOIN services s ON s.principal_id = ph.default_verifier_principal_id AND s.kind IN ('connector', 'gateway')`,
      ),
      queryCount(
        q,
        `SELECT COUNT(*)::int AS c FROM scope_default_role_profiles sdp
           JOIN services s ON s.id = sdp.service_id AND s.kind IN ('connector', 'gateway')`,
      ),
      queryCount(
        q,
        `SELECT COUNT(*)::int AS c FROM task_role_namings trn
           JOIN tasks t ON t.id = trn.target_id
          WHERE trn.target_type = 'task' AND ${OPEN_TASK_PREDICATE}`,
      ),
      queryCount(
        q,
        `SELECT COUNT(*)::int AS c FROM task_role_namings WHERE target_type IN ('project', 'phase')`,
      ),
      queryCount(
        q,
        `SELECT COUNT(*)::int AS c FROM tasks t
           JOIN services s ON s.principal_id = t.shepherd_principal_id AND s.kind IN ('connector', 'gateway')
          WHERE ${CLOSED_TASK_PREDICATE}`,
      ),
      queryCount(
        q,
        `SELECT COUNT(*)::int AS c FROM tasks t
           JOIN services s ON s.principal_id = t.verifier_principal_id AND s.kind IN ('connector', 'gateway')
          WHERE ${CLOSED_TASK_PREDICATE}`,
      ),
      queryCount(
        q,
        `SELECT COUNT(*)::int AS c FROM tasks t
           JOIN services s ON s.id = t.execution_service_id AND s.kind IN ('connector', 'gateway')
          WHERE ${CLOSED_TASK_PREDICATE}`,
      ),
      queryCount(
        q,
        `SELECT COUNT(*)::int AS c FROM task_role_namings trn
           JOIN tasks t ON t.id = trn.target_id
          WHERE trn.target_type = 'task' AND ${CLOSED_TASK_PREDICATE}`,
      ),
    ]);

    const runningRes = await q.query(
      `SELECT t.id::text AS id,
              t.title,
              t.status,
              CASE
                WHEN EXISTS (SELECT 1 FROM task_native_executions tne WHERE tne.task_id = t.id AND tne.state IN ('opened', 'launch_authorized', 'running', 'uncertain', 'ownership_lost'))
                  THEN 'active_native_execution'
                WHEN EXISTS (SELECT 1 FROM task_execution_leases tel WHERE tel.task_id = t.id AND tel.status = 'active')
                  THEN 'active_orchestration_lease'
                ELSE 'active_claim'
              END AS reason
         FROM tasks t
        WHERE ${OPEN_TASK_PREDICATE}
          AND ${TASK_HAS_CONNECTOR_PREDICATE}
          AND ${RUN_IN_PROGRESS_PREDICATE}
        ORDER BY t.id`,
    );

    const clearableRes = await q.query(
      `SELECT t.id::text AS id
         FROM tasks t
        WHERE ${OPEN_TASK_PREDICATE}
          AND ${TASK_HAS_CONNECTOR_PREDICATE}
          AND NOT (${RUN_IN_PROGRESS_PREDICATE})
        ORDER BY t.id`,
    );

    const tasksWithRunInProgress: RunningTaskRef[] = runningRes.rows.map((r) => ({
      id: String(r.id),
      title: String(r.title),
      status: String(r.status),
      reason: String(r.reason),
    }));
    const clearableOpenTaskIds = clearableRes.rows.map((r) => String(r.id));

    return {
      counts: {
        openTasksWithConnectorShepherd,
        openTasksWithConnectorVerifier,
        openTasksWithConnectorWorker,
        openTaskRoleProfilesWithConnector,
        projectsWithConnectorDefaultShepherd,
        projectsWithConnectorDefaultVerifier,
        phasesWithConnectorDefaultShepherd,
        phasesWithConnectorDefaultVerifier,
        scopeDefaultRoleProfilesWithConnector,
        openTaskNamingRows,
        defaultNamingRows,
        closedTasksWithConnectorShepherd,
        closedTasksWithConnectorVerifier,
        closedTasksWithConnectorWorker,
        closedTaskNamingRows,
        clearableOpenTasksCount: clearableOpenTaskIds.length,
        runInProgressCount: tasksWithRunInProgress.length,
      },
      tasksWithRunInProgress,
      clearableOpenTaskIds,
    };
  }

  /**
   * Executes the reviewed SD-C2b clearing inside the caller's transaction.
   * Requires explicit owner-word confirmation token; never runs automatically.
   * Skips open Tasks with a run in progress and never modifies closed Tasks.
   */
  async executeConnectorClearing(
    client: PoolClient,
    options: {
      actor: AuditActor;
      confirmExplicitWord: string;
      onlyTaskIds?: readonly string[];
    },
  ): Promise<{
    before: ClearingPreflightReport;
    after: ClearingPreflightReport;
    clearedTaskIds: string[];
    clearedDefaultProjectIds: string[];
    clearedDefaultPhaseIds: string[];
    skippedRunInProgress: RunningTaskRef[];
  }> {
    if (options.confirmExplicitWord !== SD_C2B_CONFIRM_TOKEN) {
      throw new Error('Explicit owner-word confirmation token is required for SD-C2b clearing');
    }

    const before = await this.preflightConnectorClearing(client);
    const filterSet = options.onlyTaskIds && options.onlyTaskIds.length > 0
      ? new Set(options.onlyTaskIds.map((id) => id.toLowerCase()))
      : null;

    const targetTaskIds = filterSet
      ? before.clearableOpenTaskIds.filter((id) => filterSet.has(id.toLowerCase()))
      : before.clearableOpenTaskIds;

    const clearedTaskIds: string[] = [];
    for (const taskId of targetTaskIds) {
      const checkRes = await client.query(
        `SELECT 1 FROM tasks t
          WHERE t.id = $1::uuid
            AND ${OPEN_TASK_PREDICATE}
            AND NOT (${RUN_IN_PROGRESS_PREDICATE})`,
        [taskId],
      );
      if (checkRes.rows.length === 0) continue;
      await clearConnectorNamingsForTaskTx(client, taskId, {
        actor: options.actor,
        reason: 'SD-C2b (E1337/E1338): one-time clearing of existing Connector namings',
        auditAction: null,
      });
      clearedTaskIds.push(taskId);
    }

    const clearedDefaultProjectIds: string[] = [];
    const clearedDefaultPhaseIds: string[] = [];
    if (!filterSet) {
      const projShep = await client.query(
        `UPDATE projects p
            SET default_shepherd_principal_id = NULL
           FROM services s
          WHERE s.principal_id = p.default_shepherd_principal_id
            AND s.kind IN ('connector', 'gateway')
         RETURNING p.id::text AS id`,
      );
      const projVer = await client.query(
        `UPDATE projects p
            SET default_verifier_principal_id = NULL
           FROM services s
          WHERE s.principal_id = p.default_verifier_principal_id
            AND s.kind IN ('connector', 'gateway')
         RETURNING p.id::text AS id`,
      );
      const phaseShep = await client.query(
        `UPDATE phases ph
            SET default_shepherd_principal_id = NULL
           FROM services s
          WHERE s.principal_id = ph.default_shepherd_principal_id
            AND s.kind IN ('connector', 'gateway')
         RETURNING ph.id::text AS id`,
      );
      const phaseVer = await client.query(
        `UPDATE phases ph
            SET default_verifier_principal_id = NULL
           FROM services s
          WHERE s.principal_id = ph.default_verifier_principal_id
            AND s.kind IN ('connector', 'gateway')
         RETURNING ph.id::text AS id`,
      );

      for (const r of [...projShep.rows, ...projVer.rows]) {
        const pid = String(r.id);
        if (!clearedDefaultProjectIds.includes(pid)) clearedDefaultProjectIds.push(pid);
      }
      for (const r of [...phaseShep.rows, ...phaseVer.rows]) {
        const phid = String(r.id);
        if (!clearedDefaultPhaseIds.includes(phid)) clearedDefaultPhaseIds.push(phid);
      }

      await client.query(
        `UPDATE scope_default_role_profiles sdp
            SET service_id = NULL,
                descriptor_version = NULL,
                unit_ref = NULL,
                unit_inputs = '{}'::jsonb,
                options = '{}'::jsonb,
                parameters = '{}'::jsonb,
                updated_by_principal_id = $1::uuid,
                updated_at = NOW()
          WHERE EXISTS (SELECT 1 FROM services s WHERE s.id = sdp.service_id AND s.kind IN ('connector', 'gateway'))
             OR (sdp.scope_type = 'project' AND sdp.scope_id = ANY($2::uuid[]))
             OR (sdp.scope_type = 'phase' AND sdp.scope_id = ANY($3::uuid[]))`,
        [options.actor.principalId ?? null, clearedDefaultProjectIds, clearedDefaultPhaseIds],
      );

      const defaultTargets = await client.query(
        `DELETE FROM task_role_namings
          WHERE target_type IN ('project', 'phase')
         RETURNING target_type, target_id::text AS target_id, role`,
      );
      for (const row of defaultTargets.rows) {
        await connectorSelectabilityService.supersedePendingProposals(client, {
          targetType: row.target_type,
          targetId: String(row.target_id),
          role: row.role,
          actor: options.actor,
        });
      }
      for (const pid of clearedDefaultProjectIds) {
        for (const role of ['shepherd', 'verifier'] as const) {
          await connectorSelectabilityService.supersedePendingProposals(client, {
            targetType: 'project',
            targetId: pid,
            role,
            actor: options.actor,
          });
        }
      }
      for (const phid of clearedDefaultPhaseIds) {
        for (const role of ['shepherd', 'verifier'] as const) {
          await connectorSelectabilityService.supersedePendingProposals(client, {
            targetType: 'phase',
            targetId: phid,
            role,
            actor: options.actor,
          });
        }
      }
    }

    const after = await this.preflightConnectorClearing(client);
    if (after.counts.closedTaskNamingRows !== before.counts.closedTaskNamingRows) {
      throw new Error('SD-C2b invariant violation: closed task naming count changed during clearing');
    }

    await auditService.record(
      {
        action: 'connector_namings.clearing_executed',
        actor: options.actor,
        resourceType: 'system',
        resourceId: 'sd-c2b-clearing',
        metadata: {
          before: before.counts,
          after: after.counts,
          clearedTaskCount: clearedTaskIds.length,
          clearedDefaultProjectCount: clearedDefaultProjectIds.length,
          clearedDefaultPhaseCount: clearedDefaultPhaseIds.length,
          skippedRunInProgress: before.tasksWithRunInProgress.map((t) => ({ id: t.id, reason: t.reason })),
        },
      },
      client,
    );

    return {
      before,
      after,
      clearedTaskIds,
      clearedDefaultProjectIds,
      clearedDefaultPhaseIds,
      skippedRunInProgress: before.tasksWithRunInProgress,
    };
  }
}

export const connectorSelectabilityClearingService = new ConnectorSelectabilityClearingService();
