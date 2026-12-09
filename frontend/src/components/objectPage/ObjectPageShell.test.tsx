// @vitest-environment jsdom
/**
 * The shared object page shell (design SK-S1, section 5.1): the header slot,
 * the routed section navigation, the content region, focus to the heading and
 * the document title on every section change, and the not-found / error state.
 */
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { ContextPreviewTrigger } from '../BriefContextPreview';
import { Button } from '../Button';
import { ObjectPageShell, ObjectPageState, type ObjectPageSection } from './ObjectPageShell';

type Key = 'overview' | 'parts' | 'access';
const SECTIONS: readonly ObjectPageSection<Key>[] = [
  { key: 'overview', path: '', label: 'Overview' },
  { key: 'parts', path: 'parts', label: 'Parts', navLabel: 'Parts (3)' },
  { key: 'access', path: 'access', label: 'Access & sharing' },
];
const pathFor = (key: Key) => {
  const entry = SECTIONS.find(section => section.key === key)!;
  return entry.path ? `/things/t-1/${entry.path}` : '/things/t-1';
};

function Shell({ section = 'overview', childPage = false, at, sectionHeading, classPrefix, preview = false }: {
  section?: Key; childPage?: boolean; at?: string; sectionHeading?: boolean; classPrefix?: string; preview?: boolean;
}) {
  return (
    <MemoryRouter initialEntries={[at ?? pathFor(section)]}>
      <ObjectPageShell<Key>
        noun="Thing"
        classPrefix={classPrefix}
        header={{
          backTo: '/things',
          backLabel: 'Things',
          title: 'Lantern',
          badges: <span>Global</span>,
          actions: <>{preview && <ContextPreviewTrigger />}<Button variant="secondary" size="compact">Share</Button></>,
        }}
        sections={SECTIONS}
        pathFor={pathFor}
        activeSection={section}
        childPage={childPage}
        childPageSection="parts"
        titleFor={label => `Lantern · ${label} · Thing`}
        contextPreview={preview ? { kind: 'skill', id: 't-1', name: 'Lantern' } : undefined}
        notices={<p role="note">Archived</p>}
        overlays={<div data-testid="overlay" />}
        sectionHeading={sectionHeading}
      >
        <p>Section body</p>
      </ObjectPageShell>
    </MemoryRouter>
  );
}

beforeEach(() => { document.title = ''; });
afterEach(cleanup);

