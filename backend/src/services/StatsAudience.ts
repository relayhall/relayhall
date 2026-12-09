/**
 * StatsAudience — who may read whose AGGREGATE numbers (Stats & Analytics v2,
 * card 529a9c61, owner request E1415; design v0.2 sections 2.1-2.3 and 7.1,
 * slices S1 and S2).
 *
 * ── TWO TIERS, decided by the server from the authentication ──
 *
 *   estate  root; an administrator LOGIN SESSION (`administratorSessionOf`:
 *           admin, operator or orchestrator); an ADMINISTRATOR BEARER
 *           (`administratorBearerOf`, owner ruling E612: the administrator
 *           Account's own credential, its Main Connector, or any Connector
 *           of that Account holding services:admin; never an Agent).
 *   own     everyone else: the Account at the head of the caller's own
 *           chain, exactly as `telemetryReadScopeFor` decides it.
 *
 * Neither predicate is restated here: both are called. A third tier (Group
 * owners, design section 2.4) is fenced behind the owner's answer to Q2 and is
 * NOT built: no member of the union below names it.
 *
 * ── WHY A SEPARATE TYPE (Verifier condition C2) ──
 *
 * Owner ruling 623632b0 narrows administrators for SESSION-family telemetry
 * reads: session lists, session detail, session counts, presence and the
 * `coverage[]` block inside `/telemetry/stats`. Only AGGREGATES (totals,
 * mixes, cost, series) widen to the estate. `TelemetryReadScope` is therefore
 * left exactly as it is, and the estate exists only in `StatsReadScope`:
 *
 *   - the two types are not assignable to each other in either direction
 *     (the brand below is required here and absent there; `estate` exists
 *     only here);
 *   - the brand symbol is not exported, so a value can be built only by the
 *     constructors in this module, and the only one that yields `estate` for
 *     a non-root caller is `statsAudienceFor`;
 *   - `renderStatsScopeSql` is a separate renderer; the session and presence
 *     projections never import it.
 *
 * `statsAudienceCompileProof.test.ts` holds `@ts-expect-error` lines that turn
 * `tsc --noEmit` red the moment either direction starts to compile.
 *
 * ── NO EXISTENCE LEAK (design 2.3) ──
 *
 * A subject id (`account=`, `group=`) outside the caller's readable set and an
 * id that does not exist answer the same 404 `STATS_SUBJECT_NOT_FOUND`, same
 * body. For an own-tier caller the readable set is exactly its own Account, so
 * the decision is made from the resolved audience without reading the store;
 * for the estate every active, parentless, non-legacy Account and every Group
 * is readable, so an id is refused only when it does not exist.
 */
import { createHash } from 'crypto';
import type { AuthRequest } from '../middleware/auth';
import {
  administratorBearerOf, administratorSessionOf, isBearerCredentialKind, isLoginSessionKind, KNOWLEDGE_STATISTICS_ACT,
} from '../utils/administratorSession';
import { resolveActorRole } from '../utils/taskAutomationRole';
import { isValidTaskId } from '../utils/taskIds';
import { PRODUCT_RE } from '../utils/telemetryEnvelopeValidator';
import {
  telemetryReadScopeFor, type TelemetryReadScope, type TelemetryScopeSql,
} from './TelemetryReadScope';

declare const statsScopeBrand: unique symbol;

/** How an estate scope was reached; logged, never widened by. */
export type StatsEstateVia = 'root' | 'administrator-session' | 'administrator-bearer';

/**
 * The narrowing of an AGGREGATE read. Two members, both branded: the estate,
 * and one Account. Session, presence and coverage projections do not accept it.
 */
export type StatsReadScope =
  | { readonly kind: 'estate'; readonly via: StatsEstateVia; readonly [statsScopeBrand]: true }
  | { readonly kind: 'account'; readonly accountId: string; readonly [statsScopeBrand]: true };

function estateScope(via: StatsEstateVia): StatsReadScope {
  return { kind: 'estate', via } as StatsReadScope;
}

function accountScope(accountId: string): StatsReadScope {
  return { kind: 'account', accountId } as StatsReadScope;
}

