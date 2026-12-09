/**
 * InvokerDisclosureSettingsService.ts — the direct doors of a Connector's
 * invoker disclosure settings (Runner Connector and invoker identity design
 * v0.2, section A-7, rows 1, 3 and 4; Verifier V-207 answer 1; board subtask
 * 2087613). The request door (`connector.invoker_disclosure`, row 2) is
 * InvokerDisclosureChangeTargets.ts and is unchanged.
 *
 *   READ (row 4): the Connector itself (its own settings, ids only), the
 *     Connector's owning Account, and an administrator login session (root
 *     included). Anyone else gets the same concealed 404 as an absent
 *     Connector. Group ids only: no Group name is returned to any reader.
 *   WIDEN (row 1: a Group added, pairwise -> direct, the handle on): an
 *     administrator login session with a single-use step-up bound to
 *     (service.invoker_disclosure.widen, the service id). Never a bearer. A
 *     non-administrator owner is refused 403 and pointed at the request door.
 *   NARROW (row 3: a Group removed, direct -> pairwise, the handle off, push
 *     off): the owner or an administrator, immediate, audited, no approval.
 *
 * Push back ON after it was turned off is named by neither row 1 nor row 3 of
 * the A-7 table. V-207 answer 1 makes that one point a design addendum, so this
 * door refuses it for every caller (INVOKER_DISCLOSURE_PUSH_ON_UNDECIDED) until
 * the addendum exists.
 *
 * Every change writes one `service.invoker_disclosure.changed` audit row with
 * counts and switches only (A-8), never the Group list. The write does not
 * rotate the Service revision, exactly as the change-request apply does not.
 */
import { pool } from '../db/connection';
import { ApprovalError } from './ApprovalService';
import { auditService, type AuditActor } from './AuditService';
import { StepUpError, stepUpChallengeFor, stepUpService } from './StepUpService';
import { ServiceRegistryError } from './ServiceRegistry';
import {
  INVOKER_DISCLOSURE_CHANGED_AUDIT,
  INVOKER_DISCLOSURE_MAX_GROUPS,
  INVOKER_DISCLOSURE_TARGET,
  INVOKER_SUBJECT_MODES,
  assertActiveGroups,
  disclosureNarrowings,
  disclosureOf,
  disclosureSummary,
  disclosureWidenings,
  emitInvokerDisclosureOwnerNotice,
  sameDisclosure,
  type InvokerDisclosure,
  type InvokerSubjectMode,
} from './InvokerDisclosureChangeTargets';

export { disclosureNarrowings };

export const INVOKER_DISCLOSURE_WIDEN_STEP_UP_ACTION = 'service.invoker_disclosure.widen' as const;
export const INVOKER_DISCLOSURE_FIELDS = ['groupIds', 'subjectMode', 'handleDisclosed', 'pushEnabled'] as const;

export type DisclosureStanding = 'connector' | 'owner' | 'administrator';

/** The doors answer as the rest of the Service registry routes do. */
function doorError(status: number, code: string, message: string, details?: Record<string, unknown>): ServiceRegistryError {
  return new ServiceRegistryError(status, code, message, undefined, details);
}

