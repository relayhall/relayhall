import { act, fireEvent, screen } from '@testing-library/react';

/**
 * Test helpers for the shared identity picker (card c081e504). It is a
 * button opening a searchable tree, not a native select, so a test chooses a
 * row instead of firing `change`. Each row carries the value it submits in
 * `data-value`; a row hidden by the disabled / spawned toggle is revealed
 * first. Synchronous (fireEvent), so it works beside userEvent and fireEvent.
 */
function openTree(trigger: HTMLElement): HTMLElement {
  if (trigger.getAttribute('aria-expanded') !== 'true') fireEvent.click(trigger);
  const treeId = trigger.getAttribute('aria-controls');
  const tree = treeId ? document.getElementById(treeId) : null;
  if (!tree) throw new Error('identity picker did not open its tree');
  return tree;
}

function rowFor(tree: HTMLElement, value: string): HTMLElement | null {
  return Array.from(tree.querySelectorAll<HTMLElement>('[role="treeitem"][data-value]'))
    .find((row) => row.getAttribute('data-value') === value) ?? null;
}

/**
 * Choose the row that submits `value` (a principal id, a handle, or a flat
 * option). A disabled or spawned identity sits behind the picker's toggle:
 * pass `{ showHidden: true }` to turn it on first, exactly as a person would.
 */
export function chooseIdentityValue(trigger: HTMLElement, value: string, options: { showHidden?: boolean } = {}): void {
  let tree = openTree(trigger);
  if (options.showHidden) {
    const toggle = screen.getByRole('checkbox', { name: /Show disabled \/ spawned agents/ }) as HTMLInputElement;
    if (!toggle.checked) act(() => { fireEvent.click(toggle); });
    tree = openTree(trigger);
  }
  let row = rowFor(tree, value);
  // A large Connector starts collapsed: open collapsed rows, as a person would.
  for (let guard = 0; !row && guard < 50; guard += 1) {
    const collapsed = tree.querySelector<HTMLElement>('[role="treeitem"][aria-expanded="false"] .identity-picker-twisty');
    if (!collapsed) break;
    act(() => { fireEvent.click(collapsed); });
    tree = openTree(trigger);
    row = rowFor(tree, value);
  }
  if (!row) {
    throw new Error(`identity picker offers no row for value "${value}"${options.showHidden ? '' : ' (if it is disabled or spawned, pass { showHidden: true })'}`);
  }
  fireEvent.click(row);
}

/** The values the open-or-opened picker offers, in row order (toggle untouched). */
export function identityValues(trigger: HTMLElement): string[] {
  const tree = openTree(trigger);
  const values = Array.from(tree.querySelectorAll<HTMLElement>('[role="treeitem"][data-value]'))
    .map((row) => row.getAttribute('data-value') ?? '');
  fireEvent.keyDown(tree, { key: 'Escape' });
  return values;
}

/** The row texts the picker offers (each row's own line, children excluded). */
export function identityRowTexts(trigger: HTMLElement): string[] {
  const tree = openTree(trigger);
  const texts = Array.from(tree.querySelectorAll<HTMLElement>('[role="treeitem"]'))
    .map((row) => row.querySelector(':scope > .identity-picker-row-line')?.textContent ?? '');
  fireEvent.keyDown(tree, { key: 'Escape' });
  return texts;
}
