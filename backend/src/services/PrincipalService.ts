// PrincipalService.ts — identity anchor resolution, spawn principals, and
// rh_ credential validation/issuance (epic 60558599, spec b48bb799 §2/§3; prefix per A13.1).
//
// Pre-migration tolerance is a hard contract here: this code deploys BEFORE
// migrations 062/063 apply in production, so every lookup degrades to legacy
// behaviour on undefined_table/undefined_column instead of crashing or 500ing.
import crypto from 'crypto';
import { pool } from '../db/connection';
import { presenceWriter } from '../db/boundedPresenceWrites';
import type { PoolClient } from 'pg';
import { auditService, type AuditActor } from './AuditService';
import { encryptCredentialSecret } from '../utils/credentialCrypto';
import { evaluateCredentialAcceptance, isUsableBearerKeyMaterial } from '../utils/credentialAcceptance';
import { auditChainFor } from '../utils/auditChain';
import { invalidateApprovalsForCredentials, lapseApprovalsForDisabledGrantee } from '../utils/approvalInvalidation';
type DelegationMod = typeof import('./DelegationService');
function getDelegationMod(): DelegationMod { return require('./DelegationService') as DelegationMod; }
import { delegableScopes, scopesForRole } from '../utils/identityScopes';
import { carriedPromotionRecord, mainKeySeedNarrowing, mainRoleBase, SEEDED_STAMP_KEY } from '../utils/mainKeySeed';
import { cancelOpenPairingReservationsForPrincipal } from '../utils/connectorPairingCancellation';

/** A status change the account-status seam refuses (both doors). */
export class AccountStatusError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string) {
    super(message);
    this.name = 'AccountStatusError';
  }
}

/**
 * The two principals no status change may disable (the rules `PATCH
 * /principals/:id` states in its own words): the request-less internal actor
 * and the dashboard login identity. Null when the change is admissible.
 */
export function accountStatusRefusal(handle: string, status: 'active' | 'disabled'): { code: string; message: string } | null {
  if (status !== 'disabled') return null;
  if (handle === 'system') {
    return { code: 'SYSTEM_PRINCIPAL_NOT_DISABLED', message: 'The system principal cannot be disabled — internal writes depend on it' };
  }
  if (handle === 'dashboard_user') {
    return { code: 'DASHBOARD_IDENTITY_NOT_DISABLED', message: 'The owner principal cannot be disabled through the API — this is the dashboard login identity' };
  }
  return null;
}

/**
 * The principal kinds. AZ-A12 clause 1 (card 20f40e40) adds `group`: the
 * identity anchor of exactly one Group (same id), which may own objects and
 * never acts, authenticates, delegates or holds a credential. It is not a
 * layer of §3, and only the Group writers create one.
 */
export const PRINCIPAL_KINDS = ['human', 'agent', 'service', 'group'] as const;
export type PrincipalKind = (typeof PRINCIPAL_KINDS)[number];

/** The directory's default exclusion (AZ-A12 clause 3(h)). */
const EXCLUDE_GROUP_PRINCIPALS = "kind <> 'group'";

/**
 * THE DIRECTORY'S VISIBILITY FILTER, in one place: the unpaged list, the page
 * and the page's count all read through it, so a page can never count or
 * show a row the list would not. Hidden compatibility rows only when
 * `includeHidden` (the route admits it only with management authority);
 * Group principals only when the caller asks for kind=group (AZ-A12 clause
 * 3(h)).
 */
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

export function directoryConditions(
  includeHidden: boolean, kind: PrincipalKind | undefined,
  within: { principalIds?: readonly string[]; parentPrincipalId?: string },
  params: unknown[],
  filter: { q?: string; status?: PrincipalPageStatus } = {},
): string[] {
  const conditions: string[] = [];
  if (!includeHidden) {
    conditions.push(`COALESCE((metadata->>'internal')::boolean, false) = false`);
    conditions.push(`COALESCE((metadata->>'hidden_until_configured')::boolean, false) = false`);
  }
  if (kind !== undefined) {
    params.push(kind);
    conditions.push(`kind = $${params.length}`);
  } else {
    conditions.push(EXCLUDE_GROUP_PRINCIPALS);
  }
  if (within.principalIds !== undefined) {
    params.push([...within.principalIds]);
    conditions.push(`id = ANY($${params.length}::uuid[])`);
  }
  if (within.parentPrincipalId !== undefined) {
    params.push(within.parentPrincipalId);
    conditions.push(`parent_principal_id = $${params.length}::uuid`);
  }
  if (filter.status === 'active') {
    conditions.push(`status = 'active'`);
  } else if (filter.status === 'non-active') {
    conditions.push(`status <> 'active'`);
  }
  if (filter.q) {
    params.push(`%${escapeLike(filter.q)}%`);
    const needle = `$${params.length}`;
    conditions.push(
      `(handle ILIKE ${needle} ESCAPE '\\' OR COALESCE(display_name, '') ILIKE ${needle} ESCAPE '\\' OR COALESCE(role, '') ILIKE ${needle} ESCAPE '\\')`,
    );
  }
  return conditions;
}

// ── Principal directory paging (card 419b1909, subtask 2085330) ─────────────
//
// The envelope is the one `GET /grants` answers for a page (card ff410dc4,
// E407 item 1): `pagination { limit, sort, returned, total, hasMore,
// nextCursor }`, plus `offset`, the position of the page's first row, which
// the MCP list renderer already reports. Every parameter is ADDITIVE: with
// none of them the route answers the legacy unbounded list.

export const PRINCIPAL_PAGE_DEFAULT_LIMIT = 50;
export const PRINCIPAL_PAGE_MAX_LIMIT = 200;
/** Default directory order: kind, then handle. */
export const PRINCIPAL_PAGE_SORT = 'kind';
export const PRINCIPAL_PAGE_SORTS = ['kind', 'handle', 'role', 'harness', 'status', 'last-seen'] as const;
export type PrincipalPageSort = (typeof PRINCIPAL_PAGE_SORTS)[number];
export const PRINCIPAL_SORT_DIRS = ['asc', 'desc'] as const;
export type PrincipalSortDir = (typeof PRINCIPAL_SORT_DIRS)[number];
export const PRINCIPAL_PAGE_STATUSES = ['all', 'active', 'non-active'] as const;
export type PrincipalPageStatus = (typeof PRINCIPAL_PAGE_STATUSES)[number];
export const PRINCIPAL_QUERY_MAX_LENGTH = 200;
const PRINCIPAL_CURSOR_PREFIX = 'pc1.';
const PRINCIPAL_ACTIVE_TIER_SQL = "(CASE WHEN status = 'active' THEN 0 ELSE 1 END)";
const EFFECTIVE_LAST_SEEN_SQL = 'GREATEST(principals.last_seen_at, (SELECT MAX(s.last_seen_at) FROM auth_sessions s WHERE s.principal_id = principals.id))';
const UUID_STRING_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Bounded payload for any sort mode with active-tier bit and optional direction. */
const PRINCIPAL_CURSOR_MAX_LENGTH = 1024;

export function defaultPrincipalSortDir(sort: PrincipalPageSort): PrincipalSortDir {
  return sort === 'last-seen' ? 'desc' : 'asc';
}

export type PrincipalCursor =
  | { s: 'kind'; d?: PrincipalSortDir; af: 0 | 1; t: 0 | 1; k: string; h: string }
  | { s: 'handle'; d?: PrincipalSortDir; af: 0 | 1; t: 0 | 1; h: string; i: string }
  | { s: 'role'; d?: PrincipalSortDir; af: 0 | 1; t: 0 | 1; v: string | null; h: string; i: string }
  | { s: 'harness'; d?: PrincipalSortDir; af: 0 | 1; t: 0 | 1; v: string | null; h: string; i: string }
  | { s: 'status'; d?: PrincipalSortDir; af: 0 | 1; t: 0 | 1; v: string; h: string; i: string }
  | { s: 'last-seen'; d?: PrincipalSortDir; af: 0 | 1; t: 0 | 1; ts: string | null; h: string; i: string };

export interface PrincipalPageRequest {
  limit: number;
  offset: number;
  cursor?: PrincipalCursor;
  q?: string;
  status?: PrincipalPageStatus;
  sort?: PrincipalPageSort;
  sortDir?: PrincipalSortDir;
}

export interface PrincipalPagination {
  limit: number;
  offset: number;
  sort: PrincipalPageSort;
  sortDir: PrincipalSortDir;
  returned: number;
  total: number;
  hasMore: boolean;
  nextCursor: string | null;
}

export interface PrincipalPage {
  principals: Principal[];
  pagination: PrincipalPagination;
}

/** A refused paging parameter, answered 400 INVALID_QUERY_VALUE naming the
 * field. A value, not an exception: the route never catches it. */
export interface PrincipalPageRefusal {
  field: 'limit' | 'offset' | 'cursor' | 'q' | 'status' | 'sort' | 'sortBy' | 'sortDir';
  message: string;
}

export type PrincipalPageQuery =
  | { ok: true; page: PrincipalPageRequest | null }
  | { ok: false; refusal: PrincipalPageRefusal };

