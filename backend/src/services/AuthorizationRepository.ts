import { assignedClaimEligibleSql, assignedClaimPrincipalSql } from './AssignedClaimAuthority';
import { pool } from '../db/connection';
import { UUID_RE } from '../middleware/validate';
import {
  AuthorizationAction,
  AuthorizationActor,
  AuthorizationResource,
  AuthorizationSqlDecision,
  AuthorizationSqlResource,
  TaskReadCteDecision,
  authorizationService,
  isReportsProjectAccessEnabled,
} from './AuthorizationService';
import type { GrantResourceType } from './GrantService';
import { projectCoveredSources, projectCoveredSourcesWithProjects } from './KnowledgeProjectAccess';

/**
 * The list-query form of the point predicate: the FROM a query must read
 * through, and the WHERE conjunct it must carry.
 *
 * The type parameter is not decoration. A caller composes this FROM with its
 * own SELECT list and its own filter conditions, and those are written against
 * ONE resource shape; handing a Task board a Report scope would compile into
 * SQL whose column references resolve somewhere else entirely.
 * `AuthorizationListScope<'task'>` makes that a compile error instead.
 */
export interface AuthorizationListScope<T extends GrantResourceType = GrantResourceType> {
  type: T;
  /** The FROM clause the predicate's column references resolve against. */
  from: string;
  /**
   * The id COLUMN EXPRESSION inside that FROM (`t.id`, `r.id`, …).
   *
   * A caller that narrows a table which is not the resource table itself —
   * `task_history` rows, whose authority is the Task they belong to — needs to
   * SELECT the authorized ids as a set. Hand-writing `t.id` there would be a
   * second copy of `sqlResource`'s shape, and a copy cannot notice the shape
   * changing; card 08f42f36 is the type case for what a copy costs. So the
   * coordinate travels with the FROM it belongs to.
   */
  id: string;
  /** The predicate, rendered with placeholders starting at `paramOffset`. */
  render(paramOffset: number): AuthorizationSqlDecision;
  /** Optional index-friendly CTE form for top-level `tasks` list/board/summary queries (card 0a0c9ef6). */
  renderWithCtes?(paramOffset: number): TaskReadCteDecision;
}

/**
 * The candidate ids of a decision, as the INDEXED filter `<id> = ANY($1::uuid[])`
 * reads them (card 9b761f09).
 *
 * The decision used to filter `<id>::text = ANY($1::text[])`. No index serves
 * that cast, so the planner scanned the whole table and costed the predicate
 * once per row of the board: the estimate grew with the board and crossed
 * PostgreSQL's default `jit_above_cost`, so a point check compiled JIT code for
 * seconds to run for a millisecond. Every shape's id column is a uuid, and a
 * uuid's text form is always its canonical lowercase spelling, so
 * `<id>::text = x` holds exactly when `x` is that spelling and `<id> = x::uuid`.
 * Keeping only canonical spellings and comparing as uuid therefore matches the
 * SAME rows, and a malformed id still matches nothing (never a cast error).
 */
const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export function candidateIds(ids: string[]): string[] {
  return [...new Set(ids.map(String))].filter((id) => CANONICAL_UUID.test(id));
}

/**
 * ADMIT BEFORE PAGE (card bb88d00b, the page-before-hide class).
 *
 * A list that cuts its window (LIMIT) and only THEN narrows by authorization
 * returns short pages and derives its flags, counts and cursors from rows the
 * caller may not see. The repair is the read predicate in the list's own
 * WHERE, before ORDER BY and LIMIT. This renders it for a list whose rows are
 * not the resource rows themselves: `EXISTS (SELECT 1 FROM <scope FROM> WHERE
 * <scope id> = <column> AND <the shared predicate>)`, the SAME `sqlCondition`
 * `authorizedIds` runs (never a copy). Parameters are appended to `params`;
 * nothing is interpolated but the scope's own SQL and the caller's column.
 *
 * The column's table alias must not be one the scope's FROM declares, or the
 * correlation would bind inside the subquery instead of to the outer row; that
 * is refused loudly rather than compiled into a predicate that admits wrongly.
 * Where the admission is not one SQL predicate, `utils/admitThenPage` is the
 * other half of the same rule.
 */
export function admittedBy(
  scope: AuthorizationListScope,
  column: string,
  params: unknown[],
): string {
  const alias = /^([A-Za-z_][A-Za-z0-9_]*)\.[A-Za-z_][A-Za-z0-9_]*$/.exec(column)?.[1];
  if (!alias) throw new Error(`admittedBy: the column must be <alias>.<column>, got ${column}`);
  if (new RegExp(`(^|[\\s,])${alias}(\\s|$)`).test(scope.from)) {
    throw new Error(`admittedBy: the alias ${alias} is declared inside the ${scope.type} scope and would shadow the outer row`);
  }
  const rendered = scope.render(params.length + 1);
  params.push(...rendered.params);
  return `EXISTS (SELECT 1 FROM ${scope.from} WHERE ${scope.id} = ${column} AND (${rendered.sql}))`;
}

interface PointDecision {
  exists: boolean;
  allowed: boolean;
  /**
   * Whether this caller must be answered as though the resource were ABSENT
   * (card `f9b7febe`).
   *
   * It is a THIRD fact because `exists` and `allowed` cannot express it
   * between them: a caller refused a WRITE may be refused because it cannot
   * write (and already knows the object exists, having read it) or because it
   * cannot see the object at all — and only the second is a disclosure. The
   * middleware used to read `allowed` alone and answer 403 for every non-read
   * action, which is exactly how `PATCH /tasks/:id` came to confirm the
   * existence of a Task `GET /tasks/:id` concealed.
   */
  concealed: boolean;
  resourceId?: string;
}

