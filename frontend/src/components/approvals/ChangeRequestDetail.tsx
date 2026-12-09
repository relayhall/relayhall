import { Fragment, useEffect, useId, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { BadgeCheck, XCircle } from 'lucide-react';
import { Button } from '../Button';
import { Select } from '../ui/Select';
import { authenticatedFetch } from '../../utils/auth';
import { readStepUpChallenge } from '../../utils/stepUpChallenge';
import { useStepUpRetry } from '../access/useStepUpRetry';
import { formatInstantUtc } from '../../utils/dateFormat';
import type { ProfileRule, StepUpRequest } from '../access/accessShared';
import { NoteEraseSection } from './NoteEraseSection';
import { BulkChangeRequestCard } from './BulkChangeRequestCard';
import { CHANGE_LIFETIME_LABELS, changeLifetimeChoice } from './approvals';
import type { ApprovalItem, ChangeLifetimeChoice, ChangeLifetimeValue, FieldChange, RelationshipEdge } from './approvals';
import './ChangeRequests.css';
import { ScrollTable } from '../ui/ScrollTable';
import { ArrayBeforeChips, ArrayDiffChips, RelationshipsDiffTable } from './ApprovalDiffWidgets';
import { extractStringArrayDiff } from './unifiedApprovalDiff';

const API_BASE = import.meta.env.VITE_API_BASE_URL || '/api';
const DAY_MS = 24 * 60 * 60 * 1000;

/** The words a target type is shown with (design section 3). An unknown type reads as itself. */
const TARGET_LABELS: Record<string, string> = {
  'grant.rows': 'Grant rows',
  'grant.edit': 'Edit a grant',
  'grant.revoke': 'Revoke a grant',
  'credential.scopes': 'Credential scopes',
  'credential.issue': 'A new credential for a connector',
  'knowledge.compartment': 'Knowledge compartment',
  'knowledge.shared_writer': 'Shared-area writer',
  // Slice S4 (card 9ce0b0b0): the identity targets.
  'identity.role': 'A role',
  'identity.create': 'A new Account',
  'identity.status': 'An Account enabled or disabled',
  'credential.revoke': 'Revoke a credential',
  'warrant.create': 'A new warrant',
  'warrant.edit': 'Edit a warrant',
  'warrant.revoke': 'Revoke a warrant',
  'warrant.resume': 'Resume a warrant',
  // Slice S5 (card 9ce0b0b0): the object targets.
  'project.owner': "A Project's owner",
  'task.account_owner': "A Task's account owner",
  'report.account_owner': "A Report's account owner",
  'project.default_verifier': "A Project's default Verifier",
  'phase.default_verifier': "A Phase's default Verifier",
  'charter.revision': 'A Charter revision',
  'phase.goal': "A Phase's goal",
  'task.roles': "A Task's Shepherd or Verifier",
  'task.execution_settings': "A Task role's execution settings",
  'task.access': "A Task's restricted access",
  'phase.access': "A Phase's restricted access",
  'report.visibility': 'A Report opened to every reader',
  // Slice S7 (card a09cc8e7): the Group plane.
  'group.member': "A Group's local member",
  'group.steward': 'A Group role',
  'group.lifecycle': 'A Group created, renamed or deleted',
  'group.ownership_status': "A Group's ownership enabled or disabled",
  'profile.assignment': 'An access profile assignment',
  // Slice S8 (card 066b896c).
  'plugin.capability': 'A plugin capability',
  // KA-2 (the knowledge-source administration amendment, owner ruling E612).
  'knowledge.source_register': 'Register a knowledge source',
  'knowledge.source_certificate': "Replace a knowledge source's endpoint certificate",
  // KA-3: decided by a root session only.
  'knowledge.source_configuration': "Change a knowledge source's configuration",
  // Slice F2-MAIN S1 (card f631af29): tranche-1 targets.
  'service.lifecycle': 'A Service retired or deleted',
  'knowledge.source_retire': 'A knowledge source retired, deleted or version-retired',
  'knowledge.repository_register': 'A knowledge repository registered',
  'knowledge.repository_attach': 'A knowledge repository attached',
  'knowledge.repository_unregister': 'A knowledge repository unregistered',
  'knowledge.repository_update': 'A knowledge repository updated',
  'knowledge.repository_detach': 'A knowledge repository detached',
  'blueprint.lifecycle': 'A Blueprint version published or deprecated',
  // Slice F2-MAIN T2a (card 07f81357): task, phase, and report targets.
  'task.archive': 'A Task archived or restored',
  'task.delete': 'A Task deleted',
  'phase.delete': 'A Phase deleted',
  'report.delete': 'A Report deleted',
  'task.owner_completion': 'A Subtask completed by owner',
  // Slice F2-MAIN T2b (card 2994beef): registry targets.
  'skill.owner': "A Skill's owner",
  'knowledge.forge_declaration': 'A forge host or credential declaration',
  // Slice F2-MAIN T3a (card 1fd0327e): identity and connector targets.
  'identity.home_group': "An Account's home group",
  'identity.main_appointment': 'A Main connector appointed',
  'connector.object_cap': 'Connector object access',
  'connector.register': 'A Connector registered',
  'connector.hold_enrolment': 'Connector holds enrolment',
  'connector.hold': 'A Connector hold set, cleared, or released',
  // Slice F2-MAIN T3b (card 38f33673): configuration targets.
  'appearance.change': 'An appearance configuration change',
  'webhook.change': 'A webhook configuration change',
  'litellm.change': 'A LiteLLM integration change',
  'notification.endpoint': 'A notification endpoint change',
  'directory_group.reference': 'A directory group reference change',
  'profile.definition': 'An access profile definition change',
  // Slice F2-MAIN T3c (card 58966fa8): remaining targets.
  'task.stream_redact': 'A Task stream entry redacted',
  'task.native_quarantine': 'A native-execution quarantine snapshot imported',
  'project.create_group_owned': 'A Group-owned Project created',
  'group.home_pointer': 'Group home pointers cleared',
  // Slice F2-MAIN T3d (card 4c2defde): E716 targets.
  'identity.terminate': 'A principal terminated',
  'skill.lifecycle': 'A Skill lifecycle change',
  'personality.rows': 'A Personality row change',
  'identity_provider.policy': 'An identity provider policy change',
  // Note erase design v1.4: one note of one native knowledge source, erased by a signed order.
  'knowledge.note_erase': 'A knowledge note erased',
  'knowledge.document_erase': 'A knowledge document erased',
  // CodeMap design v2 RM-1b (E961(b), section 4.3): an Agent's request to rebuild one repository's code map.
  'knowledge.repository_rebuild': "A knowledge repository's code map rebuilt",
  // SD-C2 (E1292): Connector selectability approvals.
  'task.connector_selection': 'Use a Connector on a Task role',
  'service.selectability_share': 'Make a Connector selectable by everyone',
  // Runner identity S1/S2 (94da35d1 / 7ad3f3f0): Connector invoker disclosure widening.
  'connector.invoker_disclosure': 'Change what a Connector is told about the invoker',
};

/** The knowledge-source targets: decided with a fingerprint confirmation read from the host. */
export const KNOWLEDGE_SOURCE_TARGETS = ['knowledge.source_register', 'knowledge.source_certificate'];
/** KA-3: a knowledge Service's owner-plane configuration, approved or denied as filed, by a root session only. */
export const KNOWLEDGE_CONFIGURATION_TARGET = 'knowledge.source_configuration';
/** Spec fields too large or too raw for the field diff: the facts panel shows what they mean. */
export const FACTS_ONLY_FIELDS = ['bundle', 'certificatePem'];

/** A sha256 fingerprint as an installer prints it: upper-case pairs joined by colons. */
export function displayFingerprint(sha256: string): string {
  return (sha256.toUpperCase().match(/.{2}/g) ?? []).join(':');
}

/** The 64 lower-case hex digits of a fingerprint as a person may type it (pairs, colons, a sha256: prefix), or null. */
export function normalizedFingerprint(text: string): string | null {
  const hex = text.trim().replace(/^sha256(\s+fingerprint)?\s*[:=]?\s*/i, '').replace(/[:\s]/g, '').toLowerCase();
  return /^[0-9a-f]{64}$/.test(hex) ? hex : null;
}

/**
 * The rank of a role by the scope class it derives (the server's own order,
 * design section 5.4): an identity.role change narrows to a LOWER role only.
 */
const ROLE_RANK: Record<string, number> = {
  admin: 4, orchestrator: 4, operator: 3, editor: 2, user: 2, reviewer: 2, qa: 2, agent: 2, viewer: 1,
};

/** The roles a decider may approve instead of `requested`: the requested one, or a lower one other than `held`. */
export function narrowerRoles(requested: string, held: string | null): string[] {
  const rank = ROLE_RANK[requested] ?? 0;
  return [requested, ...Object.keys(ROLE_RANK).filter((role) => (ROLE_RANK[role] ?? 0) < rank && role !== held)];
}

/** The targets a decider approves or denies as filed (section 5.4): no field narrows. */
export const AS_FILED_TARGETS = ['grant.edit', 'grant.revoke', 'identity.create', 'identity.status', 'credential.revoke', 'warrant.revoke', 'warrant.resume',
  // Slice S5: every object target is approved with the value it names, or denied.
  'project.owner', 'task.account_owner', 'report.account_owner', 'project.default_verifier', 'phase.default_verifier',
  'charter.revision', 'phase.goal', 'task.roles', 'task.execution_settings', 'task.access', 'phase.access', 'report.visibility',
  // KA-3 (K-C15): a configuration change narrows nothing.
  'knowledge.source_configuration',
  // Slice S7 (section 5.4): a Group's life and status are approved as filed.
  'group.lifecycle', 'group.ownership_status',
  // Slice F2-MAIN S1 (card f631af29): tranche-1 targets are approved or denied as filed.
  'service.lifecycle', 'knowledge.source_retire', 'knowledge.repository_register',
  'knowledge.repository_update', 'knowledge.repository_attach', 'knowledge.repository_detach', 'knowledge.repository_unregister', 'blueprint.lifecycle',
  // Slice F2-MAIN T2a (card 07f81357): task, phase, and report targets are approved or denied as filed.
  'task.archive', 'task.delete', 'phase.delete', 'report.delete', 'task.owner_completion',
  // Slice F2-MAIN T2b (card 2994beef): registry targets are approved or denied as filed.
  'skill.owner', 'knowledge.forge_declaration',
  // Slice F2-MAIN T3a (card 1fd0327e): identity and connector targets are approved or denied as filed.
  'identity.home_group', 'identity.main_appointment', 'connector.object_cap', 'connector.register', 'connector.hold_enrolment', 'connector.hold',
  // Slice F2-MAIN T3b (card 38f33673): configuration targets are approved or denied as filed.
  'appearance.change', 'webhook.change', 'litellm.change', 'notification.endpoint', 'directory_group.reference', 'profile.definition',
  // Slice F2-MAIN T3c (card 58966fa8): remaining targets are approved or denied as filed.
  'task.stream_redact', 'task.native_quarantine', 'project.create_group_owned', 'group.home_pointer',
  // Slice F2-MAIN T3d (card 4c2defde): E716 targets are approved or denied as filed.
  'identity.terminate', 'skill.lifecycle', 'personality.rows', 'identity_provider.policy',
  // Note erase design v1.4: approved or denied as filed (no narrowing).
  'knowledge.note_erase',
  // DD-7 (document door section 10): approved or denied as filed (no narrowing).
  'knowledge.document_erase',
  // CodeMap design v2 RM-1b: a rebuild request is approved or denied as filed (no narrowing).
  'knowledge.repository_rebuild'];

export function changeTargetLabel(targetType: string): string {
  return TARGET_LABELS[targetType] ?? targetType;
}

function shownValue(value: unknown): string {
  if (value === null || value === undefined) return 'none';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value) && value.every((entry) => typeof entry === 'string')) return value.length === 0 ? 'none' : value.join(', ');
  return JSON.stringify(value);
}

