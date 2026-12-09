// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { lazy } from 'react';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { RouteChunkBoundary } from './RouteChunkBoundary';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('RouteChunkBoundary (E1191 route chunks)', () => {
  test('shows a loading status while the chunk loads, then the page', async () => {
    let resolve: (value: { default: () => JSX.Element }) => void = () => {};
    const Page = lazy(() => new Promise<{ default: () => JSX.Element }>((done) => { resolve = done; }));
    render(<RouteChunkBoundary><Page /></RouteChunkBoundary>);
    expect(screen.getByRole('status')).toHaveTextContent('Loading page...');
    resolve({ default: () => <h1>Reports</h1> });
    expect(await screen.findByRole('heading', { name: 'Reports' })).toBeInTheDocument();
    expect(screen.queryByRole('status')).toBeNull();
  });

  test('a chunk that is gone (a release renamed it) leaves a reload control, not a blank tree', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const onReload = vi.fn();
    const Page = lazy(() => Promise.reject(new TypeError('Failed to fetch dynamically imported module')));
    render(
      <div>
        <nav aria-label="Application sidebar">shell</nav>
        <RouteChunkBoundary onReload={onReload}><Page /></RouteChunkBoundary>
      </div>,
    );
    expect(await screen.findByRole('alert')).toHaveTextContent('This page could not be loaded.');
    expect(screen.getByRole('navigation', { name: 'Application sidebar' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Reload' }));
    expect(onReload).toHaveBeenCalledTimes(1);
  });

  test('App.tsx routes through the boundary, keyed by the route transition (source pin)', () => {
    const app = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'App.tsx'), 'utf-8');
    const transition = app.indexOf('<RouteTransition>');
    const boundary = app.indexOf('<RouteChunkBoundary>', transition);
    const routes = app.indexOf('<MemoizedAppRoutes', boundary);
    expect(transition).toBeGreaterThan(-1);
    expect(boundary).toBeGreaterThan(transition);
    expect(routes).toBeGreaterThan(boundary);
  });
});
