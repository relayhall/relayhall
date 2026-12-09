/**
 * InvokerProvenance.ts — who invoked a run, and what was armed (Runner Connector
 * and invoker identity design v0.2, sections A-1 and A-9; slice S1; cards
 * 94da35d1 and 7ad3f3f0; migration 234).
 *
 * Every path that makes a Task ready for its execution Connector — a person or
 * an automation arming it, a Shepherd re-arming it, a Task created armed, a
 * Blueprint step created armed — calls `recordInvocation` in the SAME
 * transaction as its audit row (`task.arm`, `task.rearm`). Nothing here is read
 * from a request body: the actor is the server-resolved caller, the profile is
 * the Task row as the transaction leaves it.
 *
 * The A-1 table, as `decideInvocation` implements it:
 *   - a person arms, re-arms or creates armed: that person, basis `armed`, the
 *     snapshot taken now, retry count 0;
 *   - a Blueprint step created armed: the person who instantiated, basis
 *     `blueprint`, the snapshot taken at instantiation, the instance id kept
 *     (an automation instantiating: its owning Account, basis `delegated`);
 *   - an automated re-arm by the Task's Shepherd when that Shepherd is a
 *     Connector or an Agent, a person stands behind the current invocation and
 *     the current profile EQUALS the snapshot: the original person kept, basis
 *     `retry`, the snapshot and `invoked_at` unchanged, retry count + 1, the
 *     Shepherd recorded as the chain;
 *   - any other Connector or Agent arm (an automated re-arm after an edit
 *     included): the automation's owning human Account, basis `delegated`, the
 *     snapshot taken now, the chain recorded;
 *   - no human behind the chain (a Group-owned Connector, a system act): no
 *     invoker and no basis; the snapshot is still taken now.
 *
 * The snapshot (A-9) is the four values of the CURRENT execution profile:
 * `tasks.execution_service_id`, `execution_profile.unitRef`,
 * `execution_descriptor_version`, and SHA-256 of the canonical JSON of the
 * implementer's `execution_profile.unitInputs` (`canonicalUnitInputsHash`).
 */
import crypto from 'crypto';
import { UNIT_REF_PATTERN } from '../utils/serviceDescriptor';

export type InvokerBasis = 'armed' | 'retry' | 'delegated' | 'blueprint';
export const INVOKER_BASES: readonly InvokerBasis[] = ['armed', 'retry', 'delegated', 'blueprint'];

/** The bases under which a person stands behind the current invocation (a retry may keep them). */
const PERSON_BASES: readonly string[] = ['armed', 'retry', 'blueprint'];

export interface Queryable {
  query(text: string, params?: unknown[]): Promise<{ rows: any[] }>;
}

/** The armed snapshot: what was armed (A-9). */
export interface ArmedSnapshot {
  serviceId: string | null;
  unitRef: string | null;
  descriptorVersion: number | null;
  inputsHash: string;
}

/**
 * The canonical JSON of A-9: object keys sorted, no whitespace, values as typed
 * (a string stays a string, a number a number, a boolean a boolean), arrays in
 * order. JSON.stringify of a primitive is already its canonical form.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    const text = JSON.stringify(value);
    return text === undefined ? 'null' : text;
  }
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).filter((key) => record[key] !== undefined).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
}

/** SHA-256 (lower-case hex) of the canonical JSON of the implementer's unitInputs, UTF-8. */
export function canonicalUnitInputsHash(unitInputs: unknown): string {
  const inputs = unitInputs && typeof unitInputs === 'object' && !Array.isArray(unitInputs) ? unitInputs : {};
  return crypto.createHash('sha256').update(canonicalJson(inputs), 'utf8').digest('hex');
}

function parseProfile(raw: unknown): Record<string, any> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, any>;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

