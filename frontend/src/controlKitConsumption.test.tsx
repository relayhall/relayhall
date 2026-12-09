// @vitest-environment jsdom
/**
 * Transitive control-kit consumption (task `482e21fa`, design `77950a97` §7).
 *
 * ROUND 2, rewritten against review `af33fd17` finding B2. The first version
 * claimed to prove "rendered consumption" and then asserted on source text:
 *
 *     const source = read(file);
 *     expect(/<(Button|IconButton|Select)[\s>]/.test(source)).toBe(true);
 *
 * The reviewer falsified it directly — they stripped the visible label off an
 * already-converted control, leaving an `aria-hidden` icon and therefore no
 * accessible name, and the suite still passed 29/29. A test that cannot tell a
 * good conversion from a broken one is the same import-smoke weakness this task
 * exists to remove, with more ceremony.
 *
 * So every converted surface below is RENDERED, and each rendered host control
 * is asserted to (a) wear a kit class and (b) have a non-empty accessible name.
 * The name assertion is the one that bites: it is what the reviewer's hostile
 * edit broke and the old suite missed.
 *
 * The source-text census survives as a SEPARATE structural ratchet — useful for
 * catching a newly hand-rolled control, never presented as rendered proof.
 */
import { render, cleanup, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

import { Button } from './components/Button';
import { IconButton } from './components/ui/IconButton';
import { Select } from './components/ui/Select';
import { SearchableSelect } from './components/ui/SearchableSelect';
import { ConfirmationModal } from './components/ConfirmationModal';
import { SubtaskStatusSelect } from './components/tasks/SubtaskStatusSelect';
import { SubtaskList } from './components/tasks/SubtaskList';
import { TaskResourcesSection } from './components/tasks/TaskResourcesSection';
import { FilterBar } from './components/tasks/FilterBar';
import ExecutionProfileEditor from './components/tasks/ExecutionProfileEditor';
import { TaskForm, type TaskFormValue } from './components/tasks/TaskForm';
import { ContextPreview } from './components/projects/ContextPreview';
import { MemoryRouter } from 'react-router-dom';
import { BlueprintMap } from './components/blueprints/BlueprintMap';
import { BlueprintGateInspector } from './components/blueprints/BlueprintGateInspector';
import { BlueprintReportsEditor } from './components/blueprints/BlueprintReportsEditor';
import { FieldMarkAdornment } from './components/blueprints/FieldMarkAdornment';
import { BlueprintTile } from './components/blueprints/BlueprintTile';
import { BlueprintUse } from './components/blueprints/BlueprintUse';

const SRC = dirname(fileURLToPath(import.meta.url));
const read = (rel: string) => readFileSync(resolve(SRC, rel), 'utf8');

vi.mock('./utils/auth', () => ({
  authenticatedFetch: vi.fn(async () => ({
    ok: true, status: 200, json: async () => ({ resources: [], connectors: [], context: null }),
  })),
  auth: { getToken: () => 't', clearToken: () => {} },
}));

beforeEach(() => { vi.clearAllMocks(); });
afterEach(cleanup);

const KIT_CLASSES = ['btn', 'icon-btn', 'form-select', 'form-searchable-select-trigger'];

/**
 * The surfaces this suite promises to RENDER. Review 6005fc4a B2 showed that
 * deleting a probe entirely went unnoticed, so the promise is pinned: each
 * surface registers itself as it runs and the final check compares the set.
 */
const RENDERED_SURFACES = [
  'ConfirmationModal',
  'ConfirmationModal(danger)',
  'SubtaskStatusSelect',
  'SubtaskList',
  'TaskResourcesSection',
  'ExecutionProfileEditor',
  'TaskForm(task)',
  'TaskForm(blueprint)',
  'BlueprintMap',
  'BlueprintGateInspector',
  'BlueprintReportsEditor',
  'FieldMarkAdornment',
  'BlueprintTile',
  'BlueprintUse',
  'ContextPreview',
  'FilterBar',
] as const;

const rendered = new Set<string>();

/**
 * Does the standards computation find a non-empty accessible name?
 *
 * The oracle is Testing Library's own `toHaveAccessibleName` matcher, not
 * anything written here. Round 2 hand-rolled the computation and review
 * 6005fc4a B2 proved the approximation wrong: it stripped only
 * `[aria-hidden="true"]`, so a label inside `<span hidden>` still counted as a
 * name while the standards matcher found the control nameless. Never
 * approximate an oracle you can borrow.
 */
function hasAccessibleName(el: Element): boolean {
  try {
    expect(el).toHaveAccessibleName();
    return true;
  } catch {
    return false;
  }
}

/**
 * Every rendered control in `root` is a kit control with an accessible name.
 * `allowRaw` lists selectors for controls the exception register covers.
 */
function expectKitControls(root: ParentNode, label: string, allowRaw: string[] = []) {
  rendered.add(label);
  const controls = Array.from(root.querySelectorAll('button, select'));
  expect(controls.length, `${label} rendered no controls at all — the probe is not exercising it`).toBeGreaterThan(0);

  for (const el of controls) {
    if (allowRaw.some(sel => el.matches(sel))) continue;
    const wearing = KIT_CLASSES.some(c => el.classList.contains(c));
    expect(wearing, `${label}: <${el.tagName.toLowerCase()} class="${el.className}"> is not a kit control`).toBe(true);
    expect(
      hasAccessibleName(el),
      `${label}: kit control <${el.tagName.toLowerCase()} class="${el.className}"> has NO accessible name`
    ).toBe(true);
  }
}

describe('the kit itself renders what the surfaces are asserted against', () => {
  test('Button renders .btn with variant and compact size', () => {
    const { container } = render(<Button variant="primary" size="compact">Go</Button>);
    expect(container.querySelector('button')).toHaveClass('btn', 'btn-primary', 'btn-compact');
  });

  test('Button carries disclosure state as aria-expanded, never aria-pressed', () => {
    const { container } = render(<Button ariaExpanded ariaControls="panel-1">Reveal</Button>);
    const button = container.querySelector('button')!;
    expect(button).toHaveAttribute('aria-expanded', 'true');
    expect(button).toHaveAttribute('aria-controls', 'panel-1');
    expect(button).not.toHaveAttribute('aria-pressed');
  });

  test('Button forwards the click event so nested controls can stop propagation', () => {
    const onClick = vi.fn();
    const { container } = render(<Button onClick={onClick}>Nested</Button>);
    container.querySelector('button')!.click();
    expect(typeof onClick.mock.calls[0][0].stopPropagation).toBe('function');
  });

  test('IconButton renders .icon-btn, keeps its name, and carries aria-controls', () => {
    const { container } = render(
      <IconButton ariaLabel="Close" ariaControls="region-1" ariaExpanded={false} icon={<svg />} />
    );
    const button = container.querySelector('button')!;
    expect(button).toHaveClass('icon-btn');
    expect(button).toHaveAccessibleName('Close');
    expect(button).toHaveAttribute('aria-controls', 'region-1');
  });

  test('Select renders a native select wearing .form-select', () => {
    const { container } = render(<Select aria-label="Pick"><option value="a">A</option></Select>);
    expect(container.querySelector('select')).toHaveClass('form-select');
  });

  test('SearchableSelect renders a kit listbox trigger wearing .form-searchable-select-trigger with an accessible name', () => {
    const { container } = render(
      <div>
        <label htmlFor="kit-ss">Project owner</label>
        <SearchableSelect
          id="kit-ss"
          size="standard"
          value="a"
          options={[{ value: 'a', label: 'Ada' }]}
          onChange={() => {}}
        />
      </div>,
    );
    const trigger = container.querySelector('button')!;
    expect(trigger).toHaveClass('form-searchable-select-trigger', 'form-searchable-select-trigger--standard');
    expect(trigger).toHaveAttribute('aria-haspopup', 'listbox');
    expect(trigger).toHaveAccessibleName('Project owner Ada');
    expect(hasAccessibleName(trigger)).toBe(true);
  });
});

describe('the accessible-name check bites (the assertion review af33fd17 proved was missing)', () => {
  test('a kit control whose only content is aria-hidden has NO accessible name', () => {
    // Exactly the shape the reviewer used to falsify round 1: kit classes
    // present, label gone, icon hidden from the accessibility tree.
    const { container } = render(
      <button className="btn btn-secondary">
        <span className="btn-icon"><svg aria-hidden="true" /></span>
        <span className="btn-text" />
      </button>
    );
    expect(hasAccessibleName(container.querySelector('button')!)).toBe(false);
    expect(() => expectKitControls(container, 'hostile fixture')).toThrow(/NO accessible name/);
  });

  test('a kit control whose label is in a hidden subtree has NO accessible name', () => {
    // Review 6005fc4a B2's second falsification: `hidden`, not `aria-hidden`.
    // The round-2 helper counted this text and passed the control; the
    // standards computation does not.
    const { container } = render(
      <button className="btn btn-secondary">
        <span className="btn-icon"><svg aria-hidden="true" /></span>
        <span hidden className="btn-text">Cancel</span>
      </button>
    );
    expect(hasAccessibleName(container.querySelector('button')!)).toBe(false);
    expect(() => expectKitControls(container, 'hostile fixture')).toThrow(/NO accessible name/);
  });

  test('a raw control on a surface with no exception fails the same check', () => {
    const { container } = render(<div><button>Raw</button></div>);
    expect(() => expectKitControls(container, 'hostile fixture')).toThrow(/is not a kit control/);
  });
});

describe('converted surfaces render kit controls with accessible names', () => {
  test('ConfirmationModal', () => {
    render(
      <ConfirmationModal title="Archive this?" message="It leaves the board." onConfirm={() => {}} onCancel={() => {}} />
    );
    expectKitControls(document.querySelector('.confirmation-modal')!, 'ConfirmationModal');
    expect(document.querySelector('.modal-close')).toHaveAccessibleName('Close');
  });

  test('ConfirmationModal danger uses the kit danger variant', () => {
    render(
      <ConfirmationModal title="Delete" message="Permanent." danger onConfirm={() => {}} onCancel={() => {}} />
    );
    expect(document.querySelector('.btn-confirm')).toHaveClass('btn', 'btn-danger');
    expectKitControls(document.querySelector('.confirmation-modal')!, 'ConfirmationModal(danger)');
  });

  test('SubtaskStatusSelect', () => {
    const { container } = render(
      <SubtaskStatusSelect value="empty" onChange={() => {}} subtaskText="Write the brief" />
    );
    expectKitControls(container, 'SubtaskStatusSelect');
    expect(container.querySelector('select')).toHaveClass('form-select', 'subtask-status-select');
  });

  test('SubtaskList row actions', () => {
    const { container } = render(
      <SubtaskList
        subtasks={[
          { id: 's1', text: 'First', status: 'empty' } as never,
          { id: 's2', text: 'Second', status: 'empty' } as never,
        ]}
        onEditText={() => {}}
        onReorder={() => {}}
      />
    );
    expectKitControls(container, 'SubtaskList');
    // The row actions are named, not just icons.
    expect(screen.getAllByRole('button', { name: 'Edit subtask' }).length).toBeGreaterThan(0);
    expect(screen.getAllByRole('button', { name: 'Move up' }).length).toBeGreaterThan(0);
  });

  test('TaskResourcesSection related-task control', () => {
    const { container } = render(
      <TaskResourcesSection
        resources={{ links: [], files: [], relatedTasks: ['abcdef1234567890'] } as never}
        onRelatedTaskClick={() => {}}
      />
    );
    expectKitControls(container, 'TaskResourcesSection');
  });

  test('ExecutionProfileEditor selects', () => {
    const { container } = render(<ExecutionProfileEditor value={null} onChange={() => {}} />);
    expectKitControls(container, 'ExecutionProfileEditor');
  });

  test('TaskForm(task) and TaskForm(blueprint) use kit controls with accessible names', () => {
    const baseValue: TaskFormValue = {
      title: 'Probe',
      description: '',
      definitionOfDone: '',
      constraints: '',
      status: 'todo',
      priority: 'normal',
      projectName: '',
      phaseId: '',
      tags: '',
      dueAt: null,
      personalityId: '',
      model: '',
      thinking: '',
      executionProfile: null,
      executionWarrantId: null,
      verifierPrincipalId: null,
      verificationNone: false,
      shepherdHandle: '',
      verifierHandle: '',
      implementerServiceName: '',
      subtasks: [],
      links: [],
      blockedReason: '',
    };
    const taskView = render(
      <TaskForm
        value={baseValue}
        onChange={() => {}}
        mode="task"
        options={{ projects: [], phases: [], personalities: [], principals: [], connectors: [] }}
      />,
    );
    expectKitControls(taskView.container, 'TaskForm(task)');

    const bpView = render(
      <TaskForm
        value={baseValue}
        onChange={() => {}}
        mode="blueprint"
        options={{ projects: [], phases: [], personalities: [], principals: [], connectors: [] }}
      />,
    );
    expectKitControls(bpView.container, 'TaskForm(blueprint)');
  });

  test('BlueprintMap canvas and tile controls', () => {
    const { container } = render(
      <BlueprintMap
        document={{
          schemaVersion: 'rh.blueprint/1.0',
          blueprint: { key: 'kit-check', version: 1, name: 'Kit Check', tags: [], provenance: 'human-authored' },
          parameters: [],
          references: [],
          target: { mode: 'new-project', project: { name: 'Kit Project' } },
          phases: [{ key: 'p1', name: 'Phase 1' }],
          tasks: [{ key: 't1', title: 'Task 1', phase: 'p1', status: 'ideas', priority: 'normal', roles: {} }],
          humanGates: [],
          reports: [],
          dependencies: [],
        }}
        selectedKey={null}
        onSelectNode={() => {}}
        onAddTask={() => {}}
        onAddAfter={() => {}}
        onAddDependency={() => {}}
        onRemoveDependency={() => {}}
        onMoveNodeToPhase={() => {}}
        onAddPhase={() => {}}
        onRenamePhase={() => {}}
        onReorderPhase={() => {}}
        onDeletePhase={() => {}}
      />
    );
    expectKitControls(container, 'BlueprintMap');
  });

  test('BlueprintGateInspector and BlueprintReportsEditor use kit controls with accessible names', () => {
    const doc = {
      schemaVersion: 'rh.blueprint/1.0',
      blueprint: { key: 'kit-gates', version: 1, name: 'Kit Gates', tags: [], provenance: 'human-authored' },
      parameters: [],
      references: [],
      target: { mode: 'new-project' as const, project: { name: 'Kit Project' } },
      phases: [{ key: 'p1', name: 'Phase 1' }],
      tasks: [{ key: 't1', title: 'Task 1', phase: 'p1', status: 'ideas', priority: 'normal', roles: {} }],
      humanGates: [
        {
          key: 'g1',
          title: 'Gate 1',
          decisionPrompt: 'Approve?',
          decider: 'alice',
          arms: [{ key: 'approve', label: 'Approve', tasks: ['t1'] }],
        },
      ],
      reports: [{ key: 'r1', title: 'Summary', content: 'Body', tasks: ['t1', 'g1'] }],
      dependencies: [],
    };

    const gateView = render(
      <MemoryRouter>
        <BlueprintGateInspector
          document={doc}
          gateIndex={0}
          gate={doc.humanGates[0]}
          principals={[{ id: 'p-1', kind: 'human', handle: 'alice', displayName: 'Alice', status: 'active' }]}
          basePath="/blueprints/bp-1/versions/1/build"
          readOnly={false}
          cycleError={null}
          pickingArmKey={null}
          onChangeDocument={() => {}}
          onRenameGateKey={() => ({ ok: true })}
          onDeleteGate={() => {}}
          onToggleDependency={() => {}}
          onToggleMapPick={() => {}}
          onArmError={() => {}}
        />
      </MemoryRouter>,
    );
    expectKitControls(gateView.container, 'BlueprintGateInspector');

    const reportsView = render(
      <BlueprintReportsEditor document={doc} onChangeDocument={() => {}} />,
    );
    expectKitControls(reportsView.container, 'BlueprintReportsEditor');
  });

  test('FieldMarkAdornment mark selector uses kit controls', () => {
    const { container } = render(
      <FieldMarkAdornment
        document={{
          schemaVersion: 'rh.blueprint/1.0',
          blueprint: { key: 'kit-marks', version: 1, name: 'Kit Marks', tags: [], provenance: 'human-authored' },
          parameters: [],
          references: [],
          target: { mode: 'new-project', project: { name: 'Kit Project' } },
          phases: [],
          tasks: [{ key: 't1', title: 'Task 1', status: 'ideas', priority: 'normal', roles: {} }],
          humanGates: [],
          reports: [],
          dependencies: [],
        }}
        path={['tasks', 0, 'title']}
        fieldLabel="Title"
        onChangeDocument={() => {}}
      />,
    );
    expectKitControls(container, 'FieldMarkAdornment');
  });

  test('BlueprintTile uses kit controls and accessible title', () => {
    const { container } = render(
      <BlueprintTile
        blueprint={{
          id: 'bp-1',
          key: 'kit-tile',
          version: 1,
          name: 'Kit Tile',
          summary: 'Summary',
          tags: [],
          status: 'published',
          ownerDisplayName: 'Ada',
          parameters: [],
          references: [],
          target: { mode: 'new-project', project: { name: 'Kit' } },
          counts: { phases: 0, tasks: 1, humanGates: 0 },
          projection: 'use',
          document: {
            schemaVersion: 'rh.blueprint/1.0',
            blueprint: { key: 'kit-tile', version: 1, name: 'Kit Tile', tags: [] },
            target: { mode: 'new-project', project: { name: 'Kit' } },
            parameters: [],
            references: [],
            phases: [],
            tasks: [{ key: 't1', title: 'Task 1', status: 'ideas', priority: 'normal', roles: {} }],
            humanGates: [],
            reports: [],
            dependencies: [],
          },
        }}
        onSelect={() => {}}
      />,
    );
    expectKitControls(container, 'BlueprintTile');
  });

  test('BlueprintUse kit controls have accessible names', () => {
    const { container } = render(
      <MemoryRouter>
        <BlueprintUse
          blueprint={{
            id: 'bp-1',
            key: 'kit-use',
            version: 1,
            name: 'Kit Use',
            summary: 'Summary',
            tags: [],
            status: 'published',
            contentSha256: 'c',
            identitySha256: 'i',
            availableActions: ['instantiate'],
            parameters: [{ key: 'name', label: 'Name', promptText: 'Name', type: 'string', required: true }],
            references: [],
            target: { mode: 'new-project', project: { name: '{{name}}' } },
            counts: { phases: 0, tasks: 1, humanGates: 0 },
            projection: 'use',
            document: {
              schemaVersion: 'rh.blueprint/1.0',
              blueprint: { key: 'kit-use', version: 1, name: 'Kit Use', tags: [] },
              target: { mode: 'new-project', project: { name: '{{name}}' } },
              parameters: [],
              references: [],
              phases: [],
              tasks: [{ key: 't1', title: 'Task 1', status: 'ideas', priority: 'normal', roles: {} }],
              humanGates: [],
              reports: [],
              dependencies: [],
            },
          }}
          onClose={() => {}}
        />
      </MemoryRouter>,
    );
    expectKitControls(container, 'BlueprintUse');
  });

  test('ContextPreview action controls', () => {
    const { container } = render(<ContextPreview projectId="p1" />);
    expectKitControls(container, 'ContextPreview');
  });

  test('FilterBar: converted controls are kit, the dropdown triggers are the registered exception', () => {
    const { container } = render(
      <FilterBar
        tasks={[]}
        filters={{
          searchQuery: 'x',
          priorities: [],
          tags: ['alpha'],
          projects: [],
          phases: [],
          statuses: [],
          mine: false,
        }}
        onFiltersChange={() => {}}
        availableTags={['alpha', 'beta']}
        availableProjects={['P']}
        availableOwners={['handle']}
        canFilterMine
      />
    );
    // The five dropdown triggers own popup state and stay raw by register.
    expectKitControls(container, 'FilterBar', [
      '.filter-dropdown-trigger',
      '[class*="filter-"][class*="-dropdown"] > button',
      '.filter-bar-filter-group > button',
    ]);
  });
});

/**
 * Raw controls that are NOT defects, with the behaviour or ARIA pattern the kit
 * cannot express. Review af33fd17 rejected round 1 for entries whose real
 * reason was visual ("sized to the row", "a kit button would be 36px"). Those
 * controls are now converted; what remains is roles, refs and roving tabindex.
 */
const EXCEPTIONS: Record<string, { count: number; why: string }> = {
  'pages/TasksPage.tsx': {
    count: 6,
    why: 'four APG menu entries (three role=menuitem including Archive details, one role=menuitemcheckbox), the mobile column tab strip, and the search toggle that owns a ref for focus return',
  },
  'pages/TaskDetailPage.tsx': {
    count: 17,
    why: 'thirteen APG role=menuitem entries inside the overflow actions menu (three static Unarchive/Archive/Delete plus ten folded header actions: Copy Task ID, View context, Share, Copy link, Go to Timeline, Re-arm, Mark Stuck, Return with feedback; E1418; and on a phone Arm/Park and Claim Task, V-172 option A), the Timeline toggle, the compact Header v2 activity-status popover trigger which owns triggerRef for Escape focus return, and the disabled, inert, aria-hidden measuring copies of those two raw controls (a copy must carry the measured control own markup (E1418 fold ruler); its kit-button copies use the kit); stacked-region navigation uses native destination links',
  },
  'components/tasks/TaskCard.tsx': {
    count: 2,
    why: 'one structural control (the drag handle is ref-managed under the board roving-tabindex contract; the board opener, map card opener since E795, and project badge since E1489 are real <a> links) plus ONE CHIP — tag — exempted by OWNER RULING de70a6dd R7, amendment 7-A1 on design 77950a97. Retirement removes the unsupported session link and converts the project badge to a link; it adds no exemption',
  },
  'components/tasks/TaskCardMoveMenu.tsx': {
    count: 1,
    why: 'role=menuitem with roving tabIndex inside the board move menu',
  },
  'components/tasks/FilterBar.tsx': { count: 0, why: 'fully converted' },
  'components/projects/ProjectResourcesEditModal.tsx': { count: 0, why: 'fully converted' },
  'components/projects/ProjectResources.tsx': { count: 0, why: 'fully converted' },
  'components/projects/ProjectDetailView.tsx': { count: 0, why: 'fully converted' },
  'components/objectPage/ObjectPageShell.tsx': { count: 0, why: 'fully converted' },
  'components/projects/ContextPreview.tsx': { count: 0, why: 'fully converted' },
  'components/tasks/TaskTimeline.tsx': { count: 0, why: 'fully converted' },
  'components/tasks/TaskColumn.tsx': { count: 0, why: 'fully converted' },
  'components/tasks/SubtaskList.tsx': { count: 0, why: 'fully converted' },
  'components/tasks/taskFieldEditors.tsx': { count: 0, why: 'fully converted' },
  'components/tasks/TaskResourcesSection.tsx': { count: 0, why: 'fully converted' },
  'components/tasks/SubtaskStatusSelect.tsx': { count: 0, why: 'fully converted' },
  'components/tasks/ExecutionProfileEditor.tsx': { count: 0, why: 'fully converted' },
  // Design SK-S2: the Skill pop-up's controls moved to the Skill page files.
  'components/skills/SkillDraftEditor.tsx': { count: 0, why: 'fully converted' },
  'components/skills/SkillOwnerPanel.tsx': { count: 0, why: 'fully converted' },
  'components/skills/SkillVersionActions.tsx': { count: 0, why: 'fully converted' },
  'pages/SkillDetailPage.tsx': { count: 0, why: 'fully converted' },
  'pages/skill/SkillAccess.tsx': { count: 0, why: 'fully converted' },
  'pages/skill/SkillVersions.tsx': { count: 0, why: 'fully converted' },
  'components/ConfirmationModal.tsx': { count: 0, why: 'fully converted' },
  'components/map/MapView.tsx': { count: 0, why: 'fully converted' },
  'pages/TaskCreatePage.tsx': { count: 0, why: 'fully converted' },
  'components/tasks/TaskForm.tsx': { count: 0, why: 'fully converted' },
  'components/blueprints/BlueprintTaskTile.tsx': { count: 0, why: 'fully converted' },
  'components/blueprints/BlueprintMap.tsx': { count: 0, why: 'fully converted' },
  'pages/BlueprintBuilderPage.tsx': { count: 0, why: 'fully converted' },
  'components/blueprints/FieldMarkAdornment.tsx': { count: 0, why: 'fully converted' },
  'components/blueprints/BlueprintReferencesPanel.tsx': { count: 0, why: 'read-only panel with zero raw controls' },
  'components/blueprints/BlueprintTile.tsx': { count: 0, why: 'fully converted' },
  'components/blueprints/BlueprintMapThumbnail.tsx': { count: 0, why: 'static SVG thumbnail with zero controls' },
};

describe('structural ratchet: the raw-control census (NOT the rendered proof)', () => {
  const RAW = /<(button|select)[\s>]/g;
  const assertCount = (source: string, file: string, count: number) => {
    const found = source.match(RAW) ?? [];
    expect(
      found.length,
      `${file} has ${found.length} raw <button>/<select>, the register allows ${count}. ` +
      `Route it through the kit, or add it to EXCEPTIONS with the behaviour or ARIA ` +
      `pattern the kit cannot express — visual size is NOT such a reason (review af33fd17 B1).`
    ).toBe(count);
  };

  for (const [file, { count, why }] of Object.entries(EXCEPTIONS)) {
    test(`${file}: ${count} raw — ${count ? why : 'no exceptions'}`, () => {
      assertCount(read(file),file,count);
    });
  }
  test('TaskCard retirement count rejects an additional raw JSX control',()=>{
    const file='components/tasks/TaskCard.tsx';
    const mutant=read(file)+'\nexport const CensusMutation = () => <button type="button">Extra control</button>;\n';
    expect(()=>assertCount(mutant,file,EXCEPTIONS[file].count)).toThrow('has 3 raw');
  });
});

describe('the rendered-surface promise is kept', () => {
  test('every surface named in RENDERED_SURFACES was actually rendered and checked', () => {
    // Deleting a probe above now fails here rather than quietly shrinking the
    // suite (review 6005fc4a B2, third falsification).
    const missing = RENDERED_SURFACES.filter(name => !rendered.has(name));
    expect(
      missing,
      `these surfaces are promised but no rendered check ran for them: ${missing.join(', ')}`
    ).toEqual([]);
  });
});
