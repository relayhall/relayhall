// @vitest-environment jsdom
/**
 * The "Request a change" panel opens ABOVE the window that opened it (defect
 * found on a fresh install: as a plain member, Project detail -> Access &
 * capabilities -> Request a change drew the panel under the open window's
 * backdrop, so the form was dimmed and could not be used).
 *
 * Root cause: the panel's scrim sat on the modal layer token (400) while the
 * window overlays it is opened from carry their own, higher layers (the
 * Project window's overlay is 1000, and 10000 on a phone), and a later portal
 * does not win against a higher z-index. The class fixed here: a side sheet
 * opened from inside a window sits on its own layer token, above every window
 * overlay in the estate.
 *
 * Two kinds of proof, because jsdom draws no stylesheets:
 *   1. the LAYER census reads the stylesheets themselves and resolves every
 *      z-index (tokens and calc included) the way a browser would;
 *   2. the BEHAVIOUR proof opens the panel from each opener and reads what a
 *      person would meet: on top of the page, not inert, focus inside, Escape
 *      closes the panel first and leaves the window open, focus back on the opener.
 */
import '@testing-library/jest-dom/vitest';
import fs from 'node:fs';
import path from 'node:path';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

// A CPU-heavy file (machinery 9b761f09): whole-page renders, the map plane's layout or an
// axe walk, with no clock in them. On a loaded runner every test here slows by the same
// factor and outgrows vitest's 5 s default without being stuck. The budget is per file
// and bounded: a real hang still fails at 30 s (src/testTimeBudgetCensus.test.ts).
vi.setConfig({ testTimeout: 30_000 });

vi.mock('../../utils/auth', () => ({ authenticatedFetch: vi.fn() }));
vi.mock('../../hooks/useWebSocket', () => ({
  useWebSocket: () => ({ subscribe: () => () => undefined, connected: false }),
}));
vi.mock('../../hooks/usePrincipals', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../hooks/usePrincipals')>(),
  useMyPrincipal: () => ({ me: { id: 'p-member', role: 'user', handle: 'member', kind: 'human', status: 'active' }, scopes: [], loading: false }),
  usePrincipals: () => ({ principals: [{ id: 'p-member', kind: 'human', handle: 'member', status: 'active' }] }),
}));

import { authenticatedFetch } from '../../utils/auth';
import type { Project } from '../../types/project';
import { ProjectDetailView } from '../projects/ProjectDetailView';
import { RequestChangeButton } from './RequestChangeDialog';

const SRC = path.join(process.cwd(), 'src');

// ---------------------------------------------------------------------------
// 1. The layer census: every z-index, resolved from the stylesheets.
// ---------------------------------------------------------------------------

function stylesheets(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return stylesheets(full);
    return entry.name.endsWith('.css') ? [full] : [];
  });
}

interface Rule { file: string; selector: string; zIndex: string }

/** Every `selector { ... z-index: value ... }` in the estate; at-rule wrappers fall away because only innermost blocks match. */
function zIndexRules(): Rule[] {
  const found: Rule[] = [];
  for (const file of stylesheets(SRC)) {
    const css = fs.readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/@import[^;]*;/g, '');
    for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const declared = /(?:^|;)\s*z-index\s*:\s*([^;]+?)\s*(?:;|$)/.exec(match[2]);
      if (declared) found.push({ file: path.relative(SRC, file).split(path.sep).join('/'), selector: match[1].trim().replace(/\s+/g, ' '), zIndex: declared[1].replace(/\s*!important$/, '') });
    }
  }
  return found;
}

