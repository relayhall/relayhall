/**
 * Card 9ce0b0b0, train T2 slice S6 — the lifetime of a change request (design
 * ratified by owner ruling E325, sections 2.1, 5.4, 7.4 and 12 Q11 (a)), as
 * pure rules: which choices each target class admits, the natural choice the
 * decide form preselects (the AZ-A13 6(j) rule), the parse of a filed or
 * decided lifetime, and the decider's narrowing (never a wider lifetime).
 */
import {
  decidedLifetime, lifetimeOffer, lifetimeOptions, naturalChoice, parseChangeLifetime, roleWidens, storedLifetime,
} from '../services/ChangeLifetime';

const TASK = '11111111-1111-4111-8111-111111111111';
const PHASE = '22222222-2222-4222-8222-222222222222';
const NOW = Date.parse('2026-11-01T00:00:00.000Z');
const at = (days: number) => new Date(NOW + days * 24 * 60 * 60 * 1000).toISOString();
const none = { taskId: null, phaseId: null };
const codeOf = (fn: () => unknown): string | null => {
  try { fn(); return null; } catch (e: any) { return String(e.code); }
};

describe('the choices each target class admits (section 7.4) and the preselection (A13 6(j))', () => {
  it('a target that expires admits until-date and until-task, never keep, and preselects until-date', () => {
    for (const type of ['grant.rows', 'knowledge.compartment', 'knowledge.shared_writer', 'credential.issue']) {
      expect([type, lifetimeOptions(type), naturalChoice(type)]).toEqual([type, ['until-date', 'until-task'], 'until-date']);
    }
  });

  it('identity.role admits all three and preselects keep; every other target keep only', () => {
    expect([lifetimeOptions('identity.role'), naturalChoice('identity.role')]).toEqual([['keep', 'until-date', 'until-task'], 'keep']);
    for (const type of ['project.owner', 'warrant.edit', 'credential.scopes', 'grant.edit', 'task.roles']) {
      expect([type, lifetimeOptions(type), naturalChoice(type)]).toEqual([type, ['keep'], 'keep']);
    }
  });

  it('the decide form preselects the filed choice, else the natural one', () => {
    expect(lifetimeOffer('identity.role', { choice: 'until-date', revertAt: at(3) }).preselected).toBe('until-date');
    expect(lifetimeOffer('identity.role', null).preselected).toBe('keep');
    expect(lifetimeOffer('grant.rows', null)).toEqual({ options: ['until-date', 'until-task'], preselected: 'until-date', filed: null });
  });
});

