// @vitest-environment jsdom
// Card e8abb985 OL-2b (Connector option lifecycle, design v0.2 §4.2, §4.4, §4.5):
// the inline "Needs adjustment" notice shows only what the Task read gives the
// reader. C2: descriptor detail only in the server's detailed projection (it
// carries serviceId). C3: no held value is ever printed, so a free unit-input
// value cannot reach the notice.
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  BLUEPRINT_CHECKED_AT_SETUP_TEXT,
  BlueprintDriftFieldNote,
  CONCEALED_NEEDS_ADJUSTMENT_TEXT,
  ESTIMATE_WITHDRAWN_TEXT,
  NEEDS_ADJUSTMENT_BADGE_TEXT,
  NeedsAdjustmentBadge,
  RUNS_HELD_TEXT,
  RoleNeedsAdjustmentFieldNote,
  RoleNeedsAdjustmentNotice,
  createdParkedForAdjustment,
  itemText,
} from './RoleNeedsAdjustmentNotice';
import type { BlueprintDraftNeedsAdjustment } from '../../types/blueprint';
import type { RoleNeedsAdjustment } from '../../types/task';

afterEach(() => { cleanup(); });

const SERVICE = '44444444-4444-4444-8444-444444444444';
const SENTINEL = 'free-typed-sentinel-7f3a';

const withdrawnModel: RoleNeedsAdjustment = {
  blocksAutoRun: true,
  classes: ['CHOICE_WITHDRAWN'],
  serviceId: SERVICE,
  currentVersion: 8,
  pinnedVersion: 6,
  items: [{
    class: 'CHOICE_WITHDRAWN',
    address: 'model=legacy-large',
    legacyLabel: 'Legacy Large',
    heldValue: 'legacy-large',
    retiredInVersion: 7,
    retiredAt: '2026-12-03T10:00:00.000Z',
    effective: 'withdrawn: Legacy Large',
  }],
};

const group = (name = 'Assignee needs adjustment') => screen.getByRole('group', { name });

