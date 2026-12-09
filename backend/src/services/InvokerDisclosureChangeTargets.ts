/**
 * InvokerDisclosureChangeTargets.ts — the `connector.invoker_disclosure` target
 * of the universal change request (Runner Connector and invoker identity design
 * v0.2, section A-7 and slice S1 of section D, item B2; cards 94da35d1 and
 * 7ad3f3f0; migration 234).
 *
 * What a Connector is told about the person who invoked a run is set per
 * Connector on four `services` columns: the disclosure list of Group ids, the
 * subject mode (pairwise | direct), the handle switch and the push switch.
 * WIDENING them (a Group added, pairwise -> direct, the handle on) is an
 * administrator's act. A non-administrator — the Connector's own owner
 * included — may only FILE this request, on the existing doors (POST
 * /approvals/requests with a login session; POST /delegation/access-requests
 * or MCP relayhall_access_request with a bearer of the owner's Account), naming
 * the Connector by targetId and the settings it asks for:
 *   { groupIds?: uuid[], subjectMode?: 'pairwise'|'direct', handleDisclosed?: boolean, pushEnabled?: boolean }.
 * A Connector of another Account answers 404 TARGET_NOT_FOUND exactly as an
 * absent one (a root or administrator filer reaches every Connector). Only
 * active Groups may be listed; an empty list means "no releasable group
 * context", never "all".
 *
 * DECIDED by an administrator only (root, or an administrator login session,
 * on /approvals with the decision's step-up), and NEVER by its requester:
 * ChangeRequestService.changeDeciderArm refuses the requester's own Account
 * SELF_DECISION_REFUSED (an administrator who filed included — the general
 * stored-session lift of section 5.5 does not apply to this target), and any
 * other non-administrator INVOKER_DISCLOSURE_NEEDS_ADMINISTRATOR.
 *
 * The apply re-reads the Connector under its row lock, refuses a request whose
 * "before" no longer matches (the settings changed since filing) or that names
 * a Group no longer active, writes the four columns and one audit row
 * `service.invoker_disclosure.changed` carrying counts and switches only.
 *
 * The direct doors (A-7 rows 1, 3 and 4: the administrator's widening, the
 * immediate narrowing and the settings read) are PUT and GET
 * /services/:id/invoker-disclosure, in InvokerDisclosureSettingsService.ts.
 */
import { pool } from '../db/connection';
import { ApprovalError } from './ApprovalService';
import { auditService, type AuditActor } from './AuditService';
import { feedActorFields, feedEventService } from './FeedEventService';
import { defineChangeTarget, INVOKER_DISCLOSURE_TARGET } from '../utils/changeTargets';

export { INVOKER_DISCLOSURE_TARGET };
export const INVOKER_DISCLOSURE_NEEDS_ADMINISTRATOR = 'INVOKER_DISCLOSURE_NEEDS_ADMINISTRATOR';
export const INVOKER_DISCLOSURE_CHANGED_AUDIT = 'service.invoker_disclosure.changed';
export const INVOKER_DISCLOSURE_CHANGED_FEED_EVENT = 'service.invoker_disclosure_changed';
/** The same bound as a knowledge source's relevant groups (migration 234 CHECK). */
export const INVOKER_DISCLOSURE_MAX_GROUPS = 64;
export const INVOKER_SUBJECT_MODES = ['pairwise', 'direct'] as const;
export type InvokerSubjectMode = (typeof INVOKER_SUBJECT_MODES)[number];

const SPEC_FIELDS = ['groupIds', 'subjectMode', 'handleDisclosed', 'pushEnabled'] as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const lower = (value: string): string => value.toLowerCase();

type Subject = 'requester' | 'grantee' | 'decider' | 'editor' | 'target';

export interface InvokerDisclosure {
  groupIds: string[];
  subjectMode: InvokerSubjectMode;
  handleDisclosed: boolean;
  pushEnabled: boolean;
}

function refuse(status: number, code: string, message: string, subject: Subject, rule: string, detail: Record<string, unknown> = {}): ApprovalError {
  return new ApprovalError(status, code, message, { kind: 'change', clause: 'runner identity design v0.2 A-7', subject, rule, ...detail });
}

