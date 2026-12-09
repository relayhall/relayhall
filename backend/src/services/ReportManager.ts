import { resourceAccountControl } from './AccountControlService';
import type { TaskActor } from './TaskHistoryService';
import { ForbiddenFault, ProjectTargetNotFoundFault } from '../utils/httpErrors';
import { authorizationService, isReportsProjectAccessEnabled, type AuthorizationActor } from './AuthorizationService';
import { admittedBy, authorizationRepository, type AuthorizationListScope } from './AuthorizationRepository';
import { boundAgentContextIsLive, delegationService } from './DelegationService';
import { resolveActorRole } from '../utils/taskAutomationRole';
import { scopesForRole } from '../utils/identityScopes';
import { ROOT_SCOPE, scopesSatisfy } from '../utils/scopeMap';
import type { AuthorizedProjectTarget } from '../middleware/sharedAuthorization';
import { auditService, type AuditActor } from './AuditService';
import { blueprintProvenanceOf, type BlueprintProvenanceFields } from '../utils/blueprintProvenance';
import type { CreationTransaction } from '../db/creationTransaction';
// ReportManager.ts - PostgreSQL-backed report/notes management
import crypto from 'crypto';
import { Pool, type PoolClient } from 'pg';
import { pool as defaultPool } from '../db/connection';
import { normalizeReportHandover, ReportHandover } from '../types/ReportHandover';
import { SUPERSEDES_REPORT_METADATA_KEY } from '../utils/reportSupersession';
import { feedEventService, feedActorFields, type FeedActorRef } from './FeedEventService';
import { creationFeedActor, creationTransactionOf, type CreationWriter } from '../db/creationWriter';
import { currentGatewayOboContext, gatewayViaSummary } from '../utils/gatewayOboContext';
import { computeOperationDigest, gatewayConfirmationService } from './gateway/GatewayConfirmationService';

/** One Report as the bounded Task Report context sees it: metadata, no body. */
export interface ReportContextRow {
  id: string;
  title: string;
  status: 'active' | 'archived';
  summary: string | null;
  pinned: boolean;
  origin: string;
  auto_promoted: boolean;
  source_task_id: string | null;
  source_outpost_visibility_tier: string | null;
  author_principal_id: string | null;
  has_handover: boolean;
  /** sha256 of the body (never the body); a summary carries it only for the
   * Task's own progress Reports. */
  content_hash: string | null;
  /** Fixed-width UTC creation instant with microseconds: the ordering key. */
  created_key: string;
  created_at: string | null;
  updated_at: string | null;
}

export interface Report extends BlueprintProvenanceFields {
  id: string;
  title: string;
  content: string;
  /** sha256 hex digest of content, computed server-side on INSERT/UPDATE (migration 056). */
  content_hash: string | null;
  summary: string | null;
  tags: string[];
  project_id: string | null;
  projectId?: string | null;
  project?: string | null;
  project_name?: string;
  task_ids: string[];
  /** Free-form, client-supplied author label. NOT verified — see author_actor_id. */
  author: string;
  /** Alias of `author` that makes its unverified nature explicit to consumers (migration 058). */
  author_unverified: string;
  /** Authenticated identity (req.userId) recorded server-side on POST; never client-settable. */
  author_actor_id: string | null;
  /**
   * The VERIFIED attribution, ready to render: the display name of the
   * principal `author_principal_id` names, falling back to that principal's
   * handle when it carries no display name.
   *
   * Card 91599cd2: the board rendered `author` - a free-form label the caller
   * supplies, recorded unverified, and confirmed spoofable in the same session
   * - as the attribution, while the value the server had actually resolved
   * from the authenticated identity was never shown anywhere. On a fresh
   * install that made every human-filed Report read "By system", because the
   * column defaults to the literal string `system`.
   *
   * Review `99ba9444` B1 moved WHICH column this resolves. It is no longer
   * `author_actor_id`: that string is not tagged with its encoding - a handle
   * from the REST writer, a principal UUID from the task-finish writer - and
   * the two can collide, so no order of arbitration between them is correct.
   *
   * `null` when the Report carries NO author at all; the literal
   * `Unattributed` when it carries one that names no readable identity, or
   * carries only HALF the pair - the shape an author-erasure leaves behind
   * (round 1 finding P1). Either way a surface renders this and decides
   * nothing.
   */
  author_actor_name: string | null;
  /** Creating surface ('api' | 'cli' | 'dashboard' | ...), from X-RelayHall-Origin (migration 059). */
  origin: string;
  /** Visibility label (migration 061). Plumbing only — enforcement is fabric-side. */
  visibility: string;
  /** Server-written marker and source linkage for RH-DESIGN.5 R3 promotions. */
  auto_promoted: boolean;
  source_task_id: string | null;
  source_stream_entry_id: string | null;
  source_outpost_visibility_tier: string | null;
  /** Optional bounded machine-readable resumption context (RH-P2.9). */
  handover: ReportHandover | null;
  pinned: boolean;
  /** Lifecycle subset (b94dd86e §4.1, A11.2): archived reports are read-only and excluded from default lists, but stay readable and linkable. */
  status: 'active' | 'archived';
  created_at: string;
  updated_at: string;
  /** Tombstone timestamp (migration 060). Non-null rows are hidden unless include_deleted. */
  deleted_at: string | null;
  via_gateway_service_id?: string | null;
  via_gateway_slug?: string | null;
  last_updated_via_gateway_service_id?: string | null;
  last_updated_via_gateway_slug?: string | null;
}

export type ReportSortField = 'updated_at' | 'created_at';
export type ReportSortOrder = 'asc' | 'desc';

export interface ReportListOptions {
  /** Reports linked to this Task (task_ids containment or task_references kind='report'). */
  taskId?: string;
  q?: string;
  tags?: string[];
  project_id?: string;
  pinned?: boolean;
  limit?: number;
  offset?: number;
  /** Inclusive lower bound on updated_at (ISO8601). Clients dedupe boundary rows by id. */
  updated_since?: string;
  /** Explicit sort column. When set, ordering is `<sort> <order>, id <order>` (stable). Default keeps legacy pinned-first ordering. */
  sort?: ReportSortField;
  /** Sort direction for `sort`; ignored without it. Default 'desc'. */
  order?: ReportSortOrder;
  /** Opt-in: include soft-deleted (tombstoned) rows. Default false. */
  include_deleted?: boolean;
  /** Filter on the lifecycle status. Without it, archived rows are excluded unless include_archived. */
  status?: 'active' | 'archived';
  /** Opt-in: include archived rows in the default (no status filter) listing. */
  include_archived?: boolean;
  /**
   * E1191 (S-PERF-REPORTS): `'summary'` leaves the Report BODY (`content`) out
   * of every list item: the dashboard's Reports index shows the title and the
   * summary, and a page of ten full bodies was most of its payload. The point
   * read (`GET /reports/:id`) is unchanged and always carries the body.
   */
  fields?: 'summary';
}

/**
 * THE LIST'S VISIBILITY, DECIDED IN THE QUERY (E1191, S-PERF-REPORTS).
 *
 * `conjunct` appends its parameters to `params` and returns ONE SQL conjunct
 * over the Report row aliased `r`; the COUNT and the page both carry it, so
 * the total and the page are decided by one predicate in one place, instead
 * of reading every matching Report's id into Node, authorizing the whole set
 * and binding it back as a 3,000-element `ANY()` on every page and every
 * "Load more". `executor` is what the COUNT and the page run on
 * (`ReportVisibility.reportRead`: read only, JIT off, row 2086773).
 */
export interface ReportRestoreActor {
  principalId?: string | null;
  handle: string;
  authMethod?: AuditActor['authMethod'];
  credentialId?: string | null;
  sessionId?: string;
  authorization?: AuthorizationActor;
  legacyDashboard?: boolean;
}

export interface ReportRestoreReader {
  principalId: string;
  kind: string;
  handle: string;
  displayName: string | null;
  role: string | null;
  retainedAccessWhileDeleted: boolean;
}

export type ReportRestoreResult =
  | { status: 'not-found' | 'concealed' | 'forbidden' | 'not-deleted' }
  | {
    status: 'restored';
    report: Report;
    readers: ReportRestoreReader[];
    readAccess: {
      visibility: string;
      projectId: string | null;
      totalCount: number;
      regainedCount: number;
    };
  };

export interface ReportListVisibility {
  conjunct(params: unknown[]): string;
  executor?: { query(text: string, params?: any[]): Promise<{ rows: any[] }> };
}