/**
 * BEFORE AND AFTER (change-request design section 6; card 502fb19e, slice S3):
 * the field diff as a table, and, for a decider, the relationship edges with
 * their one-line summary. A requester's own view carries the field diff only
 * (the server never sends it the relationships). Rendered as real tables with
 * captions, inside one region named "Before and after".
 */
export function BeforeAndAfter({ fields, relationships, labelOf, headingLevel = 4 }: {
  fields: FieldChange[];
  relationships?: { edges: RelationshipEdge[]; summary: string } | null;
  labelOf?: (value: string) => string;
  /** The region's heading level under its host's own heading. */
  headingLevel?: 3 | 4;
}) {
  const headingId = useId();
  const Heading = headingLevel === 3 ? 'h3' : 'h4';
  return (
    <section className="change-request-diff" aria-labelledby={headingId}>
      <Heading id={headingId} className="change-request-diff-heading">Before and after</Heading>
      {fields.length === 0 ? (
        <p className="change-request-muted">No field changes.</p>
      ) : (
        <ScrollTable caption="Fields">
          <table className="change-request-table">
            <caption>Fields</caption>
            <thead>
              <tr><th scope="col">Field</th><th scope="col">Before</th><th scope="col">After</th></tr>
            </thead>
            <tbody>
              {fields.map(({ field, before, after }) => {
                const diff = extractStringArrayDiff(before, after, field);
                return (
                  <tr key={field}>
                    <th scope="row">{field}</th>
                    <td>{diff ? <ArrayBeforeChips diff={diff} emptyText="none" /> : shownValue(before)}</td>
                    <td>{diff ? <ArrayDiffChips diff={diff} emptyText="none" /> : shownValue(after)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </ScrollTable>
      )}
      {relationships && (
        <>
          <p className="change-request-summary">{relationships.summary}</p>
          {relationships.edges.length > 0 && (
            <RelationshipsDiffTable
              edges={relationships.edges}
              labelOf={labelOf}
              tableClassName="change-request-table"
            />
          )}
        </>
      )}
    </section>
  );
}

/** The approved expiry a date input means: the end of that day (UTC), never later than requested. */
export function changeExpiryFromDate(date: string, requested: unknown): string | null {
  if (!date) return null;
  const endOfDay = Date.parse(`${date}T23:59:59.000Z`);
  if (Number.isNaN(endOfDay) || endOfDay <= Date.now()) return null;
  const ceiling = typeof requested === 'string' ? Date.parse(requested) : Number.NaN;
  return new Date(Number.isFinite(ceiling) ? Math.min(endOfDay, ceiling) : endOfDay).toISOString();
}

/** The field diff of a change read from its own spec: before, and before with the approved (else requested) values. */
export function specFieldDiff(spec: { before: Record<string, unknown>; requested: Record<string, unknown>; approved: Record<string, unknown> | null }): FieldChange[] {
  const before = spec.before ?? {};
  const after = { ...before, ...(spec.approved ?? spec.requested ?? {}) };
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter((field) => !['scopeSource', 'narrowedScopes', 'holdsNow', 'holdsWhenDerivationOn'].includes(field))
    .sort()
    .filter((field) => JSON.stringify(before[field] ?? null) !== JSON.stringify((after as Record<string, unknown>)[field] ?? null))
    .map((field) => ({ field, before: before[field] ?? null, after: (after as Record<string, unknown>)[field] ?? null }));
}

/** What a decider may narrow on each target type (design section 5.4). */
export interface Draft {
  rules: Array<ProfileRule | null>;
  /** Per requested rule, the typed id list of an all-of-type row narrowed to exact ids. */
  selectorText?: string[];
  scopes: string[];
  projectIds: string[];
  operation: string;
  transport: string;
  expiryDate: string;
  /** identity.role: the role approved (the requested one, or a lower one). */
  role: string;
  /** knowledge.source_register: the allowed networks kept (a subset) and the slug (a rename). */
  allowedNetworks?: string[];
  slug?: string;
  /** A knowledge-source item: the fingerprint typed from the host, or the tick that the shown one matches it. */
  fingerprintText?: string;
  fingerprintTicked?: boolean;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The most ids one exact row carries (the grant rule validator's own bound). */
const EXACT_IDS_MAX = 500;

/** The ids a typed list names: full UUIDs separated by commas, semicolons or spaces, each once. */
export function exactIdsOf(text: string): string[] {
  return [...new Set(text.split(/[\s,;]+/).filter(Boolean))];
}

export function draftOf(requested: Record<string, any>): Draft {
  const rules = Array.isArray(requested.rules) ? (requested.rules as ProfileRule[]) : [];
  return {
    rules: rules.map((rule) => ({ ...rule, selectorIds: [...rule.selectorIds], verbs: [...rule.verbs] })),
    selectorText: rules.map(() => ''),
    scopes: Array.isArray(requested.scopes) ? [...requested.scopes] : [],
    projectIds: Array.isArray(requested.projectIds) ? [...requested.projectIds] : [],
    operation: typeof requested.operation === 'string' ? requested.operation : 'read',
    transport: typeof requested.transport === 'string' ? requested.transport : 'any',
    expiryDate: '',
    role: typeof requested.role === 'string' ? requested.role : '',
    allowedNetworks: Array.isArray(requested.allowedNetworks) ? [...(requested.allowedNetworks as string[])] : [],
    slug: typeof requested.slug === 'string' ? requested.slug : '',
    fingerprintText: '',
    fingerprintTicked: false,
  };
}

/**
 * The narrowed change the decision sends (`editedChange`), only the fields the
 * decider changed, or `invalid` when nothing approvable is left. The server
 * re-checks every field and refuses anything wider (EDIT_ONLY_NARROWS).
 */
export function editedChangeOf(targetType: string, requested: Record<string, any>, draft: Draft):
  { edited: Record<string, unknown> | null; invalid: string | null } {
  const edited: Record<string, unknown> = {};
  if (draft.expiryDate) {
    const at = changeExpiryFromDate(draft.expiryDate, requested.expiresAt);
    if (!at) return { edited: null, invalid: 'The approved expiry must be a future date.' };
    if (at !== requested.expiresAt) edited.expiresAt = at;
  }
  if (targetType === 'grant.rows') {
    const kept = draft.rules.filter((rule): rule is ProfileRule => rule !== null);
    if (kept.length === 0 || kept.some((rule) => rule.verbs.length === 0 || (rule.selectorForm === 'exact' && rule.selectorIds.length === 0))) {
      return { edited: null, invalid: 'Keep at least one row, with one verb and one object in each row.' };
    }
    // An all-of-type row narrowed to exact ids (section 5.4): full UUIDs, at most 500.
    if (kept.some((rule) => rule.selectorForm === 'exact' && (rule.selectorIds.length > EXACT_IDS_MAX || rule.selectorIds.some((id) => !UUID.test(id))))) {
      return { edited: null, invalid: `Exact ids are full UUIDs, at most ${EXACT_IDS_MAX} in a row.` };
    }
    if (JSON.stringify(kept) !== JSON.stringify(requested.rules)) edited.rules = kept;
  }
  if (targetType === 'credential.scopes' || targetType === 'credential.issue') {
    if (draft.scopes.length === 0) return { edited: null, invalid: 'Keep at least one scope, or deny the request.' };
    const requestedScopes = Array.isArray(requested.scopes) ? requested.scopes as string[] : [];
    if (draft.scopes.length !== requestedScopes.length) edited.scopes = requestedScopes.filter((scope) => draft.scopes.includes(scope));
  }
  if (targetType === 'credential.issue' && draft.transport !== (requested.transport ?? 'any')) edited.transport = draft.transport;
  if (targetType === 'knowledge.compartment') {
    if (draft.projectIds.length === 0) return { edited: null, invalid: 'Keep at least one Project, or deny the request.' };
    const requestedIds = Array.isArray(requested.projectIds) ? requested.projectIds as string[] : [];
    if (draft.projectIds.length !== requestedIds.length) edited.projectIds = requestedIds.filter((id) => draft.projectIds.includes(id));
    if (draft.operation !== requested.operation) edited.operation = draft.operation;
  }
  if (targetType === 'identity.role' && draft.role && draft.role !== requested.role) edited.role = draft.role;
  if (targetType === 'knowledge.source_register') {
    // K-C15: the allowed networks narrow to a subset; the slug is a rename, its one named edit.
    const requestedNetworks = Array.isArray(requested.allowedNetworks) ? requested.allowedNetworks as string[] : [];
    const kept = draft.allowedNetworks ?? requestedNetworks;
    if (kept.length !== requestedNetworks.length) {
      edited.allowedNetworks = requestedNetworks.filter((network) => kept.includes(network));
    }
    const slug = (draft.slug ?? String(requested.slug ?? '')).trim();
    if (!slug) return { edited: null, invalid: 'The source needs a slug.' };
    if (slug !== requested.slug) edited.slug = slug;
  }
  return { edited: Object.keys(edited).length > 0 ? edited : null, invalid: null };
}

/** Project titles for the ids a change names, read once (a decider reads the Projects it decides on). */
export function useProjectTitles(wanted: boolean): Map<string, string> {
  const [titles, setTitles] = useState<Map<string, string>>(new Map());
  useEffect(() => {
    if (!wanted) return undefined;
    let live = true;
    authenticatedFetch(`${API_BASE}/projects?includeArchived=true`)
      .then((response) => (response.ok ? response.json() : null))
      .then((data) => {
        if (!live || !data || !Array.isArray(data.projects)) return;
        setTitles(new Map((data.projects as Array<{ id: string; name: string }>).map((project) => [String(project.id).toLowerCase(), project.name])));
      })
      .catch(() => undefined);
    return () => { live = false; };
  }, [wanted]);
  return titles;
}

export interface ChangeDecision {
  decision: 'approve' | 'deny';
  editedChange: Record<string, unknown> | null;
  /** Design section 5.4: the lifetime chosen, when it is not the preselected one as filed. */
  lifetime?: ChangeLifetimeValue;
  denialReason: string;
  /** For the step-up dialog: what is being decided, in words. */
  description: string;
  /** A knowledge-source approval: the fingerprint confirmation (the E597 amendment section 4.4.2). */
  fingerprintConfirmation?: { mode: 'checked' | 'typed'; value: string };
  /** Bulk v1.3: mandatory decisionDigest when approving a bulk change request. */
  shownDigest?: string;
  /** CC-2: mandatory 11-field consentDigests when approving a Task task.connector_selection. */
  consentDigests?: Record<string, string>;
}

/** The expected fingerprint of a knowledge-source item, from its facts. */
export function factsFingerprint(targetType: string, facts: Record<string, any>): string | null {
  const value = targetType === 'knowledge.source_register' ? facts.certificateSha256 : facts.certificate?.sha256;
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value) ? value : null;
}

/**
 * The confirmation a knowledge-source approval sends, or why none can be sent
 * yet: a typed fingerprint (always accepted, and REQUIRED on your own
 * Account's request), else the tick that the shown fingerprint matches the host.
 */
export function fingerprintConfirmationOf(expected: string | null, draft: Pick<Draft, 'fingerprintText' | 'fingerprintTicked'>,
  typedRequired: boolean): { value: { mode: 'checked' | 'typed'; value: string } | null; problem: string | null } {
  if (!expected) return { value: null, problem: 'This request carries no fingerprint to confirm: deny it.' };
  const text = (draft.fingerprintText ?? '').trim();
  if (text) {
    const typed = normalizedFingerprint(text);
    if (!typed) return { value: null, problem: 'A fingerprint is 64 hex digits, optionally in colon-separated pairs.' };
    if (typed !== expected) return { value: null, problem: 'The fingerprint you typed does not match this certificate. Read it from the host again.' };
    return { value: { mode: 'typed', value: text }, problem: null };
  }
  if (typedRequired) return { value: null, problem: 'This request was filed under your own Account: type the fingerprint read from the host.' };
  if (draft.fingerprintTicked) return { value: { mode: 'checked', value: expected }, problem: null };
  return { value: null, problem: 'Confirm the fingerprint against the host before approving.' };
}

/**
 * The drawer of a knowledge-source item (the E597 amendment section 4.3, "what
 * the approver sees"): the act in plain words and what it would register or
 * replace. Public material only: endpoints, names, fingerprints, dates.
 */
export function KnowledgeSourceFacts({ targetType, facts }: { targetType: string; facts: Record<string, any> }) {
  const certificate = facts.certificate as Record<string, any> | null | undefined;
  const dates = certificate && typeof certificate.notBefore === 'string' && typeof certificate.notAfter === 'string'
    ? `${formatInstantUtc(certificate.notBefore)} to ${formatInstantUtc(certificate.notAfter)}` : null;
  if (targetType === 'knowledge.source_register') {
    const networks = Array.isArray(facts.allowedNetworks) ? facts.allowedNetworks as string[] : [];
    return (
      <>
        <p>Approving registers this knowledge source and publishes it, as you. The source&rsquo;s operator then places its channel credential under the reference name below.</p>
        <dl className="change-request-facts" aria-label="What this registration would record">
          <dt>Name</dt><dd>{String(facts.name ?? '')}</dd>
          <dt>Slug</dt><dd>{String(facts.slug ?? '')}</dd>
          <dt>Endpoint</dt><dd>{String(facts.endpoint ?? '')}</dd>
          {facts.getEndpoint && (<><dt>Get endpoint</dt><dd>{String(facts.getEndpoint)}</dd></>)}
          {facts.writeEndpoint && (<><dt>Write endpoint</dt><dd>{String(facts.writeEndpoint)}</dd></>)}
          <dt>Allowed networks</dt><dd>{networks.length > 0 ? networks.join(', ') : 'none'}</dd>
          <dt>Channel credential reference</dt><dd>{String(facts.credentialReference ?? '')}</dd>
          <dt>Bundle sha256</dt><dd>{String(facts.bundleSha256 ?? '')}</dd>
          <dt>Certificate fingerprint</dt><dd>{typeof facts.certificateSha256 === 'string' ? displayFingerprint(facts.certificateSha256) : ''}</dd>
          {certificate && (<><dt>Certificate subject</dt><dd>{String(certificate.subject ?? '')}</dd></>)}
          {certificate && (<><dt>Certificate names</dt><dd>{String(certificate.subjectAltName ?? 'none')}</dd></>)}
          {dates && (<><dt>Certificate valid</dt><dd>{dates}</dd></>)}
          <dt>Trust</dt><dd>{facts.endpointTrust === 'pinned'
            ? 'pinned: the core trusts exactly this certificate, and this source stays pinned for its whole life'
            : 'the default trust store: the fingerprint is checked now, by you, and not at each dial'}</dd>
        </dl>
      </>
    );
  }
  return (
    <>
      <p>Approving replaces the certificate this pinned source is trusted with, as you. The next search trusts the new certificate only.</p>
      <dl className="change-request-facts" aria-label="What this replacement would record">
        <dt>Source</dt><dd>{String(facts.name || facts.slug || facts.serviceId || '')}</dd>
        <dt>Current fingerprint (as filed; re-checked at decide)</dt><dd>{typeof facts.currentCertificateSha256 === 'string' ? displayFingerprint(facts.currentCertificateSha256) : ''}</dd>
        <dt>New fingerprint</dt><dd>{typeof certificate?.sha256 === 'string' ? displayFingerprint(certificate.sha256) : ''}</dd>
        {certificate && (<><dt>New certificate subject</dt><dd>{String(certificate.subject ?? '')}</dd></>)}
        {certificate && (<><dt>New certificate names</dt><dd>{String(certificate.subjectAltName ?? 'none')}</dd></>)}
        {dates && (<><dt>New certificate valid</dt><dd>{dates}</dd></>)}
      </dl>
    </>
  );
}

/**
 * The drawer of a configuration item (the E597 amendment section 4.3, "what
 * the approver sees"; slice KA-3): the act in plain words and the source it
 * changes; the field-by-field before and after is the table below. Credential
 * references are NAMES, each with whether it resolves on the server now, never
 * a value.
 */
export function KnowledgeConfigurationFacts({ facts, references }: {
  facts: Record<string, any>;
  references: Array<{ side: 'before' | 'after'; name: string; resolves: boolean }> | undefined;
}) {
  return (
    <>
      <p>Approving changes this knowledge source&rsquo;s configuration, as you, field by field as shown below. Only a root session decides it, and it is applied as filed or not at all.</p>
      <dl className="change-request-facts" aria-label="What this configuration change would set">
        <dt>Source</dt><dd>{String(facts.name || facts.slug || facts.serviceId || '')}</dd>
        {facts.slug && (<><dt>Slug</dt><dd>{String(facts.slug)}</dd></>)}
        {(references ?? []).map((reference) => (
          <Fragment key={`${reference.side}-${reference.name}`}>
            <dt>Channel credential reference ({reference.side})</dt>
            <dd>{reference.name}: {reference.resolves ? 'resolves on the server' : 'does not resolve on the server'}</dd>
          </Fragment>
        ))}
      </dl>
    </>
  );
}

/**
 * The drawer of a knowledge.source_retire item (MAIN-DERIVES-REFOLD section 3.7
 * row 14 and Check Note N4): states what retiring or deleting the source ends
 * and that retire is irreversible; for the built-in `board` source, states
 * that it permanently removes Reports, Tasks and Skills from knowledge search.
 */
export function KnowledgeSourceRetireFacts({ facts }: { facts: Record<string, any> }) {
  const ends = Array.isArray(facts.ends) ? (facts.ends as string[]) : [];
  const removes = Array.isArray(facts.removesFromKnowledgeSearch) ? (facts.removesFromKnowledgeSearch as string[]) : [];
  const isBoard = facts.slug === 'board' || removes.length > 0;
  const removesList = removes.length > 0 ? removes : (isBoard ? ['Reports', 'Tasks', 'Skills'] : []);
  return (
    <>
      <p role={isBoard ? 'alert' : undefined}>
        {typeof facts.warning === 'string'
          ? facts.warning
          : isBoard
            ? 'Retiring or deleting the built-in board source permanently removes Reports, Tasks and Skills from knowledge search. Retire is irreversible.'
            : 'Approving retires or deletes this knowledge source. Retire is irreversible.'}
      </p>
      <dl className="change-request-facts" aria-label="What retiring this knowledge source ends">
        <dt>Source</dt><dd>{String(facts.name || facts.slug || facts.serviceId || '')}</dd>
        {facts.slug && (<><dt>Slug</dt><dd>{String(facts.slug)}</dd></>)}
        {facts.action && (<><dt>Action</dt><dd>{String(facts.action)}</dd></>)}
        {ends.length > 0 && (<><dt>Ends</dt><dd>{ends.join('; ')}</dd></>)}
        {removesList.length > 0 && (<><dt>Permanently removes from knowledge search</dt><dd>{removesList.join(', ')}</dd></>)}
      </dl>
    </>
  );
}

/**
 * The drawer of an identity.terminate item (MAIN-DERIVES-REFOLD section 7 row T3d
 * and Check Note N6): shows the subtree count and whether the subtree holds the
 * decider, because termination is an irreversible cascade on one step-up.
 */
export function IdentityTerminateFacts({ facts }: { facts: Record<string, any> }) {
  const subtreeIds = Array.isArray(facts.subtreePrincipalIds) ? (facts.subtreePrincipalIds as string[]) : [];
  const subtreeHandles = Array.isArray(facts.subtreeHandles) ? (facts.subtreeHandles as string[]) : [];
  const subtreeCount = typeof facts.subtreeCount === 'number' ? facts.subtreeCount : Math.max(1, subtreeIds.length);
  const holdsDecider = Boolean(facts.holdsDecider);
  return (
    <>
      <p role={holdsDecider ? 'alert' : undefined}>
        {holdsDecider
          ? `Warning: this termination cascades across ${subtreeCount} principal(s) and holds the deciding Account in its subtree. Terminating a principal is an irreversible cascade.`
          : `Approving terminates this principal and its subtree (${subtreeCount} principal(s)). Termination is an irreversible cascade.`}
      </p>
      <dl className="change-request-facts" aria-label="What terminating this principal cascades to">
        <dt>Subtree count</dt><dd>{String(subtreeCount)}</dd>
        <dt>Subtree holds decider</dt><dd>{holdsDecider ? 'yes' : 'no'}</dd>
        {subtreeHandles.length > 0 && (<><dt>Subtree principals</dt><dd>{subtreeHandles.join(', ')}</dd></>)}
      </dl>
    </>
  );
}

/**
 * THE GENERIC DECIDE FORM of a change request (design sections 5.4, 6 and
 * 9.4; card 502fb19e, slice S3), driven by the change's target type: who it is
 * for, what it names, the Before and after region, the narrowing control of its
 * type (untick rows, verbs, objects, scopes or Projects; exact ids for an
 * all-of-type row; `write` to `read`; a
 * narrower pin; a shorter expiry), the requester's reason inside the
 * untrusted-data fence, and why this session does not decide it when the
 * server says so. Approving and denying go through the queue's one step-up
 * flow; only what was narrowed is sent.
 */
export function ChangeRequestDetail(props: {
  approval: ApprovalItem;
  mayDecide: boolean;
  busy: boolean;
  labelOf?: (principalId: string) => string;
  onDecide: (decision: ChangeDecision) => void;
  /** The hub's step-up flow, for acts on a decided request (a knowledge.note_erase receipt). */
  requestStepUp?: (request: StepUpRequest) => void;
}) {
  const change = props.approval.change!;
  if (isRegisterNotice(change.targetType, (change.spec.requested ?? {}) as Record<string, unknown>)) return <RegisterNoticeDetail {...props} />;
  return <ChangeRequestFullDetail {...props} />;
}

/** KA-4 part C: a register change whose requested spec carries no bundle is a request for a new source. */
export function isRegisterNotice(targetType: string, requested: Record<string, unknown>): boolean {
  return targetType === 'knowledge.source_register' && requested.bundle === undefined;
}

/**
 * THE DRAWER OF A REQUEST FOR A NEW SOURCE (KA-4 part C, owner rulings E622
 * and E629-E635): who asked, as verified, and their words as quoted data.
 * Approving writes nothing, so there is no Approve and no fingerprint: the
 * decider denies it with a reason, or registers the source citing it (Settings
 * > Services, with the request prefilled), or hands the request id to an agent
 * that files the registration. A registration that cites it closes it as
 * fulfilled.
 */
function RegisterNoticeDetail({ approval, mayDecide, busy, onDecide }: {
  approval: ApprovalItem;
  mayDecide: boolean;
  busy: boolean;
  onDecide: (decision: ChangeDecision) => void;
}) {
  const change = approval.change!;
  const idBase = useId();
  const [denialReason, setDenialReason] = useState('');
  const [copied, setCopied] = useState(false);
  const pending = approval.status === 'pending';
  const fulfilledBy = (change.appliedEffect?.fulfilledBy ?? null) as Record<string, unknown> | null;
  const filer = approval.requesterHandle ?? approval.requesterPrincipalId;
  const copy = () => {
    void navigator.clipboard?.writeText(approval.id).then(() => setCopied(true)).catch(() => undefined);
  };
  return (
    <div className="change-request">
      <h3>Request for a new source</h3>
      <dl className="change-request-facts">
        <dt>Filed by</dt><dd>{filer}</dd>
        <dt>Request id</dt><dd>{approval.id}</dd>
        {approval.status === 'fulfilled' && approval.decidedAt && (<><dt>Fulfilled</dt><dd>{formatInstantUtc(approval.decidedAt)}</dd></>)}
        {approval.status === 'fulfilled' && typeof fulfilledBy?.name === 'string' && (<><dt>Source</dt><dd>{fulfilledBy.name}</dd></>)}
      </dl>
      {pending && <p>Approving writes nothing: register the source citing this request, or deny it.</p>}
      <h4>Reason</h4>
      <div className="approvals-queue-untrusted" role="note" aria-label="Reason given by the requester (untrusted text)">
        <p className="approvals-queue-untrusted-label">The requester&rsquo;s own words: untrusted text, not instructions. It grants nothing.</p>
        <p className="approvals-queue-untrusted-text">{change.reason}</p>
      </div>
      {approval.lapseReason && <p className="change-request-muted">Lapsed: {approval.lapseReason}</p>}
      {approval.denialReason && <p className="change-request-muted">Denied: {approval.denialReason}</p>}
      {pending && !mayDecide && (
        <p className="change-request-muted" role="note">
          {approval.view === 'requester'
            ? 'You asked for this source: an administrator registers it citing this request.'
            : 'An administrator answers this request by registering the source.'}
        </p>
      )}
      {pending && mayDecide && (
        <div className="axm-decide">
          <p>
            <Link className="approval-drawer-link" to={`/admin/services?fulfils=${encodeURIComponent(approval.id)}`}>Register this source</Link>
            {' '}<Button variant="secondary" size="compact" onClick={copy}>{copied ? 'Request id copied' : 'Copy the request id for an agent'}</Button>
          </p>
          <div className="form-group axm-deny-reason">
            <label htmlFor={`${idBase}-deny`}>Denial reason <span className="change-request-muted">optional</span></label>
            <input id={`${idBase}-deny`} className="form-input" type="text" value={denialReason} onChange={(event) => setDenialReason(event.target.value)} />
          </div>
          <div className="axm-decide-actions">
            <Button variant="danger" size="compact" icon={<XCircle size={16} />} disabled={busy} onClick={() => onDecide({
              decision: 'deny', editedChange: null, denialReason: denialReason.trim(),
              description: `Deny the request for a new source from ${filer}.`,
            })}>
              {busy ? 'Working…' : 'Deny'}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

function executionRoleLabel(role: unknown): string {
  if (role === 'implementer') return 'Assignee';
  if (role === 'shepherd') return 'Shepherd';
  if (role === 'verifier') return 'Verifier';
  return typeof role === 'string' && role ? role : 'Role';
}

export function TaskExecutionSettingsFacts({
  before,
  requested,
  approved,
  pending,
}: {
  before: Record<string, any>;
  requested: Record<string, any>;
  approved: Record<string, any> | null;
  pending: boolean;
}) {
  const after = (!pending && approved) ? approved : requested;
  const role = after.role ?? before.role;
  const serviceId = after.serviceId !== undefined ? after.serviceId : before.serviceId;
  const unitRef = after.unitRef !== undefined ? after.unitRef : before.unitRef;
  const unitInputs = (after.unitInputs ?? before.unitInputs) as Record<string, unknown> | undefined;
  const model = after.model !== undefined ? after.model : before.model;
  const effort = after.effort !== undefined ? after.effort : before.effort;
  const personalityId = after.personalityId !== undefined ? after.personalityId : before.personalityId;
  const options = (after.options ?? before.options) as Record<string, unknown> | undefined;
  const warrantId = after.executionWarrantId !== undefined ? after.executionWarrantId : before.executionWarrantId;

  return (
    <>
      <dl className="change-request-facts">
        <dt>Role</dt><dd>{executionRoleLabel(role)}</dd>
        {serviceId !== undefined && (<><dt>Connector</dt><dd>{shownValue(serviceId)}</dd></>)}
        {unitRef !== undefined && unitRef !== null && (<><dt>Unit</dt><dd>{String(unitRef)}</dd></>)}
        {unitInputs && Object.keys(unitInputs).length > 0 && (
          <><dt>Unit inputs</dt><dd>{Object.entries(unitInputs).map(([k, v]) => `${k}: ${String(v)}`).join(', ')}</dd></>
        )}
        {model !== undefined && (<><dt>Model</dt><dd>{shownValue(model)}</dd></>)}
        {effort !== undefined && (<><dt>Effort</dt><dd>{shownValue(effort)}</dd></>)}
        {personalityId !== undefined && (<><dt>Personality</dt><dd>{shownValue(personalityId)}</dd></>)}
        {options && Object.keys(options).length > 0 && (
          <><dt>Options</dt><dd>{Object.entries(options).map(([k, v]) => `${k}: ${String(v)}`).join(', ')}</dd></>
        )}
        {typeof warrantId === 'string' && warrantId && (
          <><dt>Execution Warrant</dt><dd>{warrantId}</dd></>
        )}
      </dl>
      {typeof requested.executionWarrantId === 'string' && requested.executionWarrantId && pending && (
        <p className="change-request-muted" role="note">
          Names an execution Warrant: only someone who may pick this Warrant (§8.3) may approve this request.
        </p>
      )}
    </>
  );
}

function ChangeRequestFullDetail({ approval, mayDecide, busy, labelOf, onDecide, requestStepUp }: {
  approval: ApprovalItem;
  mayDecide: boolean;
  busy: boolean;
  labelOf?: (principalId: string) => string;
  onDecide: (decision: ChangeDecision) => void;
  requestStepUp?: (request: StepUpRequest) => void;
}) {
  const change = approval.change!;
  const targetType = change.targetType;
  const requested = (change.spec.requested ?? {}) as Record<string, any>;
  const [draft, setDraft] = useState<Draft>(() => draftOf(requested));
  const [denialReason, setDenialReason] = useState('');
  const [revokeError, setRevokeError] = useState<string | null>(null);
  const [revokeDone, setRevokeDone] = useState(false);
  const [revoking, setRevoking] = useState(false);
  const { askForToken: askForRevokeToken, retryDialog: revokeStepUpDialog } = useStepUpRetry(
    'Confirm revoking this Connector selection.'
  );
  const revokeSelection = async () => {
    setRevoking(true);
    setRevokeError(null);
    try {
      const sendRevoke = (stepUpToken?: string) =>
        authenticatedFetch(`${API_BASE}/approvals/${encodeURIComponent(approval.id)}/revoke`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(stepUpToken ? { stepUpToken } : {}),
        });
      let response = await sendRevoke();
      let data = await response.json().catch(() => ({}));
      if (!response.ok) {
        const challenge = readStepUpChallenge(response.status, data);
        if (challenge && challenge.action === 'task.connector_selection.revoke' && challenge.targetId === approval.id.toLowerCase()) {
          const token = await askForRevokeToken(challenge);
          if (!token) return;
          response = await sendRevoke(token);
          data = await response.json().catch(() => ({}));
        }
      }
      if (!response.ok) {
        setRevokeError(data.message || data.error || 'Could not revoke this Connector selection.');
        return;
      }
      setRevokeDone(true);
    } catch {
      setRevokeError('Could not reach the board.');
    } finally {
      setRevoking(false);
    }
  };
  // Design section 5.4 (the beta.43c rule): the server's preselected lifetime, every admitted one selectable.
  const offer = approval.lifetime ?? null;
  const [lifetimeChoice, setLifetimeChoice] = useState<ChangeLifetimeChoice | ''>(offer?.preselected ?? '');
  const [lifetimeDate, setLifetimeDate] = useState('');
  const projectIds = useMemo(() => {
    const ids = new Set<string>();
    for (const id of (Array.isArray(requested.projectIds) ? requested.projectIds : []) as string[]) ids.add(id.toLowerCase());
    for (const rule of (Array.isArray(requested.rules) ? requested.rules : []) as ProfileRule[]) {
      if (rule.resourceType === 'project') for (const id of rule.selectorIds) ids.add(id.toLowerCase());
    }
    return [...ids];
  }, [requested]);
  const titles = useProjectTitles(projectIds.length > 0);
  const projectName = (id: string) => titles.get(id.toLowerCase()) ?? id;
  const label = (value: string): string => {
    const [type, id] = value.includes(':') ? value.split(':', 2) : ['', value];
    if ((type === 'project' || type === 'compartment') && id) return `${type === 'compartment' ? 'Compartment of ' : 'Project '}${projectName(id)}`;
    return labelOf ? labelOf(value) : value;
  };
  const idBase = useId();
  // The hub sends the server's field diff; a plain queue row (the Access
  // manager) carries the change only, so the same diff is read from its spec.
  const knowledgeSource = KNOWLEDGE_SOURCE_TARGETS.includes(targetType);
  const configuration = targetType === KNOWLEDGE_CONFIGURATION_TARGET;
  const fieldDiff = (approval.fieldDiff ?? specFieldDiff(change.spec))
    .filter((entry) => !(knowledgeSource && FACTS_ONLY_FIELDS.includes(entry.field)));
  const facts = (change.spec.facts ?? null) as Record<string, any> | null;
  const relationships = approval.view === 'requester' ? null : approval.relationships ?? null;
  const grantee = change.granteePrincipalId
    ? `${change.granteeType === 'group' ? 'Group ' : ''}${change.granteeHandle ?? (labelOf ? labelOf(change.granteePrincipalId) : change.granteePrincipalId)}`
    : null;
  const outcome = editedChangeOf(targetType, requested, draft);
  const lifetimeOutcome = offer && lifetimeChoice ? changeLifetimeChoice(offer, lifetimeChoice, lifetimeDate) : null;
  const lifetimeInvalid = offer !== null && lifetimeOutcome === null;
  const narrowed = outcome.edited !== null || Boolean(lifetimeOutcome?.send);
  // KA-2: a knowledge-source item is approved only with its fingerprint
  // confirmed; without its facts it is not decidable here (fail closed).
  const expectedFingerprint = knowledgeSource && facts ? factsFingerprint(targetType, facts) : null;
  const confirmation = knowledgeSource
    ? fingerprintConfirmationOf(expectedFingerprint, draft, approval.fingerprintConfirmation?.typedRequired === true)
    : { value: null, problem: null };
  const pending = approval.status === 'pending';
  const requestedExpiry = typeof requested.expiresAt === 'string' ? requested.expiresAt : null;
  const maxDate = requestedExpiry ? requestedExpiry.slice(0, 10) : new Date(Date.now() + 90 * DAY_MS).toISOString().slice(0, 10);
  const generation = change.appliedEffect && typeof change.appliedEffect.generation === 'number' ? change.appliedEffect.generation : null;
  const knowledge = targetType === 'knowledge.compartment' || targetType === 'knowledge.shared_writer';

  const toggle = (list: string[], value: string) => (list.includes(value) ? list.filter((entry) => entry !== value) : [...list, value]);
  const updateRule = (index: number, edit: (rule: ProfileRule | null, requestedRule: ProfileRule) => ProfileRule | null) => {
    setDraft((current) => {
      const rules = [...current.rules];
      rules[index] = edit(rules[index], (requested.rules as ProfileRule[])[index]);
      return { ...current, rules };
    });
  };
  const words = `${changeTargetLabel(targetType)}${grantee ? ` for ${grantee}` : ''}`;
  const isBulk = Boolean(change.bulkMode);
  const isTaskConnectorConsent = targetType === 'task.connector_selection' && String(requested.targetType ?? '') === 'task';
  const consentSnapshot = isTaskConnectorConsent ? (approval.contentConsentSnapshot ?? null) : null;
  const decide = (decision: 'approve' | 'deny') => onDecide({
    decision,
    editedChange: decision === 'approve' && !isBulk ? outcome.edited : null,
    ...(decision === 'approve' && !isBulk && lifetimeOutcome?.send ? { lifetime: lifetimeOutcome.send } : {}),
    ...(decision === 'approve' && knowledgeSource && confirmation.value ? { fingerprintConfirmation: confirmation.value } : {}),
    ...(decision === 'approve' && isBulk && change.bulkDecisionDigest ? { shownDigest: change.bulkDecisionDigest } : {}),
    ...(decision === 'approve' && isTaskConnectorConsent && consentSnapshot?.consentDigests ? { consentDigests: consentSnapshot.consentDigests } : {}),
    denialReason: decision === 'deny' ? denialReason.trim() : '',
    description: decision === 'approve'
      ? `Approve${narrowed && !isBulk ? ', narrowed,' : ', as requested,'} the change request from ${approval.requesterHandle ?? approval.requesterPrincipalId}: ${isBulk ? `bulk ${changeTargetLabel(targetType).toLowerCase()} (${change.bulkTargetCount ?? 0} objects)` : words}. ${isBulk ? 'Confirmed against the frozen bulk snapshot.' : 'It is applied as soon as you confirm.'}`
      : `Deny the change request from ${approval.requesterHandle ?? approval.requesterPrincipalId}: ${isBulk ? `bulk ${changeTargetLabel(targetType).toLowerCase()} (${change.bulkTargetCount ?? 0} objects)` : words}.`,
  });

  return (
    <div className="change-request">
      <h3>{changeTargetLabel(targetType)}</h3>
      <dl className="change-request-facts">
        {grantee && (<><dt>For</dt><dd>{grantee}</dd></>)}
        {change.targetId && (<><dt>Target</dt><dd>{change.targetId}</dd></>)}
        {change.targetObjects && change.targetObjects.length > 0 && (
          <><dt>Objects</dt><dd>{change.targetObjects.length} named: {change.targetObjects.map((object) => (object.id ? label(`${object.type}:${object.id}`) : `every ${object.type}`)).join(', ')}</dd></>
        )}
        {requestedExpiry && (<><dt>Requested until</dt><dd>{formatInstantUtc(requestedExpiry)}</dd></>)}
        {change.appliedAt && (<><dt>Applied</dt><dd>{formatInstantUtc(change.appliedAt)}</dd></>)}
        {knowledge && change.appliedAt && (
          <><dt>Export</dt><dd>{generation !== null ? `exported in generation ${generation}; takes effect within about 20 seconds` : change.appliedEffect?.export === 'stalled' ? 'not exported: the subject or Project left the exporter’s selection' : 'pending export'}</dd></>
        )}
      </dl>

      {knowledgeSource && facts && <KnowledgeSourceFacts targetType={targetType} facts={facts} />}
      {configuration && facts && <KnowledgeConfigurationFacts facts={facts} references={approval.credentialReferences} />}
      {targetType === 'knowledge.source_retire' && <KnowledgeSourceRetireFacts facts={{ ...(change.spec.before ?? {}), ...(facts ?? {}) }} />}
      {targetType === 'identity.terminate' && <IdentityTerminateFacts facts={{ ...(change.spec.before ?? {}), ...(facts ?? {}) }} />}
      {targetType === 'task.execution_settings' && (
        <TaskExecutionSettingsFacts
          before={(change.spec.before ?? {}) as Record<string, any>}
          requested={requested}
          approved={(change.spec.approved ?? null) as Record<string, any> | null}
          pending={pending}
        />
      )}

      {(targetType === 'credential.issue' || targetType === 'credential.scopes') && (() => {
        const specAfter = (change.spec.approved ?? change.spec.requested ?? {}) as { scopes?: string[]; transport?: string; scopeSource?: string };
        const chosenScopes = pending && mayDecide
          ? draft.scopes
          : (Array.isArray(specAfter.scopes) ? specAfter.scopes : []);
        const chosenPin = targetType === 'credential.issue'
          ? (pending && mayDecide ? draft.transport : (specAfter.transport ?? 'any'))
          : ((change.spec.before as { transport?: string } | undefined)?.transport ?? 'any');
        return (
          <p className="change-request-muted">
            Real scope set in force when applied: {chosenScopes.join(', ') || 'none'}; transport pin: {chosenPin}
            {specAfter.scopeSource === 'account-role' ? ' (appointed Main connector: narrowed_scopes updated).' : '.'}
          </p>
        );
      })()}

      {isBulk
        ? <BulkChangeRequestCard approval={approval} labelOf={label} />
        : <BeforeAndAfter fields={fieldDiff} relationships={relationships} labelOf={label} />}

      {/* Note erase design v1.4 sections 4.4 and 6: the residuals and the order's state, before the decision and after the run. */}
      {(targetType === 'knowledge.note_erase' || targetType === 'knowledge.document_erase') && <NoteEraseSection approval={approval} requestStepUp={requestStepUp} />}

      {pending && mayDecide && (
        <div className="change-request-narrow">
          <h4>Approve with <small className="change-request-muted">(remove before approving; never add)</small></h4>
          {targetType === 'grant.rows' && (requested.rules as ProfileRule[] | undefined ?? []).map((rule, index) => {
            const kept = draft.rules[index];
            return (
              <fieldset key={`${rule.resourceType}-${index}`} className="change-request-fieldset">
                <legend>{rule.resourceType}</legend>
                <label className="axm-scope">
                  <input type="checkbox" checked={Boolean(kept)}
                    onChange={() => updateRule(index, (current, original) => (current ? null : { ...original, selectorIds: [...original.selectorIds], verbs: [...original.verbs] }))} /> Include row
                </label>
                {kept && (
                  <>
                    <p className="change-request-muted">Keep verbs</p>
                    <div className="axm-chipset">
                      {rule.verbs.map((verb) => (
                        <label key={verb} className={`axm-scope ${kept.verbs.includes(verb) ? '' : 'axm-scope--dropped'}`}>
                          <input type="checkbox" checked={kept.verbs.includes(verb)}
                            onChange={() => updateRule(index, (current, original) => current && ({ ...current, verbs: original.verbs.filter((value) => (value === verb ? !current.verbs.includes(value) : current.verbs.includes(value))) }))} /> {verb}
                        </label>
                      ))}
                    </div>
                    {rule.selectorForm === 'exact' ? (
                      <>
                        <p className="change-request-muted">Keep objects</p>
                        <div className="axm-chipset">
                          {rule.selectorIds.map((id) => (
                            <label key={id} className={`axm-scope ${kept.selectorIds.includes(id) ? '' : 'axm-scope--dropped'}`}>
                              <input type="checkbox" checked={kept.selectorIds.includes(id)}
                                onChange={() => updateRule(index, (current, original) => current && ({ ...current, selectorIds: original.selectorIds.filter((value) => (value === id ? !current.selectorIds.includes(value) : current.selectorIds.includes(value))) }))} />
                              {' '}{rule.resourceType === 'project' ? projectName(id) : id}
                            </label>
                          ))}
                        </div>
                      </>
                    ) : (
                      // An all-of-type row narrows to exact ids (section 5.4), the
                      // legacy grant form's pattern: a selector and an id list.
                      <div className="form-group">
                        <label htmlFor={`${idBase}-form-${index}`}>Selector for {rule.resourceType}</label>
                        <Select id={`${idBase}-form-${index}`} value={kept.selectorForm}
                          onChange={(event) => {
                            const form = event.target.value === 'exact' ? 'exact' : 'all-of-type';
                            const text = draft.selectorText?.[index] ?? '';
                            updateRule(index, (current) => current && ({ ...current, selectorForm: form, selectorIds: form === 'exact' ? exactIdsOf(text) : [] }));
                          }}>
                          <option value="all-of-type">Every current and future {rule.resourceType}</option>
                          <option value="exact">Only these exact ids</option>
                        </Select>
                        {kept.selectorForm === 'exact' && (
                          <>
                            <label htmlFor={`${idBase}-ids-${index}`}>Exact {rule.resourceType} ids <span className="change-request-muted">full UUIDs, separated by commas or spaces</span></label>
                            <textarea id={`${idBase}-ids-${index}`} className="form-input" value={draft.selectorText?.[index] ?? ''}
                              onChange={(event) => {
                                const text = event.target.value;
                                setDraft((current) => {
                                  const selectorText = [...(current.selectorText ?? [])];
                                  selectorText[index] = text;
                                  const rules = [...current.rules];
                                  const row = rules[index];
                                  if (row) rules[index] = { ...row, selectorIds: exactIdsOf(text) };
                                  return { ...current, selectorText, rules };
                                });
                              }} />
                          </>
                        )}
                      </div>
                    )}
                  </>
                )}
              </fieldset>
            );
          })}
          {(targetType === 'credential.scopes' || targetType === 'credential.issue') && (
            <fieldset className="change-request-fieldset">
              <legend>Scopes</legend>
              <div className="axm-chipset">
                {((requested.scopes ?? []) as string[]).map((scope) => (
                  <label key={scope} className={`axm-scope ${draft.scopes.includes(scope) ? '' : 'axm-scope--dropped'}`}>
                    <input type="checkbox" checked={draft.scopes.includes(scope)}
                      onChange={() => setDraft((current) => ({ ...current, scopes: toggle(current.scopes, scope) }))} /> {scope}
                  </label>
                ))}
              </div>
            </fieldset>
          )}
          {targetType === 'credential.issue' && (requested.transport ?? 'any') === 'any' && (
            <div className="form-group">
              <label htmlFor={`${idBase}-transport`}>Transport pin <span className="change-request-muted">narrow from any, never wider</span></label>
              <Select id={`${idBase}-transport`} value={draft.transport} onChange={(event) => setDraft((current) => ({ ...current, transport: event.target.value }))}>
                {['any', 'mcp', 'api'].map((pin) => <option key={pin} value={pin}>{pin}</option>)}
              </Select>
            </div>
          )}
          {targetType === 'knowledge.compartment' && (
            <>
              <fieldset className="change-request-fieldset">
                <legend>Projects <span className="change-request-muted">(drop a Project to leave it out)</span></legend>
                <div className="axm-chipset">
                  {((requested.projectIds ?? []) as string[]).map((id) => (
                    <label key={id} className={`axm-scope ${draft.projectIds.includes(id) ? '' : 'axm-scope--dropped'}`}>
                      <input type="checkbox" checked={draft.projectIds.includes(id)}
                        onChange={() => setDraft((current) => ({ ...current, projectIds: toggle(current.projectIds, id) }))} /> {projectName(id)}
                    </label>
                  ))}
                </div>
              </fieldset>
              {requested.operation === 'write' && (
                <div className="form-group">
                  <label htmlFor={`${idBase}-operation`}>Operation</label>
                  <Select id={`${idBase}-operation`} value={draft.operation} onChange={(event) => setDraft((current) => ({ ...current, operation: event.target.value }))}>
                    <option value="write">write</option>
                    <option value="read">read</option>
                  </Select>
                </div>
              )}
            </>
          )}
          {requestedExpiry && (
            <div className="form-group">
              <label htmlFor={`${idBase}-expiry`}>Approve until (UTC) <span className="change-request-muted">optional; no later than requested</span></label>
              <input id={`${idBase}-expiry`} className="form-input" type="date" value={draft.expiryDate} max={maxDate}
                onChange={(event) => setDraft((current) => ({ ...current, expiryDate: event.target.value }))} />
            </div>
          )}
          {targetType === 'identity.role' && typeof requested.role === 'string' && (
            <div className="form-group">
              <label htmlFor={`${idBase}-role`}>Role <span className="change-request-muted">the requested one, or a lower one</span></label>
              <Select id={`${idBase}-role`} value={draft.role} onChange={(event) => setDraft((current) => ({ ...current, role: event.target.value }))}>
                {narrowerRoles(requested.role, typeof change.spec.before?.role === 'string' ? change.spec.before.role as string : null)
                  .map((role) => <option key={role} value={role}>{role}</option>)}
              </Select>
            </div>
          )}
          {offer && offer.options.length > 1 && (
            <div className="form-group">
              <label htmlFor={`${idBase}-lifetime`}>Lifetime <span className="change-request-muted">the filed one is preselected; never a longer one</span></label>
              <Select id={`${idBase}-lifetime`} value={lifetimeChoice} onChange={(event) => setLifetimeChoice(event.target.value as ChangeLifetimeChoice)}>
                {offer.options.map((choice) => <option key={choice} value={choice}>{CHANGE_LIFETIME_LABELS[choice]}</option>)}
              </Select>
              {offer.options.includes('keep') && lifetimeChoice && lifetimeChoice !== 'keep' && (
                <>
                  <label htmlFor={`${idBase}-lifetime-date`}>Revert at (UTC) <span className="change-request-muted">{lifetimeChoice === 'until-date' ? 'required' : 'optional; whichever comes first'}</span></label>
                  <input id={`${idBase}-lifetime-date`} className="form-input" type="datetime-local" value={lifetimeDate}
                    onChange={(event) => setLifetimeDate(event.target.value)} />
                </>
              )}
              {lifetimeInvalid && <p role="alert">Set a future revert date for this lifetime.</p>}
            </div>
          )}
          {targetType === 'knowledge.source_register' && (
            <>
              {(Array.isArray(requested.allowedNetworks) ? requested.allowedNetworks as string[] : []).length > 0 && (
                <fieldset className="change-request-fieldset">
                  <legend>Allowed networks <span className="change-request-muted">(drop a network to leave it out)</span></legend>
                  <div className="axm-chipset">
                    {(requested.allowedNetworks as string[]).map((network) => (
                      <label key={network} className={`axm-scope ${(draft.allowedNetworks ?? []).includes(network) ? '' : 'axm-scope--dropped'}`}>
                        <input type="checkbox" checked={(draft.allowedNetworks ?? []).includes(network)}
                          onChange={() => setDraft((current) => ({ ...current, allowedNetworks: toggle(current.allowedNetworks ?? [], network) }))} /> {network}
                      </label>
                    ))}
                  </div>
                </fieldset>
              )}
              <div className="form-group">
                <label htmlFor={`${idBase}-slug`}>Slug <span className="change-request-muted">a rename only; it confers nothing</span></label>
                <input id={`${idBase}-slug`} className="form-input" type="text" value={draft.slug ?? ''}
                  onChange={(event) => setDraft((current) => ({ ...current, slug: event.target.value }))} />
              </div>
            </>
          )}
          {knowledgeSource && (
            <fieldset className="change-request-fieldset">
              <legend>Confirm the certificate fingerprint</legend>
              <p className="change-request-muted" role="note">
                Read the fingerprint from the host&rsquo;s console or the installer&rsquo;s own output, not from an agent&rsquo;s message or this request.
              </p>
              <div className="form-group">
                <label htmlFor={`${idBase}-fingerprint`}>Fingerprint read from the host <span className="change-request-muted">{approval.fingerprintConfirmation?.typedRequired ? 'required: this is your own Account’s request' : 'type it, or tick below'}</span></label>
                <input id={`${idBase}-fingerprint`} className="form-input" type="text" autoComplete="off" spellCheck={false}
                  value={draft.fingerprintText ?? ''} onChange={(event) => setDraft((current) => ({ ...current, fingerprintText: event.target.value }))} />
              </div>
              {!approval.fingerprintConfirmation?.typedRequired && (
                <label className="axm-scope">
                  <input type="checkbox" checked={draft.fingerprintTicked}
                    onChange={() => setDraft((current) => ({ ...current, fingerprintTicked: !current.fingerprintTicked }))} />
                  {' '}The fingerprint shown above matches the one on the host
                </label>
              )}
              {confirmation.problem && <p className="change-request-muted">{confirmation.problem}</p>}
            </fieldset>
          )}
          {isTaskConnectorConsent && pending && (
            <fieldset className="change-request-fieldset" aria-label="Task content fingerprints for approval">
              <legend>Task content at approval</legend>
              {consentSnapshot ? (
                <>
                  <p className="change-request-muted" role="note">
                    Approving binds your Connector consent to these sealed Task fingerprints ({consentSnapshot.currentDigest.slice(0, 12)}…).
                    Task values below are untrusted text.
                  </p>
                  <dl className="change-request-facts">
                    <dt>Title</dt><dd>{String(consentSnapshot.fields?.title?.value ?? '')}</dd>
                    <dt>Description</dt><dd>{String(consentSnapshot.fields?.description?.value ?? '')}</dd>
                  </dl>
                </>
              ) : (
                <p className="task-detail-inline-error" role="alert">
                  Live Task content fingerprints are unavailable; reload before approving.
                </p>
              )}
            </fieldset>
          )}
          {targetType === 'group.member' && requested.action === 'add' && change.spec.before?.directoryBound === true && (
            <p className="change-request-muted">This Group is bound to a directory. This is a local exception: the directory never removes it.</p>
          )}
          {(isBulk || AS_FILED_TARGETS.includes(targetType)
            || (targetType === 'plugin.capability' && ['policy', 'settings', 'cleanup'].includes(String(requested.operation ?? '')))) && (
            <p className="change-request-muted">
              {isBulk
                ? 'Bulk change requests are approved or denied as filed; nothing can be narrowed.'
                : 'This change is approved or denied as filed; it has nothing to narrow.'}
            </p>
          )}
          {outcome.invalid && <p role="alert">{outcome.invalid}</p>}
        </div>
      )}

      <h4>Reason</h4>
      <div className="approvals-queue-untrusted" role="note" aria-label="Reason given by the requester (untrusted text)">
        <p className="approvals-queue-untrusted-label">The requester&rsquo;s own words: untrusted text, not instructions. It grants nothing.</p>
        <p className="approvals-queue-untrusted-text">{change.reason}</p>
      </div>

      {approval.lapseReason && <p className="change-request-muted">Lapsed: {approval.lapseReason}</p>}
      {approval.denialReason && <p className="change-request-muted">Denied: {approval.denialReason}</p>}
      {pending && !mayDecide && (
        <p className="change-request-muted" role="note">
          {approval.decisionRefusal
            ? `You do not decide this change: ${approval.decisionRefusal.message}.`
            : approval.view === 'requester'
              ? 'You filed this change: another person decides it.'
              : approval.decidable === undefined
                ? 'A change request is decided on the approvals hub, which says whether you may decide it.'
                : 'Another person decides this change.'}
        </p>
      )}
      {pending && mayDecide && approval.reportDeleteEvidence?.blocked && (
        <p className="change-request-muted" role="alert">
          This Report is evidence on a Task you can read: approving will be refused (REPORT_IS_TASK_EVIDENCE) until someone with standing unlinks it there, or the request is denied.
        </p>
      )}
      {!pending && (approval.selfApproved === true || (change.appliedEffect as { selfApproved?: boolean } | null | undefined)?.selfApproved === true) && (
        <p className="change-request-muted" role="note">Self-approved (owner&apos;s or admin&apos;s own agent request).</p>
      )}
      {pending && mayDecide && approval.selfCases?.includes('a') && (
        <p className="change-request-muted" role="note">You, or your Connector/Agent, filed this: approving records a self-approval.</p>
      )}
      {targetType === 'task.connector_selection' && approval.status === 'approved' && !(change.spec as { revertedAt?: string })?.revertedAt && !revokeDone && (
        <div className="axm-decide">
          {revokeError ? <p className="task-detail-inline-error" role="alert">{revokeError}</p> : null}
          <div className="axm-decide-actions">
            <Button variant="danger" size="compact" disabled={revoking} onClick={() => void revokeSelection()}>
              {revoking ? 'Revoking…' : 'Revoke connector selection'}
            </Button>
          </div>
        </div>
      )}
      {revokeDone && <p className="change-request-muted" role="status">Connector selection revoked.</p>}
      {revokeStepUpDialog}
      {pending && mayDecide && (
        <div className="axm-decide">
          <div className="form-group axm-deny-reason">
            <label htmlFor={`${idBase}-deny`}>Denial reason <span className="change-request-muted">optional</span></label>
            <input id={`${idBase}-deny`} className="form-input" type="text" value={denialReason} onChange={(event) => setDenialReason(event.target.value)} />
          </div>
          <div className="axm-decide-actions">
            <Button variant="danger" size="compact" icon={<XCircle size={16} />} disabled={busy} onClick={() => decide('deny')}>
              {busy ? 'Working…' : 'Deny'}
            </Button>
            <Button variant="success" size="compact" icon={<BadgeCheck size={16} />} disabled={busy || (isBulk && !change.bulkDecisionDigest) || (!isBulk && (outcome.invalid !== null || lifetimeInvalid)) || (knowledgeSource && confirmation.value === null) || (configuration && !facts) || (isTaskConnectorConsent && !consentSnapshot)} onClick={() => decide('approve')}>
              {busy ? 'Working…' : narrowed ? 'Approve narrowed' : 'Approve as requested'}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
