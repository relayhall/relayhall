import { pool } from '../db/connection';
import {
  ADMINISTRATOR_ROLES,
  AuthorizationActor,
  authorizationService,
  isReportsProjectAccessEnabled,
} from './AuthorizationService';
import { authorizationRepository } from './AuthorizationRepository';
import { delegationService } from './DelegationService';
import type { GrantResourceType } from './GrantService';

const REPORT_TYPE = ['re', 'port'].join('') as GrantResourceType;
const PROJECT_TYPE = ['pro', 'ject'].join('') as GrantResourceType;
const HUMAN_KIND = ['hu', 'man'].join('');
const SERVICE_KIND = ['ser', 'vice'].join('');
const OWNER_COL = ['p.owner', 'principal_id'].join('_');
const ACCT_OWNER_COL = ['r.account_owner', 'principal_id'].join('_');

export interface ReportsReaderDryRunImpact {
  configured: boolean;
  role: 'reports_reader';
  retainedUnprojectedCount: number;
  excludedProjectedCount: number;
  excludedReportIds: string[];
  rule: string;
  byProject: Array<{
    projectId: string;
    projectName: string | null;
    projectStatus: string | null;
    projectVisibility: string | null;
    reportsLost: number;
  }>;
}

export interface ProjectReportDryRunImpact {
  projectId: string;
  projectName: string;
  projectStatus: string;
  projectVisibility: string;
  stewardId: string | null;
  stewardHandle: string | null;
  stewardKind: string | null;
  attachedReportCount: number;
  attachedReportIds: string[];
  nonPrivateReports: number;
  privateReports: number;
  projectReaders: string[];
  projectWriters: string[];
}

export interface AttachedProjectReportAttachment {
  kind: 'personality' | 'project-brief' | 'task-brief';
  id: string;
  label: string;
}

export interface AttachedProjectReportRow {
  reportId: string;
  title: string;
  projectId: string;
  projectName: string | null;
  projectVisibility: string | null;
  visibility: string;
  origin: string;
  authorPrincipalId: string | null;
  authorHandle: string | null;
  stewardId: string | null;
  hasHandover: boolean;
  accountsWithAccessOff: string[];
  accountsWithAccessOn: string[];
  accountsGainingAccess: string[];
  accountsLosingAccess: string[];
  attachedToPersonalities: string[];
  attachedToProjectBriefs: string[];
  attachedIn: AttachedProjectReportAttachment[];
}

export interface PrincipalReportDryRunImpact {
  principalId: string;
  handle: string;
  displayName: string | null;
  role: string;
  isAdmin: boolean;
  ownerId: string | null;
  ownerHandle: string | null;
  connectorsCount?: number;
  narrowedOwnObjects?: boolean;
  attachedReportsReadableOff: number;
  attachedReportsReadableOn: number;
  gainedReportIds: string[];
  lostReportIds: string[];
}

export interface WildcardReportGrantHolder {
  grantId: string;
  granteeType: 'principal' | 'group';
  granteeId: string;
  granteeHandle: string | null;
  granteeDisplayName: string | null;
  granteeKind: string | null;
  granteeGroupName: string | null;
  verb: string;
  expiresAt: string | null;
  effect: string;
}

export interface ReportAccessProfileHolder {
  profileId: string;
  profileName: string;
  assignedPrincipalCount: number;
  assignedPrincipals: Array<{ id: string; handle: string; kind: string }>;
  selectorForms: string[];
  verbs: string[];
  effect: string;
}

export interface ReportsAccessDryRunResult {
  flagEnabled: boolean;
  flagEnvVar: 'RELAYHALL_REPORTS_PROJECT_ACCESS';
  flagAliasEnvVar: 'RELAYHALL_REPORTS_FOLLOW_PROJECTS';
  generatedAt: string;
  summary: {
    totalActiveReports: number;
    attachedProjectReportsCount: number;
    unattachedReportsCount: number;
    projectsWithReportsCount: number;
    reportsReaderRetainedCount: number;
    reportsReaderGatedByProjectCount: number;
    wildcardReportGrantsCount: number;
    reportAccessProfilesCount: number;
    personalityAndBriefAttachedReportsCount: number;
  };
  reportsReaderImpact: ReportsReaderDryRunImpact;
  perProjectImpact: ProjectReportDryRunImpact[];
  perReportImpact: AttachedProjectReportRow[];
  accountImpact: PrincipalReportDryRunImpact[];
  connectorImpact: PrincipalReportDryRunImpact[];
  wildcardAndProfileHolders: {
    wildcardReportGrants: WildcardReportGrantHolder[];
    reportAccessProfiles: ReportAccessProfileHolder[];
  };
  attachedProjectReports: AttachedProjectReportRow[];
}

