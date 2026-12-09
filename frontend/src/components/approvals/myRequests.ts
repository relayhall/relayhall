/**
 * MY REQUESTS, the read model (cards aa3f2a58 / 86bdd138, design v0.2 section 3.1):
 * `GET /approvals?view=mine` lists every request filed by the session's Account,
 * its Connectors and their Agents, and nothing else — also for an administrator.
 * The server owns every judgement on a row (who may decide it, whether it can be
 * withdrawn, whether a title is readable); the page only renders what it says.
 */
import type { ApprovalStatus, FieldChange } from './approvals';

export type MyRequestKind = 'agent-mint' | 'grant' | 'credential' | 'authority-edit' | 'change';
export type FiledByLayer = 'account' | 'connector' | 'agent';

export interface MyRequestPrincipal { principalId: string; handle: string | null }

export interface MyRequestItem {
  id: string;
  kind: MyRequestKind | string;
  targetType: string | null;
  summary: string;
  filedBy: MyRequestPrincipal & { layer: FiledByLayer; viaConnector?: MyRequestPrincipal };
  forWhom: MyRequestPrincipal | null;
  status: ApprovalStatus;
  /** A lapse code (WITHDRAWN, CREDENTIAL_ROTATED, …) or a denial reason. */
  statusReason: string | null;
  /** The filer's own reason: untrusted text, rendered as plain text only. */
  reason: string | null;
  requestedAt: string;
  lapsesAt: string | null;
  decidedAt: string | null;
  deciders: { rule: string };
  decidableByYou: boolean;
  needsSomeoneElse: boolean;
  collect: { required: boolean; expiresAt: string | null; collectedAt: string | null } | null;
  refs: {
    task: { id: string; title: string | null } | null;
    phase: { id: string; title: string | null } | null;
    project: { id: string; title: string | null } | null;
  };
  fieldDiff: FieldChange[];
  withdrawable: boolean;
  openIn: string | null;
}

/** The five request kinds the list admits (`kind=`), in the order the page offers them. */
export const MY_REQUEST_KINDS: MyRequestKind[] = ['credential', 'change', 'agent-mint', 'grant', 'authority-edit'];

/** `status=`: open (the default) is pending, or approved and still awaiting collect. */
export const MY_REQUEST_STATES = ['open', 'all', 'pending', 'approved', 'collected', 'denied', 'lapsed', 'fulfilled'] as const;
export type MyRequestState = typeof MY_REQUEST_STATES[number];

export const MY_REQUEST_STATE_LABELS: Record<MyRequestState, string> = {
  open: 'Open (pending or awaiting collection)',
  all: 'All states',
  pending: 'Pending decision only',
  approved: 'Approved',
  collected: 'Collected',
  denied: 'Denied',
  lapsed: 'Lapsed',
  fulfilled: 'Fulfilled',
};

/** One-click views surfaced above the full state dropdown so pending-only vs open is obvious. */
export const MY_REQUEST_QUICK_STATES: readonly { value: MyRequestState; label: string }[] = [
  { value: 'open', label: 'Open (pending or awaiting collect)' },
  { value: 'pending', label: 'Pending decision only' },
  { value: 'all', label: 'All states' },
];

/** Server grammar accepts `needs=` only alongside `open`, `pending`, or `all`. */
export function isNeedsSomeoneElseSupportedState(status: MyRequestState): boolean {
  return status === 'open' || status === 'pending' || status === 'all';
}

export type MyRequestFiledBy = '' | 'me' | 'connectors' | 'agents';

export interface MyRequestFilters {
  status: MyRequestState;
  kind: MyRequestKind | '';
  filedBy: MyRequestFiledBy;
  needsSomeoneElse: boolean;
}

export const DEFAULT_MY_REQUEST_FILTERS: MyRequestFilters = { status: 'open', kind: '', filedBy: '', needsSomeoneElse: false };

/** The query the list sends: always `view=mine` and the state, then only the filters that are set. */
export function myRequestsQuery(filters: MyRequestFilters, cursor?: string | null): string {
  const params = new URLSearchParams({ view: 'mine', status: filters.status });
  if (filters.kind) params.set('kind', filters.kind);
  if (filters.filedBy) params.set('filedBy', filters.filedBy);
  if (filters.needsSomeoneElse && isNeedsSomeoneElseSupportedState(filters.status)) params.set('needs', 'someone-else');
  if (cursor) params.set('cursor', cursor);
  return params.toString();
}

/** The lapse codes the board stores, in words; an unknown code reads as itself. */
const LAPSE_WORDS: Record<string, string> = {
  WITHDRAWN: 'withdrawn by the filer',
  CREDENTIAL_ROTATED: 'the credential that filed it is no longer live',
  COLLECT_TTL_EXPIRED: 'not collected in time',
  PENDING_EXPIRED: 'nobody decided it in time',
};

export function lapseWords(code: string): string {
  return LAPSE_WORDS[code] ?? code;
}
