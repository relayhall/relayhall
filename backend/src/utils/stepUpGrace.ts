// stepUpGrace.ts — the step-up grace window and batch approval (card 0ea090b2;
// design W95 v1.4, ratified by owner ruling E988 "all as recommended": Q1 B
// approve only, Q2 B no key-scope changes in grace, Q3 A environment switches,
// Q4 A a batch holds classes L and B). Owner ruling E1425 (cards aa3f2a58,
// 86bdd138; My requests and bulk approval design v0.2, Change 1) moves exactly
// kind `credential` and change target `warrant.create` from H to B;
// `credential.issue` and `warrant.resume` stay H until she answers Q1.
//
// ONE FROZEN MAP classifies every approval kind and, for kind `change`, every
// change target:
//   L  grace and batch: widens no scope, removes no review, discloses nothing
//      new, destroys nothing, undone by an ordinary later change, decided below
//      root;
//   B  batch only: a fresh sign-in after she reviewed the request in full;
//   H  always alone, with its own fresh sign-in.
// It is not editable at runtime, and `stepUpGraceClassCensus.test.ts` checks it
// against the target table, the human-act catalogue and the accepted-operation
// constants. A kind or target the map does not name is H.
//
// This module is deliberately free of service imports: the auth routes, the
// approval decide transaction and the hub read all call it.
import crypto from 'crypto';
import { isFlagOn } from './featureFlags';

/** Grace: derived step-up tokens for listed targets within 120 s of a sign-in (design section 3). */
export const STEP_UP_GRACE_FLAG = 'RELAYHALL_STEP_UP_GRACE';
/** Batch: one sign-in for at most 10 requests reviewed in full (design section 4). */
export const APPROVAL_BATCH_FLAG = 'RELAYHALL_APPROVAL_BATCH';

/** 120 s counted from the sign-in itself (E741: "2 minutes at most"). */
export const STEP_UP_GRACE_SECONDS = 120;
/** E741: "batches of at most 10". */
export const APPROVAL_BATCH_MAX = 10;

export const APPROVAL_DECIDE_ACTION = 'approval.decide';
export const APPROVAL_DECIDE_BATCH_ACTION = 'approval.decide_batch';

export type ApprovalClass = 'L' | 'B' | 'H';
export type StepUpProvenance = 'interactive' | 'grace' | 'batch';

/** Read on every mint and every consume (design section 3.5): turning one off also stops tokens already minted. */
export function stepUpGraceOn(): boolean {
  return isFlagOn(STEP_UP_GRACE_FLAG);
}
export function approvalBatchOn(): boolean {
  return isFlagOn(APPROVAL_BATCH_FLAG);
}

/** The five approval kinds (ApprovalService APPROVAL_KINDS); `change` is classified per target. */
export const APPROVAL_KIND_CLASS: Readonly<Record<string, ApprovalClass | 'per-target'>> = Object.freeze({
  change: 'per-target',
  grant: 'B',
  // E1425 (design v0.2 Change 1): a new credential on the filing Connector, approved as filed; the kind's
  // CHECK keeps root and *:admin out of it, and it is usable only once its Connector collects it.
  credential: 'B',
  'agent-mint': 'H',
  'authority-edit': 'H',
});

