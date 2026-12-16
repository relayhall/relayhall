// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { useState } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, test } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { FilterBar, type TaskFilters } from './FilterBar';
import { TaskColumn } from './TaskColumn';
import { sortTasks } from './taskBoardArrangement';
import { identityRowTexts, identityValues } from '../principals/identityPickerTestUtils';
import type { Principal, Task } from '../../types/task';

afterEach(cleanup);

const ALICE: Principal = { id: 'u-alice', kind: 'human', handle: 'alice', displayName: 'Alice Human', status: 'active', parentPrincipalId: null };
const BOB: Principal = { id: 'u-bob', kind: 'human', handle: 'bob', displayName: 'Bob Builder', status: 'active', parentPrincipalId: null };
const CONN: Principal = { id: 'c-1', kind: 'service', handle: 'alice-laptop', displayName: 'Laptop Connector', status: 'active', parentPrincipalId: 'u-alice' };
const ACTIVE_AGENT: Principal = { id: 'a-1', kind: 'agent', handle: 'agent:codex:task-42', displayName: 'Codex Session #42', status: 'active', parentPrincipalId: 'c-1' };
const DISABLED_AGENT: Principal = { id: 'a-old', kind: 'agent', handle: 'agent:codex:old', displayName: 'Old Disabled Session', status: 'disabled', parentPrincipalId: 'c-1' };

const PRINCIPALS: Principal[] = [ACTIVE_AGENT, CONN, BOB, ALICE, DISABLED_AGENT];

const BASE_FILTERS: TaskFilters = {
  searchQuery: '',
  priorities: [],
  tags: [],
  projects: [],
  phases: [],
  statuses: [],
};

function Harness({ initial = BASE_FILTERS }: { initial?: TaskFilters }) {
  const [filters, setFilters] = useState<TaskFilters>(initial);
  return (
    <>
      <FilterBar
        tasks={[]}
        filters={filters}
        onFiltersChange={setFilters}
        availablePrincipals={PRINCIPALS}
        availableOwners={PRINCIPALS.map(p => p.handle)}
        canFilterMine
      />
      <output data-testid="filters-state">{JSON.stringify(filters)}</output>
    </>
  );
}

