/**
 * The chain guard G(Task) and the `verifier-agent` arm as SQL (universal
 * harness connector design, section 6.8; owner rulings E462, E1032, E1057,
 * E1086, E1113; TRM v1.4). Pure text, no imports: the authorization
 * predicate, verification-mode service, and wake service read the SAME
 * fragments.
 */
const UUID_PATTERN = '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';

/**
 * Instant migration `214_task_role_model.sql` was applied (the ledger stamp).
 * `NULL` when the ledger has no such row, so no row is ever treated as pre-214
 * on a database that never carried the column default.
 */
const MIGRATION_214_EXECUTED_AT_SQL = `(SELECT m214.executed_at FROM schema_migrations m214
     WHERE m214.name = '214_task_role_model.sql' LIMIT 1)`;

/**
 * A `task_stream_entries` row (alias `alias`) the guard may trust as written by
 * the server: either a post-214 server path (`server_written = TRUE`) or a row
 * that existed BEFORE migration 214 added the column (`server_written` is
 * `FALSE` only because of the column default). Pre-214 claim and finish rows
 * must keep counting toward the chain guard G(Task) and the (B1) "every
 * claimant/finisher" check, or a Connector that worked a Task directly before
 * 214 could verify it afterwards. Post-214 rows with `server_written = FALSE`
 * (client-authored) never count.
 */
export function selectionArmSqlByExpr(
  taskIdExpr: string,
  role: 'implementer' | 'shepherd' | 'verifier',
  principalExpr: string,
): string {
  return `(
    NOT COALESCE((SELECT connector_selectability_enforced FROM connector_selectability_settings WHERE id = TRUE), FALSE)
    OR ${principalExpr} IS NULL
    OR NOT EXISTS (
      SELECT 1 FROM services sv_chk
       WHERE sv_chk.principal_id = ${principalExpr}
         AND sv_chk.kind IN ('connector', 'gateway')
    )
    OR EXISTS (
      SELECT 1
        FROM task_role_namings trn
        JOIN services sv_named ON sv_named.id = trn.service_id
       WHERE trn.target_type = 'task'
         AND trn.target_id = ${taskIdExpr}
         AND trn.role = '${role}'
         AND sv_named.principal_id = ${principalExpr}
         AND sv_named.kind IN ('connector', 'gateway')
         AND trn.basis <> 'legacy'
         AND (
           (trn.basis = 'shared' AND sv_named.selectability = 'shared')
           OR (trn.basis = 'approved' AND trn.approval_id IS NOT NULL AND EXISTS (
             SELECT 1 FROM approvals ap_sel
              WHERE ap_sel.id = trn.approval_id
                AND ap_sel.target_type = 'task.connector_selection'
                AND ap_sel.status = 'approved'
                AND ap_sel.reverted_at IS NULL
           ))
           OR (trn.basis = 'owner' AND trn.named_by_principal_id IS NOT NULL AND EXISTS (
             WITH RECURSIVE caller_up AS (
               SELECT id, kind, parent_principal_id, 0 AS d FROM principals WHERE id = trn.named_by_principal_id
               UNION ALL
               SELECT sel_p.id, sel_p.kind, sel_p.parent_principal_id, caller_up.d + 1 FROM principals sel_p JOIN caller_up ON sel_p.id = caller_up.parent_principal_id WHERE caller_up.d < 12
             ),
             svc_up AS (
               SELECT id, kind, parent_principal_id, 0 AS d FROM principals WHERE id = sv_named.principal_id
               UNION ALL
               SELECT sel_p.id, sel_p.kind, sel_p.parent_principal_id, svc_up.d + 1 FROM principals sel_p JOIN svc_up ON sel_p.id = svc_up.parent_principal_id WHERE svc_up.d < 12
             )
             SELECT 1
               FROM caller_up cu, svc_up su
              WHERE cu.parent_principal_id IS NULL
                AND su.parent_principal_id IS NULL
                AND cu.kind = 'human'
                AND su.kind = 'human'
                AND cu.id = su.id
           ))
           OR (trn.basis = 'admin' AND sv_named.principal_id IS NOT NULL AND NOT EXISTS (
             WITH RECURSIVE svc_up AS (
               SELECT id, kind, parent_principal_id, 0 AS d FROM principals WHERE id = sv_named.principal_id
               UNION ALL
               SELECT sel_p.id, sel_p.kind, sel_p.parent_principal_id, svc_up.d + 1 FROM principals sel_p JOIN svc_up ON sel_p.id = svc_up.parent_principal_id WHERE svc_up.d < 12
             )
             SELECT 1 FROM svc_up WHERE parent_principal_id IS NULL AND kind = 'human'
           ))
         )
    )
  )`;
}