type Queryable = { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const lower = (value: string): string => value.toLowerCase();

/** The concealed answer, the same body as the point stage's (sharedAuthorization). */
export const concealed = (): ServiceRegistryError =>
  doorError(404, 'RESOURCE_NOT_FOUND', 'Resource not found');

/** The body: a non-empty subset of the four settings, each well-formed. */
export function admissibleSettings(body: Record<string, unknown>): Partial<InvokerDisclosure> {
  const named = INVOKER_DISCLOSURE_FIELDS.filter((key) => body[key] !== undefined);
  if (named.length === 0) {
    throw doorError(422, 'INVALID_SERVICE_VALUE',
      `name at least one of: ${INVOKER_DISCLOSURE_FIELDS.join(', ')}`);
  }
  const out: Partial<InvokerDisclosure> = {};
  if (body.groupIds !== undefined) {
    if (!Array.isArray(body.groupIds) || body.groupIds.length > INVOKER_DISCLOSURE_MAX_GROUPS
      || !body.groupIds.every((g) => typeof g === 'string' && UUID.test(g))) {
      throw doorError(422, 'INVALID_SERVICE_VALUE',
        `groupIds is an array of at most ${INVOKER_DISCLOSURE_MAX_GROUPS} Group ids`, { field: 'groupIds' });
    }
    out.groupIds = [...new Set<string>((body.groupIds as string[]).map(lower))].sort();
  }
  if (body.subjectMode !== undefined) {
    if (!(INVOKER_SUBJECT_MODES as readonly unknown[]).includes(body.subjectMode)) {
      throw doorError(422, 'INVALID_SERVICE_VALUE', "subjectMode is 'pairwise' or 'direct'", { field: 'subjectMode' });
    }
    out.subjectMode = body.subjectMode as InvokerSubjectMode;
  }
  for (const key of ['handleDisclosed', 'pushEnabled'] as const) {
    if (body[key] !== undefined) {
      if (typeof body[key] !== 'boolean') {
        throw doorError(422, 'INVALID_SERVICE_VALUE', `${key} is a boolean`, { field: key });
      }
      out[key] = body[key] as boolean;
    }
  }
  return out;
}

export interface DisclosureConnector {
  id: string;
  kind: string;
  status: string;
  principalId: string | null;
  ownerRootId: string | null;
  ownerRootKind: string | null;
  disclosure: InvokerDisclosure;
}

const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** The Connector by id or slug, its own principal and its chain-root Account (FOR UPDATE inside a write). */
async function loadConnector(q: Queryable, ref: string, forUpdate: boolean): Promise<DisclosureConnector | null> {
  let serviceId = ref;
  if (!UUID.test(ref)) {
    if (!SLUG.test(ref)) return null;
    const bySlug = (await q.query('SELECT id::text AS id FROM services WHERE slug = $1', [ref])).rows[0];
    if (!bySlug) return null;
    serviceId = String(bySlug.id);
  }
  const row = (await q.query(
    `WITH RECURSIVE up AS (
       SELECT p.id, p.kind, p.parent_principal_id, 0 AS depth
         FROM services s JOIN principals p ON p.id = s.principal_id WHERE s.id = $1::uuid
       UNION ALL
       SELECT p.id, p.kind, p.parent_principal_id, up.depth + 1 FROM principals p JOIN up ON p.id = up.parent_principal_id WHERE up.depth < 12
     ), root AS (SELECT id, kind FROM up WHERE parent_principal_id IS NULL LIMIT 1)
     SELECT s.id::text AS id, s.kind, s.status, s.principal_id::text AS principal_id,
            s.invoker_disclosure_group_ids, s.invoker_subject_mode, s.invoker_handle_disclosed, s.invoker_push_enabled,
            (SELECT id::text FROM root) AS owner_root_id, (SELECT kind FROM root) AS owner_root_kind
       FROM services s WHERE s.id = $1::uuid${forUpdate ? ' FOR UPDATE OF s' : ''}`, [serviceId])).rows[0];
  if (!row) return null;
  return {
    id: lower(String(row.id)),
    kind: String(row.kind),
    status: String(row.status),
    principalId: row.principal_id ? lower(String(row.principal_id)) : null,
    ownerRootId: row.owner_root_id ? lower(String(row.owner_root_id)) : null,
    ownerRootKind: row.owner_root_kind ? String(row.owner_root_kind) : null,
    disclosure: disclosureOf(row),
  };
}

/**
 * The caller's standing toward one Connector, or null (concealed). The owner is
 * the Connector's person chain-root Account itself, not another principal under
 * it; the Connector is its own principal, not a sibling or an Agent under it.
 */
export function standingFor(connector: DisclosureConnector, caller: { principalId: string; administrator: boolean }): DisclosureStanding | null {
  if (caller.administrator) return 'administrator';
  const me = lower(caller.principalId);
  if (connector.ownerRootKind === 'human' && connector.ownerRootId !== null && connector.ownerRootId === me) return 'owner';
  if (connector.principalId !== null && connector.principalId === me) return 'connector';
  return null;
}

export interface DisclosureView extends InvokerDisclosure {
  serviceId: string;
  standing: DisclosureStanding;
}

export class InvokerDisclosureSettingsService {
  /** A-7 row 4. A Service that is not a Connector answers as absent: it has no invoker disclosure. */
  async read(serviceId: string, caller: { principalId: string; administrator: boolean }): Promise<DisclosureView> {
    const connector = await loadConnector(pool, serviceId, false);
    if (!connector || connector.kind !== 'connector') throw concealed();
    const standing = standingFor(connector, caller);
    if (!standing) throw concealed();
    return { serviceId: connector.id, standing, ...connector.disclosure };
  }

  /**
   * A-7 rows 1 and 3, in one transaction under the Connector's row lock. The
   * route admits login sessions only, so the Connector itself never writes here.
   */
  async change(input: {
    serviceId: string;
    caller: { principalId: string; administrator: boolean };
    settings: Partial<InvokerDisclosure>;
    stepUpToken: unknown;
    auditActor: AuditActor;
  }): Promise<{ view: DisclosureView; widens: string[]; narrows: string[] }> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const connector = await loadConnector(client, input.serviceId, true);
      if (!connector || connector.kind !== 'connector') throw concealed();
      const standing = standingFor(connector, input.caller);
      if (standing !== 'owner' && standing !== 'administrator') throw concealed();
      if (connector.status === 'retired') {
        throw doorError(409, 'TARGET_NOT_ACTIVE', 'the Connector is retired: what it is told is no longer changed');
      }
      const before = connector.disclosure;
      const after: InvokerDisclosure = { ...before, ...input.settings };
      if (sameDisclosure(before, after)) {
        throw doorError(422, 'INVOKER_DISCLOSURE_UNCHANGED', 'the Connector already has these settings');
      }
      if (!before.pushEnabled && after.pushEnabled) {
        throw doorError(409, 'INVOKER_DISCLOSURE_PUSH_ON_UNDECIDED',
          'Turning push back on is neither a widening nor a narrowing in the A-7 table; this door refuses it until the design names who decides it');
      }
      const widens = disclosureWidenings(before, after);
      const narrows = disclosureNarrowings(before, after);
      let stepUp: { tokenId: string; method: string } | null = null;
      if (widens.length > 0) {
        if (standing !== 'administrator') {
          throw doorError(403, 'INVOKER_DISCLOSURE_WIDEN_REQUIRES_ADMINISTRATOR',
            `Widening what a Connector is told is an administrator's act; file a ${INVOKER_DISCLOSURE_TARGET} change request instead`,
            { widens, file: { door: 'POST /approvals/requests', targetType: INVOKER_DISCLOSURE_TARGET, targetId: connector.id } });
        }
        if (typeof input.stepUpToken !== 'string' || input.stepUpToken.length === 0) {
          const challenge = await stepUpChallengeFor(input.caller.principalId, INVOKER_DISCLOSURE_WIDEN_STEP_UP_ACTION, connector.id, client);
          throw new StepUpError(403, 'STEP_UP_REQUIRED',
            `Widening a Connector's invoker disclosure requires a single-use step-up bound to (${INVOKER_DISCLOSURE_WIDEN_STEP_UP_ACTION}, the service id)`,
            challenge);
        }
        const evidence = await stepUpService.consume(client, {
          token: input.stepUpToken,
          principalId: input.caller.principalId,
          action: INVOKER_DISCLOSURE_WIDEN_STEP_UP_ACTION,
          targetId: connector.id,
        });
        stepUp = { tokenId: String(evidence.tokenId), method: String(evidence.method) };
      }
      if (input.settings.groupIds !== undefined) {
        try {
          await assertActiveGroups(client, after.groupIds, standing === 'administrator' ? 'decider' : 'requester', before.groupIds);
        } catch (e) {
          if (e instanceof ApprovalError) throw doorError(e.status, e.code, e.message);
          throw e;
        }
      }
      await client.query(
        `UPDATE services SET invoker_disclosure_group_ids = $2::uuid[], invoker_subject_mode = $3,
                invoker_handle_disclosed = $4, invoker_push_enabled = $5
          WHERE id = $1::uuid`,
        [connector.id, after.groupIds, after.subjectMode, after.handleDisclosed, after.pushEnabled]);
      await auditService.record({
        action: INVOKER_DISCLOSURE_CHANGED_AUDIT,
        actor: input.auditActor,
        resourceType: 'service',
        resourceId: connector.id,
        metadata: {
          door: 'direct',
          standing,
          widens,
          narrows,
          before: disclosureSummary(before),
          after: disclosureSummary(after),
          ...(stepUp ? { stepUpTokenId: stepUp.tokenId, stepUpMethod: stepUp.method } : {}),
        },
      }, client);
      if (standing === 'administrator' && connector.ownerRootKind === 'human' && connector.ownerRootId) {
        await emitInvokerDisclosureOwnerNotice(client, {
          serviceId: connector.id,
          ownerPrincipalId: connector.ownerRootId,
          actor: input.auditActor,
          door: 'direct',
          standing,
          widens,
          narrows,
          before,
          after,
        });
      }
      await client.query('COMMIT');
      return { view: { serviceId: connector.id, standing, ...after }, widens, narrows };
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }
}

export const invokerDisclosureSettingsService = new InvokerDisclosureSettingsService();
