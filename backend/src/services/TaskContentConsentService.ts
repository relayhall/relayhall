/**
 * TaskContentConsentService — CC-1 (430db0a2, D-S3 §3.1, §4; Q1 a E1326, Q11 a E1339).
 *
 * Server-written consent records per (Task, role, Connector) on `task_role_namings`
 * and per-run claim fingerprint records on `task_run_content_fingerprints`.
 *
 * Invariants:
 *  - Covered Connectors are 'personal' and 'on_approval' ONLY (Q2 a E1327); 'shared'
 *    Connectors never carry consent records or run fingerprints.
 *  - Sealed set (§3.1): title, description, notes, subtasks (texts + order; NEVER status),
 *    definitionOfDone, constraints, links, tags, personality (id + content sha256),
 *    projectId, phaseId.
 *  - Server-written ONLY; caller bodies naming consent keys are refused.
 *  - Readable ONLY by the Connector's active owner chain and administrators; every other
 *    caller receives 404 concealment revealing zero owner, Connector, or field facts.
 *  - Erasure & redaction clear every kept copy in the same transaction; "Discard the old
 *    text" clears old kept text without confirming the current Task text.
 */
import crypto from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { pool as defaultPool } from '../db/connection';
import { auditService, type AuditActor } from './AuditService';
import { authorizationRepository } from './AuthorizationRepository';
import type { AuthorizationActor } from './AuthorizationService';
import { MAX_CHAIN_DEPTH } from './DelegationService';
import {
  administratorBearerOf,
  administratorSessionOf,
  APPROVAL_DECIDE_ACT,
  isLoginSessionKind,
  type AdministratorAct,
} from '../utils/administratorSession';
import { resolveActorRole } from '../utils/taskAutomationRole';
import { ForbiddenFault, InvalidRequestFault, NotFoundFault, RequestFaultError } from '../utils/httpErrors';
import { connectorSelectabilitySettingsService } from './ConnectorSelectabilitySettingsService';
import { reannounceTaskReadiness } from '../utils/taskReadiness';

export type Queryable = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

export const CONSENT_ROLES = ['implementer', 'shepherd', 'verifier'] as const;
export type ConsentRole = (typeof CONSENT_ROLES)[number];

export const SEALED_FIELD_KEYS = [
  'title',
  'description',
  'notes',
  'subtasks',
  'definitionOfDone',
  'constraints',
  'links',
  'tags',
  'personality',
  'projectId',
  'phaseId',
] as const;
export type SealedFieldKey = (typeof SEALED_FIELD_KEYS)[number];

export const SERVER_WRITTEN_CONSENT_KEYS: ReadonlySet<string> = new Set([
  'consentedFields',
  'consented_fields',
  'consentedByPrincipalId',
  'consented_by_principal_id',
  'consentedAt',
  'consented_at',
  'consentRecord',
  'consent_record',
  'consentRecords',
  'consent_records',
  'sealedFingerprints',
  'sealed_fingerprints',
  'taskRoleNamings',
  'task_role_namings',
]);

export const CONSENT_DISCARD_ACT: AdministratorAct = {
  ...APPROVAL_DECIDE_ACT,
  description: 'Discarding kept content-consent text',
  requiresSession: 'CONSENT_DISCARD_REQUIRES_SESSION',
  requiresAdministrator: 'CONSENT_DISCARD_FORBIDDEN',
};

export const CONSENT_CONFIRM_ACT: AdministratorAct = {
  ...APPROVAL_DECIDE_ACT,
  description: 'Confirming Task content consent',
  requiresSession: 'CONSENT_CONFIRM_REQUIRES_SESSION',
  requiresAdministrator: 'CONSENT_CONFIRM_FORBIDDEN',
};

const HEX64 = /^[0-9a-f]{64}$/i;

export interface ChangedFieldMismatch {
  field: SealedFieldKey;
  expectedSha256: string;
  currentSha256: string;
  currentValue: unknown;
}

export class ContentChangedSinceViewError extends RequestFaultError {
  readonly changedFields: ChangedFieldMismatch[];
  readonly currentFields: Record<SealedFieldKey, SealedFieldSnapshot>;
  readonly currentDigest: string;

  constructor(changedFields: ChangedFieldMismatch[], snapshot: SealedTaskSnapshot) {
    super(
      409,
      'CONTENT_CHANGED_SINCE_VIEW',
      `Task content changed since view (${changedFields.map((c) => c.field).join(', ')})`,
    );
    this.changedFields = changedFields;
    this.currentFields = snapshot.fields;
    this.currentDigest = snapshot.sealedDigest;
  }
}

export const TASK_RUN_CHANGED_BRIEF_NOTICE =
  'This Task changed after your run started; the change is not confirmed';
export const TASK_OUTSIDE_RUN_UNCONFIRMED_BRIEF_NOTICE =
  'This Task has unconfirmed changes; the change is not confirmed';

export class TaskContentUnconfirmedError extends RequestFaultError {
  readonly taskId: string;
  readonly role: ConsentRole;
  readonly details: { taskId: string; role: ConsentRole };

  constructor(taskId: string, role: ConsentRole) {
    const normalizedId = lower(taskId);
    super(
      409,
      'TASK_CONTENT_UNCONFIRMED',
      `Task ${normalizedId} content is unconfirmed for role ${role}`,
    );
    this.taskId = normalizedId;
    this.role = role;
    this.details = { taskId: normalizedId, role };
  }
}

export class ConsentFingerprintsRequiredError extends RequestFaultError {
  constructor(message = 'Confirmation requires valid SHA-256 consentDigests for the confirmed sealed fields') {
    super(400, 'CONSENT_FINGERPRINTS_REQUIRED', message);
  }
}

export const TASK_TEXT_LOCKED_WHILE_CLAIMED_MESSAGE =
  'This Task is being worked on. Its text cannot be changed until the run ends or the Task is released.';

export interface TaskTextLockedDetails {
  taskId: string;
  serviceId?: string;
  ownerPrincipalId?: string;
}

export class TaskTextLockedWhileClaimedError extends RequestFaultError {
  readonly taskId: string;
  readonly details: TaskTextLockedDetails;

  constructor(
    taskId: string,
    visibleConnector?: { serviceId: string; ownerPrincipalId?: string | null },
  ) {
    const normalizedId = lower(taskId);
    super(409, 'TASK_TEXT_LOCKED_WHILE_CLAIMED', TASK_TEXT_LOCKED_WHILE_CLAIMED_MESSAGE);
    this.taskId = normalizedId;
    this.details = visibleConnector
      ? {
          taskId: normalizedId,
          serviceId: lower(visibleConnector.serviceId),
          ...(visibleConnector.ownerPrincipalId
            ? { ownerPrincipalId: lower(visibleConnector.ownerPrincipalId) }
            : {}),
        }
      : { taskId: normalizedId };
  }
}

export interface ActiveProtectedClaimLock {
  locked: boolean;
  taskId: string;
  claimantPrincipalId: string | null;
  serviceId: string | null;
  servicePrincipalId: string | null;
  connectorOwnerRootId: string | null;
  selectability: 'personal' | 'on_approval' | null;
}

export interface TaskTextLockProjection {
  locked: boolean;
  reason?: string;
  serviceId?: string;
  ownerPrincipalId?: string;
}

export const CONTENT_HOLD_GENERIC_MESSAGE = 'This Task is waiting for a confirmation.';

export interface ContentHoldWarning {
  code: 'TASK_CONTENT_MAY_HOLD';
  message: string;
}

export const EDIT_MAY_HOLD_WARNING: ContentHoldWarning = Object.freeze({
  code: 'TASK_CONTENT_MAY_HOLD',
  message: 'Your change may hold this Task until it is confirmed.',
});

export interface ContentHoldFieldChange {
  field: SealedFieldKey;
  since: string | null;
  changedByPrincipalId: string | null;
  changedByHandle: string | null;
  keptTextCleared?: boolean;
}

export interface ContentHoldRoleDetail {
  role: ConsentRole;
  serviceId: string;
  serviceName: string | null;
  ownerPrincipalId: string | null;
  differingFields: SealedFieldKey[];
  since: string | null;
  changes: ContentHoldFieldChange[];
}

export interface TaskContentHoldProjection {
  held: boolean;
  wouldHold?: boolean;
  enforced?: boolean;
  message?: string;
  roles?: ContentHoldRoleDetail[];
}

export function validateConsentDigestsAgainstSnapshot(
  rawDigests: unknown,
  snapshot: SealedTaskSnapshot,
  requiredFields: readonly SealedFieldKey[],
): Record<string, string> {
  if (!rawDigests || typeof rawDigests !== 'object' || Array.isArray(rawDigests)) {
    throw new ConsentFingerprintsRequiredError(
      'consentDigests must be an object mapping sealed field names to 64-char hex SHA-256 fingerprints',
    );
  }
  const input = rawDigests as Record<string, unknown>;
  const unknownKey = Object.keys(input).find((k) => !SEALED_FIELD_KEYS.includes(k as SealedFieldKey));
  if (unknownKey) {
    throw new ConsentFingerprintsRequiredError(`Unknown sealed field '${unknownKey}' in consentDigests`);
  }
  const normalized: Record<string, string> = {};
  for (const field of requiredFields) {
    const val = input[field];
    if (typeof val !== 'string' || !HEX64.test(val.trim())) {
      throw new ConsentFingerprintsRequiredError(
        `consentDigests.${field} must be a 64-character hex SHA-256 fingerprint`,
      );
    }
    normalized[field] = val.trim().toLowerCase();
  }
  for (const [k, v] of Object.entries(input)) {
    if (typeof v !== 'string' || !HEX64.test(v.trim())) {
      throw new ConsentFingerprintsRequiredError(
        `consentDigests.${k} must be a 64-character hex SHA-256 fingerprint`,
      );
    }
    normalized[k] = v.trim().toLowerCase();
  }
  if (Object.keys(normalized).length === 0) {
    throw new ConsentFingerprintsRequiredError('consentDigests must include at least one sealed field fingerprint');
  }
  const changedFields: ChangedFieldMismatch[] = [];
  for (const field of SEALED_FIELD_KEYS) {
    const provided = normalized[field];
    if (!provided) continue;
    const current = snapshot.fields[field];
    if (provided !== current.sha256) {
      changedFields.push({
        field,
        expectedSha256: provided,
        currentSha256: current.sha256,
        currentValue: current.value,
      });
    }
  }
  if (changedFields.length > 0) {
    throw new ContentChangedSinceViewError(changedFields, snapshot);
  }
  return normalized;
}

export interface SealedFieldSnapshot {
  value: unknown;
  sha256: string;
}

export interface SealedTaskSnapshot {
  taskId: string;
  fields: Record<SealedFieldKey, SealedFieldSnapshot>;
  fingerprints: Record<SealedFieldKey, string>;
  sealedDigest: string;
}

export interface ConsentedFieldEntry {
  value: unknown | null;
  sha256: string;
  consentedByPrincipalId: string | null;
  consentedAt: string;
  keptTextCleared: boolean;
  keptTextClearedAt?: string | null;
  keptTextClearedReason?: 'discard' | 'erasure' | 'redaction' | null;
}

export type ConsentedFieldsMap = Partial<Record<SealedFieldKey, ConsentedFieldEntry>>;

export interface ConsentCaller {
  principalId: string | null;
  handle: string | null;
  authMethod: string;
  principalRole?: string | null;
  sessionRole?: string | null;
  principalKind?: string | null;
  principalStatus?: string | null;
  parentPrincipalId?: string | null;
  legacyIdentity?: boolean;
  scopes?: readonly string[] | null;
  delegationLinks?: Array<{ principalId?: string; kind?: string; role?: string | null; boundTaskId?: string | null; boundTaskRole?: string | null }> | null;
  authorization?: AuthorizationActor | null;
}

export interface TaskRunFingerprintRecord {
  id: string;
  role: ConsentRole;
  serviceId: string;
  claimantPrincipalId: string | null;
  leaseId: string | null;
  sealedFingerprints: Record<string, string>;
  sealedDigest: string;
  claimedAt: string;
  endedAt: string | null;
}

export interface ReadableConsentFieldView {
  consentedValue: unknown | null;
  consentedSha256: string | null;
  consentedByPrincipalId: string | null;
  consentedAt: string | null;
  keptTextCleared: boolean;
  keptTextClearedAt: string | null;
  keptTextClearedReason: 'discard' | 'erasure' | 'redaction' | null;
  currentValue: unknown;
  currentSha256: string;
  differs: boolean;
  since?: string | null;
  changedByPrincipalId?: string | null;
  changedByHandle?: string | null;
}

export interface ReadableConsentRecordView {
  role: ConsentRole;
  serviceId: string;
  serviceName: string | null;
  selectability: 'personal' | 'on_approval';
  basis: string;
  namedByPrincipalId: string | null;
  namedAt: string;
  consentedByPrincipalId: string | null;
  consentedAt: string | null;
  since: string | null;
  differingFields: SealedFieldKey[];
  changes: ContentHoldFieldChange[];
  fields: Record<SealedFieldKey, ReadableConsentFieldView>;
  activeRuns: TaskRunFingerprintRecord[];
}

export interface TaskContentConsentReadResult {
  taskId: string;
  enforced: boolean;
  currentDigest: string;
  records: ReadableConsentRecordView[];
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function lower(value: string): string {
  return value.trim().toLowerCase();
}

export function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean' || typeof value === 'number') return JSON.stringify(value);
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((k) => record[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`).join(',')}}`;
  }
  return JSON.stringify(String(value));
}

export function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function hashCanonical(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}

function normalizeCriteriaValue(raw: unknown): unknown {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }
  return raw;
}

