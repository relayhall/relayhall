/**
 * ExecutionChoicesSettingsService — Execution Options v3.8 §9, §18 row 13 & Q10a,
 * extended with E1543 read-only switch preflight (Gap EC-1).
 *
 * Manages the board-wide `executionChoicesEnforced` singleton switch (`FALSE` by
 * default across migrations, builds, and server boot). Only an administrator
 * login session with a single-use step-up confirmation may flip it ON or OFF.
 */
import type { PoolClient } from 'pg';
import { pool as defaultPool } from '../db/connection';
import type { AuthorizationActor } from './AuthorizationService';
import { auditService, type AuditActor } from './AuditService';
import { executionDriftService } from './ExecutionDriftService';
import { stepUpRequiredError, stepUpService } from './StepUpService';
import type { DriftClass, DriftItem, DriftRole } from '../utils/optionDrift';

export interface Queryable {
  query: (text: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }>;
}

export const EXECUTION_CHOICES_ENFORCE_STEP_UP_ACTION = 'service.execution_choices.enforce' as const;
export const EXECUTION_CHOICES_SETTINGS_STEP_UP_TARGET = 'execution-choices-settings' as const;
export const EXECUTION_CHOICES_PREFLIGHT_WINDOW_DAYS = 30;
export const EXECUTION_CHOICES_PREFLIGHT_AUDIT_LIMIT = 25;
export const EXECUTION_CHOICES_PREFLIGHT_OPEN_TASK_LIMIT = 500;

export interface ExecutionChoicesSettings {
  executionChoicesEnforced: boolean;
  updatedByPrincipalId: string | null;
  updatedAt: string | null;
}

export interface ExecutionChoicesAuditSample {
  id: string;
  occurredAt: string;
  resourceType: string;
  resourceId: string | null;
  reason: string;
  role: string | null;
  field: string | null;
  serviceId: string | null;
}

export interface ExecutionChoicesPreflightFindingItem {
  class: DriftClass;
  address: string;
  legacyLabel: string;
  field: string | null;
  heldValue?: string;
}

export interface ExecutionChoicesPreflightFinding {
  targetType: 'task' | 'project_default' | 'phase_default' | 'blueprint';
  targetId: string;
  targetTitle: string;
  targetStatus: string | null;
  taskKey: string | null;
  role: DriftRole;
  serviceId: string;
  serviceSlug: string;
  serviceName: string;
  classes: DriftClass[];
  findings: ExecutionChoicesPreflightFindingItem[];
}

export interface ExecutionChoicesPreflightReport {
  executionChoicesEnforced: boolean;
  windowDays: number;
  counts: {
    wouldRefuseAuditCount: number;
    wouldRefuseByReason: Record<string, number>;
    affectedOpenTaskCount: number;
    affectedDefaultCount: number;
    affectedBlueprintCount: number;
    totalAffectedHolders: number;
  };
  recentWouldRefuseSamples: ExecutionChoicesAuditSample[];
  affectedOpenTasks: ExecutionChoicesPreflightFinding[];
  affectedDefaults: ExecutionChoicesPreflightFinding[];
  affectedBlueprints: ExecutionChoicesPreflightFinding[];
}

function isModelOrEffortItem(address: string): boolean {
  return address.startsWith('model=') || address.startsWith('effort=');
}

function isExecutionChoicesSensitive(classes: readonly DriftClass[], items: ReadonlyArray<{ address: string }>): boolean {
  return classes.includes('NEVER_OFFERED') || items.some((item) => isModelOrEffortItem(item.address));
}

function filterSensitiveItems(
  items: ReadonlyArray<{ class?: DriftClass; address: string; legacyLabel: string; field?: string; heldValue?: string }>,
): ExecutionChoicesPreflightFindingItem[] {
  return items
    .filter((item) => item.class === 'NEVER_OFFERED' || isModelOrEffortItem(item.address))
    .map((item) => ({
      class: item.class ?? 'NEVER_OFFERED',
      address: item.address,
      legacyLabel: item.legacyLabel,
      field: item.field ?? null,
      ...(item.heldValue !== undefined ? { heldValue: item.heldValue } : {}),
    }));
}

