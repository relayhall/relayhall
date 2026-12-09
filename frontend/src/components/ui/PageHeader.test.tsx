// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { afterEach, describe, expect, test, vi } from 'vitest';

vi.setConfig({ testTimeout: 30_000 });
import { Plus } from 'lucide-react';
import { Button } from '../Button';
import { computeVisibleHeaderActionCount, PageHeader } from './PageHeader';

afterEach(() => {
  cleanup();
});

describe('computeVisibleHeaderActionCount', () => {
  test('keeps all actions when they fit inside availableWidth', () => {
    expect(computeVisibleHeaderActionCount(420, [110, 120, 110])).toBe(3);
  });

  test('folds secondary actions right-to-left while reserving More button width', () => {
    expect(computeVisibleHeaderActionCount(300, [110, 120, 110], 88, 8)).toBe(1);
    expect(computeVisibleHeaderActionCount(180, [110, 120, 110], 88, 8)).toBe(0);
  });
});

describe('PageHeader', () => {
  test('folds overflow actions into More menu while keeping primary CTA visible and passes axe-core', async () => {
    const user = userEvent.setup();
    const onImport = vi.fn();
    const onBack = vi.fn();
    const onPrimary = vi.fn();
    const { container } = render(
      <PageHeader
        title="Blueprints"
        meta="4 blueprints"
        forcedVisibleSecondaryCount={1}
        secondaryActions={[
          { id: 'back', label: 'Back to registry', onClick: onBack },
          { id: 'import', label: 'Import JSON', onClick: onImport },
        ]}
        primaryAction={
          <Button variant="primary" size="compact" icon={<Plus size={16} aria-hidden="true" />} onClick={onPrimary}>
            New Blueprint
          </Button>
        }
      />,
    );

    expect(screen.getByRole('heading', { level: 1, name: 'Blueprints' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Back to registry' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Import JSON' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'New Blueprint' })).toBeInTheDocument();

    const moreBtn = screen.getByRole('button', { name: 'More actions' });
    expect(moreBtn).toHaveAttribute('aria-haspopup', 'menu');
    expect(moreBtn).toHaveAttribute('aria-expanded', 'false');

    await user.click(moreBtn);
    expect(moreBtn).toHaveAttribute('aria-expanded', 'true');
    const importItem = screen.getByRole('menuitem', { name: 'Import JSON' });
    await user.click(importItem);
    expect(onImport).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();

    const a11y = await axe.run(container, { rules: { 'color-contrast': { enabled: false } } });
    expect(a11y.violations).toEqual([]);
  });

  test('toggles Filters drawer with Escape focus return and renders removable active filter chips', async () => {
    const user = userEvent.setup();
    const onToggle = vi.fn();
    const onRemoveChip = vi.fn();
    const onClearAll = vi.fn();
    const { rerender, container } = render(
      <PageHeader
        title="Projects"
        filters={{
          open: false,
          onToggle,
          activeCount: 2,
          panelId: 'projects-filter-drawer',
          activeChips: [{ id: 'status', label: 'Status: Active', onRemove: onRemoveChip }],
          onClearAll,
          children: <input aria-label="Search projects" />,
        }}
      />,
    );

    const filterBtn = screen.getByRole('button', { name: 'Filters (2 active)' });
    expect(filterBtn).toHaveAttribute('aria-expanded', 'false');
    expect(filterBtn).toHaveAttribute('aria-controls', 'projects-filter-drawer');

    await user.click(screen.getByRole('button', { name: 'Remove filter: Status: Active' }));
    expect(onRemoveChip).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(onClearAll).toHaveBeenCalledTimes(1);

    await user.click(filterBtn);
    expect(onToggle).toHaveBeenCalledTimes(1);

    rerender(
      <PageHeader
        title="Projects"
        filters={{
          open: true,
          onToggle,
          activeCount: 2,
          panelId: 'projects-filter-drawer',
          children: <input aria-label="Search projects" />,
        }}
      />,
    );

    const search = screen.getByLabelText('Search projects');
    search.focus();
    await user.keyboard('{Escape}');
    expect(onToggle).toHaveBeenCalledTimes(2);

    const a11y = await axe.run(container, { rules: { 'color-contrast': { enabled: false } } });
    expect(a11y.violations).toEqual([]);
  });
});