function parseJsonObject(raw: unknown): Record<string, any> | null {
  if (!raw) return null;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, any>;
  return null;
}

function fieldValueContainsTarget(value: unknown, target: string): boolean {
  if (value === null || value === undefined || !target) return false;
  if (typeof value === 'string') return value.includes(target);
  return canonicalJson(value).includes(target);
}

function fieldValueOverlapsEntryText(value: unknown, entryContent: string): boolean {
  if (value === null || value === undefined) return false;
  const trimmed = entryContent.trim();
  if (!trimmed) return false;
  const serialized = typeof value === 'string' ? value : canonicalJson(value);
  const sTrimmed = serialized.trim();
  if (!sTrimmed) return false;
  return sTrimmed.includes(trimmed) || trimmed.includes(sTrimmed);
}

async function resolveActiveRootAccount(
  q: Queryable,
  principalId: string | null | undefined,
): Promise<{ id: string; kind: string } | null> {
  if (!principalId || !UUID_PATTERN.test(principalId)) return null;
  const res = await q.query(
    `WITH RECURSIVE chain AS (
       SELECT p.id, p.kind, p.status, p.parent_principal_id, 0 AS depth
         FROM principals p
        WHERE p.id = $1::uuid AND p.status = 'active'
       UNION ALL
       SELECT parent.id, parent.kind, parent.status, parent.parent_principal_id, c.depth + 1
         FROM chain c
         JOIN principals parent ON parent.id = c.parent_principal_id
        WHERE c.depth < $2 AND parent.status = 'active'
     )
     SELECT id::text AS id, kind
       FROM chain
      WHERE parent_principal_id IS NULL
      LIMIT 1`,
    [lower(principalId), MAX_CHAIN_DEPTH],
  );
  const row = res.rows[0];
  return row ? { id: lower(String(row.id)), kind: String(row.kind) } : null;
}

async function isCallerAdministrator(caller: ConsentCaller): Promise<boolean> {
  if (caller.scopes?.includes('root')) return true;
  if (isLoginSessionKind(caller.authMethod)) {
    return administratorSessionOf(
      {
        authMethod: caller.authMethod,
        handle: caller.handle ?? '',
        principalRole: caller.principalRole ?? null,
        sessionRole: caller.sessionRole ?? null,
      },
      resolveActorRole,
      CONSENT_DISCARD_ACT,
    ).ok;
  }
  if (!caller.principalId) return false;
  const bearerOutcome = await administratorBearerOf({
    authMethod: caller.authMethod,
    scopes: [...(caller.scopes ?? [])],
    principal: {
      id: caller.principalId,
      kind: caller.principalKind ?? undefined,
      status: caller.principalStatus ?? undefined,
      role: caller.principalRole ?? null,
      parentPrincipalId: caller.parentPrincipalId ?? null,
      legacyIdentity: caller.legacyIdentity ?? false,
    },
    delegationLinks: caller.delegationLinks ?? undefined,
  });
  return bearerOutcome.ok;
}

export class TaskContentConsentService {
  constructor(private readonly pool: Pool = defaultPool) {}

  /**
   * Read the authoritative sealed field set for a Task directly from canonical tables.
   * Note: Subtask `status`, `completed_at`, and `note` are deliberately excluded (§3.1).
   */
  async readSealedTaskSnapshot(q: Queryable, taskId: string): Promise<SealedTaskSnapshot | null> {
    const id = lower(taskId);
    const taskRes = await q.query(
      `SELECT t.id::text AS id, t.title, t.description, t.notes,
              t.definition_of_done, t.constraints,
              t.project_id::text AS project_id, t.phase_id::text AS phase_id,
              t.personality_id::text AS personality_id,
              pe.content AS personality_content
         FROM tasks t
         LEFT JOIN personalities pe ON pe.id = t.personality_id
        WHERE t.id = $1::uuid`,
      [id],
    );
    const row = taskRes.rows[0];
    if (!row) return null;

    const [subtasksRes, linksRes, tagsRes] = await Promise.all([
      q.query(
        `SELECT id, index, title
           FROM subtasks
          WHERE task_id = $1::uuid
          ORDER BY index ASC, id ASC`,
        [id],
      ),
      q.query(
        `SELECT type, title, url
           FROM task_links
          WHERE task_id = $1::uuid
          ORDER BY id ASC`,
        [id],
      ),
      q.query(
        `SELECT tag
           FROM task_tags
          WHERE task_id = $1::uuid
          ORDER BY tag ASC`,
        [id],
      ),
    ]);

    const subtasksVal = subtasksRes.rows.map((r: any, pos: number) => ({
      id: Number(r.id),
      order: r.index !== null && r.index !== undefined ? Number(r.index) : pos,
      text: String(r.title ?? ''),
    }));
    const linksVal = linksRes.rows.map((r: any) => ({
      type: String(r.type ?? ''),
      title: String(r.title ?? ''),
      url: String(r.url ?? ''),
    }));
    const tagsVal = tagsRes.rows.map((r: any) => String(r.tag ?? ''));
    const personalityVal = row.personality_id
      ? {
          id: lower(String(row.personality_id)),
          contentSha256: row.personality_content !== null && row.personality_content !== undefined
            ? sha256Hex(String(row.personality_content))
            : null,
        }
      : { id: null, contentSha256: null };

    const rawFields: Record<SealedFieldKey, unknown> = {
      title: String(row.title ?? ''),
      description: String(row.description ?? ''),
      notes: String(row.notes ?? ''),
      subtasks: subtasksVal,
      definitionOfDone: normalizeCriteriaValue(row.definition_of_done),
      constraints: normalizeCriteriaValue(row.constraints),
      links: linksVal,
      tags: tagsVal,
      personality: personalityVal,
      projectId: row.project_id ? lower(String(row.project_id)) : null,
      phaseId: row.phase_id ? lower(String(row.phase_id)) : null,
    };

    const fields = {} as Record<SealedFieldKey, SealedFieldSnapshot>;
    const fingerprints = {} as Record<SealedFieldKey, string>;
    for (const key of SEALED_FIELD_KEYS) {
      const value = rawFields[key];
      const sha256 = hashCanonical(value);
      fields[key] = { value, sha256 };
      fingerprints[key] = sha256;
    }

    return {
      taskId: id,
      fields,
      fingerprints,
      sealedDigest: hashCanonical(fingerprints),
    };
  }

  /**
   * Server-only: populate or replace the full sealed consent record on a `(Task, role, Connector)` naming.
   * Shared Connectors never carry a consent record (Q2 a E1327): their columns stay NULL.
   */
  async recordFullConsentWithin(
    client: PoolClient,
    input: {
      taskId: string;
      role: ConsentRole;
      serviceId: string;
      consentedByPrincipalId: string | null;
      consentedAt?: Date | string;
    },
  ): Promise<boolean> {
    const taskId = lower(input.taskId);
    const serviceId = lower(input.serviceId);
    const svc = await client.query(
      `SELECT selectability FROM services WHERE id = $1::uuid`,
      [serviceId],
    );
    const selectability = svc.rows[0]?.selectability ? String(svc.rows[0].selectability) : null;
    if (!selectability || selectability === 'shared') {
      await client.query(
        `UPDATE task_role_namings
            SET consented_fields = NULL,
                consented_by_principal_id = NULL,
                consented_at = NULL
          WHERE target_type = 'task'
            AND target_id = $1::uuid
            AND role = $2
            AND service_id = $3::uuid`,
        [taskId, input.role, serviceId],
      );
      return false;
    }

    const snap = await this.readSealedTaskSnapshot(client, taskId);
    if (!snap) return false;

    const whenIso = input.consentedAt
      ? new Date(input.consentedAt).toISOString()
      : new Date().toISOString();
    const who = input.consentedByPrincipalId ? lower(input.consentedByPrincipalId) : null;

    const map: ConsentedFieldsMap = {};
    for (const key of SEALED_FIELD_KEYS) {
      map[key] = {
        value: snap.fields[key].value,
        sha256: snap.fields[key].sha256,
        consentedByPrincipalId: who,
        consentedAt: whenIso,
        keptTextCleared: false,
      };
    }

    const res = await client.query(
      `UPDATE task_role_namings
          SET consented_fields = $4::jsonb,
              consented_by_principal_id = $5::uuid,
              consented_at = $6::timestamptz
        WHERE target_type = 'task'
          AND target_id = $1::uuid
          AND role = $2
          AND service_id = $3::uuid
        RETURNING role`,
      [taskId, input.role, serviceId, JSON.stringify(map), who, whenIso],
    );
    return (res.rowCount ?? 0) > 0;
  }

  /**
   * Server-only: replace ONLY the named sealed fields in a naming's consent record (V-126 B1).
   * Unmentioned fields keep their prior consented snapshot and hash untouched.
   */
  async replaceFieldsConsentWithin(
    client: PoolClient,
    input: {
      taskId: string;
      role: ConsentRole;
      serviceId: string;
      fields: readonly SealedFieldKey[];
      consentedByPrincipalId: string | null;
      consentedAt?: Date | string;
    },
  ): Promise<boolean> {
    const taskId = lower(input.taskId);
    const serviceId = lower(input.serviceId);
    const rowRes = await client.query(
      `SELECT n.consented_fields, s.selectability
         FROM task_role_namings n
         JOIN services s ON s.id = n.service_id
        WHERE n.target_type = 'task'
          AND n.target_id = $1::uuid
          AND n.role = $2
          AND n.service_id = $3::uuid
        FOR UPDATE OF n`,
      [taskId, input.role, serviceId],
    );
    const row = rowRes.rows[0];
    if (!row || String(row.selectability) === 'shared') return false;

    const snap = await this.readSealedTaskSnapshot(client, taskId);
    if (!snap) return false;

    const whenIso = input.consentedAt
      ? new Date(input.consentedAt).toISOString()
      : new Date().toISOString();
    const who = input.consentedByPrincipalId ? lower(input.consentedByPrincipalId) : null;

    const existing = parseJsonObject(row.consented_fields) ?? {};
    const updated: Record<string, ConsentedFieldEntry> = {};
    for (const k of SEALED_FIELD_KEYS) {
      if (existing[k] && typeof existing[k] === 'object') {
        updated[k] = { ...existing[k] };
      }
    }
    for (const fieldKey of input.fields) {
      if (!SEALED_FIELD_KEYS.includes(fieldKey)) continue;
      updated[fieldKey] = {
        value: snap.fields[fieldKey].value,
        sha256: snap.fields[fieldKey].sha256,
        consentedByPrincipalId: who,
        consentedAt: whenIso,
        keptTextCleared: false,
      };
    }

    await client.query(
      `UPDATE task_role_namings
          SET consented_fields = $4::jsonb,
              consented_by_principal_id = $5::uuid,
              consented_at = $6::timestamptz
        WHERE target_type = 'task'
          AND target_id = $1::uuid
          AND role = $2
          AND service_id = $3::uuid`,
      [taskId, input.role, serviceId, JSON.stringify(updated), who, whenIso],
    );
    return true;
  }

  /**
   * Step 4 / CC-2: apply naming-time consent for a `personal` or `on_approval` naming
   * inside the same transaction as `writeNaming`.
   *  - Explicit `consentDigests` -> 11-field verification (`409 CONTENT_CHANGED_SINCE_VIEW` on mismatch);
   *    confirms iff caller is in the Connector's active owner chain.
   *  - No `consentDigests` + Q12 c (active Connector/Agent in owner chain) -> confirms with live Task text.
   *  - Otherwise (human without digests on existing Task, CR outside chain, etc.) -> starts unconfirmed.
   */
  async applyNamingConsentWithin(
    client: PoolClient,
    input: {
      taskId: string;
      role: ConsentRole;
      serviceId: string;
      actorPrincipalId: string | null;
      consentDigests?: unknown;
      allowCreatorConfirmWithoutDigests?: boolean;
    },
  ): Promise<'confirmed' | 'unconfirmed' | 'skipped'> {
    const taskId = lower(input.taskId);
    const serviceId = lower(input.serviceId);
    const svcRes = await client.query(
      `SELECT selectability, principal_id::text AS principal_id
         FROM services
        WHERE id = $1::uuid`,
      [serviceId],
    );
    const svc = svcRes.rows[0];
    const selectability = svc?.selectability ? String(svc.selectability) : null;
    if (selectability !== 'personal' && selectability !== 'on_approval') {
      return 'skipped';
    }

    const connectorRoot = await resolveActiveRootAccount(
      client,
      svc.principal_id ? String(svc.principal_id) : null,
    );
    const actorRoot = await resolveActiveRootAccount(client, input.actorPrincipalId);
    const inChain = Boolean(connectorRoot && actorRoot && connectorRoot.id === actorRoot.id);

    if (input.consentDigests !== undefined) {
      const snapshot = await this.readSealedTaskSnapshot(client, taskId);
      if (!snapshot) return 'unconfirmed';
      validateConsentDigestsAgainstSnapshot(input.consentDigests, snapshot, SEALED_FIELD_KEYS);
      if (inChain) {
        await this.recordFullConsentWithin(client, {
          taskId,
          role: input.role,
          serviceId,
          consentedByPrincipalId: input.actorPrincipalId,
        });
        return 'confirmed';
      }
      return 'unconfirmed';
    }

    if (inChain && input.actorPrincipalId) {
      if (input.allowCreatorConfirmWithoutDigests) {
        await this.recordFullConsentWithin(client, {
          taskId,
          role: input.role,
          serviceId,
          consentedByPrincipalId: input.actorPrincipalId,
        });
        return 'confirmed';
      }
      // Q12 c: a naming by any of the owner's own Connectors or Agents confirms with live Task text.
      const actorRow = (await client.query(
        `SELECT kind, status FROM principals WHERE id = $1::uuid`,
        [lower(input.actorPrincipalId)],
      )).rows[0];
      if (
        actorRow
        && String(actorRow.status) === 'active'
        && (String(actorRow.kind) === 'service' || String(actorRow.kind) === 'agent')
      ) {
        await this.recordFullConsentWithin(client, {
          taskId,
          role: input.role,
          serviceId,
          consentedByPrincipalId: input.actorPrincipalId,
        });
        return 'confirmed';
      }
    }

    return 'unconfirmed';
  }