function parseJsonRecord(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function extractAuditSummary(metadataRaw: unknown): { reason: string; role: string | null; field: string | null; serviceId: string | null } {
  const meta = parseJsonRecord(metadataRaw);
  const role = typeof meta.role === 'string' && meta.role ? meta.role : null;
  const serviceId = typeof meta.serviceId === 'string' && meta.serviceId ? meta.serviceId.toLowerCase() : null;
  if (typeof meta.reason === 'string' && meta.reason) {
    return {
      reason: meta.reason,
      role,
      field: typeof meta.field === 'string' ? meta.field : null,
      serviceId,
    };
  }
  if (Array.isArray(meta.findings) && meta.findings.length > 0) {
    const first = parseJsonRecord(meta.findings[0]);
    const code = typeof first.code === 'string' && first.code ? first.code : 'OTHER';
    const field = typeof first.field === 'string' && first.field ? first.field : null;
    return { reason: code, role, field, serviceId };
  }
  return { reason: 'OTHER', role, field: null, serviceId };
}

export class ExecutionChoicesSettingsService {
  async getSettings(q: Queryable = defaultPool): Promise<ExecutionChoicesSettings> {
    const res = await q.query(
      `SELECT execution_choices_enforced, updated_by_principal_id::text AS updated_by_principal_id, updated_at
         FROM execution_choices_settings
        WHERE id = TRUE`,
    );
    const row = res.rows[0];
    return {
      executionChoicesEnforced: Boolean(row?.execution_choices_enforced),
      updatedByPrincipalId: row?.updated_by_principal_id ? String(row.updated_by_principal_id) : null,
      updatedAt: row?.updated_at ? new Date(row.updated_at).toISOString() : null,
    };
  }

  async isEnforced(q: Queryable = defaultPool): Promise<boolean> {
    const s = await this.getSettings(q);
    return s.executionChoicesEnforced;
  }

  /**
   * Read-only switch-on preflight report (E1543 Gap EC-1).
   * Inspects recent `task.execution_choices.would_refuse` audit events plus open Tasks,
   * Project/Phase defaults, and published Blueprints carrying `NEVER_OFFERED` or
   * non-offered `model`/`effort` choices that enforcement would refuse or auto-run-block.
   */
  async preflightEnforcementSwitch(
    q: Queryable = defaultPool,
    viewer: AuthorizationActor | null = null,
  ): Promise<ExecutionChoicesPreflightReport> {
    const settings = await this.getSettings(q);

    // 1. Recent would-refuse audit rows in window (no secret values disclosed).
    const [auditCountRes, auditRowsRes, openTasksRes, defaultsRes, blueprintsRes] = await Promise.all([
      q.query(
        `SELECT COUNT(*)::int AS c
           FROM audit_events
          WHERE action = 'task.execution_choices.would_refuse'
            AND occurred_at >= NOW() - ($1::int * INTERVAL '1 day')`,
        [EXECUTION_CHOICES_PREFLIGHT_WINDOW_DAYS],
      ),
      q.query(
        `SELECT id::text AS id, occurred_at, resource_type, resource_id::text AS resource_id, metadata
           FROM audit_events
          WHERE action = 'task.execution_choices.would_refuse'
            AND occurred_at >= NOW() - ($1::int * INTERVAL '1 day')
          ORDER BY occurred_at DESC, id DESC
          LIMIT 200`,
        [EXECUTION_CHOICES_PREFLIGHT_WINDOW_DAYS],
      ),
      q.query(
        `SELECT id::text AS id, title, status
           FROM tasks
          WHERE archived_at IS NULL
            AND status NOT IN ('completed', 'archived')
          ORDER BY updated_at DESC NULLS LAST, id ASC
          LIMIT $1`,
        [EXECUTION_CHOICES_PREFLIGHT_OPEN_TASK_LIMIT],
      ),
      q.query(
        `SELECT DISTINCT d.scope_type, d.scope_id::text AS scope_id,
                CASE WHEN d.scope_type = 'project' THEN p.name ELSE ph.name END AS scope_name,
                CASE WHEN d.scope_type = 'project' THEN p.status ELSE ph.status END AS scope_status
           FROM scope_default_role_profiles d
           LEFT JOIN projects p ON d.scope_type = 'project' AND p.id = d.scope_id
           LEFT JOIN phases ph ON d.scope_type = 'phase' AND ph.id = d.scope_id
          WHERE (d.scope_type = 'project' AND p.id IS NOT NULL AND p.status <> 'archived')
             OR (d.scope_type = 'phase' AND ph.id IS NOT NULL AND ph.status <> 'archived')
          ORDER BY d.scope_type ASC, scope_id ASC`,
      ),
      q.query(
        `SELECT b.id::text AS id, b.key, v.version, v.document
           FROM blueprints b
           JOIN blueprint_versions v ON v.id = b.published_version_id
          WHERE v.status = 'published'
          ORDER BY b.key ASC`,
      ),
    ]);

    const wouldRefuseByReason: Record<string, number> = {};
    const recentWouldRefuseSamples: ExecutionChoicesAuditSample[] = [];
    for (const row of auditRowsRes.rows ?? []) {
      const parsed = extractAuditSummary(row.metadata);
      wouldRefuseByReason[parsed.reason] = (wouldRefuseByReason[parsed.reason] ?? 0) + 1;
      if (recentWouldRefuseSamples.length < EXECUTION_CHOICES_PREFLIGHT_AUDIT_LIMIT) {
        recentWouldRefuseSamples.push({
          id: String(row.id),
          occurredAt: new Date(row.occurred_at).toISOString(),
          resourceType: String(row.resource_type ?? 'task'),
          resourceId: row.resource_id ? String(row.resource_id) : null,
          reason: parsed.reason,
          role: parsed.role,
          field: parsed.field,
          serviceId: parsed.serviceId,
        });
      }
    }

    // 2. Open Tasks with NEVER_OFFERED or non-offered model/effort drift.
    const openTaskRows = openTasksRes.rows ?? [];
    const taskMetaById = new Map<string, { title: string; status: string }>();
    const openTaskIds: string[] = [];
    for (const r of openTaskRows) {
      const id = String(r.id).toLowerCase();
      openTaskIds.push(id);
      taskMetaById.set(id, { title: String(r.title ?? ''), status: String(r.status ?? '') });
    }
    const driftedByTask = openTaskIds.length > 0
      ? await executionDriftService.driftedRolesForTasks(q, openTaskIds)
      : new Map();

    // 3. Project/Phase defaults with NEVER_OFFERED or non-offered model/effort drift.
    const defaultRows = defaultsRes.rows ?? [];
    const defaultDrifts: Array<{ row: any; drifted: Awaited<ReturnType<typeof executionDriftService.driftedScopeDefaults>> }> = [];
    for (const row of defaultRows) {
      const scopeType = String(row.scope_type) as 'project' | 'phase';
      const scopeId = String(row.scope_id).toLowerCase();
      const drifted = await executionDriftService.driftedScopeDefaults(q, scopeType, scopeId);
      if (drifted.length > 0) defaultDrifts.push({ row, drifted });
    }

    // 4. Published Blueprints judged against current Connector descriptors.
    const effectiveViewer: AuthorizationActor = viewer ?? {
      principalId: null,
      handle: 'system-preflight',
      role: 'admin',
      scopes: ['root'],
      authenticated: true,
    };
    const blueprintFindingsRaw: Array<{ bpRow: any; mark: Awaited<ReturnType<typeof executionDriftService.judgeBlueprintDocument>>[number] }> = [];
    for (const bpRow of blueprintsRes.rows ?? []) {
      const marks = await executionDriftService.judgeBlueprintDocument(q, bpRow.document, effectiveViewer);
      for (const mark of marks) {
        if (mark.checkedAtSetup || !mark.serviceId) continue;
        const items = mark.items ?? [];
        if (!isExecutionChoicesSensitive(mark.classes, items)) continue;
        blueprintFindingsRaw.push({ bpRow, mark });
      }
    }

    // Collect every referenced serviceId to attach human-readable slug + name in one query.
    const serviceIds = new Set<string>();
    for (const roles of driftedByTask.values()) {
      for (const d of roles) {
        if (isExecutionChoicesSensitive(d.classes, d.items)) serviceIds.add(d.serviceId.toLowerCase());
      }
    }
    for (const entry of defaultDrifts) {
      for (const d of entry.drifted) {
        if (isExecutionChoicesSensitive(d.classes, d.items)) serviceIds.add(d.serviceId.toLowerCase());
      }
    }
    for (const entry of blueprintFindingsRaw) {
      if (entry.mark.serviceId) serviceIds.add(entry.mark.serviceId.toLowerCase());
    }

    const serviceMeta = new Map<string, { slug: string; name: string }>();
    if (serviceIds.size > 0) {
      const svcRes = await q.query(
        `SELECT id::text AS id, slug, name FROM services WHERE id = ANY($1::uuid[])`,
        [[...serviceIds]],
      );
      for (const s of svcRes.rows ?? []) {
        serviceMeta.set(String(s.id).toLowerCase(), {
          slug: String(s.slug ?? ''),
          name: String(s.name ?? s.slug ?? ''),
        });
      }
    }

    const affectedOpenTasks: ExecutionChoicesPreflightFinding[] = [];
    for (const [taskId, roles] of driftedByTask) {
      const meta = taskMetaById.get(taskId);
      for (const d of roles) {
        if (!isExecutionChoicesSensitive(d.classes, d.items)) continue;
        const sid = d.serviceId.toLowerCase();
        const sm = serviceMeta.get(sid);
        const filteredItems = filterSensitiveItems(
          d.items.map((item: DriftItem) => ({ ...item, class: item.class ?? d.classes[0] ?? 'NEVER_OFFERED' })),
        );
        affectedOpenTasks.push({
          targetType: 'task',
          targetId: taskId,
          targetTitle: meta?.title ?? taskId,
          targetStatus: meta?.status ?? null,
          taskKey: null,
          role: d.role,
          serviceId: sid,
          serviceSlug: sm?.slug ?? '',
          serviceName: sm?.name ?? sid,
          classes: d.classes,
          findings: filteredItems,
        });
      }
    }

    const affectedDefaults: ExecutionChoicesPreflightFinding[] = [];
    for (const { row, drifted } of defaultDrifts) {
      const scopeType = String(row.scope_type);
      const scopeId = String(row.scope_id).toLowerCase();
      for (const d of drifted) {
        if (!isExecutionChoicesSensitive(d.classes, d.items)) continue;
        const sid = d.serviceId.toLowerCase();
        const sm = serviceMeta.get(sid);
        const filteredItems = filterSensitiveItems(
          d.items.map((item: DriftItem) => ({ ...item, class: item.class ?? d.classes[0] ?? 'NEVER_OFFERED' })),
        );
        affectedDefaults.push({
          targetType: scopeType === 'phase' ? 'phase_default' : 'project_default',
          targetId: scopeId,
          targetTitle: String(row.scope_name ?? scopeId),
          targetStatus: row.scope_status ? String(row.scope_status) : null,
          taskKey: null,
          role: d.role,
          serviceId: sid,
          serviceSlug: sm?.slug ?? '',
          serviceName: sm?.name ?? sid,
          classes: d.classes,
          findings: filteredItems,
        });
      }
    }

    const affectedBlueprints: ExecutionChoicesPreflightFinding[] = blueprintFindingsRaw.map(({ bpRow, mark }) => {
      const sid = String(mark.serviceId).toLowerCase();
      const sm = serviceMeta.get(sid);
      const filteredItems = filterSensitiveItems((mark.items ?? []) as any);
      return {
        targetType: 'blueprint',
        targetId: String(bpRow.id).toLowerCase(),
        targetTitle: `${String(bpRow.key)} v${String(bpRow.version)}`,
        targetStatus: 'published',
        taskKey: mark.taskKey,
        role: mark.role,
        serviceId: sid,
        serviceSlug: sm?.slug ?? '',
        serviceName: mark.connectorName ?? sm?.name ?? sid,
        classes: mark.classes,
        findings: filteredItems,
      };
    });

    const totalCount = Number(auditCountRes.rows?.[0]?.c ?? 0);
    return {
      executionChoicesEnforced: settings.executionChoicesEnforced,
      windowDays: EXECUTION_CHOICES_PREFLIGHT_WINDOW_DAYS,
      counts: {
        wouldRefuseAuditCount: totalCount,
        wouldRefuseByReason,
        affectedOpenTaskCount: affectedOpenTasks.length,
        affectedDefaultCount: affectedDefaults.length,
        affectedBlueprintCount: affectedBlueprints.length,
        totalAffectedHolders: affectedOpenTasks.length + affectedDefaults.length + affectedBlueprints.length,
      },
      recentWouldRefuseSamples,
      affectedOpenTasks,
      affectedDefaults,
      affectedBlueprints,
    };
  }

  /**
   * Administrator-only switch act (`PUT /api/services/execution-choices/settings`).
   * Consumes single-use step-up inside the transaction before flipping the flag.
   */
  async setEnforcementSwitch(
    client: PoolClient,
    input: {
      enforced: boolean;
      actorPrincipalId: string;
      stepUpToken?: string;
      auditActor: AuditActor;
    },
  ): Promise<ExecutionChoicesSettings> {
    const token = typeof input.stepUpToken === 'string' ? input.stepUpToken.trim() : '';
    if (!token) {
      throw await stepUpRequiredError(
        input.actorPrincipalId,
        EXECUTION_CHOICES_ENFORCE_STEP_UP_ACTION,
        EXECUTION_CHOICES_SETTINGS_STEP_UP_TARGET,
        'Changing executionChoicesEnforced requires a single-use step-up confirmation',
        client,
      );
    }
    const consumed = await stepUpService.consume(client, {
      token,
      principalId: input.actorPrincipalId,
      action: EXECUTION_CHOICES_ENFORCE_STEP_UP_ACTION,
      targetId: EXECUTION_CHOICES_SETTINGS_STEP_UP_TARGET,
    });

    const before = await this.getSettings(client);
    const updatedRes = await client.query(
      `UPDATE execution_choices_settings
          SET execution_choices_enforced = $1,
              updated_by_principal_id = $2::uuid,
              updated_at = NOW()
        WHERE id = TRUE
        RETURNING execution_choices_enforced, updated_by_principal_id::text AS updated_by_principal_id, updated_at`,
      [input.enforced, input.actorPrincipalId],
    );
    const row = updatedRes.rows[0];

    await auditService.record({
      action: 'execution_choices.enforce',
      actor: input.auditActor,
      resourceType: 'execution_choices_settings',
      resourceId: null,
      metadata: {
        previous: before.executionChoicesEnforced,
        next: Boolean(row.execution_choices_enforced),
        stepUpTokenId: consumed.tokenId,
        stepUpMethod: consumed.method,
      },
    }, client);

    return {
      executionChoicesEnforced: Boolean(row.execution_choices_enforced),
      updatedByPrincipalId: row.updated_by_principal_id ? String(row.updated_by_principal_id) : null,
      updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null,
    };
  }
}

export const executionChoicesSettingsService = new ExecutionChoicesSettingsService();