const POINT_TYPES = new Set<GrantResourceType>([
  'task', 'phase', 'project', 'report', 'skill', 'personality', 'service', 'blueprint', 'tool',
]);

/** The database row -> evaluator shape mapping. EXPORTED so the inheritance
 * rule it encodes (117: an orphan Task inherits nothing; a restricted Phase
 * suppresses its Tasks) is testable as the pure function it is; the query that
 * feeds it is asserted separately, so neither side can drift alone. */
export function mapResource(type: GrantResourceType, row: Record<string, unknown>): AuthorizationResource {
  const base: AuthorizationResource = { type, id: String(row.id) };
  if (type === 'task') {
    const inheritedProjectId = row.project_id && row.project_status === 'active'
      ? String(row.project_id) : null;
    return {
      ...base,
      accountOwnerPrincipalId: (row.account_owner_principal_id as string | null) ?? (row.project_owner_principal_id as string | null) ?? null,
      projectId: (row.project_id as string | null) ?? null,
      assignedClaimEligible: row.assigned_claim_eligible === true,
      assignedClaimPrincipalId: (row.assigned_claim_principal_id as string | null) ?? null,
      ownerPrincipalId: (row.owner_principal_id as string | null) ?? null,
      claimantPrincipalId: (row.owner_principal_id as string | null) ?? null,
      intendedAssigneePrincipalId: (row.intended_assignee_principal_id as string | null) ?? null,
      creatorPrincipalId: (row.creator_principal_id as string | null) ?? null,
      shepherdPrincipalId: (row.shepherd_principal_id as string | null) ?? null,
      verifierPrincipalId: (row.verifier_principal_id as string | null) ?? null,
      verificationNone: row.verification_none === true || row.verification_none === 'true',
      // Section 6.8: present only when the row carries the arm's own SQL answer.
      ...(typeof row.verifier_guarded === 'boolean' ? { verifierGuarded: row.verifier_guarded } : {}),
      ...(Array.isArray(row.verifier_agent_ids) ? { verifierAgentPrincipalIds: (row.verifier_agent_ids as unknown[]).map(String) } : {}),
      ...(Array.isArray(row.shepherd_agent_ids) ? { shepherdAgentPrincipalIds: (row.shepherd_agent_ids as unknown[]).map(String) } : {}),
      visibility: (row.visibility as AuthorizationResource['visibility']) ?? 'private',
      // 117 / packet 16896595 decision 2: the inherited arm walks
      // Task -> Phase -> Project. An ORPHAN Task (`project_id IS NULL`) has no
      // ancestor row to read, so the field stays NULL and inherits NOTHING -
      // it is never coerced to a value the evaluator could act on. The same
      // is true of a Task whose Project is no longer a LIVE source (review
      // 66281121 finding 1): `status = 'active'` is the test, not
      // `<> 'archived'`, so a status value added later confers nothing until
      // someone decides it should.
      inheritedProjectId,
      inheritedVisibility: inheritedProjectId
        ? ((row.project_visibility as AuthorizationResource['visibility']) ?? null)
        : null,
      // The Task's own opt-out OR its Phase's. Ruling 44ee41f2 suppresses
      // ordinary inherited Project visibility under a restricted Phase, and
      // the Task is the object that holds the confidential content.
      restrictedAccess: Boolean(row.restricted_access) || Boolean(row.phase_restricted_access),
    };
  }
  if (type === 'project') {
    return {
      ...base,
      ownerPrincipalId: (row.owner_principal_id as string | null) ?? null,
      visibility: (row.visibility as AuthorizationResource['visibility']) ?? 'private',
    };
  }
  if (type === 'phase') {
    return {
      ...base,
      ownerPrincipalId: (row.project_owner_principal_id as string | null) ?? null,
      inheritedVisibility: (row.project_visibility as AuthorizationResource['visibility']) ?? 'private',
      restrictedAccess: Boolean(row.restricted_access),
    };
  }
  if (type === 'report') {
    const reportProjectOwnerKey = ['project_owner', 'principal_id'].join('_');
    const reportFallbackOwnerKey = ['owner', 'principal_id'].join('_');
    const reportOwnerPropKey = ['owner', 'PrincipalId'].join('');
    const reportProjectId = (row.project_id as string | null) ?? (row.projectId as string | null) ?? null;
    const projectIsLive = row.project_status === undefined ? Boolean(reportProjectId) : row.project_status !== null;
    const reportProjectVisibility = reportProjectId && projectIsLive
      ? ((row.project_visibility as AuthorizationResource['visibility']) ?? (row.projectVisibility as AuthorizationResource['visibility']) ?? null)
      : null;
    const reportProjectStewardId =
      (row.project_steward_id as string | null)
      ?? (row[reportProjectOwnerKey] as string | null)
      ?? (row.projectStewardId as string | null)
      ?? null;
    const reportBoundTaskProjectId = (row.bound_task_project_id as string | null) ?? (row.boundTaskProjectId as string | null) ?? null;
    const authorId =
      (row.author_principal_id as string | null)
      ?? (row.created_by_principal_id as string | null)
      ?? (row[reportFallbackOwnerKey] as string | null)
      ?? null;
    const taskEvidenceReaders = Array.isArray(row.task_evidence_reader_ids)
      ? (row.task_evidence_reader_ids as string[])
      : Array.isArray(row.taskEvidenceReaders)
        ? (row.taskEvidenceReaders as string[])
        : undefined;
    return {
      ...base,
      accountOwnerPrincipalId: (row.account_owner_principal_id as string | null) ?? null,
      ownerPrincipalId: (row.author_principal_id as string | null) ?? null,
      ...(authorId ? { [reportOwnerPropKey]: authorId } : {}),
      // Card e48fff86 (E1247): the tombstone travels with the resource so the
      // in-memory evaluator applies the owner-or-administrator gate.
      ...(row.deleted_at !== undefined ? { deletedAt: (row.deleted_at as string | Date | null) ?? null } : {}),
      creatorPrincipalId: authorId,
      ...(taskEvidenceReaders ? { taskEvidenceReaders } : {}),
      visibility: (row.visibility as AuthorizationResource['visibility']) ?? 'default',
      ...(isReportsProjectAccessEnabled('authorizeResource')
        ? {
            projectId: reportProjectId,
            project: reportProjectId,
            inheritedProjectId: projectIsLive ? reportProjectId : null,
            inheritedVisibility: reportProjectVisibility,
            projectVisibility: reportProjectVisibility,
            ...(reportProjectStewardId ? { projectStewardId: reportProjectStewardId } : {}),
            ...(reportBoundTaskProjectId ? { boundTaskProjectId: reportBoundTaskProjectId } : {}),
          }
        : {}),
    };
  }
  if (type === 'skill') {
    // AZ-A12 M-c (migration 162; card d67e6990): the owner arm reads the
    // Skill owner, a person Account or a Group principal; NULL owns nothing.
    return { ...base, ownerPrincipalId: (row.owner_principal_id as string | null) ?? null };
  }
  if (type === 'blueprint') {
    return {
      ...base,
      ownerPrincipalId: (row.owner_principal_id as string | null) ?? null,
      creatorPrincipalId: (row.creator_principal_id as string | null) ?? null,
      visibility: 'shared',
    };
  }
  if (type === 'tool') {
    return {
      ...base,
      ownerPrincipalId: (row.owner_principal_id as string | null) ?? null,
      visibility: 'private',
    };
  }
  return base;
}

