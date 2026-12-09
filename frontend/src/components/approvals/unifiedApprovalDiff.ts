import type { Principal } from '../../types/task';
import { ruleSummary, type ProfileRule } from '../access/accessShared';
import {
  NO_SCOPE_CEILING_SENTENCE,
  ENDS_WITH_TASK_SENTENCE,
  COLLECT_CLOCK_SENTENCE,
  startsCollectClock,
} from '../../utils/approvalBatch';
import { formatDateTime, formatInstantUtc } from '../../utils/dateFormat';
import { approvalKind, approvalKindLabel, type ApprovalItem, type AccessRequestRuleView, type RelationshipEdge } from './approvals';
import { changeTargetLabel } from './ChangeRequestDetail';

export type DiffStatus = 'added' | 'removed' | 'changed' | 'unchanged';

export interface ArraySetDiff {
  before: string[];
  after: string[];
  added: string[];
  removed: string[];
  unchanged: string[];
  mono?: boolean;
}

export interface UnifiedDiffRow {
  key: string;
  label: string;
  nowText: string;
  requestedText: string;
  approvedPreviewText?: string;
  status: DiffStatus;
  unchanged: boolean;
  /** Structured string-array diff rendered as pastel chips with collapsible unchanged items. */
  arrayDiff?: ArraySetDiff;
  /** Semantic category for interactive narrowing inside the "You approve" column. */
  editControl?:
    | 'scopes'
    | 'transport'
    | 'expiresAt'
    | 'grantRules'
    | 'projectIds'
    | 'operation'
    | 'role'
    | 'allowedNetworks'
    | 'slug'
    | 'lifetime'
    | 'agentMintRules';
}

export interface RequesterStanding {
  requesterLabel: string;
  requesterKind: string;
  isAutomationConnector: boolean;
  requesterAccessMapHref: string;
  ownerLabel: string | null;
  ownerRole: string | null;
  ownerAccessMapHref: string | null;
  groupsLabel: string | null;
  ownershipClass: string | null;
  verifierLabel: string | null;
}

const KNOWN_FIELD_LABELS: Record<string, string> = {
  scopes: 'Scopes',
  requestedScopes: 'Scopes',
  transport: 'Transport pin',
  transportPin: 'Transport pin',
  requestedTransport: 'Transport pin',
  expiresAt: 'Expires',
  requestedExpiresAt: 'Expires',
  rules: 'Object rules',
  requestedRules: 'Object rules',
  projectIds: 'Projects',
  operation: 'Operation',
  role: 'Role',
  allowedNetworks: 'Allowed networks',
  slug: 'Slug',
  name: 'Name',
  description: 'Description',
  holderPrincipalId: 'Holder id',
  anchors: 'Anchored to',
  ceilingProfileId: 'Object ceiling profile',
  ceilingRules: 'Object ceiling rules',
  ceilingScopes: 'Scope ceiling',
  agentMaxAgeHours: 'Agent max age',
  maxConcurrent: 'Max concurrent Agents',
  maxTotal: 'Max Agents in total',
  goal: 'Goal',
  verifierPrincipalId: 'Verifier',
  shepherdPrincipalId: 'Shepherd',
  implementerPrincipalId: 'Implementer',
  verificationNone: 'Skip review',
  credentialLabel: 'Label',
};

const WARRANT_FIELD_ORDER = [
  'name',
  'description',
  'holderPrincipalId',
  'anchors',
  'ceilingProfileId',
  'ceilingRules',
  'ceilingScopes',
  'expiresAt',
  'transportPin',
  'agentMaxAgeHours',
  'maxConcurrent',
  'maxTotal',
] as const;

export function humanizeFieldName(field: string): string {
  if (KNOWN_FIELD_LABELS[field]) return KNOWN_FIELD_LABELS[field];
  const spaced = field
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[._]+/g, ' ')
    .trim();
  return spaced ? spaced.charAt(0).toUpperCase() + spaced.slice(1) : field;
}

export function accessMapAccountHref(principalId: string): string {
  return `/access-map?centre=${encodeURIComponent(`account:${principalId}`)}`;
}