/**
 * The aggregate scope a caller's OWN telemetry scope already implies: root is
 * the estate (via root), an Account is that Account. It can never produce the
 * estate for a non-root caller, so it widens nothing; it exists for callers
 * that hold a `TelemetryReadScope` and no request (the projection suites).
 */
export function statsScopeFromOwn(own: TelemetryReadScope): StatsReadScope {
  return own.kind === 'root' ? estateScope('root') : accountScope(own.accountId);
}

/** Both scopes a stats route needs: the aggregate one and the caller's own (623632b0) one. */
export interface StatsScopes {
  readonly statsScope: StatsReadScope;
  readonly ownScope: TelemetryReadScope;
}

/**
 * Decide the audience, or refuse (null: the route answers 403 exactly as the
 * telemetry reads do today for a caller with no resolvable Account).
 */
export async function statsAudienceFor(req: AuthRequest): Promise<StatsScopes | null> {
  // Required lazily: the authorization middleware pulls in the store, and this
  // module is also imported (for statsScopeFromOwn and the renderers) by suites
  // that point the store at their own database only after their imports load.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const actor = req.authorizationActor ?? require('../middleware/sharedAuthorization').actorFromRequest(req);
  const ownScope = telemetryReadScopeFor(actor);
  if (!ownScope) return null;
  if (ownScope.kind === 'root') return { statsScope: estateScope('root'), ownScope };
  if (isLoginSessionKind(req.authMethod)) {
    const administrator = administratorSessionOf({
      authMethod: req.authMethod, handle: req.userId, principalRole: req.principal?.role ?? null, sessionRole: req.sessionRole ?? null,
    }, resolveActorRole, KNOWLEDGE_STATISTICS_ACT);
    if (administrator.ok) return { statsScope: estateScope('administrator-session'), ownScope };
  } else if (isBearerCredentialKind(req.authMethod)) {
    if ((await administratorBearerOf(req)).ok) return { statsScope: estateScope('administrator-bearer'), ownScope };
  }
  return { statsScope: accountScope(ownScope.accountId), ownScope };
}

/** The response's `audience` field. */
export function statsAudienceLabel(scope: StatsReadScope): 'estate' | 'own' {
  return scope.kind === 'estate' ? 'estate' : 'own';
}

/**
 * The audience part of every in-process cache key (design 7.1): one shared
 * estate entry (every estate reader is entitled to the same answer), else the
 * Account. Nothing in it is taken from the request.
 */
export function statsAudienceKey(scope: StatsReadScope): string {
  return scope.kind === 'estate' ? 'estate' : `account:${scope.accountId}`;
}

/** The aggregate narrowing against ONE account column: estate TRUE, Account `col = $n`. */
export function renderStatsScopeSql(scope: StatsReadScope, column: string, paramOffset: number): TelemetryScopeSql {
  if (scope.kind === 'estate') return { sql: 'TRUE', params: [] };
  return { sql: `${column} = $${paramOffset}`, params: [scope.accountId] };
}

// ─────────────────────────────── filters (S2) ───────────────────────────────

export const STATS_MAX_ACCOUNT_FILTERS = 20;
export const STATS_MAX_GROUP_FILTERS = 8;
export const STATS_SUBJECT_NOT_FOUND = 'STATS_SUBJECT_NOT_FOUND';
export const INVALID_STATS_PARAMETER = 'INVALID_STATS_PARAMETER';
export const STATS_ESTATE_REQUIRED = 'STATS_ESTATE_REQUIRED';

/** A model name filter: printable, no control characters, bounded. Always bound as a parameter. */
const MODEL_FILTER_RE = /^[^\u0000-\u001f\u007f]{1,200}$/;

/** The filters as the request stated them, shape-checked. */
export interface StatsFilterRequest {
  readonly accountIds: readonly string[];
  readonly groupIds: readonly string[];
  readonly connectorId: string | null;
  readonly model: string | null;
  readonly harness: string | null;
}

/**
 * The filters after the subject check: `accountIds` null means "every Account
 * the audience reads"; otherwise the union of the named Accounts and the
 * CURRENT members of the named Groups (possibly empty: a Group with no member).
 */