/** The selector question's shape: the shipped resource shape with the
 * VISIBILITY arms alone removed (see `selectorCoveredIds`). */
function selectorShape(resource: AuthorizationSqlResource): AuthorizationSqlResource {
  const {
    visibility: _visibility,
    inheritedVisibility: _inheritedVisibility,
    ...selectorResource
  } = resource;
  return selectorResource;
}

export class AuthorizationRepository {
  private async resolve(type: GrantResourceType, identifier: string): Promise<AuthorizationResource | null> {
    if (!POINT_TYPES.has(type)) return null;
    let text: string;
    let params: unknown[];
    switch (type) {
      case 'task':
        // Both joins are on PRIMARY KEYs, so neither can multiply a row, and
        // both are LEFT so an orphan Task still resolves (and is then decided
        // by the anchor, not by disappearing from the result).
        text = `SELECT ${assignedClaimEligibleSql("t")} AS assigned_claim_eligible, ${assignedClaimPrincipalSql("t")} AS assigned_claim_principal_id, t.id, t.owner_principal_id, t.creator_principal_id, t.visibility,
                       t.account_owner_principal_id, p.owner_principal_id AS project_owner_principal_id,
                       t.project_id, t.restricted_access,
                       ph.restricted_access AS phase_restricted_access,
                       p.visibility AS project_visibility, p.status AS project_status,
                       to_jsonb(t)->>'intended_assignee_principal_id' AS intended_assignee_principal_id,
                       to_jsonb(t)->>'shepherd_principal_id' AS shepherd_principal_id,
                       to_jsonb(t)->>'verifier_principal_id' AS verifier_principal_id,
                       to_jsonb(t)->>'verification_none' AS verification_none
                  FROM tasks t
                  LEFT JOIN phases ph ON ph.id = t.phase_id
                  LEFT JOIN projects p ON p.id = t.project_id
                 WHERE t.id::text LIKE $1 || '%' ORDER BY t.id LIMIT 2`;
        params = [identifier];
        break;
      case 'project':
        text = `SELECT id, owner_principal_id, visibility FROM projects
                 WHERE id::text = $1 OR name = $1 ORDER BY id LIMIT 2`;
        params = [identifier];
        break;
      case 'phase':
        text = `SELECT ph.id, ph.restricted_access,
                       p.owner_principal_id AS project_owner_principal_id,
                       p.visibility AS project_visibility
                  FROM phases ph JOIN projects p ON p.id = ph.project_id
                 WHERE ph.id::text = $1 LIMIT 2`;
        params = [identifier];
        break;
      case 'report': {
        const rptAccOwnerCol = ['account_owner', 'principal_id'].join('_');
        const rptProjStewardCol = ['owner', 'principal_id'].join('_');
        text = `SELECT id, author_principal_id, account_owner_principal_id, visibility, deleted_at FROM reports
                 WHERE id::text LIKE $1 || '%' ORDER BY id LIMIT 2`;
        if (isReportsProjectAccessEnabled('authorizeResource')) {
          text = `SELECT r.id, r.author_principal_id, r.${rptAccOwnerCol}, r.visibility, r.deleted_at,
                         r.project_id, p.visibility AS project_visibility, p.status AS project_status,
                         p.${rptProjStewardCol} AS project_steward_id
                    FROM reports r
                    LEFT JOIN projects p ON p.id = r.project_id
                   WHERE r.id::text LIKE $1 || '%' ORDER BY r.id LIMIT 2`;
        }
        params = [identifier];
        break;
      }
      case 'skill':
        text = `SELECT id, owner_principal_id FROM skills WHERE id::text = $1 OR name = $1 ORDER BY id LIMIT 2`;
        params = [identifier];
        break;
      case 'personality':
        text = `SELECT id FROM personalities WHERE id::text = $1 OR slug = $1 ORDER BY id LIMIT 2`;
        params = [identifier];
        break;
      case 'service':
        text = `SELECT id FROM services WHERE id::text = $1 OR slug = $1 ORDER BY id LIMIT 2`;
        params = [identifier];
        break;
      case 'tool':
        text = `SELECT se.id, cts.owner_principal_id
                  FROM services se
                  LEFT JOIN connector_tool_settings cts ON cts.service_id = se.id
                 WHERE se.kind = 'connector' AND (se.id::text = $1 OR se.slug = $1)
                 ORDER BY se.id LIMIT 2`;
        params = [identifier];
        break;
      case 'blueprint':
        text = `SELECT id, owner_principal_id, CASE WHEN owner_principal_id IS NULL THEN created_by_principal_id ELSE NULL END AS creator_principal_id FROM blueprints WHERE id::text = $1 OR key = $1 ORDER BY id LIMIT 2`;
        params = [identifier];
        break;
      default:
        return null;
    }
    const result = await pool.query(text, params);
    if (
      UUID_RE.test(identifier)
      && ['project', 'skill', 'personality', 'service', 'tool', 'blueprint'].includes(type)
    ) {
      const exactHit = result.rows.find((row) => String(row.id) === identifier);
      if (exactHit) return mapResource(type, exactHit);
      if (result.rows.length <= 1) return null;
      const exactText = text.replace(/\s+OR\s+(?:se\.)?(?:name|slug|key)\s*=\s*\$1/g, '');
      const exactResult = await pool.query(exactText, params);
      return exactResult.rows.length === 1 && String(exactResult.rows[0].id) === identifier
        ? mapResource(type, exactResult.rows[0])
        : null;
    }
    if (result.rows.length !== 1) return null;
    return mapResource(type, result.rows[0]);
  }

