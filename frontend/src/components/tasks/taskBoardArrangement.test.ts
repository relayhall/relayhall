import { describe, expect, test } from 'vitest';
import {
  TASK_GROUP_BYS,
  groupColumnTasks,
  groupTasksByPerson,
  groupTasksByPhase,
  groupTasksByProjectPhase,
  sortTasks,
} from './taskBoardArrangement';
import type { PhaseFilterOption, PhaseFilterProject } from './phaseFilterScope';
import type { Principal, Task } from '../../types/task';

const makeTask = (overrides: Partial<Task> & { id: string }): Task => ({
  title: `Task ${overrides.id}`,
  description: '',
  status: 'todo',
  priority: 'normal',
  created: '2026-12-10T10:00:00.000Z',
  updated: '2026-12-10T10:00:00.000Z',
  tags: [],
  subtasks: [],
  links: [],
  autoStart: false,
  blockedBy: [],
  ...overrides,
});

describe('sortTasks', () => {
  const tasks: Task[] = [
    makeTask({ id: 't1', priority: 'low', project: 'Zeta', created: '2026-12-11T10:00:00.000Z', updated: '2026-12-12T08:00:00.000Z' }),
    makeTask({ id: 't2', priority: 'urgent', project: 'Alpha', created: '2026-12-10T10:00:00.000Z', updated: '2026-12-13T12:00:00.000Z' }),
    makeTask({ id: 't3', priority: 'high', project: undefined, created: '2026-12-12T10:00:00.000Z', updated: '2026-12-11T09:00:00.000Z' }),
  ];

  test('sorts by time_added desc and asc', () => {
    expect(sortTasks(tasks, 'time_added', 'desc').map(t => t.id)).toEqual(['t3', 't1', 't2']);
    expect(sortTasks(tasks, 'time_added', 'asc').map(t => t.id)).toEqual(['t2', 't1', 't3']);
  });

  test('sorts by recent_activity desc and asc', () => {
    expect(sortTasks(tasks, 'recent_activity', 'desc').map(t => t.id)).toEqual(['t2', 't1', 't3']);
    expect(sortTasks(tasks, 'recent_activity', 'asc').map(t => t.id)).toEqual(['t3', 't1', 't2']);
  });

  test('sorts by priority desc (urgent -> low) and asc (low -> urgent)', () => {
    expect(sortTasks(tasks, 'priority', 'desc').map(t => t.id)).toEqual(['t2', 't3', 't1']);
    expect(sortTasks(tasks, 'priority', 'asc').map(t => t.id)).toEqual(['t1', 't3', 't2']);
  });

  test('sorts by project asc and desc with unprojected tasks last', () => {
    expect(sortTasks(tasks, 'project', 'asc').map(t => t.id)).toEqual(['t2', 't1', 't3']);
    expect(sortTasks(tasks, 'project', 'desc').map(t => t.id)).toEqual(['t1', 't2', 't3']);
  });
});

describe('groupTasksByPerson', () => {
  const alice: Principal = { id: 'p-alice', kind: 'human', handle: 'alice', displayName: 'Alice Human', status: 'active', parentPrincipalId: null };
  const conn: Principal = { id: 'p-conn', kind: 'service', handle: 'alice-laptop', displayName: 'Laptop', status: 'active', parentPrincipalId: 'p-alice' };
  const agent: Principal = { id: 'p-agent', kind: 'agent', handle: 'agent:codex:t1', displayName: 'Codex Session', status: 'active', parentPrincipalId: 'p-conn' };
  const bob: Principal = { id: 'p-bob', kind: 'human', handle: 'bob', displayName: 'Bob Builder', status: 'active', parentPrincipalId: null };
  const directory = new Map<string, Principal>([alice, conn, agent, bob].map(p => [p.id, p]));

  test('rolls connector and agent tasks up under their human account and puts Unassigned last', () => {
    const grouped = groupTasksByPerson([
      makeTask({ id: 'u1', ownerPrincipalId: null }),
      makeTask({ id: 'b1', ownerPrincipalId: 'p-bob' }),
      makeTask({ id: 'a1', ownerPrincipalId: 'p-agent' }),
      makeTask({ id: 'a2', ownerPrincipalId: 'p-conn' }),
      makeTask({ id: 'a3', assigneePrincipalId: 'p-alice' }),
    ], directory);

    expect(grouped.map(g => ({ label: g.label, ids: g.tasks.map(t => t.id) }))).toEqual([
      { label: 'Alice Human', ids: ['a1', 'a2', 'a3'] },
      { label: 'Bob Builder', ids: ['b1'] },
      { label: 'Unassigned', ids: ['u1'] },
    ]);
  });
});