describe('FilterBar sort, grouping, and hierarchical worker picker (88ed0d78)', () => {
  test('sort dropdown offers Time added, Recent activity, Priority, Project and direction arrow toggles asc/desc', async () => {
    const user = userEvent.setup();
    render(<Harness />);

    const sortSelect = screen.getByLabelText('Sort tasks by') as HTMLSelectElement;
    expect(Array.from(sortSelect.options).map(o => o.text)).toEqual([
      'Time added',
      'Recent activity',
      'Priority',
      'Project',
    ]);
    expect(sortSelect.value).toBe('time_added');

    await user.selectOptions(sortSelect, 'priority');
    let state: TaskFilters = JSON.parse(screen.getByTestId('filters-state').textContent!);
    expect(state.sortBy).toBe('priority');
    expect(state.sortDir).toBe('desc');

    const dirBtn = screen.getByRole('button', { name: /Sort descending \(Priority\)\. Switch to ascending/i });
    await user.click(dirBtn);
    state = JSON.parse(screen.getByTestId('filters-state').textContent!);
    expect(state.sortDir).toBe('asc');
    expect(screen.getByRole('button', { name: /Sort ascending \(Priority\)\. Switch to descending/i })).toBeInTheDocument();

    // Selecting Project flips initial direction to asc if direction was omitted; flipping back works cleanly
    await user.selectOptions(sortSelect, 'recent_activity');
    state = JSON.parse(screen.getByTestId('filters-state').textContent!);
    expect(state.sortBy).toBe('recent_activity');
  });

  test('Group dropdown switches between none, person, phase, and project-phase and TaskColumn renders headers without virtualizing', async () => {
    const user = userEvent.setup();
    render(<Harness />);

    const groupSelect = screen.getByLabelText('Group tasks by') as HTMLSelectElement;
    expect(Array.from(groupSelect.options).map(o => o.text)).toEqual([
      'No grouping',
      'Group by person',
      'Group by phase',
      'Group by project & phase',
    ]);
    expect(groupSelect.value).toBe('none');

    await user.selectOptions(groupSelect, 'person');
    let state: TaskFilters = JSON.parse(screen.getByTestId('filters-state').textContent!);
    expect(state.groupBy).toBe('person');

    await user.selectOptions(groupSelect, 'phase');
    state = JSON.parse(screen.getByTestId('filters-state').textContent!);
    expect(state.groupBy).toBe('phase');

    await user.selectOptions(groupSelect, 'project-phase');
    state = JSON.parse(screen.getByTestId('filters-state').textContent!);
    expect(state.groupBy).toBe('project-phase');

    const tasks: Task[] = [
      { id: 't-unassigned', title: 'Backlog item', description: '', status: 'todo', priority: 'normal', created: '2026-12-10T10:00:00.000Z', updated: '2026-12-10T10:00:00.000Z', tags: [], subtasks: [], links: [], autoStart: false, blockedBy: [] },
      { id: 't-agent', title: 'Agent work', description: '', status: 'todo', priority: 'urgent', project: 'RelayHall', phaseId: 'ph-2', ownerPrincipalId: ACTIVE_AGENT.id, created: '2026-12-11T10:00:00.000Z', updated: '2026-12-11T10:00:00.000Z', tags: [], subtasks: [], links: [], autoStart: false, blockedBy: [] },
      { id: 't-bob', title: 'Bob work', description: '', status: 'todo', priority: 'high', project: 'RelayHall', phaseId: 'ph-1', ownerPrincipalId: BOB.id, created: '2026-12-12T10:00:00.000Z', updated: '2026-12-12T10:00:00.000Z', tags: [], subtasks: [], links: [], autoStart: false, blockedBy: [] },
    ];
    const principalsMap = new Map(PRINCIPALS.map(p => [p.id, p]));
    const phases = [
      { id: 'ph-1', name: 'Core', position: 1, projectId: 'proj-1' },
      { id: 'ph-2', name: 'Polish', position: 2, projectId: 'proj-1' },
    ];
    const phaseProjects = [{ id: 'proj-1', name: 'RelayHall' }];

    const { rerender } = render(
      <MemoryRouter>
        <TaskColumn
          status="todo"
          title="To Do"
          tasks={sortTasks(tasks, 'priority', 'desc')}
          groupBy="person"
          principalsById={principalsMap}
          phases={phases}
          phaseProjects={phaseProjects}
          onDragStart={() => {}}
          onDragEnd={() => {}}
          onDrop={() => {}}
          onUpdateTask={() => {}}
          onSubtaskTransition={async () => {}}
          onDeleteTask={() => {}}
        />
      </MemoryRouter>
    );

    expect(Array.from(document.querySelectorAll('.task-column-person-group-header')).map(
      el => el.querySelector('.task-column-person-group-name')?.textContent,
    )).toEqual(['Alice Human', 'Bob Builder', 'Unassigned']);

    rerender(
      <MemoryRouter>
        <TaskColumn
          status="todo"
          title="To Do"
          tasks={sortTasks(tasks, 'priority', 'desc')}
          groupBy="phase"
          principalsById={principalsMap}
          phases={phases}
          phaseProjects={phaseProjects}
          onDragStart={() => {}}
          onDragEnd={() => {}}
          onDrop={() => {}}
          onUpdateTask={() => {}}
          onSubtaskTransition={async () => {}}
          onDeleteTask={() => {}}
        />
      </MemoryRouter>
    );

    expect(Array.from(document.querySelectorAll('.task-column-person-group-header')).map(
      el => el.querySelector('.task-column-person-group-name')?.textContent,
    )).toEqual(['#1 Core', '#2 Polish', 'No phase']);

    // Over 60 tasks under project-phase disables virtualization and renders all cards nested under Project -> Phase
    const manyTasks: Task[] = Array.from({ length: 65 }, (_, i) => ({
      id: `t-${i}`,
      title: `Task ${i}`,
      description: '',
      status: 'todo',
      priority: 'normal',
      project: i < 64 ? 'RelayHall' : undefined,
      phaseId: i < 32 ? 'ph-1' : i < 64 ? 'ph-2' : null,
      created: '2026-12-10T10:00:00.000Z',
      updated: '2026-12-10T10:00:00.000Z',
      tags: [],
      subtasks: [],
      links: [],
      autoStart: false,
      blockedBy: [],
    }));
    rerender(
      <MemoryRouter>
        <TaskColumn
          status="todo"
          title="To Do"
          tasks={manyTasks}
          groupBy="project-phase"
          principalsById={principalsMap}
          phases={phases}
          phaseProjects={phaseProjects}
          onDragStart={() => {}}
          onDragEnd={() => {}}
          onDrop={() => {}}
          onUpdateTask={() => {}}
          onSubtaskTransition={async () => {}}
          onDeleteTask={() => {}}
        />
      </MemoryRouter>
    );

    expect(document.querySelectorAll('.task-card-wrapper')).toHaveLength(65);
    expect(Array.from(document.querySelectorAll('.task-column-person-group-header')).map(el => [
      el.querySelector('.task-column-person-group-name')?.textContent,
      el.querySelector('.task-column-person-group-count')?.textContent,
    ])).toEqual([
      ['RelayHall', '64'],
      ['No project', '1'],
    ]);
    expect(Array.from(document.querySelectorAll('.task-column-phase-subgroup-header')).map(el => [
      el.querySelector('.task-column-phase-subgroup-name')?.textContent,
      el.querySelector('.task-column-phase-subgroup-count')?.textContent,
    ])).toEqual([
      ['#1 Core', '32'],
      ['#2 Polish', '32'],
      ['No phase', '1'],
    ]);
  });

  test('worker tree picker nests Human -> Connector -> Active Agent, supports search, and resets to Any worker', async () => {
    const user = userEvent.setup();
    render(<Harness />);

    const trigger = screen.getByRole('button', { name: /Filter by worker/i });
    expect(trigger).toHaveTextContent('Any worker');

    // Verify hierarchy order: Any worker, Unassigned, Alice Human -> Laptop Connector -> Codex Session #42, Bob Builder
    expect(identityValues(trigger)).toEqual(['', '__unassigned__', 'alice', 'alice-laptop', 'agent:codex:task-42', 'bob']);
    expect(identityRowTexts(trigger).join(' | ')).not.toContain('Old Disabled Session');

    await user.click(trigger);
    const search = screen.getByPlaceholderText('Search people, connectors and agents...');
    await user.type(search, 'Codex');
    expect(screen.getByRole('treeitem', { name: /Codex Session #42/i })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('treeitem', { name: /Codex Session #42/i }));
    let state: TaskFilters = JSON.parse(screen.getByTestId('filters-state').textContent!);
    expect(state.owner).toBe('agent:codex:task-42');
    expect(trigger).toHaveTextContent('Codex Session #42');

    await user.click(trigger);
    fireEvent.click(screen.getByRole('treeitem', { name: 'Any worker' }));
    state = JSON.parse(screen.getByTestId('filters-state').textContent!);
    expect(state.owner).toBeNull();
    expect(state.unassigned).toBe(false);
    expect(trigger).toHaveTextContent('Any worker');
  });
});
