// DescriptorPublishImpact.ts — Connector option lifecycle, slice OL-1 (card e8abb985, design §2.4).
//
// The publish answer (and its dry run) says how many holders the publish puts
// into each blocking class a DIFF can cause, counted ONLY over holders the
// publisher may read (design §11 Q9: no "N more you cannot see"). It runs on
// the publish transaction's own client, so a dry run measures exactly what
// would be published and writes nothing.
//
// Holders (design §2.3): an open Task's role profile that runs on this
// Connector (pinned to it, or the role's holder Connector when unpinned — a
// role held by a Person never drifts and is skipped), a Project or Phase
// default pinned to it. Blueprint drafts are NOT counted in OL-1: reading a
// Blueprint document body outside the registry is refused by the D8 reader
// census (blueprintCensus), so they wait for a declared consumer with the
// drift engine (OL-2) and are named in `notComputed`. Only counts leave this
// module: no held value, no Task id (Verifier condition C3).
import type { AuthorizationActor } from './AuthorizationService';
import { authorizationRepository } from './AuthorizationRepository';
import {
  PUBLISH_IMPACT_CLASSES,
  publishImpactClasses,
  type DescriptorDiff,
  type HeldChoices,
  type PublishImpactClass,
} from '../utils/descriptorOptionHistory';
import type { ServiceDescriptor } from '../utils/serviceDescriptor';

type Queryable = { query: (text: string, params?: any[]) => Promise<{ rows: any[] }> };

export const OPEN_TASK_STATUSES = ['ideas', 'todo', 'in-progress', 'review', 'stuck'] as const;
export const HOLDER_KINDS = ['taskRoles', 'projectDefaults', 'phaseDefaults'] as const;
export type HolderKind = (typeof HOLDER_KINDS)[number];

export type HolderCounts = Record<HolderKind, number> & { total: number };

export interface PublishImpact {
  /** Always `readable_holders`: unreadable holders are neither counted nor hinted at. */
  countedOver: 'readable_holders';
  previousVersion: number | null;
  classes: Record<PublishImpactClass, HolderCounts>;
  /** Distinct holders entering at least one class. */
  holders: HolderCounts;
  /** Classes and holder kinds this slice does not count yet (the drift engine, OL-2): Blueprint drafts among them. */
  notComputed: string[];
}

function emptyCounts(): HolderCounts {
  return { taskRoles: 0, projectDefaults: 0, phaseDefaults: 0, total: 0 };
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

interface Holder {
  kind: HolderKind;
  /** The object whose read authority admits the holder. */
  authType: 'task' | 'project' | 'phase';
  authId: string;
  classes: Set<PublishImpactClass>;
}

export async function computePublishImpact(
  client: Queryable,
  input: {
    service: { id: string; slug: string };
    previousVersion: number | null;
    previous: ServiceDescriptor | null;
    next: ServiceDescriptor;
    diff: DescriptorDiff;
    actor: AuthorizationActor;
  },
): Promise<PublishImpact> {
  const { service, previous, next, diff, actor } = input;
  const holders: Holder[] = [];
  const classesFor = (held: HeldChoices) => publishImpactClasses(held, previous, next, diff);

  const taskRows = await client.query(
    `SELECT trp.task_id::text AS task_id, trp.role, trp.unit_ref, trp.options, trp.parameters,
            trp.unit_inputs, trp.model, trp.effort, t.thinking_auto_estimated
       FROM task_role_profiles trp
       JOIN tasks t ON t.id = trp.task_id
       LEFT JOIN principals sp ON sp.id = t.shepherd_principal_id
       LEFT JOIN services ss ON ss.principal_id = t.shepherd_principal_id AND ss.kind = 'connector'
       LEFT JOIN principals vp ON vp.id = t.verifier_principal_id
       LEFT JOIN services vs ON vs.principal_id = t.verifier_principal_id AND vs.kind = 'connector'
      WHERE t.archived_at IS NULL
        AND t.status = ANY($2::text[])
        AND (
          trp.service_id = $1::uuid
          OR (trp.service_id IS NULL AND trp.role = 'implementer' AND t.execution_service_id = $1::uuid)
          OR (trp.service_id IS NULL AND trp.role = 'shepherd' AND ss.id = $1::uuid)
          OR (trp.service_id IS NULL AND trp.role = 'verifier' AND vs.id = $1::uuid)
        )
        -- A Person-held Shepherd/Verifier never drifts. IS DISTINCT FROM keeps a
        -- role with no holder at all (NULL kind) instead of dropping it as unknown
        -- (Verifier OL-1 nice-to-have, Report 9c27cd54).
        AND (trp.role <> 'shepherd' OR sp.kind IS DISTINCT FROM 'human')
        AND (trp.role <> 'verifier' OR vp.kind IS DISTINCT FROM 'human')`,
    [service.id, [...OPEN_TASK_STATUSES]],
  );
  for (const row of taskRows.rows) {
    const role = String(row.role) as HeldChoices['role'];
    const classes = classesFor({
      role,
      unitRef: text(row.unit_ref),
      options: record(row.options),
      parameters: record(row.parameters),
      unitInputs: record(row.unit_inputs),
      model: text(row.model),
      // §11 Q2: an effort the board estimated is a notice, never a blocking class.
      effort: role === 'implementer' && row.thinking_auto_estimated === true ? null : text(row.effort),
    });
    if (classes.size > 0) holders.push({ kind: 'taskRoles', authType: 'task', authId: String(row.task_id), classes });
  }

  const defaultRows = await client.query(
    `SELECT scope_type, scope_id::text AS scope_id, role, unit_ref, options, parameters, unit_inputs, model, effort
       FROM scope_default_role_profiles
      WHERE service_id = $1::uuid`,
    [service.id],
  );
  for (const row of defaultRows.rows) {
    const classes = classesFor({
      role: String(row.role) as HeldChoices['role'],
      unitRef: text(row.unit_ref),
      options: record(row.options),
      parameters: record(row.parameters),
      unitInputs: record(row.unit_inputs),
      model: text(row.model),
      effort: text(row.effort),
    });
    if (classes.size === 0) continue;
    const isProject = row.scope_type === 'project';
    holders.push({
      kind: isProject ? 'projectDefaults' : 'phaseDefaults',
      authType: isProject ? 'project' : 'phase',
      authId: String(row.scope_id),
      classes,
    });
  }

  // Read authority, per object type, in one query each (design §11 Q9).
  const readable = new Map<string, Set<string>>();
  for (const type of ['task', 'project', 'phase'] as const) {
    const ids = [...new Set(holders.filter((h) => h.authType === type).map((h) => h.authId))];
    readable.set(type, ids.length > 0 ? await authorizationRepository.authorizedIds(actor, type, ids, 'read', client) : new Set());
  }
  const classes = Object.fromEntries(PUBLISH_IMPACT_CLASSES.map((c) => [c, emptyCounts()])) as Record<PublishImpactClass, HolderCounts>;
  const totals = emptyCounts();
  for (const h of holders) {
    if (!readable.get(h.authType)?.has(h.authId)) continue;
    totals[h.kind] += 1;
    totals.total += 1;
    for (const c of h.classes) {
      classes[c][h.kind] += 1;
      classes[c].total += 1;
    }
  }
  return {
    countedOver: 'readable_holders',
    previousVersion: input.previousVersion,
    classes,
    holders: totals,
    notComputed: ['CHOICE_UNAVAILABLE', 'VERSION_RETIRED', 'NEVER_OFFERED', 'BLUEPRINT_HOLDERS'],
  };
}