/**
 * The same re-check for an ACTING Agent's role arm (`shepherd-agent`,
 * `verifier-agent`), decided ONCE per statement on the Agent's bound Task
 * (card 9b761f09): `selectionArmSqlByExpr` on the bound Task's current holder
 * of `role`, never correlated with the outer Task row. Those arms admit the
 * bound Task alone, so on the only row they admit this equals the per-row
 * re-check on that row's holder; rendered per row, it added a correlated
 * subplan to every Agent's board list.
 */
export function boundTaskSelectionArmSql(principal: string, role: 'shepherd' | 'verifier'): string {
  const holder = role === 'shepherd' ? 'sel_bt.shepherd_principal_id' : 'sel_bt.verifier_principal_id';
  return `EXISTS (SELECT 1 FROM principals sel_ba JOIN tasks sel_bt ON sel_bt.id = sel_ba.bound_task_id
     WHERE sel_ba.id = ${principal}
       AND ${selectionArmSqlByExpr('sel_bt.id', role, holder)})`;
}

export function serverOrPre214RowSql(alias: string): string {
  return `(${alias}.server_written = TRUE OR ${alias}.created_at < ${MIGRATION_214_EXECUTED_AT_SQL})`;
}

/**
 * Actors/principals who moved `taskId` into `'review'` for the current review
 * round (`tasks.status = 'review'`), derived strictly from server-written rows
 * (`task_stream_entries.server_written = TRUE` and `feed_events`).
 */
export function currentRoundReviewMoversSql(taskId: string): string {
  return `(
    SELECT g_mv.author_principal_id AS id
      FROM (
        SELECT e.author_principal_id
          FROM task_stream_entries e
          JOIN tasks t_cur ON t_cur.id = e.task_id
         WHERE e.task_id = ${taskId} AND t_cur.status = 'review'
           AND e.event_type = 'task.transitioned' AND e.provenance = 'system'
           AND e.server_written = TRUE AND e.metadata->>'to' = 'review'
         ORDER BY e.stream_offset DESC LIMIT 1
      ) g_mv WHERE g_mv.author_principal_id IS NOT NULL
    UNION
    SELECT g_fe.actor_principal_id AS id
      FROM (
        SELECT fe.actor_principal_id
          FROM feed_events fe
          JOIN tasks t_cur ON t_cur.id = fe.object_id
         WHERE fe.object_type = 'task' AND fe.object_id = ${taskId}
           AND t_cur.status = 'review'
           AND fe.name IN ('task.created', 'task.updated')
           AND fe.payload->>'status' = 'review'
         ORDER BY fe.cursor DESC LIMIT 1
      ) g_fe WHERE g_fe.actor_principal_id IS NOT NULL
  )`;
}

/**
 * G(Task) as ONE SQL subquery yielding `id`, for the Task whose id is the SQL
 * expression `taskId` (correlated: an outer column such as `t.id` is fine).
 * `extraSeeds`, when given, is a SQL expression of type uuid[] added to the
 * seeds (the finishing actor at finish time).
 */