describe('groupTasksByPhase and groupTasksByProjectPhase', () => {
  const projects: PhaseFilterProject[] = [
    { id: 'proj-a', name: 'Alpha' },
    { id: 'proj-b', name: 'Beta' },
  ];
  const phases: PhaseFilterOption[] = [
    { id: 'ph-2', name: 'Polish', position: 2, projectId: 'proj-a' },
    { id: 'ph-1', name: 'Foundation', position: 1, projectId: 'proj-a' },
    { id: 'ph-b1', name: 'Ship', position: 1, projectId: 'proj-b' },
  ];
  const phasesById = new Map(phases.map(p => [p.id, p]));
  const projectsById = new Map(projects.map(p => [p.id, p]));

  test('TASK_GROUP_BYS lists all four unified grouping modes', () => {
    expect(TASK_GROUP_BYS).toEqual(['none', 'person', 'phase', 'project-phase']);
  });

  test('groupTasksByPhase sorts by phase position then name, with unknown fallback and No phase last', () => {
    const grouped = groupTasksByPhase([
      makeTask({ id: 't-none', phaseId: null }),
      makeTask({ id: 't-2', phaseId: 'ph-2' }),
      makeTask({ id: 't-1', phaseId: 'ph-1' }),
      makeTask({ id: 't-b1', phaseId: 'ph-b1' }),
      makeTask({ id: 't-unk', phaseId: 'deadbeef-0000-4000-8000-000000000000' }),
    ], phasesById);

    expect(grouped.map(g => ({ label: g.label, ids: g.tasks.map(t => t.id) }))).toEqual([
      { label: '#1 Foundation', ids: ['t-1'] },
      { label: '#1 Ship', ids: ['t-b1'] },
      { label: '#2 Polish', ids: ['t-2'] },
      { label: 'Phase deadbeef', ids: ['t-unk'] },
      { label: 'No phase', ids: ['t-none'] },
    ]);
  });

  test('groupTasksByProjectPhase groups by Project alphabetically (No project last) with nested Phases', () => {
    const grouped = groupTasksByProjectPhase([
      makeTask({ id: 't-orphan' }),
      makeTask({ id: 't-a2', project: 'Alpha', phaseId: 'ph-2' }),
      makeTask({ id: 't-a1', project: 'Alpha', phaseId: 'ph-1' }),
      makeTask({ id: 't-a0', project: 'Alpha', phaseId: null }),
      makeTask({ id: 't-b1', phaseId: 'ph-b1' }),
    ], phasesById, projectsById);

    expect(grouped.map(g => ({
      label: g.label,
      count: g.tasks.length,
      subgroups: g.subgroups?.map(s => ({ label: s.label, ids: s.tasks.map(t => t.id) })),
    }))).toEqual([
      {
        label: 'Alpha',
        count: 3,
        subgroups: [
          { label: '#1 Foundation', ids: ['t-a1'] },
          { label: '#2 Polish', ids: ['t-a2'] },
          { label: 'No phase', ids: ['t-a0'] },
        ],
      },
      {
        label: 'Beta',
        count: 1,
        subgroups: [
          { label: '#1 Ship', ids: ['t-b1'] },
        ],
      },
      {
        label: 'No project',
        count: 1,
        subgroups: [
          { label: 'No phase', ids: ['t-orphan'] },
        ],
      },
    ]);

    expect(groupColumnTasks('none', [makeTask({ id: 'x' })])).toBeNull();
    expect(groupColumnTasks('phase', [makeTask({ id: 'x', phaseId: 'ph-1' })], { phasesById })?.[0].label).toBe('#1 Foundation');
  });
});
