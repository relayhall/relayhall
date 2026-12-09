/**
 * The CLI hand-off confirmation page's model (CLI step-up design sections 4.2,
 * 5, 6 and 7.2; slice CS-3). The page reads `GET /auth/cli-handoffs/:id`,
 * which the board builds UNDER THE SIGNED-IN PERSON (a target she cannot read
 * and an absent one are the same `not_found`), and decides nothing itself:
 * every rule is the server's. What lives here is what the page must refuse to
 * SHOW: a request it has no exact renderer for fails closed (section 6.1, N4)
 * and is decided on the dashboard instead, even if the board were to hand the
 * page one.
 */

/** The read hand-off's registry name (C2b). */
export const READ_HANDOFF_ACT = 'approvals.read';

/** The renderer keys the page knows (the board's `target.renderer`). Anything else fails closed. */
export const HANDOFF_RENDERERS = [
  'approval-decision',
  'grant-revoke',
  'grant-bulk-revoke',
  'knowledge-source-registration',
  'knowledge-shared-writer',
  'knowledge-repository-rebuild',
  'knowledge-repository-attach',
  'knowledge-repository-unregister',
  'approvals-read',
] as const;
export type HandoffRendererKey = (typeof HANDOFF_RENDERERS)[number];

/**
 * The approval kinds the page renders exactly (section 6.1). Pinned literally
 * and compared with the board's own list by `cliHandoff.test.ts`: a kind the
 * board adds later stays on the dashboard until its renderer joins here.
 */
export const RENDERABLE_APPROVAL_KINDS = ['agent-mint', 'grant', 'credential', 'authority-edit', 'change'] as const;

/** The change-request target types the page renders exactly (section 6.1), pinned as the board pins them. */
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

/** The approve fields the dashboard drawer sends, which a CLI approval may carry (section 6.1). */
export const APPROVAL_DECISION_FIELDS = [
  'editedScopes', 'editedRules', 'editedExpiresAt', 'editedGranteePrincipalId', 'editedKind', 'editedTransport',
  'editedTargetPrincipalId', 'lifetime', 'editedObject', 'editedChange',
] as const;

/** Whether the page renders this approval exactly. Fails closed on anything absent or unknown. */
export function approvalRenderable(approval: unknown): { ok: true } | { ok: false; kind: string } {
  if (!approval || typeof approval !== 'object') return { ok: false, kind: 'unknown' };
  const record = approval as { kind?: unknown; change?: { targetType?: unknown } | null };
  // An approval without a kind is a mint request (the queue reads it so too).
  const kind = record.kind === undefined || record.kind === null ? 'agent-mint' : String(record.kind);
  if (!(RENDERABLE_APPROVAL_KINDS as readonly string[]).includes(kind)) return { ok: false, kind };
  if (kind !== 'change') return { ok: true };
  const targetType = record.change?.targetType;
  if (typeof targetType !== 'string' || !(RENDERABLE_CHANGE_TARGET_TYPES as readonly string[]).includes(targetType)) {
    return { ok: false, kind: `change:${typeof targetType === 'string' ? targetType : 'unknown'}` };
  }
  return { ok: true };
}

export interface HandoffRequestedBy {
  principalId: string;
  handle: string | null;
  displayName: string | null;
  credentialId: string;
  credentialLabel: string | null;
  requesterFlagSince: string | null;
  sourceIp: string | null;
  clientVersion: string | null;
  clientLabelAsDescribed: string | null;
}

export interface HandoffView {
  id: string;
  kind: 'act' | 'read';
  act: string;
  method: string;
  route: string;
  state: string;
  expiresAt: string;
  request: Record<string, unknown> | null;
  bodyDigest: string | null;
  stepUp: { action: string; targetId: string } | null;
  pairingPhrase: string;
  typedBack: boolean;
  requestedBy: HandoffRequestedBy;
  requesterIsFiler: boolean;
}

export type HandoffTarget =
  | { status: 'found'; renderer: string; view: Record<string, unknown> }
  | { status: 'not_found' }
  | { status: 'not_renderable'; kind: string };

/** What the page may do with a target: render it exactly, or refuse to. */
export type TargetVerdict =
  | { show: 'render'; renderer: HandoffRendererKey; view: Record<string, unknown> }
  | { show: 'not_found' }
  | { show: 'dashboard_only'; kind: string };