export function guardedPrincipalsSql(taskId: string, extraSeeds?: string): string {
  return `(WITH RECURSIVE g_seed(id) AS (
      SELECT g_svc.principal_id FROM tasks g_t JOIN services g_svc ON g_svc.id = g_t.execution_service_id
       WHERE g_t.id = ${taskId}
      UNION SELECT g_t.owner_principal_id FROM tasks g_t WHERE g_t.id = ${taskId}
      UNION SELECT CASE WHEN g_e.metadata->>'assigneePrincipalId' ~ '${UUID_PATTERN}'
                        THEN (g_e.metadata->>'assigneePrincipalId')::uuid END
              FROM task_stream_entries g_e
             WHERE g_e.task_id = ${taskId} AND g_e.event_type = 'task.claimed'
               AND g_e.provenance = 'system' AND ${serverOrPre214RowSql('g_e')}
      UNION SELECT g_e.author_principal_id FROM task_stream_entries g_e
             WHERE g_e.task_id = ${taskId} AND g_e.event_type = 'handover.finish'
               AND g_e.provenance = 'authored' AND ${serverOrPre214RowSql('g_e')}
      UNION SELECT g_a.id FROM principals g_a
             WHERE g_a.kind = 'agent' AND g_a.bound_task_id = ${taskId} AND g_a.bound_task_role = 'implementer'
      UNION SELECT id FROM ${currentRoundReviewMoversSql(taskId)} g_cur_mover
      ${extraSeeds ? `UNION SELECT unnest(${extraSeeds})` : ''}
    ), g_up(id) AS (
      SELECT id FROM g_seed WHERE id IS NOT NULL
      UNION SELECT g_p.parent_principal_id FROM principals g_p JOIN g_up ON g_p.id = g_up.id
             WHERE g_p.parent_principal_id IS NOT NULL
    ), g_down(id) AS (
      SELECT id FROM g_seed WHERE id IS NOT NULL
      UNION SELECT g_c.id FROM principals g_c JOIN g_down ON g_c.parent_principal_id = g_down.id
             WHERE NOT (g_c.kind = 'agent' AND g_c.bound_task_id = ${taskId} AND g_c.bound_task_role = 'verifier')
    )
    SELECT g_m.id FROM (SELECT id FROM g_up UNION SELECT id FROM g_down) g_ids
      JOIN principals g_m ON g_m.id = g_ids.id
     WHERE g_m.kind <> 'human')`;
}

/**
 * The exact Verifier is guarded when it is a non-human in G(Task), OR when
 * it (human or non-human, E1113) moved the Task into 'review' for the
 * current review round.
 */
export function exactVerifierGuardedSql(taskId: string): string {
  return `EXISTS (SELECT 1 FROM tasks gv_t JOIN principals gv_p ON gv_p.id = gv_t.verifier_principal_id
     WHERE gv_t.id = ${taskId}
       AND ((gv_p.kind <> 'human' AND gv_p.id IN ${guardedPrincipalsSql(taskId)})
            OR gv_p.id IN ${currentRoundReviewMoversSql(taskId)}))`;
}

/**
 * Q8 B grandfathered Warrant scope predicate for `verifier` Agents:
 * new Warrants must carry `tasks:verify`, while pre-migration-214 Warrants
 * carrying `tasks:write` remain grandfathered until expiry/revocation.
 */
export function verifierWarrantScopeSql(warrantAlias: string): string {
  return `(${warrantAlias}.ceiling_scopes IS NULL
    OR ${warrantAlias}.ceiling_scopes ? 'tasks:verify'
    OR (${warrantAlias}.ceiling_scopes ? 'tasks:write'
        AND ${warrantAlias}.created_at < COALESCE(
          (SELECT executed_at FROM schema_migrations WHERE name = '214_task_role_model.sql' LIMIT 1),
          clock_timestamp()
        )))`;
}

/**
 * Shared (B1) + E1057 + E1086 + E1113 server-written current-review-round
 * predicate: allows a same-Connector verifier Agent (or wake signal to its
 * parent Connector) ONLY when the Task is in 'review', any current claimant is
 * a separate bound `implementer` Agent, the latest move into 'review' came from
 * a server-written `handover.finish` by a separate bound `implementer` Agent,
 * and EVERY server-written `task.claimed` and `handover.finish` row came from a
 * separate bound `implementer` Agent. Pre-214 claim/finish rows count against it
 * (`serverOrPre214RowSql`); pre-214 rows can never be the positive evidence (the
 * latest move into 'review' and its `handover.finish` must be `server_written`).
 */
/** Shared per-role-link Connector selectability check (shepherd/verifier). */
export function roleLinkSelectionAllowedSql(linkAlias: string, taskAlias: string): string {
  return `(
    NOT COALESCE((SELECT connector_selectability_enforced FROM connector_selectability_settings WHERE id = TRUE), FALSE)
    OR (${linkAlias}.role = 'shepherd' AND ${selectionArmSqlByExpr(`${linkAlias}.task_id`, 'shepherd', `${taskAlias}.shepherd_principal_id`)})
    OR (${linkAlias}.role = 'verifier' AND ${selectionArmSqlByExpr(`${linkAlias}.task_id`, 'verifier', `${taskAlias}.verifier_principal_id`)})
    OR ${linkAlias}.role NOT IN ('shepherd', 'verifier')
  )`;
}

