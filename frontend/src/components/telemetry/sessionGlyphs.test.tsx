// @vitest-environment jsdom
// Sessions table design (card 3e6f46b8): State and Product glyphs, and the key
// that makes their meaning reachable by touch at every width (Verifier C3).
import '@testing-library/jest-dom/vitest';
import { afterEach, expect, test } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import { PRODUCT_GLYPHS, ProductIcon, SESSION_STATES, SessionGlyphLegend, StateIcon } from './sessionGlyphs';
import { SESSION_STATE_HINTS, SESSION_STATE_LABELS } from '../../utils/telemetryProjection';

afterEach(cleanup);

test('every state maps to an icon and its word (text, not an aria-label on a span)', () => {
  const shapes = new Set<string>();
  for (const state of SESSION_STATES) {
    cleanup();
    const { container } = render(<StateIcon state={state} />);
    const glyph = container.firstElementChild as HTMLElement;
    const words = `${SESSION_STATE_LABELS[state]} — ${SESSION_STATE_HINTS[state]}`;
    expect(glyph).toHaveTextContent(words);
    expect(glyph).toHaveAttribute('title', words);
    expect(glyph).not.toHaveAttribute('aria-label');
    expect(container.querySelector('[aria-label]')).toBeNull();
    const svg = glyph.querySelector('svg')!;
    expect(svg).toHaveAttribute('aria-hidden', 'true');
    shapes.add(svg.getAttribute('class') ?? '');
  }
  // A different shape per state: colour is never the only signal.
  expect(shapes.size).toBe(SESSION_STATES.length);
});

test('every known product maps to an icon and its name; an unknown product shows its own string', () => {
  for (const [product, { name }] of Object.entries(PRODUCT_GLYPHS)) {
    cleanup();
    const { container } = render(<ProductIcon product={product} />);
    expect(container.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
    expect(container).toHaveTextContent(name);
    expect(container.querySelector('[aria-label]')).toBeNull();
  }
  cleanup();
  const { container } = render(<ProductIcon product="gemini-cli" />);
  expect(container.querySelector('svg')).toBeNull();
  expect(screen.getByText('gemini-cli')).toHaveAttribute('title', 'gemini-cli');
});

test('C3: the key shows every state word and the known products of the table as visible text', () => {
  render(<SessionGlyphLegend products={['antigravity', 'mcp', 'gemini-cli', 'antigravity']} />);
  const states = screen.getByRole('list', { name: 'Session states' });
  expect(within(states).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['Active', 'Idle', 'Stale', 'Finished']);
  const products = screen.getByRole('list', { name: 'Products' });
  expect(within(products).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['Antigravity', 'Board calls (MCP)']);
  // Visible words, not visually hidden ones.
  for (const item of screen.getAllByRole('listitem')) expect(item.querySelector('.sr-only')).toBeNull();
});