const L_TARGETS = ['phase.goal', 'task.archive'] as const;
const B_TARGETS = [
  // Verifier-bearing: off grace (check B2), flagged red on the review page.
  'task.roles', 'project.default_verifier', 'phase.default_verifier',
  'grant.rows', 'knowledge.compartment', 'knowledge.shared_writer', 'credential.revoke',
  'project.owner', 'task.account_owner', 'report.account_owner', 'task.access', 'phase.access',
  'report.visibility', 'plugin.capability', 'knowledge.repository_attach', 'knowledge.repository_unregister',
  'knowledge.repository_update', 'blueprint.lifecycle', 'skill.owner', 'connector.hold',
  'project.create_group_owned',
  // F9 Tool Registry v1.5 (e624356a, E1053)
  'tool.connector.enable', 'tool.connector.disable', 'tool.connector.owner',
  // E1425 (design v0.2 Change 1): creating a Warrant, approved as filed; the review page states its scope
  // ceiling (or that it has none) and its expiry (or that it ends with its Task).
  'warrant.create',
] as const;
const H_TARGETS = [
  // root tier
  'grant.edit', 'grant.revoke', 'identity.create', 'identity.status', 'group.member', 'group.lifecycle',
  'group.ownership_status', 'profile.assignment', 'knowledge.source_configuration', 'identity.home_group',
  'appearance.change', 'webhook.change', 'litellm.change', 'notification.endpoint', 'directory_group.reference',
  'profile.definition', 'task.stream_redact', 'task.native_quarantine', 'group.home_pointer', 'identity.terminate',
  'personality.rows', 'identity_provider.policy', 'gateway.installation_bind', 'gateway.venue_override',
  // account tier
  'knowledge.note_erase', 'knowledge.document_erase', 'connector.object_cap', 'identity.main_appointment',
  'connector.hold_enrolment',
  // row-dependent root decider
  'group.steward',
  // identity
  'identity.role', 'identity.platform_link_revoke',
  // credentials (govern principals:*); credential.issue stays H pending her Q1 (design v0.2)
  'credential.scopes', 'credential.issue',
  // Warrants (warrant.create is B under E1425; warrant.resume stays H pending her Q1, design v0.2)
  'warrant.edit', 'warrant.revoke', 'warrant.resume',
  // deletions and erase
  'task.delete', 'phase.delete', 'report.delete', 'knowledge.repository_erase', 'service.lifecycle',
  'skill.lifecycle', 'knowledge.repository_detach', 'gateway.venue_bind',
  // knowledge source and repository registration, certificate, retirement
  'knowledge.source_register', 'knowledge.source_certificate', 'knowledge.source_retire',
  'knowledge.repository_register', 'knowledge.forge_declaration',
  // new principals
  'connector.register',
  // acceptance and authority documents
  'task.owner_completion', 'charter.revision',
  // CodeMap v2 RM-1b Rebuild now (CM-1, joined at the beta.171 train): its rule names a root decider,
  // so it is never B or L; H is also what an unclassified target reads as.
  'knowledge.repository_rebuild',
  // F9 Tool Registry v1.5 (e624356a, E1053)
  'tool.manager_group.set',
  // F8 v1.1 (migration 215, E1116): both broker audience & watchdog override are root-only step-up acts (H).
  'gateway.broker_audience',
  'gateway.watchdog_override',
  // SD-C1 (migration 219, E1298): Connector selection approval & selectability share are always H.
  'task.connector_selection',
  'service.selectability_share',
  // Execution Options v3.8 Slice X5 (migration 228, E1368): dashboard + step-up only, always H.
  'task.execution_settings',
  // F7-QUOTA S2 (migration 232, design v1.1 section 4): an administrator's raise, always H.
  'principal.quota',
  // Runner identity S1 (migration 234, design v0.2 A-7): an administrator's widening, always H.
  'connector.invoker_disclosure',
] as const;

/** Every change target's class (design section 3.2): L 2 + B 25 + H 62 = 89 (E1425 moved warrant.create H to B). */
export const CHANGE_TARGET_CLASS: Readonly<Record<string, ApprovalClass>> = Object.freeze(Object.fromEntries([
  ...L_TARGETS.map((t) => [t, 'L' as const]),
  ...B_TARGETS.map((t) => [t, 'B' as const]),
  ...H_TARGETS.map((t) => [t, 'H' as const]),
]));

/** The class from the frozen map alone, before any row predicate. Unknown is H. */
export function mappedApprovalClass(kind: string | null | undefined, targetType: string | null | undefined): ApprovalClass {
  const byKind = APPROVAL_KIND_CLASS[kind ?? 'agent-mint'];
  if (byKind === undefined) return 'H';
  if (byKind !== 'per-target') return byKind;
  return (typeof targetType === 'string' && CHANGE_TARGET_CLASS[targetType]) || 'H';
}

/** Fields that carry Verifier authority (census item 3): never on an L target. */
export const VERIFIER_FIELDS = ['verifierPrincipalId', 'verificationNone', 'verificationMode'] as const;
export function isVerifierField(field: string): boolean {
  return (VERIFIER_FIELDS as readonly string[]).includes(field) || /verifier/i.test(field);
}

type Queryable = { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> };