export interface ReportCreateData {
  title: string;
  content: string;
  summary?: string;
  tags?: string[];
  project_id?: string | null;
  task_ids?: string[];
  author?: string;
  /** Set by the route layer from the authenticated identity only — never from the request body. */
  author_actor_id?: string | null;
  /**
   * The author's principal UUID, set by the route layer from the resolved
   * identity. NOT a display concern: `reports.author_principal_id` is the
   * column the shared predicate reads as this Report's OWNER and CREATOR
   * (`AuthorizationRepository.sqlResource('report')`), and neither writer
   * recorded it - migration 063 backfilled historical rows and nothing wrote
   * it going forward, so an author did not own the Report they had just
   * filed (review 302a338f B3).
   */
  author_principal_id?: string | null;
  /** Set by the route layer from the validated X-RelayHall-Origin header; defaults to 'api'. */
  origin?: string;
  /** Visibility label; validated by the route layer. Defaults to 'default'. */
  visibility?: string;
  handover?: ReportHandover | null;
  pinned?: boolean;
}

export interface ReportUpdateData {
  title?: string;
  content?: string;
  summary?: string;
  tags?: string[];
  project_id?: string | null;
  task_ids?: string[];
  author?: string;
  /** Visibility label; validated by the route layer. */
  visibility?: string;
  handover?: ReportHandover | null;
  pinned?: boolean;
}

export interface ReportListResult {
  reports: Report[];
  total: number;
  hasMore: boolean;
}

export interface ReviewerReportSummary {
  id: string;
  title: string;
  summary: string | null;
  content: string;
  status?: 'active' | 'archived';
  pinned?: boolean;
  origin?: string;
  visibility?: string;
  createdAt?: string;
  updatedAt?: string;
  handover?: ReportHandover | null;
  accessible?: boolean;
}

/**
 * One supersession link the server recorded on a Task: a Task Reference of
 * kind `report` whose target is the superseding Report and whose
 * `metadata.supersedesReportId` names the superseded one. The link is written
 * only through the Task Reference route (`TaskElementService.createReference`,
 * which validates both ends) and Task References are never edited afterwards.
 */
export interface ReportSupersessionLink {
  referenceId: string;
  supersedingReportId: string;
  supersededReportId: string;
  createdByPrincipalId: string | null;
  createdAt: string | null;
}

export { SUPERSEDES_REPORT_METADATA_KEY };

export interface StructuredHandoverReport {
  id: string;
  title: string;
  status: 'active' | 'archived';
  handover: ReportHandover;
  auto_promoted?: boolean;
  source_task_id?: string | null;
  source_outpost_visibility_tier?: string | null;
}

/**
 * A search query that IS a report id or id-prefix: at least the 8-char short id,
 * optionally continuing as a (partial) UUID. Hex + hyphens only, so it can never
 * carry LIKE wildcards into the id match.
 */
export function isReportIdQuery(q: string): boolean {
  return /^[0-9a-f]{8}(-[0-9a-f-]{0,28})?$/i.test(q.trim());
}

/**
 * Character limits of the varchar columns in the reports table. Route
 * validation and the generated summary both read these, so the two cannot
 * drift apart from the schema or from each other.
 */
export const REPORT_TEXT_LIMITS = {
  title: 500,
  summary: 500,
  author: 100,
} as const;

/**
 * PostgreSQL-backed Report Manager
 * Manages markdown reports/notes linked to projects and tasks
 */
/** The name a Report with no canonical author is given. Never a guess
 * resolved out of the ambiguous provenance string, and never that string
 * printed as if it were a name (review `99ba9444` B1). */
export const UNATTRIBUTED = 'Unattributed';

export class ReportManager {
  private pool: Pool;

  constructor(pool?: Pool) {
    this.pool = pool || defaultPool;
  }

  /**
   * Map a database row to a Report object
   */
  /** sha256 hex digest of report content; single source of truth for content_hash. */
  static computeContentHash(content: string): string {
    return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
  }

  private mapRow(row: any): Report {
    return {
      ...blueprintProvenanceOf(row),
      id: row.id,
      title: row.title,
      content: row.content,
      content_hash: row.content_hash || null,
      summary: row.summary || null,
      tags: row.tags || [],
      project_id: row.project_id || null,
      projectId: row.project_id || null,
      project: row.project_id || null,
      project_name: row.project_name || undefined,
      task_ids: row.task_ids || [],
      author: row.author || 'system',
      author_unverified: row.author || 'system',
      author_actor_id: row.author_actor_id || null,
      // ATTRIBUTION RESOLVES FROM THE CANONICAL COLUMN (review `99ba9444` B1).
      //
      // `author_actor_id` is a provenance string that is NOT TAGGED WITH ITS
      // ENCODING: the REST writer stores the authenticated HANDLE, the
      // task-finish writer stores the principal UUID, and `validateNewHandle`
      // admits a UUID-shaped handle (`credentialAuthority.ts`: the pattern
      // `^[a-z0-9][a-z0-9_.-]{1,63}$`, which a canonical lowercase UUID
      // satisfies). So principal A's HANDLE can equal principal B's ID, and a
      // read that joins on that column matches BOTH principals for one row.
      // Handle-first named A on the task-finish row; id-first named B on the
      // REST row. Reversing the preference only reversed which ambiguous
      // spelling wins; consistency with another ambiguous resolver is not
      // correctness, and there is no third order that is right.
      //
      // So this no longer resolves an untagged spelling at all. It resolves
      // `reports.author_principal_id` - the canonical authority column that
      // `AuthorizationRepository.sqlResource('report')` already reads as this
      // Report's OWNER and CREATOR, populated by BOTH current writers
      // (`routes/reports.ts` from `req.principal.id`, `TaskElementService
      // .createReport` from the acting principal). One join on a primary key,
      // no ambiguity to arbitrate.
      //
      // AND IT FAILS CLOSED. A row with no canonical author is UNATTRIBUTED -
      // never the raw provenance string rendered as if it were a name, and
      // never a guess resolved out of the ambiguous column. `author_actor_id`
      // itself is still carried above, unchanged, as provenance.
      // AND ATTRIBUTION NEEDS BOTH COLUMNS (round 1 finding P1). Every writer
      // records the canonical author and the provenance string together or
      // records neither, so a row carrying one without the other is not a
      // half-known author — it is a row something has ERASED. Author-erasure
      // (`TaskElementService.redact`) now clears both, but rows erased before
      // that repair still carry a live canonical column beside a NULL
      // provenance, and rendering them would name the principal the erasure
      // was ordered to remove. Both, or Unattributed.
      author_actor_name: (row.author_principal_id && row.author_actor_id)
        ? (row.author_actor_display_name || row.author_actor_handle || UNATTRIBUTED)
        : ((row.author_principal_id || row.author_actor_id) ? UNATTRIBUTED : null),
      origin: row.origin || 'api',
      visibility: row.visibility || 'default',
      auto_promoted: row.auto_promoted === true,
      source_task_id: row.source_task_id || null,
      source_stream_entry_id: row.source_stream_entry_id || null,
      source_outpost_visibility_tier: row.source_outpost_visibility_tier || null,
      handover: row.handover == null ? null : normalizeReportHandover(row.handover),
      pinned: row.pinned || false,
      status: row.status === 'archived' ? 'archived' : 'active',
      created_at: row.created_at,
      updated_at: row.updated_at,
      deleted_at: row.deleted_at || null,
      via_gateway_service_id: row.via_gateway_service_id || null,
      via_gateway_slug: row.via_gateway_slug || null,
      last_updated_via_gateway_service_id: row.last_updated_via_gateway_service_id || null,
      last_updated_via_gateway_slug: row.last_updated_via_gateway_slug || null,
    };
  }

