import { MCP_TOOLS } from '../mcp/registry';
import {
  BUILTIN_TOOL_HUMAN_METADATA,
  TOOL_AREA_BY_NAME,
  getBuiltinToolHumanMetadata,
} from '../mcp/toolHumanMetadata';
import { TOOL_AREAS, TOOL_AREA_INFO, isToolArea, type ToolArea } from '../utils/toolAreas';
import { toolAreaForRestRoute, sharedAuthorizationMiddleware } from '../middleware/sharedAuthorization';
import { toolRegistryService } from '../services/ToolRegistryService';
import { dispatchMcpToolCall } from '../mcp/server';
import * as bootstrapGateModule from '../mcp/bootstrapGate';
import { authorizationService } from '../services/AuthorizationService';
import { authorizationRepository } from '../services/AuthorizationRepository';
import { projectOwnershipService } from '../services/ProjectOwnershipService';
import * as accountControlService from '../services/AccountControlService';
import { pool } from '../db/connection';
import { MINTABLE_SCOPES } from '../utils/scopeMap';

const UID1 = '00000000-0000-4000-8000-000000000001';
const UID2 = '00000000-0000-4000-8000-000000000002';

interface BuiltinToolParityEntry {
  readonly area: ToolArea;
  readonly method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  readonly restPath: string;
  readonly mcpArgs: Record<string, unknown>;
  readonly neverBlocked?: boolean;
}

