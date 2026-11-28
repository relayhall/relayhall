// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import axe from 'axe-core';
import React, { useState } from 'react';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { SearchableSelect, type SearchableSelectGroup, type SearchableSelectOption } from './SearchableSelect';

vi.setConfig({ testTimeout: 30_000 });

afterEach(() => {
  cleanup();
  document.documentElement.removeAttribute('data-theme');
});

const TOP_OPTIONS: SearchableSelectOption[] = [
  { value: '', label: 'Unassigned — clear owner' },
  { value: 'legacy-id', label: 'Legacy Owner — no longer eligible', disabled: true },
];

const GROUPS: SearchableSelectGroup[] = [
  {
    label: 'Accounts',
    options: [
      { value: 'acc-1', label: 'Ada Lovelace (ada)', keywords: ['ada', 'human', 'admin'] },
      { value: 'acc-2', label: 'Tessa Vance (tessa)', keywords: ['tessa', 'human', 'auditor'] },
    ],
  },
  {
    label: 'Groups',
    options: [
      { value: 'grp-1', label: 'Platform team (featured)', keywords: ['platform', 'featured'] },
      { value: 'grp-2', label: 'Security reviewers', keywords: ['security'] },
    ],
  },
];

function Harness({
  initial = 'acc-1',
  onChangeSpy,
}: {
  initial?: string;
  onChangeSpy?: (next: string) => void;
}) {
  const [value, setValue] = useState(initial);
  return (
    <main>
      <label htmlFor="owner-picker">Assign, transfer or clear owner</label>
      <SearchableSelect
        id="owner-picker"
        size="standard"
        value={value}
        options={TOP_OPTIONS}
        groups={GROUPS}
        searchPlaceholder="Search accounts or groups…"
        onChange={(next) => {
          setValue(next);
          onChangeSpy?.(next);
        }}
      />
    </main>
  );
}

