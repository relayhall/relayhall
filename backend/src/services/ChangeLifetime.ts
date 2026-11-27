// ChangeLifetime.ts — the lifetime of a change request (the universal change
// request, design ratified by owner ruling E325, sections 2.1, 5.4, 7.4 and
// 12 Q11 (a); card 9ce0b0b0, train T2 slice S6).
//
// THE VOCABULARY is AZ-A13 clause 6(j)'s, generalised (section 2.1:
// `requested_lifetime = {choice: keep | until-task | until-date, taskId?,
// revertAt?}`):
//   - keep:       the change stands until a later request or the direct act
//                 reverses it;
//   - until-date: the change is reverted at `revertAt`;
//   - until-task: the change is reverted when its related task (for a
//                 phase-only request, its phase) is completed, archived or
//                 deleted, or at `revertAt` when one is set, whichever is first.
// `keep` and `until-task` are parsed exactly as an authority-edit lifetime is
// (`{choice, taskId?, revertAt?}`); `until-date` is the explicit date-only form
// section 2.1 names.
//
// WHO MAY CHOOSE WHAT (section 7.4, by the target's class):
//   - a target that carries its own expiry (grant.rows, knowledge.compartment,
//     knowledge.shared_writer, credential.issue, plugin.capability): `until-date`, the date being
//     the approved expiry, or `until-task` (also ended by that expiry). `keep`
//     is never admitted: a request-made row always expires (E15; E298 Q5);
//   - identity.role: `keep`, `until-date` or `until-task`, and the two that
//     revert only for a WIDENING (A13 6(j): "a revert only narrows"; restoring
//     a role above the approved one would widen);
//   - every other target: `keep` only (section 7.4 row "standing without
//     expiry": a later request or the direct act reverses it);
//   - a Group-plane row (group.member, group.steward, profile.assignment,
//     slice S7): the added row carries its own expiry, as above; its REMOVAL
//     has nothing to end, so it is `keep` only (`removesRow`).
//
// THE PRESELECTION (the beta.43c rule, A13 6(j): "the natural choice is
// preselected, and both stay selectable"): what the requester filed is the
// preselected choice at decide; a filing that names none gets its target's
// natural one: the expiry for a target that expires (as every filing derived
// it before this slice), `keep` for an Account's role (long-lived
// configuration of a person, as a Connector credential is), `keep` for the
// rest. The decider may keep it or choose a NARROWER one (section 5.4:
// narrowing, never widening; Q11 (a): `until-task` by the decider's choice):
//   keep -> until-date | until-task;  until-date -> an earlier date, or
//   until-task no later than that date;  until-task -> until-task with an
//   earlier (or a first) date.
import { ApprovalError } from './ApprovalService';
import { scopesForRole } from '../utils/identityScopes';

export type LifetimeChoice = 'keep' | 'until-task' | 'until-date';
export const LIFETIME_CHOICES: readonly LifetimeChoice[] = ['keep', 'until-task', 'until-date'];

export interface ChangeLifetime {
  choice: LifetimeChoice;
  taskId?: string;
  phaseId?: string;
  revertAt?: string;
}

type Subject = 'requester' | 'decider';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY_MS = 24 * 60 * 60 * 1000;
export const LIFETIME_MAX_MS = 90 * DAY_MS;

/** The targets that carry their own expiry: their date IS the approved expiry. */
export const EXPIRING_TARGETS: readonly string[] = [
  'grant.rows', 'knowledge.compartment', 'knowledge.shared_writer', 'credential.issue',
  // Slice S8 (the row named below).
  'plugin.capability',
  // Slice S7 (section 7.4 row "standing with expiry").
  'group.member', 'group.steward', 'profile.assignment',
];
/** The targets a lifetime may revert by date or task with no expiry of their own. */
export const ROLE_LIFETIME_TARGETS: readonly string[] = ['identity.role'];

/** The choices a target admits (section 7.4). */
export function lifetimeOptions(targetType: string, removesRow = false): LifetimeChoice[] {
  if (removesRow) return ['keep'];
  if (EXPIRING_TARGETS.includes(targetType)) return ['until-date', 'until-task'];
  if (ROLE_LIFETIME_TARGETS.includes(targetType)) return ['keep', 'until-date', 'until-task'];
  return ['keep'];
}

/** The natural choice of a target (the beta.43c preselection rule, A13 6(j)). */
export function naturalChoice(targetType: string, removesRow = false): LifetimeChoice {
  return EXPIRING_TARGETS.includes(targetType) && !removesRow ? 'until-date' : 'keep';
}