export function roleGrantSelectionGateSql(
  resourceTypeExpr: string,
  resourceIdExpr: string,
  granteeIdsExpr: string,
): string {
  return `(
    NOT COALESCE((SELECT connector_selectability_enforced FROM connector_selectability_settings WHERE id = TRUE), FALSE)
    OR EXISTS (
      SELECT 1
        FROM access_vehicle_links sel_l
        JOIN grants sel_g ON sel_g.id = sel_l.target_id
        JOIN tasks sel_t ON sel_t.id = sel_l.task_id
       WHERE sel_l.vehicle_kind = 'role'
         AND sel_l.target_kind = 'grant'
         AND sel_t.status NOT IN ('completed', 'archived')
         AND sel_g.grantee_type = 'principal'
         AND sel_g.grantee_id = ANY(${granteeIdsExpr}::uuid[])
         AND sel_g.resource_type = ${resourceTypeExpr}
         AND sel_g.resource_id = ${resourceIdExpr}
         AND (sel_g.expires_at IS NULL OR sel_g.expires_at > clock_timestamp())
         AND (sel_l.expires_at IS NULL OR sel_l.expires_at > clock_timestamp())
         AND ${roleLinkSelectionAllowedSql('sel_l', 'sel_t')}
    )
  )`;
}

export function b1SameConnectorRoundSql(taskAlias: string, excludeAgentExpr?: string): string {
  const notVerifierAgent = (alias: string) => (excludeAgentExpr ? `AND ${alias}.id <> ${excludeAgentExpr}` : '');
  return `(${taskAlias}.status = 'review'
    AND (${taskAlias}.owner_principal_id IS NULL OR EXISTS (
      SELECT 1 FROM principals va_cur
       WHERE va_cur.id = ${taskAlias}.owner_principal_id
         AND va_cur.kind = 'agent' AND NOT va_cur.legacy_identity
         AND va_cur.bound_task_id = ${taskAlias}.id AND va_cur.bound_task_role = 'implementer'
         ${notVerifierAgent('va_cur')}
    ))
    AND EXISTS (
      SELECT 1
        FROM (
          SELECT e.id, e.stream_offset, e.metadata
            FROM task_stream_entries e
           WHERE e.task_id = ${taskAlias}.id
             AND e.event_type = 'task.transitioned'
             AND e.provenance = 'system'
             AND e.server_written = TRUE
             AND e.metadata->>'to' = 'review'
           ORDER BY e.stream_offset DESC
           LIMIT 1
        ) va_lr
        JOIN task_stream_entries va_fn_cur
          ON va_fn_cur.task_id = ${taskAlias}.id
         AND va_fn_cur.event_type = 'handover.finish'
         AND va_fn_cur.provenance = 'authored'
         AND va_fn_cur.server_written = TRUE
         AND (va_lr.metadata->>'authoredEntryId') ~ '${UUID_PATTERN}'
         AND va_fn_cur.id = (va_lr.metadata->>'authoredEntryId')::uuid
         AND va_fn_cur.stream_offset < va_lr.stream_offset
        JOIN principals va_fn_cura
          ON va_fn_cura.id = va_fn_cur.author_principal_id
       WHERE va_fn_cura.kind = 'agent' AND NOT va_fn_cura.legacy_identity
         AND va_fn_cura.bound_task_id = ${taskAlias}.id AND va_fn_cura.bound_task_role = 'implementer'
         ${notVerifierAgent('va_fn_cura')}
         AND va_fn_cur.stream_offset > COALESCE((
           SELECT MAX(prev_out.stream_offset)
             FROM task_stream_entries prev_out
            WHERE prev_out.task_id = ${taskAlias}.id
              AND prev_out.event_type = 'task.transitioned'
              AND prev_out.provenance = 'system'
              AND prev_out.server_written = TRUE
              AND COALESCE(prev_out.metadata->>'to', '') <> 'review'
              AND prev_out.stream_offset < va_lr.stream_offset
         ), 0)
    )
    AND NOT EXISTS (
      SELECT 1
        FROM (
          SELECT fe.name, fe.actor_principal_id
            FROM feed_events fe
           WHERE fe.object_type = 'task' AND fe.object_id = ${taskAlias}.id
             AND fe.payload->>'status' = 'review'
           ORDER BY fe.cursor DESC
           LIMIT 1
        ) va_lfe
       WHERE va_lfe.name <> 'task.updated'
          OR va_lfe.actor_principal_id IS NULL
          OR NOT EXISTS (
            SELECT 1 FROM principals va_fea
             WHERE va_fea.id = va_lfe.actor_principal_id
               AND va_fea.kind = 'agent' AND NOT va_fea.legacy_identity
               AND va_fea.bound_task_id = ${taskAlias}.id AND va_fea.bound_task_role = 'implementer'
               ${notVerifierAgent('va_fea')}
          )
    )
    AND NOT EXISTS (
      SELECT 1 FROM task_stream_entries va_cl
       WHERE va_cl.task_id = ${taskAlias}.id AND va_cl.event_type = 'task.claimed'
         AND va_cl.provenance = 'system' AND ${serverOrPre214RowSql('va_cl')}
         AND NOT (
           (va_cl.metadata->>'assigneePrincipalId') ~ '${UUID_PATTERN}'
           AND EXISTS (
             SELECT 1 FROM principals va_cla
              WHERE va_cla.id = (va_cl.metadata->>'assigneePrincipalId')::uuid
                AND va_cla.kind = 'agent' AND NOT va_cla.legacy_identity
                AND va_cla.bound_task_id = ${taskAlias}.id AND va_cla.bound_task_role = 'implementer'
                ${notVerifierAgent('va_cla')}
           )
         )
    )
    AND NOT EXISTS (
      SELECT 1 FROM task_stream_entries va_fn
       WHERE va_fn.task_id = ${taskAlias}.id AND va_fn.event_type = 'handover.finish'
         AND va_fn.provenance = 'authored' AND ${serverOrPre214RowSql('va_fn')}
         AND NOT (
           va_fn.author_principal_id IS NOT NULL
           AND EXISTS (
             SELECT 1 FROM principals va_fna
              WHERE va_fna.id = va_fn.author_principal_id
                AND va_fna.kind = 'agent' AND NOT va_fna.legacy_identity
                AND va_fna.bound_task_id = ${taskAlias}.id AND va_fna.bound_task_role = 'implementer'
                ${notVerifierAgent('va_fna')}
           )
         )
    ))`;
}

