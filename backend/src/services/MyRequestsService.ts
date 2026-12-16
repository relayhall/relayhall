/**
 * MY REQUESTS — the chain read (design "My requests + approve several with one
 * sign-in" v0.2, sections 2, 3.1 and 3.3; card aa3f2a58, slices S1 and S4).
 *
 * THE RULE. A row is listed iff its requester is the viewer or a descendant of
 * the viewer by `parent_principal_id` (an Account, its Connectors, their
 * Agents), evaluated live at read time through `approvalSubtreeCondition` —
 * the same text the approvals self-scope uses. Nothing else: an administrator
 * session, root, the scoped-decider arm and the Tool-manager arm add NOTHING
 * here (their wider view stays on Approvals).
 *
 * CONCEALMENT. The page carries no count, total or hint of hidden rows. Every
 * filter value is validated by grammar (`parseMyRequestsQuery`); a `filedBy`
 * principal outside the chain narrows to the same empty page, byte for byte,
 * as an id that does not exist. A cursor is only a keyset (time, id): the chain
 * condition is applied again on every page, so a cursor from one viewer gives
 * another viewer only its own rows.
 *
 * THE ROW is the REQUESTER projection: a change through
 * `changeRecordForRequester` (never the decider, never the relationship diff);
 * `forWhom` only from the projected grantee (a legacy grantee's handle only
 * when the grantee is the viewer itself); `refs` titles only where the viewer
 * reads the object (never the decider's exemption of the hub). Whether the
 * viewer may decide is the decide route's own rule (`approvalDeciderStanding`
 * / `changeRequestService.decidability`), as on the hub; the row carries no
 * decision control.
 *
 * NOTHING HERE WRITES.
 */
import { pool } from '../db/connection';
import type { AuthorizationActor } from './AuthorizationService';
import { authorizationRepository } from './AuthorizationRepository';
import {
  approvalService, APPROVAL_KINDS, type ApprovalKind, type ApprovalRecord, type ChainRequester,
} from './ApprovalService';
import { changeDiff, changeRecordForRequester, changeRequestService } from './ChangeRequestService';
import { approvalDeciderStanding, decidersRule } from './ApprovalHubService';
import { CHANGE_TARGET_TYPES } from '../utils/changeTargets';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const MY_REQUEST_STATUSES = ['open', 'pending', 'approved', 'collected', 'denied', 'lapsed', 'fulfilled', 'all'] as const;
export type MyRequestStatus = (typeof MY_REQUEST_STATUSES)[number];
export const MY_REQUEST_FILED_BY = ['me', 'connectors', 'agents'] as const;
export const MY_REQUEST_NEEDS = ['someone-else', 'me'] as const;
export const MY_REQUEST_QUERY_KEYS = ['view', 'status', 'kind', 'targetType', 'filedBy', 'needs', 'limit', 'cursor'] as const;
export const MY_REQUEST_LIMIT_DEFAULT = 50;
export const MY_REQUEST_LIMIT_MAX = 100;
export const MY_REQUEST_SUBTREE_LIMIT_DEFAULT = 200;
export const MY_REQUEST_NEEDS_MAX_SCAN_BATCHES = 10;
/** The kinds a collect follows an approval for (design section 1.1). */
const COLLECT_TARGETS = new Set(['credential.issue']);

export interface MyRequestsQuery {
  status: MyRequestStatus;
  kind?: ApprovalKind;
  targetType?: string;
  filedBy?: 'me' | 'connectors' | 'agents' | { principalId: string };
  needs?: 'someone-else' | 'me';
  limit: number;
  cursor?: { at: string; id: string } | null;
}

export type MyRequestsParse = { ok: true; query: MyRequestsQuery } | { ok: false; message: string };

const CURSOR_AT = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d{1,6})?([+-]\d{2}(:?\d{2})?|Z)$/;

export function encodeMyRequestsCursor(at: string, id: string): string {
  return Buffer.from(`${at}|${id.toLowerCase()}`, 'utf8').toString('base64url');
}

export function decodeMyRequestsCursor(value: string): { at: string; id: string } | null {
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(value)) return null;
  const text = Buffer.from(value, 'base64url').toString('utf8');
  const [at, id, ...rest] = text.split('|');
  if (rest.length > 0 || !at || !id || !CURSOR_AT.test(at) || !UUID_PATTERN.test(id) || !Number.isFinite(Date.parse(at.replace(' ', 'T')))) return null;
  return { at, id: id.toLowerCase() };
}

