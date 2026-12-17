// @vitest-environment jsdom
/**
 * E1185 / owner ruling E1196: THE shared table wrapper, used on a React table
 * (the data-table path; Markdown tables are covered by MarkdownHtml.test.tsx).
 */
import { afterEach, describe, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { useState } from 'react';
import userEvent from '@testing-library/user-event';
import { ScrollTable, TableExpandDialog } from './ScrollTable';

afterEach(() => { cleanup(); });

const COLUMNS = ['Id', 'Name', 'Owner', 'Phase', 'State', 'Lease', 'Verifier', 'Updated'];

function Rows({ onPick }: { onPick?: (id: string) => void }) {
  return (
    <table>
      <thead><tr>{COLUMNS.map((c) => <th key={c}>{c}</th>)}</tr></thead>
      <tbody>
        {['a1', 'b2'].map((id) => (
          <tr key={id}>
            <td><button type="button" onClick={() => onPick?.(id)}>{`Open ${id}`}</button></td>
            {COLUMNS.slice(1).map((c) => <td key={c}>{`${c} ${id}`}</td>)}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

describe('ScrollTable', () => {
  test('wraps its table in a labelled, focusable scroll region with an Expand control', () => {
    render(<ScrollTable caption="Releases"><Rows /></ScrollTable>);
    const region = screen.getByRole('region', { name: 'Releases (table)' });
    expect(region).toHaveAttribute('tabindex', '0');
    expect(region).toHaveClass('scroll-table-viewport');
    expect(within(region).getByRole('table')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Expand table' })).toHaveAttribute('type', 'button');
  });

  test('label overrides the region name; with neither a default name is used', () => {
    const { unmount } = render(<ScrollTable caption="Releases" label="Release history"><Rows /></ScrollTable>);
    expect(screen.getByRole('region', { name: 'Release history' })).toBeInTheDocument();
    unmount();
    render(<ScrollTable><Rows /></ScrollTable>);
    expect(screen.getByRole('region', { name: /Table/ })).toBeInTheDocument();
  });

  test('Expand opens a labelled modal dialog with the live table: its controls still work', () => {
    const picked: string[] = [];
    function Host() {
      const [last, setLast] = useState('');
      return <><ScrollTable caption="Tasks"><Rows onPick={(id) => { picked.push(id); setLast(id); }} /></ScrollTable><p>last {last}</p></>;
    }
    render(<Host />);
    fireEvent.click(screen.getByRole('button', { name: 'Expand table' }));
    const dialog = screen.getByRole('dialog', { name: 'Tasks' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(within(dialog).getAllByRole('columnheader').map((th) => th.textContent)).toEqual(COLUMNS);
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Close table' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Open b2' }));
    expect(picked).toEqual(['b2']);
    expect(screen.getByText('last b2')).toBeInTheDocument();
  });

  test('Escape closes it and focus returns to Expand', async () => {
    render(<ScrollTable caption="Tasks"><Rows /></ScrollTable>);
    const expand = screen.getByRole('button', { name: 'Expand table' });
    expand.focus();
    fireEvent.click(expand);
    act(() => { fireEvent.keyDown(document.activeElement || document.body, { key: 'Escape' }); });
    expect(screen.queryByRole('dialog')).toBeNull();
    await new Promise((done) => setTimeout(done, 5));
    expect(document.activeElement).toBe(expand);
  });

  test('Tab wraps inside the dialog in both directions', () => {
    render(<ScrollTable caption="Tasks"><Rows /></ScrollTable>);
    fireEvent.click(screen.getByRole('button', { name: 'Expand table' }));
    const dialog = screen.getByRole('dialog');
    const close = within(dialog).getByRole('button', { name: 'Close table' });
    const lastButton = within(dialog).getByRole('button', { name: 'Open b2' });
    lastButton.focus();
    fireEvent.keyDown(lastButton, { key: 'Tab' });
    expect(document.activeElement).toBe(close);
    fireEvent.keyDown(close, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(lastButton);
  });

  test('the dialog shows the ONE live table, never a copy: labels bind inside the dialog and focus stays in it (V-59 B1)', async () => {
    render(
      <ScrollTable caption="Bindings">
        <table>
          <tbody><tr>
            <td><label htmlFor="bind-ref-1">Directory group</label></td>
            <td><input id="bind-ref-1" defaultValue="" /></td>
          </tr></tbody>
        </table>
      </ScrollTable>,
    );
    const region = screen.getByRole('region', { name: 'Bindings (table)' });
    // Typed before opening: the same control, not a fresh copy, opens in the dialog.
    fireEvent.change(within(region).getByLabelText('Directory group'), { target: { value: 'eng' } });
    fireEvent.click(screen.getByRole('button', { name: 'Expand table' }));
    const dialog = screen.getByRole('dialog', { name: 'Bindings' });
    expect(document.querySelectorAll('#bind-ref-1')).toHaveLength(1);
    expect(document.querySelectorAll('label[for="bind-ref-1"]')).toHaveLength(1);
    const input = within(dialog).getByLabelText('Directory group');
    expect(dialog).toContainElement(input);
    expect(input).toHaveValue('eng');
    expect(region.querySelector('table')).toBeNull();
    expect(region.closest('.scroll-table')).toHaveAttribute('inert');
    await userEvent.click(within(dialog).getByText('Directory group'));
    expect(document.activeElement).toBe(input);
    expect(dialog).toContainElement(document.activeElement as HTMLElement);
    // Closing puts the same table back in the page.
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close table' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(within(region).getByLabelText('Directory group')).toHaveValue('eng');
    expect(region.closest('.scroll-table')).not.toHaveAttribute('inert');
  });

  test('defaults write neither data-sticky-columns nor data-bounded (card 3e6f46b8)', () => {
    render(<ScrollTable caption="Releases"><Rows /></ScrollTable>);
    const region = screen.getByRole('region', { name: 'Releases (table)' });
    const frame = region.closest('.scroll-table')!;
    expect(frame).not.toHaveAttribute('data-sticky-columns');
    expect(frame).not.toHaveAttribute('data-bounded');
    expect(document.querySelector('[data-sticky-columns]')).toBeNull();
  });

  test('stickyColumns and bounded write their attributes; the pinned columns ride the host into the dialog', () => {
    render(<ScrollTable caption="Sessions" stickyColumns={2} bounded><Rows /></ScrollTable>);
    const region = screen.getByRole('region', { name: 'Sessions (table)' });
    const frame = region.closest('.scroll-table')!;
    expect(frame).toHaveAttribute('data-sticky-columns', '2');
    expect(frame).toHaveAttribute('data-bounded');
    const host = region.querySelector(':scope > [data-sticky-columns]')!;
    expect(host).toHaveAttribute('data-sticky-columns', '2');
    expect(host.querySelector(':scope > table')).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Expand table' }));
    const dialog = screen.getByRole('dialog', { name: 'Sessions' });
    // The same host, moved, still pinned; one table on the page.
    expect(dialog.querySelector('.table-expand-dialog-body > [data-sticky-columns="2"] > table')).not.toBeNull();
    expect(document.querySelectorAll('table')).toHaveLength(1);
    expect(region.querySelector('table')).toBeNull();
  });

  test('preserves the outer offsets and the one annotated event pane across dialog moves', () => {
    render(
      <ScrollTable caption="Sessions" stickyColumns={2} bounded>
        <table><tbody><tr><td>
          <div role="region" aria-label="Session event timeline" tabIndex={0} data-scroll-table-preserve-scroll>
            Events
          </div>
        </td></tr></tbody></table>
      </ScrollTable>,
    );
    const inline = screen.getByRole('region', { name: 'Sessions (table)' });
    const pane = within(inline).getByRole('region', { name: 'Session event timeline' });
    inline.scrollTop = 120;
    inline.scrollLeft = 32;
    pane.scrollTop = 220;
    pane.scrollLeft = 78;
    fireEvent.click(screen.getByRole('button', { name: 'Expand table' }));
    const dialog = screen.getByRole('dialog', { name: 'Sessions' });
    const expanded = dialog.querySelector<HTMLElement>('.table-expand-dialog-body')!;
    expect(within(dialog).getByRole('region', { name: 'Session event timeline' })).toBe(pane);
    expect([expanded.scrollTop, expanded.scrollLeft, pane.scrollTop, pane.scrollLeft]).toEqual([120, 32, 220, 78]);
    expanded.scrollTop = 180;
    expanded.scrollLeft = 68;
    pane.scrollTop = 310;
    pane.scrollLeft = 99;
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close table' }));
    expect(within(inline).getByRole('region', { name: 'Session event timeline' })).toBe(pane);
    expect([inline.scrollTop, inline.scrollLeft, pane.scrollTop, pane.scrollLeft]).toEqual([180, 68, 310, 99]);
  });

  test('stickyColumns={1} pins one column', () => {
    render(<ScrollTable caption="Panel" stickyColumns={1}><Rows /></ScrollTable>);
    const frame = screen.getByRole('region', { name: 'Panel (table)' }).closest('.scroll-table')!;
    expect(frame).toHaveAttribute('data-sticky-columns', '1');
    expect(frame).not.toHaveAttribute('data-bounded');
  });

  test('the backdrop closes it; a click inside does not', () => {
    render(<ScrollTable caption="Tasks"><Rows /></ScrollTable>);
    fireEvent.click(screen.getByRole('button', { name: 'Expand table' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('table'));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    fireEvent.click(document.querySelector('.table-expand-dialog-backdrop')!);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  test('re-rendering the outer dialog with a fresh inline onClose keeps an inner dialog topmost on Escape (V-64 C1)', () => {
    const outerClose1 = vi.fn();
    const outerClose2 = vi.fn();
    const innerClose = vi.fn();
    const { rerender } = render(
      <>
        <TableExpandDialog title="Outer column" onClose={outerClose1}><div>outer</div></TableExpandDialog>
        <TableExpandDialog title="Inner table" onClose={innerClose}><div>inner</div></TableExpandDialog>
      </>,
    );
    // Re-render outer dialog with an unstable inline callback while inner dialog is open
    rerender(
      <>
        <TableExpandDialog title="Outer column" onClose={outerClose2}><div>outer updated</div></TableExpandDialog>
        <TableExpandDialog title="Inner table" onClose={innerClose}><div>inner</div></TableExpandDialog>
      </>,
    );
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(innerClose).toHaveBeenCalledTimes(1);
    expect(outerClose1).not.toHaveBeenCalled();
    expect(outerClose2).not.toHaveBeenCalled();
  });

  test('adjusts outer scrollTop for sticky header height difference across inline <-> dialog moves', () => {
    render(
      <ScrollTable caption="Sessions" stickyColumns={2}>
        <table>
          <thead><tr><th>Session</th><th>State</th></tr></thead>
          <tbody>
            <tr>
              <td>Row 1</td>
              <td>
                <div role="region" aria-label="Session event timeline" tabIndex={0} data-scroll-table-preserve-scroll>
                  Events
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </ScrollTable>,
    );
    const inline = screen.getByRole('region', { name: 'Sessions (table)' });
    const thead = inline.querySelector('thead')!;
    const th = thead.querySelector('th')!;
    const pane = within(inline).getByRole('region', { name: 'Session event timeline' });
    const realGetComputedStyle = window.getComputedStyle.bind(window);
    const styleSpy = vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => {
      if (el === th) {
        const inDialog = Boolean(el.closest('.table-expand-dialog-body'));
        return {
          position: inDialog ? 'sticky' : 'static',
          top: inDialog ? '0px' : 'auto',
          left: 'auto',
        } as CSSStyleDeclaration;
      }
      return realGetComputedStyle(el, pseudo);
    });
    const rectSpy = vi.spyOn(thead, 'getBoundingClientRect').mockImplementation(
      () => ({ top: 0, bottom: 32, left: 0, right: 320, width: 320, height: 32, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect,
    );
    try {
      inline.scrollTop = 32;
      inline.scrollLeft = 16;
      pane.scrollTop = 180;
      pane.scrollLeft = 40;
      fireEvent.click(screen.getByRole('button', { name: 'Expand table' }));
      const dialog = screen.getByRole('dialog', { name: 'Sessions' });
      const expanded = dialog.querySelector<HTMLElement>('.table-expand-dialog-body')!;
      expect([expanded.scrollTop, expanded.scrollLeft, pane.scrollTop, pane.scrollLeft]).toEqual([0, 16, 180, 40]);

      fireEvent.click(within(dialog).getByRole('button', { name: 'Close table' }));
      expect([inline.scrollTop, inline.scrollLeft, pane.scrollTop, pane.scrollLeft]).toEqual([0, 16, 180, 40]);

      inline.scrollTop = 120;
      fireEvent.click(screen.getByRole('button', { name: 'Expand table' }));
      const dialog2 = screen.getByRole('dialog', { name: 'Sessions' });
      const expanded2 = dialog2.querySelector<HTMLElement>('.table-expand-dialog-body')!;
      expect(expanded2.scrollTop).toBe(88);

      fireEvent.click(within(dialog2).getByRole('button', { name: 'Close table' }));
      expect(inline.scrollTop).toBe(120);
    } finally {
      styleSpy.mockRestore();
      rectSpy.mockRestore();
    }
  });
});
