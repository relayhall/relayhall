/**
 * The CLI hand-off act registry (CLI step-up design §5, slice CS-2).
 *
 * A CLOSED, code-reviewed table: the only requests a CLI hand-off can carry.
 * Each row names its registry name, the HTTP method and route template, the
 * step-up binding `(action, targetId)` the act's own handler consumes, a pure
 * `targetId` function computed from the stored request through the same
 * decoding the handler applies, the body fields the CLI may send at start,
 * the fields only the browser page may add (§6.4), and the page renderer key.
 *
 * v1 rows are EXACTLY §5's: E550's acts (approval approve/deny, grant revoke
 * single and bulk), E549's knowledge source registration, the existing CLI
 * shared-writer verbs (ruling R8), and the approvals read hand-off (C2b,
 * ruling R3). Every act in §5's "not rows" table (Warrant acts, Charter
 * approval, ownership and Group manager acts, plugin administration,
 * review-release, repository-map declarations, certificate replacement, the
 * agent-mint session arm, credential reveal) is ABSENT and becomes a row only
 * by its own owner ruling (R4). A request matching no row is refused 422
 * `HANDOFF_ACT_UNKNOWN`.
 */
import { bulkRevokeIdSetHash, BULK_REVOKE_STEP_UP_ACTION } from '../services/GrantBulkRevokeService';
import { normalizeFingerprint } from '../services/KnowledgeSourceRegistration';
import { SHARED_WRITER_STEP_UP_ACTIONS, canonicalAccountId } from '../services/KnowledgeSharedWriterService';
import { DECISION_STEP_UP_ACTION } from './decisionEvidence';
import { normalizeHandoffPath } from './cliHandoffPaths';

export { normalizeHandoffPath, readHandoffAdmits } from './cliHandoffPaths';

/** §5: every act body is at most 64 KiB, measured on its canonical form. */
export const HANDOFF_BODY_LIMIT_BYTES = 64 * 1024;

/** The read hand-off's registry name (C2b). */
export const READ_HANDOFF_ACT = 'approvals.read';

export type HandoffMethod = 'GET' | 'POST' | 'DELETE';

export type HandoffActName =
  | 'approval.approve'
  | 'approval.deny'
  | 'grant.revoke'
  | 'grant.bulk_revoke'
  | 'knowledge.source.register'
  | 'knowledge.shared-writer.add'
  | 'knowledge.shared-writer.remove'
  | 'knowledge.repository.rebuild'
  | 'knowledge.repository.attach'
  | 'knowledge.repository.unregister';

export type HandoffRenderer =
  | 'approval-decision'
  | 'grant-revoke'
  | 'grant-bulk-revoke'
  | 'knowledge-source-registration'
  | 'knowledge-shared-writer'
  | 'knowledge-repository-rebuild'
  | 'knowledge-repository-attach'
  | 'knowledge-repository-unregister';

export class HandoffActError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string, public readonly field?: string) {
    super(message);
    this.name = 'HandoffActError';
  }
}