/** Grammar of `GET /approvals?view=mine` (section 3.1): anything outside it is refused, never a wider list. */
export function parseMyRequestsQuery(raw: Record<string, unknown>): MyRequestsParse {
  const unknown = Object.keys(raw).filter((key) => !(MY_REQUEST_QUERY_KEYS as readonly string[]).includes(key)).sort();
  if (unknown.length > 0) return { ok: false, message: `view=mine takes only ${MY_REQUEST_QUERY_KEYS.join(', ')}` };
  const one = (key: string): string | undefined | null => {
    const value = raw[key];
    if (value === undefined) return undefined;
    return typeof value === 'string' ? value : null;
  };
  const status = one('status');
  if (status === null || (status !== undefined && !(MY_REQUEST_STATUSES as readonly string[]).includes(status))) {
    return { ok: false, message: `status must be one of ${MY_REQUEST_STATUSES.join(', ')}` };
  }
  const kind = one('kind');
  if (kind === null || (kind !== undefined && !(APPROVAL_KINDS as readonly string[]).includes(kind))) {
    return { ok: false, message: `kind must be one of ${APPROVAL_KINDS.join(', ')}` };
  }
  const targetType = one('targetType');
  if (targetType === null || (targetType !== undefined && !(CHANGE_TARGET_TYPES as readonly string[]).includes(targetType))) {
    return { ok: false, message: 'targetType must be a change target type' };
  }
  if (targetType !== undefined && kind !== undefined && kind !== 'change') {
    return { ok: false, message: 'targetType goes with kind change only' };
  }
  const filedByRaw = one('filedBy');
  let filedBy: MyRequestsQuery['filedBy'];
  if (filedByRaw === null) return { ok: false, message: 'filedBy must be me, connectors, agents or a principal id' };
  if (filedByRaw !== undefined) {
    if ((MY_REQUEST_FILED_BY as readonly string[]).includes(filedByRaw)) filedBy = filedByRaw as 'me' | 'connectors' | 'agents';
    else if (UUID_PATTERN.test(filedByRaw)) filedBy = { principalId: filedByRaw.toLowerCase() };
    else return { ok: false, message: 'filedBy must be me, connectors, agents or a principal id' };
  }
  const needs = one('needs');
  if (needs === null || (needs !== undefined && !(MY_REQUEST_NEEDS as readonly string[]).includes(needs))) {
    return { ok: false, message: `needs must be one of ${MY_REQUEST_NEEDS.join(', ')}` };
  }
  if (needs !== undefined && status !== undefined && !['open', 'pending', 'all'].includes(status)) {
    return { ok: false, message: 'needs lists pending requests: status must be open, pending or all with it' };
  }
  const limitRaw = one('limit');
  let limit = MY_REQUEST_LIMIT_DEFAULT;
  if (limitRaw === null) return { ok: false, message: `limit must be an integer 1-${MY_REQUEST_LIMIT_MAX}` };
  if (limitRaw !== undefined) {
    if (!/^[1-9][0-9]{0,2}$/.test(limitRaw) || Number(limitRaw) > MY_REQUEST_LIMIT_MAX) {
      return { ok: false, message: `limit must be an integer 1-${MY_REQUEST_LIMIT_MAX}` };
    }
    limit = Number(limitRaw);
  }
  const cursorRaw = one('cursor');
  let cursor: MyRequestsQuery['cursor'] = null;
  if (cursorRaw === null) return { ok: false, message: 'cursor must be the nextCursor of a previous page' };
  if (cursorRaw !== undefined) {
    cursor = decodeMyRequestsCursor(cursorRaw);
    if (!cursor) return { ok: false, message: 'cursor must be the nextCursor of a previous page' };
  }
  return {
    ok: true,
    query: {
      status: (status ?? 'open') as MyRequestStatus,
      ...(kind !== undefined ? { kind: kind as ApprovalKind } : {}),
      ...(targetType !== undefined ? { targetType } : {}),
      ...(filedBy !== undefined ? { filedBy } : {}),
      ...(needs !== undefined ? { needs: needs as 'someone-else' | 'me' } : {}),
      limit,
      cursor,
    },
  };
}