/** The stored settings of one services row. */
export function disclosureOf(row: Record<string, any>): InvokerDisclosure {
  const groups = Array.isArray(row.invoker_disclosure_group_ids) ? row.invoker_disclosure_group_ids.map((g: unknown) => lower(String(g))) : [];
  return {
    groupIds: [...new Set<string>(groups)].sort(),
    subjectMode: row.invoker_subject_mode === 'direct' ? 'direct' : 'pairwise',
    handleDisclosed: row.invoker_handle_disclosed === true,
    pushEnabled: row.invoker_push_enabled !== false,
  };
}

/** What a change widens (A-7 row 1): a Group added, pairwise -> direct, the handle switched on. */
export function disclosureWidenings(before: InvokerDisclosure, after: InvokerDisclosure): string[] {
  const out: string[] = [];
  if (after.groupIds.some((g) => !before.groupIds.includes(g))) out.push('groupAdded');
  if (before.subjectMode === 'pairwise' && after.subjectMode === 'direct') out.push('subjectDirect');
  if (!before.handleDisclosed && after.handleDisclosed) out.push('handleOn');
  return out;
}

/** What a narrowing changes (A-7 row 3), for the audit row and owner notice. */
export function disclosureNarrowings(before: InvokerDisclosure, after: InvokerDisclosure): string[] {
  const out: string[] = [];
  if (before.groupIds.some((g) => !after.groupIds.includes(g))) out.push('groupRemoved');
  if (before.subjectMode === 'direct' && after.subjectMode === 'pairwise') out.push('subjectPairwise');
  if (before.handleDisclosed && !after.handleDisclosed) out.push('handleOff');
  if (before.pushEnabled && !after.pushEnabled) out.push('pushOff');
  return out;
}

/** Resolve the owning human chain-root Account for a Connector inside a transaction. */
export async function resolveConnectorHumanOwnerRoot(
  client: { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> },
  serviceId: string,
): Promise<string | null> {
  const row = (await client.query(
    `WITH RECURSIVE up AS (
       SELECT p.id, p.kind, p.parent_principal_id, 0 AS depth
         FROM services s JOIN principals p ON p.id = s.principal_id WHERE s.id = $1::uuid
       UNION ALL
       SELECT p.id, p.kind, p.parent_principal_id, up.depth + 1
         FROM principals p JOIN up ON p.id = up.parent_principal_id WHERE up.depth < 12
     )
     SELECT id::text AS id, kind FROM up WHERE parent_principal_id IS NULL LIMIT 1`,
    [serviceId],
  )).rows[0];
  if (!row || String(row.kind) !== 'human' || !row.id) return null;
  return lower(String(row.id));
}

/**
 * D-61: emit a Timeline notice to the Connector's owning human Account whenever
 * an administrator widens or narrows its invoker-disclosure settings (counts and
 * switches only, never Group ids).
 */
export async function emitInvokerDisclosureOwnerNotice(
  client: { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> },
  input: {
    serviceId: string;
    ownerPrincipalId: string | null;
    actor: AuditActor;
    door: 'direct' | 'change_request';
    standing: string;
    widens: string[];
    narrows: string[];
    before: InvokerDisclosure;
    after: InvokerDisclosure;
  },
): Promise<void> {
  if (!input.ownerPrincipalId) return;
  if (input.widens.length === 0 && input.narrows.length === 0) return;
  const actorFields = feedActorFields({ principalId: input.actor.principalId ?? null, handle: input.actor.handle ?? null });
  await feedEventService.emit(client, {
    name: INVOKER_DISCLOSURE_CHANGED_FEED_EVENT,
    objectType: 'service',
    objectId: input.serviceId,
    actorPrincipalId: actorFields.actorPrincipalId,
    actorHandle: actorFields.actorHandle,
    ownerPrincipalId: input.ownerPrincipalId,
    payload: {
      door: input.door,
      standing: input.standing,
      widens: input.widens,
      narrows: input.narrows,
      before: disclosureSummary(input.before),
      after: disclosureSummary(input.after),
    },
  });
}

export function sameDisclosure(a: InvokerDisclosure, b: InvokerDisclosure): boolean {
  return a.subjectMode === b.subjectMode && a.handleDisclosed === b.handleDisclosed && a.pushEnabled === b.pushEnabled
    && a.groupIds.length === b.groupIds.length && a.groupIds.every((g, i) => g === b.groupIds[i]);
}

