/**
 * Card f3322b25 (owner ruling E767, ratified design section 3 and test 3/5):
 * the census of every place under backend/src that reads or writes a Task's
 * Report link.
 *
 * The register lists every non-test line that carries the `'report'` literal
 * in a comparison (SQL `=`/`<>`, JavaScript `===`/`!==`), the `task_ids`
 * carrier, or a write to `task_references`, each with its class:
 *
 *   E  evidence reader: counts LIVE rows only (unlinked_at IS NULL)
 *   D  display reader: counts live rows; unlinked rows only through the new list
 *   R  read conferral: counts EVERY row, unlinked ones included (Q9)
 *   P  evidence of record and link history: every row on purpose (section 2.4 (b), relink, the list)
 *   W  writer or door: keeps I1/I2 in its own transaction
 *   K  the 134 review-time lock trigger
 *   H  a one-time migration statement or the schema
 *   N  not a Task-Report link (the `report` resource type, change requests, knowledge kinds, the feed)
 *   C  a comment, a type or API description text
 *
 * A new occurrence that is not registered fails, and so does a registered
 * line that no longer exists: a new reader or writer is a review event that
 * must be classified here. Two properties give the classes teeth: a class E
 * or D line that matches `kind = 'report'` names `unlinked_at IS NULL` on that
 * line or within the next three; a class R or P line never does.
 */
import fs from 'fs';
import path from 'path';

type ReaderClass = 'E' | 'D' | 'R' | 'P' | 'W' | 'K' | 'H' | 'N' | 'C';