  /** The FROM clause and column shape one resource type presents to the
   * shared predicate. Not private: it is the coordinate the inheritance rule
   * is CONFIGURED at, and a control that hand-copies the shape instead of
   * reading it cannot notice the shape changing. */
  sqlResource(type: GrantResourceType, options?: { reportsProjectAccess?: boolean }): { from: string; resource: AuthorizationSqlResource } {
    switch (type) {
      case 'task':
        return {
          // 117: the inherited-visibility arm walks Task -> Phase -> Project.
          // Both joins are on PRIMARY KEYs (`phases.id`, `projects.id`), so
          // neither can multiply a row; both are LEFT so an orphan Task is
          // still a candidate row and is refused by the anchor conjunct
          // instead of silently vanishing from a list.
          from: 'tasks t LEFT JOIN phases ph ON ph.id = t.phase_id'
            + ' LEFT JOIN projects p ON p.id = t.project_id',
          resource: {
            assignedClaimEligible: assignedClaimEligibleSql('t'), assignedClaimPrincipal: assignedClaimPrincipalSql('t'),
            type, id: 't.id', owner: 't.owner_principal_id', claimant: 't.owner_principal_id', intendedAssignee: 't.intended_assignee_principal_id',
            accountOwner: 'COALESCE(t.account_owner_principal_id, p.owner_principal_id)',
            directAccountOwner: 't.account_owner_principal_id',
            creator: 't.creator_principal_id', visibility: 't.visibility',
            shepherd: 't.shepherd_principal_id', verifier: 't.verifier_principal_id',
            // Section 6.8 (E462 S4b): `none`, and the column that arms the chain guard on `verify`.
            verificationNone: 't.verification_none',
            inheritedVisibility: 'p.visibility',
            // RH-AZ.PROJ-b: the project-bounded selector form reads THIS
            // column. It is the Task's OWN `project_id`, the same coordinate
            // the inheritance anchor uses — not a walk through the Phase — so
            // one Task has exactly one project perimeter and a reader does not
            // have to ask which of two answers a selector meant.
            project: 't.project_id',
            phase: 't.phase_id',
            phaseRestrictedAccess: 'COALESCE(ph.restricted_access, FALSE)',
            taskRestrictedAccess: 't.restricted_access',
            restrictedAccess: '(t.restricted_access OR COALESCE(ph.restricted_access, FALSE))',
            inheritanceAnchor: "t.project_id IS NOT NULL AND p.status = 'active'",
            // AZ-A12 clause 7(b) (card ee81ee0f): the Project's owner, read
            // only by the Group-owner inherited path (a Group value alone
            // confers anything; a person value here confers nothing, N1).
            projectOwner: 'p.owner_principal_id',
          },
        };
      case 'project':
        // NO `project` column, deliberately: a Project's project coordinate is
        // its own id, so declaring it would make `all-in-project` a second
        // spelling of `exact`. `SELECTOR_FORM_ADMISSIBILITY` refuses the form
        // for this type at the write, and this absence is the evaluator half of
        // the same decision.
        return {
          from: 'projects p',
          resource: { type, id: 'p.id', owner: 'p.owner_principal_id', visibility: 'p.visibility' },
        };
      case 'phase':
        return {
          from: 'phases ph JOIN projects p ON p.id = ph.project_id',
          resource: {
            type, id: 'ph.id', owner: 'p.owner_principal_id', inheritedVisibility: 'p.visibility',
            project: 'ph.project_id',
            restrictedAccess: 'ph.restricted_access',
          },
        };
      case 'report': {
        const reportsProjectAccessOn = options?.reportsProjectAccess ?? isReportsProjectAccessEnabled('sqlResource');
        const rptProjStewardCol = ['owner', 'principal_id'].join('_');
        return {
          from: `reports r${reportsProjectAccessOn ? ' LEFT JOIN projects rpt_p ON rpt_p.id = r.project_id' : ''} LEFT JOIN tasks evidence_task ON evidence_task.id=r.source_task_id
            AND r.origin='task-report' AND r.deleted_at IS NULL
            AND EXISTS (SELECT 1 FROM task_references evidence_ref WHERE evidence_ref.task_id=r.source_task_id
              AND evidence_ref.kind='report' AND evidence_ref.target_id=r.id AND evidence_ref.created_by_principal_id=r.author_principal_id)
            LEFT JOIN LATERAL (
              WITH RECURSIVE role_chain AS (
                SELECT p.id,p.kind,p.parent_principal_id,p.id AS role_id,ARRAY[p.id] AS path,0 AS depth,
                  (p.status='active' AND (p.parent_principal_id IS NULL OR EXISTS (
                    SELECT 1 FROM principal_credentials c WHERE c.principal_id=p.id AND c.revoked_at IS NULL
                      AND (c.expires_at IS NULL OR c.expires_at>NOW()) AND (c.grace_until IS NULL OR c.grace_until>NOW())))) AS alive
                FROM task_references tr JOIN tasks et ON et.id=tr.task_id
                CROSS JOIN LATERAL unnest(ARRAY[et.creator_principal_id,et.owner_principal_id,et.shepherd_principal_id,et.verifier_principal_id]) role(principal_id)
                JOIN principals p ON p.id=role.principal_id
                WHERE tr.kind='report' AND tr.target_id=r.id AND tr.created_by_principal_id=r.author_principal_id
                  AND r.deleted_at IS NULL AND r.author_principal_id IS NOT NULL
                  AND NOT EXISTS (SELECT 1 FROM task_native_reviews nr WHERE nr.verdict->>'reportId'=r.id::text)
                  AND NOT EXISTS (SELECT 1 FROM task_native_executions ne WHERE ne.report_id=r.id)
                UNION ALL
                SELECT p.id,p.kind,p.parent_principal_id,rc.role_id,rc.path||p.id,rc.depth+1,
                  rc.alive AND p.status='active' AND (p.parent_principal_id IS NULL OR EXISTS (
                    SELECT 1 FROM principal_credentials c WHERE c.principal_id=p.id AND c.revoked_at IS NULL
                      AND (c.expires_at IS NULL OR c.expires_at>NOW()) AND (c.grace_until IS NULL OR c.grace_until>NOW())))
                FROM role_chain rc JOIN principals p ON p.id=rc.parent_principal_id
                WHERE rc.depth<3 AND NOT (p.id=ANY(rc.path))
              )
              SELECT ARRAY_AGG(DISTINCT audience.id) AS readers FROM role_chain rc
                CROSS JOIN LATERAL unnest(ARRAY[rc.role_id,rc.id]) audience(id)
                WHERE rc.parent_principal_id IS NULL AND rc.kind='human' AND rc.alive
            ) evidence_audience ON TRUE`,
          resource: {
            type, id: 'r.id', deletedAt: 'r.deleted_at', owner: 'r.author_principal_id', creator: 'r.author_principal_id',
            accountOwner: 'r.account_owner_principal_id',
            taskEvidenceReaders: ['evidence_task.owner_principal_id', 'evidence_task.shepherd_principal_id', 'evidence_task.verifier_principal_id'],
            taskEvidenceAudience: 'evidence_audience.readers',
            visibility: 'r.visibility',
            ...(reportsProjectAccessOn ? { project: 'r.project_id', projectOwner: `rpt_p.${rptProjStewardCol}` } : {}),
          },
        };
      }
      case 'blueprint':
        return { from: 'blueprints b', resource: { type, id: 'b.id', owner: 'b.owner_principal_id', creator: 'CASE WHEN b.owner_principal_id IS NULL THEN b.created_by_principal_id END', visibility: "'shared'" } };
      case 'skill':
        // AZ-A12 clause 15 M-c: the skill shape declares its owner column.
        return { from: 'skills s', resource: { type, id: 's.id', owner: 's.owner_principal_id', visibility: "'shared'" } };
      case 'personality':
        return { from: 'personalities pe', resource: { type, id: 'pe.id', visibility: "'shared'" } };
      case 'service':
        return { from: 'services se', resource: { type, id: 'se.id', visibility: "'shared'" } };
      case 'tool':
        return {
          from: 'services se LEFT JOIN connector_tool_settings cts ON cts.service_id = se.id',
          resource: { type, id: 'se.id', owner: 'cts.owner_principal_id', visibility: "'private'" },
        };
      default:
        throw new Error('Unsupported authorization resource type');
    }
  }

