// @vitest-environment jsdom
/**
 * Home › Active Projects: a long unbroken project name stays inside its card.
 *
 * A project name is free text, so it can be one word wider than the card (a
 * repository slug, a pasted identifier). The row header is a flex row of the
 * name and the percentage: unless the name may shrink below its longest word
 * and break inside it, and the percentage keeps its own width, the name pushes
 * the percentage (or itself) past the card's edge at two and three columns.
 *
 * jsdom does no layout, so this pins the rule on the RENDERED elements with
 * the component's own stylesheet applied; the browser proof of the card is the
 * layout check.
 */
import '@testing-library/jest-dom/vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, test, vi } from 'vitest';

const authenticatedFetch = vi.fn();
vi.mock('../../utils/auth', () => ({ authenticatedFetch: (...args: unknown[]) => authenticatedFetch(...args) }));

import { ProjectOverview } from './ProjectOverview';

// One word, no break opportunity anywhere in it.
const LONG_NAME = 'harbour-lantern-survey-and-quay-wall-condition-register-2026-north-basin';

const css = readFileSync(resolve(process.cwd(), 'src/components/dashboard/ProjectOverview.css'), 'utf8')
  .replace(/@import[^;]+;/g, '');

afterEach(() => { cleanup(); document.head.querySelectorAll('style[data-test="project-overview"]').forEach((s) => s.remove()); });

describe('Active Projects: a long project name never runs past the card', () => {
  test('the name may shrink and breaks anywhere; the percentage keeps its width', async () => {
    const style = document.createElement('style');
    style.dataset.test = 'project-overview';
    style.textContent = css;
    document.head.appendChild(style);
    authenticatedFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ success: true, tasks: [
        { id: 't1', title: 'One', status: 'completed', project: LONG_NAME },
        { id: 't2', title: 'Two', status: 'in-progress', project: LONG_NAME },
      ] }),
    });
    render(<MemoryRouter><ProjectOverview /></MemoryRouter>);

    const name = await screen.findByText(LONG_NAME);
    expect(name).toHaveClass('project-overview-name');
    const header = name.parentElement as HTMLElement;
    expect(getComputedStyle(header).display).toBe('flex');
    const pct = header.querySelector<HTMLElement>('.project-overview-pct')!;
    expect(pct.textContent).toBe('50%');

    // The name is the shrinkable item: a flex item's automatic minimum is its
    // longest word, so without min-width 0 it can never be narrower than it.
    expect(['0', '0px']).toContain(getComputedStyle(name).minWidth);
    expect(getComputedStyle(name).overflowWrap).toBe('anywhere');
    // The percentage is never the item that gives way.
    expect(getComputedStyle(pct).flexShrink).toBe('0');
  });
});