const ROOT = path.join(__dirname, '..');
const LITERAL = /(?:=|===|!==|<>)\s*'report'|'report'\s*(?:=|===|!==|<>)/;
const CARRIER = /\btask_ids\b/;
const REFERENCE_WRITE = /(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+task_references\b/i;
const KIND_REPORT = /kind\s*=\s*'report'/;
const LIVE = /unlinked_at\s+IS\s+NULL/i;

// [file relative to backend/src, class, the trimmed line]
const REGISTER: Array<[string, ReaderClass, string]> = [
  ["mcp/registry.ts", "W", "if ('taskIds' in args) body.task_ids = args.taskIds;"],
  ["middleware/sharedAuthorization.ts", "N", "else if (type === 'report' && upperMethod === 'POST' && tail.length === 1 && tail[0] === 'restore') action = 'read';"],
  ["migrations/023_reports.sql", "H", "task_ids UUID[] DEFAULT '{}',"],
  ["migrations/078_grants_substrate.sql", "N", "WHERE rg.resource_type = 'report' AND rg.resource_id = '*' AND rg.permission = 'read'"],
  ["migrations/086_task_element_substrate.sql", "H", "INSERT INTO task_references ("],
  ["migrations/086_task_element_substrate.sql", "W", "WHEN l.type = 'report' AND l.url ~* '[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}'"],
  ["migrations/086_task_element_substrate.sql", "W", "DELETE FROM task_references WHERE original_task_link_id = OLD.id;"],
  ["migrations/086_task_element_substrate.sql", "W", "INSERT INTO task_references ("],
  ["migrations/086_task_element_substrate.sql", "W", "WHEN NEW.type = 'report' AND NEW.url ~* '[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}'"],
  ["migrations/099_assignment_access_vehicles.sql", "H", "SELECT 'report', r.id FROM reports r WHERE row_rec.task_id = ANY(r.task_ids)"],
  ["migrations/099_assignment_access_vehicles.sql", "H", "WHERE tr.task_id = row_rec.task_id AND tr.kind = 'report' AND tr.target_id IS NOT NULL"],
  ["migrations/131_pristine_install_identity_cleanup.sql", "N", "resource_type = 'report' AND resource_id = '*' AND permission = 'read'"],
  ["migrations/131_pristine_install_identity_cleanup.sql", "N", "AND resource_type = 'report' AND resource_id IS NULL AND verb = 'read'"],
  ["migrations/131_pristine_install_identity_cleanup.sql", "N", "AND resource_type = 'report' AND resource_id IS NULL AND verb = 'read'"],
  ["migrations/131_pristine_install_identity_cleanup.sql", "N", "AND resource_type = 'report' AND resource_id = '*' AND permission = 'read'"],
  ["migrations/134_flat_task_review_attempts.sql", "K", "linked_ids := COALESCE(NEW.task_ids, '{}'::UUID[]);"],
  ["migrations/134_flat_task_review_attempts.sql", "K", "linked_ids := COALESCE(OLD.task_ids, '{}'::UUID[]);"],
  ["migrations/134_flat_task_review_attempts.sql", "K", "linked_ids := COALESCE(OLD.task_ids, '{}'::UUID[]) || COALESCE(NEW.task_ids, '{}'::UUID[]);"],
  ["migrations/134_flat_task_review_attempts.sql", "K", "BEFORE INSERT OR UPDATE OF title, summary, content, task_ids, deleted_at OR DELETE"],
  ["migrations/149_az_a10_role_grants.sql", "H", "UNION SELECT 'report', r.id, 'read' FROM reports r WHERE holder.task_id = ANY(r.task_ids)"],
  ["migrations/149_az_a10_role_grants.sql", "H", "WHERE tr.task_id = holder.task_id AND tr.kind = 'report' AND tr.target_id IS NOT NULL"],
  ["migrations/191_task_report_link_unlink.sql", "C", "-- the Report's task_ids; I2, each Task in a Report's task_ids implies a live"],
  ["migrations/191_task_report_link_unlink.sql", "C", "-- row, except native verdict Reports, which keep task_ids only by design."],
  ["migrations/191_task_report_link_unlink.sql", "C", "-- 2. Forward backfill (I2): a row for each (Task, Report) pair in task_ids"],
  ["migrations/191_task_report_link_unlink.sql", "C", "-- 3. Reverse backfill (I1): the Task joins task_ids for each report row whose"],
  ["migrations/191_task_report_link_unlink.sql", "H", "INSERT INTO task_references (task_id, kind, target_id, target_uri, label, metadata, created_by_principal_id, created_at)"],
  ["migrations/191_task_report_link_unlink.sql", "H", "jsonb_build_object('source', 'task_ids-backfill'), NULL::uuid, r.created_at"],
  ["migrations/191_task_report_link_unlink.sql", "H", "CROSS JOIN LATERAL unnest(r.task_ids) AS linked(task_id)"],
  ["migrations/191_task_report_link_unlink.sql", "H", "WHERE tr.task_id = t.id AND tr.kind = 'report' AND tr.target_id = r.id)"],
  ["migrations/191_task_report_link_unlink.sql", "H", "SELECT tr.target_id AS report_id, array_agg(DISTINCT tr.task_id ORDER BY tr.task_id) AS task_ids"],
  ["migrations/191_task_report_link_unlink.sql", "H", "WHERE tr.kind = 'report'"],
  ["migrations/191_task_report_link_unlink.sql", "H", "AND NOT (tr.task_id = ANY(COALESCE(r.task_ids, '{}'::uuid[])))"],
  ["migrations/191_task_report_link_unlink.sql", "H", "SET task_ids = COALESCE(r.task_ids, '{}'::uuid[]) || missing.task_ids"],
  ["openapi/spec.ts", "C", "task_ids: { type: 'array', items: { type: 'string', format: 'uuid' } },"],
  ["openapi/spec.ts", "C", "post: { summary: 'Card f3322b25 (owner ruling E767): link one Report to this Task, body { reportId }. The caller must read the Report and hold Task write, Shepherd or Verifier standing; on a completed Task only the Verifier or the account owner/Main may link; an archived Task refuses. Writes the live Reference, adds the Task to the Report\\'s task_ids, records a system stream entry, a task.report_linked feed event and an audit record in one transaction. Checks run in this order: Task unreadable (concealed 404), Report unreadable or absent, already linked, standing, archived, review busy.', parameters: ["],
  ["openapi/spec.ts", "C", "post: { summary: 'Card f3322b25 (owner ruling E767): unlink one Report from this Task, body { reason } (required plain text, at most 2000 characters). Soft and reversible: every live Reference row for the pair records unlinkedAt, the unlinking principal, the basis (linker, task-writer, shepherd, verifier, account-owner) and the reason; the Task leaves the Report\\'s task_ids; the Report leaves review evidence but stays readable to the Task role holders; a relink writes a new live row. An identity in an implementation seat of the Task never unlinks. A link that is evidence of record (Task in Review or completed, a review attempt started after the link, a handover Report, the Task\\'s own progress Report, either end of a live supersession link) needs the Task\\'s Verifier (or a verifier-agent) or the account owner/Main; unlinking the superseding end lapses the supersession. On a completed Task only the account owner/Main unlinks. Otherwise the linker, a Task writer, the Shepherd, the Verifier or the account owner/Main may.', parameters: ["],
  ["routes/reports.ts", "C", "/** A `task_ids` body value: an array of Task UUIDs, de-duplicated and lower-cased, or null when malformed. */"],
  // Card 1528ae7b: a Report answer shows only the task_ids its caller may read (middleware/taskAnswer.ts).
  ["middleware/taskAnswer.ts", "C", "* Card 1528ae7b (V-78 B2): a Report's `task_ids` names Tasks. Of them THIS"],
  ["middleware/taskAnswer.ts", "D", "export async function readableLinkedTaskIds(req: AuthRequest, reports: ReadonlyArray<{ task_ids?: unknown }>): Promise<Set<string>> {"],
  ["middleware/taskAnswer.ts", "D", "const ids = [...new Set(reports.flatMap((report) => (Array.isArray(report?.task_ids) ? report.task_ids : []).map((id) => String(id))))];"],
  ["middleware/taskAnswer.ts", "C", "/** Narrow the `task_ids` of many Reports for THIS caller, with one read decision. */"],
  ["middleware/taskAnswer.ts", "D", "const readable = await readableLinkedTaskIds(req, reports as ReadonlyArray<{ task_ids?: unknown }>);"],
  ["middleware/taskAnswer.ts", "D", "const value = (report as { task_ids?: unknown } | null)?.task_ids;"],
  ["middleware/taskAnswer.ts", "D", "? { ...report, task_ids: value.filter((id) => readable.has(String(id))) }"],
  ["routes/reports.ts", "C", "// Card 1528ae7b: a Report answer's task_ids name only Tasks the caller may read."],
  ["routes/tasks.ts", "C", "// Card 1528ae7b (V-78 B2): the Report's task_ids name only Tasks this caller may read."],
  ["services/TaskElementService.ts", "C", "* Typed so that the answer census (card 1528ae7b, V-78 B2) sees `task_ids`:"],
  ["services/TaskElementService.ts", "C", "export interface TaskReportRow { id: string; task_ids: string[] | null; content_hash: string | null; [column: string]: unknown }"],
  ["routes/reports.ts", "C", "// Card 1528ae7b: each Report's task_ids name only Tasks this caller may read."],
  ["routes/reports.ts", "C", "* Body: { title, content, summary?, tags?, project_id?, task_ids?, author?, handover?, pinned? }"],
  ["routes/reports.ts", "W", "const { title, content, summary, tags, project_id, task_ids, author, visibility, pinned } = req.body;"],
  ["routes/reports.ts", "C", "// task_ids needs the link door's standing, or the whole create is refused"],
  ["routes/reports.ts", "W", "const linkTaskIds = parseTaskIds(task_ids);"],
  ["routes/reports.ts", "W", "sendApiError(res, 400, 'INVALID_TASK_IDS', 'task_ids must be an array of Task UUIDs', undefined, { field: 'task_ids' });"],
  ["routes/reports.ts", "W", "sendApiError(res, 409, 'TASK_REPORT_LINK_ROUTE_REQUIRED', LINK_ROUTE_REQUIRED_MESSAGE, undefined, { field: 'task_ids' });"],
  ["routes/reports.ts", "W", "task_ids: linkTaskIds,"],
  ["routes/reports.ts", "C", "// Card f3322b25 (E767, design section 2.1 W1): task_ids is no longer a"],
  ["routes/reports.ts", "W", "if (Object.prototype.hasOwnProperty.call(updates, 'task_ids')) {"],
  ["routes/reports.ts", "W", "const wanted = parseTaskIds(updates.task_ids);"],
  ["routes/reports.ts", "W", "sendApiError(res, 400, 'INVALID_TASK_IDS', 'task_ids must be an array of Task UUIDs', undefined, { field: 'task_ids' });"],
  ["routes/reports.ts", "W", "delete updates.task_ids;"],
  ["routes/reports.ts", "C", "// Card 1528ae7b: the caller reads only the Tasks it may read in task_ids,"],
  ["routes/reports.ts", "C", "// Already in task_ids, visible or not (V-78 C3). Every id outside the"],
  ["routes/reports.ts", "W", "const alreadyLinked = new Set((existing.task_ids || []).map((id) => String(id).toLowerCase()));"],
  ["routes/reports.ts", "W", "sendApiError(res, 409, 'TASK_REPORT_UNLINK_ROUTE_REQUIRED', UNLINK_ROUTE_REQUIRED_MESSAGE, undefined, { field: 'task_ids' });"],
  ["routes/reports.ts", "W", "sendApiError(res, 409, 'TASK_REPORT_LINK_ROUTE_REQUIRED', LINK_ROUTE_REQUIRED_MESSAGE, undefined, { field: 'task_ids' });"],
  ["routes/tasks.ts", "C", "* busy code is named (135 on task_references, 134 on reports.task_ids)."],
  ["services/AccessExplorerService.ts", "N", "const deleted = type === 'report' ? ' AND r.deleted_at IS NULL' : '';"],
  ["services/AccessMapService.ts", "N", ": type === 'report'"],
  ["services/AccessMapService.ts", "D", "`(cand.source_task_id = $2::uuid OR $2::uuid = ANY(COALESCE(cand.task_ids, ARRAY[]::uuid[])) OR EXISTS (SELECT 1 FROM task_references tr WHERE tr.task_id = $2::uuid AND tr.kind = 'report' AND tr.target_id = cand.id AND tr.unlinked_at IS NULL))`,"],
  ["services/AccessMapService.ts", "N", "} else if (seedType === 'report') {"],
  ["services/AccessMapService.ts", "D", "`UNION SELECT UNNEST(COALESCE(r.task_ids, ARRAY[]::uuid[])) AS tid FROM reports r WHERE r.id = $2::uuid ` +"],
  ["services/AccessMapService.ts", "D", "`UNION SELECT tr.task_id AS tid FROM task_references tr WHERE tr.kind = 'report' AND tr.target_id = $2::uuid AND tr.unlinked_at IS NULL) linked_t JOIN tasks cand ON cand.id = linked_t.tid`;"],
  ["services/AccessMapService.ts", "N", ": rType === 'report' ? 'reports'"],
  ["services/AccessMapService.ts", "N", "} else if (oType === 'report') {"],
  ["services/AccessMapService.ts", "N", ": t === 'report' ? 'reports cand'"],
  ["services/AccessMapService.ts", "N", "} else if (type === 'report') {"],
  ["services/AccessMapService.ts", "N", ": objectType === 'report'"],
  ["services/AccessMapService.ts", "N", "if (objParsed.kind === 'report' && rawVerdicts.some((v) => v.sources.includes('task-evidence-reader'))) {"],
  ["services/AccessMapService.ts", "R", "AND evidence_ref.kind = 'report' AND evidence_ref.target_id = r.id AND evidence_ref.created_by_principal_id = r.author_principal_id)"],
  ["services/AccessMapService.ts", "R", "JOIN task_references tr ON tr.kind = 'report' AND tr.target_id = r.id AND tr.created_by_principal_id = r.author_principal_id"],
  ["services/AccessMapService.ts", "N", "if (actor && objParsed.kind === 'report' && rawVerdicts.some((v) => v.sources.includes('project-report-read'))) {"],
  ["services/AccessMapService.ts", "N", "if (rType === 'report') {"],
  ["services/AccessMapService.ts", "N", "&& (peerKind === 'report' || peerKind === 'task')"],
  ["migrations/221_access_map_authority_epoch.sql", "N", "AFTER UPDATE OF visibility, project_id, source_task_id, task_ids, author_principal_id, author_actor_id, account_owner_principal_id, auto_promoted"],
  ["services/AccessVehicleService.ts", "R", "SELECT 'report', r.id FROM reports r WHERE $1::uuid = ANY(r.task_ids)"],
  ["services/AccessVehicleService.ts", "R", "WHERE tr.task_id = $1::uuid AND tr.kind = 'report' AND tr.target_id IS NOT NULL"],
  ["services/AuthorityPreviewService.ts", "N", "${options.resourceType === 'report' ? 'AND r.deleted_at IS NULL' : ''}"],
  ["services/AuthorizationRepository.ts", "N", "if (type === 'report') {"],
  ["services/AuthorizationRepository.ts", "R", "AND evidence_ref.kind='report' AND evidence_ref.target_id=r.id AND evidence_ref.created_by_principal_id=r.author_principal_id)"],
  ["services/AuthorizationRepository.ts", "R", "WHERE tr.kind='report' AND tr.target_id=r.id AND tr.created_by_principal_id=r.author_principal_id"],
  ["services/AuthorizationRepository.ts", "N", "const owner = type === 'task' || type === 'report'"],
  ["services/AuthorizationService.ts", "N", "if (action === 'read' && resource.type === 'report' && actor.principalId"],
  ["services/AuthorizationService.ts", "R", "if (action === 'read' && resource.type === 'report' && resource.taskEvidenceReaders?.includes(actor.principalId)) {"],
  ["services/AuthorizationService.ts", "N", "if (action === 'read' && resource.type === 'report') {"],
  ["services/AuthorizationService.ts", "N", "const ownerValue = resource.type === 'task' || resource.type === 'report' ? resource.accountOwner : resource.owner;"],
  ["services/AuthorizationService.ts", "C", "// source_task_id, task_ids, or live task_references is restricted and unreadable by taskActor."],
  ["services/AuthorizationService.ts", "E", "const taskLinkFrom = `(SELECT ${rptAlias}.source_task_id AS task_id WHERE ${rptAlias}.source_task_id IS NOT NULL UNION SELECT rpt_ti.task_id FROM unnest(COALESCE(${rptAlias}.task_ids, ARRAY[]::uuid[])) AS rpt_ti(task_id) UNION SELECT rpt_tr.task_id FROM task_references rpt_tr WHERE rpt_tr.kind = 'report' AND rpt_tr.target_id = ${resource.id} AND rpt_tr.unlinked_at IS NULL) rpt_link`;"],
  ["services/ObjectRoleService.ts", "N", "|| ((objectType === 'task' || objectType === 'report') && !row.account_owner_id && Boolean(row.project_owner_id));"],
  ["services/ObjectRoleService.ts", "N", "if (meta.objectType === 'report') {"],
  ["services/ObjectRoleService.ts", "N", "if (meta.objectType === 'task' || meta.objectType === 'report') {"],
  ["services/ObjectRoleService.ts", "N", "if ((meta.objectType === 'phase' || meta.objectType === 'task' || meta.objectType === 'report') && meta.projectId) {"],
  ["services/ObjectRoleService.ts", "N", "if (meta.authorPrincipalId === ctx.principalId) mySources.push({ kind: 'initiator', label: objectType === 'report' ? 'Report author' : 'Creator' });"],
  ["services/ObjectRoleService.ts", "N", "if (meta.objectType === 'report') return meta.accountOwnerPrincipalId ?? (options.includeParentProject ? meta.projectOwnerPrincipalId : null);"],
  ["services/ObjectRoleService.ts", "N", "OR (org.object_type = 'report' AND org.object_id IN (SELECT id FROM reports WHERE project_id = $2::uuid AND deleted_at IS NULL))"],
  ["services/BlueprintCaptureService.ts", "D", "if (link.type === 'report' && match) captured.references.push(await addReference('report', match[1], key));"],
  ["services/BlueprintInstantiationService.ts", "W", "tags: report.tags ?? [], project_id: created.projectId, task_ids: report.tasks.map((key: string) => created.tasks[key]),"],
  ["services/BlueprintResolutionService.ts", "N", "else if (kind === 'report') { select = 'r.id,r.title AS name'; predicate = '(r.id::text=$1 OR r.title=$1)'; }"],
  ["services/ChangeRequestService.ts", "N", "} else if (object.type === 'report') {"],
  ["services/ChangeRequestService.ts", "N", "if (type === 'report') {"],
  ["services/ChangeRequestService.ts", "N", "type !== 'report', ctx, targetType);"],
  ["services/ChangeRequestService.ts", "N", "requested = type === 'report' ? { [field]: owner.id } : { [field]: owner.id, ownerKind: owner.kind };"],
  ["services/ChangeRequestService.ts", "N", "&& (registered.objectType === 'project' || registered.objectType === 'phase' || registered.objectType === 'task' || registered.objectType === 'report' || registered.objectType === 'skill')) {"],
  ["services/GrantListService.ts", "N", "LEFT JOIN reports r ON g.resource_type = 'report' AND r.id = g.resource_id"],
  ["services/KnowledgeNeighbourhoodExecutor.ts", "N", "const object = await readBoardObject(req, `${reference.kind}:${reference.id}`, reference.kind === 'report' ? 'reports' : 'tasks');"],
  ["services/KnowledgeNeighbourhoodExecutor.ts", "N", "if (r.kind === 'report' ? !SHA256.test(r.revision) : r.kind === 'task' ? !UUID.test(r.revision) : true) return null;"],
  ["services/KnowledgeWriteExecutor.ts", "N", "} else if (link.kind === 'report') {"],
  ["services/NativeExecutionService.ts", "E", "const own=(await client.query('SELECT id FROM reports WHERE id=$1 AND author_principal_id=$2 AND $3::uuid=ANY(task_ids) AND deleted_at IS NULL',[report,actor.principalId,taskId])).rows[0];"],
  ["services/NativeExecutionService.ts", "E", "const reports=(await client.query(`SELECT id,title,summary,content FROM reports WHERE deleted_at IS NULL AND $1::uuid=ANY(task_ids) ORDER BY id`,[taskId])).rows;"],
  ["services/NativeExecutionService.ts", "E", "const report=(await client.query('SELECT * FROM reports WHERE id=$1 AND author_principal_id=$2 AND $3::uuid=ANY(task_ids) AND deleted_at IS NULL FOR SHARE',[uuid(reportId),row.actor_principal_id,taskId])).rows[0];"],
  ["services/NativeReviewService.ts", "E", "const reportRefs = references.filter(row => row.kind === 'report' && row.target_id).map(row => row.target_id);"],
  ["services/NativeReviewService.ts", "E", "const report=(await client.query(`SELECT id,content,author_principal_id FROM reports WHERE id=$1 AND $2::uuid=ANY(task_ids)"],
  ["services/NativeReviewService.ts", "W", "const report=await reportManager.create({title:`Native verification ${reviewId}`,content:JSON.stringify({protocol:'rh.native-review/1',reviewId,inputDigest:input.inputDigest,reviewAttemptId:attempt.id,reviewScope:input.scope,taskStatus:result.status,verdict},null,2),summary:verdict.summary.slice(0,500),task_ids:[taskId],project_id:task.project_id,author:actor.handle,author_actor_id:actor.handle,author_principal_id:actor.principalId!,origin:'api',visibility:task.visibility||'default'}, {client,actor,afterCommit});"],
  ["services/ReportManager.ts", "C", "task_ids: string[];"],
  ["services/ReportManager.ts", "C", "/** Reports linked to this Task (task_ids containment or task_references kind='report'). */"],
  ["services/ReportManager.ts", "C", "task_ids?: string[];"],
  ["services/ReportManager.ts", "C", "task_ids?: string[];"],
  ["services/ReportManager.ts", "C", "task_ids: row.task_ids || [],"],
  ["services/ReportManager.ts", "C", "// Task filter (C1, design 3cdf6e65 §4.2): reports whose task_ids contain"],
  ["services/ReportManager.ts", "C", "// the Task OR that are linked from it via task_references kind='report'."],
  ["services/ReportManager.ts", "D", "r.task_ids::text[] @> ARRAY[$${paramIndex}]::text[]"],
  ["services/ReportManager.ts", "D", "AND tr.kind = 'report'"],
  ["services/ReportManager.ts", "E", "ON tr.kind = 'report'"],
  ["services/ReportManager.ts", "E", "WHERE ($1::uuid = ANY(r.task_ids) OR tr.id IS NOT NULL)"],
  ["services/ReportManager.ts", "E", "AND tr.kind = 'report'"],
  ["services/ReportManager.ts", "E", "WHERE $1::uuid = ANY(${alias}.task_ids)"],
  ["services/ReportManager.ts", "W", "title, content, content_hash, summary, tags, project_id, task_ids,"],
  ["services/ReportManager.ts", "W", "data.task_ids || [],"],
  ["services/ReportManager.ts", "W", "if (data.task_ids !== undefined) addField('task_ids', data.task_ids);"],
  ["services/TaskElementService.ts", "W", "AND ($3::boolean OR author_principal_id = $4::uuid OR $1::uuid = ANY(task_ids))`;"],
  ["services/TaskElementService.ts", "W", "title, content, content_hash, summary, tags, project_id, task_ids,"],
  ["services/TaskElementService.ts", "C", "* LINKABLE_REPORT_PREDICATE that admits a Report \"already in task_ids\" now"],
  ["services/TaskElementService.ts", "W", "`SELECT 1 FROM task_references WHERE task_id = $1 AND kind = 'report' AND target_id = $2 AND unlinked_at IS NULL LIMIT 1`,"],
  ["services/TaskElementService.ts", "W", "SET task_ids = CASE WHEN $1::uuid = ANY(task_ids) THEN task_ids ELSE array_append(task_ids, $1::uuid) END,"],
  ["services/TaskElementService.ts", "W", "`INSERT INTO task_references (task_id, kind, target_id, target_uri, label, metadata, created_by_principal_id)"],
  ["services/TaskElementService.ts", "W", "WHERE tr.task_id = $1 AND tr.kind = 'report' AND tr.target_id = $2"],
  ["services/TaskElementService.ts", "C", "// Source binding is server-written; task_ids is never used as editing authority."],
  ["services/TaskElementService.ts", "E", "WHERE tr.task_id=$1 AND tr.kind='report' AND tr.target_id=r.id AND tr.unlinked_at IS NULL)`, [taskId]);"],
  ["services/TaskElementService.ts", "E", "WHERE tr.task_id=$1 AND tr.kind='report' AND tr.target_id=r.id AND tr.unlinked_at IS NULL)`, [taskId, reportId]);"],
  ["services/TaskElementService.ts", "W", "if (input.kind !== 'report' || !input.targetId) {"],
  ["services/TaskElementService.ts", "E", "($1::uuid = ANY(r.task_ids) OR EXISTS ("],
  ["services/TaskElementService.ts", "E", "WHERE tr.task_id = $1::uuid AND tr.kind = 'report' AND tr.target_id = r.id"],
  ["services/TaskElementService.ts", "W", "if (input.kind === 'report' && input.targetId"],
  ["services/TaskElementService.ts", "W", "const reportLink = input.kind === 'report' && Boolean(input.targetId);"],
  ["services/TaskElementService.ts", "W", "`INSERT INTO task_references ("],
  ["services/TaskElementService.ts", "C", "// I1: a live report row implies the Task is in the Report's task_ids."],
  // Card 1528ae7b: listReferences (live rows only) drops a report row whose Report the caller cannot read.
  ["services/TaskElementService.ts", "D", "const named = result.rows.filter((row) => row.kind === 'report' && row.target_id);"],
  ["services/TaskElementService.ts", "D", "const visibleRows = result.rows.filter((row) => !(row.kind === 'report' && row.target_id)"],
  ["services/TaskElementService.ts", "W", "`UPDATE reports SET task_ids = array_append(COALESCE(task_ids, '{}'::uuid[]), $1::uuid)"],
  ["services/TaskElementService.ts", "W", "WHERE id = $2::uuid AND NOT ($1::uuid = ANY(COALESCE(task_ids, '{}'::uuid[])))`, [taskId, input.targetId]);"],
  ["services/TaskManagerDB.ts", "C", "*      Task through the ratified two-arm linkage (`reports.task_ids`"],
  ["services/TaskManagerDB.ts", "E", "'SELECT id FROM reports WHERE $1::uuid = ANY(task_ids) AND deleted_at IS NULL ORDER BY id', [taskId]);"],
  ["services/TaskManagerDB.ts", "D", "EXISTS (SELECT 1 FROM unnest(r.task_ids) AS linked(task_id)"],
  ["services/TaskManagerDB.ts", "D", "WHERE tr.task_id = $1 AND tr.kind = 'report'"],
  ["services/TaskManagerDB.ts", "W", "`SELECT type, url FROM task_links WHERE task_id = $1 AND type = 'report'`, [id])).rows;"],
  ["services/TaskManagerDB.ts", "C", "// The RATIFIED linkage (design 3cdf6e65 §4.2, card C1): task_ids"],
  ["services/TaskManagerDB.ts", "D", "SELECT unnest(r.task_ids)::uuid AS task_id"],
  ["services/TaskManagerDB.ts", "D", "WHERE tr.kind = 'report' AND tr.target_id = r.id AND tr.unlinked_at IS NULL"],
  ["services/TaskReportContext.ts", "C", "// The ratified linkage (design 3cdf6e65 §4.2): task_ids containment OR a"],
  ["services/TaskReportLinkService.ts", "C", "*   I1  each live row implies T is in R.task_ids;"],
  ["services/TaskReportLinkService.ts", "C", "*   I2  each T in R.task_ids implies a live row, except a native verdict"],
  ["services/TaskReportLinkService.ts", "C", "*       Report, which keeps task_ids only by design (utils/nativeReview.ts)."],
  ["services/TaskReportLinkService.ts", "E", "WHERE s.task_id = t.id AND s.kind = 'report' AND s.unlinked_at IS NULL"],
  ["services/TaskReportLinkService.ts", "P", "WHERE x.task_id = t.id AND x.kind = 'report' AND x.target_id = r.id) since ON TRUE"],
  ["services/TaskReportLinkService.ts", "W", "`SELECT 1 FROM task_references WHERE task_id = $1::uuid AND kind = 'report' AND target_id = $2::uuid"],
  ["services/TaskReportLinkService.ts", "W", "`SELECT 1 FROM task_references WHERE task_id = $1::uuid AND kind = 'report' AND target_id = $2::uuid"],
  ["services/TaskReportLinkService.ts", "C", "* check: one live row, the Task in task_ids (I1), the access-vehicle"],
  ["services/TaskReportLinkService.ts", "P", "`SELECT 1 FROM task_references WHERE task_id = $1::uuid AND kind = 'report' AND target_id = $2::uuid LIMIT 1`,"],
  ["services/TaskReportLinkService.ts", "W", "`INSERT INTO task_references (task_id, kind, target_id, target_uri, label, metadata, created_by_principal_id)"],
  ["services/TaskReportLinkService.ts", "W", "`UPDATE reports SET task_ids = array_append(COALESCE(task_ids, '{}'::uuid[]), $1::uuid)"],
  ["services/TaskReportLinkService.ts", "W", "WHERE id = $2::uuid AND NOT ($1::uuid = ANY(COALESCE(task_ids, '{}'::uuid[])))`, [task.id, reportId]);"],
  ["services/TaskReportLinkService.ts", "P", "`SELECT 1 FROM task_references WHERE task_id = $1::uuid AND kind = 'report' AND target_id = $2::uuid AND id <> $3::uuid LIMIT 1`,"],
  ["services/TaskReportLinkService.ts", "W", "`UPDATE task_references"],
  ["services/TaskReportLinkService.ts", "W", "WHERE task_id = $1::uuid AND kind = 'report' AND target_id = $2::uuid AND unlinked_at IS NULL"],
  ["services/TaskReportLinkService.ts", "C", "// A native verdict Report keeps task_ids (I2's one exception), so only"],
  ["services/TaskReportLinkService.ts", "C", "// an ordinary Report leaves the Task's task_ids."],
  ["services/TaskReportLinkService.ts", "W", "await client.query(`UPDATE reports SET task_ids = array_remove(task_ids, $1::uuid) WHERE id = $2::uuid`, [task.id, id]);"],
  ["services/TaskReportLinkService.ts", "P", "WHERE tr.task_id = $1::uuid AND tr.kind = 'report'"],
  ["services/TaskReportLinkService.ts", "D", "WHERE $1::uuid = ANY(r.task_ids) AND r.deleted_at IS NULL"],
  ["services/TaskReportLinkService.ts", "D", "AND NOT EXISTS (SELECT 1 FROM task_references tr WHERE tr.task_id = $1::uuid AND tr.kind = 'report'"],
  ["services/TaskReportLinkService.ts", "D", "WHERE task_id = $1::uuid AND kind = 'report' AND unlinked_at IS NULL AND target_id IS NOT NULL`, [taskId])).rows"],
  ["services/TaskReportLinkService.ts", "W", "const refused = () => new TaskElementError(409, 'TASK_REPORT_LINK_ROUTE_REQUIRED', LINK_ROUTE_REQUIRED_MESSAGE, 'task_ids');"],
  ["services/TaskReportLinkService.ts", "W", "WHERE kind = 'report' AND target_id = $1::uuid AND unlinked_at IS NULL ORDER BY 1`, [reportId])).rows;"],
  ["services/TaskReviewAttemptService.ts", "E", "WHERE $1::uuid = ANY(task_ids) AND deleted_at IS NULL ORDER BY id`, [row.task_id]);"],
  ["services/TelemetryService.ts", "C", "* (task_ids containment OR a task_references 'report' row)."],
  ["services/TelemetryService.ts", "D", "EXISTS (SELECT 1 FROM unnest(r.task_ids) AS linked(task_id)"],
  ["services/TelemetryService.ts", "D", "WHERE tr.task_id = ${task}.id AND tr.kind = 'report'"],
  ["services/TelemetryService.ts", "C", "* (task_ids containment OR a task_references 'report' row), with"],
  ["services/TimelineService.ts", "N", "arms.push(`(fe.object_type = 'report' AND EXISTS (SELECT 1 FROM ${report.from}"],
  ["services/TimelineService.ts", "N", "if (row.object_type === 'report') detail.handover = known?.handover === true;"],
  ["utils/nativeReview.ts", "E", "WHERE tr.task_id=$1 AND tr.kind='report' AND tr.target_id=r.id AND tr.unlinked_at IS NULL)"],
  ["utils/nativeReview.ts", "E", "OR ($1::uuid=ANY(r.task_ids) AND NOT EXISTS ("],
  ["utils/objectPageScope.ts", "N", "if (admitted.length > 0 && type === 'report') {"],
  ["utils/taskReportLinks.ts", "W", "if (link.type !== 'report') return null;"],
  ["services/KnowledgeBoardStatistics.ts", "N", "growthQuery.noteType === 'report' || growthQuery.noteType === 'task' || growthQuery.noteType === 'project'"],
  // Cards dac2ca71 / 5854f0d6 (telemetry design v3, E961): rh.ai.telemetry/1.2 correlation.task_ids and the
  // session_task_links reads. Telemetry correlation, not a Task-Report link (N, C, H).
  ["migrations/201_task_session_telemetry.sql", "H", "'Cards dac2ca71/5854f0d6 (E961, telemetry design v3 section 4.2): Tier-0 correlation between pseudonymous telemetry sessions and Tasks, written only from the MCP action log (mcp_read, mcp_write) and from attribution-gated envelope correlation.task_ids (envelope_correlation). Keyed with the write-time account_id so a re-parented Connector keeps each Account''s history. Swept with a receipt as class session_task_links at the telemetry event retention bound (default 90 days).';"],
  ["migrations/201_task_session_telemetry.sql", "C", "--   envelope_correlation   a stored rh.ai.telemetry/1.2 envelope whose correlation.task_ids"],
  ["openapi/spec.ts", "C", "get: { summary: 'Telemetry design v3 section 4.3 (E961): which agent SESSIONS are on each of up to 100 Tasks. A session is linked when it read or wrote the Task over MCP, or when its own rh.ai.telemetry/1.2 events named the Task in correlation.task_ids and the board admitted that for its writer. tasks:read and the shared batched Task read predicate: ids the caller may not read are omitted. Every link is then narrowed to the caller\\'s own Account (root reads all), whether or not services:read is held, so another Account\\'s sessions on a shared Task are omitted entirely. Per Task: taskId, activeCount, idleCount, staleCount, finishedCount, state (active | idle | stale | finished | none), needsAttention (no active session but a stale one), up to five recent sessions[] (sessionRef, connectorId, sourceProduct, state, by { kind: connector | agent | hidden, label }, agentRole (implementer | verifier | shepherd | null), linkSource, startedAt, lastSeenAt, lastWriteAt, lastTaskActivityAt, isFocusedTask, durationMs, models, efforts, allTokens, allTokensUnknownConvention, cost), totals (wallClockMs, sessionRunMs, allTokens, allTokensUnknownConvention, models, efforts, cost) and truncated. Without services:read the identifiers, labels, models and spend are null or empty (by.kind hidden). Cache-Control: no-store. The MCP tool relayhall_task_session_activity_list reads it.', parameters: ["],
  ["routes/telemetry.ts", "C", "// 1.2: the attribution gate for correlation.task_ids is built from THIS"],
  ["routes/telemetry.ts", "C", "// authenticated actor; each record's task_ids are cut by it in the store."],
  ["services/SessionTaskLinkService.ts", "C", "*  - `linkEnvelope`: an envelope's `correlation.task_ids` AFTER the attribution"],
  ["services/SessionTaskLinkService.ts", "C", "/** Door 2 — an envelope's ADMITTED `correlation.task_ids` (the store's link writer). */"],
  ["routes/boardPublication.ts", "N", "if (kind !== 'task' && kind !== 'report' && kind !== 'project') {"],
  ["routes/boardPublication.ts", "N", "if (kind !== 'task' && kind !== 'report' && kind !== 'project') {"],
  ["services/BoardPublicationEligibility.ts", "R", "ON tr.kind = 'report'"],
  ["services/BoardPublicationEligibility.ts", "R", "} else if (kind === 'report') {"],
  ["services/BoardPublicationEligibility.ts", "R", "r.source_outpost_visibility_tier, r.task_ids,"],
  ["services/BoardPublicationEligibility.ts", "C", "// source_task_id, task_ids[], and live task_references (kind='report', unlinked_at IS NULL)."],
  ["services/BoardPublicationEligibility.ts", "R", "if (Array.isArray(row.task_ids)) {"],
  ["services/BoardPublicationEligibility.ts", "R", "for (const tid of row.task_ids) {"],
  ["services/BoardPublicationEligibility.ts", "E", "WHERE kind = 'report' AND target_id = $1::uuid AND unlinked_at IS NULL`,"],
  ["services/BoardPublicationEligibility.ts", "N", "if (kind === 'report') return evaluateReportPublicationEligibility(objectId, config, q);"],
  ["services/BoardPublicationService.ts", "N", "if (ref.kind !== 'task' && ref.kind !== 'report' && ref.kind !== 'project') {"],
  ["services/BoardPublicationService.ts", "N", ": input.kind === 'report'"],
  ["services/BoardPublicationService.ts", "R", "source_outpost_visibility_tier, task_ids"],
  ["services/BoardPublicationService.ts", "R", "task_ids: Array.isArray(row.task_ids) ? (row.task_ids as string[]) : [],"],
  ["services/TaskAttributionAuthorityService.ts", "C", "* `rh.ai.telemetry/1.2` lets a reporter CLAIM `correlation.task_ids`. A claim is"],
  ["services/TelemetryEnvelopeStore.ts", "C", "* `correlation.task_ids`, built by the route from ITS request's authenticated"],
  ["services/TelemetryEnvelopeStore.ts", "C", "* step 3). Returns the envelope with `correlation.task_ids` cut to the ids the"],
  ["services/TelemetryEnvelopeStore.ts", "N", "const admittedTaskIds = record.correlation.task_ids ?? [];"],
  ["services/TelemetryEnvelopeStore.ts", "N", "const claimedList = envelope.correlation?.task_ids;"],
  ["services/TelemetryEnvelopeStore.ts", "N", "const { task_ids: _claimed, ...correlation } = envelope.correlation ?? {};"],
  ["services/TelemetryEnvelopeStore.ts", "N", "correlation: admitted.length > 0 ? { ...correlation, task_ids: admitted } : correlation,"],
  ["services/TelemetryPolicyEngine.ts", "C", "* source id a pseudonym, and — from 1.2 — `task_ids`, the canonical Task UUIDs"],
  ["services/TelemetryPolicyEngine.ts", "N", "Exclude<keyof TelemetryTier0Correlation, 'task_ids'>, keyof typeof TELEMETRY_PSEUDONYM_DOMAINS,"],
  ["services/TelemetryPolicyEngine.ts", "N", "const taskIdsIn = envelope.correlation?.task_ids;"],
  ["services/TelemetryPolicyEngine.ts", "N", "if (kept.length > 0) correlation.task_ids = kept;"],
  ["services/TelemetryPolicyEngine.ts", "N", "task_ids?: string[];"],
  ["types/TelemetryEnvelope.ts", "C", "* The first minor that carries `correlation.task_ids` and"],
  ["types/TelemetryEnvelope.ts", "C", "* bound Agent's `correlation.task_ids` only when they name exactly this Task."],
  ["types/TelemetryEnvelope.ts", "N", "task_ids?: string[] | null;"],
  ["utils/telemetryEnvelopeValidator.ts", "N", "'correlation.task_ids', 'correlation.parent_session_id',"],
  ["utils/telemetryEnvelopeValidator.ts", "N", "'task_ids', 'parent_session_id',"],
  ["utils/telemetryEnvelopeValidator.ts", "C", "* `task_ids` and `parent_session_id` are the 1.2 additions (telemetry design v3"],
  ["utils/telemetryEnvelopeValidator.ts", "N", "`correlation.task_ids must be an array of at most ${TELEMETRY_CORRELATION_MAX_TASK_IDS} Task ids`);"],
  ["utils/telemetryEnvelopeValidator.ts", "N", "const CORRELATION_LIST_FIELDS: ReadonlySet<string> = new Set(['task_ids']);"],
  ["utils/telemetryEnvelopeValidator.ts", "N", "const taskIds = (input.correlation as Record<string, unknown>).task_ids;"],
  ["utils/telemetryEnvelopeValidator.ts", "N", "return fail('INVALID_ENVELOPE', 'correlation.task_ids',"],
  ["utils/telemetryEnvelopeValidator.ts", "N", "return fail('INVALID_ENVELOPE', 'correlation.task_ids[]', 'each correlation.task_ids entry must be a canonical lower-case UUID');"],
  // Task 1083e8af / cleanup: TaskShepherdRecoveryService.verifyReportOnTask checks source/array task_ids and live task_references without returning Report rows or widening reads.
  ["services/TaskShepherdRecoveryService.ts", "E", "WHERE r.id = $1::uuid AND (r.source_task_id = $2::uuid OR $2::uuid = ANY(r.task_ids)"],
  ["services/TaskShepherdRecoveryService.ts", "E", "OR EXISTS (SELECT 1 FROM task_references tr WHERE tr.task_id = $2::uuid AND tr.kind = 'report' AND tr.target_id = r.id AND tr.unlinked_at IS NULL))"],
  ["services/TaskShepherdRecoveryService.ts", "E", "if (ref.type === 'report') {"],
  // Task de79d9cd: telemetry attribution correlation task_ids arrays (never a Task-Report link).
  ["migrations/250_model_pricing_and_usage_attribution.sql", "C", "--      connector, agent, session_ref, task_ids, primary_task_id, project_id, and"],
  ["migrations/250_model_pricing_and_usage_attribution.sql", "H", "task_ids JSONB NOT NULL DEFAULT '[]'::jsonb,"],
  ["services/UsageCostAnalyticsService.ts", "C", "*     `session_ref`, `task_ids`, `project_id`, `group_id`)"],
  ["services/UsageCostAnalyticsService.ts", "N", "let taskIds = Array.isArray(record.correlation?.task_ids)"],
  ["services/UsageCostAnalyticsService.ts", "N", "? record.correlation.task_ids.filter((id) => isFullUuid(id))"],
  ["services/UsageCostAnalyticsService.ts", "N", "primary_task_id, task_ids, project_id, group_id, shared_group_ids,"],
  ["services/UsageCostAnalyticsService.ts", "N", "(jsonb_array_length(a.task_ids) > 1) AS is_multi_task,"],
  ["services/UsageCostAnalyticsService.ts", "N", "a.task_ids,"],
  ["services/UsageCostAnalyticsService.ts", "N", "taskIds: Array.isArray(r.task_ids) ? r.task_ids.map(String) : [],"],
  // Task 89b72105: TaskVerifyDispatchService.inspectTarget & verifyPassEvidenceRefs hash/check linked Reports on the Task without widening reads.
  ["services/TaskVerifyDispatchService.ts", "E", "AND (source_task_id = $1 OR $1 = ANY(task_ids)"],
  ["services/TaskVerifyDispatchService.ts", "E", "OR EXISTS (SELECT 1 FROM task_references tr WHERE tr.task_id = $1 AND tr.kind = 'report' AND tr.target_id = reports.id AND tr.unlinked_at IS NULL))"],
  ["services/TaskVerifyDispatchService.ts", "E", "if (ref.type === 'report') {"],
  ["services/TaskVerifyDispatchService.ts", "E", "AND (source_task_id = $2 OR $2 = ANY(task_ids)"],
  ["services/TaskVerifyDispatchService.ts", "E", "OR EXISTS (SELECT 1 FROM task_references tr WHERE tr.task_id = $2 AND tr.kind = 'report' AND tr.target_id = reports.id AND tr.unlinked_at IS NULL))"],
  // Card 68396ce9: read-only reconciliation check for whether linked report evidence exists.
  ["services/ActionQueueReconciliationService.ts", "D", "EXISTS (SELECT 1 FROM unnest(r.task_ids) AS linked(task_id) WHERE linked.task_id::uuid = t.id)"],
  ["services/ActionQueueReconciliationService.ts", "D", "WHERE tr.task_id = t.id AND tr.kind = 'report' AND tr.target_id = r.id AND tr.unlinked_at IS NULL"],
  // Task 6b8cd289: AutoTaskRoleWarrantService.buildNarrowRules reads only live Task-Report links for auto-managed role ceilings.
  ["services/AutoTaskRoleWarrantService.ts", "E", "`SELECT id::text AS id FROM reports WHERE $1::uuid = ANY(task_ids)"],
  ["services/AutoTaskRoleWarrantService.ts", "E", "WHERE task_id = $1::uuid AND kind = 'report' AND target_id IS NOT NULL AND unlinked_at IS NULL`,"],
  // Wave 19 AccessMapService: object-page resource type check in bulk path filter (never a Task-Report link).
  ["services/AccessMapService.ts", "N", "const isBulkSpec = isPrincipalSeed && (s.type === 'task' || s.type === 'report');"],
];

interface Occurrence { file: string; line: number; text: string; lines: string[] }

function scan(): Occurrence[] {
  const found: Occurrence[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (entry.name !== '__tests__' && entry.name !== 'node_modules') walk(path.join(dir, entry.name));
        continue;
      }
      if (!/\.(ts|sql)$/.test(entry.name)) continue;
      const full = path.join(dir, entry.name);
      const lines = fs.readFileSync(full, 'utf8').split('\n');
      lines.forEach((raw, index) => {
        if (LITERAL.test(raw) || CARRIER.test(raw) || REFERENCE_WRITE.test(raw)) {
          found.push({ file: path.relative(ROOT, full).split(path.sep).join('/'), line: index + 1, text: raw.trim(), lines });
        }
      });
    }
  };
  walk(ROOT);
  return found.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line));
}