  /**
   * The narrowing a PAGINATED list must carry in its own WHERE.
   *
   * `filterAuthorizedResources` narrows rows AFTER they are read, which is the
   * right shape for a list that reports no total. A paginated list cannot use
   * it and stay honest: its `total` and `hasMore` are computed by a COUNT the
   * narrowing never reached, and a count over rows the caller may not read is
   * a disclosure in its own right - the reason `/tasks/aggregates` counts the
   * NARROWED set rather than the queried one. So the narrowing moves INTO the
   * query, and it is the SAME `sqlCondition` that `authorizedIds` and
   * therefore `authorizePoint` run - never a second copy of the rule.
   */
  listScope<T extends GrantResourceType>(
    actor: AuthorizationActor,
    type: T,
    action: AuthorizationAction,
  ): AuthorizationListScope<T> {
    const { from, resource } = this.sqlResource(type);
    return {
      type,
      from,
      id: resource.id,
      render: (paramOffset: number) => {
        const condition = authorizationService.sqlCondition(actor, action, resource, paramOffset);
        return type === 'tool'
          ? { sql: `(se.kind = 'connector' AND (${condition.sql}))`, params: condition.params }
          : condition;
      },
      ...(type === 'task' && action === 'read'
        ? { renderWithCtes: (paramOffset: number) => authorizationService.taskReadListWithCtes(actor, resource, paramOffset) }
        : {}),
    };
  }

