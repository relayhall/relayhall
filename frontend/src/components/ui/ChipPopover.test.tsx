// @vitest-environment jsdom
/**
 * The info tip of the compact search row (E583): its words must stay on the
 * screen at phone width (WCAG 1.4.10). jsdom has no layout, so the geometry is
 * stubbed to what a real browser measured before the clamp (a 320 px wide
 * bubble hanging off an info button at x = 302); the real-browser proof is the
 * receipts' screenshots and measurements at 375 and 320 px.
 */
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { InfoTip } from './ChipPopover';

const EDGE = 8;

function stubGeometry(viewportWidth: number) {
  Object.defineProperty(document.documentElement, 'clientWidth', { configurable: true, value: viewportWidth });
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: 700 });
  // The words are at most 20rem and never wider than the screen less a margin, as the stylesheet says.
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) {
    return this.getAttribute('role') === 'tooltip' ? Math.min(320, viewportWidth - 16) : 0;
  });
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.getAttribute('role') === 'tooltip' ? 60 : 0;
  });
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    return this.getAttribute('aria-label') === 'Where this query goes'
      ? ({ left: 302, right: 318, top: 400, bottom: 416, width: 16, height: 16, x: 302, y: 400, toJSON: () => ({}) } as DOMRect)
      : ({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect);
  });
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('InfoTip stays inside the viewport', () => {
  test.each([375, 320, 1280])('the words end at or before the right edge at %ipx, and start at or after the left', (width) => {
    stubGeometry(width);
    render(<InfoTip label="Where this query goes">Identity-filtered sources receive your identity.</InfoTip>);
    fireEvent.click(screen.getByRole('button', { name: 'Where this query goes' }));
    const bubble = screen.getByRole('tooltip');
    const left = parseFloat(bubble.style.left);
    const right = left + bubble.offsetWidth;
    expect(left).toBeGreaterThanOrEqual(EDGE);
    expect(right).toBeLessThanOrEqual(width - EDGE);
  });

  test('on a wide screen the words sit under the button, unclamped', () => {
    stubGeometry(1280);
    render(<InfoTip label="Where this query goes">Words.</InfoTip>);
    fireEvent.click(screen.getByRole('button', { name: 'Where this query goes' }));
    expect(parseFloat(screen.getByRole('tooltip').style.left)).toBe(302);
  });

  test('the button is described by the words, and Escape hides them', () => {
    stubGeometry(375);
    render(<InfoTip label="Where this query goes">Words.</InfoTip>);
    const button = screen.getByRole('button', { name: 'Where this query goes' });
    expect(button).toHaveAccessibleDescription('Words.');
    fireEvent.click(button);
    expect(screen.getByRole('tooltip').hidden).toBe(false);
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(screen.queryByRole('tooltip')).toBeNull();
    expect(button).toHaveAccessibleDescription('Words.');
  });
});