describe('RoleNeedsAdjustmentNotice', () => {
  test('a reader of the Connector sees the withdrawn label, version and day, and that armed runs are held', () => {
    const onClear = vi.fn();
    render(
      <RoleNeedsAdjustmentNotice
        roleLabel="Assignee"
        drift={withdrawnModel}
        armed
        onClearItem={onClear}
        canClear={(i) => i.address.startsWith('model=')}
      />,
    );
    expect(group()).toHaveTextContent('Needs adjustment: Legacy Large was withdrawn in v7 (3 Dec 2026). Pick a replacement.');
    expect(group()).toHaveTextContent(RUNS_HELD_TEXT);
    expect(group()).toHaveAttribute('data-drift-detail', 'connector-reader');
    // OL-2c: "Needs adjustment" is said once (no separate badge), and the notice has no Adjust button of its own.
    expect((group().textContent ?? '').match(/Needs adjustment/g)).toHaveLength(1);
    expect(screen.queryByRole('button', { name: /Adjust/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(onClear).toHaveBeenCalledWith(withdrawnModel.items![0]);
  });

  test('an unarmed Task does not claim that runs are held', () => {
    render(<RoleNeedsAdjustmentNotice roleLabel="Assignee" drift={withdrawnModel} />);
    expect(group()).not.toHaveTextContent(RUNS_HELD_TEXT);
  });

  test('PIN_BEHIND is a quiet line with the current version, a quiet name, no held line and no button', () => {
    render(
      <RoleNeedsAdjustmentNotice
        roleLabel="Verifier"
        armed
        onUseDefault={() => undefined}
        drift={{ blocksAutoRun: false, classes: ['PIN_BEHIND'], serviceId: SERVICE, currentVersion: 9, pinnedVersion: 7, items: [] }}
      />,
    );
    // OL-2c: the fallback names the version (§4.4 "Newer options available (v9)"), and the
    // accessible name of a quiet notice does not say "needs adjustment".
    expect(group('Verifier options notice')).toHaveTextContent('Newer options available (v9).');
    expect(screen.queryByRole('group', { name: 'Verifier needs adjustment' })).toBeNull();
    expect(screen.queryByText('Needs adjustment')).toBeNull();
    expect(screen.queryByText(RUNS_HELD_TEXT)).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
  });

  test('ESTIMATE_WITHDRAWN says the Connector will choose and does not hold runs', () => {
    render(
      <RoleNeedsAdjustmentNotice
        roleLabel="Assignee"
        armed
        drift={{
          blocksAutoRun: false,
          classes: ['ESTIMATE_WITHDRAWN'],
          serviceId: SERVICE,
          currentVersion: 8,
          items: [{ class: 'ESTIMATE_WITHDRAWN', address: 'effort=max', legacyLabel: 'Max', heldValue: 'max' }],
        }}
      />,
    );
    expect(group('Assignee options notice')).toHaveTextContent(ESTIMATE_WITHDRAWN_TEXT);
    expect(screen.queryByText(RUNS_HELD_TEXT)).toBeNull();
  });

  test('the other classes read in words (§4.4)', () => {
    expect(itemText({ class: 'UNIT_WITHDRAWN', address: 'unit:review', legacyLabel: 'Review pass', retiredInVersion: 4 }, 5))
      .toBe('Needs adjustment: Review pass was withdrawn in v4. Pick a replacement.');
    expect(itemText({ class: 'VERSION_RETIRED', address: 'version:3', legacyLabel: 'v3', retiredAt: '2026-12-01T12:00:00Z' }, 5))
      .toBe('Needs adjustment: the options version v3 this role is pinned to was retired (1 Dec 2026). Pick current choices.');
    expect(itemText({ class: 'CHOICE_UNAVAILABLE', address: 'option:mode=fast', legacyLabel: 'Fast' }, 5))
      .toBe("Needs adjustment: Fast is not available with this role's other choices in v5. Pick a replacement.");
    expect(itemText({ class: 'REQUIRED_MISSING', address: 'option:region', legacyLabel: 'Region' }, 5))
      .toBe('Needs adjustment: v5 requires Region. Pick a value.');
    expect(itemText({ class: 'NEVER_OFFERED', address: 'model=x', legacyLabel: 'x' }, 5))
      .toBe('x is not offered by this Connector, so it is not sent to the run.');
  });

  test('no drift, or an empty class list, renders nothing', () => {
    const { container, rerender } = render(<RoleNeedsAdjustmentNotice roleLabel="Assignee" drift={undefined} />);
    expect(container).toBeEmptyDOMElement();
    rerender(<RoleNeedsAdjustmentNotice roleLabel="Assignee" drift={{ blocksAutoRun: false, classes: [] }} />);
    expect(container).toBeEmptyDOMElement();
  });

  describe('C2: a reader without read on the Connector gets no descriptor detail', () => {
    test('the concealed projection shows that the role needs adjustment and that runs are held, nothing more', () => {
      render(
        <RoleNeedsAdjustmentNotice
          roleLabel="Assignee"
          armed
          drift={{ blocksAutoRun: true, classes: ['CHOICE_WITHDRAWN', 'PIN_BEHIND'] }}
        />,
      );
      expect(group()).toHaveTextContent(CONCEALED_NEEDS_ADJUSTMENT_TEXT);
      expect(group()).toHaveTextContent(RUNS_HELD_TEXT);
      expect(group()).toHaveAttribute('data-drift-detail', 'concealed');
      expect(group().textContent).not.toMatch(/v\d/);
    });

    test('a concealed PIN_BEHIND never names the version', () => {
      // Mutation: pass drift.currentVersion to concealedTexts without the detailed check → fails.
      render(<RoleNeedsAdjustmentNotice roleLabel="Verifier" drift={{ blocksAutoRun: false, classes: ['PIN_BEHIND'], currentVersion: 9 }} />);
      expect(group('Verifier options notice')).toHaveTextContent('Newer options available.');
      expect(group('Verifier options notice').textContent).not.toMatch(/v\d/);
    });

    test('items without the reader-of-the-Connector marker (serviceId) are never rendered', () => {
      // A defensive case: whatever reaches the component, detail needs the
      // server's detailed projection. Mutation: base `detailed` on `items` alone → fails.
      const { serviceId: _omit, ...withoutService } = withdrawnModel;
      render(<RoleNeedsAdjustmentNotice roleLabel="Assignee" armed drift={withoutService} />);
      const text = group().textContent ?? '';
      expect(text).toContain(CONCEALED_NEEDS_ADJUSTMENT_TEXT);
      for (const forbidden of ['Legacy Large', 'legacy-large', 'v7', 'v8', '3 Dec 2026', SERVICE]) {
        expect(text).not.toContain(forbidden);
      }
      expect(screen.queryByRole('button', { name: 'Clear' })).toBeNull();
    });
  });

  describe('C3: a free unit-input value never reaches the notice', () => {
    test('a drifted free unit input is named by its declared label; a held value is never printed', () => {
      // Mutation: print `heldValue` beside the label in itemText → fails.
      render(
        <RoleNeedsAdjustmentNotice
          roleLabel="Verifier"
          armed
          drift={{
            blocksAutoRun: true,
            classes: ['CHOICE_WITHDRAWN', 'CHOICE_UNAVAILABLE'],
            serviceId: SERVICE,
            currentVersion: 8,
            items: [
              // The server omits heldValue for a free input; a stray one must still not render.
              { class: 'CHOICE_WITHDRAWN', address: 'unitInput:review.ticket', legacyLabel: 'Ticket', heldValue: SENTINEL, retiredInVersion: 8 },
              { class: 'CHOICE_UNAVAILABLE', address: 'unitInput:review.depth=deep', legacyLabel: 'Deep', heldValue: `deep-${SENTINEL}` },
            ],
          }}
        />,
      );
      const text = group('Verifier needs adjustment').textContent ?? '';
      expect(text).toContain('Needs adjustment: Ticket was withdrawn in v8. Pick a replacement.');
      expect(text).toContain('Deep');
      expect(text).not.toContain(SENTINEL);
    });
  });

  describe('OL-2c: the notice sits under the affected field (§4.4)', () => {
    const mixed: RoleNeedsAdjustment = {
      blocksAutoRun: true,
      classes: ['CHOICE_WITHDRAWN', 'UNIT_WITHDRAWN'],
      serviceId: SERVICE,
      currentVersion: 8,
      items: [
        { class: 'CHOICE_WITHDRAWN', address: 'model=legacy-large', legacyLabel: 'Legacy Large', retiredInVersion: 7 },
        { class: 'UNIT_WITHDRAWN', address: 'unit:review', legacyLabel: 'Review pass', retiredInVersion: 6 },
      ],
    };

    test('each field shows only its own line; an unaffected field renders nothing', () => {
      const { rerender, container } = render(<RoleNeedsAdjustmentFieldNote roleLabel="Assignee" drift={mixed} field="model" />);
      const note = screen.getByRole('note', { name: 'Assignee needs adjustment' });
      expect(note).toHaveAttribute('data-drift-field', 'model');
      expect(note).toHaveTextContent('Legacy Large');
      expect(note).not.toHaveTextContent('Review pass');
      rerender(<RoleNeedsAdjustmentFieldNote roleLabel="Assignee" drift={mixed} field="unit" />);
      expect(screen.getByRole('note', { name: 'Assignee needs adjustment' })).toHaveTextContent('Review pass');
      rerender(<RoleNeedsAdjustmentFieldNote roleLabel="Assignee" drift={mixed} field="effort" />);
      expect(container).toBeEmptyDOMElement();
    });

    test('a concealed projection puts its one line under the Connector field', () => {
      render(<RoleNeedsAdjustmentFieldNote roleLabel="Shepherd" drift={{ blocksAutoRun: true, classes: ['CHOICE_WITHDRAWN'] }} field="connector" />);
      expect(screen.getByRole('note', { name: 'Shepherd needs adjustment' })).toHaveTextContent(CONCEALED_NEEDS_ADJUSTMENT_TEXT);
    });

    test('with fieldNotes the role part keeps only runs held and Use the Project default', () => {
      const onDefault = vi.fn();
      render(<RoleNeedsAdjustmentNotice roleLabel="Assignee" drift={mixed} armed fieldNotes onUseDefault={onDefault} />);
      const text = group().textContent ?? '';
      expect(text).toContain(RUNS_HELD_TEXT);
      expect(text).not.toContain('Legacy Large');
      fireEvent.click(screen.getByRole('button', { name: 'Use the Project default' }));
      expect(onDefault).toHaveBeenCalledTimes(1);
    });

    test('Use the default is never offered for a quiet notice', () => {
      render(<RoleNeedsAdjustmentNotice roleLabel="Verifier" onUseDefault={() => undefined} drift={{ blocksAutoRun: false, classes: ['PIN_BEHIND'], serviceId: SERVICE, currentVersion: 9, items: [] }} />);
      expect(screen.queryByRole('button')).toBeNull();
    });
  });

  test('the board badge says only "Needs adjustment"', () => {
    render(<NeedsAdjustmentBadge />);
    expect(screen.getByText(NEEDS_ADJUSTMENT_BADGE_TEXT)).toHaveClass('needs-adjustment-badge');
  });

  describe('OL-2c: Blueprint builder marks', () => {
    const marks: BlueprintDraftNeedsAdjustment[] = [
      {
        taskKey: 'build', role: 'implementer', field: 'defaults.executionProfile.service', checkedAtSetup: false,
        classes: ['CHOICE_WITHDRAWN', 'UNIT_WITHDRAWN'], blocksAutoRun: true, serviceId: SERVICE, connectorName: 'Claude Code', currentVersion: 9,
        items: [
          { class: 'CHOICE_WITHDRAWN', address: 'model=legacy-large', legacyLabel: 'Legacy Large', retiredInVersion: 7, retiredAt: '2026-12-03T10:00:00.000Z', field: 'defaults.model' },
          { class: 'UNIT_WITHDRAWN', address: 'unit:review', legacyLabel: 'Review pass', retiredInVersion: 6, field: 'defaults.executionProfile.unitRef' },
        ],
      },
      { taskKey: 'build', role: 'verifier', field: 'roleProfiles.verifier.service', checkedAtSetup: true, classes: [], blocksAutoRun: false },
      { taskKey: 'other', role: 'implementer', field: 'defaults.executionProfile.service', checkedAtSetup: true, classes: [], blocksAutoRun: false },
    ];

    test('model lines sit under the model field; the unit and other choices under the Connector field', () => {
      const withOption: BlueprintDraftNeedsAdjustment[] = [{
        ...marks[0],
        items: [...(marks[0].items ?? []), { class: 'CHOICE_WITHDRAWN', address: 'option:mode=fast', legacyLabel: 'Fast mode', retiredInVersion: 8, field: 'defaults.executionProfile.options.mode' }],
      }];
      const { rerender, container } = render(<BlueprintDriftFieldNote marks={withOption} taskKey="build" field="defaults.model" />);
      expect(screen.getByRole('note', { name: 'Blueprint role entry needs adjustment' }))
        .toHaveTextContent('Needs adjustment: Legacy Large is not in Claude Code v9 (withdrawn in v7, 3 Dec 2026). Pick a replacement.');
      rerender(<BlueprintDriftFieldNote marks={withOption} taskKey="build" field="defaults.executionProfile.service" />);
      const service = screen.getByRole('note', { name: 'Blueprint role entry needs adjustment' });
      expect(service).toHaveTextContent('Fast mode');
      expect(service).toHaveTextContent('Review pass');
      expect(service).not.toHaveTextContent('Legacy Large');
      rerender(<BlueprintDriftFieldNote marks={withOption} taskKey="build" field="defaults.personality" />);
      expect(container).toBeEmptyDOMElement();
    });

    test('a {{}} reference reads "Checked at setup", quietly; another task key renders nothing', () => {
      const { rerender, container } = render(<BlueprintDriftFieldNote marks={marks} taskKey="build" field="roleProfiles.verifier.service" />);
      expect(screen.getByRole('note', { name: 'Blueprint role entry notice' })).toHaveTextContent(BLUEPRINT_CHECKED_AT_SETUP_TEXT);
      rerender(<BlueprintDriftFieldNote marks={marks} taskKey="nope" field="defaults.executionProfile.service" />);
      expect(container).toBeEmptyDOMElement();
    });
  });

  test('createdParkedForAdjustment reads the create warning code only', () => {
    expect(createdParkedForAdjustment({ warnings: [{ code: 'ROLE_NEEDS_ADJUSTMENT' }] })).toBe(true);
    expect(createdParkedForAdjustment({ warnings: [{ code: 'DEFAULT_ROLE_PROFILE_UNIT_UNAVAILABLE' }] })).toBe(false);
    expect(createdParkedForAdjustment({})).toBe(false);
    expect(createdParkedForAdjustment(null)).toBe(false);
  });
});