export function encodePrincipalCursor(cursor: PrincipalCursor): string {
  return PRINCIPAL_CURSOR_PREFIX + Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

/** The position a cursor this list issued carries; null for anything else. */
export function decodePrincipalCursor(cursor: string): PrincipalCursor | null {
  if (!cursor.startsWith(PRINCIPAL_CURSOR_PREFIX) || cursor.length > PRINCIPAL_CURSOR_MAX_LENGTH) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor.slice(PRINCIPAL_CURSOR_PREFIX.length), 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  const record = parsed as Record<string, unknown> | null;
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
  const { s, af, t, h } = record;
  if ((af !== 0 && af !== 1) || (t !== 0 && t !== 1) || (af === 0 && t !== 0)) return null;
  if (typeof h !== 'string' || h.length === 0 || h.length > 64) return null;
  const hasDir = Object.prototype.hasOwnProperty.call(record, 'd');
  let dir: PrincipalSortDir | undefined;
  if (hasDir) {
    if (typeof record.d !== 'string' || !(PRINCIPAL_SORT_DIRS as readonly string[]).includes(record.d)) return null;
    dir = record.d as PrincipalSortDir;
  }
  const keys = Object.keys(record);
  const expectedKeyCount = (base: number): boolean => keys.length === base + (hasDir ? 1 : 0);
  if (s === 'kind') {
    const { k } = record;
    if (!expectedKeyCount(5) || typeof k !== 'string' || k.length === 0 || k.length > 16) return null;
    return hasDir ? { s, d: dir, af, t, k, h } : { s, af, t, k, h };
  }
  if (s === 'handle') {
    const { i } = record;
    if (!expectedKeyCount(5) || typeof i !== 'string' || !UUID_STRING_RE.test(i)) return null;
    return hasDir ? { s, d: dir, af, t, h, i } : { s, af, t, h, i };
  }
  if (s === 'role' || s === 'harness') {
    const { v, i } = record;
    if (!expectedKeyCount(6) || typeof i !== 'string' || !UUID_STRING_RE.test(i)) return null;
    if (v !== null && (typeof v !== 'string' || v.length === 0 || v.length > 128)) return null;
    return hasDir ? { s, d: dir, af, t, v, h, i } : { s, af, t, v, h, i };
  }
  if (s === 'status') {
    const { v, i } = record;
    if (!expectedKeyCount(6) || typeof i !== 'string' || !UUID_STRING_RE.test(i)) return null;
    if (typeof v !== 'string' || v.length === 0 || v.length > 64) return null;
    return hasDir ? { s, d: dir, af, t, v, h, i } : { s, af, t, v, h, i };
  }
  if (s === 'last-seen') {
    const { ts, i } = record;
    if (!expectedKeyCount(6) || typeof i !== 'string' || !UUID_STRING_RE.test(i)) return null;
    if (ts !== null && (typeof ts !== 'string' || ts.length === 0 || ts.length > 64 || !Number.isFinite(Date.parse(ts)))) {
      return null;
    }
    return hasDir ? { s, d: dir, af, t, ts, h, i } : { s, af, t, ts, h, i };
  }
  return null;
}

function wrapActiveTierKeyset(
  af: 0 | 1,
  t: 0 | 1,
  afterWithinTier: string,
  params: unknown[],
): { afterSql: string; beforeSql: string } {
  if (af === 1) {
    params.push(t);
    const tIdx = params.length;
    const afterSql = `(${PRINCIPAL_ACTIVE_TIER_SQL} > $${tIdx}::int OR (${PRINCIPAL_ACTIVE_TIER_SQL} = $${tIdx}::int AND ${afterWithinTier}))`;
    return { afterSql, beforeSql: `NOT (${afterSql})` };
  }
  return { afterSql: afterWithinTier, beforeSql: `NOT (${afterWithinTier})` };
}

function nullableTextKeySql(column: 'role' | 'harness'): string {
  return `NULLIF(LOWER(TRIM(${column})), '')`;
}

function buildPrincipalOrderBySql(sort: PrincipalPageSort, dir: PrincipalSortDir, activeFirst: boolean): string {
  let baseOrderBy: string;
  if (sort === 'handle') {
    baseOrderBy = dir === 'desc' ? 'LOWER(handle) DESC, handle DESC, id DESC' : 'LOWER(handle), handle, id';
  } else if (sort === 'role' || sort === 'harness') {
    const keyExpr = nullableTextKeySql(sort);
    baseOrderBy = `${keyExpr} ${dir === 'desc' ? 'DESC' : 'ASC'} NULLS LAST, LOWER(handle), handle, id`;
  } else if (sort === 'status') {
    baseOrderBy = `LOWER(status) ${dir === 'desc' ? 'DESC' : 'ASC'}, LOWER(handle), handle, id`;
  } else if (sort === 'last-seen') {
    baseOrderBy = `effective_last_seen_at ${dir === 'asc' ? 'ASC' : 'DESC'} NULLS LAST, handle, id`;
  } else {
    baseOrderBy = dir === 'desc' ? 'kind DESC, handle ASC' : 'kind, handle';
  }
  return activeFirst ? `${PRINCIPAL_ACTIVE_TIER_SQL}, ${baseOrderBy}` : baseOrderBy;
}

function buildPrincipalCursor(
  sort: PrincipalPageSort,
  dir: PrincipalSortDir,
  af: 0 | 1,
  activeFirst: boolean,
  row: Record<string, unknown>,
): string {
  const tier: 0 | 1 = activeFirst ? (String(row.status) === 'active' ? 0 : 1) : 0;
  const includeDir = dir !== defaultPrincipalSortDir(sort);
  const withDir = <T extends PrincipalCursor>(cursor: T): T => (includeDir ? { ...cursor, d: dir } : cursor);
  const handle = String(row.handle);
  const id = String(row.id);
  if (sort === 'kind') {
    return encodePrincipalCursor(withDir({ s: 'kind', af, t: tier, k: String(row.kind), h: handle }));
  }
  if (sort === 'handle') {
    return encodePrincipalCursor(withDir({ s: 'handle', af, t: tier, h: handle, i: id }));
  }
  if (sort === 'role' || sort === 'harness') {
    const raw = row[sort];
    const normalized = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    return encodePrincipalCursor(withDir({ s: sort, af, t: tier, v: normalized.length > 0 ? normalized : null, h: handle, i: id }));
  }
  if (sort === 'status') {
    return encodePrincipalCursor(withDir({ s: 'status', af, t: tier, v: String(row.status), h: handle, i: id }));
  }
  const rawSeen = row.effective_last_seen_at ?? row.last_seen_at;
  const seenIso = typeof row.cursor_seen_at === 'string'
    ? row.cursor_seen_at
    : rawSeen instanceof Date
      ? rawSeen.toISOString()
      : typeof rawSeen === 'string'
        ? rawSeen
        : null;
  return encodePrincipalCursor(withDir({ s: 'last-seen', af, t: tier, ts: seenIso, h: handle, i: id }));
}

function appendPrincipalKeysetSql(
  cursor: PrincipalCursor,
  params: unknown[],
): { afterSql: string; beforeSql: string } {
  const dir = cursor.d ?? defaultPrincipalSortDir(cursor.s);
  if (cursor.s === 'kind') {
    if (dir === 'asc') {
      if (cursor.af === 1) {
        params.push(cursor.t, cursor.k, cursor.h);
        const tIdx = params.length - 2;
        const kIdx = params.length - 1;
        const hIdx = params.length;
        return {
          afterSql: `(${PRINCIPAL_ACTIVE_TIER_SQL}, kind, handle) > ($${tIdx}::int, $${kIdx}::text, $${hIdx}::text)`,
          beforeSql: `(${PRINCIPAL_ACTIVE_TIER_SQL}, kind, handle) <= ($${tIdx}::int, $${kIdx}::text, $${hIdx}::text)`,
        };
      }
      params.push(cursor.k, cursor.h);
      const kIdx = params.length - 1;
      const hIdx = params.length;
      return {
        afterSql: `(kind, handle) > ($${kIdx}::text, $${hIdx}::text)`,
        beforeSql: `(kind, handle) <= ($${kIdx}::text, $${hIdx}::text)`,
      };
    }
    params.push(cursor.k, cursor.h);
    const kIdx = params.length - 1;
    const hIdx = params.length;
    return wrapActiveTierKeyset(
      cursor.af,
      cursor.t,
      `(kind < $${kIdx}::text OR (kind = $${kIdx}::text AND handle > $${hIdx}::text))`,
      params,
    );
  }
  if (cursor.s === 'handle') {
    if (cursor.af === 1 && dir === 'asc') {
      params.push(cursor.t, cursor.h, cursor.i);
      const tIdx = params.length - 2;
      const hIdx = params.length - 1;
      const iIdx = params.length;
      return {
        afterSql: `(${PRINCIPAL_ACTIVE_TIER_SQL}, LOWER(handle), handle, id) > ($${tIdx}::int, LOWER($${hIdx}::text), $${hIdx}::text, $${iIdx}::uuid)`,
        beforeSql: `(${PRINCIPAL_ACTIVE_TIER_SQL}, LOWER(handle), handle, id) <= ($${tIdx}::int, LOWER($${hIdx}::text), $${hIdx}::text, $${iIdx}::uuid)`,
      };
    }
    const op = dir === 'desc' ? '<' : '>';
    params.push(cursor.h, cursor.i);
    const hIdx = params.length - 1;
    const iIdx = params.length;
    return wrapActiveTierKeyset(
      cursor.af,
      cursor.t,
      `(LOWER(handle), handle, id) ${op} (LOWER($${hIdx}::text), $${hIdx}::text, $${iIdx}::uuid)`,
      params,
    );
  }
  if (cursor.s === 'role' || cursor.s === 'harness') {
    const keyExpr = nullableTextKeySql(cursor.s);
    const op = dir === 'desc' ? '<' : '>';
    let afterWithinTier: string;
    if (cursor.v !== null) {
      params.push(cursor.v, cursor.h, cursor.i);
      const vIdx = params.length - 2;
      const hIdx = params.length - 1;
      const iIdx = params.length;
      afterWithinTier = `(${keyExpr} IS NULL OR ${keyExpr} ${op} $${vIdx}::text OR (${keyExpr} = $${vIdx}::text AND (LOWER(handle), handle, id) > (LOWER($${hIdx}::text), $${hIdx}::text, $${iIdx}::uuid)))`;
    } else {
      params.push(cursor.h, cursor.i);
      const hIdx = params.length - 1;
      const iIdx = params.length;
      afterWithinTier = `(${keyExpr} IS NULL AND (LOWER(handle), handle, id) > (LOWER($${hIdx}::text), $${hIdx}::text, $${iIdx}::uuid))`;
    }
    return wrapActiveTierKeyset(cursor.af, cursor.t, afterWithinTier, params);
  }
  if (cursor.s === 'status') {
    const op = dir === 'desc' ? '<' : '>';
    params.push(cursor.v, cursor.h, cursor.i);
    const vIdx = params.length - 2;
    const hIdx = params.length - 1;
    const iIdx = params.length;
    const afterWithinTier = `(LOWER(status) ${op} LOWER($${vIdx}::text) OR (LOWER(status) = LOWER($${vIdx}::text) AND (LOWER(handle), handle, id) > (LOWER($${hIdx}::text), $${hIdx}::text, $${iIdx}::uuid)))`;
    return wrapActiveTierKeyset(cursor.af, cursor.t, afterWithinTier, params);
  }
  const op = dir === 'asc' ? '>' : '<';
  let afterWithinTier: string;
  if (cursor.ts !== null) {
    params.push(cursor.ts, cursor.h, cursor.i);
    const tsIdx = params.length - 2;
    const hIdx = params.length - 1;
    const iIdx = params.length;
    afterWithinTier = `(effective_last_seen_at IS NULL OR effective_last_seen_at ${op} $${tsIdx}::timestamptz OR (effective_last_seen_at = $${tsIdx}::timestamptz AND (handle, id) > ($${hIdx}::text, $${iIdx}::uuid)))`;
  } else {
    params.push(cursor.h, cursor.i);
    const hIdx = params.length - 1;
    const iIdx = params.length;
    afterWithinTier = `(effective_last_seen_at IS NULL AND (handle, id) > ($${hIdx}::text, $${iIdx}::uuid))`;
  }
  return wrapActiveTierKeyset(cursor.af, cursor.t, afterWithinTier, params);
}

/**
 * Reads `limit`, `offset`, `cursor`, `q`, `status`, `sort`/`sortBy` and `sortDir`
 * off the route's query object. `page` is null when none is present: the caller
 * keeps the legacy unbounded list. A repeated parameter, an out-of-range value,
 * a cursor this list did not issue, or a cursor bound to a different sort/dir/status
 * is refused.
 */
export function parsePrincipalPageQuery(query: Record<string, unknown>): PrincipalPageQuery {
  const { limit, offset, cursor, q, status, sort, sortBy, sortDir } = query;
  if (
    limit === undefined && offset === undefined && cursor === undefined
    && q === undefined && status === undefined && sort === undefined
    && sortBy === undefined && sortDir === undefined
  ) {
    return { ok: true, page: null };
  }
  const refuse = (field: PrincipalPageRefusal['field'], message: string): PrincipalPageQuery => ({ ok: false, refusal: { field, message } });
  const integer = (value: unknown, min: number, max: number): number | null =>
    (typeof value === 'string' && /^[0-9]{1,9}$/.test(value) && Number(value) >= min && Number(value) <= max ? Number(value) : null);
  const page: PrincipalPageRequest = { limit: PRINCIPAL_PAGE_DEFAULT_LIMIT, offset: 0 };
  if (limit !== undefined) {
    const parsed = integer(limit, 1, PRINCIPAL_PAGE_MAX_LIMIT);
    if (parsed === null) return refuse('limit', `limit must be an integer from 1 to ${PRINCIPAL_PAGE_MAX_LIMIT}`);
    page.limit = parsed;
  }
  if (offset !== undefined) {
    const parsed = integer(offset, 0, 999_999_999);
    if (parsed === null) return refuse('offset', 'offset must be an integer from 0 to 999999999');
    page.offset = parsed;
  }
  if (q !== undefined) {
    if (typeof q !== 'string') return refuse('q', 'q must be text');
    const trimmed = q.trim();
    if (trimmed.length > PRINCIPAL_QUERY_MAX_LENGTH) {
      return refuse('q', `q must be at most ${PRINCIPAL_QUERY_MAX_LENGTH} characters`);
    }
    if (trimmed.length > 0) page.q = trimmed;
  }
  if (status !== undefined) {
    if (typeof status !== 'string' || !(PRINCIPAL_PAGE_STATUSES as readonly string[]).includes(status)) {
      return refuse('status', `status must be one of: ${PRINCIPAL_PAGE_STATUSES.join(', ')}`);
    }
    page.status = status as PrincipalPageStatus;
  }
  if (sort !== undefined) {
    if (typeof sort !== 'string' || !(PRINCIPAL_PAGE_SORTS as readonly string[]).includes(sort)) {
      return refuse('sort', `sort must be one of: ${PRINCIPAL_PAGE_SORTS.join(', ')}`);
    }
    page.sort = sort as PrincipalPageSort;
  }
  if (sortBy !== undefined) {
    if (typeof sortBy !== 'string' || !(PRINCIPAL_PAGE_SORTS as readonly string[]).includes(sortBy)) {
      return refuse('sortBy', `sortBy must be one of: ${PRINCIPAL_PAGE_SORTS.join(', ')}`);
    }
    if (page.sort !== undefined && page.sort !== sortBy) {
      return refuse('sortBy', 'sort and sortBy must match when both are provided');
    }
    page.sort = sortBy as PrincipalPageSort;
  }
  if (sortDir !== undefined) {
    if (typeof sortDir !== 'string' || !(PRINCIPAL_SORT_DIRS as readonly string[]).includes(sortDir)) {
      return refuse('sortDir', `sortDir must be one of: ${PRINCIPAL_SORT_DIRS.join(', ')}`);
    }
    page.sortDir = sortDir as PrincipalSortDir;
  }
  if (cursor !== undefined) {
    if (typeof cursor !== 'string' || cursor.length === 0) return refuse('cursor', 'cursor must be text');
    if (offset !== undefined) return refuse('offset', 'send cursor or offset, not both');
    const position = decodePrincipalCursor(cursor);
    if (!position) return refuse('cursor', 'cursor is not a cursor this list issued; pass back pagination.nextCursor exactly');
    const expectedSort: PrincipalPageSort = page.sort ?? PRINCIPAL_PAGE_SORT;
    const expectedDir: PrincipalSortDir = page.sortDir ?? defaultPrincipalSortDir(expectedSort);
    const cursorDir: PrincipalSortDir = position.d ?? defaultPrincipalSortDir(position.s);
    const expectedAf: 0 | 1 = page.status === 'active' || page.status === 'non-active' ? 0 : 1;
    if (position.s !== expectedSort || position.af !== expectedAf || cursorDir !== expectedDir) {
      return refuse('cursor', 'cursor does not match the requested sort, sortDir or status filter; pass the cursor for the same query');
    }
    page.cursor = position;
  }
  return { ok: true, page };
}

/** Raised when anything but a Group writer tries to create a Group principal. */
export class GroupPrincipalWriterError extends Error {
  readonly code = 'GROUP_PRINCIPAL_WRITER_ONLY';
  constructor() {
    super('A Group principal is created only with its Group, by the Group writers (AZ-A12 clause 2)');
    this.name = 'GroupPrincipalWriterError';
  }
}

export interface Principal {
  id: string;
  kind: PrincipalKind;
  handle: string;
  displayName: string | null;
  status: 'active' | 'disabled' | 'terminated';
  role: string | null;
  boundTaskId: string | null;
  purpose: string | null;
  legacyIdentity: boolean;
  ownExpression: unknown | null;
  sourceTag: string | null;
  harness: string | null;
  personalityId: string | null;
  parentPrincipalId: string | null;
  lastSeenAt: string | null;
  metadata: Record<string, unknown>;
}

export interface PrincipalCredential {
  id: string;
  principalId: string;
  credentialType: string;
  keyId: string | null;
  scopes: string[];
  narrowedScopes?: string[];
  expiresAt: string | null;
  revokedAt: string | null;
  transport: 'any' | 'mcp' | 'api';
  graceUntil: string | null;
  metadata: Record<string, unknown>;
}

/**
 * THE NAME OF THE `root` REFUSAL, so the two doors onto it cannot drift.
 *
 * `issueCredential` below refuses a `root` scope request outright (§5.2 rule 2
 * / AZ-18), and `routes/services.ts` refuses the same request one step EARLIER
 * so that a refused Connector registration writes nothing at all (card
 * 6e25ae48). Two doors onto one rule is deliberate and is the shape the role
 * act next door already uses; two spellings of the code would not be, because
 * the wizard enumerates the codes it can explain and an unrecognised one falls
 * back to the generic sentence. Both doors import this constant.
 */
export const ROOT_NOT_MINTABLE = 'ROOT_NOT_MINTABLE';
/** Budgets design 3.2 (E492, vocabulary amendment A-n): the hold Connector's one scope. */
export const HOLDS_WRITE_SCOPE = 'holds:write';
/** A credential carrying holds:write carries nothing else. */
export const HOLDS_WRITE_EXCLUSIVE = 'HOLDS_WRITE_EXCLUSIVE';
/** An Account's hold Connector carries exactly holds:write and has no Agents. */
export const HOLD_CONNECTOR_SCOPES_FIXED = 'HOLD_CONNECTOR_SCOPES_FIXED';

/** Typed refusals for the §5.2/§7 credential policy (AZ-S3). */
export class CredentialPolicyError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string) {
    super(message);
    this.name = 'CredentialPolicyError';
  }
}