function isRuleObject(value: unknown): value is ProfileRule {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    typeof (value as ProfileRule).resourceType === 'string' &&
    typeof (value as ProfileRule).selectorForm === 'string' &&
    Array.isArray((value as ProfileRule).verbs)
  );
}

/**
 * Formats any structured value into plain human-readable prose without raw
 * `JSON.stringify` dumps inside table cells (`5.5` design §3.2).
 */
export function formatReadableValue(
  value: unknown,
  fieldName?: string,
  labelOf?: (id: string) => string,
): string {
  if (value === null || value === undefined || value === '') return '(none)';
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  if (typeof value === 'number') {
    if (fieldName === 'agentMaxAgeHours') return `${value} hours`;
    return String(value);
  }
  if (typeof value === 'string') {
    if (labelOf && /PrincipalId$/i.test(fieldName ?? '')) return labelOf(value);
    if ((fieldName === 'expiresAt' || /At$/i.test(fieldName ?? '')) && /^\d{4}-\d{2}-\d{2}T/.test(value)) {
      return formatDateTime(value, value);
    }
    return value;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return '(none)';
    if (value.every((entry) => isRuleObject(entry))) {
      return value.map((rule) => ruleSummary(rule)).join('; ');
    }
    if (
      fieldName === 'anchors' &&
      value.every((entry) => entry && typeof entry === 'object' && 'anchorType' in (entry as object))
    ) {
      return value
        .map((a) => {
          const item = a as Record<string, unknown>;
          return `${String(item.anchorType ?? '')} ${String(item.anchorId ?? '')}`.trim();
        })
        .join('; ');
    }
    return value
      .map((entry) => formatReadableValue(entry, undefined, labelOf))
      .join(', ');
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) return '(none)';
    return entries
      .map(([k, v]) => `${humanizeFieldName(k)}: ${formatReadableValue(v, k, labelOf)}`)
      .join('; ');
  }
  return String(value);
}

export function ruleViewText(view: AccessRequestRuleView): string {
  const targetText =
    view.allOfType !== null
      ? view.allOfType
      : view.objects.map((object) => object.title ?? object.id).join(', ');
  return `${view.verbs.join('/')} on ${view.resourceType} (${targetText || 'none'})`;
}

function resolveAccountOwner(
  requester: Principal | undefined,
  principalById: Map<string, Principal>,
): Principal | undefined {
  let current = requester;
  const visited = new Set<string>();
  while (current?.parentPrincipalId && !visited.has(current.id)) {
    visited.add(current.id);
    const parent = principalById.get(current.parentPrincipalId);
    if (!parent) break;
    if (parent.kind === 'human') return parent;
    current = parent;
  }
  return current && current.id !== requester?.id ? current : undefined;
}