  /**
   * Step 4 / CC-2: sync consent for all protected namings on a newly created Task after all
   * initial fields (`subtasks`, `links`, `tags`, `personality`) and inherited defaults are written.
   */
  async syncCreationConsentWithin(
    client: PoolClient,
    input: {
      taskId: string;
      actorPrincipalId: string | null;
      consentDigests?: unknown;
    },
  ): Promise<void> {
    const taskId = lower(input.taskId);
    const namings = await client.query(
      `SELECT n.role, n.service_id::text AS service_id, s.selectability
         FROM task_role_namings n
         JOIN services s ON s.id = n.service_id
        WHERE n.target_type = 'task'
          AND n.target_id = $1::uuid
          AND s.selectability IN ('personal', 'on_approval')
        ORDER BY n.role ASC`,
      [taskId],
    );
    if (input.consentDigests !== undefined) {
      const snapshot = await this.readSealedTaskSnapshot(client, taskId);
      if (snapshot) {
        validateConsentDigestsAgainstSnapshot(input.consentDigests, snapshot, SEALED_FIELD_KEYS);
      }
    }
    for (const row of namings.rows) {
      await this.applyNamingConsentWithin(client, {
        taskId,
        role: String(row.role) as ConsentRole,
        serviceId: String(row.service_id),
        actorPrincipalId: input.actorPrincipalId,
        consentDigests: input.consentDigests,
        allowCreatorConfirmWithoutDigests: input.consentDigests === undefined,
      });
    }
  }

  /**
   * Q5 c (E1331): an edit by the Connector owner, main Connector, or run Agent (anyone in the
   * Connector's active owner chain) updates ONLY the edited field(s) AND ONLY when each edited
   * field was already confirmed before the edit (`stored.sha256 === beforeSnapshot.sha256` and
   * `!stored.keptTextCleared`). Unedited fields and unconfirmed fields stay untouched.
   */
  async confirmEditedFieldsByChainWithin(
    client: PoolClient,
    input: {
      taskId: string;
      fields: readonly SealedFieldKey[];
      beforeSnapshot: SealedTaskSnapshot | null;
      actorPrincipalId: string | null;
    },
  ): Promise<number> {
    if (!input.beforeSnapshot || !input.actorPrincipalId || input.fields.length === 0) return 0;
    const uniqueFields = [...new Set(input.fields)].filter((f): f is SealedFieldKey => SEALED_FIELD_KEYS.includes(f));
    if (uniqueFields.length === 0) return 0;

    const actorRoot = await resolveActiveRootAccount(client, input.actorPrincipalId);
    if (!actorRoot) return 0;

    const taskId = lower(input.taskId);
    const namingsRes = await client.query(
      `SELECT n.role, n.service_id::text AS service_id, n.consented_fields,
              s.principal_id::text AS service_principal_id
         FROM task_role_namings n
         JOIN services s ON s.id = n.service_id
        WHERE n.target_type = 'task'
          AND n.target_id = $1::uuid
          AND s.selectability IN ('personal', 'on_approval')
          AND n.consented_fields IS NOT NULL
        FOR UPDATE OF n`,
      [taskId],
    );
    if (namingsRes.rows.length === 0) return 0;

    const afterSnapshot = await this.readSealedTaskSnapshot(client, taskId);
    if (!afterSnapshot) return 0;

    await this.syncActiveRunSelfEditsWithin(client, {
      taskId,
      uniqueFields,
      beforeSnapshot: input.beforeSnapshot,
      afterSnapshot,
      actorPrincipalId: input.actorPrincipalId,
    });

    const nowIso = new Date().toISOString();
    const who = lower(input.actorPrincipalId);
    let updatedRows = 0;

    for (const row of namingsRes.rows) {
      const connectorRoot = await resolveActiveRootAccount(
        client,
        row.service_principal_id ? String(row.service_principal_id) : null,
      );
      if (!connectorRoot || connectorRoot.id !== actorRoot.id) continue;

      const existing = parseJsonObject(row.consented_fields);
      if (!existing) continue;

      const nextMap: Record<string, ConsentedFieldEntry> = {};
      for (const k of SEALED_FIELD_KEYS) {
        if (existing[k] && typeof existing[k] === 'object') {
          nextMap[k] = { ...existing[k] };
        }
      }

      let rowChanged = false;
      for (const fieldKey of uniqueFields) {
        const stored = nextMap[fieldKey];
        const beforeSha = input.beforeSnapshot.fields[fieldKey].sha256;
        const wasConfirmedBeforeEdit = Boolean(
          stored
          && typeof stored.sha256 === 'string'
          && stored.sha256 === beforeSha
          && !stored.keptTextCleared,
        );
        if (!wasConfirmedBeforeEdit) continue;

        const afterField = afterSnapshot.fields[fieldKey];
        nextMap[fieldKey] = {
          value: afterField.value,
          sha256: afterField.sha256,
          consentedByPrincipalId: who,
          consentedAt: nowIso,
          keptTextCleared: false,
        };
        rowChanged = true;
      }

      if (rowChanged) {
        updatedRows += 1;
        await client.query(
          `UPDATE task_role_namings
              SET consented_fields = $4::jsonb
            WHERE target_type = 'task'
              AND target_id = $1::uuid
              AND role = $2
              AND service_id = $3::uuid`,
          [taskId, row.role, lower(String(row.service_id)), JSON.stringify(nextMap)],
        );
      }
    }

    return updatedRows;
  }

  /**
   * CC-5 (§3.6, Q8 c E1335): Advance the `'notes'` consent record on protected Connectors
   * when the Task's named Verifier (or its verifier-bound Agent) returns the Task from
   * Review to the worker with feedback in one server-side act.
   *
   * Moves `'notes'` ONLY if `'notes'` was already confirmed before this return: a stranger's
   * unconfirmed change to `'notes'` already waiting stays unconfirmed and held. Never
   * confirms any other field.
   */
  async confirmVerifierFeedbackNoteWithin(
    client: PoolClient,
    input: {
      taskId: string;
      beforeSnapshot: SealedTaskSnapshot | null;
      actorPrincipalId: string | null;
    },
  ): Promise<number> {
    if (!input.beforeSnapshot || !input.actorPrincipalId) return 0;
    const taskId = lower(input.taskId);
    const namingsRes = await client.query(
      `SELECT n.role, n.service_id::text AS service_id, n.consented_fields
         FROM task_role_namings n
         JOIN services s ON s.id = n.service_id
        WHERE n.target_type = 'task'
          AND n.target_id = $1::uuid
          AND s.selectability IN ('personal', 'on_approval')
          AND n.consented_fields IS NOT NULL
        FOR UPDATE OF n`,
      [taskId],
    );
    if (namingsRes.rows.length === 0) return 0;

    const afterSnapshot = await this.readSealedTaskSnapshot(client, taskId);
    if (!afterSnapshot) return 0;

    const beforeNotesSha = input.beforeSnapshot.fields.notes.sha256;
    const afterNotes = afterSnapshot.fields.notes;
    const nowIso = new Date().toISOString();
    const who = lower(input.actorPrincipalId);
    let updatedRows = 0;

    for (const row of namingsRes.rows) {
      const existing = parseJsonObject(row.consented_fields);
      if (!existing) continue;
      const storedNotes = existing.notes && typeof existing.notes === 'object' ? existing.notes : null;
      const wasNotesConfirmedBefore = Boolean(
        storedNotes
        && typeof storedNotes.sha256 === 'string'
        && storedNotes.sha256 === beforeNotesSha
        && !storedNotes.keptTextCleared,
      );
      if (!wasNotesConfirmedBefore) continue;

      const nextMap: Record<string, ConsentedFieldEntry> = {};
      for (const k of SEALED_FIELD_KEYS) {
        if (existing[k] && typeof existing[k] === 'object') {
          nextMap[k] = { ...existing[k] };
        }
      }
      nextMap.notes = {
        value: afterNotes.value,
        sha256: afterNotes.sha256,
        consentedByPrincipalId: who,
        consentedAt: nowIso,
        keptTextCleared: false,
      };
      updatedRows += 1;
      await client.query(
        `UPDATE task_role_namings
            SET consented_fields = $4::jsonb
          WHERE target_type = 'task'
            AND target_id = $1::uuid
            AND role = $2
            AND service_id = $3::uuid`,
        [taskId, row.role, lower(String(row.service_id)), JSON.stringify(nextMap)],
      );
    }
    return updatedRows;
  }

  /** Remove Task naming & consent records cleanly inside the Task-delete transaction. */
  async clearTaskConsentRecordsWithin(client: PoolClient, taskId: string): Promise<void> {
    const id = lower(taskId);
    await client.query(
      `DELETE FROM task_run_content_fingerprints WHERE task_id = $1::uuid`,
      [id],
    );
    await client.query(
      `DELETE FROM task_role_namings WHERE target_type = 'task' AND target_id = $1::uuid`,
      [id],
    );
  }

  /**
   * Server-only: record per-run claim fingerprints (hashes ONLY, no plaintext) at claim.
   * Covers personal and on-approval Connector namings on the Task (Q2 a).
   */
  async recordClaimFingerprintsWithin(
    client: PoolClient,
    input: {
      taskId: string;
      claimantPrincipalId?: string | null;
      leaseId?: string | null;
    },
  ): Promise<void> {
    const taskId = lower(input.taskId);
    const namings = await client.query(
      `SELECT n.role, n.service_id::text AS service_id, s.principal_id::text AS service_principal_id
         FROM task_role_namings n
         JOIN services s ON s.id = n.service_id
        WHERE n.target_type = 'task'
          AND n.target_id = $1::uuid
          AND s.selectability IN ('personal', 'on_approval')`,
      [taskId],
    );
    if (namings.rows.length === 0) return;

    const snap = await this.readSealedTaskSnapshot(client, taskId);
    if (!snap) return;

    const claimantId = input.claimantPrincipalId ? lower(input.claimantPrincipalId) : null;
    const claimantRoot = claimantId ? await resolveActiveRootAccount(client, claimantId) : null;

    for (const row of namings.rows) {
      const role = String(row.role) as ConsentRole;
      const serviceId = lower(String(row.service_id));
      const servicePrincipalId = row.service_principal_id ? String(row.service_principal_id) : null;
      const connRoot = await resolveActiveRootAccount(client, servicePrincipalId);
      const matchesChain = Boolean(claimantRoot && connRoot && claimantRoot.id === connRoot.id);
      if (role === 'implementer' || matchesChain) {
        const existingRun = await client.query(
          `SELECT 1
             FROM task_run_content_fingerprints
            WHERE task_id = $1::uuid
              AND role = $2
              AND service_id = $3::uuid
              AND claimant_principal_id IS NOT DISTINCT FROM $4::uuid
              AND lease_id IS NOT DISTINCT FROM $5::uuid
              AND ended_at IS NULL
            LIMIT 1`,
          [
            taskId,
            role,
            serviceId,
            claimantId,
            input.leaseId ? lower(input.leaseId) : null,
          ],
        );
        if (existingRun.rows.length > 0) continue;
        await client.query(
          `INSERT INTO task_run_content_fingerprints
             (task_id, role, service_id, claimant_principal_id, lease_id, sealed_fingerprints, sealed_digest)
           VALUES ($1::uuid, $2, $3::uuid, $4::uuid, $5::uuid, $6::jsonb, $7)`,
          [
            taskId,
            role,
            serviceId,
            claimantId,
            input.leaseId ? lower(input.leaseId) : null,
            JSON.stringify(snap.fingerprints),
            snap.sealedDigest,
          ],
        );
      }
    }
  }

  /** Mark open per-run fingerprint records ended on finish or release. */
  async endRunFingerprintsWithin(
    client: Queryable,
    input: { taskId: string; leaseId?: string | null },
  ): Promise<void> {
    const taskId = lower(input.taskId);
    if (input.leaseId) {
      await client.query(
        `UPDATE task_run_content_fingerprints
            SET ended_at = NOW()
          WHERE task_id = $1::uuid AND lease_id = $2::uuid AND ended_at IS NULL`,
        [taskId, lower(input.leaseId)],
      );
      return;
    }
    await client.query(
      `UPDATE task_run_content_fingerprints
          SET ended_at = NOW()
        WHERE task_id = $1::uuid AND ended_at IS NULL`,
      [taskId],
    );
  }