export interface PrincipalKeyParts {
  env: 'live' | 'dev';
  keyId: string;
  secret: string;
}

/** Postgres error codes the pre-migration tolerance contract keys on. */
export function isMissingRelationError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { code?: string }).code === '42P01');
}
export function isMissingColumnError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { code?: string }).code === '42703');
}

const CACHE_TTL_MS = 60_000;

/** Expected rh_ env prefix for this deployment (distinct DBs + JWT secrets per env already). */
export function expectedKeyEnv(): 'live' | 'dev' {
  return process.env.NODE_ENV === 'production' ? 'live' : 'dev';
}

/**
 * Parse `rh_(live|dev)_<key_id>.<secret>`. Returns null for anything that is
 * not structurally an rh_ key; callers reject with the generic invalid-token
 * 401 so the response is indistinguishable from any other bad bearer value.
 */
export function parsePrincipalKey(token: string): PrincipalKeyParts | null {
  const match = /^rh_(live|dev)_([A-Za-z0-9]{6,64})\.([A-Za-z0-9_-]{20,128})$/.exec(token);
  if (!match) return null;
  return { env: match[1] as 'live' | 'dev', keyId: match[2], secret: match[3] };
}

/**
 * SHA-256 lookup digest for high-entropy CSPRNG bearer credentials (`rh_live_*`/`rh_dev_*`),
 * legacy env secrets, and canonical `rhot_` digests. Never used for user passwords (which use bcrypt).
 */
export function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function rowToPrincipal(row: Record<string, unknown>): Principal {
  return {
    id: String(row.id),
    kind: row.kind as Principal['kind'],
    handle: String(row.handle),
    displayName: (row.display_name as string | null) ?? null,
    status: row.status as Principal['status'],
    role: (row.role as string | null) ?? null,
    sourceTag: (row.source_tag as string | null) ?? null,
    harness: (row.harness as string | null) ?? null,
    personalityId: (row.personality_id as string | null) ?? null,
    parentPrincipalId: (row.parent_principal_id as string | null) ?? null,
    boundTaskId: (row.bound_task_id as string | null) ?? null,
    purpose: (row.purpose as string | null) ?? null,
    legacyIdentity: Boolean(row.legacy_identity),
    ownExpression: (row.own_expression as unknown) ?? null,
    lastSeenAt: (row.effective_last_seen_at ?? row.last_seen_at)
      ? new Date((row.effective_last_seen_at ?? row.last_seen_at) as string).toISOString()
      : null,
    metadata: (row.metadata as Record<string, unknown>) ?? {},
  };
}

function parseScopes(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String);
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed.map(String) : [];
    } catch {
      return [];
    }
  }
  return [];
}

class PrincipalService {
  // handle/id → cached principal (null = confirmed miss, cached to keep
  // unknown-handle JWTs from hammering the DB once per request).
  private byHandle = new Map<string, { principal: Principal | null; at: number }>();
  private byId = new Map<string, { principal: Principal | null; at: number }>();
  private substrateWarnedAt = 0;

  /** Log the missing-substrate condition at most once a minute — it is
   *  expected in the deploy-before-migrate window, not an incident. */
  private warnSubstrateMissing(context: string, err: unknown): void {
    const now = Date.now();
    if (now - this.substrateWarnedAt > 60_000) {
      this.substrateWarnedAt = now;
      const code = (err as { code?: string })?.code || 'error';
      console.warn(`[PrincipalService] ${context} degraded to legacy behaviour (${code}) — identity substrate unavailable`);
    }
  }

  clearCacheForTests(): void {
    this.byHandle.clear();
    this.byId.clear();
    // The presence throttle now lives in the shared bounded writer, so the
    // reset that used to clear this service's own map clears that instead —
    // otherwise a suite's first bump would be coalesced by the previous one.
    presenceWriter.reset();
  }

