import { TELEMETRY_REASONING_EFFORTS } from '../types/TelemetryEnvelope';

/**
 * Card 59a908da (owner ruling E1253, "B, raise effort only"): a Shepherd's
 * AGENT (a Shepherd run: a principal of kind agent bound to the Task in the
 * shepherd role, `isShepherdRunLink`) may only RAISE the implementer's effort,
 * never lower it. A Shepherd who is a person, a Connector Shepherd acting as
 * itself, and every other caller are not limited here. Models are not ranked
 * (a pending design delta owns that); only effort is.
 *
 * The order is the ONE effort list (`TELEMETRY_REASONING_EFFORTS`: none,
 * minimal, low, medium, high, xhigh, max), never a second copy.
 *
 * - An unset effort (null, absent or empty) ranks BELOW `none`, so setting any
 *   level on an implementer whose effort is unset is a raise.
 * - A request equal to the current effort is not a lowering: it passes and the
 *   write proceeds as an ordinary update that leaves the effort unchanged.
 * - A stored value outside the list (no such row is writable today) ranks above
 *   every level, so nothing an Agent sends can be judged a raise over it: fail
 *   closed.
 */
export const SHEPHERD_EFFORT_LOWER_REFUSED = 'SHEPHERD_EFFORT_LOWER_REFUSED';

const UNSET_RANK = -1;

export function effortRank(value: unknown): number {
  if (value === undefined || value === null || value === '') return UNSET_RANK;
  const index = (TELEMETRY_REASONING_EFFORTS as readonly unknown[]).indexOf(value);
  return index === -1 ? TELEMETRY_REASONING_EFFORTS.length : index;
}

/** True when `requested` sits strictly below `current` in the one effort order. */
export function effortLowered(current: unknown, requested: unknown): boolean {
  return effortRank(requested) < effortRank(current);
}

/**
 * The implementer effort a Task write asks for, or `undefined` when it names
 * none: the Task's `thinking` (which writes the implementer profile's effort)
 * or `roleProfiles.implementer.effort`. A Shepherd run's act cap admits only
 * `thinking` today; the profile form is read too so a widened cap cannot
 * bypass the raise-only rule. `null` is a request (to clear the effort), and
 * ranks as unset.
 */
export function requestedImplementerEffort(updates: unknown): string | null | undefined {
  if (!updates || typeof updates !== 'object') return undefined;
  const row = updates as Record<string, any>;
  const profile = row.roleProfiles?.implementer;
  if (profile && typeof profile === 'object' && profile.effort !== undefined) return profile.effort;
  if (profile && typeof profile === 'object' && profile.options && typeof profile.options === 'object' && profile.options.effort !== undefined) {
    return profile.options.effort;
  }
  if (row.thinking !== undefined) return row.thinking;
  if (row.executionProfile && typeof row.executionProfile === 'object' && row.executionProfile.options && typeof row.executionProfile.options === 'object' && row.executionProfile.options.effort !== undefined) {
    return row.executionProfile.options.effort;
  }
  return undefined;
}
