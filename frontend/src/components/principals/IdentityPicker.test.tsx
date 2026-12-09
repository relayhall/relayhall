// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import axe from 'axe-core';
import { useRef, useState } from 'react';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { IdentityPicker, type IdentityPickerProps } from './IdentityPicker';
import { useFocusTrap } from '../../hooks/useFocusTrap';
import { chooseIdentityValue } from './identityPickerTestUtils';
import {
  buildIdentityTree,
  identityKindLabel,
  isHiddenByDefault,
  isSpawnedAgent,
  type IdentityTreePrincipal,
} from './identityTree';

vi.setConfig({ testTimeout: 30_000 });

afterEach(() => cleanup());

const ADA: IdentityTreePrincipal = { id: 'ada', kind: 'human', handle: 'ada', displayName: 'Ada Lovelace', status: 'active', parentPrincipalId: null };
const BEN: IdentityTreePrincipal = { id: 'ben', kind: 'human', handle: 'ben', displayName: 'Ben Okafor', status: 'active', parentPrincipalId: null };
const OLD: IdentityTreePrincipal = { id: 'old', kind: 'human', handle: 'old', displayName: 'Former Person', status: 'disabled', parentPrincipalId: null };
const CONN: IdentityTreePrincipal = { id: 'conn', kind: 'service', handle: 'connector-laptop', displayName: 'Laptop connector', status: 'active', parentPrincipalId: 'ada' };
const SVC: IdentityTreePrincipal = { id: 'svc', kind: 'service', handle: 'nightly-sync', displayName: null, status: 'active', parentPrincipalId: null };
const NAMED: IdentityTreePrincipal = { id: 'named', kind: 'agent', handle: 'agent-2dc8725b85', displayName: 'Registry author', status: 'active', parentPrincipalId: 'conn' };
const SPAWNED = Array.from({ length: 12 }, (_, i): IdentityTreePrincipal => ({
  id: `sp${i}`, kind: 'agent', handle: `agent:hermes:0000000${i.toString(16)}`, displayName: `Spawned hermes agent for task ${i}`, status: i === 0 ? 'active' : 'disabled', parentPrincipalId: 'conn',
}));

const ALL = [ADA, BEN, OLD, CONN, SVC, NAMED, ...SPAWNED];

describe('identityTree (pure grouping)', () => {
  test('classifies spawned and disabled identities', () => {
    expect(isSpawnedAgent(SPAWNED[0])).toBe(true);
    expect(isSpawnedAgent(NAMED)).toBe(false);
    expect(isSpawnedAgent({ kind: 'human', handle: 'agent:hermes:1' })).toBe(false);
    expect(isHiddenByDefault(SPAWNED[0])).toBe(true);
    expect(isHiddenByDefault(OLD)).toBe(true);
    expect(isHiddenByDefault(NAMED)).toBe(false);
    expect(identityKindLabel(ADA)).toBe('Person');
    expect(identityKindLabel(CONN)).toBe('Connector');
    expect(identityKindLabel(SVC)).toBe('Service account');
    expect(identityKindLabel(NAMED)).toBe('Agent');
  });

  test('groups Person -> Connector -> Agent and hides disabled / spawned by default', () => {
    const { roots, hiddenCount, shownCount } = buildIdentityTree({ candidates: ALL });
    expect(roots.map((n) => n.principal.id)).toEqual(['ada', 'ben', 'svc']);
    const ada = roots[0];
    expect(ada.children.map((n) => n.principal.id)).toEqual(['conn']);
    expect(ada.children[0].children.map((n) => n.principal.id)).toEqual(['named']);
    expect(ada.children[0].children[0].depth).toBe(2);
    expect(hiddenCount).toBe(13); // 12 spawned + 1 disabled person
    expect(shownCount).toBe(6 - 1);
  });

  test('the toggle brings hidden identities back', () => {
    const { roots, hiddenCount } = buildIdentityTree({ candidates: ALL, showHidden: true });
    expect(hiddenCount).toBe(0);
    expect(roots.map((n) => n.principal.id)).toContain('old');
    const conn = roots.find((n) => n.principal.id === 'ada')!.children[0];
    expect(conn.children).toHaveLength(13);
  });

  test('a non-candidate Account or Connector is context only; a missing parent makes a root', () => {
    const { roots } = buildIdentityTree({ candidates: [NAMED], context: [ADA, CONN] });
    expect(roots).toHaveLength(1);
    expect(roots[0].principal.id).toBe('ada');
    expect(roots[0].selectable).toBe(false);
    expect(roots[0].children[0].selectable).toBe(false);
    expect(roots[0].children[0].children[0].selectable).toBe(true);
    const orphan = buildIdentityTree({ candidates: [NAMED] });
    expect(orphan.roots.map((n) => n.principal.id)).toEqual(['named']);
  });

  test('search keeps matches, their ancestors, and descendants of a matching ancestor', () => {
    const byAgent = buildIdentityTree({ candidates: ALL, query: 'registry' });
    expect(byAgent.roots.map((n) => n.principal.id)).toEqual(['ada']);
    expect(byAgent.roots[0].children[0].children.map((n) => n.principal.id)).toEqual(['named']);
    const byPerson = buildIdentityTree({ candidates: ALL, query: 'lovelace' });
    expect(byPerson.roots[0].children[0].children.map((n) => n.principal.id)).toEqual(['named']);
    expect(byPerson.hiddenCount).toBe(12);
    expect(buildIdentityTree({ candidates: ALL, query: 'nobody' }).roots).toEqual([]);
  });

  test('the selected identity stays visible even when hidden by default', () => {
    const { roots } = buildIdentityTree({ candidates: ALL, keepVisible: new Set(['sp3']) });
    const conn = roots[0].children[0];
    expect(conn.children.map((n) => n.principal.id)).toEqual(['named', 'sp3']);
  });

  test('a parent cycle does not loop', () => {
    const a = { ...ADA, parentPrincipalId: 'conn' };
    const c = { ...CONN, parentPrincipalId: 'ada' };
    const { roots } = buildIdentityTree({ candidates: [a, c] });
    expect(roots.length).toBeGreaterThanOrEqual(1);
  });
});