/** Whether moving from `before` to `after` widens the role (the only role change a dated or task-bound lifetime may end). */
export function roleWidens(before: unknown, after: unknown): boolean {
  return roleRank(typeof after === 'string' ? after : null) > roleRank(typeof before === 'string' ? before : null);
}

/**
 * The rank of a role on the scope ceiling it derives (section 5.4: an
 * identity.role change narrows to a LOWER role, never a higher one): the root
 * sentinel (admin, orchestrator) 4, an operator 3, a writer class 2, a reader
 * 1, anything else 0.
 */
export function roleRank(role: string | null | undefined): number {
  const normalized = String(role ?? '').trim().toLowerCase();
  const scopes = scopesForRole(normalized) as string[];
  if (scopes.includes('root')) return 4;
  if (normalized === 'operator') return 3;
  if (scopes.some((scope) => scope.endsWith(':write'))) return 2;
  if (scopes.some((scope) => scope.endsWith(':read'))) return 1;
  return 0;
}

function refuse(status: number, code: string, message: string, subject: Subject, section: string, rule: string,
  detail: Record<string, unknown> = {}): ApprovalError {
  return new ApprovalError(status, code, message, { rule, subject, clause: `change requests section ${section}`, kind: 'change', ...detail });
}

function invalid(subject: Subject, message: string, rule: string, detail: Record<string, unknown> = {}): Error {
  return refuse(422, 'INVALID_LIFETIME', message, subject, '7.4', rule, detail);
}

function futureInstant(raw: unknown, subject: Subject, now: number): string {
  const parsed = typeof raw === 'string' ? new Date(raw) : new Date(Number.NaN);
  if (Number.isNaN(parsed.getTime()) || parsed.getTime() <= now) {
    throw invalid(subject, 'lifetime.revertAt must be a future ISO timestamp', 'a lifetime date is in the future');
  }
  if (parsed.getTime() > now + LIFETIME_MAX_MS) {
    throw invalid(subject, 'lifetime.revertAt is at most 90 days out (E15)', 'a lifetime date is at most 90 days out');
  }
  return parsed.toISOString();
}

export interface LifetimeContext {
  targetType: string;
  related: { taskId: string | null; phaseId: string | null };
  /** The approved (or requested) expiry of a target that carries one. */
  expiresAt: string | null;
  /** identity.role: the role held before, and the role the change gives. */
  roleBefore?: unknown;
  roleAfter?: unknown;
  /** Slice S7: this change removes a Group-plane row, so it has nothing to end. */
  removesRow?: boolean;
}

/**
 * PARSE one lifetime (a filing's `lifetime`, or a decision's), checked against
 * the target's class. `raw` undefined or null is the target's natural choice.
 * The result is the stored shape: for an expiring target the expiry is its
 * `revertAt`; `until-task` names the related task (or phase).
 */