export interface StatsFilters {
  readonly accountIds: readonly string[] | null;
  readonly groupIds: readonly string[];
  readonly connectorId: string | null;
  readonly model: string | null;
  readonly harness: string | null;
}

export const NO_STATS_FILTERS: StatsFilters = Object.freeze({
  accountIds: null, groupIds: [], connectorId: null, model: null, harness: null,
});

export type StatsRefusal = { ok: false; status: number; code: string; error: string };

export function statsRefusal(status: number, code: string, error: string): StatsRefusal {
  return { ok: false, status, code, error };
}

/** ONE fixed body, so a concealed id and a missing one cannot differ. */
export const SUBJECT_NOT_FOUND: StatsRefusal = statsRefusal(404, STATS_SUBJECT_NOT_FOUND, 'No such Account or Group');

function listParam(raw: unknown): string[] | null {
  if (raw === undefined || raw === null || raw === '') return [];
  const parts = Array.isArray(raw) ? raw : [raw];
  const out: string[] = [];
  for (const part of parts) {
    if (typeof part !== 'string') return null;
    for (const item of part.split(',')) {
      const trimmed = item.trim().toLowerCase();
      if (trimmed) out.push(trimmed);
    }
  }
  return [...new Set(out)].sort();
}

function singleParam(raw: unknown): string | null | undefined {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string') return undefined;
  return raw;
}

/** Parse and shape-check the filter parameters. A malformed value is 400 on every tier. */
export function parseStatsFilters(query: Record<string, unknown>): { ok: true; value: StatsFilterRequest } | StatsRefusal {
  const bad = (what: string) => statsRefusal(400, INVALID_STATS_PARAMETER, `Invalid stats parameter: ${what}`);
  const accountIds = listParam(query.account);
  if (accountIds === null || accountIds.some((id) => !isValidTaskId(id))) return bad('account must be one or more UUIDs');
  if (accountIds.length > STATS_MAX_ACCOUNT_FILTERS) return bad(`at most ${STATS_MAX_ACCOUNT_FILTERS} accounts`);
  const groupIds = listParam(query.group);
  if (groupIds === null || groupIds.some((id) => !isValidTaskId(id))) return bad('group must be one or more UUIDs');
  if (groupIds.length > STATS_MAX_GROUP_FILTERS) return bad(`at most ${STATS_MAX_GROUP_FILTERS} groups`);
  const connector = singleParam(query.connector);
  if (connector === undefined || (connector !== null && !isValidTaskId(connector))) return bad('connector must be a UUID');
  const model = singleParam(query.model);
  if (model === undefined || (model !== null && !MODEL_FILTER_RE.test(model))) return bad('model must be 1-200 printable characters');
  const harness = singleParam(query.harness);
  if (harness === undefined || (harness !== null && !PRODUCT_RE.test(harness))) return bad('harness must match the product grammar');
  return {
    ok: true,
    value: {
      accountIds, groupIds,
      connectorId: connector === null ? null : connector.toLowerCase(),
      model, harness,
    },
  };
}