export interface HandoffActRow {
  name: HandoffActName;
  method: HandoffMethod;
  /** The route as the router mounts it, `:id` for the one path parameter. */
  template: string;
  /** The step-up action the act's own handler consumes. */
  stepUpAction: string;
  /** Fields the CLI may send at start. Anything else is refused by name. */
  startFields: readonly string[];
  /** Fields only the browser page adds at approve (§6.4); a CLI sending one at start is refused HANDOFF_FIELD_RESERVED. */
  browserFields: readonly string[];
  /**
   * Fields the CLI may never send at start although the page does not add
   * them in v1 (the E597 amendment §4.4.3): refused HANDOFF_FIELD_RESERVED.
   * Absent means none.
   */
  reservedFields?: readonly string[];
  renderer: HandoffRenderer;
  /** The step-up target, computed from the stored request exactly as the handler decodes it. Throws HandoffActError on a malformed body. */
  targetId(pathId: string | null, body: Record<string, unknown>): string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The approve fields the dashboard drawer sends (§6.1, `routes/approvals.ts` decide, read at the build base). */
export const APPROVAL_APPROVE_FIELDS = [
  'editedScopes', 'editedRules', 'editedExpiresAt', 'editedGranteePrincipalId', 'editedKind', 'editedTransport',
  'editedTargetPrincipalId', 'lifetime', 'editedObject', 'editedChange',
] as const;

/** Every body field name no CLI may send at start: the step-up is the hand-off's, never the requester's. */
export const ALWAYS_RESERVED_FIELDS = ['stepUpToken'] as const;

/**
 * The approve field only the deciding person supplies (the E597 amendment
 * §4.4.3, owner ruling E612): the fingerprint confirmation of a
 * knowledge-source item. Reserved like §6.4's fields: a CLI supplying it at
 * start is refused HANDOFF_FIELD_RESERVED. In v1 the page has no renderer for
 * those items (HANDOFF_KIND_NOT_RENDERABLE), so their decision stays on the
 * dashboard; adding one is a later slice.
 */
export const APPROVAL_APPROVE_RESERVED_FIELDS = ['fingerprintConfirmation'] as const;

/**
 * The approval kinds the confirmation page renders exactly (§6.1, N4). A kind
 * outside this set is refused at the page and at approve with
 * `HANDOFF_KIND_NOT_RENDERABLE` and the act stays on the dashboard. A new kind
 * joins only with its renderer (CS-3).
 */
export const RENDERABLE_APPROVAL_KINDS = ['agent-mint', 'grant', 'credential', 'authority-edit', 'change'] as const;

/**
 * The change-request target types the page renders exactly (§6.1, N4): the
 * set at this build base, pinned literally, NOT derived from
 * `CHANGE_TARGET_TYPES`. A target type added later is refused
 * `HANDOFF_KIND_NOT_RENDERABLE` at the page and at approve until its renderer
 * joins this list (a contract test fails when the two diverge).
 */
export const RENDERABLE_CHANGE_TARGET_TYPES = [
  'grant.rows', 'grant.edit', 'grant.revoke',
  'credential.scopes', 'credential.issue', 'credential.revoke',
  'identity.create', 'identity.role', 'identity.status',
  'warrant.create', 'warrant.edit', 'warrant.revoke', 'warrant.resume',
  'group.member', 'group.steward', 'group.lifecycle', 'group.ownership_status',
  'profile.assignment',
  'project.owner', 'task.account_owner', 'report.account_owner',
  'project.default_verifier', 'phase.default_verifier',
  'task.roles', 'charter.revision', 'phase.goal', 'task.access', 'phase.access', 'report.visibility',
  'plugin.capability', 'knowledge.compartment', 'knowledge.shared_writer',
  'knowledge.repository_register', 'knowledge.repository_update', 'knowledge.repository_attach',
  'knowledge.repository_detach', 'knowledge.repository_unregister', 'knowledge.repository_rebuild',
] as const;

/**
 * The change-request target types that exist but that the page does NOT
 * render (the E597 amendment §4.4.3: no renderer in v1). Together with
 * `RENDERABLE_CHANGE_TARGET_TYPES` they are exactly `CHANGE_TARGET_TYPES` (a
 * contract test fails when the three diverge), so a target added later is
 * placed in one list or the other by name.
 */
export const UNRENDERED_CHANGE_TARGET_TYPES = [
  'knowledge.source_register', 'knowledge.source_certificate',
  // Repository map RM-5 (E1175, Q2=A): knowledge.repository_erase remains dashboard-only (matching note_erase / document_erase).
  'knowledge.repository_erase',
  // Note erase design v1.4 section 6: a note erasure is decided on the dashboard only; no renderer in v1.
  'knowledge.note_erase',
  // DD-7 (document door section 10): a document erasure is decided on the dashboard too.
  'knowledge.document_erase',
  // KA-3 (E612): nor the configuration target (the E597 amendment section 4.4.3).
  'knowledge.source_configuration',
  // F2-MAIN S1 tranche 1 (E699, E700, E701, E711): decided on the dashboard.
  'service.lifecycle', 'knowledge.source_retire',
  'blueprint.lifecycle',
  // F2-MAIN T2a (E721, section 7 row T2a): decided on the dashboard.
  'task.archive', 'task.delete', 'phase.delete', 'report.delete', 'task.owner_completion',
  // F2-MAIN T2b (E721, section 7 row T2b): decided on the dashboard.
  'skill.owner', 'knowledge.forge_declaration',
  // F2-MAIN T3a (E721, section 7 row T3a): decided on the dashboard.
  'identity.home_group', 'identity.main_appointment', 'connector.register',
  'connector.hold_enrolment', 'connector.hold',
  // F2-MAIN T3b (E721, section 7 row T3b): decided on the dashboard.
  'appearance.change', 'webhook.change', 'litellm.change',
  'notification.endpoint', 'directory_group.reference', 'profile.definition',
  // F2-MAIN T3c (E721, section 7 row T3c): decided on the dashboard.
  'task.stream_redact', 'task.native_quarantine',
  'project.create_group_owned', 'group.home_pointer',
  // F2-MAIN T3d (E716, E721, section 7 row T3d): decided on the dashboard.
  'identity.terminate', 'skill.lifecycle',
  'personality.rows', 'identity_provider.policy',
  // D1 Option A2 (E945, DQ3 Option A): decided on the dashboard.
  'connector.object_cap',
  // Wave 10 F8 (E944): gateway and platform link revocations are dashboard-only step-up acts.
  'gateway.installation_bind', 'gateway.venue_bind', 'gateway.venue_override',
  'identity.platform_link_revoke',
  // F9 Tool Registry Slice 1 (E1053): decided via Approvals Hub / REST, no CLI hand-off renderer.
  'tool.connector.enable', 'tool.connector.disable', 'tool.connector.owner', 'tool.manager_group.set',
  // F8 v1.1 (E1116, migration 215): broker audience & watchdog override are decided on the dashboard.
  'gateway.broker_audience', 'gateway.watchdog_override',
  // SD-C1 (E1298, migration 219): Connector selection and selectability share are decided on the dashboard.
  'task.connector_selection', 'service.selectability_share',
  // Execution Options v3.8 Slice X5 (E1368, migration 228): decided on the dashboard with step-up (never over MCP).
  'task.execution_settings',
  // F7-QUOTA S2 (migration 232): an administrator decides it on the dashboard with step-up.
  'principal.quota',
  // Runner identity S1 (migration 234): an administrator decides it on the dashboard with step-up.
  'connector.invoker_disclosure',
] as const;

/**
 * Whether the page renders this approval exactly: a renderable kind, and for
 * kind `change` a renderable target type. Fails closed on anything absent or
 * unknown; `kind` names what was refused.
 */
export function approvalRenderable(approval: { kind?: unknown; change?: { targetType?: unknown } | null }): { ok: true } | { ok: false; kind: string } {
  const kind = String(approval.kind ?? 'agent-mint');
  if (!(RENDERABLE_APPROVAL_KINDS as readonly string[]).includes(kind)) return { ok: false, kind };
  if (kind !== 'change') return { ok: true };
  const targetType = approval.change?.targetType;
  if (typeof targetType !== 'string' || !(RENDERABLE_CHANGE_TARGET_TYPES as readonly string[]).includes(targetType)) {
    return { ok: false, kind: `change:${typeof targetType === 'string' ? targetType : 'unknown'}` };
  }
  return { ok: true };
}

const pathTarget = (pathId: string | null): string => {
  if (!pathId || !UUID.test(pathId)) throw new HandoffActError(422, 'HANDOFF_ROUTE_INVALID', 'the route must name one full UUID');
  return pathId.toLowerCase();
};

/** The bundle's certificate fingerprint as the registration handler reads it (a JSON string or an object). */
export function registrationFingerprint(body: Record<string, unknown>): string | null {
  let bundle = body.bundle;
  if (typeof bundle === 'string' && bundle.length <= HANDOFF_BODY_LIMIT_BYTES) {
    try { bundle = JSON.parse(bundle); } catch { return null; }
  }
  if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) return null;
  return normalizeFingerprint((bundle as Record<string, unknown>).certificateSha256);
}