const BUILTIN_TOOL_PARITY_MATRIX: Readonly<Record<string, BuiltinToolParityEntry>> = {
  relayhall_task_native_generation: { area: 'tasks', method: 'GET', restPath: `/tasks/${UID1}/native-executions/generations/${UID2}`, mcpArgs: { task: UID1, action: 'read', generationId: UID2 } },
  relayhall_task_native_execution: { area: 'tasks', method: 'GET', restPath: `/tasks/${UID1}/native-executions`, mcpArgs: { task: UID1, action: 'list' } },
  relayhall_task_native_review: { area: 'tasks', method: 'GET', restPath: `/tasks/${UID1}/native-reviews`, mcpArgs: { task: UID1, action: 'list' } },
  relayhall_service_review_requests: { area: 'rest', method: 'GET', restPath: `/services/${UID1}/review-requests`, mcpArgs: { serviceId: UID1 } },
  relayhall_blueprint_list: { area: 'blueprints', method: 'GET', restPath: '/blueprints', mcpArgs: {} },
  relayhall_blueprint_get: { area: 'blueprints', method: 'GET', restPath: `/blueprints/${UID1}`, mcpArgs: { blueprintId: UID1 } },
  relayhall_blueprint_preview: { area: 'blueprints', method: 'POST', restPath: `/blueprints/${UID1}/instantiations/preview`, mcpArgs: { blueprintId: UID1, target: { mode: 'new-project' }, parameterValues: {} } },
  relayhall_blueprint_instantiate: { area: 'blueprints', method: 'POST', restPath: `/blueprints/${UID1}/instantiations`, mcpArgs: { blueprintId: UID1, target: { mode: 'new-project' }, parameterValues: {}, idempotencyKey: 'idem-000000000001' } },
  relayhall_blueprint_setup_preview: { area: 'blueprints', method: 'POST', restPath: `/instantiations/${UID1}/setup/preview`, mcpArgs: { instantiationId: UID1, warrantId: UID2 } },
  relayhall_blueprint_setup: { area: 'blueprints', method: 'POST', restPath: `/instantiations/${UID1}/setup`, mcpArgs: { instantiationId: UID1, warrantId: UID2, tasks: [{ id: UID1, revision: 'a'.repeat(32) }], confirmationHash: 'b'.repeat(64), idempotencyKey: 'idem-000000000002' } },
  relayhall_blueprint_validate: { area: 'blueprints', method: 'POST', restPath: '/blueprints/validate', mcpArgs: { document: {} } },
  relayhall_blueprint_create: { area: 'blueprints', method: 'POST', restPath: '/blueprints', mcpArgs: { document: {} } },
  relayhall_blueprint_version_create: { area: 'blueprints', method: 'POST', restPath: `/blueprints/${UID1}/versions`, mcpArgs: { blueprintId: UID1, document: {} } },
  relayhall_blueprint_draft_edit: { area: 'blueprints', method: 'PATCH', restPath: `/blueprints/${UID1}/versions/1`, mcpArgs: { blueprintId: UID1, version: 1, document: {} } },
  relayhall_blueprint_capture: { area: 'blueprints', method: 'POST', restPath: '/blueprints/capture', mcpArgs: { phaseId: UID1 } },
  relayhall_blueprint_import: { area: 'blueprints', method: 'POST', restPath: '/blueprints/import', mcpArgs: { document: {} } },
  relayhall_blueprint_export: { area: 'blueprints', method: 'GET', restPath: `/blueprints/${UID1}/versions/1/export`, mcpArgs: { blueprintId: UID1, version: 1 } },
  relayhall_blueprint_submit: { area: 'blueprints', method: 'POST', restPath: `/blueprints/${UID1}/versions/1/submit`, mcpArgs: { blueprintId: UID1, version: 1 } },
  relayhall_blueprint_withdraw: { area: 'blueprints', method: 'POST', restPath: `/blueprints/${UID1}/versions/1/withdraw`, mcpArgs: { blueprintId: UID1, version: 1 } },
  relayhall_blueprint_ledger: { area: 'blueprints', method: 'GET', restPath: `/blueprints/${UID1}/instantiations`, mcpArgs: { blueprintId: UID1 } },
  relayhall_principal_whoami: { area: 'access', method: 'GET', restPath: '/principals/me', mcpArgs: {}, neverBlocked: true },
  relayhall_access_preview: { area: 'access', method: 'GET', restPath: '/principals/me/effective-access', mcpArgs: {} },
  relayhall_access_object_get: { area: 'access', method: 'GET', restPath: `/object-access/project/${UID1}`, mcpArgs: { objectType: 'project', objectId: UID1 } },
  relayhall_access_map_categories: { area: 'access', method: 'GET', restPath: '/access-map/categories', mcpArgs: { node: `account:${UID1}` } },
  relayhall_access_map_neighbours: { area: 'access', method: 'GET', restPath: '/access-map/neighbours', mcpArgs: { node: `account:${UID1}` } },
  relayhall_access_map_why: { area: 'access', method: 'GET', restPath: '/access-map/why', mcpArgs: { principal: UID1, object: `project:${UID2}` } },
  relayhall_access_map_path: { area: 'access', method: 'GET', restPath: '/access-map/path', mcpArgs: { from: `account:${UID1}`, to: `project:${UID2}` } },
  relayhall_access_map_requirements: { area: 'access', method: 'GET', restPath: '/access-map/requirements', mcpArgs: { principal: UID1, object: `project:${UID2}` } },
  relayhall_access_map_search: { area: 'access', method: 'GET', restPath: '/access-map/search', mcpArgs: { q: 'demo' } },
  relayhall_access_map_simulate: { area: 'access', method: 'GET', restPath: '/access-map/simulate/summary', mcpArgs: { groupId: UID1 } },
  relayhall_warrant_list: { area: 'access', method: 'GET', restPath: '/delegation/warrants', mcpArgs: {} },
  relayhall_principal_list: { area: 'access', method: 'GET', restPath: '/principals', mcpArgs: {} },
  relayhall_usage_hold_get: { area: 'telemetry', method: 'GET', restPath: '/connector-holds/self', mcpArgs: {} },
  relayhall_usage_hold_list: { area: 'telemetry', method: 'GET', restPath: '/connector-holds', mcpArgs: {} },
  relayhall_usage_quota_report: { area: 'telemetry', method: 'POST', restPath: '/telemetry/quotas', mcpArgs: { schemaVersion: 'rh.usage-quota/1', sourceProduct: 'claude-code', provider: 'anthropic', providerAccountId: 'acct-1', label: 'Fixture', observedAt: '2026-12-05T00:00:00Z', status: 'not-reported', windows: [] } },
  relayhall_usage_quota_list: { area: 'telemetry', method: 'GET', restPath: '/telemetry/quotas', mcpArgs: {} },
  // F7-QUOTA S2 (card 5908f92c): effective limits and headroom, the caller's own by default.
  relayhall_quota_get: { area: 'access', method: 'GET', restPath: '/principals/me/quotas', mcpArgs: {} },
  relayhall_action_items_list: { area: 'rest', method: 'GET', restPath: '/notifications/actions/owner', mcpArgs: {} },
  relayhall_telemetry_presence_list: { area: 'telemetry', method: 'GET', restPath: '/telemetry/presence', mcpArgs: {} },
  relayhall_telemetry_sessions_list: { area: 'telemetry', method: 'GET', restPath: '/telemetry/sessions', mcpArgs: {} },
  relayhall_telemetry_session_get: { area: 'telemetry', method: 'GET', restPath: `/telemetry/sessions/${UID1}`, mcpArgs: { sessionRef: UID1, connectorPrincipalId: UID2 } },
  relayhall_telemetry_stats_get: { area: 'telemetry', method: 'GET', restPath: '/telemetry/stats', mcpArgs: {} },
  relayhall_telemetry_series_get: { area: 'telemetry', method: 'GET', restPath: '/telemetry/stats/series', mcpArgs: {} },
  relayhall_stats_subjects_list: { area: 'telemetry', method: 'GET', restPath: '/stats/subjects', mcpArgs: {} },
  relayhall_stats_work_get: { area: 'telemetry', method: 'GET', restPath: '/stats/work', mcpArgs: {} },
  relayhall_stats_compare_get: { area: 'telemetry', method: 'GET', restPath: '/stats/compare', mcpArgs: { subject: [`account:${UID1}`, `group:${UID2}`] } },
  relayhall_connector_client_get: { area: 'rest', method: 'GET', restPath: '/connectors/client/status', mcpArgs: {} },
  relayhall_task_list: { area: 'tasks', method: 'GET', restPath: '/tasks', mcpArgs: {} },
  relayhall_task_get: { area: 'tasks', method: 'GET', restPath: `/tasks/${UID1}`, mcpArgs: { id: UID1 } },
  relayhall_task_graph: { area: 'tasks', method: 'GET', restPath: '/tasks/graph', mcpArgs: {} },
  relayhall_task_create: { area: 'tasks', method: 'POST', restPath: '/tasks', mcpArgs: { title: 'Parity check task', idempotencyKey: 'idem-000000000003' } },
  relayhall_task_account_owner_get: { area: 'tasks', method: 'GET', restPath: `/tasks/${UID1}/account-owner`, mcpArgs: { task: UID1 } },
  relayhall_task_account_owner_change: { area: 'tasks', method: 'PUT', restPath: `/tasks/${UID1}/account-owner`, mcpArgs: { task: UID1, accountOwnerPrincipalId: UID2, expectedAccountOwnerPrincipalId: null, expectedUpdatedAt: '2026-11-29T00:00:00.000Z', reason: 'Parity audit' } },
  relayhall_task_update: { area: 'tasks', method: 'PATCH', restPath: `/tasks/${UID1}`, mcpArgs: { id: UID1, title: 'Updated' } },
  relayhall_task_dependency_add: { area: 'tasks', method: 'POST', restPath: `/tasks/${UID1}/dependencies`, mcpArgs: { id: UID1, dependsOnId: UID2 } },
  relayhall_task_dependency_remove: { area: 'tasks', method: 'DELETE', restPath: `/tasks/${UID1}/dependencies/${UID2}`, mcpArgs: { id: UID1, dependsOnId: UID2 } },
  relayhall_task_archive: { area: 'tasks', method: 'POST', restPath: `/tasks/${UID1}/archive`, mcpArgs: { id: UID1 } },
  relayhall_task_archive_bulk: { area: 'tasks', method: 'POST', restPath: '/tasks/bulk-archive', mcpArgs: { taskIds: [UID1], idempotencyKey: 'idem-000000000004' } },
  relayhall_task_restore: { area: 'tasks', method: 'POST', restPath: `/tasks/${UID1}/unarchive`, mcpArgs: { id: UID1 } },
  relayhall_task_unarchive_bulk: { area: 'tasks', method: 'POST', restPath: '/tasks/bulk-unarchive', mcpArgs: { taskIds: [UID1], idempotencyKey: 'idem-000000000018' } },
  relayhall_task_move: { area: 'tasks', method: 'PATCH', restPath: `/tasks/${UID1}`, mcpArgs: { id: UID1, status: 'todo' } },
  relayhall_subtask_set: { area: 'tasks', method: 'PATCH', restPath: `/tasks/${UID1}/subtasks/by-id/${UID2}/status`, mcpArgs: { task: UID1, subtaskId: 'st-1', status: 'in-progress' } },
  relayhall_subtask_create: { area: 'tasks', method: 'POST', restPath: `/tasks/${UID1}/subtasks`, mcpArgs: { task: UID1, text: 'Check parity', idempotencyKey: 'idem-000000000005' } },
  relayhall_subtask_reorder: { area: 'tasks', method: 'POST', restPath: `/tasks/${UID1}/subtasks/reorder`, mcpArgs: { task: UID1, order: ['st-1'], idempotencyKey: 'idem-000000000006' } },
  relayhall_subtask_update_text: { area: 'tasks', method: 'PATCH', restPath: `/tasks/${UID1}/subtasks/by-id/st-1/text`, mcpArgs: { task: UID1, subtaskId: 'st-1', text: 'Renamed', idempotencyKey: 'idem-000000000007' } },
  relayhall_task_content_consent_get: { area: 'tasks', method: 'GET', restPath: `/tasks/${UID1}/content-consent`, mcpArgs: { task: UID1 } },
  relayhall_task_stream_list: { area: 'tasks', method: 'GET', restPath: `/tasks/${UID1}/stream`, mcpArgs: { task: UID1 } },
  relayhall_task_agent_writes_list: { area: 'tasks', method: 'GET', restPath: '/tasks/agent-writes', mcpArgs: {} },
  relayhall_task_session_activity_list: { area: 'tasks', method: 'GET', restPath: '/tasks/session-activity', mcpArgs: {} },
  relayhall_task_sessions_get: { area: 'tasks', method: 'GET', restPath: `/tasks/${UID1}/sessions`, mcpArgs: { task: UID1 } },
  relayhall_task_timeline_get: { area: 'tasks', method: 'GET', restPath: `/tasks/${UID1}/timeline`, mcpArgs: { task: UID1 } },
  relayhall_task_invoker_assertion_get: { area: 'tasks', method: 'POST', restPath: `/tasks/${UID1}/invoker-assertion`, mcpArgs: { task: UID1 } },
  relayhall_task_stream_append: { area: 'tasks', method: 'POST', restPath: `/tasks/${UID1}/stream`, mcpArgs: { task: UID1, content: 'Progress' } },
  relayhall_task_report_list: { area: 'tasks', method: 'GET', restPath: `/tasks/${UID1}/reports`, mcpArgs: { task: UID1 } },
  relayhall_task_report_get: { area: 'tasks', method: 'GET', restPath: `/tasks/${UID1}/reports/${UID2}`, mcpArgs: { task: UID1, reportId: UID2 } },
  relayhall_task_report_reconcile: { area: 'tasks', method: 'GET', restPath: `/tasks/${UID1}/report-operations/idem-000000000008`, mcpArgs: { task: UID1, idempotencyKey: 'idem-000000000008', requestHash: 'a'.repeat(64) } },
  relayhall_task_report_save: { area: 'tasks', method: 'POST', restPath: `/tasks/${UID1}/reports`, mcpArgs: { task: UID1, idempotencyKey: 'idem-000000000009', title: 'Report', content: 'Body' } },
  relayhall_task_finish: { area: 'tasks', method: 'POST', restPath: `/tasks/${UID1}/finish`, mcpArgs: { id: UID1, idempotencyKey: 'idem-000000000010', handover: 'Done' } },
  relayhall_task_reference_list: { area: 'tasks', method: 'GET', restPath: `/tasks/${UID1}/references`, mcpArgs: { task: UID1 } },
  relayhall_task_reference_create: { area: 'tasks', method: 'POST', restPath: `/tasks/${UID1}/references`, mcpArgs: { task: UID1, kind: 'url', targetUri: 'https://example.com' } },
  relayhall_task_report_link: { area: 'tasks', method: 'POST', restPath: `/tasks/${UID1}/report-links`, mcpArgs: { task: UID1, reportId: UID2 } },
  relayhall_task_report_unlink: { area: 'tasks', method: 'POST', restPath: `/tasks/${UID1}/report-links/${UID2}/unlink`, mcpArgs: { task: UID1, reportId: UID2, reason: 'Superseded' } },
  relayhall_task_report_links_list: { area: 'tasks', method: 'GET', restPath: `/tasks/${UID1}/report-links`, mcpArgs: { task: UID1 } },
  relayhall_task_success_criteria_set: { area: 'tasks', method: 'PATCH', restPath: `/tasks/${UID1}/success-criteria`, mcpArgs: { task: UID1, criteria: ['Tests pass'] } },
  relayhall_review_run: { area: 'tasks', method: 'POST', restPath: `/tasks/reviewer/${UID1}/run`, mcpArgs: { id: UID1 } },
  relayhall_review_reject: { area: 'tasks', method: 'POST', restPath: `/tasks/reviewer/${UID1}/reject`, mcpArgs: { id: UID1, reason: 'Needs fix' } },
  relayhall_review_escalate: { area: 'tasks', method: 'POST', restPath: `/tasks/reviewer/${UID1}/escalate`, mcpArgs: { id: UID1, reason: 'Blocked' } },
  relayhall_subtask_escalate: { area: 'tasks', method: 'POST', restPath: `/tasks/${UID1}/subtasks/by-id/st-1/escalate`, mcpArgs: { task: UID1, subtaskId: 'st-1', reason: 'Blocked' } },
  relayhall_task_roles_set: { area: 'tasks', method: 'PATCH', restPath: `/tasks/${UID1}/roles`, mcpArgs: { task: UID1, shepherdPrincipalId: UID2 } },
  relayhall_task_rearm: { area: 'tasks', method: 'POST', restPath: `/tasks/${UID1}/rearm`, mcpArgs: { task: UID1 } },
  relayhall_task_guide: { area: 'tasks', method: 'POST', restPath: `/tasks/${UID1}/stream`, mcpArgs: { task: UID1, content: 'Guidance', idempotencyKey: 'idem-000000000011' } },
  relayhall_task_review_controls_get: { area: 'tasks', method: 'GET', restPath: `/tasks/${UID1}/review-controls`, mcpArgs: { task: UID1 } },
  relayhall_task_stuck_raise: { area: 'tasks', method: 'POST', restPath: `/tasks/${UID1}/stuck-escalations`, mcpArgs: { task: UID1, reason: 'Blocked', question: 'Access?', evidence: '403', safeNextStep: 'Retry', requestKey: 'req-example-0001' } },
  relayhall_task_stuck_respond: { area: 'tasks', method: 'POST', restPath: `/tasks/${UID1}/stuck-escalations/${UID2}/response`, mcpArgs: { task: UID1, escalationId: UID2, response: 'Granted', requestKey: 'req-example-0001' } },
  relayhall_task_review_allowance_extend: { area: 'tasks', method: 'POST', restPath: `/tasks/${UID1}/review-limit/extensions`, mcpArgs: { task: UID1, additionalAttempts: 2, reason: 'Human approved', instruction: 'Add 2 attempts', expectedLimit: 3, requestKey: 'req-example-0001' } },
  relayhall_task_resume: { area: 'tasks', method: 'POST', restPath: `/tasks/${UID1}/resume`, mcpArgs: { task: UID1, guidance: 'Resume', requestKey: 'req-example-0001' } },
  relayhall_task_arm: { area: 'tasks', method: 'PATCH', restPath: `/tasks/${UID1}`, mcpArgs: { id: UID1, idempotencyKey: 'idem-000000000012' } },
  relayhall_task_park: { area: 'tasks', method: 'PATCH', restPath: `/tasks/${UID1}`, mcpArgs: { id: UID1, idempotencyKey: 'idem-000000000013' } },
  relayhall_task_claim: { area: 'tasks', method: 'POST', restPath: `/tasks/${UID1}/claim`, mcpArgs: { id: UID1 } },
  relayhall_task_release: { area: 'tasks', method: 'POST', restPath: `/tasks/${UID1}/release`, mcpArgs: { id: UID1 } },
  relayhall_task_recover: { area: 'tasks', method: 'POST', restPath: `/tasks/${UID1}/recover`, mcpArgs: { id: UID1, executionProfile: { serviceId: UID2, descriptorVersion: 1, options: {} } } },
  relayhall_lease_claim: { area: 'tasks', method: 'POST', restPath: `/tasks/orchestration/${UID1}/claim`, mcpArgs: { id: UID1 } },
  relayhall_lease_renew: { area: 'tasks', method: 'POST', restPath: `/tasks/orchestration/${UID1}/lease/${UID2}/heartbeat`, mcpArgs: { id: UID1, leaseId: UID2 } },
  relayhall_lease_release: { area: 'tasks', method: 'POST', restPath: `/tasks/orchestration/${UID1}/lease/${UID2}/release`, mcpArgs: { id: UID1, leaseId: UID2 } },
  relayhall_brief_compile: { area: 'tasks', method: 'POST', restPath: `/tasks/${UID1}/brief`, mcpArgs: { taskId: UID1 } },
  relayhall_knowledge_source_search: { area: 'knowledge', method: 'POST', restPath: '/knowledge-queries', mcpArgs: { query: 'test' } },
  relayhall_knowledge_source_get: { area: 'knowledge', method: 'GET', restPath: '/knowledge-contents', mcpArgs: { handle: 'h-1' } },
  relayhall_knowledge_note_links: { area: 'knowledge', method: 'GET', restPath: '/knowledge-contents/neighbourhood', mcpArgs: { handle: 'h-1' } },
  relayhall_knowledge_note_list: { area: 'knowledge', method: 'GET', restPath: '/knowledge-notes', mcpArgs: { source: UID1 } },
  relayhall_knowledge_note_edges: { area: 'knowledge', method: 'POST', restPath: '/knowledge-contents/edges', mcpArgs: { handles: ['h-1'] } },
  relayhall_knowledge_note_propose: { area: 'knowledge', method: 'POST', restPath: '/knowledge-writes/propose', mcpArgs: { source: UID1, title: 'Note', content: 'Body' } },
  relayhall_knowledge_note_preview: { area: 'knowledge', method: 'POST', restPath: '/knowledge-writes/preview', mcpArgs: { proposalId: UID1 } },
  relayhall_knowledge_note_commit: { area: 'knowledge', method: 'POST', restPath: '/knowledge-writes/commit', mcpArgs: { proposalId: UID1, previewDigest: 'a'.repeat(64), expectedRevision: 'absent', idempotencyKey: 'idem-000000000014' } },
  relayhall_knowledge_document_upload: {
    area: 'knowledge',
    method: 'PUT',
    restPath: '/knowledge-writes/documents/propose',
    mcpArgs: { mediaType: 'text/plain', sha256: 'a'.repeat(64), contentBase64: 'SGVsbG8=', source: UID1 },
  },
  relayhall_knowledge_document_preview: { area: 'knowledge', method: 'POST', restPath: '/knowledge-writes/preview', mcpArgs: { proposalId: UID1 } },
  relayhall_knowledge_document_commit: { area: 'knowledge', method: 'POST', restPath: '/knowledge-writes/commit', mcpArgs: { proposalId: UID1, previewDigest: 'a'.repeat(64), expectedRevision: 'absent', idempotencyKey: 'idem-000000000015' } },
  relayhall_knowledge_document_retire: { area: 'knowledge', method: 'POST', restPath: '/knowledge-writes/propose', mcpArgs: { handle: 'h-1' } },
  relayhall_knowledge_document_status: { area: 'knowledge', method: 'POST', restPath: `/knowledge-sources/${UID1}/documents/status`, mcpArgs: { handle: 'h-1' } },
  relayhall_knowledge_document_resolve: { area: 'knowledge', method: 'POST', restPath: `/knowledge-sources/${UID1}/documents/resolve`, mcpArgs: { sha256: 'a'.repeat(64) } },
  relayhall_knowledge_shared_writers_list: { area: 'knowledge', method: 'GET', restPath: '/knowledge-shared-writers', mcpArgs: { source: UID1 } },
  relayhall_knowledge_access_get: { area: 'knowledge', method: 'GET', restPath: `/knowledge-source-access/${UID1}`, mcpArgs: { source: UID1 } },
  relayhall_knowledge_statistics_get: { area: 'knowledge', method: 'GET', restPath: '/knowledge-source-statistics', mcpArgs: {} },
  relayhall_knowledge_content_statistics_get: { area: 'knowledge', method: 'GET', restPath: `/knowledge-source-content-statistics/${UID1}`, mcpArgs: { source: UID1 } },
  relayhall_knowledge_source_administration_list: { area: 'knowledge', method: 'GET', restPath: '/knowledge-source-administration', mcpArgs: {} },
  relayhall_knowledge_source_registration_list: { area: 'knowledge', method: 'GET', restPath: '/knowledge-source-registrations', mcpArgs: {} },
  relayhall_knowledge_source_registration_get: { area: 'knowledge', method: 'GET', restPath: `/knowledge-source-registrations/${UID1}`, mcpArgs: { serviceId: UID1 } },
  relayhall_knowledge_source_return_bundle_get: { area: 'knowledge', method: 'GET', restPath: `/knowledge-source-registrations/${UID1}/return-bundle`, mcpArgs: { serviceId: UID1 } },
  relayhall_knowledge_source_status_get: { area: 'knowledge', method: 'GET', restPath: `/knowledge-source-status/${UID1}`, mcpArgs: { source: UID1 } },
  relayhall_report_search: { area: 'rest', method: 'GET', restPath: '/reports', mcpArgs: {} },
  relayhall_report_get: { area: 'rest', method: 'GET', restPath: `/reports/${UID1}`, mcpArgs: { reportId: UID1 } },
  relayhall_reports_access_dry_run: { area: 'rest', method: 'GET', restPath: '/reports/access-dry-run', mcpArgs: {} },
  relayhall_report_create: { area: 'rest', method: 'POST', restPath: '/reports', mcpArgs: { title: 'Report', content: 'Body' } },
  relayhall_report_update: { area: 'rest', method: 'PATCH', restPath: `/reports/${UID1}`, mcpArgs: { reportId: UID1, summary: 'Updated' } },
  relayhall_report_restore: { area: 'rest', method: 'POST', restPath: `/reports/${UID1}/restore`, mcpArgs: { reportId: UID1 } },
  relayhall_project_list: { area: 'projects', method: 'GET', restPath: '/projects', mcpArgs: {} },
  relayhall_project_get: { area: 'projects', method: 'GET', restPath: `/projects/${UID1}`, mcpArgs: { id: UID1 } },
  relayhall_project_create: { area: 'projects', method: 'POST', restPath: '/projects', mcpArgs: { name: 'Proj' } },
  relayhall_project_update: { area: 'projects', method: 'PATCH', restPath: `/projects/${UID1}`, mcpArgs: { id: UID1, name: 'Proj 2' } },
  relayhall_project_archive: { area: 'projects', method: 'POST', restPath: `/projects/${UID1}/archive`, mcpArgs: { id: UID1, revision: 'a'.repeat(32) } },
  relayhall_project_restore: { area: 'projects', method: 'POST', restPath: `/projects/${UID1}/unarchive`, mcpArgs: { id: UID1, revision: 'a'.repeat(32) } },
  relayhall_project_resource_list: { area: 'projects', method: 'GET', restPath: `/projects/${UID1}/resources`, mcpArgs: { projectId: UID1 } },
  relayhall_project_resource_get: { area: 'projects', method: 'GET', restPath: `/projects/${UID1}/resources/${UID2}`, mcpArgs: { projectId: UID1, resourceId: UID2 } },
  relayhall_project_resource_create: { area: 'projects', method: 'POST', restPath: `/projects/${UID1}/resources`, mcpArgs: { projectId: UID1, kind: 'reference', name: 'Ref', details: { url: 'https://example.com', category: 'reference' } } },
  relayhall_project_resource_update: { area: 'projects', method: 'PATCH', restPath: `/projects/${UID1}/resources/${UID2}`, mcpArgs: { projectId: UID1, resourceId: UID2, revision: 'a'.repeat(32), kind: 'reference', name: 'Ref 2' } },
  relayhall_project_resource_archive: { area: 'projects', method: 'POST', restPath: `/projects/${UID1}/resources/${UID2}/archive`, mcpArgs: { projectId: UID1, resourceId: UID2, revision: 'a'.repeat(32) } },
  relayhall_project_resource_restore: { area: 'projects', method: 'POST', restPath: `/projects/${UID1}/resources/${UID2}/restore`, mcpArgs: { projectId: UID1, resourceId: UID2, revision: 'a'.repeat(32) } },
  relayhall_project_resource_replace: { area: 'projects', method: 'POST', restPath: `/projects/${UID1}/resources/${UID2}/replace`, mcpArgs: { projectId: UID1, resourceId: UID2, revision: 'a'.repeat(32), idempotencyKey: 'idem-000000000016', kind: 'reference', name: 'Ref 3', details: { url: 'https://example.com', category: 'reference' } } },
  relayhall_project_context_get: { area: 'projects', method: 'GET', restPath: `/projects/${UID1}/context`, mcpArgs: { projectId: UID1 } },
  relayhall_charter_get: { area: 'projects', method: 'GET', restPath: `/projects/${UID1}/charter`, mcpArgs: { projectId: UID1 } },
  relayhall_phase_list: { area: 'phases', method: 'GET', restPath: '/phases', mcpArgs: {} },
  relayhall_phase_get: { area: 'phases', method: 'GET', restPath: `/phases/${UID1}`, mcpArgs: { id: UID1 } },
  relayhall_phase_create: { area: 'phases', method: 'POST', restPath: '/phases', mcpArgs: { name: 'Phase 1', projectId: UID1 } },
  relayhall_phase_update: { area: 'phases', method: 'PATCH', restPath: `/phases/${UID1}`, mcpArgs: { id: UID1, revision: 'a'.repeat(32), name: 'Phase 2' } },
  relayhall_phase_archive: { area: 'phases', method: 'POST', restPath: `/phases/${UID1}/archive`, mcpArgs: { id: UID1, revision: 'a'.repeat(32) } },
  relayhall_phase_restore: { area: 'phases', method: 'POST', restPath: `/phases/${UID1}/unarchive`, mcpArgs: { id: UID1, revision: 'a'.repeat(32) } },
  relayhall_phase_reorder: { area: 'phases', method: 'POST', restPath: `/projects/${UID1}/phases/reorder`, mcpArgs: { projectId: UID1, order: [UID2], idempotencyKey: 'idem-000000000017' } },
  relayhall_skill_list: { area: 'rest', method: 'GET', restPath: '/skills', mcpArgs: {} },
  relayhall_skill_get: { area: 'rest', method: 'GET', restPath: `/skills/${UID1}`, mcpArgs: { id: UID1 } },
  relayhall_skill_file_get: { area: 'rest', method: 'GET', restPath: `/skills/${UID1}/versions/1/files/raw`, mcpArgs: { skillId: UID1, path: 'scripts/run.sh' } },
  relayhall_personality_list: { area: 'rest', method: 'GET', restPath: '/personalities', mcpArgs: {} },
  relayhall_tool_list: { area: 'rest', method: 'GET', restPath: '/tools', mcpArgs: {} },
  relayhall_tool_get: { area: 'rest', method: 'GET', restPath: '/tools/relayhall_task_list', mcpArgs: { idOrSlug: 'relayhall_task_list' } },
  relayhall_service_list: { area: 'rest', method: 'GET', restPath: '/services', mcpArgs: {} },
  relayhall_service_get: { area: 'rest', method: 'GET', restPath: `/services/${UID1}`, mcpArgs: { id: UID1 } },
  relayhall_service_descriptor_get: { area: 'rest', method: 'GET', restPath: `/services/${UID1}/descriptor`, mcpArgs: { serviceId: UID1 } },
  relayhall_service_descriptor_history: { area: 'rest', method: 'GET', restPath: `/services/${UID1}/descriptor/history`, mcpArgs: { serviceId: UID1 } },
  relayhall_service_descriptor_diff: { area: 'rest', method: 'GET', restPath: `/services/${UID1}/descriptor/diff`, mcpArgs: { serviceId: UID1 } },
  relayhall_connector_drift_list: { area: 'rest', method: 'GET', restPath: `/services/${UID1}/drift`, mcpArgs: { serviceId: UID1 } },
  relayhall_connector_drift_remap_preview: { area: 'rest', method: 'POST', restPath: `/services/${UID1}/drift/remap`, mcpArgs: { serviceId: UID1, address: 'model=old', action: 'clear' } },
  relayhall_service_selectability_settings_get: { area: 'rest', method: 'GET', restPath: '/services/selectability/settings', mcpArgs: {} },
  relayhall_service_execution_choices_settings_get: { area: 'rest', method: 'GET', restPath: '/services/execution-choices/settings', mcpArgs: {} },
  relayhall_service_invoker_disclosure_get: { area: 'rest', method: 'GET', restPath: `/services/${UID1}/invoker-disclosure`, mcpArgs: { serviceId: UID1 } },
  relayhall_agent_mint: { area: 'access', method: 'POST', restPath: '/delegation/agent-mints', mcpArgs: { action: 'file', warrantId: UID1, taskId: UID2, scopes: ['tasks:read'], reason: 'Testing parity across REST and MCP' } },
  relayhall_access_request: { area: 'access', method: 'GET', restPath: '/delegation/access-requests/preview', mcpArgs: { action: 'preview' } },
  relayhall_agent_reveal: { area: 'access', method: 'POST', restPath: `/credentials/${UID1}/reveal`, mcpArgs: { credentialId: UID1 } },
  relayhall_agent_revoke: { area: 'access', method: 'POST', restPath: `/credentials/${UID1}/revoke`, mcpArgs: { credentialId: UID1 } },
  relayhall_gateway_verify_identity: { area: 'rest', method: 'POST', restPath: '/gateway/verify', mcpArgs: { platformProvider: 'slack', workspaceId: 'ws-1', externalUserId: 'u-1' } },
  relayhall_gateway_confirm_link: { area: 'rest', method: 'POST', restPath: '/gateway/verifications/confirm', mcpArgs: { challengeId: UID1, confirmCode: 'ABCD', platformProvider: 'slack', workspaceId: 'ws-1', externalUserId: 'u-1' } },
  relayhall_gateway_access_check: { area: 'rest', method: 'POST', restPath: '/gateway/access-check', mcpArgs: { oboToken: 'rhob_test' } },
  relayhall_gateway_execute: { area: 'rest', method: 'POST', restPath: '/gateway/execute', mcpArgs: { oboToken: 'rhob_test', toolName: 'relayhall_task_list', arguments: {} } },
  relayhall_identity_links_list: { area: 'access', method: 'GET', restPath: '/identity-links/platform/me', mcpArgs: {} },
  relayhall_knowledge_repository_list: { area: 'knowledge', method: 'GET', restPath: '/knowledge-repositories', mcpArgs: {} },
  relayhall_knowledge_repository_get: { area: 'knowledge', method: 'GET', restPath: `/knowledge-repositories/${UID1}`, mcpArgs: { repositoryId: UID1 } },
  relayhall_knowledge_forge_list: { area: 'knowledge', method: 'GET', restPath: '/knowledge-repositories/forge-hosts', mcpArgs: {} },
  relayhall_knowledge_forge_discover: { area: 'knowledge', method: 'POST', restPath: `/knowledge-repositories/forge-credentials/${UID1}/discover`, mcpArgs: { credentialId: UID1 } },
  relayhall_knowledge_repository_register: { area: 'access', method: 'POST', restPath: '/delegation/access-requests', mcpArgs: { change: {}, reason: 'Register repository for CodeMap parity check' } },
  relayhall_knowledge_repository_update: { area: 'access', method: 'POST', restPath: '/delegation/access-requests', mcpArgs: { repositoryId: UID1, change: {}, reason: 'Update repository for CodeMap parity check' } },
  relayhall_knowledge_repository_attach: { area: 'access', method: 'POST', restPath: '/delegation/access-requests', mcpArgs: { repositoryId: UID1, change: {}, reason: 'Attach repository for CodeMap parity check' } },
  relayhall_knowledge_repository_detach: { area: 'access', method: 'POST', restPath: '/delegation/access-requests', mcpArgs: { repositoryId: UID1, change: {}, reason: 'Detach repository for CodeMap parity check' } },
  relayhall_knowledge_repository_rebuild: { area: 'access', method: 'POST', restPath: '/delegation/access-requests', mcpArgs: { repositoryId: UID1, reason: 'Rebuild repository for CodeMap parity check' } },
  relayhall_knowledge_repository_unregister: { area: 'access', method: 'POST', restPath: '/delegation/access-requests', mcpArgs: { repositoryId: UID1, reason: 'Unregister repository for CodeMap parity check' } },
  relayhall_knowledge_repository_erase: { area: 'access', method: 'POST', restPath: '/delegation/access-requests', mcpArgs: { repositoryId: UID1, reason: 'Erase repository for CodeMap parity check' } },
  relayhall_codemap_status: { area: 'knowledge', method: 'GET', restPath: `/code-map/repos/${UID1}/status`, mcpArgs: { repositoryId: UID1 } },
  relayhall_codemap_search: { area: 'knowledge', method: 'GET', restPath: `/code-map/repos/${UID1}/search`, mcpArgs: { repositoryId: UID1, q: 'auth' } },
  relayhall_codemap_neighborhood: { area: 'knowledge', method: 'GET', restPath: `/code-map/repos/${UID1}/nodes/node-1/neighborhood`, mcpArgs: { repositoryId: UID1, nodeId: 'node-1' } },
  relayhall_codemap_path: { area: 'knowledge', method: 'GET', restPath: `/code-map/repos/${UID1}/path`, mcpArgs: { repositoryId: UID1, fromNodeId: 'n1', toNodeId: 'n2' } },
  relayhall_codemap_file: { area: 'knowledge', method: 'GET', restPath: `/code-map/repos/${UID1}/file`, mcpArgs: { repositoryId: UID1, path: 'src/index.ts' } },
};