describe('SearchableSelect', () => {
  test('exposes field label + current selected label on trigger without any duplicate native select', () => {
    const { container } = render(<Harness initial="acc-1" />);
    expect(container.querySelectorAll('select')).toHaveLength(0);

    const trigger = screen.getByLabelText('Assign, transfer or clear owner');
    expect(trigger.tagName).toBe('BUTTON');
    expect(trigger).toHaveClass(
      'form-searchable-select-trigger',
      'form-searchable-select-trigger--standard',
    );
    expect(trigger).toHaveAttribute('aria-haspopup', 'listbox');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).toHaveAccessibleName('Assign, transfer or clear owner Ada Lovelace (ada)');
  });

  test('supports wrapping <label>, aria-label, and aria-labelledby naming contracts', () => {
    const { rerender } = render(
      <main>
        <label>
          Project
          <SearchableSelect
            value="p1"
            options={[
              { value: '', label: 'Every project' },
              { value: 'p1', label: 'Relay project' },
            ]}
            onChange={() => {}}
          />
        </label>
      </main>,
    );
    const wrapped = screen.getByLabelText('Project');
    expect(wrapped).toHaveAccessibleName('Project Relay project');

    rerender(
      <main>
        <SearchableSelect
          aria-label="Identity to inspect"
          value=""
          options={[{ value: '', label: 'Choose an identity…' }]}
          onChange={() => {}}
        />
      </main>,
    );
    const byAriaLabel = screen.getByLabelText('Identity to inspect');
    expect(byAriaLabel).toHaveAccessibleName('Identity to inspect Choose an identity…');

    rerender(
      <main>
        <span id="ext-heading">Holder account</span>
        <SearchableSelect
          aria-labelledby="ext-heading"
          value=""
          placeholder="Pick one"
          options={[{ value: 'h1', label: 'Main connector' }]}
          onChange={() => {}}
        />
      </main>,
    );
    const byLabelledBy = screen.getByRole('button', { name: 'Holder account Pick one' });
    expect(byLabelledBy).toHaveClass('form-searchable-select-trigger--placeholder');
  });

  test('auto-focuses search box on open and filters by option label, group label, and keywords', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Harness initial="acc-1" onChangeSpy={onChange} />);

    const trigger = screen.getByLabelText('Assign, transfer or clear owner');
    await user.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');

    // Portaled to document.body so overflow:hidden / size containers cannot clip it.
    const popover = document.body.querySelector('.form-searchable-select-popover') as HTMLElement;
    expect(popover).not.toBeNull();
    expect(popover.parentElement).toBe(document.body);

    const searchInput = within(popover).getByRole('searchbox', {
      name: 'Search Assign, transfer or clear owner',
    });
    expect(searchInput).toHaveFocus();

    const listbox = within(popover).getByRole('listbox', {
      name: 'Assign, transfer or clear owner',
    });
    expect(listbox).toHaveAttribute('aria-multiselectable', 'false');
    expect(within(listbox).getAllByRole('group').map((g) => g.textContent)).toEqual([
      expect.stringContaining('Accounts'),
      expect.stringContaining('Groups'),
    ]);

    // Filter by keyword ("auditor" is only in Tessa's keywords, not visible label).
    await user.type(searchInput, 'auditor');
    const optionsAfterKeyword = within(listbox).getAllByRole('option');
    expect(optionsAfterKeyword).toHaveLength(1);
    expect(optionsAfterKeyword[0]).toHaveTextContent('Tessa Vance (tessa)');

    // Filter by group heading ("Groups") keeps all items in that group.
    await user.clear(searchInput);
    await user.type(searchInput, 'groups');
    expect(within(listbox).getAllByRole('option').map((o) => o.textContent)).toEqual([
      'Platform team (featured)',
      'Security reviewers',
    ]);

    // Empty state when nothing matches.
    await user.clear(searchInput);
    await user.type(searchInput, 'zzz-no-match');
    expect(within(popover).getByRole('status')).toHaveTextContent('No matching options');

    // Filter and click an option -> selects, closes, updates accessible name, restores focus.
    await user.clear(searchInput);
    await user.type(searchInput, 'platform');
    await user.click(within(listbox).getByRole('option', { name: 'Platform team (featured)' }));

    expect(onChange).toHaveBeenCalledWith('grp-1');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).toHaveAccessibleName('Assign, transfer or clear owner Platform team (featured)');
    expect(trigger).toHaveFocus();
  });

  test('supports ArrowDown/ArrowUp/Home/End/Enter navigation, skips disabled options, and prevents form submit on Enter', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn((e: React.FormEvent) => e.preventDefault());
    const onChange = vi.fn();

    function FormHarness() {
      const [val, setVal] = useState('');
      return (
        <main>
          <form onSubmit={onSubmit}>
            <label htmlFor="in-form-select">Owner</label>
            <SearchableSelect
              id="in-form-select"
              value={val}
              options={TOP_OPTIONS}
              groups={GROUPS}
              onChange={(next) => {
                setVal(next);
                onChange(next);
              }}
            />
          </form>
        </main>
      );
    }

    render(<FormHarness />);
    const trigger = screen.getByLabelText('Owner');
    trigger.focus();

    // Open with ArrowDown: starts at index 0 ('Unassigned — clear owner'); index 1 is disabled!
    await user.keyboard('{ArrowDown}');
    const searchInput = screen.getByRole('searchbox', { name: 'Search Owner' });
    expect(searchInput).toHaveFocus();

    // Pressing ArrowDown skips disabled index 1 ('legacy-id') and lands on 'acc-1' (index 2).
    await user.keyboard('{ArrowDown}');
    const listbox = screen.getByRole('listbox', { name: 'Owner' });
    const allOpts = within(listbox).getAllByRole('option');
    expect(allOpts[1]).toHaveAttribute('aria-disabled', 'true');
    expect(searchInput).toHaveAttribute('aria-activedescendant', allOpts[2].id);

    // End jumps to last enabled option ('grp-2'), Home jumps back to first enabled ('').
    await user.keyboard('{End}');
    expect(searchInput).toHaveAttribute('aria-activedescendant', allOpts[5].id);
    await user.keyboard('{Home}');
    expect(searchInput).toHaveAttribute('aria-activedescendant', allOpts[0].id);

    // ArrowDown twice -> 'acc-1' -> 'acc-2', then Enter selects 'acc-2' WITHOUT submitting the form!
    await user.keyboard('{ArrowDown}{ArrowDown}{Enter}');
    expect(onChange).toHaveBeenCalledWith('acc-2');
    expect(onSubmit).not.toHaveBeenCalled();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).toHaveFocus();

    // Clicking a disabled option neither selects nor closes.
    await user.click(trigger);
    const disabledOpt = screen.getByRole('option', { name: /Legacy Owner/ });
    await user.click(disabledOpt);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  test('Escape and outside pointerdown close without bubbling Escape to parent overlays', async () => {
    const user = userEvent.setup();
    const parentEscape = vi.fn();

    render(
      <main onKeyDown={(e) => { if (e.key === 'Escape') parentEscape(); }}>
        <Harness initial="acc-1" />
        <button type="button">Outside target</button>
      </main>,
    );

    const trigger = screen.getByLabelText('Assign, transfer or clear owner');
    await user.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');

    await user.keyboard('{Escape}');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).toHaveFocus();
    expect(parentEscape).not.toHaveBeenCalled();

    // Re-open and dismiss via outside click.
    await user.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Outside target' }));
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
  });

  test('flips above the trigger when viewport space below is tight', async () => {
    const user = userEvent.setup();
    const origHeight = window.innerHeight;
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 600 });
    try {
      render(<Harness initial="acc-1" />);
      const trigger = screen.getByLabelText('Assign, transfer or clear owner');
      vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue({
        top: 540,
        bottom: 588,
        left: 24,
        right: 324,
        width: 300,
        height: 48,
        x: 24,
        y: 540,
        toJSON: () => ({}),
      });
      await user.click(trigger);
      const popover = document.body.querySelector('.form-searchable-select-popover') as HTMLElement;
      expect(popover.style.bottom).toBe('64px');
      expect(popover.style.top).toBe('');
    } finally {
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: origHeight });
    }
  });

  test.each(['relay-dark', 'relay-light', 'high-contrast'] as const)(
    'is axe-clean closed, open with groups, and open with empty search (%s)',
    async (theme) => {
      document.documentElement.setAttribute('data-theme', theme);
      const user = userEvent.setup();
      render(<Harness initial="acc-1" />);

      const runAxe = async () => {
        const res = await axe.run(document.body, {
          rules: { 'color-contrast': { enabled: false } },
          resultTypes: ['violations'],
        });
        return res.violations.map((v) => `${v.id}: ${v.help}`);
      };

      expect(await runAxe()).toEqual([]);

      await user.click(screen.getByLabelText('Assign, transfer or clear owner'));
      expect(await runAxe()).toEqual([]);

      await user.type(
        screen.getByRole('searchbox', { name: 'Search Assign, transfer or clear owner' }),
        'no-such-entity-xyz',
      );
      expect(await runAxe()).toEqual([]);
    },
  );
});