  /**
   * Resolve a principal by exact handle. Returns undefined on miss OR on any
   * DB error (tolerance): the caller must treat undefined as "no principal"
   * and preserve legacy behaviour.
   */
  async getPrincipalByHandle(handle: string): Promise<Principal | undefined> {
    const cached = this.byHandle.get(handle);
    if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
      return cached.principal ?? undefined;
    }
    try {
      const result = await pool.query(`SELECT *, ${EFFECTIVE_LAST_SEEN_SQL} AS effective_last_seen_at FROM principals WHERE handle = $1`, [handle]);
      const principal = result.rows[0] ? rowToPrincipal(result.rows[0]) : null;
      this.byHandle.set(handle, { principal, at: Date.now() });
      if (principal) this.byId.set(principal.id, { principal, at: Date.now() });
      return principal ?? undefined;
    } catch (err) {
      this.warnSubstrateMissing(`handle lookup '${handle}'`, err);
      return undefined;
    }
  }

  /**
   * Handle lookup that distinguishes a confirmed miss from an unreadable
   * substrate. Returned per call rather than held on the service, because
   * concurrent requests would race a shared flag.
   *
   * The unknown-handle telemetry feed gates the CB-8 REQUIRE_PRINCIPAL flip,
   * so "the DB was briefly unhappy" must never be recorded as "this identity
   * has no principal row".
   */
  async resolveHandle(handle: string): Promise<{ principal?: Principal; degraded: boolean }> {
    const cached = this.byHandle.get(handle);
    if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
      return { principal: cached.principal ?? undefined, degraded: false };
    }
    try {
      const result = await pool.query(`SELECT *, ${EFFECTIVE_LAST_SEEN_SQL} AS effective_last_seen_at FROM principals WHERE handle = $1`, [handle]);
      const principal = result.rows[0] ? rowToPrincipal(result.rows[0]) : null;
      this.byHandle.set(handle, { principal, at: Date.now() });
      if (principal) this.byId.set(principal.id, { principal, at: Date.now() });
      return { principal: principal ?? undefined, degraded: false };
    } catch (err) {
      this.warnSubstrateMissing(`handle lookup '${handle}'`, err);
      return { degraded: true };
    }
  }

  async getPrincipalById(id: string): Promise<Principal | undefined> {
    try {
      return await this.getPrincipalByIdStrict(id);
    } catch (err) {
      this.warnSubstrateMissing(`id lookup '${id}'`, err);
      return undefined;
    }
  }

  /** Session authentication must distinguish a confirmed miss from a failed
   * lookup. Keep the tolerant method above for its existing callers. */
  async getPrincipalByIdStrict(id: string): Promise<Principal | undefined> {
    const cached = this.byId.get(id);
    if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
      return cached.principal ?? undefined;
    }
    const result = await pool.query(`SELECT *, ${EFFECTIVE_LAST_SEEN_SQL} AS effective_last_seen_at FROM principals WHERE id = $1`, [id]);
    const principal = result.rows[0] ? rowToPrincipal(result.rows[0]) : null;
    this.byId.set(id, { principal, at: Date.now() });
    if (principal) this.byHandle.set(principal.handle, { principal, at: Date.now() });
    return principal ?? undefined;
  }

  /**
   * The principal directory. AZ-A12 clause 3(h): Group principals are left
   * out unless the caller asks for `kind = 'group'`, so no person picker fed
   * by this list ever offers a Group; `includeHidden` never adds them.
   */
  async listPrincipals(
    includeHidden = false, kind?: PrincipalKind,
    // Card 1e56dbef: a NARROWING of the same list (one principal, or one
    // parent's children), so the Access Explorer's directory projection is
    // this list's own filter and never a second one.
    within: { principalIds?: readonly string[]; parentPrincipalId?: string } = {},
  ): Promise<Principal[]> {
    const params: unknown[] = [];
    const conditions = directoryConditions(includeHidden, kind, within, params);
    const result = await pool.query(
      `SELECT *, ${EFFECTIVE_LAST_SEEN_SQL} AS effective_last_seen_at FROM principals
        WHERE ${conditions.join(' AND ')}
        ORDER BY ${PRINCIPAL_ACTIVE_TIER_SQL}, kind, handle`,
      params,
    );
    return result.rows.map(rowToPrincipal);
  }

  /**
   * ONE PAGE of the principal directory (card 419b1909, subtask 2085330; updated
   * for active-first keyset paging across all sort modes).
   *
   * Unless the caller filtered to a single status tier (`status=active` or
   * `status=non-active`), `status = 'active'` rows always sort before non-active
   * rows (`disabled`, `terminated`, etc.), with the caller's chosen sort inside
   * each tier. Keyset `nextCursor` encodes the tier bit alongside the sort key
   * so paging across the active -> non-active boundary never duplicates or
   * skips rows.
   */
  async pagePrincipals(
    includeHidden: boolean, kind: PrincipalKind | undefined, page: PrincipalPageRequest,
  ): Promise<PrincipalPage> {
    const sort: PrincipalPageSort = page.sort ?? PRINCIPAL_PAGE_SORT;
    const sortDir: PrincipalSortDir = page.sortDir ?? defaultPrincipalSortDir(sort);
    const activeFirst = page.status !== 'active' && page.status !== 'non-active';
    const af: 0 | 1 = activeFirst ? 1 : 0;
    const filterParams: unknown[] = [];
    const where = directoryConditions(
      includeHidden,
      kind,
      {},
      filterParams,
      { q: page.q, status: page.status },
    ).join(' AND ');

    const params = [...filterParams];
    let keyset = '';
    const cursorDir = page.cursor ? (page.cursor.d ?? defaultPrincipalSortDir(page.cursor.s)) : null;
    if (page.cursor && page.cursor.s === sort && page.cursor.af === af && cursorDir === sortDir) {
      const { afterSql } = appendPrincipalKeysetSql(page.cursor, params);
      keyset = `WHERE ${afterSql}`;
    }
    params.push(page.limit + 1);
    let paging = `LIMIT $${params.length}`;
    if (!page.cursor && page.offset > 0) {
      params.push(page.offset);
      paging += ` OFFSET $${params.length}`;
    }
    const orderBy = buildPrincipalOrderBySql(sort, sortDir, activeFirst);
    const selectCols = sort === 'last-seen'
      ? `*, to_char(effective_last_seen_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_seen_at`
      : '*';
    const result = await pool.query(
      `WITH dir AS (
        SELECT *, ${EFFECTIVE_LAST_SEEN_SQL} AS effective_last_seen_at FROM principals WHERE ${where}
      )
      SELECT ${selectCols} FROM dir
        ${keyset}
        ORDER BY ${orderBy}
        ${paging}`,
      params,
    );

    const countParams = [...filterParams];
    let before = '0';
    if (page.cursor && page.cursor.s === sort && page.cursor.af === af && cursorDir === sortDir) {
      const { beforeSql } = appendPrincipalKeysetSql(page.cursor, countParams);
      before = `count(*) FILTER (WHERE ${beforeSql})`;
    }
    const counted = await pool.query(
      `WITH dir AS (
        SELECT *, ${EFFECTIVE_LAST_SEEN_SQL} AS effective_last_seen_at FROM principals WHERE ${where}
      )
      SELECT count(*)::int AS total, (${before})::int AS before FROM dir`,
      countParams,
    );
    const total = Number(counted.rows[0]?.total ?? 0);
    const rows = result.rows.slice(0, page.limit);
    const hasMore = result.rows.length > page.limit;
    const last = rows[rows.length - 1];
    const nextCursor = hasMore && last
      ? buildPrincipalCursor(sort, sortDir, af, activeFirst, last)
      : null;
    return {
      principals: rows.map(rowToPrincipal),
      pagination: {
        limit: page.limit,
        offset: page.cursor ? Number(counted.rows[0]?.before ?? 0) : page.offset,
        sort,
        sortDir,
        returned: rows.length,
        total,
        hasMore,
        nextCursor,
      },
    };
  }

  /**
   * Fire-and-forget presence bump; never throws.
   *
   * Throttled per principal (same budget as credential telemetry): this runs
   * on every authenticated rh_ request, and an unthrottled UPDATE per request
   * would be pure write amplification on a hot table for a field only ever
   * read at minute granularity.
   */
  bumpLastSeen(principalId: string): void {
    presenceWriter.submit(
      `principal:${principalId}`,
      () => pool
        .query('UPDATE principals SET last_seen_at = now() WHERE id = $1', [principalId])
        .catch((err) => this.warnSubstrateMissing('last_seen bump', err)),
    );
  }

  /**
   * Validate a parsed rh_ bearer key. Returns undefined for ANY failure —
   * unknown key id, revoked, expired, bad secret, disabled principal, or an
   * unavailable substrate — so the middleware maps every failure to the same
   * generic 401 the pre-change code returned for a malformed bearer.
   */
  async authenticatePrincipalKey(parts: PrincipalKeyParts): Promise<{ principal: Principal; credential: PrincipalCredential; gatewayService?: { id: string; status: string; retiredAt: string | null } } | undefined> {
    if (parts.env !== expectedKeyEnv()) return undefined;
    try {
      const result = await pool.query(
        `SELECT c.id AS credential_id, c.principal_id, c.credential_type, c.key_id, c.secret_hash,
                c.scopes, c.expires_at, c.revoked_at, c.transport, c.grace_until,
                c.narrowed_scopes, c.metadata AS credential_metadata, p.*,
                gws.id AS gateway_service_id, gws.status AS gateway_service_status, gws.retired_at AS gateway_service_retired_at
           FROM principal_credentials c
           JOIN principals p ON p.id = c.principal_id
           LEFT JOIN services gws ON gws.principal_id = p.id AND gws.kind = 'gateway'
          WHERE c.key_id = $1 AND c.revoked_at IS NULL AND c.credential_type = 'api_key'`,
        [parts.keyId]
      );
      const row = result.rows[0];
      // The SAME usability question the delivery worker asks (review r3, B3):
      // an unaddressable key id or a malformed digest is not authenticable
      // here and must not be deliverable there.
      if (!row || !isUsableBearerKeyMaterial(row.key_id, row.secret_hash)) return undefined;
      // §7.2 + §10 (review a9e0e07d B1): NEW non-legacy credentials hash the
      // FULL token (rh_<env>_<keyId>.<secret>). PRE-096 legacy rows were
      // written by the Phase-2 code as SHA256(secret suffix) and cannot be
      // recomputed without plaintext — the §10 compatibility arm preserves
      // them, so a legacy_identity row authenticates against the suffix
      // hash exactly as before, until the Phase-5 estate transition retires
      // the arm. The discriminator is the stored legacy flag, not caller
      // input, so it cannot be gamed.
      const fullToken = `rh_${parts.env}_${parts.keyId}.${parts.secret}`;
      const candidateHash = row.legacy_identity ? sha256Hex(parts.secret) : sha256Hex(fullToken);
      const digest = Buffer.from(candidateHash, 'hex');
      const stored = Buffer.from(String(row.secret_hash), 'hex');
      if (digest.length !== stored.length || !crypto.timingSafeEqual(digest, stored)) return undefined;
      // Everything past possession-of-secret is the ONE shared acceptance
      // predicate (utils/credentialAcceptance) — credential type, a usable
      // stored secret, revocation, expiry, the §7.3 live grace watermark and
      // principal status, in the production order. The webhook delivery
      // worker evaluates the identical predicate, which is what makes push
      // authority incapable of exceeding pull authority (C2, review r2 B2).
      // Unchanged behaviour: any denial returns undefined, exactly as the
      // three inline checks it replaces did.
      const acceptance = evaluateCredentialAcceptance({
        credentialType: row.credential_type,
        keyId: row.key_id,
        secretHash: row.secret_hash,
        revokedAt: row.revoked_at,
        expiresAt: row.expires_at,
        graceUntil: row.grace_until,
        principalStatus: row.status,
      });
      if (!acceptance.ok) return undefined;
      const principal = rowToPrincipal(row);
      const credential: PrincipalCredential = {
        id: String(row.credential_id),
        principalId: String(row.principal_id),
        credentialType: String(row.credential_type),
        keyId: row.key_id ? String(row.key_id) : null,
        scopes: parseScopes(row.scopes),
        narrowedScopes: parseScopes(row.narrowed_scopes),
        expiresAt: row.expires_at ? new Date(row.expires_at).toISOString() : null,
        revokedAt: null,
        transport: (row.transport as 'any' | 'mcp' | 'api') ?? 'any',
        graceUntil: row.grace_until ? new Date(row.grace_until).toISOString() : null,
        metadata: (row.credential_metadata as Record<string, unknown>) ?? {},
      };
      this.bumpCredentialLastUsed(credential.id);
      const gatewayService = row.gateway_service_id
        ? {
            id: String(row.gateway_service_id),
            status: String(row.gateway_service_status),
            retiredAt: row.gateway_service_retired_at ? new Date(row.gateway_service_retired_at).toISOString() : null,
          }
        : undefined;
      return { principal, credential, ...(gatewayService ? { gatewayService } : {}) };
    } catch (err) {
      this.warnSubstrateMissing(`rh_ key auth ${parts.keyId}`, err);
      return undefined;
    }
  }

  /**
   * THE CREDENTIAL POLICY, stated once (AUTHZ amendment AZ-A13 clause 7, E73:
   * "one implementation, two doors"; clause 8a). The checks every Connector or
   * Agent credential's scope set and transport pin must pass, whoever writes
   * it: issuance (`issueCredential` below - every issuance path, P1-B-2's
   * collect included, ends there) and the in-place edit
   * (`AuthorityEditExecutor`), which calls this on the state AFTER the edit.
   *
   *   - never `root` (§5.2 rule 2, AZ-18);
   *   - the target is a delegated principal: Accounts are keyless (A17.1);
   *   - legacy identities are frozen (§10, T37), terminated ones refused;
   *   - `*:admin` never reaches an Agent (§5.2 rule 3);
   *   - the transport pin is one of any, mcp, api.
   *
   * `act` names the audit action of the durable denied row each refusal writes
   * on the pool (§5.2 rule 8), so a refusal survives the caller's rollback:
   * `credential.mint` for an issue, `credential.edit` for an edit.
   */
  async assertCredentialPolicy(
    input: { principalId: string; scopes: string[]; transport?: string },
    actor: AuditActor = { handle: 'system', authMethod: 'system' },
    transaction?: PoolClient,
    act: 'credential.mint' | 'credential.edit' = 'credential.mint',
    resource: { type: string; id: string } | null = null,
  ): Promise<void> {
    // §5.2 rule 8 (review 6c7d68d2 B3): every policy REFUSAL below writes
    // a durable denied audit row with the reason and the full
    // server-resolved chain of the target.
    const refuse = async (status: number, code: string, message: string): Promise<never> => {
      await auditService.record({
        action: act, actor, outcome: 'denied',
        resourceType: resource?.type ?? 'principal', resourceId: resource?.id ?? input.principalId,
        metadata: {
          refusal: code,
          scopes: input.scopes,
          ...(act === 'credential.edit' ? { clause: 'AZ-A13 clause 8' } : {}),
          chain: await auditChainFor(pool, input.principalId),
        },
      }).catch(() => undefined);
      throw new CredentialPolicyError(status, code, message);
    };
    // §5.2 rule 2 (AZ-18): no NEW bearer credential carries root — the
    // owner plane is reachable only by authenticated login sessions.
    // Pre-096 legacy root bearers keep their §10 compatibility behavior;
    // nothing new joins them.
    if (input.scopes.includes('root')) {
      await refuse(422, ROOT_NOT_MINTABLE,
        'root is never delegable to a bearer credential (design 4d961e37 §5.2 rule 2 / AZ-18)');
    }
    // AZ-S4: the lookup rides the caller's transaction when one is given —
    // the agent-mint paths create the principal and its credential in ONE
    // transaction (§6.1 collect contract), so the fresh row is visible only
    // on that connection.
    // Budgets design 3.2 (E492, A-n): `holds:write` is carried ALONE. Decided
    // before the lookup, from the request itself.
    const holdsWrite = input.scopes.includes(HOLDS_WRITE_SCOPE);
    if (holdsWrite && new Set(input.scopes).size > 1) {
      await refuse(422, HOLDS_WRITE_EXCLUSIVE,
        'holds:write is carried alone: a credential that carries it carries no other scope (Budgets design 3.2)');
    }
    const targetRow = await (transaction ?? pool).query(
      'SELECT kind, status, legacy_identity, parent_principal_id FROM principals WHERE id = $1', [input.principalId]);
    const target = targetRow.rows[0];
    if (!target) {
      await refuse(422, 'PRINCIPAL_NOT_FOUND', 'principalId resolves to no principal');
    }
    if (!target.parent_principal_id && !target.legacy_identity) {
      // A17.1/§7.1 (AZ-12/AZ-18, review 94aad5aa B4): Accounts are KEYLESS.
      // Humans and owner-plane automation act through login sessions;
      // service Accounts act through their Connectors. Bearer credentials
      // exist only at the Connector/Agent layers (legacy shapes keep their
      // §10 compatibility behavior; nothing new joins them).
      await refuse(422, 'ACCOUNTS_ARE_KEYLESS',
        'Accounts hold no bearer credentials (design 4d961e37 A17.1/§7.1): register a Connector for this Account and issue its credential instead');
    }
    if (target.legacy_identity) {
      // T37: legacy identities are frozen out of the new machinery; the
      // refusal itself is audited.
      await auditService.record({
        action: 'legacy.refused', actor, outcome: 'denied',
        resourceType: 'principal', resourceId: input.principalId,
        metadata: { act, reason: 'legacy_identity frozen out (§10, T37)',
          chain: await auditChainFor(pool, input.principalId) },
      });
      throw new CredentialPolicyError(409, 'LEGACY_FROZEN',
        'Legacy identities are frozen out of new credential issuance (§10, T37)');
    }
    if (target.status === 'terminated') {
      await refuse(409, 'PRINCIPAL_TERMINATED',
        'Credential issuance refuses terminated principals (A17.10)');
    }
    if (target.kind === 'agent' && input.scopes.some((scope) => scope.endsWith(':admin'))) {
      // §5.2 rule 3: *:admin verbs are delegable to Connectors, never Agents.
      await refuse(422, 'ADMIN_NOT_AGENT_DELEGABLE',
        '*:admin scopes never reach the Agent layer (design 4d961e37 §5.2 rule 3)');
    }
    if (target.kind === 'agent' && holdsWrite) {
      // The issuance and edit twin of AGENT_EXCLUDED_SCOPES at the mint seam.
      await refuse(422, 'AGENT_EXCLUDED_SCOPE', 'holds:write never reaches the Agent layer (Budgets design 3.2)');
    }
    // Whether the target IS an Account's hold Connector, or an Agent under one
    // (migration 173), on the same connection: both are fixed below.
    const holdFlags = (await (transaction ?? pool).query(
      `SELECT EXISTS (SELECT 1 FROM connector_hold_enrolments e WHERE e.connector_id = $1::uuid) AS hold_connector,
              EXISTS (SELECT 1 FROM connector_hold_enrolments e WHERE e.connector_id = $2::uuid) AS under_hold_connector`,
      [input.principalId, target.parent_principal_id ?? null])).rows[0] ?? {};
    if (holdFlags.hold_connector === true && !(holdsWrite && new Set(input.scopes).size === 1)) {
      // The hold Connector is exempt from holds, so it may never carry work
      // scopes: its credentials carry exactly holds:write, by any path.
      await refuse(422, HOLD_CONNECTOR_SCOPES_FIXED,
        "An Account's hold Connector carries exactly holds:write and nothing else (Budgets design 3.2)");
    }
    if (holdFlags.under_hold_connector === true) {
      await refuse(422, HOLD_CONNECTOR_SCOPES_FIXED, "An Account's hold Connector has no Agents (Budgets design 3.2)");
    }
    const transport = input.transport ?? 'any';
    if (!['any', 'mcp', 'api'].includes(transport)) {
      await refuse(422, 'INVALID_TRANSPORT', "transport must be 'any', 'mcp' or 'api'");
    }
  }

  /**
   * Issue an api_key credential and return the full key exactly once.
   * Never logged; only the sha256 of the secret is stored.
   */
  async issueCredential(input: {
    principalId: string;
    scopes: string[];
    narrowedScopes?: string[];
    label?: string | null;
    expiresAt?: Date | null;
    transport?: 'any' | 'mcp' | 'api';
    rotatedFromId?: string | null;
    metadata?: Record<string, unknown>;
    createdByPrincipalId?: string | null;
  }, actor: AuditActor = { handle: 'system', authMethod: 'system' }, transaction?: PoolClient): Promise<{ fullKey: string; credentialId: string; keyId: string }> {
    // The policy is the one copy above (AZ-A13 clause 7): every refusal is
    // audited there, on the pool, before anything is written.
    await this.assertCredentialPolicy(
      { principalId: input.principalId, scopes: input.scopes, transport: input.transport }, actor, transaction);
    const transport = input.transport ?? 'any';
    const client = transaction ?? await pool.connect();
    const ownsTransaction = transaction === undefined;
    const keyId = crypto.randomBytes(9).toString('base64').replace(/[^A-Za-z0-9]/g, '').slice(0, 12).padEnd(12, '0');
    const secret = crypto.randomBytes(32).toString('base64url');
    const fullKey = `rh_${expectedKeyEnv()}_${keyId}.${secret}`;
    try {
      if (ownsTransaction) await client.query('BEGIN');
      // §7.2 (T9/T30): hash and ciphertext written in ONE transaction from
      // the same plaintext. A deployment without the envelope keyset cannot
      // mint — fail closed, never store an unrevealable secret silently.
      const credentialRowId = crypto.randomUUID();
      // §7.2 (review e5e437a0 B1): the ciphertext AND the hash cover the
      // FULL token (rh_<env>_<keyId>.<secret>), not just the suffix — so
      // reveal returns the exact token issued and any prefix/key-id/env
      // tamper fails authentication and the canary.
      // E703 (§2.3, d15, m24): when issuing a fresh key on an appointed Main
      // Connector with a scope list narrower than its Account-role base, seed
      // narrowed_scopes = base minus asked so the new key holds only what was
      // requested. Rotation passes narrowedScopes explicitly from the source key.
      let narrowedScopes: string[] = Array.isArray(input.narrowedScopes)
        ? [...new Set(input.narrowedScopes.map(String))].sort()
        : [];
      let metadata: Record<string, unknown> = { ...(input.metadata ?? {}) };
      if (!input.rotatedFromId && input.narrowedScopes === undefined && !input.scopes.includes(HOLDS_WRITE_SCOPE) && input.metadata?.issued_by !== 'oauth') {
        // Review 4.5: a failure to work out the narrowing refuses the issue; a
        // key on an appointed Main is never stored un-narrowed.
        let resolvedChain;
        try {
          resolvedChain = await getDelegationMod().delegationService.resolveChain(input.principalId, client);
        } catch {
          throw new CredentialPolicyError(503, 'MAIN_NARROWING_UNRESOLVED',
            'The credential was not issued: the delegation chain needed to narrow a key on an appointed Main could not be evaluated');
        }
        if (getDelegationMod().isAppointedMainConnector(resolvedChain)) {
          const account = resolvedChain.links[resolvedChain.links.length - 1];
          // The role's whole delegable set (mainRoleBase), never today's own():
          // the key holds what was asked even after own() or the role widens.
          narrowedScopes = mainRoleBase(account?.role ?? null).filter((s) => !input.scopes.includes(s)).sort();
          metadata = { ...metadata, [SEEDED_STAMP_KEY]: new Date().toISOString() };
        }
      }
      const { ciphertext, encryptionKeyId } = encryptCredentialSecret(fullKey, credentialRowId);
      const result = await client.query(
        `INSERT INTO principal_credentials
           (id, principal_id, credential_type, key_id, secret_hash, label, scopes, expires_at,
            transport, secret_ciphertext, encryption_key_id, rotated_from_id,
            created_by_principal_id, metadata, narrowed_scopes)
         VALUES ($1, $2, 'api_key', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb)
         RETURNING id`,
        [
          credentialRowId,
          input.principalId,
          keyId,
          sha256Hex(fullKey),
          input.label ?? null,
          JSON.stringify(input.scopes),
          input.expiresAt ?? null,
          transport,
          ciphertext,
          encryptionKeyId,
          input.rotatedFromId ?? null,
          input.createdByPrincipalId ?? actor.principalId ?? null,
          JSON.stringify(metadata),
          JSON.stringify(narrowedScopes),
        ]
      );
      const credentialId = String(result.rows[0].id);
      // §5.2 rule 8: every lifecycle audit carries the FULL resolved chain.
      const chain = await auditChainFor(client, input.principalId);
      await auditService.record({
        action: 'credential.mint', actor,
        resourceType: 'credential', resourceId: credentialId,
        metadata: {
          principalId: input.principalId,
          keyId,
          scopes: input.scopes,
          ...(narrowedScopes.length > 0 ? { narrowedScopes } : {}),
          expiresAt: input.expiresAt?.toISOString() ?? null,
          rotatedFrom: input.metadata?.rotated_from ?? null,
          chain,
        },
      }, client);
      if (ownsTransaction) await client.query('COMMIT');
      return { fullKey, credentialId, keyId };
    } catch (error) {
      if (ownsTransaction) await client.query('ROLLBACK');
      throw error;
    } finally {
      if (ownsTransaction) client.release();
    }
  }

  /** Drop cached rows for the given principal ids (A17.10, review
   * ab857740 B5): every status mutation that must bite on the NEXT request
   * — termination above all — clears the id/handle caches so the login-JWT
   * plane cannot ride a stale active row for up to the cache TTL. */
  invalidatePrincipals(principalIds: string[]): void {
    for (const id of principalIds) {
      const cached = this.byId.get(id);
      if (cached?.principal?.handle) this.byHandle.delete(cached.principal.handle);
      this.byId.delete(id);
    }
    // Handle-cache rows can exist without an id-cache twin: sweep them too.
    for (const [handle, entry] of this.byHandle) {
      if (entry.principal && principalIds.includes(entry.principal.id)) {
        this.byHandle.delete(handle);
      }
    }
  }

  /**
   * Drop cached rows for the given HANDLES, whatever they resolved to.
   *
   * `invalidatePrincipals` above sweeps by principal id, so it can only reach
   * entries that HAVE a principal. The handle cache also stores NEGATIVE
   * answers (`{ principal: null }`, populated by a lookup for a handle that
   * did not exist yet), and a negative entry survives the row being created —
   * for up to the TTL the login that follows a first-run creation would be
   * told there is no such Account. This is the only invalidation that reaches
   * those.
   */
  invalidateHandles(handles: string[]): void {
    for (const handle of handles) {
      const cached = this.byHandle.get(handle);
      if (cached?.principal?.id) this.byId.delete(cached.principal.id);
      this.byHandle.delete(handle);
    }
  }

  /**
   * Create a principal. Returns undefined when the handle already exists.
   *
   * `client` lets a caller run this inside ITS OWN transaction, which the
   * SCIM provisioning rung needs: the Account and the provenance row that
   * decides who may read it have to commit together or not at all
   * (A24/AZ-A4 clause 3). The read caches are populated only on the
   * pool path — a row created inside a caller's transaction is not
   * committed yet, and caching it would publish a principal that may still
   * roll back. On that path the caller's next read populates the caches
   * through the ordinary miss.
   */
  async createPrincipal(input: {
    handle: string;
    kind: PrincipalKind;
    displayName?: string | null;
    role?: string | null;
    purpose?: string | null;
  }, client: PoolClient | typeof pool = pool): Promise<Principal | undefined> {
    // AZ-A12 clause 2: a Group principal is born with its Group, in the Group
    // writers' one statement, never here.
    if (input.kind === 'group') {
      throw new GroupPrincipalWriterError();
    }
    const result = await client.query(
      `INSERT INTO principals (kind, handle, display_name, role, purpose)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (handle) DO NOTHING
       RETURNING *`,
      [input.kind, input.handle, input.displayName ?? null, input.role ?? null, input.purpose ?? null]
    );
    if (!result.rows[0]) return undefined;
    const principal = rowToPrincipal(result.rows[0]);
    if (client === pool) {
      this.byHandle.set(principal.handle, { principal, at: Date.now() });
      this.byId.set(principal.id, { principal, at: Date.now() });
    }
    return principal;
  }

  /** Update display name, status and/or role. Invalidates the caches it touches.
   *
   * `role` joins the update set at the role-change act (owner ruling
   * `60307311` §1.2). The VALUE is never caller data by the time it arrives:
   * every caller has already passed it through `canAssignRole`, whose
   * `ASSIGNABLE_ROLES` set is the same vocabulary `principals_role_check`
   * enforces, so a value this method could not have written is refused twice
   * before it reaches the statement and a third time by the CHECK.
   */
  async updatePrincipal(
    principalId: string,
    updates: { displayName?: string; status?: 'active' | 'disabled'; role?: string },
    client: PoolClient | typeof pool = pool,
  ): Promise<Principal | undefined> {
    if ((updates.status === 'disabled' || updates.role !== undefined) && client === pool) {
      const owned = await pool.connect();
      try {
        await owned.query('BEGIN');
        const updated = await this.updatePrincipal(principalId, updates, owned);
        await owned.query('COMMIT');
        if (updated) this.invalidatePrincipals([principalId]);
        return updated;
      } catch (error) {
        await owned.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally { owned.release(); }
    }
    const sets: string[] = [];
    const params: unknown[] = [principalId];
    if (updates.displayName !== undefined) {
      params.push(updates.displayName);
      sets.push(`display_name = $${params.length}`);
    }
    if (updates.status !== undefined) {
      params.push(updates.status);
      sets.push(`status = $${params.length}`);
    }
    if (updates.role !== undefined) {
      params.push(updates.role);
      sets.push(`role = $${params.length}`);
    }
    if (updates.status !== undefined || updates.role !== undefined) {
      sets.push('clearance_epoch = clearance_epoch + 1');
    }
    if (sets.length === 0) return this.getPrincipalById(principalId);

    const result = await client.query(
      `UPDATE principals SET ${sets.join(', ')}, updated_at = now() WHERE id = $1 RETURNING *`,
      params
    );
    if (!result.rows[0]) return undefined;
    const principal = rowToPrincipal(result.rows[0]);
    if (updates.status === 'disabled') {
      const { accessVehicleService } = await import('./AccessVehicleService');
      await accessVehicleService.detachRoleHolder(
        client as PoolClient, principalId, { handle: 'system', authMethod: 'system' },
        'AZ-A10: role holder disabled');
      await cancelOpenPairingReservationsForPrincipal(principalId, 'account_disabled', null, client);
    }
    if (updates.status === 'disabled' || updates.role !== undefined) {
      const { gatewayOboService } = await import('./gateway/GatewayOboService');
      await gatewayOboService.revokeActiveOboBySubjectWithin(
        client,
        principalId,
        updates.status === 'disabled' ? 'subject principal disabled' : 'subject principal role changed',
      );
    }
    // Refresh rather than invalidate. The rh_ auth path reads status live from
    // its own JOIN, so disabling takes effect on the next request regardless;
    // this keeps the read caches from serving a stale display name or status
    // to the board for up to their TTL.
    //
    // ONLY on the pool path, for the same reason `createPrincipal` populates no
    // cache inside a caller's transaction: an uncommitted row cached here would
    // publish a change that may still roll back. A transactional caller
    // refreshes the caches itself, AFTER its COMMIT.
    if (client === pool) {
      this.byId.set(principal.id, { principal, at: Date.now() });
      this.byHandle.set(principal.handle, { principal, at: Date.now() });
    }
    return principal;
  }

  /** Publish a committed row into the read caches (the transactional path's
   *  other half — see `updatePrincipal`). */
  cachePrincipal(principal: Principal): void {
    this.byId.set(principal.id, { principal, at: Date.now() });
    this.byHandle.set(principal.handle, { principal, at: Date.now() });
  }

  /**
   * THE ACCOUNT-STATUS SEAM (universal change request, design ratified by
   * owner ruling E325, section 3 `identity.status` and section 12 Q31 (a);
   * card 9ce0b0b0, train T2 slice S4). ONE function used by BOTH doors: the
   * direct `PATCH /principals/:id` and the decision of an approved
   * `identity.status` change. Inside the caller's transaction it writes the
   * status (and, on the direct door, the display name), its
   * `principal.update` ledger row, and, when the status moves to disabled,
   * the cascade the board disable lacked (a declared tightening of AZ-A4's
   * reversible disable): every STORED login session of the principal revoked
   * (`disabled_user`, on this client), and every pending request naming it
   * as grantee lapsed `GRANTEE_DISABLED`. An enable writes the status and
   * nothing else. The read caches are the caller's to publish after COMMIT.
   */
  async applyAccountStatus(client: PoolClient, input: {
    principalId: string;
    status?: 'active' | 'disabled';
    displayName?: string;
    actor: AuditActor;
    /** Extra ledger fields (the change decision's approval id, standing and step-up). */
    metadata?: Record<string, unknown>;
  }): Promise<{ principal: Principal | undefined; previousStatus: string | null; sessionsRevoked: number; lapsedApprovalIds: string[] }> {
    const refusal = input.status ? accountStatusRefusal(
      String((await client.query('SELECT handle FROM principals WHERE id = $1', [input.principalId])).rows[0]?.handle ?? ''), input.status) : null;
    if (refusal) throw new AccountStatusError(400, refusal.code, refusal.message);
    const before = (await client.query('SELECT display_name, status FROM principals WHERE id = $1 FOR UPDATE', [input.principalId])).rows[0];
    const updates = { displayName: input.displayName, status: input.status };
    const principal = await this.updatePrincipal(input.principalId, updates, client);
    let sessionsRevoked = 0;
    let lapsedApprovalIds: string[] = [];
    if (principal && before) {
      const changedFields = [
        ...(updates.displayName !== undefined && updates.displayName !== before.display_name ? ['displayName'] : []),
        ...(updates.status !== undefined && updates.status !== before.status ? ['status'] : []),
      ];
      const disabledNow = changedFields.includes('status') && principal.status === 'disabled';
      if (disabledNow) {
        const { loginSessionService } = await import('./LoginSessionService');
        sessionsRevoked = await loginSessionService.revokeAllForPrincipal(principal.id, 'disabled_user', null, client);
        lapsedApprovalIds = await lapseApprovalsForDisabledGrantee(client, principal.id, input.actor);
      }
      await auditService.record({
        action: 'principal.update', actor: input.actor,
        resourceType: 'principal', resourceId: principal.id,
        metadata: {
          changedFields,
          ...(changedFields.includes('status') ? { previousStatus: before.status, status: principal.status } : {}),
          ...(disabledNow ? { sessionsRevoked, lapsedApprovalIds } : {}),
          ...(input.metadata ?? {}),
        },
      }, client);
    }
    return { principal, previousStatus: before ? String(before.status) : null, sessionsRevoked, lapsedApprovalIds };
  }

  /**
   * Credentials for a principal, secrets excluded (spec §3.3 listing shape).
   *
   * This is the BEARER-credential surface: rotation, reveal, transport pins.
   * SS-W1's `password` rows are excluded because none of that vocabulary
   * applies to them — a password is presented once at the login endpoint and
   * is never an `Authorization` value (design 4d961e37 §7.1) — and rendering
   * one here would offer the Access manager a rotate button that mints an
   * `rh_` key for a login secret.
   */
  async listCredentials(principalId: string): Promise<Array<Record<string, unknown>>> {
    const result = await pool.query(
      `SELECT id, key_id, label, scopes, narrowed_scopes, metadata, credential_type,
              created_at, expires_at, revoked_at, last_used_at,
              reveal_count, grace_until, transport, secret_ciphertext IS NOT NULL AS revealable
         FROM principal_credentials
        WHERE principal_id = $1 AND credential_type NOT IN ('password', 'obo_token')
        ORDER BY created_at DESC`,
      [principalId]
    );
    const resolved = result.rows.length > 0
      ? await getDelegationMod().delegationService.resolveChain(principalId).catch(() => null)
      : null;
    const chain = resolved && resolved.links[0]?.principalId === principalId ? resolved : null;
    const accountRole = chain ? (chain.links[chain.links.length - 1]?.role ?? null) : null;
    return result.rows.map((row) => {
      const storedScopes = parseScopes(row.scopes);
      const rawNarrowed = parseScopes(row.narrowed_scopes);
      const inForce = chain
        ? getDelegationMod().delegationService.scopesInForce(chain, row, accountRole)
        : {
            scopes: storedScopes.filter((s) => !rawNarrowed.includes(s)),
            source: 'credential' as const,
            narrowed: rawNarrowed,
          };
      return {
        id: row.id,
        keyId: row.key_id,
        label: row.label,
        scopes: storedScopes,
        narrowedScopes: inForce.narrowed,
        effectiveScopes: inForce.scopes,
        scopeSource: inForce.source,
        credentialType: row.credential_type,
        createdAt: row.created_at,
        expiresAt: row.expires_at,
        revokedAt: row.revoked_at,
        lastUsedAt: row.last_used_at,
        revealCount: Number(row.reveal_count ?? 0),
        graceUntil: row.grace_until ?? null,
        transport: row.transport ?? 'any',
        revealable: Boolean(row.revealable) && !row.revoked_at && !row.grace_until,
      };
    });
  }

  /** A single credential with its principal, for authorisation decisions. */
  async getCredentialWithPrincipal(credentialId: string): Promise<
    { credential: Record<string, unknown>; principal: Principal } | undefined
  > {
    const result = await pool.query(
      `SELECT c.id AS cred_id, c.principal_id, c.key_id, c.label, c.scopes,
              c.credential_type, c.expires_at, c.revoked_at, c.transport, p.*
         FROM principal_credentials c
         JOIN principals p ON p.id = c.principal_id
        WHERE c.id = $1`,
      [credentialId]
    );
    const row = result.rows[0];
    if (!row) return undefined;
    return {
      credential: {
        id: row.cred_id,
        principalId: row.principal_id,
        keyId: row.key_id,
        label: row.label,
        scopes: parseScopes(row.scopes),
        credentialType: row.credential_type,
        expiresAt: row.expires_at,
        revokedAt: row.revoked_at,
        // RH-P3.C4 (ii): the session brief tells an identity which transport
        // its credential is pinned to. A caller that cannot see the pin
        // discovers it as an unexplained 403 on the other surface.
        transport: row.transport,
      },
      principal: rowToPrincipal(row),
    };
  }

  /**
   * Rotate: mint a replacement carrying the same label and scopes, and put the
   * old one on a bounded grace window so an in-flight consumer is not cut off
   * mid-request.
   *
   * The spec says to set the old row's expires_at to now()+72h flat. That is
   * wrong in one direction: a credential expiring sooner than 72h — or already
   * expired — would have its life EXTENDED by being rotated. Rotation must
   * only ever shorten, so the grace is the EARLIER of the existing expiry and
   * now()+72h.
   */
  async rotateCredential(credentialId: string, graceHours = 24, actor: AuditActor = { handle: 'system', authMethod: 'system' }): Promise<
    { fullKey: string; credentialId: string; keyId: string } | undefined
  > {
    // §5.2 rule 8 (review a9e0e07d B2): a DURABLE denied credential.rotate
    // audit for EVERY service-level refusal, written on the pool so it
    // survives the transaction rollback and reaches the ledger even for an
    // internal caller that never touches the HTTP route. Resolves the
    // affected principal's full chain when the credential resolves.
    const auditRotateRefusal = async (refusal: string): Promise<void> => {
      let principalId: string | null = null;
      try {
        const found = await pool.query('SELECT principal_id FROM principal_credentials WHERE id = $1', [credentialId]);
        principalId = found.rows[0]?.principal_id ? String(found.rows[0].principal_id) : null;
      } catch { principalId = null; }
      await auditService.record({
        action: 'credential.rotate', actor, outcome: 'denied',
        resourceType: 'credential', resourceId: credentialId,
        metadata: { refusal, chain: principalId ? await auditChainFor(pool, principalId) : [] },
      }).catch(() => undefined);
    };
    // §7.3: grace defaults to 24h, bounded 0–7d.
    if (!Number.isFinite(graceHours) || graceHours < 0 || graceHours > 168) {
      await auditRotateRefusal('INVALID_GRACE');
      throw new CredentialPolicyError(422, 'INVALID_GRACE', 'graceHours must be between 0 and 168 (§7.3)');
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query(
        `SELECT c.id AS cred_id, c.principal_id, c.key_id, c.label, c.scopes, c.transport,
                c.narrowed_scopes, c.metadata AS credential_metadata,
                c.credential_type, c.expires_at, c.revoked_at, c.grace_until, c.rotated_from_id, p.*
           FROM principal_credentials c JOIN principals p ON p.id = c.principal_id
          WHERE c.id = $1 FOR UPDATE OF c`,
        [credentialId],
      );
      const row = result.rows[0];
      if (!row) {
        await client.query('ROLLBACK');
        return undefined;
      }
      if (row.credential_type === 'password') {
        // SS-W1: a login password has no bearer successor to rotate into.
        // It is replaced through the password route, which re-hashes it.
        await client.query('ROLLBACK');
        await auditRotateRefusal('PASSWORD_NOT_ROTATABLE');
        throw new CredentialPolicyError(422, 'PASSWORD_NOT_ROTATABLE',
          'A login password is not a bearer credential and does not rotate (design 4d961e37 §7.1): set a new password instead');
      }
      if (row.credential_type === 'obo_token') {
        await client.query('ROLLBACK');
        await auditRotateRefusal('OBO_CREDENTIAL_NOT_ROTATABLE');
        throw new CredentialPolicyError(400, 'OBO_CREDENTIAL_NOT_ROTATABLE',
          'Gateway OBO credentials are short-lived and do not rotate; re-verify to obtain a new OBO token');
      }
      if (row.revoked_at || row.grace_until) {
        // §7.3 (review 2fcd548c B5): a retired source never rotates —
        // rotating a graced predecessor a second time would fork the
        // lineage into a third live credential. Rotate the live successor.
        await client.query('ROLLBACK');
        await auditRotateRefusal('ROTATE_FROM_RETIRED');
        throw new CredentialPolicyError(409, 'ROTATE_FROM_RETIRED',
          'A revoked or graced credential cannot rotate (§7.3): rotate the live successor instead');
      }
      if (row.kind === 'agent' && !row.legacy_identity) {
        // §7.3: Agents never rotate — a fresh Agent is a fresh mint.
        await client.query('ROLLBACK');
        await auditRotateRefusal('AGENTS_NEVER_ROTATE');
        throw new CredentialPolicyError(409, 'AGENTS_NEVER_ROTATE',
          'Agent credentials never rotate (design 4d961e37 §7.3): mint a fresh Agent instead');
      }
      // At most two live credentials per chain: revoke any prior graced
      // ancestor of THIS lineage before grading the current token.
      await client.query(
        `WITH RECURSIVE lineage AS (
           SELECT id, rotated_from_id FROM principal_credentials WHERE id = $1
           UNION ALL
           SELECT c.id, c.rotated_from_id FROM principal_credentials c
             JOIN lineage l ON c.id = l.rotated_from_id
         )
         UPDATE principal_credentials
            SET revoked_at = now(),
                metadata = jsonb_set(metadata, '{revoke_reason}', to_jsonb('superseded by newer rotation (§7.3)'::text))
          WHERE id IN (SELECT id FROM lineage WHERE id <> $1)
            AND revoked_at IS NULL`,
        [credentialId],
      );
      // Rotation mints an EXACT COPY (§7.3, review r2-F1): scope set and
      // transport class inherited verbatim — narrowing happens ONLY through
      // the live principal-level own() expression, never here.
      const issued = await this.issueCredential({
        principalId: String(row.principal_id),
        scopes: parseScopes(row.scopes),
        narrowedScopes: parseScopes(row.narrowed_scopes),
        label: (row.label as string | null) ?? null,
        expiresAt: row.expires_at ? new Date(row.expires_at) : null,
        transport: (row.transport as 'any' | 'mcp' | 'api') ?? 'any',
        rotatedFromId: credentialId,
        // Review 4.3: the successor's narrowing was decided with its source's,
        // so it carries the source's seeded stamp too.
        metadata: {
          rotated_from: credentialId,
          ...(row.credential_metadata && typeof row.credential_metadata === 'object'
            && (row.credential_metadata as Record<string, unknown>)[SEEDED_STAMP_KEY] !== undefined
            ? { [SEEDED_STAMP_KEY]: (row.credential_metadata as Record<string, unknown>)[SEEDED_STAMP_KEY] }
            : {}),
          ...carriedPromotionRecord(row.credential_metadata),
        },
      }, actor, client);
      // Grace: only ever shortens. grace_until and the (legacy) expiry cap
      // are both evaluated LIVE in the auth path.
      await client.query(
        `UPDATE principal_credentials
            SET grace_until = LEAST(
                  COALESCE(expires_at, now() + make_interval(hours => $2::int)),
                  now() + make_interval(hours => $2::int)
                ),
                expires_at = LEAST(
                  COALESCE(expires_at, now() + make_interval(hours => $2::int)),
                  now() + make_interval(hours => $2::int)
                ),
                metadata = jsonb_set(metadata, '{rotated_to}', to_jsonb($3::text))
          WHERE id = $1`,
        [credentialId, graceHours, issued.credentialId]
      );
      // AZ-31c (AZ-S4, design §6.1): entering rotation grace INVALIDATES
      // every outstanding pending/approved Approval bound to the
      // predecessor — the successor credential must re-request (T27 by
      // construction). Same transaction: the lapse commits with the grace.
      await invalidateApprovalsForCredentials(client, [credentialId], 'rotated', actor);
      // §5.2 rule 8 / §9.7 (review 6c7d68d2 B3): rotation is a NAMED
      // audited act carrying predecessor, successor, grace and the full
      // server-resolved chain.
      await auditService.record({
        action: 'credential.rotate', actor,
        resourceType: 'credential', resourceId: issued.credentialId,
        metadata: {
          predecessorId: credentialId,
          successorId: issued.credentialId,
          graceHours,
          principalId: String(row.principal_id),
          chain: await auditChainFor(client, String(row.principal_id)),
        },
      }, client);
      await client.query('COMMIT');
      return issued;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Revoke one credential by id. Never throws.
   *
   * `transaction` (AZ-A9 clause 12a, card 785e1eed P1-B-2): the terminal
   * reaper revokes a request-issued credential "in the same transaction as the
   * existing AZ-S7 terminal detach", on the connection that already holds the
   * approvals rows FOR UPDATE. Given a client, every statement below runs on it
   * and the caller commits or rolls back; omitted, the behaviour is unchanged
   * (its own pool transaction), exactly as `issueCredential` takes one.
   */
  async revokeCredentialById(
    credentialId: string,
    reason: string,
    actor: AuditActor = { handle: 'system', authMethod: 'system' },
    transaction?: PoolClient,
    /** Extra ledger fields on the credential.revoke row (the decision of an approved credential.revoke change, E325 section 7.1). */
    auditMetadata?: Record<string, unknown>,
  ): Promise<boolean> {
    const client = transaction ?? await pool.connect();
    const ownsTransaction = transaction === undefined;
    try {
      if (ownsTransaction) await client.query('BEGIN');
      const result = await client.query(
        `UPDATE principal_credentials
            SET revoked_at = now(), metadata = jsonb_set(metadata, '{revoke_reason}', to_jsonb($2::text))
          WHERE id = $1 AND revoked_at IS NULL
          RETURNING principal_id, key_id`,
        [credentialId, reason]
      );
      if (!result.rowCount) {
        if (ownsTransaction) await client.query('ROLLBACK');
        return false;
      }
      // AZ-31c (AZ-S4): revocation invalidates every outstanding Approval
      // bound to this credential, in the same transaction.
      await invalidateApprovalsForCredentials(client, [credentialId], 'revoked', actor);
      const { gatewayOboService } = await import('./gateway/GatewayOboService');
      await gatewayOboService.revokeActiveOboBySourceCredentialWithin(client, credentialId, `source credential revoked: ${reason}`);
      const { accessVehicleService } = await import('./AccessVehicleService');
      await accessVehicleService.syncAgentRoleExpiry(client, String(result.rows[0].principal_id), actor);
      await auditService.record({
        action: 'credential.revoke', actor,
        resourceType: 'credential', resourceId: credentialId,
        metadata: {
          principalId: result.rows[0].principal_id,
          keyId: result.rows[0].key_id,
          reason,
          // §5.2 rule 8: the FULL resolved chain rides every revocation.
          chain: await auditChainFor(client, String(result.rows[0].principal_id)),
          ...(auditMetadata ?? {}),
        },
      }, client);
      if (ownsTransaction) await client.query('COMMIT');
      return true;
    } catch (error) {
      if (ownsTransaction) await client.query('ROLLBACK');
      throw error;
    } finally {
      if (ownsTransaction) client.release();
    }
  }

  /**
   * Retirement telemetry rows for the legacy env keys (spec §2.3). The env
   * compare in middleware steps 2-3 stays the ONLY validation path — these
   * rows exist for last_used_at telemetry and rehearsable revocation.
   * Catches every error (missing relation included): it must never crash the
   * container the migration runbook needs to exec into.
   */
  async syncLegacyEnvCredentials(): Promise<void> {
    // RELAYHALL_JOURNAL_PUBLISH_API_KEY left this list with the Journal plugin
    // (P1.3 ruling A7); the reports_reader grant no longer carries journal:read.
    const entries: Array<{ envName: string; handle: string; scopes: string[] }> = [
      { envName: 'RELAYHALL_API_KEY', handle: 'service_account', scopes: [] },
      { envName: 'RELAYHALL_REPORTS_READ_API_KEY', handle: 'reports_reader', scopes: ['reports:read'] },
    ];
    for (const entry of entries) {
      const value = process.env[entry.envName];
      if (!value) {
        try {
          const hidden = await pool.query(
            `UPDATE principals
                SET status = 'disabled',
                    metadata = (metadata - 'configured') || '{"hidden_until_configured":true}'::jsonb,
                    updated_at = now()
              WHERE handle = $1
                AND COALESCE((metadata->>'compatibility')::boolean, false) = true
              RETURNING id`,
            [entry.handle]
          );
          this.byHandle.delete(entry.handle);
          if (hidden.rows[0]?.id) this.byId.delete(String(hidden.rows[0].id));
        } catch (err) {
          this.warnSubstrateMissing(`legacy env hide ${entry.envName}`, err);
        }
        continue;
      }
      try {
        let principal = await this.getPrincipalByHandle(entry.handle);
        if (!principal) {
          principal = await this.createPrincipal({
            handle: entry.handle,
            kind: 'service',
            displayName: entry.handle === 'reports_reader' ? 'Reports reader' : 'Legacy API integration',
            role: entry.handle === 'service_account' ? 'agent' : null,
          });
        }
        if (!principal) continue;
        await pool.query(
          `UPDATE principals
              SET status = 'active',
                  metadata = (metadata - 'hidden_until_configured') || '{"configured":true}'::jsonb,
                  updated_at = now()
            WHERE id = $1`,
          [principal.id]
        );
        this.byHandle.delete(entry.handle);
        this.byId.delete(principal.id);

        // A revocation must survive a restart. The unique index this upsert
        // arbitrates on is PARTIAL (revoked_at IS NULL), so a revoked row does
        // not conflict and a naive insert would mint a fresh ACTIVE row —
        // silently lifting a deliberate fail-close during exactly the
        // retirement window it exists to rehearse. Skip loudly instead.
        const newest = await pool.query(
          `SELECT revoked_at FROM principal_credentials
            WHERE credential_type = 'legacy_env' AND key_id = $1
            ORDER BY created_at DESC LIMIT 1`,
          [entry.envName]
        );
        if (newest.rows[0]?.revoked_at) {
          console.warn(
            `[PrincipalService] ${entry.envName} has a REVOKED credential row — leaving it revoked. ` +
            `The env var is still set; remove it or clear revoked_at deliberately to restore the key.`
          );
          continue;
        }

        await pool.query(
          `INSERT INTO principal_credentials (principal_id, credential_type, key_id, secret_hash, label, scopes)
           VALUES ($1, 'legacy_env', $2, $3, $4, $5)
           ON CONFLICT (key_id) WHERE revoked_at IS NULL AND key_id IS NOT NULL
           DO UPDATE SET secret_hash = EXCLUDED.secret_hash
          WHERE principal_credentials.secret_hash IS DISTINCT FROM EXCLUDED.secret_hash`,
          [principal.id, entry.envName, sha256Hex(value), `env:${entry.envName}`, JSON.stringify(entry.scopes)]
        );
      } catch (err) {
        this.warnSubstrateMissing(`legacy env sync ${entry.envName}`, err);
      }
    }
  }

  /**
   * Read the explicit revocation marker for a legacy env key. Error semantics
   * are locked by the spec: only a SUCCESSFULLY-READ revoked_at fail-closes;
   * any lookup error degrades to env-compare-only so a DB blip can never
   * outage all three legacy keys at once.
   */
  async isLegacyEnvKeyRevoked(envName: string): Promise<boolean> {
    try {
      const result = await pool.query(
        `SELECT revoked_at FROM principal_credentials
          WHERE credential_type = 'legacy_env' AND key_id = $1
          ORDER BY created_at DESC LIMIT 1`,
        [envName]
      );
      return Boolean(result.rows[0]?.revoked_at);
    } catch (err) {
      this.warnSubstrateMissing(`legacy revocation read ${envName}`, err);
      return false;
    }
  }

  /**
   * Throttled last_used_at telemetry (≤1 write/60s per credential id or env
   * key name). Fire-and-forget; never throws, never blocks a request.
   */
  bumpCredentialLastUsed(credentialIdOrEnvName: string): void {
    const isEnvName = credentialIdOrEnvName.startsWith('RELAYHALL_');
    presenceWriter.submit(
      `credential:${credentialIdOrEnvName}`,
      () => (isEnvName
        ? pool.query(
            `UPDATE principal_credentials SET last_used_at = now() WHERE credential_type = 'legacy_env' AND key_id = $1`,
            [credentialIdOrEnvName]
          )
        : pool.query(`UPDATE principal_credentials SET last_used_at = now() WHERE id = $1`, [credentialIdOrEnvName])
      ).catch((err) => this.warnSubstrateMissing(`last_used bump ${credentialIdOrEnvName}`, err)),
    );
  }
  async hasAnyOauthOrigin(client: PoolClient, connector: { id: string; source_tag?: unknown }): Promise<boolean> {
    if (typeof connector.source_tag === 'string' && connector.source_tag.startsWith('oauth:')) {
      return true;
    }
    const oauthCheck = await client.query(
      `SELECT EXISTS (
         SELECT 1 FROM principal_credentials oc
          WHERE oc.principal_id = $1
            AND oc.metadata ->> 'issued_by' = 'oauth'
       ) AS has_oauth_credential`,
      [connector.id],
    );
    return Boolean(oauthCheck.rows[0]?.has_oauth_credential);
  }

  async buildOauthTransitionReview(client: PoolClient, human: any, connector: any, lockCredentials = false) {
    const parseJsonArrayStrings = (raw: unknown): string[] => {
      if (Array.isArray(raw)) return raw.filter((s): s is string => typeof s === 'string');
      if (typeof raw === 'string') {
        try {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed)) return parsed.filter((s): s is string => typeof s === 'string');
        } catch {
          return [];
        }
      }
      return [];
    };
    const parseJsonObject = (raw: unknown): Record<string, unknown> => {
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>;
      if (typeof raw === 'string') {
        try {
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
        } catch {
          return {};
        }
      }
      return {};
    };
    const lockClause = lockCredentials ? ' FOR UPDATE' : '';
    const liveCredsRes = await client.query(
      `SELECT id, key_id, label, scopes, narrowed_scopes, transport, metadata, credential_type, created_at, expires_at
         FROM principal_credentials
        WHERE principal_id = $1
          AND revoked_at IS NULL
          AND (expires_at IS NULL OR expires_at > clock_timestamp())
          AND (grace_until IS NULL OR grace_until > clock_timestamp())
        ORDER BY created_at ASC, id ASC${lockClause}`,
      [connector.id],
    );
    const allOauthCredsRes = await client.query(
      `SELECT id, scopes, narrowed_scopes, metadata, created_at
         FROM principal_credentials
        WHERE principal_id = $1
          AND metadata ->> 'issued_by' = 'oauth'
        ORDER BY created_at DESC, id DESC`,
      [connector.id],
    );
    const authReqRes = await client.query(
      `SELECT client_id, granted_scopes
         FROM oauth_authorization_requests
        WHERE connector_principal_id = $1
        ORDER BY decided_at DESC NULLS LAST, created_at DESC
        LIMIT 1`,
      [connector.id],
    );
    const liveReceiptRes = await client.query(
      `SELECT id, narrowed_scopes
         FROM oauth_main_transitions
        WHERE connector_principal_id = $1
          AND withdrawn_at IS NULL
        LIMIT 1`,
      [connector.id],
    );

    let clientId = '';
    for (const row of liveCredsRes.rows) {
      const meta = parseJsonObject(row.metadata);
      if (typeof meta.oauth_client_id === 'string' && meta.oauth_client_id.trim()) {
        clientId = meta.oauth_client_id.trim();
        break;
      }
    }
    if (!clientId) {
      for (const row of allOauthCredsRes.rows) {
        const meta = parseJsonObject(row.metadata);
        if (typeof meta.oauth_client_id === 'string' && meta.oauth_client_id.trim()) {
          clientId = meta.oauth_client_id.trim();
          break;
        }
      }
    }
    if (!clientId && authReqRes.rows[0]?.client_id) {
      clientId = String(authReqRes.rows[0].client_id).trim();
    }
    if (!clientId && typeof connector.display_name === 'string' && connector.display_name.startsWith('OAuth client ')) {
      clientId = connector.display_name.slice('OAuth client '.length).trim();
    }
    if (!clientId && typeof connector.source_tag === 'string' && connector.source_tag.startsWith('oauth:')) {
      clientId = connector.source_tag;
    }

    const consentScopeSet = new Set<string>();
    for (const row of liveCredsRes.rows) {
      const meta = parseJsonObject(row.metadata);
      if (meta.issued_by === 'oauth') {
        for (const s of parseJsonArrayStrings(row.scopes)) consentScopeSet.add(s);
      }
    }
    if (consentScopeSet.size === 0) {
      for (const row of allOauthCredsRes.rows) {
        for (const s of parseJsonArrayStrings(row.scopes)) consentScopeSet.add(s);
      }
    }
    if (consentScopeSet.size === 0) {
      const ownObj = parseJsonObject(connector.own_expression);
      for (const s of parseJsonArrayStrings(ownObj.scopes)) consentScopeSet.add(s);
    }
    const consentScopes = [...consentScopeSet].sort();

    const narrowedSet = new Set<string>();
    for (const row of liveCredsRes.rows) {
      for (const s of parseJsonArrayStrings(row.narrowed_scopes)) narrowedSet.add(s);
    }
    if (liveReceiptRes.rows[0]) {
      for (const s of parseJsonArrayStrings(liveReceiptRes.rows[0].narrowed_scopes)) narrowedSet.add(s);
    }
    const narrowedScopes = [...narrowedSet].sort();

    const roleScopes = scopesForRole(human.role ?? null);
    const accountBaseScopes = delegableScopes(roleScopes).sort();
    const resultingScopes = accountBaseScopes.filter((s) => !narrowedSet.has(s));
    const roleReach: 'orchestrator' | 'agent' =
      (human.role === 'admin' || human.role === 'orchestrator') && resultingScopes.includes('tasks:admin')
        ? 'orchestrator'
        : 'agent';
    const objectReach = 'parent' as const;
    const transport = 'mcp' as const;

    const liveCredentials = liveCredsRes.rows.map((row) => {
      const credScopes = parseJsonArrayStrings(row.scopes).sort();
      // Review 4.1: the approval seeds every non-mcp, non-OAuth key to its
      // stored list (E717) in its transaction, so the review shows each key's
      // narrowing and resulting scopes AFTER that seed, by the seed's own rule.
      const seededNarrowing = mainKeySeedNarrowing(row, human.role ?? null);
      const credNarrowed = (seededNarrowing ?? parseJsonArrayStrings(row.narrowed_scopes)).sort();
      const credNarrowedSet = new Set(credNarrowed);
      return {
        id: String(row.id),
        keyId: row.key_id ? String(row.key_id) : null,
        label: row.label ? String(row.label) : null,
        transport: row.transport ? String(row.transport) : 'mcp',
        scopes: credScopes,
        narrowedScopes: credNarrowed,
        resultingScopes: accountBaseScopes.filter((s) => !credNarrowedSet.has(s)),
        createdAt: row.created_at ? new Date(row.created_at).toISOString() : null,
        expiresAt: row.expires_at ? new Date(row.expires_at).toISOString() : null,
      };
    });
    const credentialIdsAtApproval = liveCredentials.map((c) => c.id);

    const canonicalPayload = JSON.stringify({
      connectorPrincipalId: String(connector.id),
      accountPrincipalId: String(human.id),
      accountRole: human.role ?? null,
      clientId,
      credentialIdsAtApproval,
      liveCredentials: liveCredentials.map((c) => ({
        id: c.id,
        scopes: c.scopes,
        narrowedScopes: c.narrowedScopes,
        transport: c.transport,
      })),
      consentSnapshot: consentScopes,
      narrowedScopes,
      resultingScopes,
      roleReach,
      objectReach,
      transport,
    });
    const reviewToken = `rhot_${sha256Hex(canonicalPayload)}`;

    return {
      connectorId: String(connector.id),
      connectorHandle: String(connector.handle),
      connectorDisplayName: connector.display_name ? String(connector.display_name) : null,
      alreadyAppointed: connector.owner_control_account_id === human.id,
      clientId,
      client: {
        clientId,
        clientName: connector.display_name ? String(connector.display_name) : clientId,
        clientUri: /^https?:\/\//i.test(clientId) ? clientId : null,
      },
      accountPrincipalId: String(human.id),
      accountRole: human.role ? String(human.role) : null,
      account: {
        id: String(human.id),
        handle: String(human.handle),
        displayName: human.display_name ? String(human.display_name) : null,
        role: human.role ? String(human.role) : null,
      },
      liveCredentials,
      credentialIdsAtApproval,
      consentScopes,
      consentSnapshot: consentScopes,
      narrowedScopes,
      accountBaseScopes,
      resultingScopes,
      roleReach,
      objectReach,
      transport,
      reviewToken,
    };
  }

}

export const principalService = new PrincipalService();