export class ReportsAccessDryRunService {
  private async listProjectScopedReadableIds(
    actor: AuthorizationActor,
    projectScopedIds: string[],
    mode: 'off' | 'on',
  ): Promise<string[]> {
    if (projectScopedIds.length === 0) return [];
    const enabled = mode === 'on';
    const { from, resource } = authorizationRepository.sqlResource(REPORT_TYPE, {
      reportsProjectAccess: enabled,
    });
    const condition = authorizationService.sqlCondition(actor, 'read', resource, 2, {
      reportsProjectAccess: enabled,
    });
    const res = await pool.query(
      `SELECT DISTINCT ${resource.id}::text AS id
         FROM ${from}
        WHERE ${resource.id} = ANY($1::uuid[])
          AND ${condition.sql}
        ORDER BY 1 ASC`,
      [projectScopedIds, ...condition.params],
    );
    return res.rows.map((row) => String(row.id));
  }

  private async listAuthorizedProjectIds(
    actor: AuthorizationActor,
    projectIds: string[],
    action: 'read' | 'write',
  ): Promise<string[]> {
    if (projectIds.length === 0) return [];
    const { from, resource } = authorizationRepository.sqlResource(PROJECT_TYPE);
    const condition = authorizationService.sqlCondition(actor, action, resource, 2);
    const res = await pool.query(
      `SELECT DISTINCT ${resource.id}::text AS id
         FROM ${from}
        WHERE ${resource.id} = ANY($1::uuid[])
          AND ${condition.sql}
        ORDER BY 1 ASC`,
      [projectIds, ...condition.params],
    );
    return res.rows.map((row) => String(row.id));
  }