/**
 * The class of one stored approval row, its field predicate included (G5):
 * `task.archive` is L only when the Task is not in Review and holds no active
 * Lease, otherwise B. Judged from the stored row on the caller's client, so
 * the decide transaction judges it again under its own row lock.
 */
export async function approvalClassOfRow(q: Queryable, row: { kind?: unknown; target_type?: unknown; target_id?: unknown; bulk_mode?: unknown }): Promise<ApprovalClass> {
  if (row.bulk_mode !== null && row.bulk_mode !== undefined) return 'H';
  const kind = typeof row.kind === 'string' ? row.kind : 'agent-mint';
  const targetType = typeof row.target_type === 'string' ? row.target_type : null;
  const mapped = mappedApprovalClass(kind, targetType);
  if (mapped !== 'L' || targetType !== 'task.archive') return mapped;
  const taskId = typeof row.target_id === 'string' ? row.target_id : null;
  if (!taskId) return 'B';
  const task = await q.query(
    `SELECT t.status,
            EXISTS (SELECT 1 FROM task_execution_leases l WHERE l.task_id = t.id AND l.status = 'active') AS has_lease
       FROM tasks t WHERE t.id::text = lower($1)`, [taskId]);
  const found = task.rows[0];
  if (!found || String(found.status) === 'review' || found.has_lease === true) return 'B';
  return 'L';
}

// ── the decision digest (design section 4.3) ─────────────────────────────────

function parseJsonValue(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (!(trimmed.startsWith('{') || trimmed.startsWith('['))) return value;
  try { return JSON.parse(trimmed); } catch { return value; }
}

/** Canonical JSON: object keys sorted at every depth, dates as ISO strings, undefined as null. */
export function canonicalJson(value: unknown): string {
  const normalize = (v: unknown): unknown => {
    if (v === undefined || v === null) return null;
    if (v instanceof Date) return v.toISOString();
    if (Array.isArray(v)) return v.map(normalize);
    if (typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(v as Record<string, unknown>).sort()) out[key] = normalize((v as Record<string, unknown>)[key]);
      return out;
    }
    return v;
  };
  return JSON.stringify(normalize(value));
}

function lowerId(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value).toLowerCase();
}

function isoOrNull(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const d = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(d.getTime()) ? String(value) : d.toISOString();
}

/** The field diff of a change as filed: before against before-plus-requested. */
function filedFieldDiff(before: Record<string, unknown>, requested: Record<string, unknown>): Array<{ field: string; before: unknown; after: unknown }> {
  const after = { ...before, ...requested };
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()
    .filter((field) => JSON.stringify(before[field] ?? null) !== JSON.stringify(after[field] ?? null))
    .map((field) => ({ field, before: before[field] ?? null, after: after[field] ?? null }));
}

/**
 * `decisionDigest`: sha256 over a canonical JSON of the decider's view of one
 * stored approval row (`SELECT * FROM approvals`): who asks, what kind, the
 * target, the requested spec, the before-state, the field diff, the requested
 * rules and expiry, the filed lifetime, and `updated_at`. Computed by the
 * server only, from the row, at the hub read, the item read and under the row
 * lock at consume; any `updated_at` bump refuses, which fails safe.
 */