  /**
   * Erasure/redaction hook (§4): clears kept copies from every consent record on the Task
   * in the same transaction when Task or stream text is redacted or erased, WITHOUT confirming.
   */
  async clearKeptTextOnRedactionWithin(
    client: PoolClient,
    input: {
      taskId: string;
      mode: 'span' | 'tombstone' | 'author-erasure';
      target?: string | null;
      originalEntryContent?: string | null;
      erasedPrincipalId?: string | null;
    },
  ): Promise<number> {
    const taskId = lower(input.taskId);
    const nowIso = new Date().toISOString();
    const res = await client.query(
      `SELECT role, service_id::text AS service_id, consented_fields, consented_by_principal_id::text AS consented_by_principal_id
         FROM task_role_namings
        WHERE target_type = 'task'
          AND target_id = $1::uuid
          AND (consented_fields IS NOT NULL OR consented_by_principal_id IS NOT NULL)
        FOR UPDATE`,
      [taskId],
    );

    let clearedCount = 0;
    const erasedPid = input.erasedPrincipalId ? lower(input.erasedPrincipalId) : null;

    for (const row of res.rows) {
      const existing = parseJsonObject(row.consented_fields);
      let rowConsentedBy = row.consented_by_principal_id ? lower(String(row.consented_by_principal_id)) : null;
      let changed = false;

      if (input.mode === 'author-erasure' && erasedPid && rowConsentedBy === erasedPid) {
        rowConsentedBy = null;
        changed = true;
      }

      if (existing) {
        for (const key of Object.keys(existing)) {
          const entry = existing[key];
          if (!entry || typeof entry !== 'object') continue;

          if (input.mode === 'author-erasure') {
            if (erasedPid && typeof entry.consentedByPrincipalId === 'string' && lower(entry.consentedByPrincipalId) === erasedPid) {
              entry.consentedByPrincipalId = null;
              changed = true;
            }
            if (input.originalEntryContent && entry.value !== null && fieldValueOverlapsEntryText(entry.value, input.originalEntryContent)) {
              entry.value = null;
              entry.keptTextCleared = true;
              entry.keptTextClearedAt = nowIso;
              entry.keptTextClearedReason = 'erasure';
              changed = true;
              clearedCount += 1;
            }
          } else if (input.mode === 'span' && input.target) {
            if (entry.value !== null && fieldValueContainsTarget(entry.value, input.target)) {
              entry.value = null;
              entry.keptTextCleared = true;
              entry.keptTextClearedAt = nowIso;
              entry.keptTextClearedReason = 'redaction';
              changed = true;
              clearedCount += 1;
            }
          } else if (input.mode === 'tombstone') {
            if (
              entry.value !== null
              && (
                !input.originalEntryContent
                || fieldValueOverlapsEntryText(entry.value, input.originalEntryContent)
              )
            ) {
              entry.value = null;
              entry.keptTextCleared = true;
              entry.keptTextClearedAt = nowIso;
              entry.keptTextClearedReason = 'redaction';
              changed = true;
              clearedCount += 1;
            }
          }
        }
      }

      if (changed) {
        await client.query(
          `UPDATE task_role_namings
              SET consented_fields = $4::jsonb,
                  consented_by_principal_id = $5::uuid
            WHERE target_type = 'task'
              AND target_id = $1::uuid
              AND role = $2
              AND service_id = $3::uuid`,
          [taskId, row.role, row.service_id, existing ? JSON.stringify(existing) : null, rowConsentedBy],
        );
      }
    }

    return clearedCount;
  }

  /**
   * Read consent records for a Task, returning ONLY records whose Connector belongs to
   * the caller's active owner chain (or all protected records for an administrator).
   * Returns `null` for concealment (404) if Task is absent/unreadable OR caller has zero
   * readable protected Connector records on the Task.
   */
  async getReadableContentConsentRecords(
    caller: ConsentCaller,
    rawTaskId: string,
    q: Queryable = this.pool,
  ): Promise<TaskContentConsentReadResult | null> {
    if (!UUID_PATTERN.test(rawTaskId)) return null;
    const taskId = lower(rawTaskId);

    if (!caller.authorization) return null;
    const allowedTask = await authorizationRepository.authorizedIds(
      caller.authorization,
      'task',
      [taskId],
      'read',
      q,
    );
    if (!allowedTask.has(taskId)) return null;

    const [snapshot, namingsRes, runsRes, isAdmin, callerRoot, enforced] = await Promise.all([
      this.readSealedTaskSnapshot(q, taskId),
      q.query(
        `SELECT n.role, n.service_id::text AS service_id,
                n.named_by_principal_id::text AS named_by_principal_id,
                n.named_at, n.basis,
                n.consented_fields, n.consented_by_principal_id::text AS consented_by_principal_id,
                n.consented_at,
                s.name AS service_name,
                s.selectability,
                s.principal_id::text AS service_principal_id
           FROM task_role_namings n
           JOIN services s ON s.id = n.service_id
          WHERE n.target_type = 'task'
            AND n.target_id = $1::uuid
            AND s.selectability IN ('personal', 'on_approval')
          ORDER BY n.role ASC`,
        [taskId],
      ),
      q.query(
        `SELECT id::text AS id, role, service_id::text AS service_id,
                claimant_principal_id::text AS claimant_principal_id,
                lease_id::text AS lease_id,
                sealed_fingerprints, sealed_digest, claimed_at, ended_at
           FROM task_run_content_fingerprints
          WHERE task_id = $1::uuid
          ORDER BY claimed_at DESC`,
        [taskId],
      ),
      isCallerAdministrator(caller),
      resolveActiveRootAccount(q, caller.principalId),
      connectorSelectabilitySettingsService.isEnforced(q),
    ]);

    if (!snapshot || namingsRes.rows.length === 0) return null;

    const runsByRoleService = new Map<string, TaskRunFingerprintRecord[]>();
    for (const run of runsRes.rows) {
      const k = `${run.role}:${lower(String(run.service_id))}`;
      const list = runsByRoleService.get(k) ?? [];
      list.push({
        id: lower(String(run.id)),
        role: run.role as ConsentRole,
        serviceId: lower(String(run.service_id)),
        claimantPrincipalId: run.claimant_principal_id ? lower(String(run.claimant_principal_id)) : null,
        leaseId: run.lease_id ? lower(String(run.lease_id)) : null,
        sealedFingerprints: parseJsonObject(run.sealed_fingerprints) ?? {},
        sealedDigest: String(run.sealed_digest),
        claimedAt: new Date(run.claimed_at).toISOString(),
        endedAt: run.ended_at ? new Date(run.ended_at).toISOString() : null,
      });
      runsByRoleService.set(k, list);
    }

    const readableRows: any[] = [];
    for (const row of namingsRes.rows) {
      const servicePrincipalId = row.service_principal_id ? String(row.service_principal_id) : null;
      const connectorRoot = await resolveActiveRootAccount(q, servicePrincipalId);
      const inOwnerChain = Boolean(callerRoot && connectorRoot && callerRoot.id === connectorRoot.id);
      if (!isAdmin && !inOwnerChain) continue;
      readableRows.push(row);
    }
    if (readableRows.length === 0) return null;

    const anyDiffers = readableRows.some((row) => !this.doesRecordMatchSnapshot(parseJsonObject(row.consented_fields), snapshot));
    const changeCtx = anyDiffers ? await this.loadTaskFieldChangeContext(q, taskId) : null;

    const records: ReadableConsentRecordView[] = [];
    for (const row of readableRows) {
      const serviceId = lower(String(row.service_id));
      const consentedMap = parseJsonObject(row.consented_fields) ?? {};
      const hasAnyRecord = Boolean(parseJsonObject(row.consented_fields));
      const namedAtIso = new Date(row.named_at).toISOString();
      const namedByPrincipalId = row.named_by_principal_id ? lower(String(row.named_by_principal_id)) : null;
      const differingFields: SealedFieldKey[] = [];
      const changes: ContentHoldFieldChange[] = [];
      const fields = {} as Record<SealedFieldKey, ReadableConsentFieldView>;

      for (const key of SEALED_FIELD_KEYS) {
        const current = snapshot.fields[key];
        const stored = consentedMap[key] && typeof consentedMap[key] === 'object' ? consentedMap[key] : null;
        const consentedSha = stored && typeof stored.sha256 === 'string' ? stored.sha256 : null;
        const differs = consentedSha !== current.sha256;
        let change: ContentHoldFieldChange | null = null;
        if (differs) {
          differingFields.push(key);
          change = this.resolveSingleFieldChange(changeCtx, key, {
            stored,
            hasAnyRecord,
            namedAtIso,
            namedByPrincipalId,
          });
          changes.push(change);
        }
        fields[key] = {
          consentedValue: stored && stored.value !== undefined ? stored.value : null,
          consentedSha256: consentedSha,
          consentedByPrincipalId: stored?.consentedByPrincipalId ? lower(String(stored.consentedByPrincipalId)) : null,
          consentedAt: stored?.consentedAt ? String(stored.consentedAt) : null,
          keptTextCleared: Boolean(stored?.keptTextCleared),
          keptTextClearedAt: stored?.keptTextClearedAt ? String(stored.keptTextClearedAt) : null,
          keptTextClearedReason: stored?.keptTextClearedReason ?? null,
          currentValue: current.value,
          currentSha256: current.sha256,
          differs,
          ...(change ? {
            since: change.since,
            changedByPrincipalId: change.changedByPrincipalId,
            changedByHandle: change.changedByHandle,
          } : {}),
        };
      }

      const role = String(row.role) as ConsentRole;
      const earliestSince = changes
        .map((c) => c.since)
        .filter((s): s is string => Boolean(s))
        .sort()[0] ?? (differingFields.length > 0 ? namedAtIso : null);
      records.push({
        role,
        serviceId,
        serviceName: row.service_name ? String(row.service_name) : null,
        selectability: String(row.selectability) as 'personal' | 'on_approval',
        basis: String(row.basis),
        namedByPrincipalId,
        namedAt: namedAtIso,
        consentedByPrincipalId: row.consented_by_principal_id ? lower(String(row.consented_by_principal_id)) : null,
        consentedAt: row.consented_at ? new Date(row.consented_at).toISOString() : null,
        since: earliestSince,
        differingFields,
        changes,
        fields,
        activeRuns: runsByRoleService.get(`${role}:${serviceId}`) ?? [],
      });
    }

    return {
      taskId,
      enforced,
      currentDigest: snapshot.sealedDigest,
      records,
    };
  }

  /**
   * Lock protected `task_role_namings` on a Task, conceal unreadable/empty sets with 404
   * BEFORE checking session standing (§3.7), shared by discard and confirm acts.
   */
  private async loadLockedConsentContext(
    client: PoolClient,
    caller: ConsentCaller,
    taskId: string,
    act: AdministratorAct,
    roleFilter?: ConsentRole,
    lockTaskRow = false,
  ): Promise<{
    isRoot: boolean;
    isAdminSession: boolean;
    readableRows: Array<{
      role: ConsentRole;
      serviceId: string;
      consentedFields: Record<string, any> | null;
      connectorRoot: { id: string; kind: string } | null;
    }>;
  }> {
    if (!caller.authorization) {
      throw new NotFoundFault('Task content consent record not found', 'TASK_CONTENT_CONSENT_NOT_FOUND');
    }
    const allowedTask = await authorizationRepository.authorizedIds(
      caller.authorization,
      'task',
      [taskId],
      'read',
      client,
    );
    if (!allowedTask.has(taskId)) {
      throw new NotFoundFault('Task content consent record not found', 'TASK_CONTENT_CONSENT_NOT_FOUND');
    }

    if (lockTaskRow) {
      const exists = await client.query(`SELECT id FROM tasks WHERE id = $1::uuid FOR UPDATE`, [taskId]);
      if (exists.rows.length === 0) {
        throw new NotFoundFault('Task content consent record not found', 'TASK_CONTENT_CONSENT_NOT_FOUND');
      }
    }

    const namingsRes = await client.query(
      `SELECT n.role, n.service_id::text AS service_id, n.consented_fields,
              s.selectability, s.principal_id::text AS service_principal_id
         FROM task_role_namings n
         JOIN services s ON s.id = n.service_id
        WHERE n.target_type = 'task'
          AND n.target_id = $1::uuid
          AND s.selectability IN ('personal', 'on_approval')
        FOR UPDATE OF n`,
      [taskId],
    );

    const isRoot = Boolean(caller.scopes?.includes('root'));
    const isAdminSession = !isRoot && administratorSessionOf(
      {
        authMethod: caller.authMethod,
        handle: caller.handle ?? '',
        principalRole: caller.principalRole ?? null,
        sessionRole: caller.sessionRole ?? null,
      },
      resolveActorRole,
      act,
    ).ok;
    const isAdminBearer = !isRoot && !isLoginSessionKind(caller.authMethod) && await isCallerAdministrator(caller);
    const callerRoot = await resolveActiveRootAccount(client, caller.principalId);

    const readableRows: Array<{
      role: ConsentRole;
      serviceId: string;
      consentedFields: Record<string, any> | null;
      connectorRoot: { id: string; kind: string } | null;
    }> = [];

    for (const row of namingsRes.rows) {
      if (roleFilter && row.role !== roleFilter) continue;
      const connectorRoot = await resolveActiveRootAccount(
        client,
        row.service_principal_id ? String(row.service_principal_id) : null,
      );
      const inChain = Boolean(callerRoot && connectorRoot && callerRoot.id === connectorRoot.id);
      if (isRoot || isAdminSession || isAdminBearer || inChain) {
        readableRows.push({
          role: row.role as ConsentRole,
          serviceId: lower(String(row.service_id)),
          consentedFields: parseJsonObject(row.consented_fields),
          connectorRoot,
        });
      }
    }

    // 404 concealment BEFORE any 403 login-session / ownership check (§3.7).
    if (readableRows.length === 0) {
      throw new NotFoundFault('Task content consent record not found', 'TASK_CONTENT_CONSENT_NOT_FOUND');
    }

    if (!isRoot && !isLoginSessionKind(caller.authMethod)) {
      throw new ForbiddenFault(
        `${act.description} requires a login session`,
        act.requiresSession,
      );
    }

    return { isRoot, isAdminSession, readableRows };
  }