export function resolveRequesterStanding(
  approval: ApprovalItem,
  principalById: Map<string, Principal>,
): RequesterStanding {
  const requester = principalById.get(approval.requesterPrincipalId);
  const requesterLabel = requester?.displayName
    ? `${requester.displayName} (${requester.handle})`
    : (requester?.handle ?? approval.requesterHandle ?? approval.requesterPrincipalId);

  const kind = approvalKind(approval);
  const requesterKind =
    requester?.kind === 'service'
      ? 'Connector'
      : requester?.kind === 'agent'
        ? 'Agent'
        : requester?.kind === 'human'
          ? 'Person'
          : kind === 'credential' || kind === 'agent-mint' || kind === 'hold'
            ? 'Connector'
            : 'Requester';

  const isAutomationConnector =
    requester?.kind === 'service' ||
    kind === 'credential' ||
    kind === 'agent-mint' ||
    kind === 'hold';

  const owner = resolveAccountOwner(requester, principalById);
  const ownerId =
    owner?.id ??
    approval.accessRequest?.granteePrincipalId ??
    requester?.parentPrincipalId ??
    null;

  let ownerLabel: string | null = null;
  if (owner) {
    ownerLabel = owner.displayName ? `${owner.displayName} (${owner.handle})` : owner.handle;
  } else if (approval.ownership?.ownerHandle) {
    ownerLabel = approval.ownership.ownerHandle;
  } else if (approval.accessRequest?.granteeHandle) {
    ownerLabel = approval.accessRequest.granteeHandle;
  }

  const groups = approval.ownership?.groups ?? [];
  const groupsLabel = groups.length > 0 ? groups.map((g) => g.name).join(', ') : null;

  const ownershipClass = approval.ownership?.class
    ? approval.ownership.class === 'group'
      ? 'Group-stewarded'
      : approval.ownership.class === 'shared'
        ? 'Shared'
        : approval.ownership.class === 'board'
          ? 'Board-level'
          : 'Personal'
    : null;

  const verifierLabel = approval.verification
    ? (approval.verification.verifierHandle ?? approval.verification.verifierPrincipalId)
    : null;

  return {
    requesterLabel,
    requesterKind,
    isAutomationConnector,
    requesterAccessMapHref: accessMapAccountHref(approval.requesterPrincipalId),
    ownerLabel,
    ownerRole: owner?.role ?? requester?.role ?? null,
    ownerAccessMapHref: ownerId ? accessMapAccountHref(ownerId) : null,
    groupsLabel,
    ownershipClass,
    verifierLabel,
  };
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

function uniqueStrings(items: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

/**
 * Computes set differences (`added`, `removed`, `unchanged`) for string-array
 * approval fields (e.g. `scopes`, `projectIds`, `allowedNetworks`) so the UI
 * renders added chips first, removed chips next, and unchanged collapsed.
 */
export function extractStringArrayDiff(
  beforeVal: unknown,
  afterVal: unknown,
  fieldName?: string,
): ArraySetDiff | null {
  const bOk = isStringArray(beforeVal) || beforeVal === null || beforeVal === undefined;
  const aOk = isStringArray(afterVal) || afterVal === null || afterVal === undefined;
  if (!bOk || !aOk) return null;
  if (!isStringArray(beforeVal) && !isStringArray(afterVal)) return null;

  const before = uniqueStrings(isStringArray(beforeVal) ? beforeVal : []);
  const after = uniqueStrings(isStringArray(afterVal) ? afterVal : []);
  if (before.length === 0 && after.length === 0) return null;

  const beforeSet = new Set(before);
  const afterSet = new Set(after);
  return {
    before,
    after,
    added: after.filter((item) => !beforeSet.has(item)),
    removed: before.filter((item) => !afterSet.has(item)),
    unchanged: after.filter((item) => beforeSet.has(item)),
    mono: Boolean(fieldName && /scopes|allowedNetworks|projectIds|ceilingScopes/i.test(fieldName)),
  };
}

const REL_SORT_RANK: Record<RelationshipEdge['state'], number> = {
  added: 0,
  removed: 1,
  kept: 2,
};

/** Sorts relationship edges with changed (`added`, then `removed`) first and `kept` last. */
export function sortRelationshipEdges(edges: RelationshipEdge[]): RelationshipEdge[] {
  return [...edges].sort((a, b) => (REL_SORT_RANK[a.state] ?? 3) - (REL_SORT_RANK[b.state] ?? 3));
}

export function partitionRelationshipEdges(edges: RelationshipEdge[]): {
  sorted: RelationshipEdge[];
  changedCount: number;
  keptCount: number;
} {
  const sorted = sortRelationshipEdges(edges);
  const changedCount = sorted.filter((e) => e.state !== 'kept').length;
  return { sorted, changedCount, keptCount: sorted.length - changedCount };
}

export function diffBadgeText(status: DiffStatus): string {
  switch (status) {
    case 'added':
      return '+ Added';
    case 'removed':
      return '- Removed';
    case 'changed':
      return '~ Changed';
    case 'unchanged':
      return 'Unchanged';
  }
}

export function subjectHeading(approval: ApprovalItem): string {
  const kind = approvalKind(approval);
  if (kind === 'change' && approval.change) {
    return changeTargetLabel(approval.change.targetType);
  }
  if (kind === 'hold') return 'Connector hold release';
  return approvalKindLabel(kind);
}

/**
 * Builds unified `Now | Requested | You approve` rows covering every approval
 * kind, separating changed/added/removed rows from unchanged ones so the UI
 * collapses unchanged scopes and metadata behind `Show all N unchanged`.
 */
export function buildUnifiedDiffRows(
  approval: ApprovalItem,
  options?: {
    principalById?: Map<string, Principal>;
    heldCredentialScopes?: Set<string> | null;
    mayDecide?: boolean;
  },
): { changedRows: UnifiedDiffRow[]; unchangedRows: UnifiedDiffRow[] } {
  const kind = approvalKind(approval);
  const labelOf = (value: string) => {
    const found = options?.principalById?.get(value);
    return found ? (found.displayName ? `${found.displayName} (${found.handle})` : found.handle) : value;
  };
  const rows: UnifiedDiffRow[] = [];

  if (kind === 'credential' && approval.accessRequest) {
    const req = approval.accessRequest;
    const held = options?.heldCredentialScopes ?? null;
    const newScopes = held ? approval.requestedScopes.filter((s) => !held.has(s)) : approval.requestedScopes;
    const heldScopes = held ? approval.requestedScopes.filter((s) => held.has(s)) : [];

    rows.push({
      key: 'credential-scopes',
      label: 'Requested scopes',
      nowText: heldScopes.length > 0 ? heldScopes.join(', ') : '(not held on new key)',
      requestedText: newScopes.length > 0 ? newScopes.join(', ') : approval.requestedScopes.join(', '),
      status: 'added',
      unchanged: false,
      arrayDiff: extractStringArrayDiff(heldScopes, approval.requestedScopes, 'scopes') ?? undefined,
      editControl: options?.mayDecide ? 'scopes' : undefined,
    });

    for (const s of heldScopes) {
      rows.push({
        key: `held-scope:${s}`,
        label: `Scope ${s}`,
        nowText: s,
        requestedText: s,
        status: 'unchanged',
        unchanged: true,
      });
    }

    rows.push({
      key: 'credential-transport',
      label: 'Transport pin',
      nowText: req.requestedTransport === 'any' ? 'any (unpinned)' : (req.requestedTransport ?? 'any'),
      requestedText: req.approvedTransport ?? req.requestedTransport ?? 'any',
      status: 'changed',
      unchanged: false,
      editControl: options?.mayDecide ? 'transport' : undefined,
    });

    rows.push({
      key: 'credential-expiry',
      label: 'Expires',
      nowText: '(new credential)',
      requestedText: formatDateTime(req.requestedExpiresAt, req.requestedExpiresAt),
      status: 'added',
      unchanged: false,
      editControl: options?.mayDecide ? 'expiresAt' : undefined,
    });

    if (req.credentialLabel) {
      rows.push({
        key: 'credential-label',
        label: 'Label',
        nowText: '(none)',
        requestedText: req.credentialLabel,
        status: 'added',
        unchanged: false,
      });
    }
  } else if (kind === 'grant' && approval.accessRequest) {
    const req = approval.accessRequest;
    const views = req.ruleViews ?? approval.requestedRules.map((rule) => ({
      resourceType: rule.resourceType,
      selectorForm: rule.selectorForm,
      verbs: [...rule.verbs],
      objects: rule.selectorForm === 'exact' ? rule.selectorIds.map((id) => ({ id, title: null })) : [],
      allOfType: rule.selectorForm === 'all-of-type' ? 'every current and future object of this type' : null,
    }));

    rows.push({
      key: 'grant-rules',
      label: 'Requested rules',
      nowText: '(no grant)',
      requestedText: views.map(ruleViewText).join('; ') || '(none)',
      status: 'added',
      unchanged: false,
      editControl: options?.mayDecide ? 'grantRules' : undefined,
    });

    rows.push({
      key: 'grant-expiry',
      label: 'Expires',
      nowText: '(none)',
      requestedText: formatDateTime(req.requestedExpiresAt, req.requestedExpiresAt),
      status: 'added',
      unchanged: false,
      editControl: options?.mayDecide ? 'expiresAt' : undefined,
    });
  } else if (kind === 'agent-mint') {
    rows.push({
      key: 'mint-scopes',
      label: 'Requested scopes',
      nowText: '(no agent yet)',
      requestedText: approval.requestedScopes.join(', ') || '(none)',
      status: 'added',
      unchanged: false,
      arrayDiff: extractStringArrayDiff([], approval.requestedScopes, 'scopes') ?? undefined,
      editControl: options?.mayDecide ? 'scopes' : undefined,
    });
    rows.push({
      key: 'mint-rules',
      label: 'Requested object rules',
      nowText: '(no agent yet)',
      requestedText:
        approval.requestedRules.length > 0
          ? approval.requestedRules.map(ruleSummary).join('; ')
          : 'None. With tasks:write the agent can claim, move, report on and finish its bound task — that task only, and never beyond what the requesting connector may do there. Untick tasks:write to withhold it.',
      status: approval.requestedRules.length > 0 ? 'added' : 'unchanged',
      unchanged: false,
      editControl: options?.mayDecide && approval.requestedRules.length > 0 ? 'agentMintRules' : undefined,
    });
  } else if (kind === 'authority-edit' && approval.authorityEdit) {
    const edit = approval.authorityEdit;
    for (const entry of edit.diff) {
      const nowText = formatReadableValue(entry.before, entry.field, labelOf);
      const reqText = formatReadableValue(entry.after, entry.field, labelOf);
      const isAdded = entry.before === null || entry.before === undefined;
      const isRemoved = entry.after === null || entry.after === undefined;
      rows.push({
        key: `auth-edit:${entry.field}`,
        label: entry.field,
        nowText,
        requestedText: reqText,
        status: isAdded ? 'added' : isRemoved ? 'removed' : 'changed',
        unchanged: false,
        arrayDiff: extractStringArrayDiff(entry.before, entry.after, entry.field) ?? undefined,
      });
    }
    const afterKeys = new Set(edit.diff.map((d) => d.field));
    const beforeObj = edit.before ?? {};
    for (const k of Object.keys(beforeObj).sort()) {
      if (afterKeys.has(k)) continue;
      rows.push({
        key: `auth-edit-unchanged:${k}`,
        label: humanizeFieldName(k),
        nowText: formatReadableValue(beforeObj[k], k, labelOf),
        requestedText: formatReadableValue(beforeObj[k], k, labelOf),
        status: 'unchanged',
        unchanged: true,
        arrayDiff: extractStringArrayDiff(beforeObj[k], beforeObj[k], k) ?? undefined,
      });
    }
  } else if (kind === 'change' && approval.change) {
    const change = approval.change;
    const before = (change.spec.before ?? {}) as Record<string, unknown>;
    const requested = (change.spec.approved ?? change.spec.requested ?? {}) as Record<string, unknown>;
    const targetType = change.targetType;

    if (targetType === 'warrant.create') {
      const seen = new Set<string>();
      const orderedKeys = [
        ...WARRANT_FIELD_ORDER.filter((k) => {
          if (k === 'ceilingProfileId') return requested[k] !== undefined;
          if (k === 'ceilingRules') return requested[k] !== undefined || requested.ceilingProfileId === undefined;
          return true;
        }),
        ...Object.keys(requested).filter((k) => !(WARRANT_FIELD_ORDER as readonly string[]).includes(k)).sort(),
      ];
      for (const k of orderedKeys) {
        seen.add(k);
        const val = requested[k];
        let reqText: string;
        if (k === 'ceilingScopes' && (val === null || val === undefined)) {
          reqText = NO_SCOPE_CEILING_SENTENCE;
        } else if (k === 'expiresAt' && (val === null || val === undefined)) {
          reqText = ENDS_WITH_TASK_SENTENCE;
        } else {
          reqText = formatReadableValue(val, k, labelOf);
        }
        const isDefault = val === null || val === undefined;
        rows.push({
          key: `warrant:${k}`,
          label: humanizeFieldName(k),
          nowText: '(new warrant)',
          requestedText: reqText,
          status: isDefault ? 'unchanged' : 'added',
          unchanged: isDefault,
          arrayDiff: k === 'ceilingScopes' && isStringArray(val) && val.length > 4 ? (extractStringArrayDiff([], val, k) ?? undefined) : undefined,
          editControl: k === 'expiresAt' && val && options?.mayDecide ? 'expiresAt' : undefined,
        });
      }
    } else {
      const diffs = approval.fieldDiff ?? [];
      const diffKeys = new Set(diffs.map((d) => d.field));

      for (const { field, before: bVal, after: aVal } of diffs) {
        const isAdded = (bVal === null || bVal === undefined) && aVal !== null && aVal !== undefined;
        const isRemoved = bVal !== null && bVal !== undefined && (aVal === null || aVal === undefined);
        const editControl = resolveChangeEditControl(targetType, field, requested, options?.mayDecide);
        rows.push({
          key: `change:${field}`,
          label: humanizeFieldName(field),
          nowText: formatReadableValue(bVal, field, labelOf),
          requestedText: formatReadableValue(aVal, field, labelOf),
          status: isAdded ? 'added' : isRemoved ? 'removed' : 'changed',
          unchanged: false,
          arrayDiff: extractStringArrayDiff(bVal, aVal, field) ?? undefined,
          editControl,
        });
      }

      // Include any editable requested field not yet in fieldDiff (e.g. partial specs)
      for (const k of Object.keys(requested).sort()) {
        if (diffKeys.has(k) || ['bundle', 'certificatePem'].includes(k)) continue;
        const val = requested[k];
        const bVal = before[k];
        const same = JSON.stringify(bVal ?? null) === JSON.stringify(val ?? null);
        rows.push({
          key: `change-extra:${k}`,
          label: humanizeFieldName(k),
          nowText: formatReadableValue(bVal, k, labelOf),
          requestedText: formatReadableValue(val, k, labelOf),
          status: same ? 'unchanged' : 'changed',
          unchanged: same,
          arrayDiff: extractStringArrayDiff(bVal, val, k) ?? undefined,
          editControl: !same ? resolveChangeEditControl(targetType, k, requested, options?.mayDecide) : undefined,
        });
      }

      // Include unchanged context keys from `before` behind the collapse toggle
      for (const k of Object.keys(before).sort()) {
        if (diffKeys.has(k) || k in requested || ['holder', 'bundle', 'certificatePem'].includes(k)) continue;
        rows.push({
          key: `change-before:${k}`,
          label: humanizeFieldName(k),
          nowText: formatReadableValue(before[k], k, labelOf),
          requestedText: formatReadableValue(before[k], k, labelOf),
          status: 'unchanged',
          unchanged: true,
          arrayDiff: extractStringArrayDiff(before[k], before[k], k) ?? undefined,
        });
      }
    }
  } else if (kind === 'hold' && approval.connectorHold) {
    rows.push({
      key: 'hold-scope',
      label: 'Restriction',
      nowText: 'Active hold',
      requestedText: approval.connectorHold.agentsOnly
        ? 'Agents paused (connector key active)'
        : 'Connector and agents paused for new work',
      status: 'changed',
      unchanged: false,
    });
  } else if (kind === 'lifecycle-stale' && approval.lifecycleStale) {
    const stale = approval.lifecycleStale;
    rows.push({
      key: 'lifecycle-renewal',
      label: 'Lifecycle snapshot',
      nowText: stale.lastRefusalReason ? `Stale (${stale.lastRefusalReason})` : 'Stale',
      requestedText: `Accepted exporter renewal (${stale.pinMode})`,
      status: 'changed',
      unchanged: false,
    });
  } else if (kind === 'skill-publish' && approval.skill) {
    rows.push({
      key: 'skill-version',
      label: 'Skill version',
      nowText: 'Draft / unapproved',
      requestedText: `${approval.skill.name} v${approval.skill.version} (${approval.skill.provenance})`,
      status: 'added',
      unchanged: false,
    });
  } else if (kind === 'native-review' && approval.verification) {
    rows.push({
      key: 'verification-state',
      label: 'Verification state',
      nowText: approval.verification.state,
      requestedText: `Verifier ${approval.verification.verifierHandle ?? approval.verification.verifierPrincipalId}`,
      status: 'changed',
      unchanged: false,
    });
  }

  return {
    changedRows: rows.filter((r) => !r.unchanged),
    unchangedRows: rows.filter((r) => r.unchanged),
  };
}

function resolveChangeEditControl(
  targetType: string,
  field: string,
  requested: Record<string, unknown>,
  mayDecide?: boolean,
): UnifiedDiffRow['editControl'] {
  if (!mayDecide) return undefined;
  if (field === 'expiresAt' && requested.expiresAt) return 'expiresAt';
  if (targetType === 'grant.rows' && field === 'rules') return 'grantRules';
  if ((targetType === 'credential.scopes' || targetType === 'credential.issue') && field === 'scopes') return 'scopes';
  if (targetType === 'credential.issue' && field === 'transport' && (requested.transport ?? 'any') === 'any') {
    return 'transport';
  }
  if (targetType === 'knowledge.compartment' && field === 'projectIds') return 'projectIds';
  if (targetType === 'knowledge.compartment' && field === 'operation' && requested.operation === 'write') {
    return 'operation';
  }
  if (targetType === 'identity.role' && field === 'role') return 'role';
  if (targetType === 'knowledge.source_register' && field === 'allowedNetworks') return 'allowedNetworks';
  if (targetType === 'knowledge.source_register' && field === 'slug') return 'slug';
  return undefined;
}

export function buildApprovalJsonPayload(approval: ApprovalItem): string {
  return JSON.stringify(
    {
      id: approval.id,
      kind: approvalKind(approval),
      status: approval.status,
      requesterPrincipalId: approval.requesterPrincipalId,
      requesterHandle: approval.requesterHandle,
      requestedAt: approval.requestedAt,
      pendingExpiresAt: approval.pendingExpiresAt,
      startsCollectClock: startsCollectClock(approval) ? COLLECT_CLOCK_SENTENCE : null,
      requestedScopes: approval.requestedScopes,
      requestedRules: approval.requestedRules,
      accessRequest: approval.accessRequest ?? null,
      authorityEdit: approval.authorityEdit ?? null,
      change: approval.change ?? null,
      fieldDiff: approval.fieldDiff ?? null,
      stepUpOffer: approval.stepUpOffer ?? null,
    },
    null,
    2,
  );
}

export function formatUtcDateDisplay(iso: string | null | undefined): string {
  if (!iso) return 'Never';
  return formatInstantUtc(iso, formatDateTime(iso, iso));
}

const DIFF_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function grantRulesValid(rules: Array<ProfileRule | null>, expiresAt: string, editedExpiry: string): boolean {
  if (!rules.some(Boolean)) return false;
  if (rules.some((rule) => rule && (rule.verbs.length === 0
    || (rule.selectorForm === 'exact' && (rule.selectorIds.length === 0 || rule.selectorIds.length > 500
      || rule.selectorIds.some((id) => !DIFF_UUID.test(id))))))) return false;
  if (!editedExpiry) return true;
  const chosen = Date.parse(`${editedExpiry}Z`);
  return Number.isFinite(chosen) && chosen > Date.now() && chosen <= Date.parse(expiresAt);
}

export function grantExpiry(editedExpiry: string): string | null {
  return editedExpiry ? new Date(`${editedExpiry}Z`).toISOString() : null;
}

export function authorityEditLifetime(
  choice: '' | 'keep' | 'until-task',
  relatedTaskId: string | null | undefined,
  revertInput: string,
  now = Date.now(),
): { choice: 'keep' } | { choice: 'until-task'; taskId?: string; revertAt?: string } | null {
  if (choice === 'keep') return { choice: 'keep' };
  if (choice !== 'until-task') return null;
  let revertAt: string | undefined;
  if (revertInput) {
    const at = Date.parse(`${revertInput}Z`);
    if (!Number.isFinite(at) || at <= now) return null;
    revertAt = new Date(at).toISOString();
  }
  if (!relatedTaskId && !revertAt) return null;
  return { choice: 'until-task', ...(relatedTaskId ? { taskId: relatedTaskId } : {}), ...(revertAt ? { revertAt } : {}) };
}

export function lifetimeWords(lifetime: { choice: string; taskId?: string | null; revertAt?: string | null }): string {
  if (lifetime.choice === 'keep') return 'keep (until narrowed)';
  const date = lifetime.revertAt ? formatInstantUtc(lifetime.revertAt) : null;
  if (lifetime.taskId && date) return `until this task ends or ${date}, whichever comes first`;
  return date ? `until ${date}` : 'until this task ends';
}

export function revertHintWords(lifetime: { choice: string; taskId?: string | null; revertAt?: string | null }): string {
  const date = lifetime.revertAt ? formatInstantUtc(lifetime.revertAt) : null;
  if (lifetime.taskId && date) return `when this task ends or at ${date}, whichever comes first`;
  return date ? `at ${date}` : 'when this task ends';
}