/** The current execution profile's four values, from a tasks row. */
export function currentSnapshotOf(row: {
  execution_service_id?: unknown; execution_descriptor_version?: unknown; execution_profile?: unknown;
}): ArmedSnapshot {
  const profile = parseProfile(row.execution_profile);
  // Only a well-formed unit reference is recorded (the column's CHECK is the descriptor's pattern), so a
  // legacy profile can never make the arming act itself fail.
  const unitRef = typeof profile.unitRef === 'string' && UNIT_REF_PATTERN.test(profile.unitRef) ? profile.unitRef : null;
  const version = row.execution_descriptor_version === null || row.execution_descriptor_version === undefined
    ? null : Number(row.execution_descriptor_version);
  return {
    serviceId: row.execution_service_id ? String(row.execution_service_id).toLowerCase() : null,
    unitRef,
    descriptorVersion: version !== null && Number.isInteger(version) && version >= 1 ? version : null,
    inputsHash: canonicalUnitInputsHash(profile.unitInputs),
  };
}

/** The snapshot stored at the last invocation, or null when none was ever taken. */
export function storedSnapshotOf(row: {
  armed_service_id?: unknown; armed_unit_ref?: unknown; armed_descriptor_version?: unknown; armed_inputs_hash?: unknown;
}): ArmedSnapshot | null {
  if (typeof row.armed_inputs_hash !== 'string' || row.armed_inputs_hash.length === 0) return null;
  return {
    serviceId: row.armed_service_id ? String(row.armed_service_id).toLowerCase() : null,
    unitRef: typeof row.armed_unit_ref === 'string' ? row.armed_unit_ref : null,
    descriptorVersion: row.armed_descriptor_version === null || row.armed_descriptor_version === undefined
      ? null : Number(row.armed_descriptor_version),
    inputsHash: row.armed_inputs_hash,
  };
}

/** A-9: the current profile equals the snapshot when all four values are equal; no snapshot never equals. */
export function snapshotsEqual(current: ArmedSnapshot, stored: ArmedSnapshot | null): boolean {
  if (!stored) return false;
  return current.serviceId === stored.serviceId
    && current.unitRef === stored.unitRef
    && current.descriptorVersion === stored.descriptorVersion
    && current.inputsHash === stored.inputsHash;
}

export type InvocationAct = 'arm' | 'rearm' | 'create' | 'blueprint';

export interface InvocationFacts {
  act: InvocationAct;
  /** The acting principal as the server resolved it (kind and chain root), or null for a system act. */
  actor: { principalId: string; kind: string; rootId: string | null; rootKind: string | null } | null;
  /** The actor is the Task's Shepherd, or an Agent under it, and that Shepherd is a Connector or an Agent. */
  actorIsAutomatedShepherd: boolean;
  current: {
    invokerPrincipalId: string | null;
    basis: string | null;
    retryCount: number;
    blueprintInstanceId: string | null;
  };
  profileEqualsSnapshot: boolean;
  blueprintInstanceId?: string | null;
}

export interface InvocationDecision {
  invokerPrincipalId: string | null;
  basis: InvokerBasis | null;
  chainPrincipalId: string | null;
  /** `now`: invoked_at and the snapshot are taken now; `keep`: both stay as they are (a retry). */
  take: 'now' | 'keep';
  retryCount: number;
  blueprintInstanceId: string | null;
}

/** The A-1 table: who the invoker is for one act. Pure; the caller supplies the facts it read under the row lock. */
export function decideInvocation(facts: InvocationFacts): InvocationDecision {
  const actor = facts.actor;
  const blueprintInstanceId = facts.act === 'blueprint' ? (facts.blueprintInstanceId ?? null) : null;
  if (!actor) {
    return { invokerPrincipalId: null, basis: null, chainPrincipalId: null, take: 'now', retryCount: 0, blueprintInstanceId };
  }
  if (actor.kind === 'human') {
    return {
      invokerPrincipalId: actor.principalId,
      basis: facts.act === 'blueprint' ? 'blueprint' : 'armed',
      chainPrincipalId: null, take: 'now', retryCount: 0, blueprintInstanceId,
    };
  }
  if (facts.act === 'rearm' && facts.actorIsAutomatedShepherd && facts.profileEqualsSnapshot
    && facts.current.invokerPrincipalId && facts.current.basis && PERSON_BASES.includes(facts.current.basis)) {
    return {
      invokerPrincipalId: facts.current.invokerPrincipalId,
      basis: 'retry',
      chainPrincipalId: actor.principalId,
      take: 'keep',
      retryCount: facts.current.retryCount + 1,
      blueprintInstanceId: facts.current.blueprintInstanceId,
    };
  }
  const owningAccount = actor.rootKind === 'human' && actor.rootId ? actor.rootId : null;
  return {
    invokerPrincipalId: owningAccount,
    basis: owningAccount ? 'delegated' : null,
    chainPrincipalId: actor.principalId,
    take: 'now',
    retryCount: 0,
    blueprintInstanceId,
  };
}