describe('ObjectPageShell', () => {
  test('draws the header, the section navigation and the content region', () => {
    render(<Shell section="parts" />);
    const header = screen.getByRole('banner', { name: 'Thing identity and actions' });
    expect(within(header).getByRole('link', { name: 'Things' })).toHaveAttribute('href', '/things');
    expect(within(header).getByRole('heading', { level: 1, name: 'Lantern' })).toBeInTheDocument();
    expect(within(header).getByText('Global')).toBeInTheDocument();
    expect(within(header).getByRole('button', { name: 'Share' }).closest('.object-page-actions')).not.toBeNull();
    const nav = screen.getByRole('navigation', { name: 'Thing sections' });
    expect(within(nav).getAllByRole('link').map(link => [link.textContent, link.getAttribute('href')])).toEqual([
      ['Overview', '/things/t-1'], ['Parts (3)', '/things/t-1/parts'], ['Access & sharing', '/things/t-1/access'],
    ]);
    const region = screen.getByRole('region', { name: 'Parts' });
    expect(within(region).getByRole('heading', { level: 2, name: 'Parts' })).toHaveClass('sr-only');
    expect(within(region).getByText('Section body')).toBeInTheDocument();
    expect(screen.getByRole('note')).toHaveTextContent('Archived');
    expect(screen.getByTestId('overlay').closest('.object-page')).toBeNull();
  });

  test('a section that draws its own heading omits the sr-only one', () => {
    render(<Shell section="parts" sectionHeading={false} />);
    expect(within(screen.getByRole('region', { name: 'Parts' })).queryByRole('heading')).toBeNull();
  });

  test('the heading takes focus on load, on a section change and on leaving a child page', async () => {
    const { rerender } = render(<Shell section="overview" />);
    const heading = screen.getByRole('heading', { level: 1, name: 'Lantern' });
    await waitFor(() => expect(heading).toHaveFocus());
    (screen.getByRole('link', { name: 'Things' }) as HTMLElement).focus();
    rerender(<Shell section="access" />);
    await waitFor(() => expect(heading).toHaveFocus());
    rerender(<Shell section="access" childPage />);
    (screen.getByRole('link', { name: 'Things' }) as HTMLElement).focus();
    rerender(<Shell section="access" />);
    await waitFor(() => expect(heading).toHaveFocus());
  });

  test('the document title is titleFor(section label), re-set on every section change', async () => {
    const { rerender } = render(<Shell section="overview" />);
    await waitFor(() => expect(document.title).toBe('Lantern · Overview · Thing'));
    rerender(<Shell section="access" />);
    await waitFor(() => expect(document.title).toBe('Lantern · Access & sharing · Thing'));
    document.title = 'A child page';
    rerender(<Shell section="access" childPage />);
    rerender(<Shell section="access" />);
    await waitFor(() => expect(document.title).toBe('Lantern · Access & sharing · Thing'));
  });

  test('nav links match their address exactly, except the section that owns child pages', () => {
    render(<Shell section="parts" childPage at="/things/t-1/parts/p-7" />);
    const nav = screen.getByRole('navigation', { name: 'Thing sections' });
    expect(within(nav).getByRole('link', { name: 'Parts (3)' })).toHaveAttribute('aria-current', 'page');
    expect(within(nav).getByRole('link', { name: 'Overview' })).not.toHaveAttribute('aria-current');
    expect(within(nav).getByRole('link', { name: 'Parts (3)' })).toHaveClass('object-page-nav-link', 'object-page-nav-link--active');
  });

  test('the overview link is not current on another section', () => {
    render(<Shell section="access" />);
    const nav = screen.getByRole('navigation', { name: 'Thing sections' });
    expect(within(nav).getByRole('link', { name: 'Access & sharing' })).toHaveAttribute('aria-current', 'page');
    expect(within(nav).getByRole('link', { name: 'Overview' })).not.toHaveAttribute('aria-current');
  });

  test('an object keeps its own classes beside the neutral ones', () => {
    render(<Shell section="parts" classPrefix="thing-detail" />);
    const heading = screen.getByRole('heading', { level: 1, name: 'Lantern' });
    expect(heading).toHaveClass('thing-detail-heading', 'object-page-heading');
    expect(heading).toHaveAttribute('id', 'thing-detail-title');
    expect(heading.closest('header')).toHaveClass('thing-detail-header', 'thing-detail-page-header', 'object-page-header');
    expect(heading.closest('.object-page')).toHaveClass('thing-detail-page');
    expect(screen.getByRole('button', { name: 'Share' }).closest('.object-page-actions')).toHaveClass('thing-detail-actions');
    expect(screen.getByRole('region', { name: 'Parts' })).toHaveAttribute('id', 'thing-detail-content');
    expect(screen.getByRole('link', { name: 'Parts (3)' })).toHaveClass('thing-detail-nav-link', 'thing-detail-nav-link--active');
  });

  test('a context preview wraps the page: the trigger in the actions opens the panel under the header', async () => {
    const user = userEvent.setup();
    render(<Shell section="overview" preview />);
    const panel = document.querySelector('.element-context-panel')!;
    expect(panel).not.toBeNull();
    expect(panel.previousElementSibling?.tagName).toBe('HEADER');
    expect(panel).not.toBeVisible();
    const trigger = screen.getByRole('button', { name: 'View context' });
    expect(trigger).toHaveAttribute('aria-controls', panel.id);
    await user.click(trigger);
    expect(screen.getByRole('button', { name: 'Hide context' })).toHaveAttribute('aria-expanded', 'true');
  });

  test('without a context preview there is no panel', () => {
    render(<Shell section="overview" />);
    expect(document.querySelector('.element-context-panel')).toBeNull();
  });

  // Triage row 8b: New Skill passes sections=[]; with no nav the content must not
  // land in the nav's 180-220px grid track.
  test('a page with no sections draws no nav and a single-column layout', () => {
    render(
      <MemoryRouter initialEntries={['/things/new']}>
        <ObjectPageShell<'new'> noun="Thing" header={{ backTo: '/things', backLabel: 'Things', title: 'New Thing' }}
          sections={[]} pathFor={() => '/things/new'} activeSection="new" titleFor={() => 'New Thing'} sectionHeading={false}>
          <p>Form</p>
        </ObjectPageShell>
      </MemoryRouter>,
    );
    expect(screen.queryByRole('navigation')).toBeNull();
    expect(screen.getByText('Form').closest('.object-page-layout')).toHaveClass('object-page-layout--single');
  });

  test('a page with sections keeps the two-column layout', () => {
    render(<Shell section="overview" />);
    expect(screen.getByText('Section body').closest('.object-page-layout')).not.toHaveClass('object-page-layout--single');
  });

  test('the single-column modifier is one full-width track in the stylesheet', () => {
    const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'ObjectPageShell.css'), 'utf8');
    const rule = /\n\.object-page-layout--single \{([^}]*)\}/.exec(css);
    expect(rule?.[1]).toMatch(/grid-template-columns:\s*minmax\(0, 1fr\);/);
    expect(css.indexOf('\n.object-page-layout--single {')).toBeGreaterThan(css.indexOf('\n.object-page-layout {'));
  });
});

describe('ObjectPageState', () => {
  const renderState = (kind: 'not-found' | 'error', onRetry = vi.fn(), message?: string) => {
    render(
      <MemoryRouter>
        <ObjectPageState kind={kind} noun="Thing" backTo="/things" backLabel="Back to Things" message={message} onRetry={onRetry} />
      </MemoryRouter>,
    );
    return onRetry;
  };

  test('not found: focused heading, title, the way back and no Retry', async () => {
    renderState('not-found');
    const heading = screen.getByRole('heading', { level: 1, name: 'Thing not found' });
    await waitFor(() => expect(heading).toHaveFocus());
    expect(document.title).toBe('Thing not found');
    expect(screen.getByRole('alert')).toHaveTextContent('The requested thing does not exist.');
    expect(screen.getByRole('link', { name: 'Back to Things' })).toHaveAttribute('href', '/things');
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(heading.closest('section')).toHaveClass('object-page-state');
  });

  test('error: focused heading, the message and a Retry that reloads', async () => {
    const user = userEvent.setup();
    document.title = 'Before';
    const onRetry = renderState('error', vi.fn(), 'Database unavailable');
    const heading = screen.getByRole('heading', { level: 1, name: 'Thing could not be loaded' });
    await waitFor(() => expect(heading).toHaveFocus());
    expect(screen.getByRole('alert')).toHaveTextContent('Database unavailable');
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(document.title).toBe('Before');
  });

  test('an object keeps its own state class', () => {
    render(
      <MemoryRouter>
        <ObjectPageState kind="not-found" noun="Thing" classPrefix="thing-detail" backTo="/things" backLabel="Back to Things" />
      </MemoryRouter>,
    );
    const heading = screen.getByRole('heading', { level: 1, name: 'Thing not found' });
    expect(heading.closest('section')).toHaveClass('thing-detail-state', 'object-page-state');
    expect(heading).toHaveAttribute('id', 'thing-detail-state-heading');
  });
});