/** The `verifier-agent` arm for the acting principal `principal` (a SQL uuid expression). */
export function verifierAgentEligibleSql(taskId: string, principal: string): string {
  return `EXISTS (SELECT 1 FROM tasks va_t
       JOIN principals va_s ON va_s.id = va_t.verifier_principal_id
       JOIN principals va_a ON va_a.id = ${principal}
       JOIN warrants va_w ON va_w.id = va_a.minted_under_warrant_id
      WHERE va_t.id = ${taskId} AND NOT va_t.verification_none
        AND va_a.kind = 'agent' AND NOT va_a.legacy_identity AND va_a.status = 'active'
        AND va_a.bound_task_id = va_t.id AND va_a.bound_task_role = 'verifier'
        AND va_a.parent_principal_id = va_t.verifier_principal_id
        AND va_s.kind = 'service' AND va_s.status = 'active'
        AND va_w.status = 'active' AND (va_w.expires_at IS NULL OR va_w.expires_at > clock_timestamp())
        AND va_w.holder_principal_id = va_s.id
        AND ${verifierWarrantScopeSql('va_w')}
        AND va_a.id NOT IN ${guardedPrincipalsSql(taskId)}
        AND (va_s.id NOT IN ${guardedPrincipalsSql(taskId)}
             OR ${b1SameConnectorRoundSql('va_t', 'va_a.id')}))`;
}

/**
 * Wake `own_work` predicate for Connector `principalExpr` on Task `taskAlias`
 * (`t`): `TRUE` (suppress verify wake) unless `principalExpr` is outside
 * `G(Task)` OR is the Task's active service Verifier holding a live
 * verifier-capable Warrant while the Task satisfies the `(B1)` + `E1057` +
 * `E1086` server-written current-review-round predicate.
 */