/**
 * THE FAIL-CLOSED GATE (section 6.1, N4). Only a found target with a renderer
 * this page knows, and for an approval a kind and change target this page
 * renders exactly, is shown with an Approve control. Everything else is
 * either the concealed not-found or "decided on the dashboard", never a
 * generic approve.
 */
export function targetVerdict(target: HandoffTarget | null | undefined, kind: 'act' | 'read'): TargetVerdict {
  if (kind === 'read') return { show: 'render', renderer: 'approvals-read', view: {} };
  if (!target || target.status === 'not_found') return { show: 'not_found' };
  if (target.status === 'not_renderable') return { show: 'dashboard_only', kind: String(target.kind ?? 'unknown') };
  if (target.status !== 'found') return { show: 'dashboard_only', kind: 'unknown' };
  const renderer = target.renderer;
  if (!(HANDOFF_RENDERERS as readonly string[]).includes(renderer) || renderer === 'approvals-read') {
    return { show: 'dashboard_only', kind: String(renderer) };
  }
  if (renderer === 'approval-decision') {
    const approval = (target.view as { approval?: unknown }).approval;
    const renderable = approvalRenderable(approval);
    if (!renderable.ok) return { show: 'dashboard_only', kind: renderable.kind };
    // The drawer's detail of each kind needs its facts; without them the
    // request cannot be shown exactly, so it is not approved here.
    const record = approval as { kind?: unknown; accessRequest?: unknown; change?: { spec?: unknown } | null; requestedScopes?: unknown; requestedRules?: unknown };
    const kind = record.kind === undefined || record.kind === null ? 'agent-mint' : String(record.kind);
    const complete = Array.isArray(record.requestedScopes) && Array.isArray(record.requestedRules)
      && ((kind !== 'grant' && kind !== 'credential') || (Boolean(record.accessRequest) && typeof record.accessRequest === 'object'))
      && (kind !== 'change' || (Boolean(record.change?.spec) && typeof record.change?.spec === 'object'));
    if (!complete) return { show: 'dashboard_only', kind };
  }
  return { show: 'render', renderer: renderer as HandoffRendererKey, view: target.view ?? {} };
}

/** The act in plain words, by its registry name (section 4.2). */
export const HANDOFF_ACT_WORDS: Record<string, string> = {
  'approval.approve': 'Approve a request waiting for your decision',
  'approval.deny': 'Deny a request waiting for your decision',
  'grant.revoke': 'Revoke one grant',
  'grant.bulk_revoke': 'Revoke the grants listed below that change nobody’s access',
  'knowledge.source.register': 'Register a knowledge source',
  'knowledge.shared-writer.add': 'Add a shared writer to a knowledge source',
  'knowledge.shared-writer.remove': 'Remove a shared writer from a knowledge source',
  'knowledge.repository.rebuild': 'Rebuild a knowledge repository CodeMap',
  'knowledge.repository.attach': 'Attach a knowledge repository to a Group or Project',
  'knowledge.repository.unregister': 'Unregister a knowledge repository',
  [READ_HANDOFF_ACT]: 'Let the program read your approvals inbox for five minutes',
};

export function actWords(act: string): string {
  return HANDOFF_ACT_WORDS[act] ?? 'A request this page has no description for';
}

/**
 * The loopback redirect the board answers after an approval, or null. The
 * page follows ONLY the shape the board accepted at start (section 4.1):
 * http on 127.0.0.1 or [::1], a port, the one callback path, and the code
 * and hand-off id in the query. Anything else is refused, never followed.
 */
export function loopbackRedirect(value: unknown, handoffId: string): string | null {
  if (typeof value !== 'string') return null;
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== 'http:') return null;
  if (url.hostname !== '127.0.0.1' && url.hostname !== '[::1]') return null;
  const port = Number(url.port);
  if (!url.port || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  if (url.pathname !== '/relayhall-cli/callback' || url.username || url.password || url.hash) return null;
  const keys = [...url.searchParams.keys()].sort();
  if (keys.join(',') !== 'code,handoff' || url.searchParams.get('handoff') !== handoffId || !url.searchParams.get('code')) return null;
  return url.toString();
}

/** The typed-back warning (section 4.1), verbatim. */
export const TYPED_BACK_WARNING = 'Type this only into a terminal you are using yourself';