function Harness(props: Partial<IdentityPickerProps> & { initial?: string; onValue?: (v: string) => void }) {
  const { initial = '', onValue, ...rest } = props;
  const [value, setValue] = useState(initial);
  return (
    <form>
      <label htmlFor="who">Shepherd</label>
      <IdentityPicker
        id="who"
        value={value}
        onChange={(next) => { setValue(next); onValue?.(next); }}
        candidates={ALL}
        leadingOptions={[{ value: '', label: 'Unassigned' }]}
        {...rest}
      />
    </form>
  );
}

describe('IdentityPicker', () => {
  test('a labelled trigger opens a labelled search box over a tree', async () => {
    render(<Harness initial="ben" />);
    const trigger = screen.getByRole('button', { name: /Shepherd Ben Okafor/ });
    expect(trigger).toHaveAttribute('aria-haspopup', 'tree');
    await userEvent.click(trigger);
    expect(screen.getByRole('searchbox', { name: 'Search Shepherd' })).toHaveFocus();
    const tree = screen.getByRole('tree', { name: 'Shepherd' });
    expect(within(tree).getByRole('treeitem', { name: /Ada Lovelace/ })).toHaveAttribute('aria-level', '1');
    expect(within(tree).getByRole('treeitem', { name: /Laptop connector · Connector/ })).toHaveAttribute('aria-level', '2');
    expect(within(tree).getByRole('treeitem', { name: /Registry author · Agent/ })).toHaveAttribute('aria-level', '3');
    expect(within(tree).getByRole('treeitem', { name: /Ben Okafor/ })).toHaveAttribute('aria-selected', 'true');
    expect(within(tree).queryByRole('treeitem', { name: /Spawned hermes/ })).toBeNull();
    expect(within(tree).queryByRole('treeitem', { name: /Former Person/ })).toBeNull();
  });

  test('choosing a row submits its principal id', async () => {
    const onValue = vi.fn();
    render(<Harness onValue={onValue} />);
    await userEvent.click(screen.getByRole('button', { name: /Shepherd/ }));
    await userEvent.click(screen.getByRole('treeitem', { name: /Laptop connector/ }));
    expect(onValue).toHaveBeenCalledWith('conn');
    expect(screen.queryByRole('tree')).toBeNull();
    expect(screen.getByRole('button', { name: /Shepherd Laptop connector/ })).toHaveFocus();
  });

  test('valueFor keeps a handle-valued field submitting handles', async () => {
    const onValue = vi.fn();
    render(<Harness onValue={onValue} valueFor={(p) => p.handle} />);
    await userEvent.click(screen.getByRole('button', { name: /Shepherd/ }));
    await userEvent.click(screen.getByRole('treeitem', { name: /Registry author/ }));
    expect(onValue).toHaveBeenCalledWith('agent-2dc8725b85');
  });

  test('search filters the tree and the toggle shows disabled / spawned agents', async () => {
    render(<Harness />);
    await userEvent.click(screen.getByRole('button', { name: /Shepherd/ }));
    const search = screen.getByRole('searchbox', { name: 'Search Shepherd' });
    fireEvent.change(search, { target: { value: 'hermes' } });
    expect(screen.queryAllByRole('treeitem', { name: /Spawned hermes/ })).toHaveLength(0);
    const toggle = screen.getByRole('checkbox', { name: /Show disabled \/ spawned agents \(12 hidden\)/ });
    await userEvent.click(toggle);
    expect(screen.getAllByRole('treeitem', { name: /Spawned hermes/ })).toHaveLength(12);
    expect(screen.getByRole('treeitem', { name: /task 1 · Agent · disabled · spawned/ })).toBeInTheDocument();
    fireEvent.change(search, { target: { value: 'ben' } });
    expect(screen.getAllByRole('treeitem').map((el) => el.getAttribute('aria-labelledby') ? el.textContent : el.textContent)).toEqual([
      expect.stringMatching(/Ben Okafor/),
    ]);
    fireEvent.change(search, { target: { value: 'zzz' } });
    expect(screen.getByRole('status')).toHaveTextContent('No matching identities');
  });

  test('a large Connector starts collapsed and expands from its twisty or the keyboard', async () => {
    render(<Harness />);
    await userEvent.click(screen.getByRole('button', { name: /Shepherd/ }));
    await userEvent.click(screen.getByRole('checkbox', { name: /Show disabled/ }));
    const conn = screen.getByRole('treeitem', { name: /Laptop connector/ });
    expect(conn).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('treeitem', { name: /Registry author/ })).toBeNull();
    const search = screen.getByRole('searchbox', { name: 'Search Shepherd' });
    search.focus();
    // Unassigned, Ada, Laptop connector
    fireEvent.keyDown(search, { key: 'Home' });
    fireEvent.keyDown(search, { key: 'ArrowDown' });
    fireEvent.keyDown(search, { key: 'ArrowDown' });
    expect(search).toHaveAttribute('aria-activedescendant', conn.id);
    fireEvent.keyDown(search, { key: 'ArrowRight' });
    expect(screen.getByRole('treeitem', { name: /Laptop connector/ })).toHaveAttribute('aria-expanded', 'true');
    fireEvent.keyDown(search, { key: 'ArrowRight' });
    const first = screen.getByRole('treeitem', { name: /Registry author/ });
    expect(search).toHaveAttribute('aria-activedescendant', first.id);
    fireEvent.keyDown(search, { key: 'ArrowLeft' });
    expect(search).toHaveAttribute('aria-activedescendant', conn.id);
    fireEvent.keyDown(search, { key: 'ArrowLeft' });
    expect(screen.getByRole('treeitem', { name: /Laptop connector/ })).toHaveAttribute('aria-expanded', 'false');
  });

  test('Enter chooses the active row, Escape closes without choosing', async () => {
    const onValue = vi.fn();
    render(<Harness onValue={onValue} />);
    const trigger = screen.getByRole('button', { name: /Shepherd/ });
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    const search = screen.getByRole('searchbox', { name: 'Search Shepherd' });
    fireEvent.keyDown(search, { key: 'Escape' });
    expect(screen.queryByRole('tree')).toBeNull();
    expect(onValue).not.toHaveBeenCalled();
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    const again = screen.getByRole('searchbox', { name: 'Search Shepherd' });
    fireEvent.change(again, { target: { value: 'nightly' } });
    fireEvent.keyDown(again, { key: 'Enter' });
    expect(onValue).toHaveBeenCalledWith('svc');
  });

  test('context-only ancestors cannot be chosen', async () => {
    const onValue = vi.fn();
    render(<Harness onValue={onValue} candidates={[NAMED]} context={ALL} />);
    await userEvent.click(screen.getByRole('button', { name: /Shepherd/ }));
    const ada = screen.getByRole('treeitem', { name: /Ada Lovelace/ });
    expect(ada).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(within(ada).getAllByText(/Ada Lovelace/)[0]);
    expect(onValue).not.toHaveBeenCalled();
  });

  test('passes axe with the tree open', async () => {
    render(<Harness initial="named" />);
    await userEvent.click(screen.getByRole('button', { name: /Shepherd/ }));
    const results = await axe.run(document.body, { rules: { region: { enabled: false } } });
    expect(results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)).toEqual([]);
  });
});