export function decisionDigestOfRow(row: Record<string, any>): string {
  const spec = (parseJsonValue(row.change_spec) ?? {}) as Record<string, any>;
  const before = (spec && typeof spec.before === 'object' && spec.before) || {};
  const requested = (spec && typeof spec.requested === 'object' && spec.requested) || {};
  const view = {
    id: lowerId(row.id),
    kind: row.kind ?? 'agent-mint',
    requester_principal_id: lowerId(row.requester_principal_id),
    requesting_credential_id: lowerId(row.requesting_credential_id),
    target_task_id: lowerId(row.target_task_id),
    requested_scopes: parseJsonValue(row.requested_scopes),
    requested_role: row.requested_role ?? null,
    requested_rules: parseJsonValue(row.requested_rules),
    grantee_principal_id: lowerId(row.grantee_principal_id),
    grantee_type: row.grantee_type ?? null,
    requested_expires_at: isoOrNull(row.requested_expires_at),
    requested_transport: row.requested_transport ?? null,
    credential_label: row.credential_label ?? null,
    reason: row.reason ?? null,
    related_task_id: lowerId(row.related_task_id),
    related_phase_id: lowerId(row.related_phase_id),
    edit_object_type: row.edit_object_type ?? null,
    edit_object_id: lowerId(row.edit_object_id),
    edit_before: parseJsonValue(row.edit_before),
    edit_requested: parseJsonValue(row.edit_requested),
    target_type: row.target_type ?? null,
    target_id: row.target_id === null || row.target_id === undefined ? null : String(row.target_id),
    target_objects: parseJsonValue(row.target_objects),
    change: { type: spec.type ?? row.target_type ?? null, before, requested },
    field_diff: filedFieldDiff(before, requested),
    requested_lifetime: parseJsonValue(row.requested_lifetime),
    pending_expires_at: isoOrNull(row.pending_expires_at),
    updated_at: isoOrNull(row.updated_at),
    ...(row.bulk_mode !== null && row.bulk_mode !== undefined ? {
      bulk_mode: String(row.bulk_mode),
      bulk_selector: parseJsonValue(row.bulk_selector),
      bulk_summary: parseJsonValue(row.bulk_summary),
      bulk_target_count: Number(row.bulk_target_count),
      bulk_snapshot_hash: lowerId(row.bulk_snapshot_hash),
    } : {}),
  };
  return crypto.createHash('sha256').update(canonicalJson(view)).digest('hex');
}

export const HEX64 = /^[0-9a-f]{64}$/;

export interface BatchManifestItem { approvalId: string; decisionDigest: string }

/**
 * The manifest a batch sign-in is bound to (design section 4.4): its hash is
 * sha256 over the canonical JSON of `[[approvalId, decisionDigest], ...]`,
 * ids lower-cased and sorted, so the hash names the set she reviewed.
 */