export function connectorWakeOwnWorkSql(taskAlias: string, principalExpr: string): string {
  return `(
    (${principalExpr} IN ${guardedPrincipalsSql(`${taskAlias}.id`)} OR ${exactVerifierGuardedSql(`${taskAlias}.id`)})
    AND NOT (
      ${taskAlias}.verifier_principal_id = ${principalExpr}
      AND NOT ${taskAlias}.verification_none
      AND EXISTS (
        SELECT 1 FROM warrants cw_w
         WHERE cw_w.holder_principal_id = ${principalExpr}
           AND cw_w.status = 'active'
           AND (cw_w.expires_at IS NULL OR cw_w.expires_at > clock_timestamp())
           AND ${verifierWarrantScopeSql('cw_w')}
      )
      AND ${b1SameConnectorRoundSql(taskAlias)}
    )
  )`;
}

/**
 * TRM Shepherd execution delta v2 section 3.3: the Warrant scope predicate of a
 * `shepherd` Agent. Unlike `verifierWarrantScopeSql`, a NULL ceiling is
 * REFUSED: the ceiling must name `tasks:shepherd`.
 */
export function shepherdWarrantScopeSql(warrantAlias: string): string {
  return `(${warrantAlias}.ceiling_scopes IS NOT NULL AND ${warrantAlias}.ceiling_scopes ? 'tasks:shepherd')`;
}

/**
 * The `shepherd-agent` arm for the acting principal `principal` (a SQL uuid
 * expression), condition by condition the `verifier-agent` arm without
 * `verification_none` and the guard chain (Shepherd acts are not guard-chain
 * inputs, delta v2 section 0.3): a live non-legacy Agent bound to this Task as
 * `shepherd`, whose parent is the Task's CURRENT Shepherd, an active Connector,
 * minted under an active unexpired Warrant held by that Connector whose
 * ceiling names `tasks:shepherd`. Every condition is re-read on every request.
 */
export function shepherdAgentEligibleSql(taskId: string, principal: string): string {
  return `EXISTS (SELECT 1 FROM tasks sa_t
       JOIN principals sa_s ON sa_s.id = sa_t.shepherd_principal_id
       JOIN principals sa_a ON sa_a.id = ${principal}
       JOIN warrants sa_w ON sa_w.id = sa_a.minted_under_warrant_id
      WHERE sa_t.id = ${taskId}
        AND sa_a.kind = 'agent' AND NOT sa_a.legacy_identity AND sa_a.status = 'active'
        AND sa_a.bound_task_id = sa_t.id AND sa_a.bound_task_role = 'shepherd'
        AND sa_a.parent_principal_id = sa_t.shepherd_principal_id
        AND sa_s.kind = 'service' AND sa_s.status = 'active'
        AND sa_w.status = 'active' AND (sa_w.expires_at IS NULL OR sa_w.expires_at > clock_timestamp())
        AND sa_w.holder_principal_id = sa_s.id
        AND ${shepherdWarrantScopeSql('sa_w')})`;
}

/** The `shepherd-agent` arm as the predicate renders it: decided ONCE per statement on the acting Agent. */
export function shepherdAgentArmSql(taskId: string, principal: string): string {
  return `${taskId} IN (SELECT sa_x.bound_task_id FROM principals sa_x
     WHERE sa_x.id = ${principal} AND sa_x.bound_task_id IS NOT NULL
       AND ${shepherdAgentEligibleSql('sa_x.bound_task_id', principal)})`;
}

/**
 * The `verifier-agent` arm as the authorization predicate renders it, for a
 * Task id column such as `t.id` (card 9b761f09): the SAME rule as
 * `verifierAgentEligibleSql`, decided ONCE per statement instead of once per
 * Task row.
 */
export function verifierAgentArmSql(taskId: string, principal: string): string {
  return `${taskId} IN (SELECT va_x.bound_task_id FROM principals va_x
     WHERE va_x.id = ${principal} AND va_x.bound_task_id IS NOT NULL
       AND ${verifierAgentEligibleSql('va_x.bound_task_id', principal)})`;
}