export const HANDOFF_ACTS: readonly HandoffActRow[] = Object.freeze([
  {
    name: 'approval.approve', method: 'POST', template: '/approvals/:id/approve', stepUpAction: DECISION_STEP_UP_ACTION,
    startFields: APPROVAL_APPROVE_FIELDS, browserFields: [], reservedFields: APPROVAL_APPROVE_RESERVED_FIELDS, renderer: 'approval-decision',
    targetId: (pathId) => pathTarget(pathId),
  },
  {
    name: 'approval.deny', method: 'POST', template: '/approvals/:id/deny', stepUpAction: DECISION_STEP_UP_ACTION,
    startFields: ['reason'], browserFields: [], renderer: 'approval-decision',
    targetId: (pathId) => pathTarget(pathId),
  },
  {
    name: 'grant.revoke', method: 'DELETE', template: '/grants/:id', stepUpAction: 'grant.revoke',
    startFields: [], browserFields: [], renderer: 'grant-revoke',
    targetId: (pathId) => pathTarget(pathId),
  },
  {
    name: 'grant.bulk_revoke', method: 'POST', template: '/grants/bulk-revoke', stepUpAction: BULK_REVOKE_STEP_UP_ACTION,
    startFields: ['ids', 'dryRun'], browserFields: [], renderer: 'grant-bulk-revoke',
    targetId: (_pathId, body) => {
      // §6.2: a hand-off carries the REAL run only; the dry run is the page's.
      if (body.dryRun !== false) throw new HandoffActError(422, 'HANDOFF_BODY_INVALID', 'a bulk revoke hand-off carries dryRun: false; the dry run runs on the page', 'dryRun');
      const ids = body.ids;
      if (!Array.isArray(ids) || ids.length === 0 || ids.length > 500) {
        throw new HandoffActError(422, 'HANDOFF_BODY_INVALID', 'ids must be 1 to 500 grant ids', 'ids');
      }
      const seen = new Set<string>();
      for (const raw of ids) {
        if (typeof raw !== 'string' || !UUID.test(raw) || seen.has(raw.toLowerCase())) {
          throw new HandoffActError(422, 'HANDOFF_BODY_INVALID', 'every id must be a distinct full grant UUID', 'ids');
        }
        seen.add(raw.toLowerCase());
      }
      return bulkRevokeIdSetHash(ids as string[]);
    },
  },
  {
    name: 'knowledge.source.register', method: 'POST', template: '/knowledge-source-registrations',
    stepUpAction: 'knowledge.source.register',
    // KA-4 part C: `fulfils` cites the request for a new source this registration answers.
    startFields: ['bundle', 'allowedNetworks', 'slug', 'fulfils'], browserFields: ['confirmedFingerprint', 'confirmation'],
    renderer: 'knowledge-source-registration',
    targetId: (_pathId, body) => {
      const fingerprint = registrationFingerprint(body);
      if (!fingerprint) throw new HandoffActError(422, 'HANDOFF_BODY_INVALID', 'the bundle must carry a sha256 certificate fingerprint', 'bundle');
      return fingerprint;
    },
  },
  {
    name: 'knowledge.shared-writer.add', method: 'POST', template: '/knowledge-shared-writers',
    stepUpAction: SHARED_WRITER_STEP_UP_ACTIONS.add,
    startFields: ['source', 'accountId', 'reason', 'expiresAt'], browserFields: [], renderer: 'knowledge-shared-writer',
    targetId: (_pathId, body) => {
      const accountId = canonicalAccountId(body.accountId);
      if (!accountId) throw new HandoffActError(422, 'HANDOFF_BODY_INVALID', 'accountId must be a full UUID', 'accountId');
      return accountId;
    },
  },
  {
    name: 'knowledge.shared-writer.remove', method: 'POST', template: '/knowledge-shared-writers/remove',
    stepUpAction: SHARED_WRITER_STEP_UP_ACTIONS.remove,
    startFields: ['source', 'accountId', 'reason'], browserFields: [], renderer: 'knowledge-shared-writer',
    targetId: (_pathId, body) => {
      const accountId = canonicalAccountId(body.accountId);
      if (!accountId) throw new HandoffActError(422, 'HANDOFF_BODY_INVALID', 'accountId must be a full UUID', 'accountId');
      return accountId;
    },
  },
  {
    name: 'knowledge.repository.rebuild', method: 'POST', template: '/knowledge-repositories/:id/rebuild',
    stepUpAction: 'knowledge.repository.rebuild',
    startFields: [], browserFields: [], renderer: 'knowledge-repository-rebuild',
    targetId: (pathId) => pathTarget(pathId),
  },
  {
    name: 'knowledge.repository.attach', method: 'POST', template: '/knowledge-repositories/:id/attachments',
    stepUpAction: 'knowledge.repository.attach',
    startFields: ['targetType', 'targetId'], browserFields: [], renderer: 'knowledge-repository-attach',
    targetId: (pathId) => pathTarget(pathId),
  },
  {
    name: 'knowledge.repository.unregister', method: 'POST', template: '/knowledge-repositories/:id/unregister',
    stepUpAction: 'knowledge.repository.unregister',
    startFields: [], browserFields: [], renderer: 'knowledge-repository-unregister',
    targetId: (pathId) => pathTarget(pathId),
  },
] as HandoffActRow[]);

export function handoffActByName(name: unknown): HandoffActRow | null {
  return HANDOFF_ACTS.find((row) => row.name === name) ?? null;
}

/** The concrete route of a row for one path id (or none). */
export function concreteRoute(row: HandoffActRow, pathId: string | null): string {
  return row.template.includes(':id') ? row.template.replace(':id', pathTarget(pathId)) : row.template;
}

/**
 * Match a stated (method, route) to the row it names. The route's path id is
 * decoded as the handler decodes it (a full UUID, case-folded); `null` when
 * the request names no row or the route does not fit the row's template.
 */
export function matchHandoffRoute(row: HandoffActRow, method: unknown, route: unknown): { pathId: string | null; route: string } | null {
  if (method !== row.method) return null;
  const normalized = normalizeHandoffPath(route);
  if (!normalized) return null;
  if (!row.template.includes(':id')) return normalized === row.template ? { pathId: null, route: normalized } : null;
  const [before, after] = row.template.split(':id');
  if (!normalized.startsWith(before) || !normalized.endsWith(after)) return null;
  const pathId = normalized.slice(before.length, normalized.length - after.length);
  if (!UUID.test(pathId)) return null;
  return { pathId, route: concreteRoute(row, pathId) };
}