const lower = (value: unknown): string => String(value).toLowerCase();

/** The actor's kind and chain root, read live. */
async function actorFacts(q: Queryable, principalId: string): Promise<InvocationFacts['actor']> {
  const row = (await q.query(
    `WITH RECURSIVE up AS (
       SELECT id, kind, parent_principal_id, 0 AS depth FROM principals WHERE id = $1::uuid
       UNION ALL
       SELECT p.id, p.kind, p.parent_principal_id, up.depth + 1 FROM principals p JOIN up ON p.id = up.parent_principal_id
        WHERE up.depth < 12
     )
     SELECT (SELECT kind FROM up WHERE depth = 0) AS kind,
            (SELECT id::text FROM up WHERE parent_principal_id IS NULL LIMIT 1) AS root_id,
            (SELECT kind FROM up WHERE parent_principal_id IS NULL LIMIT 1) AS root_kind`, [principalId])).rows[0];
  if (!row || !row.kind) return null;
  return {
    principalId: lower(principalId),
    kind: String(row.kind),
    rootId: row.root_id ? lower(row.root_id) : null,
    rootKind: row.root_kind ? String(row.root_kind) : null,
  };
}

/** Whether the actor is the Task's Shepherd (or an Agent under it) and that Shepherd is a Connector or an Agent. */
async function isAutomatedShepherd(q: Queryable, actorId: string, shepherdId: string | null): Promise<boolean> {
  if (!shepherdId) return false;
  const row = (await q.query(
    `WITH RECURSIVE up AS (
       SELECT id, parent_principal_id, 0 AS depth FROM principals WHERE id = $1::uuid
       UNION ALL
       SELECT p.id, p.parent_principal_id, up.depth + 1 FROM principals p JOIN up ON p.id = up.parent_principal_id
        WHERE up.depth < 12
     )
     SELECT EXISTS (SELECT 1 FROM up WHERE up.id = $2::uuid)
        AND EXISTS (SELECT 1 FROM principals s WHERE s.id = $2::uuid AND s.kind IN ('service', 'agent')) AS shepherds`,
    [actorId, shepherdId])).rows[0];
  return Boolean(row?.shepherds);
}

/**
 * Write the invoker and the armed snapshot for one act, inside the caller's
 * transaction (the caller holds the Task row's lock through its own UPDATE).
 * Reads the Task row as the transaction leaves it, so a profile changed in the
 * same act is the one recorded.
 */