/** The counts and switches an audit row or a fact may carry — never the Group list. */
export function disclosureSummary(d: InvokerDisclosure): Record<string, unknown> {
  return { groupCount: d.groupIds.length, subjectMode: d.subjectMode, handleDisclosed: d.handleDisclosed, pushEnabled: d.pushEnabled };
}

/** The spec: a non-empty subset of { groupIds, subjectMode, handleDisclosed, pushEnabled }. */
function admissibleSpec(change: Record<string, unknown>, subject: Subject): Partial<InvokerDisclosure> {
  const extra = Object.keys(change).filter((key) => !(SPEC_FIELDS as readonly string[]).includes(key)).sort();
  if (extra.length > 0) {
    throw refuse(422, 'INVALID_ACCESS_REQUEST',
      `a ${INVOKER_DISCLOSURE_TARGET} change carries groupIds, subjectMode, handleDisclosed and pushEnabled only (got ${extra.join(', ')})`,
      subject, `the ${INVOKER_DISCLOSURE_TARGET} spec is { groupIds?, subjectMode?, handleDisclosed?, pushEnabled? }`);
  }
  const named = SPEC_FIELDS.filter((key) => change[key] !== undefined);
  if (named.length === 0) {
    throw refuse(422, 'INVALID_ACCESS_REQUEST', `a ${INVOKER_DISCLOSURE_TARGET} change names at least one setting`, subject,
      'the change names what it asks for');
  }
  const out: Partial<InvokerDisclosure> = {};
  if (change.groupIds !== undefined) {
    if (!Array.isArray(change.groupIds) || change.groupIds.length > INVOKER_DISCLOSURE_MAX_GROUPS
      || !change.groupIds.every((g) => typeof g === 'string' && UUID.test(g))) {
      throw refuse(422, 'INVALID_ACCESS_REQUEST', `groupIds is an array of at most ${INVOKER_DISCLOSURE_MAX_GROUPS} Group ids`, subject,
        'the disclosure list is bounded Group ids');
    }
    out.groupIds = [...new Set<string>((change.groupIds as string[]).map(lower))].sort();
  }
  if (change.subjectMode !== undefined) {
    if (!(INVOKER_SUBJECT_MODES as readonly unknown[]).includes(change.subjectMode)) {
      throw refuse(422, 'INVALID_ACCESS_REQUEST', "subjectMode is 'pairwise' or 'direct'", subject, 'the subject mode is pairwise or direct');
    }
    out.subjectMode = change.subjectMode as InvokerSubjectMode;
  }
  for (const key of ['handleDisclosed', 'pushEnabled'] as const) {
    if (change[key] !== undefined) {
      if (typeof change[key] !== 'boolean') {
        throw refuse(422, 'INVALID_ACCESS_REQUEST', `${key} is a boolean`, subject, 'the switches are booleans');
      }
      out[key] = change[key] as boolean;
    }
  }
  return out;
}

/** Only active Groups may be listed (A-7 constraints); an unknown, inactive or non-Group id is refused alike. */
export async function assertActiveGroups(q: { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> },
  groupIds: string[], subject: Subject, beforeGroupIds?: readonly string[]): Promise<void> {
  if (groupIds.length === 0) return;
  const found = new Set((await q.query(
    `SELECT p.id::text AS id FROM principals p JOIN groups g ON g.id = p.id
      WHERE p.id = ANY($1::uuid[]) AND p.kind = 'group' AND p.status = 'active'`, [groupIds])).rows.map((r: any) => lower(String(r.id))));
  const missing = groupIds.filter((g) => !found.has(g));
  if (missing.length > 0) {
    const beforeSet = beforeGroupIds ? new Set(beforeGroupIds.map(lower)) : null;
    const keptInactive = beforeSet ? missing.filter((g) => beforeSet.has(g)) : [];
    if (keptInactive.length > 0) {
      throw refuse(422, 'INVOKER_DISCLOSURE_GROUP_INVALID',
        'a previously listed Group is no longer active; remove it too so every remaining Group is active',
        subject, 'only active Groups may be listed',
        { invalidCount: missing.length, keptInactiveCount: keptInactive.length });
    }
    throw refuse(422, 'INVOKER_DISCLOSURE_GROUP_INVALID', 'every listed Group is an active Group', subject,
      'only active Groups may be listed', { invalidCount: missing.length });
  }
}

