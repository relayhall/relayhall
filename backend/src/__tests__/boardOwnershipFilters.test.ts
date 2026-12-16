/**
 * Board Assignee filters (CB-4).
 *
 * CB-2 added owner/mine/unassigned to GET /tasks, but the board UI renders
 * from GET /tasks/board — so the predicates had to reach queryBoardColumns
 * too. Filtering server-side (rather than in the client) is what keeps each
 * column's total honest, since the client only ever holds one page per column.
 */
import { buildBoardOwnershipFilters, parseBoardSortParams } from '../utils/boardFilters';
import { myWorkTaskIdsSql, mySubtreeCte, myWorkTaskCondition } from '../services/NotificationHistoryService';

describe('buildBoardOwnershipFilters', () => {
  const principalId = '11111111-1111-4111-8111-111111111111';

  it('returns nothing when no Assignee filter is requested', () => {
    expect(buildBoardOwnershipFilters({}, null)).toEqual({});
  });

  it('maps mine=true to the caller principal id, as the My-work subtree filter (E826), never the exact-Assignee one', () => {
    expect(buildBoardOwnershipFilters({ mine: 'true' }, principalId))
      .toEqual({ minePrincipalId: principalId });
  });

  it('signals empty when mine=true but no principal resolved', () => {
    // The caller owns nothing yet; an empty board beats an error while the
    // substrate is still rolling out.
    expect(buildBoardOwnershipFilters({ mine: 'true' }, null)).toEqual({ __empty: true });
  });

  it('maps owner=<handle>', () => {
    expect(buildBoardOwnershipFilters({ owner: 'dashboard_user' }, principalId))
      .toEqual({ ownerHandle: 'dashboard_user' });
  });

  it('maps unassigned=true', () => {
    expect(buildBoardOwnershipFilters({ unassigned: 'true' }, principalId))
      .toEqual({ unassigned: true });
  });

  it('ignores non-"true" values rather than guessing intent', () => {
    expect(buildBoardOwnershipFilters({ mine: 'false', unassigned: '1' }, principalId)).toEqual({});
  });

  it('ignores an empty owner handle', () => {
    expect(buildBoardOwnershipFilters({ owner: '' }, principalId)).toEqual({});
  });
});

describe('buildBoardOwnershipFilters hostile input', () => {
  const principalId = '11111111-1111-4111-8111-111111111111';

  // Every one of these params NARROWS the board. Express's qs parser produces
  // arrays for ?p[]=x and ?p=x&p=y, and objects for ?p[k]=v. Ignoring those
  // shapes drops the filter and returns the WHOLE board — a filter failing
  // open. Each case must match nothing instead.
  it.each([
    ['owner array', { owner: ['system', 'other'] }],
    ['owner single-element array', { owner: ['system'] }],
    ['owner object', { owner: { foo: 'bar' } }],
    ['mine array', { mine: ['true', 'true'] }],
    ['mine object', { mine: { a: 'true' } }],
    ['unassigned array', { unassigned: ['true', 'true'] }],
    ['unassigned object', { unassigned: { a: 'true' } }],
  ])('fails CLOSED on %s', (_label, query) => {
    expect(buildBoardOwnershipFilters(query as Record<string, unknown>, principalId))
      .toEqual({ __empty: true });
  });

  it('still accepts plain scalars', () => {
    expect(buildBoardOwnershipFilters({ owner: 42 }, principalId)).toEqual({ ownerHandle: '42' });
    expect(buildBoardOwnershipFilters({ mine: true }, principalId))
      .toEqual({ minePrincipalId: principalId });
  });
});

describe('"Mine" (E826): the viewer\'s whole subtree under the one My-work rule', () => {
  it('walks DOWN from the viewer through every child principal, recursively, and never up to a parent', () => {
    const cte = mySubtreeCte('$7');
    expect(cte).toMatch(/^WITH RECURSIVE my_subtree\(id\) AS \(/);
    expect(cte).toContain('SELECT id FROM principals WHERE id = $7::uuid');
    // The recursive arm: a principal joins when its PARENT is already in the subtree.
    expect(cte).toContain('SELECT c.id FROM principals c JOIN my_subtree s ON c.parent_principal_id = s.id');
    expect(cte).not.toMatch(/ON s\.parent_principal_id = c\.id/);
  });

  it('is one statement: the subtree, then the Task ids the shared My-work rule selects, bound to the same parameter', () => {
    const sql = myWorkTaskIdsSql('$3');
    expect(sql.startsWith(mySubtreeCte('$3'))).toBe(true);
    expect(sql).toContain(`SELECT tk.id FROM tasks tk WHERE ${myWorkTaskCondition('$3')}`);
    expect(sql).not.toMatch(/\$(?!3\b)\d+/);
  });
});

describe('parseBoardSortParams', () => {
  it('accepts supported sort fields and directions', () => {
    expect(parseBoardSortParams({ sortBy: 'recent_activity', sortDir: 'asc' }))
      .toEqual({ sortBy: 'recent_activity', sortDir: 'asc' });
    expect(parseBoardSortParams({ sortBy: 'priority', sortDir: 'desc' }))
      .toEqual({ sortBy: 'priority', sortDir: 'desc' });
    expect(parseBoardSortParams({ sortBy: 'project', sortDir: 'asc' }))
      .toEqual({ sortBy: 'project', sortDir: 'asc' });
    expect(parseBoardSortParams({ sortBy: 'time_added', sortDir: 'desc' }))
      .toEqual({ sortBy: 'time_added', sortDir: 'desc' });
  });

  it('drops unsupported or non-scalar sort parameters safely', () => {
    expect(parseBoardSortParams({ sortBy: 'owner; DROP TABLE tasks', sortDir: 'sideways' })).toEqual({});
    expect(parseBoardSortParams({ sortBy: ['priority'], sortDir: { dir: 'asc' } })).toEqual({});
  });
});