  /**
   * "Discard the old text" (§4): clears a consent record's kept old text WITHOUT confirming.
   * Preserves `sha256` so unconfirmed differences stay held when enforced.
   * Enforces 404 concealment for callers outside every named Connector's owner chain, and
   * requires the owning human Account's login session (or an administrator login session / root).
   */
  async discardOldKeptText(
    caller: ConsentCaller,
    rawTaskId: string,
    input: { role?: ConsentRole; field?: SealedFieldKey },
    auditActor: AuditActor,
  ): Promise<{ taskId: string; discardedFields: number; updatedRoles: ConsentRole[] }> {
    if (!UUID_PATTERN.test(rawTaskId)) {
      throw new NotFoundFault('Task content consent record not found', 'TASK_CONTENT_CONSENT_NOT_FOUND');
    }
    if (input.role !== undefined && !CONSENT_ROLES.includes(input.role)) {
      throw new InvalidRequestFault(`Invalid role '${input.role}'`, 'INVALID_CONSENT_ROLE');
    }
    const targetField =
      input.field === undefined
        ? undefined
        : SEALED_FIELD_KEYS.find((k) => k === input.field);
    if (input.field !== undefined && !targetField) {
      throw new InvalidRequestFault(`Invalid sealed field '${input.field}'`, 'INVALID_SEALED_FIELD');
    }

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const taskId = lower(rawTaskId);
      const { isRoot, isAdminSession, readableRows } = await this.loadLockedConsentContext(
        client,
        caller,
        taskId,
        CONSENT_DISCARD_ACT,
        input.role,
      );

      const permittedRows = readableRows.filter((entry) => {
        if (isRoot || isAdminSession) return true;
        return Boolean(
          entry.connectorRoot
          && caller.principalId
          && lower(caller.principalId) === entry.connectorRoot.id,
        );
      });

      if (permittedRows.length === 0) {
        throw new ForbiddenFault(
          'Only the Connector owning Account or an administrator session may discard kept consent text',
          'CONSENT_DISCARD_FORBIDDEN',
        );
      }

      const nowIso = new Date().toISOString();
      let discardedFields = 0;
      const updatedRoles: ConsentRole[] = [];

      for (const row of permittedRows) {
        if (!row.consentedFields) continue;
        const fieldsMap = new Map<string, Record<string, unknown>>(
          Object.entries(row.consentedFields).filter(
            ([k]) => k !== '__proto__' && k !== 'constructor' && k !== 'prototype',
          ),
        );
        const keys = targetField ? [targetField] : SEALED_FIELD_KEYS;
        let changed = false;
        for (const key of keys) {
          const entry = fieldsMap.get(key);
          if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
          if (entry.value !== null || !entry.keptTextCleared) {
            fieldsMap.set(key, {
              ...entry,
              value: null,
              keptTextCleared: true,
              keptTextClearedAt: nowIso,
              keptTextClearedReason: 'discard',
            });
            changed = true;
            discardedFields += 1;
          }
        }
        if (changed) {
          const nextConsentedFields = Object.fromEntries(fieldsMap);
          row.consentedFields = nextConsentedFields;
          updatedRoles.push(row.role);
          await client.query(
            `UPDATE task_role_namings
                SET consented_fields = $4::jsonb
              WHERE target_type = 'task'
                AND target_id = $1::uuid
                AND role = $2
                AND service_id = $3::uuid`,
            [taskId, row.role, row.serviceId, JSON.stringify(nextConsentedFields)],
          );
        }
      }

      await auditService.record(
        {
          action: 'task.content_consent.discard_old_text',
          actor: auditActor,
          resourceType: 'task',
          resourceId: taskId,
          metadata: {
            taskId,
            role: input.role ?? null,
            field: input.field ?? null,
            discardedFields,
            updatedRoles,
          },
        },
        client,
      );

      await client.query('COMMIT');
      return { taskId, discardedFields, updatedRoles };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Verify 11-field `consentDigests` against the live Task snapshot inside a locked TX
   * (for `task.connector_selection` approvals targeting a Task).
   */
  async assertApprovalConsentDigestsInTx(
    client: PoolClient,
    rawTaskId: string,
    rawDigests: unknown,
  ): Promise<Record<string, string>> {
    const taskId = lower(rawTaskId);
    await client.query(`SELECT id FROM tasks WHERE id = $1::uuid FOR UPDATE`, [taskId]);
    const snapshot = await this.readSealedTaskSnapshot(client, taskId);
    if (!snapshot) {
      throw new NotFoundFault('Task not found', 'TASK_NOT_FOUND');
    }
    return validateConsentDigestsAgainstSnapshot(rawDigests, snapshot, SEALED_FIELD_KEYS);
  }

  /**
   * Explicit consent act (`POST /tasks/:id/content-confirm`): confirm changed or unconfirmed
   * sealed fields (either named `fields` or all differing fields) using SHA-256 `consentDigests`.
   */
  async confirmContentChanges(
    caller: ConsentCaller,
    rawTaskId: string,
    input: { consentDigests?: unknown; role?: ConsentRole; fields?: SealedFieldKey[] },
    auditActor: AuditActor,
  ): Promise<{ taskId: string; confirmedFields: SealedFieldKey[]; updatedRoles: ConsentRole[] }> {
    if (!UUID_PATTERN.test(rawTaskId)) {
      throw new NotFoundFault('Task content consent record not found', 'TASK_CONTENT_CONSENT_NOT_FOUND');
    }
    if (input.role !== undefined && !CONSENT_ROLES.includes(input.role)) {
      throw new InvalidRequestFault(`Invalid role '${input.role}'`, 'INVALID_CONSENT_ROLE');
    }
    let requestedFields: SealedFieldKey[] | null = null;
    if (input.fields !== undefined) {
      if (!Array.isArray(input.fields) || input.fields.length === 0) {
        throw new InvalidRequestFault('fields must be a non-empty array of sealed field names', 'INVALID_SEALED_FIELD');
      }
      const deduped: SealedFieldKey[] = [];
      for (const f of input.fields) {
        if (typeof f !== 'string' || !SEALED_FIELD_KEYS.includes(f as SealedFieldKey)) {
          throw new InvalidRequestFault(`Invalid sealed field '${String(f)}'`, 'INVALID_SEALED_FIELD');
        }
        if (!deduped.includes(f as SealedFieldKey)) deduped.push(f as SealedFieldKey);
      }
      requestedFields = deduped;
    }

    const taskId = lower(rawTaskId);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const { isRoot, isAdminSession, readableRows } = await this.loadLockedConsentContext(
        client,
        caller,
        taskId,
        CONSENT_CONFIRM_ACT,
        input.role,
        true,
      );

      // Standing: owning human login session, or admin login session for a non-person owner, or root.
      const permittedRows = readableRows.filter((entry) => {
        if (isRoot) return true;
        if (entry.connectorRoot && entry.connectorRoot.kind === 'human') {
          return Boolean(caller.principalId && lower(caller.principalId) === entry.connectorRoot.id);
        }
        return isAdminSession || Boolean(entry.connectorRoot && caller.principalId && lower(caller.principalId) === entry.connectorRoot.id);
      });

      if (permittedRows.length === 0) {
        throw new ForbiddenFault(
          'Confirming content consent requires the Connector owning Account login session (or an administrator login session for a non-person owner)',
          'CONSENT_CONFIRM_FORBIDDEN',
        );
      }

      const snapshot = await this.readSealedTaskSnapshot(client, taskId);
      if (!snapshot) {
        throw new NotFoundFault('Task content consent record not found', 'TASK_CONTENT_CONSENT_NOT_FOUND');
      }

      const perRowFields = new Map<string, SealedFieldKey[]>();
      const requiredUnion = new Set<SealedFieldKey>();
      for (const row of permittedRows) {
        let fieldsForRow: SealedFieldKey[];
        if (requestedFields) {
          fieldsForRow = requestedFields;
        } else if (!row.consentedFields) {
          fieldsForRow = [...SEALED_FIELD_KEYS];
        } else {
          fieldsForRow = SEALED_FIELD_KEYS.filter((k) => {
            const stored = row.consentedFields?.[k];
            const storedSha = stored && typeof stored.sha256 === 'string' ? stored.sha256 : null;
            return storedSha !== snapshot.fields[k].sha256;
          });
        }
        perRowFields.set(`${row.role}:${row.serviceId}`, fieldsForRow);
        for (const f of fieldsForRow) requiredUnion.add(f);
      }

      validateConsentDigestsAgainstSnapshot(input.consentDigests, snapshot, [...requiredUnion]);

      const nowIso = new Date().toISOString();
      const confirmedUnion = new Set<SealedFieldKey>();
      const updatedRoles: ConsentRole[] = [];

      for (const row of permittedRows) {
        const fieldsForRow = perRowFields.get(`${row.role}:${row.serviceId}`) ?? [];
        if (fieldsForRow.length === 0) continue;
        if (!row.consentedFields && !requestedFields) {
          await this.recordFullConsentWithin(client, {
            taskId,
            role: row.role,
            serviceId: row.serviceId,
            consentedByPrincipalId: caller.principalId,
            consentedAt: nowIso,
          });
        } else {
          await this.replaceFieldsConsentWithin(client, {
            taskId,
            role: row.role,
            serviceId: row.serviceId,
            fields: fieldsForRow,
            consentedByPrincipalId: caller.principalId,
            consentedAt: nowIso,
          });
        }
        updatedRoles.push(row.role);
        for (const f of fieldsForRow) confirmedUnion.add(f);
      }

      const confirmedFields = SEALED_FIELD_KEYS.filter((k) => confirmedUnion.has(k));
      await auditService.record(
        {
          action: 'task.content_consent.confirm',
          actor: auditActor,
          resourceType: 'task',
          resourceId: taskId,
          metadata: {
            taskId,
            role: input.role ?? null,
            requestedFields,
            confirmedFields,
            updatedRoles,
          },
        },
        client,
      );

      if (updatedRoles.includes('implementer')) {
        const stillUnconfirmed = await this.unconfirmedRolesForTask(client, taskId, ['implementer']);
        if (stillUnconfirmed.length === 0) {
          await reannounceTaskReadiness(client, taskId, auditActor);
        }
      }

      await client.query('COMMIT');
      return { taskId, confirmedFields, updatedRoles };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Update active run claim fingerprints ONLY for fields edited directly by that run's own
   * claimant (`claimant_principal_id === actorPrincipalId`), and ONLY while the pre-edit field
   * still matches the run's recorded fingerprint (never laundering an outsider's edit).
   */
  private async syncActiveRunSelfEditsWithin(
    client: PoolClient,
    input: {
      taskId: string;
      uniqueFields: readonly SealedFieldKey[];
      beforeSnapshot: SealedTaskSnapshot;
      afterSnapshot: SealedTaskSnapshot;
      actorPrincipalId: string;
    },
  ): Promise<void> {
    const taskId = lower(input.taskId);
    const who = lower(input.actorPrincipalId);
    const activeRuns = await client.query(
      `SELECT id::text AS id, sealed_fingerprints
         FROM task_run_content_fingerprints
        WHERE task_id = $1::uuid
          AND claimant_principal_id = $2::uuid
          AND ended_at IS NULL
        FOR UPDATE`,
      [taskId, who],
    );
    for (const run of activeRuns.rows) {
      const fp = parseJsonObject(run.sealed_fingerprints) ?? {};
      let changed = false;
      for (const fieldKey of input.uniqueFields) {
        const currentRecorded = typeof fp[fieldKey] === 'string' ? fp[fieldKey] : null;
        if (currentRecorded === input.beforeSnapshot.fields[fieldKey].sha256) {
          fp[fieldKey] = input.afterSnapshot.fields[fieldKey].sha256;
          changed = true;
        }
      }
      if (changed) {
        const normalizedFp: Record<string, string> = {};
        for (const k of SEALED_FIELD_KEYS) {
          normalizedFp[k] = typeof fp[k] === 'string' ? String(fp[k]) : '';
        }
        const nextDigest = hashCanonical(normalizedFp);
        await client.query(
          `UPDATE task_run_content_fingerprints
              SET sealed_fingerprints = $2::jsonb,
                  sealed_digest = $3
            WHERE id = $1::uuid`,
          [lower(String(run.id)), JSON.stringify(normalizedFp), nextDigest],
        );
      }
    }
  }

  /**
   * Resolve the effective protected (`personal` | `on_approval`) Connector per Task role
   * together with any recorded `consented_fields`.
   */
  private async resolveProtectedTaskConnectors(
    q: Queryable,
    taskId: string,
  ): Promise<Map<ConsentRole, {
    serviceId: string;
    servicePrincipalId: string | null;
    selectability: 'personal' | 'on_approval';
    consentedFields: Record<string, any> | null;
  }>> {
    const out = new Map<ConsentRole, {
      serviceId: string;
      servicePrincipalId: string | null;
      selectability: 'personal' | 'on_approval';
      consentedFields: Record<string, any> | null;
    }>();

    const taskRes = await q.query(
      `SELECT s_impl.id::text AS impl_svc,
              s_impl.selectability AS impl_sel,
              s_impl.principal_id::text AS impl_pid,
              s_shep.id::text AS shep_svc,
              s_shep.selectability AS shep_sel,
              s_shep.principal_id::text AS shep_pid,
              s_ver.id::text AS ver_svc,
              s_ver.selectability AS ver_sel,
              s_ver.principal_id::text AS ver_pid
         FROM tasks t
         LEFT JOIN services s_impl ON s_impl.id = t.execution_service_id AND s_impl.kind IN ('connector', 'gateway')
         LEFT JOIN services s_shep ON s_shep.principal_id = t.shepherd_principal_id AND s_shep.kind IN ('connector', 'gateway')
         LEFT JOIN services s_ver ON s_ver.principal_id = t.verifier_principal_id AND s_ver.kind IN ('connector', 'gateway')
        WHERE t.id = $1::uuid`,
      [taskId],
    );
    const t = taskRes.rows[0];
    if (!t) return out;

    const profRes = await q.query(
      `SELECT trp.role, trp.service_id::text AS service_id, s.selectability, s.principal_id::text AS service_principal_id
         FROM task_role_profiles trp
         JOIN services s ON s.id = trp.service_id AND s.kind IN ('connector', 'gateway')
        WHERE trp.task_id = $1::uuid`,
      [taskId],
    );
    const profByRole = new Map<string, { serviceId: string; selectability: string; servicePrincipalId: string | null }>();
    for (const r of profRes.rows) {
      if (r.service_id) {
        profByRole.set(String(r.role), {
          serviceId: lower(String(r.service_id)),
          selectability: String(r.selectability ?? ''),
          servicePrincipalId: r.service_principal_id ? lower(String(r.service_principal_id)) : null,
        });
      }
    }

    const namingRes = await q.query(
      `SELECT role, service_id::text AS service_id, consented_fields
         FROM task_role_namings
        WHERE target_type = 'task' AND target_id = $1::uuid`,
      [taskId],
    );
    const namingByRole = new Map<string, { serviceId: string; consentedFields: Record<string, any> | null }>();
    for (const n of namingRes.rows) {
      namingByRole.set(String(n.role), {
        serviceId: lower(String(n.service_id)),
        consentedFields: parseJsonObject(n.consented_fields),
      });
    }

    const candidates: Record<ConsentRole, { serviceId: string; selectability: string; servicePrincipalId: string | null } | null> = {
      implementer: t.impl_svc
        ? { serviceId: lower(String(t.impl_svc)), selectability: String(t.impl_sel ?? ''), servicePrincipalId: t.impl_pid ? lower(String(t.impl_pid)) : null }
        : (profByRole.get('implementer') ?? null),
      shepherd: t.shep_svc
        ? { serviceId: lower(String(t.shep_svc)), selectability: String(t.shep_sel ?? ''), servicePrincipalId: t.shep_pid ? lower(String(t.shep_pid)) : null }
        : (profByRole.get('shepherd') ?? null),
      verifier: t.ver_svc
        ? { serviceId: lower(String(t.ver_svc)), selectability: String(t.ver_sel ?? ''), servicePrincipalId: t.ver_pid ? lower(String(t.ver_pid)) : null }
        : (profByRole.get('verifier') ?? null),
    };

    for (const role of CONSENT_ROLES) {
      const cand = candidates[role];
      if (!cand) continue;
      if (cand.selectability !== 'personal' && cand.selectability !== 'on_approval') continue;
      const naming = namingByRole.get(role);
      const consentedFields = naming && naming.serviceId === cand.serviceId ? naming.consentedFields : null;
      out.set(role, {
        serviceId: cand.serviceId,
        servicePrincipalId: cand.servicePrincipalId,
        selectability: cand.selectability as 'personal' | 'on_approval',
        consentedFields,
      });
    }
    return out;
  }

  private doesRecordMatchSnapshot(
    consentedFields: Record<string, any> | null,
    snapshot: SealedTaskSnapshot,
  ): boolean {
    if (!consentedFields) return false;
    for (const key of SEALED_FIELD_KEYS) {
      const stored = consentedFields[key];
      const storedSha = stored && typeof stored.sha256 === 'string' ? stored.sha256 : null;
      if (storedSha !== snapshot.fields[key].sha256) return false;
    }
    return true;
  }

  /**
   * CC-3 §3.3 / Amendment 2: return any protected (`personal` | `on_approval`) role namings
   * on `taskId` whose consent record differs from the live Task snapshot when enforcement is on.
   */
  async unconfirmedRolesForTask(
    q: Queryable,
    rawTaskId: string,
    roles?: readonly ConsentRole[],
    serviceIdFilter?: string | null,
  ): Promise<Array<{ role: ConsentRole; serviceId: string; servicePrincipalId: string | null }>> {
    if (!UUID_PATTERN.test(rawTaskId)) return [];
    const enforced = await connectorSelectabilitySettingsService.isEnforced(q);
    if (!enforced) return [];

    const taskId = lower(rawTaskId);
    const protectedByRole = await this.resolveProtectedTaskConnectors(q, taskId);
    if (protectedByRole.size === 0) return [];

    const requestedRoles: readonly ConsentRole[] = roles && roles.length > 0 ? roles : CONSENT_ROLES;
    const normalizedFilter = serviceIdFilter ? lower(serviceIdFilter) : null;
    const relevant: Array<{
      role: ConsentRole;
      serviceId: string;
      servicePrincipalId: string | null;
      consentedFields: Record<string, any> | null;
    }> = [];
    for (const role of requestedRoles) {
      const entry = protectedByRole.get(role);
      if (!entry) continue;
      if (normalizedFilter && entry.serviceId !== normalizedFilter) continue;
      relevant.push({ role, ...entry });
    }
    if (relevant.length === 0) return [];

    const snapshot = await this.readSealedTaskSnapshot(q, taskId);
    if (!snapshot) return [];

    const unconfirmed: Array<{ role: ConsentRole; serviceId: string; servicePrincipalId: string | null }> = [];
    for (const item of relevant) {
      if (!this.doesRecordMatchSnapshot(item.consentedFields, snapshot)) {
        unconfirmed.push({
          role: item.role,
          serviceId: item.serviceId,
          servicePrincipalId: item.servicePrincipalId,
        });
      }
    }
    return unconfirmed;
  }

  /**
   * Door hold check (§3.3): refuses with 409 `TASK_CONTENT_UNCONFIRMED` naming ONLY Task + role.
   */
  async assertTaskRoleConfirmedWithin(
    q: Queryable,
    taskId: string,
    role: ConsentRole,
  ): Promise<void> {
    const unconfirmed = await this.unconfirmedRolesForTask(q, taskId, [role]);
    if (unconfirmed.length > 0) {
      throw new TaskContentUnconfirmedError(taskId, role);
    }
  }

  /**
   * CC-3 §3.4 Brief gate:
   *  - Active run claimant/Agent: compiles ONLY while sealed fields match claim fingerprints
   *    (plus the Agent's own edits synced during the run); else returns `TASK_RUN_CHANGED_BRIEF_NOTICE`.
   *  - Non-human Connector/Agent in a protected Connector's chain outside an active run
   *    (including between hand-back and next claim): compiles ONLY while sealed fields match
   *    that Connector's consent record; else returns `TASK_OUTSIDE_RUN_UNCONFIRMED_BRIEF_NOTICE`.
   */
  async resolveBriefContentGate(
    caller: ConsentCaller,
    rawTaskId: string,
    q: Queryable = this.pool,
  ): Promise<{ hold: false } | { hold: true; reason: 'run_changed' | 'unconfirmed'; briefNotice: string }> {
    if (!UUID_PATTERN.test(rawTaskId)) return { hold: false };
    const enforced = await connectorSelectabilitySettingsService.isEnforced(q);
    if (!enforced) return { hold: false };

    const taskId = lower(rawTaskId);
    const snapshot = await this.readSealedTaskSnapshot(q, taskId);
    if (!snapshot) return { hold: false };

    const callerPrincipalId = caller.principalId ? lower(caller.principalId) : null;
    const links = Array.isArray(caller.delegationLinks) ? caller.delegationLinks : [];
    const linkPrincipalIds = new Set(
      links
        .map((l) => (l.principalId ? lower(String(l.principalId)) : null))
        .filter((v): v is string => Boolean(v)),
    );
    if (callerPrincipalId) linkPrincipalIds.add(callerPrincipalId);

    const activeRunsRes = await q.query(
      `SELECT r.id::text AS id, r.role, r.service_id::text AS service_id,
              r.claimant_principal_id::text AS claimant_principal_id,
              r.lease_id::text AS lease_id,
              r.sealed_fingerprints,
              s.principal_id::text AS service_principal_id
         FROM task_run_content_fingerprints r
         JOIN services s ON s.id = r.service_id
        WHERE r.task_id = $1::uuid
          AND r.ended_at IS NULL
          AND s.selectability IN ('personal', 'on_approval')
        ORDER BY r.claimed_at DESC`,
      [taskId],
    );

    if (callerPrincipalId && activeRunsRes.rows.length > 0) {
      const matchingRun = activeRunsRes.rows.find((row: any) => {
        if (row.claimant_principal_id && lower(String(row.claimant_principal_id)) === callerPrincipalId) {
          return true;
        }
        if (!row.claimant_principal_id && row.service_principal_id && linkPrincipalIds.has(lower(String(row.service_principal_id)))) {
          return true;
        }
        return false;
      });
      if (matchingRun) {
        const fp = parseJsonObject(matchingRun.sealed_fingerprints) ?? {};
        for (const key of SEALED_FIELD_KEYS) {
          const runSha = typeof fp[key] === 'string' ? fp[key] : null;
          if (runSha !== snapshot.fields[key].sha256) {
            return {
              hold: true,
              reason: 'run_changed',
              briefNotice: TASK_RUN_CHANGED_BRIEF_NOTICE,
            };
          }
        }
        return { hold: false };
      }
    }

    const isAutomationCaller =
      caller.principalKind === 'service'
      || caller.principalKind === 'agent'
      || !isLoginSessionKind(caller.authMethod);
    if (!isAutomationCaller || !callerPrincipalId) {
      return { hold: false };
    }

    const protectedByRole = await this.resolveProtectedTaskConnectors(q, taskId);
    if (protectedByRole.size === 0) return { hold: false };

    const boundLink = links.find((l) => l.boundTaskId && lower(String(l.boundTaskId)) === taskId);
    const boundRole = boundLink?.boundTaskRole ? (String(boundLink.boundTaskRole) as ConsentRole) : null;

    const specificMatches: Array<{ role: ConsentRole; consentedFields: Record<string, any> | null }> = [];
    for (const [role, entry] of protectedByRole.entries()) {
      if (entry.servicePrincipalId && linkPrincipalIds.has(entry.servicePrincipalId)) {
        specificMatches.push({ role, consentedFields: entry.consentedFields });
        continue;
      }
      if (boundRole && boundRole === role) {
        const callerRoot = await resolveActiveRootAccount(q, callerPrincipalId);
        const connRoot = await resolveActiveRootAccount(q, entry.servicePrincipalId);
        if (callerRoot && connRoot && callerRoot.id === connRoot.id) {
          specificMatches.push({ role, consentedFields: entry.consentedFields });
        }
      }
    }

    let toCheck = specificMatches;
    if (toCheck.length === 0) {
      const callerRoot = await resolveActiveRootAccount(q, callerPrincipalId);
      if (callerRoot) {
        const chainMatches: Array<{ role: ConsentRole; consentedFields: Record<string, any> | null }> = [];
        for (const [role, entry] of protectedByRole.entries()) {
          const connRoot = await resolveActiveRootAccount(q, entry.servicePrincipalId);
          if (connRoot && connRoot.id === callerRoot.id) {
            chainMatches.push({ role, consentedFields: entry.consentedFields });
          }
        }
        toCheck = chainMatches;
      }
    }

    for (const item of toCheck) {
      if (!this.doesRecordMatchSnapshot(item.consentedFields, snapshot)) {
        return {
          hold: true,
          reason: 'unconfirmed',
          briefNotice: TASK_OUTSIDE_RUN_UNCONFIRMED_BRIEF_NOTICE,
        };
      }
    }

    return { hold: false };
  }

  private async canCallerReadConnectorRoot(
    q: Queryable,
    caller: ConsentCaller | null | undefined,
    connectorOwnerRootId: string | null,
  ): Promise<boolean> {
    if (!caller) return false;
    if (caller.scopes?.includes('root')) return true;

    const callerPrincipalId = caller.principalId ?? caller.authorization?.principalId ?? null;
    if (callerPrincipalId && connectorOwnerRootId) {
      const callerRoot = await resolveActiveRootAccount(q, callerPrincipalId);
      if (callerRoot && callerRoot.id === connectorOwnerRootId) {
        return true;
      }
    }

    if (await isCallerAdministrator(caller)) {
      return true;
    }

    return false;
  }

  private async canCallerReadLockedConnector(
    q: Queryable,
    caller: ConsentCaller | null | undefined,
    lock: ActiveProtectedClaimLock,
  ): Promise<boolean> {
    if (!lock.locked || !lock.serviceId) return false;
    return this.canCallerReadConnectorRoot(q, caller, lock.connectorOwnerRootId);
  }

  /**
   * CC-4 (§3.4 Q4b / E1329, E1382, E1383): resolve whether `taskId` is currently under an
   * active claim held directly by or via an Agent of a `personal` or `on_approval` Connector
   * while `connectorSelectabilityEnforced` is TRUE.
   *
   * Never locks:
   *  - When `connectorSelectabilityEnforced` is FALSE.
   *  - Unclaimed Tasks, or Tasks in `review` / `completed` / `archived`.
   *  - Tasks claimed by a human principal.
   *  - Tasks claimed by or for a `shared` Connector.
   *  - Tasks returned to `todo` after an ended run (e.g. post-Review rejection,
   *    release, or expired lease) before the next claim.
   */
  async resolveActiveProtectedClaimLock(
    q: Queryable,
    rawTaskId: string,
  ): Promise<ActiveProtectedClaimLock> {
    const empty = (id = rawTaskId): ActiveProtectedClaimLock => ({
      locked: false,
      taskId: UUID_PATTERN.test(id) ? lower(id) : id,
      claimantPrincipalId: null,
      serviceId: null,
      servicePrincipalId: null,
      connectorOwnerRootId: null,
      selectability: null,
    });
    if (!UUID_PATTERN.test(rawTaskId)) return empty();
    const enforced = await connectorSelectabilitySettingsService.isEnforced(q);
    if (!enforced) return empty();

    const taskId = lower(rawTaskId);
    const taskRes = await q.query(
      `SELECT t.id::text AS id,
              t.status,
              t.owner_principal_id::text AS owner_principal_id,
              p.kind AS claimant_kind,
              s_impl.id::text AS impl_svc_id,
              s_impl.selectability AS impl_sel,
              s_impl.principal_id::text AS impl_svc_pid
         FROM tasks t
         LEFT JOIN principals p ON p.id = t.owner_principal_id
         LEFT JOIN services s_impl ON s_impl.id = t.execution_service_id AND s_impl.kind IN ('connector', 'gateway')
        WHERE t.id = $1::uuid`,
      [taskId],
    );
    const row = taskRes.rows[0];
    if (!row) return empty(taskId);
    const status = String(row.status ?? '');
    if (status === 'review' || status === 'completed' || status === 'archived') {
      return empty(taskId);
    }

    const runStatsRes = await q.query(
      `SELECT COUNT(*)::int AS total_runs,
              COALESCE(BOOL_OR(ended_at IS NULL), FALSE) AS has_open_run
         FROM task_run_content_fingerprints
        WHERE task_id = $1::uuid`,
      [taskId],
    );
    const leaseStatsRes = await q.query(
      `SELECT COUNT(*)::int AS total_leases,
              COALESCE(BOOL_OR(status = 'active' AND expires_at > NOW()), FALSE) AS has_active_lease
         FROM task_execution_leases
        WHERE task_id = $1::uuid`,
      [taskId],
    );
    const totalRuns = Number(runStatsRes.rows[0]?.total_runs ?? 0);
    const hasOpenRun = Boolean(runStatsRes.rows[0]?.has_open_run);
    const totalLeases = Number(leaseStatsRes.rows[0]?.total_leases ?? 0);
    const hasActiveLease = Boolean(leaseStatsRes.rows[0]?.has_active_lease);

    // Neither claimed (`owner_principal_id`) nor holding an active lease / open run -> unlocked.
    if (!row.owner_principal_id && !hasActiveLease && !hasOpenRun) {
      return empty(taskId);
    }

    const claimantKind = row.claimant_kind ? String(row.claimant_kind) : null;
    if (row.owner_principal_id && claimantKind !== 'agent' && claimantKind !== 'service') {
      return empty(taskId);
    }

    // If a run/lease existed and every run + lease has ended, the claim has ended
    // (e.g. post-Review rejection back to todo before the next claim).
    if (!hasOpenRun && !hasActiveLease && (totalRuns > 0 || totalLeases > 0)) {
      return empty(taskId);
    }

    const claimantPrincipalId = row.owner_principal_id ? lower(String(row.owner_principal_id)) : null;

    // Check the claimant principal's own Connector ancestor first so a shared Connector's
    // Agent NEVER gets locked even if a personal Verifier/Shepherd sits on the Task.
    const claimantConnRes = claimantPrincipalId ? await q.query(
      `WITH RECURSIVE pchain AS (
         SELECT p.id, p.parent_principal_id, 0 AS depth
           FROM principals p
          WHERE p.id = $1::uuid
         UNION ALL
         SELECT parent.id, parent.parent_principal_id, c.depth + 1
           FROM pchain c
           JOIN principals parent ON parent.id = c.parent_principal_id
          WHERE c.depth < $2
       )
       SELECT s.id::text AS service_id,
              s.selectability,
              s.principal_id::text AS service_principal_id
         FROM pchain c
         JOIN services s ON s.principal_id = c.id AND s.kind IN ('connector', 'gateway')
        ORDER BY c.depth ASC
        LIMIT 1`,
      [claimantPrincipalId, MAX_CHAIN_DEPTH],
    ) : { rows: [] };
    const claimantConn = claimantConnRes.rows[0];
    if (claimantConn) {
      const sel = String(claimantConn.selectability ?? '');
      if (sel !== 'personal' && sel !== 'on_approval') {
        return empty(taskId);
      }
      const svcPid = claimantConn.service_principal_id ? lower(String(claimantConn.service_principal_id)) : null;
      const root = await resolveActiveRootAccount(q, svcPid ?? claimantPrincipalId);
      return {
        locked: true,
        taskId,
        claimantPrincipalId,
        serviceId: lower(String(claimantConn.service_id)),
        servicePrincipalId: svcPid,
        connectorOwnerRootId: root?.id ?? null,
        selectability: sel as 'personal' | 'on_approval',
      };
    }

    // Fallback when claimant Agent is parented directly under an Account rather than a Service principal:
    // resolve via active open run fingerprint or the Task's implementer Connector in the claimant's chain.
    if (hasOpenRun) {
      const openRuns = await q.query(
        `SELECT r.role, r.service_id::text AS service_id,
                r.claimant_principal_id::text AS run_claimant_id,
                cp.kind AS run_claimant_kind,
                s.selectability, s.principal_id::text AS service_principal_id
           FROM task_run_content_fingerprints r
           JOIN services s ON s.id = r.service_id
           LEFT JOIN principals cp ON cp.id = r.claimant_principal_id
          WHERE r.task_id = $1::uuid
            AND r.ended_at IS NULL
            AND ($2::uuid IS NULL OR r.claimant_principal_id = $2::uuid OR r.claimant_principal_id IS NULL)
            AND s.selectability IN ('personal', 'on_approval')
          ORDER BY (CASE WHEN r.role = 'implementer' THEN 0 ELSE 1 END), r.claimed_at DESC`,
        [taskId, claimantPrincipalId],
      );
      const claimantRoot = claimantPrincipalId ? await resolveActiveRootAccount(q, claimantPrincipalId) : null;
      for (const run of openRuns.rows) {
        const runClaimantKind = run.run_claimant_kind ? String(run.run_claimant_kind) : null;
        if (runClaimantKind === 'human') continue;
        const svcPid = run.service_principal_id ? lower(String(run.service_principal_id)) : null;
        const connRoot = await resolveActiveRootAccount(q, svcPid);
        if (run.role === 'implementer' || (claimantRoot && connRoot && claimantRoot.id === connRoot.id)) {
          return {
            locked: true,
            taskId,
            claimantPrincipalId: claimantPrincipalId ?? (run.run_claimant_id ? lower(String(run.run_claimant_id)) : null),
            serviceId: lower(String(run.service_id)),
            servicePrincipalId: svcPid,
            connectorOwnerRootId: connRoot?.id ?? null,
            selectability: String(run.selectability) as 'personal' | 'on_approval',
          };
        }
      }
    }

    let implSvcId = row.impl_svc_id ? lower(String(row.impl_svc_id)) : null;
    let implSel = row.impl_sel ? String(row.impl_sel) : null;
    let implPid = row.impl_svc_pid ? lower(String(row.impl_svc_pid)) : null;
    if (!implSvcId) {
      const profRes = await q.query(
        `SELECT s.id::text AS service_id, s.selectability, s.principal_id::text AS service_principal_id
           FROM task_role_profiles trp
           JOIN services s ON s.id = trp.service_id AND s.kind IN ('connector', 'gateway')
          WHERE trp.task_id = $1::uuid AND trp.role = 'implementer'
          LIMIT 1`,
        [taskId],
      );
      if (profRes.rows[0]) {
        implSvcId = lower(String(profRes.rows[0].service_id));
        implSel = String(profRes.rows[0].selectability ?? '');
        implPid = profRes.rows[0].service_principal_id ? lower(String(profRes.rows[0].service_principal_id)) : null;
      }
    }
    if (implSvcId && (implSel === 'personal' || implSel === 'on_approval') && implPid) {
      const claimantRoot = claimantPrincipalId ? await resolveActiveRootAccount(q, claimantPrincipalId) : null;
      const connRoot = await resolveActiveRootAccount(q, implPid);
      if ((claimantRoot && connRoot && claimantRoot.id === connRoot.id) || (hasActiveLease && connRoot)) {
        return {
          locked: true,
          taskId,
          claimantPrincipalId,
          serviceId: implSvcId,
          servicePrincipalId: implPid,
          connectorOwnerRootId: connRoot.id,
          selectability: implSel,
        };
      }
    }

    return empty(taskId);
  }

  /**
   * CC-4 write gate: throws 409 `TASK_TEXT_LOCKED_WHILE_CLAIMED` if an active protected
   * claim holds on `taskId`, any field in `fields` changed (when `beforeSnapshot` is supplied,
   * unchanged fields such as subtask status-only PATCH payloads are ignored), and `caller`
   * is outside the claimed Connector owner's chain.
   *
   * Note (E1383): Task Account owners and administrators outside the claimed Connector owner's
   * chain are NOT exempt and are refused. Connector/owner details are revealed ONLY to callers
   * permitted to read that Connector (§3.7).
   */
  async assertTaskTextUnlockedForEditWithin(
    q: Queryable,
    input: {
      taskId: string;
      caller?: ConsentCaller | null;
      fields: readonly SealedFieldKey[];
      beforeSnapshot?: SealedTaskSnapshot | null;
      preResolvedLock?: ActiveProtectedClaimLock | null;
    },
  ): Promise<void> {
    if (input.fields.length === 0) return;
    const lock = input.preResolvedLock ?? await this.resolveActiveProtectedClaimLock(q, input.taskId);
    if (!lock.locked) return;

    if (input.beforeSnapshot) {
      const afterSnapshot = await this.readSealedTaskSnapshot(q, lock.taskId);
      if (afterSnapshot) {
        const anyChanged = input.fields.some(
          (key) => input.beforeSnapshot!.fields[key].sha256 !== afterSnapshot.fields[key].sha256,
        );
        if (!anyChanged) return;
      }
    }

    const callerPrincipalId = input.caller?.principalId ?? input.caller?.authorization?.principalId ?? null;
    if (callerPrincipalId && lock.connectorOwnerRootId) {
      const callerRoot = await resolveActiveRootAccount(q, callerPrincipalId);
      if (callerRoot && callerRoot.id === lock.connectorOwnerRootId) {
        return;
      }
    }

    const canReadConnector = await this.canCallerReadLockedConnector(q, input.caller, lock);
    throw new TaskTextLockedWhileClaimedError(
      lock.taskId,
      canReadConnector && lock.serviceId
        ? { serviceId: lock.serviceId, ownerPrincipalId: lock.connectorOwnerRootId }
        : undefined,
    );
  }

  /**
   * Read-only projection for Task detail UI (`textLock`), revealing Connector/owner
   * strictly when the viewer can read that Connector (§3.7) and returning `locked: false`
   * for callers inside the claimed Connector owner's chain (who are never locked out).
   */
  async readTaskTextLockForViewer(
    q: Queryable,
    rawTaskId: string,
    caller?: ConsentCaller | null,
  ): Promise<TaskTextLockProjection> {
    const lock = await this.resolveActiveProtectedClaimLock(q, rawTaskId);
    if (!lock.locked) return { locked: false };

    const callerPrincipalId = caller?.principalId ?? caller?.authorization?.principalId ?? null;
    if (callerPrincipalId && lock.connectorOwnerRootId) {
      const callerRoot = await resolveActiveRootAccount(q, callerPrincipalId);
      if (callerRoot && callerRoot.id === lock.connectorOwnerRootId) {
        return { locked: false };
      }
    }

    const canRead = await this.canCallerReadLockedConnector(q, caller, lock);
    return {
      locked: true,
      reason: TASK_TEXT_LOCKED_WHILE_CLAIMED_MESSAGE,
      ...(canRead && lock.serviceId
        ? {
            serviceId: lock.serviceId,
            ...(lock.connectorOwnerRootId ? { ownerPrincipalId: lock.connectorOwnerRootId } : {}),
          }
        : {}),
    };
  }
  private mapEventFieldKey(rawField: string): SealedFieldKey | null {
    switch (rawField) {
      case 'title':
      case 'description':
      case 'notes':
      case 'subtasks':
      case 'definitionOfDone':
      case 'constraints':
      case 'links':
      case 'tags':
      case 'personality':
      case 'projectId':
      case 'phaseId':
        return rawField;
      case 'project':
        return 'projectId';
      case 'personalityId':
        return 'personality';
      case 'feedback':
      case 'archiveReason':
        return 'notes';
      default:
        return null;
    }
  }

  private async loadTaskFieldChangeContext(
    q: Queryable,
    taskId: string,
  ): Promise<{
    taskUpdatedAt: string | null;
    personalityUpdatedAt: string | null;
    eventsByField: Map<SealedFieldKey, Array<{ at: string; atMs: number; actorPrincipalId: string | null; actorHandle: string | null }>>;
    handlesById: Map<string, string>;
  }> {
    const [taskRes, feedRes, histRes, namingsRes] = await Promise.all([
      q.query(
        `SELECT t.updated_at,
                COALESCE(p_prof.updated_at, p_task.updated_at) AS personality_updated_at
           FROM tasks t
           LEFT JOIN task_role_profiles trp ON trp.task_id = t.id AND trp.role = 'implementer'
           LEFT JOIN personalities p_prof ON p_prof.id = trp.personality_id
           LEFT JOIN personalities p_task ON p_task.id = t.personality_id
          WHERE t.id = $1::uuid`,
        [taskId],
      ),
      q.query(
        `SELECT actor_principal_id::text AS actor_principal_id, actor_handle, payload, occurred_at
           FROM feed_events
          WHERE object_type = 'task'
            AND object_id = $1::uuid
            AND name = 'task.updated'
          ORDER BY cursor DESC
          LIMIT 100`,
        [taskId],
      ),
      q.query(
        `SELECT actor_principal_id::text AS actor_principal_id, note, created_at
           FROM task_history
          WHERE task_id = $1::uuid
            AND event_type = 'notes'
          ORDER BY created_at DESC
          LIMIT 30`,
        [taskId],
      ),
      q.query(
        `SELECT named_by_principal_id::text AS named_by_principal_id
           FROM task_role_namings
          WHERE target_type = 'task' AND target_id = $1::uuid AND named_by_principal_id IS NOT NULL`,
        [taskId],
      ),
    ]);

    const taskRow = taskRes.rows[0];
    const taskUpdatedAt = taskRow?.updated_at ? new Date(taskRow.updated_at).toISOString() : null;
    const personalityUpdatedAt = taskRow?.personality_updated_at ? new Date(taskRow.personality_updated_at).toISOString() : null;

    const eventsByField = new Map<SealedFieldKey, Array<{ at: string; atMs: number; actorPrincipalId: string | null; actorHandle: string | null }>>();
    const principalIds = new Set<string>();
    const pushEvent = (field: SealedFieldKey, ev: { at: string; atMs: number; actorPrincipalId: string | null; actorHandle: string | null }) => {
      const list = eventsByField.get(field) ?? [];
      list.push(ev);
      eventsByField.set(field, list);
      if (ev.actorPrincipalId) principalIds.add(ev.actorPrincipalId);
    };

    for (const row of feedRes.rows) {
      const payload = parseJsonObject(row.payload);
      const rawFields = Array.isArray(payload?.fields) ? payload!.fields as unknown[] : [];
      const mapped = new Set<SealedFieldKey>();
      for (const rf of rawFields) {
        if (typeof rf === 'string') {
          const k = this.mapEventFieldKey(rf);
          if (k) mapped.add(k);
        }
      }
      if (mapped.size === 0) continue;
      const at = new Date(row.occurred_at).toISOString();
      const ev = {
        at,
        atMs: Date.parse(at),
        actorPrincipalId: row.actor_principal_id ? lower(String(row.actor_principal_id)) : null,
        actorHandle: row.actor_handle ? String(row.actor_handle) : null,
      };
      for (const f of mapped) pushEvent(f, ev);
    }

    for (const row of histRes.rows) {
      const at = new Date(row.created_at).toISOString();
      const noteText = typeof row.note === 'string' ? row.note : '';
      const changedMatch = /(?:^|\|\s*)changedBy=([^|\n]+)/.exec(noteText);
      const rawChanged = changedMatch ? changedMatch[1].trim() : null;
      pushEvent('notes', {
        at,
        atMs: Date.parse(at),
        actorPrincipalId: row.actor_principal_id ? lower(String(row.actor_principal_id)) : null,
        actorHandle: rawChanged && rawChanged !== 'user' && rawChanged !== 'system' ? rawChanged : null,
      });
    }

    for (const row of namingsRes.rows) {
      if (row.named_by_principal_id) principalIds.add(lower(String(row.named_by_principal_id)));
    }

    const handlesById = new Map<string, string>();
    if (principalIds.size > 0) {
      const pRes = await q.query(
        `SELECT id::text AS id, handle FROM principals WHERE id = ANY($1::uuid[])`,
        [[...principalIds]],
      );
      for (const p of pRes.rows) {
        if (p.id && p.handle) handlesById.set(lower(String(p.id)), String(p.handle));
      }
    }

    return { taskUpdatedAt, personalityUpdatedAt, eventsByField, handlesById };
  }

  private resolveSingleFieldChange(
    ctx: Awaited<ReturnType<TaskContentConsentService['loadTaskFieldChangeContext']>> | null,
    field: SealedFieldKey,
    meta: {
      stored: Record<string, any> | null;
      hasAnyRecord: boolean;
      namedAtIso: string;
      namedByPrincipalId: string | null;
    },
  ): ContentHoldFieldChange {
    const baselineIso = meta.stored?.consentedAt ? String(meta.stored.consentedAt) : meta.namedAtIso;
    const baselineMs = Date.parse(baselineIso);
    const consentedBy = meta.stored?.consentedByPrincipalId ? lower(String(meta.stored.consentedByPrincipalId)) : null;

    const candidates = ctx?.eventsByField.get(field) ?? [];
    for (const ev of candidates) {
      if (!Number.isFinite(baselineMs) || ev.atMs > baselineMs || (ev.atMs >= baselineMs - 25 && ev.actorPrincipalId && ev.actorPrincipalId !== consentedBy)) {
        const handle = ev.actorPrincipalId
          ? (ctx?.handlesById.get(ev.actorPrincipalId) ?? ev.actorHandle)
          : ev.actorHandle;
        return {
          field,
          since: ev.at,
          changedByPrincipalId: ev.actorPrincipalId,
          changedByHandle: handle ?? null,
          ...(meta.stored?.keptTextCleared ? { keptTextCleared: true } : {}),
        };
      }
    }

    if (field === 'personality' && ctx?.personalityUpdatedAt) {
      const persMs = Date.parse(ctx.personalityUpdatedAt);
      if (!Number.isFinite(baselineMs) || persMs > baselineMs) {
        return {
          field,
          since: ctx.personalityUpdatedAt,
          changedByPrincipalId: null,
          changedByHandle: null,
          ...(meta.stored?.keptTextCleared ? { keptTextCleared: true } : {}),
        };
      }
    }

    if (meta.stored?.keptTextCleared) {
      return {
        field,
        since: meta.stored.keptTextClearedAt ? String(meta.stored.keptTextClearedAt) : baselineIso,
        changedByPrincipalId: null,
        changedByHandle: null,
        keptTextCleared: true,
      };
    }

    if (!meta.hasAnyRecord || !meta.stored) {
      const namerHandle = meta.namedByPrincipalId ? (ctx?.handlesById.get(meta.namedByPrincipalId) ?? null) : null;
      return {
        field,
        since: meta.namedAtIso,
        changedByPrincipalId: meta.namedByPrincipalId,
        changedByHandle: namerHandle,
      };
    }

    return {
      field,
      since: ctx?.taskUpdatedAt ?? baselineIso,
      changedByPrincipalId: null,
      changedByHandle: null,
    };
  }

  /**
   * CC-5 (§3.7): Build `contentHold` projection for Task reads (`GET /tasks/:id`, `PATCH /tasks/:id`,
   * `relayhall_task_get`, `relayhall get`).
   *
   * - Callers who can read a held protected Connector receive role, differing fields, `since`, and who changed them.
   * - Non-readers receive `{ held: true, message: 'This Task is waiting for a confirmation.' }` ONLY (strictly
   *   byte-identical whoever the owner is, zero owner/Connector/field details).
   * - While `connectorSelectabilityEnforced` is FALSE (§3.9), non-readers receive `{ held: false }` and Connector
   *   readers with differing fields receive `{ held: false, wouldHold: true, enforced: false, roles: [...] }`.
   */
  async readTaskContentHoldForViewer(
    q: Queryable,
    rawTaskId: string,
    caller?: ConsentCaller | null,
  ): Promise<TaskContentHoldProjection> {
    if (!UUID_PATTERN.test(rawTaskId)) return { held: false };
    const taskId = lower(rawTaskId);

    const [protectedConnectors, snapshot, enforced] = await Promise.all([
      this.resolveProtectedTaskConnectors(q, taskId),
      this.readSealedTaskSnapshot(q, taskId),
      connectorSelectabilitySettingsService.isEnforced(q),
    ]);
    if (!snapshot || protectedConnectors.size === 0) return { held: false };

    const differingEntries: Array<{
      role: ConsentRole;
      serviceId: string;
      servicePrincipalId: string | null;
      consentedFields: Record<string, any> | null;
      differingFields: SealedFieldKey[];
    }> = [];

    for (const [role, info] of protectedConnectors.entries()) {
      const differingFields: SealedFieldKey[] = [];
      for (const key of SEALED_FIELD_KEYS) {
        const stored = info.consentedFields?.[key];
        const storedSha = stored && typeof stored.sha256 === 'string' ? stored.sha256 : null;
        if (storedSha !== snapshot.fields[key].sha256) {
          differingFields.push(key);
        }
      }
      if (differingFields.length > 0) {
        differingEntries.push({
          role,
          serviceId: info.serviceId,
          servicePrincipalId: info.servicePrincipalId,
          consentedFields: info.consentedFields,
          differingFields,
        });
      }
    }

    if (differingEntries.length === 0) return { held: false };

    const readableEntries: Array<{
      entry: (typeof differingEntries)[number];
      connectorOwnerRootId: string | null;
    }> = [];
    for (const entry of differingEntries) {
      const root = entry.servicePrincipalId
        ? await resolveActiveRootAccount(q, entry.servicePrincipalId)
        : null;
      const canRead = await this.canCallerReadConnectorRoot(q, caller, root?.id ?? null);
      if (canRead) {
        readableEntries.push({ entry, connectorOwnerRootId: root?.id ?? null });
      }
    }

    if (readableEntries.length === 0) {
      return enforced
        ? { held: true, message: CONTENT_HOLD_GENERIC_MESSAGE }
        : { held: false };
    }

    const [serviceRows, namingRows, changeCtx] = await Promise.all([
      q.query(
        `SELECT id::text AS id, name FROM services WHERE id = ANY($1::uuid[])`,
        [readableEntries.map((r) => r.entry.serviceId)],
      ),
      q.query(
        `SELECT role, service_id::text AS service_id, named_by_principal_id::text AS named_by_principal_id, named_at
           FROM task_role_namings
          WHERE target_type = 'task' AND target_id = $1::uuid`,
        [taskId],
      ),
      this.loadTaskFieldChangeContext(q, taskId),
    ]);

    const serviceNameById = new Map<string, string>();
    for (const s of serviceRows.rows) {
      if (s.id && s.name) serviceNameById.set(lower(String(s.id)), String(s.name));
    }
    const namingMetaByRole = new Map<string, { serviceId: string; namedAtIso: string; namedByPrincipalId: string | null }>();
    for (const n of namingRows.rows) {
      namingMetaByRole.set(String(n.role), {
        serviceId: lower(String(n.service_id)),
        namedAtIso: new Date(n.named_at).toISOString(),
        namedByPrincipalId: n.named_by_principal_id ? lower(String(n.named_by_principal_id)) : null,
      });
    }

    const roles: ContentHoldRoleDetail[] = readableEntries.map(({ entry, connectorOwnerRootId }) => {
      const namingMeta = namingMetaByRole.get(entry.role);
      const matchesNaming = Boolean(namingMeta && namingMeta.serviceId === entry.serviceId);
      const namedAtIso = matchesNaming ? namingMeta!.namedAtIso : (changeCtx.taskUpdatedAt ?? new Date().toISOString());
      const namedByPrincipalId = matchesNaming ? namingMeta!.namedByPrincipalId : null;
      const hasAnyRecord = Boolean(entry.consentedFields);

      const changes = entry.differingFields.map((fieldKey) => {
        const stored = entry.consentedFields?.[fieldKey] && typeof entry.consentedFields[fieldKey] === 'object'
          ? entry.consentedFields[fieldKey]
          : null;
        return this.resolveSingleFieldChange(changeCtx, fieldKey, {
          stored,
          hasAnyRecord,
          namedAtIso,
          namedByPrincipalId,
        });
      });

      const earliestSince = changes
        .map((c) => c.since)
        .filter((s): s is string => Boolean(s))
        .sort()[0] ?? namedAtIso;

      return {
        role: entry.role,
        serviceId: entry.serviceId,
        serviceName: serviceNameById.get(entry.serviceId) ?? null,
        ownerPrincipalId: connectorOwnerRootId,
        differingFields: entry.differingFields,
        since: earliestSince,
        changes,
      };
    });

    if (!enforced) {
      return {
        held: false,
        wouldHold: true,
        enforced: false,
        message: 'Changes would hold this Task once enforcement is enabled.',
        roles,
      };
    }

    return {
      held: true,
      enforced: true,
      message: 'This Task is waiting for Connector owner confirmation.',
      roles,
    };
  }

  /**
   * CC-5 (§3.7): Generic non-disclosing warning attached to sealed-field edits outside
   * a run when enforcement is on and any protected Connector on the Task differs on one
   * or more of the edited fields. Never reveals owner, Connector, or role.
   */
  async warningsForSealedEdit(
    q: Queryable,
    input: { taskId: string; fields: readonly SealedFieldKey[] },
  ): Promise<ContentHoldWarning[]> {
    if (input.fields.length === 0 || !UUID_PATTERN.test(input.taskId)) return [];
    const enforced = await connectorSelectabilitySettingsService.isEnforced(q);
    if (!enforced) return [];

    const taskId = lower(input.taskId);
    const [protectedConnectors, snapshot] = await Promise.all([
      this.resolveProtectedTaskConnectors(q, taskId),
      this.readSealedTaskSnapshot(q, taskId),
    ]);
    if (!snapshot || protectedConnectors.size === 0) return [];

    for (const info of protectedConnectors.values()) {
      for (const fieldKey of input.fields) {
        const stored = info.consentedFields?.[fieldKey];
        const storedSha = stored && typeof stored.sha256 === 'string' ? stored.sha256 : null;
        if (storedSha !== snapshot.fields[fieldKey].sha256) {
          return [{ ...EDIT_MAY_HOLD_WARNING }];
        }
      }
    }
    return [];
  }
}

export const taskContentConsentService = new TaskContentConsentService();