/** An aria-modal dialog with the app's own focus trap, as the request dialogs use. */
function ModalHarness({ onValue }: { onValue?: (v: string) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useFocusTrap(ref);
  const [value, setValue] = useState('');
  return (
    <main>
      <button type="button">Outside the dialog</button>
      <div ref={ref} role="dialog" aria-modal="true" aria-labelledby="modal-title">
        <h2 id="modal-title">Request a change</h2>
        <button type="button">First in dialog</button>
        <label htmlFor="modal-who">Shepherd</label>
        <IdentityPicker id="modal-who" value={value} onChange={(next) => { setValue(next); onValue?.(next); }} candidates={ALL} />
        <button type="button">Last in dialog</button>
      </div>
    </main>
  );
}

describe('IdentityPicker inside an aria-modal dialog (review V-12 B1)', () => {
  // jsdom has no layout, so the trap's offsetParent filter would see nothing
  // focusable; give in-flow elements a parent the way a browser does.
  const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetParent');
  afterEach(() => { if (original) Object.defineProperty(HTMLElement.prototype, 'offsetParent', original); });
  const withLayout = () => Object.defineProperty(HTMLElement.prototype, 'offsetParent', {
    configurable: true,
    get(this: HTMLElement) { return this.closest('.identity-picker-popover') ? null : this.parentElement; },
  });

  test('the popover renders inside the dialog, not at the end of the body', async () => {
    withLayout();
    render(<ModalHarness />);
    const dialog = screen.getByRole('dialog', { name: 'Request a change' });
    await userEvent.click(within(dialog).getByRole('button', { name: /^Shepherd/ }));
    const search = screen.getByRole('searchbox', { name: 'Search Shepherd' });
    expect(dialog).toContainElement(search);
    expect(dialog).toContainElement(screen.getByRole('tree', { name: 'Shepherd' }));
    expect(search).toHaveFocus();
  });

  test('Tab walks search -> toggle -> the next control in the dialog, and Shift+Tab returns to the field; focus never leaves the dialog', async () => {
    withLayout();
    render(<ModalHarness />);
    const dialog = screen.getByRole('dialog', { name: 'Request a change' });
    const trigger = within(dialog).getByRole('button', { name: /^Shepherd/ });
    await userEvent.click(trigger);
    expect(screen.getByRole('searchbox', { name: 'Search Shepherd' })).toHaveFocus();
    await userEvent.tab();
    expect(screen.getByRole('checkbox', { name: /Show disabled \/ spawned agents/ })).toHaveFocus();
    await userEvent.tab();
    expect(within(dialog).getByRole('button', { name: 'Last in dialog' })).toHaveFocus();
    expect(screen.queryByRole('tree')).toBeNull();
    // The trap wraps from the dialog's last control to its first.
    await userEvent.tab();
    expect(within(dialog).getByRole('button', { name: 'First in dialog' })).toHaveFocus();
    // Shift+Tab out of the search box goes back to the field itself.
    await userEvent.click(trigger);
    await userEvent.tab({ shift: true });
    expect(trigger).toHaveFocus();
    expect(screen.queryByRole('tree')).toBeNull();
    expect(dialog).toContainElement(document.activeElement as HTMLElement);
  });

  test('a choice made inside the dialog submits the principal id', async () => {
    withLayout();
    const onValue = vi.fn();
    render(<ModalHarness onValue={onValue} />);
    chooseIdentityValue(screen.getByRole('button', { name: /^Shepherd/ }), 'sp3', { showHidden: true });
    expect(onValue).toHaveBeenCalledWith('sp3');
  });

  test('passes axe with the tree open inside the modal', async () => {
    withLayout();
    render(<ModalHarness />);
    await userEvent.click(screen.getByRole('button', { name: /^Shepherd/ }));
    await userEvent.click(screen.getByRole('checkbox', { name: /Show disabled/ }));
    const results = await axe.run(document.body, { rules: { region: { enabled: false } } });
    expect(results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)).toEqual([]);
  });
});

describe('empty state when every match is hidden', () => {
  test('says how many matches the toggle hides', async () => {
    render(<Harness />);
    await userEvent.click(screen.getByRole('button', { name: /Shepherd/ }));
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search Shepherd' }), { target: { value: 'Former' } });
    expect(screen.getByRole('status')).toHaveTextContent('No matching identities: 1 matching identity is hidden. Turn on Show disabled / spawned agents to see it.');
  });
});
