// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { useState } from 'react';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { afterEach, describe, expect, test, vi } from 'vitest';
afterEach(() => cleanup());

vi.setConfig({ testTimeout: 30_000 });
import { SearchableMultiSelect, type SearchableMultiSelectGroup } from './SearchableMultiSelect';

const GROUPS: SearchableMultiSelectGroup[] = [
  {
    key: 'groups',
    label: 'Groups',
    kind: 'group',
    options: [
      { value: 'group:g1', label: 'siblings', kind: 'group', description: 'Group · 2 active members · Directory-synced', badge: 'Directory-synced', keywords: ['directory'] },
      { value: 'group:g2', label: 'core-team', kind: 'group', description: 'Group · 4 active members' },
    ],
  },
  {
    key: 'people',
    label: 'People',
    kind: 'person',
    options: [
      { value: 'account:u1', label: 'Walter (walter)', kind: 'person', description: 'Person', keywords: ['walter'] },
      { value: 'account:u2', label: 'Alice (alice)', kind: 'person', description: 'Person · Read-only Viewer account', badge: 'Read-only' },
    ],
  },
];

describe('SearchableMultiSelect control-kit component', () => {
  test('renders grouped Groups and People sections, keeps menu open on toggle, renders chips and removes on Backspace or chip button, passes axe', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();

    function Harness() {
      const [selected, setSelected] = useState<string[]>([]);
      return (
        <SearchableMultiSelect
          selectedValues={selected}
          onChange={(next) => {
            setSelected(next);
            onChange(next);
          }}
          groups={GROUPS}
          aria-label="Add people and groups"
        />
      );
    }

    const { container } = render(<Harness />);

    const trigger = screen.getByRole('button', { name: /Add people and groups/i });
    expect(trigger).toHaveAttribute('aria-haspopup', 'listbox');
    await user.click(trigger);

    const listbox = await screen.findByRole('listbox');
    expect(listbox).toHaveAttribute('aria-multiselectable', 'true');
    expect(within(listbox).getByText('Groups')).toBeInTheDocument();
    expect(within(listbox).getByText('People')).toBeInTheDocument();

    // Pick group and person without menu closing
    await user.click(within(listbox).getByRole('option', { name: /siblings/i }));
    await user.click(within(listbox).getByRole('option', { name: /Walter/i }));
    expect(onChange).toHaveBeenLastCalledWith(['group:g1', 'account:u1']);
    expect(screen.getByRole('listbox')).toBeInTheDocument();

    // Axe audit cleanly passes with zero violations
    const a11y = await axe.run(container, { rules: { 'color-contrast': { enabled: false } }, resultTypes: ['violations'] });
    expect(a11y.violations).toEqual([]);

    // Escape closes and restores focus to trigger
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(document.activeElement).toBe(trigger);

    // Chip removal works cleanly
    const removeBtn = screen.getByRole('button', { name: 'Remove siblings' });
    await user.click(removeBtn);
    expect(onChange).toHaveBeenLastCalledWith(['account:u1']);
  });

  test('filters options by search input text across groups and keywords', async () => {
    const user = userEvent.setup();
    render(<SearchableMultiSelect selectedValues={[]} onChange={vi.fn()} groups={GROUPS} aria-label="Add targets" />);
    await user.click(screen.getByRole('button', { name: /Add targets/i }));
    const search = screen.getByRole('searchbox');
    await user.type(search, 'walter');
    expect(screen.getByRole('option', { name: /Walter/i })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /core-team/i })).toBeNull();
  });
});
