// @vitest-environment jsdom
// Sessions table design (card 3e6f46b8): "show a few, +N, arrow to unfold".
import '@testing-library/jest-dom/vitest';
import { afterEach, expect, test } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { OverflowList } from './OverflowList';

afterEach(cleanup);

const links = (n: number) => Array.from({ length: n }, (_, i) => <a key={i} href={`#t${i}`}>{`task-${i}`}</a>);

test('collapsed: the first `visible` items and one "+N" button; N is the hidden count', () => {
  render(<OverflowList id="l1" label="linked Tasks" visible={3} items={links(32)} />);
  const list = screen.getByRole('list');
  expect(within(list).getAllByRole('listitem')).toHaveLength(3);
  const button = screen.getByRole('button', { name: '+29, show all 32 linked Tasks' });
  expect(button).toHaveTextContent('+29');
  expect(button).toHaveAttribute('aria-expanded', 'false');
  expect(button).toHaveAttribute('aria-controls', 'l1');
  expect(document.getElementById('l1')).toBe(list);
});

test('no button when every item fits', () => {
  render(<OverflowList id="l2" label="models" visible={3} items={links(3)} />);
  expect(screen.getAllByRole('listitem')).toHaveLength(3);
  expect(screen.queryByRole('button')).toBeNull();
});

test('hidden items are not rendered, so Tab never walks them', async () => {
  render(<OverflowList id="l3" label="linked Tasks" visible={3} items={links(10)} />);
  expect(screen.getAllByRole('link')).toHaveLength(3);
  expect(screen.queryByText('task-3')).toBeNull();
  await userEvent.tab();
  await userEvent.tab();
  await userEvent.tab();
  await userEvent.tab();
  expect(document.activeElement).toBe(screen.getByRole('button', { name: '+7, show all 10 linked Tasks' }));
});

test('Enter and Space toggle; focus stays on the button; names say what it does', async () => {
  render(<OverflowList id="l4" label="models" visible={1} items={links(4)} />);
  const button = screen.getByRole('button', { name: '+3, show all 4 models' });
  button.focus();
  await userEvent.keyboard('{Enter}');
  expect(button).toHaveAttribute('aria-expanded', 'true');
  expect(button).toHaveAccessibleName('Show fewer models');
  expect(button).toHaveTextContent('Show fewer');
  expect(screen.getAllByRole('listitem')).toHaveLength(4);
  expect(document.activeElement).toBe(button);
  await userEvent.keyboard(' ');
  expect(button).toHaveAttribute('aria-expanded', 'false');
  expect(screen.getAllByRole('listitem')).toHaveLength(1);
  expect(document.activeElement).toBe(button);
});