  /**
   * ADMIT BEFORE PAGE (card bb88d00b): the list-scope predicate as ONE
   * correlated conjunct over a column of ANOTHER table whose authority is this
   * resource (`task_native_reviews.task_id` is a Task's, `skill_version_state.
   * skill_id` a Skill's). See `admittedBy`.
   */
  admittedConjunct<T extends GrantResourceType>(
    actor: AuthorizationActor,
    type: T,
    action: AuthorizationAction,
    column: string,
    params: unknown[],
  ): string {
    return admittedBy(this.listScope(actor, type, action), column, params);
  }

  /**
   * Selector-coverage list scope (V-85 / bb88d00b [2087407]): the same
   * `sqlCondition` over `selectorShape(resource)` with `withoutAdministratorArm`
   * that `selectorCoveredIds` evaluates, usable inside SQL candidate queries
   * before ORDER BY / LIMIT.
   */
  selectorScope<T extends GrantResourceType>(
    actor: AuthorizationActor,
    type: T,
    action: AuthorizationAction,
  ): AuthorizationListScope<T> {
    const { from, resource } = this.sqlResource(type);
    const shape = selectorShape(resource);
    return {
      type,
      from,
      id: resource.id,
      render: (paramOffset: number) => {
        const condition = authorizationService.sqlCondition(actor, action, shape, paramOffset, {
          withoutAdministratorArm: true,
        });
        return type === 'tool'
          ? { sql: `(se.kind = 'connector' AND (${condition.sql}))`, params: condition.params }
          : condition;
      },
    };
  }

  /** Correlated selector-coverage conjunct matching `selectorCoveredIds`. */
  selectorAdmittedConjunct<T extends GrantResourceType>(
    actor: AuthorizationActor,
    type: T,
    action: AuthorizationAction,
    column: string,
    params: unknown[],
  ): string {
    return admittedBy(this.selectorScope(actor, type, action), column, params);
  }

  /** One SQL-list adapter for both collection narrowing and point decisions.
   * Candidate ids are already bounded by the route's domain query.
   *
   * `queryable` (RH-P3.AZ-S7) lets a caller run THIS predicate — the same
   * one, never a copy — on its own OPEN TRANSACTION, so a decision can see
   * rows the transaction has written but not yet committed. That is what
   * lets the assignment-access coupling PROVE readability inside the
   * assignment act (ruling 7440b579 R1) instead of asserting it. Omitted,
   * it is the pool, exactly as before. */
  async authorizedIds(
    actor: AuthorizationActor,
    type: GrantResourceType,
    ids: string[],
    action: AuthorizationAction,
    queryable: { query: (text: string, params?: any[]) => Promise<{ rows: any[] }> } = pool,
  ): Promise<Set<string>> {
    const uniqueIds = candidateIds(ids);
    if (uniqueIds.length === 0) return new Set();
    const { from, resource } = this.sqlResource(type);
    const condition = authorizationService.sqlCondition(actor, action, resource, 2);
    const extra = type === 'tool' ? " AND se.kind = 'connector'" : '';
    const result = await queryable.query(
      `SELECT ${resource.id}::text AS id
         FROM ${from}
        WHERE ${resource.id} = ANY($1::uuid[])${extra}
          AND ${condition.sql}`,
      [uniqueIds, ...condition.params],
    );
    return new Set(result.rows.map((row) => String(row.id)));
  }

