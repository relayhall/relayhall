// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { useRef, useState } from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, test } from 'vitest';
import { TaskDetailColumnHeader, handleColumnExpandEscape, useCurrentSection } from './TaskDetailColumn';
import { ScrollTable } from '../ui/ScrollTable';

afterEach(cleanup);

function ColumnHarness({ initialExpanded = false }: { initialExpanded?: boolean }) {
  const [expanded, setExpanded] = useState(initialExpanded);
  const panelRef = useRef<HTMLElement>(null);
  const headerRef = useRef<HTMLDivElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const current = useCurrentSection(panelRef, 'h3', headerRef, expanded);

  return (
    <aside
      ref={panelRef}
      id="panel"
      role="complementary"
      aria-labelledby="panel-heading"
      onKeyDown={(event) => handleColumnExpandEscape(event, expanded, () => setExpanded(false), toggleRef)}
    >
      <TaskDetailColumnHeader
        headingId="panel-heading"
        heading="Details"
        current={current}
        expanded={expanded}
        onToggle={() => setExpanded((v) => !v)}
        headerRef={headerRef}
        controlsId="panel"
        buttonRef={toggleRef}
      />
      <section><h3>People</h3>
        <input aria-label="Editor" onKeyDown={(e) => { if (e.key === 'Escape') e.stopPropagation(); }} />
        <ScrollTable caption="Spend">
          <table><thead><tr><th>Item</th></tr></thead><tbody><tr><td>1</td></tr></tbody></table>
        </ScrollTable>
      </section>
    </aside>
  );
}

test('column header toggles expand aria-label/aria-pressed and Escape restores width and focus', async () => {
  const user = userEvent.setup();
  render(<ColumnHarness />);

  const toggle = screen.getByRole('button', { name: 'Expand Details to full width' });
  expect(toggle).toHaveAttribute('aria-pressed', 'false');
  expect(toggle).toHaveAttribute('aria-controls', 'panel');

  await user.click(toggle);
  const restore = screen.getByRole('button', { name: 'Restore Details width' });
  expect(restore).toHaveAttribute('aria-pressed', 'true');
  expect(screen.queryByRole('dialog')).toBeNull();

  await user.keyboard('{Escape}');
  const restored = screen.getByRole('button', { name: 'Expand Details to full width' });
  expect(restored).toHaveAttribute('aria-pressed', 'false');
  expect(restored).toHaveFocus();
});

test('Escape inside an inner editor that stops propagation does not restore the column', async () => {
  const user = userEvent.setup();
  render(<ColumnHarness initialExpanded />);

  const editor = screen.getByRole('textbox', { name: 'Editor' });
  await user.click(editor);
  await user.keyboard('{Escape}');

  expect(screen.getByRole('button', { name: 'Restore Details width' })).toBeInTheDocument();
});

test('Escape closes an open ScrollTable modal before restoring an expanded column, even from document.body', async () => {
  const user = userEvent.setup();
  render(<ColumnHarness initialExpanded />);

  const expandTableBtn = screen.getByRole('button', { name: 'Expand table' });
  await user.click(expandTableBtn);
  expect(screen.getByRole('dialog', { name: 'Spend' })).toHaveAttribute('aria-modal', 'true');

  await user.keyboard('{Escape}');

  expect(screen.queryByRole('dialog', { name: 'Spend' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Restore Details width' })).toBeInTheDocument();

  expandTableBtn.focus();
  await user.keyboard('{Escape}');
  expect(screen.getByRole('button', { name: 'Expand Details to full width' })).toBeInTheDocument();
});

test('the sticky header names the section that has scrolled past it', () => {
  render(<ColumnHarness />);
  // jsdom lays nothing out: every top is 0, so the first heading has passed the line.
  expect(screen.getByText('· People')).toBeInTheDocument();
});