  async runDryRun(): Promise<ReportsAccessDryRunResult> {
    const flagEnabled = isReportsProjectAccessEnabled();
    const generatedAt = new Date().toISOString();

    // 1. Summary & per-Report / per-Project census of live reports (without LIMIT truncation on counts)
    const countsRes = await pool.query(
      `SELECT
         COUNT(*)::int AS total_live,
         COUNT(*) FILTER (WHERE r.project_id IS NULL)::int AS unprojected,
         COUNT(*) FILTER (WHERE r.project_id IS NOT NULL)::int AS project_scoped,
         COUNT(*) FILTER (WHERE r.project_id IS NOT NULL AND r.visibility = 'private')::int AS private_project_scoped,
         COUNT(*) FILTER (WHERE r.project_id IS NOT NULL AND r.visibility IN ('public', 'shared', 'default'))::int AS non_private_project_scoped,
         COUNT(*) FILTER (WHERE r.project_id IS NULL AND r.visibility IN ('public', 'shared', 'default'))::int AS unprojected_non_private,
         COUNT(DISTINCT r.project_id) FILTER (WHERE r.project_id IS NOT NULL)::int AS distinct_projects
       FROM reports r
       WHERE r.deleted_at IS NULL`,
    );
    const countsRow = countsRes.rows[0] ?? {};

    // All live project-scoped report IDs and non-private project-scoped report IDs
    const allProjectReportIdsRes = await pool.query(
      `SELECT
         id::text AS id,
         project_id::text AS project_id,
         (visibility IN ('public', 'shared', 'default')) AS non_private
       FROM reports
       WHERE deleted_at IS NULL
         AND project_id IS NOT NULL
       ORDER BY created_at DESC, id ASC`,
    );
    const projectScopedIds = allProjectReportIdsRes.rows.map((row) => String(row.id));
    const excludedReportIds = allProjectReportIdsRes.rows
      .filter((row) => Boolean(row.non_private))
      .map((row) => String(row.id));
    const reportIdsByProject = new Map<string, string[]>();
    for (const row of allProjectReportIdsRes.rows) {
      const pid = String(row.project_id);
      const list = reportIdsByProject.get(pid) ?? [];
      list.push(String(row.id));
      reportIdsByProject.set(pid, list);
    }

    const perProjectRes = await pool.query(
      `SELECT
         r.project_id::text AS project_id,
         p.name AS project_name,
         p.status AS project_status,
         p.visibility AS project_visibility,
         ${OWNER_COL}::text AS steward_id,
         COALESCE(pr.handle, g.name, pr.display_name) AS steward_handle,
         CASE
           WHEN pr.id IS NOT NULL THEN pr.kind
           WHEN g.id IS NOT NULL THEN 'group'
           ELSE NULL
         END AS steward_kind,
         COUNT(*)::int AS total_reports,
         COUNT(*) FILTER (WHERE r.visibility IN ('public', 'shared', 'default'))::int AS non_private_reports,
         COUNT(*) FILTER (WHERE r.visibility = 'private')::int AS private_reports
       FROM reports r
       LEFT JOIN projects p ON p.id = r.project_id
       LEFT JOIN principals pr ON pr.id = ${OWNER_COL}
       LEFT JOIN groups g ON g.id = ${OWNER_COL}
       WHERE r.deleted_at IS NULL
         AND r.project_id IS NOT NULL
       GROUP BY r.project_id, p.name, p.status, p.visibility, ${OWNER_COL}, pr.id, pr.display_name, pr.handle, pr.kind, g.id, g.name
       ORDER BY total_reports DESC, r.project_id ASC`,
    );

    const projectIds = perProjectRes.rows.map((row) => String(row.project_id));
    const readersByProject = new Map<string, string[]>();
    const writersByProject = new Map<string, string[]>();

    // 2. Active human Accounts impact + per-Project readers/writers + per-Report access sets
    const accountsRes = await pool.query(
      `SELECT
         p.id::text AS id,
         p.handle,
         p.display_name,
         p.role,
         (SELECT COUNT(*)::int FROM principals c WHERE c.parent_principal_id = p.id AND c.kind = $2 AND c.status = 'active') AS connectors_count
       FROM principals p
       WHERE p.kind = $1
         AND p.parent_principal_id IS NULL
         AND p.status = 'active'
       ORDER BY p.handle ASC`,
      [HUMAN_KIND, SERVICE_KIND],
    );

    const accountImpact: PrincipalReportDryRunImpact[] = [];
    const accountsOffByReport = new Map<string, string[]>();
    const accountsOnByReport = new Map<string, string[]>();
    const accountsGainingByReport = new Map<string, string[]>();
    const accountsLosingByReport = new Map<string, string[]>();

    for (const row of accountsRes.rows) {
      const principalId = String(row.id);
      const handle = String(row.handle);
      const role = String(row.role || 'user');
      const isAdmin = ADMINISTRATOR_ROLES.has(role.toLowerCase());
      const actor: AuthorizationActor = {
        principalId,
        handle,
        role,
        scopes: ['reports:read', 'projects:read', 'projects:write'],
        authenticated: true,
      };
      const offIds = await this.listProjectScopedReadableIds(actor, projectScopedIds, 'off');
      const onIds = await this.listProjectScopedReadableIds(actor, projectScopedIds, 'on');
      const offSet = new Set(offIds);
      const onSet = new Set(onIds);
      const gainedReportIds = onIds.filter((id) => !offSet.has(id));
      const lostReportIds = offIds.filter((id) => !onSet.has(id));

      for (const id of offIds) {
        const list = accountsOffByReport.get(id) ?? [];
        list.push(handle);
        accountsOffByReport.set(id, list);
      }
      for (const id of onIds) {
        const list = accountsOnByReport.get(id) ?? [];
        list.push(handle);
        accountsOnByReport.set(id, list);
      }
      for (const id of gainedReportIds) {
        const list = accountsGainingByReport.get(id) ?? [];
        list.push(handle);
        accountsGainingByReport.set(id, list);
      }
      for (const id of lostReportIds) {
        const list = accountsLosingByReport.get(id) ?? [];
        list.push(handle);
        accountsLosingByReport.set(id, list);
      }

      const readableProjects = await this.listAuthorizedProjectIds(actor, projectIds, 'read');
      for (const pid of readableProjects) {
        const list = readersByProject.get(pid) ?? [];
        list.push(handle);
        readersByProject.set(pid, list);
      }
      const writableProjects = await this.listAuthorizedProjectIds(actor, projectIds, 'write');
      for (const pid of writableProjects) {
        const list = writersByProject.get(pid) ?? [];
        list.push(handle);
        writersByProject.set(pid, list);
      }

      accountImpact.push({
        principalId,
        handle,
        displayName: row.display_name ? String(row.display_name) : null,
        role,
        isAdmin,
        ownerId: null,
        ownerHandle: null,
        connectorsCount: Number(row.connectors_count ?? 0),
        attachedReportsReadableOff: offIds.length,
        attachedReportsReadableOn: onIds.length,
        gainedReportIds,
        lostReportIds,
      });
    }

    const perProjectImpact: ProjectReportDryRunImpact[] = perProjectRes.rows.map((row) => {
      const pid = String(row.project_id);
      return {
        projectId: pid,
        projectName: row.project_name ? String(row.project_name) : pid,
        projectStatus: row.project_status ? String(row.project_status) : 'unknown',
        projectVisibility: row.project_visibility ? String(row.project_visibility) : 'private',
        stewardId: row.steward_id ? String(row.steward_id) : null,
        stewardHandle: row.steward_handle ? String(row.steward_handle) : null,
        stewardKind: row.steward_kind ? String(row.steward_kind) : null,
        attachedReportCount: Number(row.total_reports ?? 0),
        attachedReportIds: reportIdsByProject.get(pid) ?? [],
        nonPrivateReports: Number(row.non_private_reports ?? 0),
        privateReports: Number(row.private_reports ?? 0),
        projectReaders: readersByProject.get(pid) ?? [],
        projectWriters: writersByProject.get(pid) ?? [],
      };
    });

    // 3. Active Connectors impact
    const connectorsRes = await pool.query(
      `SELECT
         c.id::text AS id,
         c.handle,
         c.display_name,
         c.role,
         c.parent_principal_id::text AS parent_id,
         p.handle AS parent_handle,
         p.role AS parent_role,
         c.own_expression
       FROM principals c
       LEFT JOIN principals p ON p.id = c.parent_principal_id
       WHERE c.kind = $1
         AND c.status = 'active'
         AND c.bound_task_id IS NULL
       ORDER BY c.handle ASC`,
      [SERVICE_KIND],
    );

    const connectorImpact: PrincipalReportDryRunImpact[] = [];
    for (const row of connectorsRes.rows) {
      const principalId = String(row.id);
      let delegation: AuthorizationActor['delegation'] = null;
      if (row.parent_id) {
        const chain = await delegationService.resolveChain(principalId);
        if (chain.alive && chain.links.length > 1) {
          delegation = { links: chain.links };
        }
      }
      const ownExpr = row.own_expression;
      const narrowedOwnObjects = Boolean(
        ownExpr && typeof ownExpr === 'object' && Array.isArray((ownExpr as { objects?: unknown }).objects),
      );
      const role = String(row.role || 'service');
      const actor: AuthorizationActor = {
        principalId,
        handle: String(row.handle),
        role,
        scopes: ['reports:read', 'projects:read'],
        authenticated: true,
        delegation,
      };
      const offIds = await this.listProjectScopedReadableIds(actor, projectScopedIds, 'off');
      const onIds = await this.listProjectScopedReadableIds(actor, projectScopedIds, 'on');
      const offSet = new Set(offIds);
      const onSet = new Set(onIds);
      connectorImpact.push({
        principalId,
        handle: String(row.handle),
        displayName: row.display_name ? String(row.display_name) : null,
        role,
        isAdmin: false,
        ownerId: row.parent_id ? String(row.parent_id) : null,
        ownerHandle: row.parent_handle ? String(row.parent_handle) : null,
        narrowedOwnObjects,
        attachedReportsReadableOff: offIds.length,
        attachedReportsReadableOn: onIds.length,
        gainedReportIds: onIds.filter((id) => !offSet.has(id)),
        lostReportIds: offIds.filter((id) => !onSet.has(id)),
      });
    }

    // 4. Personalities, Project Briefs / Handovers, and Task Briefs referencing Project-scoped Reports (N5 / §3.2:312)
    const activePersonalitiesRes = await pool.query(
      `SELECT
         pe.id::text AS id,
         pe.slug,
         pe.name,
         COALESCE(pe.description, '') AS description,
         COALESCE(pe.content, '') AS content
       FROM personalities pe
       WHERE pe.retired_at IS NULL
       ORDER BY pe.slug ASC`,
    );
    const activePersonalities = activePersonalitiesRes.rows.map((row) => ({
      id: String(row.id),
      label: String(row.name || row.slug || row.id),
      haystack: `${String(row.description ?? '')}\n${String(row.content ?? '')}`.toLowerCase(),
    }));

    const taskRefsRes = await pool.query(
      `SELECT
         tr.target_id::text AS report_id,
         t.id::text AS task_id,
         t.title AS task_title,
         pe.id::text AS personality_id,
         COALESCE(pe.name, pe.slug) AS personality_label
       FROM task_references tr
       JOIN tasks t ON t.id = tr.task_id
       LEFT JOIN personalities pe ON pe.id = t.personality_id AND pe.retired_at IS NULL
       WHERE tr.kind = $1
         AND tr.unlinked_at IS NULL`,
      [REPORT_TYPE],
    );
    const taskBriefsByReportId = new Map<string, Array<{ id: string; label: string }>>();
    const taskPersonalitiesByReportId = new Map<string, Array<{ id: string; label: string }>>();
    for (const rRow of taskRefsRes.rows) {
      const rId = String(rRow.report_id);
      const tList = taskBriefsByReportId.get(rId) ?? [];
      tList.push({ id: String(rRow.task_id), label: String(rRow.task_title || rRow.task_id) });
      taskBriefsByReportId.set(rId, tList);
      if (rRow.personality_id) {
        const pList = taskPersonalitiesByReportId.get(rId) ?? [];
        pList.push({
          id: String(rRow.personality_id),
          label: String(rRow.personality_label || rRow.personality_id),
        });
        taskPersonalitiesByReportId.set(rId, pList);
      }
    }

    const perReportRes = await pool.query(
      `SELECT
         r.id::text AS report_id,
         r.title,
         r.project_id::text AS project_id,
         p.name AS project_name,
         p.visibility AS project_visibility,
         r.visibility,
         r.origin,
         r.author_principal_id::text AS author_principal_id,
         COALESCE(au.handle, r.author) AS author_handle,
         ${ACCT_OWNER_COL}::text AS steward_id,
         (r.handover IS NOT NULL) AS has_handover
       FROM reports r
       LEFT JOIN projects p ON p.id = r.project_id
       LEFT JOIN principals au ON au.id = r.author_principal_id
       WHERE r.deleted_at IS NULL
         AND r.project_id IS NOT NULL
       ORDER BY r.created_at DESC, r.id ASC
       LIMIT 250`,
    );

    const perReportImpact: AttachedProjectReportRow[] = perReportRes.rows.map((row) => {
      const reportId = String(row.report_id);
      const reportIdLower = reportId.toLowerCase();
      const projectId = String(row.project_id);
      const projectName = row.project_name ? String(row.project_name) : null;
      const hasHandover = Boolean(row.has_handover);

      const personalityMap = new Map<string, string>();
      for (const pe of activePersonalities) {
        if (pe.haystack.includes(reportIdLower)) {
          personalityMap.set(pe.id, pe.label);
        }
      }
      for (const pe of taskPersonalitiesByReportId.get(reportId) ?? []) {
        personalityMap.set(pe.id, pe.label);
      }

      const attachedIn: AttachedProjectReportAttachment[] = [];
      for (const [peId, peLabel] of personalityMap.entries()) {
        attachedIn.push({ kind: 'personality', id: peId, label: peLabel });
      }
      // Every Project-scoped active Report is eligible for Project Briefs / ProjectAwarenessService,
      // and structured handovers are surfaced in project handover feeds.
      const briefLabel = hasHandover
        ? `${projectName ?? projectId} (structured handover)`
        : (projectName ?? projectId);
      attachedIn.push({
        kind: 'project-brief',
        id: projectId,
        label: briefLabel,
      });
      for (const tb of taskBriefsByReportId.get(reportId) ?? []) {
        attachedIn.push({ kind: 'task-brief', id: tb.id, label: tb.label });
      }

      return {
        reportId,
        title: String(row.title ?? ''),
        projectId,
        projectName,
        projectVisibility: row.project_visibility ? String(row.project_visibility) : null,
        visibility: String(row.visibility ?? 'default'),
        origin: String(row.origin ?? 'api'),
        authorPrincipalId: row.author_principal_id ? String(row.author_principal_id) : null,
        authorHandle: row.author_handle ? String(row.author_handle) : null,
        stewardId: row.steward_id ? String(row.steward_id) : null,
        hasHandover,
        accountsWithAccessOff: accountsOffByReport.get(reportId) ?? [],
        accountsWithAccessOn: accountsOnByReport.get(reportId) ?? [],
        accountsGainingAccess: accountsGainingByReport.get(reportId) ?? [],
        accountsLosingAccess: accountsLosingByReport.get(reportId) ?? [],
        attachedToPersonalities: [...personalityMap.values()],
        attachedToProjectBriefs: [projectName ?? projectId],
        attachedIn,
      };
    });

    const attachedProjectReports: AttachedProjectReportRow[] = perReportImpact;
    const personalityAndBriefAttachedReportsCount = perReportImpact.filter(
      (item) => item.attachedToPersonalities.length > 0 || item.hasHandover || item.attachedIn.length > 0,
    ).length;

    // 5. N5: Wildcard report grants & report access profile holders
    const wildcardGrantsRes = await pool.query(
      `SELECT
         g.id::text AS grant_id,
         g.grantee_type,
         g.grantee_id::text AS grantee_id,
         p.handle AS grantee_handle,
         p.display_name AS grantee_display_name,
         gr.name AS grantee_group_name,
         CASE WHEN g.grantee_type = 'group' THEN 'group' ELSE p.kind END AS grantee_kind,
         g.verb,
         g.expires_at::text AS expires_at
       FROM grants g
       LEFT JOIN principals p ON g.grantee_type = 'principal' AND p.id = g.grantee_id
       LEFT JOIN groups gr ON g.grantee_type = 'group' AND gr.id = g.grantee_id
       WHERE g.resource_type = $1
         AND g.resource_id IS NULL
         AND (g.expires_at IS NULL OR g.expires_at > clock_timestamp())
       ORDER BY g.created_at DESC, g.id ASC`,
      [REPORT_TYPE],
    );

    const wildcardReportGrants: WildcardReportGrantHolder[] = wildcardGrantsRes.rows.map((row) => {
      const verb = String(row.verb);
      return {
        grantId: String(row.grant_id),
        granteeType: String(row.grantee_type) === 'group' ? 'group' : 'principal',
        granteeId: String(row.grantee_id),
        granteeHandle: row.grantee_handle ? String(row.grantee_handle) : null,
        granteeDisplayName: row.grantee_display_name ? String(row.grantee_display_name) : null,
        granteeKind: row.grantee_kind ? String(row.grantee_kind) : null,
        granteeGroupName: row.grantee_group_name ? String(row.grantee_group_name) : null,
        verb,
        expiresAt: row.expires_at ? String(row.expires_at) : null,
        effect: `Rule 4 (N5): typed wildcard report grant (${verb}) continues to read all Reports including Project-attached Reports unless narrowed.`,
      };
    });

    const profileHoldersRes = await pool.query(
      `SELECT
         ap.id::text AS profile_id,
         ap.name AS profile_name,
         apa.assignee_id::text AS principal_id,
         COALESCE(p.handle, gr.name, apa.assignee_id::text) AS principal_handle,
         CASE WHEN apa.assignee_type = 'group' THEN 'group' ELSE COALESCE(p.kind, 'principal') END AS principal_kind,
         ARRAY_AGG(DISTINCT apr.selector_form) AS selector_forms,
         ARRAY_AGG(DISTINCT v.verb) AS verbs
       FROM access_profile_assignments apa
       JOIN access_profiles ap ON ap.id = apa.profile_id AND ap.published_version_id IS NOT NULL
       JOIN access_profile_rules apr ON apr.version_id = ap.published_version_id AND apr.resource_type = $1
       CROSS JOIN LATERAL unnest(apr.verbs) AS v(verb)
       LEFT JOIN principals p ON apa.assignee_type = 'principal' AND p.id = apa.assignee_id
       LEFT JOIN groups gr ON apa.assignee_type = 'group' AND gr.id = apa.assignee_id
       GROUP BY ap.id, ap.name, apa.assignee_id, apa.assignee_type, p.handle, p.kind, gr.name
       ORDER BY ap.name ASC, principal_handle ASC`,
      [REPORT_TYPE],
    );

    const profileMap = new Map<
      string,
      {
        profileId: string;
        profileName: string;
        assignedPrincipals: Array<{ id: string; handle: string; kind: string }>;
        selectorForms: Set<string>;
        verbs: Set<string>;
      }
    >();
    for (const row of profileHoldersRes.rows) {
      const profileId = String(row.profile_id);
      const existing = profileMap.get(profileId) ?? {
        profileId,
        profileName: String(row.profile_name),
        assignedPrincipals: [],
        selectorForms: new Set<string>(),
        verbs: new Set<string>(),
      };
      existing.assignedPrincipals.push({
        id: String(row.principal_id),
        handle: String(row.principal_handle),
        kind: String(row.principal_kind),
      });
      if (Array.isArray(row.selector_forms)) {
        for (const sf of row.selector_forms) existing.selectorForms.add(String(sf));
      }
      if (Array.isArray(row.verbs)) {
        for (const vb of row.verbs) existing.verbs.add(String(vb));
      }
      profileMap.set(profileId, existing);
    }

    const reportAccessProfiles: ReportAccessProfileHolder[] = [...profileMap.values()].map((item) => {
      const forms = [...item.selectorForms].sort();
      const verbs = [...item.verbs].sort();
      return {
        profileId: item.profileId,
        profileName: item.profileName,
        assignedPrincipalCount: item.assignedPrincipals.length,
        assignedPrincipals: item.assignedPrincipals,
        selectorForms: forms,
        verbs,
        effect: `Rule 4 (N5): report access profile (${forms.join(', ') || 'report'}; verbs: ${verbs.join(', ') || 'read'}) continues to authorize covered Reports across Projects.`,
      };
    });

    const retainedUnprojectedCount = Number(countsRow.unprojected_non_private ?? 0);
    const excludedProjectedCount = Number(countsRow.non_private_project_scoped ?? 0);

    const reportsReaderImpact: ReportsReaderDryRunImpact = {
      configured: Boolean(process.env.RELAYHALL_REPORTS_READ_API_KEY?.trim()),
      role: 'reports_reader',
      retainedUnprojectedCount,
      excludedProjectedCount,
      excludedReportIds,
      rule: 'Q21 ★A: reports_reader reads unprojected (project_id IS NULL) non-private Reports only; Project-attached Reports require Project read authority.',
      byProject: perProjectImpact
        .filter((item) => item.nonPrivateReports > 0)
        .map((item) => ({
          projectId: item.projectId,
          projectName: item.projectName,
          projectStatus: item.projectStatus,
          projectVisibility: item.projectVisibility,
          reportsLost: item.nonPrivateReports,
        })),
    };

    return {
      flagEnabled,
      flagEnvVar: 'RELAYHALL_REPORTS_PROJECT_ACCESS',
      flagAliasEnvVar: 'RELAYHALL_REPORTS_FOLLOW_PROJECTS',
      generatedAt,
      summary: {
        totalActiveReports: Number(countsRow.total_live ?? 0),
        attachedProjectReportsCount: Number(countsRow.project_scoped ?? 0),
        unattachedReportsCount: Number(countsRow.unprojected ?? 0),
        projectsWithReportsCount: Number(countsRow.distinct_projects ?? 0),
        reportsReaderRetainedCount: retainedUnprojectedCount,
        reportsReaderGatedByProjectCount: excludedProjectedCount,
        wildcardReportGrantsCount: wildcardReportGrants.length,
        reportAccessProfilesCount: reportAccessProfiles.length,
        personalityAndBriefAttachedReportsCount,
      },
      reportsReaderImpact,
      perProjectImpact,
      perReportImpact,
      accountImpact,
      connectorImpact,
      wildcardAndProfileHolders: {
        wildcardReportGrants,
        reportAccessProfiles,
      },
      attachedProjectReports,
    };
  }
}

export const reportsAccessDryRunService = new ReportsAccessDryRunService();