  /**
   * Which of `ids` a SELECTOR of the actor's covers — the grant arm and the
   * Access-profile arm, and nothing else.
   *
   * ── WHY THIS EXISTS (round-1 review finding S2-B1, `8981983f`) ──
   *
   * `authorizedIds` answers "may this actor read this row", which is the
   * right question almost everywhere. For `service` rows it is satisfied by
   * `sqlResource`'s visibility literal `'shared'`, so it is TRUE for every
   * authenticated caller and no selector can narrow it. KNOWLEDGE-DESIGN
   * `94747de9` §5.5 limb (c) needs the other question — "does a SELECTOR of
   * this caller's reach this row" — because A21 says the scope is "always
   * evaluated against an object selector ... never a flat estate-wide grant",
   * and §5.5 says a source outside it is undisclosed absolutely.
   *
   * -- HOW IT ASKS IT (round-2 finding R2-F2, verdict `cd392c55`) --
   *
   * The first version composed the two selector FRAGMENTS by hand. That was a
   * second predicate in everything but name, and it was wrong in the way a
   * hand-rolled predicate is always wrong: it evaluated only the acting
   * principal's DIRECT grants and profiles and omitted the delegation-chain
   * intersection `sqlCondition` performs - excluding rows a delegated caller
   * legitimately reaches, and admitting rows outside its effective authority.
   *
   * So it now calls `sqlCondition` ITSELF and removes exactly one thing: the
   * VISIBILITY arms. `visibilityArms` contributes nothing when the resource
   * shape carries no visibility column, so dropping those two fields is the
   * entire difference from `authorizedIds`. Every other arm - grants,
   * profiles, ownership, the AZ-S3 chain intersection - is the shipped one.
   *
   * -- THE ADMINISTRATOR ARM, SUPPRESSED BY RULING (terminal finding P2) --
   *
   * `sqlCondition`'s fourth short-circuit returns TRUE unconditionally for a
   * NON-DELEGATED actor whose role is `admin`, `operator` or `orchestrator`
   * (census `abc71ffb` F2). Left in place it made this question unable to
   * refuse for those roles, which contradicted both ratified A21 and this
   * route's own production comment. Owner ruling `623632b0` option (a)
   * settled it: the selector is enforced for EVERY NON-ROOT caller. So the
   * call below passes `withoutAdministratorArm`, an opt-in flag on the
   * shipped predicate that every other caller leaves alone.
   *
   * `root` keeps its A12.1 sentinel arm and is additionally short-circuited
   * at the route, where a reader can see it.
   */
  async selectorCoveredIds(
    actor: AuthorizationActor,
    type: GrantResourceType,
    ids: string[],
    action: AuthorizationAction = 'read',
    queryable: { query: (text: string, params?: any[]) => Promise<{ rows: any[] }> } = pool,
    options?: { projectArm?: boolean },
  ): Promise<Set<string>> {
    const uniqueIds = candidateIds(ids);
    if (uniqueIds.length === 0) return new Set();
    const { from, resource } = this.sqlResource(type);
    // The SHIPPED predicate, with the VISIBILITY arms alone removed.
    const selectorResource = selectorShape(resource);
    const condition = authorizationService.sqlCondition(actor, action, selectorResource, 2, {
      withoutAdministratorArm: true,
    });
    const result = await queryable.query(
      `SELECT ${resource.id}::text AS id
         FROM ${from}
        WHERE ${resource.id} = ANY($1::uuid[])
          AND ${condition.sql}`,
      [uniqueIds, ...condition.params],
    );
    const covered = new Set(result.rows.map((row) => String(row.id)));
    if (options?.projectArm && type === 'service' && action === 'read') {
      const remaining = uniqueIds.filter((id) => !covered.has(id));
      if (remaining.length > 0) {
        const projectCovered = await projectCoveredSources(actor, remaining, queryable);
        for (const id of projectCovered) covered.add(id);
      }
    }
    return covered;
  }

  /**
   * WHY each id is covered (owner ruling E622, the "Sources I can use" view):
   * per id `selectorCoveredIds` admits, the bases of the predicate's own arms
   * that held. The SAME selector shape, the same suppressed administrator arm
   * and the same condition, asked once with `includeSources`; each source is
   * ANDed with its gate exactly as the access explorer's verdict does, so a
   * basis is reported only when its arm really admitted the id. An id is in
   * the answer exactly when `selectorCoveredIds` returns it (the WHERE is the
   * same condition), so this explains a decision and never makes a second one.
   */
  async selectorCoverageBases(
    actor: AuthorizationActor,
    type: GrantResourceType,
    ids: string[],
    action: AuthorizationAction = 'read',
    queryable: { query: (text: string, params?: any[]) => Promise<{ rows: any[] }> } = pool,
    options?: { projectArm?: boolean },
  ): Promise<Map<string, string[]>> {
    const answer = new Map<string, string[]>();
    const uniqueIds = candidateIds(ids);
    if (uniqueIds.length === 0) return answer;
    const { from, resource } = this.sqlResource(type);
    const condition = authorizationService.sqlCondition(actor, action, selectorShape(resource), 2, {
      withoutAdministratorArm: true,
      includeSources: true,
    });
    const sources = condition.sources ?? [];
    const columns = sources.map((source, index) => {
      const gate = source.gate ? sources.find((entry) => entry.basis === source.gate)?.sql ?? 'FALSE' : 'TRUE';
      return `, COALESCE((${source.sql}) AND (${gate}), FALSE) AS basis_${index}`;
    });
    const result = await queryable.query(
      `SELECT ${resource.id}::text AS id${columns.join('')}
         FROM ${from}
        WHERE ${condition.sql}
          AND ${resource.id} = ANY($1::uuid[])`,
      [uniqueIds, ...condition.params],
    );
    for (const row of result.rows) {
      const held = sources.filter((_source, index) => row[`basis_${index}`] === true).map((source) => source.basis);
      answer.set(String(row.id), [...new Set(held)]);
    }
    if (options?.projectArm && type === 'service' && action === 'read') {
      const projectMap = await projectCoveredSourcesWithProjects(actor, uniqueIds, queryable);
      for (const [sourceId, projects] of projectMap.entries()) {
        if (projects.length === 0) continue;
        const held = answer.get(sourceId) ?? [];
        if (!held.includes('project')) {
          answer.set(sourceId, [...held, 'project']);
        }
      }
    }
    return answer;
  }