export function parseChangeLifetime(raw: unknown, ctx: LifetimeContext, subject: Subject, now = Date.now()): ChangeLifetime {
  const options = lifetimeOptions(ctx.targetType, ctx.removesRow === true);
  const expiring = EXPIRING_TARGETS.includes(ctx.targetType) && ctx.removesRow !== true;
  let value: Record<string, unknown>;
  if (raw === undefined || raw === null) {
    value = { choice: naturalChoice(ctx.targetType, ctx.removesRow === true) };
  } else if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw invalid(subject, 'lifetime is {choice: keep | until-task | until-date, taskId?, revertAt?}', 'the lifetime vocabulary of section 2.1');
  } else {
    value = raw as Record<string, unknown>;
  }
  const foreign = Object.keys(value).filter((key) => !['choice', 'taskId', 'revertAt'].includes(key)).sort();
  if (foreign.length > 0) {
    throw invalid(subject, `lifetime carries choice, taskId and revertAt only (got ${foreign.join(', ')})`, 'the lifetime vocabulary of section 2.1',
      { fields: foreign });
  }
  const choice = value.choice as LifetimeChoice;
  if (!LIFETIME_CHOICES.includes(choice)) {
    throw invalid(subject, 'lifetime.choice is keep, until-task or until-date', 'the lifetime vocabulary of section 2.1');
  }
  if (!options.includes(choice)) {
    throw invalid(subject, `a ${ctx.targetType} change admits the lifetime ${options.join(' or ')}`,
      expiring ? 'a request-made row always expires' : 'a change on this target stands until a later request or the direct act reverses it',
      { options });
  }
  if (choice !== 'keep' && ROLE_LIFETIME_TARGETS.includes(ctx.targetType) && !roleWidens(ctx.roleBefore, ctx.roleAfter)) {
    throw invalid(subject, `a role change from '${String(ctx.roleBefore ?? 'none')}' to '${String(ctx.roleAfter ?? 'none')}' is not a widening: only keep ends it`,
      'a dated or task-bound lifetime ends a widening only; a revert only narrows (AZ-A13 6(j))', { options: ['keep'] });
  }
  if (value.taskId !== undefined && value.taskId !== null) {
    if (typeof value.taskId !== 'string' || !UUID.test(value.taskId)) {
      throw invalid(subject, 'lifetime.taskId must be a full UUID', 'until-task names the related task');
    }
    if (choice !== 'until-task' || !ctx.related.taskId || value.taskId.toLowerCase() !== ctx.related.taskId.toLowerCase()) {
      throw invalid(subject, 'lifetime.taskId names the request\'s related task (relatedTaskId) and only with until-task',
        'until-task is bound to the related task');
    }
  }
  if (expiring) {
    if (value.revertAt !== undefined && value.revertAt !== null) {
      throw invalid(subject, `the date of a ${ctx.targetType} change is its expiresAt: lifetime.revertAt is not admitted`,
        'a request-made row is reverted at its approved expiry');
    }
  }
  const out: ChangeLifetime = { choice };
  if (choice === 'until-task') {
    if (!ctx.related.taskId && !ctx.related.phaseId) {
      throw invalid(subject, 'until-task needs the request to name a related task or phase (relatedTaskId or relatedPhaseId)',
        'until-task is bound to the related task or phase');
    }
    if (ctx.related.taskId) out.taskId = ctx.related.taskId.toLowerCase();
    else if (ctx.related.phaseId) out.phaseId = ctx.related.phaseId.toLowerCase();
  }
  if (expiring) {
    if (ctx.expiresAt) out.revertAt = new Date(ctx.expiresAt).toISOString();
  } else if (choice === 'until-date') {
    if (value.revertAt === undefined || value.revertAt === null) {
      throw invalid(subject, 'until-date names its date (lifetime.revertAt)', 'until-date reverts at its date');
    }
    out.revertAt = futureInstant(value.revertAt, subject, now);
  } else if (choice === 'until-task' && value.revertAt !== undefined && value.revertAt !== null) {
    out.revertAt = futureInstant(value.revertAt, subject, now);
  } else if (choice === 'keep' && value.revertAt !== undefined && value.revertAt !== null) {
    throw invalid(subject, 'keep carries no revertAt', 'keep stands until reversed');
  }
  return out;
}

/** The end the lifetime names, as a comparable instant (Infinity = none). */
function endOf(lifetime: ChangeLifetime): number {
  return lifetime.revertAt ? new Date(lifetime.revertAt).getTime() : Number.POSITIVE_INFINITY;
}

/**
 * THE DECIDER'S CHOICE (section 5.4, Q11 (a)): `chosen` (or, when none is sent,
 * the filed one, preselected) must be no wider than `filed`: it ends no later,
 * and it drops no bound the filed one had (a task bound or a date).
 */
export function decidedLifetime(filed: ChangeLifetime, chosen: ChangeLifetime | null): ChangeLifetime {
  if (!chosen) return filed;
  const widens = (message: string) => refuse(422, 'INVALID_LIFETIME', `${message}: a decision narrows the lifetime, never widens it`, 'decider', '5.4',
    'the approved lifetime is no wider than the filed one', { filed });
  if (filed.choice === 'keep') return chosen;
  if (chosen.choice === 'keep') throw widens(`keep is wider than the filed ${filed.choice}`);
  if (filed.choice === 'until-task' && chosen.choice !== 'until-task') throw widens('dropping the task bound');
  if (endOf(chosen) > endOf(filed)) throw widens('a later end');
  return chosen;
}

/** The stored lifetime of a row, or null. */
export function storedLifetime(raw: unknown): ChangeLifetime | null {
  const value = typeof raw === 'string' ? (() => { try { return JSON.parse(raw); } catch { return null; } })() : raw;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const choice = (value as Record<string, unknown>).choice;
  if (!LIFETIME_CHOICES.includes(choice as LifetimeChoice)) return null;
  return value as ChangeLifetime;
}

/** What the decide form and the preview show: the admitted choices and the one preselected. */
export function lifetimeOffer(targetType: string, filed: ChangeLifetime | null, removesRow = false): { options: LifetimeChoice[]; preselected: LifetimeChoice; filed: ChangeLifetime | null } {
  if (removesRow) return { options: lifetimeOptions(targetType, true), preselected: 'keep', filed };
  const options = lifetimeOptions(targetType);
  const preselected = filed && options.includes(filed.choice) ? filed.choice : naturalChoice(targetType);
  return { options, preselected, filed };
}