  /**
   * List reports with pagination, filtering, and search
   */
  async list(
    opts: ReportListOptions = {},
    narrowVisibility?: ((rows: Array<{
      id: string;
      auto_promoted: boolean;
      source_task_id: string | null;
      source_outpost_visibility_tier: string | null;
    }>) => Promise<Array<{ id: string }>>) | ReportListVisibility,
  ): Promise<ReportListResult> {
    const inQuery = typeof narrowVisibility === 'object' ? narrowVisibility : null;
    const limit = Math.min(Math.max(opts.limit || 10, 1), 100);
    const offset = Math.max(opts.offset || 0, 0);

    const conditions: string[] = [];
    const params: any[] = [];
    let paramIndex = 1;

    // Soft-deleted rows are invisible unless explicitly requested.
    if (!opts.include_deleted) {
      conditions.push('r.deleted_at IS NULL');
    }

    // Archived rows leave default lists (§4.4) but stay reachable by
    // explicit filter or opt-in. They still count as context elsewhere.
    if (opts.status !== undefined) {
      conditions.push(`r.status = $${paramIndex}`);
      params.push(opts.status);
      paramIndex++;
    } else if (!opts.include_archived) {
      conditions.push(`r.status = 'active'`);
    }

    // Tag filter (contains all specified tags)
    if (opts.tags && opts.tags.length > 0) {
      conditions.push(`r.tags @> $${paramIndex}::text[]`);
      params.push(opts.tags);
      paramIndex++;
    }

    // Project filter
    if (opts.project_id) {
      conditions.push(`r.project_id = $${paramIndex}`);
      params.push(opts.project_id);
      paramIndex++;
    } else if (!opts.include_archived && opts.status !== 'archived') {
      conditions.push(
        `(r.project_id IS NULL OR NOT EXISTS (SELECT 1 FROM projects archived_proj WHERE archived_proj.id = r.project_id AND archived_proj.status = 'archived'))`,
      );
    }

    // Pinned filter
    if (opts.pinned !== undefined) {
      conditions.push(`r.pinned = $${paramIndex}`);
      params.push(opts.pinned);
      paramIndex++;
    }

    // Task filter (C1, design 3cdf6e65 §4.2): reports whose task_ids contain
    // the Task OR that are linked from it via task_references kind='report'.
    // camelCase per the dominant API convention — the reports-family
    // snake_case params are a recorded nonconformance, not a precedent.
    if (opts.taskId) {
      conditions.push(`(
        r.task_ids::text[] @> ARRAY[$${paramIndex}]::text[]
        OR EXISTS (
          SELECT 1 FROM task_references tr
           WHERE tr.task_id = $${paramIndex}::uuid
             AND tr.kind = 'report'
             AND tr.target_id = r.id
             AND tr.unlinked_at IS NULL
        )
      )`);
      params.push(opts.taskId);
      paramIndex++;
    }

    // Incremental-sync filter: rows touched at or after the given instant.
    // Inclusive (>=) so boundary rows are never lost between polls; clients
    // dedupe by id. Route layer validates ISO8601 before it reaches here.
    if (opts.updated_since) {
      conditions.push(`r.updated_at >= $${paramIndex}::timestamptz`);
      params.push(opts.updated_since);
      paramIndex++;
    }

    // Text search on title and content — except when q IS a report id/prefix:
    // ids are exchanged constantly (agents cite them in every report), so a
    // pasted id means "this exact report", not "reports that mention this id".
    // It is the LAST filter and binds the LAST parameter, so the narrowed
    // read below can drop it whole (row 2086755).
    let textSearch: string | null = null;
    if (opts.q) {
      if (isReportIdQuery(opts.q)) {
        textSearch = `r.id::text ILIKE $${paramIndex}`;
        params.push(`${opts.q.trim().toLowerCase()}%`);
      } else {
        textSearch = `(r.title ILIKE $${paramIndex} OR r.content ILIKE $${paramIndex})`;
        params.push(`%${opts.q}%`);
      }
      conditions.push(textSearch);
      paramIndex++;
    }

    // Narrow lightweight candidates before COUNT/LIMIT/OFFSET. Filtering a
    // source page afterwards strands readable rows beyond hidden candidates
    // and makes totals describe only one page. Use the caller's shared rule,
    // including source-Task and outpost restrictions, without restating it.
    if (inQuery) {
      // E1191: the visibility is a conjunct of the COUNT and of the page.
      conditions.push(inQuery.conjunct(params));
      paramIndex = params.length + 1;
    } else if (typeof narrowVisibility === 'function') {
      const candidateWhere = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
      const candidates = await this.pool.query(
        `SELECT r.id, r.auto_promoted, r.source_task_id, r.source_outpost_visibility_tier
         FROM reports r ${candidateWhere}`,
        params,
      );
      const visible = await narrowVisibility(candidates.rows);
      // The text match is decided ONCE, by the candidate read above (row
      // 2086755). Every visible id is a candidate that read matched, so
      // repeating the ILIKE in the COUNT and in the page re-read and
      // re-lowercased every matching Report body twice more: for a term most
      // bodies contain, two thirds of the search. Only the text conjunct is
      // dropped; the lifecycle, scope and filter conjuncts are applied again
      // below, and the route re-authorizes the fetched page.
      if (textSearch !== null) {
        conditions.pop();
        params.pop();
        paramIndex--;
      }
      conditions.push(`r.id = ANY($${paramIndex}::uuid[])`);
      params.push(visible.map(row => row.id));
      paramIndex++;
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    // Explicit sort (updated_at|created_at) with a stable id tiebreak; the
    // legacy pinned-first ordering remains the default behaviour.
    const sortColumn = opts.sort === 'updated_at' ? 'r.updated_at'
      : opts.sort === 'created_at' ? 'r.created_at'
      : null;
    const sortDirection = opts.order === 'asc' ? 'ASC' : 'DESC';
    const orderClause = sortColumn
      ? `ORDER BY ${sortColumn} ${sortDirection}, r.id ${sortDirection}`
      : 'ORDER BY r.pinned DESC, r.created_at DESC, r.id DESC';

    const columns = opts.fields === 'summary' ? await this.summaryColumns() : 'r.*';
    const finish = (rows: any[], total: number): ReportListResult => ({
      reports: rows.map((row: any) => {
        const report = this.mapRow(row);
        if (opts.fields === 'summary') delete (report as Partial<Report>).content;
        return report;
      }),
      total,
      hasMore: offset + limit < total,
    });

    if (inQuery) {
      // E1191 (S-PERF-REPORTS): ONE statement. `matched` evaluates every
      // filter and the visibility conjunct once (the text match included,
      // row 2086755: a body is matched once per search), carrying only the
      // sort keys; the total counts it and the page joins only its own rows
      // back for the full columns. A page past the end still answers the
      // total: the count row is kept by the LEFT JOIN with a NULL page row.
      const pageOrder = orderClause.replace(/\br\./g, 'm.');
      const outerOrder = orderClause.replace(/\br\./g, 'page.');
      const result = await (inQuery.executor ?? this.pool).query(
        `WITH matched AS MATERIALIZED (
            SELECT r.id, r.pinned, r.created_at, r.updated_at FROM reports r ${whereClause}
          )
          SELECT list_total.total AS list_total_count, page.*
            FROM (SELECT COUNT(*) AS total FROM matched) list_total
            LEFT JOIN LATERAL (
              SELECT ${columns}, p.name as project_name,
                     ap.display_name AS author_actor_display_name,
                     ap.handle AS author_actor_handle,
                     gwc.slug AS via_gateway_slug,
                     gwu.slug AS last_updated_via_gateway_slug
                FROM matched m
                JOIN reports r ON r.id = m.id
                LEFT JOIN projects p ON r.project_id = p.id
                LEFT JOIN principals ap ON ap.id = r.author_principal_id
                LEFT JOIN services gwc ON gwc.id = r.via_gateway_service_id
                LEFT JOIN services gwu ON gwu.id = r.last_updated_via_gateway_service_id
                ${pageOrder}
                LIMIT $${paramIndex} OFFSET $${paramIndex + 1}
            ) page ON TRUE
           ${outerOrder}`,
        [...params, limit, offset],
      );
      const total = result.rows.length > 0 ? parseInt(result.rows[0].list_total_count, 10) : 0;
      return finish(result.rows.filter((row: any) => row.id != null), total);
    }

    const reader = this.pool;

    // Get total count
    const countResult = await reader.query(
      `SELECT COUNT(*) as total FROM reports r ${whereClause}`,
      params
    );
    const total = parseInt(countResult.rows[0].total, 10);

    // Get paginated results with project name join
    const dataParams = [...params, limit, offset];
    const dataResult = await reader.query(
      `SELECT ${columns}, p.name as project_name,
              ap.display_name AS author_actor_display_name,
              ap.handle AS author_actor_handle,
              gwc.slug AS via_gateway_slug,
              gwu.slug AS last_updated_via_gateway_slug
       FROM reports r
       LEFT JOIN projects p ON r.project_id = p.id
       LEFT JOIN principals ap ON ap.id = r.author_principal_id
       LEFT JOIN services gwc ON gwc.id = r.via_gateway_service_id
       LEFT JOIN services gwu ON gwu.id = r.last_updated_via_gateway_service_id
       ${whereClause}
       ${orderClause}
       LIMIT $${paramIndex} OFFSET $${paramIndex + 1}`,
      dataParams
    );

    return finish(dataResult.rows, total);
  }

  private summaryColumnList: Promise<string> | null = null;

  /**
   * Every column of `reports` except the body, as `r.<column>` (E1191). Read
   * from the catalogue once per process, so a column added later is listed
   * without anyone remembering this list; only `content` is left out.
   */
  private summaryColumns(): Promise<string> {
    if (!this.summaryColumnList) {
      this.summaryColumnList = this.pool.query(
        `SELECT column_name FROM information_schema.columns
          WHERE table_schema = current_schema() AND table_name = 'reports' AND column_name <> 'content'
          ORDER BY ordinal_position`,
      ).then((result) => {
        const names = result.rows.map((row: { column_name: string }) => row.column_name);
        if (!names.includes('id')) throw new Error('REPORTS_COLUMNS_UNREADABLE');
        return names.map((name: string) => `r.${'"' + name.replace(/"/g, '""') + '"'}`).join(', ');
      });
      this.summaryColumnList.catch(() => { this.summaryColumnList = null; });
    }
    return this.summaryColumnList;
  }

  /**
   * Get a single report by ID with project name resolved.
   * Soft-deleted rows return null unless opts.includeDeleted.
   */
  async getById(id: string, opts: { includeDeleted?: boolean } = {}, queryable: Pick<import('pg').PoolClient, 'query'> = this.pool): Promise<Report | null> {
    const result = await queryable.query(
      `SELECT r.*, p.name as project_name,
              ap.display_name AS author_actor_display_name,
              ap.handle AS author_actor_handle,
              gwc.slug AS via_gateway_slug,
              gwu.slug AS last_updated_via_gateway_slug
       FROM reports r
       LEFT JOIN projects p ON r.project_id = p.id
       LEFT JOIN principals ap ON ap.id = r.author_principal_id
       LEFT JOIN services gwc ON gwc.id = r.via_gateway_service_id
       LEFT JOIN services gwu ON gwu.id = r.last_updated_via_gateway_service_id
       WHERE r.id = $1${opts.includeDeleted ? '' : ' AND r.deleted_at IS NULL'}`,
      [id]
    );

    if (result.rows.length === 0) {
      return null;
    }

    return this.mapRow(result.rows[0]);
  }

  async getByTaskId(taskId: string): Promise<ReviewerReportSummary[]> {
    const result = await this.pool.query(
      `SELECT DISTINCT r.id, r.title, r.summary, r.content, r.status, r.pinned, r.origin, r.visibility, r.created_at, r.updated_at, r.handover
       FROM reports r
       LEFT JOIN task_references tr
         ON tr.kind = 'report'
        AND tr.task_id = $1::uuid
        AND tr.target_id = r.id
        AND tr.unlinked_at IS NULL
       WHERE ($1::uuid = ANY(r.task_ids) OR tr.id IS NOT NULL)
         AND r.deleted_at IS NULL
       ORDER BY r.pinned DESC, r.updated_at DESC, r.created_at DESC`,
      [taskId]
    );

    return result.rows.map((row: any) => {
      const item: ReviewerReportSummary = {
        id: row.id,
        title: row.title,
        summary: row.summary || null,
        content: row.content,
      };
      if (row.status !== undefined && row.status !== null) item.status = row.status;
      if (row.pinned !== undefined && row.pinned !== null) item.pinned = Boolean(row.pinned);
      if (row.origin !== undefined && row.origin !== null) item.origin = row.origin;
      if (row.visibility !== undefined && row.visibility !== null) item.visibility = row.visibility;
      if (row.created_at) {
        item.createdAt = row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at);
      }
      if (row.updated_at) {
        item.updatedAt = row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at);
      }
      if (row.handover && typeof row.handover === 'object') {
        item.handover = row.handover;
      }
      return item;
    });
  }

  /**
   * The supersession links recorded on one Task (see ReportSupersessionLink).
   * Both ends must still be live Reports; a value that is not a UUID is
   * never returned, so a malformed row can never supersede anything.
   */
  async getSupersessionLinksForTask(taskId: string): Promise<ReportSupersessionLink[]> {
    const result = await this.pool.query(
      `SELECT tr.id, tr.target_id, tr.metadata->>'${SUPERSEDES_REPORT_METADATA_KEY}' AS superseded_id,
              tr.created_by_principal_id, tr.created_at
       FROM task_references tr
       JOIN reports b ON b.id = tr.target_id AND b.deleted_at IS NULL
       WHERE tr.task_id = $1::uuid
         AND tr.kind = 'report'
         AND tr.unlinked_at IS NULL
         AND tr.metadata ? '${SUPERSEDES_REPORT_METADATA_KEY}'
       ORDER BY tr.created_at, tr.id`,
      [taskId],
    );
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    return result.rows
      .filter((row: any) => typeof row.superseded_id === 'string' && uuid.test(row.superseded_id))
      .map((row: any) => ({
        referenceId: String(row.id),
        supersedingReportId: String(row.target_id),
        supersededReportId: String(row.superseded_id).toLowerCase(),
        createdByPrincipalId: row.created_by_principal_id ? String(row.created_by_principal_id) : null,
        createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : (row.created_at ? String(row.created_at) : null),
      }));
  }

  /**
   * Bounded handover projection for the Brief compiler. A Report must both
   * link the Task and belong to the same Project, preventing cross-Project
   * Report data from crossing the Project authorization boundary. Archived
   * Reports remain readable/linkable context; tombstones do not.
   */
  async getStructuredHandoversForTask(
    taskId: string,
    projectId: string,
    readable: ReportListVisibility | AuthorizationListScope<'report'>,
  ): Promise<{ reports: StructuredHandoverReport[]; omitted: number }> {
    // Card bb88d00b: when passed ReportListVisibility, all three Report
    // visibility narrowings (read scope + auto_promoted source task +
    // assigned-only outpost tier) run in the query on the read executor
    // before the 50-row window and total_count.
    const params: unknown[] = [taskId, projectId];
    const inQuery = 'conjunct' in readable ? readable : null;
    const alias = inQuery ? 'r' : 'hr';
    const admitted = inQuery ? inQuery.conjunct(params) : admittedBy(readable as AuthorizationListScope<'report'>, 'hr.id', params);
    const executor = inQuery?.executor ?? this.pool;
    const result = await executor.query(
      `SELECT ${alias}.id, ${alias}.title, ${alias}.status, ${alias}.handover,
              COALESCE(${alias}.auto_promoted, FALSE) AS auto_promoted,
              ${alias}.source_task_id::text AS source_task_id,
              ${alias}.source_outpost_visibility_tier,
              COUNT(*) OVER() AS total_count
       FROM reports ${alias}
       WHERE $1::uuid = ANY(${alias}.task_ids)
         AND ${alias}.project_id = $2::uuid
         AND ${alias}.deleted_at IS NULL
         AND ${alias}.handover IS NOT NULL
         AND ${admitted}
       ORDER BY ${alias}.updated_at DESC, ${alias}.id DESC
       LIMIT 50`,
      params,
    );
    const rows = result.rows;
    return {
      reports: rows.map((row: any) => ({
        id: row.id,
        title: row.title,
        status: row.status === 'archived' ? 'archived' : 'active',
        handover: normalizeReportHandover(row.handover)!,
        auto_promoted: Boolean(row.auto_promoted),
        source_task_id: row.source_task_id ?? null,
        source_outpost_visibility_tier: row.source_outpost_visibility_tier ?? null,
      })),
      omitted: rows.length === 0 ? 0 : Math.max(0, Number(rows[0].total_count) - rows.length),
    };
  }

  /**
   * The feed's owner_principal_id column is a UUID, and so is
   * `reports.author_principal_id`. Read it straight: the untagged
   * `author_actor_id` this used to resolve is a HANDLE from one writer and a
   * UUID from the other, and no order of arbitration between two encodings
   * that can collide is correct (review `99ba9444` B1). Unknown records NULL.
   * Provenance itself stays on the report row's author_actor_id (round 1, F1).
   */
  private ownerPrincipalId(row: { author_principal_id?: string | null } | undefined): string | null {
    // Review `99ba9444` B1: there is nothing left to resolve. The feed's
    // `owner_principal_id` is a UUID and `reports.author_principal_id` is one
    // - a foreign key to `principals(id)` - so the owner IS that column.
    // Resolving the untagged `author_actor_id` instead is what delivered one
    // principal's transition metadata to whoever owned the colliding spelling,
    // and a row with no canonical author records NULL: provenance stays on the
    // emitting row, and the feed does not guess an owner.
    return row?.author_principal_id ?? null;
  }

  /**
   * Create a new report
   * Auto-generates summary from first 500 chars of content if not provided
   */
  async create(data: ReportCreateData, writer: CreationWriter): Promise<Report> {
    // Card 5854f0d6, round 2: `writer` is REQUIRED - the composing creation
    // transaction, or the acting principal - so report.created always records
    // who wrote it.
    const transaction: CreationTransaction | undefined = creationTransactionOf(writer);
    if (transaction && data.author_principal_id !== transaction.actor.principalId) throw new Error('Creation actor mismatch');
    // Auto-generate summary if not provided
    const summary = data.summary || this.generateSummary(data.content);

    // RH-P3.C1: the write and its feed event commit or vanish together — a
    // single-statement pool write with a follow-up emit could record one
    // without the other, and the feed must never lie.
    const client = transaction?.client ?? await this.pool.connect();
    let createdId: string;
    try {
      if (!transaction) await client.query('BEGIN');
      const gwCtx = currentGatewayOboContext();
      let createdByPrincipalId: string | null = data.author_principal_id || null;
      let requestSourcePrincipalId: string | null = null;
      let operationConfirmationId: string | null = null;
      if (gwCtx) {
        const digest = computeOperationDigest('report.create', {
          title: data.title,
          content: data.content,
          project_id: data.project_id || null,
        });
        const confirmed = await gatewayConfirmationService.consumeMatchingConfirmation(
          client,
          gwCtx,
          'report.create',
          digest,
        );
        requestSourcePrincipalId = gwCtx.subjectAccountId;
        if (confirmed) {
          createdByPrincipalId = gwCtx.subjectAccountId;
          operationConfirmationId = confirmed.confirmationId;
        } else {
          createdByPrincipalId = gwCtx.gatewayPrincipalId;
        }
      }
      const result = await client.query(
        `INSERT INTO reports (
           title, content, content_hash, summary, tags, project_id, task_ids,
           author, author_actor_id, author_principal_id, origin, visibility,
           handover, pinned, via_gateway_service_id,
           created_by_principal_id, request_source_principal_id, operation_confirmation_id
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb, $14, $15, $16, $17, $18)
         RETURNING id, project_id, author_principal_id`,
        [
          data.title,
          data.content,
          ReportManager.computeContentHash(data.content),
          summary,
          data.tags || [],
          data.project_id || null,
          data.task_ids || [],
          // The unverified label defaults to the AUTHENTICATED identity, not to
          // the literal 'system' the column defaults to (card 91599cd2: every
          // Report a person filed through the API read "By system"). It stays
          // a free-form label the caller may set, and stays UNVERIFIED - what
          // changed is that its default is no longer a lie.
          data.author || data.author_actor_id || 'system',
          data.author_actor_id || null,
          // The OWNER column the shared predicate reads. Without it the
          // author of a `private` Report could not read their own Report
          // (review 302a338f B3): the decision is fail-closed, so nothing
          // escalated, but the seam this card touches was answering wrongly.
          data.author_principal_id || null,
          data.origin || 'api',
          data.visibility || 'default',
          data.handover == null ? null : JSON.stringify(data.handover),
          data.pinned || false,
          gwCtx?.gatewayServiceId ?? null,
          createdByPrincipalId,
          requestSourcePrincipalId,
          operationConfirmationId,
        ]
      );
      createdId = result.rows[0].id;
      await feedEventService.emit(client, {
        name: 'report.created',
        ...creationFeedActor(writer),
        objectType: 'report',
        objectId: createdId,
        projectId: result.rows[0]?.project_id ?? null,
        ownerPrincipalId: this.ownerPrincipalId(result.rows[0]),
        payload: {},
      });
      if (gwCtx) {
        await auditService.record({
          action: 'report.create',
          actor: {
            principalId: transaction?.actor.principalId ?? data.author_principal_id ?? null,
            handle: transaction?.actor.handle ?? data.author_actor_id ?? 'unknown',
            authMethod: 'gateway_obo',
            credentialId: gwCtx.credentialId,
          },
          resourceType: 'report',
          resourceId: createdId,
          metadata: {
            origin: data.origin || 'gateway',
            viaGateway: gatewayViaSummary(gwCtx),
            createdByPrincipalId,
            operationConfirmationId,
          },
        }, client);
      }
      if (!transaction) await client.query('COMMIT');
    } catch (error) {
      if (!transaction) await client.query('ROLLBACK');
      throw error;
    } finally {
      if (!transaction) client.release();
    }

    const report = await this.getById(createdId, {}, transaction?.client ?? this.pool);
    const announce = () => { console.log('[ReportManager] Created report:', report!.id, report!.title); };
    if (transaction) transaction.afterCommit(announce); else announce();
    return report!;
  }

  /**
   * Update an existing report (partial update)
   */
  /**
   * `outer` (T2 S5, card 9ce0b0b0): the open transaction of a change-request
   * decision applying an approved report.visibility; its owner commits or
   * rolls back. Absent, this method opens and commits its own.
   */
  async update(id: string, data: ReportUpdateData, actor?: FeedActorRef, outer?: PoolClient, resolveProjectTarget?: AuthorizedProjectTarget): Promise<Report | null> {
    // Check if report exists
    const existing = await this.getById(id, {}, outer ?? this.pool);
    if (!existing) {
      return null;
    }

    // Task-owned progress evidence must pass the current claimant/lifecycle/CAS gate.
    // Generic Report WRITE (including a past author's) cannot bypass revocation or finish.
    if (existing.origin === 'task-report' && existing.source_task_id) throw new Error('TASK_REPORT_ROUTE_REQUIRED');

    // Archived reports are read-only (§4.4); unarchive first.
    if (existing.status === 'archived') {
      throw new Error('REPORT_ARCHIVED');
    }

    const fields: string[] = [];
    const params: any[] = [];
    let paramIndex = 1;

    const addField = (column: string, value: any) => {
      fields.push(`${column} = $${paramIndex++}`);
      params.push(value);
    };

    if (data.title !== undefined) addField('title', data.title);
    if (data.content !== undefined) {
      addField('content', data.content);
      addField('content_hash', ReportManager.computeContentHash(data.content));
    }
    if (data.summary !== undefined) addField('summary', data.summary);
    if (data.tags !== undefined) addField('tags', data.tags);
    if (data.project_id !== undefined) addField('project_id', data.project_id);
    if (data.task_ids !== undefined) addField('task_ids', data.task_ids);
    if (data.author !== undefined) addField('author', data.author);
    if (data.visibility !== undefined) addField('visibility', data.visibility);
    if (data.handover !== undefined) {
      addField('handover', data.handover == null ? null : JSON.stringify(data.handover));
    }
    if (data.pinned !== undefined) addField('pinned', data.pinned);

    const gwCtx = currentGatewayOboContext();
    addField('last_updated_via_gateway_service_id', gwCtx ? gwCtx.gatewayServiceId : null);

    // Always update updated_at
    addField('updated_at', new Date().toISOString());

    if (fields.length === 0) {
      return existing;
    }

    // RH-P3.C1: same-transaction feed emission, riding the status-qualified
    // atomic gate below.
    const client = outer ?? await this.pool.connect();
    let result;
    try {
      if (!outer) await client.query('BEGIN');
      if (isReportsProjectAccessEnabled('reportFiling') && resolveProjectTarget && data.project_id !== undefined) {
        const currentProjectId = existing.project_id ? String(existing.project_id) : null;
        const wantedRaw =
          data.project_id !== null && String(data.project_id).trim() !== ''
            ? String(data.project_id).trim()
            : null;
        if (wantedRaw !== currentProjectId) {
          if (currentProjectId !== null) {
            const allowedOld = await resolveProjectTarget(currentProjectId, client);
            if (!allowedOld) throw new ProjectTargetNotFoundFault();
          }
          if (wantedRaw !== null) {
            const allowedNew = await resolveProjectTarget(wantedRaw, client);
            if (!allowedNew) throw new ProjectTargetNotFoundFault();
          }
        }
      }
      let updateConfirmationId: string | null = null;
      if (gwCtx) {
        const digest = computeOperationDigest('report.update', {
          id,
          title: data.title,
          content: data.content,
          summary: data.summary,
          project_id: data.project_id,
        });
        const confirmed = await gatewayConfirmationService.consumeMatchingConfirmation(
          client,
          gwCtx,
          'report.update',
          digest,
        );
        if (confirmed) {
          updateConfirmationId = confirmed.confirmationId;
        }
      }
      const updateFields = [
        ...fields,
        `operation_confirmation_id = COALESCE($${paramIndex}, operation_confirmation_id)`,
      ];
      const updateParams = [...params, updateConfirmationId, id];
      result = await client.query(
        `UPDATE reports SET ${updateFields.join(', ')}
         WHERE id = $${paramIndex + 1} AND deleted_at IS NULL AND status = 'active'
         RETURNING project_id, author_principal_id`,
        updateParams
      );
      if ((result.rowCount ?? 0) > 0) {
        await feedEventService.emit(client, {
          name: 'report.updated',
          objectType: 'report',
          objectId: id,
          // Card 5854f0d6 (design section 4.3): the acting principal.
          ...feedActorFields(actor),
          projectId: result.rows[0]?.project_id ?? null,
          ownerPrincipalId: this.ownerPrincipalId(result.rows[0]),
          payload: {},
        });
        if (gwCtx) {
          await auditService.record({
            action: 'report.update',
            actor: {
              principalId: actor?.principalId ?? null,
              handle: actor?.handle ?? 'unknown',
              authMethod: 'gateway_obo',
              credentialId: gwCtx.credentialId,
            },
            resourceType: 'report',
            resourceId: id,
            metadata: { viaGateway: gatewayViaSummary(gwCtx), operationConfirmationId: updateConfirmationId },
          }, client);
        }
      }
      if (!outer) await client.query('COMMIT');
    } catch (error) {
      if (!outer) await client.query('ROLLBACK');
      throw error;
    } finally {
      if (!outer) client.release();
    }

    // The earlier read provides the existing API's missing/archived response,
    // but it is not the lifecycle gate: archive may commit after that read.
    // The status-qualified UPDATE is the atomic gate. Re-read only to classify
    // a zero-row result without turning an archived row into a 404.
    if (result.rowCount === 0) {
      const current = await this.getById(id, {}, outer ?? this.pool);
      if (current?.status === 'archived') {
        throw new Error('REPORT_ARCHIVED');
      }
      return current;
    }

    const updated = await this.getById(id, {}, outer ?? this.pool);
    console.log('[ReportManager] Updated report:', id);
    return updated;
  }

  /**
   * Archive: finished and filed (§4.4). Read-only while archived, excluded
   * from default lists, still readable and linkable. Reversible.
   */
  async archive(id: string, actor?: FeedActorRef): Promise<Report | null> {
    // RH-P3.C1 (round 1, F2): archival changes what every consumer sees, so
    // it announces itself like any other lifecycle write, same transaction.
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query(
        `UPDATE reports SET status = 'archived', updated_at = NOW()
         WHERE id = $1 AND deleted_at IS NULL AND status = 'active'
         RETURNING project_id, author_principal_id`,
        [id]
      );
      if ((result.rowCount ?? 0) === 0) {
        await client.query('ROLLBACK');
        return null;
      }
      await feedEventService.emit(client, {
        name: 'report.updated',
        objectType: 'report',
        objectId: id,
        ...feedActorFields(actor),
        projectId: result.rows[0]?.project_id ?? null,
        ownerPrincipalId: this.ownerPrincipalId(result.rows[0]),
        payload: { status: 'archived' },
      });
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    console.log('[ReportManager] Archived report:', id);
    return this.getById(id);
  }

  /**
   * Unarchive: return an archived report to active.
   */
  async unarchive(id: string, actor?: FeedActorRef): Promise<Report | null> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query(
        `UPDATE reports SET status = 'active', updated_at = NOW()
         WHERE id = $1 AND deleted_at IS NULL AND status = 'archived'
         RETURNING project_id, author_principal_id`,
        [id]
      );
      if ((result.rowCount ?? 0) === 0) {
        await client.query('ROLLBACK');
        return null;
      }
      await feedEventService.emit(client, {
        name: 'report.updated',
        objectType: 'report',
        objectId: id,
        ...feedActorFields(actor),
        projectId: result.rows[0]?.project_id ?? null,
        ownerPrincipalId: this.ownerPrincipalId(result.rows[0]),
        payload: { status: 'active' },
      });
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    console.log('[ReportManager] Unarchived report:', id);
    return this.getById(id);
  }

  /**
   * Owner ruling E1375: restore a soft-deleted Report for its owner (author,
   * account owner, Account behind a Connector/Agent author per E1252) or an
   * administrator, returning the exact principals who can read it afterwards.
   */
  async restore(id: string, actor?: ReportRestoreActor): Promise<ReportRestoreResult> {
    const client = await this.pool.connect();
    let oldDeletedAt: unknown = null;
    let restoredRow: Record<string, any> | null = null;
    let readers: ReportRestoreReader[] = [];
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL jit = off');
      const locked = await client.query(
        `SELECT id, project_id, author_principal_id, account_owner_principal_id,
                status, deleted_at, visibility, auto_promoted, source_task_id,
                source_outpost_visibility_tier
           FROM reports
          WHERE id = $1::uuid
          FOR UPDATE`,
        [id],
      );
      if (locked.rows.length === 0) {
        await client.query('ROLLBACK');
        return { status: 'not-found' };
      }
      const current = locked.rows[0];
      let canRestore = false;
      if (actor?.authorization) {
        const { from, resource } = authorizationRepository.sqlResource('report');
        const cond = authorizationService.reportRestoreCondition(actor.authorization, resource, 2);
        const check = await client.query(
          `SELECT 1 FROM ${from} WHERE ${resource.id} = $1::uuid AND ${cond.sql} LIMIT 1`,
          [id, ...cond.params],
        );
        canRestore = check.rows.length > 0;
      } else if (actor?.legacyDashboard === true) {
        canRestore = true;
      }

      if (!canRestore) {
        let readable = current.deleted_at === null;
        if (!readable && actor?.authorization) {
          readable = (await authorizationRepository.authorizedIds(actor.authorization, 'report', [id], 'read', client)).has(id);
        }
        await client.query('ROLLBACK');
        return { status: readable ? 'forbidden' : 'concealed' };
      }
      if (current.deleted_at === null) {
        await client.query('ROLLBACK');
        return { status: 'not-deleted' };
      }

      oldDeletedAt = current.deleted_at;
      const updated = await client.query(
        `UPDATE reports
            SET deleted_at = NULL, updated_at = NOW()
          WHERE id = $1::uuid AND deleted_at IS NOT NULL
          RETURNING id, project_id, author_principal_id, account_owner_principal_id,
                    status, visibility, auto_promoted, source_task_id, source_outpost_visibility_tier`,
        [id],
      );
      if (updated.rows.length === 0) {
        await client.query('ROLLBACK');
        return { status: 'not-deleted' };
      }
      const restored = updated.rows[0];
      restoredRow = restored;
      const callerIsRoot = Boolean(actor?.authorization?.scopes?.includes(ROOT_SCOPE)) || actor?.legacyDashboard === true;
      readers = await this.listReportReadersAfterRestore(client, restored, oldDeletedAt, callerIsRoot);

      await feedEventService.emit(client, {
        name: 'report.updated',
        objectType: 'report',
        objectId: id,
        ...feedActorFields(actor ? { principalId: actor.principalId, handle: actor.handle } : undefined),
        projectId: restored.project_id ?? null,
        ownerPrincipalId: this.ownerPrincipalId(restored),
        payload: { status: restored.status, restored: true },
      });
      await auditService.record(
        {
          action: 'report.restore',
          actor: actor
            ? {
                principalId: actor.principalId ?? null,
                handle: actor.handle,
                authMethod: actor.authMethod ?? 'unknown',
                credentialId: actor.credentialId ?? null,
              }
            : {
                principalId: null,
                handle: 'unknown',
                authMethod: 'unknown',
                credentialId: null,
              },
          resourceType: 'report',
          resourceId: id,
          metadata: {
            projectId: restored.project_id ?? null,
            status: restored.status,
            visibility: restored.visibility,
            readerIds: readers.map((r) => r.principalId),
            regainedReaderIds: readers.filter((r) => !r.retainedAccessWhileDeleted).map((r) => r.principalId),
          },
        },
        client,
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }

    const report = await this.getById(id);
    if (!report) return { status: 'not-found' };
    const regainedCount = readers.filter((r) => !r.retainedAccessWhileDeleted).length;
    console.log('[ReportManager] Restored report:', id, 'readers:', readers.length, 'regained:', regainedCount);
    return {
      status: 'restored',
      report,
      readers,
      readAccess: {
        visibility: String(restoredRow?.visibility ?? report.visibility ?? 'default'),
        projectId: restoredRow?.project_id ? String(restoredRow.project_id) : null,
        totalCount: readers.length,
        regainedCount,
      },
    };
  }

  private collectCredentialReadScopes(
    chain: Awaited<ReturnType<typeof delegationService.resolveChain>>,
    creds: Array<{ scopes: unknown; narrowed_scopes?: unknown; metadata?: unknown }>,
    accountRole: string | null,
  ): { hasReadScope: boolean; scopes: string[] } {
    const matchingScopes = new Set<string>();
    let hasReadScope = false;
    for (const cred of creds) {
      const forced = delegationService.scopesInForce(chain, cred, accountRole).scopes;
      if (scopesSatisfy(forced, 'reports:read')) {
        hasReadScope = true;
        for (const s of forced) matchingScopes.add(s);
      }
    }
    return { hasReadScope, scopes: [...matchingScopes] };
  }

  private async listReportReadersAfterRestore(
    client: PoolClient,
    restoredRow: Record<string, any>,
    oldDeletedAt: unknown,
    callerIsRoot: boolean,
  ): Promise<ReportRestoreReader[]> {
    const reportId = String(restoredRow.id);
    const principalsRes = await client.query(
      `SELECT p.id::text AS id, p.kind, p.handle, p.display_name, p.role,
              p.parent_principal_id::text AS parent_principal_id,
              p.legacy_identity,
              COALESCE((p.metadata->>'hidden_until_configured')::boolean, false) AS hidden_until_configured
         FROM principals p
        WHERE p.kind IN ('human', 'service', 'agent')
          AND p.status = 'active'
        ORDER BY p.kind ASC, p.handle ASC, p.id ASC`,
    );
    const credsRes = await client.query(
      `SELECT principal_id::text AS principal_id, scopes, narrowed_scopes, metadata
         FROM principal_credentials
        WHERE revoked_at IS NULL
          AND (expires_at IS NULL OR expires_at > clock_timestamp())
          AND (grace_until IS NULL OR grace_until > clock_timestamp())`,
    );
    const credsByPrincipal = new Map<string, Array<{ scopes: unknown; narrowed_scopes?: unknown; metadata?: unknown }>>();
    for (const row of credsRes.rows) {
      const pid = String(row.principal_id);
      const list = credsByPrincipal.get(pid) ?? [];
      list.push(row);
      credsByPrincipal.set(pid, list);
    }

    const sourceTaskId = restoredRow.auto_promoted && restoredRow.source_task_id
      ? String(restoredRow.source_task_id)
      : null;
    const assignedOnly = Boolean(
      restoredRow.auto_promoted
      && restoredRow.source_outpost_visibility_tier === 'assigned-only'
      && sourceTaskId,
    );
    const assignedPrincipals = new Set<string>();
    if (assignedOnly && sourceTaskId) {
      const assignRes = await client.query(
        `SELECT claimant_principal_id::text AS c, shepherd_principal_id::text AS s, verifier_principal_id::text AS v
           FROM task_assignments
          WHERE task_id = $1::uuid`,
        [sourceTaskId],
      );
      for (const row of assignRes.rows) {
        if (row.c) assignedPrincipals.add(String(row.c));
        if (row.s) assignedPrincipals.add(String(row.s));
        if (row.v) assignedPrincipals.add(String(row.v));
      }
    }

    const admitted: Array<{ row: Record<string, any>; actor: AuthorizationActor }> = [];
    for (const row of principalsRes.rows) {
      if (!callerIsRoot && row.hidden_until_configured === true) continue;
      const pid = String(row.id);
      const handle = String(row.handle);
      const resolvedRole = resolveActorRole({
        handle,
        principalRole: row.role ? String(row.role) : null,
        sessionRole: null,
      });

      let actor: AuthorizationActor | null = null;
      let effectiveScopes: string[] = [];
      if (!row.parent_principal_id && !row.legacy_identity) {
        if (row.kind === 'human') {
          effectiveScopes = scopesForRole(resolvedRole);
        } else {
          const creds = credsByPrincipal.get(pid) ?? [];
          if (creds.length === 0) continue;
          const chain = await delegationService.resolveChain(pid, client);
          if (!chain.alive) continue;
          const collected = this.collectCredentialReadScopes(chain, creds, resolvedRole);
          if (!collected.hasReadScope) continue;
          effectiveScopes = collected.scopes;
        }
        if (!scopesSatisfy(effectiveScopes, 'reports:read')) continue;
        actor = {
          principalId: pid,
          handle,
          role: resolvedRole,
          scopes: effectiveScopes,
          authenticated: true,
          delegation: null,
        };
      } else if (row.parent_principal_id) {
        const creds = credsByPrincipal.get(pid) ?? [];
        if (creds.length === 0) continue;
        const chain = await delegationService.resolveChain(pid, client);
        if (!chain.alive || !(await boundAgentContextIsLive(chain.links[0], client))) continue;
        const accountRole = chain.links[chain.links.length - 1]?.role ?? null;
        const collected = this.collectCredentialReadScopes(chain, creds, accountRole);
        if (!collected.hasReadScope) continue;
        effectiveScopes = collected.scopes;
        actor = {
          principalId: pid,
          handle,
          role: resolvedRole,
          scopes: [],
          authenticated: true,
          delegation: {
            links: chain.links.map((link) => ({
              principalId: link.principalId,
              kind: link.kind,
              role: link.role,
              parentPrincipalId: link.parentPrincipalId,
              boundTaskId: link.boundTaskId,
              boundTaskRole: link.boundTaskRole,
              legacyIdentity: link.legacyIdentity,
              ownExpression: link.ownExpression,
            })),
          },
        };
      } else {
        // Legacy rootless identity
        effectiveScopes = scopesForRole(resolvedRole);
        if (!scopesSatisfy(effectiveScopes, 'reports:read')) {
          const creds = credsByPrincipal.get(pid) ?? [];
          if (creds.length === 0) continue;
          const chain = await delegationService.resolveChain(pid, client);
          if (!chain.alive) continue;
          const collected = this.collectCredentialReadScopes(chain, creds, resolvedRole);
          if (!collected.hasReadScope) continue;
          effectiveScopes = collected.scopes;
        }
        if (!scopesSatisfy(effectiveScopes, 'reports:read')) continue;
        actor = {
          principalId: pid,
          handle,
          role: resolvedRole,
          scopes: effectiveScopes,
          authenticated: true,
          delegation: null,
        };
      }

      if (!(await authorizationRepository.authorizedIds(actor, 'report', [reportId], 'read', client)).has(reportId)) {
        continue;
      }
      if (sourceTaskId) {
        if (!(await authorizationRepository.authorizedIds(actor, 'task', [sourceTaskId], 'read', client)).has(sourceTaskId)) {
          continue;
        }
        if (assignedOnly && !scopesSatisfy(effectiveScopes, ROOT_SCOPE) && !assignedPrincipals.has(pid)) {
          continue;
        }
      }
      admitted.push({ row, actor });
    }

    const retainedSet = new Set<string>();
    if (admitted.length > 0 && oldDeletedAt !== null) {
      await client.query('SAVEPOINT pre_restore_read_check');
      try {
        await client.query('UPDATE reports SET deleted_at = $2 WHERE id = $1::uuid', [reportId, oldDeletedAt]);
        for (const item of admitted) {
          if ((await authorizationRepository.authorizedIds(item.actor, 'report', [reportId], 'read', client)).has(reportId)) {
            retainedSet.add(String(item.row.id));
          }
        }
      } finally {
        await client.query('ROLLBACK TO SAVEPOINT pre_restore_read_check');
        await client.query('RELEASE SAVEPOINT pre_restore_read_check');
      }
    }

    return admitted.map(({ row }) => ({
      principalId: String(row.id),
      kind: String(row.kind),
      handle: String(row.handle),
      displayName: row.display_name ? String(row.display_name) : null,
      role: row.role ? String(row.role) : null,
      retainedAccessWhileDeleted: retainedSet.has(String(row.id)),
    }));
  }

  /**
   * Soft delete: tombstone the report (deleted_at = NOW()). Already-deleted
   * rows are not re-stamped — they behave as missing (false).
   */
  async softDeleteWithin(client: PoolClient, id: string, actor?: AuditActor, ledger?: Record<string, unknown>): Promise<boolean> {
    const result = await client.query(
      'UPDATE reports SET deleted_at = NOW() WHERE id = $1 AND deleted_at IS NULL RETURNING project_id, author_principal_id',
      [id]
    );
    if (result.rowCount === 0) {
      return false;
    }
    await feedEventService.emit(client, {
      name: 'report.deleted',
      objectType: 'report',
      objectId: id,
      projectId: result.rows[0]?.project_id ?? null,
      ownerPrincipalId: this.ownerPrincipalId(result.rows[0]),
      payload: {},
    });
    await auditService.record(
      {
        action: 'report.soft_delete',
        actor: actor ?? {
          principalId: null,
          handle: 'unknown',
          authMethod: 'unknown',
          credentialId: null,
        },
        resourceType: 'report',
        resourceId: id,
        metadata: {
          projectId: result.rows[0]?.project_id ?? null,
          ...(ledger ?? {}),
        },
      },
      client,
    );
    return true;
  }

  /**
   * `guard` (card f3322b25, E767 Q8): runs first inside the delete's own
   * transaction, so a Report that is live evidence on a Task cannot be deleted
   * by a caller without unlink standing there; it throws to refuse.
   */
  async softDelete(id: string, actor?: AuditActor, guard?: (client: PoolClient) => Promise<void>): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      if (guard) await guard(client);
      const ok = await this.softDeleteWithin(client, id, actor);
      if (!ok) {
        await client.query('ROLLBACK');
        return false;
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }

    console.log('[ReportManager] Soft-deleted report:', id);
    return true;
  }

  async hardDeleteWithin(client: PoolClient, id: string, actor?: TaskActor, ledger?: Record<string, unknown>): Promise<boolean> {
    const locked = await client.query('SELECT id, account_owner_principal_id FROM reports WHERE id=$1 FOR UPDATE', [id]);
    if (!locked.rows.length) return false;
    if (actor) {
      const accountId = await resourceAccountControl(client, 'report', id, actor);
      if (!accountId && actor.handle !== 'dashboard_user' && !ledger) {
        throw new ForbiddenFault('Hard delete requires account owner or authorized Main control', 'HARD_DELETE_FORBIDDEN');
      }
      await auditService.record({ action: 'report.hard_delete',
        actor: { principalId: actor.principalId, handle: actor.handle,
          authMethod: actor.authMethod ?? 'unknown', credentialId: actor.credentialId ?? null },
        resourceType: 'report', resourceId: id,
        metadata: {
          accountPrincipalId: accountId ?? (locked.rows[0].account_owner_principal_id ? String(locked.rows[0].account_owner_principal_id) : null),
          basis: accountId ? 'account-owner-control' : (ledger ? 'change-approval' : 'legacy-dashboard'),
          ...(ledger ?? {}),
        },
      }, client);
    }
    const result = await client.query(
      'DELETE FROM reports WHERE id = $1 RETURNING project_id, author_principal_id, deleted_at',
      [id]
    );
    if (result.rowCount === 0) {
      return false;
    }
    if (result.rows[0].deleted_at === null) {
      await feedEventService.emit(client, {
        name: 'report.deleted',
        objectType: 'report',
        objectId: id,
        projectId: result.rows[0]?.project_id ?? null,
        ownerPrincipalId: this.ownerPrincipalId(result.rows[0]),
        payload: {},
      });
    }
    return true;
  }

  /**
   * Hard delete: destroy the row. Route layer restricts this to the
   * dashboard_user identity (?hard=true escape hatch). Works on tombstoned
   * rows too, so soft-deleted reports can still be purged.
   */
  async hardDelete(id: string, actor?: TaskActor, guard?: (client: PoolClient) => Promise<void>): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      if (guard) await guard(client);
      const ok = await this.hardDeleteWithin(client, id, actor);
      if (!ok) {
        await client.query('ROLLBACK');
        return false;
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }

    console.log('[ReportManager] Hard-deleted report:', id);
    return true;
  }

  /** @deprecated Destructive path kept for compatibility; prefer softDelete/hardDelete. */
  async delete(id: string): Promise<boolean> {
    return this.hardDelete(id);
  }

  /**
   * RH-P3.C5 — the Brief compiler's batched Report projection: exactly the
   * fields the compiled reference section renders, one query for the whole
   * id set. Tombstoned rows are excluded; archived Reports stay included —
   * archival means finished-and-filed, still readable and linkable (§4.4),
   * and a Task's handover Report is very often archived.
   */
  async getBriefProjections(ids: string[]): Promise<Array<{
    id: string;
    title: string;
    status: 'active' | 'archived';
    summary: string | null;
    content: string;
    content_hash: string | null;
    handover: ReportHandover | null;
  }>> {
    if (ids.length === 0) return [];
    const result = await this.pool.query(
      `SELECT id, title, status, summary, content, content_hash, handover
         FROM reports
        WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL
        ORDER BY created_at DESC, id`,
      [ids]
    );
    return result.rows.map((row: any) => ({
      id: String(row.id),
      title: String(row.title ?? ''),
      status: row.status === 'archived' ? 'archived' : 'active',
      summary: row.summary ?? null,
      content: String(row.content ?? ''),
      content_hash: row.content_hash ?? null,
      handover: normalizeReportHandover(row.handover),
    }));
  }

  /**
   * Card 50b5e9c4 slice 3 — the bounded Report context's metadata read.
   *
   * Everything the context needs to order, narrow, page and summarise a
   * Task's Reports, and nothing it would have to throw away: no `content`.
   * The context authorizes the id set first and reads metadata only for the
   * ids the caller may read, so a body is never fetched just to be dropped.
   *
   * `created_key` is the ordering key at full microsecond precision, rendered
   * as fixed-width UTC text so it compares correctly as a string. A cursor
   * built from a millisecond `Date` would skip rows created inside the same
   * millisecond; this one cannot.
   */
  async getContextRows(ids: string[]): Promise<ReportContextRow[]> {
    if (ids.length === 0) return [];
    const result = await this.pool.query(
      `SELECT id::text AS id, title, status, summary, COALESCE(pinned, FALSE) AS pinned, origin,
              COALESCE(auto_promoted, FALSE) AS auto_promoted, source_task_id::text AS source_task_id,
              source_outpost_visibility_tier, author_principal_id::text AS author_principal_id,
              (handover IS NOT NULL) AS has_handover, content_hash,
              to_char(COALESCE(created_at, 'epoch'::timestamptz) AT TIME ZONE 'UTC',
                      'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_key,
              created_at, updated_at
         FROM reports
        WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL`,
      [ids],
    );
    const iso = (value: unknown): string | null => {
      if (value instanceof Date) return value.toISOString();
      return typeof value === 'string' && value ? value : null;
    };
    return result.rows.map((row: any) => ({
      id: String(row.id),
      title: String(row.title ?? ''),
      status: row.status === 'archived' ? 'archived' : 'active',
      summary: row.summary ?? null,
      pinned: row.pinned === true,
      origin: String(row.origin ?? 'api'),
      auto_promoted: row.auto_promoted === true,
      source_task_id: row.source_task_id || null,
      source_outpost_visibility_tier: row.source_outpost_visibility_tier || null,
      author_principal_id: row.author_principal_id || null,
      has_handover: row.has_handover === true,
      content_hash: typeof row.content_hash === 'string' && row.content_hash ? row.content_hash : null,
      created_key: String(row.created_key),
      created_at: iso(row.created_at),
      updated_at: iso(row.updated_at),
    }));
  }

  /**
   * The id and provenance of every live Report — the smallest shape the
   * visibility rule reads. Excludes tombstones.
   *
   * This REPLACES `getCount()`, which returned `SELECT COUNT(*) FROM reports`
   * and was served straight to every caller as the dashboard's `reportCount`
   * (card 72258a60). A total is a disclosure, and there is no narrowing that
   * can be applied to a number after it has been counted. The count now comes
   * from `ReportVisibility.countVisibleReports`, which runs the same three
   * narrowings `GET /reports` runs over these rows — so no surface can report
   * a Report that another surface withholds.
   */
  async listVisibilityRows(): Promise<Array<{
    id: string;
    auto_promoted: boolean;
    source_task_id: string | null;
    source_outpost_visibility_tier: string | null;
  }>> {
    const result = await this.pool.query(
      // `status = 'active'` matches the DEFAULT `GET /reports` listing, which
      // excludes archived rows (review 302a338f: the count and the list could
      // disagree about an archived Report). The count and the list answer the
      // same question about the same population, or one of them is wrong.
      `SELECT id, auto_promoted, source_task_id, source_outpost_visibility_tier
         FROM reports
        WHERE deleted_at IS NULL
          AND status = 'active'
          AND (project_id IS NULL OR NOT EXISTS (SELECT 1 FROM projects archived_proj WHERE archived_proj.id = reports.project_id AND archived_proj.status = 'archived'))`,
    );
    return result.rows.map((row: any) => ({
      id: String(row.id),
      auto_promoted: row.auto_promoted === true,
      source_task_id: row.source_task_id || null,
      source_outpost_visibility_tier: row.source_outpost_visibility_tier || null,
    }));
  }

  /**
   * Generate a summary from content (first 500 chars, trimmed to last word boundary)
   */
  private generateSummary(content: string): string {
    const max = REPORT_TEXT_LIMITS.summary;
    if (content.length <= max) {
      return content.replace(/\n/g, ' ').trim();
    }

    // Strip markdown formatting for cleaner summary
    let plain = content
      .replace(/^#{1,6}\s+/gm, '')     // headers
      .replace(/\*\*(.+?)\*\*/g, '$1') // bold
      .replace(/\*(.+?)\*/g, '$1')     // italic
      .replace(/`(.+?)`/g, '$1')       // inline code
      .replace(/\n/g, ' ')             // newlines
      .trim();

    if (plain.length <= max) {
      return plain;
    }

    // Trim to the last word boundary, reserving room for the ellipsis so the
    // result still fits the column: without the reservation this returned up
    // to max + 3 characters and the insert failed as a bare 500.
    const ellipsis = '...';
    const budget = max - ellipsis.length;
    const trimmed = plain.substring(0, budget);
    const lastSpace = trimmed.lastIndexOf(' ');
    return (lastSpace > 400 ? trimmed.substring(0, lastSpace) : trimmed) + ellipsis;
  }
}

// Singleton instance
export const reportManager = new ReportManager();
