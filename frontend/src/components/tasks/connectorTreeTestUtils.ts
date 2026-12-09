import { act, fireEvent } from '@testing-library/react';

function openTree(trigger: HTMLElement): HTMLElement {
  if (trigger.getAttribute('aria-expanded') !== 'true') fireEvent.click(trigger);
  const treeId = trigger.getAttribute('aria-controls');
  const tree = treeId ? document.getElementById(treeId) : null;
  if (!tree) throw new Error('connector tree picker did not open its tree');
  return tree;
}

function rowFor(tree: HTMLElement, value: string): HTMLElement | null {
  return Array.from(tree.querySelectorAll<HTMLElement>('[role="treeitem"][data-value]'))
    .find((row) => row.getAttribute('data-value') === value) ?? null;
}

export function chooseConnectorValue(trigger: HTMLElement, value: string): void {
  let tree = openTree(trigger);
  let row = rowFor(tree, value);
  for (let guard = 0; !row && guard < 50; guard += 1) {
    const collapsed = tree.querySelector<HTMLElement>('[role="treeitem"][aria-expanded="false"] .identity-picker-twisty');
    if (!collapsed) break;
    act(() => { fireEvent.click(collapsed); });
    tree = openTree(trigger);
    row = rowFor(tree, value);
  }
  if (!row) {
    throw new Error(`connector tree picker offers no row for value "${value}"`);
  }
  const clickTarget = row.querySelector<HTMLElement>(':scope > .identity-picker-row-line') ?? row;
  fireEvent.click(clickTarget);
}

export function connectorValues(trigger: HTMLElement): string[] {
  const tree = openTree(trigger);
  const values = Array.from(tree.querySelectorAll<HTMLElement>('[role="treeitem"][data-value]'))
    .map((row) => row.getAttribute('data-value') ?? '');
  fireEvent.keyDown(tree, { key: 'Escape' });
  return values;
}

export function connectorRowTexts(trigger: HTMLElement): string[] {
  const tree = openTree(trigger);
  const texts = Array.from(tree.querySelectorAll<HTMLElement>('[role="treeitem"]'))
    .map((row) => row.querySelector(':scope > .identity-picker-row-line')?.textContent ?? '');
  fireEvent.keyDown(tree, { key: 'Escape' });
  return texts;
}