/** Validate optional `limit` (1..200, default 200) and `cursor` for bearer `scope=subtree` reads. */
export function parseSubtreePaginationQuery(
  raw: Record<string, unknown>,
): { ok: true; limit: number; cursor: { at: string; id: string } | null } | { ok: false; message: string } {
  const one = (key: string): string | undefined | null => {
    const value = raw[key];
    if (value === undefined) return undefined;
    if (typeof value !== 'string') return null;
    return value;
  };
  const limitRaw = one('limit');
  let limit = MY_REQUEST_SUBTREE_LIMIT_DEFAULT;
  if (limitRaw !== undefined) {
    if (limitRaw === null || !/^[1-9][0-9]*$/.test(limitRaw)) {
      return { ok: false, message: `limit must be a whole number between 1 and ${MY_REQUEST_SUBTREE_LIMIT_DEFAULT}` };
    }
    const parsed = Number(limitRaw);
    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MY_REQUEST_SUBTREE_LIMIT_DEFAULT) {
      return { ok: false, message: `limit must be between 1 and ${MY_REQUEST_SUBTREE_LIMIT_DEFAULT}` };
    }
    limit = parsed;
  }
  const cursorRaw = one('cursor');
  let cursor: { at: string; id: string } | null = null;
  if (cursorRaw !== undefined) {
    if (cursorRaw === null || cursorRaw.length === 0) return { ok: false, message: 'cursor is not valid' };
    cursor = decodeMyRequestsCursor(cursorRaw);
    if (!cursor) return { ok: false, message: 'cursor is not valid' };
  }
  return { ok: true, limit, cursor };
}

/** Who reads: a person's session (decides per the route's rule) or a bearer (decides nothing). */
export interface MyRequestsViewer {
  principalId: string;
  handle: string | null;
  actor: AuthorizationActor;
  /** null for a bearer: it decides nothing, and its rows carry no decidableByYou / openIn. */
  decider: {
    isRoot: boolean;
    administratorOk: boolean;
    authMethod: string | null;
    scopes?: string[] | null;
    actorRole?: string | null;
    principalKind?: string | null;
  } | null;
}

export interface MyRequestRef { id: string; title: string | null }

export interface MyRequestItem {
  id: string;
  kind: ApprovalKind;
  targetType: string | null;
  summary: string;
  filedBy: { principalId: string; handle: string | null; layer: 'account' | 'connector' | 'agent';
    viaConnector?: { principalId: string; handle: string | null } };
  forWhom: { principalId: string; handle: string | null } | null;
  status: ApprovalRecord['status'];
  statusReason: string | null;
  reason: string | null;
  requestedAt: string;
  lapsesAt: string | null;
  decidedAt: string | null;
  deciders: { rule: string };
  decidableByYou?: boolean;
  needsSomeoneElse: boolean;
  collect: { required: boolean; expiresAt: string | null; collectedAt: string | null } | null;
  refs: { task: MyRequestRef | null; phase: MyRequestRef | null; project: MyRequestRef | null };
  fieldDiff: Array<{ field: string; before: unknown; after: unknown }>;
  withdrawable: boolean;
  openIn?: string | null;
}

type ChainRecord = ApprovalRecord & ChainRequester;

const list = (values: unknown): string => (Array.isArray(values) && values.length > 0 ? values.map(String).join(', ') : 'no scopes');

/** The server's one sentence of what a request asks (section 3.1 `summary`). */
export function myRequestSummary(record: ApprovalRecord): string {
  const kind = record.kind ?? 'agent-mint';
  if (kind === 'agent-mint') return `An Agent for a task, with ${list(record.requestedScopes)}`;
  if (kind === 'credential') {
    const pin = record.accessRequest?.requestedTransport;
    return `A new credential with ${list(record.requestedScopes)}${pin ? ` (transport ${pin})` : ''}`;
  }
  if (kind === 'authority-edit') {
    const added = (record.authorityEdit?.requested as { addScopes?: unknown } | undefined)?.addScopes ?? record.requestedScopes;
    return `Add ${list(added)} to the filing credential`;
  }
  if (kind === 'grant') {
    const rules = (record.requestedRules ?? []).map((rule) => `${rule.verbs.join('/')} on ${rule.selectorForm === 'all-of-type'
      ? `every ${rule.resourceType}` : `${rule.selectorIds.length} ${rule.resourceType}${rule.selectorIds.length === 1 ? '' : 's'}`}`);
    return `Grant rows on the Account: ${rules.length > 0 ? rules.join('; ') : 'none'}`;
  }
  const change = record.change;
  const targetType = change?.targetType ?? 'change';
  const requested = (change?.spec.requested ?? {}) as Record<string, unknown>;
  if (change?.bulkMode) return `Bulk change ${targetType} over ${change.bulkTargetCount ?? 'several'} objects`;
  if (targetType === 'identity.role' && typeof requested.role === 'string') return `Role change to ${requested.role}`;
  if (targetType === 'warrant.create') return `A new Warrant${typeof requested.name === 'string' ? ` "${requested.name}"` : ''}`;
  if (targetType === 'credential.issue') return `A credential for a Connector, with ${list(requested.scopes)}`;
  if (targetType === 'credential.scopes') return `Credential scopes set to ${list(requested.scopes)}`;
  return `Change request: ${targetType}`;
}