/** The Connector named, when the filer's Account owns it (root and administrators reach every one); else the same 404 as an absent one. */
async function connectorFor(ctx: { accountId: string; tier: string }, targetId: unknown): Promise<Record<string, any>> {
  const notFound = () => refuse(404, 'TARGET_NOT_FOUND', 'targetId resolves to no Connector available to you', 'target',
    `a ${INVOKER_DISCLOSURE_TARGET} change names a Connector of your own Account`);
  if (typeof targetId !== 'string' || !UUID.test(targetId)) throw notFound();
  const row = (await pool.query(
    `WITH RECURSIVE up AS (
       SELECT p.id, p.parent_principal_id, 0 AS depth FROM services s JOIN principals p ON p.id = s.principal_id WHERE s.id = $1::uuid
       UNION ALL
       SELECT p.id, p.parent_principal_id, up.depth + 1 FROM principals p JOIN up ON p.id = up.parent_principal_id WHERE up.depth < 12
     )
     SELECT s.id::text AS id, s.slug, s.kind, s.status, s.invoker_disclosure_group_ids, s.invoker_subject_mode,
            s.invoker_handle_disclosed, s.invoker_push_enabled,
            (SELECT up.id::text FROM up WHERE up.parent_principal_id IS NULL LIMIT 1) AS owner_root
       FROM services s WHERE s.id = $1::uuid AND s.kind = 'connector'`, [targetId])).rows[0];
  const reachesAll = ctx.tier === 'root' || ctx.tier === 'administrator';
  if (!row || (!reachesAll && (!row.owner_root || lower(String(row.owner_root)) !== lower(ctx.accountId)))) throw notFound();
  if (row.status === 'retired') {
    throw refuse(409, 'TARGET_NOT_ACTIVE', 'the Connector is retired: what it is told is no longer changed', 'target', 'the Connector is not retired');
  }
  return row;
}

async function resolveDisclosure({ input, change, ctx }: { input: any; change: Record<string, unknown>; ctx: any }) {
  const spec = admissibleSpec(change, 'requester');
  const connector = await connectorFor({ accountId: String(ctx.accountId), tier: String(ctx.tier) }, input.targetId);
  const before = disclosureOf(connector);
  const requested: InvokerDisclosure = { ...before, ...spec };
  if (sameDisclosure(before, requested)) {
    throw refuse(422, 'INVALID_ACCESS_REQUEST', 'the request asks for the settings the Connector already has', 'requester',
      'a change changes something');
  }
  await assertActiveGroups(pool, requested.groupIds, 'requester', before.groupIds);
  const id = lower(String(connector.id));
  return {
    targetType: INVOKER_DISCLOSURE_TARGET, targetId: id, targetObjects: null, grantee: null,
    before, requested,
    // One open request per Connector.
    objects: [{ objectId: `service:${id}:invoker_disclosure`, ownerIds: [] }],
    scope: { projectIds: [], reportIds: [], groupIds: [] }, lifetime: null,
    subject: `${INVOKER_DISCLOSURE_TARGET} for ${String(connector.slug)}`,
    facts: {
      serviceId: id, slug: String(connector.slug),
      before: disclosureSummary(before), requested: disclosureSummary(requested),
      widens: disclosureWidenings(before, requested),
    },
  };
}

async function staleDisclosure(client: any, row: any, spec: Record<string, any>): Promise<string | null> {
  const current = (await client.query(
    `SELECT kind, status, invoker_disclosure_group_ids, invoker_subject_mode, invoker_handle_disclosed, invoker_push_enabled
       FROM services WHERE id = $1::uuid`, [String(row.target_id)])).rows[0];
  if (!current || current.kind !== 'connector') return 'the Connector no longer exists';
  if (current.status === 'retired') return 'the Connector is retired';
  const before = spec?.before as InvokerDisclosure | undefined;
  if (before && !sameDisclosure(disclosureOf(current), disclosureOf({
    invoker_disclosure_group_ids: before.groupIds, invoker_subject_mode: before.subjectMode,
    invoker_handle_disclosed: before.handleDisclosed, invoker_push_enabled: before.pushEnabled,
  }))) {
    return "the Connector's disclosure settings changed since the request was filed";
  }
  return null;
}

