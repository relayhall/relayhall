/**
 * TaskAttributionAuthorityService — WHICH Tasks an envelope writer may attach
 * its events to (telemetry design v3 section 4.1, BL-4 + R2-BL-2; owner ruling
 * E961).
 *
 * `rh.ai.telemetry/1.2` lets a reporter CLAIM `correlation.task_ids`. A claim is
 * never authority: the store keeps only the ids this service admits for the
 * authenticated writer, and it asks BEFORE the Tier-0 policy runs, so the
 * stored record, its payload hash, its content-hash identity and its raw blob
 * all cover the admitted list only. An id that is refused is dropped silently:
 * there is no per-id 403 or 404, so the gate is no existence oracle.
 *
 * TWO ARMS, and why neither is `authorizedIds(..., 'read')`:
 *
 *  - a BOUND AGENT (`binding.agentId !== null`) may name ONLY the Task its own
 *    delegation link is bound to. The work-plane read predicate applies the
 *    Agent's bound-Task cap only to actions other than `read`, so asking it
 *    `read` would let an Agent bound to Task X attribute spend to any Task its
 *    Account can read. This arm never touches the authorization repository.
 *  - a CONNECTOR (`binding.agentId === null`) may name the Tasks its SELECTOR
 *    covers: `AuthorizationRepository.selectorCoveredIds`, the shipped
 *    predicate with the visibility arms (public / shared) and the non-root
 *    administrator arm removed. A Connector can therefore attribute its own
 *    Account's Tasks and Tasks it was granted, and never another Account's
 *    public Task merely because it can read it.
 */
import type { AuthorizationActor } from './AuthorizationService';
import { authorizationRepository, type AuthorizationRepository } from './AuthorizationRepository';
import type { TelemetryPrincipalBinding } from '../types/TelemetryEnvelope';
import { CANONICAL_TASK_ID_RE } from '../utils/telemetryEnvelopeValidator';
import { TELEMETRY_CORRELATION_MAX_TASK_IDS } from '../types/TelemetryEnvelope';

export type TaskAttributionResolver = (
  binding: TelemetryPrincipalBinding,
  candidateIds: readonly string[],
) => Promise<ReadonlySet<string>>;

type SelectorRepository = Pick<AuthorizationRepository, 'selectorCoveredIds'>;

/** The candidate list as the gate considers it: canonical, distinct, bounded. */
export function attributionCandidates(ids: readonly unknown[]): string[] {
  const out: string[] = [];
  for (const id of ids) {
    if (typeof id !== 'string' || !CANONICAL_TASK_ID_RE.test(id) || out.includes(id)) continue;
    out.push(id);
    if (out.length >= TELEMETRY_CORRELATION_MAX_TASK_IDS) break;
  }
  return out;
}

export class TaskAttributionAuthorityService {
  constructor(private readonly repository: SelectorRepository = authorizationRepository) {}

  /** The admitted subset of `candidateIds` for this writer. Never wider than the candidates. */
  async authorizedTaskIds(
    binding: TelemetryPrincipalBinding,
    actor: AuthorizationActor,
    candidateIds: readonly string[],
  ): Promise<Set<string>> {
    const candidates = attributionCandidates(candidateIds);
    if (candidates.length === 0) return new Set();
    if (binding.agentId !== null) {
      // Bound Agent: equality with its own bound Task, and nothing else.
      const bound = binding.boundTaskId ?? null;
      return bound !== null && candidates.includes(bound) ? new Set([bound]) : new Set();
    }
    // A Connector writer: the actor must BE the binding's Connector, so a
    // resolver built for one request can never decide for another principal.
    if (!actor.authenticated || actor.principalId !== binding.connectorId) return new Set();
    const covered = await this.repository.selectorCoveredIds(actor, 'task', candidates, 'read');
    return new Set(candidates.filter((id) => covered.has(id)));
  }

  /** A resolver bound to ONE request's authenticated actor, for the envelope store. */
  resolverFor(actor: AuthorizationActor): TaskAttributionResolver {
    return (binding, candidateIds) => this.authorizedTaskIds(binding, actor, candidateIds);
  }
}

export const taskAttributionAuthorityService = new TaskAttributionAuthorityService();