const key = (file: string, text: string) => `${file}\t${text}`;

describe('E767 census: every Task Report link reader and writer is classified', () => {
  const occurrences = scan();

  test('E767 census every occurrence is registered and every registered line still exists', () => {
    const remaining = new Map<string, number>();
    for (const [file, , text] of REGISTER) remaining.set(key(file, text), (remaining.get(key(file, text)) ?? 0) + 1);
    const unregistered: string[] = [];
    for (const occurrence of occurrences) {
      const k = key(occurrence.file, occurrence.text);
      const left = remaining.get(k) ?? 0;
      if (left > 0) remaining.set(k, left - 1);
      else unregistered.push(`${occurrence.file}:${occurrence.line}  ${occurrence.text}`);
    }
    const stale = [...remaining.entries()].filter(([, count]) => count > 0).map(([k]) => k.replace('\t', '  '));
    expect({ unregistered, stale }).toEqual({ unregistered: [], stale: [] });
    expect(occurrences.length).toBe(REGISTER.length);
  });

  test('E767 census class E and D readers of task_references count live rows; class R and P count every row', () => {
    const classOf = new Map<string, ReaderClass[]>();
    for (const [file, cls, text] of REGISTER) classOf.set(key(file, text), [...(classOf.get(key(file, text)) ?? []), cls]);
    const wrong: string[] = [];
    for (const occurrence of occurrences) {
      if (!KIND_REPORT.test(occurrence.text)) continue;
      const classes = classOf.get(key(occurrence.file, occurrence.text)) ?? [];
      const window = occurrence.lines.slice(occurrence.line - 1, occurrence.line + 3).join('\n');
      for (const cls of classes) {
        if ((cls === 'E' || cls === 'D') && !LIVE.test(window)) wrong.push(`${cls} reads unlinked rows: ${occurrence.file}:${occurrence.line}`);
        if ((cls === 'R' || cls === 'P') && LIVE.test(window)) wrong.push(`${cls} drops unlinked rows: ${occurrence.file}:${occurrence.line}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  test('E767 census every class is used and the register holds the design\'s named readers', () => {
    const classes = new Set(REGISTER.map(([, cls]) => cls));
    expect([...classes].sort()).toEqual(['C', 'D', 'E', 'H', 'K', 'N', 'P', 'R', 'W']);
    const named = (file: string, cls: ReaderClass) => REGISTER.some(([f, c]) => f === file && c === cls);
    expect(named('services/ReportManager.ts', 'E')).toBe(true);
    expect(named('services/ReportManager.ts', 'D')).toBe(true);
    expect(named('utils/nativeReview.ts', 'E')).toBe(true);
    expect(named('services/NativeReviewService.ts', 'E')).toBe(true);
    expect(named('services/TaskReviewAttemptService.ts', 'E')).toBe(true);
    expect(named('services/AccessVehicleService.ts', 'R')).toBe(true);
    expect(named('services/AuthorizationRepository.ts', 'R')).toBe(true);
    expect(named('services/TaskManagerDB.ts', 'D')).toBe(true);
    expect(named('services/TelemetryService.ts', 'D')).toBe(true);
  });
});
