// @vitest-environment jsdom
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import axe from 'axe-core';

import { authenticatedFetch } from '../utils/auth';
import { ReportsPage } from './ReportsPage';

vi.setConfig({ testTimeout: 30_000 });

vi.mock('../utils/auth', () => ({ authenticatedFetch: vi.fn() }));

const mockFetch = vi.mocked(authenticatedFetch);

function jsonResponse(body: unknown, ok = true, status = 200) {
  return { ok, status, json: async () => body } as Response;
}

const PROJECTS = [
  { id: 'proj-alpha', name: 'Alpha Core', status: 'active' },
  { id: 'proj-beta', name: 'Beta Archive', status: 'archived' },
  { id: 'proj-gamma', name: 'Gamma Ops', status: 'active' },
];

const LocationEcho = () => {
  const loc = useLocation();
  return <div data-testid="location-search">{loc.search}</div>;
};

function renderReports(initialEntry = '/reports') {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <Routes>
        <Route
          path="/reports"
          element={(
            <>
              <ReportsPage />
              <LocationEcho />
            </>
          )}
        />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  mockFetch.mockImplementation(async (input) => {
    const url = String(input);
    if (url.includes('/projects?includeArchived=true')) {
      return jsonResponse({ success: true, projects: PROJECTS });
    }
    return jsonResponse({
      success: true,
      reports: [
        {
          id: 'rep-1',
          title: 'Weekly Status',
          summary: 'Summary line',
          tags: ['ops'],
          project_id: 'proj-beta',
          project_name: 'Beta Archive',
          task_ids: [],
          author: null,
          author_actor_name: 'Paulina',
          handover: null,
          pinned: false,
          created_at: '2026-12-02T10:00:00Z',
          updated_at: '2026-12-02T10:00:00Z',
        },
      ],
      total: 1,
      hasMore: false,
    });
  });
});

afterEach(cleanup);

describe('ReportsPage searchable project filter', () => {
  test('opens auto-focused search, filters case-insensitively, selects project and updates /api/reports + URLSearchParams', async () => {
    const view = renderReports();

    const trigger = await screen.findByRole('button', { name: 'Filter by project' });
    expect(trigger).toHaveTextContent('All projects');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).toHaveAttribute('aria-haspopup', 'listbox');
    expect(screen.queryByRole('button', { name: 'Clear project filter' })).toBeNull();

    // Wait for projects to populate
    await waitFor(() => {
      expect(mockFetch).toHaveBeenCalledWith(expect.stringContaining('/projects?includeArchived=true'));
    });

    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');

    const searchInput = screen.getByRole('textbox', { name: 'Search projects' });
    expect(searchInput).toHaveAttribute('placeholder', 'Search projects...');
    await waitFor(() => expect(searchInput).toHaveFocus());

    expect(screen.getByRole('listbox', { name: 'Projects' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'All projects' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Alpha Core' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Beta Archive' })).toBeInTheDocument();

    // Axe accessibility check with dropdown open
    const axeConfig = { rules: { 'color-contrast': { enabled: false }, region: { enabled: false } } };
    expect((await axe.run(view.container, axeConfig)).violations).toEqual([]);

    // Case-insensitive search filtering
    fireEvent.change(searchInput, { target: { value: 'BETA' } });
    expect(screen.queryByRole('option', { name: 'Alpha Core' })).toBeNull();
    expect(screen.getByRole('option', { name: 'Beta Archive' })).toBeInTheDocument();

    // Clear search input restores full list
    fireEvent.click(screen.getByRole('button', { name: 'Clear project search' }));
    expect(screen.getByRole('option', { name: 'Alpha Core' })).toBeInTheDocument();

    // Select Beta Archive
    fireEvent.click(screen.getByRole('option', { name: 'Beta Archive' }));
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).toHaveTextContent('Beta Archive');

    await waitFor(() => {
      expect(mockFetch).toHaveBeenCalledWith(expect.stringContaining('project_id=proj-beta'));
    });
    expect(screen.getByTestId('location-search')).toHaveTextContent('?project=proj-beta');

    // Sibling clear button resets to All projects
    const clearBtn = screen.getByRole('button', { name: 'Clear project filter' });
    mockFetch.mockClear();
    fireEvent.click(clearBtn);
    expect(trigger).toHaveTextContent('All projects');
    expect(screen.queryByRole('button', { name: 'Clear project filter' })).toBeNull();
    await waitFor(() => {
      expect(mockFetch).toHaveBeenCalledWith(expect.stringMatching(/\/reports\?(?!.*project_id=)/));
    });
    expect(screen.getByTestId('location-search')).toHaveTextContent('');
  });

  test('supports keyboard ArrowDown/ArrowUp/Enter navigation, Escape, and outside-click dismissal', async () => {
    renderReports();

    const trigger = await screen.findByRole('button', { name: 'Filter by project' });
    await waitFor(() => {
      expect(mockFetch).toHaveBeenCalledWith(expect.stringContaining('/projects?includeArchived=true'));
    });

    // Open with ArrowDown
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    const searchInput = await screen.findByRole('textbox', { name: 'Search projects' });
    await waitFor(() => expect(searchInput).toHaveFocus());

    // ArrowDown twice: All projects (0) -> Alpha Core (1) -> Beta Archive (2), then ArrowUp -> Alpha Core (1)
    fireEvent.keyDown(searchInput, { key: 'ArrowDown' });
    fireEvent.keyDown(searchInput, { key: 'ArrowDown' });
    fireEvent.keyDown(searchInput, { key: 'ArrowUp' });
    expect(screen.getByRole('option', { name: 'Alpha Core' })).toHaveClass('reports-project-filter-option--active');

    // Enter selects highlighted option
    fireEvent.keyDown(searchInput, { key: 'Enter' });
    expect(trigger).toHaveTextContent('Alpha Core');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    await waitFor(() => {
      expect(mockFetch).toHaveBeenCalledWith(expect.stringContaining('project_id=proj-alpha'));
    });

    // Re-open and press Escape -> closes & returns focus to trigger
    fireEvent.click(trigger);
    const searchInput2 = await screen.findByRole('textbox', { name: 'Search projects' });
    fireEvent.keyDown(searchInput2, { key: 'Escape' });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).toHaveFocus();

    // Re-open and click outside -> closes
    fireEvent.click(trigger);
    expect(screen.getByRole('listbox', { name: 'Projects' })).toBeInTheDocument();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole('listbox', { name: 'Projects' })).toBeNull();
  });
});