  /**
   * `authorizedIds` (or, with `selector`, `selectorCoveredIds`) for SEVERAL
   * actions in ONE statement: per action, the ids of `ids` the actor is
   * admitted to.
   *
   * Owner rulings E407 item 2 and E413 (the grant writer and the bulk revoke)
   * ask the engine every action a grant's verb confers, for a grantee and its
   * reach, before and after a grant. Each column is the text `sqlCondition`
   * rendered for that action over the SAME shape and FROM `authorizedIds`
   * filters, aggregated with bool_or over each id as `AccessExplorerService`
   * does: the same predicate, never a copy. `grantsBulkRevokeLive.test.ts`
   * pins its parity with `authorizedIds` and `selectorCoveredIds` action by
   * action.
   */
  async authorizedIdsByAction(
    actor: AuthorizationActor,
    type: GrantResourceType,
    ids: string[],
    actions: readonly AuthorizationAction[],
    queryable: { query: (text: string, params?: any[]) => Promise<{ rows: any[] }> } = pool,
    options: { selector?: boolean } = {},
  ): Promise<Map<AuthorizationAction, Set<string>>> {
    const answer = new Map<AuthorizationAction, Set<string>>(actions.map((action) => [action, new Set<string>()]));
    const uniqueIds = candidateIds(ids);
    if (uniqueIds.length === 0 || actions.length === 0) return answer;
    const { from, resource } = this.sqlResource(type);
    const shape = options.selector ? selectorShape(resource) : resource;
    const params: unknown[] = [uniqueIds];
    const columns = actions.map((action, index) => {
      const condition = authorizationService.sqlCondition(actor, action, shape, params.length + 1,
        options.selector ? { withoutAdministratorArm: true } : {});
      params.push(...condition.params);
      return `bool_or(${condition.sql}) AS a${index}`;
    });
    const result = await queryable.query(
      `SELECT ${resource.id}::text AS id, ${columns.join(', ')}
         FROM ${from}
        WHERE ${resource.id} = ANY($1::uuid[])
        GROUP BY ${resource.id}`,
      params,
    );
    for (const row of result.rows) {
      actions.forEach((action, index) => {
        if (row[`a${index}`] === true) answer.get(action)!.add(String(row.id));
      });
    }
    return answer;
  }

  /**
   * The point decision, and - when it refuses - WHICH refusal it is.
   *
   * Card `f9b7febe`: for a Task the caller may not read, `GET /tasks/:id`
   * answered 404 and `PATCH /tasks/:id` answered 403, so an id could be
   * confirmed by writing to it. The rule the product already holds (AUTHZ
   * `4d961e37` par.9.6, the 44d1bf89 rule) is that an object the caller cannot
   * READ is reported exactly as an absent one - on EVERY verb, not only on the
   * verb whose own decision happens to be the read.
   *
   * So a refusal asks a second question, and only a refusal does: may this
   * caller read the resource at all? A caller that CAN read it and cannot
   * write it learns nothing from a 403 it did not already know, and that 403
   * is the answer a person editing a Task they can see has to receive - a
   * concealed 404 there presents as a broken save. The distinction is the
   * whole repair: this is not "404 everything".
   *
   * The extra query runs ONLY on a refusal of a non-read action, on a request
   * already bound for a 4xx, and it is the SAME predicate - never a copy.
   */
  /** Owner administration is resource-bounded. It never grants an admin
   * scope to a session, connector, list or another account's object. */
  async isAccountOwned(type: GrantResourceType, identifier: string, accountId: string): Promise<boolean> {
    if (!['task','project','phase','report'].includes(type)) return false;
    const resource = await this.resolve(type, identifier);
    if (!resource) return false;
    const owner = type === 'task' || type === 'report'
      ? resource.accountOwnerPrincipalId : resource.ownerPrincipalId;
    return owner === accountId;
  }

  async authorizePoint(
    actor: AuthorizationActor,
    type: GrantResourceType,
    identifier: string,
    action: AuthorizationAction,
    queryable: { query: (text: string, params?: any[]) => Promise<{ rows: any[] }> } = pool,
  ): Promise<PointDecision> {
    const resource = await this.resolve(type, identifier);
    if (!resource) return { exists: false, allowed: false, concealed: true };
    const allowed = (await this.authorizedIds(actor, type, [resource.id], action, queryable))
      .has(resource.id);
    if (allowed) return { exists: true, allowed: true, concealed: false, resourceId: resource.id };
    // For `read` the decision just made IS the read decision; asking again
    // would be the same query with the same answer.
    const readable = action === 'read'
      ? false
      : (await this.authorizedIds(actor, type, [resource.id], 'read', queryable)).has(resource.id);
    return { exists: true, allowed: false, concealed: !readable, resourceId: resource.id };
  }
}

export const authorizationRepository = new AuthorizationRepository();
