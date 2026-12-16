/**
 * CC-2 (card 82ac79c4, design §3.1 / §3.2 Q5 c): Sink-anchored census of EVERY SQL
 * write sink in `backend/src/` targeting any table holding the 11 sealed Task fields:
 * `tasks`, `subtasks`, `task_links`, `task_tags`, or `personalities`.
 *
 * A new or modified SQL writer targeting any of these tables fails the build until
 * classified here as one of:
 *   - CREATE_TASK: initial Task creation (TaskManagerDB.createTask)
 *   - Q5C_CANDIDATE / Q5C_HOOKED: Task content writer that knows its actor and must
 *     confirm ONLY the edited field(s) if already confirmed before (Q5 c)
 *   - FAIL_SAFE_NO_HOOK: catalog/system writer (e.g. PersonalityService) intentionally
 *     unhooked so consent records stay untouched and differing Tasks hold
 *   - DELETE_TASK: Task deletion cleanup
 *   - NON_SEALED_COLUMNS_ONLY: proved by SQL inspection to touch zero sealed columns
 */
import fs from 'fs';
import path from 'path';

const SRC_ROOT = path.resolve(__dirname, '..');

const WRITE_SINK_RX = /(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+(?:public\.)?(tasks|subtasks|task_links|task_tags|personalities)\b/i;

type SinkClass =
  | 'CREATE_TASK'
  | 'Q5C_HOOKED'
  | 'Q5C_CANDIDATE'
  | 'FAIL_SAFE_NO_HOOK'
  | 'DELETE_TASK'
  | 'NON_SEALED_COLUMNS_ONLY';

interface RegisteredSink {
  file: string;
  table: 'tasks' | 'subtasks' | 'task_links' | 'task_tags' | 'personalities';
  snippet: string;
  classification: SinkClass;
}

const SEALED_WRITER_SINK_REGISTER: readonly RegisteredSink[] = [
  // Direct route writer: POST /tasks/:id/notes
  {
    file: 'routes/tasks.ts',
    table: 'tasks',
    snippet: "`UPDATE tasks SET notes = COALESCE(notes, '') || $2, updated_at = NOW()",
    classification: 'Q5C_CANDIDATE',
  },
  // Non-sealed execution / access / ownership / review / telemetry / verification writers
  {
    file: 'services/AccessVehicleService.ts',
    table: 'tasks',
    snippet: '`UPDATE tasks SET execution_service_id = NULL, execution_profile = NULL,',
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    file: 'services/AccessVehicleService.ts',
    table: 'tasks',
    snippet: "if (terminal) await client.query('UPDATE tasks SET execution_warrant_id=NULL WHERE id=$1', [taskId]);",
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    file: 'services/AccessVehicleService.ts',
    table: 'tasks',
    snippet: 'await client.query(`UPDATE tasks SET execution_service_id=NULL, execution_profile=NULL,',
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    file: 'services/BlueprintProvenanceService.ts',
    table: 'subtasks',
    snippet: 'if (ids.tasks.length) await transaction.client.query(`UPDATE subtasks SET ${columns} WHERE task_id=ANY($1::uuid[])`, [ids.tasks,...values]);',
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    file: 'services/ConnectorSelectabilityClearingService.ts',
    table: 'tasks',
    snippet: '`UPDATE tasks',
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    file: 'services/ConnectorSelectabilityClearingService.ts',
    table: 'tasks',
    snippet: '`UPDATE tasks',
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    file: 'services/ConnectorSelectabilityClearingService.ts',
    table: 'tasks',
    snippet: '`UPDATE tasks',
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    // Card e8abb985 OL-2: a Task born armed whose role needs adjustment is created parked.
    file: 'services/ExecutionDriftService.ts',
    table: 'tasks',
    snippet: 'await q.query(`UPDATE tasks SET auto_start = FALSE WHERE id = $1::uuid`, [taskId]);',
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    file: 'services/GrantService.ts',
    table: 'tasks',
    snippet: "task: 'UPDATE tasks SET account_owner_principal_id=$2 WHERE id=$1 AND account_owner_principal_id IS NULL',",
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    // Runner identity S1 (card 7ad3f3f0): a retry keeps the invocation and moves its basis, chain and count.
    file: 'services/InvokerProvenance.ts',
    table: 'tasks',
    snippet: '`UPDATE tasks SET invoker_basis = $2, invoker_chain_principal_id = $3, invoker_retry_count = $4',
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    // Runner identity S1 (card 7ad3f3f0): the invoker and the armed snapshot, server-written beside the arm audit.
    file: 'services/InvokerProvenance.ts',
    table: 'tasks',
    snippet: '`UPDATE tasks SET invoker_principal_id = $2, invoker_basis = $3, invoker_chain_principal_id = $4,',
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    file: 'services/NativeExecutionService.ts',
    table: 'tasks',
    snippet: '`UPDATE tasks',
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  // Personality catalog writers (fail-safe: no Task-writer Q5 c hook; Personality edits hold affected Tasks)
  {
    file: 'services/PersonalityService.ts',
    table: 'personalities',
    snippet: '`INSERT INTO personalities',
    classification: 'FAIL_SAFE_NO_HOOK',
  },
  {
    file: 'services/PersonalityService.ts',
    table: 'personalities',
    snippet: "`UPDATE personalities SET ${sets.join(', ')}, updated_at = now()",
    classification: 'FAIL_SAFE_NO_HOOK',
  },
  {
    file: 'services/PersonalityService.ts',
    table: 'personalities',
    snippet: '`UPDATE personalities',
    classification: 'FAIL_SAFE_NO_HOOK',
  },
  {
    file: 'services/PersonalityService.ts',
    table: 'tasks',
    snippet: "const t = await client.query('UPDATE tasks SET personality_id = $1 WHERE personality_id = $2 RETURNING id, project_id, owner_principal_id', [winnerId, loserId]);",
    classification: 'FAIL_SAFE_NO_HOOK',
  },
  {
    file: 'services/PersonalityService.ts',
    table: 'personalities',
    snippet: '`UPDATE personalities',
    classification: 'FAIL_SAFE_NO_HOOK',
  },
  {
    file: 'services/PersonalityService.ts',
    table: 'personalities',
    snippet: '`INSERT INTO personalities',
    classification: 'FAIL_SAFE_NO_HOOK',
  },
  {
    file: 'services/PersonalityService.ts',
    table: 'personalities',
    snippet: "`UPDATE personalities SET ${sets.join(', ')}, updated_at = now()",
    classification: 'FAIL_SAFE_NO_HOOK',
  },
  {
    file: 'services/PersonalityService.ts',
    table: 'personalities',
    snippet: '`UPDATE personalities',
    classification: 'FAIL_SAFE_NO_HOOK',
  },
  {
    file: 'services/TaskAccessService.ts',
    table: 'tasks',
    snippet: '`UPDATE tasks SET restricted_access = $2, updated_at = NOW()',
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    file: 'services/TaskAccountOwnershipService.ts',
    table: 'tasks',
    snippet: 'const updated = await client.query(`UPDATE tasks SET account_owner_principal_id=$2, updated_at=clock_timestamp()',
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    file: 'services/TaskAccountOwnershipService.ts',
    table: 'tasks',
    snippet: 'const updated = await client.query(`UPDATE tasks SET account_owner_principal_id=$2, updated_at=clock_timestamp()',
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    file: 'services/TaskElementService.ts',
    table: 'tasks',
    snippet: "`UPDATE tasks SET status = 'review', updated_at = NOW() WHERE id = $1",
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    file: 'services/TaskElementService.ts',
    table: 'subtasks',
    snippet: "`UPDATE subtasks SET status = 'completed', completed_at = COALESCE(completed_at, NOW())",
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    file: 'services/TaskElementService.ts',
    table: 'tasks',
    snippet: "`UPDATE tasks SET status = 'completed', completed_at = COALESCE(completed_at, NOW()), updated_at = NOW()",
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  // TaskManagerDB
  {
    file: 'services/TaskManagerDB.ts',
    table: 'subtasks',
    snippet: '`UPDATE subtasks',
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    file: 'services/TaskManagerDB.ts',
    table: 'tasks',
    snippet: '? `UPDATE tasks SET possibly_stalled_at = NULL, possibly_stalled_reason = NULL, updated_at = NOW()`',
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    file: 'services/TaskManagerDB.ts',
    table: 'tasks',
    snippet: '`UPDATE tasks SET owner_principal_id = $2, intended_assignee_principal_id = NULL, possibly_stalled_at = NULL, possibly_stalled_reason = NULL, updated_at = NOW()',
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    file: 'services/TaskManagerDB.ts',
    table: 'tasks',
    snippet: 'UPDATE tasks SET owner_principal_id = NULL, updated_at = NOW()',
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    file: 'services/TaskManagerDB.ts',
    table: 'tasks',
    snippet: '`UPDATE tasks',
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    file: 'services/TaskManagerDB.ts',
    table: 'tasks',
    snippet: '`UPDATE tasks SET possibly_stalled_at = NULL, possibly_stalled_reason = NULL WHERE id = $1`,',
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    file: 'services/TaskManagerDB.ts',
    table: 'tasks',
    snippet: "`UPDATE tasks SET ${fields.join(', ')}, updated_at = NOW()",
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    file: 'services/TaskManagerDB.ts',
    table: 'tasks',
    snippet: '`UPDATE tasks SET verification_none = FALSE, verification_none_cleared_at = clock_timestamp(), updated_at = NOW()',
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    file: 'services/TaskManagerDB.ts',
    table: 'tasks',
    snippet: "await client.query('UPDATE tasks SET execution_warrant_id = NULL WHERE id = $1', [input.taskId]);",
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    file: 'services/TaskManagerDB.ts',
    table: 'tasks',
    snippet: "'UPDATE tasks SET execution_warrant_id = $1 WHERE id = $2',",
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    file: 'services/TaskManagerDB.ts',
    table: 'tasks',
    snippet: '`INSERT INTO tasks (',
    classification: 'CREATE_TASK',
  },
  {
    file: 'services/TaskManagerDB.ts',
    table: 'tasks',
    snippet: "await client.query('UPDATE tasks SET creator_principal_id = $2 WHERE id = $1', [taskId, actor.principalId]);",
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    file: 'services/TaskManagerDB.ts',
    table: 'tasks',
    snippet: "'UPDATE tasks SET shepherd_principal_id = $2, shepherd_source = $3 WHERE id = $1',",
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    file: 'services/TaskManagerDB.ts',
    table: 'subtasks',
    snippet: '`INSERT INTO subtasks (task_id, index, title, status, note, completed_at)',
    classification: 'CREATE_TASK',
  },
  {
    file: 'services/TaskManagerDB.ts',
    table: 'task_tags',
    snippet: '`INSERT INTO task_tags (task_id, tag) VALUES ($1, $2)',
    classification: 'CREATE_TASK',
  },
  {
    file: 'services/TaskManagerDB.ts',
    table: 'task_links',
    snippet: '`INSERT INTO task_links (task_id, type, title, url)',
    classification: 'CREATE_TASK',
  },
  {
    file: 'services/TaskManagerDB.ts',
    table: 'tasks',
    snippet: "await client.query('UPDATE tasks SET execution_warrant_id = $1 WHERE id = $2', [attached.warrantId, taskId]);",
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    file: 'services/TaskManagerDB.ts',
    table: 'tasks',
    snippet: "await client.query('UPDATE tasks SET intended_assignee_principal_id = $2 WHERE id = $1', [taskId, chosenWorkerPid]);",
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    file: 'services/TaskManagerDB.ts',
    table: 'tasks',
    snippet: '`UPDATE tasks',
    classification: 'CREATE_TASK',
  },
  {
    file: 'services/TaskManagerDB.ts',
    table: 'tasks',
    snippet: "await client.query('UPDATE tasks SET execution_warrant_id = $1 WHERE id = $2', [attached.warrantId, taskId]);",
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    file: 'services/TaskManagerDB.ts',
    table: 'tasks',
    snippet: "`UPDATE tasks SET ${fields.join(', ')} WHERE id = $${paramIndex}`,",
    classification: 'Q5C_CANDIDATE',
  },
  {
    file: 'services/TaskManagerDB.ts',
    table: 'subtasks',
    snippet: '`UPDATE subtasks',
    classification: 'Q5C_CANDIDATE',
  },
  {
    file: 'services/TaskManagerDB.ts',
    table: 'subtasks',
    snippet: '`UPDATE subtasks',
    classification: 'Q5C_CANDIDATE',
  },
  {
    file: 'services/TaskManagerDB.ts',
    table: 'subtasks',
    snippet: '`INSERT INTO subtasks (task_id, index, title, status, note, completed_at)',
    classification: 'Q5C_CANDIDATE',
  },
  {
    file: 'services/TaskManagerDB.ts',
    table: 'subtasks',
    snippet: "await client.query('DELETE FROM subtasks WHERE task_id = $1 AND id = ANY($2::int[])', [id, removedIds]);",
    classification: 'Q5C_CANDIDATE',
  },
  {
    file: 'services/TaskManagerDB.ts',
    table: 'task_tags',
    snippet: "await client.query('DELETE FROM task_tags WHERE task_id = $1', [id]);",
    classification: 'Q5C_CANDIDATE',
  },
  {
    file: 'services/TaskManagerDB.ts',
    table: 'task_tags',
    snippet: '`INSERT INTO task_tags (task_id, tag) VALUES ($1, $2)`,',
    classification: 'Q5C_CANDIDATE',
  },
  {
    file: 'services/TaskManagerDB.ts',
    table: 'task_links',
    snippet: "await client.query(`DELETE FROM task_links WHERE task_id = $1 AND type IS DISTINCT FROM 'report'`, [id]);",
    classification: 'Q5C_CANDIDATE',
  },
  {
    file: 'services/TaskManagerDB.ts',
    table: 'task_links',
    snippet: '`INSERT INTO task_links (task_id, type, title, url) VALUES ($1, $2, $3, $4)`,',
    classification: 'Q5C_CANDIDATE',
  },
  {
    file: 'services/TaskManagerDB.ts',
    table: 'tasks',
    snippet: '`UPDATE tasks SET execution_service_id = NULL, execution_profile = NULL,',
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    file: 'services/TaskManagerDB.ts',
    table: 'tasks',
    snippet: "await client.query('UPDATE tasks SET execution_warrant_id = $1 WHERE id = $2', [attached.warrantId, id]);",
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    file: 'services/TaskManagerDB.ts',
    table: 'tasks',
    snippet: "await client.query('UPDATE tasks SET parent_id = NULL WHERE parent_id = $1', [id]);",
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    file: 'services/TaskManagerDB.ts',
    table: 'tasks',
    snippet: "await client.query('DELETE FROM tasks WHERE id = $1', [id]);",
    classification: 'DELETE_TASK',
  },
  {
    file: 'services/TaskManagerDB.ts',
    table: 'subtasks',
    snippet: '`UPDATE subtasks',
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    file: 'services/TaskManagerDB.ts',
    table: 'tasks',
    snippet: "'UPDATE tasks SET updated_at = $1 WHERE id = $2 RETURNING project_id, owner_principal_id',",
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    file: 'services/TaskManagerDB.ts',
    table: 'subtasks',
    snippet: '`UPDATE subtasks',
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    file: 'services/TaskManagerDB.ts',
    table: 'tasks',
    snippet: "'UPDATE tasks SET updated_at = $1 WHERE id = $2 RETURNING project_id, owner_principal_id',",
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    file: 'services/TaskManagerDB.ts',
    table: 'subtasks',
    snippet: '`UPDATE subtasks',
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    file: 'services/TaskManagerDB.ts',
    table: 'tasks',
    snippet: "await client.query('UPDATE tasks SET updated_at = $1 WHERE id = $2', [now, taskId]);",
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    file: 'services/TaskManagerDB.ts',
    table: 'subtasks',
    snippet: "`UPDATE subtasks SET status = 'completed', completed_at = COALESCE(completed_at, $1), updated_at = $1",
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    file: 'services/TaskManagerDB.ts',
    table: 'tasks',
    snippet: "`UPDATE tasks SET status = 'completed', completed_at = $1, updated_at = $1 WHERE id = $2`,",
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    file: 'services/TaskManagerDB.ts',
    table: 'subtasks',
    snippet: '`UPDATE subtasks',
    classification: 'Q5C_CANDIDATE',
  },
  {
    file: 'services/TaskManagerDB.ts',
    table: 'subtasks',
    snippet: "await client.query('UPDATE subtasks SET index = $3 WHERE task_id = $1 AND id = $2', [taskId, finalOrder[index], index]);",
    classification: 'Q5C_CANDIDATE',
  },
  {
    file: 'services/TaskManagerDB.ts',
    table: 'tasks',
    snippet: "'UPDATE tasks SET updated_at = $1 WHERE id = $2 RETURNING project_id, owner_principal_id',",
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    file: 'services/TaskManagerDB.ts',
    table: 'subtasks',
    snippet: "await client.query('UPDATE subtasks SET index = $3 WHERE task_id = $1 AND id = $2', [taskId, order[index], index + 1]);",
    classification: 'Q5C_CANDIDATE',
  },
  {
    file: 'services/TaskManagerDB.ts',
    table: 'subtasks',
    snippet: '`INSERT INTO subtasks (task_id, index, title, status, note, completed_at, updated_at)',
    classification: 'Q5C_CANDIDATE',
  },
  {
    file: 'services/TaskManagerDB.ts',
    table: 'subtasks',
    snippet: "'UPDATE subtasks SET title = $3, updated_at = $4 WHERE task_id = $1 AND id = $2',",
    classification: 'Q5C_CANDIDATE',
  },
  {
    file: 'services/TaskManagerDB.ts',
    table: 'subtasks',
    snippet: "'UPDATE subtasks SET note = $1 WHERE task_id = $2 AND index = $3',",
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    file: 'services/TaskManagerDB.ts',
    table: 'tasks',
    snippet: "'UPDATE tasks SET updated_at = NOW() WHERE id = $1 RETURNING project_id, owner_principal_id',",
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    file: 'services/TaskManagerDB.ts',
    table: 'subtasks',
    snippet: '`UPDATE subtasks',
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    file: 'services/TaskManagerDB.ts',
    table: 'tasks',
    snippet: "'UPDATE tasks SET updated_at = $1 WHERE id = $2 RETURNING project_id, owner_principal_id',",
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    file: 'services/TaskManagerDB.ts',
    table: 'tasks',
    snippet: "'UPDATE tasks SET updated_at = $1 WHERE id = $2 RETURNING project_id, owner_principal_id',",
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    file: 'services/TaskManagerDB.ts',
    table: 'tasks',
    snippet: "'UPDATE tasks SET updated_at = $1 WHERE id = $2 RETURNING project_id, owner_principal_id',",
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    file: 'services/TaskManagerDB.ts',
    table: 'tasks',
    snippet: "`UPDATE tasks SET status = 'stuck', auto_start = FALSE, possibly_stalled_at = NULL, possibly_stalled_reason = NULL, updated_at = NOW() WHERE id = $1`,",
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    file: 'services/TaskManagerDB.ts',
    table: 'tasks',
    snippet: "`UPDATE tasks SET status = 'todo', auto_start = TRUE, run_attempt_count = $2,",
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    file: 'services/TaskOrchestrationService.ts',
    table: 'tasks',
    snippet: '`UPDATE tasks',
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    file: 'services/TaskReviewAttemptService.ts',
    table: 'subtasks',
    snippet: '`UPDATE subtasks',
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    file: 'services/TaskReviewAttemptService.ts',
    table: 'tasks',
    snippet: '`UPDATE tasks SET status=$2, attempt_count=$3, needs_review=$4,',
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    file: 'services/TaskReviewControlService.ts',
    table: 'tasks',
    snippet: "`UPDATE tasks SET status = 'stuck', blocked_reason = $2, possibly_stalled_at = NULL, possibly_stalled_reason = NULL, updated_at = NOW()",
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    file: 'services/TaskReviewControlService.ts',
    table: 'tasks',
    snippet: "await client.query('UPDATE tasks SET max_retries = $2, updated_at = NOW() WHERE id = $1', [taskId, next]);",
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    file: 'services/TaskReviewControlService.ts',
    table: 'subtasks',
    snippet: "`UPDATE subtasks SET status = 'empty', blocked_reason = NULL, updated_at = NOW()",
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    file: 'services/TaskReviewControlService.ts',
    table: 'tasks',
    snippet: "`UPDATE tasks SET status = 'todo', blocked_reason = NULL, needs_review = FALSE,",
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  // TaskRoleProfileService.ts writes personality_id directly when profile.role === 'implementer'
  {
    file: 'services/TaskRoleProfileService.ts',
    table: 'tasks',
    snippet: '`UPDATE tasks SET',
    classification: 'Q5C_CANDIDATE',
  },
  {
    file: 'services/TaskShepherdRecoveryService.ts',
    table: 'tasks',
    snippet: '`UPDATE tasks',
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    file: 'services/TaskSuccessCriteriaService.ts',
    table: 'tasks',
    snippet: "await client.query('UPDATE tasks SET success_criteria=$2,updated_at=clock_timestamp() WHERE id=$1', [taskId, JSON.stringify(criteria)]);",
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    file: 'services/TaskVerifyDispatchService.ts',
    table: 'subtasks',
    snippet: "`UPDATE subtasks SET status = 'completed', blocked_reason = NULL, updated_at = NOW()",
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    file: 'services/TaskVerifyDispatchService.ts',
    table: 'subtasks',
    snippet: "`UPDATE subtasks SET status = 'empty', blocked_reason = NULL, updated_at = NOW()",
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    file: 'services/TaskVerifyDispatchService.ts',
    table: 'subtasks',
    snippet: "`UPDATE subtasks SET status = 'stuck', blocked_reason = $3, updated_at = NOW()",
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    file: 'services/TaskVerifyDispatchService.ts',
    table: 'tasks',
    snippet: "`UPDATE tasks SET status = 'completed', needs_review = FALSE, blocked_reason = NULL, updated_at = NOW()",
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    file: 'services/TaskVerifyDispatchService.ts',
    table: 'tasks',
    snippet: '`UPDATE tasks',
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    file: 'services/TaskVerifyDispatchService.ts',
    table: 'tasks',
    snippet: "`UPDATE tasks SET status = 'stuck', needs_review = TRUE, blocked_reason = $2, updated_at = NOW()",
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    file: 'services/TelemetryService.ts',
    table: 'tasks',
    snippet: '`UPDATE tasks',
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
  {
    file: 'services/VerificationModes.ts',
    table: 'tasks',
    snippet: '`UPDATE tasks SET verification_none = TRUE, verification_none_set_by = $2, verification_none_basis = $3,',
    classification: 'NON_SEALED_COLUMNS_ONLY',
  },
];

function walkTs(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const rel = path.relative(SRC_ROOT, full).split(path.sep).join('/');
    if (entry.isDirectory()) {
      if (rel === '__tests__' || rel === 'migrations') continue;
      walkTs(full, out);
    } else if (entry.name.endsWith('.ts')) {
      out.push(full);
    }
  }
  return out;
}

function discoverSinks(): Array<{ file: string; line: number; table: string; snippet: string; sqlWindow: string }> {
  const found: Array<{ file: string; line: number; table: string; snippet: string; sqlWindow: string }> = [];
  for (const full of walkTs(SRC_ROOT).sort()) {
    const rel = path.relative(SRC_ROOT, full).split(path.sep).join('/');
    const lines = fs.readFileSync(full, 'utf8').split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const trimmed = lines[i].trim();
      if (trimmed.startsWith('//') || trimmed.startsWith('*')) continue;
      const m = WRITE_SINK_RX.exec(lines[i]);
      if (!m) continue;
      const sqlWindow = lines.slice(i, Math.min(lines.length, i + 12)).join('\n');
      found.push({
        file: rel,
        line: i + 1,
        table: m[1].toLowerCase(),
        snippet: trimmed,
        sqlWindow,
      });
    }
  }
  return found;
}

describe('CC-2 sink-anchored census of all writers of the 11 sealed Task fields', () => {
  it('every SQL write sink on tasks, subtasks, task_links, task_tags, and personalities is classified 1-to-1', () => {
    const discovered = discoverSinks();
    const discoveredKeys = discovered.map((s) => `${s.file} :: ${s.table} :: ${s.snippet}`);
    const registeredKeys = SEALED_WRITER_SINK_REGISTER.map((s) => `${s.file} :: ${s.table} :: ${s.snippet}`);
    expect(discoveredKeys).toEqual(registeredKeys);
  });

  it('every NON_SEALED_COLUMNS_ONLY sink writes zero sealed columns', () => {
    const discovered = discoverSinks();
    const sealedTaskColRx = /\b(title|description|notes|definition_of_done|constraints|project_id|phase_id|personality_id)\s*=/i;
    const nonSealedSubtaskWriteRx = /\b(INSERT\s+INTO|DELETE\s+FROM)\s+(?:public\.)?subtasks\b|\bSET\b[^;`]*(?:\btitle\b|\bindex\b)\s*=/is;

    discovered.forEach((sink, idx) => {
      const reg = SEALED_WRITER_SINK_REGISTER[idx];
      if (reg?.classification !== 'NON_SEALED_COLUMNS_ONLY') return;
      if (sink.table === 'task_links' || sink.table === 'task_tags') {
        throw new Error(`NON_SEALED_COLUMNS_ONLY cannot classify ${sink.table} at ${sink.file}:${sink.line}`);
      }
      if (sink.table === 'tasks') {
        const setClause = sink.sqlWindow.split(/\bWHERE\b/i)[0];
        expect(`${sink.file}:${sink.line} => ${sealedTaskColRx.test(setClause)}`).toBe(`${sink.file}:${sink.line} => false`);
      }
      if (sink.table === 'subtasks') {
        const setClause = sink.sqlWindow.split(/\bWHERE\b/i)[0];
        expect(`${sink.file}:${sink.line} => ${nonSealedSubtaskWriteRx.test(setClause)}`).toBe(`${sink.file}:${sink.line} => false`);
      }
    });
  });

  it('every Q5C_CANDIDATE writer file carries same-transaction Q5c hook and createTask carries syncCreationConsentWithin', () => {
    const q5cFiles = new Set(
      SEALED_WRITER_SINK_REGISTER
        .filter((s) => s.classification === 'Q5C_CANDIDATE')
        .map((s) => s.file),
    );
    expect([...q5cFiles].sort()).toEqual([
      'routes/tasks.ts',
      'services/TaskManagerDB.ts',
      'services/TaskRoleProfileService.ts',
    ]);
    for (const rel of q5cFiles) {
      const src = fs.readFileSync(path.join(SRC_ROOT, rel), 'utf8');
      expect(src).toContain('confirmEditedFieldsByChainWithin');
    }
    const taskManagerSrc = fs.readFileSync(path.join(SRC_ROOT, 'services/TaskManagerDB.ts'), 'utf8');
    expect(taskManagerSrc).toContain('syncCreationConsentWithin');
    expect(taskManagerSrc).toContain('applyNamingConsentWithin');
  });
});