/** The store reads the subject check and the subjects list need; injectable for unit tests. */
export interface StatsSubjectStore {
  query(sql: string, params: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
}

/** The estate's readable Accounts: active, parentless, not legacy, a person or a service Account. */
export function readableAccountPredicate(alias: string): string {
  return `${alias}.parent_principal_id IS NULL AND ${alias}.kind IN ('human', 'service') `
    + `AND ${alias}.status = 'active' AND COALESCE(${alias}.legacy_identity, FALSE) = FALSE`;
}

/**
 * Check the named subjects against the caller's readable set and resolve the
 * Group members. Own tier: only its own Account may be named (and naming it is
 * the same as naming nothing); any Group or any other Account is 404, decided
 * without reading the store. Estate: an id is 404 only when it does not exist.
 */
export async function resolveStatsFilters(
  scope: StatsReadScope, request: StatsFilterRequest, store: StatsSubjectStore,
): Promise<{ ok: true; value: StatsFilters } | StatsRefusal> {
  if (scope.kind === 'account') {
    if (request.groupIds.length > 0) return SUBJECT_NOT_FOUND;
    if (request.accountIds.some((id) => id !== scope.accountId.toLowerCase())) return SUBJECT_NOT_FOUND;
    return {
      ok: true,
      value: { accountIds: null, groupIds: [], connectorId: request.connectorId, model: request.model, harness: request.harness },
    };
  }
  let accountIds: string[] | null = null;
  if (request.accountIds.length > 0 || request.groupIds.length > 0) {
    const found = new Set<string>();
    if (request.accountIds.length > 0) {
      const rows = await store.query(
        `SELECT p.id::text AS id FROM principals p WHERE p.id = ANY($1::uuid[]) AND ${readableAccountPredicate('p')}`,
        [request.accountIds],
      );
      for (const row of rows.rows) found.add(String(row.id).toLowerCase());
      if (found.size !== request.accountIds.length) return SUBJECT_NOT_FOUND;
    }
    if (request.groupIds.length > 0) {
      const groups = await store.query('SELECT g.id::text AS id FROM groups g WHERE g.id = ANY($1::uuid[])', [request.groupIds]);
      if (groups.rows.length !== request.groupIds.length) return SUBJECT_NOT_FOUND;
      const members = await store.query(
        'SELECT DISTINCT m.account_principal_id::text AS id FROM group_members m WHERE m.group_id = ANY($1::uuid[])',
        [request.groupIds],
      );
      for (const row of members.rows) found.add(String(row.id).toLowerCase());
    }
    accountIds = [...found].sort();
  }
  return {
    ok: true,
    value: { accountIds, groupIds: request.groupIds, connectorId: request.connectorId, model: request.model, harness: request.harness },
  };
}

/**
 * The canonical digest of the resolved filters for the in-process cache key
 * (design 7.1): sorted, de-duplicated, lower-case; absent and empty equal.
 * The RESOLVED Account set is digested, so a membership change is a new key.
 */
export function statsFilterDigest(filters: StatsFilters): string {
  const canonical = JSON.stringify({
    a: filters.accountIds === null ? null : [...filters.accountIds].map((id) => id.toLowerCase()).sort(),
    g: [...filters.groupIds].map((id) => id.toLowerCase()).sort(),
    c: filters.connectorId?.toLowerCase() ?? null,
    m: filters.model ?? null,
    h: filters.harness ?? null,
  });
  return createHash('sha256').update(canonical).digest('hex');
}

/** Whether a model filter is set (session-days cannot be split by model). */
export function hasModelFilter(filters: StatsFilters): boolean {
  return filters.model !== null;
}

/**
 * The columns one aggregate read narrows over. `model` renders the model
 * predicate for a bound parameter, or is null for a table that records no
 * model (session-days): a set model filter then excludes every row of it,
 * because such a table cannot say which model its rows used.
 */
export interface StatsSliceColumns {
  readonly account: string;
  readonly connector: string;
  readonly harness: string;
  readonly model: ((param: string) => string) | null;
}

/** The columns of an alias whose table carries `account_id`, `connector_id`, `source_product`, `model_resolved`. */
export function rollupColumns(alias: string, model: 'resolved' | 'models' | 'none' = 'resolved'): StatsSliceColumns {
  const prefix = alias ? `${alias}.` : '';
  return {
    account: `${prefix}account_id`,
    connector: `${prefix}connector_id`,
    harness: `${prefix}source_product`,
    model: model === 'resolved' ? (p) => `${prefix}model_resolved = ${p}`
      : model === 'models' ? (p) => `${p} = ANY(${prefix}models)`
        : null,
  };
}

/** The columns of `session_events e`. */
export const ENVELOPE_COLUMNS: StatsSliceColumns = {
  account: 'e.account_id',
  connector: 'e.connector_id',
  harness: 'e.source_product',
  model: (p) => `e.payload->'model'->>'resolved' = ${p}`,
};

/**
 * The scope AND the filters, rendered as one conjunct over a table's columns.
 *
 * The PARAMETER LIST depends only on (scope, filters), never on the columns,
 * so several aliases rendered at the same offset share one parameter list,
 * as `renderTelemetryScopeSql` does today; every parameter is referenced in
 * every rendering (a table without a model column references it as
 * `$n::text IS NULL`, false whenever the filter is set).
 */
export function renderStatsSliceSql(
  scope: StatsReadScope, filters: StatsFilters, columns: StatsSliceColumns, paramOffset: number,
): TelemetryScopeSql {
  const parts: string[] = [];
  const params: unknown[] = [];
  const next = (value: unknown): string => { params.push(value); return `$${paramOffset + params.length - 1}`; };
  const base = renderStatsScopeSql(scope, columns.account, paramOffset);
  // The own-tier Account conjunct is rendered EXACTLY as renderTelemetryScopeSql
  // renders it (`col = $n`), so an unfiltered own read is the same SQL as before.
  if (base.params.length > 0) parts.push(`${columns.account} = ${next(base.params[0])}`);
  if (filters.accountIds !== null) parts.push(`${columns.account} = ANY(${next([...filters.accountIds])}::uuid[])`);
  if (filters.connectorId !== null) parts.push(`${columns.connector} = ${next(filters.connectorId)}::uuid`);
  if (filters.harness !== null) parts.push(`${columns.harness} = ${next(filters.harness)}::text`);
  if (filters.model !== null) {
    const param = `${next(filters.model)}::text`;
    parts.push(columns.model ? columns.model(param) : `${param} IS NULL`);
  }
  if (parts.length === 0) return { sql: 'TRUE', params };
  return { sql: parts.length === 1 ? parts[0] : `(${parts.join(' AND ')})`, params };
}

// ─────────────────────────────── subjects (S1) ──────────────────────────────

export const STATS_SUBJECTS_MAX_ACCOUNTS = 2000;

export interface StatsSubjectAccount {
  id: string;
  handle: string | null;
  displayName: string | null;
  kind: string;
  homeGroupId: string | null;
}

export interface StatsSubjectGroup {
  id: string;
  name: string;
  memberCount: number;
}

export interface StatsSubjects {
  audience: 'estate' | 'own';
  accounts: StatsSubjectAccount[];
  groups: StatsSubjectGroup[];
  truncated: boolean;
}

/**
 * Exactly the readable set (design 2.3): the estate lists every active,
 * parentless, non-legacy Account and every Group; the own tier lists its own
 * Account and no Group (its home group is not disclosed here either).
 */
export async function listStatsSubjects(scope: StatsReadScope, store: StatsSubjectStore): Promise<StatsSubjects> {
  if (scope.kind === 'account') {
    const self = await store.query(
      'SELECT p.id::text AS id, p.handle, p.display_name, p.kind FROM principals p WHERE p.id = $1::uuid',
      [scope.accountId],
    );
    return {
      audience: 'own',
      accounts: self.rows.map((row) => ({
        id: String(row.id), handle: text(row.handle), displayName: text(row.display_name), kind: String(row.kind), homeGroupId: null,
      })),
      groups: [],
      truncated: false,
    };
  }
  const accounts = await store.query(
    `SELECT p.id::text AS id, p.handle, p.display_name, p.kind, hg.group_id::text AS home_group_id
       FROM principals p
       LEFT JOIN account_home_groups hg ON hg.account_principal_id = p.id
      WHERE ${readableAccountPredicate('p')}
      ORDER BY lower(COALESCE(p.display_name, p.handle, '')), p.id
      LIMIT $1`,
    [STATS_SUBJECTS_MAX_ACCOUNTS + 1],
  );
  const groups = await store.query(
    `SELECT g.id::text AS id, g.name, COUNT(m.account_principal_id)::int AS member_count
       FROM groups g
       LEFT JOIN group_members m ON m.group_id = g.id
      GROUP BY g.id, g.name
      ORDER BY lower(g.name), g.id`,
    [],
  );
  const truncated = accounts.rows.length > STATS_SUBJECTS_MAX_ACCOUNTS;
  return {
    audience: 'estate',
    accounts: accounts.rows.slice(0, STATS_SUBJECTS_MAX_ACCOUNTS).map((row) => ({
      id: String(row.id), handle: text(row.handle), displayName: text(row.display_name), kind: String(row.kind),
      homeGroupId: text(row.home_group_id),
    })),
    groups: groups.rows.map((row) => ({ id: String(row.id), name: String(row.name), memberCount: Number(row.member_count) || 0 })),
    truncated,
  };
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}