function rootTokens(): Map<string, string> {
  const css = fs.readFileSync(path.join(SRC, 'styles', 'variables.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const tokens = new Map<string, string>();
  for (const match of css.matchAll(/(--z-[\w-]+)\s*:\s*([^;]+);/g)) tokens.set(match[1], match[2].trim());
  return tokens;
}

/** A z-index value as a browser reads it: an integer, a `--z-*` token, or `calc(token + n)`. Anything else is a failure, never a silent skip. */
function resolve(value: string, tokens: Map<string, string>): number {
  const withTokens = value.replace(/var\(\s*(--[\w-]+)\s*\)/g, (_all, name: string) => {
    const bound = tokens.get(name);
    if (bound === undefined) throw new Error(`z-index token ${name} is not declared`);
    return String(resolve(bound, tokens));
  });
  const calc = /^calc\(\s*(-?\d+)\s*([+-])\s*(\d+)\s*\)$/.exec(withTokens);
  if (calc) return Number(calc[1]) + (calc[2] === '+' ? 1 : -1) * Number(calc[3]);
  if (/^-?\d+$/.test(withTokens)) return Number(withTokens);
  throw new Error(`z-index "${value}" is not an integer, a token or a calc of one`);
}

/**
 * The panel's own scrim is what is being placed; every other overlay, scrim and backdrop is what it must beat,
 * except the other sheet-level layers on the same token: the Share dialog's backdrop (card 5ff1b997,
 * ShareDialogLayer.test.tsx) is a dialog opened from inside a window too, not a window.
 */
// E1185 V-10 B1: the full-screen table opens from inside windows too, on the sheet layer.
const PAGE_LEVEL_SHEETS = ['.change-request-scrim', '.share-dialog-backdrop', '.table-expand-dialog-backdrop'];
const OVERLAY_SELECTOR = /overlay|modal|scrim|backdrop/i;

describe('the Request a change panel layer', () => {
  const tokens = rootTokens();
  const rules = zIndexRules();
  const sheet = rules.find((rule) => rule.selector === '.change-request-scrim');

  test('the scrim is on a layer token, not a literal number', () => {
    expect(sheet, 'ChangeRequests.css must declare .change-request-scrim z-index').toBeDefined();
    expect(sheet!.zIndex).toMatch(/^var\(--z-[\w-]+\)$/);
  });

  test('the census sees the window overlays it is meant to beat (non-vacuous)', () => {
    const windows = rules.filter((rule) => OVERLAY_SELECTOR.test(rule.selector) && !PAGE_LEVEL_SHEETS.includes(rule.selector));
    const projectWindow = windows.filter((rule) => rule.selector === '.modal-overlay').map((rule) => resolve(rule.zIndex, tokens));
    // The Project window draws on .modal-overlay: 1000 on the desktop, 10000 !important on a phone.
    expect(projectWindow).toEqual(expect.arrayContaining([1000, 10000]));
    expect(windows.length).toBeGreaterThan(8);
  });

  test('the scrim sits above every window overlay, scrim and backdrop in the estate', () => {
    const above = resolve(sheet!.zIndex, tokens);
    const windows = rules.filter((rule) => OVERLAY_SELECTOR.test(rule.selector) && !PAGE_LEVEL_SHEETS.includes(rule.selector));
    const reached = windows.map((rule) => ({ where: `${rule.file} ${rule.selector}`, layer: resolve(rule.zIndex, tokens) }));
    const covered = reached.filter((rule) => rule.layer >= above);
    expect(covered, `the panel (layer ${above}) is drawn under: ${JSON.stringify(covered)}`).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 2. The opener census: where the panel can be opened from, and from what.
// ---------------------------------------------------------------------------

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

describe('every opener of the Request a change panel', () => {
  // Opener -> what draws behind it. A new opener fails this census until it is
  // listed here with its window (and so proven above), or marked as a page.
  const EXPECTED: Record<string, 'window: Project detail' | 'page'> = {
    // E792: Project detail is a full page now, no longer a window over the list.
    'components/projects/ProjectDetailView.tsx': 'page',
    'pages/KnowledgePage.tsx': 'page',
    // F14-3b: the Knowledge page's Access tab, drawn in the page's own tabpanel.
    'components/knowledge/KnowledgeAccess.tsx': 'page',
    // Owner ruling E622: the Sources tab's Request access ("Sources I can use"), drawn in the page's own tabpanel.
    'components/knowledge/KnowledgeSources.tsx': 'page',
  };

  test('the openers are exactly the listed ones', () => {
    const openers = sourceFiles(SRC)
      .map((file) => path.relative(SRC, file).split(path.sep).join('/'))
      .filter((file) => file !== 'components/approvals/RequestChangeDialog.tsx')
      .filter((file) => /\b(RequestChangeButton|RequestChangeDialog)\b/.test(fs.readFileSync(path.join(SRC, file), 'utf8')))
      .sort();
    expect(openers).toEqual(Object.keys(EXPECTED).sort());
  });

  test('a page opener is not drawn inside a window overlay', () => {
    const pages = Object.entries(EXPECTED).filter(([, behind]) => behind === 'page').map(([file]) => file);
    expect(pages.length).toBeGreaterThan(1);
    for (const file of pages) {
      expect(fs.readFileSync(path.join(SRC, file), 'utf8'), file).not.toMatch(/modal-overlay|aria-modal/);
    }
  });
});

// ---------------------------------------------------------------------------
// 3. The behaviour a person meets, from each opener.
// ---------------------------------------------------------------------------

const projectId = '7c1de0a2-52a2-4b2f-9c93-2f5a1c7c9d40';
const project: Project = {
  id: projectId, name: 'Orchard notes', description: 'A plain project', status: 'active', ownerPrincipalId: null,
  is_hidden: false, revision: 'rev-1', created_at: '2026-08-01T00:00:00Z', updated_at: '2026-08-01T00:00:00Z',
};

const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

// jsdom lays nothing out, so every element reports offsetParent null and the
// focus trap (which skips elements with no offsetParent) finds nothing to
// focus. A browser answers the nearest positioned ancestor for anything inside
// a fixed scrim; the parent element is the same answer for this proof.
const realOffsetParent = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetParent');

beforeEach(() => {
  Object.defineProperty(HTMLElement.prototype, 'offsetParent', { configurable: true, get() { return (this as HTMLElement).parentElement; } });
  vi.mocked(authenticatedFetch).mockReset();
  vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
    const url = String(input);
    if (url.includes('/approvals/requests/preview')) {
      return reply({ requestable: [{ targetType: 'grant.rows', grantees: 'self', fields: ['verbs'], bound: { verbs: ['read'] }, deciders: [{ standing: 'owner', rule: 'An owner decides.' }] }], refused: [] });
    }
    if (url.includes('/knowledge-sources')) return reply({ sources: [] });
    if (url.includes('/projects') && !url.includes(projectId)) return reply({ projects: [] });
    if (url.includes('/tasks')) return reply({ success: true, tasks: [] });
    if (url.includes('/sessions')) return reply({ success: true, sessions: [] });
    if (url.includes('/resources')) return reply({ success: true, resources: [] });
    return reply({ success: true });
  });
});
afterEach(() => {
  cleanup();
  if (realOffsetParent) Object.defineProperty(HTMLElement.prototype, 'offsetParent', realOffsetParent);
});

/** What stops a person using an element: an inert or aria-hidden ancestor, or the element itself. */
function blockedBy(element: HTMLElement): string | null {
  for (let node: HTMLElement | null = element; node; node = node.parentElement) {
    if (node.hasAttribute('inert')) return `inert on <${node.tagName.toLowerCase()}>`;
    if (node.getAttribute('aria-hidden') === 'true') return `aria-hidden on <${node.tagName.toLowerCase()}>`;
  }
  return null;
}

async function expectPanelUsable(opener: HTMLElement, user: ReturnType<typeof userEvent.setup>) {
  await user.click(opener);
  const panel = await screen.findByRole('dialog', { name: 'Request a change' });

  // On top of the page: a direct child of <body> that comes after everything it opened over.
  expect(panel.parentElement?.parentElement).toBe(document.body);
  const scrim = panel.parentElement as HTMLElement;
  for (const earlier of Array.from(document.body.children)) {
    if (earlier === scrim) break;
    expect(earlier.compareDocumentPosition(scrim) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  }

  // Usable: nothing makes it inert, and focus moved into it.
  expect(blockedBy(panel)).toBeNull();
  expect(panel.contains(document.activeElement)).toBe(true);
  expect(document.activeElement).not.toBe(opener);

  // Its first field takes focus and a reason can be typed.
  const reason = within(panel).getByLabelText(/Reason/);
  expect(blockedBy(reason)).toBeNull();
  expect(reason).toBeEnabled();
  await user.click(reason);
  expect(document.activeElement).toBe(reason);
  await user.type(reason, 'Needed for the autumn plan');
  expect(reason).toHaveValue('Needed for the autumn plan');

  // Escape closes the panel and nothing behind it; focus is back on the opener.
  await user.keyboard('{Escape}');
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Request a change' })).toBeNull());
  expect(document.activeElement).toBe(opener);
}

describe('opened from the Project detail page', () => {
  const renderAccess = (onUnavailable = vi.fn()) => render(
    <MemoryRouter initialEntries={[`/projects/${projectId}/access`]}>
      <ProjectDetailView project={project} section="access" onUnavailable={onUnavailable} />
    </MemoryRouter>,
  );

  test('the panel is above the page, usable, closes on Escape first and gives focus back', async () => {
    const onUnavailable = vi.fn();
    const user = userEvent.setup();
    renderAccess(onUnavailable);

    const content = await screen.findByRole('region', { name: 'Access & sharing' });
    const opener = await within(content).findByRole('button', { name: 'Request a change' });

    await expectPanelUsable(opener, user);

    // The page under it was never left, never made inert, and still shows the sub-view.
    expect(onUnavailable).not.toHaveBeenCalled();
    expect(screen.getByRole('heading', { level: 1, name: 'Orchard notes' })).toBeInTheDocument();
    expect(blockedBy(screen.getByRole('region', { name: 'Access & sharing' }))).toBeNull();
    expect(screen.getByRole('heading', { name: 'Access & sharing', level: 3 })).toBeInTheDocument();
  });

  test('a click on the scrim closes the panel and leaves the page as it was', async () => {
    const onUnavailable = vi.fn();
    const user = userEvent.setup();
    renderAccess(onUnavailable);
    await user.click(await screen.findByRole('button', { name: 'Request a change' }));
    const panel = await screen.findByRole('dialog', { name: 'Request a change' });
    await user.click(panel.parentElement as HTMLElement);
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Request a change' })).toBeNull());
    expect(onUnavailable).not.toHaveBeenCalled();
    expect(screen.getByRole('heading', { level: 1, name: 'Orchard notes' })).toBeInTheDocument();
  });
});

describe('opened from the Knowledge page', () => {
  test('the panel is above the page, usable, closes on Escape and gives focus back', async () => {
    const user = userEvent.setup();
    render(<MemoryRouter><main><RequestChangeButton target={{ kind: 'knowledge', sources: [{ id: 'src-1', name: 'Orchard brain' }] }} intro="Missing a Project's notes? Ask for its knowledge compartment:" /></main></MemoryRouter>);
    await expectPanelUsable(screen.getByRole('button', { name: 'Request a change' }), user);
  });
});