function makeRes() {
  const res: any = {
    statusCode: 200,
    body: null as any,
    locals: {},
    headers: {} as Record<string, string>,
    status(code: number) { res.statusCode = code; return res; },
    json(payload: unknown) { res.body = payload; return res; },
    setHeader(k: string, v: string) { res.headers[k] = v; },
  };
  return res;
}

describe('Tools Page v1.6 human metadata & REST/MCP area-restriction parity (E1128, E1129, E1149)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('defines exactly the 8 canonical areas in fixed order with 1-line explanations', () => {
    expect(TOOL_AREAS).toEqual([
      'tasks',
      'knowledge',
      'blueprints',
      'projects',
      'phases',
      'access',
      'telemetry',
      'rest',
    ]);
    expect(TOOL_AREA_INFO.map((a) => a.area)).toEqual([...TOOL_AREAS]);
    for (const info of TOOL_AREA_INFO) {
      expect(info.title.trim().length).toBeGreaterThan(0);
      expect(info.explanation.trim().length).toBeGreaterThan(10);
      expect(info.explanation.length).toBeLessThanOrEqual(160);
    }
  });

  it('covers every tool in MCP_TOOLS with plain-English unique titles and untruncated plain summaries', () => {
    const mcpNames = MCP_TOOLS.map((t) => t.name);
    const metaNames = Object.keys(BUILTIN_TOOL_HUMAN_METADATA);

    expect(mcpNames.filter((n) => !(n in BUILTIN_TOOL_HUMAN_METADATA))).toEqual([]);
    expect(metaNames.filter((n) => !mcpNames.includes(n))).toEqual([]);

    const seenTitles = new Set<string>();
    for (const tool of MCP_TOOLS) {
      const meta = getBuiltinToolHumanMetadata(tool.name);
      expect(meta).not.toBeNull();
      expect(isToolArea(meta!.area)).toBe(true);
      expect(TOOL_AREA_BY_NAME[tool.name]).toBe(meta!.area);
      expect(meta!.humanTitle.trim().length).toBeGreaterThan(2);
      expect(meta!.humanTitle).not.toContain('relayhall_');
      expect(meta!.humanTitle).not.toBe(tool.name);
      expect(seenTitles.has(meta!.humanTitle.toLowerCase())).toBe(false);
      seenTitles.add(meta!.humanTitle.toLowerCase());

      expect(meta!.humanSummary.trim().length).toBeGreaterThan(10);
      expect(meta!.humanSummary.length).toBeLessThanOrEqual(140);
      expect(meta!.humanSummary).not.toContain('...');
      expect(meta!.humanSummary).not.toContain('relayhall_');
      expect(meta!.humanSummary).not.toMatch(/\b(If-Match|KV-S8|BLUEPRINT_AUTHOR_REQUIRED|rhob_|409)\b/);
      expect(meta!.humanSummary.trim().endsWith('.')).toBe(true);

      expect(meta!.humanLongDescription.trim().length).toBeGreaterThan(5);
      expect(meta!.permissionLabel.trim().length).toBeGreaterThan(2);
      expect(meta!.cliExample.trim()).toMatch(/^relayhall /);
      expect(() => JSON.parse(meta!.mcpExample)).not.toThrow();
      const parsedMcp = JSON.parse(meta!.mcpExample) as { name?: string; arguments?: unknown };
      expect(parsedMcp.name).toBe(tool.name);
      expect(typeof parsedMcp.arguments).toBe('object');
    }
  });

  it('keeps MCP_TOOLS model-facing names and descriptions separate from human metadata', () => {
    for (const tool of MCP_TOOLS) {
      const meta = BUILTIN_TOOL_HUMAN_METADATA[tool.name];
      expect(tool).not.toHaveProperty('humanTitle');
      expect(tool).not.toHaveProperty('humanSummary');
      expect(tool).not.toHaveProperty('area');
      expect(meta.humanTitle).not.toBe(tool.name);
    }
  });

  it('enforces exact REST and MCP area-restriction parity for EVERY built-in tool in MCP_TOOLS (E1149)', async () => {
    const mcpNames = MCP_TOOLS.map((t) => t.name).sort();
    const mappedNames = Object.keys(BUILTIN_TOOL_PARITY_MATRIX).sort();
    expect(mappedNames).toEqual(mcpNames);

    // Mock common authz/DB helpers so sharedAuthorizationMiddleware reaches toolAreaForRestRoute cleanly
    jest.spyOn(bootstrapGateModule, 'bootstrapGate').mockResolvedValue(null);
    jest.spyOn(bootstrapGateModule, 'resolveMcpCaller').mockResolvedValue({
      credentialId: UID1,
      principalId: UID2,
      delegationLinks: null,
      scopes: [...MINTABLE_SCOPES],
      isGatewayService: false,
      gatewayOboContext: null,
    });
    jest.spyOn(authorizationService, 'authorizeRoute').mockReturnValue({ allowed: true, reason: null } as any);
    jest.spyOn(authorizationRepository, 'authorizePoint').mockResolvedValue({ exists: true, concealed: false, allowed: true } as any);
    jest.spyOn(projectOwnershipService, 'access').mockResolvedValue({ allowed: false, reason: 'NO_PROJECT_ADMIN' } as any);
    jest.spyOn(accountControlService, 'resourceAccountControl').mockResolvedValue(null);
    jest.spyOn(pool as any, 'query').mockResolvedValue({ rows: [] });
    jest.spyOn(pool as any, 'connect').mockResolvedValue({ query: jest.fn().mockResolvedValue({ rows: [] }), release: jest.fn() });

    for (const tool of MCP_TOOLS) {
      const entry = BUILTIN_TOOL_PARITY_MATRIX[tool.name];
      expect(entry.area).toBe(TOOL_AREA_BY_NAME[tool.name]);

      const restArea = toolAreaForRestRoute(entry.method, entry.restPath, 'board.example.test');
      const inProcArea = toolAreaForRestRoute(entry.method, entry.restPath, 'in-process.mcp.invalid');
      const mcpResolvedArea = toolRegistryService.resolveMcpToolArea(tool.name, entry.mcpArgs);

      if (entry.neverBlocked) {
        expect(restArea).toBeNull();
        expect(inProcArea).toBeNull();
        expect(mcpResolvedArea).toBeNull();
        continue;
      }

      expect(restArea).toBe(entry.area);
      expect(inProcArea).toBe(entry.area);
      expect(mcpResolvedArea).toBe(entry.area);

      // Restrict ONLY entry.area -> BOTH REST and MCP must refuse with TOOL_AREA_RESTRICTED
      const areaSpy = jest.spyOn(toolRegistryService, 'isAreaAllowedForActor').mockImplementation(
        async (_q, _actor, area) => area !== entry.area,
      );

      const req: any = {
        method: entry.method,
        baseUrl: '',
        path: entry.restPath,
        headers: { host: 'board.example.test' },
        body: {},
        query: {},
        userId: 'carol',
        principal: { id: UID2, handle: 'carol', role: 'user', kind: 'human' },
        scopes: [...MINTABLE_SCOPES],
        authMethod: 'session',
      };
      const res = makeRes();
      let nextCalled = false;
      await sharedAuthorizationMiddleware(req, res, () => { nextCalled = true; });
      expect(nextCalled).toBe(false);
      expect(res.statusCode).toBe(403);
      expect(res.body?.code).toBe('TOOL_AREA_RESTRICTED');
      expect(res.body?.details?.area).toBe(entry.area);

      const mcpRes = await dispatchMcpToolCall(tool.name, entry.mcpArgs, {
        authorization: 'Bearer rh_test_token',
        toolName: tool.name,
      });
      expect(mcpRes.isError).toBe(true);
      expect((mcpRes.content[0] as any)?.text).toContain('TOOL_AREA_RESTRICTED');

      // Restrict a DIFFERENT area -> REST does NOT refuse TOOL_AREA_RESTRICTED
      const otherArea = TOOL_AREAS.find((a) => a !== entry.area)!;
      areaSpy.mockImplementation(async (_q, _actor, area) => area !== otherArea);
      const resAllowed = makeRes();
      let nextOtherCalled = false;
      await sharedAuthorizationMiddleware(req, resAllowed, () => { nextOtherCalled = true; });
      expect(nextOtherCalled).toBe(true);
      expect(resAllowed.statusCode).toBe(200);
      areaSpy.mockRestore();
    }
    expect(toolAreaForRestRoute('GET', '/drift', 'board.example.test')).toBe('rest');
    expect(toolAreaForRestRoute('GET', '/drift', 'in-process.mcp.invalid')).toBe('rest');
  });

  it('never blocks who-am-I or session start-up/bootstrap even when ALL 8 areas are restricted, while restricting non-session brief altitudes', async () => {
    jest.spyOn(bootstrapGateModule, 'bootstrapGate').mockResolvedValue(null);
    jest.spyOn(bootstrapGateModule, 'resolveMcpCaller').mockResolvedValue({
      credentialId: UID1,
      principalId: UID2,
      delegationLinks: null,
      scopes: [...MINTABLE_SCOPES],
      isGatewayService: false,
      gatewayOboContext: null,
    });
    jest.spyOn(authorizationService, 'authorizeRoute').mockReturnValue({ allowed: true, reason: null } as any);
    jest.spyOn(authorizationRepository, 'authorizePoint').mockResolvedValue({ exists: true, concealed: false, allowed: true } as any);
    jest.spyOn(pool as any, 'query').mockResolvedValue({ rows: [] });
    jest.spyOn(pool as any, 'connect').mockResolvedValue({ query: jest.fn().mockResolvedValue({ rows: [] }), release: jest.fn() });

    // ALL 8 areas restricted!
    jest.spyOn(toolRegistryService, 'isAreaAllowedForActor').mockResolvedValue(false);

    // 1. who-am-I: GET /principals/me and relayhall_principal_whoami NEVER blocked
    expect(toolAreaForRestRoute('GET', '/principals/me', 'board.example.test')).toBeNull();
    expect(toolAreaForRestRoute('GET', '/principals/me', 'in-process.mcp.invalid')).toBeNull();
    expect(toolRegistryService.resolveMcpToolArea('relayhall_principal_whoami', {})).toBeNull();
    const whoamiCheck = await toolRegistryService.isMcpToolAreaAllowed('relayhall_principal_whoami', {
      principalId: UID2,
      delegationLinks: null,
      scopes: ['principals:read'],
    });
    expect(whoamiCheck).toEqual({ allowed: true });

    const reqWhoami: any = {
      method: 'GET',
      baseUrl: '',
      path: '/principals/me',
      headers: { host: 'board.example.test' },
      body: {},
      query: {},
      userId: 'carol',
      principal: { id: UID2, handle: 'carol', role: 'user', kind: 'human' },
      scopes: ['principals:read'],
      authMethod: 'session',
    };
    const resWhoami = makeRes();
    let whoamiNext = false;
    await sharedAuthorizationMiddleware(reqWhoami, resWhoami, () => { whoamiNext = true; });
    expect(whoamiNext).toBe(true);

    // 2. Session start-up / bootstrap: POST /principals/me/brief and relayhall_brief_compile({ session: true }) NEVER blocked
    expect(toolAreaForRestRoute('POST', '/principals/me/brief', 'board.example.test')).toBeNull();
    expect(toolAreaForRestRoute('POST', '/principals/me/brief', 'in-process.mcp.invalid')).toBeNull();
    expect(toolRegistryService.resolveMcpToolArea('relayhall_brief_compile', { session: true })).toBeNull();
    const sessionBriefCheck = await toolRegistryService.isMcpToolAreaAllowed(
      'relayhall_brief_compile',
      { principalId: UID2, delegationLinks: null, scopes: [] },
      { session: true },
    );
    expect(sessionBriefCheck).toEqual({ allowed: true });

    const reqSessionBrief: any = {
      method: 'POST',
      baseUrl: '',
      path: '/principals/me/brief',
      headers: { host: 'board.example.test' },
      body: {},
      query: {},
      userId: 'carol',
      principal: { id: UID2, handle: 'carol', role: 'user', kind: 'human' },
      scopes: [],
      authMethod: 'bearer',
    };
    const resSessionBrief = makeRes();
    let sessionBriefNext = false;
    await sharedAuthorizationMiddleware(reqSessionBrief, resSessionBrief, () => { sessionBriefNext = true; });
    expect(sessionBriefNext).toBe(true);

    // 3. Non-session brief altitudes map identically on REST & MCP to tasks/phases/projects
    expect(toolAreaForRestRoute('POST', `/tasks/${UID1}/brief`)).toBe('tasks');
    expect(toolRegistryService.resolveMcpToolArea('relayhall_brief_compile', { taskId: UID1 })).toBe('tasks');
    expect(toolAreaForRestRoute('POST', `/phases/${UID1}/brief`)).toBe('phases');
    expect(toolRegistryService.resolveMcpToolArea('relayhall_brief_compile', { phaseId: UID1 })).toBe('phases');
    expect(toolAreaForRestRoute('POST', `/projects/${UID1}/brief`)).toBe('projects');
    expect(toolRegistryService.resolveMcpToolArea('relayhall_brief_compile', { projectId: UID1 })).toBe('projects');
  });

  it('refuses empty audience with explicit 400 EMPTY_AREA_AUDIENCE when restricting an area', async () => {
    const fakeClient: any = { query: jest.fn() };
    const auditActor = { principalId: UID1, handle: 'root', role: 'admin', authMethod: 'session' } as any;
    const stepUp = { tokenId: 'su-1', method: 'password' };

    for (const emptyMembers of [[], undefined, null]) {
      await expect(
        toolRegistryService.setAreaAudienceWithin(
          fakeClient,
          'projects',
          'restricted',
          emptyMembers,
          auditActor,
          stepUp,
        ),
      ).rejects.toMatchObject({
        status: 400,
        code: 'EMPTY_AREA_AUDIENCE',
      });
    }
    expect(fakeClient.query).not.toHaveBeenCalled();
  });
});