describe('parsing a lifetime', () => {
  const rows = { targetType: 'grant.rows', related: { taskId: TASK, phaseId: null }, expiresAt: at(14) };
  const role = { targetType: 'identity.role', related: none, expiresAt: null, roleBefore: 'viewer', roleAfter: 'user' };

  it('none named is the natural choice; an expiring target carries its expiry as the date', () => {
    expect(parseChangeLifetime(undefined, rows, 'requester', NOW)).toEqual({ choice: 'until-date', revertAt: at(14) });
    expect(parseChangeLifetime(null, role, 'requester', NOW)).toEqual({ choice: 'keep' });
  });

  it('until-task names the related task, or the phase of a phase-only request, and needs one', () => {
    expect(parseChangeLifetime({ choice: 'until-task' }, rows, 'requester', NOW)).toEqual({ choice: 'until-task', taskId: TASK, revertAt: at(14) });
    expect(parseChangeLifetime({ choice: 'until-task' }, { ...rows, related: { taskId: null, phaseId: PHASE } }, 'requester', NOW))
      .toEqual({ choice: 'until-task', phaseId: PHASE, revertAt: at(14) });
    expect(codeOf(() => parseChangeLifetime({ choice: 'until-task' }, { ...rows, related: none }, 'requester', NOW))).toBe('INVALID_LIFETIME');
    expect(codeOf(() => parseChangeLifetime({ choice: 'until-task', taskId: PHASE }, rows, 'requester', NOW))).toBe('INVALID_LIFETIME');
  });

  it('refuses keep on a row that expires, a date of its own on one, a choice a target does not admit, and unknown fields', () => {
    expect(codeOf(() => parseChangeLifetime({ choice: 'keep' }, rows, 'requester', NOW))).toBe('INVALID_LIFETIME');
    expect(codeOf(() => parseChangeLifetime({ choice: 'until-date', revertAt: at(2) }, rows, 'requester', NOW))).toBe('INVALID_LIFETIME');
    expect(codeOf(() => parseChangeLifetime({ choice: 'until-date', revertAt: at(2) },
      { targetType: 'project.owner', related: none, expiresAt: null }, 'requester', NOW))).toBe('INVALID_LIFETIME');
    expect(codeOf(() => parseChangeLifetime({ choice: 'keep', label: 'x' }, role, 'requester', NOW))).toBe('INVALID_LIFETIME');
    expect(codeOf(() => parseChangeLifetime('keep', role, 'requester', NOW))).toBe('INVALID_LIFETIME');
  });

  it('identity.role: until-date needs a future date at most 90 days out, and a dated role is a higher one only', () => {
    expect(parseChangeLifetime({ choice: 'until-date', revertAt: at(5) }, role, 'requester', NOW)).toEqual({ choice: 'until-date', revertAt: at(5) });
    expect(codeOf(() => parseChangeLifetime({ choice: 'until-date' }, role, 'requester', NOW))).toBe('INVALID_LIFETIME');
    expect(codeOf(() => parseChangeLifetime({ choice: 'until-date', revertAt: at(-1) }, role, 'requester', NOW))).toBe('INVALID_LIFETIME');
    expect(codeOf(() => parseChangeLifetime({ choice: 'until-date', revertAt: at(91) }, role, 'requester', NOW))).toBe('INVALID_LIFETIME');
    expect(codeOf(() => parseChangeLifetime({ choice: 'until-date', revertAt: at(5) }, { ...role, roleBefore: 'editor', roleAfter: 'viewer' },
      'requester', NOW))).toBe('INVALID_LIFETIME');
    expect(parseChangeLifetime({ choice: 'keep' }, { ...role, roleBefore: 'editor', roleAfter: 'viewer' }, 'requester', NOW)).toEqual({ choice: 'keep' });
    expect([roleWidens('viewer', 'user'), roleWidens('user', 'editor'), roleWidens('editor', 'viewer')]).toEqual([true, false, false]);
  });
});

describe("the decider's choice narrows, never widens (section 5.4, Q11 (a))", () => {
  const code = (filed: any, chosen: any) => codeOf(() => decidedLifetime(filed, chosen));

  it('no choice keeps the filed one; keep may become anything', () => {
    expect(decidedLifetime({ choice: 'until-date', revertAt: at(5) }, null)).toEqual({ choice: 'until-date', revertAt: at(5) });
    expect(decidedLifetime({ choice: 'keep' }, { choice: 'until-task', taskId: TASK })).toEqual({ choice: 'until-task', taskId: TASK });
  });

  it('an earlier date and a task bound narrow; keep, a later date or dropping the task bound widen', () => {
    expect(decidedLifetime({ choice: 'until-date', revertAt: at(5) }, { choice: 'until-date', revertAt: at(3) })).toEqual({ choice: 'until-date', revertAt: at(3) });
    expect(decidedLifetime({ choice: 'until-date', revertAt: at(5) }, { choice: 'until-task', taskId: TASK, revertAt: at(5) }).choice).toBe('until-task');
    expect(code({ choice: 'until-date', revertAt: at(5) }, { choice: 'keep' })).toBe('INVALID_LIFETIME');
    expect(code({ choice: 'until-date', revertAt: at(5) }, { choice: 'until-date', revertAt: at(6) })).toBe('INVALID_LIFETIME');
    expect(code({ choice: 'until-date', revertAt: at(5) }, { choice: 'until-task', taskId: TASK })).toBe('INVALID_LIFETIME');
    expect(code({ choice: 'until-task', taskId: TASK }, { choice: 'until-date', revertAt: at(1) })).toBe('INVALID_LIFETIME');
  });

  it('reads a stored lifetime, and nothing else', () => {
    expect(storedLifetime('{"choice":"keep"}')).toEqual({ choice: 'keep' });
    expect([storedLifetime(null), storedLifetime({ choice: 'forever' }), storedLifetime('[]')]).toEqual([null, null, null]);
  });
});