function layerOf(record: ChainRecord): MyRequestItem['filedBy'] {
  const layer: 'account' | 'connector' | 'agent' = record.requesterKind === 'human'
    ? 'account' : record.requesterKind === 'agent' ? 'agent' : 'connector';
  return {
    principalId: record.requesterPrincipalId,
    handle: record.requesterHandle,
    layer,
    ...(layer === 'agent' && record.requesterParentId
      ? { viaConnector: { principalId: record.requesterParentId, handle: record.requesterParentHandle } } : {}),
  };
}

function uniqueIds(values: Array<string | null | undefined>): string[] {
  return [...new Set(values.filter((value): value is string => typeof value === 'string' && UUID_PATTERN.test(value)).map((v) => v.toLowerCase()))];
}

/** Build the requester-projection rows for `viewer` (section 3.1). */
export async function myRequestItems(viewer: MyRequestsViewer, records: ChainRecord[]): Promise<MyRequestItem[]> {
  const projected = records.map((record) => ({ raw: record, view: (record.kind === 'change' ? changeRecordForRequester(record) : record) as ChainRecord }));
  const lowerSet = (ids: Set<string>): Set<string> => new Set([...ids].map((id) => id.toLowerCase()));
  const taskIdOf = (r: ApprovalRecord): string | null => r.targetTaskId ?? r.accessRequest?.relatedTaskId ?? r.change?.relatedTaskId ?? null;
  const taskIds = uniqueIds(projected.map(({ view }) => taskIdOf(view)));
  const [tasks, readableTasks] = await Promise.all([
    taskIds.length > 0
      ? pool.query(`SELECT id::text AS id, title, project_id::text AS project_id, phase_id::text AS phase_id FROM tasks WHERE id = ANY($1::uuid[])`, [taskIds]).then((r) => r.rows)
      : Promise.resolve([]),
    taskIds.length > 0
      ? authorizationRepository.authorizedIds(viewer.actor, 'task', taskIds, 'read').then(lowerSet)
      : Promise.resolve(new Set<string>()),
  ]);
  const taskById = new Map<string, any>(tasks.map((row: any) => [String(row.id).toLowerCase(), row]));
  const readableTaskOf = (r: ApprovalRecord): any | null => {
    const key = String(taskIdOf(r) ?? '').toLowerCase();
    return key && readableTasks.has(key) ? taskById.get(key) ?? null : null;
  };
  // V-201 N1: never derive parent phase/project IDs from a Task or Phase the viewer cannot read.
  const phaseIdOf = (r: ApprovalRecord): string | null => r.accessRequest?.relatedPhaseId ?? r.change?.relatedPhaseId
    ?? readableTaskOf(r)?.phase_id ?? null;
  const phaseIds = uniqueIds(projected.map(({ view }) => phaseIdOf(view)));
  const [phases, readablePhases] = await Promise.all([
    phaseIds.length > 0
      ? pool.query(`SELECT id::text AS id, name, project_id::text AS project_id FROM phases WHERE id = ANY($1::uuid[])`, [phaseIds]).then((r) => r.rows)
      : Promise.resolve([]),
    phaseIds.length > 0
      ? authorizationRepository.authorizedIds(viewer.actor, 'phase', phaseIds, 'read').then(lowerSet)
      : Promise.resolve(new Set<string>()),
  ]);
  const phaseById = new Map<string, any>(phases.map((row: any) => [String(row.id).toLowerCase(), row]));
  const readablePhaseOf = (r: ApprovalRecord): any | null => {
    const key = String(phaseIdOf(r) ?? '').toLowerCase();
    return key && readablePhases.has(key) ? phaseById.get(key) ?? null : null;
  };
  const projectIdOf = (r: ApprovalRecord): string | null => readableTaskOf(r)?.project_id
    ?? readablePhaseOf(r)?.project_id ?? null;
  const projectIds = uniqueIds(projected.map(({ view }) => projectIdOf(view)));
  const [projects, readableProjects] = await Promise.all([
    projectIds.length > 0
      ? pool.query(`SELECT id::text AS id, name FROM projects WHERE id = ANY($1::uuid[])`, [projectIds]).then((r) => r.rows)
      : Promise.resolve([]),
    projectIds.length > 0
      ? authorizationRepository.authorizedIds(viewer.actor, 'project', projectIds, 'read').then(lowerSet)
      : Promise.resolve(new Set<string>()),
  ]);
  const projectById = new Map<string, any>(projects.map((row: any) => [String(row.id).toLowerCase(), row]));
  const ref = (id: string | null, readable: Set<string>, title: (key: string) => string | null): MyRequestRef | null => {
    if (!id) return null;
    const key = id.toLowerCase();
    return { id: key, title: readable.has(key) ? title(key) : null };
  };
  const live = viewer.decider ? await approvalService.deciderLive(viewer.principalId) : false;
  const items: MyRequestItem[] = [];
  for (const { raw, view } of projected) {
    const kind = (view.kind ?? 'agent-mint') as ApprovalKind;
    const targetType = kind === 'change' ? view.change?.targetType ?? null : null;
    let decidable = false;
    if (viewer.decider && view.status === 'pending') {
      const standing = kind === 'change'
        ? (await changeRequestService.decidability(pool, {
          principalId: viewer.principalId, isRoot: viewer.decider.isRoot, administratorOk: viewer.decider.administratorOk,
          authMethod: viewer.decider.authMethod,
        }, raw)).standing
        : approvalDeciderStanding({
          principalId: viewer.principalId,
          isRoot: viewer.decider.isRoot,
          administratorOk: viewer.decider.administratorOk,
          actorRole: viewer.decider.actorRole,
          scopes: viewer.decider.scopes,
          authMethod: viewer.decider.authMethod,
          principalKind: viewer.decider.principalKind,
        }, kind, targetType, kind === 'authority-edit' ? { record: raw, ownsSubtree: true } : undefined);
      decidable = standing !== null && standing !== undefined && live;
    }
    // forWhom: the requester projection's grantee only. A change carries its
    // projected grantee; a legacy grantee (always the chain-root Account) is
    // named by handle only when it is the viewer itself.
    let forWhom: MyRequestItem['forWhom'] = null;
    if (kind === 'change' && view.change?.granteePrincipalId) {
      forWhom = { principalId: view.change.granteePrincipalId, handle: view.change.granteeHandle ?? null };
    } else if (kind === 'change' && view.change?.targetId && view.change.targetType.startsWith('identity.')) {
      // An identity change is for the principal it changes (its target), named by handle only when it is the viewer.
      const target = view.change.targetId;
      forWhom = { principalId: target, handle: target.toLowerCase() === viewer.principalId.toLowerCase() ? viewer.handle : null };
    } else if (kind !== 'change' && kind !== 'agent-mint' && view.accessRequest?.granteePrincipalId) {
      const grantee = view.accessRequest.granteePrincipalId;
      forWhom = { principalId: grantee, handle: grantee.toLowerCase() === viewer.principalId.toLowerCase() ? viewer.handle : null };
    }
    const collects = kind === 'credential' || kind === 'agent-mint' || (kind === 'change' && COLLECT_TARGETS.has(targetType ?? ''));
    let fieldDiff: MyRequestItem['fieldDiff'] = [];
    if (kind === 'change' && view.change && !view.change.bulkMode) {
      const spec = (view.change.spec.approved ?? view.change.spec.requested ?? {}) as Record<string, unknown>;
      const before = (view.change.spec.before ?? {}) as Record<string, unknown>;
      fieldDiff = changeDiff(view.change.targetType, before, { ...before, ...spec }, spec, null, view.change.targetId, null).fields;
    } else if (kind === 'authority-edit' && view.authorityEdit) {
      fieldDiff = view.authorityEdit.diff;
    }
    const taskId = taskIdOf(view);
    const phaseId = phaseIdOf(view);
    const projectId = projectIdOf(view);
    const pending = view.status === 'pending';
    items.push({
      id: view.id,
      kind,
      targetType,
      summary: myRequestSummary(view),
      filedBy: layerOf(view),
      forWhom,
      status: view.status,
      statusReason: view.lapseReason ?? view.denialReason ?? null,
      reason: (kind === 'change' ? view.change?.reason : view.accessRequest?.reason) ?? null,
      requestedAt: view.requestedAt,
      lapsesAt: pending ? view.pendingExpiresAt : null,
      decidedAt: view.decidedAt,
      deciders: { rule: decidersRule(kind, targetType) },
      ...(viewer.decider ? { decidableByYou: decidable } : {}),
      needsSomeoneElse: pending && !decidable,
      collect: collects ? { required: true, expiresAt: view.collectExpiresAt, collectedAt: view.collectedAt } : null,
      refs: {
        task: ref(taskId, readableTasks, (key) => (taskById.has(key) ? String(taskById.get(key).title) : null)),
        phase: ref(phaseId, readablePhases, (key) => (phaseById.has(key) ? String(phaseById.get(key).name) : null)),
        project: ref(projectId, readableProjects, (key) => (projectById.has(key) ? String(projectById.get(key).name) : null)),
      },
      fieldDiff,
      withdrawable: pending && kind !== 'agent-mint' && view.requesterPrincipalId.toLowerCase() === viewer.principalId.toLowerCase(),
      ...(viewer.decider ? { openIn: decidable ? `/approvals/${view.id}` : null } : {}),
    });
  }
  return items;
}