export function manifestHashOf(manifest: readonly BatchManifestItem[]): string {
  const pairs = manifest.map((item) => [String(item.approvalId).toLowerCase(), String(item.decisionDigest).toLowerCase()])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return crypto.createHash('sha256').update(JSON.stringify(pairs)).digest('hex');
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A manifest as the body carries it: 1..10 distinct approval ids, each with a hex-64 digest; anything else is null. */
export function parseBatchManifest(value: unknown): { manifest: BatchManifestItem[] } | { refusal: 'APPROVAL_BATCH_TOO_LARGE' | 'APPROVAL_BATCH_INVALID' } {
  if (!Array.isArray(value) || value.length === 0) return { refusal: 'APPROVAL_BATCH_INVALID' };
  if (value.length > APPROVAL_BATCH_MAX) return { refusal: 'APPROVAL_BATCH_TOO_LARGE' };
  const seen = new Set<string>();
  const manifest: BatchManifestItem[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return { refusal: 'APPROVAL_BATCH_INVALID' };
    const { approvalId, decisionDigest } = item as Record<string, unknown>;
    if (typeof approvalId !== 'string' || !UUID.test(approvalId)) return { refusal: 'APPROVAL_BATCH_INVALID' };
    if (typeof decisionDigest !== 'string' || !HEX64.test(decisionDigest)) return { refusal: 'APPROVAL_BATCH_INVALID' };
    const id = approvalId.toLowerCase();
    if (seen.has(id)) return { refusal: 'APPROVAL_BATCH_INVALID' };
    seen.add(id);
    manifest.push({ approvalId: id, decisionDigest });
  }
  return { manifest };
}

/**
 * The device key (G3): sha256 of the throttle's source key and the
 * User-Agent. A best-effort tripwire only: a mismatch means no grace, and she
 * signs in as today; it never blocks the ordinary sign-in.
 */
export function deviceKeyOf(clientKey: string, userAgent: string | null | undefined): string {
  return crypto.createHash('sha256').update(`${clientKey}\n${userAgent ?? ''}`).digest('hex');
}

/**
 * The red lines on the review page (design sections 0A, 3.2): an item that
 * removes review from a Task (sets `verificationNone`, or clears a Verifier),
 * or names its own requester, or the Task's Assignee, as Verifier.
 */
export function verifierRedFlags(row: Record<string, any>, assigneePrincipalId: string | null = null): string[] {
  if ((row.kind ?? 'agent-mint') !== 'change') return [];
  const targetType = String(row.target_type ?? '');
  if (!['task.roles', 'project.default_verifier', 'phase.default_verifier'].includes(targetType)) return [];
  const spec = (parseJsonValue(row.change_spec) ?? {}) as Record<string, any>;
  const before = (spec.before && typeof spec.before === 'object' ? spec.before : {}) as Record<string, unknown>;
  const requested = (spec.requested && typeof spec.requested === 'object' ? spec.requested : {}) as Record<string, unknown>;
  const flags: string[] = [];
  const verifierKeys = Object.keys(requested).filter((key) => /verifier/i.test(key) && key !== 'verificationNone');
  if (requested.verificationNone === true) flags.push('removes_review');
  for (const key of verifierKeys) {
    const after = requested[key];
    if ((after === null || after === '') && before[key]) flags.push('removes_verifier');
    const named = typeof after === 'string' ? after.toLowerCase() : null;
    if (named && named === lowerId(row.requester_principal_id)) flags.push('requester_as_verifier');
    if (named && assigneePrincipalId && named === assigneePrincipalId.toLowerCase()) flags.push('assignee_as_verifier');
  }
  const bulkSummary = parseJsonValue(row.bulk_summary) as { verifierFlags?: Record<string, unknown> } | null;
  const bulkFlags = bulkSummary?.verifierFlags;
  if (bulkFlags && typeof bulkFlags === 'object') {
    if (Number(bulkFlags.removesReviewCount ?? 0) > 0) flags.push('removes_review');
    if (Number(bulkFlags.removesVerifierCount ?? 0) > 0) flags.push('removes_verifier');
    if (Number(bulkFlags.requesterAsVerifierCount ?? 0) > 0) flags.push('requester_as_verifier');
    if (Number(bulkFlags.assigneeAsVerifierCount ?? 0) > 0) flags.push('assignee_as_verifier');
    if (Number(bulkFlags.guardChainConflictCount ?? 0) > 0) flags.push('guard_chain_conflict');
  }
  return [...new Set(flags)];
}

/** What the approvals hub and the item read tell the dashboard about one pending approval (switches on only). */
export interface StepUpOffer {
  class: ApprovalClass;
  /** The digest the grace confirmation and the batch manifest carry back (section 4.3). */
  decisionDigest: string;
  /** Grace may be asked for (switch on, class L). */
  grace: boolean;
  /** The item may join a batch (switch on, class L or B). */
  batch: boolean;
  /** The review page's red lines (section 3.2). */
  verifierFlags: string[];
}

/**
 * The offers for these approval ids, read from their stored rows on `q`.
 * Empty when both switches are off, so every read stays byte-identical then.
 */
export async function stepUpOffersFor(q: Queryable, approvalIds: readonly string[]): Promise<Map<string, StepUpOffer>> {
  const offers = new Map<string, StepUpOffer>();
  const graceOn = stepUpGraceOn();
  const batchOn = approvalBatchOn();
  const ids = approvalIds.filter((id) => UUID.test(id)).map((id) => id.toLowerCase());
  if ((!graceOn && !batchOn) || ids.length === 0) return offers;
  const rows = await q.query(`SELECT * FROM approvals WHERE id = ANY($1::uuid[]) AND status = 'pending'`, [ids]);
  for (const row of rows.rows) {
    const cls = await approvalClassOfRow(q, row);
    let assignee: string | null = null;
    if (row.kind === 'change' && row.target_type === 'task.roles' && typeof row.target_id === 'string') {
      const task = await q.query('SELECT to_jsonb(t) AS t FROM tasks t WHERE t.id::text = lower($1)', [row.target_id]);
      const doc = task.rows[0]?.t ?? null;
      assignee = doc && typeof doc.assignee_principal_id === 'string' ? doc.assignee_principal_id : null;
    }
    offers.set(String(row.id).toLowerCase(), {
      class: cls,
      decisionDigest: decisionDigestOfRow(row),
      grace: graceOn && cls === 'L',
      batch: batchOn && (cls === 'L' || cls === 'B'),
      verifierFlags: verifierRedFlags(row, assignee),
    });
  }
  return offers;
}