export async function recordInvocation(client: Queryable, input: {
  taskId: string;
  act: InvocationAct;
  actorPrincipalId: string | null | undefined;
  blueprintInstanceId?: string | null;
}): Promise<InvocationDecision> {
  const row = (await client.query(
    `SELECT id, shepherd_principal_id, execution_service_id, execution_descriptor_version, execution_profile,
            invoker_principal_id, invoker_basis, invoker_retry_count, invoker_blueprint_instance_id,
            armed_service_id, armed_unit_ref, armed_descriptor_version, armed_inputs_hash
       FROM tasks WHERE id = $1::uuid FOR UPDATE`, [input.taskId])).rows[0];
  if (!row) throw new Error(`recordInvocation: Task ${input.taskId} not found in this transaction`);
  const actor = input.actorPrincipalId ? await actorFacts(client, input.actorPrincipalId) : null;
  const current = currentSnapshotOf(row);
  const decision = decideInvocation({
    act: input.act,
    actor,
    actorIsAutomatedShepherd: actor && actor.kind !== 'human'
      ? await isAutomatedShepherd(client, actor.principalId, row.shepherd_principal_id ? lower(row.shepherd_principal_id) : null)
      : false,
    current: {
      invokerPrincipalId: row.invoker_principal_id ? lower(row.invoker_principal_id) : null,
      basis: row.invoker_basis ? String(row.invoker_basis) : null,
      retryCount: Number(row.invoker_retry_count ?? 0),
      blueprintInstanceId: row.invoker_blueprint_instance_id ? lower(row.invoker_blueprint_instance_id) : null,
    },
    profileEqualsSnapshot: snapshotsEqual(current, storedSnapshotOf(row)),
    blueprintInstanceId: input.blueprintInstanceId ?? null,
  });
  if (decision.take === 'keep') {
    await client.query(
      `UPDATE tasks SET invoker_basis = $2, invoker_chain_principal_id = $3, invoker_retry_count = $4
        WHERE id = $1::uuid`,
      [input.taskId, decision.basis, decision.chainPrincipalId, decision.retryCount]);
  } else {
    await client.query(
      `UPDATE tasks SET invoker_principal_id = $2, invoker_basis = $3, invoker_chain_principal_id = $4,
              invoked_at = NOW(), invoker_retry_count = $5, invoker_blueprint_instance_id = $6,
              armed_service_id = $7, armed_unit_ref = $8, armed_descriptor_version = $9, armed_inputs_hash = $10
        WHERE id = $1::uuid`,
      [input.taskId, decision.invokerPrincipalId, decision.basis, decision.chainPrincipalId, decision.retryCount,
        decision.blueprintInstanceId, current.serviceId, current.unitRef, current.descriptorVersion, current.inputsHash]);
  }
  return decision;
}

/**
 * Runner identity A-9 (S2): when an edit to an armed Task changes any of the
 * four snapshot-compared fields (execution_service_id, unitRef,
 * execution_descriptor_version, unitInputs) without arming again, record one
 * ids-only `invoker.stale` entry in `task_stream_entries`.
 */
export async function recordInvokerStaleIfChanged(client: Queryable, input: {
  taskId: string;
  beforeRow: {
    execution_service_id?: unknown;
    execution_descriptor_version?: unknown;
    execution_profile?: unknown;
    armed_service_id?: unknown;
    armed_unit_ref?: unknown;
    armed_descriptor_version?: unknown;
    armed_inputs_hash?: unknown;
  };
  actorPrincipalId?: string | null;
}): Promise<boolean> {
  const stored = storedSnapshotOf(input.beforeRow);
  if (!stored) return false;
  const before = currentSnapshotOf(input.beforeRow);
  if (!snapshotsEqual(before, stored)) return false;
  const afterRow = (await client.query(
    `SELECT execution_service_id, execution_descriptor_version, execution_profile
       FROM tasks WHERE id = $1::uuid`,
    [input.taskId],
  )).rows[0];
  if (!afterRow) return false;
  const after = currentSnapshotOf(afterRow);
  if (snapshotsEqual(after, stored)) return false;
  await client.query(
    `INSERT INTO task_stream_entries
       (task_id, provenance, event_type, content, author_principal_id, metadata, server_written)
     VALUES ($1::uuid, 'system', 'invoker.stale', $2, $3, $4::jsonb, TRUE)`,
    [
      input.taskId,
      'changed since armed — arm again',
      input.actorPrincipalId ?? null,
      JSON.stringify({
        taskId: lower(input.taskId),
        armedServiceId: stored.serviceId,
        currentServiceId: after.serviceId,
        armedUnitRef: stored.unitRef,
        currentUnitRef: after.unitRef,
        armedDescriptorVersion: stored.descriptorVersion,
        currentDescriptorVersion: after.descriptorVersion,
        armedInputsHash: stored.inputsHash,
        currentInputsHash: after.inputsHash,
      }),
    ],
  );
  return true;
}