const SCAN_BATCH = 100;

/**
 * One page of the chain for `viewer`. `needs` is decided per row by the
 * decide route's own rule, so those pages scan the pending rows in lapse order
 * until the page is full; every other page is one keyset query.
 */
export async function listMyRequests(
  viewer: MyRequestsViewer,
  query: MyRequestsQuery,
  options?: { scanBatchSize?: number; maxScanBatches?: number },
): Promise<{ approvals: MyRequestItem[]; nextCursor: string | null }> {
  const keyOf = (record: ChainRecord, lapses: boolean): string => encodeMyRequestsCursor(
    lapses ? record.chainPendingExpiresAtText : record.chainRequestedAtText, record.id);
  const base = {
    kind: query.kind, targetType: query.targetType, filedBy: query.filedBy,
  };
  if (!query.needs) {
    const rows = await approvalService.listChain(viewer.principalId, {
      ...base, status: query.status, order: 'requested', after: query.cursor ?? null, limit: query.limit + 1,
    });
    const page = rows.slice(0, query.limit);
    const items = await myRequestItems(viewer, page);
    return { approvals: items, nextCursor: rows.length > query.limit ? keyOf(page[page.length - 1], false) : null };
  }
  const batchSize = Math.max(1, Math.min(options?.scanBatchSize ?? SCAN_BATCH, SCAN_BATCH));
  const maxBatches = Math.max(1, options?.maxScanBatches ?? MY_REQUEST_NEEDS_MAX_SCAN_BATCHES);
  const wanted = query.needs === 'someone-else' ? false : true;
  const kept: Array<{ record: ChainRecord; item: MyRequestItem }> = [];
  let after = query.cursor ?? null;
  let batches = 0;
  let reachedEnd = false;
  let lastScanned: ChainRecord | null = null;
  // V-201 N2: bound the `needs` scan per request so skew toward the other arm cannot spin unboundedly.
  while (batches < maxBatches) {
    const rows = await approvalService.listChain(viewer.principalId, {
      ...base, status: 'pending', order: 'lapses', after, limit: batchSize,
    });
    batches += 1;
    if (rows.length === 0) {
      reachedEnd = true;
      break;
    }
    const items = await myRequestItems(viewer, rows);
    rows.forEach((record, index) => {
      if ((items[index].decidableByYou === true) === wanted) kept.push({ record, item: items[index] });
    });
    lastScanned = rows[rows.length - 1];
    if (kept.length > query.limit) break;
    if (rows.length < batchSize) {
      reachedEnd = true;
      break;
    }
    after = { at: lastScanned.chainPendingExpiresAtText, id: lastScanned.id };
  }
  const page = kept.slice(0, query.limit);
  const nextCursor = kept.length > query.limit
    ? keyOf(page[page.length - 1].record, true)
    : (!reachedEnd && lastScanned ? keyOf(lastScanned, true) : null);
  return {
    approvals: page.map(({ item }) => item),
    nextCursor,
  };
}