async function applyDisclosure(client: any, row: any, approved: Record<string, any>, input: any, actor: AuditActor) {
  const serviceId = String(row.target_id);
  const locked = (await client.query(
    `SELECT id, kind, status, invoker_disclosure_group_ids, invoker_subject_mode, invoker_handle_disclosed, invoker_push_enabled
       FROM services WHERE id = $1::uuid FOR UPDATE`, [serviceId])).rows[0];
  if (!locked || locked.kind !== 'connector' || locked.status === 'retired') {
    throw refuse(409, 'TARGET_NOT_ACTIVE', 'the Connector is no longer an active Connector', 'target', 'the Connector is active at decide');
  }
  const before = disclosureOf(locked);
  if (
    !approved
    || !Array.isArray(approved.groupIds)
    || approved.groupIds.length > INVOKER_DISCLOSURE_MAX_GROUPS
    || !approved.groupIds.every((g: unknown) => typeof g === 'string' && UUID.test(g))
    || !(INVOKER_SUBJECT_MODES as readonly unknown[]).includes(approved.subjectMode)
    || typeof approved.handleDisclosed !== 'boolean'
    || typeof approved.pushEnabled !== 'boolean'
  ) {
    throw refuse(
      422,
      'INVALID_ACCESS_REQUEST',
      'the approved disclosure spec is incomplete; file a new request with all disclosure fields',
      'decider',
      'an approved disclosure change carries groupIds, subjectMode, handleDisclosed and pushEnabled',
    );
  }
  const after: InvokerDisclosure = {
    groupIds: [...new Set<string>((approved.groupIds as string[]).map((g) => lower(g)))].sort(),
    subjectMode: approved.subjectMode as InvokerSubjectMode,
    handleDisclosed: approved.handleDisclosed,
    pushEnabled: approved.pushEnabled,
  };
  await assertActiveGroups(client, after.groupIds, 'decider');
  await client.query(
    `UPDATE services SET invoker_disclosure_group_ids = $2::uuid[], invoker_subject_mode = $3,
            invoker_handle_disclosed = $4, invoker_push_enabled = $5
      WHERE id = $1::uuid`,
    [serviceId, after.groupIds, after.subjectMode, after.handleDisclosed, after.pushEnabled]);
  const widens = disclosureWidenings(before, after);
  const narrows = disclosureNarrowings(before, after);
  await auditService.record({
    action: INVOKER_DISCLOSURE_CHANGED_AUDIT, actor, resourceType: 'service', resourceId: serviceId,
    metadata: {
      door: 'change_request', approvalId: String(row.id), deciderStanding: input.deciderStanding ?? null,
      widens, narrows, before: disclosureSummary(before), after: disclosureSummary(after),
    },
  }, client);
  const ownerRootId = await resolveConnectorHumanOwnerRoot(client, serviceId);
  await emitInvokerDisclosureOwnerNotice(client, {
    serviceId,
    ownerPrincipalId: ownerRootId,
    actor,
    door: 'change_request',
    standing: String(input.deciderStanding ?? 'administrator'),
    widens,
    narrows,
    before,
    after,
  });
  return {
    after: { ...after },
    effect: { serviceId, widens },
    revertAt: null,
  };
}

defineChangeTarget({
  type: INVOKER_DISCLOSURE_TARGET, family: 'service', actIds: [], filerTier: 'user',
  decider: {
    tier: 'administrator',
    rule: 'Root, or an administrator signed in to the dashboard, with step-up. The request is never decided by its requester, and a non-administrator (the Connector owner included) does not decide it.',
  },
  storedSession: true, objectType: 'service', fields: ['groupIds', 'subjectMode', 'handleDisclosed', 'pushEnabled', 'reason'],
  narrowableFields: [],
  selfDecision: { mode: 'admin_step_up_only', caseC: 'none' }, built: true,
  summary: 'Change what a Connector is told about the person who invoked a run',
  resolve: resolveDisclosure, stale: staleDisclosure, apply: applyDisclosure,
});
